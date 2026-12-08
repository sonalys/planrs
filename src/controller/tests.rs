//! Server behavior requirements.
//!
//! These tests are the specification for the HTTP, GraphQL, REST, and
//! WebSocket surfaces. Among other things they pin:
//!
//! - REST `/api/setup`, `/api/login`, `/api/users`, and `/api/invitations`.
//!   A fresh workspace requires the first visitor to create the
//!   administrator from the setup screen; setup grants the admin role and
//!   creates no documents (the web client adds the demo content).
//!   Invitations are single-use, expire, carry an administrator-chosen
//!   role, and can be cancelled before use. Login sets the session cookie
//!   only after password verification. Passwords are bcrypt-hashed and
//!   never returned; user ids are `UUIDv7`. User deletion is soft: the row,
//!   grants, document ownership, and activity are retained, sessions are
//!   invalidated, and the user disappears from listings and login. A
//!   deleted username may be reused. A user cannot remove itself and the
//!   last remaining user cannot be removed.
//! - GraphQL `POST /api/graphql` covers documents, property filters,
//!   cursor-paginated events and member activity, access relations, `me`,
//!   and the workspace user directory. Login and user administration stay
//!   REST.
//! - Documents carry a JSONB `properties` object. `content_type`, `folder`,
//!   and `parent` are structural metadata outside the CRDT and change only
//!   through `updateDocumentProperties`. Deletes are soft, trashed
//!   documents are read-only but still visitable, and unreadable documents
//!   look missing (`404`) instead of revealing their existence.
//! - The WebSocket at `/api/ws` carries CRDT updates, awareness, document
//!   events, and access snapshots; it does not carry general API queries or
//!   mutations. Subscriptions support `stream`, `document`, and `sections`
//!   modes and are refcounted per document and mode. Writes require a
//!   subscription and a current write grant, rechecked at most every two
//!   seconds and revalidated when relations change. Every binary update is
//!   answered once, in order: `update_ack` when it was stored,
//!   `update_rejected` with `retry` when it was not. Invalid commands and
//!   frames that name no document produce an `error`.
//!
//! Audit events are emitted on the `audit` target for domain mutations:
//! `user.created`, `user.updated`, `user.deleted`, `document.created`,
//! `document.updated`, `document.deleted`,
//! `document.restored`, `access.relation_set`,
//! `access.relation_deleted`, `auth.login_succeeded`, and
//! `auth.login_failed`. Session lifecycle events are emitted on the
//! `session` target when an auth session opens or closes and when a
//! WebSocket connection opens or closes.

use axum::{
    Json,
    extract::{Extension, Path, Query, State},
    http::{
        StatusCode,
        header::{COOKIE, SET_COOKIE},
    },
};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};

use serde_json::Value;

use super::access::{AccessPrincipal, document_access, document_access_by_id};
use super::error::{HandlerError, INTERNAL_ERROR_MESSAGE, ServiceError};
use super::events::{
    AccessEvent, AwarenessEvent, HubEvent, PublishedUpdate, access_document_key,
    access_subject_key, publish_subject_relations, publish_update, subscribe_access_events,
    subscribe_awareness, subscribe_updates,
};
use super::graphql::{GraphqlRequest, execute_graphql};
use super::invitations::{
    AcceptInvitationRequest, CreateInvitationRequest, accept_invitation, archive_invitation,
    create_invitation, get_invitation, hash_invitation_code, list_invitations, revoke_invitation,
};
use super::router::{AppState, Dependencies, app_with_state, with_web_dir};
use super::session::{
    AuthenticatedUser, LoginRequest, LogoutParams, SessionHash, hash_session_token, login, logout,
};
use super::setup::{SetupRequest, create_initial_admin, setup_status};
use super::users::{
    CreateUserRequest, UpdateUserRequest, create_user, delete_user, list_users, update_user,
};
use super::ws_protocol::{
    UpdateAssembler, UpdateRefusal, WIRE_VERSION, WS_CHUNK_MAGIC, WS_CHUNK_SIZE, WsClientMessage,
    WsReply, WsServerMessage, WsSubscriptionMode, assemble_update, ends_update,
    testing::{client_frame, decode_server_frame},
};
use super::ws_session::{
    MAX_SUBSCRIBE_BATCH, MAX_WRITE_CHECK_BATCH, Subscription, initial_section_values, message_span,
    persist_update, process_ws_message, spawn_subscription_task, write_check_batch, ws_event_span,
    ws_message_span,
};
use super::ws_test_client::{ClientSocket, connect};
use crate::{
    auth::{AccessLevel, Role},
    crdt::{CrdtDocument, SectionType, SetSection},
    ports::repository::{
        DocumentId, DocumentSummary, DocumentUpdate, InvitationId, RepositoryError, SubjectId,
        UserId,
    },
    services::{
        documents::{
            DocumentBatchOperation, MAX_DOCUMENT_BATCH_OPERATIONS, apply_document_batch_service,
            clone_document_service, clone_document_with_id_service, create_document_service,
            create_document_with_id_service, delete_document_service, restore_document_service,
            update_document_properties_service,
        },
        password,
        seed::WORKSPACE_FOLDER,
        workspace::{MAX_PAGE_SCANS, PageScan, ServerWorkspaceBackend},
    },
};
use planrs_api::{
    DeleteRelationInput, DocumentFilter, DocumentsQuery, SetRelationInput, UserPageQuery,
    WorkspaceBackend, WorkspaceError,
};
use uuid::Uuid;

/// A member account whose password is `password`.
fn test_user(username: String, password: &str) -> User {
    User::new(username, password::hash_blocking(password).unwrap())
}

const PROJECTS_FOLDER: &str = crate::services::seed::PROJECTS_FOLDER;
const RESOURCES_FOLDER: &str = crate::services::seed::RESOURCES_FOLDER;
const PROJECTS_ARCHIVE_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000002",
    "/0190a000-0000-7000-8000-000000000011"
);
const PRIVATE_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000004"
);
const OTHER_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000005"
);
const PUBLIC_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000006"
);
const SECRET_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000007"
);
const READABLE_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000008"
);
const HIDDEN_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000009"
);
const TEAM_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-00000000000a"
);

use crate::{
    adapters::filesystem_blobs::FilesystemBlobStore,
    adapters::memory::{
        InMemoryAccessRepository, InMemoryDocumentBatchWriter, InMemoryDocumentRepository,
        InMemoryInvitationRepository, InMemoryOnboardingRepository, InMemorySessionRepository,
        InMemoryUserRepository,
    },
    ports::repository::{
        AccessRepository, DocumentRepository, SessionRepository, User, UserRepository,
    },
};
use axum::body::to_bytes;
use futures_util::{SinkExt, StreamExt};
use planrs_api::ObjectId;
use serde_json::json;
use tokio::{net::TcpListener, time::timeout};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message as ClientMessage, client::IntoClientRequest},
};
use yrs::{
    ClientID,
    sync::awareness::{AwarenessUpdate, AwarenessUpdateEntry},
    updates::{decoder::Decode, encoder::Encode},
};

/// The 16-byte document id that starts a test's binary message.
const DOCUMENT_ID_BYTES: usize = 16;

#[test]
fn websocket_message_spans_are_explicit_roots() {
    use std::sync::{Arc, Mutex};

    use tracing::subscriber::with_default;
    use tracing_subscriber::{
        Layer, layer::Context as LayerContext, layer::SubscriberExt, registry::LookupSpan,
    };

    #[derive(Clone, Default)]
    struct RecordedSpans(Arc<Mutex<Vec<(String, bool, bool)>>>);

    impl<S> Layer<S> for RecordedSpans
    where
        S: tracing::Subscriber + for<'a> LookupSpan<'a>,
    {
        fn on_new_span(
            &self,
            attrs: &tracing::span::Attributes<'_>,
            _id: &tracing::Id,
            _ctx: LayerContext<'_, S>,
        ) {
            self.0.lock().unwrap().push((
                attrs.metadata().name().to_string(),
                attrs.is_contextual(),
                attrs.parent().is_some(),
            ));
        }
    }

    let recorded = RecordedSpans::default();
    let subscriber = tracing_subscriber::registry().with(recorded.clone());
    with_default(subscriber, || {
        let session = tracing::info_span!("websocket.session");
        session.in_scope(|| {
            let _ = ws_message_span("session-id", None, "text", 4);
            let _ = ws_event_span(
                "session-id",
                None,
                &HubEvent::AccessChanged {
                    document_id: None,
                    relations: None,
                },
            );
        });
    });

    let spans = recorded.0.lock().unwrap();
    for name in ["ws.message", "ws.event"] {
        let (_, contextual, has_parent) = spans
            .iter()
            .find(|(span, _, _)| span == name)
            .unwrap_or_else(|| panic!("{name} span was not recorded"));
        assert!(!contextual, "{name} must not be contextual");
        assert!(!has_parent, "{name} must not have a parent id");
    }
}

// FR-COLLAB-017
#[tokio::test]
async fn a_subscription_relays_only_updates_after_its_first_state() {
    let state = test_state();
    let document_id = DocumentId::new();
    let (events_tx, mut events) = tokio::sync::mpsc::channel(8);
    // The subscriber listens first, then reads a state that holds every
    // update up to 5.
    let task = spawn_subscription_task(
        events_tx,
        document_id,
        WsSubscriptionMode::Stream,
        5,
        subscribe_updates(&state, document_id),
        subscribe_awareness(&state, document_id),
        subscribe_access_events(&state, access_document_key(document_id)),
    );
    for id in [4, 5, 6] {
        publish_update(
            &state,
            document_id,
            DocumentUpdate {
                id,
                actor_id: UserId::new(),
                created_at: chrono::Utc::now(),
                update: Vec::new(),
                section_changes: Vec::new(),
            },
        );
    }
    let Some(HubEvent::Update { event, .. }) = events.recv().await else {
        panic!("an update is relayed");
    };
    assert_eq!(event.id, 6);
    task.abort();
}

// FR-COLLAB-017
#[tokio::test]
async fn a_resync_moves_the_point_a_subscription_relays_from() {
    let mut subscription = Subscription::for_test(5);
    assert!(subscription.already_holds(5));
    assert!(!subscription.already_holds(6));
    // A resync sent the state through 10; updates the relay queued while it
    // lagged are older and are skipped.
    subscription.holds_through(10);
    for queued in 6..=10 {
        assert!(subscription.already_holds(queued));
    }
    assert!(!subscription.already_holds(11));
    // An older resync never lowers it.
    subscription.holds_through(8);
    assert!(subscription.already_holds(10));
}

#[test]
fn websocket_event_spans_skip_cheap_relay_events() {
    let document_id = DocumentId::new();
    let update = HubEvent::Update {
        document_id,
        mode: WsSubscriptionMode::Stream,
        event: Arc::new(PublishedUpdate::new(
            document_id,
            DocumentUpdate {
                id: 1,
                actor_id: UserId::new(),
                created_at: chrono::Utc::now(),
                update: Vec::new(),
                section_changes: Vec::new(),
            },
        )),
    };
    assert!(ws_event_span("session-id", None, &update).is_none());
    assert!(
        ws_event_span(
            "session-id",
            None,
            &HubEvent::Awareness {
                document_id,
                event: AwarenessEvent::Request,
            },
        )
        .is_none()
    );
    assert!(
        ws_event_span(
            "session-id",
            None,
            &HubEvent::Resync {
                document_id,
                mode: WsSubscriptionMode::Stream,
            },
        )
        .is_some()
    );
    assert!(
        ws_event_span(
            "session-id",
            None,
            &HubEvent::AccessChanged {
                document_id: Some(document_id),
                relations: None,
            },
        )
        .is_some()
    );
    let document_id = DocumentId::new();
    assert!(WsClientMessage::AwarenessRequest { document_id }.is_awareness());
    assert!(
        !WsClientMessage::GetSection {
            document_id,
            section: "tree".to_string(),
        }
        .is_awareness()
    );
    assert!(
        message_span(
            "session-id",
            None,
            &WsClientMessage::AwarenessRequest { document_id },
            2
        )
        .is_none()
    );
    assert!(
        message_span(
            "session-id",
            None,
            &WsClientMessage::GetSection {
                document_id,
                section: "tree".to_string(),
            },
            2
        )
        .is_some()
    );
}

async fn connect_client(url: &str, session_token: &str) -> ClientSocket {
    connect(url, Some(session_token)).await
}

async fn send_json(socket: &mut ClientSocket, message: Value) {
    socket
        .send(ClientMessage::Text(message.to_string().into()))
        .await
        .unwrap();
}

async fn next_message(socket: &mut ClientSocket) -> ClientMessage {
    timeout(Duration::from_secs(5), socket.next())
        .await
        .expect("websocket message timed out")
        .expect("websocket closed")
        .expect("websocket error")
}

async fn receive_binary(socket: &mut ClientSocket) -> Vec<u8> {
    loop {
        match next_message(socket).await {
            ClientMessage::Binary(bytes) => return bytes.to_vec(),
            ClientMessage::Text(text) => {
                let message: Value = serde_json::from_str(&text).unwrap();
                assert_ne!(message["type"], json!("error"), "{message}");
            }
            ClientMessage::Ping(_) | ClientMessage::Pong(_) | ClientMessage::Frame(_) => {}
            ClientMessage::Close(_) => panic!("websocket closed before binary update"),
        }
    }
}

async fn subscribe_stream(socket: &mut ClientSocket, document_id: DocumentId) -> Vec<u8> {
    send_json(
        socket,
        json!({
            "type": "subscribe",
            "document_id": document_id,
            "mode": { "kind": "stream" }
        }),
    )
    .await;
    loop {
        match next_message(socket).await {
            ClientMessage::Text(text) => {
                let message: Value = serde_json::from_str(&text).unwrap();
                assert_ne!(message["type"], json!("error"), "{message}");
                if message["type"] == json!("subscribed") {
                    break;
                }
            }
            ClientMessage::Binary(_)
            | ClientMessage::Ping(_)
            | ClientMessage::Pong(_)
            | ClientMessage::Frame(_) => {}
            ClientMessage::Close(_) => panic!("websocket closed before subscription"),
        }
    }
    receive_binary(socket).await
}

async fn document_snapshot(
    documents: &InMemoryDocumentRepository,
    document_id: DocumentId,
) -> crate::crdt::CrdtSnapshot {
    documents
        .load_document(document_id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .snapshot()
        .unwrap()
}

/// Builds the incremental update an offline client would queue locally:
/// it is based on the last state the client saw, before any authorization
/// change, and only touches the page title.
async fn queued_title_update(state: &AppState, document_id: DocumentId, value: &str) -> Vec<u8> {
    let mut document = state
        .dependencies
        .document_repository
        .load_document(document_id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let before = document.state_vector();
    document
        .set_section(&SetSection {
            section: "title".into(),
            value: json!(value),
        })
        .unwrap();
    document.encode_state_since(&before)
}

fn text_with_reference(section_id: &str, target_id: &str, label: &str) -> Value {
    json!({
        "id": section_id,
        "type": "text",
        "value": format!(
            "<p>See <span data-doc-ref=\"{target_id}\" data-doc-property=\"title\" class=\"document-reference\">{label}</span></p>"
        )
    })
}

/// For servers whose test never writes a document batch.
fn detached_batch_writer() -> Arc<InMemoryDocumentBatchWriter> {
    Arc::new(InMemoryDocumentBatchWriter::new(
        Arc::new(InMemoryDocumentRepository::default()),
        Arc::new(InMemoryAccessRepository::default()),
    ))
}

/// A blob store in a fresh temporary directory, created only when a test
/// stores something in it.
pub(super) fn test_blob_store() -> Arc<FilesystemBlobStore> {
    Arc::new(FilesystemBlobStore::new(
        std::env::temp_dir().join(format!("planrs-test-blobs-{}", Uuid::now_v7())),
    ))
}

pub(super) fn test_state() -> Arc<AppState> {
    test_state_with(Arc::new(InMemoryDocumentRepository::default()))
}

/// [`test_state`] over `documents`, for tests that look at what it served.
pub(super) fn test_state_with(documents: Arc<InMemoryDocumentRepository>) -> Arc<AppState> {
    test_state_with_plugins(documents, None)
}

/// [`test_state_with`], with `plugins`.
pub(super) fn test_state_with_plugins(
    documents: Arc<InMemoryDocumentRepository>,
    plugins: Option<Arc<crate::services::plugins::Plugins>>,
) -> Arc<AppState> {
    let users = Arc::new(InMemoryUserRepository::new());
    // Role levels written through the users fake reach access checks.
    let access = Arc::new(InMemoryAccessRepository::sharing(&users));
    Arc::new(AppState::new(Dependencies {
        user_repository: users.clone(),
        document_repository: documents.clone(),
        session_repository: Arc::new(InMemorySessionRepository::with_users(users.clone())),
        access_repository: access.clone(),
        onboarding_repository: Arc::new(InMemoryOnboardingRepository::with_users(users)),
        invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
        document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(documents, access)),
        oidc: None,
        blob_store: test_blob_store(),
        link_previews: None,
        plugins,
    }))
}

/// Grants the same relation capabilities a real admin role receives at
/// setup, so tests do not rely on a code-level admin bypass.
async fn grant_admin_relations(state: &AppState) {
    crate::services::seed::grant_admin_access(state.dependencies.access_repository.as_ref())
        .await
        .unwrap();
}

/// Live server backed by the in-memory repositories. Keeping the state
/// handle lets tests publish access events and inspect persisted CRDT
/// state exactly as the running server would.
struct TestServer {
    state: Arc<AppState>,
    documents: Arc<InMemoryDocumentRepository>,
    access: Arc<InMemoryAccessRepository>,
    url: String,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl TestServer {
    async fn start() -> Self {
        let documents = Arc::new(InMemoryDocumentRepository::default());
        let users = Arc::new(InMemoryUserRepository::new());
        let access = Arc::new(InMemoryAccessRepository::sharing(&users));
        let state = Arc::new(AppState::new(Dependencies {
            user_repository: users.clone(),
            document_repository: documents.clone(),
            session_repository: Arc::new(InMemorySessionRepository::with_users(users.clone())),
            access_repository: access.clone(),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::with_users(users)),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(
                documents.clone(),
                access.clone(),
            )),
            oidc: None,
            blob_store: test_blob_store(),
            link_previews: None,
            plugins: None,
        }));
        let app = app_with_state(state.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            state,
            documents,
            access,
            url: format!("ws://{address}/api/ws"),
            server,
        }
    }

    async fn session(&self, username: &str, role: &str) -> (UserId, String) {
        let user = test_user(username.to_string(), &format!("{username}-password")).with_role(role);
        self.state
            .dependencies
            .user_repository
            .create_user(&user)
            .await
            .unwrap();
        let token = format!("{username}-{}", Uuid::now_v7());
        self.state
            .dependencies
            .session_repository
            .create_session(&hash_session_token(&token), user.id, &user.password_hash)
            .await
            .unwrap();
        if role == "admin" {
            grant_admin_relations(&self.state).await;
        }
        (user.id, token)
    }

    async fn document(&self, properties: Value) -> DocumentSummary {
        self.state
            .dependencies
            .document_repository
            .create_document(&properties)
            .await
            .unwrap()
    }

    async fn grant(&self, subject: &SubjectId, object_type: &str, object_id: &str, relation: &str) {
        self.access
            .set_relation(subject, object_type, object_id, relation)
            .await
            .unwrap();
        // Mirrors the admin API: live sessions receive a new relation
        // snapshot instead of waiting for their next authorization check.
        publish_subject_relations(&self.state, subject)
            .await
            .unwrap();
    }

    async fn connect(&self, token: &str) -> ClientSocket {
        connect_client(&self.url, token).await
    }

    async fn connect_anonymous(&self) -> ClientSocket {
        connect(&self.url, None).await
    }

    async fn snapshot_section(&self, id: DocumentId, section: &str) -> Option<Value> {
        self.state
            .dependencies
            .document_repository
            .load_document(id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .get_section(section)
            .unwrap()
    }
}

fn member_principal(user_id: UserId) -> AccessPrincipal {
    AccessPrincipal {
        subject_id: SubjectId::user(user_id),
        role: Role::Member,
        role_name: Role::Member.as_str().to_string(),
    }
}

fn admin_principal(user_id: UserId) -> AccessPrincipal {
    AccessPrincipal {
        subject_id: SubjectId::user(user_id),
        role: Role::Admin,
        role_name: Role::Admin.as_str().to_string(),
    }
}

#[expect(
    clippy::unnecessary_wraps,
    reason = "handlers take the session user as an `Option` extension"
)]
fn authenticated(
    user_id: UserId,
    username: &str,
    role: &str,
) -> Option<Extension<AuthenticatedUser>> {
    Some(Extension(AuthenticatedUser {
        user_id,
        username: username.to_string(),
        role: role.to_string(),
    }))
}

async fn next_text_message(socket: &mut ClientSocket) -> Value {
    loop {
        match next_message(socket).await {
            ClientMessage::Text(text) => return serde_json::from_str(&text).unwrap(),
            ClientMessage::Binary(_)
            | ClientMessage::Ping(_)
            | ClientMessage::Pong(_)
            | ClientMessage::Frame(_) => {}
            ClientMessage::Close(_) => panic!("websocket closed before text message"),
        }
    }
}

async fn next_text_of_type(socket: &mut ClientSocket, kind: &str) -> Value {
    loop {
        let message = next_text_message(socket).await;
        if message["type"] == json!(kind) {
            return message;
        }
    }
}

async fn consume_initial_access(socket: &mut ClientSocket) -> Value {
    let message = next_text_of_type(socket, "access_changed").await;
    assert!(message["relations"].is_array(), "{message}");
    message
}

async fn subscribe_outcome(
    socket: &mut ClientSocket,
    document_id: DocumentId,
    mode: Value,
) -> Value {
    send_json(
        socket,
        json!({ "type": "subscribe", "document_id": document_id, "mode": mode }),
    )
    .await;
    loop {
        let message = next_text_message(socket).await;
        if message["type"] == json!("subscribed") || message["type"] == json!("error") {
            return message;
        }
    }
}

async fn expect_error(socket: &mut ClientSocket) -> Value {
    next_text_of_type(socket, "error").await
}

/// The next answer to a binary update: `update_ack` or `update_rejected`.
/// A refused update is never answered with `error` (FR-COLLAB-018).
async fn next_update_answer(socket: &mut ClientSocket) -> Value {
    loop {
        let message = next_text_message(socket).await;
        assert_ne!(message["type"], json!("error"), "{message}");
        if message["type"] == json!("update_ack") || message["type"] == json!("update_rejected") {
            return message;
        }
    }
}

/// The next answer to a binary update, which must be a refusal.
async fn expect_update_rejected(socket: &mut ClientSocket) -> Value {
    let answer = next_update_answer(socket).await;
    assert_eq!(answer["type"], json!("update_rejected"), "{answer}");
    answer
}

async fn send_binary_frame(socket: &mut ClientSocket, document_id: DocumentId, payload: &[u8]) {
    let mut frame = document_id.as_uuid().as_bytes().to_vec();
    frame.extend_from_slice(payload);
    socket
        .send(ClientMessage::Binary(frame.into()))
        .await
        .unwrap();
}

