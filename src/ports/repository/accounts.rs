use std::collections::{BTreeSet, HashSet};

use chrono::{DateTime, Utc};

use super::{DocumentId, InvitationId, RepositoryResult, UserId};
use crate::ports::blob_store::BlobKey;
pub use planrs_api::{
    NewUserNotification, NotificationAction, NotificationKind, NotificationReadCursor,
    UserFavoriteRecord, UserNotificationRecord, UserViewPreferenceRecord,
};

pub const AVATAR_URL_PREFIX: &str = "/api/avatars/";

#[must_use]
pub fn parse_avatar_file(file: &str) -> Option<(&str, &'static str, &'static str)> {
    let (stem, ext) = file.split_once('.')?;
    if stem.len() != BlobKey::LENGTH
        || !stem
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return None;
    }
    let (canonical_ext, media_type) = match ext {
        "png" => ("png", "image/png"),
        "jpg" => ("jpg", "image/jpeg"),
        "gif" => ("gif", "image/gif"),
        "webp" => ("webp", "image/webp"),
        "avif" => ("avif", "image/avif"),
        _ => return None,
    };
    Some((stem, canonical_ext, media_type))
}

#[must_use]
pub fn avatar_blob_key(avatar_url: &str) -> Option<BlobKey> {
    let file = avatar_url.strip_prefix(AVATAR_URL_PREFIX)?;
    let (stem, _, _) = parse_avatar_file(file)?;
    BlobKey::parse(stem)
}

pub fn normalize_groups<I, S>(groups: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut normalized = groups
        .into_iter()
        .map(|group| group.as_ref().trim().to_string())
        .filter(|group| !group.is_empty())
        .collect::<Vec<_>>();
    normalized.sort();
    normalized.dedup();
    normalized
}

