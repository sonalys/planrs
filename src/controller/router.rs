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
    ports::repository::{DocumentSectionChange, DocumentUpdate},
    ports::{self, repository::AccountSummary},
};

const DEFAULT_PAGE_SIZE: u32 = 50;
const MAX_PAGE_SIZE: u32 = 100;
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
        .route("/documents/search", get(search_documents))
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
        .route("/documents/{document_id}/audit", get(get_document_audit))
        .route("/documents/{document_id}/events", get(list_document_events))
        .route("/ws/{document_id}", get(websocket))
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
    DefineShape {
        name: String,
        sections: HashMap<String, SectionType>,
    },
    SetSection {
        operation: SetSection,
    },
    SubscribeDocument,
    SubscribeSections {
        sections: Vec<String>,
    },
    GetSection {
        section: String,
    },
    Awareness {
        update: String,
    },
    AwarenessRequest,
}

#[derive(Clone, serde::Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WsServerMessage {
    Section {
        section: String,
        present: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
    },
    Subscribed {
        scope: String,
    },
    DocumentEvent {
        id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        actor_id: Option<String>,
        resync: bool,
    },
    SectionEvent {
        id: i64,
        section: String,
        present: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
    },
    UpdateAck {
        id: i64,
    },
    Awareness {
        update: String,
    },
    AwarenessRequest,
    Error {
        message: String,
    },
}

enum WsReply {
    BroadcastUpdate,
    Direct(WsServerMessage),
    SubscribeDocument,
    SubscribeSections {
        sections: Vec<String>,
        event_id: i64,
        initial_values: Vec<DocumentSectionChange>,
    },
    NoChange,
}

