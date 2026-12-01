use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path as FsPath, PathBuf},
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    extract::{
        Extension, Path, Request, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{
        HeaderValue, StatusCode,
        header::{COOKIE, SET_COOKIE},
    },
    middleware::{Next, from_fn, from_fn_with_state},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use juniper::{EmptySubscription, FieldResult, GraphQLObject, RootNode, Variables, graphql_object};
use rand::distr::{Alphanumeric, SampleString};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;
use tower_http::services::{ServeDir, ServeFile};
use tracing::Instrument;

use super::{hub::Topics, password};
use crate::{
    auth::{AccessControl, AccessLevel, DocumentMeta, Role},
    crdt::{CrdtDocument, PROPERTIES_SECTION, SectionType, SetSection},
    ports::repository::{
        DocumentId, DocumentSectionChange, DocumentSummary, DocumentUpdate, InvitationId,
        RepositoryError, RepositoryResult, SubjectId, UserId,
    },
    ports::{self, repository::UserSummary},
    seed::WORKSPACE_FOLDER,
};
use planrs_api::{
    AccessRelation as ApiAccessRelation, DeleteRelationInput, DocumentFilter,
    DocumentSummary as ApiDocumentSummary, DocumentsQuery, Page as ApiPage, SetRelationInput,
    UserActivityEntry as ApiUserActivityEntry, UserPageQuery, WorkspaceBackend, WorkspaceError,
};
use uuid::Uuid;

const DEFAULT_PAGE_SIZE: u32 = 50;
const MAX_PAGE_SIZE: u32 = 100;
const INDEX_TREE_SECTION: &str = "tree";
const WS_CHUNK_SIZE: usize = 256 * 1024;
const WS_CHUNK_HEADER_SIZE: usize = 40;
const MAX_WS_UPDATE_SIZE: usize = 256 * 1024 * 1024;
const WS_CHUNK_MAGIC: &[u8; 8] = b"YRSCHNK1";
const MAX_DOCUMENT_BATCH_OPERATIONS: usize = 500;

pub struct Dependencies {
    pub user_repository: Arc<dyn ports::repository::UserRepository>,
    pub document_repository: Arc<dyn ports::repository::DocumentRepository>,
    pub session_repository: Arc<dyn ports::repository::SessionRepository>,
    pub access_repository: Arc<dyn ports::repository::AccessRepository>,
    pub onboarding_repository: Arc<dyn ports::repository::OnboardingRepository>,
    pub invitation_repository: Arc<dyn ports::repository::InvitationRepository>,
    /// Writes documents and their access relations as one unit (DR-0022).
    pub document_batch_writer: Arc<dyn ports::repository::DocumentBatchWriter>,
}

pub fn router(dependencies: Dependencies) -> Router {
    with_web_dir(dependencies, default_web_dir())
}

/// Directory containing the built web frontend. Defaults to `web/dist` so
/// `cargo run` works from the repository root; the container image points this
/// at the bundled frontend with `PLANRS_WEB_DIR`.
fn default_web_dir() -> PathBuf {
    std::env::var_os("PLANRS_WEB_DIR").map_or_else(|| PathBuf::from("web/dist"), PathBuf::from)
}

/// Builds the API router and, when [`web_dir`] contains a built frontend,
/// serves it from the same origin. Static files are deliberately outside the
/// session middleware: assets do not need a database lookup.
pub fn with_web_dir(dependencies: Dependencies, web_dir: impl AsRef<FsPath>) -> Router {
    let state = Arc::new(AppState::new(dependencies));
    let router = app_with_state(state);

    let web_dir = web_dir.as_ref();
    let index = web_dir.join("index.html");
    if index.is_file() {
        // The frontend uses hash routes, so `index.html` only has to answer
        // `/` and the SPA fallback for missing paths.
        router.fallback_service(ServeDir::new(web_dir).fallback(ServeFile::new(index)))
    } else {
        tracing::info!(
            path = %web_dir.display(),
            "Web frontend not bundled; serving API and WebSocket endpoints only"
        );
        router
    }
}

fn app_with_state(state: Arc<AppState>) -> Router {
    let api = Router::new()
        .route("/setup", get(setup_status).post(create_initial_admin))
        .route("/login", post(login))
        .route("/logout", post(logout))
        .route("/users", get(list_users).post(create_user))
        .route("/roles", get(list_roles))
        .route("/users/{user_id}", patch(update_user).delete(delete_user))
        .route(
            "/invitations",
            get(list_invitations).post(create_invitation),
        )
        .route("/invitations/{invitation_id}", delete(revoke_invitation))
        .route(
            "/invitations/{invitation_id}/archive",
            post(archive_invitation),
        )
        .route("/invitations/code/{code}", get(get_invitation))
        .route("/invitations/code/{code}/accept", post(accept_invitation))
        .route("/graphql", post(execute_graphql))
        .route("/ws", get(websocket))
        .fallback(|| async { StatusCode::NOT_FOUND })
        .layer(from_fn_with_state(state.clone(), recover_session))
        .with_state(state);

    // Every API route lives under `/api`, leaving the rest of the origin for
    // the built frontend and its static assets.
    Router::new()
        .nest("/api", api)
        .layer(from_fn(crate::telemetry::trace_http))
}

struct AppState {
    dependencies: Dependencies,
    updates: Topics<DocumentId, DocumentUpdate>,
    awareness: Topics<DocumentId, AwarenessEvent>,
    access: Topics<String, AccessEvent>,
}

impl AppState {
    fn new(dependencies: Dependencies) -> Self {
        Self {
            dependencies,
            updates: Topics::new(256),
            awareness: Topics::new(256),
            access: Topics::new(64),
        }
    }
}

#[derive(Clone)]
enum AccessEvent {
    /// The subject's own relation list changed. Clients rebuild their WASM
    /// authorization model from this authoritative snapshot.
    Relations(Vec<crate::auth::AccessRelation>),
    /// A document's folder/parent/content type or trash state changed. The
    /// server re-evaluates subscriptions for that document.
    DocumentChanged,
    /// The subject's account was removed, or its role or password changed.
    /// Its open connections end; a client that still has a valid session
    /// reconnects as the principal it now is.
    Revoked,
}

#[derive(Clone)]
enum AwarenessEvent {
    Update(String),
    Request,
}

#[derive(serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WsClientMessage {
    Subscribe {
        document_id: DocumentId,
        mode: WsSubscriptionMode,
    },
    Unsubscribe {
        document_id: DocumentId,
        mode: WsSubscriptionMode,
    },
    DefineShape {
        #[serde(default)]
        document_id: Option<DocumentId>,
        name: String,
        sections: HashMap<String, SectionType>,
    },
    SetSection {
        #[serde(default)]
        document_id: Option<DocumentId>,
        operation: SetSection,
    },
    GetSection {
        #[serde(default)]
        document_id: Option<DocumentId>,
        section: String,
    },
    Awareness {
        #[serde(default)]
        document_id: Option<DocumentId>,
        update: String,
    },
    AwarenessRequest {
        #[serde(default)]
        document_id: Option<DocumentId>,
    },
}

impl WsClientMessage {
    fn document_id(&self) -> Option<DocumentId> {
        match self {
            Self::Subscribe { document_id, .. } | Self::Unsubscribe { document_id, .. } => {
                Some(*document_id)
            }
            Self::DefineShape { document_id, .. }
            | Self::SetSection { document_id, .. }
            | Self::GetSection { document_id, .. }
            | Self::Awareness { document_id, .. }
            | Self::AwarenessRequest { document_id } => *document_id,
        }
    }

