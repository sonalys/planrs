//! One WebSocket connection: its subscriptions, the messages it accepts,
//! and the events relayed to it.

use super::access::{
    AccessPrincipal, document_access_context, document_access_contexts, effective_access,
    effective_relations, effective_relations_for,
};
use super::error::HandlerError;
use super::events::{
    AccessEvent, AwarenessEvent, HubEvent, PublishedUpdate, access_document_key,
    access_subject_key, publish_awareness, publish_awareness_request, publish_update,
    release_all_awareness, release_awareness, subscribe_access_events, subscribe_awareness,
    subscribe_updates,
};
use super::router::AppState;
use super::session::{AuthenticatedUser, ENDED_SESSION_CLOSE_CODE, EndedSession, SessionHash};
use super::ws_protocol::{
    FramePacker, FrameWriter, MAX_CLIENT_FRAME, UpdateAssembler, UpdateRefusal,
    WIRE_MISMATCH_CLOSE_CODE, WIRE_VERSION, WsClientMessage, WsReply, WsServerMessage,
    WsSubscriptionMode, assemble_update, client_messages, ends_update, frames_with_update,
    section_event, send_error, send_frame, send_frames, send_update_rejected, send_ws_message,
};
use crate::{
    auth::{AccessControl, AccessLevel, DocumentMeta},
    crdt::{CrdtDocument, PROPERTIES_SECTION},
    ports::repository::{
        DocumentCommand, DocumentId, DocumentSectionChange, DocumentSummary, LoadedDocument,
        RepositoryResult, UpdateOutcome, UserId,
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
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::broadcast;
use tracing::Instrument;
use uuid::Uuid;

const INDEX_TREE_SECTION: &str = "tree";

/// The most `subscribe` messages answered as one batch (FR-WS-015,
/// NFR-WS-005). A longer run of them in one frame is answered a batch at a
/// time, in order, each batch's answers sent before the next batch is read,
/// so that what a frame makes the server load and encode at once, and how
/// long a batch keeps the documents it reads from the store locked, stay
/// bounded.
pub(super) const MAX_SUBSCRIBE_BATCH: usize = 256;

/// How long a write access check holds (FR-COLLAB-004).
const WRITE_CHECK_WINDOW: Duration = Duration::from_secs(2);

/// The most documents one write access check covers: the written document
/// and at most this many less one others whose check is due
/// (FR-COLLAB-004, NFR-WS-005). The first write after a pause on a
/// connection with thousands of subscriptions pays for a bounded check; the
/// documents left out stay due and go with later writes.
pub(super) const MAX_WRITE_CHECK_BATCH: usize = 256;

pub(super) struct Subscription {
    document_id: DocumentId,
    mode: WsSubscriptionMode,
    can_write: bool,
    deleted: bool,
    last_access_check: Instant,
    /// Document plus its ancestor chain, kept so relation changes can be
    /// re-evaluated in memory without another query per subscription.
    metas: Vec<DocumentMeta>,
    task: tokio::task::JoinHandle<()>,
    /// The newest update the subscriber's state already holds: the first
    /// state's, raised by every resync. An update relayed after that state
    /// but no newer than it is skipped. After a resync the relay can still
    /// hold older updates it queued while it lagged, and in sections mode
    /// one of them would put an old value after the current one.
    state_through: i64,
}

impl Subscription {
    #[cfg(test)]
    pub(super) fn for_test(state_through: i64) -> Self {
        Self {
            document_id: DocumentId::new(),
            mode: WsSubscriptionMode::Stream,
            can_write: false,
            deleted: false,
            last_access_check: Instant::now(),
            metas: Vec::new(),
            task: tokio::spawn(async {}),
            state_through,
        }
    }

    /// A subscription to `document_id` in `mode` whose access was last
    /// checked at `last_access_check` and found writable or not.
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
            ..Self::for_test(0)
        }
    }

    /// Whether its write access is to be checked again at `now`
    /// (FR-COLLAB-004).
    fn check_due(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.last_access_check) >= WRITE_CHECK_WINDOW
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
    // FR-WS-002: a browser that speaks another layout reads nothing and is
    // told to load the server's version (FR-WS-003).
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
        // The cookie's session ended: say so and serve nothing as the
        // public user (FR-AUTH-017).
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
    let session = session.map(|Extension(session)| session);
    ws.max_message_size(MAX_CLIENT_FRAME)
        .max_frame_size(MAX_CLIENT_FRAME)
        .on_upgrade(move |socket| websocket_session(socket, state, principal, actor_id, session))
        .into_response()
}

