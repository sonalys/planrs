mod subscribe;
mod writes;

#[cfg(test)]
pub(super) use self::subscribe::{initial_section_values, spawn_subscription_task};
pub(super) use self::writes::{Persisted, publish_folder_access_change, publish_outcome};
#[cfg(test)]
pub(super) use self::writes::{
    evaluate_access_relations, persist_update, process_ws_message, write_check_batch,
};

use self::subscribe::{
    notifications_snapshot_message, recurring_tasks_message, spawn_access_task,
    spawn_notifications_task, spawn_recurring_tasks_task,
};
use self::writes::handle_ws_command;
use super::access::{AccessPrincipal, effective_relations};
use super::error::HandlerError;
use super::events::{
    HubEvent, access_subject_key, release_all_awareness, release_awareness,
    subscribe_access_events, subscribe_notifications, subscribe_recurring_tasks,
};
use super::notifications::{
    NotificationPageData, WS_NOTIFICATIONS_PAGE_LIMIT, load_user_notifications_page,
};
use super::push::{
    DEFAULT_RECURRING_TASKS_LIMIT, KnownReadCursor, UserRecurringTask, load_user_recurring_tasks,
};
use super::router::AppState;
use super::session::{AuthenticatedUser, ENDED_SESSION_CLOSE_CODE, EndedSession, SessionHash};
use super::ws_protocol::{
    FrameWriter, MAX_CLIENT_FRAME, UpdateAssembler, WIRE_MISMATCH_CLOSE_CODE, WIRE_VERSION,
    WsClientMessage, WsServerMessage, WsSubscriptionMode, client_messages, send_error, send_frame,
};
use crate::{
    auth::{AccessRelation, DocumentMeta},
    ports::{
        pool_demand::SessionDemandGuard,
        repository::{DocumentId, UserId},
    },
};
use axum::{
    extract::{
        Extension, RawQuery, State,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    response::{IntoResponse, Response},
};
use bytes::Bytes;
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tracing::Instrument;
use uuid::Uuid;
pub(super) const MAX_SUBSCRIBE_BATCH: usize = 256;
const WRITE_CHECK_WINDOW: Duration = Duration::from_secs(2);
pub(super) const MAX_WRITE_CHECK_BATCH: usize = 256;

#[cfg(test)]
static WRITE_CHECK_WINDOW_OVERRIDES: std::sync::LazyLock<
    std::sync::RwLock<HashMap<DocumentId, Duration>>,
> = std::sync::LazyLock::new(|| std::sync::RwLock::new(HashMap::new()));

#[cfg(test)]
pub(super) struct WriteCheckWindowGuard {
    document_ids: Vec<DocumentId>,
}

#[cfg(test)]
impl Drop for WriteCheckWindowGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = WRITE_CHECK_WINDOW_OVERRIDES.write() {
            for id in &self.document_ids {
                map.remove(id);
            }
        }
    }
}

#[cfg(test)]
pub(super) fn override_write_check_window(
    document_ids: impl IntoIterator<Item = DocumentId>,
    window: Duration,
) -> WriteCheckWindowGuard {
    let ids: Vec<DocumentId> = document_ids.into_iter().collect();
    if let Ok(mut map) = WRITE_CHECK_WINDOW_OVERRIDES.write() {
        for &id in &ids {
            map.insert(id, window);
        }
    }
    WriteCheckWindowGuard { document_ids: ids }
}

#[cfg(test)]
fn write_check_window_for(document_id: DocumentId) -> Duration {
    WRITE_CHECK_WINDOW_OVERRIDES
        .read()
        .ok()
        .and_then(|map| map.get(&document_id).copied())
        .unwrap_or(WRITE_CHECK_WINDOW)
}

#[cfg(not(test))]
fn write_check_window_for(_document_id: DocumentId) -> Duration {
    WRITE_CHECK_WINDOW
}

static NEXT_META_REVISION: AtomicU64 = AtomicU64::new(1);

pub(super) fn next_meta_revision() -> u64 {
    NEXT_META_REVISION.fetch_add(1, Ordering::Relaxed)
}

pub(super) struct Subscription {
    document_id: DocumentId,
    mode: WsSubscriptionMode,
    can_write: bool,
    deleted: bool,
    last_access_check: Instant,
    permission_generation: i64,
    metas_updated_at: Instant,
    metas_revision: u64,
    metas: Vec<DocumentMeta>,
    task: tokio::task::JoinHandle<()>,
    state_through: i64,
    snapshot_epoch: i64,
}

