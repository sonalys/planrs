//! In-memory fakes for user, onboarding, invitation, and session repositories.

use std::collections::{BTreeSet, HashMap, HashSet};

use chrono::{DateTime, Utc};
use tokio::sync::Mutex;

use super::{RelationStore, rejected};
use crate::ports::repository::{
    Invitation, InvitationId, InvitationRepository, OnboardingRepository, RepositoryError,
    RepositoryResult, RoleDeletion, RoleSummary, SessionRepository, SubjectId, User, UserId,
    UserProfile, UserRepository, UserSummary,
};

pub struct InMemoryUserRepository {
    users: std::sync::Mutex<Vec<User>>,
    roles: std::sync::Mutex<BTreeSet<String>>,
    deleted: std::sync::Mutex<HashSet<UserId>>,
    /// `(issuer, subject)` to account, like `user_identities`.
    identities: std::sync::Mutex<HashMap<(String, String), UserId>>,
    /// Where role levels live (DR-0039). Shared with an
    /// [`super::InMemoryAccessRepository`] made by [`super::InMemoryAccessRepository::sharing`],
    /// as both are one table in PostgreSQL.
    pub(super) relations: RelationStore,
}

impl InMemoryUserRepository {
    pub fn new() -> Self {
        Self {
            users: std::sync::Mutex::new(Vec::new()),
            roles: std::sync::Mutex::new(BTreeSet::new()),
            deleted: std::sync::Mutex::new(HashSet::new()),
            identities: std::sync::Mutex::new(HashMap::new()),
            relations: RelationStore::default(),
        }
    }

    /// What `SessionRepository::change_password` writes to the account; the
    /// session fake calls it, as one PostgreSQL transaction does both.
    pub fn set_password_hash(&self, id: UserId, password_hash: &str) {
        if let Some(user) = self
            .users
            .lock()
            .unwrap()
            .iter_mut()
            .find(|user| user.id == id)
        {
            user.password_hash = password_hash.to_string();
        }
    }
}

impl Default for InMemoryUserRepository {
    fn default() -> Self {
        Self::new()
    }
}

/// The key of a role's level tuple on the workspace.
fn level_key(role: &str) -> (String, String, String) {
    (
        SubjectId::role(role).to_string(),
        "system".to_string(),
        crate::auth::WORKSPACE_SYSTEM.to_string(),
    )
}

fn level(is_admin: bool) -> String {
    if is_admin { "admin" } else { "member" }.to_string()
}

/// Whether `role` administers the workspace: its level tuple is `admin`. An
/// unknown role, or one without a level, does not.
fn administers(relations: &HashMap<(String, String, String), String>, role: &str) -> bool {
    relations
        .get(&level_key(role))
        .is_some_and(|relation| relation == "admin")
}

/// Whether a live account other than `id` has a role that administers the
/// workspace.
fn another_administrator_remains(
    users: &[User],
    deleted: &HashSet<UserId>,
    relations: &HashMap<(String, String, String), String>,
    id: UserId,
) -> bool {
    users.iter().any(|user| {
        user.id != id && !deleted.contains(&user.id) && administers(relations, &user.role)
    })
}

#[async_trait::async_trait]
impl UserRepository for InMemoryUserRepository {
    async fn ensure_role(&self, name: &str, is_admin: bool) -> RepositoryResult<()> {
        let mut relations = self.relations.lock().await;
        self.roles.lock().unwrap().insert(name.to_string());
        relations.insert(level_key(name), level(is_admin));
        Ok(())
    }

    async fn list_roles(&self) -> RepositoryResult<Vec<RoleSummary>> {
        let relations = self.relations.lock().await;
        let roles = self.roles.lock().unwrap();
        let mut summaries: Vec<RoleSummary> = roles
            .iter()
            .map(|name| RoleSummary {
                name: name.clone(),
                is_admin: administers(&relations, name),
            })
            .collect();
        // As PostgreSQL orders them: administering roles first.
        summaries.sort_by(|left, right| {
            right
                .is_admin
                .cmp(&left.is_admin)
                .then_with(|| left.name.cmp(&right.name))
        });
        Ok(summaries)
    }

    async fn create_role(&self, name: &str, is_admin: bool) -> RepositoryResult<bool> {
        let mut relations = self.relations.lock().await;
        if !self.roles.lock().unwrap().insert(name.to_string()) {
            return Ok(false);
        }
        relations.insert(level_key(name), level(is_admin));
        Ok(true)
    }

