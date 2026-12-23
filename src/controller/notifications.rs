use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex, OnceLock, PoisonError,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use tracing::Instrument as _;

use super::access::{
    AccessPrincipal, document_access_contexts_with_relations, document_writers_for_summary,
    document_writers_for_summary_with_users, effective_access, effective_relations,
    filter_readable_users_for_document, group_members_from_users,
};
use super::events::{
    NotificationEvent, RecurringTasksEvent, publish_notification_event,
    publish_recurring_tasks_changed,
};
use super::router::AppState;
use crate::{
    crdt::DetectedDocumentNotification,
    ports::repository::{
        ClaimedTrigger, DocumentId, DocumentSummary, NewUserNotification, NotificationAction,
        NotificationKind, NotificationReadCursor, RepositoryError, UserId, UserNotificationRecord,
        UserSummary,
    },
};

pub(super) const WS_NOTIFICATIONS_PAGE_LIMIT: usize = 30;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct NotificationPageData {
    pub(super) items: Vec<UserNotificationRecord>,
    pub(super) next_cursor: Option<String>,
    pub(super) read_cursor: Option<NotificationReadCursor>,
}

pub(super) async fn load_user_notifications_page(
    state: &AppState,
    principal: &AccessPrincipal,
    user_id: UserId,
    relations: Option<&[crate::auth::AccessRelation]>,
    before: Option<(chrono::DateTime<chrono::Utc>, uuid::Uuid)>,
    page_limit: usize,
) -> Result<NotificationPageData, RepositoryError> {
    let mut cursor = before;
    let (read_cursor, resolved_relations, first_batch) = tokio::try_join!(
        state
            .dependencies
            .user_repository
            .get_notification_read_cursor(user_id),
        async {
            match relations {
                Some(existing) => Ok(existing.to_vec()),
                None => effective_relations(state, principal).await,
            }
        },
        state
            .dependencies
            .user_repository
            .list_user_notifications(user_id, cursor, page_limit + 1),
    )?;
    let mut prefetched = Some(first_batch);
    let mut kept: Vec<UserNotificationRecord> = Vec::with_capacity(page_limit + 1);
    let mut has_more = false;
    let mut exhausted = false;
    let mut last_scanned_key: Option<(chrono::DateTime<chrono::Utc>, uuid::Uuid)> = None;
    for _ in 0..5 {
        let batch = if let Some(first) = prefetched.take() {
            first
        } else {
            state
                .dependencies
                .user_repository
                .list_user_notifications(user_id, cursor, page_limit + 1)
                .await?
        };
        if batch.is_empty() {
            exhausted = true;
            break;
        }
        let fetched_full = batch.len() > page_limit;
        let last_batch_key = batch.last().and_then(|item| {
            let ts = chrono::DateTime::parse_from_rfc3339(&item.created_at)
                .ok()?
                .with_timezone(&chrono::Utc);
            let id = uuid::Uuid::parse_str(&item.id).ok()?;
            Some((ts, id))
        });
        let mut doc_ids = Vec::new();
        let mut seen_docs = HashSet::new();
        for item in &batch {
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
                resolved_relations.clone(),
            )
            .await?;
            summaries
                .iter()
                .zip(chains)
                .filter_map(|(summary, metas)| {
                    if summary.deleted_at.is_some() {
                        return None;
                    }
                    let access =
                        effective_access(principal, control.document_access(&metas[0]), false);
                    access.can_read().then_some(summary.id)
                })
                .collect()
        };
        for mut item in batch {
            if item
                .document_id
                .is_some_and(|doc_id| !readable_docs.contains(&doc_id))
            {
                continue;
            }
            let NotificationAction::Redirect {
                document_id: ref target_str,
                ..
            } = item.action;
            if let Ok(target_doc_id) = DocumentId::parse(target_str)
                && Some(target_doc_id) != item.document_id
                && !readable_docs.contains(&target_doc_id)
            {
                if let Some(owner_doc_id) = item.document_id {
                    item.action = NotificationAction::Redirect {
                        document_id: owner_doc_id.to_string(),
                        block_id: None,
                        property: None,
                        label: None,
                    };
                } else {
                    continue;
                }
            }
            if kept.len() == page_limit {
                has_more = true;
                break;
            }
            kept.push(item);
        }
        if has_more {
            break;
        }
        if !fetched_full {
            exhausted = true;
            break;
        }
        let Some(next_key) = last_batch_key else {
            exhausted = true;
            break;
        };
        last_scanned_key = Some(next_key);
        cursor = Some(next_key);
    }
    let next_cursor = if has_more {
        kept.last().and_then(|item| {
            let ts = chrono::DateTime::parse_from_rfc3339(&item.created_at)
                .ok()?
                .with_timezone(&chrono::Utc);
            let id = uuid::Uuid::parse_str(&item.id).ok()?;
            Some(planrs_api::format_notification_page_cursor(ts, id))
        })
    } else if !exhausted {
        last_scanned_key.map(|(ts, id)| planrs_api::format_notification_page_cursor(ts, id))
    } else {
        None
    };
    Ok(NotificationPageData {
        items: kept,
        next_cursor,
        read_cursor,
    })
}