enum WsSubscription {
    YrsUpdates,
    DocumentEvents,
    Sections(HashSet<String>),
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

#[derive(serde::Deserialize)]
struct DocumentSearchQuery {
    q: String,
    limit: Option<u32>,
    trash: Option<bool>,
}

#[derive(serde::Serialize)]
struct DocumentSearchHit {
    #[serde(flatten)]
    document: ports::repository::DocumentSummary,
    score: i64,
    matched: &'static str,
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
        Ok(()) => (
            StatusCode::CREATED,
            Json(AccountSummary { id, username, role }),
        )
            .into_response(),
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
        Ok(()) => {
            if object_type == "document"
                && let Ok(document_id) = Uuid::parse_str(&object_id)
            {
                let label = audit_subject_label(&state, &subject_id).await;
                let detail = audit_access_detail(subject_id == "*", &payload.relation, &label);
                if let Err(error) = state
                    .dependencies
                    .document_repository
                    .record_document_audit(
                        document_id,
                        Some(&account.account_id),
                        "shared",
                        Some(&detail),
                    )
                    .await
                {
                    tracing::error!(%error, %document_id, "Failed to record document audit");
                }
            }
            StatusCode::NO_CONTENT.into_response()
        }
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
        Ok(removed) => {
            if removed
                && object_type == "document"
                && let Ok(document_id) = Uuid::parse_str(&object_id)
            {
                let label = audit_subject_label(&state, &subject_id).await;
                let detail = audit_removed_access_detail(subject_id == "*", &label);
                if let Err(error) = state
                    .dependencies
                    .document_repository
                    .record_document_audit(
                        document_id,
                        Some(&account.account_id),
                        "shared",
                        Some(&detail),
                    )
                    .await
                {
                    tracing::error!(%error, %document_id, "Failed to record document audit");
                }
            }
            StatusCode::NO_CONTENT.into_response()
        }
        Err(error) => {
            tracing::error!(%error, "Failed to delete access relation");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

fn valid_object_type(object_type: &str) -> bool {
    matches!(object_type, "document" | "folder")
}

async fn audit_subject_label(state: &AppState, subject_id: &str) -> String {
    if subject_id == "*" {
        return "public".to_string();
    }
    state
        .dependencies
        .account_repository
        .get_account_by_id(subject_id)
        .await
        .ok()
        .flatten()
        .map(|account| account.username)
        .unwrap_or_else(|| format!("User {}", &subject_id[..subject_id.len().min(6)]))
}

fn audit_access_detail(public: bool, relation: &str, subject: &str) -> String {
    if public {
        return match relation {
            "viewer" => "turned on public viewing".to_string(),
            "editor" => "turned on public editing".to_string(),
            "blocked" => "turned off public access".to_string(),
            _ => format!("changed public access to {relation}"),
        };
    }
    match relation {
        "viewer" => format!("shared with {subject} as viewer"),
        "editor" => format!("shared with {subject} as editor"),
        "blocked" => format!("blocked {subject}"),
        _ => format!("changed {subject}'s access to {relation}"),
    }
}

fn audit_removed_access_detail(public: bool, subject: &str) -> String {
    if public {
        "turned off public access".to_string()
    } else {
        format!("removed {subject}'s access")
    }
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

async fn revalidate_session_access(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: Uuid,
    can_write: &mut bool,
    last_checked: &mut Instant,
) -> Result<bool, String> {
    if last_checked.elapsed() < Duration::from_secs(2) {
        return Ok(true);
    }
    match document_access_by_id(state, principal, document_id).await? {
        Some(access) if access.can_read() => {
            *can_write = access.can_write();
            *last_checked = Instant::now();
            Ok(true)
        }
        _ => Ok(false),
    }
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
struct DocumentAuditInfo {
    entries: Vec<DocumentAuditEntryInfo>,
    actors: Vec<ActivityPerson>,
}

#[derive(serde::Deserialize)]
struct AuditQuery {
    actor_id: Option<String>,
}

#[derive(Serialize)]
struct DocumentAuditEntryInfo {
    id: i64,
    action: String,
    detail: Option<String>,
    actor: Option<ActivityPerson>,
    created_at: chrono::DateTime<chrono::Utc>,
}

async fn get_document_audit(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path(document_id): Path<Uuid>,
    Query(query): Query<AuditQuery>,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    let Some(Extension(_current)) = account else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match document_access_by_id(&state, &principal, document_id).await {
        Ok(Some(access)) if access.can_read() => {}
        Ok(Some(_)) | Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to evaluate document access");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    let actor_id = query
        .actor_id
        .as_deref()
        .map(str::trim)
        .filter(|actor_id| !actor_id.is_empty());
    let entries = match state
        .dependencies
        .document_repository
        .list_document_audit(document_id, actor_id, 100)
        .await
    {
        Ok(Some(entries)) => entries,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to load document audit");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let actor_ids = match state
        .dependencies
        .document_repository
        .list_document_audit_actors(document_id)
        .await
    {
        Ok(Some(actors)) => actors,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(%error, "Failed to load document audit actors");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let accounts = state
        .dependencies
        .account_repository
        .list_accounts()
        .await
        .unwrap_or_default();
    let usernames = accounts
        .into_iter()
        .map(|account| (account.id, account.username))
        .collect::<HashMap<_, _>>();
    let entries = entries
        .into_iter()
        .map(|entry| DocumentAuditEntryInfo {
            id: entry.id,
            action: entry.action,
            detail: entry.detail,
            actor: entry.actor_id.map(|id| ActivityPerson {
                username: usernames.get(&id).cloned(),
                id,
            }),
            created_at: entry.created_at,
        })
        .collect();
    let actors = actor_ids
        .into_iter()
        .map(|id| ActivityPerson {
            username: usernames.get(&id).cloned(),
            id,
        })
        .collect();
    Json(DocumentAuditInfo { entries, actors }).into_response()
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
        Ok(document) => {
            let is_workspace_index = document
                .properties
                .get("content_type")
                .and_then(Value::as_str)
                == Some("workspace-index");
            if !is_workspace_index {
                let actor_id = account
                    .as_ref()
                    .map(|Extension(account)| account.account_id.as_str());
                if let Err(error) = state
                    .dependencies
                    .document_repository
                    .record_document_audit(document.id, actor_id, "created", None)
                    .await
                {
                    tracing::error!(%error, document_id = %document.id, "Failed to record document audit");
                }
            }
            (StatusCode::CREATED, Json(document)).into_response()
        }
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
    let moved = properties.get("folder").is_some() || properties.get("parent").is_some();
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
        Ok(Some(document)) => {
            let is_page = document
                .properties
                .get("content_type")
                .and_then(Value::as_str)
                .is_some_and(|content_type| content_type == "page");
            if moved && is_page {
                let actor_id = account
                    .as_ref()
                    .map(|Extension(account)| account.account_id.as_str());
                if let Err(error) = state
                    .dependencies
                    .document_repository
                    .record_document_audit(document_id, actor_id, "moved", None)
                    .await
                {
                    tracing::error!(%error, %document_id, "Failed to record document audit");
                }
            }
            Json(document).into_response()
        }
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
        Ok(true) => {
            let actor_id = account
                .as_ref()
                .map(|Extension(account)| account.account_id.as_str());
            if let Err(error) = state
                .dependencies
                .document_repository
                .record_document_audit(document_id, actor_id, "trashed", None)
                .await
            {
                tracing::error!(%error, %document_id, "Failed to record document audit");
            }
            StatusCode::NO_CONTENT.into_response()
        }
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
        Ok(Some(document)) => {
            let actor_id = account
                .as_ref()
                .map(|Extension(account)| account.account_id.as_str());
            if let Err(error) = state
                .dependencies
                .document_repository
                .record_document_audit(document_id, actor_id, "restored", None)
                .await
            {
                tracing::error!(%error, %document_id, "Failed to record document audit");
            }
            Json(document).into_response()
        }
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

fn normalize_search_text(value: &str) -> String {
    let mut normalized = String::with_capacity(value.len());
    let mut last_was_space = true;
    for character in value.chars().flat_map(char::to_lowercase) {
        if character.is_alphanumeric() {
            normalized.push(character);
            last_was_space = false;
        } else if !last_was_space {
            normalized.push(' ');
            last_was_space = true;
        }
    }
    normalized.trim().to_string()
}

fn fuzzy_word_score(haystack: &str, needle: &str) -> Option<i64> {
    if needle.is_empty() {
        return None;
    }
    if haystack == needle {
        return Some(1200);
    }
    if let Some(rest) = haystack.strip_prefix(needle) {
        return Some(1000 - rest.chars().count() as i64);
    }
    if let Some(index) = haystack.find(needle) {
        return Some(800 - index as i64 * 2);
    }
    let haystack_chars = haystack.chars().collect::<Vec<_>>();
    let mut cursor = 0usize;
    let mut previous: Option<usize> = None;
    let mut gaps = 0i64;
    for character in needle.chars() {
        let found = haystack_chars
            .iter()
            .enumerate()
            .skip(cursor)
            .find(|(_, candidate)| **candidate == character)
            .map(|(index, _)| index)?;
        cursor = found + 1;
        if let Some(previous) = previous {
            gaps += (found - previous).saturating_sub(1) as i64;
        }
        previous = Some(found);
    }
    let length_penalty = haystack_chars.len().saturating_sub(needle.chars().count()) as i64;
    Some((600 - gaps * 6 - length_penalty).max(1))
}

/// Scores a field against the query. Every query token must match a word in the
/// field, in any order, so `"project hub"` finds `"📚 Project hub"`.
fn fuzzy_score(field: &str, query: &str) -> Option<i64> {
    let haystack = normalize_search_text(field);
    let needle = normalize_search_text(query);
    if needle.is_empty() || haystack.is_empty() {
        return None;
    }
    if haystack == needle {
        return Some(1600);
    }
    if haystack.starts_with(&needle) {
        return Some(1400);
    }
    if let Some(index) = haystack.find(&needle) {
        return Some(1200 - index as i64 * 2);
    }
    let haystack_words = haystack.split_whitespace().collect::<Vec<_>>();
    let needle_words = needle.split_whitespace().collect::<Vec<_>>();
    if needle_words.len() > 1 {
        let mut total = 0i64;
        for word in &needle_words {
            let best = haystack_words
                .iter()
                .filter_map(|candidate| fuzzy_word_score(candidate, word))
                .max()?;
            total += best;
        }
        return Some(total / needle_words.len() as i64);
    }
    haystack_words
        .iter()
        .filter_map(|candidate| fuzzy_word_score(candidate, &needle))
        .max()
}

fn score_document(
    document: &ports::repository::DocumentSummary,
    query: &str,
) -> Option<(i64, &'static str)> {
    let title = document
        .properties
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("");
    let folder = document
        .properties
        .get("folder")
        .and_then(Value::as_str)
        .unwrap_or("");
    let title_score = fuzzy_score(title, query);
    let folder_score = fuzzy_score(folder, query);
    let matched = match (title_score.is_some(), folder_score.is_some()) {
        (true, true) => "both",
        (true, false) => "title",
        (false, true) => "folder",
        (false, false) => return None,
    };
    let score = title_score
        .map(|score| score + 50)
        .unwrap_or(0)
        .max(folder_score.unwrap_or(0));
    Some((score, matched))
}

async fn search_documents(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Query(query): Query<DocumentSearchQuery>,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    let search = query.q.trim();
    let limit = query.limit.unwrap_or(20).clamp(1, 50) as usize;
    if search.is_empty() {
        return Json(Page::<DocumentSearchHit> {
            items: Vec::new(),
            next_cursor: None,
        })
        .into_response();
    }
    // Matching is fuzzy and needs ACL filtering before ranking, so load a broad
    // candidate window and score it in memory.
    let documents = match state
        .dependencies
        .document_repository
        .list_documents(None, 1_000, &BTreeMap::new(), query.trash.unwrap_or(false))
        .await
    {
        Ok(documents) => documents,
        Err(error) => {
            tracing::error!(%error, "Failed to search documents");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let documents = match filter_readable_documents(&state, &principal, documents).await {
        Ok(documents) => documents,
        Err(error) => {
            tracing::error!(%error, "Failed to load access relations");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let mut hits = documents
        .into_iter()
        .filter_map(|document| {
            score_document(&document, search).map(|(score, matched)| DocumentSearchHit {
                document,
                score,
                matched,
            })
        })
        .collect::<Vec<_>>();
    hits.sort_by(|left, right| {
        right
            .score
            .cmp(&left.score)
            .then_with(|| right.document.updated_at.cmp(&left.document.updated_at))
            .then_with(|| left.document.id.cmp(&right.document.id))
    });
    hits.truncate(limit);
    Json(Page {
        items: hits,
        next_cursor: None,
    })
    .into_response()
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

async fn websocket(
    State(state): State<Arc<AppState>>,
    account: Option<Extension<AuthenticatedAccount>>,
    Path(document_id): Path<Uuid>,
    ws: WebSocketUpgrade,
) -> Response {
    let principal = AccessPrincipal::from_extension(&account);
    let actor_id = account
        .as_ref()
        .map(|Extension(account)| account.account_id.clone())
        .unwrap_or_else(|| "anonymous".to_string());
    ws.max_message_size(WS_CHUNK_SIZE + WS_CHUNK_HEADER_SIZE)
        .max_frame_size(WS_CHUNK_SIZE + WS_CHUNK_HEADER_SIZE)
        .on_upgrade(move |socket| {
            websocket_session(socket, state, document_id, principal, actor_id)
        })
        .into_response()
}

async fn websocket_session(
    mut socket: WebSocket,
    state: Arc<AppState>,
    document_id: Uuid,
    principal: AccessPrincipal,
    actor_id: String,
) {
    let access = match document_access_by_id(&state, &principal, document_id).await {
        Ok(Some(access)) if access.can_read() => access,
        Ok(Some(_)) | Ok(None) => {
            let _ = send_error(&mut socket, "Document not found".to_string()).await;
            return;
        }
        Err(error) => {
            let _ = send_error(&mut socket, error).await;
            return;
        }
    };
    let mut can_write = access.can_write();
    let mut last_access_check = Instant::now();
    let mut updates = match subscribe_updates(&state, document_id) {
        Ok(updates) => updates,
        Err(error) => {
            if let Err(send_error) = send_error(&mut socket, error).await {
                tracing::debug!(error = %send_error, "WebSocket send failed");
            }
            return;
        }
    };
    let loaded = match state
        .dependencies
        .document_repository
        .load_document(document_id)
        .await
    {
        Ok(Some(loaded)) => loaded,
        Ok(None) => {
            if let Err(error) = send_error(&mut socket, "Document not found".to_string()).await {
                tracing::debug!(%error, "WebSocket send failed");
            }
            return;
        }
        Err(error) => {
            if let Err(send_error) = send_error(&mut socket, error).await {
                tracing::debug!(error = %send_error, "WebSocket send failed");
            }
            return;
        }
    };
    if let Err(error) = send_yrs_update(&mut socket, &loaded.document.encode_state()).await {
        tracing::debug!(%error, "WebSocket closed before initial state");
        return;
    }

    let mut assembler = UpdateAssembler::default();
    let mut subscription = WsSubscription::YrsUpdates;
    let mut awareness = match subscribe_awareness(&state, document_id) {
        Ok(awareness) => awareness,
        Err(error) => {
            if let Err(send_error) = send_error(&mut socket, error).await {
                tracing::debug!(error = %send_error, "WebSocket send failed");
            }
            return;
        }
    };
    let mut access_timer = tokio::time::interval(Duration::from_secs(2));
    loop {
        tokio::select! {
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        match revalidate_session_access(
                            &state,
                            &principal,
                            document_id,
                            &mut can_write,
                            &mut last_access_check,
                        )
                        .await
                        {
                            Ok(true) => {}
                            Ok(false) | Err(_) => {
                                let _ = send_error(&mut socket, "Forbidden".to_string()).await;
                                break;
                            }
                        }
                        let reply = match serde_json::from_str::<WsClientMessage>(text.as_str()) {
                            Ok(message) => process_ws_message(
                                &state,
                                document_id,
                                message,
                                &actor_id,
                                can_write,
                            )
                            .await,
                            Err(error) => Err(format!("Invalid message: {error}")),
                        };
                        match reply {
                            Ok(WsReply::Direct(message)) => {
                                if let Err(error) = send_ws_message(&mut socket, &message).await {
                                    tracing::debug!(%error, "WebSocket send failed");
                                    break;
                                }
                            }
                            Ok(WsReply::SubscribeDocument) => {
                                subscription = WsSubscription::DocumentEvents;
                                let message = WsServerMessage::Subscribed {
                                    scope: "document".to_string(),
                                };
                                if send_ws_message(&mut socket, &message).await.is_err() {
                                    break;
                                }
                            }
                            Ok(WsReply::SubscribeSections {
                                sections,
                                event_id,
                                initial_values,
                            }) => {
                                subscription = WsSubscription::Sections(sections.into_iter().collect());
                                let message = WsServerMessage::Subscribed {
                                    scope: "sections".to_string(),
                                };
                                if send_ws_message(&mut socket, &message).await.is_err() {
                                    break;
                                }
                                let mut send_failed = false;
                                for change in initial_values {
                                    if send_ws_message(
                                        &mut socket,
                                        &section_event(event_id, change),
                                    )
                                    .await
                                    .is_err()
                                    {
                                        send_failed = true;
                                        break;
                                    }
                                }
                                if send_failed {
                                    break;
                                }
                            }
                            Ok(WsReply::BroadcastUpdate | WsReply::NoChange) => {}
                            Err(message) => {
                                if send_error(&mut socket, message).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Binary(frame))) => {
                        match revalidate_session_access(
                            &state,
                            &principal,
                            document_id,
                            &mut can_write,
                            &mut last_access_check,
                        )
                        .await
                        {
                            Ok(true) => {}
                            Ok(false) | Err(_) => {
                                let _ = send_error(&mut socket, "Forbidden".to_string()).await;
                                break;
                            }
                        }
                        match assembler.push(frame.as_ref()) {
                            Ok(Some(update)) => {
                                if !can_write {
                                    if send_error(&mut socket, "Forbidden".to_string())
                                        .await
                                        .is_err()
                                    {
                                        break;
                                    }
                                    continue;
                                }
                                match persist_update(&state, document_id, &actor_id, &update).await {
                                    Ok(Some(event)) => {
                                        let ack = WsServerMessage::UpdateAck { id: event.id };
                                        if send_ws_message(&mut socket, &ack).await.is_err() {
                                            break;
                                        }
                                    }
                                    Ok(None) => {}
                                    Err(message) => {
                                        if send_error(&mut socket, message).await.is_err() {
                                            break;
                                        }
                                    }
                                }
                            }
                            Ok(None) => {}
                            Err(message) => {
                                if send_error(&mut socket, message).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if socket.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(Message::Pong(_))) => {}
                }
            }
            event = updates.recv() => {
                let event = match event {
                    Ok(event) => event,
                    Err(broadcast::error::RecvError::Closed) => break,
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        match state.dependencies.document_repository.load_document(document_id).await {
                            Ok(Some(loaded)) => {
                                if let Err(error) = send_subscription_resync(
                                    &mut socket,
                                    &subscription,
                                    loaded.document.encode_state(),
                                    loaded.last_event_id,
                                    &loaded.document,
                                ).await {
                                    tracing::debug!(%error, "WebSocket send failed");
                                    break;
                                }
                                continue;
                            }
                            Ok(None) => {
                                let _ = send_error(&mut socket, "Document not found".to_string()).await;
                                break;
                            }
                            Err(error) => {
                                if send_error(&mut socket, error).await.is_err() {
                                    break;
                                }
                                continue;
                            }
                        }
                    }
                };
                let result = match &subscription {
                    WsSubscription::YrsUpdates => {
                        send_yrs_update(&mut socket, &event.update).await
                    }
                    WsSubscription::DocumentEvents => {
                        send_document_event(&mut socket, &event).await
                    }
                    WsSubscription::Sections(sections) => {
                        let mut result = Ok(());
                        for change in &event.section_changes {
                            if sections.contains(&change.section)
                                && let Err(error) =
                                    send_ws_message(&mut socket, &section_event(event.id, change.clone())).await
                            {
                                result = Err(error);
                                break;
                            }
                        }
                        result
                    }
                };
                if let Err(error) = result {
                    tracing::debug!(%error, "WebSocket send failed");
                    break;
                }
            }
            awareness_message = awareness.recv() => {
                match awareness_message {
                    Ok(message) => {
                        if socket.send(Message::Text(message.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                }
            }
            _ = access_timer.tick() => {
                match revalidate_session_access(
                    &state,
                    &principal,
                    document_id,
                    &mut can_write,
                    &mut last_access_check,
                )
                .await
                {
                    Ok(true) => {}
                    Ok(false) | Err(_) => {
                        let _ = send_error(&mut socket, "Forbidden".to_string()).await;
                        break;
                    }
                }
            }
        }
    }
}

async fn send_document_event(socket: &mut WebSocket, event: &DocumentUpdate) -> Result<(), String> {
    send_ws_message(
        socket,
        &WsServerMessage::DocumentEvent {
            id: event.id,
            actor_id: Some(event.actor_id.clone()),
            resync: false,
        },
    )
    .await?;
    send_yrs_update(socket, &event.update).await
}

fn section_event(id: i64, change: DocumentSectionChange) -> WsServerMessage {
    WsServerMessage::SectionEvent {
        id,
        section: change.section,
        present: change.value.is_some(),
        value: change.value,
    }
}

async fn send_subscription_resync(
    socket: &mut WebSocket,
    subscription: &WsSubscription,
    state_update: Vec<u8>,
    last_event_id: i64,
    document: &CrdtDocument,
) -> Result<(), String> {
    match subscription {
        WsSubscription::YrsUpdates => send_yrs_update(socket, &state_update).await,
        WsSubscription::DocumentEvents => {
            send_ws_message(
                socket,
                &WsServerMessage::DocumentEvent {
                    id: last_event_id,
                    actor_id: None,
                    resync: true,
                },
            )
            .await?;
            send_yrs_update(socket, &state_update).await
        }
        WsSubscription::Sections(sections) => {
            for section in sections {
                let change = DocumentSectionChange {
                    section: section.clone(),
                    value: document
                        .get_section(section)
                        .map_err(|error| error.to_string())?,
                };
                send_ws_message(socket, &section_event(last_event_id, change)).await?;
            }
            Ok(())
        }
    }
}

async fn process_ws_message(
    state: &AppState,
    document_id: Uuid,
    message: WsClientMessage,
    actor_id: &str,
    can_write: bool,
) -> Result<WsReply, String> {
    if matches!(&message, WsClientMessage::SubscribeDocument) {
        return Ok(WsReply::SubscribeDocument);
    }
    if let WsClientMessage::SubscribeSections { sections } = &message {
        return subscribe_sections(state, document_id, sections.clone()).await;
    }
    if !can_write
        && matches!(
            &message,
            WsClientMessage::DefineShape { .. } | WsClientMessage::SetSection { .. }
        )
    {
        return Err("Forbidden".to_string());
    }
    if let WsClientMessage::Awareness { update } = &message {
        publish_awareness(state, document_id, update.clone())?;
        return Ok(WsReply::NoChange);
    }
    if matches!(&message, WsClientMessage::AwarenessRequest) {
        publish_awareness_request(state, document_id)?;
        return Ok(WsReply::NoChange);
    }

    let mut loaded = state
        .dependencies
        .document_repository
        .load_document(document_id)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    let before = loaded.document.state_vector();

    match message {
        WsClientMessage::DefineShape { name, sections } => {
            loaded
                .document
                .define_shape(name, sections.into_iter().collect())
                .map_err(|error| error.to_string())?;
        }
        WsClientMessage::SetSection { operation } => {
            loaded
                .document
                .set_section(&operation)
                .map_err(|error| error.to_string())?;
        }
        WsClientMessage::GetSection { section } => {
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
                section,
                present: value.is_some(),
                value,
            }));
        }
        WsClientMessage::SubscribeDocument | WsClientMessage::SubscribeSections { .. } => {
            return Err("Invalid subscription command".to_string());
        }
        WsClientMessage::Awareness { .. } | WsClientMessage::AwarenessRequest => {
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

async fn subscribe_sections(
    state: &AppState,
    document_id: Uuid,
    mut sections: Vec<String>,
) -> Result<WsReply, String> {
    if sections.is_empty() {
        return Err("At least one section is required".to_string());
    }
    let mut unique = HashSet::new();
    sections.retain(|section| unique.insert(section.clone()));
    if sections.iter().any(|section| section.trim().is_empty()) {
        return Err("Section name must not be empty".to_string());
    }

    let loaded = state
        .dependencies
        .document_repository
        .load_document(document_id)
        .await?
        .ok_or_else(|| "Document not found".to_string())?;
    let mut initial_values = Vec::with_capacity(sections.len());
    for section in &sections {
        if section != PROPERTIES_SECTION {
            loaded
                .document
                .section_type(section)
                .map_err(|error| error.to_string())?;
        }
        initial_values.push(DocumentSectionChange {
            section: section.clone(),
            value: loaded
                .document
                .get_section(section)
                .map_err(|error| error.to_string())?,
        });
    }

    Ok(WsReply::SubscribeSections {
        sections,
        event_id: loaded.last_event_id,
        initial_values,
    })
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
    let message = serde_json::to_string(&WsServerMessage::Awareness { update })
        .map_err(|error| format!("Could not encode awareness: {error}"))?;
    broadcast_awareness(state, document_id, message)
}

fn publish_awareness_request(state: &AppState, document_id: Uuid) -> Result<(), String> {
    let message = serde_json::to_string(&WsServerMessage::AwarenessRequest)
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

async fn send_yrs_update(socket: &mut WebSocket, update: &[u8]) -> Result<(), String> {
    if update.len() > MAX_WS_UPDATE_SIZE {
        return Err(format!(
            "Yrs update exceeds the {} MiB transfer limit",
            MAX_WS_UPDATE_SIZE / (1024 * 1024)
        ));
    }
    if update.len() <= WS_CHUNK_SIZE {
        return socket
            .send(Message::Binary(update.to_vec().into()))
            .await
            .map_err(|error| error.to_string());
    }

    let transfer_id = Uuid::new_v4();
    let chunks = update.len().div_ceil(WS_CHUNK_SIZE);
    let chunk_count = u32::try_from(chunks).map_err(|error| error.to_string())?;
    let total_len = u64::try_from(update.len()).map_err(|error| error.to_string())?;
    for (index, chunk) in update.chunks(WS_CHUNK_SIZE).enumerate() {
        let mut frame = Vec::with_capacity(WS_CHUNK_HEADER_SIZE + chunk.len());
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

async fn send_error(socket: &mut WebSocket, message: String) -> Result<(), String> {
    send_ws_message(socket, &WsServerMessage::Error { message }).await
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
        assert_eq!(payload, r#"{"type":"awareness_request"}"#);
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

        let reply = process_ws_message(
            &state,
            document.id,
            serde_json::from_value(serde_json::json!({"type": "subscribe_document"})).unwrap(),
            "test-account",
            true,
        )
        .await
        .unwrap();
        assert!(matches!(reply, WsReply::SubscribeDocument));

        let reply = process_ws_message(
            &state,
            document.id,
            serde_json::from_value(serde_json::json!({
                "type": "subscribe_sections",
                "sections": ["displayName"]
            }))
            .unwrap(),
            "test-account",
            true,
        )
        .await
        .unwrap();
        let WsReply::SubscribeSections {
            event_id,
            initial_values,
            ..
        } = reply
        else {
            panic!("expected a section subscription");
        };
        assert_eq!(event_id, 2);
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
    async fn fuzzy_search_ranks_titles_and_matches_folder_keys() {
        let state = test_state();
        let account = Some(Extension(AuthenticatedAccount {
            account_id: "test-account".to_string(),
            username: "tester".to_string(),
            role: "admin".to_string(),
        }));
        for properties in [
            serde_json::json!({"content_type": "page", "title": "📚 Project hub", "folder": "workspace/projects"}),
            serde_json::json!({"content_type": "page", "title": "👋 Welcome to planrs", "folder": "workspace"}),
            serde_json::json!({"content_type": "page", "title": "Grocery list", "folder": "workspace/personal"}),
        ] {
            state
                .dependencies
                .document_repository
                .create_document(&properties)
                .await
                .unwrap();
        }

        let response = search_documents(
            State(state.clone()),
            account.clone(),
            Query(DocumentSearchQuery {
                q: "proj".to_string(),
                limit: Some(10),
                trash: None,
            }),
        )
        .await;
        let page: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(page["items"].as_array().unwrap().len(), 1);
        assert_eq!(page["items"][0]["properties"]["title"], "📚 Project hub");
        assert_eq!(page["items"][0]["matched"], "both");

        let response = search_documents(
            State(state),
            account,
            Query(DocumentSearchQuery {
                q: "welcome".to_string(),
                limit: Some(10),
                trash: None,
            }),
        )
        .await;
        let page: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert_eq!(
            page["items"][0]["properties"]["title"],
            "👋 Welcome to planrs"
        );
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

    #[tokio::test]
    async fn document_audit_records_meaningful_changes() {
        let state = test_state();
        let admin = Account::builder()
            .id("admin".to_string())
            .username("admin".to_string())
            .password("secret".to_string())
            .build()
            .with_role("admin");
        state
            .dependencies
            .account_repository
            .create_account(&admin)
            .await
            .unwrap();
        let caller = Some(Extension(AuthenticatedAccount {
            account_id: "admin".to_string(),
            username: "admin".to_string(),
            role: "admin".to_string(),
        }));

        let response = create_document(
            State(state.clone()),
            caller.clone(),
            Bytes::from(r#"{"properties":{"content_type":"page"}}"#),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CREATED);
        let page: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        let page_id = Uuid::parse_str(page["id"].as_str().unwrap()).unwrap();

        let mut client = CrdtDocument::new();
        client
            .set_property("title", serde_json::json!("Renamed page"))
            .unwrap();
        persist_update(&state, page_id, "admin", &client.encode_state())
            .await
            .unwrap();

        let response = delete_document(State(state.clone()), caller.clone(), Path(page_id)).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);

        let response = get_document_audit(
            State(state.clone()),
            caller.clone(),
            Path(page_id),
            Query(AuditQuery { actor_id: None }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let audit: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        let entries = audit["entries"].as_array().unwrap();
        let actions = entries
            .iter()
            .map(|entry| entry["action"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(actions, vec!["trashed", "renamed", "created"]);
        assert_eq!(entries[1]["detail"], "Renamed page");
        assert_eq!(entries[1]["actor"]["username"], "admin");
        assert_eq!(audit["actors"][0]["username"], "admin");

        let response = get_document_audit(
            State(state.clone()),
            caller,
            Path(page_id),
            Query(AuditQuery {
                actor_id: Some("someone-else".to_string()),
            }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let filtered: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert!(filtered["entries"].as_array().unwrap().is_empty());
        assert_eq!(filtered["actors"].as_array().unwrap().len(), 1);

        let response = get_document_audit(
            State(state),
            None,
            Path(page_id),
            Query(AuditQuery { actor_id: None }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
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

    #[test]
    fn fuzzy_search_matches_titles_folders_and_typos() {
        assert!(fuzzy_score("📚 Project hub", "project hub").unwrap() > 0);
        assert!(fuzzy_score("📚 Project hub", "hub project").unwrap() > 0);
        assert!(fuzzy_score("workspace/projects", "projects").unwrap() > 0);
        assert!(fuzzy_score("Welcome to planrs", "welcm").is_some());
        assert_eq!(fuzzy_score("Welcome to planrs", "zzzz"), None);
    }
}