    fn is_awareness(&self) -> bool {
        matches!(self, Self::Awareness { .. } | Self::AwarenessRequest { .. })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, serde::Deserialize, serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum WsSubscriptionMode {
    Stream,
    Document,
    Sections { sections: Vec<String> },
}

impl WsSubscriptionMode {
    fn scope(&self) -> &'static str {
        match self {
            Self::Stream => "stream",
            Self::Document => "document",
            Self::Sections { .. } => "sections",
        }
    }

    fn accepts_writes(&self) -> bool {
        matches!(self, Self::Stream | Self::Document)
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WsServerMessage {
    Section {
        document_id: DocumentId,
        section: String,
        present: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
    },
    Subscribed {
        document_id: DocumentId,
        scope: String,
        last_event_id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        sections: Option<Vec<String>>,
    },
    DocumentEvent {
        document_id: DocumentId,
        id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        actor_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        created_at: Option<String>,
        resync: bool,
    },
    SectionEvent {
        document_id: DocumentId,
        id: i64,
        section: String,
        present: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
    },
    UpdateAck {
        document_id: DocumentId,
        id: i64,
    },
    Awareness {
        document_id: DocumentId,
        update: String,
    },
    AwarenessRequest {
        document_id: DocumentId,
    },
    /// Authoritative relation snapshot for this connection's subject. Sent
    /// once on connect and again whenever an admin changes a grant.
    AccessChanged {
        relations: Vec<crate::auth::AccessRelation>,
    },
    Error {
        #[serde(skip_serializing_if = "Option::is_none")]
        document_id: Option<DocumentId>,
        message: String,
    },
}

enum WsReply {
    BroadcastUpdate,
    Direct(WsServerMessage),
    NoChange,
}

#[derive(Clone, serde::Serialize)]
pub struct AuthenticatedUser {
    pub user_id: UserId,
    pub username: String,
    pub role: String,
}

#[derive(Clone)]
struct AccessPrincipal {
    subject_id: SubjectId,
    role: Role,
    role_name: String,
}

impl AccessPrincipal {
    fn from_extension(user: Option<&Extension<AuthenticatedUser>>) -> Self {
        match user {
            Some(Extension(user)) => Self::from_user(user),
            None => Self {
                subject_id: SubjectId::public(),
                role: Role::Public,
                role_name: Role::Public.as_str().to_string(),
            },
        }
    }

    fn from_user(user: &AuthenticatedUser) -> Self {
        Self {
            subject_id: SubjectId::user(user.user_id),
            role: Role::parse(&user.role),
            role_name: user.role.clone(),
        }
    }
}

#[derive(serde::Deserialize)]
struct CreateUserRequest {
    username: String,
    password: String,
    #[serde(default)]
    role: Option<String>,
}

#[derive(serde::Deserialize)]
struct UpdateUserRequest {
    username: Option<String>,
    password: Option<String>,
    #[serde(default)]
    role: Option<String>,
}

#[tracing::instrument(name = "http.list_users", skip_all)]
async fn list_users(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &user).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
    match state.dependencies.user_repository.list_users().await {
        Ok(users) => Json(users).into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to list users"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[tracing::instrument(name = "http.list_roles", skip_all)]
async fn list_roles(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &user).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
    match state.dependencies.user_repository.list_roles().await {
        Ok(roles) => Json(roles).into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to list roles"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[tracing::instrument(name = "http.create_user", skip_all)]
async fn create_user(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(payload): Json<CreateUserRequest>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &user).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
    let actor_id = user.user_id;
    let username = payload.username.trim().to_string();
    if username.is_empty() {
        return (StatusCode::BAD_REQUEST, "Username must not be empty").into_response();
    }
    if !valid_username(&username) {
        return (StatusCode::BAD_REQUEST, USERNAME_RULE).into_response();
    }
    if payload.password.is_empty() {
        return (StatusCode::BAD_REQUEST, "Password must not be empty").into_response();
    }
    let role = payload.role.unwrap_or_else(|| "member".to_string());
    match workspace_role_exists(&state, &role).await {
        Ok(true) => {}
        Ok(false) => return (StatusCode::BAD_REQUEST, "Unknown role").into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to validate user role"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    let password_hash = match hash_new_password(payload.password).await {
        Ok(password_hash) => password_hash,
        Err(refusal) => return refusal.into_response(),
    };
    let user = ports::repository::User::new(username.clone(), password_hash).with_role(&role);
    let id = user.id;
    match state.dependencies.user_repository.create_user(&user).await {
        Ok(()) => {
            let workspace_subject = SubjectId::user(id);
            if let Err(error) = state
                .dependencies
                .access_repository
                .set_relation(&workspace_subject, "folder", WORKSPACE_FOLDER, "viewer")
                .await
            {
                tracing::warn!(
                    target: "audit",
                    event = "access.relation_set_failed",
                    actor_id = %actor_id,
                    subject_id = %workspace_subject,
                    object_type = "folder",
                    object_id = WORKSPACE_FOLDER,
                    relation = "viewer",
                    error = &error as &dyn std::error::Error,
                    "Failed to grant the new user workspace access"
                );
            } else {
                tracing::info!(
                    target: "audit",
                    event = "access.relation_set",
                    actor_id = %actor_id,
                    subject_id = %workspace_subject,
                    object_type = "folder",
                    object_id = WORKSPACE_FOLDER,
                    relation = "viewer",
                    reason = "user_created",
                    "Granted workspace access"
                );
            }
            tracing::info!(
                target: "audit",
                event = "user.created",
                actor_id = %actor_id,
                user_id = %id,
                username = %username,
                role = %role,
                "Created user"
            );
            (
                StatusCode::CREATED,
                Json(UserSummary { id, username, role }),
            )
                .into_response()
        }
        Err(error) if matches!(error, RepositoryError::UsernameTaken) => {
            (StatusCode::CONFLICT, error.to_string()).into_response()
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to create user"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[tracing::instrument(name = "http.update_user", skip_all)]
async fn update_user(
    State(state): State<Arc<AppState>>,
    current: Option<Extension<AuthenticatedUser>>,
    Path(user_id): Path<UserId>,
    Json(payload): Json<UpdateUserRequest>,
) -> Response {
    let Some(Extension(current)) = current else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if payload.username.is_none() && payload.password.is_none() && payload.role.is_none() {
        return (StatusCode::BAD_REQUEST, "Nothing to update").into_response();
    }
    let can_manage = match workspace_admin_capability(&state, &current).await {
        Ok(can_manage) => can_manage,
        Err(response) => return *response,
    };
    if current.user_id != user_id && !can_manage {
        return StatusCode::FORBIDDEN.into_response();
    }
    let actor_id = current.user_id;
    let password_changed = payload.password.is_some();
    let existing = match state
        .dependencies
        .user_repository
        .get_user_by_id(user_id)
        .await
    {
        Ok(Some(user)) => user,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to load user"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let username = match payload.username {
        Some(username) => {
            let username = username.trim().to_string();
            if username.is_empty() {
                return (StatusCode::BAD_REQUEST, "Username must not be empty").into_response();
            }
            if !valid_username(&username) {
                return (StatusCode::BAD_REQUEST, USERNAME_RULE).into_response();
            }
            username
        }
        None => existing.username.clone(),
    };
    let password_hash = match payload.password {
        Some(password) => match hash_new_password(password).await {
            Ok(password_hash) => password_hash,
            Err(refusal) => return refusal.into_response(),
        },
        None => existing.password_hash.clone(),
    };
    let role = match payload.role {
        Some(role) => {
            if !can_manage {
                return StatusCode::FORBIDDEN.into_response();
            }
            if current.user_id == user_id {
                return (StatusCode::BAD_REQUEST, "You cannot change your own role")
                    .into_response();
            }
            match workspace_role_exists(&state, &role).await {
                Ok(true) => {}
                Ok(false) => return (StatusCode::BAD_REQUEST, "Unknown role").into_response(),
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        "Failed to validate user role"
                    );
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            }
            match would_leave_no_administrator(&state, &existing, Some(&role)).await {
                Ok(false) => {}
                Ok(true) => {
                    return (StatusCode::BAD_REQUEST, "At least one admin is required")
                        .into_response();
                }
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        "Failed to count administrators"
                    );
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            }
            role
        }
        None => existing.role.clone(),
    };
    let username_changed = existing.username != username;
    let role_changed = existing.role != role;
    let updated = ports::repository::User {
        id: existing.id,
        username: username.clone(),
        password_hash,
        role: role.clone(),
    };
    match state
        .dependencies
        .user_repository
        .update_user(&updated)
        .await
    {
        Ok(()) => {
            tracing::info!(
                target: "audit",
                event = "user.updated",
                actor_id = %actor_id,
                user_id = %existing.id,
                username = %username,
                role = %role,
                username_changed,
                password_changed,
                role_changed,
                "Updated user"
            );
            let mut response = Json(UserSummary {
                id: existing.id,
                username,
                role,
            })
            .into_response();
            if password_changed {
                // Whoever holds an older session, on any device, signs in
                // again with the new password. The person who just changed
                // their own password keeps this browser signed in.
                if let Err(error) = state
                    .dependencies
                    .session_repository
                    .delete_user_sessions(existing.id)
                    .await
                {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        user_id = %existing.id,
                        "Failed to invalidate sessions after a password change"
                    );
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
                if current.user_id == existing.id {
                    match issue_session_cookie(&state, existing.id).await {
                        Ok(cookie) => {
                            response.headers_mut().insert(SET_COOKIE, cookie);
                        }
                        Err(error) => {
                            tracing::error!(
                                error = &error as &dyn std::error::Error,
                                "Failed to renew the session after a password change"
                            );
                        }
                    }
                }
            }
            if password_changed || role_changed {
                end_live_sessions(&state, existing.id);
            }
            response
        }
        Err(error) if matches!(error, RepositoryError::UsernameTaken) => {
            (StatusCode::CONFLICT, error.to_string()).into_response()
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to update user"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[tracing::instrument(name = "http.delete_user", skip_all)]
async fn delete_user(
    State(state): State<Arc<AppState>>,
    current: Option<Extension<AuthenticatedUser>>,
    Path(user_id): Path<UserId>,
) -> Response {
    let Some(Extension(current)) = current else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &current).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
    if current.user_id == user_id {
        return (StatusCode::BAD_REQUEST, "You cannot remove your own user").into_response();
    }
    let actor_id = current.user_id;
    let users = match state.dependencies.user_repository.list_users().await {
        Ok(users) => users,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to list users"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    if users.len() <= 1 {
        return (StatusCode::BAD_REQUEST, "At least one user is required").into_response();
    }
    if let Some(target) = users.iter().find(|user| user.id == user_id) {
        match would_leave_no_administrator(&state, target, None).await {
            Ok(false) => {}
            Ok(true) => {
                return (StatusCode::BAD_REQUEST, "At least one admin is required").into_response();
            }
            Err(error) => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to count administrators"
                );
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }
    let username = users
        .iter()
        .find(|user| user.id == user_id)
        .map_or_default(|user| user.username.clone());
    match state
        .dependencies
        .user_repository
        .soft_delete_user(user_id, actor_id)
        .await
    {
        Ok(true) => {
            // Soft deletion keeps the row, relations, ownership, and activity
            // history for a future restore. Only the account is unusable; drop
            // its sessions so existing cookies stop working immediately.
            match state
                .dependencies
                .session_repository
                .delete_user_sessions(user_id)
                .await
            {
                Ok(0) => {}
                Ok(count) => {
                    tracing::info!(
                        target: "session",
                        event = "session.closed",
                        kind = "auth",
                        actor_id = %actor_id,
                        user_id = %user_id,
                        username = %username,
                        count,
                        reason = "user_deleted",
                        "Auth sessions closed"
                    );
                }
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        %user_id,
                        "Failed to invalidate sessions"
                    );
                }
            }
            end_live_sessions(&state, user_id);
            tracing::info!(
                target: "audit",
                event = "user.deleted",
                actor_id = %actor_id,
                user_id = %user_id,
                username = %username,
                "Soft-deleted user"
            );
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to soft-delete user"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

const INVITATION_LIFETIME_DAYS: i64 = 7;
const USERNAME_RULE: &str = "Use only letters, numbers, hyphens, and underscores";

fn valid_username(username: &str) -> bool {
    !username.is_empty()
        && username
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

#[derive(serde::Serialize)]
struct SetupStatus {
    required: bool,
}

#[tracing::instrument(name = "http.setup_status", skip_all)]
async fn setup_status(State(state): State<Arc<AppState>>) -> Response {
    match state
        .dependencies
        .onboarding_repository
        .is_onboarding_complete()
        .await
    {
        Ok(complete) => Json(SetupStatus {
            required: !complete,
        })
        .into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to read setup status"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[derive(serde::Deserialize)]
struct SetupRequest {
    username: String,
    password: String,
}

/// Creates the workspace administrator on a fresh database. The first visitor
/// reaches this through the setup screen; the server never generates
/// credentials of its own.
#[tracing::instrument(name = "http.setup", skip_all)]
async fn create_initial_admin(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<SetupRequest>,
) -> Response {
    let username = payload.username.trim().to_string();
    if username.is_empty() {
        return (StatusCode::BAD_REQUEST, "Username must not be empty").into_response();
    }
    if !valid_username(&username) {
        return (StatusCode::BAD_REQUEST, USERNAME_RULE).into_response();
    }
    if payload.password.is_empty() {
        return (StatusCode::BAD_REQUEST, "Password must not be empty").into_response();
    }
    // Setup is reachable without a session. Once it is complete, answer
    // before doing any work: no role writes and no password hashing.
    match state
        .dependencies
        .onboarding_repository
        .is_onboarding_complete()
        .await
    {
        Ok(false) => {}
        Ok(true) => return (StatusCode::CONFLICT, "Setup is already complete").into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to read the setup state"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    if let Err(error) = crate::seed::seed_roles(state.dependencies.user_repository.as_ref()).await {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to seed roles during setup"
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    let password_hash = match hash_new_password(payload.password).await {
        Ok(password_hash) => password_hash,
        Err(refusal) => return refusal.into_response(),
    };
    let user = ports::repository::User::new(username.clone(), password_hash).with_role("admin");
    let user_id = user.id;
    match state
        .dependencies
        .onboarding_repository
        .create_initial_admin(&user)
        .await
    {
        Ok(true) => {}
        Ok(false) => {
            return (StatusCode::CONFLICT, "Setup is already complete").into_response();
        }
        Err(error) if matches!(error, RepositoryError::UsernameTaken) => {
            return (StatusCode::CONFLICT, error.to_string()).into_response();
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to create the workspace administrator"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    let workspace_subject = SubjectId::user(user_id);
    if let Err(error) = state
        .dependencies
        .access_repository
        .set_relation(&workspace_subject, "folder", WORKSPACE_FOLDER, "viewer")
        .await
    {
        tracing::warn!(
            target: "audit",
            event = "access.relation_set_failed",
            actor_id = "system",
            subject_id = %workspace_subject,
            object_type = "folder",
            object_id = WORKSPACE_FOLDER,
            relation = "viewer",
            error = &error as &dyn std::error::Error,
            "Failed to grant the setup administrator workspace access"
        );
    }

    if let Err(error) = crate::seed::create_starter_workspace(
        state.dependencies.document_repository.as_ref(),
        state.dependencies.access_repository.as_ref(),
        user_id,
        &username,
    )
    .await
    {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to seed the starter workspace during setup"
        );
    } else {
        tracing::info!(
            target: "audit",
            event = "workspace.seeded",
            actor_id = %user_id,
            "Seeded starter workspace"
        );
    }

    tracing::info!(
        target: "audit",
        event = "user.created",
        actor_id = "system",
        user_id = %user_id,
        username = %username,
        role = "admin",
        reason = "setup",
        "Created workspace administrator"
    );

    let cookie = match issue_session_cookie(&state, user_id).await {
        Ok(cookie) => cookie,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to open the setup session"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let mut response = (
        StatusCode::CREATED,
        Json(UserSummary {
            id: user_id,
            username,
            role: "admin".to_string(),
        }),
    )
        .into_response();
    response.headers_mut().insert(SET_COOKIE, cookie);
    response
}

#[derive(serde::Deserialize)]
struct CreateInvitationRequest {
    role: String,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    pin_username: bool,
}

#[derive(serde::Serialize)]
struct CreatedInvitation {
    invitation: ports::repository::Invitation,
    code: String,
}

/// A user's id and role, whichever record it comes from.
trait RoleHolder {
    fn id(&self) -> UserId;
    fn role(&self) -> &str;
}

impl RoleHolder for ports::repository::User {
    fn id(&self) -> UserId {
        self.id
    }
    fn role(&self) -> &str {
        &self.role
    }
}

impl RoleHolder for UserSummary {
    fn id(&self) -> UserId {
        self.id
    }
    fn role(&self) -> &str {
        &self.role
    }
}

/// Whether giving `user` the role `next`, or removing the account when
/// `next` is `None`, would leave the workspace without an administrator.
/// A role administers the workspace when its `is_admin` flag says so, not by
/// its name.
async fn would_leave_no_administrator(
    state: &AppState,
    user: &impl RoleHolder,
    next: Option<&str>,
) -> RepositoryResult<bool> {
    let admin_roles: HashSet<String> = state
        .dependencies
        .user_repository
        .list_roles()
        .await?
        .into_iter()
        .filter(|role| role.is_admin)
        .map(|role| role.name)
        .collect();
    if !admin_roles.contains(user.role()) || next.is_some_and(|next| admin_roles.contains(next)) {
        return Ok(false);
    }
    let others = state
        .dependencies
        .user_repository
        .list_users()
        .await?
        .iter()
        .filter(|other| other.id != user.id() && admin_roles.contains(&other.role))
        .count();
    Ok(others == 0)
}

async fn workspace_role_exists(state: &AppState, role: &str) -> RepositoryResult<bool> {
    if role == "admin" || role == "member" {
        return Ok(true);
    }
    Ok(state
        .dependencies
        .user_repository
        .list_roles()
        .await?
        .iter()
        .any(|candidate| candidate.name == role))
}

#[tracing::instrument(name = "http.create_invitation", skip_all)]
async fn create_invitation(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(payload): Json<CreateInvitationRequest>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &user).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
    if let Err(error) = crate::seed::seed_roles(state.dependencies.user_repository.as_ref()).await {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to seed roles before creating an invitation"
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let role = payload.role.trim().to_string();
    match workspace_role_exists(&state, &role).await {
        Ok(true) => {}
        Ok(false) => return (StatusCode::BAD_REQUEST, "Unknown role").into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to validate invitation role"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    let username = payload
        .username
        .map(|username| username.trim().to_string())
        .filter(|username| !username.is_empty());
    if payload.pin_username && username.is_none() {
        return (StatusCode::BAD_REQUEST, "A pinned username is required").into_response();
    }
    if let Some(username) = username.as_deref()
        && !valid_username(username)
    {
        return (StatusCode::BAD_REQUEST, USERNAME_RULE).into_response();
    }

    let code = Alphanumeric.sample_string(&mut rand::rng(), 32);
    let expires_at = chrono::Utc::now() + chrono::Duration::days(INVITATION_LIFETIME_DAYS);
    let invitation = match state
        .dependencies
        .invitation_repository
        .create_invitation(
            InvitationId::new(),
            &hash_invitation_code(&code),
            &role,
            username.as_deref(),
            payload.pin_username,
            user.user_id,
            expires_at,
        )
        .await
    {
        Ok(invitation) => invitation,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to create invitation"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    tracing::info!(
        target: "audit",
        event = "invitation.created",
        actor_id = %user.user_id,
        invitation_id = %invitation.id,
        role = %role,
        username = invitation.username.as_deref().unwrap_or(""),
        username_pinned = invitation.username_pinned,
        expires_at = %invitation.expires_at,
        "Created invitation"
    );
    (
        StatusCode::CREATED,
        Json(CreatedInvitation { invitation, code }),
    )
        .into_response()
}

#[tracing::instrument(name = "http.list_invitations", skip_all)]
async fn list_invitations(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &user).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
    match state
        .dependencies
        .invitation_repository
        .list_invitations()
        .await
    {
        Ok(invitations) => Json(invitations).into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to list invitations"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[tracing::instrument(name = "http.revoke_invitation", skip_all)]
async fn revoke_invitation(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(invitation_id): Path<InvitationId>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &user).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
    match state
        .dependencies
        .invitation_repository
        .revoke_invitation(invitation_id)
        .await
    {
        Ok(true) => {
            tracing::info!(
                target: "audit",
                event = "invitation.revoked",
                actor_id = %user.user_id,
                invitation_id = %invitation_id,
                "Cancelled invitation"
            );
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => (StatusCode::CONFLICT, "Invitation is no longer active").into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to cancel invitation"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[tracing::instrument(name = "http.archive_invitation", skip_all)]
async fn archive_invitation(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(invitation_id): Path<InvitationId>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &user).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
    match state
        .dependencies
        .invitation_repository
        .archive_invitation(invitation_id)
        .await
    {
        Ok(true) => {
            tracing::info!(
                target: "audit",
                event = "invitation.archived",
                actor_id = %user.user_id,
                invitation_id = %invitation_id,
                "Archived invitation"
            );
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to archive invitation"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[tracing::instrument(name = "http.get_invitation", skip_all)]
async fn get_invitation(State(state): State<Arc<AppState>>, Path(code): Path<String>) -> Response {
    let invitation = match state
        .dependencies
        .invitation_repository
        .find_invitation_by_code(&hash_invitation_code(&code))
        .await
    {
        Ok(Some(invitation)) if invitation.is_active(chrono::Utc::now()) => invitation,
        Ok(_) => {
            return (StatusCode::NOT_FOUND, "Invitation is invalid or expired").into_response();
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to load invitation"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    Json(serde_json::json!({
        "role": invitation.role,
        "username": invitation.username,
        "username_pinned": invitation.username_pinned,
        "expires_at": invitation.expires_at,
    }))
    .into_response()
}

#[derive(serde::Deserialize)]
struct AcceptInvitationRequest {
    username: String,
    password: String,
}

#[tracing::instrument(name = "http.accept_invitation", skip_all)]
async fn accept_invitation(
    State(state): State<Arc<AppState>>,
    Path(code): Path<String>,
    Json(payload): Json<AcceptInvitationRequest>,
) -> Response {
    if payload.password.is_empty() {
        return (StatusCode::BAD_REQUEST, "Password must not be empty").into_response();
    }
    let code_hash = hash_invitation_code(&code);
    let invitation = match state
        .dependencies
        .invitation_repository
        .find_invitation_by_code(&code_hash)
        .await
    {
        Ok(Some(invitation)) if invitation.is_active(chrono::Utc::now()) => invitation,
        Ok(_) => {
            return (StatusCode::NOT_FOUND, "Invitation is invalid or expired").into_response();
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to load invitation"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    let username = if invitation.username_pinned {
        invitation.username.clone().unwrap_or_default()
    } else {
        payload.username.trim().to_string()
    };
    if username.is_empty() {
        return (StatusCode::BAD_REQUEST, "Username must not be empty").into_response();
    }
    if !valid_username(&username) {
        return (StatusCode::BAD_REQUEST, USERNAME_RULE).into_response();
    }

    let password_hash = match hash_new_password(payload.password).await {
        Ok(password_hash) => password_hash,
        Err(refusal) => return refusal.into_response(),
    };
    let user =
        ports::repository::User::new(username.clone(), password_hash).with_role(&invitation.role);
    let user_id = user.id;
    // The invitation's `used_by` references the new account, so create the
    // account first. If the link was redeemed concurrently, remove this
    // losing account again and surface the invitation as unavailable.
    match state.dependencies.user_repository.create_user(&user).await {
        Ok(()) => {}
        Err(error) if matches!(error, RepositoryError::UsernameTaken) => {
            return (StatusCode::CONFLICT, error.to_string()).into_response();
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to create invited user"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    match state
        .dependencies
        .invitation_repository
        .consume_invitation(&code_hash, user_id)
        .await
    {
        Ok(Some(_)) => {}
        Ok(None) => {
            if let Err(error) = state
                .dependencies
                .user_repository
                .soft_delete_user(user_id, user_id)
                .await
            {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to roll back duplicate invitation account"
                );
            }
            return (StatusCode::NOT_FOUND, "Invitation is invalid or expired").into_response();
        }
        Err(error) => {
            if let Err(cleanup_error) = state
                .dependencies
                .user_repository
                .soft_delete_user(user_id, user_id)
                .await
            {
                tracing::error!(
                    error = &cleanup_error as &dyn std::error::Error,
                    "Failed to roll back invitation account"
                );
            }
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to consume invitation"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    let workspace_subject = SubjectId::user(user_id);
    if let Err(error) = state
        .dependencies
        .access_repository
        .set_relation(&workspace_subject, "folder", WORKSPACE_FOLDER, "viewer")
        .await
    {
        tracing::warn!(
            target: "audit",
            event = "access.relation_set_failed",
            actor_id = "system",
            subject_id = %workspace_subject,
            object_type = "folder",
            object_id = WORKSPACE_FOLDER,
            relation = "viewer",
            error = &error as &dyn std::error::Error,
            "Failed to grant invited user workspace access"
        );
    } else {
        tracing::info!(
            target: "audit",
            event = "access.relation_set",
            actor_id = "system",
            subject_id = %workspace_subject,
            object_type = "folder",
            object_id = WORKSPACE_FOLDER,
            relation = "viewer",
            reason = "invitation_accepted",
            "Granted invited user workspace access"
        );
    }
    tracing::info!(
        target: "audit",
        event = "user.created",
        actor_id = "invitation",
        user_id = %user_id,
        username = %username,
        role = %invitation.role,
        invitation_id = %invitation.id,
        "Created invited user"
    );
    tracing::info!(
        target: "audit",
        event = "invitation.accepted",
        actor_id = %user_id,
        invitation_id = %invitation.id,
        "Accepted invitation"
    );

    let cookie = match issue_session_cookie(&state, user_id).await {
        Ok(cookie) => cookie,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to open the invitation session"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let mut response = (
        StatusCode::CREATED,
        Json(UserSummary {
            id: user_id,
            username,
            role: invitation.role,
        }),
    )
        .into_response();
    response.headers_mut().insert(SET_COOKIE, cookie);
    response
}

fn hash_invitation_code(code: &str) -> String {
    format!("{:x}", Sha256::digest(code.as_bytes()))
}

fn valid_object_type(object_type: &str) -> bool {
    matches!(object_type, "document" | "folder")
}

/// Folder keys are stable paths of UUID segments. The fixed workspace root is
/// the first segment; descendants append UUID segments.
fn valid_folder_key(key: &str) -> bool {
    let trimmed = key.trim_matches('/');
    !trimmed.is_empty()
        && trimmed
            .split('/')
            .all(|segment| DocumentId::parse(segment).is_ok())
}

fn folder_access(
    principal: &AccessPrincipal,
    relations: &[crate::auth::AccessRelation],
    key: &str,
) -> AccessLevel {
    AccessControl::new(principal.role, relations.to_vec(), []).folder_access(key)
}

/// Folder `editor` is the create permission: it allows adding documents to the
/// folder and is inherited by descendant folder keys.
fn can_create_in_folder(
    principal: &AccessPrincipal,
    relations: &[crate::auth::AccessRelation],
    key: &str,
) -> bool {
    AccessControl::new(principal.role, relations.to_vec(), []).can_create_folder(key)
}

/// Builds the principal's relation snapshot without document metadata. Used
/// for workspace-wide capabilities so checks go through the same `ReBAC` engine
/// as document access.
async fn principal_control(
    state: &AppState,
    principal: &AccessPrincipal,
) -> RepositoryResult<AccessControl> {
    let relations = effective_relations(state, principal).await?;
    Ok(AccessControl::new(principal.role, relations, []))
}

async fn can_manage_workspace(
    state: &AppState,
    principal: &AccessPrincipal,
) -> RepositoryResult<bool> {
    Ok(principal_control(state, principal)
        .await?
        .can_manage_folders())
}

async fn workspace_admin_capability(
    state: &AppState,
    user: &AuthenticatedUser,
) -> Result<bool, Box<Response>> {
    let principal = AccessPrincipal::from_user(user);
    can_manage_workspace(state, &principal)
        .await
        .map_err(|error| {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to evaluate workspace capability"
            );
            Box::new(StatusCode::INTERNAL_SERVER_ERROR.into_response())
        })
}

/// Every role that administers the workspace, as relation subjects.
async fn admin_role_subjects(state: &AppState) -> RepositoryResult<Vec<SubjectId>> {
    let mut subjects = vec![SubjectId::role("admin")];
    for role in state
        .dependencies
        .user_repository
        .list_roles()
        .await?
        .into_iter()
        .filter(|role| role.is_admin && role.name != "admin")
    {
        subjects.push(SubjectId::role(&role.name));
    }
    Ok(subjects)
}

/// Grants every admin role editor access to a newly created system document.
async fn grant_admin_editor(
    state: &AppState,
    object_type: &str,
    object_id: &str,
) -> Result<(), HandlerError> {
    for subject in admin_role_subjects(state).await? {
        state
            .dependencies
            .access_repository
            .set_relation(&subject, object_type, object_id, "editor")
            .await?;
        publish_subject_relations(state, &subject).await?;
    }
    Ok(())
}

/// Admins can manage any grant. Document owners can manage grants on their own
/// documents; folder sharing stays admin-only.
async fn can_manage_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    object_type: &str,
    object_id: &str,
) -> RepositoryResult<bool> {
    if principal.role.is_public() {
        return Ok(false);
    }
    let workspace_admin = can_manage_workspace(state, principal).await?;
    if object_type != "document" {
        return Ok(workspace_admin);
    }
    let relation = state
        .dependencies
        .access_repository
        .get_relation(&principal.subject_id, object_type, object_id)
        .await?;
    Ok(workspace_admin || relation.as_deref() == Some("owner"))
}

/// User-specific grants plus grants addressed to the user's workspace role.
async fn effective_relations_for(
    state: &AppState,
    subject_id: &SubjectId,
    role: Role,
    role_name: &str,
) -> RepositoryResult<Vec<crate::auth::AccessRelation>> {
    let mut relations = state
        .dependencies
        .access_repository
        .list_subject_relations(subject_id)
        .await?;
    if !role.is_public() && !role_name.is_empty() {
        relations.extend(
            state
                .dependencies
                .access_repository
                .list_subject_relations(&SubjectId::role(role_name))
                .await?,
        );
    }
    Ok(relations)
}

async fn effective_relations(
    state: &AppState,
    principal: &AccessPrincipal,
) -> RepositoryResult<Vec<crate::auth::AccessRelation>> {
    effective_relations_for(
        state,
        &principal.subject_id,
        principal.role,
        &principal.role_name,
    )
    .await
}

/// Builds an [`AccessControl`] plus the exact document/ancestor metadata it was
/// evaluated with. WebSocket subscriptions keep that metadata so relation
/// changes can be re-evaluated in memory without new queries.
#[tracing::instrument(
    name = "access.document_context",
    skip_all,
    fields(document_id = %document.id)
)]
async fn document_access_context(
    state: &AppState,
    principal: &AccessPrincipal,
    document: &DocumentSummary,
) -> RepositoryResult<(AccessControl, Vec<DocumentMeta>)> {
    let document_meta = DocumentMeta::from_properties(document.id, &document.properties);
    let relations = effective_relations(state, principal).await?;
    let mut documents = vec![document_meta];
    let mut visited = HashSet::new();
    visited.insert(document.id);
    let mut parent = documents[0].parent.clone();
    let mut depth = 0;
    while let Some(parent_id) = parent.take() {
        // The same bound the access model resolves to, so the server and the
        // offline client agree on where inheritance stops.
        if depth >= crate::auth::MAX_ANCESTORS {
            break;
        }
        let Ok(parent_uuid) = DocumentId::parse(&parent_id) else {
            break;
        };
        if !visited.insert(parent_uuid) {
            break;
        }
        let Some(parent_document) = state
            .dependencies
            .document_repository
            .get_document_summary(parent_uuid)
            .await?
        else {
            break;
        };
        let meta = DocumentMeta::from_properties(parent_document.id, &parent_document.properties);
        parent.clone_from(&meta.parent);
        documents.push(meta);
        depth += 1;
    }
    let control = AccessControl::new(principal.role, relations, documents.clone());
    Ok((control, documents))
}

#[tracing::instrument(name = "access.document_control", skip_all)]
async fn document_access_control(
    state: &AppState,
    principal: &AccessPrincipal,
    document: &DocumentSummary,
) -> RepositoryResult<AccessControl> {
    Ok(document_access_context(state, principal, document).await?.0)
}

#[tracing::instrument(name = "access.document", skip_all)]
async fn document_access(
    state: &AppState,
    principal: &AccessPrincipal,
    document: &DocumentSummary,
) -> RepositoryResult<AccessLevel> {
    let control = document_access_control(state, principal, document).await?;
    let access = control.document_access(&DocumentMeta::from_properties(
        document.id,
        &document.properties,
    ));
    // Soft-deleted pages stay readable for restore/history, but never writable.
    if document.deleted_at.is_some() {
        return Ok(if access.can_read() {
            AccessLevel::Read
        } else {
            AccessLevel::None
        });
    }
    Ok(access)
}

/// Soft-deleted pages stay readable for restore/history, but never writable.
fn effective_access(access: AccessLevel, deleted: bool) -> AccessLevel {
    if deleted && access.can_read() {
        AccessLevel::Read
    } else if deleted {
        AccessLevel::None
    } else {
        access
    }
}

#[tracing::instrument(
    name = "access.document_by_id",
    skip_all,
    fields(document_id = %document_id)
)]
async fn document_access_by_id(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
) -> RepositoryResult<Option<AccessLevel>> {
    let Some(document) = state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await?
    else {
        return Ok(None);
    };
    Ok(Some(document_access(state, principal, &document).await?))
}

#[derive(Serialize)]
struct ActivityPerson {
    id: String,
    username: Option<String>,
}

async fn resolve_activity_person(state: &AppState, id: Option<UserId>) -> Option<ActivityPerson> {
    let id = id?;
    let username = state
        .dependencies
        .user_repository
        .get_user_by_id(id)
        .await
        .ok()
        .flatten()
        .map(|user| user.username);
    Some(ActivityPerson {
        id: id.to_string(),
        username,
    })
}

/// What a client is told when a request fails for a reason that is not
/// theirs. The cause goes to the log, never to the response.
const INTERNAL_ERROR_MESSAGE: &str = "Internal server error";

/// Hashes a password a user chose, or says how to refuse the request.
async fn hash_new_password(password: String) -> Result<String, (StatusCode, String)> {
    password::hash(password).await.map_err(|error| {
        if error.is_caller_error() {
            return (StatusCode::BAD_REQUEST, error.to_string());
        }
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to hash a password"
        );
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            INTERNAL_ERROR_MESSAGE.to_string(),
        )
    })
}

/// Why a controller helper failed.
#[derive(Debug, thiserror::Error)]
enum HandlerError {
    /// Text written for the client: a validation message, a refusal, or a
    /// transport failure of their own connection.
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Repository(#[from] RepositoryError),
}

impl From<String> for HandlerError {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

impl HandlerError {
    /// The one rule for showing a failure to a client: an error the caller
    /// caused is shown as it reads; any other repository error is logged once
    /// and replaced by a generic message.
    fn into_client_message(self) -> String {
        match self {
            Self::Message(message) => message,
            Self::Repository(error) if error.is_caller_error() => error.to_string(),
            Self::Repository(error) => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Repository request failed"
                );
                INTERNAL_ERROR_MESSAGE.to_string()
            }
        }
    }
}

/// [`HandlerError::into_client_message`] for anything that converts to one.
fn client_message(error: impl Into<HandlerError>) -> String {
    error.into().into_client_message()
}

#[derive(Debug)]
enum ServiceError {
    BadRequest(String),
    Forbidden,
    NotFound,
    Backend,
}

impl ServiceError {
    fn message(self) -> String {
        match self {
            Self::BadRequest(message) => message,
            Self::Forbidden => "Forbidden".to_string(),
            Self::NotFound => "Not found".to_string(),
            Self::Backend => "Internal error".to_string(),
        }
    }
}

fn graphql_service_error(error: ServiceError) -> juniper::FieldError {
    juniper::FieldError::new(error.message(), juniper::Value::null())
}

/// A failed dependency of a workspace service. An error the caller caused
/// keeps its text; anything else is logged and reported as a backend failure.
fn service_backend(error: impl Into<HandlerError>) -> ServiceError {
    match error.into() {
        HandlerError::Repository(error) if error.is_caller_error() => {
            ServiceError::BadRequest(error.to_string())
        }
        error => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Workspace service failed"
            );
            ServiceError::Backend
        }
    }
}

/// `service_backend` for writing a document under a caller-chosen id. An id
/// taken since it was checked is someone else's document or a concurrent
/// request: do not say more than "no".
fn document_write_error(error: RepositoryError) -> ServiceError {
    match error {
        RepositoryError::DocumentIdTaken(_) => ServiceError::Forbidden,
        error => service_backend(error),
    }
}

/// Validate that the principal may place a new document at the requested
/// folder, parent, or workspace root. Shared by creation and cloning.
async fn validate_document_placement(
    state: &AppState,
    principal: &AccessPrincipal,
    properties: &Value,
) -> Result<(), ServiceError> {
    validate_document_placement_among(state, principal, properties, &HashMap::new(), false).await
}

/// What a document made earlier in the same request is as a parent for a
/// later one. It is not stored yet, so its access is derived from how it is
/// made.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PendingParent {
    /// The principal will be able to write it, so anything may go under it.
    Writable,
    /// A copy of a document the principal can only read.
    ReadOnlyCopy,
}

/// `validate_document_placement` for a document that is made together with
/// others. `pending` holds the documents made earlier in the same request,
/// which are valid parents although they are not stored yet; `cloning` says
/// whether the document being placed is itself a copy.
async fn validate_document_placement_among(
    state: &AppState,
    principal: &AccessPrincipal,
    properties: &Value,
    pending: &HashMap<DocumentId, PendingParent>,
    cloning: bool,
) -> Result<(), ServiceError> {
    let object = properties
        .as_object()
        .ok_or_else(|| ServiceError::BadRequest("Properties must be an object".to_string()))?;
    if object.keys().any(|key| key.trim().is_empty()) {
        return Err(ServiceError::BadRequest(
            "Property names must not be empty".to_string(),
        ));
    }
    let content_type = properties
        .get("content_type")
        .and_then(Value::as_str)
        .unwrap_or("");
    if matches!(content_type, "workspace-index" | "access-index") {
        if !can_manage_workspace(state, principal)
            .await
            .map_err(service_backend)?
        {
            return Err(ServiceError::Forbidden);
        }
    } else if let Some(folder) = properties.get("folder").and_then(Value::as_str) {
        if !valid_folder_key(folder) {
            return Err(ServiceError::BadRequest("Invalid folder key".to_string()));
        }
        let relations = effective_relations(state, principal)
            .await
            .map_err(service_backend)?;
        if !can_create_in_folder(principal, &relations, folder) {
            return Err(ServiceError::Forbidden);
        }
    } else if let Some(parent) = properties.get("parent").and_then(Value::as_str) {
        // Checklist items and table rows are child documents created under a
        // writable parent page instead of a folder, so write access to the
        // parent is the creation grant for that path.
        let parent_id = DocumentId::parse(parent)
            .map_err(|_| ServiceError::BadRequest("Invalid parent".to_string()))?;
        if let Some(parent) = pending.get(&parent_id) {
            return match parent {
                PendingParent::Writable => Ok(()),
                // A page is copied together with the documents that are part
                // of it, also by someone who can only read it (DR-0016):
                // each copy mirrors its own source's grants, so placing one
                // copy under another gives the principal nothing they did
                // not have. A new document under the copy would be theirs,
                // inside a page they cannot write, so that stays refused.
                PendingParent::ReadOnlyCopy if cloning => Ok(()),
                PendingParent::ReadOnlyCopy => Err(ServiceError::Forbidden),
            };
        }
        match document_access_by_id(state, principal, parent_id).await {
            Ok(Some(access)) if access.can_write() => {}
            Ok(Some(access)) if access.can_read() => return Err(ServiceError::Forbidden),
            Ok(Some(_) | None) => return Err(ServiceError::NotFound),
            Err(error) => return Err(service_backend(error)),
        }
    } else if !can_manage_workspace(state, principal)
        .await
        .map_err(service_backend)?
    {
        return Err(ServiceError::Forbidden);
    }
    Ok(())
}

#[tracing::instrument(name = "workspace.create_document", skip_all)]
#[cfg(test)]
async fn create_document_service(
    state: &AppState,
    principal: &AccessPrincipal,
    properties: Value,
) -> Result<DocumentSummary, ServiceError> {
    create_document_with_id_service(state, principal, properties, None).await
}

/// A client-chosen document id must be a `UUIDv7`, like the ids the server
/// allocates: listings page by id order, which is creation order for v7.
fn validate_requested_document_id(id: DocumentId) -> Result<(), ServiceError> {
    if id.as_uuid().get_version_num() == 7 {
        Ok(())
    } else {
        Err(ServiceError::BadRequest(
            "Document id must be a version 7 UUID".to_string(),
        ))
    }
}

/// Create a document, optionally under an id the client chose while it was
/// offline (DR-0022). Replaying the same creation is idempotent: when the id
/// already names a document this caller owns, that document is returned.
#[tracing::instrument(name = "workspace.create_document_with_id", skip_all)]
async fn create_document_with_id_service(
    state: &AppState,
    principal: &AccessPrincipal,
    properties: Value,
    requested_id: Option<DocumentId>,
) -> Result<DocumentSummary, ServiceError> {
    // Every document records an owner, so creation requires a real user.
    if principal.subject_id.user_id().is_none() {
        return Err(ServiceError::Forbidden);
    }
    if let Some(id) = requested_id {
        validate_requested_document_id(id)?;
        let existing = state
            .dependencies
            .document_repository
            .get_document_summary(id)
            .await
            .map_err(service_backend)?;
        if let Some(existing) = existing {
            let owned = state
                .dependencies
                .access_repository
                .list_object_relations("document", &id.to_string())
                .await
                .map_err(service_backend)?
                .into_iter()
                .any(|relation| {
                    relation.subject_id == principal.subject_id && relation.relation == "owner"
                });
            // Someone else's document: do not say more than "no".
            return if owned {
                Ok(existing)
            } else {
                Err(ServiceError::Forbidden)
            };
        }
    }
    validate_document_placement(state, principal, &properties).await?;
    let content_type = properties
        .get("content_type")
        .and_then(Value::as_str)
        .unwrap_or("");
    let document = state
        .dependencies
        .document_repository
        .create_document_with_id(requested_id.unwrap_or_default(), &properties)
        .await
        .map_err(document_write_error)?;
    // Record ownership for authenticated creators. Ownership is a relation
    // grant: it always allows access and lets authors manage sharing.
    if principal.subject_id.user_id().is_some() {
        state
            .dependencies
            .access_repository
            .set_relation(
                &principal.subject_id,
                "document",
                &document.id.to_string(),
                "owner",
            )
            .await
            .map_err(service_backend)?;
        publish_subject_relations(state, &principal.subject_id)
            .await
            .map_err(service_backend)?;
    }
    if content_type == "workspace-index" {
        grant_admin_editor(state, "document", &document.id.to_string())
            .await
            .map_err(service_backend)?;
    }
    let folder = properties
        .get("folder")
        .and_then(Value::as_str)
        .unwrap_or("");
    let parent = properties
        .get("parent")
        .and_then(Value::as_str)
        .unwrap_or("");
    tracing::info!(
        target: "audit",
        event = "document.created",
        actor_id = %principal.subject_id,
        document_id = %document.id,
        content_type = %content_type,
        folder = %folder,
        parent = %parent,
        "Created document"
    );
    Ok(document)
}

/// Copy a document's state for the caller while keeping the source author as
/// the clone's creator and mirroring the source's direct access grants. The
/// cloning user does not become an owner, so a readable document cannot be
/// used to mint an owned copy.
#[tracing::instrument(name = "workspace.clone_document", skip_all)]
#[cfg(test)]
async fn clone_document_service(
    state: &AppState,
    principal: &AccessPrincipal,
    source_id: DocumentId,
    properties: Value,
) -> Result<DocumentSummary, ServiceError> {
    clone_document_with_id_service(state, principal, source_id, properties, None).await
}

/// `clone_document_service`, optionally under an id the client chose while it
/// was offline (DR-0022). A replay returns the clone made the first time, as
/// long as the caller can read it.
#[tracing::instrument(name = "workspace.clone_document_with_id", skip_all)]
async fn clone_document_with_id_service(
    state: &AppState,
    principal: &AccessPrincipal,
    source_id: DocumentId,
    properties: Value,
    requested_id: Option<DocumentId>,
) -> Result<DocumentSummary, ServiceError> {
    if principal.subject_id.user_id().is_none() {
        return Err(ServiceError::Forbidden);
    }
    if let Some(id) = requested_id {
        validate_requested_document_id(id)?;
        let existing = state
            .dependencies
            .document_repository
            .get_document_summary(id)
            .await
            .map_err(service_backend)?;
        if let Some(existing) = existing {
            let access = document_access(state, principal, &existing)
                .await
                .map_err(service_backend)?;
            return if access.can_read() {
                Ok(existing)
            } else {
                Err(ServiceError::Forbidden)
            };
        }
    }
    validate_document_placement(state, principal, &properties).await?;
    let source = state
        .dependencies
        .document_repository
        .get_document_summary(source_id)
        .await
        .map_err(service_backend)?
        .ok_or(ServiceError::NotFound)?;
    let access = document_access(state, principal, &source)
        .await
        .map_err(service_backend)?;
    if !access.can_read() {
        return Err(ServiceError::NotFound);
    }
    let clone = state
        .dependencies
        .document_repository
        .clone_document_with_id(source_id, requested_id.unwrap_or_default(), &properties)
        .await
        .map_err(document_write_error)?
        .ok_or(ServiceError::NotFound)?;
    // Mirror direct grants so the clone is accessible to exactly the people
    // who could already access the source. Folder-derived grants still apply
    // to the clone from its placement, as for any new document.
    let relations = state
        .dependencies
        .access_repository
        .list_object_relations("document", &source_id.to_string())
        .await
        .map_err(service_backend)?;
    for relation in relations {
        state
            .dependencies
            .access_repository
            .set_relation(
                &relation.subject_id,
                "document",
                &clone.id.to_string(),
                &relation.relation,
            )
            .await
            .map_err(service_backend)?;
        publish_subject_relations(state, &relation.subject_id)
            .await
            .map_err(service_backend)?;
    }
    tracing::info!(
        target: "audit",
        event = "document.cloned",
        actor_id = %principal.subject_id,
        source_id = %source_id,
        document_id = %clone.id,
        "Cloned document"
    );
    Ok(clone)
}

/// One operation of `applyDocumentBatch`, with its arguments parsed.
struct DocumentBatchOperation {
    id: DocumentId,
    /// `Some` clones that document; `None` creates an empty one.
    source_id: Option<DocumentId>,
    properties: Value,
    update: Option<Vec<u8>>,
}

fn validate_document_batch_size(operations: usize) -> Result<(), ServiceError> {
    if operations > MAX_DOCUMENT_BATCH_OPERATIONS {
        return Err(ServiceError::BadRequest(format!(
            "A document batch is limited to {MAX_DOCUMENT_BATCH_OPERATIONS} operations"
        )));
    }
    Ok(())
}

async fn is_document_owner(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
) -> RepositoryResult<bool> {
    Ok(state
        .dependencies
        .access_repository
        .get_relation(&principal.subject_id, "document", &document_id.to_string())
        .await?
        .as_deref()
        == Some("owner"))
}

/// A batch whose first document exists was applied before, because batches
/// are stored whole. Answer the replay with the stored documents, provided
/// the caller is who a first application would have made them for.
async fn replayed_document_batch(
    state: &AppState,
    principal: &AccessPrincipal,
    operations: &[DocumentBatchOperation],
) -> Result<Vec<DocumentSummary>, ServiceError> {
    let mut documents = Vec::with_capacity(operations.len());
    for operation in operations {
        let document = state
            .dependencies
            .document_repository
            .get_document_summary(operation.id)
            .await
            .map_err(service_backend)?
            .ok_or(ServiceError::Forbidden)?;
        let allowed = if operation.source_id.is_some() {
            document_access(state, principal, &document)
                .await
                .map_err(service_backend)?
                .can_read()
        } else {
            is_document_owner(state, principal, operation.id)
                .await
                .map_err(service_backend)?
        };
        if !allowed {
            return Err(ServiceError::Forbidden);
        }
        documents.push(document);
    }
    Ok(documents)
}

/// Create and clone several documents as one unit (DR-0022): every document,
/// its content, and its access relations are stored, or none are. Operations
/// apply in order, and a later one may name an earlier one as its parent or
/// clone source. Each operation has the effect of `createDocument` or
/// `cloneDocument`, optionally followed by one content update from the caller,
/// with one addition: a clone may be placed under an earlier clone the caller
/// cannot write, so a read-only page can be copied with its parts.
#[tracing::instrument(
    name = "workspace.apply_document_batch",
    skip_all,
    fields(operations = operations.len())
)]
async fn apply_document_batch_service(
    state: &AppState,
    principal: &AccessPrincipal,
    operations: Vec<DocumentBatchOperation>,
) -> Result<Vec<DocumentSummary>, ServiceError> {
    // Every document records an owner, so creation requires a real user.
    let Some(actor_id) = principal.subject_id.user_id() else {
        return Err(ServiceError::Forbidden);
    };
    validate_document_batch_size(operations.len())?;
    let Some(first) = operations.first() else {
        return Ok(Vec::new());
    };
    let mut ids = HashSet::new();
    for operation in &operations {
        validate_requested_document_id(operation.id)?;
        if !ids.insert(operation.id) {
            return Err(ServiceError::BadRequest(
                "Document ids must be unique within a batch".to_string(),
            ));
        }
    }
    if state
        .dependencies
        .document_repository
        .get_document_summary(first.id)
        .await
        .map_err(service_backend)?
        .is_some()
    {
        return replayed_document_batch(state, principal, &operations).await;
    }

    // Authorize the whole batch before anything is written. For each earlier
    // operation, keep what it is as a parent and which direct relations it
    // will carry, so later operations can use it as a parent or as a clone
    // source.
    let mut pending = HashMap::new();
    let mut relations: HashMap<DocumentId, Vec<(SubjectId, String)>> = HashMap::new();
    let mut admin_subjects = None;
    let mut entries = Vec::with_capacity(operations.len());
    for operation in operations {
        validate_document_placement_among(
            state,
            principal,
            &operation.properties,
            &pending,
            operation.source_id.is_some(),
        )
        .await?;
        let (parent, direct) = match operation.source_id {
            None => {
                // The caller owns what they create.
                let mut direct = vec![(principal.subject_id.clone(), "owner".to_string())];
                if operation
                    .properties
                    .get("content_type")
                    .and_then(Value::as_str)
                    == Some("workspace-index")
                {
                    if admin_subjects.is_none() {
                        admin_subjects =
                            Some(admin_role_subjects(state).await.map_err(service_backend)?);
                    }
                    for subject in admin_subjects.iter().flatten() {
                        direct.push((subject.clone(), "editor".to_string()));
                    }
                }
                (PendingParent::Writable, direct)
            }
            // A clone mirrors its source's direct grants, so it is writable
            // exactly when the source is.
            Some(source_id) => {
                if let (Some(parent), Some(direct)) =
                    (pending.get(&source_id), relations.get(&source_id))
                {
                    (*parent, direct.clone())
                } else {
                    let source = state
                        .dependencies
                        .document_repository
                        .get_document_summary(source_id)
                        .await
                        .map_err(service_backend)?
                        .ok_or(ServiceError::NotFound)?;
                    let access = document_access(state, principal, &source)
                        .await
                        .map_err(service_backend)?;
                    if !access.can_read() {
                        return Err(ServiceError::NotFound);
                    }
                    let direct = state
                        .dependencies
                        .access_repository
                        .list_object_relations("document", &source_id.to_string())
                        .await
                        .map_err(service_backend)?
                        .into_iter()
                        .map(|relation| (relation.subject_id, relation.relation))
                        .collect();
                    let parent = if access.can_write() {
                        PendingParent::Writable
                    } else {
                        PendingParent::ReadOnlyCopy
                    };
                    (parent, direct)
                }
            }
        };
        pending.insert(operation.id, parent);
        relations.insert(operation.id, direct.clone());
        entries.push(ports::repository::DocumentBatchEntry {
            id: operation.id,
            source: operation.source_id,
            properties: operation.properties,
            // Applied whether or not the caller can write the copy: a copy
            // refers to the copies of its parts only once its references are
            // rewritten. Placing the document already took create access,
            // the update is recorded as the caller's edit, and ownership and
            // grants still come from the source.
            update: operation.update,
            relations: direct,
        });
    }

    let documents = state
        .dependencies
        .document_batch_writer
        .apply_document_batch(actor_id, &entries)
        .await
        .map_err(|error| match error {
            ports::repository::DocumentBatchError::InvalidUpdate { index, message } => {
                ServiceError::BadRequest(format!("Invalid update for operation {index}: {message}"))
            }
            // Someone else's document, or a concurrent request that took the
            // id first: do not say more than "no".
            ports::repository::DocumentBatchError::IdTaken(_) => ServiceError::Forbidden,
            ports::repository::DocumentBatchError::SourceMissing(_) => ServiceError::NotFound,
            ports::repository::DocumentBatchError::Storage(error) => service_backend(error),
        })?;

    // The batch is committed. A failed notification must not report it as
    // failed: the caller would retry something that is already stored.
    let mut notified = HashSet::new();
    for (subject_id, _) in entries.iter().flat_map(|entry| &entry.relations) {
        if notified.insert(subject_id.clone())
            && let Err(error) = publish_subject_relations(state, subject_id).await
        {
            tracing::error!(error = &error as &dyn std::error::Error, subject_id = %subject_id, "Failed to publish batch relations");
        }
    }
    let batch_size = entries.len();
    for (entry, document) in entries.iter().zip(&documents) {
        match entry.source {
            None => {
                let property = |key: &str| {
                    document
                        .properties
                        .get(key)
                        .and_then(Value::as_str)
                        .unwrap_or("")
                };
                tracing::info!(
                    target: "audit",
                    event = "document.created",
                    actor_id = %principal.subject_id,
                    document_id = %document.id,
                    content_type = %property("content_type"),
                    folder = %property("folder"),
                    parent = %property("parent"),
                    batch_size,
                    "Created document"
                );
            }
            Some(source_id) => tracing::info!(
                target: "audit",
                event = "document.cloned",
                actor_id = %principal.subject_id,
                source_id = %source_id,
                document_id = %document.id,
                batch_size,
                "Cloned document"
            ),
        }
    }
    Ok(documents)
}

#[tracing::instrument(
    name = "workspace.update_document",
    skip_all,
    fields(document_id = %document_id)
)]
async fn update_document_properties_service(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
    properties: Value,
) -> Result<DocumentSummary, ServiceError> {
    let object = properties
        .as_object()
        .ok_or_else(|| ServiceError::BadRequest("Properties must be an object".to_string()))?;
    if object.is_empty() {
        return Err(ServiceError::BadRequest(
            "At least one property is required".to_string(),
        ));
    }
    if object.keys().any(|key| key.trim().is_empty()) {
        return Err(ServiceError::BadRequest(
            "Property names must not be empty".to_string(),
        ));
    }
    match document_access_by_id(state, principal, document_id).await {
        Ok(Some(access)) if access.can_write() => {}
        Ok(Some(access)) if access.can_read() => return Err(ServiceError::Forbidden),
        Ok(Some(_) | None) => return Err(ServiceError::NotFound),
        Err(error) => return Err(service_backend(error)),
    }
    if let Some(folder) = properties.get("folder").and_then(Value::as_str) {
        if !valid_folder_key(folder) {
            return Err(ServiceError::BadRequest("Invalid folder key".to_string()));
        }
        let relations = effective_relations(state, principal)
            .await
            .map_err(service_backend)?;
        if !folder_access(principal, &relations, folder).can_write() {
            return Err(ServiceError::Forbidden);
        }
    }
    validate_structural_update(state, principal, document_id, object).await?;
    let changed_fields = object.keys().cloned().collect::<Vec<_>>().join(",");
    let document = state
        .dependencies
        .document_repository
        .update_document_properties(document_id, &properties)
        .await
        .map_err(service_backend)?
        .ok_or(ServiceError::NotFound)?;
    tracing::info!(
        target: "audit",
        event = "document.updated",
        actor_id = %principal.subject_id,
        document_id = %document_id,
        changed_fields = %changed_fields,
        "Updated document properties"
    );
    publish_document_access_change(state, document_id);
    Ok(document)
}

/// Content types whose documents every member reads, or that hold workspace
/// structure. Only an administrator makes one or turns one into something
/// else.
fn is_system_content_type(content_type: &str) -> bool {
    matches!(content_type, "workspace-index" | "access-index")
}

/// Access is derived from a document's content type, folder, and parent, so
/// writing a document is not enough to change them: an update must not move
/// the document to a placement the principal could not have created it at.
/// The `folder` itself is checked by the caller.
async fn validate_structural_update(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
    patch: &serde_json::Map<String, Value>,
) -> Result<(), ServiceError> {
    if !crate::crdt::STRUCTURAL_PROPERTY_KEYS
        .iter()
        .any(|key| patch.contains_key(*key))
    {
        return Ok(());
    }
    let current = state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await
        .map_err(service_backend)?
        .ok_or(ServiceError::NotFound)?;
    let text = |properties: &Value, key: &str| {
        properties
            .get(key)
            .and_then(Value::as_str)
            .map(ToString::to_string)
    };
    // A patch value replaces the stored one, and `null` removes it.
    let next = |key: &str| match patch.get(key) {
        Some(value) => value.as_str().map(ToString::to_string),
        None => text(&current.properties, key),
    };
    let mut needs_admin = false;

    if patch.contains_key("content_type") {
        let before = text(&current.properties, "content_type").unwrap_or_default();
        let after = next("content_type").unwrap_or_default();
        needs_admin |=
            before != after && (is_system_content_type(&before) || is_system_content_type(&after));
    }

    if let Some(parent) = patch.get("parent").filter(|parent| !parent.is_null()) {
        let parent_id = parent
            .as_str()
            .and_then(|parent| DocumentId::parse(parent).ok())
            .filter(|parent_id| *parent_id != document_id)
            .ok_or_else(|| ServiceError::BadRequest("Invalid parent".to_string()))?;
        // A document inherits from its parent, so only someone who may
        // write the parent may put a document under it.
        match document_access_by_id(state, principal, parent_id).await {
            Ok(Some(access)) if access.can_write() => {}
            Ok(Some(access)) if access.can_read() => return Err(ServiceError::Forbidden),
            Ok(Some(_) | None) => return Err(ServiceError::NotFound),
            Err(error) => return Err(service_backend(error)),
        }
    }

    // Losing both placements makes a root document, which only an
    // administrator creates.
    let placed =
        |folder: Option<String>, parent: Option<String>| folder.is_some() || parent.is_some();
    let was_placed = placed(
        text(&current.properties, "folder"),
        text(&current.properties, "parent"),
    );
    needs_admin |= was_placed && !placed(next("folder"), next("parent"));

    if needs_admin
        && !can_manage_workspace(state, principal)
            .await
            .map_err(service_backend)?
    {
        return Err(ServiceError::Forbidden);
    }
    Ok(())
}

#[tracing::instrument(
    name = "workspace.delete_document",
    skip_all,
    fields(document_id = %document_id)
)]
async fn delete_document_service(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
) -> Result<bool, ServiceError> {
    match document_access_by_id(state, principal, document_id).await {
        Ok(Some(access)) if access.can_write() => {}
        Ok(Some(access)) if access.can_read() => return Err(ServiceError::Forbidden),
        Ok(Some(_) | None) => return Err(ServiceError::NotFound),
        Err(error) => return Err(service_backend(error)),
    }
    let descendants = state
        .dependencies
        .document_repository
        .list_descendant_ids(document_id)
        .await
        .map_err(service_backend)?;
    let deleted = state
        .dependencies
        .document_repository
        .delete_document(
            document_id,
            principal
                .subject_id
                .user_id()
                .ok_or(ServiceError::Forbidden)?,
        )
        .await
        .map_err(service_backend)?;
    if deleted {
        for affected in std::iter::once(document_id).chain(descendants) {
            publish_document_access_change(state, affected);
        }
        tracing::info!(
            target: "audit",
            event = "document.deleted",
            actor_id = %principal.subject_id,
            document_id = %document_id,
            "Deleted document"
        );
        Ok(true)
    } else {
        Err(ServiceError::NotFound)
    }
}

#[tracing::instrument(
    name = "workspace.restore_document",
    skip_all,
    fields(document_id = %document_id)
)]
async fn restore_document_service(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
) -> Result<DocumentSummary, ServiceError> {
    let document = state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await
        .map_err(service_backend)?
        .ok_or(ServiceError::NotFound)?;
    let control = document_access_control(state, principal, &document)
        .await
        .map_err(service_backend)?;
    let access = control.document_access(&DocumentMeta::from_properties(
        document.id,
        &document.properties,
    ));
    if !access.can_write() {
        return Err(if access.can_read() {
            ServiceError::Forbidden
        } else {
            ServiceError::NotFound
        });
    }
    let descendants = state
        .dependencies
        .document_repository
        .list_descendant_ids(document_id)
        .await
        .map_err(service_backend)?;
    let restored = state
        .dependencies
        .document_repository
        .restore_document(document_id)
        .await
        .map_err(service_backend)?
        .ok_or(ServiceError::NotFound)?;
    tracing::info!(
        target: "audit",
        event = "document.restored",
        actor_id = %principal.subject_id,
        document_id = %document_id,
        "Restored document"
    );
    for affected in std::iter::once(document_id).chain(descendants) {
        publish_document_access_change(state, affected);
    }
    Ok(restored)
}

/// Filters documents the principal is allowed to read using the same relation
/// grants as every other access check.
#[tracing::instrument(name = "access.filter_documents", skip_all)]
async fn filter_readable_documents(
    state: &AppState,
    principal: &AccessPrincipal,
    mut documents: Vec<DocumentSummary>,
) -> RepositoryResult<Vec<DocumentSummary>> {
    let relations = effective_relations(state, principal).await?;
    let control = AccessControl::new(
        principal.role,
        relations,
        documents
            .iter()
            .map(|document| DocumentMeta::from_properties(document.id, &document.properties)),
    );
    documents.retain(|document| {
        control.can_read_document(&DocumentMeta::from_properties(
            document.id,
            &document.properties,
        ))
    });
    Ok(documents)
}

fn api_document_summary(document: DocumentSummary) -> ApiDocumentSummary {
    ApiDocumentSummary {
        id: document.id,
        created_at: document.created_at.to_rfc3339(),
        updated_at: document.updated_at.to_rfc3339(),
        deleted_at: document.deleted_at.map(|value| value.to_rfc3339()),
        deleted_by: document.deleted_by,
        properties: document.properties,
    }
}

fn api_relation(relation: crate::auth::AccessRelation) -> ApiAccessRelation {
    ApiAccessRelation {
        subject_id: relation.subject_id,
        object_type: relation.object_type,
        object_id: relation.object_id,
        relation: relation.relation,
    }
}

fn workspace_backend_error(error: impl Into<HandlerError>) -> WorkspaceError {
    WorkspaceError::Backend {
        message: client_message(error),
    }
}

fn workspace_invalid(message: &str) -> WorkspaceError {
    WorkspaceError::Invalid {
        message: message.to_string(),
    }
}

/// How many batches one listing request may scan for readable rows.
const MAX_PAGE_SCANS: usize = 16;

/// Builds one page of the rows a principal may read, and the cursor after
/// it.
///
/// Access is decided after a batch is fetched, not in the query, so a batch
/// can hold few readable rows, or none. The caller keeps fetching the batch
/// after [`PageScan::before`] and handing it to [`PageScan::absorb`] until
/// that says the scan is over: the page is full or the listing ended. A short
/// page therefore never means there is nothing left unless the cursor is
/// `None`. A scan that reaches `MAX_PAGE_SCANS` ends with what it found and a
/// cursor to resume from, so one request cannot walk a whole table of rows
/// the principal cannot read.
struct PageScan<T, C> {
    limit: usize,
    batch: u32,
    page: Vec<T>,
    before: Option<C>,
    next: Option<C>,
    scans: usize,
}

impl<T, C: Clone> PageScan<T, C> {
    fn new(limit: u32, before: Option<C>) -> Self {
        Self {
            limit: usize::try_from(limit).unwrap_or(usize::MAX),
            batch: limit.saturating_mul(4).saturating_add(1),
            page: Vec::new(),
            before,
            next: None,
            scans: 0,
        }
    }

    /// How many rows to fetch per batch.
    fn batch(&self) -> i64 {
        i64::from(self.batch)
    }

    /// The cursor the next batch starts after.
    fn before(&self) -> Option<C> {
        self.before.clone()
    }

    /// Takes one batch: how many rows were fetched, the cursor of the last
    /// of them, and those the principal may read, in order. Returns whether
    /// the scan is over.
    fn absorb(
        &mut self,
        fetched: usize,
        scanned_to: Option<C>,
        readable: Vec<T>,
        cursor: impl Fn(&T) -> C,
    ) -> bool {
        self.scans += 1;
        let Some(scanned_to) = scanned_to else {
            return true;
        };
        for row in readable {
            if self.page.len() == self.limit {
                // A readable row follows the page: resume after its last.
                self.next = self.page.last().map(&cursor);
                return true;
            }
            self.page.push(row);
        }
        if u32::try_from(fetched).is_ok_and(|fetched| fetched < self.batch) {
            return true;
        }
        self.before = Some(scanned_to);
        if self.scans >= MAX_PAGE_SCANS {
            self.next.clone_from(&self.before);
            return true;
        }
        false
    }

    fn finish(self) -> (Vec<T>, Option<C>) {
        (self.page, self.next)
    }
}

/// Postgres-backed implementation of the shared workspace contract. This is
/// the server half of the same operation set the browser executes locally.
struct ServerWorkspaceBackend<'a> {
    state: &'a AppState,
    principal: &'a AccessPrincipal,
}

#[async_trait::async_trait]
impl WorkspaceBackend for ServerWorkspaceBackend<'_> {
    async fn documents(
        &self,
        query: DocumentsQuery,
    ) -> Result<ApiPage<ApiDocumentSummary>, WorkspaceError> {
        let before = query
            .before
            .as_deref()
            .map(DocumentId::parse)
            .transpose()
            .map_err(|_| workspace_invalid("Invalid document cursor"))?;
        let mut scan = PageScan::new(page_size(query.limit), before);
        loop {
            let rows = self
                .state
                .dependencies
                .document_repository
                .list_documents(scan.before(), scan.batch(), &query.filter.0, query.trashed)
                .await
                .map_err(workspace_backend_error)?;
            let fetched = rows.len();
            let scanned_to = rows.last().map(|document| document.id);
            let readable = filter_readable_documents(self.state, self.principal, rows)
                .await
                .map_err(workspace_backend_error)?;
            if scan.absorb(fetched, scanned_to, readable, |document| document.id) {
                break;
            }
        }
        let (documents, next) = scan.finish();
        Ok(ApiPage {
            items: documents.into_iter().map(api_document_summary).collect(),
            next_cursor: next.map(|id| id.to_string()),
        })
    }

    async fn document(&self, id: DocumentId) -> Result<Option<ApiDocumentSummary>, WorkspaceError> {
        match document_access_by_id(self.state, self.principal, id)
            .await
            .map_err(workspace_backend_error)?
        {
            Some(access) if access.can_read() => {
                let document = self
                    .state
                    .dependencies
                    .document_repository
                    .get_document_summary(id)
                    .await
                    .map_err(workspace_backend_error)?;
                Ok(document.map(api_document_summary))
            }
            _ => Ok(None),
        }
    }

    async fn relations(&self) -> Result<Vec<ApiAccessRelation>, WorkspaceError> {
        let relations = effective_relations(self.state, self.principal)
            .await
            .map_err(workspace_backend_error)?;
        Ok(relations.into_iter().map(api_relation).collect())
    }

    async fn object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> Result<Vec<ApiAccessRelation>, WorkspaceError> {
        if !valid_object_type(object_type) {
            return Err(workspace_invalid("Invalid object type"));
        }
        if !can_manage_relations(self.state, self.principal, object_type, object_id)
            .await
            .map_err(workspace_backend_error)?
        {
            return Err(WorkspaceError::Unauthorized);
        }
        let relations = self
            .state
            .dependencies
            .access_repository
            .list_object_relations(object_type, object_id)
            .await
            .map_err(workspace_backend_error)?;
        Ok(relations.into_iter().map(api_relation).collect())
    }

    async fn folder_relations(
        &self,
        keys: &[String],
    ) -> Result<Vec<ApiAccessRelation>, WorkspaceError> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        if keys.iter().any(|key| !valid_folder_key(key)) {
            return Err(workspace_invalid("Invalid folder key"));
        }
        // Folder sharing is admin-only, so one capability check covers the
        // whole ancestor chain.
        if !can_manage_workspace(self.state, self.principal)
            .await
            .map_err(workspace_backend_error)?
        {
            return Err(WorkspaceError::Unauthorized);
        }
        let relations = self
            .state
            .dependencies
            .access_repository
            .list_object_relations_for("folder", keys)
            .await
            .map_err(workspace_backend_error)?;
        Ok(relations.into_iter().map(api_relation).collect())
    }