async fn graphql_call(
    state: &Arc<AppState>,
    user: Option<Extension<AuthenticatedUser>>,
    query: String,
) -> Value {
    let response = execute_graphql(
        State(state.clone()),
        user,
        Json(GraphqlRequest {
            query,
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap()
}

/// A command in its serde shape, addressed to `document_id`.
fn command(document_id: DocumentId, mut request: Value) -> WsClientMessage {
    request["document_id"] = json!(document_id);
    serde_json::from_value(request).unwrap()
}

async fn seed_page_shape(state: &AppState, document_id: DocumentId, title: &str) {
    let actor = UserId::new();
    for request in [
        json!({
            "type": "define_shape",
            "name": "page",
            "sections": { "title": "string" }
        }),
        json!({
            "type": "set_section",
            "operation": { "section": "title", "value": title }
        }),
    ]
    .into_iter()
    .map(|request| command(document_id, request))
    {
        process_ws_message(state, "session", document_id, request, Some(actor), true)
            .await
            .unwrap();
    }
}

// Requirement: log in with `POST /api/login` and JSON `{username,
// password}`. The returned session cookie is required for GraphQL and
// WebSocket routes, and the GraphQL `me` query returns `{id, username,
// role}`. The cookie is only persisted after the password verifies.
#[tokio::test]
async fn login_sets_persisted_session_only_after_password_verification() {
    let user_repository = Arc::new(InMemoryUserRepository::new());
    let session_repository = Arc::new(InMemorySessionRepository::with_users(
        user_repository.clone(),
    ));
    let user = test_user("alice".to_string(), "correct-password");
    let user_id = user.id;
    user_repository.create_user(&user).await.unwrap();

    let state = Arc::new(AppState::new(Dependencies {
        user_repository,
        document_repository: Arc::new(InMemoryDocumentRepository::default()),
        session_repository: session_repository.clone(),
        access_repository: Arc::new(InMemoryAccessRepository::default()),
        onboarding_repository: Arc::new(InMemoryOnboardingRepository::new()),
        invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
        document_batch_writer: detached_batch_writer(),
        oidc: None,
        blob_store: test_blob_store(),
        link_previews: None,
        plugins: None,
    }));
    let response = login(
        State(state.clone()),
        Json(LoginRequest {
            username: "alice".to_string(),
            password: "correct-password".to_string(),
        }),
    )
    .await
    .unwrap();

    let cookie = response
        .headers()
        .get(SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap();
    assert!(cookie.starts_with("session="));
    assert!(cookie.contains("HttpOnly"));
    assert!(cookie.contains("SameSite=Lax"));
    assert!(cookie.contains("Path=/"));
    assert!(cookie.contains("Max-Age=34560000"));
    assert!(cookie.contains("Secure"));
    let session_id = cookie
        .split(';')
        .next()
        .unwrap()
        .strip_prefix("session=")
        .unwrap();
    assert_eq!(
        session_repository
            .get_session_user(&hash_session_token(session_id))
            .await
            .unwrap()
            .map(|user| user.id),
        Some(user_id)
    );

    let Err((status, _)) = login(
        State(state.clone()),
        Json(LoginRequest {
            username: "alice".to_string(),
            password: "wrong-password".to_string(),
        }),
    )
    .await
    else {
        panic!("invalid password should fail");
    };
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

// Requirement: a fresh workspace requires setup. The first visitor creates
// the administrator account from the setup screen; that request logs them
// in, grants the admin role workspace administration, creates no documents
// (the web client adds the demo content), and rejects any later attempt.
// FR-WORKSPACE-003
#[tokio::test]
async fn first_visitor_creates_the_admin_account_without_documents() {
    let state = test_state();
    let response = setup_status(State(state.clone())).await;
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let status: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(status["required"], true);

    let response = create_initial_admin(
        State(state.clone()),
        Json(SetupRequest {
            username: "admin".to_string(),
            password: "secret".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let cookie = response
        .headers()
        .get(SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(cookie.starts_with("session="));
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let admin: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(admin["username"], "admin");
    assert_eq!(admin["role"], "admin");

    let users = state
        .dependencies
        .user_repository
        .list_users()
        .await
        .unwrap();
    assert_eq!(users.len(), 1);
    assert_eq!(users[0].role, "admin");
    let documents = state
        .dependencies
        .document_repository
        .list_documents(None, 10, &BTreeMap::new(), false)
        .await
        .unwrap();
    assert!(documents.is_empty(), "setup must not create documents");
    let index = state
        .dependencies
        .document_repository
        .list_documents(
            None,
            10,
            &BTreeMap::from([("content_type".to_string(), "workspace-index".to_string())]),
            false,
        )
        .await
        .unwrap();
    assert!(index.is_empty(), "setup must not create a workspace index");
    let admin_relations = state
        .dependencies
        .access_repository
        .list_subject_relations(&SubjectId::role("admin"))
        .await
        .unwrap();
    // FR-WORKSPACE-003, FR-WORKSPACE-006, FR-ACCESS-005: the role's level is
    // its whole grant; it needs no folder or index grant.
    let granted: Vec<_> = admin_relations
        .iter()
        .map(|granted| {
            (
                granted.object_type.as_str(),
                granted.object_id.as_str(),
                granted.relation.as_str(),
            )
        })
        .collect();
    assert_eq!(
        granted,
        [("system", crate::auth::WORKSPACE_SYSTEM, "admin")],
        "the admin role holds exactly its level"
    );
    let relations = state
        .dependencies
        .access_repository
        .list_subject_relations(&SubjectId::user(users[0].id))
        .await
        .unwrap();
    assert!(relations.iter().any(|relation| {
        relation.object_type == "folder" && relation.object_id.as_str() == WORKSPACE_FOLDER
    }));

    let response = setup_status(State(state.clone())).await;
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let status: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(status["required"], false);

    let response = create_initial_admin(
        State(state.clone()),
        Json(SetupRequest {
            username: "intruder".to_string(),
            password: "secret".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
}

// Requirement: concurrent first-visitor requests cannot both become the
// administrator.
#[tokio::test]
async fn concurrent_setup_creates_exactly_one_admin() {
    let state = test_state();
    let first = create_initial_admin(
        State(state.clone()),
        Json(SetupRequest {
            username: "first".to_string(),
            password: "first-password".to_string(),
        }),
    );
    let second = create_initial_admin(
        State(state.clone()),
        Json(SetupRequest {
            username: "second".to_string(),
            password: "second-password".to_string(),
        }),
    );
    let (first, second) = tokio::join!(first, second);
    let mut statuses = [first.status().as_u16(), second.status().as_u16()];
    statuses.sort_unstable();
    assert_eq!(statuses, [201, 409]);
    let users = state
        .dependencies
        .user_repository
        .list_users()
        .await
        .unwrap();
    assert_eq!(users.len(), 1);
    assert_eq!(users[0].role, "admin");
}

// Requirement: administrators create single-use invitation links with a
// chosen role. The link carries a URL-encoded code; the visitor redeems it
// to create their own account. Expired, cancelled, and already-used links
// are rejected. Any administrator can cancel an outstanding invitation.
#[tokio::test]
async fn invitations_create_members_and_can_be_cancelled() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = test_user("admin".to_string(), "secret").with_role("admin");
    let admin_id = admin.id;
    state
        .dependencies
        .user_repository
        .create_user(&admin)
        .await
        .unwrap();
    let caller = authenticated(admin_id, "admin", "admin");

    let response = create_invitation(
        State(state.clone()),
        caller.clone(),
        Json(CreateInvitationRequest {
            role: "member".to_string(),
            username: None,
            pin_username: false,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let created: Value = serde_json::from_slice(&bytes).unwrap();
    let code = created["code"].as_str().unwrap().to_string();
    let invitation_id = InvitationId::parse(created["invitation"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(created["invitation"]["role"], "member");
    assert!(created["invitation"]["expires_at"].is_string());

    let response = get_invitation(State(state.clone()), Path(code.clone())).await;
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let details: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(details["role"], "member");

    let response = accept_invitation(
        State(state.clone()),
        Path(code.clone()),
        Json(AcceptInvitationRequest {
            username: "bob".to_string(),
            password: "bob-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let cookie = response
        .headers()
        .get(SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(cookie.starts_with("session="));
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let bob: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(bob["role"], "member");

    // The same link cannot be redeemed twice.
    let response = accept_invitation(
        State(state.clone()),
        Path(code.clone()),
        Json(AcceptInvitationRequest {
            username: "carol".to_string(),
            password: "carol-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    // A second invitation can be cancelled before it is used.
    let response = create_invitation(
        State(state.clone()),
        caller.clone(),
        Json(CreateInvitationRequest {
            role: "admin".to_string(),
            username: None,
            pin_username: false,
        }),
    )
    .await;
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let created: Value = serde_json::from_slice(&bytes).unwrap();
    let cancelled_id = InvitationId::parse(created["invitation"]["id"].as_str().unwrap()).unwrap();
    let cancelled_code = created["code"].as_str().unwrap().to_string();
    let response =
        revoke_invitation(State(state.clone()), caller.clone(), Path(cancelled_id)).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let response = accept_invitation(
        State(state.clone()),
        Path(cancelled_code),
        Json(AcceptInvitationRequest {
            username: "carol".to_string(),
            password: "carol-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    // Expired invitations are rejected by both validation and redemption.
    let expired_code = "expired-invitation-code";
    state
        .dependencies
        .invitation_repository
        .create_invitation(
            InvitationId::new(),
            &hash_invitation_code(expired_code),
            "member",
            None,
            false,
            admin_id,
            chrono::Utc::now() - chrono::Duration::days(1),
        )
        .await
        .unwrap();
    let response = get_invitation(State(state.clone()), Path(expired_code.to_string())).await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let response = accept_invitation(
        State(state.clone()),
        Path(expired_code.to_string()),
        Json(AcceptInvitationRequest {
            username: "dave".to_string(),
            password: "dave-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    // A duplicate username does not burn the invitation; the visitor can
    // retry with a different username while the link is still active.
    let response = create_invitation(
        State(state.clone()),
        caller.clone(),
        Json(CreateInvitationRequest {
            role: "member".to_string(),
            username: None,
            pin_username: false,
        }),
    )
    .await;
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let created: Value = serde_json::from_slice(&bytes).unwrap();
    let retry_code = created["code"].as_str().unwrap().to_string();
    let response = accept_invitation(
        State(state.clone()),
        Path(retry_code.clone()),
        Json(AcceptInvitationRequest {
            username: "bob".to_string(),
            password: "other-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    let response = accept_invitation(
        State(state.clone()),
        Path(retry_code),
        Json(AcceptInvitationRequest {
            username: "erin".to_string(),
            password: "erin-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);

    // A pinned username is carried by the invitation and wins over any
    // username submitted by the visitor.
    let response = create_invitation(
        State(state.clone()),
        caller.clone(),
        Json(CreateInvitationRequest {
            role: "member".to_string(),
            username: Some("pinned_user".to_string()),
            pin_username: true,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let created: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(created["invitation"]["username"], "pinned_user");
    assert_eq!(created["invitation"]["username_pinned"], true);
    let pinned_code = created["code"].as_str().unwrap().to_string();
    let response = get_invitation(State(state.clone()), Path(pinned_code.clone())).await;
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let details: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(details["username"], "pinned_user");
    assert_eq!(details["username_pinned"], true);
    let response = accept_invitation(
        State(state.clone()),
        Path(pinned_code),
        Json(AcceptInvitationRequest {
            username: "ignored_name".to_string(),
            password: "pinned-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let created_user: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(created_user["username"], "pinned_user");

    let response =
        archive_invitation(State(state.clone()), caller.clone(), Path(invitation_id)).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);

    let response = list_invitations(State(state.clone()), caller).await;
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let invitations: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(invitations.as_array().unwrap().len(), 4);
    assert!(
        !invitations
            .as_array()
            .unwrap()
            .iter()
            .any(|invitation| { invitation["id"] == json!(invitation_id.to_string()) })
    );

    // Members cannot create invitations.
    let member = test_user("member".to_string(), "secret");
    let member_id = member.id;
    state
        .dependencies
        .user_repository
        .create_user(&member)
        .await
        .unwrap();
    let response = create_invitation(
        State(state.clone()),
        authenticated(member_id, "member", "member"),
        Json(CreateInvitationRequest {
            role: "admin".to_string(),
            username: None,
            pin_username: false,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

// Requirement: any signed-in user can list, create, rename, reset, or
// remove workspace users through `GET/POST/PATCH/DELETE /api/users`.
// Passwords are bcrypt-hashed and never returned; ids are UUIDv7. New
// user-management endpoints require admin, while a user may still update
// their own username/password from Settings.
#[tokio::test]
async fn users_can_be_managed() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let alice = test_user("alice".to_string(), "secret").with_role("admin");
    let alice_id = alice.id;
    assert_eq!(alice_id.as_uuid().get_version_num(), 7);
    state
        .dependencies
        .user_repository
        .create_user(&alice)
        .await
        .unwrap();
    let caller = Some(Extension(AuthenticatedUser {
        user_id: alice_id,
        username: "alice".to_string(),
        role: "admin".to_string(),
    }));

    let response = create_user(
        State(state.clone()),
        caller.clone(),
        Json(CreateUserRequest {
            username: "bob".to_string(),
            password: "password".to_string(),
            role: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let created: Value = serde_json::from_slice(&bytes).unwrap();
    let bob_id = UserId::parse(created["id"].as_str().unwrap()).unwrap();
    assert_eq!(bob_id.as_uuid().get_version_num(), 7);
    assert_eq!(created["username"], "bob");

    let response = list_users(State(state.clone()), caller.clone()).await;
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let users: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(users.as_array().unwrap().len(), 2);

    let response = update_user(
        State(state.clone()),
        caller.clone(),
        None,
        Path(bob_id),
        Json(UpdateUserRequest {
            username: Some("robert".to_string()),
            password: Some("new-password".to_string()),
            role: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);

    let response = delete_user(State(state.clone()), caller.clone(), Path(bob_id)).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);

    let response = delete_user(State(state.clone()), caller, Path(alice_id)).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

// Requirement: removing a user is a soft delete. The row, access
// relations, document ownership, and activity history are retained so the
// account can be restored later, but the user disappears from listings,
// lookups, and login. Existing sessions are invalidated immediately. A
// deleted username may be reused by a new account. A user cannot remove
// itself, and the last remaining user cannot be removed.
/// Pages through `rows` the way the listings do, reading only even ones.
fn scan_page(rows: &[u32], limit: u32, before: Option<u32>) -> (Vec<u32>, Option<u32>, usize) {
    let mut scan = PageScan::new(limit, before);
    let mut fetches = 0;
    loop {
        fetches += 1;
        let batch: Vec<u32> = rows
            .iter()
            .copied()
            .filter(|row| scan.before().is_none_or(|before| *row > before))
            .take(usize::try_from(scan.batch()).unwrap())
            .collect();
        let readable = batch.iter().copied().filter(|row| row % 2 == 0).collect();
        if scan.absorb(batch.len(), batch.last().copied(), readable, |row| *row) {
            break;
        }
    }
    let (page, next) = scan.finish();
    (page, next, fetches)
}

// FR-DOC-014
#[test]
fn a_listing_page_fills_past_rows_the_principal_cannot_read() {
    // A long unreadable prefix, then readable rows: the first page used
    // to come back empty, without a cursor.
    let rows: Vec<u32> = (0..40)
        .map(|row| row * 2 + 1)
        .chain([100, 102, 104])
        .collect();
    let (page, next, fetches) = scan_page(&rows, 2, None);
    assert_eq!(page, [100, 102]);
    assert_eq!(next, Some(102));
    assert!(fetches > 1);
    assert_eq!(scan_page(&rows, 2, next), (vec![104], None, 1));

    // An exactly full last page has no cursor, and nothing is skipped or
    // repeated across pages.
    let rows: Vec<u32> = (1..=20).collect();
    let mut seen = Vec::new();
    let mut before = None;
    loop {
        let (page, next, _) = scan_page(&rows, 5, before);
        seen.extend(page);
        before = next;
        if before.is_none() {
            break;
        }
    }
    assert_eq!(seen, (1..=10).map(|row| row * 2).collect::<Vec<_>>());

    // A listing with nothing readable ends, with a cursor to resume from
    // once the scan budget is spent.
    let unreadable: Vec<u32> = (0..10_000).map(|row| row * 2 + 1).collect();
    let (page, next, fetches) = scan_page(&unreadable, 1, None);
    assert!(page.is_empty());
    assert_eq!(fetches, MAX_PAGE_SCANS);
    assert!(next.is_some());
}

// FR-AUTH-012, FR-AUTH-015
#[tokio::test]
async fn logout_ends_the_session_and_clears_the_cookie() {
    let state = test_state();
    let user = test_user("alice".to_string(), "secret");
    state
        .dependencies
        .user_repository
        .create_user(&user)
        .await
        .unwrap();
    let sessions = &state.dependencies.session_repository;
    for token in ["this-device", "another-device"] {
        sessions
            .create_session(&hash_session_token(token), user.id, &user.password_hash)
            .await
            .unwrap();
    }
    let signed_in = async |token: &str| {
        sessions
            .get_session_user(&hash_session_token(token))
            .await
            .unwrap()
            .is_some()
    };

    let mut connections =
        subscribe_access_events(&state, access_subject_key(&SubjectId::user(user.id)));
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(COOKIE, "theme=dark; session=this-device".parse().unwrap());
    let response = logout(
        State(state.clone()),
        Query(LogoutParams::default()),
        headers,
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    // A plain logout keeps the device's data (FR-AUTH-018).
    assert!(response.headers().get("clear-site-data").is_none());
    // Only the connections opened with the signed-out session end.
    assert!(matches!(
        connections.try_recv(),
        Ok(AccessEvent::SessionEnded { session }) if session == hash_session_token("this-device")
    ));
    assert!(connections.try_recv().is_err());
    let cookie = response.headers()[SET_COOKIE].to_str().unwrap();
    assert!(cookie.starts_with("session=;"), "{cookie}");
    assert!(cookie.contains("Max-Age=0"), "{cookie}");
    assert!(cookie.contains("HttpOnly"), "{cookie}");

    assert!(!signed_in("this-device").await);
    assert!(
        signed_in("another-device").await,
        "other devices stay signed in"
    );

    // Without a session there is nothing to end, and nothing to reveal.
    let response = logout(
        State(state.clone()),
        Query(LogoutParams::default()),
        axum::http::HeaderMap::new(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
}

// FR-AUTH-018
#[tokio::test]
async fn a_logout_that_forgets_the_device_clears_storage_but_not_cookies() {
    let state = test_state();
    let user = test_user("alice".to_string(), "secret");
    state
        .dependencies
        .user_repository
        .create_user(&user)
        .await
        .unwrap();
    for token in ["mine", "forged", "lax"] {
        state
            .dependencies
            .session_repository
            .create_session(&hash_session_token(token), user.id, &user.password_hash)
            .await
            .unwrap();
    }
    let forget = |token: Option<&str>, site: Option<&str>| {
        let state = state.clone();
        let mut headers = axum::http::HeaderMap::new();
        if let Some(token) = token {
            headers.insert(COOKIE, format!("session={token}").parse().unwrap());
        }
        if let Some(site) = site {
            headers.insert("sec-fetch-site", site.parse().unwrap());
        }
        async move {
            logout(
                State(state),
                Query(LogoutParams {
                    forget_device: true,
                }),
                headers,
            )
            .await
        }
    };

    // The member's own sign-out ends its session and clears the site's
    // storage, never cookies of other sites under the same domain.
    let response = forget(Some("mine"), Some("same-origin")).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let directives = response.headers()["clear-site-data"].to_str().unwrap();
    assert_eq!(directives, "\"storage\"");
    let cookie = response.headers()[SET_COOKIE].to_str().unwrap();
    assert!(cookie.starts_with("session=;"), "{cookie}");
    // A browser that does not say where the request came from still gets it.
    let response = forget(Some("lax"), None).await;
    assert!(response.headers().get("clear-site-data").is_some());

    // A request from another site, or one that ended no session (a
    // cross-site form carries no `SameSite=Lax` cookie), wipes nothing.
    let response = forget(Some("forged"), Some("cross-site")).await;
    assert!(response.headers().get("clear-site-data").is_none());
    let response = forget(None, Some("same-origin")).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(response.headers().get("clear-site-data").is_none());
}

// FR-API-008
#[tokio::test]
async fn api_responses_are_never_stored_by_the_browser() {
    let app = app_with_state(test_state());
    for (method, uri) in [("GET", "/api/setup"), ("GET", "/api/missing")] {
        let request = axum::http::Request::builder()
            .method(method)
            .uri(uri)
            .body(axum::body::Body::empty())
            .unwrap();
        let response = tower::ServiceExt::oneshot(app.clone(), request)
            .await
            .unwrap();
        assert_eq!(
            response.headers()["cache-control"].to_str().unwrap(),
            "no-store",
            "{uri}"
        );
    }
}

// FR-AUTH-016
#[tokio::test]
async fn an_ended_session_is_refused_rather_than_served_as_the_public_user() {
    let state = test_state();
    let user = test_user("alice".to_string(), "secret");
    state
        .dependencies
        .user_repository
        .create_user(&user)
        .await
        .unwrap();
    state
        .dependencies
        .session_repository
        .create_session(&hash_session_token("live"), user.id, &user.password_hash)
        .await
        .unwrap();
    let app = app_with_state(state);
    let send = async |method: &str, uri: &str, cookie: Option<&str>, body: Value| {
        let mut request = axum::http::Request::builder()
            .method(method)
            .uri(uri)
            .header(axum::http::header::CONTENT_TYPE, "application/json");
        if let Some(token) = cookie {
            request = request.header(COOKIE, format!("session={token}"));
        }
        let request = request
            .body(axum::body::Body::from(body.to_string()))
            .unwrap();
        tower::ServiceExt::oneshot(app.clone(), request)
            .await
            .unwrap()
    };
    let me = json!({ "query": "{ me { id } }" });

    // Data routes refuse the cookie of an ended session, and keep it.
    for uri in ["/api/graphql", "/api/users"] {
        let method = if uri == "/api/graphql" { "POST" } else { "GET" };
        let response = send(method, uri, Some("ended"), me.clone()).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{uri}");
        assert!(response.headers().get(SET_COOKIE).is_none(), "{uri}");
    }
    // A live session and no cookie at all are served as before.
    let response = send("POST", "/api/graphql", Some("live"), me.clone()).await;
    assert_eq!(response.status(), StatusCode::OK);
    let response = send("POST", "/api/graphql", None, me.clone()).await;
    assert_eq!(response.status(), StatusCode::OK);

    // The endpoints that work signed out ignore the stale cookie.
    for (method, uri, body) in [
        ("GET", "/api/setup", Value::Null),
        ("GET", "/api/auth/methods", Value::Null),
        ("GET", "/api/invitations/code/unknown", Value::Null),
        ("POST", "/api/logout", Value::Null),
        (
            "POST",
            "/api/login",
            json!({ "username": "alice", "password": "secret" }),
        ),
    ] {
        let response = send(method, uri, Some("ended"), body).await;
        assert_ne!(response.status(), StatusCode::UNAUTHORIZED, "{uri}");
    }
}

// FR-AUTH-017
#[tokio::test]
async fn an_ended_session_closes_the_websocket_with_4401() {
    let server = TestServer::start().await;
    let (_, token) = server.session("alice", "member").await;
    server
        .state
        .dependencies
        .session_repository
        .delete_session(&hash_session_token(&token))
        .await
        .unwrap();

    let mut socket = server.connect(&token).await;
    match next_message(&mut socket).await {
        ClientMessage::Close(Some(frame)) => assert_eq!(u16::from(frame.code), 4401),
        other => panic!("expected a 4401 close, got {other:?}"),
    }

    // Without a cookie the connection is the public user, as before.
    let mut public = server.connect_anonymous().await;
    assert!(matches!(
        next_message(&mut public).await,
        ClientMessage::Text(_)
    ));
}

// FR-MEMBER-007
#[tokio::test]
async fn the_last_administrator_keeps_the_role_and_the_account() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let users = &state.dependencies.user_repository;
    crate::services::seed::seed_roles(users.as_ref())
        .await
        .unwrap();
    // A second administering role, known only by its flag.
    users.ensure_role("steward", true).await.unwrap();

    let alice = test_user("alice".to_string(), "secret").with_role("steward");
    let bob = test_user("bob".to_string(), "secret").with_role("admin");
    let carol = test_user("carol".to_string(), "secret");
    for user in [&alice, &bob, &carol] {
        users.create_user(user).await.unwrap();
    }
    // Carol manages the workspace through a grant of her own, so she can
    // act on administrators without holding an administering role.
    state
        .dependencies
        .access_repository
        .set_relation(&SubjectId::user(carol.id), "system", "workspace", "admin")
        .await
        .unwrap();
    let carol_session = || {
        Some(Extension(AuthenticatedUser {
            user_id: carol.id,
            username: carol.username.clone(),
            role: carol.role.clone(),
        }))
    };
    let set_role = async |target: UserId, role: &str| {
        update_user(
            State(state.clone()),
            carol_session(),
            None,
            Path(target),
            Json(UpdateUserRequest {
                username: None,
                password: None,
                role: Some(role.to_string()),
            }),
        )
        .await
        .status()
    };
    let role_of = async |id: UserId| users.get_user_by_id(id).await.unwrap().unwrap().role;

    // While another administrator remains, one may step down.
    assert_eq!(set_role(bob.id, "member").await, StatusCode::OK);

    // Alice is the last one, in a role that is not named "admin".
    assert_eq!(set_role(alice.id, "member").await, StatusCode::BAD_REQUEST);
    assert_eq!(role_of(alice.id).await, "steward");
    let response = delete_user(State(state.clone()), carol_session(), Path(alice.id)).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    // Moving her to another administering role keeps an administrator.
    assert_eq!(set_role(alice.id, "admin").await, StatusCode::OK);
    assert_eq!(role_of(alice.id).await, "admin");
}

/// Whether the server ends the connection within a few seconds.
async fn closes(socket: &mut ClientSocket) -> bool {
    timeout(Duration::from_secs(5), async {
        loop {
            match socket.next().await {
                None | Some(Err(_) | Ok(ClientMessage::Close(_))) => break,
                Some(Ok(_)) => {}
            }
        }
    })
    .await
    .is_ok()
}

// FR-AUTH-011
#[tokio::test]
async fn changing_your_own_password_keeps_this_session_and_ends_the_others() {
    let server = TestServer::start().await;
    let (alice_id, this_device) = server.session("alice", "member").await;
    let alice = server
        .state
        .dependencies
        .user_repository
        .get_user_by_id(alice_id)
        .await
        .unwrap()
        .unwrap();
    let other_device = "alice-other-device";
    let sessions = &server.state.dependencies.session_repository;
    sessions
        .create_session(
            &hash_session_token(other_device),
            alice_id,
            &alice.password_hash,
        )
        .await
        .unwrap();
    let mut here = server.connect(&this_device).await;
    consume_initial_access(&mut here).await;
    let mut there = server.connect(other_device).await;
    consume_initial_access(&mut there).await;

    let response = update_user(
        State(server.state.clone()),
        Some(Extension(AuthenticatedUser {
            user_id: alice_id,
            username: "alice".to_string(),
            role: "member".to_string(),
        })),
        Some(Extension(SessionHash(hash_session_token(&this_device)))),
        Path(alice_id),
        Json(UpdateUserRequest {
            username: None,
            password: Some("a-new-password".to_string()),
            role: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response.headers().get(SET_COOKIE).is_none(),
        "the session stays; no new cookie is needed"
    );

    assert!(closes(&mut there).await, "the other device is disconnected");
    let resolves = async |token: &str| {
        sessions
            .get_session_user(&hash_session_token(token))
            .await
            .unwrap()
            .is_some()
    };
    assert!(resolves(&this_device).await);
    assert!(!resolves(other_device).await);

    // This connection was left open: it still answers.
    let document = server
        .document(json!({ "content_type": "page", "folder": WORKSPACE_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &document.id.to_string(),
            "viewer",
        )
        .await;
    assert!(!subscribe_stream(&mut here, document.id).await.is_empty());
}

// FR-AUTH-011
#[tokio::test]
async fn open_connections_end_when_the_account_behind_them_changes() {
    let server = TestServer::start().await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let admin = || {
        Some(Extension(AuthenticatedUser {
            user_id: admin_id,
            username: "admin".to_string(),
            role: "admin".to_string(),
        }))
    };

    // A role change: the connection was opened as a member.
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let mut bob = server.connect(&bob_token).await;
    consume_initial_access(&mut bob).await;
    let response = update_user(
        State(server.state.clone()),
        admin(),
        None,
        Path(bob_id),
        Json(UpdateUserRequest {
            username: None,
            password: None,
            role: Some("admin".to_string()),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(closes(&mut bob).await, "a role change ends the connection");

    // A removed account, and one whose password was replaced.
    let (carol_id, carol_token) = server.session("carol", "member").await;
    let mut carol = server.connect(&carol_token).await;
    consume_initial_access(&mut carol).await;
    let mut bystander = server.connect(&bob_token).await;
    consume_initial_access(&mut bystander).await;
    let response = update_user(
        State(server.state.clone()),
        admin(),
        None,
        Path(carol_id),
        Json(UpdateUserRequest {
            username: None,
            password: Some("a-new-password".to_string()),
            role: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        closes(&mut carol).await,
        "a new password ends the connection"
    );
    assert!(
        server
            .state
            .dependencies
            .session_repository
            .get_session_user(&hash_session_token(&carol_token))
            .await
            .unwrap()
            .is_none(),
        "a new password ends the stored sessions too"
    );

    let response = delete_user(State(server.state.clone()), admin(), Path(bob_id)).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(
        closes(&mut bystander).await,
        "a removed account is disconnected"
    );
}

#[tokio::test]
async fn soft_deleting_a_user_keeps_their_data_and_blocks_login() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let alice = test_user("alice".to_string(), "secret").with_role("admin");
    let alice_id = alice.id;
    let bob = test_user("bob".to_string(), "secret");
    let bob_id = bob.id;
    for user in [&alice, &bob] {
        state
            .dependencies
            .user_repository
            .create_user(user)
            .await
            .unwrap();
    }
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(bob_id),
            "folder",
            WORKSPACE_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    state
        .dependencies
        .session_repository
        .create_session("bob-session-hash", bob_id, &bob.password_hash)
        .await
        .unwrap();
    let document = create_document_service(
        &state,
        &member_principal(bob_id),
        json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Bob's page"
        }),
    )
    .await
    .unwrap();
    let caller = Some(Extension(AuthenticatedUser {
        user_id: alice_id,
        username: "alice".to_string(),
        role: "admin".to_string(),
    }));

    let response = delete_user(State(state.clone()), caller, Path(bob_id)).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);

    // The account row and its data remain, but it is invisible to lookups,
    // listings, and new logins.
    assert!(
        state
            .dependencies
            .user_repository
            .get_user_by_id(bob_id)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        state
            .dependencies
            .user_repository
            .get_user_by_username("bob")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        state
            .dependencies
            .user_repository
            .list_users()
            .await
            .unwrap()
            .iter()
            .all(|user| user.id != bob_id)
    );
    // Existing sessions are invalidated immediately.
    assert!(
        state
            .dependencies
            .session_repository
            .get_session_user("bob-session-hash")
            .await
            .unwrap()
            .is_none()
    );

    // Ownership and grants are retained for a future restore.
    let owners = state
        .dependencies
        .access_repository
        .list_object_relations("document", &document.id.to_string())
        .await
        .unwrap()
        .into_iter()
        .filter(|relation| relation.relation == "owner")
        .map(|relation| relation.subject_id)
        .collect::<Vec<_>>();
    assert_eq!(owners, vec![SubjectId::user(bob_id)]);
    assert!(
        state
            .dependencies
            .access_repository
            .list_subject_relations(&SubjectId::user(bob_id))
            .await
            .unwrap()
            .iter()
            .any(|relation| relation.object_type == "folder")
    );

    // A deleted username can be reused; the old row stays as history.
    let replacement = test_user("bob".to_string(), "secret");
    state
        .dependencies
        .user_repository
        .create_user(&replacement)
        .await
        .unwrap();
    assert!(
        state
            .dependencies
            .user_repository
            .get_user_by_username("bob")
            .await
            .unwrap()
            .is_some_and(|user| user.id == replacement.id)
    );
}

#[tokio::test]
async fn set_relation_rejects_missing_documents() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin_id = UserId::new();
    let admin = admin_principal(admin_id);
    let backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let member_id = UserId::new();

    assert!(matches!(
        backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "document".to_string(),
                object_id: ObjectId::document(DocumentId::new()),
                relation: "viewer".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
    assert!(matches!(
        backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "document".to_string(),
                object_id: ObjectId::folder("not-a-document"),
                relation: "viewer".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
}

// Requirement: the public workspace API is `POST /api/graphql` (Juniper).
// Queries cover documents with property filters and pagination, trash,
// document activity and history, access relations, member activity and
// created pages, `me`, and the workspace user directory. `userActivity`
// and `userDocuments` are independent cursor-paginated fields. Activity is
// maintained per member/document, ordered by the newest event, filtered by
// the caller's access, and limited to workspace-indexed pages
// (`content_type: "page"` with a `folder` property).
#[tokio::test]
async fn graphql_serves_documents_and_relations() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let document = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Contract page"
        }))
        .await
        .unwrap();
    let user_id = UserId::new();
    let user = Some(Extension(AuthenticatedUser {
        user_id,
        username: "alice".to_string(),
        role: "admin".to_string(),
    }));
    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: "{ documents(filterJson: \"{\\\"content_type\\\":\\\"page\\\"}\", limit: 10) { items { id } } }".to_string(),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(
        body["data"]["documents"]["items"][0]["id"],
        document.id.to_string()
    );

    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: format!(
                    "mutation {{ setRelation(subjectId: \"{user_id}\", objectType: \"document\", objectId: \"{}\", relation: \"viewer\") }}",
                    document.id
                ),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);

    let response = execute_graphql(
        State(state.clone()),
        user.clone(),
        Json(GraphqlRequest {
            query: "{ relations { subjectId objectType objectId relation } }".to_string(),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    let relations = body["data"]["relations"].as_array().unwrap();
    assert!(relations.iter().any(|relation| {
        relation["subjectId"] == user_id.to_string() && relation["relation"] == "viewer"
    }));

    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: format!(
                    "mutation {{ deleteRelation(subjectId: \"{user_id}\", objectType: \"document\", objectId: \"{}\") }}",
                    document.id
                ),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);

    let response = execute_graphql(
        State(state.clone()),
        user,
        Json(GraphqlRequest {
            query: "{ relations { subjectId } }".to_string(),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    let relations = body["data"]["relations"].as_array().unwrap();
    assert!(
        relations
            .iter()
            .all(|relation| relation["subjectId"] != user_id.to_string())
    );
}

// FR-GRAPHQL-060
#[test]
fn graphql_request_accepts_both_operation_name_styles() {
    for value in [
        serde_json::json!({
            "query": "{ status }",
            "operationName": "Status"
        }),
        serde_json::json!({
            "query": "{ status }",
            "operation_name": "Status"
        }),
    ] {
        let request: GraphqlRequest = serde_json::from_value(value).unwrap();
        assert_eq!(request.operation_name.as_deref(), Some("Status"));
    }
}

// FR-GRAPHQL-050
#[tokio::test]
async fn graphql_applies_relation_change_batches() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let document = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Batch shared page"
        }))
        .await
        .unwrap();
    let user_id = UserId::new();
    let user = Some(Extension(AuthenticatedUser {
        user_id: UserId::new(),
        username: "alice".to_string(),
        role: "admin".to_string(),
    }));
    let response = execute_graphql(
            State(state.clone()),
            user,
            Json(GraphqlRequest {
                query: format!(
                    "mutation {{ applyRelationChanges(changes: [{{subjectId: \"{user_id}\", objectType: \"document\", objectId: \"{}\", relation: \"viewer\"}}]) }}",
                    document.id
                ),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(body["data"]["applyRelationChanges"], true);
    assert!(
        state
            .dependencies
            .access_repository
            .get_relation(
                &SubjectId::user(user_id),
                "document",
                &document.id.to_string()
            )
            .await
            .unwrap()
            .is_some()
    );
}

// Requirement: create a document with properties (or no body for empty
// properties), and change structural metadata through
// `updateDocumentProperties`. Listing/reading is filtered to readable
// documents. Delete is a soft delete; trashed documents disappear from
// ordinary lists but remain in trash, and restore revives them.
#[tokio::test]
async fn graphql_documents_can_be_created_updated_trashed_and_restored() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let user = Some(Extension(AuthenticatedUser {
        user_id: UserId::new(),
        username: "alice".to_string(),
        role: "admin".to_string(),
    }));

    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: r#"mutation { createDocument(propertiesJson: "{\"content_type\":\"page\",\"folder\":\"0190a000-0000-7000-8000-000000000001\",\"title\":\"Lifecycle\"}") { id title properties } }"#.to_string(),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    let document_id = body["data"]["createDocument"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(body["data"]["createDocument"]["title"], "Lifecycle");

    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: format!(
                    "mutation {{ updateDocumentProperties(id: \"{document_id}\", propertiesJson: \"{{\\\"title\\\":\\\"Updated\\\"}}\") {{ id title }} }}"
                ),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(body["data"]["updateDocumentProperties"]["title"], "Updated");

    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: format!(
                    "{{ documentActivity(id: \"{document_id}\") {{ author {{ id }} lastEditor {{ id }} deletedAt }} documentEvents(id: \"{document_id}\") {{ items {{ id }} nextCursor }} }}"
                ),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert!(body["data"]["documentActivity"]["deletedAt"].is_null());
    assert_eq!(
        body["data"]["documentEvents"]["items"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    let response = execute_graphql(
        State(state.clone()),
        user.clone(),
        Json(GraphqlRequest {
            query: format!("mutation {{ deleteDocument(id: \"{document_id}\") }}"),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(body["data"]["deleteDocument"], true);

    let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(GraphqlRequest {
                query: format!(
                    "{{ document(id: \"{document_id}\") {{ id title deletedAt }} documents(filterJson: \"{{\\\"content_type\\\":\\\"page\\\"}}\", trashed: true) {{ items {{ id deletedAt }} }} }}"
                ),
                variables: None,
                operation_name: None,
            }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert!(body["data"]["document"]["deletedAt"].is_string());
    assert_eq!(body["data"]["documents"]["items"][0]["id"], document_id);

    let response = execute_graphql(
        State(state.clone()),
        user,
        Json(GraphqlRequest {
            query: format!(
                "mutation {{ restoreDocument(id: \"{document_id}\") {{ id deletedAt }} }}"
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert!(body["data"]["restoreDocument"]["deletedAt"].is_null());
}

#[tokio::test]
async fn rebac_relations_are_inherited_and_combined() {
    let state = test_state();
    let page = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER
        }))
        .await
        .unwrap();
    let member = AccessPrincipal {
        subject_id: SubjectId::user(UserId::new()),
        role: Role::Member,
        role_name: Role::Member.as_str().to_string(),
    };
    let admin = AccessPrincipal {
        subject_id: SubjectId::user(UserId::new()),
        role: Role::Admin,
        role_name: Role::Admin.as_str().to_string(),
    };
    grant_admin_relations(&state).await;

    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::None
    );
    assert_eq!(
        document_access(&state, &admin, &page).await.unwrap(),
        AccessLevel::Write
    );

    state
        .dependencies
        .access_repository
        .set_relation(&member.subject_id, "folder", WORKSPACE_FOLDER, "viewer")
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::Read
    );

    state
        .dependencies
        .access_repository
        .set_relation(&member.subject_id, "folder", PROJECTS_FOLDER, "editor")
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::Write
    );
}

#[tokio::test]
async fn created_documents_inherit_folder_authorizations() {
    let state = test_state();
    let author_id = UserId::new();
    let viewer_id = UserId::new();
    let author = member_principal(author_id);
    let viewer = member_principal(viewer_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(viewer_id),
            "folder",
            WORKSPACE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();

    let document = create_document_service(
        &state,
        &author,
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": "New project page"
        }),
    )
    .await
    .unwrap();

    // The new document inherits the parent folder grant immediately.
    assert_eq!(
        document_access(&state, &viewer, &document).await.unwrap(),
        AccessLevel::Read
    );

    // Changing a grant higher in the folder tree applies recursively.
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(viewer_id),
            "folder",
            WORKSPACE_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &viewer, &document).await.unwrap(),
        AccessLevel::Write
    );

    state
        .dependencies
        .access_repository
        .delete_relation(&SubjectId::user(viewer_id), "folder", WORKSPACE_FOLDER)
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &viewer, &document).await.unwrap(),
        AccessLevel::None
    );
}

// Requirement: FR-ACCESS — a clone keeps the source author as its creator
// and copies the source's direct grants, so a reader cannot mint a copy
// they own.
// FR-SYNC-009
#[tokio::test]
async fn documents_can_be_created_and_cloned_under_client_chosen_ids() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let author_id = UserId::new();
    let other_id = UserId::new();
    let author = member_principal(author_id);
    let other = member_principal(other_id);
    for user in [author_id, other_id] {
        state
            .dependencies
            .access_repository
            .set_relation(&SubjectId::user(user), "folder", PROJECTS_FOLDER, "editor")
            .await
            .unwrap();
    }
    let properties = json!({ "content_type": "page", "folder": PROJECTS_FOLDER });

    let chosen = DocumentId::new();
    let created =
        create_document_with_id_service(&state, &author, properties.clone(), Some(chosen))
            .await
            .unwrap();
    assert_eq!(created.id, chosen);

    // Replaying the queued creation returns the same document.
    let replayed =
        create_document_with_id_service(&state, &author, properties.clone(), Some(chosen))
            .await
            .unwrap();
    assert_eq!(replayed.id, chosen);
    assert_eq!(replayed.created_at, created.created_at);

    // Another user cannot take over an id that is in use.
    assert!(matches!(
        create_document_with_id_service(&state, &other, properties.clone(), Some(chosen)).await,
        Err(ServiceError::Forbidden)
    ));

    // Only time-ordered ids are accepted.
    let random = DocumentId::parse("3f2b1c9e-7a44-4d0e-9c1b-5a6d7e8f9a0b").unwrap();
    assert!(matches!(
        create_document_with_id_service(&state, &author, properties.clone(), Some(random)).await,
        Err(ServiceError::BadRequest(_))
    ));

    let clone_id = DocumentId::new();
    let child = json!({ "content_type": "page", "parent": chosen.to_string() });
    let clone =
        clone_document_with_id_service(&state, &author, chosen, child.clone(), Some(clone_id))
            .await
            .unwrap();
    assert_eq!(clone.id, clone_id);
    let again = clone_document_with_id_service(&state, &author, chosen, child, Some(clone_id))
        .await
        .unwrap();
    assert_eq!(again.id, clone_id);
    assert_eq!(again.created_at, clone.created_at);
}

fn batch_create(id: DocumentId, properties: Value) -> DocumentBatchOperation {
    DocumentBatchOperation {
        id,
        source_id: None,
        properties,
        update: None,
    }
}

fn batch_clone(id: DocumentId, source_id: DocumentId, properties: Value) -> DocumentBatchOperation {
    DocumentBatchOperation {
        id,
        source_id: Some(source_id),
        properties,
        update: None,
    }
}

/// The update a client sends for a new document whose title it has set.
fn titled_update(title: &str) -> Vec<u8> {
    let mut document = CrdtDocument::new();
    document
        .define_shape("page".into(), BTreeMap::new())
        .unwrap();
    document.set_property("title", &json!(title)).unwrap();
    document.encode_state()
}

async fn stored_document_count(state: &AppState) -> usize {
    state
        .dependencies
        .document_repository
        .list_documents(None, 10_000, &BTreeMap::new(), false)
        .await
        .unwrap()
        .len()
}

async fn document_relations(state: &AppState, id: DocumentId) -> Vec<crate::auth::AccessRelation> {
    state
        .dependencies
        .access_repository
        .list_object_relations("document", &id.to_string())
        .await
        .unwrap()
}

async fn stored_title(state: &AppState, id: DocumentId) -> Option<Value> {
    state
        .dependencies
        .document_repository
        .load_document(id)
        .await
        .unwrap()
        .unwrap()
        .document()
        .get_properties()
        .unwrap()
        .get("title")
        .cloned()
}

/// A page owned by `author` that `caller` can edit, and two entry
/// documents by `author` that `caller` can only read.
async fn batch_fixture(
    state: &AppState,
    author_id: UserId,
    caller_id: UserId,
) -> (DocumentSummary, [DocumentSummary; 2]) {
    grant_admin_relations(state).await;
    let author = member_principal(author_id);
    let access = &state.dependencies.access_repository;
    access
        .set_relation(
            &SubjectId::user(author_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    let page = create_document_service(
        state,
        &author,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Page" }),
    )
    .await
    .unwrap();
    access
        .set_relation(
            &SubjectId::user(caller_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await
        .unwrap();
    let library = create_document_service(
        state,
        &author,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Library" }),
    )
    .await
    .unwrap();
    let mut entries = Vec::new();
    for title in ["Milk", "Bread"] {
        let entry = create_document_service(
            state,
            &author,
            json!({ "content_type": "checklist-item", "parent": library.id.to_string() }),
        )
        .await
        .unwrap();
        state
            .dependencies
            .document_repository
            .append_update(entry.id, author_id, &titled_update(title))
            .await
            .unwrap()
            .unwrap();
        access
            .set_relation(
                &SubjectId::user(caller_id),
                "document",
                &entry.id.to_string(),
                "viewer",
            )
            .await
            .unwrap();
        entries.push(entry);
    }
    (page, entries.try_into().unwrap())
}

// FR-SYNC-014, FR-SYNC-016
#[tokio::test]
async fn document_batch_creates_a_list_and_clones_entries_into_it() {
    let state = test_state();
    let author_id = UserId::new();
    let caller_id = UserId::new();
    let caller = member_principal(caller_id);
    let (page, entries) = batch_fixture(&state, author_id, caller_id).await;

    let list_id = DocumentId::new();
    let clone_ids = [DocumentId::new(), DocumentId::new()];
    let mut list = batch_create(
        list_id,
        json!({ "content_type": "checklist", "parent": page.id.to_string() }),
    );
    list.update = Some(titled_update("Groceries"));
    let documents = apply_document_batch_service(
        &state,
        &caller,
        vec![
            list,
            batch_clone(
                clone_ids[0],
                entries[0].id,
                json!({ "parent": list_id.to_string() }),
            ),
            batch_clone(
                clone_ids[1],
                entries[1].id,
                json!({ "parent": list_id.to_string() }),
            ),
        ],
    )
    .await
    .unwrap();

    assert_eq!(
        documents
            .iter()
            .map(|document| document.id)
            .collect::<Vec<_>>(),
        vec![list_id, clone_ids[0], clone_ids[1]]
    );
    let repository = &state.dependencies.document_repository;
    for document in &documents {
        let stored = repository
            .get_document_summary(document.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.properties, document.properties);
    }

    // The update is stored as the caller's edit and projected to the
    // summary, with the structural keys left as requested.
    assert_eq!(
        stored_title(&state, list_id).await,
        Some(json!("Groceries"))
    );
    assert_eq!(documents[0].properties["title"], json!("Groceries"));
    assert_eq!(documents[0].properties["content_type"], json!("checklist"));
    assert_eq!(
        documents[0].properties["parent"],
        json!(page.id.to_string())
    );
    assert!(documents[0].updated_at >= documents[0].created_at);
    let events = repository
        .list_updates(list_id, None, 10)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].actor_id, caller_id);
    let activity = repository
        .get_document_activity(list_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(activity.author_id, Some(caller_id));

    let list_relations = document_relations(&state, list_id).await;
    assert_eq!(list_relations.len(), 1);
    assert_eq!(list_relations[0].subject_id, SubjectId::user(caller_id));
    assert_eq!(list_relations[0].relation, "owner");

    for ((clone_id, source), title) in clone_ids.iter().zip(&entries).zip(["Milk", "Bread"]) {
        let clone = repository
            .get_document_summary(*clone_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(clone.properties["parent"], json!(list_id.to_string()));
        assert_eq!(clone.properties["content_type"], json!("checklist-item"));
        assert_eq!(clone.properties["title"], json!(title));
        assert_eq!(stored_title(&state, *clone_id).await, Some(json!(title)));
        let activity = repository
            .get_document_activity(*clone_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(activity.author_id, Some(author_id));
        assert_eq!(activity.last_editor_id, Some(author_id));

        // The clone carries its source's direct grants and nothing else.
        let mut mirrored = document_relations(&state, *clone_id)
            .await
            .into_iter()
            .map(|relation| (relation.subject_id.to_string(), relation.relation))
            .collect::<Vec<_>>();
        let mut expected = document_relations(&state, source.id)
            .await
            .into_iter()
            .map(|relation| (relation.subject_id.to_string(), relation.relation))
            .collect::<Vec<_>>();
        mirrored.sort();
        expected.sort();
        assert_eq!(mirrored, expected);
        assert!(mirrored.contains(&(author_id.to_string(), "owner".to_string())));
        assert!(mirrored.contains(&(caller_id.to_string(), "viewer".to_string())));
    }
}

// FR-SYNC-014
#[tokio::test]
async fn document_batch_clones_an_earlier_operation() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let caller_id = UserId::new();
    let caller = member_principal(caller_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(caller_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();

    let template_id = DocumentId::new();
    let copy_id = DocumentId::new();
    let child_id = DocumentId::new();
    let mut template = batch_create(
        template_id,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
    );
    template.update = Some(titled_update("Template"));
    let documents = apply_document_batch_service(
        &state,
        &caller,
        vec![
            template,
            batch_clone(
                copy_id,
                template_id,
                json!({ "parent": template_id.to_string() }),
            ),
            // A clone of a document the caller can write is a valid
            // parent for a later operation.
            batch_create(
                child_id,
                json!({ "content_type": "checklist-item", "parent": copy_id.to_string() }),
            ),
        ],
    )
    .await
    .unwrap();

    // The copy starts from the template as the batch left it, update
    // included, and is placed where it was asked to be.
    assert_eq!(documents[1].id, copy_id);
    assert_eq!(documents[1].properties["title"], json!("Template"));
    assert_eq!(documents[1].properties["content_type"], json!("page"));
    assert_eq!(
        documents[1].properties["parent"],
        json!(template_id.to_string())
    );
    assert!(documents[1].properties.get("folder").is_none());
    assert_eq!(stored_title(&state, copy_id).await, Some(json!("Template")));
    let activity = state
        .dependencies
        .document_repository
        .get_document_activity(copy_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(activity.author_id, Some(caller_id));

    // It mirrors the relations the earlier operation produced.
    let relations = document_relations(&state, copy_id).await;
    assert_eq!(relations.len(), 1);
    assert_eq!(relations[0].subject_id, SubjectId::user(caller_id));
    assert_eq!(relations[0].relation, "owner");
    assert_eq!(documents[2].id, child_id);
}

// FR-SYNC-015
#[tokio::test]
async fn document_batch_stores_nothing_when_an_operation_is_refused() {
    let state = test_state();
    let author_id = UserId::new();
    let caller_id = UserId::new();
    let caller = member_principal(caller_id);
    let (page, entries) = batch_fixture(&state, author_id, caller_id).await;
    // A document the caller cannot read at all.
    let hidden = create_document_service(
        &state,
        &member_principal(author_id),
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Hidden" }),
    )
    .await
    .unwrap();

    let documents_before = stored_document_count(&state).await;
    let relations_before = state
        .dependencies
        .access_repository
        .list_subject_relations(&SubjectId::user(caller_id))
        .await
        .unwrap()
        .len();

    let list_id = DocumentId::new();
    let clone_id = DocumentId::new();
    let tail_id = DocumentId::new();
    let refused = [
        // The clone source is unreadable.
        (
            batch_clone(tail_id, hidden.id, json!({ "parent": list_id.to_string() })),
            "Not found",
        ),
        // The parent is a clone of a read-only source, so it is not
        // writable by the caller.
        (
            batch_create(
                tail_id,
                json!({ "content_type": "checklist-item", "parent": clone_id.to_string() }),
            ),
            "Forbidden",
        ),
        // The caller cannot create in the folder.
        (
            batch_create(
                tail_id,
                json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
            ),
            "Forbidden",
        ),
        // The last update does not decode.
        (
            DocumentBatchOperation {
                id: tail_id,
                source_id: None,
                properties: json!({
                    "content_type": "checklist-item",
                    "parent": list_id.to_string()
                }),
                update: Some(vec![0xff, 0xff, 0xff, 0xff, 0xff]),
            },
            "Invalid update for operation 2",
        ),
    ];
    for (last, expected) in refused {
        let mut list = batch_create(
            list_id,
            json!({ "content_type": "checklist", "parent": page.id.to_string() }),
        );
        list.update = Some(titled_update("Groceries"));
        let message = apply_document_batch_service(
            &state,
            &caller,
            vec![
                list,
                batch_clone(
                    clone_id,
                    entries[0].id,
                    json!({ "parent": list_id.to_string() }),
                ),
                last,
            ],
        )
        .await
        .unwrap_err()
        .message();
        assert!(
            message.starts_with(expected),
            "expected {expected}, got {message}"
        );

        for id in [list_id, clone_id, tail_id] {
            assert!(
                state
                    .dependencies
                    .document_repository
                    .get_document_summary(id)
                    .await
                    .unwrap()
                    .is_none(),
                "document {id} was stored by a refused batch"
            );
            assert!(document_relations(&state, id).await.is_empty());
        }
        assert_eq!(stored_document_count(&state).await, documents_before);
        assert_eq!(
            state
                .dependencies
                .access_repository
                .list_subject_relations(&SubjectId::user(caller_id))
                .await
                .unwrap()
                .len(),
            relations_before
        );
    }
}

/// The update a client sends after setting one property on a copy of
/// the stored document `id`: on a page read by id, a user property is
/// created by id (DR-0068 (l)).
async fn edit_update(state: &AppState, id: DocumentId, name: &str, value: Value) -> Vec<u8> {
    let mut document = state
        .dependencies
        .document_repository
        .load_document(id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let before = document.state_vector();
    match document.declared_page().map(str::to_owned) {
        Some(page) if document.reads_properties_by_id() && name != "title" => {
            document.create_property(&page, name, &value, 1).unwrap();
        }
        _ => document.set_property(name, &value).unwrap(),
    }
    document.encode_state_since(&before)
}

/// A page by `author` and the documents that are part of it: a checklist
/// with two entries, and a table row.
struct PageWithParts {
    page: DocumentId,
    list: DocumentId,
    entries: [DocumentId; 2],
    row: DocumentId,
}

impl PageWithParts {
    fn ids(&self) -> [DocumentId; 5] {
        [
            self.page,
            self.list,
            self.entries[0],
            self.entries[1],
            self.row,
        ]
    }
}

/// `reader` can read the page and each of its parts, write none of them,
/// and create documents in the resources folder.
async fn read_only_page_fixture(
    state: &AppState,
    author_id: UserId,
    reader_id: UserId,
) -> PageWithParts {
    grant_admin_relations(state).await;
    let author = member_principal(author_id);
    let access = &state.dependencies.access_repository;
    access
        .set_relation(
            &SubjectId::user(author_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    access
        .set_relation(
            &SubjectId::user(reader_id),
            "folder",
            RESOURCES_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    let mut ids = Vec::new();
    for (content_type, parent, title) in [
        ("page", None, "Page"),
        ("checklist", Some(0), "Groceries"),
        ("checklist-item", Some(1), "Milk"),
        ("checklist-item", Some(1), "Bread"),
        ("table-row", Some(0), "Row"),
    ] {
        let placement: (&str, String) = match parent {
            Some(parent) => ("parent", DocumentId::to_string(&ids[parent])),
            None => ("folder", PROJECTS_FOLDER.to_string()),
        };
        let document = create_document_service(
            state,
            &author,
            json!({ "content_type": content_type, placement.0: placement.1 }),
        )
        .await
        .unwrap();
        state
            .dependencies
            .document_repository
            .append_update(document.id, author_id, &titled_update(title))
            .await
            .unwrap()
            .unwrap();
        access
            .set_relation(
                &SubjectId::user(reader_id),
                "document",
                &document.id.to_string(),
                "viewer",
            )
            .await
            .unwrap();
        ids.push(document.id);
    }
    let reader = member_principal(reader_id);
    for id in &ids {
        let access = document_access_by_id(state, &reader, *id)
            .await
            .unwrap()
            .unwrap();
        assert!(access.can_read() && !access.can_write());
    }
    PageWithParts {
        page: ids[0],
        list: ids[1],
        entries: [ids[2], ids[3]],
        row: ids[4],
    }
}

// FR-SYNC-030, FR-SYNC-032
#[tokio::test]
async fn document_batch_deep_copies_a_read_only_page() {
    let state = test_state();
    let author_id = UserId::new();
    let reader_id = UserId::new();
    let reader = member_principal(reader_id);
    let source = read_only_page_fixture(&state, author_id, reader_id).await;
    let copy = PageWithParts {
        page: DocumentId::new(),
        list: DocumentId::new(),
        entries: [DocumentId::new(), DocumentId::new()],
        row: DocumentId::new(),
    };

    // The copies refer to each other, not to the parts of the original:
    // the page and the list are rewritten by the reader as they are made.
    let page_parts = json!([copy.list.to_string(), copy.row.to_string()]);
    let list_entries = json!([copy.entries[0].to_string(), copy.entries[1].to_string()]);
    let mut page = batch_clone(
        copy.page,
        source.page,
        json!({ "folder": RESOURCES_FOLDER }),
    );
    page.update = Some(edit_update(&state, source.page, "parts", page_parts.clone()).await);
    let mut list = batch_clone(
        copy.list,
        source.list,
        json!({ "parent": copy.page.to_string() }),
    );
    list.update = Some(edit_update(&state, source.list, "entries", list_entries.clone()).await);
    let documents = apply_document_batch_service(
        &state,
        &reader,
        vec![
            page,
            list,
            batch_clone(
                copy.entries[0],
                source.entries[0],
                json!({ "parent": copy.list.to_string() }),
            ),
            batch_clone(
                copy.entries[1],
                source.entries[1],
                json!({ "parent": copy.list.to_string() }),
            ),
            batch_clone(
                copy.row,
                source.row,
                json!({ "parent": copy.page.to_string() }),
            ),
        ],
    )
    .await
    .unwrap();
    assert_eq!(
        documents
            .iter()
            .map(|document| document.id)
            .collect::<Vec<_>>(),
        copy.ids()
    );
    assert_eq!(documents[0].properties["folder"], json!(RESOURCES_FOLDER));
    assert!(documents[0].properties.get("parent").is_none());
    for (document, parent) in documents[1..]
        .iter()
        .zip([copy.page, copy.list, copy.list, copy.page])
    {
        assert_eq!(document.properties["parent"], json!(parent.to_string()));
    }

    let repository = &state.dependencies.document_repository;
    for (copy_id, source_id) in copy.ids().into_iter().zip(source.ids()) {
        // Every copy mirrors its own source's direct grants, so the
        // reader owns none of them and can write none of them.
        let pairs = |relations: Vec<crate::auth::AccessRelation>| {
            let mut pairs = relations
                .into_iter()
                .map(|relation| (relation.subject_id.to_string(), relation.relation))
                .collect::<Vec<_>>();
            pairs.sort();
            pairs
        };
        let mirrored = pairs(document_relations(&state, copy_id).await);
        assert_eq!(mirrored, pairs(document_relations(&state, source_id).await));
        let mut expected = vec![
            (author_id.to_string(), "owner".to_string()),
            (reader_id.to_string(), "viewer".to_string()),
        ];
        expected.sort();
        assert_eq!(mirrored, expected);
        let access = document_access_by_id(&state, &reader, copy_id)
            .await
            .unwrap()
            .unwrap();
        assert!(access.can_read() && !access.can_write(), "{copy_id}");

        // Created by the source's author, as any clone is.
        let activity = repository
            .get_document_activity(copy_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(activity.author_id, Some(author_id));
    }

    // The updates are stored although the reader cannot write the
    // copies, as the reader's edits on top of the author's content.
    for (copy_id, title, name, value) in [
        (copy.page, "Page", "parts", &page_parts),
        (copy.list, "Groceries", "entries", &list_entries),
    ] {
        let stored = repository
            .load_document(copy_id)
            .await
            .unwrap()
            .unwrap()
            .document()
            .get_properties()
            .unwrap();
        assert_eq!(stored.get("title"), Some(&json!(title)));
        assert_eq!(stored.get(name), Some(value));
        let events = repository
            .list_updates(copy_id, None, 10)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            events
                .iter()
                .rev()
                .map(|event| event.actor_id)
                .collect::<Vec<_>>(),
            vec![author_id, reader_id]
        );
    }
    assert_eq!(documents[0].properties["parts"], page_parts);
    assert_eq!(
        stored_title(&state, copy.entries[1]).await,
        Some(json!("Bread"))
    );

    // The original is as it was.
    let original = repository
        .load_document(source.page)
        .await
        .unwrap()
        .unwrap()
        .document()
        .get_properties()
        .unwrap();
    assert_eq!(original.get("title"), Some(&json!("Page")));
    assert!(original.get("parts").is_none());
    assert_eq!(
        repository
            .list_updates(source.page, None, 10)
            .await
            .unwrap()
            .unwrap()
            .len(),
        1
    );
}

// FR-SYNC-015, FR-SYNC-031
#[tokio::test]
async fn document_batch_refuses_a_creation_under_a_read_only_copy() {
    let state = test_state();
    let author_id = UserId::new();
    let reader_id = UserId::new();
    let reader = member_principal(reader_id);
    let source = read_only_page_fixture(&state, author_id, reader_id).await;
    // A document the reader cannot read at all.
    let hidden = create_document_service(
        &state,
        &member_principal(author_id),
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Hidden" }),
    )
    .await
    .unwrap();
    let documents_before = stored_document_count(&state).await;
    let relations_before = state
        .dependencies
        .access_repository
        .list_subject_relations(&SubjectId::user(reader_id))
        .await
        .unwrap()
        .len();

    let page_copy = DocumentId::new();
    let list_copy = DocumentId::new();
    let last = DocumentId::new();
    let item = |parent: DocumentId| json!({ "content_type": "checklist-item", "parent": parent.to_string() });
    let refused = [
        // A new document would be the reader's own, inside a page the
        // reader cannot write.
        (batch_create(last, item(page_copy)), "Forbidden"),
        (batch_create(last, item(list_copy)), "Forbidden"),
        // Only what the reader can read is copied.
        (
            batch_clone(last, hidden.id, json!({ "parent": page_copy.to_string() })),
            "Not found",
        ),
        // The stored original is still not a place for the reader's
        // copies.
        (
            batch_clone(
                last,
                source.entries[0],
                json!({ "parent": source.list.to_string() }),
            ),
            "Forbidden",
        ),
    ];
    for (last_operation, expected) in refused {
        let error = apply_document_batch_service(
            &state,
            &reader,
            vec![
                batch_clone(
                    page_copy,
                    source.page,
                    json!({ "folder": RESOURCES_FOLDER }),
                ),
                batch_clone(
                    list_copy,
                    source.list,
                    json!({ "parent": page_copy.to_string() }),
                ),
                last_operation,
            ],
        )
        .await
        .unwrap_err();
        assert_eq!(error.message(), expected);

        for id in [page_copy, list_copy, last] {
            assert!(
                state
                    .dependencies
                    .document_repository
                    .get_document_summary(id)
                    .await
                    .unwrap()
                    .is_none(),
                "document {id} was stored by a refused batch"
            );
            assert!(document_relations(&state, id).await.is_empty());
        }
        assert_eq!(stored_document_count(&state).await, documents_before);
        assert_eq!(
            state
                .dependencies
                .access_repository
                .list_subject_relations(&SubjectId::user(reader_id))
                .await
                .unwrap()
                .len(),
            relations_before
        );
    }
}

// FR-SYNC-017
#[tokio::test]
async fn replaying_a_document_batch_returns_the_stored_documents() {
    async fn stored_event_count(state: &AppState, id: DocumentId) -> usize {
        state
            .dependencies
            .document_repository
            .list_updates(id, None, 100)
            .await
            .unwrap()
            .unwrap()
            .len()
    }
    async fn relation_count(state: &AppState, user_id: UserId) -> usize {
        state
            .dependencies
            .access_repository
            .list_subject_relations(&SubjectId::user(user_id))
            .await
            .unwrap()
            .len()
    }
    let state = test_state();
    let author_id = UserId::new();
    let caller_id = UserId::new();
    let caller = member_principal(caller_id);
    let (page, entries) = batch_fixture(&state, author_id, caller_id).await;

    let list_id = DocumentId::new();
    let clone_id = DocumentId::new();
    let batch = || {
        let mut list = batch_create(
            list_id,
            json!({ "content_type": "checklist", "parent": page.id.to_string() }),
        );
        list.update = Some(titled_update("Groceries"));
        vec![
            list,
            batch_clone(
                clone_id,
                entries[0].id,
                json!({ "parent": list_id.to_string() }),
            ),
        ]
    };
    let first = apply_document_batch_service(&state, &caller, batch())
        .await
        .unwrap();

    let documents_before = stored_document_count(&state).await;
    let events_before = [
        stored_event_count(&state, list_id).await,
        stored_event_count(&state, clone_id).await,
    ];
    let relations_before = [
        relation_count(&state, caller_id).await,
        relation_count(&state, author_id).await,
    ];

    let replayed = apply_document_batch_service(&state, &caller, batch())
        .await
        .unwrap();
    assert_eq!(replayed.len(), first.len());
    for (again, original) in replayed.iter().zip(&first) {
        assert_eq!(again.id, original.id);
        assert_eq!(again.created_at, original.created_at);
        assert_eq!(again.updated_at, original.updated_at);
        assert_eq!(again.properties, original.properties);
    }
    assert_eq!(stored_document_count(&state).await, documents_before);
    assert_eq!(
        [
            stored_event_count(&state, list_id).await,
            stored_event_count(&state, clone_id).await,
        ],
        events_before
    );
    assert_eq!(
        [
            relation_count(&state, caller_id).await,
            relation_count(&state, author_id).await,
        ],
        relations_before
    );

    // Someone else cannot take the batch over, even with access to the
    // page it was created under.
    let other_id = UserId::new();
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(other_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await
        .unwrap();
    assert!(matches!(
        apply_document_batch_service(&state, &member_principal(other_id), batch()).await,
        Err(ServiceError::Forbidden)
    ));

    // A stored first document with a missing later one is not a replay
    // of this batch.
    let mut longer = batch();
    longer.push(batch_create(
        DocumentId::new(),
        json!({ "content_type": "checklist-item", "parent": list_id.to_string() }),
    ));
    assert!(matches!(
        apply_document_batch_service(&state, &caller, longer).await,
        Err(ServiceError::Forbidden)
    ));
    assert_eq!(stored_document_count(&state).await, documents_before);
}

// FR-SYNC-014, FR-SYNC-016, FR-SYNC-018
#[tokio::test]
async fn document_batch_rejects_malformed_requests() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let caller_id = UserId::new();
    let caller = member_principal(caller_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(caller_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    let properties = json!({ "content_type": "page", "folder": PROJECTS_FOLDER });

    assert!(
        apply_document_batch_service(&state, &caller, Vec::new())
            .await
            .unwrap()
            .is_empty()
    );

    let public = AccessPrincipal::from_extension(None);
    assert!(matches!(
        apply_document_batch_service(
            &state,
            &public,
            vec![batch_create(DocumentId::new(), properties.clone())],
        )
        .await,
        Err(ServiceError::Forbidden)
    ));

    let duplicate = DocumentId::new();
    let random = DocumentId::parse("3f2b1c9e-7a44-4d0e-9c1b-5a6d7e8f9a0b").unwrap();
    let mut undecodable = batch_create(DocumentId::new(), properties.clone());
    undecodable.update = Some(vec![0xff, 0xff, 0xff, 0xff, 0xff]);
    let malformed = [
        vec![
            batch_create(duplicate, properties.clone()),
            batch_create(duplicate, properties.clone()),
        ],
        vec![
            batch_create(DocumentId::new(), properties.clone()),
            batch_create(random, properties.clone()),
        ],
        vec![
            batch_create(DocumentId::new(), properties.clone()),
            undecodable,
        ],
        (0..=MAX_DOCUMENT_BATCH_OPERATIONS)
            .map(|_| batch_create(DocumentId::new(), properties.clone()))
            .collect(),
    ];
    for operations in malformed {
        let result = apply_document_batch_service(&state, &caller, operations).await;
        assert!(
            matches!(result, Err(ServiceError::BadRequest(_))),
            "expected a bad request, got {result:?}"
        );
    }
    assert_eq!(stored_document_count(&state).await, 0);

    // The limit itself is accepted.
    let documents = apply_document_batch_service(
        &state,
        &caller,
        (0..MAX_DOCUMENT_BATCH_OPERATIONS)
            .map(|_| batch_create(DocumentId::new(), properties.clone()))
            .collect(),
    )
    .await
    .unwrap();
    assert_eq!(documents.len(), MAX_DOCUMENT_BATCH_OPERATIONS);
}

// FR-SYNC-014, FR-SYNC-016
#[tokio::test]
async fn graphql_applies_a_document_batch() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let user = Some(Extension(AuthenticatedUser {
        user_id: UserId::new(),
        username: "alice".to_string(),
        role: "admin".to_string(),
    }));
    let page_id = DocumentId::new();
    let copy_id = DocumentId::new();
    let query = "mutation Batch($operations: [DocumentBatchOperation!]!) { \
                     applyDocumentBatch(operations: $operations) { id title properties } }";
    let request = |update: &str| GraphqlRequest {
        query: query.to_string(),
        variables: Some(json!({
            "operations": [
                {
                    "id": page_id.to_string(),
                    "propertiesJson": json!({
                        "content_type": "page",
                        "folder": PROJECTS_FOLDER
                    })
                    .to_string(),
                    "updateBase64": update
                },
                {
                    "id": copy_id.to_string(),
                    "sourceId": page_id.to_string(),
                    "propertiesJson": json!({ "parent": page_id.to_string() }).to_string()
                }
            ]
        })),
        operation_name: None,
    };

    let response = execute_graphql(
        State(state.clone()),
        user.clone(),
        Json(request("not base64!")),
    )
    .await;
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(
        body["errors"][0]["message"],
        "Invalid update: not valid base64"
    );
    // FR-SYNC-038: a refusal says it is one, so a device drops what it queued.
    assert_eq!(body["errors"][0]["extensions"]["code"], "BAD_REQUEST");
    assert_eq!(stored_document_count(&state).await, 0);

    let response = execute_graphql(
        State(state.clone()),
        user.clone(),
        Json(request(&BASE64.encode(titled_update("Batch page")))),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(body["errors"], json!([]), "{body}");
    let documents = body["data"]["applyDocumentBatch"].as_array().unwrap();
    assert_eq!(documents.len(), 2);
    assert_eq!(documents[0]["id"], page_id.to_string());
    assert_eq!(documents[0]["title"], "Batch page");
    assert_eq!(documents[1]["id"], copy_id.to_string());
    assert_eq!(documents[1]["title"], "Batch page");
    assert_eq!(stored_document_count(&state).await, 2);
}

#[tokio::test]
async fn cloning_preserves_source_author_and_direct_relations() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let author_id = UserId::new();
    let reader_id = UserId::new();
    let author = member_principal(author_id);
    let reader = member_principal(reader_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();

    let source = create_document_service(
        &state,
        &author,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Source" }),
    )
    .await
    .unwrap();
    for request in [
        json!({
            "type": "define_shape",
            "name": "page",
            "sections": { "scratch": "string" }
        }),
        json!({
            "type": "set_section",
            "operation": { "section": "scratch", "value": "copied" }
        }),
    ] {
        let message = command(source.id, request);
        process_ws_message(&state, "session", source.id, message, Some(author_id), true)
            .await
            .unwrap();
    }

    // The reader may place a child under a container they can edit, but
    // cannot read the source yet.
    let container = create_document_service(
        &state,
        &author,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER, "title": "Container" }),
    )
    .await
    .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(reader_id),
            "document",
            &container.id.to_string(),
            "editor",
        )
        .await
        .unwrap();
    assert!(matches!(
        clone_document_service(
            &state,
            &reader,
            source.id,
            json!({ "content_type": "page", "parent": container.id.to_string() }),
        )
        .await,
        Err(ServiceError::NotFound)
    ));

    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(reader_id),
            "document",
            &source.id.to_string(),
            "viewer",
        )
        .await
        .unwrap();
    let clone = clone_document_service(
        &state,
        &reader,
        source.id,
        json!({ "content_type": "page", "parent": container.id.to_string() }),
    )
    .await
    .unwrap();

    let activity = state
        .dependencies
        .document_repository
        .get_document_activity(clone.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(activity.author_id, Some(author_id));
    assert_eq!(activity.last_editor_id, Some(author_id));

    let relations = state
        .dependencies
        .access_repository
        .list_object_relations("document", &clone.id.to_string())
        .await
        .unwrap();
    assert!(relations.iter().any(|relation| {
        relation.subject_id == SubjectId::user(author_id) && relation.relation == "owner"
    }));
    assert!(relations.iter().any(|relation| {
        relation.subject_id == SubjectId::user(reader_id) && relation.relation == "viewer"
    }));
    assert!(!relations.iter().any(|relation| {
        relation.subject_id == SubjectId::user(reader_id) && relation.relation == "owner"
    }));

    let copied = state
        .dependencies
        .document_repository
        .load_document(clone.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        copied.document().get_section("scratch").unwrap(),
        Some(json!("copied"))
    );
}

#[tokio::test]
async fn dynamic_role_relations_apply() {
    let state = test_state();
    let page = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER
        }))
        .await
        .unwrap();
    let member = AccessPrincipal {
        subject_id: SubjectId::user(UserId::new()),
        role: Role::Member,
        role_name: "auditor".to_string(),
    };

    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::None
    );

    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::role("auditor"),
            "folder",
            WORKSPACE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::Read
    );

    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::role("auditor"),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::Write
    );

    // User and role grants are combined; the higher grant wins.
    state
        .dependencies
        .access_repository
        .set_relation(&member.subject_id, "folder", PROJECTS_FOLDER, "viewer")
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &member, &page).await.unwrap(),
        AccessLevel::Write
    );
}

#[tokio::test]
async fn public_relations_apply_to_anonymous_principals() {
    let state = test_state();
    let page = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": PUBLIC_FOLDER
        }))
        .await
        .unwrap();
    let anonymous = AccessPrincipal::from_extension(None);

    assert_eq!(
        document_access(&state, &anonymous, &page).await.unwrap(),
        AccessLevel::None
    );

    state
        .dependencies
        .access_repository
        .set_relation(&SubjectId::public(), "folder", WORKSPACE_FOLDER, "viewer")
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &anonymous, &page).await.unwrap(),
        AccessLevel::Read
    );

    state
        .dependencies
        .access_repository
        .set_relation(&SubjectId::public(), "folder", PUBLIC_FOLDER, "editor")
        .await
        .unwrap();
    // FR-AUTH-005: a public editor grant is capped at read, including
    // every write path that uses the shared access model.
    assert_eq!(
        document_access(&state, &anonymous, &page).await.unwrap(),
        AccessLevel::Read
    );
    assert!(matches!(
        update_document_properties_service(
            &state,
            &anonymous,
            page.id,
            json!({ "title": "Hacked" })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        restore_document_service(&state, &anonymous, page.id).await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        create_document_service(
            &state,
            &anonymous,
            json!({ "content_type": "page", "folder": PUBLIC_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));

    // FR-GRAPHQL-006: public links cannot be granted write access.
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    assert!(matches!(
        backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::public(),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(PUBLIC_FOLDER),
                relation: "editor".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
    assert!(
        backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::public(),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(PUBLIC_FOLDER),
                relation: "viewer".to_string(),
            })
            .await
            .is_ok()
    );

    // A legacy public owner tuple cannot let an anonymous principal
    // manage sharing.
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::public(),
            "document",
            &page.id.to_string(),
            "owner",
        )
        .await
        .unwrap();
    let anonymous_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &anonymous,
    };
    assert!(matches!(
        anonymous_backend
            .delete_relation(DeleteRelationInput {
                subject_id: SubjectId::user(UserId::new()),
                object_type: "document".to_string(),
                object_id: ObjectId::document(page.id),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
}

// Requirement: trashed documents can still be fetched and read, so a stale
// link can show what was deleted, but every access check caps them at
// read-only until restored. Deleting a page also trashes table-row and
// checklist documents that declare it as `parent`; restoring the page
// revives descendants trashed in the same operation.
#[tokio::test]
async fn trashed_documents_are_read_only_but_visitable() {
    let state = test_state();
    let page = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER
        }))
        .await
        .unwrap();
    let admin = AccessPrincipal {
        subject_id: SubjectId::user(UserId::new()),
        role: Role::Admin,
        role_name: Role::Admin.as_str().to_string(),
    };
    grant_admin_relations(&state).await;
    assert_eq!(
        document_access(&state, &admin, &page).await.unwrap(),
        AccessLevel::Write
    );

    let message = command(
        page.id,
        serde_json::json!({
            "type": "define_shape",
            "name": "page",
            "sections": { "title": "string" }
        }),
    );
    let author = UserId::new();
    process_ws_message(&state, "session", page.id, message, Some(author), true)
        .await
        .unwrap();
    let message = command(
        page.id,
        serde_json::json!({
            "type": "set_section",
            "operation": { "section": "title", "value": "hello" }
        }),
    );
    let editor = UserId::new();
    process_ws_message(&state, "session", page.id, message, Some(editor), true)
        .await
        .unwrap();

    state
        .dependencies
        .document_repository
        .delete_document(page.id, UserId::new())
        .await
        .unwrap();
    let trashed = state
        .dependencies
        .document_repository
        .get_document_summary(page.id)
        .await
        .unwrap()
        .unwrap();
    assert!(trashed.deleted_at.is_some());
    assert_eq!(
        document_access(&state, &admin, &trashed).await.unwrap(),
        AccessLevel::Read
    );

    assert_eq!(
        document_access_by_id(&state, &admin, page.id)
            .await
            .unwrap()
            .unwrap(),
        AccessLevel::Read
    );
    let activity = state
        .dependencies
        .document_repository
        .get_document_activity(page.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(activity.author_id, Some(author));
    assert_eq!(activity.last_editor_id, Some(editor));
    assert!(trashed.deleted_by.is_some());
    assert!(trashed.deleted_at.is_some());

    restore_document_service(&state, &admin, page.id)
        .await
        .unwrap();
    let restored = state
        .dependencies
        .document_repository
        .get_document_summary(page.id)
        .await
        .unwrap()
        .unwrap();
    assert!(restored.deleted_at.is_none());
    assert_eq!(
        document_access(&state, &admin, &restored).await.unwrap(),
        AccessLevel::Write
    );
}

// FR-TRASH-001, FR-TRASH-002, FR-TRASH-005: unauthenticated public-link
// principals never list or read trashed documents, even when they live in a
// publicly shared folder or carry a direct public grant. Authenticated members
// with read access keep read-only visibility and still cannot restore without
// write access.
#[tokio::test]
async fn public_principals_never_list_or_read_trashed_documents() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let viewer = AccessPrincipal {
        subject_id: SubjectId::user(UserId::new()),
        role: Role::Member,
        role_name: Role::Member.as_str().to_string(),
    };
    let anonymous = AccessPrincipal::from_extension(None);

    let live_public = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": PUBLIC_FOLDER,
            "title": "Live Public"
        }))
        .await
        .unwrap();
    let trashed_in_public_folder = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": PUBLIC_FOLDER,
            "title": "Deleted Secret"
        }))
        .await
        .unwrap();
    let trashed_direct_public = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Deleted Direct"
        }))
        .await
        .unwrap();

    // Share the public folder and the direct page with `*`, and grant an
    // authenticated viewer read access to the public folder.
    for (subject, object_type, object_id) in [
        (SubjectId::public(), "folder", PUBLIC_FOLDER.to_string()),
        (
            SubjectId::public(),
            "document",
            trashed_direct_public.id.to_string(),
        ),
        (
            viewer.subject_id.clone(),
            "folder",
            PUBLIC_FOLDER.to_string(),
        ),
    ] {
        state
            .dependencies
            .access_repository
            .set_relation(&subject, object_type, &object_id, "viewer")
            .await
            .unwrap();
    }

    // Soft-delete both pages.
    for id in [trashed_in_public_folder.id, trashed_direct_public.id] {
        state
            .dependencies
            .document_repository
            .delete_document(id, UserId::new())
            .await
            .unwrap();
    }

    let trashed_folder_summary = state
        .dependencies
        .document_repository
        .get_document_summary(trashed_in_public_folder.id)
        .await
        .unwrap()
        .unwrap();
    let trashed_direct_summary = state
        .dependencies
        .document_repository
        .get_document_summary(trashed_direct_public.id)
        .await
        .unwrap()
        .unwrap();

    // Public principal gets empty trash listing, only live pages in ordinary
    // listing, and None/AccessLevel::None for every trashed document.
    let anon_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &anonymous,
    };
    let anon_trash = anon_backend
        .documents(DocumentsQuery {
            filter: DocumentFilter::default(),
            before: None,
            limit: Some(50),
            trashed: true,
        })
        .await
        .unwrap();
    assert!(anon_trash.items.is_empty());
    assert!(anon_trash.next_cursor.is_none());

    let anon_live = anon_backend
        .documents(DocumentsQuery {
            filter: DocumentFilter::default(),
            before: None,
            limit: Some(50),
            trashed: false,
        })
        .await
        .unwrap();
    let live_ids: Vec<DocumentId> = anon_live.items.iter().map(|doc| doc.id).collect();
    assert_eq!(live_ids, vec![live_public.id]);

    assert!(
        anon_backend
            .document(trashed_in_public_folder.id)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        anon_backend
            .document(trashed_direct_public.id)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        document_access(&state, &anonymous, &trashed_folder_summary)
            .await
            .unwrap(),
        AccessLevel::None
    );
    assert_eq!(
        document_access(&state, &anonymous, &trashed_direct_summary)
            .await
            .unwrap(),
        AccessLevel::None
    );

    // GraphQL queries as anonymous see empty trash, null document, and Not
    // found on activity.
    let response = execute_graphql(
        State(state.clone()),
        None,
        Json(GraphqlRequest {
            query: format!(
                "{{ documents(trashed: true) {{ items {{ id }} }} document(id: \"{}\") {{ id }} }}",
                trashed_in_public_folder.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(
        body["data"]["documents"]["items"].as_array().map(Vec::len),
        Some(0)
    );
    assert!(body["data"]["document"].is_null());

    let activity_response = execute_graphql(
        State(state.clone()),
        None,
        Json(GraphqlRequest {
            query: format!(
                "{{ documentActivity(id: \"{}\") {{ deletedAt }} }}",
                trashed_in_public_folder.id
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(activity_response.status(), StatusCode::OK);
    let activity_body: Value = serde_json::from_slice(
        &to_bytes(activity_response.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(
        activity_body["errors"]
            .as_array()
            .is_some_and(|errors| !errors.is_empty())
    );

    // Authenticated admin and read-only viewer still see trashed documents per
    // FR-TRASH-001; viewer still cannot restore (FR-TRASH-002).
    let admin_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let admin_trash = admin_backend
        .documents(DocumentsQuery {
            filter: DocumentFilter::default(),
            before: None,
            limit: Some(50),
            trashed: true,
        })
        .await
        .unwrap();
    let admin_trash_ids: std::collections::HashSet<DocumentId> =
        admin_trash.items.iter().map(|doc| doc.id).collect();
    assert!(admin_trash_ids.contains(&trashed_in_public_folder.id));
    assert!(admin_trash_ids.contains(&trashed_direct_public.id));

    assert_eq!(
        document_access(&state, &viewer, &trashed_folder_summary)
            .await
            .unwrap(),
        AccessLevel::Read
    );
    assert!(matches!(
        restore_document_service(&state, &viewer, trashed_in_public_folder.id).await,
        Err(ServiceError::Forbidden)
    ));
}

// Requirement: asking for a document the caller cannot read returns the
// same `404` as a missing document, so API responses do not reveal whether
// an unreadable page exists.
#[tokio::test]
async fn inaccessible_documents_look_missing() {
    let state = test_state();
    let page = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER
        }))
        .await
        .unwrap();
    let member = Some(Extension(AuthenticatedUser {
        user_id: UserId::new(),
        username: "bob".to_string(),
        role: "member".to_string(),
    }));

    let principal = AccessPrincipal::from_extension(member.as_ref());
    assert!(matches!(
        document_access_by_id(&state, &principal, page.id)
            .await
            .unwrap(),
        Some(AccessLevel::None)
    ));
    assert!(
        document_access_by_id(&state, &principal, DocumentId::new())
            .await
            .unwrap()
            .is_none()
    );
}

// Requirement: after a binary update is persisted, the sending socket
// receives `{"type":"update_ack","document_id":...,"id":<event-id>}` so
// clients can clear queued offline updates; an update that was not stored
// gets `update_rejected` (FR-COLLAB-018). Invalid commands are returned as
// `{"type":"error","document_id":...,"message":"..."}`.
#[tokio::test]
async fn websocket_commands_are_persisted_as_incremental_updates() {
    let state = test_state();
    let document = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({"content_type": "page"}))
        .await
        .unwrap();

    let request = serde_json::json!({
        "type": "define_shape",
        "name": "note",
        "sections": { "title": "string" }
    });
    {
        let message = command(document.id, request);
        assert!(matches!(
            process_ws_message(
                &state,
                "session",
                document.id,
                message,
                Some(UserId::new()),
                true
            )
            .await,
            Ok(WsReply::BroadcastUpdate)
        ));
    }

    let message = command(
        document.id,
        serde_json::json!({
            "type": "set_section",
            "operation": {
                "section": "title",
                "value": "hello"
            }
        }),
    );
    assert!(matches!(
        process_ws_message(
            &state,
            "session",
            document.id,
            message,
            Some(UserId::new()),
            true
        )
        .await,
        Ok(WsReply::BroadcastUpdate)
    ));

    let message = command(
        document.id,
        serde_json::json!({
            "type": "get_section",
            "section": "title"
        }),
    );
    let Ok(WsReply::Direct(WsServerMessage::Section { value, .. })) = process_ws_message(
        &state,
        "session",
        document.id,
        message,
        Some(UserId::new()),
        true,
    )
    .await
    else {
        panic!("expected a section response");
    };
    assert_eq!(value, Some(serde_json::json!("hello")));
    assert_eq!(
        state
            .dependencies
            .document_repository
            .list_updates(document.id, None, 10)
            .await
            .unwrap()
            .unwrap()
            .len(),
        2
    );
}

#[tokio::test]
async fn websocket_awareness_updates_are_relayed() {
    let state = test_state();
    let document = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({"content_type": "page"}))
        .await
        .unwrap();
    let mut receiver = subscribe_awareness(&state, document.id);

    let message = command(
        document.id,
        serde_json::json!({
            "type": "awareness",
            "update": "AQIDBA=="
        }),
    );
    process_ws_message(
        &state,
        "session",
        document.id,
        message,
        Some(UserId::new()),
        true,
    )
    .await
    .unwrap();
    let event = receiver.recv().await.unwrap();
    let AwarenessEvent::Update(frame) = event else {
        panic!("expected an awareness update");
    };
    // FR-WS-006: relayed as the raw bytes it arrived as.
    assert_eq!(
        decode_server_frame(&frame).unwrap(),
        [WsServerMessage::Awareness {
            document_id: document.id,
            update: bytes::Bytes::from_static(&[1, 2, 3, 4]),
        }]
    );

    let request = command(
        document.id,
        serde_json::json!({"type": "awareness_request"}),
    );
    process_ws_message(
        &state,
        "session",
        document.id,
        request,
        Some(UserId::new()),
        true,
    )
    .await
    .unwrap();
    let event = receiver.recv().await.unwrap();
    assert!(matches!(event, AwarenessEvent::Request));
}

#[tokio::test]
async fn read_only_subscribers_share_awareness_without_write_access() {
    let server = TestServer::start().await;
    let (viewer_id, viewer_token) = server.session("viewer", "member").await;
    let (editor_id, editor_token) = server.session("editor", "member").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await;
    server
        .grant(
            &SubjectId::user(viewer_id),
            "document",
            &page.id.to_string(),
            "viewer",
        )
        .await;
    server
        .grant(
            &SubjectId::user(editor_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;

    let mut viewer = server.connect(&viewer_token).await;
    consume_initial_access(&mut viewer).await;
    let subscribed = subscribe_outcome(
        &mut viewer,
        page.id,
        json!({"kind": "sections", "sections": ["title"]}),
    )
    .await;
    assert_eq!(subscribed["type"], json!("subscribed"));

    let mut editor = server.connect(&editor_token).await;
    consume_initial_access(&mut editor).await;
    let _initial_update = subscribe_stream(&mut editor, page.id).await;

    // The editor's selection reaches the read-only viewer even though the
    // viewer only has a section subscription.
    send_json(
        &mut editor,
        json!({
            "type": "awareness",
            "document_id": page.id,
            "update": "AQIDBA=="
        }),
    )
    .await;
    let awareness = next_text_of_type(&mut viewer, "awareness").await;
    assert_eq!(awareness["document_id"], json!(page.id));
    assert_eq!(awareness["update"], json!("AQIDBA=="));

    // A read-only viewer can ask for and publish its own awareness.
    send_json(
        &mut viewer,
        json!({"type": "awareness_request", "document_id": page.id}),
    )
    .await;
    let request = next_text_of_type(&mut editor, "awareness_request").await;
    assert_eq!(request["document_id"], json!(page.id));

    send_json(
        &mut viewer,
        json!({
            "type": "awareness",
            "document_id": page.id,
            "update": "BQYHCA=="
        }),
    )
    .await;
    let awareness = next_text_of_type(&mut editor, "awareness").await;
    assert_eq!(awareness["document_id"], json!(page.id));
    assert_eq!(awareness["update"], json!("BQYHCA=="));

    // Sharing presence must not accidentally grant content writes.
    send_json(
        &mut viewer,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Hacked" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut viewer).await["message"],
        json!("Forbidden")
    );

    // FR-COLLAB-018: without a stream or document subscription the update
    // is refused, and may be sent again once the client subscribes.
    send_binary_frame(&mut viewer, page.id, &[1, 2, 3]).await;
    let rejected = expect_update_rejected(&mut viewer).await;
    assert_eq!(rejected["message"], json!("No writable subscription"));
    assert_eq!(rejected["retry"], json!(true));
}

/// A base64 Yjs awareness update with `(client id, clock, JSON state)`
/// entries, as a browser sends it.
fn awareness_update(entries: &[(u64, u32, &str)]) -> String {
    let clients = entries
        .iter()
        .map(|&(client_id, clock, json)| {
            (
                ClientID::new(client_id),
                AwarenessUpdateEntry {
                    clock,
                    json: json.into(),
                },
            )
        })
        .collect();
    BASE64.encode(AwarenessUpdate { clients }.encode_v1())
}

/// The entries of a relayed awareness message, by client id.
fn awareness_entries(message: &Value) -> BTreeMap<u64, (u32, String)> {
    let bytes = BASE64.decode(message["update"].as_str().unwrap()).unwrap();
    AwarenessUpdate::decode_v1(&bytes)
        .unwrap()
        .clients
        .into_iter()
        .map(|(client_id, entry)| (client_id.get(), (entry.clock, entry.json.to_string())))
        .collect()
}

async fn send_awareness(socket: &mut ClientSocket, document_id: DocumentId, update: String) {
    send_json(
        socket,
        json!({ "type": "awareness", "document_id": document_id, "update": update }),
    )
    .await;
}

/// A page and two connections subscribed to it: the one that will leave and
/// the one that watches.
async fn awareness_pair(server: &TestServer) -> (DocumentId, String, ClientSocket, ClientSocket) {
    let (_editor_id, token) = server.session("editor", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await;
    let mut leaving = server.connect(&token).await;
    consume_initial_access(&mut leaving).await;
    let _initial = subscribe_stream(&mut leaving, page.id).await;
    let mut watching = server.connect(&token).await;
    consume_initial_access(&mut watching).await;
    let _initial = subscribe_stream(&mut watching, page.id).await;
    (page.id, token, leaving, watching)
}

const ADA: &str = r#"{"user":{"name":"Ada"}}"#;

// FR-PRESENCE-016
#[tokio::test]
async fn closing_a_connection_removes_its_awareness_clients() {
    let server = TestServer::start().await;
    let (page_id, _token, mut leaving, mut watching) = awareness_pair(&server).await;

    send_awareness(&mut leaving, page_id, awareness_update(&[(42, 3, ADA)])).await;
    let published = next_text_of_type(&mut watching, "awareness").await;
    assert_eq!(
        awareness_entries(&published),
        BTreeMap::from([(42, (3, ADA.to_string()))])
    );

    leaving.close(None).await.unwrap();
    let removal = next_text_of_type(&mut watching, "awareness").await;
    assert_eq!(removal["document_id"], json!(page_id));
    assert_eq!(
        awareness_entries(&removal),
        BTreeMap::from([(42, (3, "null".to_string()))])
    );
    assert_eq!(server.state.awareness_owners.len(), 0);
}

// FR-PRESENCE-016
#[tokio::test]
async fn unsubscribing_removes_the_connections_awareness_clients() {
    let server = TestServer::start().await;
    let (page_id, _token, mut leaving, mut watching) = awareness_pair(&server).await;

    send_awareness(&mut leaving, page_id, awareness_update(&[(42, 3, ADA)])).await;
    next_text_of_type(&mut watching, "awareness").await;

    send_json(
        &mut leaving,
        json!({ "type": "unsubscribe", "document_id": page_id, "mode": { "kind": "stream" } }),
    )
    .await;
    let removal = next_text_of_type(&mut watching, "awareness").await;
    assert_eq!(removal["document_id"], json!(page_id));
    assert_eq!(
        awareness_entries(&removal),
        BTreeMap::from([(42, (3, "null".to_string()))])
    );
}

// FR-PRESENCE-016
#[tokio::test]
async fn a_client_that_moved_to_another_connection_keeps_its_presence() {
    let server = TestServer::start().await;
    let (page_id, token, mut leaving, mut watching) = awareness_pair(&server).await;

    // The old connection publishes client 42 and client 7.
    send_awareness(
        &mut leaving,
        page_id,
        awareness_update(&[(42, 3, ADA), (7, 1, "{}")]),
    )
    .await;
    next_text_of_type(&mut watching, "awareness").await;

    // The tab behind client 42 reconnects and publishes it again.
    let mut reconnected = server.connect(&token).await;
    consume_initial_access(&mut reconnected).await;
    let _initial = subscribe_stream(&mut reconnected, page_id).await;
    send_awareness(&mut reconnected, page_id, awareness_update(&[(42, 4, ADA)])).await;
    let moved = next_text_of_type(&mut watching, "awareness").await;
    assert_eq!(
        awareness_entries(&moved),
        BTreeMap::from([(42, (4, ADA.to_string()))])
    );

    // The old connection's close removes only the client it still owns.
    leaving.close(None).await.unwrap();
    let removal = next_text_of_type(&mut watching, "awareness").await;
    assert_eq!(
        awareness_entries(&removal),
        BTreeMap::from([(7, (1, "null".to_string()))])
    );

    // And nothing removes client 42 after that.
    send_awareness(
        &mut reconnected,
        page_id,
        awareness_update(&[(43, 1, "{}")]),
    )
    .await;
    let next = next_text_of_type(&mut watching, "awareness").await;
    assert_eq!(
        awareness_entries(&next),
        BTreeMap::from([(43, (1, "{}".to_string()))])
    );
}

// Requirement: FR-COLLAB-011 — re-subscribing to the same document and
// mode on one transport still acknowledges the subscription and replays
// the current state. A logical socket may re-subscribe after closing a
// previous one before the server processes its unsubscribe.
#[tokio::test]
async fn websocket_duplicate_stream_subscribe_replays_initial_state() {
    let server = TestServer::start().await;
    let (_editor_id, token) = server.session("editor", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Repeated subscription"
        }))
        .await;
    let mut socket = server.connect(&token).await;
    consume_initial_access(&mut socket).await;

    let first = subscribe_stream(&mut socket, page.id).await;
    assert!(!first.is_empty(), "first subscription state");

    let second = subscribe_stream(&mut socket, page.id).await;
    assert_eq!(
        second, first,
        "a duplicate subscription must replay the full current state"
    );
}

// Requirement: FR-COLLAB-007 — a `document` subscription event carries the
// actor and server timestamp of the persisted update it announces.
#[tokio::test]
async fn websocket_document_events_carry_actor_and_timestamp() {
    let server = TestServer::start().await;
    let (editor_id, editor_token) = server.session("editor", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Activity"
        }))
        .await;
    let mut socket = server.connect(&editor_token).await;
    consume_initial_access(&mut socket).await;
    let subscribed = subscribe_outcome(&mut socket, page.id, json!({"kind": "document"})).await;
    assert_eq!(subscribed["type"], json!("subscribed"));
    let _initial = receive_binary(&mut socket).await;

    send_json(
        &mut socket,
        json!({
            "type": "define_shape",
            "document_id": page.id,
            "name": "page",
            "sections": { "title": "string" }
        }),
    )
    .await;
    let _shape_event = next_text_of_type(&mut socket, "document_event").await;
    let _shape_update = receive_binary(&mut socket).await;

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Changed" }
        }),
    )
    .await;

    let event = next_text_of_type(&mut socket, "document_event").await;
    assert_eq!(event["document_id"], json!(page.id));
    assert_eq!(event["actor_id"], json!(editor_id.to_string()));
    assert_eq!(event["resync"], json!(false));
    let created_at = event["created_at"].as_str().expect("event timestamp");
    assert!(
        chrono::DateTime::parse_from_rfc3339(created_at).is_ok(),
        "{created_at}"
    );
    assert!(!receive_binary(&mut socket).await.is_empty());
}

// NFR-RELIABILITY-018: section commands sent over the WebSocket are made on
// the repository's own copy of the document, so two of them are stored under
// one CRDT client; a subscriber still receives each change.
#[tokio::test]
async fn websocket_section_commands_are_stored_under_one_crdt_client() {
    let server = TestServer::start().await;
    let (_, editor_token) = server.session("editor", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Clients"
        }))
        .await;
    let mut editor = server.connect(&editor_token).await;
    consume_initial_access(&mut editor).await;
    let subscribed = subscribe_outcome(&mut editor, page.id, json!({"kind": "document"})).await;
    assert_eq!(subscribed["type"], json!("subscribed"));
    let _initial = receive_binary(&mut editor).await;
    send_json(
        &mut editor,
        json!({
            "type": "define_shape",
            "document_id": page.id,
            "name": "page",
            "sections": { "title": "string" }
        }),
    )
    .await;
    let _shape_event = next_text_of_type(&mut editor, "document_event").await;
    let _shape_update = receive_binary(&mut editor).await;

    let mut watcher = server.connect(&editor_token).await;
    consume_initial_access(&mut watcher).await;
    let subscribed = subscribe_outcome(
        &mut watcher,
        page.id,
        json!({"kind": "sections", "sections": ["title"]}),
    )
    .await;
    assert_eq!(subscribed["type"], json!("subscribed"));
    let initial = next_text_of_type(&mut watcher, "section_event").await;
    assert_eq!(initial["section"], json!("title"));

    for title in ["One", "Two"] {
        send_json(
            &mut editor,
            json!({
                "type": "set_section",
                "document_id": page.id,
                "operation": { "section": "title", "value": title }
            }),
        )
        .await;
        let _event = next_text_of_type(&mut editor, "document_event").await;
        assert!(!receive_binary(&mut editor).await.is_empty());
        let change = next_text_of_type(&mut watcher, "section_event").await;
        assert_eq!(change["section"], json!("title"), "{change}");
        assert_eq!(change["value"], json!(title), "{change}");
    }

    let events = server
        .documents
        .list_updates(page.id, None, 2)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(events.len(), 2);
    let clients = events
        .iter()
        .map(|event| {
            crate::crdt::decode_update(&event.update)
                .unwrap()
                .insertions(true)
                .iter()
                .map(|(client, _)| client.get())
                .collect::<std::collections::BTreeSet<_>>()
        })
        .collect::<Vec<_>>();
    assert_eq!(clients[0].len(), 1, "{clients:?}");
    assert_eq!(clients[0], clients[1], "one client made both commands");
}

// Requirement: open one authenticated WebSocket at `/api/ws` and subscribe
// with `mode`:
//   {"kind":"stream"}                       binary Yrs updates
//   {"kind":"document"}                     document_event before each delta
//   {"kind":"sections","sections":[...]}    section_event for those sections
// The server replies `{"type":"subscribed",...}` and then the initial state
// (full Yrs state, or the selected section values). Repeated subscriptions
// to the same document and mode are refcounted by the client hub.
#[tokio::test]
async fn websocket_subscriptions_emit_document_and_selected_section_events() {
    let state = test_state();
    let document = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({"content_type": "page"}))
        .await
        .unwrap();
    for request in [
        serde_json::json!({
            "type": "define_shape",
            "name": "profile",
            "sections": { "displayName": "string" }
        }),
        serde_json::json!({
            "type": "set_section",
            "operation": {
                "section": "displayName",
                "value": "Alice"
            }
        }),
    ] {
        let message = command(document.id, request);
        process_ws_message(
            &state,
            "session",
            document.id,
            message,
            Some(UserId::new()),
            true,
        )
        .await
        .unwrap();
    }

    let loaded = state
        .dependencies
        .document_repository
        .load_document(document.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(loaded.last_event_id, 2);
    let initial_values =
        initial_section_values(loaded.document(), &["displayName".to_string()]).unwrap();
    assert_eq!(initial_values.len(), 1);
    assert_eq!(initial_values[0].value, Some(serde_json::json!("Alice")));

    let mut copy = state
        .dependencies
        .document_repository
        .load_document(document.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let before = copy.state_vector();
    copy.set_section(&SetSection {
        section: "displayName".into(),
        value: serde_json::json!("Bob"),
    })
    .unwrap();
    let update = copy.encode_state_since(&before);
    let persisted = persist_update(&state, document.id, UserId::new(), &update)
        .await
        .unwrap();
    let event = persisted.stored().expect("stored");
    assert_eq!(event.section_changes.len(), 1);
    assert_eq!(event.section_changes[0].section, "displayName");
    assert_eq!(
        event.section_changes[0].value,
        Some(serde_json::json!("Bob"))
    );
}

#[tokio::test]
async fn two_websocket_sessions_share_inline_reference_updates() {
    let users = Arc::new(InMemoryUserRepository::new());
    let documents = Arc::new(InMemoryDocumentRepository::default());
    let sessions = Arc::new(InMemorySessionRepository::with_users(users.clone()));
    let access = Arc::new(InMemoryAccessRepository::default());

    let alice = test_user("alice".to_string(), "alice-password");
    let bob = test_user("bob".to_string(), "bob-password");
    for user in [&alice, &bob] {
        users.create_user(user).await.unwrap();
    }
    let alice_token = "alice-session-token";
    let bob_token = "bob-session-token";
    for (token, user) in [(alice_token, &alice), (bob_token, &bob)] {
        sessions
            .create_session(&hash_session_token(token), user.id, &user.password_hash)
            .await
            .unwrap();
    }

    let document = documents
        .create_document(&serde_json::json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await
        .unwrap();
    for user in [&alice, &bob] {
        access
            .set_relation(
                &SubjectId::user(user.id),
                "document",
                &document.id.to_string(),
                "editor",
            )
            .await
            .unwrap();
    }

    let section_id = planrs_api::PageSectionId::new().to_string();
    let reference_target = DocumentId::new().to_string();
    let mut initial = CrdtDocument::new();
    initial
        .define_shape(
            "page".into(),
            BTreeMap::from([
                ("checklist".into(), SectionType::Array),
                ("scratch".into(), SectionType::String),
            ]),
        )
        .unwrap();
    initial
        .set_page_blocks(&json!([text_with_reference(
            &section_id,
            &reference_target,
            "Cached title"
        )]))
        .unwrap();
    let initial_state = initial.encode_state();
    let initial_state_vector = initial.state_vector();
    documents
        .append_update(document.id, alice.id, &initial_state)
        .await
        .unwrap();

    let app = with_web_dir(
        Dependencies {
            user_repository: users,
            document_repository: documents.clone(),
            session_repository: sessions,
            access_repository: access.clone(),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::new()),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(
                documents.clone(),
                access,
            )),
            oidc: None,
            blob_store: test_blob_store(),
            link_previews: None,
            plugins: None,
        },
        std::env::temp_dir().join(format!("planrs-ws-{}", Uuid::now_v7())),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let url = format!("ws://{address}/api/ws");

    let mut alice_socket = connect_client(&url, alice_token).await;
    let mut bob_socket = connect_client(&url, bob_token).await;
    let alice_initial_update = subscribe_stream(&mut alice_socket, document.id).await;
    let bob_initial_update = subscribe_stream(&mut bob_socket, document.id).await;
    for bytes in [&alice_initial_update, &bob_initial_update] {
        let mut replica = CrdtDocument::new();
        replica.apply_update(&bytes[DOCUMENT_ID_BYTES..]).unwrap();
        assert_eq!(
            replica.snapshot().unwrap().blocks[0]["value"],
            text_with_reference(&section_id, &reference_target, "Cached title")["value"]
        );
    }

    let mut alice_document = CrdtDocument::new();
    alice_document.apply_update(&initial_state).unwrap();
    alice_document
        .set_page_block(
            0,
            &text_with_reference(&section_id, &reference_target, "Resolved title"),
        )
        .unwrap();
    let update = alice_document.encode_state_since(&initial_state_vector);
    let mut frame = document.id.as_uuid().as_bytes().to_vec();
    frame.extend_from_slice(&update);
    alice_socket
        .send(ClientMessage::Binary(frame.into()))
        .await
        .unwrap();

    let alice_update = receive_binary(&mut alice_socket).await;
    let bob_update = receive_binary(&mut bob_socket).await;
    assert_eq!(alice_update, bob_update);
    assert_eq!(
        &alice_update[..DOCUMENT_ID_BYTES],
        document.id.as_uuid().as_bytes()
    );
    for update in [&alice_update, &bob_update] {
        let mut replica = CrdtDocument::new();
        replica.apply_update(&initial_state).unwrap();
        replica.apply_update(&update[DOCUMENT_ID_BYTES..]).unwrap();
        let snapshot = replica.snapshot().unwrap();
        assert_eq!(
            snapshot.blocks[0]["value"],
            text_with_reference(&section_id, &reference_target, "Resolved title")["value"]
        );
    }

    let upstream = document_snapshot(&documents, document.id).await;
    assert_eq!(
        upstream.blocks[0]["value"],
        text_with_reference(&section_id, &reference_target, "Resolved title")["value"]
    );

    server.abort();
}

#[tokio::test]
async fn websocket_persists_and_recovers_binary_yrs_updates() {
    let state = test_state();
    let document = state
        .dependencies
        .document_repository
        .create_document(&serde_json::json!({"content_type": "page"}))
        .await
        .unwrap();
    let mut client = CrdtDocument::default();
    client
        .define_shape(
            "note".into(),
            [("title".into(), SectionType::String)].into(),
        )
        .unwrap();

    persist_update(&state, document.id, UserId::new(), &client.encode_state())
        .await
        .unwrap();
    let loaded = state
        .dependencies
        .document_repository
        .load_document(document.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        loaded.document().snapshot().unwrap().shape.unwrap().name,
        "note"
    );
}

// Requirement: every binary frame starts with the 16-byte document UUID.
// The rest is a raw Yrs update or a `YRSCHNK1` chunk: 8-byte magic,
// 16-byte transfer UUID, zero-based chunk index (u32 big-endian), chunk
// count (u32), total update length (u64), then up to 256 KiB of payload.
// Transfers are limited to 256 MiB; the hub routes by document id and
// reassembles chunks per document.
#[test]
fn chunk_assembler_reassembles_large_yrs_updates() {
    let transfer_id = Uuid::now_v7();
    let update = vec![7; WS_CHUNK_SIZE + 12];
    let chunk_count = 2_u32;
    let mut assembler = UpdateAssembler::default();
    let mut result = None;
    for (index, chunk) in update.chunks(WS_CHUNK_SIZE).enumerate() {
        let mut frame = Vec::new();
        frame.extend_from_slice(WS_CHUNK_MAGIC);
        frame.extend_from_slice(transfer_id.as_bytes());
        frame.extend_from_slice(&u32::try_from(index).unwrap().to_be_bytes());
        frame.extend_from_slice(&chunk_count.to_be_bytes());
        frame.extend_from_slice(&(update.len() as u64).to_be_bytes());
        frame.extend_from_slice(chunk);
        result = assembler.push(&frame).unwrap().or(result);
    }
    assert_eq!(result, Some(update));
}

#[test]
fn chunk_assembler_rejects_out_of_order_chunks() {
    let id = Uuid::now_v7();
    let mut assembler = UpdateAssembler::default();
    let mut frame = Vec::new();
    frame.extend_from_slice(WS_CHUNK_MAGIC);
    frame.extend_from_slice(id.as_bytes());
    frame.extend_from_slice(&1_u32.to_be_bytes());
    frame.extend_from_slice(&2_u32.to_be_bytes());
    frame.extend_from_slice(&((WS_CHUNK_SIZE + 1) as u64).to_be_bytes());
    frame.push(1);
    assert!(assembler.push(&frame).is_err());
}

// FR-COLLAB-018: a connection holds a document's transfer only while it is
// in progress, so frames naming any number of documents leave nothing behind.
#[test]
fn a_connection_keeps_only_transfers_in_progress() {
    let mut assemblers = std::collections::HashMap::new();
    for _ in 0..1_000 {
        let update = assemble_update(&mut assemblers, DocumentId::new(), &[0, 0]).unwrap();
        assert_eq!(update, Some(vec![0, 0]));
    }
    assert!(assemblers.is_empty());

    // A chunked transfer is kept until its last chunk, and not after.
    let document = DocumentId::new();
    let transfer = Uuid::now_v7();
    let total = WS_CHUNK_SIZE as u64 + 1;
    let first = chunk_frame(transfer, 0, 2, total, &vec![1; WS_CHUNK_SIZE]);
    assert_eq!(
        assemble_update(&mut assemblers, document, &first).unwrap(),
        None
    );
    assert_eq!(assemblers.len(), 1);
    let last = chunk_frame(transfer, 1, 2, total, &[1]);
    assert!(
        assemble_update(&mut assemblers, document, &last)
            .unwrap()
            .is_some()
    );
    assert!(assemblers.is_empty());

    // Nor does a transfer that breaks off.
    assert_eq!(
        assemble_update(&mut assemblers, document, &first).unwrap(),
        None
    );
    let stray = chunk_frame(Uuid::now_v7(), 1, 2, total, &[1]);
    assert!(assemble_update(&mut assemblers, document, &stray).is_err());
    assert!(assemblers.is_empty());
}

/// A `YRSCHNK1` frame: chunk `index` of `chunk_count` of a transfer that
/// announces `total_len` bytes.
fn chunk_frame(
    transfer: Uuid,
    index: u32,
    chunk_count: u32,
    total_len: u64,
    payload: &[u8],
) -> Vec<u8> {
    let mut frame = Vec::new();
    frame.extend_from_slice(WS_CHUNK_MAGIC);
    frame.extend_from_slice(transfer.as_bytes());
    frame.extend_from_slice(&index.to_be_bytes());
    frame.extend_from_slice(&chunk_count.to_be_bytes());
    frame.extend_from_slice(&total_len.to_be_bytes());
    frame.extend_from_slice(payload);
    frame
}

/// Sends an update as the client does: whole, or in chunks of
/// `WS_CHUNK_SIZE` when it is larger.
async fn send_update(socket: &mut ClientSocket, document_id: DocumentId, update: &[u8]) {
    if update.len() <= WS_CHUNK_SIZE {
        send_binary_frame(socket, document_id, update).await;
        return;
    }
    let transfer = Uuid::now_v7();
    let chunks: Vec<&[u8]> = update.chunks(WS_CHUNK_SIZE).collect();
    let chunk_count = u32::try_from(chunks.len()).unwrap();
    for (index, chunk) in chunks.into_iter().enumerate() {
        let frame = chunk_frame(
            transfer,
            u32::try_from(index).unwrap(),
            chunk_count,
            update.len() as u64,
            chunk,
        );
        send_binary_frame(socket, document_id, &frame).await;
    }
}

/// The id an answer names an update by (FR-COLLAB-018).
fn update_id_of(update: &[u8]) -> Value {
    json!(crate::crdt::update_id(update).unwrap())
}

/// Two title edits made one after the other on a copy of the server's
/// state, as a client sends them.
async fn consecutive_title_updates(
    state: &AppState,
    document_id: DocumentId,
    first: &str,
    second: &str,
) -> (Vec<u8>, Vec<u8>) {
    let mut document = state
        .dependencies
        .document_repository
        .load_document(document_id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let mut edit = |value: &str| {
        let before = document.state_vector();
        document
            .set_section(&SetSection {
                section: "title".into(),
                value: json!(value),
            })
            .unwrap();
        document.encode_state_since(&before)
    };
    (edit(first), edit(second))
}

// FR-COLLAB-018
#[tokio::test]
async fn binary_updates_get_one_answer_each_in_order() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    let notes = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Notes"}))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    seed_page_shape(&server.state, notes.id, "Read only").await;
    let bob = SubjectId::user(bob_id);
    server
        .grant(&bob, "document", &page.id.to_string(), "editor")
        .await;
    server
        .grant(&bob, "document", &notes.id.to_string(), "viewer")
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _page_state = subscribe_stream(&mut socket, page.id).await;
    let _notes_state = subscribe_stream(&mut socket, notes.id).await;

    // A stored update, one the member may not make, and another stored
    // one, sent back to back on one connection.
    let (first, second) = consecutive_title_updates(&server.state, page.id, "One", "Two").await;
    let refused = queued_title_update(&server.state, notes.id, "Hacked").await;
    send_binary_frame(&mut socket, page.id, &first).await;
    send_binary_frame(&mut socket, notes.id, &refused).await;
    send_binary_frame(&mut socket, page.id, &second).await;

    let answers = [
        next_update_answer(&mut socket).await,
        next_update_answer(&mut socket).await,
        next_update_answer(&mut socket).await,
    ];
    // Each answer names its update by the id computed from its bytes.
    assert_eq!(answers[0]["type"], json!("update_ack"), "{}", answers[0]);
    assert_eq!(answers[0]["document_id"], json!(page.id));
    assert_eq!(answers[0]["update_id"], update_id_of(&first));
    assert_eq!(
        answers[1],
        json!({
            "type": "update_rejected",
            "document_id": notes.id,
            "update_id": update_id_of(&refused),
            "message": "Forbidden",
            "retry": false
        })
    );
    assert_eq!(answers[2]["type"], json!("update_ack"), "{}", answers[2]);
    assert_eq!(answers[2]["document_id"], json!(page.id));
    assert_eq!(answers[2]["update_id"], update_id_of(&second));
    assert_ne!(answers[0]["update_id"], answers[2]["update_id"]);
    assert!(answers[0]["id"].as_i64().unwrap() < answers[2]["id"].as_i64().unwrap());
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Two"))
    );
    assert_eq!(
        server.snapshot_section(notes.id, "title").await,
        Some(json!("Read only"))
    );

    // The refusal left the subscription open: a later update of the
    // document still reaches the connection.
    let later = queued_title_update(&server.state, notes.id, "Edited elsewhere").await;
    persist_update(&server.state, notes.id, UserId::new(), &later)
        .await
        .unwrap();
    loop {
        // Echoes of the page's own updates may come first.
        let frame = receive_binary(&mut socket).await;
        if frame[..DOCUMENT_ID_BYTES] == *notes.id.as_uuid().as_bytes() {
            break;
        }
    }
}

// FR-COLLAB-018
#[tokio::test]
async fn update_rejected_says_whether_to_retry() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let bob = SubjectId::user(bob_id);
    let mut documents = Vec::new();
    for (title, relation) in [
        ("Editable", "editor"),
        ("Readable", "viewer"),
        ("Trashed", "editor"),
        ("Watched", "editor"),
        ("Unsubscribed", "editor"),
    ] {
        let document = server
            .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": title}))
            .await;
        seed_page_shape(&server.state, document.id, "Original").await;
        server
            .grant(&bob, "document", &document.id.to_string(), relation)
            .await;
        documents.push(document.id);
    }
    let [editable, readable, trashed, watched, unsubscribed]: [DocumentId; 5] =
        documents.try_into().unwrap();

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    for document_id in [editable, readable, trashed] {
        let _state = subscribe_stream(&mut socket, document_id).await;
    }
    let watching = subscribe_outcome(
        &mut socket,
        watched,
        json!({"kind": "sections", "sections": ["title"]}),
    )
    .await;
    assert_eq!(watching["type"], json!("subscribed"));
    let refusal = |answer: Value| (answer["message"].clone(), answer["retry"].clone());

    // Final: the member may only read the document.
    let update = queued_title_update(&server.state, readable, "Hacked").await;
    send_binary_frame(&mut socket, readable, &update).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["update_id"], update_id_of(&update));
    assert_eq!(refusal(rejected), (json!("Forbidden"), json!(false)));

    // Final: the update cannot be applied. Bytes that are no update are
    // named by their hash.
    send_binary_frame(&mut socket, editable, &[1, 2, 3]).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(
        rejected["update_id"],
        json!(crate::crdt::update_hash_id(&[1, 2, 3]))
    );
    let (message, retry) = refusal(rejected);
    assert!(
        message
            .as_str()
            .unwrap()
            .starts_with("Invalid document update"),
        "{message}"
    );
    assert_eq!(retry, json!(false));

    // Final: the document is in the trash. Depending on whether the
    // connection rechecked its grant first, the server says so or that the
    // member may no longer write.
    let update = queued_title_update(&server.state, trashed, "Too late").await;
    assert!(
        server
            .state
            .dependencies
            .document_repository
            .delete_document(trashed, bob_id)
            .await
            .unwrap()
    );
    send_binary_frame(&mut socket, trashed, &update).await;
    let (message, retry) = refusal(expect_update_rejected(&mut socket).await);
    assert!(
        message == json!("Document is in the trash") || message == json!("Forbidden"),
        "{message}"
    );
    assert_eq!(retry, json!(false));

    // Retryable: the connection holds no stream or document subscription
    // to the document, whatever the member's grant.
    for document_id in [watched, unsubscribed] {
        let update = queued_title_update(&server.state, document_id, "Early").await;
        send_binary_frame(&mut socket, document_id, &update).await;
        assert_eq!(
            refusal(expect_update_rejected(&mut socket).await),
            (json!("No writable subscription"), json!(true))
        );
    }

    // A refused chunked transfer is collected to its last chunk and
    // answered once, then, naming the whole update.
    let long_title = "x".repeat(WS_CHUNK_SIZE + 1024);
    let large = queued_title_update(&server.state, readable, &long_title).await;
    assert!(large.len() > WS_CHUNK_SIZE);
    send_update(&mut socket, readable, &large).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["update_id"], update_id_of(&large));
    assert_eq!(refusal(rejected), (json!("Forbidden"), json!(false)));
    // And a stored one is acknowledged by the same id.
    let large = queued_title_update(&server.state, editable, &long_title).await;
    send_update(&mut socket, editable, &large).await;
    let answer = next_update_answer(&mut socket).await;
    assert_eq!(answer["type"], json!("update_ack"), "{answer}");
    assert_eq!(answer["update_id"], update_id_of(&large));
    let total = WS_CHUNK_SIZE as u64 + 1;

    // Final: a transfer over the size limit.
    let over_limit = 256 * 1024 * 1024 + 1_u64;
    let chunk_count = u32::try_from(over_limit.div_ceil(WS_CHUNK_SIZE as u64)).unwrap();
    let transfer = Uuid::now_v7();
    send_binary_frame(
        &mut socket,
        editable,
        &chunk_frame(transfer, 0, chunk_count, over_limit, &[0]),
    )
    .await;
    send_binary_frame(
        &mut socket,
        editable,
        &chunk_frame(transfer, chunk_count - 1, chunk_count, over_limit, &[0]),
    )
    .await;
    // No complete update arrived: there is no id to name it by.
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["update_id"], Value::Null);
    let (message, retry) = refusal(rejected);
    assert!(
        message.as_str().unwrap().contains("transfer limit"),
        "{message}"
    );
    assert_eq!(retry, json!(false));

    // Retryable: a chunked transfer that broke off.
    send_binary_frame(
        &mut socket,
        editable,
        &chunk_frame(Uuid::now_v7(), 1, 2, total, &[0]),
    )
    .await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["update_id"], Value::Null);
    assert_eq!(
        refusal(rejected),
        (
            json!("Yrs transfer did not start with the first chunk"),
            json!(true)
        )
    );

    // Each refusal above was the only answer to its update: the next
    // answer belongs to the next update.
    let update = queued_title_update(&server.state, editable, "Stored").await;
    send_binary_frame(&mut socket, editable, &update).await;
    let answer = next_update_answer(&mut socket).await;
    assert_eq!(answer["type"], json!("update_ack"), "{answer}");
    assert_eq!(answer["document_id"], json!(editable));
    assert_eq!(answer["update_id"], update_id_of(&update));

    // Retryable: the server could not store the update. Final: the
    // document is gone or the update was refused for what it is.
    let storage = RepositoryError::storage::<String>("Failed to append update")("disk full".into());
    assert_eq!(
        UpdateRefusal::from_error(storage.into()),
        UpdateRefusal::for_now(INTERNAL_ERROR_MESSAGE)
    );
    assert_eq!(
        UpdateRefusal::from_error(RepositoryError::DocumentTrashed.into()),
        UpdateRefusal::of_update("Document is in the trash")
    );
    assert_eq!(
        UpdateRefusal::from_error(HandlerError::from("Document not found".to_string())),
        UpdateRefusal::of_update("Document not found")
    );
    assert!(
        !UpdateRefusal::from_error(RepositoryError::InvalidUpdate("truncated".into()).into()).retry
    );
    // Only the frame that ends an update is answered.
    assert!(ends_update(&[1, 2, 3]));
    assert!(!ends_update(&chunk_frame(transfer, 0, 2, total, &[])));
    assert!(ends_update(&chunk_frame(transfer, 1, 2, total, &[])));
}

/// The ids of a document's stored events, newest first.
async fn stored_event_ids(state: &AppState, document_id: DocumentId) -> Vec<i64> {
    state
        .dependencies
        .document_repository
        .list_updates(document_id, None, 100)
        .await
        .unwrap()
        .unwrap()
        .into_iter()
        .map(|event| event.id)
        .collect()
}

// FR-COLLAB-020
#[tokio::test]
async fn a_replayed_update_is_acknowledged_without_being_stored_or_relayed() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (carol_id, carol_token) = server.session("carol", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    for (user_id, relation) in [(bob_id, "editor"), (carol_id, "viewer")] {
        server
            .grant(
                &SubjectId::user(user_id),
                "document",
                &page.id.to_string(),
                relation,
            )
            .await;
    }

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _state = subscribe_stream(&mut socket, page.id).await;
    let mut watcher = server.connect(&carol_token).await;
    consume_initial_access(&mut watcher).await;
    let _state = subscribe_stream(&mut watcher, page.id).await;

    let (first, second) = consecutive_title_updates(&server.state, page.id, "One", "Two").await;
    for update in [&first, &second] {
        send_binary_frame(&mut socket, page.id, update).await;
        let answer = next_update_answer(&mut socket).await;
        assert_eq!(answer["type"], json!("update_ack"), "{answer}");
    }
    let stored = stored_event_ids(&server.state, page.id).await;

    // The first update again, as a client that missed its acknowledgement
    // sends it: acknowledged by its own id with the document's newest
    // event, and stored nowhere.
    send_binary_frame(&mut socket, page.id, &first).await;
    assert_eq!(
        next_update_answer(&mut socket).await,
        json!({
            "type": "update_ack",
            "document_id": page.id,
            "update_id": update_id_of(&first),
            "id": stored[0]
        })
    );
    assert_eq!(stored_event_ids(&server.state, page.id).await, stored);
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Two"))
    );

    // The other subscriber was sent each stored update and nothing for the
    // replay: the update stored after it is the next frame it receives.
    let marker = queued_title_update(&server.state, page.id, "Three").await;
    send_binary_frame(&mut socket, page.id, &marker).await;
    let answer = next_update_answer(&mut socket).await;
    assert_eq!(answer["type"], json!("update_ack"), "{answer}");
    let mut relayed = server
        .state
        .dependencies
        .document_repository
        .list_updates(page.id, None, 3)
        .await
        .unwrap()
        .unwrap();
    relayed.reverse();
    assert_eq!(relayed.len(), 3);
    assert_eq!(json!(relayed[2].id), answer["id"]);
    for event in relayed {
        let frame = receive_binary(&mut watcher).await;
        assert_eq!(
            frame[..DOCUMENT_ID_BYTES],
            *page.id.as_uuid().as_bytes(),
            "event {}",
            event.id
        );
        assert_eq!(
            frame[DOCUMENT_ID_BYTES..],
            event.update,
            "event {}",
            event.id
        );
    }
}

// FR-COLLAB-021
#[tokio::test]
async fn an_update_missing_its_predecessors_is_rejected_for_now() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _state = subscribe_stream(&mut socket, page.id).await;
    let stored = stored_event_ids(&server.state, page.id).await;

    // The second of two edits arrives without the first.
    let (first, second) = consecutive_title_updates(&server.state, page.id, "One", "Two").await;
    send_binary_frame(&mut socket, page.id, &second).await;
    assert_eq!(
        expect_update_rejected(&mut socket).await,
        json!({
            "type": "update_rejected",
            "document_id": page.id,
            "update_id": update_id_of(&second),
            "message": "The update depends on changes the server does not have",
            "retry": true
        })
    );
    assert_eq!(stored_event_ids(&server.state, page.id).await, stored);
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original"))
    );
    assert!(
        UpdateRefusal::from_error(RepositoryError::MissingPredecessors.into()).retry,
        "it may be stored once what it depends on arrives"
    );

    // Sent again after what it depends on, it is stored.
    for update in [&first, &second] {
        send_binary_frame(&mut socket, page.id, update).await;
        let answer = next_update_answer(&mut socket).await;
        assert_eq!(answer["type"], json!("update_ack"), "{answer}");
        assert_eq!(answer["update_id"], update_id_of(update));
    }
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Two"))
    );
}

// FR-COLLAB-024
#[tokio::test]
async fn an_update_under_another_members_crdt_client_is_refused() {
    /// An update that sets a property, written under `client` on `state`.
    fn edit_as(client: u64, state: &[u8], name: &str) -> Vec<u8> {
        use yrs::{Map as _, ReadTxn as _, Transact as _};
        let peer = yrs::Doc::with_client_id(client);
        let properties = peer.get_or_insert_map(crate::crdt::PROPERTIES_ROOT);
        peer.transact_mut()
            .apply_update(yrs::Update::decode_v1(state).unwrap())
            .unwrap();
        let before = peer.transact().state_vector();
        properties.insert(&mut peer.transact_mut(), name, "x");
        peer.transact().encode_state_as_update_v1(&before)
    }

    let server = TestServer::start().await;
    let (ann_id, ann_token) = server.session("ann", "member").await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    for member in [ann_id, bob_id] {
        server
            .grant(
                &SubjectId::user(member),
                "document",
                &page.id.to_string(),
                "editor",
            )
            .await;
    }
    let mut ann = server.connect(&ann_token).await;
    consume_initial_access(&mut ann).await;
    let state = subscribe_stream(&mut ann, page.id).await[16..].to_vec();
    let mut bob = server.connect(&bob_token).await;
    consume_initial_access(&mut bob).await;
    let _ = subscribe_stream(&mut bob, page.id).await;

    // Ann writes under client 41.
    let first = edit_as(41, &state, "ann");
    send_binary_frame(&mut ann, page.id, &first).await;
    assert_eq!(
        next_update_answer(&mut ann).await["type"],
        json!("update_ack")
    );
    next_relayed_update(&mut bob, page.id).await;
    let stored = stored_event_ids(&server.state, page.id).await;

    // Bob writing under it, as her next clocks, is refused finally, and
    // the subscription stays.
    let mut held = CrdtDocument::restore(&state, &[]).unwrap();
    held.apply_update(&first).unwrap();
    let spoofed = edit_as(41, &held.encode_state(), "bob");
    send_binary_frame(&mut bob, page.id, &spoofed).await;
    let rejected = expect_update_rejected(&mut bob).await;
    assert_eq!(rejected["retry"], json!(false), "{rejected}");
    assert_eq!(rejected["update_id"], update_id_of(&spoofed));
    assert_eq!(
        rejected["message"],
        json!("The update writes under another editing session's identity")
    );
    assert_eq!(stored_event_ids(&server.state, page.id).await, stored);

    // Under a client of his own it is stored, and Ann goes on under hers.
    send_binary_frame(&mut bob, page.id, &edit_as(42, &held.encode_state(), "bob")).await;
    assert_eq!(
        next_update_answer(&mut bob).await["type"],
        json!("update_ack")
    );
    send_binary_frame(
        &mut ann,
        page.id,
        &edit_as(41, &held.encode_state(), "more"),
    )
    .await;
    assert_eq!(
        next_update_answer(&mut ann).await["type"],
        json!("update_ack")
    );
}

// FR-COLLAB-023
#[tokio::test]
async fn a_subscription_naming_what_the_device_holds_gets_only_the_rest() {
    use base64::Engine as _;
    use yrs::updates::encoder::Encode as _;

    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;

    // The device takes the whole state once.
    let whole = subscribe_stream(&mut socket, page.id).await[16..].to_vec();
    let device = CrdtDocument::restore(&whole, &[]).unwrap();
    let held = base64::engine::general_purpose::STANDARD.encode(device.state_vector().encode_v1());
    send_json(
        &mut socket,
        json!({"type": "unsubscribe", "document_id": page.id, "mode": {"kind": "stream"}}),
    )
    .await;

    // Someone edits; the device subscribes again, naming what it holds.
    let (first, _) = consecutive_title_updates(&server.state, page.id, "One", "Two").await;
    persist_update(&server.state, page.id, bob_id, &first)
        .await
        .unwrap();
    let subscribe_since = |vector: &str| {
        json!({
            "type": "subscribe",
            "document_id": page.id,
            "mode": {"kind": "stream"},
            "state_vector": vector,
        })
    };
    send_json(&mut socket, subscribe_since(&held)).await;
    let subscribed = next_text_of_type(&mut socket, "subscribed").await;
    assert_eq!(subscribed["since"], json!(true), "{subscribed}");
    let rest = receive_binary(&mut socket).await;
    let rest = &rest[16..];
    assert!(
        rest.len() * 2 < whole.len(),
        "{} bytes for one edit, {} for the document",
        rest.len(),
        whole.len()
    );
    // What it held plus the rest is what the server holds.
    let mut merged = CrdtDocument::restore(&whole, &[]).unwrap();
    merged.apply_update(rest).unwrap();
    assert_eq!(
        merged.get_section("title").unwrap(),
        server.snapshot_section(page.id, "title").await
    );
    assert_eq!(merged.get_section("title").unwrap(), Some(json!("One")));

    // Bytes that are no state vector are answered the whole state.
    send_json(
        &mut socket,
        json!({"type": "unsubscribe", "document_id": page.id, "mode": {"kind": "stream"}}),
    )
    .await;
    // So is a vector that holds nothing of the document, and one that
    // holds what the server never stored: a difference would leave that on
    // the device unnoticed.
    let mut ahead = CrdtDocument::restore(&whole, &[]).unwrap();
    ahead.set_property("local", &json!("only")).unwrap();
    let ahead = base64::engine::general_purpose::STANDARD.encode(ahead.state_vector().encode_v1());
    for vector in ["/////w==", "AA==", ahead.as_str()] {
        send_json(&mut socket, subscribe_since(vector)).await;
        let subscribed = next_text_of_type(&mut socket, "subscribed").await;
        assert_eq!(subscribed["since"], json!(false), "{vector}: {subscribed}");
        let state = receive_binary(&mut socket).await;
        let fresh = CrdtDocument::restore(&state[16..], &[]).unwrap();
        assert_eq!(fresh.get_section("title").unwrap(), Some(json!("One")));
        send_json(
            &mut socket,
            json!({"type": "unsubscribe", "document_id": page.id, "mode": {"kind": "stream"}}),
        )
        .await;
    }
}

// NFR-RELIABILITY-022
#[tokio::test]
async fn an_update_nested_too_deep_is_refused_and_the_connection_goes_on() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _state = subscribe_stream(&mut socket, page.id).await;
    let stored = stored_event_ids(&server.state, page.id).await;

    // One value of 50,000 nested lists: a decoder that recurses would
    // overflow its stack, and the process with it.
    let mut deep = vec![1, 1, 1, 0, 8 | 0x20, 1, 10];
    deep.extend_from_slice(b"properties");
    deep.extend([1, b'k', 1]);
    deep.extend(std::iter::repeat_n([117, 1], 50_000).flatten());
    deep.extend([126, 0]);
    send_binary_frame(&mut socket, page.id, &deep).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["retry"], json!(false), "{rejected}");
    assert_eq!(
        rejected["update_id"],
        json!(crate::crdt::update_hash_id(&deep)),
        "named by its bytes: it was never decoded"
    );
    assert_eq!(stored_event_ids(&server.state, page.id).await, stored);

    // The connection, its subscription, and the document still work.
    let (first, _) = consecutive_title_updates(&server.state, page.id, "One", "Two").await;
    send_binary_frame(&mut socket, page.id, &first).await;
    let answer = next_update_answer(&mut socket).await;
    assert_eq!(answer["type"], json!("update_ack"), "{answer}");
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("One"))
    );
}

#[tokio::test]
async fn serves_built_frontend_beside_the_api() {
    let dir = std::env::temp_dir().join(format!("planrs-web-{}", Uuid::now_v7()));
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    std::fs::write(
        dir.join("index.html"),
        "<!doctype html><title>planrs</title>",
    )
    .unwrap();
    std::fs::write(dir.join("assets/app.js"), "console.log('planrs')").unwrap();

    let app = with_web_dir(
        Dependencies {
            user_repository: Arc::new(InMemoryUserRepository::new()),
            document_repository: Arc::new(InMemoryDocumentRepository::default()),
            session_repository: Arc::new(InMemorySessionRepository::default()),
            access_repository: Arc::new(InMemoryAccessRepository::default()),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::new()),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: detached_batch_writer(),
            oidc: None,
            blob_store: test_blob_store(),
            link_previews: None,
            plugins: None,
        },
        &dir,
    );

    let request = |uri: &str| {
        axum::http::Request::builder()
            .uri(uri)
            .body(axum::body::Body::empty())
            .unwrap()
    };

    let response = tower::ServiceExt::oneshot(app.clone(), request("/"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert!(String::from_utf8_lossy(&body).contains("<title>planrs</title>"));

    let response = tower::ServiceExt::oneshot(app.clone(), request("/assets/app.js"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .is_some_and(|value| value.to_str().unwrap().contains("javascript"))
    );

    // Unknown API paths stay 404 instead of returning the SPA shell.
    let response = tower::ServiceExt::oneshot(app, request("/api/missing"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    std::fs::remove_dir_all(&dir).ok();
}

// FR-API-008, FR-API-009
#[tokio::test]
async fn static_assets_and_shell_carry_the_expected_cache_control() {
    let dir = std::env::temp_dir().join(format!("planrs-web-cache-{}", Uuid::now_v7()));
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    std::fs::write(
        dir.join("index.html"),
        "<!doctype html><title>planrs</title>",
    )
    .unwrap();
    std::fs::write(
        dir.join("sw.js"),
        "self.addEventListener('fetch', () => {})",
    )
    .unwrap();
    std::fs::write(dir.join("sw-assets.json"), r#"{"version":"1","assets":[]}"#).unwrap();
    std::fs::write(dir.join("assets/app-abc.js"), "console.log('planrs')").unwrap();

    let app = with_web_dir(
        Dependencies {
            user_repository: Arc::new(InMemoryUserRepository::new()),
            document_repository: Arc::new(InMemoryDocumentRepository::default()),
            session_repository: Arc::new(InMemorySessionRepository::default()),
            access_repository: Arc::new(InMemoryAccessRepository::default()),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::new()),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: detached_batch_writer(),
            oidc: None,
            blob_store: test_blob_store(),
            link_previews: None,
            plugins: None,
        },
        &dir,
    );

    let get = |uri: &str| {
        axum::http::Request::builder()
            .uri(uri)
            .body(axum::body::Body::empty())
            .unwrap()
    };

    // Fingerprinted assets under /assets/ are cached immutably for one year.
    let asset = tower::ServiceExt::oneshot(app.clone(), get("/assets/app-abc.js"))
        .await
        .unwrap();
    assert_eq!(asset.status(), StatusCode::OK);
    assert_eq!(
        asset.headers()[axum::http::header::CACHE_CONTROL]
            .to_str()
            .unwrap(),
        "public, max-age=31536000, immutable"
    );
    let asset_etag = asset
        .headers()
        .get(axum::http::header::ETAG)
        .cloned()
        .unwrap();

    // Conditional 304 revalidation preserves the same cache policy.
    let asset_304 = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .uri("/assets/app-abc.js")
            .header(axum::http::header::IF_NONE_MATCH, asset_etag)
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(asset_304.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(
        asset_304.headers()[axum::http::header::CACHE_CONTROL]
            .to_str()
            .unwrap(),
        "public, max-age=31536000, immutable"
    );

    // HTML shell, SPA fallbacks (including missing /assets/* paths), and
    // service worker files use `no-cache` so deploys revalidate without
    // disabling bfcache.
    for uri in [
        "/",
        "/index.html",
        "/deep/spa/path",
        "/assets/missing-chunk.js",
        "/sw.js",
        "/sw-assets.json",
    ] {
        let response = tower::ServiceExt::oneshot(app.clone(), get(uri))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{uri}");
        assert_eq!(
            response.headers()[axum::http::header::CACHE_CONTROL]
                .to_str()
                .unwrap(),
            "no-cache",
            "{uri}"
        );
        if uri == "/" {
            let etag = response
                .headers()
                .get(axum::http::header::ETAG)
                .cloned()
                .unwrap();
            let revalidated = tower::ServiceExt::oneshot(
                app.clone(),
                axum::http::Request::builder()
                    .uri("/")
                    .header(axum::http::header::IF_NONE_MATCH, etag)
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
            assert_eq!(revalidated.status(), StatusCode::NOT_MODIFIED);
            assert_eq!(
                revalidated.headers()[axum::http::header::CACHE_CONTROL]
                    .to_str()
                    .unwrap(),
                "no-cache"
            );
        }
    }

    // API routes retain FR-API-008 (`no-store`) when the frontend is served.
    for (uri, expected_status) in [
        ("/api/setup", StatusCode::OK),
        ("/api/missing", StatusCode::NOT_FOUND),
    ] {
        let response = tower::ServiceExt::oneshot(app.clone(), get(uri))
            .await
            .unwrap();
        assert_eq!(response.status(), expected_status, "{uri}");
        assert_eq!(
            response.headers()[axum::http::header::CACHE_CONTROL]
                .to_str()
                .unwrap(),
            "no-store",
            "{uri}"
        );
    }

    std::fs::remove_dir_all(&dir).ok();
}

// FR-API-009, FR-API-010
#[tokio::test]
async fn precompressed_frontend_assets_are_negotiated_by_accept_encoding() {
    let dir = std::env::temp_dir().join(format!("planrs-web-precomp-{}", Uuid::now_v7()));
    std::fs::create_dir_all(dir.join("assets")).unwrap();

    let index_plain = b"<!doctype html><title>planrs</title>";
    let index_br = b"FAKE-BROTLI-INDEX-BYTES";
    let index_gz = b"FAKE-GZIP-INDEX-BYTES";
    std::fs::write(dir.join("index.html"), index_plain).unwrap();
    std::fs::write(dir.join("index.html.br"), index_br).unwrap();
    std::fs::write(dir.join("index.html.gz"), index_gz).unwrap();

    let asset_plain = b"console.log('planrs')";
    let asset_br = b"FAKE-BROTLI-ASSET-BYTES";
    let asset_gz = b"FAKE-GZIP-ASSET-BYTES";
    std::fs::write(dir.join("assets/app-abc.js"), asset_plain).unwrap();
    std::fs::write(dir.join("assets/app-abc.js.br"), asset_br).unwrap();
    std::fs::write(dir.join("assets/app-abc.js.gz"), asset_gz).unwrap();

    let plain_only = b"console.log('plain')";
    std::fs::write(dir.join("assets/plain-only.js"), plain_only).unwrap();

    let app = with_web_dir(
        Dependencies {
            user_repository: Arc::new(InMemoryUserRepository::new()),
            document_repository: Arc::new(InMemoryDocumentRepository::default()),
            session_repository: Arc::new(InMemorySessionRepository::default()),
            access_repository: Arc::new(InMemoryAccessRepository::default()),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::new()),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: detached_batch_writer(),
            oidc: None,
            blob_store: test_blob_store(),
            link_previews: None,
            plugins: None,
        },
        &dir,
    );

    let send = |uri: &str, accept_encoding: Option<&str>| {
        let mut builder = axum::http::Request::builder().uri(uri);
        if let Some(encoding) = accept_encoding {
            builder = builder.header(axum::http::header::ACCEPT_ENCODING, encoding);
        }
        let req = builder.body(axum::body::Body::empty()).unwrap();
        tower::ServiceExt::oneshot(app.clone(), req)
    };

    // Brotli is preferred over Gzip regardless of header order.
    for accept in ["br, gzip", "gzip, br"] {
        let response = send("/assets/app-abc.js", Some(accept)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[axum::http::header::CONTENT_ENCODING]
                .to_str()
                .unwrap(),
            "br",
            "{accept}"
        );
        assert_eq!(
            response.headers()[axum::http::header::VARY]
                .to_str()
                .unwrap(),
            "accept-encoding",
            "{accept}"
        );
        assert!(
            response.headers()[axum::http::header::CONTENT_TYPE]
                .to_str()
                .unwrap()
                .contains("javascript")
        );
        assert_eq!(
            response.headers()[axum::http::header::CACHE_CONTROL]
                .to_str()
                .unwrap(),
            "public, max-age=31536000, immutable"
        );
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert_eq!(body.as_ref(), asset_br);
    }

    // Gzip is served when only gzip is accepted.
    let response = send("/assets/app-abc.js", Some("gzip")).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[axum::http::header::CONTENT_ENCODING]
            .to_str()
            .unwrap(),
        "gzip"
    );
    assert_eq!(
        response.headers()[axum::http::header::VARY]
            .to_str()
            .unwrap(),
        "accept-encoding"
    );
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert_eq!(body.as_ref(), asset_gz);

    // Without Accept-Encoding, the uncompressed asset is returned.
    let response = send("/assets/app-abc.js", None).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response
            .headers()
            .get(axum::http::header::CONTENT_ENCODING)
            .is_none()
    );
    assert_eq!(
        response.headers()[axum::http::header::VARY]
            .to_str()
            .unwrap(),
        "accept-encoding"
    );
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert_eq!(body.as_ref(), asset_plain);

    // An asset without sidecars falls back to the uncompressed file cleanly.
    let response = send("/assets/plain-only.js", Some("br, gzip"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response
            .headers()
            .get(axum::http::header::CONTENT_ENCODING)
            .is_none()
    );
    assert_eq!(
        response.headers()[axum::http::header::VARY]
            .to_str()
            .unwrap(),
        "accept-encoding"
    );
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert_eq!(body.as_ref(), plain_only);

    // Both `/` and SPA fallbacks negotiate precompressed index.html sidecars.
    for uri in ["/", "/deep/spa/fallback"] {
        let br_res = send(uri, Some("br, gzip")).await.unwrap();
        assert_eq!(br_res.status(), StatusCode::OK, "{uri}");
        assert_eq!(
            br_res.headers()[axum::http::header::CONTENT_ENCODING]
                .to_str()
                .unwrap(),
            "br",
            "{uri}"
        );
        assert_eq!(
            br_res.headers()[axum::http::header::VARY].to_str().unwrap(),
            "accept-encoding",
            "{uri}"
        );
        assert_eq!(
            br_res.headers()[axum::http::header::CACHE_CONTROL]
                .to_str()
                .unwrap(),
            "no-cache",
            "{uri}"
        );
        assert_eq!(
            to_bytes(br_res.into_body(), usize::MAX)
                .await
                .unwrap()
                .as_ref(),
            index_br,
            "{uri}"
        );

        let gz_res = send(uri, Some("gzip")).await.unwrap();
        assert_eq!(gz_res.status(), StatusCode::OK, "{uri}");
        assert_eq!(
            gz_res.headers()[axum::http::header::CONTENT_ENCODING]
                .to_str()
                .unwrap(),
            "gzip",
            "{uri}"
        );
        assert_eq!(
            to_bytes(gz_res.into_body(), usize::MAX)
                .await
                .unwrap()
                .as_ref(),
            index_gz,
            "{uri}"
        );

        let plain_res = send(uri, None).await.unwrap();
        assert_eq!(plain_res.status(), StatusCode::OK, "{uri}");
        assert!(
            plain_res
                .headers()
                .get(axum::http::header::CONTENT_ENCODING)
                .is_none(),
            "{uri}"
        );
        assert_eq!(
            to_bytes(plain_res.into_body(), usize::MAX)
                .await
                .unwrap()
                .as_ref(),
            index_plain,
            "{uri}"
        );
    }

    std::fs::remove_dir_all(&dir).ok();
}

#[tokio::test]
async fn websocket_requires_read_access_to_subscribe_and_write_access_to_mutate() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": PRIVATE_FOLDER,
            "title": "Private page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;

    let mut socket = server.connect(&bob_token).await;
    let initial = consume_initial_access(&mut socket).await;
    assert_eq!(initial["relations"], json!([]));

    let denied = subscribe_outcome(&mut socket, page.id, json!({"kind": "stream"})).await;
    assert_eq!(denied["type"], json!("error"));
    // Unreadable documents must look missing, not forbidden.
    assert_eq!(denied["message"], json!("Document not found"));
    let denied = subscribe_outcome(
        &mut socket,
        page.id,
        json!({"kind": "sections", "sections": ["title"]}),
    )
    .await;
    assert_eq!(denied["message"], json!("Document not found"));

    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "viewer",
        )
        .await;
    let granted = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(granted["relations"][0]["relation"], json!("viewer"));

    let _initial_update = subscribe_stream(&mut socket, page.id).await;

    // Reads over the subscription are allowed.
    send_json(
        &mut socket,
        json!({"type": "get_section", "document_id": page.id, "section": "title"}),
    )
    .await;
    let section = next_text_of_type(&mut socket, "section").await;
    assert_eq!(section["value"], json!("Original"));

    // Text and binary writes are rejected for a read-only grant.
    send_json(
        &mut socket,
        json!({
            "type": "define_shape",
            "document_id": page.id,
            "name": "page",
            "sections": { "title": "string" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut socket).await["message"],
        json!("Forbidden")
    );

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Hacked" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut socket).await["message"],
        json!("Forbidden")
    );

    send_binary_frame(&mut socket, page.id, &[1, 2, 3]).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("Forbidden"));
    assert_eq!(rejected["retry"], json!(false));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original"))
    );

    // Upgrading the relation immediately unlocks writes on the same socket.
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;
    let updated = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(updated["relations"][0]["relation"], json!("editor"));

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Edited" }
        }),
    )
    .await;
    let _update = receive_binary(&mut socket).await;
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Edited"))
    );
}

#[tokio::test]
async fn websocket_revokes_subscription_when_access_is_removed() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "viewer",
        )
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _initial_update = subscribe_stream(&mut socket, page.id).await;

    let admin = admin_principal(admin_id);
    ServerWorkspaceBackend {
        state: &server.state,
        principal: &admin,
    }
    .delete_relation(DeleteRelationInput {
        subject_id: SubjectId::user(bob_id),
        object_type: "document".to_string(),
        object_id: ObjectId::document(page.id),
    })
    .await
    .unwrap();

    let error = expect_error(&mut socket).await;
    assert_eq!(error["document_id"], json!(page.id));
    assert_eq!(error["message"], json!("Document not found"));

    let access_changed = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(access_changed["relations"], json!([]));

    let denied = subscribe_outcome(&mut socket, page.id, json!({"kind": "stream"})).await;
    assert_eq!(denied["type"], json!("error"));

    send_binary_frame(&mut socket, page.id, &[4, 5, 6]).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("No writable subscription"));
    assert_eq!(rejected["retry"], json!(true));

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Hacked" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut socket).await["message"],
        json!("Subscribe to the document before sending commands")
    );
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original"))
    );
}

#[tokio::test]
async fn websocket_rejects_queued_offline_update_after_access_downgrade() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;

    // Bob edits while authorized, but disconnects before the edit reaches
    // the server. The queued update below is exactly what the local-first
    // client would replay on reconnect.
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _initial = subscribe_stream(&mut socket, page.id).await;
    let offline_update = queued_title_update(&server.state, page.id, "Offline edit").await;
    socket.close(None).await.unwrap();

    // The admin downgrades Bob while his socket is gone, so no
    // access_changed event can correct his stale local authorization.
    let admin = admin_principal(admin_id);
    ServerWorkspaceBackend {
        state: &server.state,
        principal: &admin,
    }
    .set_relation(SetRelationInput {
        subject_id: SubjectId::user(bob_id),
        object_type: "document".to_string(),
        object_id: ObjectId::document(page.id),
        relation: "viewer".to_string(),
    })
    .await
    .unwrap();

    // On reconnect the client still sends its queued write before applying
    // the fresh read-only snapshot. The server must validate against the
    // current relations and reject it.
    let mut socket = server.connect(&bob_token).await;
    let _initial = subscribe_stream(&mut socket, page.id).await;
    send_binary_frame(&mut socket, page.id, &offline_update).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("Forbidden"));
    assert_eq!(rejected["retry"], json!(false));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original")),
        "a stale offline write must not be persisted"
    );

    // The same socket still allows reads and reports the authoritative
    // value, so the client can roll its optimistic state back.
    send_json(
        &mut socket,
        json!({"type": "get_section", "document_id": page.id, "section": "title"}),
    )
    .await;
    let section = next_text_of_type(&mut socket, "section").await;
    assert_eq!(section["value"], json!("Original"));

    // Regranting editor lets a later reconnect apply the same pending
    // update; the rejection only reflects the authorization at write time.
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _initial = subscribe_stream(&mut socket, page.id).await;
    send_binary_frame(&mut socket, page.id, &offline_update).await;
    let _update = receive_binary(&mut socket).await;
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Offline edit"))
    );
}

#[tokio::test]
async fn websocket_rejects_queued_offline_update_after_access_revocation() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _initial = subscribe_stream(&mut socket, page.id).await;
    let offline_update = queued_title_update(&server.state, page.id, "Offline edit").await;
    socket.close(None).await.unwrap();

    let admin = admin_principal(admin_id);
    ServerWorkspaceBackend {
        state: &server.state,
        principal: &admin,
    }
    .delete_relation(DeleteRelationInput {
        subject_id: SubjectId::user(bob_id),
        object_type: "document".to_string(),
        object_id: ObjectId::document(page.id),
    })
    .await
    .unwrap();

    // Without read access the subscription itself is denied, so a queued
    // update is never applied: without a subscription it is refused before
    // the server looks at it.
    let mut socket = server.connect(&bob_token).await;
    let denied = subscribe_outcome(&mut socket, page.id, json!({"kind": "stream"})).await;
    assert_eq!(denied["type"], json!("error"));
    assert_eq!(denied["message"], json!("Document not found"));

    send_binary_frame(&mut socket, page.id, &offline_update).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("No writable subscription"));
    assert_eq!(rejected["retry"], json!(true));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original"))
    );
}

#[tokio::test]
async fn websocket_revalidates_writes_when_relations_change() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _initial_update = subscribe_stream(&mut socket, page.id).await;

    let admin = admin_principal(admin_id);
    let backend = || ServerWorkspaceBackend {
        state: &server.state,
        principal: &admin,
    };

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "One" }
        }),
    )
    .await;
    let _update = receive_binary(&mut socket).await;
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("One"))
    );

    // Downgrade to viewer: cached subscription state must follow.
    backend()
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(bob_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(page.id),
            relation: "viewer".to_string(),
        })
        .await
        .unwrap();
    let downgraded = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(downgraded["relations"][0]["relation"], json!("viewer"));

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Two" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut socket).await["message"],
        json!("Forbidden")
    );

    send_binary_frame(&mut socket, page.id, &[7, 8, 9]).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("Forbidden"));
    assert_eq!(rejected["retry"], json!(false));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("One"))
    );

    // Re-granting editor restores write access without reconnecting.
    backend()
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(bob_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(page.id),
            relation: "editor".to_string(),
        })
        .await
        .unwrap();
    let upgraded = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(upgraded["relations"][0]["relation"], json!("editor"));

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Three" }
        }),
    )
    .await;
    let _update = receive_binary(&mut socket).await;
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Three"))
    );
}

