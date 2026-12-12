//! Batched WebSocket subscriptions (DR-0053), relay tasks, resync, and
//! hub-event delivery for one connection.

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
            AccessEvent, AwarenessEvent, HubEvent, PublishedUpdate, access_document_key,
            subscribe_access_events, subscribe_awareness, subscribe_updates,
        },
        router::AppState,
        session::SessionHash,
        ws_protocol::{
            FramePacker, FrameWriter, WsServerMessage, WsSubscriptionMode, frames_with_update,
            section_event, send_frame, send_frames, send_ws_message,
        },
    },
    crdt::CrdtDocument,
    ports::repository::{DocumentId, DocumentSectionChange, DocumentSummary, LoadedDocument},
};
use axum::extract::ws::WebSocket;
use bytes::Bytes;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Instant,
};
use tokio::sync::broadcast;

/// Relays subject-level access events and session revocations onto the
/// session's event channel.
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
                // Another session of the account signed out (FR-AUTH-015).
                Ok(AccessEvent::SessionEnded { session: ended })
                    if session
                        .as_ref()
                        .is_none_or(|SessionHash(hash)| *hash != ended) => {}
                Ok(AccessEvent::Revoked { .. } | AccessEvent::SessionEnded { .. }) => {
                    let _ = events_tx.send(HubEvent::Revoked).await;
                    break;
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    // A revocation may have been among the dropped events:
                    // end the connection unless its session still resolves
                    // to the same account with the same groups.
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
                    // The relay fell behind and dropped snapshots, so read
                    // the current relations. When that fails, send nothing:
                    // an empty list would tell the client it lost all access.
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

impl WsSession<'_> {
    /// Answers consecutive `subscribe` messages of one frame as one batch
    /// (FR-WS-015, NFR-WS-005): every request is answered as if it came
    /// alone, in order, and the answers share frames. Returns whether the
    /// connection stays open.
    pub(super) async fn activate_subscriptions(
        &mut self,
        socket: &mut WebSocket,
        requests: Vec<(DocumentId, WsSubscriptionMode, Bytes)>,
    ) -> bool {
        let mut requests: Vec<SubscribeRequest> = requests
            .into_iter()
            .map(|(document_id, mode, state_vector)| SubscribeRequest {
                refusal: invalid_subscription(&mode),
                document_id,
                mode,
                state_vector,
            })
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
                // A failed read fails every request not refused before it.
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
                true
            }
            HubEvent::AccessChanged { .. } => true,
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
                // FR-ACCESS-006: revalidate read access before resyncing full
                // document state after a lagged broadcast channel.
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
                match resync(self.state, socket, document_id, mode).await {
                    Ok(event_id) => {
                        if let Some(subscription) = self.subscriptions.get_mut(&key) {
                            subscription.holds_through(event_id);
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
                if let HubEvent::Update {
                    document_id,
                    mode,
                    event: update,
                } = &event
                    && self
                        .subscriptions
                        .get(&(*document_id, mode.clone()))
                        .is_some_and(|subscription| subscription.already_holds(update.id))
                {
                    return true;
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
}

/// One `subscribe` of a batch (FR-WS-015).
struct SubscribeRequest {
    document_id: DocumentId,
    mode: WsSubscriptionMode,
    /// The state vector of what the subscriber holds of the document, or
    /// no bytes (`FR-COLLAB-023`).
    state_vector: Bytes,
    /// The text of the `error` it is answered with, once it is refused.
    refusal: Option<String>,
}

/// Refuses with `message` every request not refused yet that `refused`
/// picks.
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

/// Why a subscription cannot be served as asked, before anything is read.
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

/// What a readable document of a batch is subscribed with.
struct Readable {
    metas: Vec<DocumentMeta>,
    can_write: bool,
    deleted: bool,
}

/// Reads what the requests of a batch need, a fixed number of reads for any
/// number of them (NFR-WS-005), and starts the subscriptions that are new.
/// A request that cannot be served is refused with the text a lone
/// subscription gets: an unknown or unreadable document is not found, and
/// one whose state cannot be loaded gets its own load error. Returns the
/// documents loaded, by id; an error fails the read of the whole batch.
async fn start_subscriptions(
    state: &AppState,
    principal: &AccessPrincipal,
    events_tx: &tokio::sync::mpsc::Sender<HubEvent>,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    requests: &mut [SubscribeRequest],
) -> Result<HashMap<DocumentId, LoadedDocument>, HandlerError> {
    let repository = &state.dependencies.document_repository;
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
    refuse(
        requests,
        |request| !readable.contains_key(&request.document_id),
        "Document not found",
    );
    // Listen before reading the state. An update stored between the two
    // would otherwise be in neither the state sent below nor the stream that
    // follows it, and the client could not tell (FR-COLLAB-017). A logical
    // subscriber may re-subscribe on the same transport before its previous
    // unsubscribe is processed, or twice in one frame: the subscription
    // already there keeps its task, and the request is still answered with
    // the acknowledgement and current state the new subscriber waits for
    // (FR-COLLAB-011).
    let mut listening = HashMap::new();
    for request in requests.iter().filter(|request| request.refusal.is_none()) {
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
        .into_iter()
        .filter(|id| readable.contains_key(id))
        .collect();
    // A document that cannot be read, such as one whose stored state does
    // not decode, fails alone with the text a lone subscription to it gets;
    // the rest of the batch is served (FR-WS-015).
    let mut loaded = HashMap::with_capacity(readable_ids.len());
    let mut failed = HashMap::new();
    // FR-COLLAB-023: a document every request of the batch names a state
    // vector for, the same one, is read as what that vector lacks. A
    // `sections` request reads values, so it needs the whole document.
    let mut known: HashMap<DocumentId, Option<&Bytes>> = HashMap::new();
    for request in requests.iter().filter(|request| request.refusal.is_none()) {
        let named = (!request.state_vector.is_empty()
            && !matches!(request.mode, WsSubscriptionMode::Sections { .. }))
        .then_some(&request.state_vector);
        known
            .entry(request.document_id)
            .and_modify(|held| {
                if *held != named {
                    *held = None;
                }
            })
            .or_insert(named);
    }
    let known: HashMap<DocumentId, Vec<u8>> = known
        .into_iter()
        .filter_map(|(id, vector)| Some((id, vector?.to_vec())))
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
            // The state already holds every update up to this one.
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
                metas_updated_at: checked,
                metas_revision: revision,
                metas: readable.metas.clone(),
                task,
                state_through: document.last_event_id,
            },
        );
    }
    Ok(loaded)
}

/// A subscription's acknowledgement with its first state or its section
/// values (FR-WS-008): one frame, or the frames of the state's chunks when
/// it is over 256 KiB, the first holding the acknowledgement (FR-WS-007).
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
    })?;
    match mode {
        // NFR-RELIABILITY-019: the state the repository encoded once.
        WsSubscriptionMode::Stream | WsSubscriptionMode::Document => {
            frames_with_update(head, document_id, loaded.state())
        }
        WsSubscriptionMode::Sections { sections } => {
            for change in initial_section_values(loaded.document(), sections)? {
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
                    // Part of the state the subscriber started from. Sending
                    // it again would put an older section value after a
                    // newer one.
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
                // Awareness is presence, not document content. Relay it for
                // read-only subscriptions too so viewers can see selections
                // and carets without gaining write access.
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
                    // Subject-relation events are delivered by the session's
                    // own access relay, not the per-document channel.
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

/// Sends the current state of a document to a subscription that fell behind,
/// and returns the newest update it holds.
async fn resync(
    state: &AppState,
    socket: &mut WebSocket,
    document_id: DocumentId,
    mode: WsSubscriptionMode,
) -> Result<i64, HandlerError> {
    let loaded = state
        .dependencies
        .document_repository
        .load_document(document_id)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    let mut head = FrameWriter::new();
    let frames = match mode {
        // NFR-RELIABILITY-019: the state the repository encoded once.
        WsSubscriptionMode::Stream => frames_with_update(head, document_id, loaded.state())?,
        WsSubscriptionMode::Document => {
            head.message(&WsServerMessage::DocumentEvent {
                document_id,
                id: loaded.last_event_id,
                actor_id: None,
                created_at: None,
                resync: true,
            })?;
            frames_with_update(head, document_id, loaded.state())?
        }
        WsSubscriptionMode::Sections { sections } => {
            for change in initial_section_values(loaded.document(), &sections)? {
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
    Ok(loaded.last_event_id)
}

async fn relay_hub_event(socket: &mut WebSocket, event: HubEvent) -> Result<(), HandlerError> {
    match event {
        HubEvent::Update {
            document_id,
            mode,
            event,
        } => match mode {
            // NFR-WS-002: encoded once, by the first subscriber to send it.
            WsSubscriptionMode::Stream => Ok(send_frames(socket, event.stream_frames()?).await?),
            // FR-WS-009: the event travels with its update.
            WsSubscriptionMode::Document => {
                Ok(send_frames(socket, event.document_frames()?).await?)
            }
            // FR-WS-010: one frame for the section events of one update.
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
            // NFR-WS-002: the same frame for every subscriber.
            AwarenessEvent::Update(frame) => Ok(send_frame(socket, frame).await?),
            AwarenessEvent::Request => Ok(send_ws_message(
                socket,
                &WsServerMessage::AwarenessRequest { document_id },
            )
            .await?),
        },
        // Resyncs need the store, and access events the subscription map;
        // both are handled before this.
        HubEvent::Resync { .. } | HubEvent::AccessChanged { .. } | HubEvent::Revoked => Ok(()),
    }
}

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
        // Unknown shaped sections are reported as absent. This lets a
        // subscription include property paths that may live in the
        // unshaped `properties` map without failing the whole subscription.
        values.push(DocumentSectionChange {
            section: section.clone(),
            value: document
                .get_section(section)
                .map_err(|error| error.to_string())?,
        });
    }
    Ok(values)
}