    async fn user_activity(
        &self,
        query: UserPageQuery,
    ) -> Result<ApiPage<ApiUserActivityEntry>, WorkspaceError> {
        let before = query
            .before
            .as_deref()
            .map(str::parse::<i64>)
            .transpose()
            .map_err(|_| workspace_invalid("Invalid activity cursor"))?;
        let mut scan = PageScan::new(page_size(query.limit), before);
        loop {
            let mut rows = self
                .state
                .dependencies
                .document_repository
                .list_user_activity(query.user_id, scan.before(), scan.batch())
                .await
                .map_err(workspace_backend_error)?;
            let fetched = rows.len();
            let scanned_to = rows.last().map(|entry| entry.last_event_id);
            let documents = rows.iter().map(|entry| entry.document.clone()).collect();
            let readable = filter_readable_documents(self.state, self.principal, documents)
                .await
                .map_err(workspace_backend_error)?
                .into_iter()
                .map(|document| document.id)
                .collect::<HashSet<_>>();
            rows.retain(|entry| readable.contains(&entry.document.id));
            if scan.absorb(fetched, scanned_to, rows, |entry| entry.last_event_id) {
                break;
            }
        }
        let (activity, next) = scan.finish();
        Ok(ApiPage {
            items: activity
                .into_iter()
                .map(|entry| ApiUserActivityEntry {
                    document: api_document_summary(entry.document),
                    last_activity_at: entry.last_activity_at.to_rfc3339(),
                    activity_count: entry.activity_count,
                })
                .collect(),
            next_cursor: next.map(|event_id| event_id.to_string()),
        })
    }