#[tokio::test]
async fn websocket_revalidates_inherited_folder_access_when_relations_change() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": TEAM_FOLDER,
            "title": "Team page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(&SubjectId::user(bob_id), "folder", TEAM_FOLDER, "editor")
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _initial_update = subscribe_stream(&mut socket, page.id).await;

    let admin = admin_principal(admin_id);
    let backend = || ServerWorkspaceBackend {
        state: &server.state,
        principal: &admin,
    };

    // Downgrading the inherited folder grant keeps read access but
    // removes write access on the live subscription.
    backend()
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(bob_id),
            object_type: "folder".to_string(),
            object_id: ObjectId::folder(TEAM_FOLDER),
            relation: "viewer".to_string(),
        })
        .await
        .unwrap();
    let downgraded = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(downgraded["relations"][0]["relation"], json!("viewer"));

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Hacked" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut socket).await["message"],
        json!("Forbidden")
    );

    send_json(
        &mut socket,
        json!({"type": "get_section", "document_id": page.id, "section": "title"}),
    )
    .await;
    let section = next_text_of_type(&mut socket, "section").await;
    assert_eq!(section["value"], json!("Original"));

    // Removing the folder grant revokes the inherited subscription.
    backend()
        .delete_relation(DeleteRelationInput {
            subject_id: SubjectId::user(bob_id),
            object_type: "folder".to_string(),
            object_id: ObjectId::folder(TEAM_FOLDER),
        })
        .await
        .unwrap();
    let error = expect_error(&mut socket).await;
    assert_eq!(error["message"], json!("Document not found"));
    let _access_changed = next_text_of_type(&mut socket, "access_changed").await;

    let denied = subscribe_outcome(&mut socket, page.id, json!({"kind": "stream"})).await;
    assert_eq!(denied["message"], json!("Document not found"));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original"))
    );
}

