use std::collections::{HashMap, HashSet};

use super::access::{AccessPrincipal, document_access_by_id};
use super::events::{NotificationEvent, publish_notification_event};
use super::router::AppState;
use crate::{
    crdt::DetectedDocumentNotification,
    ports::repository::{
        ClaimedTrigger, DocumentId, NewUserNotification, NotificationAction, NotificationKind,
        SubjectId, User, UserId,
    },
};

fn display_name_for_user(user: &User) -> String {
    let first = user.profile.first_name.as_deref().unwrap_or("").trim();
    let last = user.profile.last_name.as_deref().unwrap_or("").trim();
    let full = format!("{first} {last}").trim().to_string();
    if full.is_empty() {
        user.username.clone()
    } else {
        full
    }
}

async fn document_title(state: &AppState, document_id: DocumentId) -> String {
    match state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await
    {
        Ok(Some(summary)) => summary
            .properties
            .get("title")
            .or_else(|| summary.properties.get("name"))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .unwrap_or("Untitled")
            .to_string(),
        _ => "Untitled".to_string(),
    }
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
            let username = if let Some(cached) = cache.get(&uid) {
                cached.clone()
            } else {
                let resolved = match state.dependencies.user_repository.get_user_by_id(uid).await {
                    Ok(Some(user)) => user.username,
                    _ => "user".to_string(),
                };
                cache.insert(uid, resolved.clone());
                resolved
            };
            out.push('@');
            out.push_str(&username);
        } else {
            out.push_str("@user");
        }
    }
    out.push_str(rest);
    out
}

async fn filter_readable_recipients(
    state: &AppState,
    document_id: DocumentId,
    candidate_ids: impl IntoIterator<Item = UserId>,
) -> HashSet<UserId> {
    let mut readable = HashSet::new();
    let mut checked = HashSet::new();
    for recipient_id in candidate_ids {
        if !checked.insert(recipient_id) {
            continue;
        }
        let Ok(Some(user)) = state
            .dependencies
            .user_repository
            .get_user_by_id(recipient_id)
            .await
        else {
            continue;
        };
        let principal =
            AccessPrincipal::authenticated(SubjectId::user(user.id), user.groups.clone());
        if let Ok(Some(access)) = document_access_by_id(state, &principal, document_id).await
            && access.can_read()
        {
            readable.insert(recipient_id);
        }
    }
    readable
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
            for record in inserted {
                let user_id = record.user_id;
                publish_notification_event(
                    state,
                    user_id,
                    NotificationEvent::Created(Box::new(record)),
                );
            }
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
    if has_group_mentions && let Ok(users) = state.dependencies.user_repository.list_users().await {
        for user in users {
            group_members
                .entry(crate::auth::MEMBER_GROUP.to_string())
                .or_default()
                .push(user.id);
            for group in user.groups {
                let bucket = group_members.entry(group).or_default();
                if !bucket.contains(&user.id) {
                    bucket.push(user.id);
                }
            }
        }
    }
    let mut candidate_ids = Vec::new();
    for item in detected {
        match item {
            DetectedDocumentNotification::Mention { recipient_id, .. } => {
                if let Some(group_name) = group_mention_name(recipient_id) {
                    if let Some(members) = group_members.get(resolve_group(group_name)) {
                        for &uid in members {
                            if uid != actor_id {
                                candidate_ids.push(uid);
                            }
                        }
                    }
                } else if let Ok(parsed) = UserId::parse(recipient_id)
                    && parsed != actor_id
                {
                    candidate_ids.push(parsed);
                }
            }
            DetectedDocumentNotification::CommentReply { recipient_id, .. } => {
                if let Ok(parsed) = UserId::parse(recipient_id)
                    && parsed != actor_id
                {
                    candidate_ids.push(parsed);
                }
            }
        }
    }
    if candidate_ids.is_empty() {
        return;
    }
    let readable = filter_readable_recipients(state, document_id, candidate_ids).await;
    if readable.is_empty() {
        return;
    }
    let actor_name = match state
        .dependencies
        .user_repository
        .get_user_by_id(actor_id)
        .await
    {
        Ok(Some(user)) => display_name_for_user(&user),
        _ => "Someone".to_string(),
    };
    let doc_title = document_title(state, document_id).await;
    let doc_id_str = document_id.to_string();
    let mut entries = Vec::with_capacity(detected.len());
    let mut seen_dedup = HashSet::new();
    let mut replied_in_batch: HashSet<(UserId, String)> = HashSet::new();
    let mut mention_cache = HashMap::new();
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
    let Some(spec) = item.notification.as_ref() else {
        return;
    };
    let candidate_ids: Vec<UserId> = spec
        .recipient_user_ids
        .iter()
        .filter_map(|raw| UserId::parse(raw).ok())
        .collect();
    if candidate_ids.is_empty() {
        return;
    }
    let readable = filter_readable_recipients(state, item.document_id, candidate_ids).await;
    if readable.is_empty() {
        return;
    }
    let doc_id_str = item.document_id.to_string();
    let occ = item.occurrence_key.as_deref().unwrap_or("");
    let dedup_key = format!("recurring:{doc_id_str}:{}:{occ}", spec.title);
    let mut entries = Vec::with_capacity(readable.len());
    let mut seen = HashSet::new();
    for raw in &spec.recipient_user_ids {
        let Ok(uid) = UserId::parse(raw) else {
            continue;
        };
        if !readable.contains(&uid) || !seen.insert(uid) {
            continue;
        }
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
                action: NotificationAction::Redirect {
                    document_id: target_doc_id_str.clone(),
                    block_id: emitted.block_id.clone(),
                    property: target_property.clone(),
                    label: action_label.clone(),
                },
                dedup_key: None,
                created_at: None,
            });
        }
    }
    persist_and_broadcast(state, &entries).await;
}