/// The wire version the browser named in `?wire=`, if any (FR-WS-001).
fn wire_version(query: Option<&str>) -> Option<u32> {
    query?
        .split('&')
        .find_map(|pair| pair.strip_prefix("wire="))
        .and_then(|version| version.parse().ok())
}

#[tracing::instrument(
    name = "websocket.session",
    skip(socket, state, principal, session),
    fields(actor_id = ?actor_id, session_id = tracing::field::Empty)
)]
async fn websocket_session(
    socket: WebSocket,
    state: Arc<AppState>,
    principal: AccessPrincipal,
    actor_id: Option<UserId>,
    session: Option<SessionHash>,
) {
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
    session: Option<SessionHash>,
    session_id: &str,
) -> Result<(), HandlerError> {
    let (events_tx, mut events_rx) = tokio::sync::mpsc::channel::<HubEvent>(512);
    let mut subscriptions: HashMap<(DocumentId, WsSubscriptionMode), Subscription> = HashMap::new();
    let mut assemblers: HashMap<DocumentId, UpdateAssembler> = HashMap::new();

    // Every connection subscribes to its subject's access channel. The
    // initial snapshot makes the WS the source of truth; later snapshots are
    // pushed when an admin changes a grant.
    let mut access_events =
        subscribe_access_events(&state, access_subject_key(&principal.subject_id));
    // A logout between the upgrade and this subscription published its end
    // before this connection listened (FR-AUTH-015): look once more.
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
    send_ws_message(
        &mut socket,
        &WsServerMessage::AccessChanged {
            relations: initial_relations,
        },
    )
    .await?;
    let access_events_tx = events_tx.clone();
    let access_state = state.clone();
    let access_subject = principal.subject_id.clone();
    let access_role = principal.role;
    let access_role_name = principal.role_name.clone();
    let access_task = tokio::spawn(async move {
        loop {
            match access_events.recv().await {
                Ok(AccessEvent::Relations(relations)) => {
                    if access_events_tx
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
                    let _ = access_events_tx.send(HubEvent::Revoked).await;
                    break;
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    // A revocation may have been among the dropped events:
                    // end the connection unless its session still resolves
                    // to the same account in the same role.
                    if let Some(SessionHash(hash)) = &session {
                        let current = access_state
                            .dependencies
                            .session_repository
                            .get_session_user(hash)
                            .await;
                        let unchanged = matches!(
                            &current,
                            Ok(Some(user)) if user.role == access_role_name
                        );
                        if !unchanged {
                            let _ = access_events_tx.send(HubEvent::Revoked).await;
                            break;
                        }
                    }
                    // The relay fell behind and dropped snapshots, so read
                    // the current relations. When that fails, send nothing:
                    // an empty list would tell the client it lost all access.
                    let relations = match effective_relations_for(
                        &access_state,
                        &access_subject,
                        access_role,
                        &access_role_name,
                    )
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
                    if access_events_tx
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
    });

    let result: Result<(), HandlerError> = loop {
        tokio::select! {
            incoming = socket.recv() => {
                let Some(incoming) = incoming else { break Ok(()) };
                match incoming {
                    // FR-WS-005: every message is binary (FR-WS-004).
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
                            principal: &principal,
                            actor_id,
                            events_tx: &events_tx,
                            subscriptions: &mut subscriptions,
                            assemblers: &mut assemblers,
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
                    principal: &principal,
                    actor_id,
                    events_tx: &events_tx,
                    subscriptions: &mut subscriptions,
                    assemblers: &mut assemblers,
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
    for subscription in subscriptions.values() {
        subscription.task.abort();
    }
    // FR-PRESENCE-016: however the connection ended, its awareness clients
    // leave with it.
    release_all_awareness(&state, session_id);
    result
}

struct WsSession<'a> {
    session_id: &'a str,
    state: &'a AppState,
    principal: &'a AccessPrincipal,
    actor_id: Option<UserId>,
    events_tx: &'a tokio::sync::mpsc::Sender<HubEvent>,
    subscriptions: &'a mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    assemblers: &'a mut HashMap<DocumentId, UpdateAssembler>,
}

pub(super) fn ws_message_span(
    session_id: &str,
    actor_id: Option<UserId>,
    kind: &str,
    bytes: usize,
) -> tracing::Span {
    tracing::info_span!(
        parent: None,
        "ws.message",
        session_id = %session_id,
        actor_id = ?actor_id,
        kind = %kind,
        bytes,
    )
}

/// The span of the consecutive `subscribe` messages of a frame, handled as
/// one batch (FR-WS-015).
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
    (!message.is_awareness()).then(|| ws_message_span(session_id, actor_id, "message", bytes))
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

    /// FR-PRESENCE-016: a connection that no longer subscribes to a document,
    /// in any mode, takes its presence off it.
    fn release_if_left(&self, document_id: DocumentId) {
        if !self.subscribes_to(document_id) {
            release_awareness(self.state, self.session_id, document_id);
        }
    }

    /// Handles the messages of one frame in order (FR-WS-004). A message
    /// that cannot be read is answered with an error, and the rest of the
    /// frame is skipped (FR-WS-005).
    async fn handle_frame(&mut self, socket: &mut WebSocket, frame: Bytes) -> bool {
        let mut messages = client_messages(frame).peekable();
        while let Some(item) = messages.next() {
            let keep_open = match item {
                Err(error) => {
                    return send_error(socket, None, format!("Invalid message: {error}"))
                        .await
                        .is_ok();
                }
                // FR-WS-015: consecutive subscriptions are answered together,
                // at most `MAX_SUBSCRIBE_BATCH` at a time; the next batch
                // starts with the next turn of this loop, once this one's
                // answers are sent.
                Ok((
                    WsClientMessage::Subscribe {
                        document_id,
                        mode,
                        state_vector,
                    },
                    bytes,
                )) => {
                    let mut requests = vec![(document_id, mode, state_vector)];
                    let mut bytes = bytes;
                    while requests.len() < MAX_SUBSCRIBE_BATCH
                        && let Some(Ok((
                            WsClientMessage::Subscribe {
                                document_id,
                                mode,
                                state_vector,
                            },
                            more,
                        ))) = messages.next_if(|item| {
                            matches!(item, Ok((WsClientMessage::Subscribe { .. }, _)))
                        })
                    {
                        requests.push((document_id, mode, state_vector));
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
                    },
                    bytes,
                )) => {
                    let span = ws_message_span(self.session_id, self.actor_id, "update", bytes);
                    self.handle_update(socket, document_id, &payload)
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
            } => {
                return self
                    .activate_subscriptions(socket, vec![(document_id, mode, state_vector)])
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
            command => {
                let command_document_id = command.document_id();
                if let Err(error) = handle_ws_command(
                    self.state,
                    socket,
                    self.session_id,
                    self.principal,
                    self.subscriptions,
                    self.actor_id,
                    command,
                )
                .await
                    && send_error(
                        socket,
                        Some(command_document_id),
                        error.into_client_message(),
                    )
                    .await
                    .is_err()
                {
                    return false;
                }
            }
        }
        true
    }

    /// Answers consecutive `subscribe` messages of one frame as one batch
    /// (FR-WS-015, NFR-WS-005): every request is answered as if it came
    /// alone, in order, and the answers share frames. Returns whether the
    /// connection stays open.
    async fn activate_subscriptions(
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

    async fn handle_update(
        &mut self,
        socket: &mut WebSocket,
        document_id: DocumentId,
        payload: &[u8],
    ) -> bool {
        // FR-COLLAB-018: every update gets exactly one answer, in order,
        // naming it by its update id. A chunked transfer is collected to its
        // last chunk, also when it will be refused, so that the answer can
        // name it; one that breaks off is answered on its last chunk, with
        // no id, since no complete update arrived.
        let update = match assemble_update(self.assemblers, document_id, payload) {
            Ok(None) => return true,
            Ok(Some(update)) => update,
            Err(_) if !ends_update(payload) => return true,
            Err(refusal) => {
                return send_update_rejected(socket, document_id, None, refusal)
                    .await
                    .is_ok();
            }
        };
        // Bytes that are not an update are named by their hash; they are
        // refused as invalid when stored.
        let update_id = crate::crdt::update_id(&update)
            .unwrap_or_else(|_| crate::crdt::update_hash_id(&update));
        match self.store_update(document_id, &update).await {
            Ok(id) => send_ws_message(
                socket,
                &WsServerMessage::UpdateAck {
                    document_id,
                    update_id,
                    id,
                },
            )
            .await
            .is_ok(),
            Err(refusal) => send_update_rejected(socket, document_id, Some(update_id), refusal)
                .await
                .is_ok(),
        }
    }

    /// Stores a complete update and returns the event that holds it: its own,
    /// or the newest one when it added nothing (FR-COLLAB-020).
    async fn store_update(
        &mut self,
        document_id: DocumentId,
        update: &[u8],
    ) -> Result<i64, UpdateRefusal> {
        let has_writable_mode = self.subscriptions.values().any(|subscription| {
            subscription.document_id == document_id && subscription.mode.accepts_writes()
        });
        let actor_id = match (has_writable_mode, self.actor_id) {
            // The client wrote before its subscription was in place or after
            // it ended; it may send the update again once subscribed.
            (false, _) => return Err(UpdateRefusal::for_now("No writable subscription")),
            // The connection's session ended or never began
            // (FR-SESSION-011): that says nothing about the update.
            (true, None) => return Err(UpdateRefusal::for_now("Authentication required")),
            (true, Some(actor_id)) => match revalidate_write_access(
                self.state,
                self.principal,
                document_id,
                self.subscriptions,
            )
            .await
            {
                Ok(true) => actor_id,
                Ok(false) => return Err(UpdateRefusal::of_update("Forbidden")),
                Err(error) => return Err(UpdateRefusal::from_error(error.into())),
            },
        };
        let outcome = persist_update(self.state, document_id, actor_id, update)
            .await
            .map_err(UpdateRefusal::from_error)?;
        Ok(outcome.event_id())
    }

    async fn handle_event(&mut self, socket: &mut WebSocket, event: HubEvent) -> bool {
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
                if let Err(error) =
                    apply_access_relations(socket, self.principal, self.subscriptions, relations)
                        .await
                {
                    tracing::debug!(%error, "Access relation update failed");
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
            event => {
                let key = match &event {
                    HubEvent::Update {
                        document_id, mode, ..
                    }
                    | HubEvent::Resync { document_id, mode } => Some((*document_id, mode.clone())),
                    _ => None,
                };
                if let HubEvent::Update { event: update, .. } = &event
                    && key
                        .as_ref()
                        .and_then(|key| self.subscriptions.get(key))
                        .is_some_and(|subscription| subscription.already_holds(update.id))
                {
                    return true;
                }
                match deliver_hub_event(self.state, socket, event).await {
                    Ok(resynced_through) => {
                        if let (Some(event_id), Some(subscription)) = (
                            resynced_through,
                            key.and_then(|key| self.subscriptions.get_mut(&key)),
                        ) {
                            subscription.holds_through(event_id);
                        }
                        true
                    }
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
    let mut summaries: HashMap<DocumentId, DocumentSummary> = repository
        .get_document_summaries(&wanted)
        .await?
        .into_iter()
        .map(|summary| (summary.id, summary))
        .collect();
    let found: Vec<DocumentSummary> = wanted
        .iter()
        .filter_map(|id| summaries.remove(id))
        .collect();
    let (control, chains) = document_access_contexts(state, principal, &found).await?;
    let mut readable = HashMap::with_capacity(found.len());
    for (summary, metas) in found.iter().zip(chains) {
        let deleted = summary.deleted_at.is_some();
        let access = effective_access(control.document_access(&metas[0]), deleted);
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
                last_access_check: Instant::now(),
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

pub(super) fn spawn_subscription_task(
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

/// Sends an event to the client. For a resync, returns the newest update the
/// state sent holds.
async fn deliver_hub_event(
    state: &AppState,
    socket: &mut WebSocket,
    event: HubEvent,
) -> Result<Option<i64>, HandlerError> {
    match event {
        HubEvent::Resync { document_id, mode } => {
            resync(state, socket, document_id, mode).await.map(Some)
        }
        event => relay_hub_event(socket, event).await.map(|()| None),
    }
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

async fn handle_ws_command(
    state: &AppState,
    socket: &mut WebSocket,
    session_id: &str,
    principal: &AccessPrincipal,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    actor_id: Option<UserId>,
    message: WsClientMessage,
) -> Result<(), HandlerError> {
    let document_id = message.document_id();
    if !subscriptions
        .values()
        .any(|subscription| subscription.document_id == document_id)
    {
        return Err("Subscribe to the document before sending commands"
            .to_string()
            .into());
    }
    let is_write = matches!(
        message,
        WsClientMessage::DefineShape { .. } | WsClientMessage::SetSection { .. }
    );
    if is_write && !revalidate_write_access(state, principal, document_id, subscriptions).await? {
        return Err("Forbidden".to_string().into());
    }
    match process_ws_message(state, session_id, document_id, message, actor_id, is_write).await? {
        WsReply::Direct(message) => Ok(send_ws_message(socket, &message).await?),
        WsReply::BroadcastUpdate | WsReply::NoChange => Ok(()),
    }
}

async fn revalidate_write_access(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
) -> RepositoryResult<bool> {
    let now = Instant::now();
    {
        let writable = subscriptions
            .values()
            .filter(|subscription| subscription.document_id == document_id)
            .collect::<Vec<_>>();
        if writable.is_empty() {
            return Ok(false);
        }
        if writable
            .iter()
            .all(|subscription| !subscription.check_due(now))
        {
            return Ok(writable.iter().any(|subscription| subscription.can_write));
        }
    }
    // NFR-WS-005: the documents of the connection whose check is due are
    // checked with this one, in one bounded batch, so a burst of edits
    // across a page's entries and rows costs one check per window, not one
    // per document.
    let due = write_check_batch(subscriptions, document_id, now);
    let summaries = state
        .dependencies
        .document_repository
        .get_document_summaries(&due)
        .await?;
    let (control, chains) = document_access_contexts(state, principal, &summaries).await?;
    let mut writable: HashMap<DocumentId, bool> = due.iter().map(|id| (*id, false)).collect();
    for (summary, chain) in summaries.iter().zip(&chains) {
        let access = effective_access(
            control.document_access(&chain[0]),
            summary.deleted_at.is_some(),
        );
        writable.insert(summary.id, access.can_write());
    }
    let checked = Instant::now();
    for subscription in subscriptions.values_mut() {
        if let Some(can_write) = writable.get(&subscription.document_id) {
            subscription.can_write = *can_write;
            subscription.last_access_check = checked;
        }
    }
    Ok(writable.get(&document_id).copied().unwrap_or(false))
}

/// The documents one write check covers (FR-COLLAB-004, NFR-WS-005): the
/// written `document_id` first, then at most `MAX_WRITE_CHECK_BATCH - 1`
/// others whose check is due at `now`. Those the connection can write go
/// first, as the ones a write is likeliest to reach next, and among them
/// the longest unchecked.
pub(super) fn write_check_batch(
    subscriptions: &HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    document_id: DocumentId,
    now: Instant,
) -> Vec<DocumentId> {
    // Per due document: whether a subscription to it can write, and its
    // oldest check.
    let mut others: HashMap<DocumentId, (bool, Instant)> = HashMap::new();
    for subscription in subscriptions.values() {
        if subscription.document_id == document_id || !subscription.check_due(now) {
            continue;
        }
        let other = others
            .entry(subscription.document_id)
            .or_insert((false, subscription.last_access_check));
        other.0 |= subscription.can_write;
        other.1 = other.1.min(subscription.last_access_check);
    }
    let mut others: Vec<(DocumentId, (bool, Instant))> = others.into_iter().collect();
    others.sort_unstable_by_key(|(_, (can_write, checked))| (!*can_write, *checked));
    std::iter::once(document_id)
        .chain(
            others
                .into_iter()
                .map(|(id, _)| id)
                .take(MAX_WRITE_CHECK_BATCH - 1),
        )
        .collect()
}

/// Applies a fresh relation snapshot to every open subscription on this
/// connection. The metadata captured at subscribe time makes this an in-memory
/// decision, so a grant/revoke costs no database queries per socket.
async fn apply_access_relations(
    socket: &mut WebSocket,
    principal: &AccessPrincipal,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    relations: Vec<crate::auth::AccessRelation>,
) -> Result<(), String> {
    let mut revoked = Vec::new();
    for (key, subscription) in subscriptions.iter_mut() {
        let control = AccessControl::new(
            principal.role,
            relations.clone(),
            subscription.metas.clone(),
        );
        let access = subscription
            .metas
            .first()
            .map_or(AccessLevel::None, |meta| {
                effective_access(control.document_access(meta), subscription.deleted)
            });
        if access.can_read() {
            subscription.can_write = access.can_write();
            subscription.last_access_check = Instant::now();
        } else {
            revoked.push(key.clone());
        }
    }
    let mut writer = FrameWriter::new();
    for key in revoked {
        if let Some(subscription) = subscriptions.remove(&key) {
            subscription.task.abort();
            writer.message(&WsServerMessage::Error {
                document_id: Some(subscription.document_id),
                message: "Document not found".to_string(),
            })?;
        }
    }
    writer.message(&WsServerMessage::AccessChanged { relations })?;
    send_frame(socket, writer.finish()).await
}

/// Re-evaluates the subscriptions for one document after its folder, parent,
/// content type, or trash state changed.
async fn revalidate_document_access(
    state: &AppState,
    socket: &mut WebSocket,
    principal: &AccessPrincipal,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    document_id: DocumentId,
) -> Result<(), HandlerError> {
    let keys = subscriptions
        .iter()
        .filter(|(_, subscription)| subscription.document_id == document_id)
        .map(|(key, _)| key.clone())
        .collect::<Vec<_>>();
    if keys.is_empty() {
        return Ok(());
    }
    let Some(summary) = state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await?
    else {
        for key in keys {
            if let Some(subscription) = subscriptions.remove(&key) {
                subscription.task.abort();
            }
        }
        send_error(socket, Some(document_id), "Document not found".to_string()).await?;
        return Ok(());
    };
    let deleted = summary.deleted_at.is_some();
    let (control, metas) = document_access_context(state, principal, &summary).await?;
    let access = effective_access(control.document_access(&metas[0]), deleted);
    if !access.can_read() {
        for key in keys {
            if let Some(subscription) = subscriptions.remove(&key) {
                subscription.task.abort();
            }
        }
        send_error(socket, Some(document_id), "Document not found".to_string()).await?;
        return Ok(());
    }
    for key in keys {
        if let Some(subscription) = subscriptions.get_mut(&key) {
            subscription.metas.clone_from(&metas);
            subscription.can_write = access.can_write();
            subscription.deleted = deleted;
            subscription.last_access_check = Instant::now();
        }
    }
    Ok(())
}

pub(super) fn initial_section_values(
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

pub(super) async fn process_ws_message(
    state: &AppState,
    session_id: &str,
    document_id: DocumentId,
    message: WsClientMessage,
    actor_id: Option<UserId>,
    can_write: bool,
) -> Result<WsReply, HandlerError> {
    if !can_write
        && matches!(
            &message,
            WsClientMessage::DefineShape { .. } | WsClientMessage::SetSection { .. }
        )
    {
        return Err("Forbidden".to_string().into());
    }
    if let WsClientMessage::Awareness { update, .. } = message {
        publish_awareness(state, session_id, document_id, &update);
        return Ok(WsReply::NoChange);
    }
    if matches!(&message, WsClientMessage::AwarenessRequest { .. }) {
        publish_awareness_request(state, document_id);
        return Ok(WsReply::NoChange);
    }
    if matches!(
        &message,
        WsClientMessage::Subscribe { .. } | WsClientMessage::Unsubscribe { .. }
    ) {
        return Err("Invalid subscription command".to_string().into());
    }

    let command = match message {
        WsClientMessage::DefineShape { name, sections, .. } => DocumentCommand::DefineShape {
            name,
            sections: sections.into_iter().collect(),
        },
        WsClientMessage::SetSection { operation, .. } => DocumentCommand::SetSection(operation),
        WsClientMessage::GetSection { section, .. } => {
            let loaded = state
                .dependencies
                .document_repository
                .load_document(document_id)
                .await?
                .ok_or_else(|| "Document not found".to_string())?;
            let document = loaded.document();
            if section != PROPERTIES_SECTION {
                document
                    .section_type(&section)
                    .map_err(|error| error.to_string())?;
            }
            let value = document
                .get_section(&section)
                .map_err(|error| error.to_string())?;
            return Ok(WsReply::Direct(WsServerMessage::Section {
                document_id,
                section,
                present: value.is_some(),
                value,
            }));
        }
        WsClientMessage::Subscribe { .. } | WsClientMessage::Unsubscribe { .. } => {
            return Err("Invalid subscription command".to_string().into());
        }
        WsClientMessage::Awareness { .. } | WsClientMessage::AwarenessRequest { .. } => {
            return Err("Invalid awareness command".to_string().into());
        }
        // Updates arrive through `handle_update`.
        WsClientMessage::Update { .. } => {
            return Err("Invalid update command".to_string().into());
        }
    };

    let outcome = persist_command(
        state,
        document_id,
        actor_id.ok_or_else(|| "Authentication required".to_string())?,
        command,
    )
    .await?;
    Ok(match outcome {
        Persisted::Stored(_) => WsReply::BroadcastUpdate,
        // The command changed nothing, such as defining the shape the
        // document already has (FR-COLLAB-020).
        Persisted::Unchanged { .. } => WsReply::NoChange,
    })
}

#[tracing::instrument(
    name = "crdt.persist_update",
    skip_all,
    fields(document_id = %document_id, actor_id = %actor_id, update_bytes = update.len())
)]
pub(super) async fn persist_update(
    state: &AppState,
    document_id: DocumentId,
    actor_id: UserId,
    update: &[u8],
) -> Result<Persisted, HandlerError> {
    let outcome = state
        .dependencies
        .document_repository
        .append_update(document_id, actor_id, update)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    Ok(publish_outcome(state, document_id, actor_id, outcome))
}

/// What became of a change: stored, and relayed as its subscribers share
/// it, or already held (`FR-COLLAB-020`).
pub(super) enum Persisted {
    Stored(Arc<PublishedUpdate>),
    Unchanged { last_event_id: i64 },
}

impl Persisted {
    /// The event that holds the change: the stored one, or the newest the
    /// document had when it already held it.
    pub(super) fn event_id(&self) -> i64 {
        match self {
            Self::Stored(event) => event.id,
            Self::Unchanged { last_event_id } => *last_event_id,
        }
    }

    /// The stored update, if the change was stored.
    #[cfg(test)]
    pub(super) fn stored(&self) -> Option<&crate::ports::repository::DocumentUpdate> {
        match self {
            Self::Stored(event) => Some(event),
            Self::Unchanged { .. } => None,
        }
    }
}

/// Makes a client's document command on the document the repository holds
/// and relays what it changed, as [`persist_update`] does for an update. The
/// server's edits to a document it holds share one CRDT client, and the
/// stored update holds only this edit (NFR-RELIABILITY-015,
/// NFR-RELIABILITY-018).
#[tracing::instrument(
    name = "crdt.persist_command",
    skip_all,
    fields(document_id = %document_id, actor_id = %actor_id)
)]
async fn persist_command(
    state: &AppState,
    document_id: DocumentId,
    actor_id: UserId,
    command: DocumentCommand,
) -> Result<Persisted, HandlerError> {
    let outcome = state
        .dependencies
        .document_repository
        .apply_command(document_id, actor_id, command)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    Ok(publish_outcome(state, document_id, actor_id, outcome))
}

/// Audits and relays a stored change; one that changed nothing is neither.
fn publish_outcome(
    state: &AppState,
    document_id: DocumentId,
    actor_id: UserId,
    outcome: UpdateOutcome,
) -> Persisted {
    // FR-COLLAB-020: an update that added nothing was not stored, so there
    // is nothing to relay or audit.
    let event = match outcome {
        UpdateOutcome::Stored(event) => event,
        UpdateOutcome::Unchanged { last_event_id } => {
            return Persisted::Unchanged { last_event_id };
        }
    };
    let metadata_sections = event
        .section_changes
        .iter()
        .filter(|change| {
            change.section == PROPERTIES_SECTION || change.section == INDEX_TREE_SECTION
        })
        .map(|change| change.section.as_str())
        .collect::<Vec<_>>();
    if !metadata_sections.is_empty() {
        tracing::info!(
            target: "audit",
            event = "document.metadata_changed",
            actor_id = %actor_id,
            document_id = %document_id,
            sections = %metadata_sections.join(","),
            "Document metadata changed"
        );
    }
    // FR-COLLAB-019: no access check follows. What access depends on (the
    // content type, folder, parent, and a blob's referrers) is kept out of
    // the CRDT, so an update cannot change it; the paths that change it
    // publish the change themselves.
    Persisted::Stored(publish_update(state, document_id, event))
}

#[cfg(test)]
mod tests {
    use super::wire_version;

    // FR-WS-001, FR-WS-002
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