    async fn set_role_level(&self, name: &str, is_admin: bool) -> RepositoryResult<bool> {
        // Lock order everywhere: relations, deleted, users, then the rest.
        let mut relations = self.relations.lock().await;
        let deleted = self.deleted.lock().unwrap();
        let users = self.users.lock().unwrap();
        if !self.roles.lock().unwrap().contains(name) {
            return Ok(false);
        }
        let live = |user: &&User| !deleted.contains(&user.id);
        let held = users.iter().filter(live).any(|user| user.role == name);
        let remains = users
            .iter()
            .filter(live)
            .any(|user| user.role != name && administers(&relations, &user.role));
        if administers(&relations, name) && !is_admin && held && !remains {
            return Err(RepositoryError::LastAdministrator);
        }
        relations.insert(level_key(name), level(is_admin));
        Ok(true)
    }

    async fn delete_role(&self, name: &str) -> RepositoryResult<RoleDeletion> {
        let mut relations = self.relations.lock().await;
        let deleted = self.deleted.lock().unwrap();
        let mut users = self.users.lock().unwrap();
        let mut roles = self.roles.lock().unwrap();
        if !roles.contains(name) {
            return Ok(RoleDeletion::NotFound);
        }
        // Active invitations live in another fake; the controller checks
        // them before it gets here, and PostgreSQL checks both in one unit.
        if users
            .iter()
            .any(|user| user.role == name && !deleted.contains(&user.id))
        {
            return Ok(RoleDeletion::InUse);
        }
        for user in users.iter_mut().filter(|user| user.role == name) {
            user.role = "member".to_string();
        }
        let subject = SubjectId::role(name).to_string();
        relations.retain(|(holder, _, _), _| *holder != subject);
        roles.remove(name);
        Ok(RoleDeletion::Deleted)
    }

    async fn create_user(&self, user: &User) -> RepositoryResult<()> {
        let deleted = self.deleted.lock().unwrap();
        let mut users = self.users.lock().unwrap();
        if users
            .iter()
            .any(|existing| !deleted.contains(&existing.id) && existing.username == user.username)
        {
            return Err(RepositoryError::UsernameTaken);
        }
        users.push(user.clone());
        Ok(())
    }

    async fn get_user_by_username(&self, username: &str) -> RepositoryResult<Option<User>> {
        let deleted = self.deleted.lock().unwrap();
        let users = self.users.lock().unwrap();
        Ok(users
            .iter()
            .find(|user| !deleted.contains(&user.id) && user.username == username)
            .cloned())
    }

    async fn get_user_by_id(&self, id: UserId) -> RepositoryResult<Option<User>> {
        let deleted = self.deleted.lock().unwrap();
        if deleted.contains(&id) {
            return Ok(None);
        }
        let users = self.users.lock().unwrap();
        Ok(users.iter().find(|user| user.id == id).cloned())
    }

    async fn list_users(&self) -> RepositoryResult<Vec<UserSummary>> {
        let deleted = self.deleted.lock().unwrap();
        let users = self.users.lock().unwrap();
        let mut summaries: Vec<UserSummary> = users
            .iter()
            .filter(|user| !deleted.contains(&user.id))
            .map(User::summary)
            .collect();
        summaries.sort_by(|left, right| left.username.cmp(&right.username));
        Ok(summaries)
    }

    async fn update_user(&self, user: &UserSummary) -> RepositoryResult<()> {
        let relations = self.relations.lock().await;
        let deleted = self.deleted.lock().unwrap();
        let mut users = self.users.lock().unwrap();
        if deleted.contains(&user.id) {
            return Err(rejected("User not found"));
        }
        // The locks above are held to the end, so the check and the write
        // are one unit, as under the advisory lock in PostgreSQL.
        if users.iter().any(|existing| {
            existing.id == user.id
                && administers(&relations, &existing.role)
                && !administers(&relations, &user.role)
        }) && !another_administrator_remains(&users, &deleted, &relations, user.id)
        {
            return Err(RepositoryError::LastAdministrator);
        }
        if users.iter().any(|existing| {
            existing.id != user.id
                && !deleted.contains(&existing.id)
                && existing.username == user.username
        }) {
            return Err(RepositoryError::UsernameTaken);
        }
        let Some(existing) = users.iter_mut().find(|existing| existing.id == user.id) else {
            return Err(rejected("User not found"));
        };
        existing.username.clone_from(&user.username);
        existing.role.clone_from(&user.role);
        Ok(())
    }