    async fn user_documents(
        &self,
        query: UserPageQuery,
    ) -> Result<ApiPage<ApiDocumentSummary>, WorkspaceError> {
        let before = parse_created_document_cursor(query.before.as_deref())
            .map_err(|()| workspace_invalid("Invalid document cursor"))?;
        let mut scan = PageScan::new(page_size(query.limit), before);
        loop {
            let rows = self
                .state
                .dependencies
                .document_repository
                .list_documents_created_by(query.user_id, scan.before(), scan.batch())
                .await
                .map_err(workspace_backend_error)?;
            let fetched = rows.len();
            let position = |document: &DocumentSummary| (document.created_at, document.id);
            let scanned_to = rows.last().map(position);
            let readable = filter_readable_documents(self.state, self.principal, rows)
                .await
                .map_err(workspace_backend_error)?;
            if scan.absorb(fetched, scanned_to, readable, position) {
                break;
            }
        }
        let (documents, next) = scan.finish();
        Ok(ApiPage {
            items: documents.into_iter().map(api_document_summary).collect(),
            next_cursor: next.map(|(created_at, id)| format!("{}|{id}", created_at.to_rfc3339())),
        })
    }

    async fn set_relation(&self, input: SetRelationInput) -> Result<(), WorkspaceError> {
        if !valid_object_type(&input.object_type) {
            return Err(workspace_invalid("Invalid object type"));
        }
        if input.object_id.as_str().trim().is_empty() {
            return Err(workspace_invalid("Invalid object id"));
        }
        if input.object_type == "folder" && !valid_folder_key(input.object_id.as_str()) {
            return Err(workspace_invalid("Invalid folder key"));
        }
        if !matches!(input.relation.as_str(), "viewer" | "editor" | "owner") {
            return Err(workspace_invalid("Invalid relation"));
        }
        if input.subject_id.is_public() && input.relation != "viewer" {
            return Err(workspace_invalid("Public link access is read-only"));
        }
        if !can_manage_relations(
            self.state,
            self.principal,
            &input.object_type,
            input.object_id.as_str(),
        )
        .await
        .map_err(workspace_backend_error)?
        {
            return Err(WorkspaceError::Unauthorized);
        }
        // Never create a relation for a document that does not exist. Purged
        // documents cannot be shared again, and malformed ids would otherwise
        // leave an unreachable grant behind forever.
        if input.object_type == "document" {
            let document_id = DocumentId::parse(input.object_id.as_str())
                .map_err(|_| workspace_invalid("Invalid document id"))?;
            if self
                .state
                .dependencies
                .document_repository
                .get_document_summary(document_id)
                .await
                .map_err(workspace_backend_error)?
                .is_none()
            {
                return Err(workspace_invalid("Document not found"));
            }
        }
        if input.relation == "owner" {
            if input.object_type != "document" {
                return Err(workspace_invalid("Only documents have owners"));
            }
            let Some(owner_id) = input.subject_id.user_id() else {
                return Err(workspace_invalid("A document owner must be a user"));
            };
            if self
                .state
                .dependencies
                .user_repository
                .get_user_by_id(owner_id)
                .await
                .map_err(workspace_backend_error)?
                .is_none()
            {
                return Err(workspace_invalid(
                    "A document owner must be an existing user",
                ));
            }
            let previous_owners = self
                .state
                .dependencies
                .access_repository
                .list_object_relations(&input.object_type, input.object_id.as_str())
                .await
                .map_err(workspace_backend_error)?
                .into_iter()
                .filter(|relation| relation.relation == "owner")
                .map(|relation| relation.subject_id)
                .collect::<Vec<_>>();
            self.state
                .dependencies
                .access_repository
                .transfer_owner(
                    &input.object_type,
                    input.object_id.as_str(),
                    &input.subject_id,
                )
                .await
                .map_err(workspace_backend_error)?;
            for previous in previous_owners {
                if previous != input.subject_id {
                    publish_subject_relations(self.state, &previous)
                        .await
                        .map_err(workspace_backend_error)?;
                }
            }
            publish_subject_relations(self.state, &input.subject_id)
                .await
                .map_err(workspace_backend_error)?;
            tracing::info!(
                target: "audit",
                event = "access.owner_transferred",
                actor_id = %self.principal.subject_id,
                subject_id = %input.subject_id,
                object_type = %input.object_type,
                object_id = %input.object_id,
                "Transferred document ownership"
            );
            return Ok(());
        }
        // Ownership cannot be demoted to a regular grant; transfer it instead.
        let existing = self
            .state
            .dependencies
            .access_repository
            .get_relation(
                &input.subject_id,
                &input.object_type,
                input.object_id.as_str(),
            )
            .await
            .map_err(workspace_backend_error)?;
        if existing.as_deref() == Some("owner") {
            return Err(WorkspaceError::Unauthorized);
        }
        self.state
            .dependencies
            .access_repository
            .set_relation(
                &input.subject_id,
                &input.object_type,
                input.object_id.as_str(),
                &input.relation,
            )
            .await
            .map_err(workspace_backend_error)?;
        tracing::info!(
            target: "audit",
            event = "access.relation_set",
            actor_id = %self.principal.subject_id,
            subject_id = %input.subject_id,
            object_type = %input.object_type,
            object_id = %input.object_id,
            relation = %input.relation,
            "Set access relation"
        );
        publish_subject_relations(self.state, &input.subject_id)
            .await
            .map_err(workspace_backend_error)?;
        Ok(())
    }