impl Subscription {
    #[cfg(test)]
    pub(super) fn for_test(state_through: i64) -> Self {
        let now = Instant::now();
        Self {
            document_id: DocumentId::new(),
            mode: WsSubscriptionMode::Stream,
            can_write: false,
            deleted: false,
            last_access_check: now,
            permission_generation: 1,
            metas_updated_at: now,
            metas_revision: next_meta_revision(),
            metas: Vec::new(),
            task: tokio::spawn(async {}),
            state_through,
            snapshot_epoch: 0,
        }
    }
    #[cfg(test)]
    pub(super) fn checked_for_test(
        document_id: DocumentId,
        mode: WsSubscriptionMode,
        can_write: bool,
        last_access_check: Instant,
    ) -> Self {
        Self {
            document_id,
            mode,
            can_write,
            last_access_check,
            metas_updated_at: last_access_check,
            ..Self::for_test(0)
        }
    }
    #[cfg(test)]
    pub(super) fn with_metas_for_test(
        document_id: DocumentId,
        mode: WsSubscriptionMode,
        can_write: bool,
        metas_updated_at: Instant,
        metas: Vec<DocumentMeta>,
    ) -> Self {
        Self {
            document_id,
            mode,
            can_write,
            last_access_check: metas_updated_at,
            metas_updated_at,
            metas,
            ..Self::for_test(0)
        }
    }
    fn check_due(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.last_access_check)
            >= write_check_window_for(self.document_id)
    }

    pub(super) fn already_holds(&self, event_id: i64) -> bool {
        event_id <= self.state_through
    }

    pub(super) fn holds_through(&mut self, event_id: i64) {
        self.state_through = self.state_through.max(event_id);
    }
}

#[tracing::instrument(name = "http.websocket_upgrade", skip_all)]
pub(super) async fn websocket(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    session: Option<Extension<SessionHash>>,
    ended: Option<Extension<EndedSession>>,
    RawQuery(query): RawQuery,
    ws: WebSocketUpgrade,
) -> Response {
    if wire_version(query.as_deref()) != Some(WIRE_VERSION) {
        return ws
            .on_upgrade(|mut socket| async move {
                let _ = socket
                    .send(Message::Close(Some(CloseFrame {
                        code: WIRE_MISMATCH_CLOSE_CODE,
                        reason: "wire version mismatch".into(),
                    })))
                    .await;
            })
            .into_response();
    }
    if ended.is_some() {
        return ws
            .on_upgrade(|mut socket| async move {
                let _ = socket
                    .send(Message::Close(Some(CloseFrame {
                        code: ENDED_SESSION_CLOSE_CODE,
                        reason: "session ended".into(),
                    })))
                    .await;
            })
            .into_response();
    }
    let principal = AccessPrincipal::from_extension(user.as_ref());
    let actor_id = user.as_ref().map(|Extension(user)| user.user_id);
    let user_groups = user
        .as_ref()
        .map_or_default(|Extension(user)| user.groups.clone());
    let session = session.map(|Extension(session)| session);
    ws.max_message_size(MAX_CLIENT_FRAME)
        .max_frame_size(MAX_CLIENT_FRAME)
        .on_upgrade(move |socket| {
            websocket_session(socket, state, principal, actor_id, user_groups, session)
        })
        .into_response()
}
fn wire_version(query: Option<&str>) -> Option<u32> {
    query?
        .split('&')
        .find_map(|pair| pair.strip_prefix("wire="))
        .and_then(|version| version.parse().ok())
}

#[tracing::instrument(
    name = "websocket.session",
    skip(socket, state, principal, user_groups, session),
    fields(actor_id = ?actor_id, session_id = tracing::field::Empty)
)]
async fn websocket_session(
    socket: WebSocket,
    state: Arc<AppState>,
    principal: AccessPrincipal,
    actor_id: Option<UserId>,
    user_groups: Vec<String>,
    session: Option<SessionHash>,
) {
    let _pool_demand = SessionDemandGuard::acquire(state.dependencies.pool_demand.as_ref());
    let session_id = Uuid::now_v7().to_string();
    tracing::Span::current().record("session_id", session_id.as_str());
    let started = Instant::now();
    tracing::info!(
        target: "session",
        event = "session.opened",
        kind = "websocket",
        session_id = %session_id,
        actor_id = ?actor_id,
        subject_id = %principal.subject_id,
        "WebSocket session opened"
    );
    let result = run_websocket_session(
        socket,
        state,
        principal.clone(),
        actor_id,
        user_groups,
        session,
        &session_id,
    )
    .await;
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    match result {
        Ok(()) => tracing::info!(
            target: "session",
            event = "session.closed",
            kind = "websocket",
            session_id = %session_id,
            actor_id = ?actor_id,
            subject_id = %principal.subject_id,
            duration_ms,
            "WebSocket session closed"
        ),
        Err(error) => tracing::error!(
            target: "session",
            event = "session.closed",
            kind = "websocket",
            session_id = %session_id,
            actor_id = ?actor_id,
            subject_id = %principal.subject_id,
            duration_ms,
            error = &error as &dyn std::error::Error,
            "WebSocket session closed with error"
        ),
    }
}