const MAX_CONCURRENT_NOTIFICATION_DISPATCHES: usize = 8;
const MAX_PENDING_NOTIFICATION_DISPATCHES: usize = 1024;
const PENDING_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

static TOTAL_IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);

struct NotificationTracker {
    in_flight: AtomicUsize,
    semaphore: Arc<tokio::sync::Semaphore>,
    drained: tokio::sync::Notify,
}

impl NotificationTracker {
    fn new() -> Self {
        Self {
            in_flight: AtomicUsize::new(0),
            semaphore: Arc::new(tokio::sync::Semaphore::new(
                MAX_CONCURRENT_NOTIFICATION_DISPATCHES,
            )),
            drained: tokio::sync::Notify::new(),
        }
    }
}

fn trackers() -> &'static Mutex<HashMap<usize, Arc<NotificationTracker>>> {
    static TRACKERS: OnceLock<Mutex<HashMap<usize, Arc<NotificationTracker>>>> = OnceLock::new();
    TRACKERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn state_key(state: &AppState) -> usize {
    Arc::as_ptr(&state.dependencies.user_repository).cast::<()>() as usize
}

struct InFlightGuard {
    key: usize,
    tracker: Arc<NotificationTracker>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if self.tracker.in_flight.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.tracker.drained.notify_waiters();
            let mut map = trackers().lock().unwrap_or_else(PoisonError::into_inner);
            if map.get(&self.key).is_some_and(|existing| {
                Arc::ptr_eq(existing, &self.tracker)
                    && existing.in_flight.load(Ordering::Acquire) == 0
            }) {
                map.remove(&self.key);
            }
        }
        TOTAL_IN_FLIGHT.fetch_sub(1, Ordering::AcqRel);
    }
}

pub(crate) fn spawn_document_notifications(
    state: Arc<AppState>,
    document_id: DocumentId,
    actor_id: UserId,
    detected: Vec<DetectedDocumentNotification>,
) {
    if detected.is_empty() {
        return;
    }
    let key = state_key(&state);
    let tracker = {
        let mut map = trackers().lock().unwrap_or_else(PoisonError::into_inner);
        let tracker = Arc::clone(
            map.entry(key)
                .or_insert_with(|| Arc::new(NotificationTracker::new())),
        );
        let reserved = tracker
            .in_flight
            .try_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                (current < MAX_PENDING_NOTIFICATION_DISPATCHES).then_some(current + 1)
            })
            .is_ok();
        if !reserved {
            tracing::warn!(
                document_id = %document_id,
                "Dropped document notification dispatch due to pending queue limit"
            );
            return;
        }
        TOTAL_IN_FLIGHT.fetch_add(1, Ordering::AcqRel);
        tracker
    };
    let guard = InFlightGuard {
        key,
        tracker: Arc::clone(&tracker),
    };
    tokio::spawn(
        async move {
            let _guard = guard;
            let Ok(_permit) = tracker.semaphore.clone().acquire_owned().await else {
                return;
            };
            dispatch_document_notifications(&state, document_id, actor_id, &detected).await;
        }
        .in_current_span(),
    );
}

pub(crate) async fn dismiss_removed_recurring_task_notifications(
    state: &AppState,
    document_id: DocumentId,
    task_ids: &[String],
    dismissed_at: chrono::DateTime<chrono::Utc>,
) {
    if task_ids.is_empty() {
        return;
    }
    match state
        .dependencies
        .user_repository
        .mark_recurring_task_notifications_read(document_id, task_ids, dismissed_at)
        .await
    {
        Ok(dismissed) => {
            for record in dismissed {
                publish_notification_event(
                    state,
                    record.user_id,
                    NotificationEvent::Created(Box::new(record)),
                );
            }
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                document_id = %document_id,
                "Failed to dismiss notifications for removed recurring tasks"
            );
        }
    }
}