#[tokio::test]
async fn websocket_access_follows_document_folder_changes() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    server
        .grant(&SubjectId::user(bob_id), "folder", PUBLIC_FOLDER, "editor")
        .await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": SECRET_FOLDER,
            "title": "Moving page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let denied = subscribe_outcome(&mut socket, page.id, json!({"kind": "stream"})).await;
    assert_eq!(denied["message"], json!("Document not found"));

    let admin = admin_principal(admin_id);

    // Moving the page into a writable folder makes it subscribable.
    update_document_properties_service(
        &server.state,
        &admin,
        page.id,
        json!({ "folder": PUBLIC_FOLDER }),
    )
    .await
    .unwrap();
    let subscribed = subscribe_outcome(&mut socket, page.id, json!({"kind": "stream"})).await;
    assert_eq!(subscribed["type"], json!("subscribed"));
    let _initial_update = receive_binary(&mut socket).await;

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Moved" }
        }),
    )
    .await;
    let _update = receive_binary(&mut socket).await;
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Moved"))
    );

    // Moving it back out of reach revokes the live subscription.
    update_document_properties_service(
        &server.state,
        &admin,
        page.id,
        json!({ "folder": SECRET_FOLDER }),
    )
    .await
    .unwrap();
    let error = expect_error(&mut socket).await;
    assert_eq!(error["message"], json!("Document not found"));

    send_binary_frame(&mut socket, page.id, &[1, 2]).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("No writable subscription"));
    assert_eq!(rejected["retry"], json!(true));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Moved"))
    );
}