async fn run_websocket_session(
    mut socket: WebSocket,
    state: Arc<AppState>,
    principal: AccessPrincipal,
    actor_id: Option<UserId>,
    user_groups: Vec<String>,
    session: Option<SessionHash>,
    session_id: &str,
) -> Result<(), HandlerError> {
    let (events_tx, mut events_rx) = tokio::sync::mpsc::channel::<HubEvent>(512);
    let mut subscriptions: HashMap<(DocumentId, WsSubscriptionMode), Subscription> = HashMap::new();
    let mut assemblers: HashMap<DocumentId, UpdateAssembler> = HashMap::new();
    let access_events = subscribe_access_events(&state, access_subject_key(&principal.subject_id));
    let notification_events = actor_id.map(|user_id| subscribe_notifications(&state, user_id));
    let recurring_tasks_events = actor_id.map(|_| subscribe_recurring_tasks(&state));
    if let Some(SessionHash(hash)) = &session {
        let live = state
            .dependencies
            .session_repository
            .get_session_user(hash)
            .await?;
        if live.is_none() {
            let _ = socket
                .send(Message::Close(Some(CloseFrame {
                    code: ENDED_SESSION_CLOSE_CODE,
                    reason: "session ended".into(),
                })))
                .await;
            return Ok(());
        }
    }
    let initial_relations = match effective_relations(&state, &principal).await {
        Ok(relations) => relations,
        Err(error) => return Err(error.into()),
    };
    let mut last_relations = initial_relations.clone();
    let mut last_notifications_snapshot: Option<NotificationPageData> = None;
    let mut last_recurring_tasks: Option<Vec<UserRecurringTask>> = None;
    let mut initial_writer = FrameWriter::new();
    initial_writer.message(&WsServerMessage::AccessChanged {
        relations: initial_relations,
    })?;
    if let Some(user_id) = actor_id {
        let (notifications_page, recurring) = tokio::try_join!(
            load_user_notifications_page(
                &state,
                &principal,
                user_id,
                Some(&last_relations),
                None,
                WS_NOTIFICATIONS_PAGE_LIMIT,
            ),
            load_user_recurring_tasks(
                &state,
                &principal,
                user_id,
                &user_groups,
                &last_relations,
                KnownReadCursor::Unknown,
                DEFAULT_RECURRING_TASKS_LIMIT,
            ),
        )?;
        initial_writer.message(&notifications_snapshot_message(&notifications_page)?)?;
        initial_writer.message(&recurring_tasks_message(&recurring)?)?;
        last_notifications_snapshot = Some(notifications_page);
        last_recurring_tasks = Some(recurring.tasks);
    }
    send_frame(&mut socket, initial_writer.finish()).await?;
    let access_task = spawn_access_task(
        state.clone(),
        &principal,
        session,
        access_events,
        events_tx.clone(),
    );
    let notifications_task =
        notification_events.map(|rx| spawn_notifications_task(rx, events_tx.clone()));
    let recurring_tasks_task = actor_id
        .zip(recurring_tasks_events)
        .map(|(user_id, rx)| spawn_recurring_tasks_task(user_id, rx, events_tx.clone()));

    let result: Result<(), HandlerError> = loop {
        tokio::select! {
            incoming = socket.recv() => {
                let Some(incoming) = incoming else { break Ok(()) };
                match incoming {
                    Ok(Message::Text(_)) => {
                        if send_error(&mut socket, None, "Invalid message: text frames are not supported".to_string())
                            .await
                            .is_err()
                        {
                            break Ok(());
                        }
                    }
                    Ok(Message::Binary(frame)) => {
                        let mut session = WsSession {
                            session_id,
                            state: &state,
                            state_arc: &state,
                            principal: &principal,
                            actor_id,
                            user_groups: &user_groups,
                            events_tx: &events_tx,
                            subscriptions: &mut subscriptions,
                            assemblers: &mut assemblers,
                            last_relations: &mut last_relations,
                            last_notifications_snapshot: &mut last_notifications_snapshot,
                            last_recurring_tasks: &mut last_recurring_tasks,
                        };
                        let keep_open = session.handle_frame(&mut socket, frame).await;
                        if !keep_open {
                            break Ok(());
                        }
                    }
                    Ok(Message::Ping(payload)) => {
                        if socket.send(Message::Pong(payload)).await.is_err() {
                            break Ok(());
                        }
                    }
                    Err(_) | Ok(Message::Close(_)) => break Ok(()),
                    Ok(Message::Pong(_)) => {}
                }
            }
            event = events_rx.recv() => {
                let Some(event) = event else { break Ok(()) };
                let span = ws_event_span(session_id, actor_id, &event);
                let mut session = WsSession {
                    session_id,
                    state: &state,
                    state_arc: &state,
                    principal: &principal,
                    actor_id,
                    user_groups: &user_groups,
                    events_tx: &events_tx,
                    subscriptions: &mut subscriptions,
                    assemblers: &mut assemblers,
                    last_relations: &mut last_relations,
                    last_notifications_snapshot: &mut last_notifications_snapshot,
                    last_recurring_tasks: &mut last_recurring_tasks,
                };
                let keep_open = match span {
                    Some(span) => {
                        session
                            .handle_event(&mut socket, event)
                            .instrument(span)
                            .await
                    }
                    None => session.handle_event(&mut socket, event).await,
                };
                if !keep_open {
                    break Ok(());
                }
            }
        }
    };
    access_task.abort();
    if let Some(task) = notifications_task {
        task.abort();
    }
    if let Some(task) = recurring_tasks_task {
        task.abort();
    }
    for subscription in subscriptions.values() {
        subscription.task.abort();
    }
    release_all_awareness(&state, session_id);
    result
}

