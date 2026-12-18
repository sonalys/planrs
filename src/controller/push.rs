#[cfg(test)]
use std::time::Duration;
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex, OnceLock, PoisonError,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Extension, Json,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, header::USER_AGENT},
    response::IntoResponse,
};
use chrono::{DateTime, Utc};
use planrs_automation::recurring::{
    RecurringTaskIndexMetadata, evaluate_indexed_recurring_task, evaluate_recurring_task,
    format_utc_millis, parse_completion_block, parse_recurring_task_block, resolve_completions,
};
use serde::{Deserialize, Serialize};
use tracing::Instrument as _;
use uuid::Uuid;

use super::access::{
    AccessPrincipal, document_access_contexts, document_with_access, document_writers_for_summary,
    document_writers_for_summary_with_users, effective_access,
};
use super::error::{ApiErrorCode, HandlerError, HttpApiError, client_message};
use super::events::{NotificationEvent, publish_notification_event};
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::{
    ports::repository::{
        DocumentId, NewUserNotification, NotificationAction, NotificationKind,
        PushSubscriptionInput, SubjectId, UserId, UserNotificationRecord, UserRepository,
        VapidKeyRecord,
    },
    services::web_push::{
        MAX_PUSH_PLAINTEXT_BYTES, PushDeliveryOutcome, PushError, PushMessage, PushTarget,
        VapidKeyMaterial, WebPushRuntime, build_push_request, decode_subscription_keys,
        generate_vapid_key, validate_push_endpoint,
    },
};

const MAX_CONCURRENT_PUSH_DELIVERIES: usize = 8;
const MAX_PENDING_PUSH_DELIVERIES: usize = 1024;
const MAX_VERIFY_CANDIDATES: usize = 64;
const DEFAULT_RECURRING_TASKS_LIMIT: usize = 64;
const MAX_RECURRING_TASKS_LIMIT: usize = 200;
const MAX_INDEXED_RECURRING_SCAN: i64 = 512;
const MAX_OFFLINE_COMPLETION_BACKDATE_MS: i64 = 30 * 24 * 60 * 60 * 1_000;
const MAX_USER_AGENT_BYTES: usize = 256;
const PUSH_TTL_SECS: u32 = 86_400;
#[cfg(test)]
const PUSH_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

static TOTAL_IN_FLIGHT_PUSHES: AtomicUsize = AtomicUsize::new(0);

struct PushTracker {
    in_flight: AtomicUsize,
    semaphore: Arc<tokio::sync::Semaphore>,
    drained: tokio::sync::Notify,
}

impl PushTracker {
    fn new() -> Self {
        Self {
            in_flight: AtomicUsize::new(0),
            semaphore: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_PUSH_DELIVERIES)),
            drained: tokio::sync::Notify::new(),
        }
    }
}

fn push_trackers() -> &'static Mutex<HashMap<usize, Arc<PushTracker>>> {
    static TRACKERS: OnceLock<Mutex<HashMap<usize, Arc<PushTracker>>>> = OnceLock::new();
    TRACKERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn runtime_key(runtime: &Arc<WebPushRuntime>) -> usize {
    Arc::as_ptr(runtime) as usize
}

struct PushInFlightGuard {
    key: usize,
    tracker: Arc<PushTracker>,
}

impl Drop for PushInFlightGuard {
    fn drop(&mut self) {
        if self.tracker.in_flight.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.tracker.drained.notify_waiters();
            let mut map = push_trackers()
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if map.get(&self.key).is_some_and(|existing| {
                Arc::ptr_eq(existing, &self.tracker)
                    && existing.in_flight.load(Ordering::Acquire) == 0
            }) {
                map.remove(&self.key);
            }
        }
        TOTAL_IN_FLIGHT_PUSHES.fetch_sub(1, Ordering::AcqRel);
    }
}

fn internal_error(error: impl Into<HandlerError>) -> HttpApiError {
    HttpApiError::new(
        StatusCode::INTERNAL_SERVER_ERROR,
        ApiErrorCode::Internal,
        client_message(error),
    )
}

pub(crate) async fn ensure_vapid_key(
    users: &dyn UserRepository,
    runtime: &WebPushRuntime,
) -> Result<VapidKeyMaterial, HandlerError> {
    if let Some(env_key) = runtime.env_vapid_key.as_ref() {
        return Ok(env_key.clone());
    }
    let key = runtime
        .cached_vapid()
        .get_or_try_init(|| async {
            if let Some(existing) = users.get_vapid_key().await? {
                return Ok::<VapidKeyMaterial, HandlerError>(VapidKeyMaterial {
                    private_key_pkcs8: existing.private_key_pkcs8,
                    public_key: existing.public_key,
                });
            }
            let generated = generate_vapid_key().map_err(|error| {
                HandlerError::Message(format!("Failed to generate VAPID key: {error}"))
            })?;
            let stored = users
                .insert_vapid_key_if_absent(&VapidKeyRecord {
                    private_key_pkcs8: generated.private_key_pkcs8,
                    public_key: generated.public_key,
                })
                .await?;
            Ok(VapidKeyMaterial {
                private_key_pkcs8: stored.private_key_pkcs8,
                public_key: stored.public_key,
            })
        })
        .await?;
    Ok(key.clone())
}

#[derive(Serialize)]
pub(super) struct PushConfigResponse {
    enabled: bool,
    vapid_public_key: Option<String>,
}