#[tokio::test]
async fn websocket_public_grants_never_allow_unauthenticated_writes() {
    let server = TestServer::start().await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": PUBLIC_FOLDER,
            "title": "Public page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(&SubjectId::public(), "folder", PUBLIC_FOLDER, "viewer")
        .await;

    let mut socket = server.connect_anonymous().await;
    let initial = consume_initial_access(&mut socket).await;
    assert_eq!(initial["relations"][0]["relation"], json!("viewer"));

    let _initial_update = subscribe_stream(&mut socket, page.id).await;
    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Hacked" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut socket).await["message"],
        json!("Forbidden")
    );

    // FR-AUTH-005: even an editor grant is capped at read for a public
    // principal. A binary update without a signed-in member is refused
    // before any grant is weighed, and may be sent again once a member
    // signs in (FR-COLLAB-018, FR-SESSION-011).
    server
        .grant(&SubjectId::public(), "folder", PUBLIC_FOLDER, "editor")
        .await;
    let upgraded = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(upgraded["relations"][0]["relation"], json!("editor"));

    send_binary_frame(&mut socket, page.id, &[3, 4]).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("Authentication required"));
    assert_eq!(rejected["retry"], json!(true));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original"))
    );
}

#[tokio::test]
async fn document_mutations_require_write_access_on_target_and_folder() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let member_id = UserId::new();
    let admin_id = UserId::new();
    let member = member_principal(member_id);
    let admin = admin_principal(admin_id);
    let page = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": PRIVATE_FOLDER,
            "title": "Secret"
        }))
        .await
        .unwrap();

    // Without any grant mutations must look like a missing document.
    assert!(matches!(
        update_document_properties_service(&state, &member, page.id, json!({ "title": "Hacked" }))
            .await,
        Err(ServiceError::NotFound)
    ));
    assert!(matches!(
        delete_document_service(&state, &member, page.id).await,
        Err(ServiceError::NotFound)
    ));
    assert!(matches!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "page", "parent": page.id.to_string() })
        )
        .await,
        Err(ServiceError::NotFound)
    ));
    assert!(matches!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "page", "folder": PRIVATE_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        create_document_service(&state, &member, json!({ "content_type": "page" })).await,
        Err(ServiceError::Forbidden)
    ));

    // A viewer can read but never mutate or create inside the folder.
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            PRIVATE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();
    assert!(matches!(
        update_document_properties_service(&state, &member, page.id, json!({ "title": "Hacked" }))
            .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        delete_document_service(&state, &member, page.id).await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "page", "folder": PRIVATE_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "page", "parent": page.id.to_string() })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));

    // Trashed pages stay readable for history but are read-only.
    state
        .dependencies
        .document_repository
        .delete_document(page.id, admin_id)
        .await
        .unwrap();
    assert!(matches!(
        update_document_properties_service(&state, &member, page.id, json!({ "title": "Hacked" }))
            .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        delete_document_service(&state, &member, page.id).await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        restore_document_service(&state, &member, page.id).await,
        Err(ServiceError::Forbidden)
    ));

    // Editors can restore, update, and create children.
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            PRIVATE_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    assert!(
        restore_document_service(&state, &member, page.id)
            .await
            .is_ok()
    );
    assert!(
        update_document_properties_service(&state, &member, page.id, json!({ "title": "Updated" }))
            .await
            .is_ok()
    );
    assert!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "page", "folder": PRIVATE_FOLDER })
        )
        .await
        .is_ok()
    );
    assert!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "page", "parent": page.id.to_string() })
        )
        .await
        .is_ok()
    );

    // Moving a writable document into an unwritable folder is rejected.
    assert!(matches!(
        update_document_properties_service(
            &state,
            &member,
            page.id,
            json!({ "folder": OTHER_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));

    // Index documents stay admin-only even with folder write access.
    assert!(matches!(
        create_document_service(
            &state,
            &member,
            json!({ "content_type": "workspace-index", "folder": PRIVATE_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(
        create_document_service(
            &state,
            &admin,
            json!({ "content_type": "workspace-index", "folder": PRIVATE_FOLDER })
        )
        .await
        .is_ok()
    );
}

// FR-DOC-012, FR-DOC-013
#[tokio::test]
async fn a_property_update_cannot_widen_access_through_structure() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let editor_id = UserId::new();
    let editor = member_principal(editor_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(editor_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    let page = create_document_service(
        &state,
        &editor,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
    )
    .await
    .unwrap()
    .id;
    // A page the editor can neither read nor write.
    let private = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": WORKSPACE_FOLDER }),
    )
    .await
    .unwrap()
    .id;

    let update = async |principal: &AccessPrincipal, properties: Value| {
        update_document_properties_service(&state, principal, page, properties).await
    };

    // Every member reads the index, so becoming one publishes the page.
    assert!(matches!(
        update(&editor, json!({ "content_type": "workspace-index" })).await,
        Err(ServiceError::Forbidden)
    ));
    // A root document, and a parentless checklist every member writes.
    assert!(matches!(
        update(&editor, json!({ "folder": null })).await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        update(
            &editor,
            json!({ "folder": null, "content_type": "checklist" })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    // A parent the editor cannot write, or that is not a document.
    assert!(matches!(
        update(&editor, json!({ "parent": private.to_string() })).await,
        Err(ServiceError::NotFound)
    ));
    assert!(matches!(
        update(&editor, json!({ "parent": page.to_string() })).await,
        Err(ServiceError::BadRequest(_))
    ));
    assert!(matches!(
        update(&editor, json!({ "parent": "not-a-document" })).await,
        Err(ServiceError::BadRequest(_))
    ));

    // What the editor could have created stays allowed.
    let sibling = create_document_service(
        &state,
        &editor,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
    )
    .await
    .unwrap()
    .id;
    assert!(
        update(&editor, json!({ "content_type": "note" }))
            .await
            .is_ok()
    );
    assert!(
        update(&editor, json!({ "folder": PROJECTS_ARCHIVE_FOLDER }))
            .await
            .is_ok()
    );
    assert!(
        update(
            &editor,
            json!({ "folder": null, "parent": sibling.to_string() })
        )
        .await
        .is_ok()
    );
    // An administrator may do the rest.
    assert!(
        update(&admin, json!({ "parent": null })).await.is_ok(),
        "an administrator makes a root document"
    );
}

// FR-DOC-015
#[tokio::test]
async fn a_property_update_cannot_place_a_document_inside_itself() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let create = async |properties: Value| {
        create_document_service(&state, &admin, properties)
            .await
            .unwrap()
            .id
    };
    let page = create(json!({ "content_type": "page", "folder": WORKSPACE_FOLDER })).await;
    let child = create(json!({ "content_type": "page", "parent": page.to_string() })).await;
    let grandchild = create(json!({ "content_type": "page", "parent": child.to_string() })).await;
    let sibling = create(json!({ "content_type": "page", "folder": WORKSPACE_FOLDER })).await;

    for inside in [child, grandchild] {
        assert!(
            matches!(
                update_document_properties_service(
                    &state,
                    &admin,
                    page,
                    json!({ "parent": inside.to_string() }),
                )
                .await,
                Err(ServiceError::BadRequest(_))
            ),
            "{inside} is inside the page"
        );
    }
    // Moving under a document outside its own subtree is fine.
    assert!(
        update_document_properties_service(
            &state,
            &admin,
            page,
            json!({ "parent": sibling.to_string() }),
        )
        .await
        .is_ok()
    );
}

// FR-DOC-013
#[tokio::test]
async fn a_copy_of_a_system_document_needs_an_administrator() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = admin_principal(UserId::new());
    let member_id = UserId::new();
    let member = member_principal(member_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    let system = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "access-index", "folder": WORKSPACE_FOLDER }),
    )
    .await
    .unwrap()
    .id;
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "document",
            &system.to_string(),
            "viewer",
        )
        .await
        .unwrap();

    // The request names only a folder the member may create in; the copy
    // would still be an access index.
    let placement = json!({ "folder": PROJECTS_FOLDER });
    assert!(matches!(
        clone_document_service(&state, &member, system, placement.clone()).await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        apply_document_batch_service(
            &state,
            &member,
            vec![batch_clone(DocumentId::new(), system, placement.clone())],
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    // A copy of a page there is the member's to make.
    let page = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
    )
    .await
    .unwrap()
    .id;
    assert!(
        clone_document_service(&state, &member, page, placement)
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn folder_editors_can_create_pages_in_root_and_subfolders() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let root_editor_id = UserId::new();
    let nested_editor_id = UserId::new();
    let viewer_id = UserId::new();
    let root_editor = member_principal(root_editor_id);
    let nested_editor = member_principal(nested_editor_id);
    let viewer = member_principal(viewer_id);

    // `editor` on the workspace root is the create permission for the root
    // folder and every descendant folder.
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(root_editor_id),
            "folder",
            WORKSPACE_FOLDER,
            "editor",
        )
        .await
        .unwrap();

    for properties in [
        json!({ "content_type": "page", "folder": WORKSPACE_FOLDER }),
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
        json!({ "content_type": "page", "folder": PROJECTS_ARCHIVE_FOLDER }),
    ] {
        assert!(
            create_document_service(&state, &root_editor, properties)
                .await
                .is_ok()
        );
    }

    // An editor on one folder can create there and below it, but not in
    // the root or a sibling folder.
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(nested_editor_id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    assert!(
        create_document_service(
            &state,
            &nested_editor,
            json!({ "content_type": "page", "folder": PROJECTS_FOLDER })
        )
        .await
        .is_ok()
    );
    assert!(
        create_document_service(
            &state,
            &nested_editor,
            json!({ "content_type": "page", "folder": PROJECTS_ARCHIVE_FOLDER })
        )
        .await
        .is_ok()
    );
    assert!(matches!(
        create_document_service(
            &state,
            &nested_editor,
            json!({ "content_type": "page", "folder": WORKSPACE_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
    assert!(matches!(
        create_document_service(
            &state,
            &nested_editor,
            json!({ "content_type": "page", "folder": RESOURCES_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));

    // Read access alone never allows creation.
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(viewer_id),
            "folder",
            WORKSPACE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();
    assert!(matches!(
        create_document_service(
            &state,
            &viewer,
            json!({ "content_type": "page", "folder": WORKSPACE_FOLDER })
        )
        .await,
        Err(ServiceError::Forbidden)
    ));
}

#[tokio::test]
async fn folder_keys_must_be_uuid_paths() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin_id = UserId::new();
    let admin = admin_principal(admin_id);

    for folder in [
        "workspace".to_string(),
        "workspace/projects".to_string(),
        format!("{WORKSPACE_FOLDER}/not-a-uuid"),
    ] {
        assert!(matches!(
            create_document_service(
                &state,
                &admin,
                json!({ "content_type": "page", "folder": folder })
            )
            .await,
            Err(ServiceError::BadRequest(_))
        ));
    }
    let document = create_document_service(
        &state,
        &admin,
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
    )
    .await
    .unwrap();
    assert!(matches!(
        update_document_properties_service(
            &state,
            &admin,
            document.id,
            json!({ "folder": "workspace" })
        )
        .await,
        Err(ServiceError::BadRequest(_))
    ));

    // Relation grants are validated at the same boundary so an old
    // name-based key cannot become a new folder permission.
    let backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let member_id = UserId::new();
    for folder in [
        "workspace".to_string(),
        "workspace/projects".to_string(),
        format!("{WORKSPACE_FOLDER}/not-a-uuid"),
    ] {
        assert!(matches!(
            backend
                .set_relation(SetRelationInput {
                    subject_id: SubjectId::user(member_id),
                    object_type: "folder".to_string(),
                    object_id: ObjectId::folder(&folder),
                    relation: "viewer".to_string(),
                })
                .await,
            Err(WorkspaceError::Invalid { .. })
        ));
    }
    assert!(
        backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(PROJECTS_FOLDER),
                relation: "viewer".to_string(),
            })
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn document_owners_can_manage_sharing_without_admin() {
    let state = test_state();
    let author_id = UserId::new();
    let other_id = UserId::new();
    let author = member_principal(author_id);
    let other = member_principal(other_id);

    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author_id),
            "folder",
            WORKSPACE_FOLDER,
            "editor",
        )
        .await
        .unwrap();

    let document = create_document_service(
        &state,
        &author,
        json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Owned notes"
        }),
    )
    .await
    .unwrap();

    assert_eq!(
        document_access(&state, &author, &document).await.unwrap(),
        AccessLevel::Write
    );
    assert_eq!(
        document_access(&state, &other, &document).await.unwrap(),
        AccessLevel::None
    );

    let author_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &author,
    };
    let other_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &other,
    };

    // The owner can inspect and change sharing even though they are not an
    // admin. Everyone else still needs an admin.
    assert!(
        author_backend
            .object_relations("document", &document.id.to_string())
            .await
            .unwrap()
            .iter()
            .any(|relation| relation.relation == "owner")
    );
    assert!(matches!(
        other_backend
            .object_relations("document", &document.id.to_string())
            .await,
        Err(WorkspaceError::Unauthorized)
    ));

    author_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(other_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(document.id),
            relation: "viewer".to_string(),
        })
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &other, &document).await.unwrap(),
        AccessLevel::Read
    );
    assert!(matches!(
        other_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(other_id),
                object_type: "document".to_string(),
                object_id: ObjectId::document(document.id),
                relation: "editor".to_string(),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));

    author_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(other_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(document.id),
            relation: "editor".to_string(),
        })
        .await
        .unwrap();
    assert_eq!(
        document_access(&state, &other, &document).await.unwrap(),
        AccessLevel::Write
    );
}

#[tokio::test]
async fn document_ownership_can_be_transferred_but_not_removed() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let author_id = UserId::new();
    let author = member_principal(author_id);
    let admin = admin_principal(UserId::new());
    let user = test_user("new-owner".to_string(), "new-owner-password");
    state
        .dependencies
        .user_repository
        .create_user(&user)
        .await
        .unwrap();
    // The repository generated its own id; use the stored one.
    let target_id = user.id;
    let target = member_principal(target_id);
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(author_id),
            "folder",
            WORKSPACE_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    let document = create_document_service(
        &state,
        &author,
        json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Owned page"
        }),
    )
    .await
    .unwrap();
    let admin_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let author_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &author,
    };

    // An admin cannot demote the author's owner grant to viewer/editor.
    assert!(matches!(
        admin_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(author_id),
                object_type: "document".to_string(),
                object_id: ObjectId::document(document.id),
                relation: "viewer".to_string(),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
    // Or remove it altogether.
    assert!(matches!(
        admin_backend
            .delete_relation(DeleteRelationInput {
                subject_id: SubjectId::user(author_id),
                object_type: "document".to_string(),
                object_id: ObjectId::document(document.id),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));

    // The author can hand ownership to another existing user.
    author_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(target_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(document.id),
            relation: "owner".to_string(),
        })
        .await
        .unwrap();
    let owners = state
        .dependencies
        .access_repository
        .list_object_relations("document", &document.id.to_string())
        .await
        .unwrap()
        .into_iter()
        .filter(|relation| relation.relation == "owner")
        .map(|relation| relation.subject_id)
        .collect::<Vec<_>>();
    assert_eq!(owners, vec![SubjectId::user(target_id)]);
    assert_eq!(
        document_access(&state, &target, &document).await.unwrap(),
        AccessLevel::Write
    );
}

/// Stores an update, as `actor`, that registers `member` among the members
/// the document tags.
async fn tag_member(state: &AppState, id: DocumentId, actor: UserId, member: UserId) {
    let loaded = state
        .dependencies
        .document_repository
        .load_document(id)
        .await
        .unwrap()
        .unwrap();
    let before = loaded.document().state_vector();
    let mut document = CrdtDocument::restore(&loaded.document().encode_state(), &[]).unwrap();
    document.set_mention(&member.to_string()).unwrap();
    state
        .dependencies
        .document_repository
        .append_update(id, actor, &document.encode_state_since(&before))
        .await
        .unwrap()
        .unwrap();
}

// FR-COLLAB-031, FR-PROFILE-005: the documents that tag a member are
// listed most recently tagged first, only those the caller may read and
// that are not in trash, a page at a time; GraphQL serves the same list.
#[tokio::test]
async fn a_profile_lists_the_documents_that_tag_a_member_and_the_caller_may_read() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let member_id = UserId::new();
    let tagged = UserId::new();
    let member = member_principal(member_id);
    let page = |folder: &str, title: &str| json!({ "content_type": "page", "folder": folder, "title": title });
    let repository = &state.dependencies.document_repository;
    let first = repository
        .create_document(&page(READABLE_FOLDER, "First"))
        .await
        .unwrap();
    let hidden = repository
        .create_document(&page(HIDDEN_FOLDER, "Hidden"))
        .await
        .unwrap();
    let trashed = repository
        .create_document(&page(READABLE_FOLDER, "Trashed"))
        .await
        .unwrap();
    let latest = repository
        .create_document(&page(READABLE_FOLDER, "Latest"))
        .await
        .unwrap();
    let untagged = repository
        .create_document(&page(READABLE_FOLDER, "Untagged"))
        .await
        .unwrap();
    for document in [&first, &hidden, &trashed, &latest] {
        tag_member(&state, document.id, member_id, tagged).await;
    }
    // Another member tagged elsewhere is not listed for this one.
    tag_member(&state, untagged.id, member_id, UserId::new()).await;
    repository
        .delete_document(trashed.id, member_id)
        .await
        .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            READABLE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();
    let backend = ServerWorkspaceBackend {
        state: &state,
        principal: &member,
    };
    let query = |before: Option<String>, limit: u32| UserPageQuery {
        user_id: tagged,
        before,
        limit: Some(limit),
    };

    let all = backend.user_mentions(query(None, 50)).await.unwrap();
    assert_eq!(
        all.items
            .iter()
            .map(|entry| entry.document.id)
            .collect::<Vec<_>>(),
        [latest.id, first.id]
    );
    assert!(all.next_cursor.is_none());

    let one = backend.user_mentions(query(None, 1)).await.unwrap();
    assert_eq!(one.items.len(), 1);
    assert_eq!(one.items[0].document.id, latest.id);
    let rest = backend
        .user_mentions(query(one.next_cursor.clone(), 1))
        .await
        .unwrap();
    assert_eq!(rest.items[0].document.id, first.id);
    assert!(matches!(
        backend
            .user_mentions(query(Some("not a cursor".into()), 1))
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));

    let response = execute_graphql(
        State(state.clone()),
        Some(Extension(AuthenticatedUser {
            user_id: member_id,
            username: "member".to_string(),
            role: "member".to_string(),
        })),
        Json(GraphqlRequest {
            query: format!(
                "{{ userMentions(userId: \"{tagged}\", limit: 10) {{ items {{ document {{ id }} mentionedAt }} nextCursor }} }}"
            ),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    let items = body["data"]["userMentions"]["items"].as_array().unwrap();
    assert_eq!(
        items
            .iter()
            .map(|item| item["document"]["id"].as_str().unwrap().to_string())
            .collect::<Vec<_>>(),
        [latest.id.to_string(), first.id.to_string()]
    );
    assert!(items[0]["mentionedAt"].as_str().is_some());
}

#[tokio::test]
async fn workspace_backend_filters_reads_and_requires_admin_for_relations() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let member_id = UserId::new();
    let admin_id = UserId::new();
    let member = member_principal(member_id);
    let admin = admin_principal(admin_id);
    let readable = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": READABLE_FOLDER,
            "title": "Readable"
        }))
        .await
        .unwrap();
    let hidden = state
        .dependencies
        .document_repository
        .create_document(&json!({
            "content_type": "page",
            "folder": HIDDEN_FOLDER,
            "title": "Hidden"
        }))
        .await
        .unwrap();
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            READABLE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();

    let member_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &member,
    };
    let admin_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let query = || DocumentsQuery {
        filter: DocumentFilter(BTreeMap::new()),
        before: None,
        limit: Some(50),
        trashed: false,
    };

    let visible = member_backend.documents(query()).await.unwrap();
    let visible_ids = visible
        .items
        .iter()
        .map(|document| document.id)
        .collect::<Vec<_>>();
    assert!(visible_ids.contains(&readable.id));
    assert!(!visible_ids.contains(&hidden.id));
    assert!(member_backend.document(hidden.id).await.unwrap().is_none());
    assert!(
        member_backend
            .document(readable.id)
            .await
            .unwrap()
            .is_some()
    );

    let all = admin_backend.documents(query()).await.unwrap();
    assert!(all.items.iter().any(|document| document.id == hidden.id));

    assert!(matches!(
        member_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(HIDDEN_FOLDER),
                relation: "viewer".to_string(),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
    assert_eq!(
        state
            .dependencies
            .access_repository
            .list_subject_relations(&SubjectId::user(member_id))
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(matches!(
        member_backend
            .delete_relation(DeleteRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(READABLE_FOLDER),
            })
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
    assert!(matches!(
        member_backend
            .object_relations("document", &readable.id.to_string())
            .await,
        Err(WorkspaceError::Unauthorized)
    ));

    admin_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(member_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(readable.id),
            relation: "viewer".to_string(),
        })
        .await
        .unwrap();
    let relations = admin_backend
        .object_relations("document", &readable.id.to_string())
        .await
        .unwrap();
    assert!(
        relations
            .iter()
            .any(|relation| relation.subject_id == SubjectId::user(member_id))
    );

    // Malformed relation requests are rejected before touching storage.
    assert!(matches!(
        admin_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "user".to_string(),
                object_id: ObjectId::folder(HIDDEN_FOLDER),
                relation: "viewer".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
    assert!(matches!(
        admin_backend
            .set_relation(SetRelationInput {
                subject_id: SubjectId::user(member_id),
                object_type: "folder".to_string(),
                object_id: ObjectId::folder(HIDDEN_FOLDER),
                relation: "owner".to_string(),
            })
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
}

// FR-GRAPHQL-020
#[tokio::test]
async fn folder_relations_reads_an_ancestor_chain_in_one_call() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let member_id = UserId::new();
    let member = member_principal(member_id);
    let admin = admin_principal(UserId::new());
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(member_id),
            "folder",
            PROJECTS_FOLDER,
            "viewer",
        )
        .await
        .unwrap();
    // A grant on the root of the chain, addressed to a role.
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::role("member"),
            "folder",
            WORKSPACE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();

    let admin_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &admin,
    };
    let relations = admin_backend
        .folder_relations(&[WORKSPACE_FOLDER.to_string(), PROJECTS_FOLDER.to_string()])
        .await
        .unwrap();
    assert!(relations.iter().any(|relation| {
        relation.subject_id == SubjectId::user(member_id)
            && relation.object_id.as_str() == PROJECTS_FOLDER
            && relation.relation == "viewer"
    }));
    assert!(relations.iter().any(|relation| {
        relation.subject_id == SubjectId::role("member")
            && relation.object_id.as_str() == WORKSPACE_FOLDER
    }));

    let member_backend = ServerWorkspaceBackend {
        state: &state,
        principal: &member,
    };
    assert!(matches!(
        member_backend
            .folder_relations(&[WORKSPACE_FOLDER.to_string()])
            .await,
        Err(WorkspaceError::Unauthorized)
    ));
    assert!(matches!(
        admin_backend
            .folder_relations(&["workspace/projects".to_string()])
            .await,
        Err(WorkspaceError::Invalid { .. })
    ));
}

#[tokio::test]
async fn user_and_relation_endpoints_require_admin_privileges() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let admin = test_user("admin".to_string(), "admin-password").with_role("admin");
    let member = test_user("bob".to_string(), "bob-password").with_role("member");
    for user in [&admin, &member] {
        state
            .dependencies
            .user_repository
            .create_user(user)
            .await
            .unwrap();
    }
    let admin_caller = authenticated(admin.id, "admin", "admin");
    let member_caller = authenticated(member.id, "bob", "member");

    assert_eq!(
        list_users(State(state.clone()), None).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        create_user(
            State(state.clone()),
            None,
            Json(CreateUserRequest {
                username: "eve".to_string(),
                password: "password".to_string(),
                role: None,
            }),
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        delete_user(State(state.clone()), None, Path(member.id))
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );

    assert_eq!(
        list_users(State(state.clone()), member_caller.clone())
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        create_user(
            State(state.clone()),
            member_caller.clone(),
            Json(CreateUserRequest {
                username: "eve".to_string(),
                password: "password".to_string(),
                role: None,
            }),
        )
        .await
        .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        delete_user(State(state.clone()), member_caller.clone(), Path(member.id))
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        update_user(
            State(state.clone()),
            member_caller.clone(),
            None,
            Path(admin.id),
            Json(UpdateUserRequest {
                username: Some("root".to_string()),
                password: None,
                role: None,
            }),
        )
        .await
        .status(),
        StatusCode::FORBIDDEN
    );
    // Members may change their own password, but not their own role.
    assert_eq!(
        update_user(
            State(state.clone()),
            member_caller.clone(),
            None,
            Path(member.id),
            Json(UpdateUserRequest {
                username: None,
                password: Some("new-password".to_string()),
                role: None,
            }),
        )
        .await
        .status(),
        StatusCode::OK
    );
    assert_eq!(
        update_user(
            State(state.clone()),
            member_caller.clone(),
            None,
            Path(member.id),
            Json(UpdateUserRequest {
                username: None,
                password: None,
                role: Some("admin".to_string()),
            }),
        )
        .await
        .status(),
        StatusCode::FORBIDDEN
    );

    assert_eq!(
        list_users(State(state.clone()), admin_caller.clone())
            .await
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        create_user(
            State(state.clone()),
            admin_caller.clone(),
            Json(CreateUserRequest {
                username: "eve".to_string(),
                password: "password".to_string(),
                role: None,
            }),
        )
        .await
        .status(),
        StatusCode::CREATED
    );

    // GraphQL relation mutations follow the same admin-only rule.
    let denied = graphql_call(
            &state,
            member_caller.clone(),
            format!(
                "mutation {{ setRelation(subjectId: \"{}\", objectType: \"folder\", objectId: \"{}\", relation: \"viewer\") }}",
                member.id, HIDDEN_FOLDER
            ),
        )
        .await;
    assert!(denied["data"]["setRelation"].is_null());
    assert_eq!(
        denied["errors"][0]["message"],
        json!("You do not have access to this data.")
    );
    assert_eq!(
        denied["errors"][0]["extensions"]["code"],
        json!("FORBIDDEN")
    );

    let denied = graphql_call(
            &state,
            member_caller.clone(),
            format!(
                "{{ objectRelations(objectType: \"folder\", objectId: \"{WORKSPACE_FOLDER}\") {{ relation }} }}"
            ),
        )
        .await;
    assert_eq!(
        denied["errors"][0]["message"],
        json!("You do not have access to this data.")
    );

    let allowed = graphql_call(
            &state,
            admin_caller.clone(),
            format!(
                "mutation {{ setRelation(subjectId: \"{}\", objectType: \"folder\", objectId: \"{}\", relation: \"viewer\") }}",
                member.id, HIDDEN_FOLDER
            ),
        )
        .await;
    assert_eq!(allowed["data"]["setRelation"], json!(true));
    assert!(allowed["errors"].as_array().unwrap().is_empty());

    let allowed = graphql_call(
            &state,
            admin_caller,
            format!(
                "{{ objectRelations(objectType: \"folder\", objectId: \"{HIDDEN_FOLDER}\") {{ relation }} }}"
            ),
        )
        .await;
    assert!(allowed["errors"].as_array().unwrap().is_empty());
    assert_eq!(
        allowed["data"]["objectRelations"][0]["relation"],
        json!("viewer")
    );
}

/// Every message of the next frame the server sends.
async fn next_frame(socket: &mut ClientSocket) -> Vec<WsServerMessage> {
    loop {
        let message = timeout(Duration::from_secs(5), socket.raw().next())
            .await
            .expect("websocket frame timed out")
            .expect("websocket closed")
            .expect("websocket error");
        match message {
            ClientMessage::Binary(frame) => return decode_server_frame(&frame).unwrap(),
            ClientMessage::Ping(_) | ClientMessage::Pong(_) | ClientMessage::Frame(_) => {}
            other => panic!("expected a binary frame, got {other:?}"),
        }
    }
}

fn message_types(messages: &[WsServerMessage]) -> Vec<String> {
    messages
        .iter()
        .map(|message| {
            serde_json::to_value(message).unwrap()["type"]
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect()
}

// FR-WS-002
#[tokio::test]
async fn websocket_with_another_wire_version_is_closed() {
    let server = TestServer::start().await;
    let (_, token) = server.session("alice", "member").await;
    for url in [
        server.url.clone(),
        format!("{}?wire={}", server.url, WIRE_VERSION + 1),
        format!("{}?wire=latest", server.url),
    ] {
        let mut request = url.as_str().into_client_request().unwrap();
        request
            .headers_mut()
            .insert(COOKIE, format!("session={token}").parse().unwrap());
        let (mut socket, _) = connect_async(request).await.unwrap();
        // Nothing comes before the close, not even the access snapshot.
        match timeout(Duration::from_secs(5), socket.next())
            .await
            .unwrap()
        {
            Some(Ok(ClientMessage::Close(Some(frame)))) => {
                assert_eq!(u16::from(frame.code), 4426, "{url}");
            }
            other => panic!("expected a 4426 close for {url}, got {other:?}"),
        }
    }
}

// FR-WS-005
#[tokio::test]
async fn malformed_frames_get_an_error_and_keep_the_connection() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _state = subscribe_stream(&mut socket, page.id).await;

    // A message with an unknown tag, followed by one that is skipped.
    let mut unknown = vec![99];
    unknown.extend_from_slice(page.id.as_bytes());
    unknown.extend_from_slice(&client_frame(&WsClientMessage::AwarenessRequest {
        document_id: page.id,
    }));
    for frame in [
        ClientMessage::Text(json!({ "type": "awareness_request" }).to_string().into()),
        ClientMessage::Binary(unknown.into()),
        ClientMessage::Binary(vec![1, 2, 3].into()),
    ] {
        socket.raw().send(frame).await.unwrap();
        let error = expect_error(&mut socket).await;
        assert!(error.get("document_id").is_none(), "{error}");
        assert!(
            error["message"]
                .as_str()
                .unwrap()
                .starts_with("Invalid message"),
            "{error}"
        );
    }

    // The connection and its subscription are still open.
    let update = queued_title_update(&server.state, page.id, "Still here").await;
    send_binary_frame(&mut socket, page.id, &update).await;
    assert_eq!(
        next_update_answer(&mut socket).await["type"],
        json!("update_ack")
    );
}

// FR-WS-008, FR-WS-009, FR-WS-010
#[tokio::test]
async fn subscription_replies_and_relays_share_frames() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": "Page"}))
        .await;
    process_ws_message(
        &server.state,
        "session",
        page.id,
        command(
            page.id,
            json!({
                "type": "define_shape",
                "name": "page",
                "sections": { "title": "string", "subtitle": "string" }
            }),
        ),
        Some(bob_id),
        true,
    )
    .await
    .unwrap();
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;

    let mut stream = server.connect(&bob_token).await;
    let mut document = server.connect(&bob_token).await;
    let mut sections = server.connect(&bob_token).await;
    let modes = [
        json!({ "kind": "stream" }),
        json!({ "kind": "document" }),
        json!({ "kind": "sections", "sections": ["title", "subtitle"] }),
    ];
    let expected = [
        vec!["subscribed", "update"],
        vec!["subscribed", "update"],
        vec!["subscribed", "section_event", "section_event"],
    ];
    for ((socket, mode), expected) in [&mut stream, &mut document, &mut sections]
        .into_iter()
        .zip(modes)
        .zip(expected)
    {
        consume_initial_access(socket).await;
        send_json(
            socket,
            json!({ "type": "subscribe", "document_id": page.id, "mode": mode }),
        )
        .await;
        // FR-WS-008: the acknowledgement and the first state or values.
        assert_eq!(message_types(&next_frame(socket).await), expected);
    }

    // One update that changes both sections.
    let mut copy = server
        .state
        .dependencies
        .document_repository
        .load_document(page.id)
        .await
        .unwrap()
        .unwrap()
        .into_document();
    let before = copy.state_vector();
    for (section, value) in [("title", "New title"), ("subtitle", "New subtitle")] {
        copy.set_section(&SetSection {
            section: section.into(),
            value: json!(value),
        })
        .unwrap();
    }
    let update = copy.encode_state_since(&before);
    send_binary_frame(&mut stream, page.id, &update).await;

    // FR-WS-009: the event travels with its update.
    let frame = next_frame(&mut document).await;
    assert_eq!(message_types(&frame), ["document_event", "update"]);
    assert!(
        matches!(&frame[1], WsServerMessage::Update { payload, .. } if payload[..] == update[..])
    );
    // FR-WS-010: both section events in one frame.
    let frame = next_frame(&mut sections).await;
    assert_eq!(message_types(&frame), ["section_event", "section_event"]);
}

/// Sends `messages` in one frame, as the browser sends what one step makes
/// (FR-WS-013).
async fn send_together(socket: &mut ClientSocket, messages: &[WsClientMessage]) {
    let mut frame = Vec::new();
    for message in messages {
        frame.extend_from_slice(&client_frame(message));
    }
    socket
        .raw()
        .send(ClientMessage::Binary(frame.into()))
        .await
        .unwrap();
}

/// The messages of the frames the server sends next, until `count` came,
/// and how many frames they took.
async fn next_messages(socket: &mut ClientSocket, count: usize) -> (Vec<WsServerMessage>, usize) {
    let mut messages = Vec::new();
    let mut frames = 0;
    while messages.len() < count {
        messages.extend(next_frame(socket).await);
        frames += 1;
    }
    assert_eq!(
        messages.len(),
        count,
        "{}",
        message_types(&messages).join(", ")
    );
    (messages, frames)
}

fn title_sections() -> WsSubscriptionMode {
    WsSubscriptionMode::Sections {
        sections: vec!["title".to_string()],
    }
}

fn subscribe(document_id: DocumentId, mode: WsSubscriptionMode) -> WsClientMessage {
    WsClientMessage::Subscribe {
        document_id,
        mode,
        state_vector: bytes::Bytes::new(),
    }
}

// FR-WS-015, FR-COLLAB-011, FR-SYNC-040: the subscriptions of one frame are
// each answered as if they came alone, in order, in shared frames; an
// unknown or unreadable document and an invalid request get their own
// error, and a key asked for twice keeps one subscription.
#[tokio::test]
async fn subscriptions_in_one_frame_are_answered_together() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let mut pages = Vec::new();
    for title in ["First", "Second", "Third"] {
        let page = server
            .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": title}))
            .await;
        seed_page_shape(&server.state, page.id, title).await;
        server
            .grant(
                &SubjectId::user(bob_id),
                "document",
                &page.id.to_string(),
                "viewer",
            )
            .await;
        pages.push(page.id);
    }
    let hidden = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER}))
        .await
        .id;
    let unknown = DocumentId::new();
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;

    let requests = [
        subscribe(pages[0], title_sections()),
        subscribe(pages[1], title_sections()),
        subscribe(pages[2], WsSubscriptionMode::Stream),
        subscribe(unknown, title_sections()),
        subscribe(pages[0], title_sections()),
        subscribe(hidden, title_sections()),
        subscribe(
            pages[1],
            WsSubscriptionMode::Sections {
                sections: Vec::new(),
            },
        ),
    ];
    send_together(&mut socket, &requests).await;
    let (messages, frames) = next_messages(&mut socket, 11).await;
    assert!(frames < requests.len(), "{frames} frames");
    assert_eq!(
        message_types(&messages),
        [
            "subscribed",
            "section_event",
            "subscribed",
            "section_event",
            "subscribed",
            "update",
            "error",
            "subscribed",
            "section_event",
            "error",
            "error",
        ]
    );
    let messages: Vec<Value> = messages
        .iter()
        .map(|message| serde_json::to_value(message).unwrap())
        .collect();
    let named: Vec<&Value> = messages
        .iter()
        .map(|message| &message["document_id"])
        .collect();
    let expected: Vec<Value> = [
        pages[0], pages[0], pages[1], pages[1], pages[2], pages[2], unknown, pages[0], pages[0],
        hidden, pages[1],
    ]
    .iter()
    .map(|id| json!(id))
    .collect();
    assert_eq!(named, expected.iter().collect::<Vec<_>>());
    assert_eq!(messages[1]["value"], json!("First"));
    assert_eq!(messages[3]["value"], json!("Second"));
    assert_eq!(messages[8]["value"], json!("First"));
    for (index, text) in [
        (6, "Document not found"),
        (9, "Document not found"),
        (10, "At least one section is required"),
    ] {
        assert_eq!(
            messages[index]["message"],
            json!(text),
            "{}",
            messages[index]
        );
    }

    // The key asked for twice has one subscription: each change reaches it
    // once.
    for title in ["Renamed", "Renamed again"] {
        process_ws_message(
            &server.state,
            "session",
            pages[0],
            command(
                pages[0],
                json!({
                    "type": "set_section",
                    "operation": { "section": "title", "value": title }
                }),
            ),
            Some(UserId::new()),
            true,
        )
        .await
        .unwrap();
        let frame = next_frame(&mut socket).await;
        assert_eq!(message_types(&frame), ["section_event"]);
        assert_eq!(
            serde_json::to_value(&frame[0]).unwrap()["value"],
            json!(title)
        );
    }
}

// NFR-WS-005: a frame of 3 subscriptions and one of 30, to entries under the
// same chain of ancestors, read summaries, grants, and documents the same
// number of times.
#[tokio::test]
async fn a_frame_of_subscriptions_reads_storage_a_fixed_number_of_times() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER}))
        .await
        .id;
    let list = server
        .document(json!({"content_type": "page", "parent": page}))
        .await
        .id;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.to_string(),
            "viewer",
        )
        .await;
    let mut entries = Vec::new();
    for index in 0..33 {
        let entry = server
            .document(json!({"content_type": "page", "parent": list}))
            .await
            .id;
        seed_page_shape(&server.state, entry, &format!("Entry {index}")).await;
        entries.push(entry);
    }
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;

    let reads = || {
        (
            server.documents.summary_reads(),
            server.access.subject_reads(),
            server.documents.document_loads(),
        )
    };
    let mut costs = Vec::new();
    for batch in [&entries[..3], &entries[3..]] {
        let before = reads();
        let requests: Vec<WsClientMessage> = batch
            .iter()
            .map(|entry| subscribe(*entry, title_sections()))
            .collect();
        send_together(&mut socket, &requests).await;
        let (messages, _) = next_messages(&mut socket, 2 * batch.len()).await;
        assert!(
            message_types(&messages)
                .iter()
                .all(|kind| kind == "subscribed" || kind == "section_event"),
            "{}",
            message_types(&messages).join(", ")
        );
        let after = reads();
        costs.push((after.0 - before.0, after.1 - before.1, after.2 - before.2));
    }
    assert_eq!(costs[0], costs[1], "3 and 30 subscriptions");
    // The entries' summaries and one read per ancestor level (the list,
    // then the page); the member's grants and their role's; one load.
    assert_eq!(costs[1], (3, 2, 1));
}

