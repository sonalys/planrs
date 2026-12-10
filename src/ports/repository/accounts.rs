//! Persistence ports and DTOs for accounts, groups, onboarding, invitations,
//! and sessions.

use chrono::{DateTime, Utc};

use super::{InvitationId, RepositoryResult, UserId};

/// Canonicalizes a list of workspace group names: trims whitespace, drops
/// empty entries, sorts alphabetically, and removes duplicates (`DR-0094`).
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

/// Whether `name` is one of the two built-in workspace groups (`admin`,
/// `member`) that cannot be deleted (`FR-WORKSPACE-006`, `FR-MEMBER-010`).
pub fn is_builtin_group(name: &str) -> bool {
    matches!(name, crate::auth::ADMIN_GROUP | crate::auth::MEMBER_GROUP)
}

/// A workspace group (`FR-WORKSPACE-006`, `FR-MEMBER-008`, DR-0094).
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

/// What deleting a group did (`FR-MEMBER-010`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GroupDeletion {
    Deleted,
    NotFound,
    /// A live account or an active invitation still holds the group.
    InUse,
}

#[async_trait::async_trait]
pub trait UserRepository: Sync + Send {
    async fn create_user(&self, user: &User) -> RepositoryResult<()>;
    /// Idempotently makes a workspace group available for startup seeding.
    /// For built-in `admin`, also ensures `group:admin` carries
    /// `system:workspace#admin`.
    async fn ensure_group(&self, name: &str) -> RepositoryResult<()>;
    async fn list_groups(&self) -> RepositoryResult<Vec<GroupSummary>>;
    /// Creates a non-admin custom group. Returns `false`, changing nothing,
    /// when a group of that name already exists (`FR-MEMBER-008`,
    /// `FR-OIDC-034`).
    async fn create_group(&self, name: &str) -> RepositoryResult<bool>;
    /// Deletes a group no live account and no active invitation holds, along
    /// with every grant addressed to `group:<name>`; deleted accounts and past
    /// invitations that held only this group receive `member` instead
    /// (`FR-MEMBER-010`).
    async fn delete_group(&self, name: &str) -> RepositoryResult<GroupDeletion>;
    async fn get_user_by_username(&self, username: &str) -> RepositoryResult<Option<User>>;
    async fn get_user_by_id(&self, id: UserId) -> RepositoryResult<Option<User>>;
    async fn list_users(&self) -> RepositoryResult<Vec<UserSummary>>;
    /// Writes the account's username and group memberships.
    ///
    /// Fails with [`super::RepositoryError::LastAdministrator`], writing
    /// nothing, when the change would leave no live account holding the
    /// built-in `admin` group. The check and the write are one unit, and
    /// changes that can affect administrators are serialized, so two
    /// administrators removing each other from `admin` cannot both succeed.
    ///
    /// The password is not part of it: it changes only through
    /// [`SessionRepository::change_password`], so a write based on an older
    /// read cannot put back a password changed since, nor revive the
    /// sessions that change ended.
    async fn update_user(&self, user: &UserSummary) -> RepositoryResult<()>;
    /// Soft-deletes a user. The row, its relations, and document references are
    /// retained; only lookup, login, and listing treat the account as gone.
    /// Fails with [`super::RepositoryError::LastAdministrator`] like
    /// `update_user`.
    async fn soft_delete_user(&self, id: UserId, actor_id: UserId) -> RepositoryResult<bool>;
    /// Writes the account's name and picture, and nothing else.
    async fn set_user_profile(&self, id: UserId, profile: &UserProfile) -> RepositoryResult<()>;
    /// The live account linked to a provider identity (`FR-OIDC-020`). An
    /// identity whose account was soft-deleted has none (`FR-OIDC-025`).
    async fn get_user_by_identity(
        &self,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<Option<User>>;
    /// Links a provider identity to an existing live account. Fails with
    /// [`super::RepositoryError::IdentityTaken`], linking nothing, when the
    /// account already has an identity from `issuer` or the identity belongs
    /// to another live account.
    async fn link_identity(&self, id: UserId, issuer: &str, subject: &str) -> RepositoryResult<()>;
    /// Creates an account linked to a provider identity, as one unit: either
    /// both exist afterwards or neither does. Fails like `create_user`.
    async fn create_user_with_identity(
        &self,
        user: &User,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<()>;
}

#[async_trait::async_trait]
pub trait OnboardingRepository: Sync + Send {
    async fn is_onboarding_complete(&self) -> RepositoryResult<bool>;
    /// Creates the first workspace account only while the workspace has never
    /// had a user. Returns `false` when setup already completed, so concurrent
    /// setup requests cannot both become the administrator and a workspace
    /// whose accounts were deleted cannot be claimed anonymously.
    async fn create_initial_admin(&self, user: &User) -> RepositoryResult<bool>;
    /// `create_initial_admin` for an account linked to a provider identity
    /// (`FR-OIDC-062`): the account and the link are stored together or not
    /// at all, under the same once-only rule.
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
    /// An invitation can be redeemed only once, before it expires, and until
    /// an administrator cancels it.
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
    /// Atomically marks an invite as used by the pending user id. Returns
    /// `None` when the invite is already used, cancelled, or expired.
    async fn consume_invitation(
        &self,
        code_hash: &str,
        user_id: UserId,
    ) -> RepositoryResult<Option<Invitation>>;
    /// Cancels an active invite. Used or expired invites cannot be revoked.
    async fn revoke_invitation(&self, id: InvitationId) -> RepositoryResult<bool>;
    /// Hides an invitation from the admin list without deleting its history.
    async fn archive_invitation(&self, id: InvitationId) -> RepositoryResult<bool>;
}

#[async_trait::async_trait]
pub trait SessionRepository: Sync + Send {
    /// Stores a session for `user_id`, bound to `password_hash`: the hash the
    /// password was verified against, or was just set to. The session is
    /// valid only while the account still has that hash, so a password change
    /// ends every session made before it, including one whose login was
    /// still being verified when the password changed.
    async fn create_session(
        &self,
        token_hash: &str,
        user_id: UserId,
        password_hash: &str,
    ) -> RepositoryResult<()>;
    /// The account a valid session belongs to, in one lookup. `None` when the
    /// session does not exist or has expired, the account is soft-deleted, or
    /// the account's password changed after the session was made.
    async fn get_session_user(&self, token_hash: &str) -> RepositoryResult<Option<User>>;
    /// Sets the account's password hash and, in the same step, ends its
    /// sessions except `keep_session`, which is bound to the new hash. The
    /// session a user changes their own password with therefore stays valid
    /// without a moment in which it is not. Returns whether the account
    /// exists and is live.
    async fn change_password(
        &self,
        user_id: UserId,
        password_hash: &str,
        keep_session: Option<&str>,
    ) -> RepositoryResult<bool>;
    /// Revokes one session, for example on logout. Returns whether it
    /// existed, expired or not.
    async fn delete_session(&self, token_hash: &str) -> RepositoryResult<bool>;
    /// Invalidates every session for a user, for example when the account is
    /// soft-deleted.
    async fn delete_user_sessions(&self, user_id: UserId) -> RepositoryResult<u64>;
    /// Deletes the sessions that can no longer be used, because they expired
    /// or their account's password changed, and returns how many. This only
    /// bounds the table; such sessions are already refused.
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

/// The person's name and picture, as their identity provider states them
/// (`FR-OIDC-050`). Accounts made without single sign-on have none.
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
    /// Read-only here: `update_user` never writes it.
    #[serde(flatten)]
    pub profile: UserProfile,
}

impl User {
    /// A new member account. `password_hash` is the stored form of the
    /// password; hashing is the caller's job and never happens here.
    pub fn new(username: String, password_hash: String) -> Self {
        Self {
            id: UserId::new(),
            username,
            password_hash,
            groups: vec![crate::auth::MEMBER_GROUP.to_string()],
            profile: UserProfile::default(),
        }
    }

    /// The account without its password hash: what `update_user` writes.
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

    /// Compatibility helper for untouched plugin test modules.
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