    async fn delete_relation(&self, input: DeleteRelationInput) -> Result<(), WorkspaceError> {
        if !valid_object_type(&input.object_type) {
            return Err(workspace_invalid("Invalid object type"));
        }
        if !can_manage_relations(
            self.state,
            self.principal,
            &input.object_type,
            input.object_id.as_str(),
        )
        .await
        .map_err(workspace_backend_error)?
        {
            return Err(WorkspaceError::Unauthorized);
        }
        // Removing an owner would strand the document; transfer it instead.
        let existing = self
            .state
            .dependencies
            .access_repository
            .get_relation(
                &input.subject_id,
                &input.object_type,
                input.object_id.as_str(),
            )
            .await
            .map_err(workspace_backend_error)?;
        if existing.as_deref() == Some("owner") {
            return Err(WorkspaceError::Unauthorized);
        }
        let relation_existed = self
            .state
            .dependencies
            .access_repository
            .delete_relation(
                &input.subject_id,
                &input.object_type,
                input.object_id.as_str(),
            )
            .await
            .map_err(workspace_backend_error)?;
        tracing::info!(
            target: "audit",
            event = "access.relation_deleted",
            actor_id = %self.principal.subject_id,
            subject_id = %input.subject_id,
            object_type = %input.object_type,
            object_id = %input.object_id,
            relation_existed,
            "Deleted access relation"
        );
        publish_subject_relations(self.state, &input.subject_id)
            .await
            .map_err(workspace_backend_error)?;
        Ok(())
    }
}

#[derive(GraphQLObject)]
struct GraphqlActivityPerson {
    id: String,
    username: Option<String>,
}

#[derive(GraphQLObject)]
struct GraphqlDocumentActivity {
    author: Option<GraphqlActivityPerson>,
    author_at: Option<String>,
    last_editor: Option<GraphqlActivityPerson>,
    last_editor_at: Option<String>,
    deleted_by: Option<GraphqlActivityPerson>,
    deleted_at: Option<String>,
}

#[derive(GraphQLObject)]
struct GraphqlDocumentEvent {
    id: String,
    actor_id: String,
    created_at: String,
    update_base64: String,
}

#[derive(GraphQLObject)]
struct GraphqlDocumentEventPage {
    items: Vec<GraphqlDocumentEvent>,
    next_cursor: Option<String>,
}

#[derive(GraphQLObject)]
struct GraphqlUserActivityEntry {
    document: crate::local_graphql::Document,
    last_activity_at: String,
    activity_count: i32,
}

#[derive(GraphQLObject)]
struct GraphqlUserActivityPage {
    items: Vec<GraphqlUserActivityEntry>,
    next_cursor: Option<String>,
}

#[derive(GraphQLObject)]
struct GraphqlUserInfo {
    id: String,
    username: String,
    role: String,
}

#[derive(GraphQLObject)]
struct GraphqlDirectoryUser {
    id: String,
    username: String,
    role: String,
}

pub struct GraphqlContext {
    state: Arc<AppState>,
    principal: AccessPrincipal,
    user: Option<AuthenticatedUser>,
}

impl juniper::Context for GraphqlContext {}

fn graphql_backend(context: &GraphqlContext) -> ServerWorkspaceBackend<'_> {
    ServerWorkspaceBackend {
        state: context.state.as_ref(),
        principal: &context.principal,
    }
}

#[expect(
    clippy::needless_pass_by_value,
    reason = "passed to `map_err`, which hands over the error by value"
)]
fn graphql_error(error: WorkspaceError) -> juniper::FieldError {
    juniper::FieldError::new(error.message(), juniper::Value::null())
}

fn graphql_message(message: impl std::fmt::Display) -> juniper::FieldError {
    juniper::FieldError::new(message.to_string(), juniper::Value::null())
}

fn graphql_repository_error(error: RepositoryError) -> juniper::FieldError {
    graphql_message(client_message(error))
}

fn graphql_document(document: ApiDocumentSummary) -> crate::local_graphql::Document {
    crate::local_graphql::Document::from_parts(
        document.id.to_string(),
        document.created_at,
        document.updated_at,
        document.deleted_at,
        document.deleted_by.map(|id| id.to_string()),
        serde_json::to_string(&document.properties).unwrap_or_else(|_| "{}".to_string()),
    )
}

#[expect(
    clippy::needless_pass_by_value,
    reason = "passed to `map`, which hands over the summary by value"
)]
fn graphql_summary_document(document: DocumentSummary) -> crate::local_graphql::Document {
    crate::local_graphql::Document::from_parts(
        document.id.to_string(),
        document.created_at.to_rfc3339(),
        document.updated_at.to_rfc3339(),
        document.deleted_at.map(|value| value.to_rfc3339()),
        document.deleted_by.map(|id| id.to_string()),
        serde_json::to_string(&document.properties).unwrap_or_else(|_| "{}".to_string()),
    )
}

fn graphql_page(page: ApiPage<ApiDocumentSummary>) -> crate::local_graphql::DocumentPage {
    crate::local_graphql::DocumentPage {
        items: page.items.into_iter().map(graphql_document).collect(),
        next_cursor: page.next_cursor,
    }
}

fn graphql_relation(relation: ApiAccessRelation) -> crate::local_graphql::AccessRelation {
    crate::local_graphql::AccessRelation {
        subject_id: relation.subject_id.to_string(),
        object_type: relation.object_type,
        object_id: relation.object_id.to_string(),
        relation: relation.relation,
    }
}

fn graphql_filter(
    filter_json: Option<&str>,
) -> Result<BTreeMap<String, String>, juniper::FieldError> {
    let Some(filter_json) = filter_json.filter(|value| !value.trim().is_empty()) else {
        return Ok(BTreeMap::new());
    };
    serde_json::from_str(filter_json)
        .map_err(|error| graphql_message(format!("Invalid document filter: {error}")))
}

pub struct GraphqlQuery;

#[graphql_object]
impl GraphqlQuery {
    fn me(context: &GraphqlContext) -> Option<GraphqlUserInfo> {
        context.user.as_ref().map(|user| GraphqlUserInfo {
            id: user.user_id.to_string(),
            username: user.username.clone(),
            role: user.role.clone(),
        })
    }

    async fn users(context: &GraphqlContext) -> FieldResult<Vec<GraphqlDirectoryUser>> {
        if context.user.is_none() {
            return Err(graphql_message("Unauthorized"));
        }
        let users = context
            .state
            .dependencies
            .user_repository
            .list_users()
            .await
            .map_err(graphql_repository_error)?;
        let member_ids = context
            .state
            .dependencies
            .access_repository
            .list_workspace_member_ids(WORKSPACE_FOLDER)
            .await
            .map_err(graphql_repository_error)?
            .into_iter()
            .collect::<HashSet<_>>();
        Ok(users
            .into_iter()
            .filter(|user| user.role == "admin" || member_ids.contains(&user.id))
            .map(|user| GraphqlDirectoryUser {
                id: user.id.to_string(),
                username: user.username,
                role: user.role,
            })
            .collect())
    }

    async fn documents(
        context: &GraphqlContext,
        filter_json: Option<String>,
        before: Option<String>,
        limit: Option<i32>,
        trashed: Option<bool>,
    ) -> FieldResult<crate::local_graphql::DocumentPage> {
        let filter = graphql_filter(filter_json.as_deref())?;
        let page = graphql_backend(context)
            .documents(DocumentsQuery {
                filter: DocumentFilter(filter),
                before,
                limit: Some(graphql_limit(limit.unwrap_or(100))),
                trashed: trashed.unwrap_or(false),
            })
            .await
            .map_err(graphql_error)?;
        Ok(graphql_page(page))
    }

    async fn document(
        context: &GraphqlContext,
        id: String,
    ) -> FieldResult<Option<crate::local_graphql::Document>> {
        let id = graphql_document_id(&id)?;
        graphql_backend(context)
            .document(id)
            .await
            .map(|document| document.map(graphql_document))
            .map_err(graphql_error)
    }

    async fn relations(
        context: &GraphqlContext,
        subject_id: Option<String>,
        object_type: Option<String>,
        object_id: Option<String>,
    ) -> FieldResult<Vec<crate::local_graphql::AccessRelation>> {
        let relations = graphql_backend(context)
            .relations()
            .await
            .map_err(graphql_error)?;
        Ok(relations
            .into_iter()
            .filter(|relation| {
                subject_id
                    .as_deref()
                    .is_none_or(|value| relation.subject_id.as_str() == value)
                    && object_type
                        .as_deref()
                        .is_none_or(|value| relation.object_type == value)
                    && object_id
                        .as_deref()
                        .is_none_or(|value| relation.object_id.as_str() == value)
            })
            .map(graphql_relation)
            .collect())
    }

    async fn object_relations(
        context: &GraphqlContext,
        object_type: String,
        object_id: String,
    ) -> FieldResult<Vec<crate::local_graphql::AccessRelation>> {
        graphql_backend(context)
            .object_relations(&object_type, &object_id)
            .await
            .map(|relations| relations.into_iter().map(graphql_relation).collect())
            .map_err(graphql_error)
    }

    async fn folder_relations(
        context: &GraphqlContext,
        keys: Vec<String>,
    ) -> FieldResult<Vec<crate::local_graphql::AccessRelation>> {
        graphql_backend(context)
            .folder_relations(&keys)
            .await
            .map(|relations| relations.into_iter().map(graphql_relation).collect())
            .map_err(graphql_error)
    }

