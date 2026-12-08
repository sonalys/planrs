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

mod auth_users;
mod awareness;
mod batches;
mod documents;
mod graphql_relations;
mod static_assets;
mod tracing;
mod websocket;
mod websocket_access;
mod websocket_framing;

use std::{sync::Arc, time::Duration};

use axum::extract::Extension;
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::{net::TcpListener, time::timeout};
use tokio_tungstenite::tungstenite::Message as ClientMessage;
use uuid::Uuid;

use super::access::AccessPrincipal;
use super::events::publish_subject_relations;
use super::router::{AppState, Dependencies, app_with_state};
use super::session::{AuthenticatedUser, hash_session_token};
use super::ws_protocol::{
    WS_CHUNK_MAGIC, WS_CHUNK_SIZE, WsClientMessage, WsServerMessage, testing::decode_server_frame,
};
use super::ws_session::process_ws_message;
use super::ws_test_client::{ClientSocket, connect};
use crate::{
    adapters::{
        filesystem_blobs::FilesystemBlobStore,
        memory::{
            InMemoryAccessRepository, InMemoryDocumentBatchWriter, InMemoryDocumentRepository,
            InMemoryInvitationRepository, InMemoryOnboardingRepository, InMemorySessionRepository,
            InMemoryUserRepository,
        },
    },
    auth::Role,
    crdt::{SectionType, SetSection},
    ports::repository::{
        AccessRepository, DocumentId, DocumentRepository, DocumentSummary, SessionRepository,
        SubjectId, User, UserId, UserRepository,
    },
    services::{password, seed::WORKSPACE_FOLDER},
};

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
