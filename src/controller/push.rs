#[cfg(test)]
use std::time::Duration;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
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
    RecurringTaskIndexMetadata, evaluate_indexed_recurring_task_with_groups,
    recurring_eval_targets_user, resolve_completions,
};
use serde::{Deserialize, Serialize};
use tracing::Instrument as _;
use uuid::Uuid;

use super::access::{
    AccessPrincipal, document_access_contexts_with_relations, document_with_access,
    document_writers_for_summaries_with_users, document_writers_for_summary_with_users,
    effective_access, effective_relations, group_members_from_users,
};
use super::error::{ApiErrorCode, HandlerError, HttpApiError, client_message};
use super::events::{
    NotificationEvent, RecurringTasksEvent, publish_notification_event,
    publish_recurring_tasks_changed,
};
use super::router::AppState;
use super::session::AuthenticatedUser;
use super::ws_session::{Persisted, publish_outcome};
pub(crate) use crate::ports::repository::find_and_evaluate_task_with_groups;
use crate::{
    ports::repository::{
        DocumentCommand, DocumentId, NewUserNotification, NotificationAction, NotificationKind,
        PushSubscriptionInput, RepositoryError, SubjectId, UserId, UserNotificationRecord,
        UserRepository, VapidKeyRecord,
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
pub(super) const DEFAULT_RECURRING_TASKS_LIMIT: usize = 64;
const MAX_RECURRING_TASKS_LIMIT: usize = 200;
const MAX_INDEXED_RECURRING_SCAN: i64 = 512;
const MAX_INDEXED_RECURRING_SCAN_BATCHES: usize = 32;
const MAX_OFFLINE_COMPLETION_BACKDATE_MS: i64 = 30 * 24 * 60 * 60 * 1_000;
const MAX_USER_AGENT_BYTES: usize = 256;
const PUSH_TTL_SECS: u32 = 86_400;
#[cfg(test)]
const PUSH_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

pub(crate) fn recurring_dedup_key(doc_id: &str, task_id: &str, occurrence_key: &str) -> String {
    format!("recurring:{doc_id}:{task_id}:{occurrence_key}")
}

pub(crate) fn extract_recurring_occurrence_key(dedup_key: &str) -> Option<&str> {
    let trimmed = dedup_key.trim();
    if !trimmed.starts_with("recurring:") {
        return None;
    }
    let idx = trimmed.rfind(":count:")?;
    let candidate = &trimmed[idx + 1..];
    let rest = candidate.strip_prefix("count:")?;
    let (count_part, due_part) = rest.split_once('@')?;
    if count_part.is_empty()
        || due_part.is_empty()
        || !count_part.bytes().all(|b| b.is_ascii_digit())
        || !due_part.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some(candidate)
}

fn legacy_recurring_dedup_key(doc_id: &str, task_title: &str, occurrence_key: &str) -> String {
    format!("recurring:{doc_id}:Task due: {task_title}:{occurrence_key}")
}

fn is_covered_by_read_cursor(
    record: &UserNotificationRecord,
    read_cursor_ms: Option<i64>,
    read_cursor_id: Option<&str>,
) -> bool {
    let Some(cursor_ms) = read_cursor_ms else {
        return false;
    };
    let Ok(created) = DateTime::parse_from_rfc3339(&record.created_at) else {
        return false;
    };
    let created_ms = created.timestamp_millis();
    created_ms < cursor_ms
        || (created_ms == cursor_ms && read_cursor_id.is_none_or(|cid| record.id.as_str() <= cid))
}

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
    let _ = (&payload.title, &payload.body, &payload.created_at);
    let requested_kind_allows_recurring = payload
        .kind
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .is_none_or(|raw| {
            NotificationKind::parse(raw).ok() == Some(NotificationKind::RecurringTaskDue)
        });
    if updated.is_none()
        && requested_kind_allows_recurring
        && let Some(dedup_key) = dedup_key
        && let Some(task_id) = payload
            .block_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty() && value.len() <= 128)
        && let Some(raw_doc_id) = payload
            .document_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        && let Ok(doc_id) = DocumentId::parse(raw_doc_id)
    {
        let principal =
            AccessPrincipal::authenticated(SubjectId::user(user.user_id), user.groups.clone());
        if let Some((summary, access)) = document_with_access(&state, &principal, doc_id)
            .await
            .map_err(internal_error)?
            && access.can_read()
            && summary.deleted_at.is_none()
            && let Some(loaded) = state
                .dependencies
                .document_repository
                .load_document(doc_id)
                .await
                .map_err(internal_error)?
            && let Ok(snapshot) = loaded.document().snapshot()
        {
            let now = Utc::now();
            let now_ms = now.timestamp_millis();
            let all_users = state
                .dependencies
                .user_repository
                .list_users()
                .await
                .map_err(internal_error)?;
            let writers = document_writers_for_summary_with_users(&state, &summary, &all_users)
                .await
                .map_err(internal_error)?;
            let group_members = group_members_from_users(&all_users);
            let user_can_write = writers.contains(&user.user_id);
            let writer_ids: Vec<String> = writers.into_iter().map(|id| id.to_string()).collect();
            let user_id_str = user.user_id.to_string();
            if let Some((_, eval)) = find_and_evaluate_task_with_groups(
                &snapshot,
                task_id,
                now_ms,
                &writer_ids,
                Some(&group_members),
            ) && let Some(due_ms) = eval.trigger_due_at_ms.filter(|&ms| ms <= now_ms)
                && matches!(eval.status, "due" | "overdue")
            {
                let eligible = recurring_eval_targets_user(&eval, &user_id_str, user_can_write);
                let doc_str = doc_id.to_string();
                let occurrence_key = format!("count:{}@{due_ms}", eval.next_count);
                let server_dedup_key = recurring_dedup_key(&doc_str, task_id, &occurrence_key);
                let legacy_dedup_key =
                    legacy_recurring_dedup_key(&doc_str, &eval.title, &occurrence_key);
                if eligible && (dedup_key == server_dedup_key || dedup_key == legacy_dedup_key) {
                    if dedup_key != server_dedup_key {
                        updated = state
                            .dependencies
                            .user_repository
                            .mark_user_notification_read_by_dedup_key(
                                user.user_id,
                                &server_dedup_key,
                            )
                            .await
                            .map_err(internal_error)?;
                    }
                    if updated.is_none() && dedup_key != legacy_dedup_key {
                        updated = state
                            .dependencies
                            .user_repository
                            .mark_user_notification_read_by_dedup_key(
                                user.user_id,
                                &legacy_dedup_key,
                            )
                            .await
                            .map_err(internal_error)?;
                    }
                    if updated.is_none() {
                        let entry = NewUserNotification {
                            user_id: user.user_id,
                            kind: NotificationKind::RecurringTaskDue,
                            title: planrs_automation::RECURRING_REMINDER_TITLE.to_owned(),
                            body: planrs_automation::format_recurring_due_body(&eval.title),
                            actor_id: None,
                            document_id: Some(doc_id),
                            action: NotificationAction::Redirect {
                                document_id: doc_str,
                                block_id: Some(task_id.to_owned()),
                                property: None,
                                label: None,
                            },
                            dedup_key: Some(server_dedup_key.clone()),
                            created_at: DateTime::from_timestamp_millis(due_ms).or(Some(now)),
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
                            .mark_user_notification_read_by_dedup_key(
                                user.user_id,
                                &server_dedup_key,
                            )
                            .await
                            .map_err(internal_error)?;
                    }
                }
            }
        }
    }
    if let Some(record) = updated {
        let is_recurring = record.kind == NotificationKind::RecurringTaskDue;
        publish_notification_event(
            &state,
            user.user_id,
            NotificationEvent::Created(Box::new(record)),
        );
        if is_recurring {
            publish_recurring_tasks_changed(&state, RecurringTasksEvent::Users(vec![user.user_id]));
        }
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
    #[serde(skip_serializing_if = "Option::is_none")]
    occurrence_key: Option<String>,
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(super) struct UserRecurringTask {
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(super) struct RecurringDisplayMeta {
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

pub(super) struct UserRecurringTasksData {
    pub(super) checked_at_ms: i64,
    pub(super) tasks: Vec<UserRecurringTask>,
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
        .filter(|next_id| eval.assignee.as_deref() != Some(*next_id))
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

async fn build_unread_push_notifications(
    state: &AppState,
    principal: &AccessPrincipal,
    relations: &[crate::auth::AccessRelation],
    recent: &[UserNotificationRecord],
    read_cursor_ms: Option<i64>,
    read_cursor_id: Option<&str>,
) -> Result<Vec<UnreadPushNotification>, RepositoryError> {
    let unread_candidates: Vec<&UserNotificationRecord> = recent
        .iter()
        .filter(|record| {
            record.read_at.is_none()
                && !is_covered_by_read_cursor(record, read_cursor_ms, read_cursor_id)
        })
        .collect();
    if unread_candidates.is_empty() {
        return Ok(Vec::new());
    }
    let mut doc_ids = Vec::new();
    let mut seen_docs = HashSet::new();
    for item in &unread_candidates {
        if let Some(doc_id) = item.document_id
            && seen_docs.insert(doc_id)
        {
            doc_ids.push(doc_id);
        }
        let NotificationAction::Redirect {
            document_id: ref target_str,
            ..
        } = item.action;
        if let Ok(target_doc_id) = DocumentId::parse(target_str)
            && seen_docs.insert(target_doc_id)
        {
            doc_ids.push(target_doc_id);
        }
    }
    let readable_docs: HashSet<DocumentId> = if doc_ids.is_empty() {
        HashSet::new()
    } else {
        let summaries = state
            .dependencies
            .document_repository
            .get_document_summaries(&doc_ids)
            .await?;
        let (control, chains) = document_access_contexts_with_relations(
            state,
            principal,
            &summaries,
            relations.to_vec(),
        )
        .await?;
        summaries
            .iter()
            .zip(chains)
            .filter_map(|(summary, metas)| {
                if summary.deleted_at.is_some() {
                    return None;
                }
                let access = effective_access(principal, control.document_access(&metas[0]), false);
                access.can_read().then_some(summary.id)
            })
            .collect()
    };
    let mut unread_notifications = Vec::new();
    for record in unread_candidates {
        if record
            .document_id
            .is_some_and(|doc_id| !readable_docs.contains(&doc_id))
        {
            continue;
        }
        let mut action = record.action.clone();
        let NotificationAction::Redirect {
            document_id: ref target_str,
            ..
        } = action;
        if let Ok(target_doc_id) = DocumentId::parse(target_str)
            && Some(target_doc_id) != record.document_id
            && !readable_docs.contains(&target_doc_id)
        {
            if let Some(owner_doc_id) = record.document_id {
                action = NotificationAction::Redirect {
                    document_id: owner_doc_id.to_string(),
                    block_id: None,
                    property: None,
                    label: None,
                };
            } else {
                continue;
            }
        }
        let block_id = match &action {
            NotificationAction::Redirect { block_id, .. } => block_id.clone(),
        };
        let tag = record
            .dedup_key
            .clone()
            .unwrap_or_else(|| record.id.clone());
        let occurrence_key = (record.kind == NotificationKind::RecurringTaskDue)
            .then(|| {
                record
                    .dedup_key
                    .as_deref()
                    .and_then(extract_recurring_occurrence_key)
                    .map(str::to_owned)
            })
            .flatten();
        unread_notifications.push(UnreadPushNotification {
            id: record.id.clone(),
            kind: record.kind.as_str().to_owned(),
            title: truncate_utf8(&record.title, 200),
            body: truncate_utf8(&record.body, 600),
            tag: truncate_utf8(&tag, 256),
            url: notification_target_url(&action),
            document_id: record.document_id.map(|id| id.to_string()),
            block_id,
            occurrence_key,
            created_at: record.created_at.clone(),
        });
        if unread_notifications.len() >= 15 {
            break;
        }
    }
    Ok(unread_notifications)
}

#[derive(Clone, Copy)]
pub(super) enum KnownReadCursor<'a> {
    Unknown,
    Known(Option<&'a crate::ports::repository::NotificationReadCursor>),
}

pub(super) async fn load_user_recurring_tasks(
    state: &AppState,
    principal: &AccessPrincipal,
    user_id: UserId,
    user_groups: &[String],
    relations: &[crate::auth::AccessRelation],
    known_read_cursor: KnownReadCursor<'_>,
    limit: usize,
) -> Result<UserRecurringTasksData, RepositoryError> {
    let now = Utc::now();
    let now_ms = now.timestamp_millis();
    let user_id_str = user_id.to_string();

    let mut checked_docs: HashMap<DocumentId, Option<crate::ports::repository::DocumentSummary>> =
        HashMap::new();
    let mut cached_users: Option<Vec<crate::ports::repository::UserSummary>> = None;
    let mut cached_group_members: Option<BTreeMap<String, Vec<String>>> = None;
    let mut user_names: Option<HashMap<String, String>> = None;
    let mut cached_writers: HashMap<DocumentId, Vec<String>> = HashMap::new();
    let mut fallback_snapshots: HashMap<DocumentId, Option<crate::crdt::CrdtSnapshot>> =
        HashMap::new();

    let mut tasks = Vec::new();
    let mut task_legacy_keys: Vec<String> = Vec::new();
    let mut scan_cursor: Option<(DateTime<Utc>, DocumentId, String)> = None;
    for _ in 0..MAX_INDEXED_RECURRING_SCAN_BATCHES {
        let after = scan_cursor
            .as_ref()
            .map(|(at, doc_id, task_id)| (*at, *doc_id, task_id.as_str()));
        let indexed = state
            .dependencies
            .document_repository
            .list_recurring_task_triggers(after, MAX_INDEXED_RECURRING_SCAN)
            .await?;
        if indexed.is_empty() {
            break;
        }
        let batch_len = indexed.len();
        scan_cursor = indexed
            .last()
            .map(|entry| (entry.fire_at, entry.document.id, entry.task_id.clone()));

        let mut unchecked_summaries = Vec::new();
        let mut seen_unchecked = HashSet::new();
        for entry in &indexed {
            if !checked_docs.contains_key(&entry.document.id)
                && seen_unchecked.insert(entry.document.id)
            {
                unchecked_summaries.push(entry.document.clone());
            }
        }
        if !unchecked_summaries.is_empty() {
            let (control, chains) = document_access_contexts_with_relations(
                state,
                principal,
                &unchecked_summaries,
                relations.to_vec(),
            )
            .await?;
            for (summary, metas) in unchecked_summaries.into_iter().zip(chains) {
                let writable = metas.first().is_some_and(|meta| {
                    let access = effective_access(
                        principal,
                        control.document_access(meta),
                        summary.deleted_at.is_some(),
                    );
                    summary.deleted_at.is_none() && access.can_write()
                });
                let doc_id = summary.id;
                checked_docs.insert(doc_id, writable.then_some(summary));
            }
        }

        for entry in indexed {
            if tasks.len() >= limit {
                break;
            }
            let Some(summary) = checked_docs
                .get(&entry.document.id)
                .and_then(Option::as_ref)
            else {
                continue;
            };
            let meta: Option<RecurringTaskIndexMetadata> = entry
                .metadata
                .and_then(|value| serde_json::from_value(value).ok());

            let evaluated = if let Some(meta) = meta {
                let matches_any_group = |target_groups: &[String]| {
                    target_groups.iter().any(|group| {
                        group == crate::auth::MEMBER_GROUP
                            || user_groups.iter().any(|ug| ug.eq_ignore_ascii_case(group))
                    })
                };
                if meta.rotation_mode == "unassigned" {
                    if !meta.assignee_groups.is_empty() && !matches_any_group(&meta.assignee_groups)
                    {
                        continue;
                    }
                } else {
                    let in_targets = meta.assignees.iter().any(|id| id == &user_id_str)
                        || matches_any_group(&meta.assignee_groups);
                    if meta.pool_mode == "include"
                        && (!meta.assignees.is_empty() || !meta.assignee_groups.is_empty())
                        && !in_targets
                    {
                        continue;
                    }
                    if meta.pool_mode == "exclude" && in_targets {
                        continue;
                    }
                }
                let eval = if meta.rotation_mode == "unassigned" && meta.assignee_groups.is_empty()
                {
                    evaluate_indexed_recurring_task_with_groups(
                        &entry.task_id,
                        entry.parent_block_id.as_deref().unwrap_or(""),
                        entry.fire_at.timestamp_millis(),
                        &meta,
                        now_ms,
                        None,
                        None,
                    )
                } else {
                    if cached_users.is_none() {
                        cached_users = Some(state.dependencies.user_repository.list_users().await?);
                    }
                    if cached_group_members.is_none() {
                        cached_group_members = Some(group_members_from_users(
                            cached_users.as_deref().unwrap_or(&[]),
                        ));
                    }
                    if let std::collections::hash_map::Entry::Vacant(slot) =
                        cached_writers.entry(entry.document.id)
                    {
                        let writers = document_writers_for_summary_with_users(
                            state,
                            summary,
                            cached_users.as_deref().unwrap_or(&[]),
                        )
                        .await?;
                        slot.insert(writers.into_iter().map(|id| id.to_string()).collect());
                    }
                    let writer_ids = cached_writers
                        .get(&entry.document.id)
                        .map_or(&[][..], Vec::as_slice);
                    evaluate_indexed_recurring_task_with_groups(
                        &entry.task_id,
                        entry.parent_block_id.as_deref().unwrap_or(""),
                        entry.fire_at.timestamp_millis(),
                        &meta,
                        now_ms,
                        Some(writer_ids),
                        cached_group_members.as_ref(),
                    )
                };
                Some((meta.rotation_mode, eval, meta.last_completion_id))
            } else {
                if cached_users.is_none() {
                    cached_users = Some(state.dependencies.user_repository.list_users().await?);
                }
                if cached_group_members.is_none() {
                    cached_group_members = Some(group_members_from_users(
                        cached_users.as_deref().unwrap_or(&[]),
                    ));
                }
                if let std::collections::hash_map::Entry::Vacant(slot) =
                    cached_writers.entry(entry.document.id)
                {
                    let writers = document_writers_for_summary_with_users(
                        state,
                        summary,
                        cached_users.as_deref().unwrap_or(&[]),
                    )
                    .await?;
                    slot.insert(writers.into_iter().map(|id| id.to_string()).collect());
                }
                if let std::collections::hash_map::Entry::Vacant(slot) =
                    fallback_snapshots.entry(entry.document.id)
                {
                    let loaded = state
                        .dependencies
                        .document_repository
                        .load_document(entry.document.id)
                        .await?;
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
                        let (rotation_mode, eval) = find_and_evaluate_task_with_groups(
                            snapshot,
                            &entry.task_id,
                            now_ms,
                            writer_ids,
                            cached_group_members.as_ref(),
                        )?;
                        let last_id = find_task_last_completion_id(snapshot, &entry.task_id);
                        Some((rotation_mode, eval, last_id))
                    })
            };

            let Some((rotation_mode, eval, last_completion_id)) = evaluated else {
                continue;
            };
            let assigned_to_user = recurring_eval_targets_user(&eval, &user_id_str, true);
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
                    cached_users = Some(state.dependencies.user_repository.list_users().await?);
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
            let dedup_key = recurring_dedup_key(&doc_str, &entry.task_id, &occurrence_key);
            let legacy_key = legacy_recurring_dedup_key(&doc_str, &eval.title, &occurrence_key);
            let due = matches!(eval.status, "due" | "overdue") && due_ms <= now_ms;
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
            task_legacy_keys.push(legacy_key);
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

        if tasks.len() >= limit
            || i64::try_from(batch_len).unwrap_or(MAX_INDEXED_RECURRING_SCAN)
                < MAX_INDEXED_RECURRING_SCAN
        {
            break;
        }
    }

    let mut due_dedup_keys = Vec::new();
    let mut seen_dedup = HashSet::new();
    for (task, legacy_key) in tasks.iter().zip(&task_legacy_keys) {
        if task.due {
            if seen_dedup.insert(task.dedup_key.as_str()) {
                due_dedup_keys.push(task.dedup_key.clone());
            }
            if seen_dedup.insert(legacy_key.as_str()) {
                due_dedup_keys.push(legacy_key.clone());
            }
        }
    }
    if !due_dedup_keys.is_empty() {
        let fetched_cursor;
        let resolved_cursor = if let KnownReadCursor::Known(cursor) = known_read_cursor {
            cursor
        } else {
            fetched_cursor = state
                .dependencies
                .user_repository
                .get_notification_read_cursor(user_id)
                .await?;
            fetched_cursor.as_ref()
        };
        let read_cursor_ms = resolved_cursor
            .and_then(|cursor| DateTime::parse_from_rfc3339(&cursor.read_at).ok())
            .map(|at| at.timestamp_millis());
        let read_cursor_id = resolved_cursor.and_then(|cursor| cursor.notification_id.as_deref());
        let matched = state
            .dependencies
            .user_repository
            .list_user_notifications_by_dedup_keys(user_id, &due_dedup_keys)
            .await?;
        let acknowledged: HashSet<String> = matched
            .iter()
            .filter(|record| {
                record.read_at.is_some()
                    || is_covered_by_read_cursor(record, read_cursor_ms, read_cursor_id)
            })
            .filter_map(|record| record.dedup_key.clone())
            .collect();
        if !acknowledged.is_empty() {
            for (task, legacy_key) in tasks.iter_mut().zip(&task_legacy_keys) {
                if task.due
                    && (acknowledged.contains(task.dedup_key.as_str())
                        || acknowledged.contains(legacy_key.as_str()))
                {
                    task.due = false;
                }
            }
        }
    }

    Ok(UserRecurringTasksData {
        checked_at_ms: now_ms,
        tasks,
    })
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
    let limit = query
        .limit
        .unwrap_or(DEFAULT_RECURRING_TASKS_LIMIT)
        .clamp(1, MAX_RECURRING_TASKS_LIMIT);
    let user_groups = user.groups.clone();
    let principal = AccessPrincipal::authenticated(SubjectId::user(user.user_id), user.groups);

    let (read_cursor, recent, relations) = tokio::try_join!(
        state
            .dependencies
            .user_repository
            .get_notification_read_cursor(user.user_id),
        state
            .dependencies
            .user_repository
            .list_user_notifications(user.user_id, None, 100),
        effective_relations(&state, &principal),
    )
    .map_err(internal_error)?;

    let read_cursor_ms = read_cursor
        .as_ref()
        .and_then(|cursor| DateTime::parse_from_rfc3339(&cursor.read_at).ok())
        .map(|at| at.timestamp_millis());
    let read_cursor_id = read_cursor
        .as_ref()
        .and_then(|cursor| cursor.notification_id.as_deref());
    let (unread_notifications, recurring) = tokio::try_join!(
        build_unread_push_notifications(
            &state,
            &principal,
            &relations,
            &recent,
            read_cursor_ms,
            read_cursor_id,
        ),
        load_user_recurring_tasks(
            &state,
            &principal,
            user.user_id,
            &user_groups,
            &relations,
            KnownReadCursor::Known(read_cursor.as_ref()),
            limit,
        ),
    )
    .map_err(internal_error)?;

    Ok(Json(UserRecurringTasksResponse {
        checked_at_ms: recurring.checked_at_ms,
        tasks: recurring.tasks,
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

    let (read_cursor, recent, relations) = tokio::try_join!(
        state
            .dependencies
            .user_repository
            .get_notification_read_cursor(user.user_id),
        state
            .dependencies
            .user_repository
            .list_user_notifications(user.user_id, None, 100),
        effective_relations(&state, &principal),
    )
    .map_err(internal_error)?;
    let read_cursor_ms = read_cursor
        .as_ref()
        .and_then(|cursor| DateTime::parse_from_rfc3339(&cursor.read_at).ok())
        .map(|at| at.timestamp_millis());
    let read_cursor_id = read_cursor
        .as_ref()
        .and_then(|cursor| cursor.notification_id.as_deref());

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
    let mut verify_group_members: Option<BTreeMap<String, Vec<String>>> = None;
    if !doc_ids.is_empty() {
        let summaries = state
            .dependencies
            .document_repository
            .get_document_summaries(&doc_ids)
            .await
            .map_err(internal_error)?;
        let live_summaries: Vec<crate::ports::repository::DocumentSummary> = summaries
            .into_iter()
            .filter(|summary| summary.deleted_at.is_none())
            .collect();
        if !live_summaries.is_empty() {
            let (control, chains) = document_access_contexts_with_relations(
                &state,
                &principal,
                &live_summaries,
                relations.clone(),
            )
            .await
            .map_err(internal_error)?;
            let readable_summaries: Vec<crate::ports::repository::DocumentSummary> = live_summaries
                .into_iter()
                .zip(chains)
                .filter_map(|(summary, metas)| {
                    let meta = metas.first()?;
                    let access = effective_access(&principal, control.document_access(meta), false);
                    access.can_read().then_some(summary)
                })
                .collect();
            if !readable_summaries.is_empty() {
                let readable_ids: Vec<DocumentId> = readable_summaries
                    .iter()
                    .map(|summary| summary.id)
                    .collect();
                let (loaded_docs, all_users) = tokio::try_join!(
                    state
                        .dependencies
                        .document_repository
                        .load_documents(&readable_ids),
                    state.dependencies.user_repository.list_users(),
                )
                .map_err(internal_error)?;
                verify_group_members = Some(group_members_from_users(&all_users));
                let writers_by_doc = document_writers_for_summaries_with_users(
                    &state,
                    &readable_summaries,
                    &all_users,
                )
                .await
                .map_err(internal_error)?;
                for doc_id in readable_ids {
                    let Some(Ok(loaded)) = loaded_docs.get(&doc_id) else {
                        continue;
                    };
                    let Ok(snapshot) = loaded.document().snapshot() else {
                        continue;
                    };
                    let writers = writers_by_doc.get(&doc_id).map_or(&[][..], Vec::as_slice);
                    let user_can_write = writers.contains(&user.user_id);
                    let writer_ids: Vec<String> = writers.iter().map(ToString::to_string).collect();
                    snapshots.insert(doc_id, (snapshot, writer_ids, user_can_write));
                }
            }
        }
    }

    let mut results = Vec::with_capacity(normalized.len());
    let mut legacy_keys: Vec<Option<String>> = Vec::with_capacity(normalized.len());
    for (doc_id, doc_str, task_id) in normalized {
        let url = format_redirect_url(&doc_str, Some(&task_id));
        let Some((snapshot, writer_ids, user_can_write)) = snapshots.get(&doc_id) else {
            legacy_keys.push(None);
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
        let evaluated = find_and_evaluate_task_with_groups(
            snapshot,
            &task_id,
            now_ms,
            writer_ids,
            verify_group_members.as_ref(),
        );
        let Some((_, eval)) = evaluated else {
            legacy_keys.push(None);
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
        let eligible = recurring_eval_targets_user(&eval, &user_id_str, *user_can_write);
        let due_ms = eval.trigger_due_at_ms;
        let occurrence_key = due_ms.map(|ms| format!("count:{}@{ms}", eval.next_count));
        let title = planrs_automation::RECURRING_REMINDER_TITLE.to_owned();
        let body = planrs_automation::format_recurring_due_body(&eval.title);
        let dedup_key = occurrence_key
            .as_deref()
            .map(|occ| recurring_dedup_key(&doc_str, &task_id, occ));
        let legacy_key = occurrence_key
            .as_deref()
            .map(|occ| legacy_recurring_dedup_key(&doc_str, &eval.title, occ));
        let due = eligible
            && matches!(eval.status, "due" | "overdue")
            && due_ms.is_some_and(|ms| ms <= now_ms);
        legacy_keys.push(legacy_key);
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

    let mut due_dedup_keys = Vec::new();
    let mut seen_dedup = HashSet::new();
    for (result, legacy_key) in results.iter().zip(&legacy_keys) {
        if result.due {
            if let Some(key) = result.dedup_key.as_deref()
                && seen_dedup.insert(key)
            {
                due_dedup_keys.push(key.to_owned());
            }
            if let Some(key) = legacy_key.as_deref()
                && seen_dedup.insert(key)
            {
                due_dedup_keys.push(key.to_owned());
            }
        }
    }
    if !due_dedup_keys.is_empty() {
        let matched = state
            .dependencies
            .user_repository
            .list_user_notifications_by_dedup_keys(user.user_id, &due_dedup_keys)
            .await
            .map_err(internal_error)?;
        let acknowledged: HashSet<String> = matched
            .iter()
            .filter(|record| {
                record.read_at.is_some()
                    || is_covered_by_read_cursor(record, read_cursor_ms, read_cursor_id)
            })
            .filter_map(|record| record.dedup_key.clone())
            .collect();
        if !acknowledged.is_empty() {
            for (result, legacy_key) in results.iter_mut().zip(&legacy_keys) {
                if result.due
                    && (result
                        .dedup_key
                        .as_deref()
                        .is_some_and(|key| acknowledged.contains(key))
                        || legacy_key
                            .as_deref()
                            .is_some_and(|key| acknowledged.contains(key)))
                {
                    result.due = false;
                }
            }
        }
    }

    let unread_notifications = build_unread_push_notifications(
        &state,
        &principal,
        &relations,
        &recent,
        read_cursor_ms,
        read_cursor_id,
    )
    .await
    .map_err(internal_error)?;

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
    let initial_loaded = state
        .dependencies
        .document_repository
        .load_document(doc_id)
        .await
        .map_err(internal_error)?
        .ok_or_else(|| {
            HttpApiError::new(
                StatusCode::NOT_FOUND,
                ApiErrorCode::NotFound,
                "Document not found",
            )
        })?;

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
    let group_members = group_members_from_users(&all_users);
    let writers = document_writers_for_summary_with_users(&state, &summary, &all_users)
        .await
        .map_err(internal_error)?;
    let writer_ids: Vec<String> = writers.into_iter().map(|id| id.to_string()).collect();

    let initial_snapshot = initial_loaded
        .document()
        .snapshot()
        .map_err(|error| internal_error(error.to_string()))?;
    let Some((_, initial_eval)) = find_and_evaluate_task_with_groups(
        &initial_snapshot,
        &task_id,
        now_ms,
        &writer_ids,
        Some(&group_members),
    ) else {
        return Err(HttpApiError::new(
            StatusCode::NOT_FOUND,
            ApiErrorCode::NotFound,
            "Recurring task not found",
        ));
    };
    let user_id_str = user.user_id.to_string();
    let initial_occurrence_key = initial_eval
        .trigger_due_at_ms
        .map(|ms| format!("count:{}@{ms}", initial_eval.next_count));
    let requested_occurrence_key = payload
        .occurrence_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    let effective_requested_occurrence_key = requested_occurrence_key
        .clone()
        .or_else(|| initial_occurrence_key.clone());
    let effective_completed_at_ms = payload
        .completed_at_ms
        .filter(|&ms| {
            ms > 0
                && ms <= now_ms
                && now_ms.saturating_sub(ms) <= MAX_OFFLINE_COMPLETION_BACKDATE_MS
        })
        .unwrap_or(now_ms);
    let new_completion_id = Uuid::now_v7().to_string();

    let outcome = match state
        .dependencies
        .document_repository
        .apply_command(
            doc_id,
            user.user_id,
            DocumentCommand::CompleteRecurringTask {
                task_id: task_id.clone(),
                requested_occurrence_key: effective_requested_occurrence_key.clone(),
                completion_id: new_completion_id.clone(),
                completed_by: user_id_str.clone(),
                completed_at_ms: effective_completed_at_ms,
                now_ms,
                writer_ids: writer_ids.clone(),
            },
        )
        .await
    {
        Ok(Some(outcome)) => outcome,
        Ok(None) | Err(RepositoryError::DocumentTrashed) => {
            return Err(HttpApiError::new(
                StatusCode::NOT_FOUND,
                ApiErrorCode::NotFound,
                "Document not found",
            ));
        }
        Err(error) => return Err(internal_error(error)),
    };
    let persisted = publish_outcome(&state, doc_id, outcome);
    if let Persisted::Stored(ref published) = persisted
        && !published.detected_notifications.is_empty()
    {
        super::notifications::spawn_document_notifications(
            Arc::clone(&state),
            doc_id,
            published.actor_id,
            published.detected_notifications.clone(),
        );
    }
    let was_stored = matches!(persisted, Persisted::Stored(_));

    if (was_stored || requested_occurrence_key.is_some())
        && let Some(old_occ) = effective_requested_occurrence_key.as_deref()
    {
        let old_dedup_key = recurring_dedup_key(&doc_str, &task_id, old_occ);
        let mut marked = state
            .dependencies
            .user_repository
            .mark_user_notification_read_by_dedup_key(user.user_id, &old_dedup_key)
            .await
            .ok()
            .flatten();
        if marked.is_none() {
            let legacy_key = legacy_recurring_dedup_key(&doc_str, &initial_eval.title, old_occ);
            marked = state
                .dependencies
                .user_repository
                .mark_user_notification_read_by_dedup_key(user.user_id, &legacy_key)
                .await
                .ok()
                .flatten();
        }
        if let Some(record) = marked {
            publish_notification_event(
                &state,
                user.user_id,
                NotificationEvent::Created(Box::new(record)),
            );
        }
    }

    let updated_snapshot = state
        .dependencies
        .document_repository
        .load_document(doc_id)
        .await
        .map_err(internal_error)?
        .ok_or_else(|| {
            HttpApiError::new(
                StatusCode::NOT_FOUND,
                ApiErrorCode::NotFound,
                "Document not found",
            )
        })?
        .document()
        .snapshot()
        .map_err(|error| internal_error(error.to_string()))?;
    let Some((next_rotation_mode, next_eval)) = find_and_evaluate_task_with_groups(
        &updated_snapshot,
        &task_id,
        now_ms,
        &writer_ids,
        Some(&group_members),
    ) else {
        return Err(HttpApiError::new(
            StatusCode::NOT_FOUND,
            ApiErrorCode::NotFound,
            "Recurring task not found",
        ));
    };
    let assigned_to_user = recurring_eval_targets_user(&next_eval, &user_id_str, true);
    let display =
        build_recurring_display_meta(&next_eval, &next_rotation_mode, &user_id_str, &user_names);
    let next_due_at_ms = next_eval.trigger_due_at_ms;
    let next_occurrence_key =
        next_due_at_ms.map(|ms| format!("count:{}@{ms}", next_eval.next_count));
    let next_title = next_eval.title;
    let next_status = next_eval.status.to_owned();
    let next_dedup_key = next_occurrence_key
        .as_deref()
        .map(|occ| recurring_dedup_key(&doc_str, &task_id, occ));
    let next_completed_count = next_eval.completed_count;
    let completion_id = if was_stored {
        find_task_last_completion_id(&updated_snapshot, &task_id).or(Some(new_completion_id))
    } else {
        find_task_last_completion_id(&updated_snapshot, &task_id)
    };

    Ok(Json(CompleteRecurringResponse {
        completed: true,
        already_completed: !was_stored,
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
    let requested_id = payload
        .completion_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    if requested_id.is_none() && payload.completed_count.is_none() {
        return Err(HttpApiError::new(
            StatusCode::BAD_REQUEST,
            ApiErrorCode::BadRequest,
            "completion_id or completed_count is required",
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
    let group_members = group_members_from_users(&all_users);
    let writers = document_writers_for_summary_with_users(&state, &summary, &all_users)
        .await
        .map_err(internal_error)?;
    let writer_ids: Vec<String> = writers.into_iter().map(|id| id.to_string()).collect();
    let user_id_str = user.user_id.to_string();

    let outcome = match state
        .dependencies
        .document_repository
        .apply_command(
            doc_id,
            user.user_id,
            DocumentCommand::UndoRecurringTask {
                task_id: task_id.clone(),
                completion_id: requested_id,
                completed_count: payload.completed_count,
                actor_id: user_id_str.clone(),
                now_ms,
                writer_ids: writer_ids.clone(),
            },
        )
        .await
    {
        Ok(Some(outcome)) => outcome,
        Ok(None) | Err(RepositoryError::DocumentTrashed) => {
            return Err(HttpApiError::new(
                StatusCode::NOT_FOUND,
                ApiErrorCode::NotFound,
                "Document not found",
            ));
        }
        Err(error) => return Err(internal_error(error)),
    };
    let persisted = publish_outcome(&state, doc_id, outcome);
    if let Persisted::Stored(ref published) = persisted
        && !published.detected_notifications.is_empty()
    {
        super::notifications::spawn_document_notifications(
            Arc::clone(&state),
            doc_id,
            published.actor_id,
            published.detected_notifications.clone(),
        );
    }
    let was_stored = matches!(persisted, Persisted::Stored(_));

    let updated_snapshot = state
        .dependencies
        .document_repository
        .load_document(doc_id)
        .await
        .map_err(internal_error)?
        .ok_or_else(|| {
            HttpApiError::new(
                StatusCode::NOT_FOUND,
                ApiErrorCode::NotFound,
                "Document not found",
            )
        })?
        .document()
        .snapshot()
        .map_err(|error| internal_error(error.to_string()))?;
    let Some((next_rotation_mode, next_eval)) = find_and_evaluate_task_with_groups(
        &updated_snapshot,
        &task_id,
        now_ms,
        &writer_ids,
        Some(&group_members),
    ) else {
        return Err(HttpApiError::new(
            StatusCode::NOT_FOUND,
            ApiErrorCode::NotFound,
            "Recurring task not found",
        ));
    };
    let assigned_to_user = recurring_eval_targets_user(&next_eval, &user_id_str, true);
    let display =
        build_recurring_display_meta(&next_eval, &next_rotation_mode, &user_id_str, &user_names);
    let next_due_at_ms = next_eval.trigger_due_at_ms;
    let next_occurrence_key =
        next_due_at_ms.map(|ms| format!("count:{}@{ms}", next_eval.next_count));
    let next_dedup_key = next_occurrence_key
        .as_deref()
        .map(|occ| recurring_dedup_key(&doc_str, &task_id, occ));
    let last_completion_id = find_task_last_completion_id(&updated_snapshot, &task_id);

    Ok(Json(UndoRecurringResponse {
        undone: true,
        already_undone: !was_stored,
        assigned_to_user,
        document_id: doc_str,
        task_id,
        title: next_eval.title,
        status: next_eval.status.to_owned(),
        occurrence_key: next_occurrence_key,
        next_due_at_ms,
        dedup_key: next_dedup_key,
        completed_count: next_eval.completed_count,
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

#[cfg(test)]
pub(crate) fn build_push_payload(record: &UserNotificationRecord) -> Vec<u8> {
    build_push_payload_bytes(record)
}

fn build_push_payload_bytes(record: &UserNotificationRecord) -> Vec<u8> {
    let url = notification_target_url(&record.action);
    let block_id = match &record.action {
        NotificationAction::Redirect { block_id, .. } => block_id.clone(),
    };
    let tag = record
        .dedup_key
        .clone()
        .unwrap_or_else(|| record.id.clone());
    let occurrence_key = (record.kind == NotificationKind::RecurringTaskDue)
        .then(|| {
            record
                .dedup_key
                .as_deref()
                .and_then(extract_recurring_occurrence_key)
        })
        .flatten();
    let mut payload = serde_json::json!({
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
    if let Some(occ) = occurrence_key
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert(
            "occurrence_key".to_owned(),
            serde_json::Value::String(occ.to_owned()),
        );
    }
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
            let payload = build_push_payload_bytes(record);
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