// FR-WS-015, NFR-WS-005: a frame of more subscriptions than one batch takes
// is answered in full and in order, a batch of at most 256 at a time: what
// it reads from storage grows by one batch's reads per 256 subscriptions.
#[tokio::test]
async fn a_frame_of_more_subscriptions_than_a_batch_is_answered_a_batch_at_a_time() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER}))
        .await
        .id;
    let list = server
        .document(json!({"content_type": "page", "parent": page}))
        .await
        .id;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.to_string(),
            "viewer",
        )
        .await;
    let mut entries = Vec::new();
    for _ in 0..300 {
        entries.push(
            server
                .document(json!({"content_type": "page", "parent": list}))
                .await
                .id,
        );
    }
    let batches = entries.len().div_ceil(MAX_SUBSCRIBE_BATCH);
    assert_eq!(batches, 2);
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;

    let reads = || {
        (
            server.documents.summary_reads(),
            server.access.subject_reads(),
            server.documents.document_loads(),
        )
    };
    let before = reads();
    let requests: Vec<WsClientMessage> = entries
        .iter()
        .map(|entry| subscribe(*entry, WsSubscriptionMode::Stream))
        .collect();
    send_together(&mut socket, &requests).await;
    let (messages, _) = next_messages(&mut socket, 2 * entries.len()).await;
    let after = reads();

    let expected_types: Vec<&str> = entries
        .iter()
        .flat_map(|_| ["subscribed", "update"])
        .collect();
    assert_eq!(message_types(&messages), expected_types);
    let named: Vec<Value> = messages
        .iter()
        .map(|message| serde_json::to_value(message).unwrap()["document_id"].clone())
        .collect();
    let expected: Vec<Value> = entries
        .iter()
        .flat_map(|entry| [json!(entry), json!(entry)])
        .collect();
    assert_eq!(named, expected, "answered in order");
    // Per batch: the entries' summaries and one read per ancestor level;
    // the member's grants and their role's; one load.
    assert_eq!(
        (after.0 - before.0, after.1 - before.1, after.2 - before.2),
        (3 * batches, 2 * batches, batches)
    );
}