pub(crate) fn spawn_dismiss_removed_recurring_task_notifications(
    state: Arc<AppState>,
    document_id: DocumentId,
    task_ids: Vec<String>,
    dismissed_at: chrono::DateTime<chrono::Utc>,
) {
    if task_ids.is_empty() {
        return;
    }
    let key = state_key(&state);
    let tracker = {
        let mut map = trackers().lock().unwrap_or_else(PoisonError::into_inner);
        let tracker = Arc::clone(
            map.entry(key)
                .or_insert_with(|| Arc::new(NotificationTracker::new())),
        );
        let reserved = tracker
            .in_flight
            .try_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                (current < MAX_PENDING_NOTIFICATION_DISPATCHES).then_some(current + 1)
            })
            .is_ok();
        if !reserved {
            tracing::warn!(
                document_id = %document_id,
                "Dropped recurring notification dismissal due to pending queue limit"
            );
            return;
        }
        TOTAL_IN_FLIGHT.fetch_add(1, Ordering::AcqRel);
        tracker
    };
    let guard = InFlightGuard {
        key,
        tracker: Arc::clone(&tracker),
    };
    tokio::spawn(
        async move {
            let _guard = guard;
            let Ok(_permit) = tracker.semaphore.clone().acquire_owned().await else {
                return;
            };
            dismiss_removed_recurring_task_notifications(
                &state,
                document_id,
                &task_ids,
                dismissed_at,
            )
            .await;
        }
        .in_current_span(),
    );
}

pub(super) async fn drain_pending_notifications(state: &AppState) {
    if TOTAL_IN_FLIGHT.load(Ordering::Acquire) == 0 {
        return;
    }
    let key = state_key(state);
    let tracker = {
        let map = trackers().lock().unwrap_or_else(PoisonError::into_inner);
        map.get(&key).cloned()
    };
    let Some(tracker) = tracker else {
        return;
    };
    let deadline = tokio::time::Instant::now() + PENDING_DRAIN_TIMEOUT;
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
        if remaining.is_zero() {
            return;
        }
        if tokio::time::timeout(remaining, notified).await.is_err() {
            return;
        }
    }
}

fn display_name_for_summary(user: &UserSummary) -> String {
    let first = user.profile.first_name.as_deref().unwrap_or("").trim();
    let last = user.profile.last_name.as_deref().unwrap_or("").trim();
    let full = format!("{first} {last}").trim().to_string();
    if full.is_empty() {
        user.username.clone()
    } else {
        full
    }
}

