use chrono::{DateTime, Utc};

use super::{DocumentId, InvitationId, RepositoryResult, UserId};
pub use planrs_api::{
    NewUserNotification, NotificationAction, NotificationKind, NotificationReadCursor,
    UserFavoriteRecord, UserNotificationRecord, UserViewPreferenceRecord,
};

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
    async fn get_user_by_identity(
        &self,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<Option<User>>;
    async fn link_identity(&self, id: UserId, issuer: &str, subject: &str) -> RepositoryResult<()>;
    async fn create_user_with_identity(
        &self,
        user: &User,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<()>;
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