// FR-WS-015: a document of a frame's subscriptions whose stored state does
// not decode is answered with the error a lone subscription to it gets,
// naming it; the other requests of the frame are served.
#[tokio::test]
async fn a_document_that_does_not_decode_fails_alone_in_a_frame_of_subscriptions() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let mut pages = Vec::new();
    for title in ["First", "Second", "Third"] {
        let page = server
            .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER, "title": title}))
            .await;
        seed_page_shape(&server.state, page.id, title).await;
        server
            .grant(
                &SubjectId::user(bob_id),
                "document",
                &page.id.to_string(),
                "viewer",
            )
            .await;
        pages.push(page.id);
    }
    server.documents.corrupt_document(pages[1]).await;
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;

    send_together(&mut socket, &[subscribe(pages[1], title_sections())]).await;
    let (alone, _) = next_messages(&mut socket, 1).await;
    assert_eq!(message_types(&alone), ["error"]);
    let alone = serde_json::to_value(&alone[0]).unwrap();
    assert_eq!(alone["document_id"], json!(pages[1]));
    assert_eq!(alone["message"], json!(INTERNAL_ERROR_MESSAGE));

    send_together(
        &mut socket,
        &[
            subscribe(pages[0], title_sections()),
            subscribe(pages[1], title_sections()),
            subscribe(pages[2], WsSubscriptionMode::Stream),
        ],
    )
    .await;
    let (messages, _) = next_messages(&mut socket, 5).await;
    assert_eq!(
        message_types(&messages),
        [
            "subscribed",
            "section_event",
            "error",
            "subscribed",
            "update"
        ]
    );
    let messages: Vec<Value> = messages
        .iter()
        .map(|message| serde_json::to_value(message).unwrap())
        .collect();
    assert_eq!(messages[1]["value"], json!("First"));
    assert_eq!(messages[2], alone, "the error a lone subscription gets");
    assert_eq!(messages[3]["document_id"], json!(pages[2]));
}