struct WsSession<'a> {
    session_id: &'a str,
    state: &'a AppState,
    state_arc: &'a Arc<AppState>,
    principal: &'a AccessPrincipal,
    actor_id: Option<UserId>,
    user_groups: &'a [String],
    events_tx: &'a tokio::sync::mpsc::Sender<HubEvent>,
    subscriptions: &'a mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    assemblers: &'a mut HashMap<DocumentId, UpdateAssembler>,
    last_relations: &'a mut Vec<AccessRelation>,
    last_notifications_snapshot: &'a mut Option<NotificationPageData>,
    last_recurring_tasks: &'a mut Option<Vec<UserRecurringTask>>,
}

pub(super) fn ws_message_span(
    session_id: &str,
    actor_id: Option<UserId>,
    kind: &str,
    document_id: Option<DocumentId>,
    bytes: usize,
) -> tracing::Span {
    tracing::info_span!(
        parent: None,
        "ws.message",
        session_id = %session_id,
        actor_id = ?actor_id,
        kind = %kind,
        document_id = ?document_id,
        bytes,
    )
}
fn ws_subscribe_span(
    session_id: &str,
    actor_id: Option<UserId>,
    bytes: usize,
    subscriptions: usize,
) -> tracing::Span {
    tracing::info_span!(
        parent: None,
        "ws.message",
        session_id = %session_id,
        actor_id = ?actor_id,
        kind = "subscribe",
        bytes,
        subscriptions,
    )
}

pub(super) fn message_span(
    session_id: &str,
    actor_id: Option<UserId>,
    message: &WsClientMessage,
    bytes: usize,
) -> Option<tracing::Span> {
    (!message.is_awareness()).then(|| {
        ws_message_span(
            session_id,
            actor_id,
            message.kind_name(),
            message.document_id(),
            bytes,
        )
    })
}

pub(super) fn ws_event_span(
    session_id: &str,
    actor_id: Option<UserId>,
    event: &HubEvent,
) -> Option<tracing::Span> {
    let (kind, document_id) = match event {
        HubEvent::Update { .. } | HubEvent::Awareness { .. } => return None,
        HubEvent::Resync { document_id, .. } => ("resync", Some(*document_id)),
        HubEvent::AccessChanged { document_id, .. } => ("access_changed", *document_id),
        HubEvent::NotificationsChanged { .. } => ("notifications_changed", None),
        HubEvent::NotificationsRefresh { .. } => ("notifications_refresh", None),
        HubEvent::RecurringTasksRefresh => ("recurring_tasks_refresh", None),
        HubEvent::Revoked => ("revoked", None),
    };
    Some(tracing::info_span!(
        parent: None,
        "ws.event",
        session_id = %session_id,
        actor_id = ?actor_id,
        kind = %kind,
        document_id = ?document_id,
    ))
}