    async fn user_activity(
        context: &GraphqlContext,
        user_id: String,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<GraphqlUserActivityPage> {
        let user_id = UserId::parse(&user_id).map_err(|_| graphql_message("Invalid user id"))?;
        let page = graphql_backend(context)
            .user_activity(UserPageQuery {
                user_id,
                before,
                limit: Some(graphql_limit(limit.unwrap_or(20))),
            })
            .await
            .map_err(graphql_error)?;
        Ok(GraphqlUserActivityPage {
            items: page
                .items
                .into_iter()
                .map(|entry| GraphqlUserActivityEntry {
                    document: graphql_document(entry.document),
                    last_activity_at: entry.last_activity_at,
                    // GraphQL `Int` is 32 bits; a larger count reads as the maximum.
                    activity_count: i32::try_from(entry.activity_count.max(0)).unwrap_or(i32::MAX),
                })
                .collect(),
            next_cursor: page.next_cursor,
        })
    }

    async fn user_documents(
        context: &GraphqlContext,
        user_id: String,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<crate::local_graphql::DocumentPage> {
        let user_id = UserId::parse(&user_id).map_err(|_| graphql_message("Invalid user id"))?;
        let page = graphql_backend(context)
            .user_documents(UserPageQuery {
                user_id,
                before,
                limit: Some(graphql_limit(limit.unwrap_or(20))),
            })
            .await
            .map_err(graphql_error)?;
        Ok(graphql_page(page))
    }

    async fn document_activity(
        context: &GraphqlContext,
        id: String,
    ) -> FieldResult<GraphqlDocumentActivity> {
        let document_id = graphql_document_id(&id)?;
        match document_access_by_id(&context.state, &context.principal, document_id).await {
            Ok(Some(access)) if access.can_read() => {}
            Ok(Some(_) | None) => return Err(graphql_message("Not found")),
            Err(error) => return Err(graphql_repository_error(error)),
        }
        let summary = context
            .state
            .dependencies
            .document_repository
            .get_document_summary(document_id)
            .await
            .map_err(graphql_repository_error)?
            .ok_or_else(|| graphql_message("Not found"))?;
        let activity = context
            .state
            .dependencies
            .document_repository
            .get_document_activity(document_id)
            .await
            .map_err(graphql_repository_error)?
            .ok_or_else(|| graphql_message("Not found"))?;
        let person = |person: Option<ActivityPerson>| {
            person.map(|person| GraphqlActivityPerson {
                id: person.id,
                username: person.username,
            })
        };
        Ok(GraphqlDocumentActivity {
            author: person(resolve_activity_person(&context.state, activity.author_id).await),
            author_at: activity.author_at.map(|value| value.to_rfc3339()),
            last_editor: person(
                resolve_activity_person(&context.state, activity.last_editor_id).await,
            ),
            last_editor_at: activity.last_editor_at.map(|value| value.to_rfc3339()),
            deleted_by: person(resolve_activity_person(&context.state, summary.deleted_by).await),
            deleted_at: summary.deleted_at.map(|value| value.to_rfc3339()),
        })
    }

    async fn document_events(
        context: &GraphqlContext,
        id: String,
        before: Option<String>,
        limit: Option<i32>,
    ) -> FieldResult<GraphqlDocumentEventPage> {
        let document_id = graphql_document_id(&id)?;
        match document_access_by_id(&context.state, &context.principal, document_id).await {
            Ok(Some(access)) if access.can_read() => {}
            Ok(Some(_) | None) => return Err(graphql_message("Not found")),
            Err(error) => return Err(graphql_repository_error(error)),
        }
        let before = before
            .as_deref()
            .map(str::parse::<i64>)
            .transpose()
            .map_err(|_| graphql_message("Invalid event cursor"))?;
        let limit = page_size(limit.map(graphql_limit));
        let mut events = context
            .state
            .dependencies
            .document_repository
            .list_updates(document_id, before, i64::from(limit) + 1)
            .await
            .map_err(graphql_repository_error)?
            .ok_or_else(|| graphql_message("Not found"))?;
        let has_more = events.len() > limit as usize;
        events.truncate(limit as usize);
        let next_cursor = has_more
            .then(|| events.last().map(|event| event.id.to_string()))
            .flatten();
        Ok(GraphqlDocumentEventPage {
            items: events
                .into_iter()
                .map(|event| GraphqlDocumentEvent {
                    id: event.id.to_string(),
                    actor_id: event.actor_id.to_string(),
                    created_at: event.created_at.to_rfc3339(),
                    update_base64: BASE64.encode(event.update),
                })
                .collect(),
            next_cursor,
        })
    }
}

fn graphql_json_object(json: &str) -> FieldResult<Value> {
    let value: Value = serde_json::from_str(json)
        .map_err(|error| graphql_message(format!("Invalid properties JSON: {error}")))?;
    if !value.is_object() {
        return Err(graphql_message("Properties must be a JSON object"));
    }
    Ok(value)
}

fn graphql_document_id(id: &str) -> FieldResult<DocumentId> {
    DocumentId::parse(id).map_err(|_| graphql_message("Invalid document id"))
}

pub struct GraphqlMutation;

#[derive(juniper::GraphQLInputObject)]
struct RelationChangeInput {
    subject_id: String,
    object_type: String,
    object_id: String,
    /// Omitted or empty removes the grant.
    relation: Option<String>,
}

/// One document to create or clone in `applyDocumentBatch`.
#[derive(juniper::GraphQLInputObject)]
#[graphql(name = "DocumentBatchOperation")]
struct DocumentBatchOperationInput {
    /// Client-chosen `UUIDv7` of the new document.
    id: String,
    /// Clone this document; omitted creates an empty one.
    source_id: Option<String>,
    properties_json: String,
    /// CRDT update applied to the new document as the caller, standard base64.
    update_base64: Option<String>,
}

#[graphql_object]
impl GraphqlMutation {
    async fn create_document(
        context: &GraphqlContext,
        properties_json: String,
        id: Option<String>,
    ) -> FieldResult<crate::local_graphql::Document> {
        let properties = graphql_json_object(&properties_json)?;
        let requested = id.as_deref().map(graphql_document_id).transpose()?;
        create_document_with_id_service(&context.state, &context.principal, properties, requested)
            .await
            .map(graphql_summary_document)
            .map_err(graphql_service_error)
    }

    async fn clone_document(
        context: &GraphqlContext,
        source_id: String,
        properties_json: String,
        id: Option<String>,
    ) -> FieldResult<crate::local_graphql::Document> {
        let source = graphql_document_id(&source_id)?;
        let properties = graphql_json_object(&properties_json)?;
        let requested = id.as_deref().map(graphql_document_id).transpose()?;
        clone_document_with_id_service(
            &context.state,
            &context.principal,
            source,
            properties,
            requested,
        )
        .await
        .map(graphql_summary_document)
        .map_err(graphql_service_error)
    }

    /// Creates and clones documents as one all-or-nothing unit, in order.
    async fn apply_document_batch(
        context: &GraphqlContext,
        operations: Vec<DocumentBatchOperationInput>,
    ) -> FieldResult<Vec<crate::local_graphql::Document>> {
        // Refuse an oversized batch before parsing every operation in it.
        validate_document_batch_size(operations.len()).map_err(graphql_service_error)?;
        let operations = operations
            .into_iter()
            .map(|operation| {
                Ok(DocumentBatchOperation {
                    id: graphql_document_id(&operation.id)?,
                    source_id: operation
                        .source_id
                        .as_deref()
                        .map(graphql_document_id)
                        .transpose()?,
                    properties: graphql_json_object(&operation.properties_json)?,
                    update: operation
                        .update_base64
                        .as_deref()
                        .map(|update| BASE64.decode(update))
                        .transpose()
                        .map_err(|_| graphql_message("Invalid update: not valid base64"))?,
                })
            })
            .collect::<FieldResult<Vec<_>>>()?;
        apply_document_batch_service(&context.state, &context.principal, operations)
            .await
            .map(|documents| {
                documents
                    .into_iter()
                    .map(graphql_summary_document)
                    .collect()
            })
            .map_err(graphql_service_error)
    }

    async fn update_document_properties(
        context: &GraphqlContext,
        id: String,
        properties_json: String,
    ) -> FieldResult<crate::local_graphql::Document> {
        let document_id = graphql_document_id(&id)?;
        let properties = graphql_json_object(&properties_json)?;
        update_document_properties_service(
            &context.state,
            &context.principal,
            document_id,
            properties,
        )
        .await
        .map(graphql_summary_document)
        .map_err(graphql_service_error)
    }

    async fn delete_document(context: &GraphqlContext, id: String) -> FieldResult<bool> {
        let document_id = graphql_document_id(&id)?;
        delete_document_service(&context.state, &context.principal, document_id)
            .await
            .map_err(graphql_service_error)
    }

    async fn restore_document(
        context: &GraphqlContext,
        id: String,
    ) -> FieldResult<crate::local_graphql::Document> {
        let document_id = graphql_document_id(&id)?;
        restore_document_service(&context.state, &context.principal, document_id)
            .await
            .map(graphql_summary_document)
            .map_err(graphql_service_error)
    }

    async fn set_relation(
        context: &GraphqlContext,
        subject_id: String,
        object_type: String,
        object_id: String,
        relation: String,
    ) -> FieldResult<bool> {
        let subject_id =
            SubjectId::parse(&subject_id).map_err(|_| graphql_message("Invalid user id"))?;
        graphql_backend(context)
            .set_relation(SetRelationInput {
                subject_id,
                object_type,
                object_id: object_id.into(),
                relation,
            })
            .await
            .map_err(graphql_error)?;
        Ok(true)
    }

    async fn delete_relation(
        context: &GraphqlContext,
        subject_id: String,
        object_type: String,
        object_id: String,
    ) -> FieldResult<bool> {
        let subject_id =
            SubjectId::parse(&subject_id).map_err(|_| graphql_message("Invalid user id"))?;
        graphql_backend(context)
            .delete_relation(DeleteRelationInput {
                subject_id,
                object_type,
                object_id: object_id.into(),
            })
            .await
            .map_err(graphql_error)?;
        Ok(true)
    }

    async fn apply_relation_changes(
        context: &GraphqlContext,
        changes: Vec<RelationChangeInput>,
    ) -> FieldResult<bool> {
        let backend = graphql_backend(context);
        for change in changes {
            let subject_id = SubjectId::parse(&change.subject_id)
                .map_err(|_| graphql_message("Invalid user id"))?;
            match change.relation.as_deref().filter(|value| !value.is_empty()) {
                Some(relation) => {
                    backend
                        .set_relation(SetRelationInput {
                            subject_id,
                            object_type: change.object_type,
                            object_id: change.object_id.into(),
                            relation: relation.to_string(),
                        })
                        .await
                        .map_err(graphql_error)?;
                }
                None => {
                    backend
                        .delete_relation(DeleteRelationInput {
                            subject_id,
                            object_type: change.object_type,
                            object_id: change.object_id.into(),
                        })
                        .await
                        .map_err(graphql_error)?;
                }
            }
        }
        Ok(true)
    }
}

type GraphqlSchema = RootNode<GraphqlQuery, GraphqlMutation, EmptySubscription<GraphqlContext>>;

/// The schema holds no state, so one instance serves every request.
fn graphql_schema() -> &'static GraphqlSchema {
    static SCHEMA: LazyLock<GraphqlSchema> = LazyLock::new(|| {
        GraphqlSchema::new(GraphqlQuery, GraphqlMutation, EmptySubscription::new())
    });
    &SCHEMA
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphqlRequest {
    query: String,
    variables: Option<Value>,
    #[serde(alias = "operation_name")]
    operation_name: Option<String>,
}

#[tracing::instrument(name = "graphql.request", skip_all)]
async fn execute_graphql(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(request): Json<GraphqlRequest>,
) -> Response {
    let principal = AccessPrincipal::from_extension(user.as_ref());
    let user = user.map(|Extension(user)| user);
    let context = GraphqlContext {
        state,
        principal,
        user,
    };
    let variables: Variables = match request.variables {
        Some(value) => match serde_json::from_value(value) {
            Ok(variables) => variables,
            Err(error) => {
                return (
                    StatusCode::BAD_REQUEST,
                    format!("Invalid variables: {error}"),
                )
                    .into_response();
            }
        },
        None => Variables::new(),
    };
    match juniper::execute(
        &request.query,
        request.operation_name.as_deref(),
        graphql_schema(),
        &variables,
        &context,
    )
    .await
    {
        Ok((data, errors)) => Json(serde_json::json!({
            "data": data,
            "errors": errors
                .iter()
                .map(|error| serde_json::json!({ "message": error.error().message() }))
                .collect::<Vec<_>>()
        }))
        .into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "data": null,
                "errors": [{ "message": error.to_string() }]
            })),
        )
            .into_response(),
    }
}

/// A GraphQL `limit` argument as a row count: at least 1, at most 1000.
fn graphql_limit(requested: i32) -> u32 {
    u32::try_from(requested.clamp(1, 1000)).unwrap_or(1)
}

fn page_size(requested: Option<u32>) -> u32 {
    requested
        .unwrap_or(DEFAULT_PAGE_SIZE)
        .clamp(1, MAX_PAGE_SIZE)
}

fn parse_created_document_cursor(
    cursor: Option<&str>,
) -> Result<Option<(chrono::DateTime<chrono::Utc>, DocumentId)>, ()> {
    let Some(cursor) = cursor else {
        return Ok(None);
    };
    let (created_at, id) = cursor.split_once('|').ok_or(())?;
    let created_at = chrono::DateTime::parse_from_rfc3339(created_at)
        .map_err(|_| ())?
        .with_timezone(&chrono::Utc);
    let id = DocumentId::parse(id).map_err(|_| ())?;
    Ok(Some((created_at, id)))
}

const DOCUMENT_ID_BYTES: usize = 16;

struct Subscription {
    document_id: DocumentId,
    mode: WsSubscriptionMode,
    can_write: bool,
    deleted: bool,
    last_access_check: Instant,
    /// Document plus its ancestor chain, kept so relation changes can be
    /// re-evaluated in memory without another query per subscription.
    metas: Vec<DocumentMeta>,
    task: tokio::task::JoinHandle<()>,
}

enum HubEvent {
    Update {
        document_id: DocumentId,
        mode: WsSubscriptionMode,
        event: DocumentUpdate,
    },
    Awareness {
        document_id: DocumentId,
        event: AwarenessEvent,
    },
    Resync {
        document_id: DocumentId,
        mode: WsSubscriptionMode,
    },
    AccessChanged {
        document_id: Option<DocumentId>,
        relations: Option<Vec<crate::auth::AccessRelation>>,
    },
    /// The principal behind this connection is no longer current.
    Revoked,
}

#[tracing::instrument(name = "http.websocket_upgrade", skip_all)]
async fn websocket(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    ws: WebSocketUpgrade,
) -> Response {
    let principal = AccessPrincipal::from_extension(user.as_ref());
    let actor_id = user.as_ref().map(|Extension(user)| user.user_id);
    ws.max_message_size(DOCUMENT_ID_BYTES + WS_CHUNK_SIZE + WS_CHUNK_HEADER_SIZE)
        .max_frame_size(DOCUMENT_ID_BYTES + WS_CHUNK_SIZE + WS_CHUNK_HEADER_SIZE)
        .on_upgrade(move |socket| websocket_session(socket, state, principal, actor_id))
        .into_response()
}

