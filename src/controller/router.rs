use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        Extension, Path, Query, Request, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{
        HeaderValue, StatusCode,
        header::{COOKIE, SET_COOKIE},
    },
    middleware::{Next, from_fn_with_state},
    response::{IntoResponse, Response},
    routing::{get, patch, post, put},
};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use rand::distr::{Alphanumeric, SampleString};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{
    auth::{AccessControl, AccessLevel, DocumentMeta, Role},
    crdt::{CrdtDocument, PROPERTIES_SECTION, SectionType, SetSection},
    ports::repository::{DocumentSectionChange, DocumentSummary, DocumentUpdate},
    ports::{self, repository::AccountSummary},
};

const DEFAULT_PAGE_SIZE: u32 = 50;
const MAX_PAGE_SIZE: u32 = 100;
const WORKSPACE_FOLDER: &str = "workspace";
const WS_CHUNK_SIZE: usize = 256 * 1024;
const WS_CHUNK_HEADER_SIZE: usize = 40;
const MAX_WS_UPDATE_SIZE: usize = 256 * 1024 * 1024;
const WS_CHUNK_MAGIC: &[u8; 8] = b"YRSCHNK1";

pub struct Dependencies {
    pub account_repository: Arc<dyn ports::repository::AccountRepository>,
    pub document_repository: Arc<dyn ports::repository::DocumentRepository>,
    pub session_repository: Arc<dyn ports::repository::SessionRepository>,
    pub access_repository: Arc<dyn ports::repository::AccessRepository>,
}

pub fn router(dependencies: Dependencies) -> Router {
    let state = Arc::new(AppState {
        dependencies,
        updates: Mutex::new(HashMap::new()),
        awareness: Mutex::new(HashMap::new()),
    });

    Router::new()
        .route("/login", post(login))
        .route("/whoami", get(whoami))
        .route("/accounts", get(list_accounts).post(create_account))
        .route(
            "/accounts/{account_id}",
            patch(update_account).delete(delete_account),
        )
        .route("/users", get(list_users))
        .route("/users/{user_id}/activity", get(get_user_activity))
        .route("/users/{user_id}/documents", get(get_user_documents))
        .route(
            "/access/{object_type}/{object_id}",
            get(list_access_relations),
        )
        .route("/access/me", get(my_access_relations))
        .route(
            "/access/{object_type}/{object_id}/{subject_id}",
            put(set_access_relation).delete(delete_access_relation),
        )
        .route("/documents", get(list_documents).post(create_document))
        .route("/documents/{document_id}/access", get(document_access_info))
        .route(
            "/documents/{document_id}",
            get(get_document).delete(delete_document),
        )
        .route(
            "/documents/{document_id}/properties",
            patch(update_document_properties),
        )
        .route("/documents/{document_id}/restore", post(restore_document))
        .route(
            "/documents/{document_id}/activity",
            get(get_document_activity),
        )
        .route("/documents/{document_id}/events", get(list_document_events))
        .route("/ws", get(websocket))
        .layer(from_fn_with_state(state.clone(), recover_session))
        .with_state(state)
}

struct AppState {
    dependencies: Dependencies,
    updates: Mutex<HashMap<Uuid, broadcast::Sender<DocumentUpdate>>>,
    awareness: Mutex<HashMap<Uuid, broadcast::Sender<String>>>,
}

#[derive(serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WsClientMessage {
    Subscribe {
        document_id: Uuid,
        mode: WsSubscriptionMode,
    },
    Unsubscribe {
        document_id: Uuid,
        mode: WsSubscriptionMode,
    },
    DefineShape {
        #[serde(default)]
        document_id: Option<Uuid>,
        name: String,
        sections: HashMap<String, SectionType>,
    },
    SetSection {
        #[serde(default)]
        document_id: Option<Uuid>,
        operation: SetSection,
    },
    GetSection {
        #[serde(default)]
        document_id: Option<Uuid>,
        section: String,
    },
    Awareness {
        #[serde(default)]
        document_id: Option<Uuid>,
        update: String,
    },
    AwarenessRequest {
        #[serde(default)]
        document_id: Option<Uuid>,
    },
}

impl WsClientMessage {
    fn document_id(&self) -> Option<Uuid> {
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
        document_id: Uuid,
        section: String,
        present: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
    },
    Subscribed {
        document_id: Uuid,
        scope: String,
        last_event_id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        sections: Option<Vec<String>>,
    },
    DocumentEvent {
        document_id: Uuid,
        id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        actor_id: Option<String>,
        resync: bool,
    },
    SectionEvent {
        document_id: Uuid,
        id: i64,
        section: String,
        present: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
    },
    UpdateAck {
        document_id: Uuid,
        id: i64,
    },
    Awareness {
        document_id: Uuid,
        update: String,
    },
    AwarenessRequest {
        document_id: Uuid,
    },
    Error {
        #[serde(skip_serializing_if = "Option::is_none")]
        document_id: Option<Uuid>,
        message: String,
    },
}

enum WsReply {
    BroadcastUpdate,
    Direct(WsServerMessage),
    NoChange,
}

#[derive(Clone, serde::Serialize)]
pub struct AuthenticatedAccount {
    pub account_id: String,
    pub username: String,
    pub role: String,
}

impl AuthenticatedAccount {
    fn is_admin(&self) -> bool {
        self.role == "admin"
    }
}

#[derive(Clone)]
struct AccessPrincipal {
    subject_id: String,
    role: Role,
}

impl AccessPrincipal {
    fn from_extension(account: &Option<Extension<AuthenticatedAccount>>) -> Self {
        match account {
            Some(Extension(account)) => Self::from_account(account),
            None => Self {
                subject_id: crate::auth::PUBLIC_SUBJECT.to_string(),
                role: Role::Public,
            },
        }
    }

    fn from_account(account: &AuthenticatedAccount) -> Self {
        Self {
            subject_id: account.account_id.clone(),
            role: Role::parse(&account.role),
        }
    }

    fn is_admin(&self) -> bool {
        self.role.is_admin()
    }
}

#[derive(Serialize)]
struct Page<T> {
    items: Vec<T>,
    next_cursor: Option<String>,
}

#[derive(serde::Deserialize)]
struct PageQuery {
    before: Option<String>,
    limit: Option<u32>,
}

#[derive(serde::Deserialize)]
struct DocumentPageQuery {
    before: Option<String>,
    limit: Option<u32>,
    trash: Option<bool>,
    #[serde(flatten)]
    properties: BTreeMap<String, String>,
}

#[derive(Default, serde::Deserialize)]
struct CreateDocumentRequest {
    #[serde(default)]
    properties: BTreeMap<String, Value>,
}

#[derive(serde::Deserialize)]
struct CreateAccountRequest {
    username: String,
    password: String,
    #[serde(default)]
    role: Option<String>,
}

#[derive(serde::Deserialize)]
struct UpdateAccountRequest {
    username: Option<String>,
    password: Option<String>,
    #[serde(default)]
    role: Option<String>,
}

#[derive(serde::Deserialize)]
struct SetRelationRequest {
    relation: String,
}

#[derive(serde::Deserialize)]
struct UpdatePropertiesRequest {
    properties: BTreeMap<String, Value>,
}

#[derive(Serialize)]
struct DocumentEvent {
    id: i64,
    actor_id: String,
    created_at: chrono::DateTime<chrono::Utc>,
    update_base64: String,
}

async fn whoami(account: Option<Extension<AuthenticatedAccount>>) -> Response {
    match account {
        Some(Extension(account)) => Json(account).into_response(),
        None => StatusCode::UNAUTHORIZED.into_response(),
    }
}

