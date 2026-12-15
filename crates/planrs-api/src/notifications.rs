use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{DocumentId, UserId};

pub const DEFAULT_NOTIFICATIONS_LIMIT: usize = 30;
pub const MAX_NOTIFICATIONS_LIMIT: usize = 100;
pub const MAX_NOTIFICATION_CURSOR_ID_LEN: usize = 128;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationKind {
    Mention,
    CommentReply,
    RecurringTaskDue,
    Automation,
}

impl NotificationKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mention => "mention",
            Self::CommentReply => "comment_reply",
            Self::RecurringTaskDue => "recurring_task_due",
            Self::Automation => "automation",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "mention" => Ok(Self::Mention),
            "comment_reply" => Ok(Self::CommentReply),
            "recurring_task_due" => Ok(Self::RecurringTaskDue),
            "automation" => Ok(Self::Automation),
            other => Err(format!("Unknown notification kind: {other}")),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum NotificationAction {
    Redirect {
        document_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        property: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserNotificationRecord {
    pub id: String,
    pub user_id: UserId,
    pub kind: NotificationKind,
    pub title: String,
    pub body: String,
    pub actor_id: Option<UserId>,
    pub document_id: Option<DocumentId>,
    pub action: NotificationAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dedup_key: Option<String>,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewUserNotification {
    pub user_id: UserId,
    pub kind: NotificationKind,
    pub title: String,
    pub body: String,
    pub actor_id: Option<UserId>,
    pub document_id: Option<DocumentId>,
    pub action: NotificationAction,
    pub dedup_key: Option<String>,
    pub created_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationReadCursor {
    pub read_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notification_id: Option<String>,
}

#[must_use]
pub fn clamp_notifications_limit(limit: Option<i32>) -> usize {
    match limit {
        Some(value) if value > 0 => usize::try_from(value)
            .unwrap_or(MAX_NOTIFICATIONS_LIMIT)
            .min(MAX_NOTIFICATIONS_LIMIT),
        _ => DEFAULT_NOTIFICATIONS_LIMIT,
    }
}

#[must_use]
pub fn format_notification_page_cursor(created_at: DateTime<Utc>, id: Uuid) -> String {
    format!("{}|{}", created_at.to_rfc3339(), id)
}

pub fn parse_notification_page_cursor(raw: &str) -> Result<(DateTime<Utc>, Uuid), String> {
    let Some((ts_str, id_str)) = raw.split_once('|') else {
        return Err("Invalid notification cursor".to_string());
    };
    let created_at = DateTime::parse_from_rfc3339(ts_str)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|_| "Invalid notification cursor timestamp".to_string())?;
    let id = Uuid::parse_str(id_str).map_err(|_| "Invalid notification cursor id".to_string())?;
    Ok((created_at, id))
}

pub fn validate_read_cursor_input(
    read_at: &str,
    notification_id: Option<&str>,
) -> Result<(DateTime<Utc>, Option<String>), String> {
    let parsed = DateTime::parse_from_rfc3339(read_at.trim())
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|_| "readAt must be a valid RFC 3339 timestamp".to_string())?;
    let id = match notification_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(value) => {
            if value.len() > MAX_NOTIFICATION_CURSOR_ID_LEN {
                return Err(format!(
                    "notificationId must be at most {MAX_NOTIFICATION_CURSOR_ID_LEN} characters"
                ));
            }
            Some(value.to_string())
        }
        None => None,
    };
    Ok((parsed, id))
}

#[must_use]
pub fn merge_read_cursors_monotonic(
    existing: Option<(DateTime<Utc>, Option<String>)>,
    incoming: (DateTime<Utc>, Option<String>),
) -> (DateTime<Utc>, Option<String>) {
    let Some((ex_at, ex_id)) = existing else {
        return incoming;
    };
    let (in_at, in_id) = incoming;
    match in_at.cmp(&ex_at) {
        std::cmp::Ordering::Greater => (in_at, in_id),
        std::cmp::Ordering::Less => (ex_at, ex_id),
        std::cmp::Ordering::Equal => match (ex_id, in_id) {
            (None, _) | (_, None) => (ex_at, None),
            (Some(a), Some(b)) => (ex_at, Some(if b > a { b } else { a })),
        },
    }
}
