use super::{
    Subscription, WsSession,
    writes::{apply_access_relations, revalidate_document_access},
};
use crate::{
    auth::DocumentMeta,
    controller::{
        access::{
            AccessPrincipal, document_access_contexts_with_relations, effective_access,
            effective_relations, effective_relations_for,
        },
        error::HandlerError,
        events::{
            AccessEvent, AwarenessEvent, HubEvent, NotificationEvent, PublishedUpdate,
            RecurringTasksEvent, access_document_key, subscribe_access_events, subscribe_awareness,
            subscribe_updates,
        },
        notifications::{
            NotificationPageData, WS_NOTIFICATIONS_PAGE_LIMIT, drain_pending_notifications,
            load_user_notifications_page,
        },
        push::{
            DEFAULT_RECURRING_TASKS_LIMIT, KnownReadCursor, UserRecurringTasksData,
            load_user_recurring_tasks,
        },
        router::AppState,
        session::SessionHash,
        ws_protocol::{
            FramePacker, FrameWriter, WsServerMessage, WsSubscriptionMode, frames_with_update,
            section_event, send_frame, send_frames, send_ws_message,
        },
    },
    crdt::CrdtDocument,
    ports::repository::{
        DocumentId, DocumentSectionChange, DocumentSummary, KnownDocumentState, LoadedDocument,
        UserId,
    },
};
use axum::extract::ws::WebSocket;
use bytes::Bytes;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Instant,
};
use tokio::sync::broadcast;
pub(super) fn spawn_access_task(
    state: Arc<AppState>,
    principal: &AccessPrincipal,
    session: Option<SessionHash>,
    mut access_events: broadcast::Receiver<AccessEvent>,
    events_tx: tokio::sync::mpsc::Sender<HubEvent>,
) -> tokio::task::JoinHandle<()> {
    let access_subject = principal.subject_id.clone();
    let access_principal = principal.auth_principal();
    tokio::spawn(async move {
        loop {
            match access_events.recv().await {
                Ok(AccessEvent::Relations(relations)) => {
                    if events_tx
                        .send(HubEvent::AccessChanged {
                            document_id: None,
                            relations: Some(relations),
                        })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Ok(AccessEvent::DocumentChanged) => {}
                Ok(AccessEvent::Revoked { keep_session })
                    if keep_session.is_some()
                        && keep_session.as_deref()
                            == session.as_ref().map(|SessionHash(hash)| hash.as_str()) => {}
                Ok(AccessEvent::SessionEnded { session: ended })
                    if session
                        .as_ref()
                        .is_none_or(|SessionHash(hash)| *hash != ended) => {}
                Ok(AccessEvent::Revoked { .. } | AccessEvent::SessionEnded { .. }) => {
                    let _ = events_tx.send(HubEvent::Revoked).await;
                    break;
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    if let Some(SessionHash(hash)) = &session {
                        let current = state
                            .dependencies
                            .session_repository
                            .get_session_user(hash)
                            .await;
                        let unchanged = matches!(
                            &current,
                            Ok(Some(user))
                                if crate::auth::Principal::authenticated(user.groups.clone())
                                    == access_principal
                        );
                        if !unchanged {
                            let _ = events_tx.send(HubEvent::Revoked).await;
                            break;
                        }
                    }
                    let relations =
                        match effective_relations_for(&state, &access_subject, &access_principal)
                            .await
                        {
                            Ok(relations) => relations,
                            Err(error) => {
                                tracing::error!(
                                    error = &error as &dyn std::error::Error,
                                    subject_id = %access_subject,
                                    "Failed to reload relations after a lagged access relay"
                                );
                                continue;
                            }
                        };
                    if events_tx
                        .send(HubEvent::AccessChanged {
                            document_id: None,
                            relations: Some(relations),
                        })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    })
}

pub(super) fn spawn_notifications_task(
    mut notification_events: broadcast::Receiver<NotificationEvent>,
    events_tx: tokio::sync::mpsc::Sender<HubEvent>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match notification_events.recv().await {
                Ok(NotificationEvent::Created(record)) => {
                    let Ok(value) = serde_json::to_value(record) else {
                        continue;
                    };
                    if events_tx
                        .send(HubEvent::NotificationsChanged {
                            notification: Some(value),
                            read_cursor: None,
                        })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Ok(NotificationEvent::CursorUpdated(cursor)) => {
                    let Ok(value) = serde_json::to_value(cursor) else {
                        continue;
                    };
                    if events_tx
                        .send(HubEvent::NotificationsChanged {
                            notification: None,
                            read_cursor: Some(value),
                        })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Ok(NotificationEvent::Refresh) => {
                    if events_tx
                        .send(HubEvent::NotificationsRefresh { force: false })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    if events_tx
                        .send(HubEvent::NotificationsRefresh { force: true })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    })
}

pub(super) fn spawn_recurring_tasks_task(
    user_id: UserId,
    mut recurring_events: broadcast::Receiver<RecurringTasksEvent>,
    events_tx: tokio::sync::mpsc::Sender<HubEvent>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            let mut should_refresh = match recurring_events.recv().await {
                Ok(RecurringTasksEvent::All) | Err(broadcast::error::RecvError::Lagged(_)) => true,
                Ok(RecurringTasksEvent::Users(users)) => users.contains(&user_id),
                Err(broadcast::error::RecvError::Closed) => break,
            };
            loop {
                match recurring_events.try_recv() {
                    Ok(RecurringTasksEvent::All)
                    | Err(broadcast::error::TryRecvError::Lagged(_)) => {
                        should_refresh = true;
                    }
                    Ok(RecurringTasksEvent::Users(users)) => {
                        if users.contains(&user_id) {
                            should_refresh = true;
                        }
                    }
                    Err(broadcast::error::TryRecvError::Empty) => break,
                    Err(broadcast::error::TryRecvError::Closed) => return,
                }
            }
            if should_refresh
                && events_tx
                    .send(HubEvent::RecurringTasksRefresh)
                    .await
                    .is_err()
            {
                break;
            }
        }
    })
}

pub(super) fn notifications_snapshot_message(
    page: &NotificationPageData,
) -> Result<WsServerMessage, String> {
    let items = page
        .items
        .iter()
        .map(serde_json::to_value)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    let read_cursor = page
        .read_cursor
        .as_ref()
        .map(serde_json::to_value)
        .transpose()
        .map_err(|error| error.to_string())?;
    Ok(WsServerMessage::NotificationsSnapshot {
        items,
        next_cursor: page.next_cursor.clone(),
        read_cursor,
    })
}

pub(super) fn recurring_tasks_message(
    data: &UserRecurringTasksData,
) -> Result<WsServerMessage, String> {
    let tasks = data
        .tasks
        .iter()
        .map(serde_json::to_value)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    Ok(WsServerMessage::RecurringTasksChanged {
        checked_at_ms: data.checked_at_ms,
        tasks,
    })
}

impl WsSession<'_> {
    pub(super) async fn activate_subscriptions(
        &mut self,
        socket: &mut WebSocket,
        requests: Vec<(DocumentId, WsSubscriptionMode, Bytes, i64)>,
    ) -> bool {
        let mut requests: Vec<SubscribeRequest> = requests
            .into_iter()
            .map(
                |(document_id, mode, state_vector, epoch)| SubscribeRequest {
                    refusal: invalid_subscription(&mode),
                    document_id,
                    mode,
                    state_vector,
                    epoch,
                },
            )
            .collect();
        let loaded = match start_subscriptions(
            self.state,
            self.principal,
            self.events_tx,
            self.subscriptions,
            &mut requests,
        )
        .await
        {
            Ok(loaded) => loaded,
            Err(error) => {
                let message = error.into_client_message();
                refuse(&mut requests, |_| true, &message);
                HashMap::new()
            }
        };
        let mut packer = FramePacker::default();
        for request in requests {
            let answer = match (request.refusal, loaded.get(&request.document_id)) {
                (Some(refusal), _) => Err(refusal),
                (None, Some(loaded)) => {
                    subscription_frames(request.document_id, &request.mode, loaded)
                }
                (None, None) => Err("Document not found".to_string()),
            };
            let frames = match answer {
                Ok(frames) => frames,
                Err(message) => {
                    let mut writer = FrameWriter::new();
                    if writer
                        .message(&WsServerMessage::Error {
                            document_id: Some(request.document_id),
                            message,
                        })
                        .is_err()
                    {
                        return false;
                    }
                    vec![writer.finish()]
                }
            };
            packer.push(frames);
        }
        send_frames(socket, packer.finish()).await.is_ok()
    }

    pub(super) async fn handle_event(&mut self, socket: &mut WebSocket, event: HubEvent) -> bool {
        match event {
            HubEvent::AccessChanged {
                document_id: Some(document_id),
                ..
            } => {
                if let Err(error) = revalidate_document_access(
                    self.state,
                    socket,
                    self.principal,
                    self.subscriptions,
                    document_id,
                )
                .await
                {
                    tracing::debug!(
                        error = &error as &dyn std::error::Error,
                        "Document access revalidation failed"
                    );
                    return false;
                }
                self.release_if_left(document_id);
                true
            }
            HubEvent::AccessChanged {
                document_id: None,
                relations: Some(relations),
            } => {
                self.last_relations.clone_from(&relations);
                let subscribed = self
                    .subscriptions
                    .values()
                    .map(|subscription| subscription.document_id)
                    .collect::<HashSet<_>>();
                if let Err(error) = apply_access_relations(
                    self.state,
                    socket,
                    self.principal,
                    self.subscriptions,
                    relations,
                )
                .await
                {
                    tracing::debug!(
                        error = &error as &dyn std::error::Error,
                        "Access relation update failed"
                    );
                    return false;
                }
                for document_id in subscribed {
                    self.release_if_left(document_id);
                }
                self.sync_user_state_if_changed(socket).await
            }
            HubEvent::AccessChanged { .. } => true,
            HubEvent::NotificationsRefresh { force } => {
                self.handle_notifications_refresh(socket, force).await
            }
            HubEvent::RecurringTasksRefresh => self.handle_recurring_tasks_refresh(socket).await,
            HubEvent::Revoked => {
                tracing::info!(
                    target: "session",
                    event = "session.closed",
                    kind = "websocket",
                    reason = "principal_changed",
                    "WebSocket session closed"
                );
                false
            }
            HubEvent::Resync { document_id, mode } => {
                let key = (document_id, mode.clone());
                if !self.subscriptions.contains_key(&key) {
                    return true;
                }
                if let Err(error) = revalidate_document_access(
                    self.state,
                    socket,
                    self.principal,
                    self.subscriptions,
                    document_id,
                )
                .await
                {
                    tracing::debug!(
                        error = &error as &dyn std::error::Error,
                        "Document access revalidation failed before resync"
                    );
                    return false;
                }
                self.release_if_left(document_id);
                if !self.subscriptions.contains_key(&key) {
                    return true;
                }
                let previous_epoch = self
                    .subscriptions
                    .get(&key)
                    .map_or(0, |subscription| subscription.snapshot_epoch);
                match resync(self.state, socket, document_id, mode, previous_epoch).await {
                    Ok((event_id, snapshot_epoch)) => {
                        if let Some(subscription) = self.subscriptions.get_mut(&key) {
                            subscription.holds_through(event_id);
                            subscription.snapshot_epoch = snapshot_epoch;
                        }
                        true
                    }
                    Err(error) => {
                        tracing::debug!(
                            error = &error as &dyn std::error::Error,
                            "WebSocket resync failed"
                        );
                        false
                    }
                }
            }
            event => {
                if matches!(event, HubEvent::NotificationsChanged { .. }) {
                    *self.last_notifications_snapshot = None;
                }
                if let HubEvent::Update {
                    document_id,
                    mode,
                    event: update,
                } = &event
                    && let Some(subscription) =
                        self.subscriptions.get_mut(&(*document_id, mode.clone()))
                {
                    if subscription.already_holds(update.id) {
                        return true;
                    }
                    if let Some(epoch) = update.reset_epoch() {
                        subscription.snapshot_epoch = epoch;
                    }
                }
                match relay_hub_event(socket, event).await {
                    Ok(()) => true,
                    Err(error) => {
                        tracing::debug!(
                            error = &error as &dyn std::error::Error,
                            "WebSocket send failed"
                        );
                        false
                    }
                }
            }
        }
    }

    pub(super) async fn send_full_user_refresh(&mut self, socket: &mut WebSocket) -> bool {
        let Some(user_id) = self.actor_id else {
            return true;
        };
        drain_pending_notifications(self.state).await;
        let relations = match effective_relations(self.state, self.principal).await {
            Ok(relations) => relations,
            Err(error) => {
                tracing::debug!(
                    error = &error as &dyn std::error::Error,
                    "Failed to load relations for notification refresh"
                );
                return true;
            }
        };
        *self.last_relations = relations;
        let (notifications_page, recurring) = match tokio::try_join!(
            load_user_notifications_page(
                self.state,
                self.principal,
                user_id,
                Some(self.last_relations.as_slice()),
                None,
                WS_NOTIFICATIONS_PAGE_LIMIT,
            ),
            load_user_recurring_tasks(
                self.state,
                self.principal,
                user_id,
                self.user_groups,
                self.last_relations.as_slice(),
                KnownReadCursor::Unknown,
                DEFAULT_RECURRING_TASKS_LIMIT,
            ),
        ) {
            Ok(loaded) => loaded,
            Err(error) => {
                tracing::debug!(
                    error = &error as &dyn std::error::Error,
                    "Failed to reload notifications and recurring tasks"
                );
                return true;
            }
        };
        let mut writer = FrameWriter::new();
        let snapshot_msg = match notifications_snapshot_message(&notifications_page) {
            Ok(msg) => msg,
            Err(error) => {
                tracing::debug!(%error, "Failed to serialize notifications snapshot");
                return true;
            }
        };
        let recurring_msg = match recurring_tasks_message(&recurring) {
            Ok(msg) => msg,
            Err(error) => {
                tracing::debug!(%error, "Failed to serialize recurring tasks");
                return true;
            }
        };
        if writer.message(&snapshot_msg).is_err() || writer.message(&recurring_msg).is_err() {
            return false;
        }
        *self.last_notifications_snapshot = Some(notifications_page);
        *self.last_recurring_tasks = Some(recurring.tasks);
        send_frame(socket, writer.finish()).await.is_ok()
    }

    async fn handle_notifications_refresh(&mut self, socket: &mut WebSocket, force: bool) -> bool {
        let Some(user_id) = self.actor_id else {
            return true;
        };
        drain_pending_notifications(self.state).await;
        let notifications_page = match load_user_notifications_page(
            self.state,
            self.principal,
            user_id,
            Some(self.last_relations.as_slice()),
            None,
            WS_NOTIFICATIONS_PAGE_LIMIT,
        )
        .await
        {
            Ok(page) => page,
            Err(error) => {
                tracing::debug!(
                    error = &error as &dyn std::error::Error,
                    "Failed to reload notifications snapshot"
                );
                return true;
            }
        };
        if !force && self.last_notifications_snapshot.as_ref() == Some(&notifications_page) {
            return true;
        }
        let msg = match notifications_snapshot_message(&notifications_page) {
            Ok(msg) => msg,
            Err(error) => {
                tracing::debug!(%error, "Failed to serialize notifications snapshot");
                return true;
            }
        };
        *self.last_notifications_snapshot = Some(notifications_page);
        send_ws_message(socket, &msg).await.is_ok()
    }

    async fn handle_recurring_tasks_refresh(&mut self, socket: &mut WebSocket) -> bool {
        let Some(user_id) = self.actor_id else {
            return true;
        };
        let recurring = match load_user_recurring_tasks(
            self.state,
            self.principal,
            user_id,
            self.user_groups,
            self.last_relations.as_slice(),
            KnownReadCursor::Unknown,
            DEFAULT_RECURRING_TASKS_LIMIT,
        )
        .await
        {
            Ok(data) => data,
            Err(error) => {
                tracing::debug!(
                    error = &error as &dyn std::error::Error,
                    "Failed to reload recurring tasks"
                );
                return true;
            }
        };
        if self.last_recurring_tasks.as_ref() == Some(&recurring.tasks) {
            return true;
        }
        let msg = match recurring_tasks_message(&recurring) {
            Ok(msg) => msg,
            Err(error) => {
                tracing::debug!(%error, "Failed to serialize recurring tasks");
                return true;
            }
        };
        *self.last_recurring_tasks = Some(recurring.tasks);
        send_ws_message(socket, &msg).await.is_ok()
    }

    async fn sync_user_state_if_changed(&mut self, socket: &mut WebSocket) -> bool {
        let Some(user_id) = self.actor_id else {
            return true;
        };
        let (notifications_page, recurring) = match tokio::try_join!(
            load_user_notifications_page(
                self.state,
                self.principal,
                user_id,
                Some(self.last_relations.as_slice()),
                None,
                WS_NOTIFICATIONS_PAGE_LIMIT,
            ),
            load_user_recurring_tasks(
                self.state,
                self.principal,
                user_id,
                self.user_groups,
                self.last_relations.as_slice(),
                KnownReadCursor::Unknown,
                DEFAULT_RECURRING_TASKS_LIMIT,
            ),
        ) {
            Ok(loaded) => loaded,
            Err(error) => {
                tracing::debug!(
                    error = &error as &dyn std::error::Error,
                    "Failed to sync notifications and recurring tasks after access change"
                );
                return true;
            }
        };
        let mut writer = FrameWriter::new();
        if self.last_notifications_snapshot.as_ref() != Some(&notifications_page) {
            if let Ok(msg) = notifications_snapshot_message(&notifications_page)
                && writer.message(&msg).is_err()
            {
                return false;
            }
            *self.last_notifications_snapshot = Some(notifications_page);
        }
        if self.last_recurring_tasks.as_ref() != Some(&recurring.tasks) {
            if let Ok(msg) = recurring_tasks_message(&recurring)
                && writer.message(&msg).is_err()
            {
                return false;
            }
            *self.last_recurring_tasks = Some(recurring.tasks);
        }
        if writer.is_empty() {
            return true;
        }
        send_frame(socket, writer.finish()).await.is_ok()
    }
}
struct SubscribeRequest {
    document_id: DocumentId,
    mode: WsSubscriptionMode,
    state_vector: Bytes,
    epoch: i64,
    refusal: Option<String>,
}
fn refuse(
    requests: &mut [SubscribeRequest],
    refused: impl Fn(&SubscribeRequest) -> bool,
    message: &str,
) {
    for request in requests {
        if request.refusal.is_none() && refused(request) {
            request.refusal = Some(message.to_string());
        }
    }
}
fn invalid_subscription(mode: &WsSubscriptionMode) -> Option<String> {
    let WsSubscriptionMode::Sections { sections } = mode else {
        return None;
    };
    if sections.is_empty() {
        return Some("At least one section is required".to_string());
    }
    sections
        .iter()
        .any(|section| section.trim().is_empty())
        .then(|| "Section name must not be empty".to_string())
}
struct Readable {
    metas: Vec<DocumentMeta>,
    can_write: bool,
    deleted: bool,
}
const MAX_PERMISSION_FENCE_ATTEMPTS: usize = 3;

async fn start_subscriptions(
    state: &AppState,
    principal: &AccessPrincipal,
    events_tx: &tokio::sync::mpsc::Sender<HubEvent>,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    requests: &mut [SubscribeRequest],
) -> Result<HashMap<DocumentId, LoadedDocument>, HandlerError> {
    let repository = &state.dependencies.document_repository;
    let access_repository = &state.dependencies.access_repository;
    let mut wanted = Vec::new();
    let mut seen = HashSet::new();
    for request in requests.iter().filter(|request| request.refusal.is_none()) {
        if seen.insert(request.document_id) {
            wanted.push(request.document_id);
        }
    }
    if wanted.is_empty() {
        return Ok(HashMap::new());
    }
    for _ in 0..MAX_PERMISSION_FENCE_ATTEMPTS {
        let generation_before = access_repository.permission_generation().await?;
        let (summary_rows, relations) = tokio::try_join!(
            repository.get_document_summaries(&wanted),
            effective_relations(state, principal),
        )?;
        let mut summaries: HashMap<DocumentId, DocumentSummary> = summary_rows
            .into_iter()
            .map(|summary| (summary.id, summary))
            .collect();
        let found: Vec<DocumentSummary> = wanted
            .iter()
            .filter_map(|id| summaries.remove(id))
            .collect();
        let (control, chains) =
            document_access_contexts_with_relations(state, principal, &found, relations).await?;
        let mut readable = HashMap::with_capacity(found.len());
        for (summary, metas) in found.iter().zip(chains) {
            let deleted = summary.deleted_at.is_some();
            let access = effective_access(principal, control.document_access(&metas[0]), deleted);
            if access.can_read() {
                readable.insert(
                    summary.id,
                    Readable {
                        metas,
                        can_write: access.can_write(),
                        deleted,
                    },
                );
            }
        }
        let mut listening = HashMap::new();
        for request in requests.iter().filter(|request| {
            request.refusal.is_none() && readable.contains_key(&request.document_id)
        }) {
            let key = (request.document_id, request.mode.clone());
            if subscriptions.contains_key(&key) || listening.contains_key(&key) {
                continue;
            }
            let document_id = request.document_id;
            listening.insert(
                key,
                (
                    subscribe_updates(state, document_id),
                    subscribe_awareness(state, document_id),
                    subscribe_access_events(state, access_document_key(document_id)),
                ),
            );
        }
        let readable_ids: Vec<DocumentId> = wanted
            .iter()
            .copied()
            .filter(|id| readable.contains_key(id))
            .collect();
        let mut loaded = HashMap::with_capacity(readable_ids.len());
        let mut failed = HashMap::new();
        let mut known: HashMap<DocumentId, Option<(&Bytes, i64)>> = HashMap::new();
        for request in requests.iter().filter(|request| {
            request.refusal.is_none() && readable.contains_key(&request.document_id)
        }) {
            let named = (!request.state_vector.is_empty()
                && !matches!(request.mode, WsSubscriptionMode::Sections { .. }))
            .then_some((&request.state_vector, request.epoch));
            known
                .entry(request.document_id)
                .and_modify(|held| {
                    if *held != named {
                        *held = None;
                    }
                })
                .or_insert(named);
        }
        let known: HashMap<DocumentId, KnownDocumentState> = known
            .into_iter()
            .filter_map(|(id, state)| {
                let (vector, snapshot_epoch) = state?;
                Some((
                    id,
                    KnownDocumentState {
                        state_vector: vector.to_vec(),
                        snapshot_epoch,
                    },
                ))
            })
            .collect();
        for (document_id, document) in repository
            .load_documents_since(&readable_ids, &known)
            .await?
        {
            match document {
                Ok(document) => {
                    loaded.insert(document_id, document);
                }
                Err(error) => {
                    failed.insert(document_id, HandlerError::from(error).into_client_message());
                }
            }
        }
        let generation_after = access_repository.permission_generation().await?;
        if generation_after != generation_before {
            continue;
        }
        refuse(
            requests,
            |request| !readable.contains_key(&request.document_id),
            "Document not found",
        );
        for request in requests.iter_mut() {
            if request.refusal.is_none()
                && let Some(message) = failed.get(&request.document_id)
            {
                request.refusal = Some(message.clone());
            }
        }
        refuse(
            requests,
            |request| !loaded.contains_key(&request.document_id),
            "Document not found",
        );
        let checked = Instant::now();
        let revision = super::next_meta_revision();
        for ((document_id, mode), (updates, awareness, access_events)) in listening {
            let (Some(document), Some(readable)) =
                (loaded.get(&document_id), readable.get(&document_id))
            else {
                continue;
            };
            let task = spawn_subscription_task(
                events_tx.clone(),
                document_id,
                mode.clone(),
                document.last_event_id,
                updates,
                awareness,
                access_events,
            );
            subscriptions.insert(
                (document_id, mode.clone()),
                Subscription {
                    document_id,
                    mode,
                    can_write: readable.can_write,
                    deleted: readable.deleted,
                    last_access_check: checked,
                    permission_generation: generation_before,
                    metas_updated_at: checked,
                    metas_revision: revision,
                    metas: readable.metas.clone(),
                    task,
                    state_through: document.last_event_id,
                    snapshot_epoch: document.snapshot_epoch,
                },
            );
        }
        return Ok(loaded);
    }
    refuse(requests, |_| true, "Document not found");
    Ok(HashMap::new())
}
fn subscription_frames(
    document_id: DocumentId,
    mode: &WsSubscriptionMode,
    loaded: &LoadedDocument,
) -> Result<Vec<Bytes>, String> {
    let mut head = FrameWriter::new();
    head.message(&WsServerMessage::Subscribed {
        document_id,
        scope: mode.scope(),
        last_event_id: loaded.last_event_id,
        sections: match mode {
            WsSubscriptionMode::Sections { sections } => Some(sections.clone()),
            _ => None,
        },
        since: loaded.is_since(),
        epoch: loaded.snapshot_epoch,
    })?;
    match mode {
        WsSubscriptionMode::Stream | WsSubscriptionMode::Document => {
            frames_with_update(head, document_id, loaded.state())
        }
        WsSubscriptionMode::Sections { sections } => {
            for change in initial_section_values_from_loaded(loaded, sections)? {
                head.message(&section_event(document_id, loaded.last_event_id, change))?;
            }
            Ok(vec![head.finish()])
        }
    }
}

pub(in crate::controller) fn spawn_subscription_task(
    events: tokio::sync::mpsc::Sender<HubEvent>,
    document_id: DocumentId,
    mode: WsSubscriptionMode,
    after_event_id: i64,
    mut updates: broadcast::Receiver<Arc<PublishedUpdate>>,
    mut awareness: broadcast::Receiver<AwarenessEvent>,
    mut access: broadcast::Receiver<AccessEvent>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                event = updates.recv() => match event {
                    Ok(event) if event.id <= after_event_id => {}
                    Ok(event) => {
                        if events
                            .send(HubEvent::Update {
                                document_id,
                                mode: mode.clone(),
                                event,
                            })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        if events
                            .send(HubEvent::Resync {
                                document_id,
                                mode: mode.clone(),
                            })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                },
                message = awareness.recv() => match message {
                    Ok(event) => {
                        if events
                            .send(HubEvent::Awareness { document_id, event })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => break,
                },
                event = access.recv() => match event {
                    Ok(AccessEvent::DocumentChanged)
                    | Err(broadcast::error::RecvError::Lagged(_)) => {
                        if events
                            .send(HubEvent::AccessChanged {
                                document_id: Some(document_id),
                                relations: None,
                            })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Ok(
                        AccessEvent::Relations(_)
                        | AccessEvent::Revoked { .. }
                        | AccessEvent::SessionEnded { .. },
                    ) => {}
                    Err(broadcast::error::RecvError::Closed) => break,
                },
            }
        }
    })
}
async fn resync(
    state: &AppState,
    socket: &mut WebSocket,
    document_id: DocumentId,
    mode: WsSubscriptionMode,
    previous_epoch: i64,
) -> Result<(i64, i64), HandlerError> {
    let loaded = state
        .dependencies
        .document_repository
        .load_document(document_id)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    let mut head = FrameWriter::new();
    let epoch_changed = loaded.snapshot_epoch != previous_epoch;
    let frames = match mode {
        WsSubscriptionMode::Stream => {
            if epoch_changed {
                head.message(&WsServerMessage::DocumentReset {
                    document_id,
                    id: loaded.last_event_id,
                    actor_id: None,
                    created_at: None,
                    epoch: loaded.snapshot_epoch,
                })?;
            }
            frames_with_update(head, document_id, loaded.state())?
        }
        WsSubscriptionMode::Document => {
            if epoch_changed {
                head.message(&WsServerMessage::DocumentReset {
                    document_id,
                    id: loaded.last_event_id,
                    actor_id: None,
                    created_at: None,
                    epoch: loaded.snapshot_epoch,
                })?;
            } else {
                head.message(&WsServerMessage::DocumentEvent {
                    document_id,
                    id: loaded.last_event_id,
                    actor_id: None,
                    created_at: None,
                    resync: true,
                })?;
            }
            frames_with_update(head, document_id, loaded.state())?
        }
        WsSubscriptionMode::Sections { sections } => {
            for change in initial_section_values_from_loaded(&loaded, &sections)? {
                head.message(&section_event(document_id, loaded.last_event_id, change))?;
            }
            if head.is_empty() {
                Vec::new()
            } else {
                vec![head.finish()]
            }
        }
    };
    send_frames(socket, frames).await?;
    Ok((loaded.last_event_id, loaded.snapshot_epoch))
}

async fn relay_hub_event(socket: &mut WebSocket, event: HubEvent) -> Result<(), HandlerError> {
    match event {
        HubEvent::Update {
            document_id,
            mode,
            event,
        } => match mode {
            WsSubscriptionMode::Stream => Ok(send_frames(socket, event.stream_frames()?).await?),
            WsSubscriptionMode::Document => {
                Ok(send_frames(socket, event.document_frames()?).await?)
            }
            WsSubscriptionMode::Sections { sections } => {
                let mut writer = FrameWriter::new();
                for change in event
                    .section_changes
                    .iter()
                    .filter(|change| sections.contains(&change.section))
                {
                    writer.section_event(
                        document_id,
                        event.id,
                        &change.section,
                        change.value.as_ref(),
                    )?;
                }
                if !writer.is_empty() {
                    send_frame(socket, writer.finish()).await?;
                }
                Ok(())
            }
        },
        HubEvent::Awareness { document_id, event } => match event {
            AwarenessEvent::Update(frame) => Ok(send_frame(socket, frame).await?),
            AwarenessEvent::Request => Ok(send_ws_message(
                socket,
                &WsServerMessage::AwarenessRequest { document_id },
            )
            .await?),
        },
        HubEvent::NotificationsChanged {
            notification,
            read_cursor,
        } => Ok(send_ws_message(
            socket,
            &WsServerMessage::NotificationsChanged {
                notification,
                read_cursor,
            },
        )
        .await?),
        HubEvent::Resync { .. }
        | HubEvent::AccessChanged { .. }
        | HubEvent::NotificationsRefresh { .. }
        | HubEvent::RecurringTasksRefresh
        | HubEvent::Revoked => Ok(()),
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub(in crate::controller) fn initial_section_values(
    document: &CrdtDocument,
    sections: &[String],
) -> Result<Vec<DocumentSectionChange>, String> {
    let mut seen = HashSet::new();
    let mut values = Vec::with_capacity(sections.len());
    for section in sections {
        if !seen.insert(section.clone()) {
            continue;
        }
        values.push(DocumentSectionChange {
            section: section.clone(),
            value: document
                .get_section(section)
                .map_err(|error| error.to_string())?,
        });
    }
    Ok(values)
}

fn initial_section_values_from_loaded(
    loaded: &LoadedDocument,
    sections: &[String],
) -> Result<Vec<DocumentSectionChange>, String> {
    let mut seen = HashSet::new();
    let mut values = Vec::with_capacity(sections.len());
    for section in sections {
        if !seen.insert(section.clone()) {
            continue;
        }
        values.push(DocumentSectionChange {
            section: section.clone(),
            value: loaded
                .get_section(section)
                .map_err(|error| error.to_string())?,
        });
    }
    Ok(values)
}
