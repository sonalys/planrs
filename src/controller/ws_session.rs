//! One WebSocket connection: its subscriptions, the messages it accepts,
//! and the events relayed to it.

mod subscribe;
mod writes;

#[cfg(test)]
pub(super) use self::subscribe::{initial_section_values, spawn_subscription_task};
pub(super) use self::writes::{Persisted, publish_outcome};
#[cfg(test)]
pub(super) use self::writes::{
    evaluate_access_relations, persist_update, process_ws_message, write_check_batch,
};

use self::subscribe::spawn_access_task;
use self::writes::handle_ws_command;
use super::access::{AccessPrincipal, effective_relations};
use super::error::HandlerError;
use super::events::{
    HubEvent, access_subject_key, release_all_awareness, release_awareness, subscribe_access_events,
};
use super::router::AppState;
use super::session::{AuthenticatedUser, ENDED_SESSION_CLOSE_CODE, EndedSession, SessionHash};
use super::ws_protocol::{
    MAX_CLIENT_FRAME, UpdateAssembler, WIRE_MISMATCH_CLOSE_CODE, WIRE_VERSION, WsClientMessage,
    WsServerMessage, WsSubscriptionMode, client_messages, send_error, send_ws_message,
};
use crate::{
    auth::DocumentMeta,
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
    /// When `metas` was last loaded from the repository (distinct from
    /// `last_access_check`, which relation-only broadcasts also refresh) and a
    /// monotonic revision breaking ties on coarse clocks.
    metas_updated_at: Instant,
    metas_revision: u64,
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
        let now = Instant::now();
        Self {
            document_id: DocumentId::new(),
            mode: WsSubscriptionMode::Stream,
            can_write: false,
            deleted: false,
            last_access_check: now,
            metas_updated_at: now,
            metas_revision: next_meta_revision(),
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
            metas_updated_at: last_access_check,
            ..Self::for_test(0)
        }
    }

    /// A subscription to `document_id` with cached metadata `metas` captured at
    /// `metas_updated_at`.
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
    // NFR-RELIABILITY-043: hold pool demand for the entire lifetime of the
    // upgraded WebSocket session so the DB pool warms immediately and only
    // begins draining after the last session closes.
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
    let access_events = subscribe_access_events(&state, access_subject_key(&principal.subject_id));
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
    let access_task = spawn_access_task(
        state.clone(),
        &principal,
        session,
        access_events,
        events_tx.clone(),
    );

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
    (!message.is_awareness()).then(|| {
        ws_message_span(
            session_id,
            actor_id,
            message.kind_name(),
            Some(message.document_id()),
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
                    let span = ws_message_span(
                        self.session_id,
                        self.actor_id,
                        "update",
                        Some(document_id),
                        bytes,
                    );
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