#[tracing::instrument(name = "http.push_config", skip_all)]
pub(super) async fn push_config(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Result<Json<PushConfigResponse>, HttpApiError> {
    if user.is_none() {
        return Err(HttpApiError::unauthenticated());
    }
    if !state.web_push.enabled {
        return Ok(Json(PushConfigResponse {
            enabled: false,
            vapid_public_key: None,
        }));
    }
    let key = ensure_vapid_key(
        state.dependencies.user_repository.as_ref(),
        state.web_push.as_ref(),
    )
    .await
    .map_err(internal_error)?;
    Ok(Json(PushConfigResponse {
        enabled: true,
        vapid_public_key: Some(key.public_key),
    }))
}

#[derive(Deserialize)]
pub(super) struct SubscribePushRequest {
    endpoint: String,
    p256dh: String,
    auth: String,
}

#[tracing::instrument(name = "http.push_subscribe", skip_all)]
pub(super) async fn subscribe_push(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    headers: HeaderMap,
    Json(payload): Json<SubscribePushRequest>,
) -> Result<impl IntoResponse, HttpApiError> {
    let Some(Extension(user)) = user else {
        return Err(HttpApiError::unauthenticated());
    };
    if !state.web_push.enabled {
        return Err(HttpApiError::new(
            StatusCode::BAD_REQUEST,
            ApiErrorCode::BadRequest,
            "Web push notifications are disabled on this server",
        ));
    }
    let endpoint = validate_push_endpoint(&payload.endpoint).map_err(|_| {
        HttpApiError::new(
            StatusCode::BAD_REQUEST,
            ApiErrorCode::BadRequest,
            "Invalid push endpoint URL",
        )
    })?;
    decode_subscription_keys(&payload.p256dh, &payload.auth).map_err(|_| {
        HttpApiError::new(
            StatusCode::BAD_REQUEST,
            ApiErrorCode::BadRequest,
            "Invalid push subscription keys",
        )
    })?;
    let user_agent = headers
        .get(USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .map_or_else(String::new, |raw| {
            let trimmed = raw.trim();
            if trimmed.len() <= MAX_USER_AGENT_BYTES {
                trimmed.to_owned()
            } else {
                trimmed
                    .char_indices()
                    .take_while(|(idx, ch)| idx + ch.len_utf8() <= MAX_USER_AGENT_BYTES)
                    .map(|(_, ch)| ch)
                    .collect()
            }
        });
    state
        .dependencies
        .user_repository
        .upsert_push_subscription(&PushSubscriptionInput {
            user_id: user.user_id,
            endpoint: endpoint.to_string(),
            p256dh: payload.p256dh.trim().to_owned(),
            auth: payload.auth.trim().to_owned(),
            user_agent,
        })
        .await
        .map_err(internal_error)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub(super) struct UnsubscribePushRequest {
    endpoint: String,
}

#[tracing::instrument(name = "http.push_unsubscribe", skip_all)]
pub(super) async fn unsubscribe_push(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(payload): Json<UnsubscribePushRequest>,
) -> Result<impl IntoResponse, HttpApiError> {
    let Some(Extension(user)) = user else {
        return Err(HttpApiError::unauthenticated());
    };
    let endpoint = payload.endpoint.trim();
    if endpoint.is_empty() || endpoint.len() > 2048 {
        return Err(HttpApiError::new(
            StatusCode::BAD_REQUEST,
            ApiErrorCode::BadRequest,
            "Invalid push endpoint",
        ));
    }
    state
        .dependencies
        .user_repository
        .delete_push_subscription(user.user_id, endpoint)
        .await
        .map_err(internal_error)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub(super) struct TestPushRequest {
    #[serde(default)]
    endpoint: Option<String>,
}

#[derive(Serialize)]
pub(super) struct TestPushResponse {
    delivered: usize,
    gone: usize,
    failed: usize,
    detail: Option<String>,
}

#[tracing::instrument(name = "http.push_test", skip_all)]
pub(super) async fn send_test_push(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(payload): Json<TestPushRequest>,
) -> Result<Json<TestPushResponse>, HttpApiError> {
    let Some(Extension(user)) = user else {
        return Err(HttpApiError::unauthenticated());
    };
    if !state.web_push.enabled {
        return Err(HttpApiError::new(
            StatusCode::BAD_REQUEST,
            ApiErrorCode::BadRequest,
            "Web push notifications are disabled on this server",
        ));
    }
    let users = state.dependencies.user_repository.as_ref();
    let subs = users
        .list_user_push_subscriptions(user.user_id)
        .await
        .map_err(internal_error)?;
    let requested_endpoint = payload
        .endpoint
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let targets: Vec<_> = if let Some(endpoint) = requested_endpoint {
        subs.into_iter()
            .filter(|sub| sub.endpoint == endpoint)
            .collect()
    } else {
        subs
    };
    if targets.is_empty() {
        return Err(HttpApiError::new(
            StatusCode::NOT_FOUND,
            ApiErrorCode::NotFound,
            "This device is not registered for push notifications yet.",
        ));
    }
    let key = ensure_vapid_key(users, state.web_push.as_ref())
        .await
        .map_err(internal_error)?;
    let now = Utc::now();
    let body = serde_json::json!({
        "id": null,
        "kind": "test",
        "force_show": true,
        "title": "planrs test notification",
        "body": "Push notifications are working on this device.",
        "tag": format!("test:{}", Uuid::now_v7()),
        "url": "/#/notifications",
        "document_id": null,
        "block_id": null,
        "created_at": now.to_rfc3339(),
    })
    .to_string()
    .into_bytes();
    let message = PushMessage {
        plaintext: &body,
        ttl_secs: 60,
        urgency: "high",
        tag: None,
    };

    let mut delivered = 0usize;
    let mut gone = 0usize;
    let mut failed = 0usize;
    let mut detail: Option<String> = None;

    for sub in &targets {
        let target = PushTarget {
            endpoint: &sub.endpoint,
            p256dh: &sub.p256dh,
            auth: &sub.auth,
        };
        let request = match build_push_request(&key, &state.web_push.subject, &target, &message) {
            Ok(req) => req,
            Err(PushError::InvalidEndpoint | PushError::InvalidKeys) => {
                let _ = users
                    .delete_push_subscription_by_endpoint(&sub.endpoint)
                    .await;
                gone += 1;
                continue;
            }
            Err(error) => {
                failed += 1;
                detail.get_or_insert_with(|| error.to_string());
                continue;
            }
        };
        match state.web_push.transport.send(request).await {
            Ok(PushDeliveryOutcome::Delivered) => {
                delivered += 1;
            }
            Ok(PushDeliveryOutcome::Gone) => {
                let _ = users
                    .delete_push_subscription_by_endpoint(&sub.endpoint)
                    .await;
                gone += 1;
            }
            Ok(PushDeliveryOutcome::Failed) => {
                failed += 1;
                detail.get_or_insert_with(|| {
                    "Push service rejected notification delivery".to_owned()
                });
            }
            Err(error) => {
                failed += 1;
                detail.get_or_insert_with(|| error.to_string());
            }
        }
    }

    Ok(Json(TestPushResponse {
        delivered,
        gone,
        failed,
        detail,
    }))
}

#[derive(Deserialize)]
pub(super) struct MarkPushReadRequest {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    dedup_key: Option<String>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    document_id: Option<String>,
    #[serde(default)]
    block_id: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
}

#[tracing::instrument(name = "http.push_mark_read", skip_all)]
pub(super) async fn mark_push_notification_read(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(payload): Json<MarkPushReadRequest>,
) -> Result<impl IntoResponse, HttpApiError> {
    let Some(Extension(user)) = user else {
        return Err(HttpApiError::unauthenticated());
    };
    let mut updated = if let Some(raw_id) = payload.id.as_deref().map(str::trim)
        && let Ok(uuid) = Uuid::parse_str(raw_id)
    {
        state
            .dependencies
            .user_repository
            .mark_user_notification_read(user.user_id, uuid)
            .await
            .map_err(internal_error)?
    } else {
        None
    };
    let dedup_key = payload
        .dedup_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 512);
    if updated.is_none()
        && let Some(dedup_key) = dedup_key
    {
        updated = state
            .dependencies
            .user_repository
            .mark_user_notification_read_by_dedup_key(user.user_id, dedup_key)
            .await
            .map_err(internal_error)?;
    }
    if updated.is_none()
        && let Some(dedup_key) = dedup_key
        && let Some(raw_title) = payload
            .title
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        && let Some(raw_doc_id) = payload
            .document_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        && let Ok(doc_id) = DocumentId::parse(raw_doc_id)
    {
        let principal =
            AccessPrincipal::authenticated(SubjectId::user(user.user_id), user.groups.clone());
        let readable = matches!(
            document_with_access(&state, &principal, doc_id)
                .await
                .map_err(internal_error)?,
            Some((summary, access)) if access.can_read() && summary.deleted_at.is_none()
        );
        if readable {
            let kind = payload
                .kind
                .as_deref()
                .map(str::trim)
                .and_then(|raw| NotificationKind::parse(raw).ok())
                .unwrap_or_else(|| {
                    if dedup_key.starts_with("recurring:") {
                        NotificationKind::RecurringTaskDue
                    } else {
                        NotificationKind::Automation
                    }
                });
            let block_id = payload
                .block_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty() && value.len() <= 128)
                .map(ToOwned::to_owned);
            let now = Utc::now();
            let created_at = payload
                .created_at
                .as_deref()
                .and_then(|raw| DateTime::parse_from_rfc3339(raw.trim()).ok())
                .map(|dt| dt.with_timezone(&Utc).min(now));
            let body = payload
                .body
                .as_deref()
                .map_or_else(String::new, |raw| truncate_utf8(raw.trim(), 600));
            let entry = NewUserNotification {
                user_id: user.user_id,
                kind,
                title: truncate_utf8(raw_title, 200),
                body,
                actor_id: None,
                document_id: Some(doc_id),
                action: NotificationAction::Redirect {
                    document_id: doc_id.to_string(),
                    block_id,
                    property: None,
                    label: None,
                },
                dedup_key: Some(dedup_key.to_owned()),
                created_at,
            };
            let _ = state
                .dependencies
                .user_repository
                .insert_user_notifications(&[entry])
                .await
                .map_err(internal_error)?;
            updated = state
                .dependencies
                .user_repository
                .mark_user_notification_read_by_dedup_key(user.user_id, dedup_key)
                .await
                .map_err(internal_error)?;
        }
    }
    if let Some(record) = updated {
        publish_notification_event(
            &state,
            user.user_id,
            NotificationEvent::Created(Box::new(record)),
        );
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub(super) struct VerifyDueRequest {
    candidates: Vec<VerifyDueCandidate>,
}

#[derive(Deserialize)]
struct VerifyDueCandidate {
    document_id: String,
    task_id: String,
    #[serde(default)]
    occurrence_key: Option<String>,
}

#[derive(Serialize)]
pub(super) struct VerifyDueResponse {
    checked_at_ms: i64,
    results: Vec<VerifyDueResult>,
    unread_notifications: Vec<UnreadPushNotification>,
}

#[derive(Serialize)]
struct UnreadPushNotification {
    id: String,
    kind: String,
    title: String,
    body: String,
    tag: String,
    url: String,
    document_id: Option<String>,
    block_id: Option<String>,
    created_at: String,
}

#[derive(Serialize)]
struct VerifyDueResult {
    document_id: String,
    task_id: String,
    due: bool,
    occurrence_key: Option<String>,
    next_due_at_ms: Option<i64>,
    dedup_key: Option<String>,
    title: Option<String>,
    task_title: Option<String>,
    body: Option<String>,
    url: String,
}

#[derive(Deserialize)]
pub(super) struct RecurringTasksQuery {
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Serialize)]
pub(super) struct UserRecurringTasksResponse {
    checked_at_ms: i64,
    tasks: Vec<UserRecurringTask>,
    unread_notifications: Vec<UnreadPushNotification>,
}

#[derive(Serialize)]
struct UserRecurringTask {
    document_id: String,
    document_title: String,
    task_id: String,
    title: String,
    status: String,
    due: bool,
    due_at_ms: i64,
    occurrence_key: String,
    dedup_key: String,
    completed_count: u64,
    last_completion_id: Option<String>,
    #[serde(flatten)]
    display: RecurringDisplayMeta,
    notification_title: String,
    notification_body: String,
    url: String,
}

#[derive(Serialize)]
struct RecurringDisplayMeta {
    schedule_summary: String,
    schedule_mode: String,
    rotation_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    assignee_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_assignee_name: Option<String>,
    rotates_to_other: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    assignee_pool: Vec<String>,
    assignee_pool_count: usize,
}

fn build_user_name_map(users: &[crate::ports::repository::UserSummary]) -> HashMap<String, String> {
    users
        .iter()
        .map(|u| (u.id.to_string(), u.username.clone()))
        .collect()
}

fn build_recurring_display_meta(
    eval: &planrs_automation::RecurringTaskEvaluation,
    rotation_mode: &str,
    user_id_str: &str,
    usernames: &HashMap<String, String>,
) -> RecurringDisplayMeta {
    let assignee_name = eval
        .assignee
        .as_deref()
        .and_then(|id| usernames.get(id).cloned());
    let next_assignee_name = eval
        .next_assignee
        .as_deref()
        .and_then(|id| usernames.get(id).cloned());
    let rotates_to_other = rotation_mode != "unassigned"
        && eval
            .next_assignee
            .as_deref()
            .is_some_and(|next_id| next_id != user_id_str);
    let assignee_pool_count = eval.eligible_assignees.len();
    let mut assignee_pool = Vec::new();
    let mut seen_names = HashSet::new();
    for id in &eval.eligible_assignees {
        if let Some(name) = usernames.get(id)
            && seen_names.insert(name.as_str())
        {
            assignee_pool.push(name.clone());
            if assignee_pool.len() >= 4 {
                break;
            }
        }
    }
    RecurringDisplayMeta {
        schedule_summary: eval.schedule_summary.clone(),
        schedule_mode: eval.schedule_mode.clone(),
        rotation_mode: rotation_mode.to_owned(),
        assignee_name,
        next_assignee_name,
        rotates_to_other,
        assignee_pool,
        assignee_pool_count,
    }
}

fn build_unread_push_notifications(
    recent: &[UserNotificationRecord],
    read_cursor_ms: Option<i64>,
    read_cursor_id: Option<&str>,
) -> Vec<UnreadPushNotification> {
    let mut unread_notifications = Vec::new();
    for record in recent {
        if record.read_at.is_some() {
            continue;
        }
        if let Some(cursor_ms) = read_cursor_ms
            && let Ok(created) = DateTime::parse_from_rfc3339(&record.created_at)
        {
            let created_ms = created.timestamp_millis();
            if created_ms < cursor_ms {
                continue;
            }
            if created_ms == cursor_ms && read_cursor_id.is_none_or(|cid| record.id.as_str() <= cid)
            {
                continue;
            }
        }
        let block_id = match &record.action {
            NotificationAction::Redirect { block_id, .. } => block_id.clone(),
        };
        let tag = record
            .dedup_key
            .clone()
            .unwrap_or_else(|| record.id.clone());
        unread_notifications.push(UnreadPushNotification {
            id: record.id.clone(),
            kind: record.kind.as_str().to_owned(),
            title: truncate_utf8(&record.title, 200),
            body: truncate_utf8(&record.body, 600),
            tag: truncate_utf8(&tag, 256),
            url: notification_target_url(&record.action),
            document_id: record.document_id.map(|id| id.to_string()),
            block_id,
            created_at: record.created_at.clone(),
        });
        if unread_notifications.len() >= 15 {
            break;
        }
    }
    unread_notifications
}

#[tracing::instrument(name = "http.push_recurring_tasks", skip_all)]
pub(super) async fn list_user_recurring_tasks(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Query(query): Query<RecurringTasksQuery>,
) -> Result<Json<UserRecurringTasksResponse>, HttpApiError> {
    let Some(Extension(user)) = user else {
        return Err(HttpApiError::unauthenticated());
    };
    let now = Utc::now();
    let now_ms = now.timestamp_millis();
    let limit = query
        .limit
        .unwrap_or(DEFAULT_RECURRING_TASKS_LIMIT)
        .clamp(1, MAX_RECURRING_TASKS_LIMIT);
    let principal = AccessPrincipal::authenticated(SubjectId::user(user.user_id), user.groups);
    let user_id_str = user.user_id.to_string();

    let (indexed, read_cursor, recent) = tokio::try_join!(
        state
            .dependencies
            .document_repository
            .list_recurring_task_triggers(MAX_INDEXED_RECURRING_SCAN),
        state
            .dependencies
            .user_repository
            .get_notification_read_cursor(user.user_id),
        state
            .dependencies
            .user_repository
            .list_user_notifications(user.user_id, None, 100),
    )
    .map_err(internal_error)?;

    let read_cursor_ms = read_cursor
        .as_ref()
        .and_then(|cursor| DateTime::parse_from_rfc3339(&cursor.read_at).ok())
        .map(|at| at.timestamp_millis());
    let read_cursor_id = read_cursor
        .as_ref()
        .and_then(|cursor| cursor.notification_id.as_deref());
    let read_dedup_keys: HashSet<&str> = recent
        .iter()
        .filter(|record| record.read_at.is_some())
        .filter_map(|record| record.dedup_key.as_deref())
        .collect();
    let unread_notifications =
        build_unread_push_notifications(&recent, read_cursor_ms, read_cursor_id);

    let mut unique_summaries = Vec::new();
    let mut seen_docs = HashSet::new();
    for entry in &indexed {
        if seen_docs.insert(entry.document.id) {
            unique_summaries.push(entry.document.clone());
        }
    }

    let (control, chains) = document_access_contexts(&state, &principal, &unique_summaries)
        .await
        .map_err(internal_error)?;
    let mut writable_docs: HashMap<DocumentId, crate::ports::repository::DocumentSummary> =
        HashMap::new();
    for (summary, metas) in unique_summaries.into_iter().zip(chains.into_iter()) {
        let Some(meta) = metas.first() else {
            continue;
        };
        let access = effective_access(
            &principal,
            control.document_access(meta),
            summary.deleted_at.is_some(),
        );
        if summary.deleted_at.is_none() && access.can_write() {
            writable_docs.insert(summary.id, summary);
        }
    }

    let mut cached_users: Option<Vec<crate::ports::repository::UserSummary>> = None;
    let mut user_names: Option<HashMap<String, String>> = None;
    let mut cached_writers: HashMap<DocumentId, Vec<String>> = HashMap::new();
    let mut fallback_snapshots: HashMap<DocumentId, Option<crate::crdt::CrdtSnapshot>> =
        HashMap::new();

    let mut tasks = Vec::new();
    for entry in indexed {
        if tasks.len() >= limit {
            break;
        }
        let Some(summary) = writable_docs.get(&entry.document.id) else {
            continue;
        };
        let meta: Option<RecurringTaskIndexMetadata> = entry
            .metadata
            .and_then(|value| serde_json::from_value(value).ok());

        let evaluated = if let Some(meta) = meta {
            if meta.rotation_mode != "unassigned" {
                if meta.pool_mode == "include"
                    && !meta.assignees.is_empty()
                    && !meta.assignees.iter().any(|id| id == &user_id_str)
                {
                    continue;
                }
                if meta.pool_mode == "exclude" && meta.assignees.iter().any(|id| id == &user_id_str)
                {
                    continue;
                }
            }
            let eval = if meta.rotation_mode == "unassigned" {
                evaluate_indexed_recurring_task(
                    &entry.task_id,
                    entry.parent_block_id.as_deref().unwrap_or(""),
                    entry.fire_at.timestamp_millis(),
                    &meta,
                    now_ms,
                    None,
                )
            } else {
                if let std::collections::hash_map::Entry::Vacant(slot) =
                    cached_writers.entry(entry.document.id)
                {
                    if cached_users.is_none() {
                        cached_users = Some(
                            state
                                .dependencies
                                .user_repository
                                .list_users()
                                .await
                                .map_err(internal_error)?,
                        );
                    }
                    let writers = document_writers_for_summary_with_users(
                        &state,
                        summary,
                        cached_users.as_deref().unwrap_or(&[]),
                    )
                    .await
                    .map_err(internal_error)?;
                    slot.insert(writers.into_iter().map(|id| id.to_string()).collect());
                }
                let writer_ids = cached_writers
                    .get(&entry.document.id)
                    .map_or(&[][..], Vec::as_slice);
                evaluate_indexed_recurring_task(
                    &entry.task_id,
                    entry.parent_block_id.as_deref().unwrap_or(""),
                    entry.fire_at.timestamp_millis(),
                    &meta,
                    now_ms,
                    Some(writer_ids),
                )
            };
            Some((meta.rotation_mode, eval, meta.last_completion_id))
        } else {
            if let std::collections::hash_map::Entry::Vacant(slot) =
                cached_writers.entry(entry.document.id)
            {
                if cached_users.is_none() {
                    cached_users = Some(
                        state
                            .dependencies
                            .user_repository
                            .list_users()
                            .await
                            .map_err(internal_error)?,
                    );
                }
                let writers = document_writers_for_summary_with_users(
                    &state,
                    summary,
                    cached_users.as_deref().unwrap_or(&[]),
                )
                .await
                .map_err(internal_error)?;
                slot.insert(writers.into_iter().map(|id| id.to_string()).collect());
            }
            if let std::collections::hash_map::Entry::Vacant(slot) =
                fallback_snapshots.entry(entry.document.id)
            {
                let loaded = state
                    .dependencies
                    .document_repository
                    .load_document(entry.document.id)
                    .await
                    .map_err(internal_error)?;
                let snap = loaded.and_then(|doc| doc.document().snapshot().ok());
                slot.insert(snap);
            }
            let writer_ids = cached_writers
                .get(&entry.document.id)
                .map_or(&[][..], Vec::as_slice);
            fallback_snapshots
                .get(&entry.document.id)
                .and_then(Option::as_ref)
                .and_then(|snapshot| {
                    let (rotation_mode, eval) =
                        find_and_evaluate_task(snapshot, &entry.task_id, now_ms, writer_ids)?;
                    let last_id = find_task_last_completion_id(snapshot, &entry.task_id);
                    Some((rotation_mode, eval, last_id))
                })
        };

        let Some((rotation_mode, eval, last_completion_id)) = evaluated else {
            continue;
        };
        let assigned_to_user = match eval.assignee.as_deref() {
            Some(assignee) => assignee == user_id_str,
            None => rotation_mode == "unassigned",
        };
        if !assigned_to_user {
            continue;
        }
        let Some(due_ms) = eval.trigger_due_at_ms else {
            continue;
        };
        if (eval.assignee.is_some()
            || eval.next_assignee.is_some()
            || !eval.eligible_assignees.is_empty())
            && user_names.is_none()
        {
            if cached_users.is_none() {
                cached_users = Some(
                    state
                        .dependencies
                        .user_repository
                        .list_users()
                        .await
                        .map_err(internal_error)?,
                );
            }
            user_names = Some(build_user_name_map(cached_users.as_deref().unwrap_or(&[])));
        }
        let empty_names = HashMap::new();
        let display = build_recurring_display_meta(
            &eval,
            &rotation_mode,
            &user_id_str,
            user_names.as_ref().unwrap_or(&empty_names),
        );
        let doc_str = entry.document.id.to_string();
        let document_title = summary
            .properties
            .get("title")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("Untitled")
            .to_owned();
        let occurrence_key = format!("count:{}@{due_ms}", eval.next_count);
        let notification_title = planrs_automation::RECURRING_REMINDER_TITLE.to_owned();
        let notification_body = planrs_automation::format_recurring_due_body(&eval.title);
        let dedup_key = format!(
            "recurring:{doc_str}:Task due: {}:{occurrence_key}",
            eval.title
        );
        let already_acknowledged = read_cursor_ms.is_some_and(|cursor_ms| due_ms <= cursor_ms)
            || read_dedup_keys.contains(dedup_key.as_str());
        let due =
            !already_acknowledged && matches!(eval.status, "due" | "overdue") && due_ms <= now_ms;
        let url = format_redirect_url(&doc_str, Some(&entry.task_id));
        let user_status = if eval.status == "done"
            && rotation_mode != "unassigned"
            && eval
                .last_completed_by
                .as_deref()
                .is_some_and(|actor| actor != user_id_str)
        {
            "upcoming"
        } else {
            eval.status
        };
        tasks.push(UserRecurringTask {
            document_id: doc_str,
            document_title,
            task_id: entry.task_id,
            title: eval.title,
            status: user_status.to_owned(),
            due,
            due_at_ms: due_ms,
            occurrence_key,
            dedup_key,
            completed_count: eval.completed_count,
            last_completion_id,
            display,
            notification_title,
            notification_body,
            url,
        });
    }

    Ok(Json(UserRecurringTasksResponse {
        checked_at_ms: now_ms,
        tasks,
        unread_notifications,
    }))
}

#[tracing::instrument(name = "http.push_verify_due", skip_all)]
pub(super) async fn verify_due_recurring(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(payload): Json<VerifyDueRequest>,
) -> Result<Json<VerifyDueResponse>, HttpApiError> {
    let Some(Extension(user)) = user else {
        return Err(HttpApiError::unauthenticated());
    };
    let now = Utc::now();
    let now_ms = now.timestamp_millis();
    let principal = AccessPrincipal::authenticated(SubjectId::user(user.user_id), user.groups);
    let user_id_str = user.user_id.to_string();

    let (read_cursor, recent) = tokio::try_join!(
        state
            .dependencies
            .user_repository
            .get_notification_read_cursor(user.user_id),
        state
            .dependencies
            .user_repository
            .list_user_notifications(user.user_id, None, 100),
    )
    .map_err(internal_error)?;
    let read_cursor_ms = read_cursor
        .as_ref()
        .and_then(|cursor| DateTime::parse_from_rfc3339(&cursor.read_at).ok())
        .map(|at| at.timestamp_millis());
    let read_cursor_id = read_cursor
        .as_ref()
        .and_then(|cursor| cursor.notification_id.as_deref());
    let read_dedup_keys: HashSet<&str> = recent
        .iter()
        .filter(|record| record.read_at.is_some())
        .filter_map(|record| record.dedup_key.as_deref())
        .collect();

    let mut seen_pairs: HashSet<(String, String)> = HashSet::new();
    let mut normalized: Vec<(DocumentId, String, String)> = Vec::new();
    for candidate in payload.candidates.into_iter().take(MAX_VERIFY_CANDIDATES) {
        let task_id = candidate.task_id.trim().to_owned();
        if task_id.is_empty() {
            continue;
        }
        let Ok(doc_id) = DocumentId::parse(candidate.document_id.trim()) else {
            continue;
        };
        let doc_str = doc_id.to_string();
        if !seen_pairs.insert((doc_str.clone(), task_id.clone())) {
            continue;
        }
        let _ = candidate.occurrence_key;
        normalized.push((doc_id, doc_str, task_id));
    }

    let mut doc_ids: Vec<DocumentId> = Vec::new();
    let mut seen_docs: HashSet<DocumentId> = HashSet::new();
    for (doc_id, _, _) in &normalized {
        if seen_docs.insert(*doc_id) {
            doc_ids.push(*doc_id);
        }
    }

    let mut snapshots: HashMap<DocumentId, (crate::crdt::CrdtSnapshot, Vec<String>, bool)> =
        HashMap::new();
    for doc_id in doc_ids {
        let Some((summary, access)) = document_with_access(&state, &principal, doc_id)
            .await
            .map_err(internal_error)?
        else {
            continue;
        };
        if !access.can_read() || summary.deleted_at.is_some() {
            continue;
        }
        let Some(loaded) = state
            .dependencies
            .document_repository
            .load_document(doc_id)
            .await
            .map_err(internal_error)?
        else {
            continue;
        };
        let Ok(snapshot) = loaded.document().snapshot() else {
            continue;
        };
        let writers = document_writers_for_summary(&state, &summary)
            .await
            .map_err(internal_error)?;
        let user_can_write = writers.contains(&user.user_id);
        let writer_ids: Vec<String> = writers.into_iter().map(|id| id.to_string()).collect();
        snapshots.insert(doc_id, (snapshot, writer_ids, user_can_write));
    }

    let mut results = Vec::with_capacity(normalized.len());
    for (doc_id, doc_str, task_id) in normalized {
        let url = format_redirect_url(&doc_str, Some(&task_id));
        let Some((snapshot, writer_ids, user_can_write)) = snapshots.get(&doc_id) else {
            results.push(VerifyDueResult {
                document_id: doc_str,
                task_id,
                due: false,
                occurrence_key: None,
                next_due_at_ms: None,
                dedup_key: None,
                title: None,
                task_title: None,
                body: None,
                url,
            });
            continue;
        };
        let evaluated = find_and_evaluate_task(snapshot, &task_id, now_ms, writer_ids);
        let Some((task_rotation_mode, eval)) = evaluated else {
            results.push(VerifyDueResult {
                document_id: doc_str,
                task_id,
                due: false,
                occurrence_key: None,
                next_due_at_ms: None,
                dedup_key: None,
                title: None,
                task_title: None,
                body: None,
                url,
            });
            continue;
        };
        let eligible = match eval.assignee.as_deref() {
            Some(assignee) => assignee == user_id_str,
            None => task_rotation_mode == "unassigned" && *user_can_write,
        };
        let due_ms = eval.trigger_due_at_ms;
        let occurrence_key = due_ms.map(|ms| format!("count:{}@{ms}", eval.next_count));
        let title = planrs_automation::RECURRING_REMINDER_TITLE.to_owned();
        let body = planrs_automation::format_recurring_due_body(&eval.title);
        let dedup_key = occurrence_key
            .as_deref()
            .map(|occ| format!("recurring:{doc_str}:Task due: {}:{occ}", eval.title));
        let already_acknowledged = read_cursor_ms
            .is_some_and(|cursor_ms| due_ms.is_some_and(|task_due| task_due <= cursor_ms))
            || dedup_key
                .as_deref()
                .is_some_and(|key| read_dedup_keys.contains(key));
        let due = eligible
            && !already_acknowledged
            && matches!(eval.status, "due" | "overdue")
            && due_ms.is_some_and(|ms| ms <= now_ms);
        results.push(VerifyDueResult {
            document_id: doc_str,
            task_id,
            due,
            occurrence_key,
            next_due_at_ms: due_ms,
            dedup_key,
            title: Some(title),
            task_title: Some(eval.title),
            body: Some(body),
            url,
        });
    }

    let unread_notifications =
        build_unread_push_notifications(&recent, read_cursor_ms, read_cursor_id);

    Ok(Json(VerifyDueResponse {
        checked_at_ms: now_ms,
        results,
        unread_notifications,
    }))
}

#[derive(Deserialize)]
pub(super) struct CompleteRecurringRequest {
    document_id: String,
    task_id: String,
    #[serde(default)]
    occurrence_key: Option<String>,
    #[serde(default)]
    completed_at_ms: Option<i64>,
}

#[derive(Serialize)]
pub(super) struct CompleteRecurringResponse {
    completed: bool,
    already_completed: bool,
    assigned_to_user: bool,
    document_id: String,
    task_id: String,
    title: String,
    status: String,
    occurrence_key: Option<String>,
    next_due_at_ms: Option<i64>,
    dedup_key: Option<String>,
    completed_count: u64,
    completion_id: Option<String>,
    #[serde(flatten)]
    display: RecurringDisplayMeta,
    url: String,
}

#[tracing::instrument(name = "http.push_complete_recurring", skip_all)]
pub(super) async fn complete_recurring_task(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(payload): Json<CompleteRecurringRequest>,
) -> Result<Json<CompleteRecurringResponse>, HttpApiError> {
    let Some(Extension(user)) = user else {
        return Err(HttpApiError::unauthenticated());
    };
    let doc_id = DocumentId::parse(payload.document_id.trim()).map_err(|_| {
        HttpApiError::new(
            StatusCode::BAD_REQUEST,
            ApiErrorCode::BadRequest,
            "Invalid document_id",
        )
    })?;
    let task_id = payload.task_id.trim().to_owned();
    if task_id.is_empty() || task_id.len() > 128 {
        return Err(HttpApiError::new(
            StatusCode::BAD_REQUEST,
            ApiErrorCode::BadRequest,
            "Invalid task_id",
        ));
    }
    let principal = AccessPrincipal::authenticated(SubjectId::user(user.user_id), user.groups);
    let Some((summary, access)) = document_with_access(&state, &principal, doc_id)
        .await
        .map_err(internal_error)?
    else {
        return Err(HttpApiError::new(
            StatusCode::NOT_FOUND,
            ApiErrorCode::NotFound,
            "Document not found",
        ));
    };
    if !access.can_read() || summary.deleted_at.is_some() {
        return Err(HttpApiError::new(
            StatusCode::NOT_FOUND,
            ApiErrorCode::NotFound,
            "Document not found",
        ));
    }
    if !access.can_write() {
        return Err(HttpApiError::forbidden("Write access required"));
    }
    let Some(loaded) = state
        .dependencies
        .document_repository
        .load_document(doc_id)
        .await
        .map_err(internal_error)?
    else {
        return Err(HttpApiError::new(
            StatusCode::NOT_FOUND,
            ApiErrorCode::NotFound,
            "Document not found",
        ));
    };

    let now_ms = Utc::now().timestamp_millis();
    let doc_str = doc_id.to_string();
    let url = format_redirect_url(&doc_str, Some(&task_id));
    let all_users = state
        .dependencies
        .user_repository
        .list_users()
        .await
        .map_err(internal_error)?;
    let user_names = build_user_name_map(&all_users);
    let writers = document_writers_for_summary_with_users(&state, &summary, &all_users)
        .await
        .map_err(internal_error)?;
    let writer_ids: Vec<String> = writers.into_iter().map(|id| id.to_string()).collect();

    let mut crdt = loaded.into_document();
    let snapshot = crdt
        .snapshot()
        .map_err(|error| internal_error(error.to_string()))?;
    let Some((current_rotation_mode, current_eval)) =
        find_and_evaluate_task(&snapshot, &task_id, now_ms, &writer_ids)
    else {
        return Err(HttpApiError::new(
            StatusCode::NOT_FOUND,
            ApiErrorCode::NotFound,
            "Recurring task not found",
        ));
    };
    let user_id_str = user.user_id.to_string();

    let current_occurrence_key = current_eval
        .trigger_due_at_ms
        .map(|ms| format!("count:{}@{ms}", current_eval.next_count));
    let requested_occurrence_key = payload
        .occurrence_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    if let Some(requested_key) = requested_occurrence_key
        && current_occurrence_key.as_deref() != Some(requested_key)
    {
        let notif_title = format!("Task due: {}", current_eval.title);
        let dedup_key = current_occurrence_key
            .as_deref()
            .map(|occ| format!("recurring:{doc_str}:{notif_title}:{occ}"));
        let assigned_to_user = match current_eval.assignee.as_deref() {
            Some(assignee) => assignee == user_id_str,
            None => current_rotation_mode == "unassigned",
        };
        let completion_id = find_task_last_completion_id(&snapshot, &task_id);
        let display = build_recurring_display_meta(
            &current_eval,
            &current_rotation_mode,
            &user_id_str,
            &user_names,
        );
        return Ok(Json(CompleteRecurringResponse {
            completed: true,
            already_completed: true,
            assigned_to_user,
            document_id: doc_str,
            task_id,
            title: current_eval.title,
            status: current_eval.status.to_owned(),
            occurrence_key: current_occurrence_key,
            next_due_at_ms: current_eval.trigger_due_at_ms,
            dedup_key,
            completed_count: current_eval.completed_count,
            completion_id,
            display,
            url,
        }));
    }

    let effective_completed_at_ms = payload
        .completed_at_ms
        .filter(|&ms| {
            ms > 0
                && ms <= now_ms
                && now_ms.saturating_sub(ms) <= MAX_OFFLINE_COMPLETION_BACKDATE_MS
        })
        .unwrap_or(now_ms);

    let before_sv = crdt.state_vector();
    let new_completion_id = Uuid::now_v7().to_string();
    let mut completion_block = serde_json::json!({
        "id": new_completion_id,
        "type": "recurring_completion",
        "count": current_eval.next_count,
        "completedBy": user_id_str,
        "completedAt": format_utc_millis(effective_completed_at_ms),
    });
    if current_eval.schedule_mode == "fixed"
        && let Some(due_ms) = current_eval.due_at_ms
        && let Some(map) = completion_block.as_object_mut()
    {
        map.insert(
            "scheduledFor".to_owned(),
            serde_json::Value::String(format_utc_millis(due_ms)),
        );
    }
    crdt.add_blocks(&[crate::crdt::NewBlock {
        block: completion_block,
        parent: Some(task_id.clone()),
        before: None,
        label: None,
    }])
    .map_err(|error| internal_error(error.to_string()))?;
    let update = crdt.encode_state_since(&before_sv);
    super::ws_session::persist_update_for_actor(&state, doc_id, user.user_id, &update)
        .await
        .map_err(internal_error)?;

    if let Some(old_occ) = current_occurrence_key.as_deref() {
        let old_notif_title = format!("Task due: {}", current_eval.title);
        let old_dedup_key = format!("recurring:{doc_str}:{old_notif_title}:{old_occ}");
        if let Ok(Some(record)) = state
            .dependencies
            .user_repository
            .mark_user_notification_read_by_dedup_key(user.user_id, &old_dedup_key)
            .await
        {
            publish_notification_event(
                &state,
                user.user_id,
                NotificationEvent::Created(Box::new(record)),
            );
        }
    }

    let updated_snapshot = crdt
        .snapshot()
        .map_err(|error| internal_error(error.to_string()))?;
    let next_evaluated = find_and_evaluate_task(&updated_snapshot, &task_id, now_ms, &writer_ids);
    let assigned_to_user = next_evaluated
        .as_ref()
        .is_some_and(|(rotation_mode, eval)| match eval.assignee.as_deref() {
            Some(assignee) => assignee == user_id_str,
            None => rotation_mode == "unassigned",
        });
    let display = next_evaluated.as_ref().map_or_else(
        || {
            build_recurring_display_meta(
                &current_eval,
                &current_rotation_mode,
                &user_id_str,
                &user_names,
            )
        },
        |(rot_mode, eval)| build_recurring_display_meta(eval, rot_mode, &user_id_str, &user_names),
    );
    let next_eval = next_evaluated.map(|(_, eval)| eval);
    let next_due_at_ms = next_eval.as_ref().and_then(|eval| eval.trigger_due_at_ms);
    let next_occurrence_key = next_eval.as_ref().and_then(|eval| {
        eval.trigger_due_at_ms
            .map(|ms| format!("count:{}@{ms}", eval.next_count))
    });
    let next_title = next_eval
        .as_ref()
        .map_or_else(|| current_eval.title.clone(), |eval| eval.title.clone());
    let next_status = next_eval
        .as_ref()
        .map_or_else(|| "done".to_owned(), |eval| eval.status.to_owned());
    let next_dedup_key = next_occurrence_key
        .as_deref()
        .map(|occ| format!("recurring:{doc_str}:Task due: {next_title}:{occ}"));

    let next_completed_count = next_eval
        .as_ref()
        .map_or(current_eval.next_count, |eval| eval.completed_count);
    let completion_id =
        find_task_last_completion_id(&updated_snapshot, &task_id).or(Some(new_completion_id));

    Ok(Json(CompleteRecurringResponse {
        completed: true,
        already_completed: false,
        assigned_to_user,
        document_id: doc_str,
        task_id,
        title: next_title,
        status: next_status,
        occurrence_key: next_occurrence_key,
        next_due_at_ms,
        dedup_key: next_dedup_key,
        completed_count: next_completed_count,
        completion_id,
        display,
        url,
    }))
}

#[derive(Deserialize)]
pub(super) struct UndoRecurringRequest {
    document_id: String,
    task_id: String,
    #[serde(default)]
    completion_id: Option<String>,
    #[serde(default)]
    completed_count: Option<u64>,
}

#[derive(Serialize)]
pub(super) struct UndoRecurringResponse {
    undone: bool,
    already_undone: bool,
    assigned_to_user: bool,
    document_id: String,
    task_id: String,
    title: String,
    status: String,
    occurrence_key: Option<String>,
    next_due_at_ms: Option<i64>,
    dedup_key: Option<String>,
    completed_count: u64,
    last_completion_id: Option<String>,
    #[serde(flatten)]
    display: RecurringDisplayMeta,
    url: String,
}

#[tracing::instrument(name = "http.push_undo_recurring", skip_all)]
pub(super) async fn undo_recurring_task(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(payload): Json<UndoRecurringRequest>,
) -> Result<Json<UndoRecurringResponse>, HttpApiError> {
    let Some(Extension(user)) = user else {
        return Err(HttpApiError::unauthenticated());
    };
    let doc_id = DocumentId::parse(payload.document_id.trim()).map_err(|_| {
        HttpApiError::new(
            StatusCode::BAD_REQUEST,
            ApiErrorCode::BadRequest,
            "Invalid document_id",
        )
    })?;
    let task_id = payload.task_id.trim().to_owned();
    if task_id.is_empty() || task_id.len() > 128 {
        return Err(HttpApiError::new(
            StatusCode::BAD_REQUEST,
            ApiErrorCode::BadRequest,
            "Invalid task_id",
        ));
    }
    let principal = AccessPrincipal::authenticated(SubjectId::user(user.user_id), user.groups);
    let Some((summary, access)) = document_with_access(&state, &principal, doc_id)
        .await
        .map_err(internal_error)?
    else {
        return Err(HttpApiError::new(
            StatusCode::NOT_FOUND,
            ApiErrorCode::NotFound,
            "Document not found",
        ));
    };
    if !access.can_read() || summary.deleted_at.is_some() {
        return Err(HttpApiError::new(
            StatusCode::NOT_FOUND,
            ApiErrorCode::NotFound,
            "Document not found",
        ));
    }
    if !access.can_write() {
        return Err(HttpApiError::forbidden("Write access required"));
    }
    let Some(loaded) = state
        .dependencies
        .document_repository
        .load_document(doc_id)
        .await
        .map_err(internal_error)?
    else {
        return Err(HttpApiError::new(
            StatusCode::NOT_FOUND,
            ApiErrorCode::NotFound,
            "Document not found",
        ));
    };

    let now_ms = Utc::now().timestamp_millis();
    let doc_str = doc_id.to_string();
    let url = format_redirect_url(&doc_str, Some(&task_id));
    let all_users = state
        .dependencies
        .user_repository
        .list_users()
        .await
        .map_err(internal_error)?;
    let user_names = build_user_name_map(&all_users);
    let writers = document_writers_for_summary_with_users(&state, &summary, &all_users)
        .await
        .map_err(internal_error)?;
    let writer_ids: Vec<String> = writers.into_iter().map(|id| id.to_string()).collect();
    let user_id_str = user.user_id.to_string();

    let mut crdt = loaded.into_document();
    let snapshot = crdt
        .snapshot()
        .map_err(|error| internal_error(error.to_string()))?;
    let Some((current_rotation_mode, current_eval)) =
        find_and_evaluate_task(&snapshot, &task_id, now_ms, &writer_ids)
    else {
        return Err(HttpApiError::new(
            StatusCode::NOT_FOUND,
            ApiErrorCode::NotFound,
            "Recurring task not found",
        ));
    };

    let raw_completions = snapshot.inside.get(&task_id).map_or(&[][..], Vec::as_slice);
    let parsed_completions: Vec<_> = raw_completions
        .iter()
        .filter_map(parse_completion_block)
        .collect();
    let requested_id = payload
        .completion_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let target_count = if let Some(target_id) = requested_id {
        parsed_completions
            .iter()
            .find(|entry| entry.id == target_id)
            .map(|entry| entry.count)
    } else if let Some(count) = payload.completed_count.filter(|&count| count > 0) {
        parsed_completions
            .iter()
            .any(|entry| entry.count == count)
            .then_some(count)
    } else if current_eval.status == "done" {
        resolve_completions(raw_completions)
            .last()
            .map(|entry| entry.count)
    } else {
        None
    };

    let ids_to_remove: Vec<String> = if let Some(count) = target_count {
        parsed_completions
            .iter()
            .filter(|entry| entry.count == count || requested_id.is_some_and(|id| entry.id == id))
            .map(|entry| entry.id.clone())
            .collect()
    } else {
        Vec::new()
    };

    if ids_to_remove.is_empty() {
        let occ = current_eval
            .trigger_due_at_ms
            .map(|ms| format!("count:{}@{ms}", current_eval.next_count));
        let dedup_key = occ
            .as_deref()
            .map(|key| format!("recurring:{doc_str}:Task due: {}:{key}", current_eval.title));
        let assigned_to_user = match current_eval.assignee.as_deref() {
            Some(assignee) => assignee == user_id_str,
            None => current_rotation_mode == "unassigned",
        };
        let last_completion_id = find_task_last_completion_id(&snapshot, &task_id);
        let display = build_recurring_display_meta(
            &current_eval,
            &current_rotation_mode,
            &user_id_str,
            &user_names,
        );
        return Ok(Json(UndoRecurringResponse {
            undone: true,
            already_undone: true,
            assigned_to_user,
            document_id: doc_str,
            task_id,
            title: current_eval.title,
            status: current_eval.status.to_owned(),
            occurrence_key: occ,
            next_due_at_ms: current_eval.trigger_due_at_ms,
            dedup_key,
            completed_count: current_eval.completed_count,
            last_completion_id,
            display,
            url,
        }));
    }

    let before_sv = crdt.state_vector();
    crdt.remove_block_trees(&ids_to_remove)
        .map_err(|error| internal_error(error.to_string()))?;
    let update = crdt.encode_state_since(&before_sv);
    super::ws_session::persist_update_for_actor(&state, doc_id, user.user_id, &update)
        .await
        .map_err(internal_error)?;

    let updated_snapshot = crdt
        .snapshot()
        .map_err(|error| internal_error(error.to_string()))?;
    let next_evaluated = find_and_evaluate_task(&updated_snapshot, &task_id, now_ms, &writer_ids);
    let assigned_to_user = next_evaluated
        .as_ref()
        .is_some_and(|(rotation_mode, eval)| match eval.assignee.as_deref() {
            Some(assignee) => assignee == user_id_str,
            None => rotation_mode == "unassigned",
        });
    let display = next_evaluated.as_ref().map_or_else(
        || {
            build_recurring_display_meta(
                &current_eval,
                &current_rotation_mode,
                &user_id_str,
                &user_names,
            )
        },
        |(rot_mode, eval)| build_recurring_display_meta(eval, rot_mode, &user_id_str, &user_names),
    );
    let next_eval = next_evaluated.map(|(_, eval)| eval);
    let next_due_at_ms = next_eval.as_ref().and_then(|eval| eval.trigger_due_at_ms);
    let next_occurrence_key = next_eval.as_ref().and_then(|eval| {
        eval.trigger_due_at_ms
            .map(|ms| format!("count:{}@{ms}", eval.next_count))
    });
    let next_title = next_eval
        .as_ref()
        .map_or_else(|| current_eval.title.clone(), |eval| eval.title.clone());
    let next_status = next_eval
        .as_ref()
        .map_or_else(|| "due".to_owned(), |eval| eval.status.to_owned());
    let next_completed_count = next_eval.as_ref().map_or(0, |eval| eval.completed_count);
    let next_dedup_key = next_occurrence_key
        .as_deref()
        .map(|occ| format!("recurring:{doc_str}:Task due: {next_title}:{occ}"));
    let last_completion_id = find_task_last_completion_id(&updated_snapshot, &task_id);

    Ok(Json(UndoRecurringResponse {
        undone: true,
        already_undone: false,
        assigned_to_user,
        document_id: doc_str,
        task_id,
        title: next_title,
        status: next_status,
        occurrence_key: next_occurrence_key,
        next_due_at_ms,
        dedup_key: next_dedup_key,
        completed_count: next_completed_count,
        last_completion_id,
        display,
        url,
    }))
}

fn find_task_last_completion_id(
    snapshot: &crate::crdt::CrdtSnapshot,
    task_id: &str,
) -> Option<String> {
    let completions = snapshot.inside.get(task_id).map_or(&[][..], Vec::as_slice);
    resolve_completions(completions)
        .last()
        .map(|entry| entry.id.clone())
}

pub(crate) fn find_and_evaluate_task(
    snapshot: &crate::crdt::CrdtSnapshot,
    task_id: &str,
    now_ms: i64,
    writer_ids: &[String],
) -> Option<(
    String,
    planrs_automation::recurring::RecurringTaskEvaluation,
)> {
    for block in &snapshot.blocks {
        if block.get("type").and_then(serde_json::Value::as_str) != Some("recurring") {
            continue;
        }
        let Some(parent_id) = block.get("id").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let Some(children) = snapshot.inside.get(parent_id) else {
            continue;
        };
        for child in children {
            if child.get("type").and_then(serde_json::Value::as_str) != Some("recurring_task") {
                continue;
            }
            if child.get("id").and_then(serde_json::Value::as_str) != Some(task_id) {
                continue;
            }
            let completions = snapshot.inside.get(task_id).map_or(&[][..], Vec::as_slice);
            let task = parse_recurring_task_block(child, parent_id, completions)?;
            let eval = evaluate_recurring_task(&task, now_ms, Some(writer_ids));
            return Some((task.rotation_mode, eval));
        }
    }
    None
}

fn format_redirect_url(document_id: &str, block_id: Option<&str>) -> String {
    if let Some(block) = block_id.filter(|id| Uuid::parse_str(id).is_ok()) {
        format!("/#/p/{document_id}/b/{block}")
    } else {
        format!("/#/p/{document_id}")
    }
}

pub(crate) fn notification_target_url(action: &NotificationAction) -> String {
    match action {
        NotificationAction::Redirect {
            document_id,
            block_id,
            ..
        } if !document_id.trim().is_empty() => {
            format_redirect_url(document_id.trim(), block_id.as_deref())
        }
        NotificationAction::Redirect { .. } => "/#/notifications".to_owned(),
    }
}

fn truncate_utf8(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_owned();
    }
    let mut out: String = input
        .char_indices()
        .take_while(|(idx, ch)| idx + ch.len_utf8() <= max_bytes.saturating_sub(1))
        .map(|(_, ch)| ch)
        .collect();
    out.push('…');
    out
}

fn push_urgency(kind: NotificationKind) -> &'static str {
    match kind {
        NotificationKind::Mention
        | NotificationKind::CommentReply
        | NotificationKind::RecurringTaskDue => "high",
        NotificationKind::Automation => "normal",
    }
}

fn build_push_payload(record: &UserNotificationRecord) -> Vec<u8> {
    let url = notification_target_url(&record.action);
    let block_id = match &record.action {
        NotificationAction::Redirect { block_id, .. } => block_id.clone(),
    };
    let tag = record
        .dedup_key
        .clone()
        .unwrap_or_else(|| record.id.clone());
    let payload = serde_json::json!({
        "id": record.id,
        "kind": record.kind.as_str(),
        "title": truncate_utf8(&record.title, 200),
        "body": truncate_utf8(&record.body, 600),
        "tag": truncate_utf8(&tag, 256),
        "url": url,
        "document_id": record.document_id.map(|id| id.to_string()),
        "block_id": block_id,
        "created_at": record.created_at,
    });
    let bytes = payload.to_string().into_bytes();
    if bytes.len() <= MAX_PUSH_PLAINTEXT_BYTES {
        bytes
    } else {
        serde_json::json!({
            "id": record.id,
            "kind": record.kind.as_str(),
            "title": truncate_utf8(&record.title, 120),
            "body": "",
            "tag": truncate_utf8(&tag, 128),
            "url": "/#/notifications",
        })
        .to_string()
        .into_bytes()
    }
}

pub(crate) fn spawn_web_push_deliveries(state: &AppState, records: Vec<UserNotificationRecord>) {
    if records.is_empty() || !state.web_push.enabled {
        return;
    }
    let key = runtime_key(&state.web_push);
    let tracker = {
        let mut map = push_trackers()
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let tracker = Arc::clone(
            map.entry(key)
                .or_insert_with(|| Arc::new(PushTracker::new())),
        );
        let reserved = tracker
            .in_flight
            .try_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                (current < MAX_PENDING_PUSH_DELIVERIES).then_some(current + 1)
            })
            .is_ok();
        if !reserved {
            tracing::warn!("Dropped web push delivery batch due to pending queue limit");
            return;
        }
        TOTAL_IN_FLIGHT_PUSHES.fetch_add(1, Ordering::AcqRel);
        tracker
    };
    let guard = PushInFlightGuard {
        key,
        tracker: Arc::clone(&tracker),
    };
    let users = Arc::clone(&state.dependencies.user_repository);
    let runtime = Arc::clone(&state.web_push);
    tokio::spawn(
        async move {
            let _guard = guard;
            let Ok(_permit) = tracker.semaphore.clone().acquire_owned().await else {
                return;
            };
            deliver_web_pushes(users.as_ref(), runtime.as_ref(), &records).await;
        }
        .in_current_span(),
    );
}