pub fn is_builtin_group(name: &str) -> bool {
    matches!(name, crate::auth::ADMIN_GROUP | crate::auth::MEMBER_GROUP)
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct GroupSummary {
    pub name: String,
    pub builtin: bool,
}

impl GroupSummary {
    pub fn new(name: impl Into<String>) -> Self {
        let name = name.into();
        let builtin = is_builtin_group(&name);
        Self { name, builtin }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GroupDeletion {
    Deleted,
    NotFound,
    InUse,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyncedUserGroups {
    pub username: String,
    pub previous_groups: Vec<String>,
    pub groups: Vec<String>,
    pub changed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OidcGroupSyncPlan {
    pub previous_groups: Vec<String>,
    pub next_groups: Vec<String>,
    pub to_delete: Vec<String>,
    pub to_insert: Vec<String>,
    pub add_member_fallback: bool,
}

impl OidcGroupSyncPlan {
    #[must_use]
    pub fn changed(&self) -> bool {
        !self.to_delete.is_empty() || !self.to_insert.is_empty() || self.add_member_fallback
    }

    #[must_use]
    pub fn drops_admin(&self) -> bool {
        self.previous_groups
            .iter()
            .any(|group| group == crate::auth::ADMIN_GROUP)
            && !self
                .next_groups
                .iter()
                .any(|group| group == crate::auth::ADMIN_GROUP)
    }
}

#[must_use]
pub fn plan_oidc_group_sync(
    manual_groups: &BTreeSet<String>,
    existing_oidc_groups: &BTreeSet<String>,
    oidc_groups: &[String],
    fallback_group: Option<&str>,
) -> OidcGroupSyncPlan {
    let mut manual = manual_groups.clone();
    let mut existing_oidc = BTreeSet::new();
    for group in existing_oidc_groups {
        if group == crate::auth::MEMBER_GROUP {
            manual.insert(group.clone());
        } else if !manual.contains(group) {
            existing_oidc.insert(group.clone());
        }
    }
    let previous_groups = normalize_groups(manual.iter().chain(existing_oidc.iter()));
    let normalized_oidc = normalize_groups(oidc_groups);
    let mut desired_oidc: BTreeSet<String> = normalized_oidc
        .iter()
        .filter(|group| {
            group.as_str() != crate::auth::MEMBER_GROUP && !manual.contains(group.as_str())
        })
        .cloned()
        .collect();
    if normalized_oidc.is_empty()
        && let Some(fallback) = fallback_group
            .map(str::trim)
            .filter(|group| !group.is_empty())
        && fallback != crate::auth::MEMBER_GROUP
        && !manual
            .iter()
            .any(|group| group != crate::auth::MEMBER_GROUP)
    {
        desired_oidc.insert(fallback.to_string());
    }
    let to_delete: Vec<String> = existing_oidc.difference(&desired_oidc).cloned().collect();
    let to_insert: Vec<String> = desired_oidc.difference(&existing_oidc).cloned().collect();
    let add_member_fallback = manual.is_empty() && desired_oidc.is_empty();
    let mut next_groups = normalize_groups(manual.iter().chain(desired_oidc.iter()));
    if add_member_fallback {
        next_groups.push(crate::auth::MEMBER_GROUP.to_string());
        next_groups = normalize_groups(next_groups);
    }
    OidcGroupSyncPlan {
        previous_groups,
        next_groups,
        to_delete,
        to_insert,
        add_member_fallback,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VapidKeyRecord {
    pub private_key_pkcs8: Vec<u8>,
    pub public_key: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PushSubscriptionInput {
    pub user_id: UserId,
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    pub user_agent: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PushSubscriptionRecord {
    pub id: uuid::Uuid,
    pub user_id: UserId,
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    pub user_agent: String,
    pub updated_at: DateTime<Utc>,
}

#[async_trait::async_trait]
pub trait UserRepository: Sync + Send {
    async fn create_user(&self, user: &User) -> RepositoryResult<()>;
    async fn ensure_group(&self, name: &str) -> RepositoryResult<()>;
    async fn list_groups(&self) -> RepositoryResult<Vec<GroupSummary>>;
    async fn create_group(&self, name: &str) -> RepositoryResult<bool>;
    async fn delete_group(&self, name: &str) -> RepositoryResult<GroupDeletion>;
    async fn get_user_by_username(&self, username: &str) -> RepositoryResult<Option<User>>;
    async fn get_user_by_id(&self, id: UserId) -> RepositoryResult<Option<User>>;
    async fn get_user_summaries_by_ids(
        &self,
        ids: &[UserId],
    ) -> RepositoryResult<std::collections::HashMap<UserId, UserSummary>> {
        let mut users = std::collections::HashMap::with_capacity(ids.len());
        for &id in ids {
            if users.contains_key(&id) {
                continue;
            }
            if let Some(user) = self.get_user_by_id(id).await? {
                users.insert(id, user.summary());
            }
        }
        Ok(users)
    }
    async fn get_user_summaries_by_ids_including_deleted(
        &self,
        ids: &[UserId],
    ) -> RepositoryResult<std::collections::HashMap<UserId, UserSummary>> {
        self.get_user_summaries_by_ids(ids).await
    }
    async fn list_users(&self) -> RepositoryResult<Vec<UserSummary>>;
    async fn list_users_including_deleted(&self) -> RepositoryResult<Vec<DirectoryUserRecord>> {
        Ok(self
            .list_users()
            .await?
            .into_iter()
            .map(|summary| DirectoryUserRecord {
                summary,
                deleted_at: None,
            })
            .collect())
    }
    async fn update_user(&self, user: &UserSummary) -> RepositoryResult<()>;
    async fn soft_delete_user(&self, id: UserId, actor_id: UserId) -> RepositoryResult<bool>;
    async fn set_user_profile(&self, id: UserId, profile: &UserProfile) -> RepositoryResult<()>;
    async fn avatar_blob_keys(&self) -> RepositoryResult<HashSet<BlobKey>> {
        Ok(self
            .list_users_including_deleted()
            .await?
            .into_iter()
            .filter_map(|record| {
                record
                    .summary
                    .profile
                    .avatar_url
                    .as_deref()
                    .and_then(avatar_blob_key)
            })
            .collect())
    }
    async fn get_user_by_identity(
        &self,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<Option<User>>;
    async fn link_identity(&self, id: UserId, issuer: &str, subject: &str) -> RepositoryResult<()>;
    async fn create_user_with_identity(
        &self,
        user: &User,
        oidc_groups: &[String],
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<()>;
    async fn list_manual_user_groups(&self, id: UserId) -> RepositoryResult<Vec<String>>;
    async fn sync_oidc_groups(
        &self,
        id: UserId,
        oidc_groups: &[String],
        fallback_group: Option<&str>,
    ) -> RepositoryResult<Option<SyncedUserGroups>>;
    async fn list_user_favorites(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Vec<UserFavoriteRecord>>;
    async fn replace_user_favorites(
        &self,
        user_id: UserId,
        favorites: &[UserFavoriteRecord],
    ) -> RepositoryResult<Vec<UserFavoriteRecord>>;
    async fn list_user_view_preferences(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Vec<UserViewPreferenceRecord>>;
    async fn set_user_view_preference(
        &self,
        user_id: UserId,
        preference: &UserViewPreferenceRecord,
    ) -> RepositoryResult<UserViewPreferenceRecord>;
    async fn insert_user_notifications(
        &self,
        notifications: &[NewUserNotification],
    ) -> RepositoryResult<Vec<UserNotificationRecord>>;
    async fn list_user_notifications(
        &self,
        user_id: UserId,
        before: Option<(DateTime<Utc>, uuid::Uuid)>,
        limit: usize,
    ) -> RepositoryResult<Vec<UserNotificationRecord>>;
    async fn list_user_notifications_by_dedup_keys(
        &self,
        user_id: UserId,
        dedup_keys: &[String],
    ) -> RepositoryResult<Vec<UserNotificationRecord>>;
    async fn mark_recurring_task_notifications_read(
        &self,
        document_id: DocumentId,
        task_ids: &[String],
        dismissed_at: DateTime<Utc>,
    ) -> RepositoryResult<Vec<UserNotificationRecord>>;
    async fn get_notification_read_cursor(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Option<NotificationReadCursor>>;
    async fn advance_notification_read_cursor(
        &self,
        user_id: UserId,
        read_at: DateTime<Utc>,
        notification_id: Option<&str>,
    ) -> RepositoryResult<NotificationReadCursor>;
    async fn mark_user_notification_read(
        &self,
        user_id: UserId,
        notification_id: uuid::Uuid,
    ) -> RepositoryResult<Option<UserNotificationRecord>>;
    async fn mark_user_notification_read_by_dedup_key(
        &self,
        user_id: UserId,
        dedup_key: &str,
    ) -> RepositoryResult<Option<UserNotificationRecord>>;
    async fn get_vapid_key(&self) -> RepositoryResult<Option<VapidKeyRecord>>;
    async fn insert_vapid_key_if_absent(
        &self,
        key: &VapidKeyRecord,
    ) -> RepositoryResult<VapidKeyRecord>;
    async fn upsert_push_subscription(&self, sub: &PushSubscriptionInput) -> RepositoryResult<()>;
    async fn delete_push_subscription(
        &self,
        user_id: UserId,
        endpoint: &str,
    ) -> RepositoryResult<bool>;
    async fn delete_push_subscription_by_endpoint(&self, endpoint: &str) -> RepositoryResult<bool>;
    async fn list_user_push_subscriptions(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Vec<PushSubscriptionRecord>>;
}

#[async_trait::async_trait]
pub trait OnboardingRepository: Sync + Send {
    async fn is_onboarding_complete(&self) -> RepositoryResult<bool>;
    async fn create_initial_admin(&self, user: &User) -> RepositoryResult<bool>;
    async fn create_initial_admin_with_identity(
        &self,
        user: &User,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<bool>;
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct Invitation {
    pub id: InvitationId,
    pub groups: Vec<String>,
    pub username: Option<String>,
    pub username_pinned: bool,
    pub created_by: UserId,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub used_at: Option<DateTime<Utc>>,
    pub used_by: Option<UserId>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub archived_at: Option<DateTime<Utc>>,
}

impl Invitation {
    pub fn is_active(&self, now: DateTime<Utc>) -> bool {
        self.used_at.is_none() && self.revoked_at.is_none() && self.expires_at > now
    }
}

#[async_trait::async_trait]
pub trait InvitationRepository: Sync + Send {
    #[allow(clippy::too_many_arguments)]
    async fn create_invitation(
        &self,
        id: InvitationId,
        code_hash: &str,
        groups: &[String],
        username: Option<&str>,
        username_pinned: bool,
        created_by: UserId,
        expires_at: DateTime<Utc>,
    ) -> RepositoryResult<Invitation>;
    async fn list_invitations(&self) -> RepositoryResult<Vec<Invitation>>;
    async fn find_invitation_by_code(
        &self,
        code_hash: &str,
    ) -> RepositoryResult<Option<Invitation>>;
    async fn consume_invitation(
        &self,
        code_hash: &str,
        user_id: UserId,
    ) -> RepositoryResult<Option<Invitation>>;
    async fn revoke_invitation(&self, id: InvitationId) -> RepositoryResult<bool>;
    async fn archive_invitation(&self, id: InvitationId) -> RepositoryResult<bool>;
}

#[async_trait::async_trait]
pub trait SessionRepository: Sync + Send {
    async fn create_session(
        &self,
        token_hash: &str,
        user_id: UserId,
        password_hash: &str,
    ) -> RepositoryResult<()>;
    async fn get_session_user(&self, token_hash: &str) -> RepositoryResult<Option<User>>;
    async fn change_password(
        &self,
        user_id: UserId,
        password_hash: &str,
        keep_session: Option<&str>,
    ) -> RepositoryResult<bool>;
    async fn delete_session(&self, token_hash: &str) -> RepositoryResult<bool>;
    async fn delete_user_sessions(&self, user_id: UserId) -> RepositoryResult<u64>;
    async fn purge_expired_sessions(&self) -> RepositoryResult<u64>;
}

#[derive(Clone, Debug)]
pub struct User {
    pub id: UserId,
    pub username: String,
    pub password_hash: String,
    pub groups: Vec<String>,
    pub profile: UserProfile,
    pub oidc_managed: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct UserProfile {
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct UserSummary {
    pub id: UserId,
    pub username: String,
    pub groups: Vec<String>,
    #[serde(flatten)]
    pub profile: UserProfile,
}

#[derive(Debug, Clone)]
pub struct DirectoryUserRecord {
    pub summary: UserSummary,
    pub deleted_at: Option<DateTime<Utc>>,
}

impl User {
    pub fn new(username: String, password_hash: String) -> Self {
        Self {
            id: UserId::new(),
            username,
            password_hash,
            groups: vec![crate::auth::MEMBER_GROUP.to_string()],
            profile: UserProfile::default(),
            oidc_managed: false,
        }
    }

    pub fn summary(&self) -> UserSummary {
        UserSummary {
            id: self.id,
            username: self.username.clone(),
            groups: self.groups.clone(),
            profile: self.profile.clone(),
        }
    }

    #[must_use]
    pub fn with_groups<I, S>(mut self, groups: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        self.groups = normalize_groups(groups);
        self
    }

    #[cfg(test)]
    #[must_use]
    pub fn with_role(self, role: &str) -> Self {
        self.with_groups([role])
    }

    #[must_use]
    pub fn with_profile(mut self, profile: UserProfile) -> Self {
        self.profile = profile;
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(items: &[&str]) -> BTreeSet<String> {
        items.iter().map(|item| (*item).to_string()).collect()
    }

    fn vecs(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_string()).collect()
    }

    #[test]
    fn plan_oidc_group_sync_preserves_manual_groups_and_syncs_oidc_groups() {
        let plan = plan_oidc_group_sync(
            &set(&["finance", "member"]),
            &set(&["design", "engineering"]),
            &vecs(&["engineering", "ops"]),
            None,
        );
        assert!(plan.changed());
        assert!(!plan.drops_admin());
        assert_eq!(plan.to_delete, vecs(&["design"]));
        assert_eq!(plan.to_insert, vecs(&["ops"]));
        assert_eq!(
            plan.next_groups,
            vecs(&["engineering", "finance", "member", "ops"])
        );
    }

    #[test]
    fn plan_oidc_group_sync_keeps_manual_ownership_on_overlap() {
        let plan = plan_oidc_group_sync(
            &set(&["engineering", "member"]),
            &set(&["design"]),
            &vecs(&["engineering"]),
            None,
        );
        assert!(plan.changed());
        assert_eq!(plan.to_delete, vecs(&["design"]));
        assert!(plan.to_insert.is_empty());
        assert_eq!(plan.next_groups, vecs(&["engineering", "member"]));

        let unchanged = plan_oidc_group_sync(
            &set(&["engineering", "member"]),
            &set(&[]),
            &vecs(&["engineering"]),
            None,
        );
        assert!(!unchanged.changed());
    }

    #[test]
    fn plan_oidc_group_sync_applies_fallback_only_without_non_member_manual_groups() {
        let with_fallback = plan_oidc_group_sync(
            &set(&["member"]),
            &set(&["engineering"]),
            &[],
            Some("guest"),
        );
        assert!(with_fallback.changed());
        assert_eq!(with_fallback.to_delete, vecs(&["engineering"]));
        assert_eq!(with_fallback.to_insert, vecs(&["guest"]));
        assert_eq!(with_fallback.next_groups, vecs(&["guest", "member"]));

        let skipped_for_manual = plan_oidc_group_sync(
            &set(&["finance", "member"]),
            &set(&["engineering"]),
            &[],
            Some("guest"),
        );
        assert!(skipped_for_manual.changed());
        assert_eq!(skipped_for_manual.to_delete, vecs(&["engineering"]));
        assert!(skipped_for_manual.to_insert.is_empty());
        assert_eq!(skipped_for_manual.next_groups, vecs(&["finance", "member"]));
    }

    #[test]
    fn plan_oidc_group_sync_detects_admin_drop_only_for_oidc_admin() {
        let manual_admin = plan_oidc_group_sync(
            &set(&["admin", "member"]),
            &set(&["engineering"]),
            &[],
            None,
        );
        assert!(!manual_admin.drops_admin());
        assert_eq!(manual_admin.next_groups, vecs(&["admin", "member"]));

        let oidc_admin = plan_oidc_group_sync(
            &set(&["member"]),
            &set(&["admin", "engineering"]),
            &vecs(&["engineering"]),
            None,
        );
        assert!(oidc_admin.drops_admin());
        assert_eq!(oidc_admin.to_delete, vecs(&["admin"]));
    }
}