    async fn soft_delete_user(&self, id: UserId, _actor_id: UserId) -> RepositoryResult<bool> {
        let relations = self.relations.lock().await;
        let mut deleted = self.deleted.lock().unwrap();
        let users = self.users.lock().unwrap();
        let Some(user) = users.iter().find(|user| user.id == id) else {
            return Ok(false);
        };
        if deleted.contains(&id) {
            return Ok(false);
        }
        if administers(&relations, &user.role)
            && !another_administrator_remains(&users, &deleted, &relations, id)
        {
            return Err(RepositoryError::LastAdministrator);
        }
        Ok(deleted.insert(id))
    }

    async fn set_user_profile(&self, id: UserId, profile: &UserProfile) -> RepositoryResult<()> {
        let deleted = self.deleted.lock().unwrap();
        let mut users = self.users.lock().unwrap();
        // Like PostgreSQL's UPDATE, an unknown or deleted account is left be.
        if let Some(user) = users
            .iter_mut()
            .find(|user| user.id == id && !deleted.contains(&user.id))
        {
            user.profile = profile.clone();
        }
        Ok(())
    }

    async fn get_user_by_identity(
        &self,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<Option<User>> {
        let Some(id) = self
            .identities
            .lock()
            .unwrap()
            .get(&(issuer.to_string(), subject.to_string()))
            .copied()
        else {
            return Ok(None);
        };
        self.get_user_by_id(id).await
    }

    async fn link_identity(&self, id: UserId, issuer: &str, subject: &str) -> RepositoryResult<()> {
        let deleted = self.deleted.lock().unwrap();
        let live = self
            .users
            .lock()
            .unwrap()
            .iter()
            .any(|user| user.id == id && !deleted.contains(&user.id));
        if !live {
            return Err(rejected("User not found"));
        }
        let mut identities = self.identities.lock().unwrap();
        let has_issuer = identities
            .iter()
            .any(|((linked_issuer, _), user)| *user == id && linked_issuer == issuer);
        let key = (issuer.to_string(), subject.to_string());
        let held_by_live = identities
            .get(&key)
            .is_some_and(|user| *user != id && !deleted.contains(user));
        if has_issuer || held_by_live {
            return Err(RepositoryError::IdentityTaken);
        }
        identities.insert(key, id);
        Ok(())
    }

    async fn create_user_with_identity(
        &self,
        user: &User,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<()> {
        let deleted = self.deleted.lock().unwrap();
        let mut users = self.users.lock().unwrap();
        let mut identities = self.identities.lock().unwrap();
        if users
            .iter()
            .any(|existing| !deleted.contains(&existing.id) && existing.username == user.username)
        {
            return Err(RepositoryError::UsernameTaken);
        }
        let key = (issuer.to_string(), subject.to_string());
        if identities
            .get(&key)
            .is_some_and(|linked| !deleted.contains(linked))
        {
            return Err(RepositoryError::IdentityTaken);
        }
        users.push(user.clone());
        identities.insert(key, user.id);
        Ok(())
    }
}

pub struct InMemoryOnboardingRepository {
    users: std::sync::Arc<dyn UserRepository>,
    onboarding_complete: std::sync::Mutex<bool>,
    setup_lock: Mutex<()>,
}

impl InMemoryOnboardingRepository {
    pub fn new() -> Self {
        Self::with_users(std::sync::Arc::new(InMemoryUserRepository::new()))
    }

    /// Shares the user table used by the rest of the in-memory server.
    pub fn with_users(users: std::sync::Arc<dyn UserRepository>) -> Self {
        Self {
            users,
            onboarding_complete: std::sync::Mutex::new(false),
            setup_lock: Mutex::new(()),
        }
    }
}

impl Default for InMemoryOnboardingRepository {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait::async_trait]
impl OnboardingRepository for InMemoryOnboardingRepository {
    async fn is_onboarding_complete(&self) -> RepositoryResult<bool> {
        let onboarding_complete = self.onboarding_complete.lock().unwrap();
        Ok(*onboarding_complete)
    }

    async fn create_initial_admin(&self, user: &User) -> RepositoryResult<bool> {
        // Keep the guard across user creation so concurrent setup requests
        // cannot both pass the completion check.
        let _guard = self.setup_lock.lock().await;
        if *self.onboarding_complete.lock().unwrap() {
            return Ok(false);
        }
        self.users.create_user(user).await?;
        *self.onboarding_complete.lock().unwrap() = true;
        Ok(true)
    }

    async fn create_initial_admin_with_identity(
        &self,
        user: &User,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<bool> {
        let _guard = self.setup_lock.lock().await;
        if *self.onboarding_complete.lock().unwrap() {
            return Ok(false);
        }
        self.users
            .create_user_with_identity(user, issuer, subject)
            .await?;
        *self.onboarding_complete.lock().unwrap() = true;
        Ok(true)
    }
}

struct StoredInvitation {
    code_hash: String,
    invitation: Invitation,
}

#[derive(Default)]
pub struct InMemoryInvitationRepository {
    invitations: Mutex<Vec<StoredInvitation>>,
}

#[async_trait::async_trait]
impl InvitationRepository for InMemoryInvitationRepository {
    async fn create_invitation(
        &self,
        id: InvitationId,
        code_hash: &str,
        role: &str,
        username: Option<&str>,
        username_pinned: bool,
        created_by: UserId,
        expires_at: DateTime<Utc>,
    ) -> RepositoryResult<Invitation> {
        let invitation = Invitation {
            id,
            role: role.to_string(),
            username: username.map(str::to_string),
            username_pinned,
            created_by,
            created_at: Utc::now(),
            expires_at,
            used_at: None,
            used_by: None,
            revoked_at: None,
            archived_at: None,
        };
        self.invitations.lock().await.push(StoredInvitation {
            code_hash: code_hash.to_string(),
            invitation: invitation.clone(),
        });
        Ok(invitation)
    }

    async fn list_invitations(&self) -> RepositoryResult<Vec<Invitation>> {
        let mut invitations = self
            .invitations
            .lock()
            .await
            .iter()
            .filter(|stored| stored.invitation.archived_at.is_none())
            .map(|stored| stored.invitation.clone())
            .collect::<Vec<_>>();
        invitations.sort_by_key(|invitation| std::cmp::Reverse(invitation.created_at));
        Ok(invitations)
    }

    async fn find_invitation_by_code(
        &self,
        code_hash: &str,
    ) -> RepositoryResult<Option<Invitation>> {
        Ok(self
            .invitations
            .lock()
            .await
            .iter()
            .find(|stored| stored.code_hash == code_hash)
            .map(|stored| stored.invitation.clone()))
    }

    async fn consume_invitation(
        &self,
        code_hash: &str,
        user_id: UserId,
    ) -> RepositoryResult<Option<Invitation>> {
        let now = Utc::now();
        let mut invitations = self.invitations.lock().await;
        let Some(stored) = invitations
            .iter_mut()
            .find(|stored| stored.code_hash == code_hash)
        else {
            return Ok(None);
        };
        if !stored.invitation.is_active(now) {
            return Ok(None);
        }
        stored.invitation.used_at = Some(now);
        stored.invitation.used_by = Some(user_id);
        Ok(Some(stored.invitation.clone()))
    }

    async fn revoke_invitation(&self, id: InvitationId) -> RepositoryResult<bool> {
        let now = Utc::now();
        let mut invitations = self.invitations.lock().await;
        let Some(stored) = invitations
            .iter_mut()
            .find(|stored| stored.invitation.id == id)
        else {
            return Ok(false);
        };
        if !stored.invitation.is_active(now) {
            return Ok(false);
        }
        stored.invitation.revoked_at = Some(now);
        Ok(true)
    }

    async fn archive_invitation(&self, id: InvitationId) -> RepositoryResult<bool> {
        let mut invitations = self.invitations.lock().await;
        let Some(stored) = invitations
            .iter_mut()
            .find(|stored| stored.invitation.id == id)
        else {
            return Ok(false);
        };
        if stored.invitation.archived_at.is_some() {
            return Ok(false);
        }
        stored.invitation.archived_at = Some(Utc::now());
        Ok(true)
    }
}

pub(super) struct MemorySession {
    user_id: UserId,
    /// The account's password hash the session was made with; it is valid
    /// only while the account still has it.
    password_hash: String,
    expires_at: DateTime<Utc>,
}

#[derive(Default)]
pub struct InMemorySessionRepository {
    pub(super) sessions: Mutex<HashMap<String, MemorySession>>,
    /// The accounts sessions resolve to. `get_session_user` and
    /// `change_password` need them; a repository built with `default()` has
    /// none, rejects those calls, and purges only expired sessions.
    users: Option<std::sync::Arc<InMemoryUserRepository>>,
}

impl InMemorySessionRepository {
    /// Shares the user table used by the rest of the in-memory server, as
    /// `sessions` joins `users` in PostgreSQL.
    pub fn with_users(users: std::sync::Arc<InMemoryUserRepository>) -> Self {
        Self {
            sessions: Mutex::default(),
            users: Some(users),
        }
    }

    /// Moves a session's expiry, as time passing would. Returns whether the
    /// session exists.
    pub async fn set_session_expiry(&self, token_hash: &str, expires_at: DateTime<Utc>) -> bool {
        match self.sessions.lock().await.get_mut(token_hash) {
            Some(session) => {
                session.expires_at = expires_at;
                true
            }
            None => false,
        }
    }

    /// The account table, which resolving a session or changing a password
    /// needs.
    fn users(&self) -> RepositoryResult<&InMemoryUserRepository> {
        self.users.as_deref().ok_or_else(|| {
            rejected("InMemorySessionRepository needs `with_users` to resolve a session's user")
        })
    }
}

#[async_trait::async_trait]
impl SessionRepository for InMemorySessionRepository {
    async fn create_session(
        &self,
        token_hash: &str,
        user_id: UserId,
        password_hash: &str,
    ) -> RepositoryResult<()> {
        let mut sessions = self.sessions.lock().await;
        // `token_hash` is the primary key in PostgreSQL.
        if sessions.contains_key(token_hash) {
            return Err(rejected("Failed to create session"));
        }
        sessions.insert(
            token_hash.to_string(),
            MemorySession {
                user_id,
                password_hash: password_hash.to_string(),
                expires_at: Utc::now() + chrono::Duration::days(30),
            },
        );
        Ok(())
    }

    async fn get_session_user(&self, token_hash: &str) -> RepositoryResult<Option<User>> {
        // Held through the account lookup, so a `change_password` is seen
        // whole or not at all.
        let sessions = self.sessions.lock().await;
        let now = Utc::now();
        let Some(session) = sessions
            .get(token_hash)
            .filter(|session| session.expires_at > now)
        else {
            return Ok(None);
        };
        // Soft-deleted accounts are not found by id.
        Ok(self
            .users()?
            .get_user_by_id(session.user_id)
            .await?
            .filter(|user| user.password_hash == session.password_hash))
    }

    async fn change_password(
        &self,
        user_id: UserId,
        password_hash: &str,
        keep_session: Option<&str>,
    ) -> RepositoryResult<bool> {
        let mut sessions = self.sessions.lock().await;
        let users = self.users()?;
        let Some(user) = users.get_user_by_id(user_id).await? else {
            return Ok(false);
        };
        users.set_password_hash(user.id, password_hash);
        sessions.retain(|token_hash, session| {
            session.user_id != user_id || Some(token_hash.as_str()) == keep_session
        });
        if let Some(session) = keep_session
            .and_then(|token_hash| sessions.get_mut(token_hash))
            .filter(|session| session.user_id == user_id)
        {
            session.password_hash = password_hash.to_string();
        }
        Ok(true)
    }

    async fn delete_session(&self, token_hash: &str) -> RepositoryResult<bool> {
        Ok(self.sessions.lock().await.remove(token_hash).is_some())
    }

    async fn delete_user_sessions(&self, user_id: UserId) -> RepositoryResult<u64> {
        let mut sessions = self.sessions.lock().await;
        let before = sessions.len();
        sessions.retain(|_, session| session.user_id != user_id);
        Ok((before - sessions.len()) as u64)
    }

    async fn purge_expired_sessions(&self) -> RepositoryResult<u64> {
        let now = Utc::now();
        let mut sessions = self.sessions.lock().await;
        let before = sessions.len();
        sessions.retain(|_, session| session.expires_at > now);
        // The current hash of every account that still has a session. A
        // soft-deleted account is not found by id, so its sessions stay
        // until they expire, whatever their hash; they are refused anyway.
        if let Some(users) = &self.users {
            let mut hashes = HashMap::new();
            for user_id in sessions.values().map(|session| session.user_id) {
                if hashes.contains_key(&user_id) {
                    continue;
                }
                if let Some(user) = users.get_user_by_id(user_id).await? {
                    hashes.insert(user_id, user.password_hash);
                }
            }
            sessions.retain(|_, session| {
                hashes
                    .get(&session.user_id)
                    .is_none_or(|hash| *hash == session.password_hash)
            });
        }
        Ok((before - sessions.len()) as u64)
    }
}