#[cfg(test)]
pub(crate) async fn drain_pending_pushes(state: &AppState) {
    if TOTAL_IN_FLIGHT_PUSHES.load(Ordering::Acquire) == 0 {
        return;
    }
    let key = runtime_key(&state.web_push);
    let tracker = {
        let map = push_trackers()
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        map.get(&key).cloned()
    };
    let Some(tracker) = tracker else {
        return;
    };
    let deadline = tokio::time::Instant::now() + PUSH_DRAIN_TIMEOUT;
    loop {
        if tracker.in_flight.load(Ordering::Acquire) == 0 {
            return;
        }
        let notified = tracker.drained.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if tracker.in_flight.load(Ordering::Acquire) == 0 {
            return;
        }
        let Some(remaining) = deadline.checked_duration_since(tokio::time::Instant::now()) else {
            return;
        };
        if remaining.is_zero() || tokio::time::timeout(remaining, notified).await.is_err() {
            return;
        }
    }
}

async fn deliver_web_pushes(
    users: &dyn UserRepository,
    runtime: &WebPushRuntime,
    records: &[UserNotificationRecord],
) {
    let mut by_user: HashMap<UserId, Vec<&UserNotificationRecord>> = HashMap::new();
    for record in records {
        by_user.entry(record.user_id).or_default().push(record);
    }

    let mut vapid_key: Option<VapidKeyMaterial> = None;

    for (user_id, user_records) in by_user {
        let subs = match users.list_user_push_subscriptions(user_id).await {
            Ok(subs) if !subs.is_empty() => subs,
            Ok(_) => continue,
            Err(error) => {
                tracing::warn!(
                    user_id = %user_id,
                    error = &error as &dyn std::error::Error,
                    "Failed to list user push subscriptions"
                );
                continue;
            }
        };
        let key = if let Some(existing) = vapid_key.as_ref() {
            existing
        } else {
            match ensure_vapid_key(users, runtime).await {
                Ok(loaded) => vapid_key.insert(loaded),
                Err(error) => {
                    tracing::warn!(
                        error = %error,
                        "Failed to load VAPID key for web push delivery"
                    );
                    return;
                }
            }
        };

        for record in user_records {
            let payload = build_push_payload(record);
            let urgency = push_urgency(record.kind);
            let tag_str = record
                .dedup_key
                .as_deref()
                .map_or_else(|| record.id.clone(), str::to_owned);
            let message = PushMessage {
                plaintext: &payload,
                ttl_secs: PUSH_TTL_SECS,
                urgency,
                tag: Some(&tag_str),
            };
            for sub in &subs {
                let target = PushTarget {
                    endpoint: &sub.endpoint,
                    p256dh: &sub.p256dh,
                    auth: &sub.auth,
                };
                let request = match build_push_request(key, &runtime.subject, &target, &message) {
                    Ok(req) => req,
                    Err(PushError::InvalidEndpoint | PushError::InvalidKeys) => {
                        let _ = users
                            .delete_push_subscription_by_endpoint(&sub.endpoint)
                            .await;
                        continue;
                    }
                    Err(error) => {
                        tracing::warn!(
                            error = %error,
                            "Failed to build web push payload"
                        );
                        continue;
                    }
                };
                match runtime.transport.send(request).await {
                    Ok(PushDeliveryOutcome::Gone) => {
                        let _ = users
                            .delete_push_subscription_by_endpoint(&sub.endpoint)
                            .await;
                    }
                    Ok(PushDeliveryOutcome::Delivered | PushDeliveryOutcome::Failed)
                    | Err(PushError::Rejected { .. }) => {}
                    Err(error) => {
                        tracing::warn!(
                            error = %error,
                            "Failed to deliver web push notification"
                        );
                    }
                }
            }
        }
    }
}