fn document_title_from_summary(summary: &DocumentSummary) -> String {
    summary
        .properties
        .get("title")
        .or_else(|| summary.properties.get("name"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .unwrap_or("Untitled")
        .to_string()
}

async fn resolve_mention_placeholders(
    state: &AppState,
    text: &str,
    cache: &mut HashMap<UserId, String>,
) -> String {
    const PREFIX: &str = "@[user:";
    if !text.contains(PREFIX) {
        return text.to_string();
    }
    let mut missing = Vec::new();
    let mut scan = text;
    while let Some(start) = scan.find(PREFIX) {
        let after_prefix = &scan[start + PREFIX.len()..];
        let Some(end) = after_prefix.find(']') else {
            break;
        };
        if let Ok(uid) = UserId::parse(&after_prefix[..end])
            && !cache.contains_key(&uid)
            && !missing.contains(&uid)
        {
            missing.push(uid);
        }
        scan = &after_prefix[end + 1..];
    }
    if !missing.is_empty() {
        let fetched = state
            .dependencies
            .user_repository
            .get_user_summaries_by_ids_including_deleted(&missing)
            .await
            .unwrap_or_default();
        for uid in missing {
            let username = fetched
                .get(&uid)
                .map_or_else(|| "user".to_string(), |user| user.username.clone());
            cache.insert(uid, username);
        }
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find(PREFIX) {
        out.push_str(&rest[..start]);
        let after_prefix = &rest[start + PREFIX.len()..];
        let Some(end) = after_prefix.find(']') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let raw_id = &after_prefix[..end];
        rest = &after_prefix[end + 1..];
        if let Ok(uid) = UserId::parse(raw_id) {
            let username = cache.get(&uid).map_or("user", String::as_str);
            out.push('@');
            out.push_str(username);
        } else {
            out.push_str("@user");
        }
    }
    out.push_str(rest);
    out
}

async fn load_user_summaries(
    state: &AppState,
    needed_ids: &[UserId],
) -> HashMap<UserId, UserSummary> {
    let mut unique = Vec::with_capacity(needed_ids.len());
    let mut seen = HashSet::with_capacity(needed_ids.len());
    for &id in needed_ids {
        if seen.insert(id) {
            unique.push(id);
        }
    }
    if unique.is_empty() {
        return HashMap::new();
    }
    state
        .dependencies
        .user_repository
        .get_user_summaries_by_ids(&unique)
        .await
        .unwrap_or_default()
}

async fn filter_readable_recipients(
    state: &AppState,
    document_id: DocumentId,
    candidate_ids: impl IntoIterator<Item = UserId>,
) -> HashSet<UserId> {
    let mut unique_ids = Vec::new();
    let mut seen = HashSet::new();
    for recipient_id in candidate_ids {
        if seen.insert(recipient_id) {
            unique_ids.push(recipient_id);
        }
    }
    if unique_ids.is_empty() {
        return HashSet::new();
    }
    let (summary, users_by_id) = tokio::join!(
        state
            .dependencies
            .document_repository
            .get_document_summary(document_id),
        load_user_summaries(state, &unique_ids),
    );
    let Ok(Some(summary)) = summary else {
        return HashSet::new();
    };
    if summary.deleted_at.is_some() {
        return HashSet::new();
    }
    let candidate_users: Vec<UserSummary> = unique_ids
        .into_iter()
        .filter_map(|id| users_by_id.get(&id).cloned())
        .collect();
    filter_readable_users_for_document(state, &summary, &candidate_users)
        .await
        .unwrap_or_default()
}

async fn persist_and_broadcast(state: &AppState, entries: &[NewUserNotification]) {
    if entries.is_empty() {
        return;
    }
    match state
        .dependencies
        .user_repository
        .insert_user_notifications(entries)
        .await
    {
        Ok(inserted) => {
            for record in &inserted {
                let user_id = record.user_id;
                publish_notification_event(
                    state,
                    user_id,
                    NotificationEvent::Created(Box::new(record.clone())),
                );
            }
            super::push::spawn_web_push_deliveries(state, inserted);
        }
        Err(error) => {
            tracing::warn!(
                error = &error as &dyn std::error::Error,
                "Failed to persist notifications"
            );
        }
    }
}

fn group_mention_name(raw: &str) -> Option<&str> {
    raw.strip_prefix("group:").filter(|name| !name.is_empty())
}

fn resolve_group(name: &str) -> &str {
    if name == "all" {
        crate::auth::MEMBER_GROUP
    } else {
        name
    }
}

fn per_user_mention_dedup_key(raw_dedup_key: &str, raw_recipient: &str, uid: UserId) -> String {
    let suffix = format!(":{raw_recipient}");
    raw_dedup_key.strip_suffix(&suffix).map_or_else(
        || format!("{raw_dedup_key}:{uid}"),
        |prefix| format!("{prefix}:{uid}"),
    )
}

#[tracing::instrument(
    name = "notifications.dispatch_document",
    skip_all,
    fields(document_id = %document_id, actor_id = %actor_id, detected = detected.len())
)]
pub(crate) async fn dispatch_document_notifications(
    state: &AppState,
    document_id: DocumentId,
    actor_id: UserId,
    detected: &[DetectedDocumentNotification],
) {
    if detected.is_empty() {
        return;
    }
    let has_group_mentions = detected.iter().any(|item| {
        matches!(
            item,
            DetectedDocumentNotification::Mention { recipient_id, .. }
                if group_mention_name(recipient_id).is_some()
        )
    });
    let mut group_members: HashMap<String, Vec<UserId>> = HashMap::new();
    let (doc_summary, mut users_by_id) = if has_group_mentions {
        let (summary_res, users_res) = tokio::join!(
            state
                .dependencies
                .document_repository
                .get_document_summary(document_id),
            state.dependencies.user_repository.list_users(),
        );
        let Ok(Some(summary)) = summary_res else {
            return;
        };
        let mut by_id = HashMap::new();
        if let Ok(users) = users_res {
            by_id.reserve(users.len());
            for user in users {
                group_members
                    .entry(crate::auth::MEMBER_GROUP.to_string())
                    .or_default()
                    .push(user.id);
                for group in &user.groups {
                    let bucket = group_members.entry(group.clone()).or_default();
                    if !bucket.contains(&user.id) {
                        bucket.push(user.id);
                    }
                }
                by_id.insert(user.id, user);
            }
        }
        (summary, by_id)
    } else {
        let Ok(Some(summary)) = state
            .dependencies
            .document_repository
            .get_document_summary(document_id)
            .await
        else {
            return;
        };
        (summary, HashMap::new())
    };
    if doc_summary.deleted_at.is_some() {
        return;
    }
    let mut candidate_ids = Vec::new();
    let mut seen_candidates = HashSet::new();
    for item in detected {
        match item {
            DetectedDocumentNotification::Mention { recipient_id, .. } => {
                if let Some(group_name) = group_mention_name(recipient_id) {
                    if let Some(members) = group_members.get(resolve_group(group_name)) {
                        for &uid in members {
                            if uid != actor_id && seen_candidates.insert(uid) {
                                candidate_ids.push(uid);
                            }
                        }
                    }
                } else if let Ok(parsed) = UserId::parse(recipient_id)
                    && parsed != actor_id
                    && seen_candidates.insert(parsed)
                {
                    candidate_ids.push(parsed);
                }
            }
            DetectedDocumentNotification::CommentReply { recipient_id, .. } => {
                if let Ok(parsed) = UserId::parse(recipient_id)
                    && parsed != actor_id
                    && seen_candidates.insert(parsed)
                {
                    candidate_ids.push(parsed);
                }
            }
        }
    }
    if candidate_ids.is_empty() {
        return;
    }
    if !has_group_mentions {
        let mut needed = Vec::with_capacity(candidate_ids.len() + 1);
        needed.extend_from_slice(&candidate_ids);
        needed.push(actor_id);
        users_by_id = load_user_summaries(state, &needed).await;
    }
    let candidate_users: Vec<UserSummary> = candidate_ids
        .iter()
        .filter_map(|id| users_by_id.get(id).cloned())
        .collect();
    let readable = filter_readable_users_for_document(state, &doc_summary, &candidate_users)
        .await
        .unwrap_or_default();
    if readable.is_empty() {
        return;
    }
    let actor_name = match users_by_id.get(&actor_id) {
        Some(user) => display_name_for_summary(user),
        None => match state
            .dependencies
            .user_repository
            .get_user_by_id(actor_id)
            .await
        {
            Ok(Some(user)) => display_name_for_summary(&user.summary()),
            _ => "Someone".to_string(),
        },
    };
    let doc_title = document_title_from_summary(&doc_summary);
    let doc_id_str = document_id.to_string();
    let mut entries = Vec::with_capacity(detected.len());
    let mut seen_dedup = HashSet::new();
    let mut replied_in_batch: HashSet<(UserId, String)> = HashSet::new();
    let mut mention_cache: HashMap<UserId, String> = users_by_id
        .iter()
        .map(|(&id, user)| (id, user.username.clone()))
        .collect();
    for item in detected {
        if let DetectedDocumentNotification::CommentReply {
            recipient_id,
            comment_id,
            excerpt,
            dedup_key,
            ..
        } = item
        {
            let Ok(uid) = UserId::parse(recipient_id) else {
                continue;
            };
            if uid == actor_id || !readable.contains(&uid) {
                continue;
            }
            replied_in_batch.insert((uid, comment_id.clone()));
            if !seen_dedup.insert((uid, dedup_key.clone())) {
                continue;
            }
            let body = resolve_mention_placeholders(state, excerpt, &mut mention_cache).await;
            entries.push(NewUserNotification {
                user_id: uid,
                kind: NotificationKind::CommentReply,
                title: format!("{actor_name} replied to a comment in {doc_title}"),
                body,
                actor_id: Some(actor_id),
                document_id: Some(document_id),
                action: NotificationAction::Redirect {
                    document_id: doc_id_str.clone(),
                    block_id: Some(comment_id.clone()),
                    property: None,
                    label: None,
                },
                dedup_key: Some(dedup_key.clone()),
                created_at: None,
            });
        }
    }
    for item in detected {
        if let DetectedDocumentNotification::Mention {
            recipient_id,
            block_id,
            property,
            excerpt,
            dedup_key,
        } = item
            && group_mention_name(recipient_id).is_none()
        {
            let Ok(uid) = UserId::parse(recipient_id) else {
                continue;
            };
            if uid == actor_id || !readable.contains(&uid) {
                continue;
            }
            if !seen_dedup.insert((uid, dedup_key.clone())) {
                continue;
            }
            let body = resolve_mention_placeholders(state, excerpt, &mut mention_cache).await;
            entries.push(NewUserNotification {
                user_id: uid,
                kind: NotificationKind::Mention,
                title: format!("{actor_name} mentioned you in {doc_title}"),
                body,
                actor_id: Some(actor_id),
                document_id: Some(document_id),
                action: NotificationAction::Redirect {
                    document_id: doc_id_str.clone(),
                    block_id: block_id.clone(),
                    property: property.clone(),
                    label: None,
                },
                dedup_key: Some(dedup_key.clone()),
                created_at: None,
            });
        }
    }
    for item in detected {
        if let DetectedDocumentNotification::Mention {
            recipient_id,
            block_id,
            property,
            excerpt,
            dedup_key,
        } = item
            && let Some(group_name) = group_mention_name(recipient_id)
            && let Some(members) = group_members.get(resolve_group(group_name))
        {
            let canonical_group = resolve_group(group_name);
            let body = resolve_mention_placeholders(state, excerpt, &mut mention_cache).await;
            for &uid in members {
                if uid == actor_id || !readable.contains(&uid) {
                    continue;
                }
                if let Some(comment_id) = block_id.as_ref()
                    && replied_in_batch.contains(&(uid, comment_id.clone()))
                {
                    continue;
                }
                let user_dedup_key = per_user_mention_dedup_key(dedup_key, recipient_id, uid);
                if !seen_dedup.insert((uid, user_dedup_key.clone())) {
                    continue;
                }
                entries.push(NewUserNotification {
                    user_id: uid,
                    kind: NotificationKind::Mention,
                    title: format!("{actor_name} mentioned @{canonical_group} in {doc_title}"),
                    body: body.clone(),
                    actor_id: Some(actor_id),
                    document_id: Some(document_id),
                    action: NotificationAction::Redirect {
                        document_id: doc_id_str.clone(),
                        block_id: block_id.clone(),
                        property: property.clone(),
                        label: None,
                    },
                    dedup_key: Some(user_dedup_key),
                    created_at: None,
                });
            }
        }
    }
    persist_and_broadcast(state, &entries).await;
}

pub(crate) async fn dispatch_trigger_notification(state: &AppState, item: &ClaimedTrigger) {
    if item.trigger_kind == planrs_automation::RECURRING_TASK_DUE_KIND {
        dispatch_recurring_trigger_notification(state, item).await;
        return;
    }
    dispatch_spec_trigger_notification(state, item).await;
}

async fn dispatch_recurring_trigger_notification(state: &AppState, item: &ClaimedTrigger) {
    let Ok(Some(summary)) = state
        .dependencies
        .document_repository
        .get_document_summary(item.document_id)
        .await
    else {
        return;
    };
    if summary.deleted_at.is_some() {
        return;
    }
    let Ok(Some(loaded)) = state
        .dependencies
        .document_repository
        .load_document(item.document_id)
        .await
    else {
        return;
    };
    let Ok(snapshot) = loaded.document().snapshot() else {
        return;
    };
    let all_users = state
        .dependencies
        .user_repository
        .list_users()
        .await
        .unwrap_or_default();
    let writers = document_writers_for_summary_with_users(state, &summary, &all_users)
        .await
        .unwrap_or_default();
    let writer_ids: Vec<String> = writers.iter().map(ToString::to_string).collect();
    let group_members = group_members_from_users(&all_users);
    let eval_now_ms = chrono::Utc::now()
        .timestamp_millis()
        .max(item.fire_at.timestamp_millis());
    let Some((rotation_mode, eval)) = super::push::find_and_evaluate_task_with_groups(
        &snapshot,
        &item.owner_id,
        eval_now_ms,
        &writer_ids,
        Some(&group_members),
    ) else {
        let has_recurring_blocks = snapshot.blocks.iter().any(|block| {
            block.get("type").and_then(serde_json::Value::as_str) == Some("recurring")
        });
        if !has_recurring_blocks && item.notification.is_some() {
            dispatch_spec_trigger_notification(state, item).await;
        }
        return;
    };
    let Some(due_ms) = eval.trigger_due_at_ms else {
        return;
    };
    let occ = format!("count:{}@{due_ms}", eval.next_count);
    if item
        .occurrence_key
        .as_deref()
        .is_some_and(|expected| expected != occ)
    {
        return;
    }
    if due_ms > eval_now_ms {
        return;
    }
    let recipients: Vec<UserId> = if let Some(assignee) = eval.assignee.as_deref() {
        UserId::parse(assignee)
            .ok()
            .filter(|uid| writers.contains(uid))
            .into_iter()
            .collect()
    } else if rotation_mode == "unassigned" {
        if eval.assignee_groups.is_empty() {
            writers
        } else {
            eval.eligible_assignees
                .iter()
                .filter_map(|id| UserId::parse(id).ok())
                .filter(|uid| writers.contains(uid))
                .collect()
        }
    } else {
        Vec::new()
    };
    if recipients.is_empty() {
        return;
    }
    let doc_id_str = item.document_id.to_string();
    let title = planrs_automation::RECURRING_REMINDER_TITLE.to_owned();
    let body = planrs_automation::format_recurring_due_body(&eval.title);
    let dedup_key = super::push::recurring_dedup_key(&doc_id_str, &item.owner_id, &occ);
    let created_at = chrono::DateTime::from_timestamp_millis(due_ms).unwrap_or(item.fire_at);
    let mut entries = Vec::with_capacity(recipients.len());
    for &uid in &recipients {
        entries.push(NewUserNotification {
            user_id: uid,
            kind: NotificationKind::RecurringTaskDue,
            title: title.clone(),
            body: body.clone(),
            actor_id: None,
            document_id: Some(item.document_id),
            action: NotificationAction::Redirect {
                document_id: doc_id_str.clone(),
                block_id: Some(item.owner_id.clone()),
                property: None,
                label: None,
            },
            dedup_key: Some(dedup_key.clone()),
            created_at: Some(created_at),
        });
    }
    persist_and_broadcast(state, &entries).await;
    publish_recurring_tasks_changed(state, RecurringTasksEvent::Users(recipients));
}

async fn dispatch_spec_trigger_notification(state: &AppState, item: &ClaimedTrigger) {
    let Some(spec) = item.notification.as_ref() else {
        return;
    };
    let mut recipients: Vec<UserId> = if spec.recipient_user_ids.is_empty() {
        let Ok(Some(summary)) = state
            .dependencies
            .document_repository
            .get_document_summary(item.document_id)
            .await
        else {
            return;
        };
        if summary.deleted_at.is_some() {
            return;
        }
        document_writers_for_summary(state, &summary)
            .await
            .unwrap_or_default()
    } else {
        let candidate_ids: Vec<UserId> = spec
            .recipient_user_ids
            .iter()
            .filter_map(|raw| UserId::parse(raw).ok())
            .collect();
        if candidate_ids.is_empty() {
            return;
        }
        let readable = filter_readable_recipients(state, item.document_id, candidate_ids).await;
        let mut ordered = Vec::with_capacity(readable.len());
        let mut seen = HashSet::new();
        for raw in &spec.recipient_user_ids {
            if let Ok(uid) = UserId::parse(raw)
                && readable.contains(&uid)
                && seen.insert(uid)
            {
                ordered.push(uid);
            }
        }
        ordered
    };
    if !item.dependencies.is_empty() && !recipients.is_empty() {
        let mut checked_deps = HashSet::from([item.document_id]);
        for dep in &item.dependencies {
            if !checked_deps.insert(dep.source_document_id) {
                continue;
            }
            let readable =
                filter_readable_recipients(state, dep.source_document_id, recipients.clone()).await;
            recipients.retain(|uid| readable.contains(uid));
            if recipients.is_empty() {
                return;
            }
        }
    }
    if recipients.is_empty() {
        return;
    }
    let doc_id_str = item.document_id.to_string();
    let occ = item.occurrence_key.as_deref().unwrap_or("");
    let dedup_key = super::push::recurring_dedup_key(&doc_id_str, &item.owner_id, occ);
    let mut entries = Vec::with_capacity(recipients.len());
    for &uid in &recipients {
        entries.push(NewUserNotification {
            user_id: uid,
            kind: NotificationKind::RecurringTaskDue,
            title: spec.title.clone(),
            body: spec.body.clone(),
            actor_id: None,
            document_id: Some(item.document_id),
            action: NotificationAction::Redirect {
                document_id: doc_id_str.clone(),
                block_id: Some(item.owner_id.clone()),
                property: None,
                label: None,
            },
            dedup_key: Some(dedup_key.clone()),
            created_at: Some(item.fire_at),
        });
    }
    persist_and_broadcast(state, &entries).await;
    publish_recurring_tasks_changed(state, RecurringTasksEvent::Users(recipients));
}

pub(crate) async fn dispatch_automation_notifications(
    state: &AppState,
    document_id: DocumentId,
    author_id: UserId,
    automation_name: &str,
    notifications: &[planrs_automation::EmittedNotification],
) {
    if notifications.is_empty() {
        return;
    }
    let mut all_candidates = Vec::new();
    for emitted in notifications {
        if emitted.recipients.is_empty() {
            all_candidates.push(author_id);
        } else {
            for raw in &emitted.recipients {
                if let Ok(uid) = UserId::parse(raw) {
                    all_candidates.push(uid);
                }
            }
        }
    }
    let readable = filter_readable_recipients(state, document_id, all_candidates).await;
    if readable.is_empty() {
        return;
    }
    let owner_doc_id_str = document_id.to_string();
    let mut external_target_candidates: HashMap<DocumentId, Vec<UserId>> = HashMap::new();
    for emitted in notifications {
        let target_doc_id = emitted
            .document_id
            .as_deref()
            .and_then(|raw| DocumentId::parse(raw).ok())
            .unwrap_or(document_id);
        if target_doc_id == document_id {
            continue;
        }
        let target_list = external_target_candidates.entry(target_doc_id).or_default();
        if emitted.recipients.is_empty() {
            if readable.contains(&author_id) {
                target_list.push(author_id);
            }
        } else {
            for raw in &emitted.recipients {
                if let Ok(uid) = UserId::parse(raw)
                    && readable.contains(&uid)
                {
                    target_list.push(uid);
                }
            }
        }
    }
    let mut target_readable: HashMap<DocumentId, HashSet<UserId>> =
        HashMap::with_capacity(external_target_candidates.len());
    for (target_doc_id, candidates) in external_target_candidates {
        let allowed = filter_readable_recipients(state, target_doc_id, candidates).await;
        target_readable.insert(target_doc_id, allowed);
    }
    let fallback_body = if automation_name.trim().is_empty() {
        String::new()
    } else {
        format!("From automation \"{}\"", automation_name.trim())
    };
    let mut entries = Vec::new();
    let mut seen_per_notification: HashMap<usize, HashSet<UserId>> = HashMap::new();
    for (idx, emitted) in notifications.iter().enumerate() {
        let recipients: Vec<UserId> = if emitted.recipients.is_empty() {
            vec![author_id]
        } else {
            emitted
                .recipients
                .iter()
                .filter_map(|raw| UserId::parse(raw).ok())
                .collect()
        };
        let target_doc_id = emitted
            .document_id
            .as_deref()
            .and_then(|raw| DocumentId::parse(raw).ok())
            .unwrap_or(document_id);
        let target_doc_id_str = target_doc_id.to_string();
        let target_property = emitted
            .property
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(str::to_owned);
        let action_label = emitted
            .action_label
            .as_deref()
            .map(str::trim)
            .filter(|label| !label.is_empty())
            .map(str::to_owned);
        let seen = seen_per_notification.entry(idx).or_default();
        for uid in recipients {
            if !readable.contains(&uid) || !seen.insert(uid) {
                continue;
            }
            let can_read_target = target_doc_id == document_id
                || target_readable
                    .get(&target_doc_id)
                    .is_some_and(|allowed| allowed.contains(&uid));
            let action = if can_read_target {
                NotificationAction::Redirect {
                    document_id: target_doc_id_str.clone(),
                    block_id: emitted.block_id.clone(),
                    property: target_property.clone(),
                    label: action_label.clone(),
                }
            } else {
                NotificationAction::Redirect {
                    document_id: owner_doc_id_str.clone(),
                    block_id: None,
                    property: None,
                    label: None,
                }
            };
            entries.push(NewUserNotification {
                user_id: uid,
                kind: NotificationKind::Automation,
                title: emitted.title.clone(),
                body: if emitted.body.trim().is_empty() {
                    fallback_body.clone()
                } else {
                    emitted.body.clone()
                },
                actor_id: None,
                document_id: Some(document_id),
                action,
                dedup_key: None,
                created_at: None,
            });
        }
    }
    persist_and_broadcast(state, &entries).await;
}