async fn list_accounts(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
) -> Response {
    let Some(Extension(account)) = account else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if !account.is_admin() {
        return StatusCode::FORBIDDEN.into_response();
    }
    match state.dependencies.account_repository.list_accounts().await {
        Ok(accounts) => Json(accounts).into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to list accounts");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[derive(Serialize)]
struct DirectoryUser {
    id: String,
    username: String,
}

async fn list_users(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
) -> Response {
    if account.is_none() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let accounts = match state.dependencies.account_repository.list_accounts().await {
        Ok(accounts) => accounts,
        Err(error) => {
            tracing::error!(%error, "Failed to list users");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let member_ids = match state
        .dependencies
        .access_repository
        .list_workspace_member_ids(WORKSPACE_FOLDER)
        .await
    {
        Ok(member_ids) => member_ids.into_iter().collect::<HashSet<_>>(),
        Err(error) => {
            tracing::error!(%error, "Failed to list workspace members");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    Json(
        accounts
            .into_iter()
            .filter(|account| account.role == "admin" || member_ids.contains(&account.id))
            .map(|account| DirectoryUser {
                id: account.id,
                username: account.username,
            })
            .collect::<Vec<_>>(),
    )
    .into_response()
}

async fn create_account(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Json(payload): Json<CreateAccountRequest>,
) -> Response {
    let Some(Extension(account)) = account else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if !account.is_admin() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let username = payload.username.trim().to_string();
    if username.is_empty() {
        return (StatusCode::BAD_REQUEST, "Username must not be empty").into_response();
    }
    if payload.password.is_empty() {
        return (StatusCode::BAD_REQUEST, "Password must not be empty").into_response();
    }
    let role = payload.role.unwrap_or_else(|| "member".to_string());
    if role != "admin" && role != "member" {
        return (StatusCode::BAD_REQUEST, "Role must be admin or member").into_response();
    }
    let id = Uuid::new_v4().to_string();
    let account = ports::repository::Account::builder()
        .id(id.clone())
        .username(username.clone())
        .password(payload.password)
        .build()
        .with_role(&role);
    match state
        .dependencies
        .account_repository
        .create_account(&account)
        .await
    {
        Ok(()) => {
            if let Err(error) = state
                .dependencies
                .access_repository
                .set_relation(&id, "folder", WORKSPACE_FOLDER, "viewer")
                .await
            {
                tracing::warn!(
                    %error,
                    account_id = %id,
                    "Failed to grant the new account workspace access"
                );
            }
            (
                StatusCode::CREATED,
                Json(AccountSummary { id, username, role }),
            )
                .into_response()
        }
        Err(error) if error == "Username already exists" => {
            (StatusCode::CONFLICT, error).into_response()
        }
        Err(error) => {
            tracing::error!(%error, "Failed to create account");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn update_account(
    State(state): State<Arc<AppState>>,
    current: Option<Extension<AuthenticatedAccount>>,
    Path(account_id): Path<String>,
    Json(payload): Json<UpdateAccountRequest>,
) -> Response {
    let Some(Extension(current)) = current else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if payload.username.is_none() && payload.password.is_none() && payload.role.is_none() {
        return (StatusCode::BAD_REQUEST, "Nothing to update").into_response();
    }
    if current.account_id != account_id && !current.is_admin() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let existing = match state
        .dependencies
        .account_repository
        .get_account_by_id(&account_id)
        .await
    {
        Ok(Some(account)) => account,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to load account");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let username = match payload.username {
        Some(username) => {
            let username = username.trim().to_string();
            if username.is_empty() {
                return (StatusCode::BAD_REQUEST, "Username must not be empty").into_response();
            }
            username
        }
        None => existing.username.clone(),
    };
    let password_hash = match payload.password {
        Some(password) => {
            if password.is_empty() {
                return (StatusCode::BAD_REQUEST, "Password must not be empty").into_response();
            }
            ports::repository::Account::hash_password(&password)
        }
        None => existing.password_hash.clone(),
    };
    let role = match payload.role {
        Some(role) => {
            if !current.is_admin() {
                return StatusCode::FORBIDDEN.into_response();
            }
            if current.account_id == account_id {
                return (StatusCode::BAD_REQUEST, "You cannot change your own role")
                    .into_response();
            }
            if role != "admin" && role != "member" {
                return (StatusCode::BAD_REQUEST, "Role must be admin or member").into_response();
            }
            if existing.role == "admin" && role == "member" {
                match state.dependencies.account_repository.list_accounts().await {
                    Ok(accounts)
                        if accounts
                            .iter()
                            .filter(|account| account.role == "admin")
                            .count()
                            <= 1 =>
                    {
                        return (StatusCode::BAD_REQUEST, "At least one admin is required")
                            .into_response();
                    }
                    Ok(_) => {}
                    Err(error) => {
                        tracing::error!(%error, "Failed to list accounts");
                        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                    }
                }
            }
            role
        }
        None => existing.role.clone(),
    };
    let updated = ports::repository::Account {
        id: existing.id.clone(),
        username: username.clone(),
        password_hash,
        role: role.clone(),
    };
    match state
        .dependencies
        .account_repository
        .update_account(&updated)
        .await
    {
        Ok(()) => Json(AccountSummary {
            id: existing.id,
            username,
            role,
        })
        .into_response(),
        Err(error) if error == "Username already exists" => {
            (StatusCode::CONFLICT, error).into_response()
        }
        Err(error) => {
            tracing::error!(%error, "Failed to update account");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn delete_account(
    State(state): State<Arc<AppState>>,
    current: Option<Extension<AuthenticatedAccount>>,
    Path(account_id): Path<String>,
) -> Response {
    let Some(Extension(current)) = current else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if !current.is_admin() {
        return StatusCode::FORBIDDEN.into_response();
    }
    if current.account_id == account_id {
        return (
            StatusCode::BAD_REQUEST,
            "You cannot remove your own account",
        )
            .into_response();
    }
    let accounts = match state.dependencies.account_repository.list_accounts().await {
        Ok(accounts) => accounts,
        Err(error) => {
            tracing::error!(%error, "Failed to list accounts");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    if accounts.len() <= 1 {
        return (StatusCode::BAD_REQUEST, "At least one account is required").into_response();
    }
    if accounts
        .iter()
        .find(|account| account.id == account_id)
        .is_some_and(|account| account.role == "admin")
        && accounts
            .iter()
            .filter(|account| account.role == "admin")
            .count()
            <= 1
    {
        return (StatusCode::BAD_REQUEST, "At least one admin is required").into_response();
    }
    match state
        .dependencies
        .account_repository
        .delete_account(&account_id)
        .await
    {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to delete account");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn my_access_relations(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    match state
        .dependencies
        .access_repository
        .list_subject_relations(&principal.subject_id)
        .await
    {
        Ok(relations) => Json(relations).into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to list account relations");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn list_access_relations(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path((object_type, object_id)): Path<(String, String)>,
) -> Response {
    let Some(Extension(account)) = account else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if !account.is_admin() {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !valid_object_type(&object_type) {
        return (StatusCode::BAD_REQUEST, "Invalid object type").into_response();
    }
    match state
        .dependencies
        .access_repository
        .list_object_relations(&object_type, &object_id)
        .await
    {
        Ok(relations) => Json(relations).into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to list access relations");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn set_access_relation(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path((object_type, object_id, subject_id)): Path<(String, String, String)>,
    Json(payload): Json<SetRelationRequest>,
) -> Response {
    let Some(Extension(account)) = account else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if !account.is_admin() {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !valid_object_type(&object_type) {
        return (StatusCode::BAD_REQUEST, "Invalid object type").into_response();
    }
    if !matches!(payload.relation.as_str(), "viewer" | "editor" | "blocked") {
        return (StatusCode::BAD_REQUEST, "Invalid relation").into_response();
    }
    match state
        .dependencies
        .access_repository
        .set_relation(&subject_id, &object_type, &object_id, &payload.relation)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to set access relation");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn delete_access_relation(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path((object_type, object_id, subject_id)): Path<(String, String, String)>,
) -> Response {
    let Some(Extension(account)) = account else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if !account.is_admin() {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !valid_object_type(&object_type) {
        return (StatusCode::BAD_REQUEST, "Invalid object type").into_response();
    }
    match state
        .dependencies
        .access_repository
        .delete_relation(&subject_id, &object_type, &object_id)
        .await
    {
        Ok(_) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to delete access relation");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

fn valid_object_type(object_type: &str) -> bool {
    matches!(object_type, "document" | "folder")
}

fn folder_access(
    principal: &AccessPrincipal,
    relations: &[crate::auth::AccessRelation],
    key: &str,
) -> AccessLevel {
    AccessControl::new(principal.role, relations.to_vec(), []).folder_access(key)
}

async fn document_access_control(
    state: &AppState,
    principal: &AccessPrincipal,
    document: &ports::repository::DocumentSummary,
) -> Result<AccessControl, String> {
    let relations = if principal.is_admin() {
        Vec::new()
    } else {
        state
            .dependencies
            .access_repository
            .list_subject_relations(&principal.subject_id)
            .await?
    };
    let mut documents = vec![DocumentMeta::from_properties(
        document.id.to_string(),
        &document.properties,
    )];
    let mut visited = HashSet::new();
    visited.insert(document.id.to_string());
    let mut parent = documents[0].parent.clone();
    let mut depth = 0;
    while let Some(parent_id) = parent {
        if depth >= 16 || !visited.insert(parent_id.clone()) {
            break;
        }
        let Ok(parent_uuid) = Uuid::parse_str(&parent_id) else {
            break;
        };
        let Some(parent_document) = state
            .dependencies
            .document_repository
            .get_document_summary(parent_uuid)
            .await?
        else {
            break;
        };
        let meta = DocumentMeta::from_properties(
            parent_document.id.to_string(),
            &parent_document.properties,
        );
        parent = meta.parent.clone();
        documents.push(meta);
        depth += 1;
    }
    Ok(AccessControl::new(principal.role, relations, documents))
}

async fn document_access(
    state: &AppState,
    principal: &AccessPrincipal,
    document: &ports::repository::DocumentSummary,
) -> Result<AccessLevel, String> {
    let control = document_access_control(state, principal, document).await?;
    let access = control.document_access(&DocumentMeta::from_properties(
        document.id.to_string(),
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

async fn document_access_by_id(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: Uuid,
) -> Result<Option<AccessLevel>, String> {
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

fn forbidden() -> Response {
    StatusCode::FORBIDDEN.into_response()
}

#[derive(Serialize)]
struct DocumentAccessInfo {
    read: bool,
    write: bool,
    deleted_at: Option<chrono::DateTime<chrono::Utc>>,
}

async fn document_access_info(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path(document_id): Path<Uuid>,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    let document = match state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await
    {
        Ok(Some(document)) => document,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to load document");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    match document_access(&state, &principal, &document).await {
        Ok(access) if access.can_read() => Json(DocumentAccessInfo {
            read: true,
            write: access.can_write(),
            deleted_at: document.deleted_at,
        })
        .into_response(),
        Ok(_) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to evaluate document access");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn get_document(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path(document_id): Path<Uuid>,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    match document_access_by_id(&state, &principal, document_id).await {
        Ok(Some(access)) if access.can_read() => {}
        Ok(Some(_)) | Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to evaluate document access");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    match state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await
    {
        Ok(Some(document)) => Json(document).into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to load document");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[derive(Serialize)]
struct ActivityPerson {
    id: String,
    username: Option<String>,
}

#[derive(Serialize)]
struct DocumentActivityInfo {
    author: Option<ActivityPerson>,
    author_at: Option<chrono::DateTime<chrono::Utc>>,
    last_editor: Option<ActivityPerson>,
    last_editor_at: Option<chrono::DateTime<chrono::Utc>>,
    deleted_by: Option<ActivityPerson>,
    deleted_at: Option<chrono::DateTime<chrono::Utc>>,
}

async fn resolve_activity_person(state: &AppState, id: Option<String>) -> Option<ActivityPerson> {
    let id = id?;
    let username = state
        .dependencies
        .account_repository
        .get_account_by_id(&id)
        .await
        .ok()
        .flatten()
        .map(|account| account.username);
    Some(ActivityPerson { id, username })
}

async fn get_document_activity(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path(document_id): Path<Uuid>,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    match document_access_by_id(&state, &principal, document_id).await {
        Ok(Some(access)) if access.can_read() => {}
        Ok(Some(_)) | Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to evaluate document access");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    let summary = match state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await
    {
        Ok(Some(summary)) => summary,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to load document");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let activity = match state
        .dependencies
        .document_repository
        .get_document_activity(document_id)
        .await
    {
        Ok(Some(activity)) => activity,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to load document activity");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    Json(DocumentActivityInfo {
        author: resolve_activity_person(&state, activity.author_id).await,
        author_at: activity.author_at,
        last_editor: resolve_activity_person(&state, activity.last_editor_id).await,
        last_editor_at: activity.last_editor_at,
        deleted_by: resolve_activity_person(&state, summary.deleted_by).await,
        deleted_at: summary.deleted_at,
    })
    .into_response()
}

#[derive(Serialize)]
struct UserActivityEntry {
    document: DocumentSummary,
    last_activity_at: chrono::DateTime<chrono::Utc>,
    activity_count: i64,
}

async fn get_user_activity(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path(user_id): Path<String>,
    Query(query): Query<PageQuery>,
) -> Response {
    if account.is_none() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let principal = AccessPrincipal::from_extension(&account);
    let before = match query.before.as_deref().map(str::parse).transpose() {
        Ok(before) => before,
        Err(_) => return (StatusCode::BAD_REQUEST, "Invalid activity cursor").into_response(),
    };
    let limit = page_size(query.limit);
    let mut activity = match state
        .dependencies
        .document_repository
        .list_user_activity(&user_id, before, i64::from(limit) * 4 + 1)
        .await
    {
        Ok(activity) => activity,
        Err(error) => {
            tracing::error!(%error, %user_id, "Failed to list member activity");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let readable = match filter_readable_documents(
        &state,
        &principal,
        activity
            .iter()
            .map(|entry| entry.document.clone())
            .collect(),
    )
    .await
    {
        Ok(documents) => documents,
        Err(error) => {
            tracing::error!(%error, "Failed to load access relations");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let allowed = readable
        .into_iter()
        .map(|document| document.id)
        .collect::<HashSet<_>>();
    activity.retain(|entry| allowed.contains(&entry.document.id));
    let has_more = activity.len() > limit as usize;
    activity.truncate(limit as usize);
    let next_cursor = has_more
        .then(|| activity.last().map(|entry| entry.last_event_id.to_string()))
        .flatten();
    Json(Page {
        items: activity
            .into_iter()
            .map(|entry| UserActivityEntry {
                document: entry.document,
                last_activity_at: entry.last_activity_at,
                activity_count: entry.activity_count,
            })
            .collect::<Vec<_>>(),
        next_cursor,
    })
    .into_response()
}

async fn get_user_documents(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path(user_id): Path<String>,
    Query(query): Query<PageQuery>,
) -> Response {
    if account.is_none() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let principal = AccessPrincipal::from_extension(&account);
    let before = match parse_created_document_cursor(query.before.as_deref()) {
        Ok(before) => before,
        Err(()) => return (StatusCode::BAD_REQUEST, "Invalid document cursor").into_response(),
    };
    let limit = page_size(query.limit);
    let mut documents = match state
        .dependencies
        .document_repository
        .list_documents_created_by(&user_id, before, i64::from(limit) * 4 + 1)
        .await
    {
        Ok(documents) => documents,
        Err(error) => {
            tracing::error!(%error, %user_id, "Failed to list member documents");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    documents = match filter_readable_documents(&state, &principal, documents).await {
        Ok(documents) => documents,
        Err(error) => {
            tracing::error!(%error, "Failed to load access relations");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let has_more = documents.len() > limit as usize;
    documents.truncate(limit as usize);
    let next_cursor = has_more
        .then(|| {
            documents.last().map(|document| {
                format!("{}|{}", document.created_at.to_rfc3339(), document.id)
            })
        })
        .flatten();
    Json(Page {
        items: documents,
        next_cursor,
    })
    .into_response()
}

async fn create_document(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    body: Bytes,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    let properties = if body.is_empty() {
        BTreeMap::new()
    } else {
        match serde_json::from_slice::<CreateDocumentRequest>(&body) {
            Ok(request) => request.properties,
            Err(error) => {
                return (
                    StatusCode::BAD_REQUEST,
                    format!("Invalid request body: {error}"),
                )
                    .into_response();
            }
        }
    };
    if properties.keys().any(|key| key.trim().is_empty()) {
        return (StatusCode::BAD_REQUEST, "Property names must not be empty").into_response();
    }
    let properties = Value::Object(properties.into_iter().collect());
    let content_type = properties
        .get("content_type")
        .and_then(Value::as_str)
        .unwrap_or("");
    if content_type == "workspace-index" {
        if !principal.is_admin() {
            return forbidden();
        }
    } else if let Some(folder) = properties.get("folder").and_then(Value::as_str) {
        if !principal.is_admin() {
            let relations = match state
                .dependencies
                .access_repository
                .list_subject_relations(&principal.subject_id)
                .await
            {
                Ok(relations) => relations,
                Err(error) => {
                    tracing::error!(%error, "Failed to load access relations");
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            };
            if !folder_access(&principal, &relations, folder).can_write() {
                return forbidden();
            }
        }
    } else if let Some(parent) = properties.get("parent").and_then(Value::as_str) {
        let parent_id = match Uuid::parse_str(parent) {
            Ok(id) => id,
            Err(_) => return (StatusCode::BAD_REQUEST, "Invalid parent").into_response(),
        };
        match document_access_by_id(&state, &principal, parent_id).await {
            Ok(Some(access)) if access.can_write() => {}
            Ok(Some(access)) if access.can_read() => return forbidden(),
            Ok(Some(_)) | Ok(None) => return StatusCode::NOT_FOUND.into_response(),
            Err(error) => {
                tracing::error!(%error, "Failed to evaluate parent access");
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    } else if !principal.is_admin() {
        return forbidden();
    }
    match state
        .dependencies
        .document_repository
        .create_document(&properties)
        .await
    {
        Ok(document) => (StatusCode::CREATED, Json(document)).into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to create document");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn update_document_properties(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path(document_id): Path<Uuid>,
    body: Bytes,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    if body.is_empty() {
        return (StatusCode::BAD_REQUEST, "Request body is required").into_response();
    }
    let request = match serde_json::from_slice::<UpdatePropertiesRequest>(&body) {
        Ok(request) => request,
        Err(error) => {
            return (
                StatusCode::BAD_REQUEST,
                format!("Invalid request body: {error}"),
            )
                .into_response();
        }
    };
    if request.properties.is_empty() {
        return (StatusCode::BAD_REQUEST, "At least one property is required").into_response();
    }
    if request.properties.keys().any(|key| key.trim().is_empty()) {
        return (StatusCode::BAD_REQUEST, "Property names must not be empty").into_response();
    }
    let properties = Value::Object(request.properties.into_iter().collect());
    match document_access_by_id(&state, &principal, document_id).await {
        Ok(Some(access)) if access.can_write() => {}
        Ok(Some(access)) if access.can_read() => return forbidden(),
        Ok(Some(_)) | Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to evaluate document access");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    if let Some(folder) = properties.get("folder").and_then(Value::as_str)
        && !principal.is_admin()
    {
        let relations = match state
            .dependencies
            .access_repository
            .list_subject_relations(&principal.subject_id)
            .await
        {
            Ok(relations) => relations,
            Err(error) => {
                tracing::error!(%error, "Failed to load access relations");
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        };
        if !folder_access(&principal, &relations, folder).can_write() {
            return forbidden();
        }
    }
    match state
        .dependencies
        .document_repository
        .update_document_properties(document_id, &properties)
        .await
    {
        Ok(Some(document)) => Json(document).into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, %document_id, "Failed to update document properties");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn delete_document(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path(document_id): Path<Uuid>,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    match document_access_by_id(&state, &principal, document_id).await {
        Ok(Some(access)) if access.can_write() => {}
        Ok(Some(access)) if access.can_read() => return forbidden(),
        Ok(Some(_)) | Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to evaluate document access");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    match state
        .dependencies
        .document_repository
        .delete_document(document_id, &principal.subject_id)
        .await
    {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, %document_id, "Failed to trash document");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn restore_document(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path(document_id): Path<Uuid>,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    let document = match state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await
    {
        Ok(Some(document)) => document,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to load document");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    // A trashed document is reported read-only for editing, but restoring it
    // still requires the underlying write grant. Callers without read access
    // get the same not-found answer as a missing document.
    match document_access_control(&state, &principal, &document).await {
        Ok(control) => {
            let access = control.document_access(&DocumentMeta::from_properties(
                document.id.to_string(),
                &document.properties,
            ));
            if !access.can_write() {
                return if access.can_read() {
                    forbidden()
                } else {
                    StatusCode::NOT_FOUND.into_response()
                };
            }
        }
        Err(error) => {
            tracing::error!(%error, "Failed to evaluate document access");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    match state
        .dependencies
        .document_repository
        .restore_document(document_id)
        .await
    {
        Ok(Some(document)) => Json(document).into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, %document_id, "Failed to restore document");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn list_documents(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Query(query): Query<DocumentPageQuery>,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    if query.properties.keys().any(|key| key.trim().is_empty()) {
        return (StatusCode::BAD_REQUEST, "Property names must not be empty").into_response();
    }
    let before = match parse_uuid_cursor(query.before.as_deref()) {
        Ok(before) => before,
        Err(()) => return (StatusCode::BAD_REQUEST, "Invalid document cursor").into_response(),
    };
    let limit = page_size(query.limit);
    let mut documents = match state
        .dependencies
        .document_repository
        .list_documents(
            before,
            i64::from(limit) * 4 + 1,
            &query.properties,
            query.trash.unwrap_or(false),
        )
        .await
    {
        Ok(documents) => documents,
        Err(error) => {
            tracing::error!(%error, "Failed to list documents");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    documents = match filter_readable_documents(&state, &principal, documents).await {
        Ok(documents) => documents,
        Err(error) => {
            tracing::error!(%error, "Failed to load access relations");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let has_more = documents.len() > limit as usize;
    documents.truncate(limit as usize);
    let next_cursor = has_more
        .then(|| documents.last().map(|document| document.id.to_string()))
        .flatten();
    Json(Page {
        items: documents,
        next_cursor,
    })
    .into_response()
}

/// Filters documents the principal is allowed to read. Admin accounts bypass
/// the relation graph.
async fn filter_readable_documents(
    state: &AppState,
    principal: &AccessPrincipal,
    mut documents: Vec<ports::repository::DocumentSummary>,
) -> Result<Vec<ports::repository::DocumentSummary>, String> {
    if principal.is_admin() {
        return Ok(documents);
    }
    let relations = state
        .dependencies
        .access_repository
        .list_subject_relations(&principal.subject_id)
        .await?;
    let control = AccessControl::new(
        principal.role,
        relations,
        documents
            .iter()
            .map(|document| {
                DocumentMeta::from_properties(document.id.to_string(), &document.properties)
            })
            .collect::<Vec<_>>(),
    );
    documents.retain(|document| {
        control.can_read_document(&DocumentMeta::from_properties(
            document.id.to_string(),
            &document.properties,
        ))
    });
    Ok(documents)
}

async fn list_document_events(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path(document_id): Path<Uuid>,
    Query(query): Query<PageQuery>,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    match document_access_by_id(&state, &principal, document_id).await {
        Ok(Some(access)) if access.can_read() => {}
        Ok(Some(_)) | Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to evaluate document access");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    let before = match query.before.as_deref().map(str::parse).transpose() {
        Ok(before) => before,
        Err(_) => return (StatusCode::BAD_REQUEST, "Invalid event cursor").into_response(),
    };
    let limit = page_size(query.limit);
    let mut events = match state
        .dependencies
        .document_repository
        .list_updates(document_id, before, i64::from(limit) + 1)
        .await
    {
        Ok(Some(events)) => events,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, %document_id, "Failed to list document events");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let has_more = events.len() > limit as usize;
    events.truncate(limit as usize);
    let next_cursor = has_more
        .then(|| events.last().map(|event| event.id.to_string()))
        .flatten();
    let items = events
        .into_iter()
        .map(|event| DocumentEvent {
            id: event.id,
            actor_id: event.actor_id,
            created_at: event.created_at,
            update_base64: BASE64.encode(event.update),
        })
        .collect();
    Json(Page { items, next_cursor }).into_response()
}

fn page_size(requested: Option<u32>) -> u32 {
    requested
        .unwrap_or(DEFAULT_PAGE_SIZE)
        .clamp(1, MAX_PAGE_SIZE)
}

fn parse_uuid_cursor(cursor: Option<&str>) -> Result<Option<Uuid>, ()> {
    cursor.map(str::parse).transpose().map_err(|_| ())
}

fn parse_created_document_cursor(
    cursor: Option<&str>,
) -> Result<Option<(chrono::DateTime<chrono::Utc>, Uuid)>, ()> {
    let Some(cursor) = cursor else {
        return Ok(None);
    };
    let (created_at, id) = cursor.split_once('|').ok_or(())?;
    let created_at = chrono::DateTime::parse_from_rfc3339(created_at)
        .map_err(|_| ())?
        .with_timezone(&chrono::Utc);
    let id = Uuid::parse_str(id).map_err(|_| ())?;
    Ok(Some((created_at, id)))
}

const ACCESS_CHECK_INTERVAL: Duration = Duration::from_secs(5);
const DOCUMENT_ID_BYTES: usize = 16;

struct Subscription {
    document_id: Uuid,
    mode: WsSubscriptionMode,
    can_write: bool,
    last_access_check: Instant,
    task: tokio::task::JoinHandle<()>,
}

enum HubEvent {
    Update {
        document_id: Uuid,
        mode: WsSubscriptionMode,
        event: DocumentUpdate,
    },
    Awareness {
        document_id: Uuid,
        update: String,
    },
    Resync {
        document_id: Uuid,
        mode: WsSubscriptionMode,
    },
}

async fn websocket(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    ws: WebSocketUpgrade,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    let actor_id = account
        .as_ref()
        .map(|Extension(account)| account.account_id.clone())
        .unwrap_or_else(|| "anonymous".to_string());
    ws.max_message_size(DOCUMENT_ID_BYTES + WS_CHUNK_SIZE + WS_CHUNK_HEADER_SIZE)
        .max_frame_size(DOCUMENT_ID_BYTES + WS_CHUNK_SIZE + WS_CHUNK_HEADER_SIZE)
        .on_upgrade(move |socket| websocket_session(socket, state, principal, actor_id))
        .into_response()
}

async fn websocket_session(
    mut socket: WebSocket,
    state: Arc<AppState>,
    principal: AccessPrincipal,
    actor_id: String,
) {
    let (events_tx, mut events_rx) = tokio::sync::mpsc::channel::<HubEvent>(512);
    let mut subscriptions: HashMap<(Uuid, WsSubscriptionMode), Subscription> = HashMap::new();
    let mut assemblers: HashMap<Uuid, UpdateAssembler> = HashMap::new();
    let mut access_timer = tokio::time::interval(ACCESS_CHECK_INTERVAL);
    let result: Result<(), String> = loop {
        tokio::select! {
            incoming = socket.recv() => {
                let Some(incoming) = incoming else { break Ok(()) };
                match incoming {
                    Ok(Message::Text(text)) => {
                        let message: WsClientMessage = match serde_json::from_str(text.as_str()) {
                            Ok(message) => message,
                            Err(error) => {
                                if send_error(&mut socket, None, format!("Invalid message: {error}")).await.is_err() {
                                    break Ok(());
                                }
                                continue;
                            }
                        };
                        match message {
                            WsClientMessage::Subscribe { document_id, mode } => {
                                if let Err(error) = activate_subscription(
                                    &state,
                                    &mut socket,
                                    &principal,
                                    &events_tx,
                                    &mut subscriptions,
                                    document_id,
                                    mode,
                                )
                                .await
                                    && send_error(&mut socket, Some(document_id), error).await.is_err()
                                {
                                    break Ok(());
                                }
                            }
                            WsClientMessage::Unsubscribe { document_id, mode } => {
                                if let Some(subscription) = subscriptions.remove(&(document_id, mode)) {
                                    subscription.task.abort();
                                }
                                if !subscriptions.values().any(|subscription| subscription.document_id == document_id) {
                                    assemblers.remove(&document_id);
                                }
                            }
                            command => {
                                let command_document_id = command.document_id();
                                if let Err(error) = handle_ws_command(
                                    &state,
                                    &mut socket,
                                    &principal,
                                    &mut subscriptions,
                                    &actor_id,
                                    command,
                                )
                                .await
                                    && send_error(&mut socket, command_document_id, error).await.is_err()
                                {
                                    break Ok(());
                                }
                            }
                        }
                    }
                    Ok(Message::Binary(frame)) => {
                        if frame.len() < DOCUMENT_ID_BYTES {
                            if send_error(&mut socket, None, "Missing document id in binary frame".to_string()).await.is_err() {
                                break Ok(());
                            }
                            continue;
                        }
                        let document_id = match Uuid::from_slice(&frame[..DOCUMENT_ID_BYTES]) {
                            Ok(document_id) => document_id,
                            Err(error) => {
                                if send_error(&mut socket, None, format!("Invalid document id: {error}")).await.is_err() {
                                    break Ok(());
                                }
                                continue;
                            }
                        };
                        let has_writable_mode = subscriptions.values().any(|subscription| {
                            subscription.document_id == document_id
                                && subscription.mode.accepts_writes()
                        });
                        if !has_writable_mode {
                            if send_error(&mut socket, Some(document_id), "Forbidden".to_string()).await.is_err() {
                                break Ok(());
                            }
                            assemblers.remove(&document_id);
                            continue;
                        }
                        match revalidate_write_access(&state, &principal, document_id, &mut subscriptions).await {
                            Ok(true) => {}
                            Ok(false) => {
                                if send_error(&mut socket, Some(document_id), "Forbidden".to_string()).await.is_err() {
                                    break Ok(());
                                }
                                assemblers.remove(&document_id);
                                continue;
                            }
                            Err(error) => {
                                if send_error(&mut socket, Some(document_id), error).await.is_err() {
                                    break Ok(());
                                }
                                assemblers.remove(&document_id);
                                continue;
                            }
                        }
                        let assembler = assemblers.entry(document_id).or_default();
                        match assembler.push(&frame[DOCUMENT_ID_BYTES..]) {
                            Ok(Some(update)) => {
                                match persist_update(&state, document_id, &actor_id, &update).await {
                                    Ok(Some(event)) => {
                                        if send_ws_message(
                                            &mut socket,
                                            &WsServerMessage::UpdateAck {
                                                document_id,
                                                id: event.id,
                                            },
                                        )
                                        .await
                                        .is_err()
                                        {
                                            break Ok(());
                                        }
                                    }
                                    Ok(None) => {}
                                    Err(message) => {
                                        if send_error(&mut socket, Some(document_id), message).await.is_err() {
                                            break Ok(());
                                        }
                                    }
                                }
                            }
                            Ok(None) => {}
                            Err(message) => {
                                if send_error(&mut socket, Some(document_id), message).await.is_err() {
                                    break Ok(());
                                }
                            }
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
                if let Err(error) = deliver_hub_event(&state, &mut socket, event).await {
                    tracing::debug!(%error, "WebSocket send failed");
                    break Ok(());
                }
            }
            _ = access_timer.tick() => {
                if let Err(error) = revalidate_subscriptions(&state, &mut socket, &principal, &mut subscriptions).await {
                    tracing::debug!(%error, "WebSocket access revalidation failed");
                    break Ok(());
                }
            }
        }
    };
    for subscription in subscriptions.values() {
        subscription.task.abort();
    }
    if let Err(error) = result {
        tracing::debug!(%error, "WebSocket session ended");
    }
}

async fn activate_subscription(
    state: &AppState,
    socket: &mut WebSocket,
    principal: &AccessPrincipal,
    events_tx: &tokio::sync::mpsc::Sender<HubEvent>,
    subscriptions: &mut HashMap<(Uuid, WsSubscriptionMode), Subscription>,
    document_id: Uuid,
    mode: WsSubscriptionMode,
) -> Result<(), String> {
    if let WsSubscriptionMode::Sections { sections } = &mode {
        if sections.is_empty() {
            return Err("At least one section is required".to_string());
        }
        if sections.iter().any(|section| section.trim().is_empty()) {
            return Err("Section name must not be empty".to_string());
        }
    }
    let access = match document_access_by_id(state, principal, document_id).await? {
        Some(access) if access.can_read() => access,
        _ => return Err("Document not found".to_string()),
    };
    let key = (document_id, mode.clone());
    if subscriptions.contains_key(&key) {
        return Ok(());
    }
    let loaded = state
        .dependencies
        .document_repository
        .load_document(document_id)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    let updates = subscribe_updates(state, document_id)?;
    let awareness = subscribe_awareness(state, document_id)?;
    let task = spawn_subscription_task(
        events_tx.clone(),
        document_id,
        mode.clone(),
        updates,
        awareness,
    );
    subscriptions.insert(
        key,
        Subscription {
            document_id,
            mode: mode.clone(),
            can_write: access.can_write(),
            last_access_check: Instant::now(),
            task,
        },
    );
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
    document_id: Uuid,
    mode: WsSubscriptionMode,
    mut updates: broadcast::Receiver<DocumentUpdate>,
    mut awareness: broadcast::Receiver<String>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let relay_awareness = mode.accepts_writes();
        loop {
            tokio::select! {
                event = updates.recv() => match event {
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
                message = awareness.recv(), if relay_awareness => match message {
                    Ok(update) => {
                        if events
                            .send(HubEvent::Awareness { document_id, update })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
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
) -> Result<(), String> {
    match event {
        HubEvent::Update {
            document_id,
            mode,
            event,
        } => match mode {
            WsSubscriptionMode::Stream => send_doc_update(socket, document_id, &event.update).await,
            WsSubscriptionMode::Document => {
                send_ws_message(
                    socket,
                    &WsServerMessage::DocumentEvent {
                        document_id,
                        id: event.id,
                        actor_id: Some(event.actor_id),
                        resync: false,
                    },
                )
                .await?;
                send_doc_update(socket, document_id, &event.update).await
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
        HubEvent::Awareness {
            document_id,
            update,
        } => {
            send_ws_message(
                socket,
                &WsServerMessage::Awareness {
                    document_id,
                    update,
                },
            )
            .await
        }
        HubEvent::Resync { document_id, mode } => {
            let loaded = state
                .dependencies
                .document_repository
                .load_document(document_id)
                .await?
                .ok_or_else(|| "Document not found".to_string())?;
            match mode {
                WsSubscriptionMode::Stream => {
                    send_doc_update(socket, document_id, &loaded.document.encode_state()).await
                }
                WsSubscriptionMode::Document => {
                    send_ws_message(
                        socket,
                        &WsServerMessage::DocumentEvent {
                            document_id,
                            id: loaded.last_event_id,
                            actor_id: None,
                            resync: true,
                        },
                    )
                    .await?;
                    send_doc_update(socket, document_id, &loaded.document.encode_state()).await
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
    }
}

async fn handle_ws_command(
    state: &AppState,
    socket: &mut WebSocket,
    principal: &AccessPrincipal,
    subscriptions: &mut HashMap<(Uuid, WsSubscriptionMode), Subscription>,
    actor_id: &str,
    message: WsClientMessage,
) -> Result<(), String> {
    let document_id = message
        .document_id()
        .ok_or_else(|| "Message is missing document_id".to_string())?;
    if !subscriptions
        .values()
        .any(|subscription| subscription.document_id == document_id)
    {
        return Err("Subscribe to the document before sending commands".to_string());
    }
    let is_write = matches!(
        message,
        WsClientMessage::DefineShape { .. } | WsClientMessage::SetSection { .. }
    );
    if is_write && !revalidate_write_access(state, principal, document_id, subscriptions).await? {
        return Err("Forbidden".to_string());
    }
    match process_ws_message(state, document_id, message, actor_id, is_write).await? {
        WsReply::Direct(message) => send_ws_message(socket, &message).await,
        WsReply::BroadcastUpdate | WsReply::NoChange => Ok(()),
    }
}

async fn revalidate_write_access(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: Uuid,
    subscriptions: &mut HashMap<(Uuid, WsSubscriptionMode), Subscription>,
) -> Result<bool, String> {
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

async fn revalidate_subscriptions(
    state: &AppState,
    socket: &mut WebSocket,
    principal: &AccessPrincipal,
    subscriptions: &mut HashMap<(Uuid, WsSubscriptionMode), Subscription>,
) -> Result<(), String> {
    let document_ids = subscriptions
        .values()
        .map(|subscription| subscription.document_id)
        .collect::<HashSet<_>>();
    for document_id in document_ids {
        match document_access_by_id(state, principal, document_id).await? {
            Some(access) if access.can_read() => {
                for subscription in subscriptions
                    .values_mut()
                    .filter(|subscription| subscription.document_id == document_id)
                {
                    subscription.can_write = access.can_write();
                    subscription.last_access_check = Instant::now();
                }
            }
            _ => {
                let keys = subscriptions
                    .iter()
                    .filter(|(_, subscription)| subscription.document_id == document_id)
                    .map(|(key, _)| key.clone())
                    .collect::<Vec<_>>();
                for key in keys {
                    if let Some(subscription) = subscriptions.remove(&key) {
                        subscription.task.abort();
                    }
                }
                send_error(socket, Some(document_id), "Forbidden".to_string()).await?;
            }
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

fn section_event(document_id: Uuid, id: i64, change: DocumentSectionChange) -> WsServerMessage {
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
    document_id: Uuid,
    message: WsClientMessage,
    actor_id: &str,
    can_write: bool,
) -> Result<WsReply, String> {
    if !can_write
        && matches!(
            &message,
            WsClientMessage::DefineShape { .. } | WsClientMessage::SetSection { .. }
        )
    {
        return Err("Forbidden".to_string());
    }
    if let WsClientMessage::Awareness { update, .. } = &message {
        publish_awareness(state, document_id, update.clone())?;
        return Ok(WsReply::NoChange);
    }
    if matches!(&message, WsClientMessage::AwarenessRequest { .. }) {
        publish_awareness_request(state, document_id)?;
        return Ok(WsReply::NoChange);
    }
    if matches!(
        &message,
        WsClientMessage::Subscribe { .. } | WsClientMessage::Unsubscribe { .. }
    ) {
        return Err("Invalid subscription command".to_string());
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
            return Err("Invalid subscription command".to_string());
        }
        WsClientMessage::Awareness { .. } | WsClientMessage::AwarenessRequest { .. } => {
            return Err("Invalid awareness command".to_string());
        }
    }

    if before == loaded.document.state_vector() {
        return Ok(WsReply::NoChange);
    }
    let update = loaded.document.encode_state_since(&before);
    persist_update(state, document_id, actor_id, &update).await?;
    Ok(WsReply::BroadcastUpdate)
}

async fn persist_update(
    state: &AppState,
    document_id: Uuid,
    actor_id: &str,
    update: &[u8],
) -> Result<Option<DocumentUpdate>, String> {
    let event = state
        .dependencies
        .document_repository
        .append_update(document_id, actor_id, update)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    publish_update(state, document_id, event.clone())?;
    Ok(Some(event))
}

fn subscribe_updates(
    state: &AppState,
    document_id: Uuid,
) -> Result<broadcast::Receiver<DocumentUpdate>, String> {
    let mut channels = state
        .updates
        .lock()
        .map_err(|error| format!("Update channels unavailable: {error}"))?;
    Ok(channels
        .entry(document_id)
        .or_insert_with(|| broadcast::channel(256).0)
        .subscribe())
}

fn publish_update(
    state: &AppState,
    document_id: Uuid,
    update: DocumentUpdate,
) -> Result<(), String> {
    let mut channels = state
        .updates
        .lock()
        .map_err(|error| format!("Update channels unavailable: {error}"))?;
    let sender = channels
        .entry(document_id)
        .or_insert_with(|| broadcast::channel(256).0);
    let _ = sender.send(update);
    Ok(())
}

fn subscribe_awareness(
    state: &AppState,
    document_id: Uuid,
) -> Result<broadcast::Receiver<String>, String> {
    let mut channels = state
        .awareness
        .lock()
        .map_err(|error| format!("Awareness channels unavailable: {error}"))?;
    Ok(channels
        .entry(document_id)
        .or_insert_with(|| broadcast::channel(256).0)
        .subscribe())
}

fn publish_awareness(state: &AppState, document_id: Uuid, update: String) -> Result<(), String> {
    let message = serde_json::to_string(&WsServerMessage::Awareness {
        document_id,
        update,
    })
    .map_err(|error| format!("Could not encode awareness: {error}"))?;
    broadcast_awareness(state, document_id, message)
}

fn publish_awareness_request(state: &AppState, document_id: Uuid) -> Result<(), String> {
    let message = serde_json::to_string(&WsServerMessage::AwarenessRequest { document_id })
        .map_err(|error| format!("Could not encode awareness request: {error}"))?;
    broadcast_awareness(state, document_id, message)
}

fn broadcast_awareness(state: &AppState, document_id: Uuid, message: String) -> Result<(), String> {
    let mut channels = state
        .awareness
        .lock()
        .map_err(|error| format!("Awareness channels unavailable: {error}"))?;
    let sender = channels
        .entry(document_id)
        .or_insert_with(|| broadcast::channel(256).0);
    let _ = sender.send(message);
    Ok(())
}

async fn send_doc_update(
    socket: &mut WebSocket,
    document_id: Uuid,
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

    let transfer_id = Uuid::new_v4();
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
    id: Uuid,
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
        if !frame.starts_with(WS_CHUNK_MAGIC) {
            if self.pending.is_some() {
                return Err("Received an unchunked update during a chunked transfer".to_string());
            }
            return Ok(Some(frame.to_vec()));
        }
        if frame.len() < WS_CHUNK_HEADER_SIZE {
            return Err("Incomplete Yrs chunk header".to_string());
        }

        let id = Uuid::from_slice(&frame[8..24]).map_err(|error| error.to_string())?;
        let index = u32::from_be_bytes(frame[24..28].try_into().unwrap());
        let chunk_count = u32::from_be_bytes(frame[28..32].try_into().unwrap());
        let total_len = u64::from_be_bytes(frame[32..40].try_into().unwrap());
        let total_len = usize::try_from(total_len).map_err(|error| error.to_string())?;
        let payload = &frame[WS_CHUNK_HEADER_SIZE..];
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

        if self.pending.is_none() {
            if index != 0 {
                return Err("Yrs transfer did not start with the first chunk".to_string());
            }
            self.pending = Some(PendingUpdate {
                id,
                next_chunk: 0,
                chunk_count,
                total_len,
                bytes: {
                    let mut bytes = Vec::new();
                    bytes
                        .try_reserve_exact(total_len)
                        .map_err(|error| format!("Cannot allocate Yrs update buffer: {error}"))?;
                    bytes
                },
            });
        }
        let pending = self.pending.as_mut().expect("pending transfer initialized");
        if pending.id != id || pending.next_chunk != index || pending.chunk_count != chunk_count {
            return Err("Yrs chunks arrived out of order".to_string());
        }
        pending.bytes.extend_from_slice(payload);
        pending.next_chunk += 1;
        if pending.next_chunk == pending.chunk_count {
            let pending = self.pending.take().expect("completed transfer exists");
            if pending.bytes.len() != pending.total_len {
                return Err("Yrs transfer length did not match its header".to_string());
            }
            return Ok(Some(pending.bytes));
        }
        Ok(None)
    }
}

async fn send_error(
    socket: &mut WebSocket,
    document_id: Option<Uuid>,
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

async fn recover_session(
    State(state): State<Arc<AppState>>,
    mut request: Request,
    next: Next,
) -> Response {
    let session_id = request
        .headers()
        .get(COOKIE)
        .and_then(|cookie| cookie.to_str().ok())
        .and_then(|cookie| {
            cookie.split(';').find_map(|part| {
                let (name, value) = part.trim().split_once('=')?;
                (name == "session").then_some(value)
            })
        });

    if let Some(session_id) = session_id {
        let account_id = match state
            .dependencies
            .session_repository
            .get_account_id(&hash_session_token(session_id))
            .await
        {
            Ok(account_id) => account_id,
            Err(error) => {
                tracing::error!(%error, "Failed to recover session");
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        };
        if let Some(account_id) = account_id {
            match state
                .dependencies
                .account_repository
                .get_account_by_id(&account_id)
                .await
            {
                Ok(Some(account)) => {
                    request.extensions_mut().insert(AuthenticatedAccount {
                        account_id: account.id,
                        username: account.username,
                        role: account.role,
                    });
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::error!(%error, "Failed to load session account");
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            }
        }
    }

    next.run(request).await
}

fn hash_session_token(session_id: &str) -> String {
    format!("{:x}", Sha256::digest(session_id.as_bytes()))
}

#[derive(serde::Deserialize)]
struct LoginRequest {
    username: String,
    password: String,
}

async fn login(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<LoginRequest>,
) -> Result<Response, (StatusCode, String)> {
    let account = state
        .dependencies
        .account_repository
        .get_account_by_username(&payload.username)
        .await
        .map_err(|error| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to get account: {error}"),
            )
        })?
        .ok_or_else(|| {
            (
                StatusCode::UNAUTHORIZED,
                "Invalid username or password".to_string(),
            )
        })?;

    if !account.verify_password(&payload.password) {
        return Err((
            StatusCode::UNAUTHORIZED,
            "Invalid username or password".to_string(),
        ));
    }

    let session_id = Alphanumeric.sample_string(&mut rand::rng(), 32);
    state
        .dependencies
        .session_repository
        .create_session(&hash_session_token(&session_id), &account.id)
        .await
        .map_err(|error| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to create session: {error}"),
            )
        })?;

    let cookie =
        format!("session={session_id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000; Secure");
    let mut response = "Login successful".into_response();
    response.headers_mut().insert(
        SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|error| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to set session cookie: {error}"),
            )
        })?,
    );
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crdt::CrdtDocument;
    use crate::{
        adapters::repository::{
            InMemoryAccessRepository, InMemoryAccountRepository, InMemoryDocumentRepository,
            InMemorySessionRepository,
        },
        ports::repository::{Account, AccountRepository, SessionRepository},
    };
    use axum::body::to_bytes;

    fn test_state() -> Arc<AppState> {
        Arc::new(AppState {
            dependencies: Dependencies {
                account_repository: Arc::new(InMemoryAccountRepository::new()),
                document_repository: Arc::new(InMemoryDocumentRepository::default()),
                session_repository: Arc::new(InMemorySessionRepository::default()),
                access_repository: Arc::new(InMemoryAccessRepository::default()),
            },
            updates: Mutex::new(HashMap::new()),
            awareness: Mutex::new(HashMap::new()),
        })
    }

    #[tokio::test]
    async fn login_sets_persisted_session_only_after_password_verification() {
        let account_repository = Arc::new(InMemoryAccountRepository::new());
        let session_repository = Arc::new(InMemorySessionRepository::default());
        account_repository
            .create_account(
                &Account::builder()
                    .id("42".to_string())
                    .username("alice".to_string())
                    .password("correct-password".to_string())
                    .build(),
            )
            .await
            .unwrap();

        let state = Arc::new(AppState {
            dependencies: Dependencies {
                account_repository,
                document_repository: Arc::new(InMemoryDocumentRepository::default()),
                session_repository: session_repository.clone(),
                access_repository: Arc::new(InMemoryAccessRepository::default()),
            },
            updates: Mutex::new(HashMap::new()),
            awareness: Mutex::new(HashMap::new()),
        });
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
                .get_account_id(&hash_session_token(session_id))
                .await
                .unwrap()
                .as_deref(),
            Some("42")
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

    #[tokio::test]
    async fn whoami_requires_a_recovered_account() {
        let response = whoami(Some(Extension(AuthenticatedAccount {
            account_id: "42".to_string(),
            username: "alice".to_string(),
            role: "admin".to_string(),
        })))
        .await;
        assert_eq!(response.status(), StatusCode::OK);

        let response = whoami(None).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn accounts_can_be_managed() {
        let state = test_state();
        let alice = Account::builder()
            .id("1".to_string())
            .username("alice".to_string())
            .password("secret".to_string())
            .build()
            .with_role("admin");
        state
            .dependencies
            .account_repository
            .create_account(&alice)
            .await
            .unwrap();
        let caller = Some(Extension(AuthenticatedAccount {
            account_id: "1".to_string(),
            username: "alice".to_string(),
            role: "admin".to_string(),
        }));

        let response = create_account(
            State(state.clone()),
            caller.clone(),
            Json(CreateAccountRequest {
                username: "bob".to_string(),
                password: "password".to_string(),
                role: None,
            }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CREATED);
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let created: Value = serde_json::from_slice(&bytes).unwrap();
        let bob_id = created["id"].as_str().unwrap().to_string();
        assert_eq!(created["username"], "bob");

        let response = list_accounts(State(state.clone()), caller.clone()).await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let accounts: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(accounts.as_array().unwrap().len(), 2);

        let response = update_account(
            State(state.clone()),
            caller.clone(),
            Path(bob_id.clone()),
            Json(UpdateAccountRequest {
                username: Some("robert".to_string()),
                password: Some("new-password".to_string()),
                role: None,
            }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);

        let response = delete_account(State(state.clone()), caller.clone(), Path(bob_id)).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);

        let response = delete_account(State(state.clone()), caller, Path("1".to_string())).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn users_directory_only_lists_workspace_members() {
        let state = test_state();
        let admin = Account::builder()
            .id("1".to_string())
            .username("alice".to_string())
            .password("secret".to_string())
            .build()
            .with_role("admin");
        let member = Account::builder()
            .id("2".to_string())
            .username("bob".to_string())
            .password("secret".to_string())
            .build();
        let blocked = Account::builder()
            .id("3".to_string())
            .username("carol".to_string())
            .password("secret".to_string())
            .build();
        let outsider = Account::builder()
            .id("4".to_string())
            .username("dave".to_string())
            .password("secret".to_string())
            .build();
        for account in [&admin, &member, &blocked, &outsider] {
            state
                .dependencies
                .account_repository
                .create_account(account)
                .await
                .unwrap();
        }
        state
            .dependencies
            .access_repository
            .set_relation("2", "folder", "workspace/projects", "editor")
            .await
            .unwrap();
        state
            .dependencies
            .access_repository
            .set_relation("3", "folder", "workspace/projects", "viewer")
            .await
            .unwrap();
        state
            .dependencies
            .access_repository
            .set_relation("3", "folder", "workspace", "blocked")
            .await
            .unwrap();
        state
            .dependencies
            .access_repository
            .set_relation("4", "folder", "other", "viewer")
            .await
            .unwrap();

        let response = list_users(State(state.clone()), None).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

        let caller = Some(Extension(AuthenticatedAccount {
            account_id: "2".to_string(),
            username: "bob".to_string(),
            role: "member".to_string(),
        }));
        let response = list_users(State(state), caller).await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let users: Value = serde_json::from_slice(&bytes).unwrap();
        let usernames = users
            .as_array()
            .unwrap()
            .iter()
            .map(|user| user["username"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(usernames, vec!["alice", "bob"]);
        assert!(users.as_array().unwrap()[0].get("role").is_none());
    }

    #[tokio::test]
    async fn user_profile_lists_activity_and_created_documents() {
        let state = test_state();
        let first = state
            .dependencies
            .document_repository
            .create_document(&serde_json::json!({
                "content_type": "page",
                "folder": "workspace",
                "title": "First"
            }))
            .await
            .unwrap();
        let second = state
            .dependencies
            .document_repository
            .create_document(&serde_json::json!({
                "content_type": "page",
                "folder": "workspace",
                "title": "Second"
            }))
            .await
            .unwrap();
        let checklist_item = state
            .dependencies
            .document_repository
            .create_document(&serde_json::json!({
                "content_type": "page",
                "parent": first.id.to_string(),
                "checklist_created": true,
                "title": "Checklist item"
            }))
            .await
            .unwrap();
        let mut first_client = CrdtDocument::default();
        first_client
            .define_shape(
                "note".into(),
                [("title".into(), SectionType::String)].into(),
            )
            .unwrap();
        persist_update(&state, first.id, "actor-a", &first_client.encode_state())
            .await
            .unwrap();
        persist_update(&state, first.id, "actor-a", &first_client.encode_state())
            .await
            .unwrap();
        let mut second_client = CrdtDocument::default();
        second_client
            .define_shape(
                "note".into(),
                [("title".into(), SectionType::String)].into(),
            )
            .unwrap();
        persist_update(&state, second.id, "actor-b", &second_client.encode_state())
            .await
            .unwrap();
        persist_update(&state, second.id, "actor-a", &second_client.encode_state())
            .await
            .unwrap();
        persist_update(
            &state,
            checklist_item.id,
            "actor-a",
            &second_client.encode_state(),
        )
        .await
        .unwrap();

        let account = Some(Extension(AuthenticatedAccount {
            account_id: "actor-a".to_string(),
            username: "alice".to_string(),
            role: "admin".to_string(),
        }));
        let response = get_user_activity(
            State(state.clone()),
            account.clone(),
            Path("actor-a".to_string()),
            Query(PageQuery {
                before: None,
                limit: Some(10),
            }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let page: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        let items = page["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["document"]["id"], second.id.to_string());
        assert_eq!(items[0]["activity_count"], 1);
        assert_eq!(items[1]["document"]["id"], first.id.to_string());
        assert_eq!(items[1]["activity_count"], 2);

        let response = get_user_documents(
            State(state.clone()),
            account,
            Path("actor-a".to_string()),
            Query(PageQuery {
                before: None,
                limit: Some(10),
            }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let page: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        let documents = page["items"].as_array().unwrap();
        assert_eq!(documents.len(), 1);
        assert_eq!(documents[0]["id"], first.id.to_string());
    }

    #[tokio::test]
    async fn rebac_relations_are_inherited_and_blocked() {
        let state = test_state();
        let page = state
            .dependencies
            .document_repository
            .create_document(&serde_json::json!({
                "content_type": "page",
                "folder": "workspace/projects"
            }))
            .await
            .unwrap();
        let member = AccessPrincipal {
            subject_id: "member".to_string(),
            role: Role::Member,
        };
        let admin = AccessPrincipal {
            subject_id: "admin".to_string(),
            role: Role::Admin,
        };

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
            .set_relation("member", "folder", "workspace", "viewer")
            .await
            .unwrap();
        assert_eq!(
            document_access(&state, &member, &page).await.unwrap(),
            AccessLevel::Read
        );

        state
            .dependencies
            .access_repository
            .set_relation("member", "folder", "workspace/projects", "editor")
            .await
            .unwrap();
        assert_eq!(
            document_access(&state, &member, &page).await.unwrap(),
            AccessLevel::Write
        );

        state
            .dependencies
            .access_repository
            .set_relation("member", "folder", "workspace/projects", "blocked")
            .await
            .unwrap();
        assert_eq!(
            document_access(&state, &member, &page).await.unwrap(),
            AccessLevel::None
        );

        state
            .dependencies
            .access_repository
            .set_relation("member", "document", &page.id.to_string(), "viewer")
            .await
            .unwrap();
        assert_eq!(
            document_access(&state, &member, &page).await.unwrap(),
            AccessLevel::Read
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
                "folder": "workspace/public"
            }))
            .await
            .unwrap();
        let anonymous = AccessPrincipal::from_extension(&None);

        assert_eq!(
            document_access(&state, &anonymous, &page).await.unwrap(),
            AccessLevel::None
        );

        state
            .dependencies
            .access_repository
            .set_relation(crate::auth::PUBLIC_SUBJECT, "folder", "workspace", "viewer")
            .await
            .unwrap();
        assert_eq!(
            document_access(&state, &anonymous, &page).await.unwrap(),
            AccessLevel::Read
        );

        let response = document_access_info(State(state.clone()), None, Path(page.id)).await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let access: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(access["read"], true);
        assert_eq!(access["write"], false);

        state
            .dependencies
            .access_repository
            .set_relation(
                crate::auth::PUBLIC_SUBJECT,
                "folder",
                "workspace/public",
                "editor",
            )
            .await
            .unwrap();
        assert_eq!(
            document_access(&state, &anonymous, &page).await.unwrap(),
            AccessLevel::Write
        );

        state
            .dependencies
            .access_repository
            .set_relation(
                crate::auth::PUBLIC_SUBJECT,
                "document",
                &page.id.to_string(),
                "blocked",
            )
            .await
            .unwrap();
        assert_eq!(
            document_access(&state, &anonymous, &page).await.unwrap(),
            AccessLevel::None
        );
    }

    #[tokio::test]
    async fn trashed_documents_are_read_only_but_visitable() {
        let state = test_state();
        let page = state
            .dependencies
            .document_repository
            .create_document(&serde_json::json!({
                "content_type": "page",
                "folder": "workspace"
            }))
            .await
            .unwrap();
        let admin = AccessPrincipal {
            subject_id: "admin".to_string(),
            role: Role::Admin,
        };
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
        process_ws_message(&state, page.id, message, "author", true)
            .await
            .unwrap();
        let message = serde_json::from_value(serde_json::json!({
            "type": "set_section",
            "operation": { "section": "title", "value": "hello" }
        }))
        .unwrap();
        process_ws_message(&state, page.id, message, "editor", true)
            .await
            .unwrap();

        state
            .dependencies
            .document_repository
            .delete_document(page.id, "deleter")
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

        let response = get_document(
            State(state.clone()),
            Some(Extension(AuthenticatedAccount {
                account_id: "admin".to_string(),
                username: "admin".to_string(),
                role: "admin".to_string(),
            })),
            Path(page.id),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(body["deleted_at"].is_string());

        let response = get_document_activity(
            State(state.clone()),
            Some(Extension(AuthenticatedAccount {
                account_id: "admin".to_string(),
                username: "admin".to_string(),
                role: "admin".to_string(),
            })),
            Path(page.id),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let activity: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(activity["author"]["id"], "author");
        assert_eq!(activity["last_editor"]["id"], "editor");
        assert_eq!(activity["deleted_by"]["id"], "deleter");
        assert!(activity["deleted_at"].is_string());

        let response = restore_document(
            State(state.clone()),
            Some(Extension(AuthenticatedAccount {
                account_id: "admin".to_string(),
                username: "admin".to_string(),
                role: "admin".to_string(),
            })),
            Path(page.id),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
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

    #[tokio::test]
    async fn inaccessible_documents_look_missing() {
        let state = test_state();
        let page = state
            .dependencies
            .document_repository
            .create_document(&serde_json::json!({
                "content_type": "page",
                "folder": "workspace"
            }))
            .await
            .unwrap();
        let member = Some(Extension(AuthenticatedAccount {
            account_id: "member".to_string(),
            username: "bob".to_string(),
            role: "member".to_string(),
        }));

        let response = get_document(State(state.clone()), member.clone(), Path(page.id)).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);

        let response =
            document_access_info(State(state.clone()), member.clone(), Path(page.id)).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);

        let response =
            document_access_info(State(state.clone()), member, Path(Uuid::new_v4())).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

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
                process_ws_message(&state, document.id, message, "test-account", true).await,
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
            process_ws_message(&state, document.id, message, "test-account", true).await,
            Ok(WsReply::BroadcastUpdate)
        ));

        let message = serde_json::from_value(serde_json::json!({
            "type": "get_section",
            "section": "title"
        }))
        .unwrap();
        let Ok(WsReply::Direct(WsServerMessage::Section { value, .. })) =
            process_ws_message(&state, document.id, message, "test-account", true).await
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
        let mut receiver = subscribe_awareness(&state, document.id).unwrap();

        let message = serde_json::from_value(serde_json::json!({
            "type": "awareness",
            "update": "AQIDBA=="
        }))
        .unwrap();
        process_ws_message(&state, document.id, message, "test-account", true)
            .await
            .unwrap();
        let payload = receiver.recv().await.unwrap();
        assert!(payload.contains("\"type\":\"awareness\""));
        assert!(payload.contains("AQIDBA=="));

        let request =
            serde_json::from_value(serde_json::json!({"type": "awareness_request"})).unwrap();
        process_ws_message(&state, document.id, request, "test-account", true)
            .await
            .unwrap();
        let payload = receiver.recv().await.unwrap();
        let request: serde_json::Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(request["type"], "awareness_request");
        assert_eq!(request["document_id"], document.id.to_string());
    }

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
            process_ws_message(&state, document.id, message, "test-account", true)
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
        let event = persist_update(&state, document.id, "test-account", &update)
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

        persist_update(&state, document.id, "test-account", &client.encode_state())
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

    #[tokio::test]
    async fn document_and_event_history_endpoints_are_cursor_paginated() {
        let state = test_state();
        let first = state
            .dependencies
            .document_repository
            .create_document(&serde_json::json!({"content_type": "page"}))
            .await
            .unwrap();
        let second = state
            .dependencies
            .document_repository
            .create_document(&serde_json::json!({"content_type": "page"}))
            .await
            .unwrap();
        let account = Some(Extension(AuthenticatedAccount {
            account_id: "test-account".to_string(),
            username: "tester".to_string(),
            role: "admin".to_string(),
        }));

        let response = list_documents(
            State(state.clone()),
            account.clone(),
            Query(DocumentPageQuery {
                before: None,
                limit: Some(1),
                trash: None,
                properties: BTreeMap::new(),
            }),
        )
        .await;
        let page: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(page["items"].as_array().unwrap().len(), 1);
        assert!(page["next_cursor"].is_string());

        let mut document = state
            .dependencies
            .document_repository
            .load_document(first.id)
            .await
            .unwrap()
            .unwrap();
        let before = document.document.state_vector();
        document
            .document
            .define_shape(
                "note".into(),
                [("title".into(), SectionType::String)].into(),
            )
            .unwrap();
        let delta = document.document.encode_state_since(&before);
        persist_update(&state, first.id, "test-account", &delta)
            .await
            .unwrap();

        let response = list_document_events(
            State(state.clone()),
            account,
            Path(first.id),
            Query(PageQuery {
                before: None,
                limit: Some(1),
            }),
        )
        .await;
        let page: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(page["items"].as_array().unwrap().len(), 1);
        assert!(page["items"][0]["update_base64"].is_string());
        assert!(page["next_cursor"].is_null());

        let listed = state
            .dependencies
            .document_repository
            .list_documents(None, 10, &BTreeMap::new(), false)
            .await
            .unwrap();
        assert!(listed.iter().any(|document| document.id == second.id));
    }

    #[tokio::test]
    async fn documents_are_created_and_filtered_by_properties() {
        let state = test_state();
        let account = Some(Extension(AuthenticatedAccount {
            account_id: "test-account".to_string(),
            username: "tester".to_string(),
            role: "admin".to_string(),
        }));

        let response = create_document(State(state.clone()), account.clone(), Bytes::new()).await;
        assert_eq!(response.status(), StatusCode::CREATED);

        let response = create_document(
            State(state.clone()),
            account.clone(),
            Bytes::from_static(b"{\"properties\":{\"content_type\":\"page\",\"title\":\"Home\"}}"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CREATED);
        let created: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(created["properties"]["content_type"], "page");

        let response = create_document(
            State(state.clone()),
            account.clone(),
            Bytes::from_static(b"{\"properties\":{\"content_type\":\"task\"}}"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CREATED);

        let response = list_documents(
            State(state),
            account,
            Query(DocumentPageQuery {
                before: None,
                limit: Some(10),
                trash: None,
                properties: BTreeMap::from([("content_type".into(), "page".into())]),
            }),
        )
        .await;
        let page: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(page["items"].as_array().unwrap().len(), 1);
        assert_eq!(page["items"][0]["properties"]["title"], "Home");
    }

    #[tokio::test]
    async fn documents_can_be_trashed_listed_and_restored() {
        let state = test_state();
        let account = Some(Extension(AuthenticatedAccount {
            account_id: "test-account".to_string(),
            username: "tester".to_string(),
            role: "admin".to_string(),
        }));
        let document = state
            .dependencies
            .document_repository
            .create_document(&serde_json::json!({"content_type": "page"}))
            .await
            .unwrap();

        let response =
            delete_document(State(state.clone()), account.clone(), Path(document.id)).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);

        let response = list_documents(
            State(state.clone()),
            account.clone(),
            Query(DocumentPageQuery {
                before: None,
                limit: Some(10),
                trash: None,
                properties: BTreeMap::new(),
            }),
        )
        .await;
        let active: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(active["items"].as_array().unwrap().len(), 0);

        let response = list_documents(
            State(state.clone()),
            account.clone(),
            Query(DocumentPageQuery {
                before: None,
                limit: Some(10),
                trash: Some(true),
                properties: BTreeMap::new(),
            }),
        )
        .await;
        let trash: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(trash["items"].as_array().unwrap().len(), 1);
        assert!(trash["items"][0]["deleted_at"].is_string());

        let response =
            restore_document(State(state.clone()), account.clone(), Path(document.id)).await;
        assert_eq!(response.status(), StatusCode::OK);
        let restored: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert!(restored["deleted_at"].is_null());

        let response = list_documents(
            State(state),
            account,
            Query(DocumentPageQuery {
                before: None,
                limit: Some(10),
                trash: Some(true),
                properties: BTreeMap::new(),
            }),
        )
        .await;
        let trash: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(trash["items"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn chunk_assembler_reassembles_large_yrs_updates() {
        let transfer_id = Uuid::new_v4();
        let update = vec![7; WS_CHUNK_SIZE + 12];
        let chunk_count = 2_u32;
        let mut assembler = UpdateAssembler::default();
        let mut result = None;
        for (index, chunk) in update.chunks(WS_CHUNK_SIZE).enumerate() {
            let mut frame = Vec::new();
            frame.extend_from_slice(WS_CHUNK_MAGIC);
            frame.extend_from_slice(transfer_id.as_bytes());
            frame.extend_from_slice(&(index as u32).to_be_bytes());
            frame.extend_from_slice(&chunk_count.to_be_bytes());
            frame.extend_from_slice(&(update.len() as u64).to_be_bytes());
            frame.extend_from_slice(chunk);
            result = assembler.push(&frame).unwrap().or(result);
        }
        assert_eq!(result, Some(update));
    }

    #[test]
    fn chunk_assembler_rejects_out_of_order_chunks() {
        let id = Uuid::new_v4();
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
}