/// Reads the reader's frames until the relayed update arrives.
async fn next_relayed_update(socket: &mut ClientSocket, document_id: DocumentId) {
    loop {
        if next_frame(socket).await.iter().any(|message| {
            matches!(message, WsServerMessage::Update { document_id: id, .. } if *id == document_id)
        }) {
            return;
        }
    }
}

// FR-COLLAB-019: storing a content update makes neither its writer nor the
// document's other subscribers check access again: what access depends on
// is not in the CRDT.
#[tokio::test]
async fn a_content_update_makes_no_subscriber_check_access_again() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER}))
        .await
        .id;
    seed_page_shape(&server.state, page, "Page").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.to_string(),
            "editor",
        )
        .await;
    let mut writer = server.connect(&bob_token).await;
    consume_initial_access(&mut writer).await;
    let mut reader = server.connect(&bob_token).await;
    consume_initial_access(&mut reader).await;
    send_together(&mut writer, &[subscribe(page, WsSubscriptionMode::Stream)]).await;
    next_messages(&mut writer, 2).await;
    send_together(&mut reader, &[subscribe(page, WsSubscriptionMode::Stream)]).await;
    next_messages(&mut reader, 2).await;

    let reads = || {
        (
            server.documents.summary_reads(),
            server.access.subject_reads(),
        )
    };
    let before = reads();
    for title in ["One", "Two", "Three"] {
        let update = edit_update(&server.state, page, "title", json!(title)).await;
        send_update(&mut writer, page, &update).await;
        assert_eq!(
            next_update_answer(&mut writer).await["type"],
            json!("update_ack")
        );
        next_relayed_update(&mut reader, page).await;
    }
    // Room for a check the relay would have started.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(reads(), before);
}

// NFR-WS-005, FR-COLLAB-004: once the two-second window has passed, the
// first write checks access for every document of the connection whose
// check is due, in one batch; edits to the others in the window read
// nothing.
#[tokio::test]
async fn a_burst_of_edits_checks_write_access_once_per_window() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({"content_type": "page", "folder": WORKSPACE_FOLDER}))
        .await
        .id;
    let list = server
        .document(json!({"content_type": "page", "parent": page}))
        .await
        .id;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.to_string(),
            "editor",
        )
        .await;
    let mut entries = Vec::new();
    for index in 0..20 {
        let entry = server
            .document(json!({"content_type": "page", "parent": list}))
            .await
            .id;
        seed_page_shape(&server.state, entry, &format!("Entry {index}")).await;
        entries.push(entry);
    }
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let requests: Vec<WsClientMessage> = entries
        .iter()
        .map(|entry| subscribe(*entry, WsSubscriptionMode::Stream))
        .collect();
    send_together(&mut socket, &requests).await;
    next_messages(&mut socket, 2 * entries.len()).await;
    tokio::time::sleep(Duration::from_millis(2_100)).await;

    let reads = || {
        (
            server.documents.summary_reads(),
            server.access.subject_reads(),
        )
    };
    let before = reads();
    for (index, entry) in entries.iter().enumerate() {
        let update = edit_update(
            &server.state,
            *entry,
            "title",
            json!(format!("Edited {index}")),
        )
        .await;
        send_update(&mut socket, *entry, &update).await;
        assert_eq!(
            next_update_answer(&mut socket).await["type"],
            json!("update_ack")
        );
    }
    let after = reads();
    // One check for all twenty: their summaries, then the list's and the
    // page's a level at a time; the member's grants and their role's.
    assert_eq!((after.0 - before.0, after.1 - before.1), (3, 2));
}

// FR-COLLAB-004, NFR-WS-005: a write check covers the written document and
// at most 255 others whose check is due: those the connection can write
// first, then the longest unchecked. A document checked within the last two
// seconds is not among them, and a document is named once however many
// modes it is subscribed in.
#[tokio::test]
async fn a_write_check_covers_a_bounded_batch_of_due_documents() {
    let start = Instant::now();
    let at = |millis: u64| start + Duration::from_millis(millis);
    let now = at(100_000);
    let mut subscriptions = std::collections::HashMap::new();
    let mut add = |document_id: DocumentId, mode: WsSubscriptionMode, can_write, checked| {
        subscriptions.insert(
            (document_id, mode.clone()),
            Subscription::checked_for_test(document_id, mode, can_write, checked),
        );
    };
    let written = DocumentId::new();
    add(written, WsSubscriptionMode::Stream, true, at(0));
    add(written, title_sections(), true, at(0));
    // Writable and due, checked over the last 50 seconds.
    let writable: Vec<DocumentId> = (0..200).map(|_| DocumentId::new()).collect();
    for (index, id) in writable.iter().enumerate() {
        add(
            *id,
            WsSubscriptionMode::Stream,
            true,
            at(index as u64 * 250),
        );
    }
    // Read-only and due, all checked before the writable ones; the oldest
    // first.
    let read_only: Vec<DocumentId> = (0..100).map(|_| DocumentId::new()).collect();
    for (index, id) in read_only.iter().enumerate() {
        add(*id, title_sections(), false, at(index as u64));
    }
    // Writable but checked less than two seconds ago.
    let fresh: Vec<DocumentId> = (0..10).map(|_| DocumentId::new()).collect();
    for id in &fresh {
        add(*id, WsSubscriptionMode::Stream, true, at(99_000));
    }

    let batch = write_check_batch(&subscriptions, written, now);
    assert_eq!(batch.len(), MAX_WRITE_CHECK_BATCH);
    assert_eq!(batch[0], written);
    let others: std::collections::HashSet<DocumentId> = batch[1..].iter().copied().collect();
    assert_eq!(others.len(), batch.len() - 1, "each document once");
    let expected: std::collections::HashSet<DocumentId> = writable
        .iter()
        .chain(&read_only[..MAX_WRITE_CHECK_BATCH - 1 - writable.len()])
        .copied()
        .collect();
    assert_eq!(others, expected);

    // With fewer due than the cap, every due document is covered.
    // Due at 2.1 s: everything checked in the first 100 ms.
    let few = write_check_batch(&subscriptions, fresh[0], at(2_100));
    let mut covered = few[1..].to_vec();
    covered.sort_unstable();
    let mut due: Vec<DocumentId> = [written]
        .into_iter()
        .chain(read_only.iter().copied())
        .chain(writable[..1].iter().copied())
        .collect();
    due.sort_unstable();
    assert_eq!((few[0], covered), (fresh[0], due));
}