impl WsSession<'_> {
    fn subscribes_to(&self, document_id: DocumentId) -> bool {
        self.subscriptions
            .values()
            .any(|subscription| subscription.document_id == document_id)
    }
    fn release_if_left(&self, document_id: DocumentId) {
        if !self.subscribes_to(document_id) {
            release_awareness(self.state, self.session_id, document_id);
        }
    }
    async fn handle_frame(&mut self, socket: &mut WebSocket, frame: Bytes) -> bool {
        let mut messages = client_messages(frame).peekable();
        while let Some(item) = messages.next() {
            let keep_open = match item {
                Err(error) => {
                    return send_error(socket, None, format!("Invalid message: {error}"))
                        .await
                        .is_ok();
                }
                Ok((
                    WsClientMessage::Subscribe {
                        document_id,
                        mode,
                        state_vector,
                        epoch,
                    },
                    bytes,
                )) => {
                    let mut requests = vec![(document_id, mode, state_vector, epoch)];
                    let mut bytes = bytes;
                    while requests.len() < MAX_SUBSCRIBE_BATCH
                        && let Some(Ok((
                            WsClientMessage::Subscribe {
                                document_id,
                                mode,
                                state_vector,
                                epoch,
                            },
                            more,
                        ))) = messages.next_if(|item| {
                            matches!(item, Ok((WsClientMessage::Subscribe { .. }, _)))
                        })
                    {
                        requests.push((document_id, mode, state_vector, epoch));
                        bytes += more;
                    }
                    let span =
                        ws_subscribe_span(self.session_id, self.actor_id, bytes, requests.len());
                    self.activate_subscriptions(socket, requests)
                        .instrument(span)
                        .await
                }
                Ok((
                    WsClientMessage::Update {
                        document_id,
                        payload,
                        epoch,
                    },
                    bytes,
                )) => {
                    let span = ws_message_span(
                        self.session_id,
                        self.actor_id,
                        "update",
                        Some(document_id),
                        bytes,
                    );
                    self.handle_update(socket, document_id, &payload, epoch)
                        .instrument(span)
                        .await
                }
                Ok((message, bytes)) => {
                    match message_span(self.session_id, self.actor_id, &message, bytes) {
                        Some(span) => {
                            self.dispatch_message(socket, message)
                                .instrument(span)
                                .await
                        }
                        None => self.dispatch_message(socket, message).await,
                    }
                }
            };
            if !keep_open {
                return false;
            }
        }
        true
    }

    async fn dispatch_message(&mut self, socket: &mut WebSocket, message: WsClientMessage) -> bool {
        match message {
            WsClientMessage::Subscribe {
                document_id,
                mode,
                state_vector,
                epoch,
            } => {
                return self
                    .activate_subscriptions(socket, vec![(document_id, mode, state_vector, epoch)])
                    .await;
            }
            WsClientMessage::Unsubscribe { document_id, mode } => {
                if let Some(subscription) = self.subscriptions.remove(&(document_id, mode)) {
                    subscription.task.abort();
                }
                if !self.subscribes_to(document_id) {
                    self.assemblers.remove(&document_id);
                    release_awareness(self.state, self.session_id, document_id);
                }
            }
            WsClientMessage::RefreshNotifications => {
                return self.send_full_user_refresh(socket).await;
            }
            command => {
                let command_document_id = command.document_id();
                if let Err(error) = handle_ws_command(
                    self.state_arc,
                    socket,
                    self.session_id,
                    self.principal,
                    self.subscriptions,
                    self.actor_id,
                    command,
                )
                .await
                    && send_error(socket, command_document_id, error.into_client_message())
                        .await
                        .is_err()
                {
                    return false;
                }
            }
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::wire_version;
    #[test]
    fn the_wire_version_is_the_first_wire_parameter() {
        assert_eq!(wire_version(None), None);
        assert_eq!(wire_version(Some("")), None);
        assert_eq!(wire_version(Some("wire=1")), Some(1));
        assert_eq!(wire_version(Some("theme=dark&wire=7")), Some(7));
        assert_eq!(wire_version(Some("wire=latest")), None);
        assert_eq!(wire_version(Some("wired=1")), None);
        assert_eq!(wire_version(Some("wire=1&wire=2")), Some(1));
        assert_eq!(wire_version(Some("wire=-1")), None);
    }
}