#[tracing::instrument(
    name = "websocket.session",
    skip(socket, state, principal),
    fields(actor_id = ?actor_id, session_id = tracing::field::Empty)
)]
async fn websocket_session(
    socket: WebSocket,
    state: Arc<AppState>,
    principal: AccessPrincipal,
    actor_id: Option<UserId>,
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
    let result =
        run_websocket_session(socket, state, principal.clone(), actor_id, &session_id).await;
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
                Ok(AccessEvent::Revoked) => {
                    let _ = access_events_tx.send(HubEvent::Revoked).await;
                    break;
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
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
                    Ok(Message::Text(text)) => {
                        let mut session = WsSession {
                            session_id,
                            state: &state,
                            principal: &principal,
                            actor_id,
                            events_tx: &events_tx,
                            subscriptions: &mut subscriptions,
                            assemblers: &mut assemblers,
                        };
                        let keep_open = session.handle_text(&mut socket, text.as_str()).await;
                        if !keep_open {
                            break Ok(());
                        }
                    }
                    Ok(Message::Binary(frame)) => {
                        let span = ws_message_span(session_id, actor_id, "binary", frame.len());
                        let mut session = WsSession {
                            session_id,
                            state: &state,
                            principal: &principal,
                            actor_id,
                            events_tx: &events_tx,
                            subscriptions: &mut subscriptions,
                            assemblers: &mut assemblers,
                        };
                        let keep_open = session
                            .handle_binary(&mut socket, &frame[..])
                            .instrument(span)
                            .await;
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

fn ws_message_span(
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

fn text_message_span(
    session_id: &str,
    actor_id: Option<UserId>,
    message: &WsClientMessage,
    bytes: usize,
) -> Option<tracing::Span> {
    (!message.is_awareness()).then(|| ws_message_span(session_id, actor_id, "text", bytes))
}

fn ws_event_span(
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
    async fn handle_text(&mut self, socket: &mut WebSocket, text: &str) -> bool {
        let message: WsClientMessage = match serde_json::from_str(text) {
            Ok(message) => message,
            Err(error) => {
                return send_error(socket, None, format!("Invalid message: {error}"))
                    .await
                    .is_ok();
            }
        };
        match text_message_span(self.session_id, self.actor_id, &message, text.len()) {
            Some(span) => self.dispatch_text(socket, message).instrument(span).await,
            None => self.dispatch_text(socket, message).await,
        }
    }

    async fn dispatch_text(&mut self, socket: &mut WebSocket, message: WsClientMessage) -> bool {
        match message {
            WsClientMessage::Subscribe { document_id, mode } => {
                if let Err(error) = activate_subscription(
                    self.state,
                    socket,
                    self.principal,
                    self.events_tx,
                    self.subscriptions,
                    document_id,
                    mode,
                )
                .await
                    && send_error(socket, Some(document_id), error.into_client_message())
                        .await
                        .is_err()
                {
                    return false;
                }
            }
            WsClientMessage::Unsubscribe { document_id, mode } => {
                if let Some(subscription) = self.subscriptions.remove(&(document_id, mode)) {
                    subscription.task.abort();
                }
                if !self
                    .subscriptions
                    .values()
                    .any(|subscription| subscription.document_id == document_id)
                {
                    self.assemblers.remove(&document_id);
                }
            }
            command => {
                let command_document_id = command.document_id();
                if let Err(error) = handle_ws_command(
                    self.state,
                    socket,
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

    async fn handle_binary(&mut self, socket: &mut WebSocket, frame: &[u8]) -> bool {
        if frame.len() < DOCUMENT_ID_BYTES {
            return send_error(
                socket,
                None,
                "Missing document id in binary frame".to_string(),
            )
            .await
            .is_ok();
        }
        let document_id = match Uuid::from_slice(&frame[..DOCUMENT_ID_BYTES]) {
            Ok(document_id) => DocumentId::from(document_id),
            Err(error) => {
                return send_error(socket, None, format!("Invalid document id: {error}"))
                    .await
                    .is_ok();
            }
        };
        let has_writable_mode = self.subscriptions.values().any(|subscription| {
            subscription.document_id == document_id && subscription.mode.accepts_writes()
        });
        if !has_writable_mode {
            if send_error(socket, Some(document_id), "Forbidden".to_string())
                .await
                .is_err()
            {
                return false;
            }
            self.assemblers.remove(&document_id);
            return true;
        }
        match revalidate_write_access(self.state, self.principal, document_id, self.subscriptions)
            .await
        {
            Ok(true) => {}
            Ok(false) => {
                if send_error(socket, Some(document_id), "Forbidden".to_string())
                    .await
                    .is_err()
                {
                    return false;
                }
                self.assemblers.remove(&document_id);
                return true;
            }
            Err(error) => {
                if send_error(socket, Some(document_id), client_message(error))
                    .await
                    .is_err()
                {
                    return false;
                }
                self.assemblers.remove(&document_id);
                return true;
            }
        }
        let assembler = self.assemblers.entry(document_id).or_default();
        match assembler.push(&frame[DOCUMENT_ID_BYTES..]) {
            Ok(Some(update)) => {
                let Some(actor_id) = self.actor_id else {
                    if send_error(
                        socket,
                        Some(document_id),
                        "Authentication required".to_string(),
                    )
                    .await
                    .is_err()
                    {
                        return false;
                    }
                    self.assemblers.remove(&document_id);
                    return true;
                };
                match persist_update(self.state, document_id, actor_id, &update).await {
                    Ok(Some(event)) => {
                        return send_ws_message(
                            socket,
                            &WsServerMessage::UpdateAck {
                                document_id,
                                id: event.id,
                            },
                        )
                        .await
                        .is_ok();
                    }
                    Ok(None) => {}
                    Err(error) => {
                        return send_error(socket, Some(document_id), error.into_client_message())
                            .await
                            .is_ok();
                    }
                }
            }
            Ok(None) => {}
            Err(message) => {
                return send_error(socket, Some(document_id), message).await.is_ok();
            }
        }
        true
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
                true
            }
            HubEvent::AccessChanged {
                document_id: None,
                relations: Some(relations),
            } => {
                if let Err(error) =
                    apply_access_relations(socket, self.principal, self.subscriptions, relations)
                        .await
                {
                    tracing::debug!(%error, "Access relation update failed");
                    return false;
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
                if let Err(error) = deliver_hub_event(self.state, socket, event).await {
                    tracing::debug!(
                        error = &error as &dyn std::error::Error,
                        "WebSocket send failed"
                    );
                    return false;
                }
                true
            }
        }
    }
}

async fn activate_subscription(
    state: &AppState,
    socket: &mut WebSocket,
    principal: &AccessPrincipal,
    events_tx: &tokio::sync::mpsc::Sender<HubEvent>,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    document_id: DocumentId,
    mode: WsSubscriptionMode,
) -> Result<(), HandlerError> {
    if let WsSubscriptionMode::Sections { sections } = &mode {
        if sections.is_empty() {
            return Err("At least one section is required".to_string().into());
        }
        if sections.iter().any(|section| section.trim().is_empty()) {
            return Err("Section name must not be empty".to_string().into());
        }
    }
    let key = (document_id, mode.clone());
    // A logical subscriber may re-subscribe on the same transport before its
    // previous unsubscribe is processed. Keep the existing subscription task
    // but still reply with the acknowledgement and current state: the new
    // subscriber is waiting for its initial frame.
    let already_active = subscriptions.contains_key(&key);
    let summary = state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    let deleted = summary.deleted_at.is_some();
    let (control, metas) = document_access_context(state, principal, &summary).await?;
    let access = effective_access(control.document_access(&metas[0]), deleted);
    if !access.can_read() {
        return Err("Document not found".to_string().into());
    }
    // Listen before reading the state. An update stored between the two
    // would otherwise be in neither the state sent below nor the stream that
    // follows it, and the client could not tell.
    let receivers = (!already_active).then(|| {
        (
            subscribe_updates(state, document_id),
            subscribe_awareness(state, document_id),
            subscribe_access_events(state, access_document_key(document_id)),
        )
    });
    let loaded = state
        .dependencies
        .document_repository
        .load_document(document_id)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    if let Some((updates, awareness, access_events)) = receivers {
        let task = spawn_subscription_task(
            events_tx.clone(),
            document_id,
            mode.clone(),
            // The state already holds every update up to this one.
            loaded.last_event_id,
            updates,
            awareness,
            access_events,
        );
        subscriptions.insert(
            key,
            Subscription {
                document_id,
                mode: mode.clone(),
                can_write: access.can_write(),
                deleted,
                last_access_check: Instant::now(),
                metas,
                task,
            },
        );
    }
    send_ws_message(
        socket,
        &WsServerMessage::Subscribed {
            document_id,
            scope: mode.scope().to_string(),
            last_event_id: loaded.last_event_id,
            sections: match &mode {
                WsSubscriptionMode::Sections { sections } => Some(sections.clone()),
                _ => None,
            },
        },
    )
    .await?;
    match &mode {
        WsSubscriptionMode::Stream | WsSubscriptionMode::Document => {
            send_doc_update(socket, document_id, &loaded.document.encode_state()).await?;
        }
        WsSubscriptionMode::Sections { sections } => {
            for change in initial_section_values(&loaded.document, sections)? {
                send_ws_message(
                    socket,
                    &section_event(document_id, loaded.last_event_id, change),
                )
                .await?;
            }
        }
    }
    Ok(())
}

fn spawn_subscription_task(
    events: tokio::sync::mpsc::Sender<HubEvent>,
    document_id: DocumentId,
    mode: WsSubscriptionMode,
    after_event_id: i64,
    mut updates: broadcast::Receiver<DocumentUpdate>,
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
                    Ok(AccessEvent::Relations(_) | AccessEvent::Revoked) => {}
                    Err(broadcast::error::RecvError::Closed) => break,
                },
            }
        }
    })
}

async fn deliver_hub_event(
    state: &AppState,
    socket: &mut WebSocket,
    event: HubEvent,
) -> Result<(), HandlerError> {
    match event {
        HubEvent::Update {
            document_id,
            mode,
            event,
        } => match mode {
            WsSubscriptionMode::Stream => {
                Ok(send_doc_update(socket, document_id, &event.update).await?)
            }
            WsSubscriptionMode::Document => {
                send_ws_message(
                    socket,
                    &WsServerMessage::DocumentEvent {
                        document_id,
                        id: event.id,
                        actor_id: Some(event.actor_id.to_string()),
                        created_at: Some(event.created_at.to_rfc3339()),
                        resync: false,
                    },
                )
                .await?;
                Ok(send_doc_update(socket, document_id, &event.update).await?)
            }
            WsSubscriptionMode::Sections { sections } => {
                for change in event
                    .section_changes
                    .into_iter()
                    .filter(|change| sections.contains(&change.section))
                {
                    send_ws_message(socket, &section_event(document_id, event.id, change)).await?;
                }
                Ok(())
            }
        },
        HubEvent::Awareness { document_id, event } => match event {
            AwarenessEvent::Update(update) => {
                send_ws_message(
                    socket,
                    &WsServerMessage::Awareness {
                        document_id,
                        update,
                    },
                )
                .await?;
                Ok(())
            }
            AwarenessEvent::Request => Ok(send_ws_message(
                socket,
                &WsServerMessage::AwarenessRequest { document_id },
            )
            .await?),
        },
        HubEvent::Resync { document_id, mode } => {
            let loaded = state
                .dependencies
                .document_repository
                .load_document(document_id)
                .await?
                .ok_or_else(|| "Document not found".to_string())?;
            match mode {
                WsSubscriptionMode::Stream => {
                    Ok(
                        send_doc_update(socket, document_id, &loaded.document.encode_state())
                            .await?,
                    )
                }
                WsSubscriptionMode::Document => {
                    send_ws_message(
                        socket,
                        &WsServerMessage::DocumentEvent {
                            document_id,
                            id: loaded.last_event_id,
                            actor_id: None,
                            created_at: None,
                            resync: true,
                        },
                    )
                    .await?;
                    Ok(
                        send_doc_update(socket, document_id, &loaded.document.encode_state())
                            .await?,
                    )
                }
                WsSubscriptionMode::Sections { sections } => {
                    for change in initial_section_values(&loaded.document, &sections)? {
                        send_ws_message(
                            socket,
                            &section_event(document_id, loaded.last_event_id, change),
                        )
                        .await?;
                    }
                    Ok(())
                }
            }
        }
        // Access events need the subscription map and are handled directly in
        // the session loop.
        HubEvent::AccessChanged { .. } | HubEvent::Revoked => Ok(()),
    }
}

async fn handle_ws_command(
    state: &AppState,
    socket: &mut WebSocket,
    principal: &AccessPrincipal,
    subscriptions: &mut HashMap<(DocumentId, WsSubscriptionMode), Subscription>,
    actor_id: Option<UserId>,
    message: WsClientMessage,
) -> Result<(), HandlerError> {
    let document_id = message
        .document_id()
        .ok_or_else(|| "Message is missing document_id".to_string())?;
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
    match process_ws_message(state, document_id, message, actor_id, is_write).await? {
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
    let window = Duration::from_secs(2);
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
            .all(|subscription| subscription.last_access_check.elapsed() < window)
        {
            return Ok(writable.iter().any(|subscription| subscription.can_write));
        }
    }
    let can_write = matches!(
        document_access_by_id(state, principal, document_id).await?,
        Some(access) if access.can_write()
    );
    for subscription in subscriptions
        .values_mut()
        .filter(|subscription| subscription.document_id == document_id)
    {
        subscription.can_write = can_write;
        subscription.last_access_check = Instant::now();
    }
    Ok(can_write)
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
    for key in revoked {
        if let Some(subscription) = subscriptions.remove(&key) {
            subscription.task.abort();
            send_error(
                socket,
                Some(subscription.document_id),
                "Document not found".to_string(),
            )
            .await?;
        }
    }
    send_ws_message(socket, &WsServerMessage::AccessChanged { relations }).await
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

fn initial_section_values(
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

fn section_event(
    document_id: DocumentId,
    id: i64,
    change: DocumentSectionChange,
) -> WsServerMessage {
    WsServerMessage::SectionEvent {
        document_id,
        id,
        section: change.section,
        present: change.value.is_some(),
        value: change.value,
    }
}

async fn process_ws_message(
    state: &AppState,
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
    if let WsClientMessage::Awareness { update, .. } = &message {
        publish_awareness(state, document_id, update.clone());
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

    let mut loaded = state
        .dependencies
        .document_repository
        .load_document(document_id)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    let before = loaded.document.state_vector();

    match message {
        WsClientMessage::DefineShape { name, sections, .. } => {
            loaded
                .document
                .define_shape(name, sections.into_iter().collect())
                .map_err(|error| error.to_string())?;
        }
        WsClientMessage::SetSection { operation, .. } => {
            loaded
                .document
                .set_section(&operation)
                .map_err(|error| error.to_string())?;
        }
        WsClientMessage::GetSection { section, .. } => {
            if section != PROPERTIES_SECTION {
                loaded
                    .document
                    .section_type(&section)
                    .map_err(|error| error.to_string())?;
            }
            let value = loaded
                .document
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
    }

    if before == loaded.document.state_vector() {
        return Ok(WsReply::NoChange);
    }
    let update = loaded.document.encode_state_since(&before);
    persist_update(
        state,
        document_id,
        actor_id.ok_or_else(|| "Authentication required".to_string())?,
        &update,
    )
    .await?;
    Ok(WsReply::BroadcastUpdate)
}

#[tracing::instrument(
    name = "crdt.persist_update",
    skip_all,
    fields(document_id = %document_id, actor_id = %actor_id, update_bytes = update.len())
)]
async fn persist_update(
    state: &AppState,
    document_id: DocumentId,
    actor_id: UserId,
    update: &[u8],
) -> Result<Option<DocumentUpdate>, HandlerError> {
    let event = state
        .dependencies
        .document_repository
        .append_update(document_id, actor_id, update)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    let access_changed = event
        .section_changes
        .iter()
        .any(|change| change.section == PROPERTIES_SECTION);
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
    publish_update(state, document_id, event.clone());
    if access_changed {
        publish_document_access_change(state, document_id);
    }
    Ok(Some(event))
}

fn subscribe_updates(
    state: &AppState,
    document_id: DocumentId,
) -> broadcast::Receiver<DocumentUpdate> {
    state.updates.subscribe(document_id)
}

fn publish_update(state: &AppState, document_id: DocumentId, update: DocumentUpdate) {
    state.updates.publish(&document_id, update);
}

fn access_subject_key(subject_id: &SubjectId) -> String {
    format!("subject:{subject_id}")
}

fn access_document_key(document_id: DocumentId) -> String {
    format!("document:{document_id}")
}

fn subscribe_access_events(state: &AppState, key: String) -> broadcast::Receiver<AccessEvent> {
    state.access.subscribe(key)
}

/// Access events reach the sockets that are connected now. A socket that
/// connects later reads the current relations when it opens, so nothing is
/// kept for it.
fn publish_access_event(state: &AppState, key: &str, event: AccessEvent) {
    state.access.publish(&key.to_string(), event);
}

async fn publish_subject_relations(
    state: &AppState,
    subject_id: &SubjectId,
) -> Result<(), HandlerError> {
    // A role grant changes access for every user with that role, so fan the
    // effective snapshot out to each affected user channel.
    if let Some(role_name) = subject_id.role_name() {
        let role = Role::parse(role_name);
        let users = state.dependencies.user_repository.list_users().await?;
        for user in users {
            if user.role != role_name {
                continue;
            }
            let user_subject = SubjectId::user(user.id);
            let relations = effective_relations_for(state, &user_subject, role, role_name).await?;
            publish_access_event(
                state,
                &access_subject_key(&user_subject),
                AccessEvent::Relations(relations),
            );
        }
        return Ok(());
    }
    let (role, role_name) = match subject_id.user_id() {
        Some(user_id) => state
            .dependencies
            .user_repository
            .get_user_by_id(user_id)
            .await?
            .map_or_else(
                || (Role::Member, Role::Member.as_str().to_string()),
                |user| (Role::parse(&user.role), user.role),
            ),
        None => (Role::Public, Role::Public.as_str().to_string()),
    };
    let relations = effective_relations_for(state, subject_id, role, &role_name).await?;
    publish_access_event(
        state,
        &access_subject_key(subject_id),
        AccessEvent::Relations(relations),
    );
    Ok(())
}

/// Ends the open connections of a user whose account, role, or password
/// changed. A connection keeps the principal it was opened with, so without
/// this a removed member would keep reading and writing until they left.
fn end_live_sessions(state: &AppState, user_id: UserId) {
    publish_access_event(
        state,
        &access_subject_key(&SubjectId::user(user_id)),
        AccessEvent::Revoked,
    );
}

fn publish_document_access_change(state: &AppState, document_id: DocumentId) {
    publish_access_event(
        state,
        &access_document_key(document_id),
        AccessEvent::DocumentChanged,
    );
}

fn subscribe_awareness(
    state: &AppState,
    document_id: DocumentId,
) -> broadcast::Receiver<AwarenessEvent> {
    state.awareness.subscribe(document_id)
}

fn publish_awareness(state: &AppState, document_id: DocumentId, update: String) {
    state
        .awareness
        .publish(&document_id, AwarenessEvent::Update(update));
}

fn publish_awareness_request(state: &AppState, document_id: DocumentId) {
    state
        .awareness
        .publish(&document_id, AwarenessEvent::Request);
}

async fn send_doc_update(
    socket: &mut WebSocket,
    document_id: DocumentId,
    update: &[u8],
) -> Result<(), String> {
    if update.len() > MAX_WS_UPDATE_SIZE {
        return Err(format!(
            "Yrs update exceeds the {} MiB transfer limit",
            MAX_WS_UPDATE_SIZE / (1024 * 1024)
        ));
    }
    if update.len() <= WS_CHUNK_SIZE {
        let mut frame = Vec::with_capacity(DOCUMENT_ID_BYTES + update.len());
        frame.extend_from_slice(document_id.as_bytes());
        frame.extend_from_slice(update);
        return socket
            .send(Message::Binary(frame.into()))
            .await
            .map_err(|error| error.to_string());
    }

    let transfer_id = Uuid::now_v7();
    let chunks = update.len().div_ceil(WS_CHUNK_SIZE);
    let chunk_count = u32::try_from(chunks).map_err(|error| error.to_string())?;
    let total_len = u64::try_from(update.len()).map_err(|error| error.to_string())?;
    for (index, chunk) in update.chunks(WS_CHUNK_SIZE).enumerate() {
        let mut frame = Vec::with_capacity(DOCUMENT_ID_BYTES + WS_CHUNK_HEADER_SIZE + chunk.len());
        frame.extend_from_slice(document_id.as_bytes());
        frame.extend_from_slice(WS_CHUNK_MAGIC);
        frame.extend_from_slice(transfer_id.as_bytes());
        frame.extend_from_slice(
            &u32::try_from(index)
                .map_err(|error| error.to_string())?
                .to_be_bytes(),
        );
        frame.extend_from_slice(&chunk_count.to_be_bytes());
        frame.extend_from_slice(&total_len.to_be_bytes());
        frame.extend_from_slice(chunk);
        socket
            .send(Message::Binary(frame.into()))
            .await
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[derive(Default)]
struct UpdateAssembler {
    pending: Option<PendingUpdate>,
}

struct PendingUpdate {
    id: DocumentId,
    next_chunk: u32,
    chunk_count: u32,
    total_len: usize,
    bytes: Vec<u8>,
}

impl UpdateAssembler {
    fn push(&mut self, frame: &[u8]) -> Result<Option<Vec<u8>>, String> {
        let result = self.push_chunk(frame);
        if result.is_err() {
            self.pending = None;
        }
        result
    }

    fn push_chunk(&mut self, frame: &[u8]) -> Result<Option<Vec<u8>>, String> {
        let Some(chunk) = frame.strip_prefix(WS_CHUNK_MAGIC.as_slice()) else {
            if self.pending.is_some() {
                return Err("Received an unchunked update during a chunked transfer".to_string());
            }
            return Ok(Some(frame.to_vec()));
        };
        let Some((header, payload)) = ChunkHeader::split(chunk) else {
            return Err("Incomplete Yrs chunk header".to_string());
        };
        let ChunkHeader {
            id,
            index,
            chunk_count,
            total_len,
        } = header;
        let total_len = usize::try_from(total_len).map_err(|error| error.to_string())?;
        if total_len == 0
            || total_len > MAX_WS_UPDATE_SIZE
            || chunk_count == 0
            || index >= chunk_count
            || chunk_count as usize != total_len.div_ceil(WS_CHUNK_SIZE)
        {
            return Err("Invalid Yrs chunk metadata".to_string());
        }
        let expected_len = if index + 1 < chunk_count {
            WS_CHUNK_SIZE
        } else {
            total_len - WS_CHUNK_SIZE * (chunk_count as usize - 1)
        };
        if payload.len() != expected_len {
            return Err("Invalid Yrs chunk size".to_string());
        }

        // The transfer is taken out while this chunk is added and put back
        // only if more chunks follow, so an error leaves no partial transfer.
        let mut pending = if let Some(pending) = self.pending.take() {
            pending
        } else {
            if index != 0 {
                return Err("Yrs transfer did not start with the first chunk".to_string());
            }
            // The buffer grows with the chunks that arrive. Reserving the
            // announced length here would let a first chunk claim the whole
            // transfer limit without sending it.
            PendingUpdate {
                id,
                next_chunk: 0,
                chunk_count,
                total_len,
                bytes: Vec::new(),
            }
        };
        if pending.id != id || pending.next_chunk != index || pending.chunk_count != chunk_count {
            return Err("Yrs chunks arrived out of order".to_string());
        }
        pending
            .bytes
            .try_reserve(payload.len())
            .map_err(|error| format!("Cannot allocate Yrs update buffer: {error}"))?;
        pending.bytes.extend_from_slice(payload);
        pending.next_chunk += 1;
        if pending.next_chunk < pending.chunk_count {
            self.pending = Some(pending);
            return Ok(None);
        }
        if pending.bytes.len() != pending.total_len {
            return Err("Yrs transfer length did not match its header".to_string());
        }
        Ok(Some(pending.bytes))
    }
}

/// The fields of a chunk frame between the magic and the payload: transfer
/// id, chunk index, chunk count, and total length, big-endian.
struct ChunkHeader {
    id: DocumentId,
    index: u32,
    chunk_count: u32,
    total_len: u64,
}

impl ChunkHeader {
    /// Splits the bytes after the magic into the header and the payload.
    /// `None` when they are too short to hold a header.
    fn split(chunk: &[u8]) -> Option<(Self, &[u8])> {
        let (id, rest) = chunk.split_first_chunk::<16>()?;
        let (index, rest) = rest.split_first_chunk::<4>()?;
        let (chunk_count, rest) = rest.split_first_chunk::<4>()?;
        let (total_len, payload) = rest.split_first_chunk::<8>()?;
        Some((
            Self {
                id: DocumentId::from(Uuid::from_bytes(*id)),
                index: u32::from_be_bytes(*index),
                chunk_count: u32::from_be_bytes(*chunk_count),
                total_len: u64::from_be_bytes(*total_len),
            },
            payload,
        ))
    }
}

async fn send_error(
    socket: &mut WebSocket,
    document_id: Option<DocumentId>,
    message: String,
) -> Result<(), String> {
    send_ws_message(
        socket,
        &WsServerMessage::Error {
            document_id,
            message,
        },
    )
    .await
}

async fn send_ws_message(socket: &mut WebSocket, message: &WsServerMessage) -> Result<(), String> {
    let json = serde_json::to_string(message).map_err(|error| error.to_string())?;
    socket
        .send(Message::Text(json.into()))
        .await
        .map_err(|error| error.to_string())
}

/// The session token a request carries in its cookie, if any.
fn session_token(headers: &axum::http::HeaderMap) -> Option<&str> {
    headers
        .get(COOKIE)
        .and_then(|cookie| cookie.to_str().ok())
        .and_then(|cookie| {
            cookie.split(';').find_map(|part| {
                let (name, value) = part.trim().split_once('=')?;
                (name == "session").then_some(value)
            })
        })
}

/// Ends the session the request was made with and clears its cookie. The
/// cookie is `HttpOnly`, so only the server can end a session; without this
/// a stored token stays valid for its whole lifetime. A request without a
/// session is answered the same way.
#[tracing::instrument(name = "http.logout", skip_all)]
async fn logout(State(state): State<Arc<AppState>>, headers: axum::http::HeaderMap) -> Response {
    if let Some(token) = session_token(&headers) {
        match state
            .dependencies
            .session_repository
            .delete_session(&hash_session_token(token))
            .await
        {
            Ok(true) => tracing::info!(
                target: "session",
                event = "session.closed",
                kind = "auth",
                reason = "logout",
                "Auth session closed"
            ),
            Ok(false) => {}
            Err(error) => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to end a session"
                );
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }
    let mut response = StatusCode::NO_CONTENT.into_response();
    response
        .headers_mut()
        .insert(SET_COOKIE, session_cookie("", 0));
    response
}

async fn recover_session(
    State(state): State<Arc<AppState>>,
    mut request: Request,
    next: Next,
) -> Response {
    let session_id = session_token(request.headers());

    if let Some(session_id) = session_id {
        // One query: a live session of an account that still exists.
        match state
            .dependencies
            .session_repository
            .get_session_user(&hash_session_token(session_id))
            .await
        {
            Ok(Some(user)) => {
                request.extensions_mut().insert(AuthenticatedUser {
                    user_id: user.id,
                    username: user.username,
                    role: user.role,
                });
            }
            Ok(None) => {}
            Err(error) => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to recover session"
                );
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }

    next.run(request).await
}

fn hash_session_token(session_id: &str) -> String {
    format!("{:x}", Sha256::digest(session_id.as_bytes()))
}

/// Persists a new auth session and returns the cookie header that activates it.
async fn issue_session_cookie(
    state: &AppState,
    user_id: UserId,
) -> Result<HeaderValue, HandlerError> {
    let session_id = Alphanumeric.sample_string(&mut rand::rng(), 32);
    state
        .dependencies
        .session_repository
        .create_session(&hash_session_token(&session_id), user_id)
        .await?;
    Ok(session_cookie(&session_id, SESSION_LIFETIME_SECONDS))
}

/// How long a session lasts: 30 days, the cookie's lifetime and the stored
/// session's.
const SESSION_LIFETIME_SECONDS: u32 = 30 * 24 * 60 * 60;

/// The `Set-Cookie` value for a session token. A `max_age` of zero removes
/// the cookie.
fn session_cookie(token: &str, max_age: u32) -> HeaderValue {
    let secure = if session_cookie_secure() {
        "; Secure"
    } else {
        ""
    };
    let cookie =
        format!("session={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}{secure}");
    // A token is alphanumeric and the rest is fixed text, so the value is
    // always a valid header; the fallback clears the cookie.
    HeaderValue::from_str(&cookie)
        .unwrap_or_else(|_| HeaderValue::from_static("session=; Path=/; Max-Age=0"))
}

/// Browsers drop `Secure` cookies sent over plain HTTP unless the host is
/// localhost. A deployment that intentionally serves HTTP on a trusted LAN can
/// opt out with `PLANRS_COOKIE_SECURE=false`.
fn session_cookie_secure() -> bool {
    std::env::var("PLANRS_COOKIE_SECURE").map_or(true, |value| {
        !matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "no" | "off"
        )
    })
}

#[derive(serde::Deserialize)]
struct LoginRequest {
    username: String,
    password: String,
}

#[tracing::instrument(name = "http.login", skip_all)]
async fn login(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<LoginRequest>,
) -> Result<Response, (StatusCode, String)> {
    let user = state
        .dependencies
        .user_repository
        .get_user_by_username(&payload.username)
        .await
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, client_message(error)))?;

    // An unknown username is verified too, against a hash no password
    // matches, so the response time does not tell the two failures apart.
    let stored_hash = user.as_ref().map(|user| user.password_hash.clone());
    let verified = password::verify(payload.password, stored_hash).await;
    let Some(user) = user.filter(|_| verified) else {
        tracing::warn!(
            target: "audit",
            event = "auth.login_failed",
            username = %payload.username,
            "Login failed"
        );
        return Err((
            StatusCode::UNAUTHORIZED,
            "Invalid username or password".to_string(),
        ));
    };

    let cookie = issue_session_cookie(&state, user.id)
        .await
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, client_message(error)))?;
    tracing::info!(
        target: "session",
        event = "session.opened",
        kind = "auth",
        actor_id = %user.id,
        username = %user.username,
        "Auth session opened"
    );
    tracing::info!(
        target: "audit",
        event = "auth.login_succeeded",
        actor_id = %user.id,
        username = %user.username,
        "Login succeeded"
    );

    let mut response = "Login successful".into_response();
    response.headers_mut().insert(SET_COOKIE, cookie);
    Ok(response)
}

#[cfg(test)]
mod tests {
    //! Server behavior requirements.
    //!
    //! These tests are the specification for the HTTP, GraphQL, REST, and
    //! WebSocket surfaces. Among other things they pin:
    //!
    //! - REST `/api/setup`, `/api/login`, `/api/users`, and `/api/invitations`.
    //!   A fresh workspace requires the first visitor to create the
    //!   administrator from the setup screen; that account seeds the workspace.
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
    //!   seconds and revalidated when relations change. Persisted updates are
    //!   acknowledged with `update_ack`; invalid messages produce a scoped
    //!   `error`.
    //!
    //! Audit events are emitted on the `audit` target for domain mutations:
    //! `user.created`, `user.updated`, `user.deleted`, `document.created`,
    //! `document.updated`, `document.metadata_changed`, `document.deleted`,
    //! `document.restored`, `access.relation_set`,
    //! `access.relation_deleted`, `auth.login_succeeded`, and
    //! `auth.login_failed`. Session lifecycle events are emitted on the
    //! `session` target when an auth session opens or closes and when a
    //! WebSocket connection opens or closes.

    use super::*;

    /// A member account whose password is `password`.
    fn test_user(username: String, password: &str) -> User {
        User::new(username, password::hash_blocking(password).unwrap())
    }

    const PROJECTS_FOLDER: &str = crate::seed::PROJECTS_FOLDER;
    const RESOURCES_FOLDER: &str = crate::seed::RESOURCES_FOLDER;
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

    use crate::crdt::{CrdtDocument, SetSection};
    use crate::{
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
    use tokio::{
        net::TcpListener,
        time::{Duration, timeout},
    };
    use tokio_tungstenite::{
        MaybeTlsStream, WebSocketStream, connect_async,
        tungstenite::{Message as ClientMessage, client::IntoClientRequest, http::header::COOKIE},
    };

    type ClientSocket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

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

    #[test]
    fn websocket_event_spans_skip_cheap_relay_events() {
        let document_id = DocumentId::new();
        let update = HubEvent::Update {
            document_id,
            mode: WsSubscriptionMode::Stream,
            event: DocumentUpdate {
                id: 1,
                actor_id: UserId::new(),
                created_at: chrono::Utc::now(),
                update: Vec::new(),
                section_changes: Vec::new(),
            },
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
        assert!(WsClientMessage::AwarenessRequest { document_id: None }.is_awareness());
        assert!(
            !WsClientMessage::GetSection {
                document_id: None,
                section: "tree".to_string(),
            }
            .is_awareness()
        );
        assert!(
            text_message_span(
                "session-id",
                None,
                &WsClientMessage::AwarenessRequest { document_id: None },
                2
            )
            .is_none()
        );
        assert!(
            text_message_span(
                "session-id",
                None,
                &WsClientMessage::GetSection {
                    document_id: None,
                    section: "tree".to_string(),
                },
                2
            )
            .is_some()
        );
    }

    async fn connect_client(url: &str, session_token: &str) -> ClientSocket {
        let mut request = url.into_client_request().unwrap();
        request
            .headers_mut()
            .insert(COOKIE, format!("session={session_token}").parse().unwrap());
        let (socket, _) = connect_async(request).await.unwrap();
        socket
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
            .document
            .snapshot()
            .unwrap()
    }

    /// Builds the incremental update an offline client would queue locally:
    /// it is based on the last state the client saw, before any authorization
    /// change, and only touches the page title.
    async fn queued_title_update(
        state: &AppState,
        document_id: DocumentId,
        value: &str,
    ) -> Vec<u8> {
        let mut document = state
            .dependencies
            .document_repository
            .load_document(document_id)
            .await
            .unwrap()
            .unwrap()
            .document;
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

    fn test_state() -> Arc<AppState> {
        let users = Arc::new(InMemoryUserRepository::new());
        let documents = Arc::new(InMemoryDocumentRepository::default());
        let access = Arc::new(InMemoryAccessRepository::default());
        Arc::new(AppState::new(Dependencies {
            user_repository: users.clone(),
            document_repository: documents.clone(),
            session_repository: Arc::new(InMemorySessionRepository::with_users(users.clone())),
            access_repository: access.clone(),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::with_users(users)),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(documents, access)),
        }))
    }

    /// Grants the same relation capabilities a real admin role receives at
    /// seed time, so tests do not rely on a code-level admin bypass.
    async fn grant_admin_relations(state: &AppState) {
        for (object_type, object_id, relation) in [
            ("system", crate::auth::WORKSPACE_SYSTEM, "admin"),
            ("folder", WORKSPACE_FOLDER, "editor"),
        ] {
            state
                .dependencies
                .access_repository
                .set_relation(&SubjectId::role("admin"), object_type, object_id, relation)
                .await
                .unwrap();
        }
    }

    /// Live server backed by the in-memory repositories. Keeping the state
    /// handle lets tests publish access events and inspect persisted CRDT
    /// state exactly as the running server would.
    struct TestServer {
        state: Arc<AppState>,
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
            let access = Arc::new(InMemoryAccessRepository::default());
            let users = Arc::new(InMemoryUserRepository::new());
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
            }));
            let app = app_with_state(state.clone());
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            Self {
                state,
                access,
                url: format!("ws://{address}/api/ws"),
                server,
            }
        }

        async fn session(&self, username: &str, role: &str) -> (UserId, String) {
            let user =
                test_user(username.to_string(), &format!("{username}-password")).with_role(role);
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
                .create_session(&hash_session_token(&token), user.id)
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

        async fn grant(
            &self,
            subject: &SubjectId,
            object_type: &str,
            object_id: &str,
            relation: &str,
        ) {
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
            let (socket, _) = connect_async(self.url.as_str()).await.unwrap();
            socket
        }

        async fn snapshot_section(&self, id: DocumentId, section: &str) -> Option<Value> {
            self.state
                .dependencies
                .document_repository
                .load_document(id)
                .await
                .unwrap()
                .unwrap()
                .document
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
        .map(|request| serde_json::from_value(request).unwrap())
        {
            process_ws_message(state, document_id, request, Some(actor), true)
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
        assert!(cookie.contains("Max-Age=2592000"));
        assert!(cookie.contains("Secure"));
        let session_id = cookie
            .split(';')
            .next()
            .unwrap()
            .strip_prefix("session=")
            .unwrap();
        assert_eq!(
            session_repository
                .get_user_id(&hash_session_token(session_id))
                .await
                .unwrap(),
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
    // in, seeds the demo workspace once, and rejects any later attempt.
    #[tokio::test]
    async fn first_visitor_creates_the_admin_account_and_workspace() {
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
        assert_eq!(index.len(), 1);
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
        let invitation_id =
            InvitationId::parse(created["invitation"]["id"].as_str().unwrap()).unwrap();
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
        let cancelled_id =
            InvitationId::parse(created["invitation"]["id"].as_str().unwrap()).unwrap();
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

    // FR-AUTH-012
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
                .create_session(&hash_session_token(token), user.id)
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

        let mut headers = axum::http::HeaderMap::new();
        headers.insert(COOKIE, "theme=dark; session=this-device".parse().unwrap());
        let response = logout(State(state.clone()), headers).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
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
        let response = logout(State(state.clone()), axum::http::HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
    }

    // FR-MEMBER-007
    #[tokio::test]
    async fn the_last_administrator_keeps_the_role_and_the_account() {
        let state = test_state();
        grant_admin_relations(&state).await;
        let users = &state.dependencies.user_repository;
        crate::seed::seed_roles(users.as_ref()).await.unwrap();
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
                .get_user_id(&hash_session_token(&carol_token))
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
            .create_session("bob-session-hash", bob_id)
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
                .get_user_id("bob-session-hash")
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
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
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
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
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
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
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
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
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
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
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
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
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
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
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
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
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
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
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
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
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
            create_document_with_id_service(&state, &author, properties.clone(), Some(random))
                .await,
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

    fn batch_clone(
        id: DocumentId,
        source_id: DocumentId,
        properties: Value,
    ) -> DocumentBatchOperation {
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

    async fn document_relations(
        state: &AppState,
        id: DocumentId,
    ) -> Vec<crate::auth::AccessRelation> {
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
            .document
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
    /// the stored document `id`.
    async fn edit_update(state: &AppState, id: DocumentId, name: &str, value: Value) -> Vec<u8> {
        let mut document = state
            .dependencies
            .document_repository
            .load_document(id)
            .await
            .unwrap()
            .unwrap()
            .document;
        let before = document.state_vector();
        document.set_property(name, &value).unwrap();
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
                .document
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
            .document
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
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(
            body["errors"][0]["message"],
            "Invalid update: not valid base64"
        );
        assert_eq!(stored_document_count(&state).await, 0);

        let response = execute_graphql(
            State(state.clone()),
            user.clone(),
            Json(request(&BASE64.encode(titled_update("Batch page")))),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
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
            let message = serde_json::from_value(request).unwrap();
            process_ws_message(&state, source.id, message, Some(author_id), true)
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
            copied.document.get_section("scratch").unwrap(),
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

        let message = serde_json::from_value(serde_json::json!({
            "type": "define_shape",
            "name": "page",
            "sections": { "title": "string" }
        }))
        .unwrap();
        let author = UserId::new();
        process_ws_message(&state, page.id, message, Some(author), true)
            .await
            .unwrap();
        let message = serde_json::from_value(serde_json::json!({
            "type": "set_section",
            "operation": { "section": "title", "value": "hello" }
        }))
        .unwrap();
        let editor = UserId::new();
        process_ws_message(&state, page.id, message, Some(editor), true)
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
    // clients can clear queued offline updates. Invalid messages are returned
    // as `{"type":"error","document_id":...,"message":"..."}`.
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
            let message = serde_json::from_value(request).unwrap();
            assert!(matches!(
                process_ws_message(&state, document.id, message, Some(UserId::new()), true).await,
                Ok(WsReply::BroadcastUpdate)
            ));
        }

        let message = serde_json::from_value(serde_json::json!({
            "type": "set_section",
            "operation": {
                "section": "title",
                "value": "hello"
            }
        }))
        .unwrap();
        assert!(matches!(
            process_ws_message(&state, document.id, message, Some(UserId::new()), true).await,
            Ok(WsReply::BroadcastUpdate)
        ));

        let message = serde_json::from_value(serde_json::json!({
            "type": "get_section",
            "section": "title"
        }))
        .unwrap();
        let Ok(WsReply::Direct(WsServerMessage::Section { value, .. })) =
            process_ws_message(&state, document.id, message, Some(UserId::new()), true).await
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

        let message = serde_json::from_value(serde_json::json!({
            "type": "awareness",
            "update": "AQIDBA=="
        }))
        .unwrap();
        process_ws_message(&state, document.id, message, Some(UserId::new()), true)
            .await
            .unwrap();
        let event = receiver.recv().await.unwrap();
        let AwarenessEvent::Update(update) = event else {
            panic!("expected an awareness update");
        };
        assert_eq!(update, "AQIDBA==");

        let request =
            serde_json::from_value(serde_json::json!({"type": "awareness_request"})).unwrap();
        process_ws_message(&state, document.id, request, Some(UserId::new()), true)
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

        send_binary_frame(&mut viewer, page.id, &[1, 2, 3]).await;
        assert_eq!(
            expect_error(&mut viewer).await["message"],
            json!("Forbidden")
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
            let message = serde_json::from_value(request).unwrap();
            process_ws_message(&state, document.id, message, Some(UserId::new()), true)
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
            initial_section_values(&loaded.document, &["displayName".to_string()]).unwrap();
        assert_eq!(initial_values.len(), 1);
        assert_eq!(initial_values[0].value, Some(serde_json::json!("Alice")));

        let mut loaded = state
            .dependencies
            .document_repository
            .load_document(document.id)
            .await
            .unwrap()
            .unwrap();
        let before = loaded.document.state_vector();
        loaded
            .document
            .set_section(&SetSection {
                section: "displayName".into(),
                value: serde_json::json!("Bob"),
            })
            .unwrap();
        let update = loaded.document.encode_state_since(&before);
        let event = persist_update(&state, document.id, UserId::new(), &update)
            .await
            .unwrap()
            .unwrap();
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
                .create_session(&hash_session_token(token), user.id)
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
            loaded.document.snapshot().unwrap().shape.unwrap().name,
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
        assert_eq!(
            expect_error(&mut socket).await["message"],
            json!("Forbidden")
        );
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
        assert_eq!(
            expect_error(&mut socket).await["message"],
            json!("Forbidden")
        );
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
        // update can never be applied.
        let mut socket = server.connect(&bob_token).await;
        let denied = subscribe_outcome(&mut socket, page.id, json!({"kind": "stream"})).await;
        assert_eq!(denied["type"], json!("error"));
        assert_eq!(denied["message"], json!("Document not found"));

        send_binary_frame(&mut socket, page.id, &offline_update).await;
        assert_eq!(
            expect_error(&mut socket).await["message"],
            json!("Forbidden")
        );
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
        assert_eq!(
            expect_error(&mut socket).await["message"],
            json!("Forbidden")
        );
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
        assert_eq!(
            expect_error(&mut socket).await["message"],
            json!("Forbidden")
        );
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
        // principal, so the write is rejected as forbidden.
        server
            .grant(&SubjectId::public(), "folder", PUBLIC_FOLDER, "editor")
            .await;
        let upgraded = next_text_of_type(&mut socket, "access_changed").await;
        assert_eq!(upgraded["relations"][0]["relation"], json!("editor"));

        send_binary_frame(&mut socket, page.id, &[3, 4]).await;
        assert_eq!(
            expect_error(&mut socket).await["message"],
            json!("Forbidden")
        );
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
            update_document_properties_service(
                &state,
                &member,
                page.id,
                json!({ "title": "Hacked" })
            )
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
            update_document_properties_service(
                &state,
                &member,
                page.id,
                json!({ "title": "Hacked" })
            )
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
            update_document_properties_service(
                &state,
                &member,
                page.id,
                json!({ "title": "Hacked" })
            )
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
            update_document_properties_service(
                &state,
                &member,
                page.id,
                json!({ "title": "Updated" })
            )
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
            relation.subject_id == SubjectId::role("admin")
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
}
