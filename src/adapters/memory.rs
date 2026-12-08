#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test fakes fail loudly"
)]

pub mod plugins;

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::atomic::{AtomicUsize, Ordering},
};

use chrono::{DateTime, Utc};
use serde_json::Value;
use tokio::sync::Mutex;

use crate::{
    crdt::{CrdtDocument, PAGES_BY_ID},
    ports::repository::{
        AccessRelation, AccessRepository, AutomationSchedule, ClientOwners, DocumentActivity,
        DocumentBatchEntry, DocumentBatchError, DocumentBatchSource, DocumentBatchWriter,
        DocumentCommand, DocumentId, DocumentMention, DocumentRepository, DocumentSectionChange,
        DocumentSummary, DocumentUpdate, DueAutomation, Invitation, InvitationId,
        InvitationRepository, LoadedDocument, OnboardingRepository, PlannedDocument,
        RepositoryError, RepositoryResult, RoleDeletion, RoleSummary, ScheduledRun,
        SessionRepository, SubjectId, UpdateOutcome, User, UserDocumentActivity, UserId,
        UserProfile, UserRepository, UserSummary, claim_clients, clone_properties, learnt_schedule,
        next_scheduled_run, plan_batch_document, reread_schedule, scheduled_automations,
        tagged_members,
    },
};

/// A SQL `LIMIT` as a number of items; a negative limit keeps none.
fn row_limit(limit: i64) -> usize {
    usize::try_from(limit).unwrap_or(0)
}

/// A request the fake cannot serve, shaped like a store failure.
fn rejected(context: &'static str) -> RepositoryError {
    RepositoryError::storage::<&str>(context)("in-memory repository")
}

/// Access tuples keyed by `(subject, object type, object id)`, like the
/// `access_relations` primary key.
type RelationStore = std::sync::Arc<Mutex<HashMap<(String, String, String), String>>>;

pub struct InMemoryUserRepository {
    users: std::sync::Mutex<Vec<User>>,
    roles: std::sync::Mutex<BTreeSet<String>>,
    deleted: std::sync::Mutex<HashSet<UserId>>,
    /// `(issuer, subject)` to account, like `user_identities`.
    identities: std::sync::Mutex<HashMap<(String, String), UserId>>,
    /// Where role levels live (DR-0039). Shared with an
    /// [`InMemoryAccessRepository`] made by [`InMemoryAccessRepository::sharing`],
    /// as both are one table in PostgreSQL.
    relations: RelationStore,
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

#[derive(Default)]
pub struct InMemoryAccessRepository {
    relations: RelationStore,
    /// Calls of `list_subject_relations`, each one query in PostgreSQL.
    subject_reads: AtomicUsize,
}

impl InMemoryAccessRepository {
    /// An access repository over the same tuples as `users`, so role levels
    /// written through the user repository reach access checks, as they do
    /// in PostgreSQL's one `access_relations` table.
    pub fn sharing(users: &InMemoryUserRepository) -> Self {
        Self {
            relations: users.relations.clone(),
            subject_reads: AtomicUsize::new(0),
        }
    }

    /// How many times a subject's grants were read (`NFR-WS-005`).
    pub fn subject_reads(&self) -> usize {
        self.subject_reads.load(Ordering::Relaxed)
    }
}

#[async_trait::async_trait]
impl AccessRepository for InMemoryAccessRepository {
    async fn list_object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Vec<AccessRelation>> {
        let relations = self.relations.lock().await;
        Ok(relations
            .iter()
            .filter(|((_, kind, id), _)| kind == object_type && id == object_id)
            .map(
                |((subject_id, object_type, object_id), relation)| AccessRelation {
                    subject_id: subject_id.parse().expect("stored subject id is valid"),
                    object_type: object_type.clone(),
                    object_id: object_id.clone().into(),
                    relation: relation.clone(),
                },
            )
            .collect())
    }

    async fn list_subject_relations(
        &self,
        subject_id: &SubjectId,
    ) -> RepositoryResult<Vec<AccessRelation>> {
        self.subject_reads.fetch_add(1, Ordering::Relaxed);
        let relations = self.relations.lock().await;
        let mut results = relations
            .iter()
            .filter(|((subject, _, _), _)| subject == subject_id.as_str())
            .map(
                |((subject_id, object_type, object_id), relation)| AccessRelation {
                    subject_id: subject_id.parse().expect("stored subject id is valid"),
                    object_type: object_type.clone(),
                    object_id: object_id.clone().into(),
                    relation: relation.clone(),
                },
            )
            .collect::<Vec<_>>();
        results.sort_by(|left, right| {
            (&left.object_type, &left.object_id).cmp(&(&right.object_type, &right.object_id))
        });
        Ok(results)
    }

    async fn get_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Option<String>> {
        let relations = self.relations.lock().await;
        Ok(relations
            .get(&(
                subject_id.to_string(),
                object_type.to_string(),
                object_id.to_string(),
            ))
            .cloned())
    }

    async fn list_workspace_member_ids(
        &self,
        workspace_folder: &str,
    ) -> RepositoryResult<Vec<UserId>> {
        let prefix = format!("{workspace_folder}/");
        let relations = self.relations.lock().await;
        let mut member_ids = relations
            .iter()
            .filter_map(|((subject, kind, id), relation)| {
                if kind != "folder"
                    || subject == crate::auth::PUBLIC_SUBJECT
                    || (relation != "viewer" && relation != "editor")
                {
                    return None;
                }
                (id == workspace_folder || id.starts_with(&prefix))
                    .then(|| subject.parse().ok())
                    .flatten()
            })
            .collect::<Vec<_>>();
        member_ids.sort();
        member_ids.dedup();
        Ok(member_ids)
    }

    async fn set_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<()> {
        self.relations.lock().await.insert(
            (
                subject_id.to_string(),
                object_type.to_string(),
                object_id.to_string(),
            ),
            relation.to_string(),
        );
        Ok(())
    }

    async fn transfer_owner(
        &self,
        object_type: &str,
        object_id: &str,
        subject_id: &SubjectId,
    ) -> RepositoryResult<()> {
        let mut relations = self.relations.lock().await;
        relations.retain(|(_, kind, id), relation| {
            !(kind == object_type && id == object_id && relation == "owner")
        });
        relations.insert(
            (
                subject_id.to_string(),
                object_type.to_string(),
                object_id.to_string(),
            ),
            "owner".to_string(),
        );
        Ok(())
    }

    async fn delete_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<bool> {
        Ok(self
            .relations
            .lock()
            .await
            .remove(&(
                subject_id.to_string(),
                object_type.to_string(),
                object_id.to_string(),
            ))
            .is_some())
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

struct MemorySession {
    user_id: UserId,
    /// The account's password hash the session was made with; it is valid
    /// only while the account still has it.
    password_hash: String,
    expires_at: DateTime<Utc>,
}

#[derive(Default)]
pub struct InMemorySessionRepository {
    sessions: Mutex<HashMap<String, MemorySession>>,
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

struct MemoryDocument {
    snapshot: Vec<u8>,
    snapshot_event_id: i64,
    events: Vec<DocumentUpdate>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    deleted_at: Option<DateTime<Utc>>,
    deleted_by: Option<UserId>,
    properties: Value,
    /// Who wrote the first update. Kept apart from `events`, which compaction
    /// trims, like `documents.author_id` in PostgreSQL.
    author_id: Option<UserId>,
    /// The copy commands are made on, kept from one command to the next so
    /// they share one CRDT client, as on the server's document cache
    /// (`NFR-RELIABILITY-018`). `None` until a command, and again once
    /// anything else changes the stored state.
    live: Option<CrdtDocument>,
    /// Who writes under each CRDT client id (`FR-COLLAB-024`).
    clients: ClientOwners,
    /// The members the document tags, each with when the change that
    /// registered them was stored, like `document_mentions` in PostgreSQL
    /// (`FR-COLLAB-031`).
    mentions: BTreeMap<UserId, DateTime<Utc>>,
    /// The scheduled automations by id, like `document_automations` in
    /// PostgreSQL (`FR-AUTO-021`).
    automations: BTreeMap<String, MemoryAutomation>,
}

/// A scheduled automation of a document, as the server runs it
/// (`FR-AUTO-020`).
#[derive(Clone)]
struct MemoryAutomation {
    author_id: UserId,
    definition: Value,
    every_minutes: Option<u32>,
    next_run_at: Option<DateTime<Utc>>,
    schedule_error: Option<String>,
    anchor_at: Option<DateTime<Utc>>,
    last_run_at: Option<DateTime<Utc>>,
    last_result: Option<Value>,
}

impl MemoryAutomation {
    /// A scheduled automation `author_id` saved at `now`: it runs first when
    /// its schedule says, counted from `now` (DR-0064).
    fn new(
        author_id: UserId,
        definition: Value,
        every_minutes: Option<u32>,
        now: DateTime<Utc>,
    ) -> Self {
        let next = learnt_schedule(&definition, now);
        Self {
            author_id,
            definition,
            every_minutes,
            next_run_at: next.at,
            schedule_error: next.error,
            anchor_at: Some(now),
            last_run_at: None,
            last_result: None,
        }
    }
}

/// The scheduled automations `document` holds once `actor_id`'s change is
/// stored at `now` (`FR-AUTO-021`): one whose definition is new or changed
/// is the actor's and runs when its schedule says after `now`; one left as it was
/// keeps its author and its next run. Either keeps its last result.
fn automations_since(
    document: &CrdtDocument,
    before: &BTreeMap<String, MemoryAutomation>,
    actor_id: UserId,
    now: DateTime<Utc>,
) -> BTreeMap<String, MemoryAutomation> {
    scheduled_automations(document)
        .into_iter()
        .map(|scheduled| {
            let previous = before.get(&scheduled.id);
            let automation = match previous {
                Some(kept) if kept.definition == scheduled.definition => kept.clone(),
                _ => MemoryAutomation {
                    last_run_at: previous.and_then(|previous| previous.last_run_at),
                    last_result: previous.and_then(|previous| previous.last_result.clone()),
                    ..MemoryAutomation::new(
                        actor_id,
                        scheduled.definition,
                        scheduled.every_minutes,
                        now,
                    )
                },
            };
            (scheduled.id, automation)
        })
        .collect()
}

/// Whom `document` tags, each since `now` unless `before` already had them.
fn mentions_since(
    document: &CrdtDocument,
    before: &BTreeMap<UserId, DateTime<Utc>>,
    now: DateTime<Utc>,
) -> BTreeMap<UserId, DateTime<Utc>> {
    tagged_members(document)
        .into_iter()
        .map(|member| (member, before.get(&member).copied().unwrap_or(now)))
        .collect()
}

impl MemoryDocument {
    fn summary(&self, id: DocumentId) -> DocumentSummary {
        DocumentSummary {
            id,
            created_at: self.created_at,
            updated_at: self.updated_at,
            deleted_at: self.deleted_at,
            deleted_by: self.deleted_by,
            properties: self.properties.clone(),
        }
    }

    /// The newest event the document holds.
    fn last_event_id(&self) -> i64 {
        self.events
            .last()
            .map_or(self.snapshot_event_id, |event| event.id)
    }

    fn loaded(&self, id: DocumentId, pages_by_id: bool) -> RepositoryResult<LoadedDocument> {
        let document = CrdtDocument::restore(&self.snapshot, &[])
            .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
        Ok(LoadedDocument::from_document(
            self.declared(document, id, pages_by_id)?,
            self.last_event_id(),
        ))
    }

    /// The document with every event after its snapshot applied.
    fn restored(&self, id: DocumentId, pages_by_id: bool) -> RepositoryResult<CrdtDocument> {
        let updates = self
            .events
            .iter()
            .filter(|event| event.id > self.snapshot_event_id)
            .map(|event| event.update.clone())
            .collect::<Vec<_>>();
        let document = CrdtDocument::restore(&self.snapshot, &updates)
            .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
        self.declared(document, id, pages_by_id)
    }

    /// `document`, declared the page `id` when `pages_by_id` and the row is
    /// a page's, as PostgreSQL's loads declare it (DR-0068 6a-3b).
    fn declared(
        &self,
        mut document: CrdtDocument,
        id: DocumentId,
        pages_by_id: bool,
    ) -> RepositoryResult<CrdtDocument> {
        document
            .declare_from_row(
                pages_by_id,
                &id.to_string(),
                self.properties.get("content_type").and_then(Value::as_str),
            )
            .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
        Ok(document)
    }
}

/// How many reads the document repository served, each counted as the one
/// query it is in PostgreSQL, for tests that bound what a request reads
/// (`NFR-WS-005`).
#[derive(Default)]
struct DocumentReads {
    /// `get_document_summary` and `get_document_summaries` calls.
    summaries: AtomicUsize,
    /// `load_document` and `load_documents` calls.
    document_loads: AtomicUsize,
}

pub struct InMemoryDocumentRepository {
    documents: Mutex<HashMap<DocumentId, MemoryDocument>>,
    next_event_id: Mutex<i64>,
    reads: DocumentReads,
    /// The automations whose scheduled run panics, as a bug would.
    panicking_runs: std::sync::Mutex<HashSet<String>>,
    /// Whether a load and a batch declare a page's document the page it
    /// is ([`PAGES_BY_ID`], DR-0068 6a-3b).
    pages_by_id: bool,
}

impl Default for InMemoryDocumentRepository {
    fn default() -> Self {
        Self {
            documents: Mutex::default(),
            next_event_id: Mutex::default(),
            reads: DocumentReads::default(),
            panicking_runs: std::sync::Mutex::default(),
            pages_by_id: PAGES_BY_ID,
        }
    }
}

impl InMemoryDocumentRepository {
    /// A repository that reads pages by id or not, whatever
    /// [`PAGES_BY_ID`] says, as `PostgresRepository::with_pages_by_id`.
    pub fn with_pages_by_id(pages_by_id: bool) -> Self {
        Self {
            pages_by_id,
            ..Self::default()
        }
    }

    /// How many summary reads were served, one per call.
    pub fn summary_reads(&self) -> usize {
        self.reads.summaries.load(Ordering::Relaxed)
    }

    /// How many document loads were served, one per call.
    pub fn document_loads(&self) -> usize {
        self.reads.document_loads.load(Ordering::Relaxed)
    }

    /// Makes every scheduled run of the automation `automation_id` panic, as
    /// a bug would, for tests that one run's panic is contained.
    pub fn panic_when_running(&self, automation_id: &str) {
        self.panicking_runs
            .lock()
            .unwrap()
            .insert(automation_id.to_string());
    }

    /// Replaces a document's stored state with bytes that do not decode, as
    /// corruption would: loading it fails, while its summary still reads.
    pub async fn corrupt_document(&self, id: DocumentId) {
        let mut documents = self.documents.lock().await;
        let document = documents.get_mut(&id).expect("the document exists");
        document.snapshot = vec![0xff, 0xff, 0xff, 0xff, 0xff];
        document.live = None;
    }

    fn is_workspace_page(document: &MemoryDocument) -> bool {
        document.deleted_at.is_none()
            && document
                .properties
                .get("content_type")
                .and_then(Value::as_str)
                == Some("page")
            && document
                .properties
                .get("folder")
                .and_then(Value::as_str)
                .is_some()
    }

    /// Stores `delta`, a change `crdt`, restored from `document`, made, as
    /// the document's next event, with what it did to the sections and the
    /// listing properties.
    async fn store_change(
        &self,
        document: &mut MemoryDocument,
        crdt: &CrdtDocument,
        actor_id: UserId,
        delta: Vec<u8>,
    ) -> RepositoryResult<UpdateOutcome> {
        let section_changes = crdt
            .take_section_changes()
            .into_iter()
            .map(|section| {
                Ok(DocumentSectionChange {
                    value: crdt
                        .get_section(&section)
                        .map_err(|error| RepositoryError::InvalidUpdate(error.to_string()))?,
                    section,
                })
            })
            .collect::<RepositoryResult<Vec<_>>>()?;
        if let Some(projected) = crdt
            .get_properties()
            .ok()
            .and_then(|properties| crate::crdt::crdt_properties(&Value::Object(properties)))
        {
            let mut next = serde_json::Map::new();
            if let Value::Object(current) = &document.properties {
                for key in crate::crdt::STRUCTURAL_PROPERTY_KEYS {
                    if let Some(value) = current.get(key) {
                        next.insert(key.to_string(), value.clone());
                    }
                }
            }
            next.extend(projected);
            document.properties = Value::Object(next);
        }
        let mut next_event_id = self.next_event_id.lock().await;
        *next_event_id += 1;
        let event = DocumentUpdate {
            id: *next_event_id,
            actor_id,
            created_at: Utc::now(),
            update: delta,
            section_changes,
        };
        // FR-COLLAB-031: who the document tags once the change is stored.
        document.mentions = mentions_since(crdt, &document.mentions, event.created_at);
        // FR-AUTO-021: what the document schedules once the change is
        // stored.
        document.automations =
            automations_since(crdt, &document.automations, actor_id, event.created_at);
        document.events.push(event.clone());
        document.author_id.get_or_insert(actor_id);
        document.updated_at = event.created_at;
        document.snapshot = crdt.encode_state();
        document.snapshot_event_id = event.id;
        document.live = None;
        Ok(UpdateOutcome::Stored(event))
    }
}

#[async_trait::async_trait]
impl DocumentRepository for InMemoryDocumentRepository {
    async fn create_document_with_id(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<DocumentSummary> {
        let now = Utc::now();
        if self.documents.lock().await.contains_key(&id) {
            return Err(RepositoryError::DocumentIdTaken(id));
        }
        self.documents.lock().await.insert(
            id,
            MemoryDocument {
                snapshot: CrdtDocument::new().encode_state(),
                snapshot_event_id: 0,
                events: Vec::new(),
                created_at: now,
                updated_at: now,
                deleted_at: None,
                deleted_by: None,
                properties: properties.clone(),
                author_id: None,
                live: None,
                clients: ClientOwners::new(),
                mentions: BTreeMap::new(),
                automations: BTreeMap::new(),
            },
        );
        Ok(DocumentSummary {
            id,
            created_at: now,
            updated_at: now,
            deleted_at: None,
            deleted_by: None,
            properties: properties.clone(),
        })
    }

    async fn clone_document_with_id(
        &self,
        source: DocumentId,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let (state, author, source_properties, source_automations) = {
            let documents = self.documents.lock().await;
            let Some(document) = documents.get(&source) else {
                return Ok(None);
            };
            (
                document.snapshot.clone(),
                document.author_id,
                document.properties.clone(),
                document.automations.clone(),
            )
        };
        let merged = clone_properties(&source_properties, properties);
        if self.documents.lock().await.contains_key(&id) {
            return Err(RepositoryError::DocumentIdTaken(id));
        }
        let now = Utc::now();
        let event = if let Some(author) = author {
            let mut next_event_id = self.next_event_id.lock().await;
            *next_event_id += 1;
            Some(DocumentUpdate {
                id: *next_event_id,
                actor_id: author,
                created_at: now,
                update: state.clone(),
                section_changes: Vec::new(),
            })
        } else {
            None
        };
        // FR-COLLAB-031: a copy tags whom its source tags.
        let copied = CrdtDocument::restore(&state, &[])
            .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
        let mentions = mentions_since(&copied, &BTreeMap::new(), now);
        // FR-AUTO-021: a copy schedules what its source schedules, each
        // still its author's, from now on.
        let automations = source_automations
            .into_iter()
            .map(|(automation_id, automation)| {
                (
                    automation_id,
                    MemoryAutomation::new(
                        automation.author_id,
                        automation.definition,
                        automation.every_minutes,
                        now,
                    ),
                )
            })
            .collect();
        self.documents.lock().await.insert(
            id,
            MemoryDocument {
                mentions,
                automations,
                snapshot: state,
                snapshot_event_id: event.as_ref().map_or(0, |event| event.id),
                events: event.into_iter().collect(),
                created_at: now,
                updated_at: now,
                deleted_at: None,
                deleted_by: None,
                properties: merged.clone(),
                author_id: author,
                live: None,
                clients: ClientOwners::new(),
            },
        );
        Ok(Some(DocumentSummary {
            id,
            created_at: now,
            updated_at: now,
            deleted_at: None,
            deleted_by: None,
            properties: merged,
        }))
    }

    async fn list_documents(
        &self,
        before: Option<DocumentId>,
        limit: i64,
        properties: &BTreeMap<String, String>,
        trashed: bool,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        let documents = self.documents.lock().await;
        let mut results = documents
            .iter()
            .filter(|(id, _)| before.is_none_or(|before| **id < before))
            .filter(|(_, document)| document.deleted_at.is_some() == trashed)
            .filter(|(_, document)| {
                properties.iter().all(|(key, value)| {
                    document.properties.get(key).and_then(Value::as_str) == Some(value.as_str())
                })
            })
            .map(|(id, document)| DocumentSummary {
                id: *id,
                created_at: document.created_at,
                updated_at: document.updated_at,
                deleted_at: document.deleted_at,
                deleted_by: document.deleted_by,
                properties: document.properties.clone(),
            })
            .collect::<Vec<_>>();
        results.sort_by_key(|left| std::cmp::Reverse(left.id));
        results.truncate(row_limit(limit));
        Ok(results)
    }

    async fn load_document(&self, id: DocumentId) -> RepositoryResult<Option<LoadedDocument>> {
        self.reads.document_loads.fetch_add(1, Ordering::Relaxed);
        let documents = self.documents.lock().await;
        documents
            .get(&id)
            .map(|document| document.loaded(id, self.pages_by_id))
            .transpose()
    }

    async fn load_documents(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        self.reads.document_loads.fetch_add(1, Ordering::Relaxed);
        let documents = self.documents.lock().await;
        Ok(ids
            .iter()
            .filter_map(|id| Some((*id, documents.get(id)?.loaded(*id, self.pages_by_id))))
            .collect())
    }

    async fn load_documents_since(
        &self,
        ids: &[DocumentId],
        known: &HashMap<DocumentId, Vec<u8>>,
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        let mut loaded = self.load_documents(ids).await?;
        for (id, bytes) in known {
            let Some(vector) = crate::crdt::decode_state_vector(bytes) else {
                continue;
            };
            if let Some(Ok(document)) = loaded.get(id)
                && let Some(rest) = document.document().encode_rest(&vector)
            {
                let since = LoadedDocument::since(rest, document.last_event_id);
                loaded.insert(*id, Ok(since));
            }
        }
        Ok(loaded)
    }

    async fn get_document_summary(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        self.reads.summaries.fetch_add(1, Ordering::Relaxed);
        let documents = self.documents.lock().await;
        Ok(documents.get(&id).map(|document| document.summary(id)))
    }

    async fn get_document_summaries(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        self.reads.summaries.fetch_add(1, Ordering::Relaxed);
        let documents = self.documents.lock().await;
        let ids: HashSet<DocumentId> = ids.iter().copied().collect();
        Ok(ids
            .into_iter()
            .filter_map(|id| documents.get(&id).map(|document| document.summary(id)))
            .collect())
    }

    async fn append_update(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        if document.deleted_at.is_some() {
            return Err(RepositoryError::DocumentTrashed);
        }
        let mut crdt = document.restored(id, self.pages_by_id)?;
        // A decoded update is not `Send`: it must not live across an await.
        let (claims, delta) = {
            let decoded =
                crate::crdt::decode_update(update).map_err(RepositoryError::from_update_error)?;
            let claims = claim_clients(
                &document.clients,
                decoded.clients(),
                Some(actor_id),
                crdt.held_clocks(),
            )?;
            let delta = crdt
                .apply_update_and_encode_delta(decoded)
                .map_err(RepositoryError::from_update_error)?;
            (claims, delta)
        };
        let Some(delta) = delta else {
            // The document already holds all of it: no event, no activity
            // (`FR-COLLAB-020`).
            return Ok(Some(UpdateOutcome::Unchanged {
                last_event_id: document.last_event_id(),
            }));
        };
        let outcome = self.store_change(document, &crdt, actor_id, delta).await?;
        document
            .clients
            .extend(claims.into_iter().map(|client| (client, Some(actor_id))));
        Ok(Some(outcome))
    }

    async fn apply_command(
        &self,
        id: DocumentId,
        actor_id: UserId,
        command: DocumentCommand,
    ) -> RepositoryResult<Option<UpdateOutcome>> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        if document.deleted_at.is_some() {
            return Err(RepositoryError::DocumentTrashed);
        }
        // The copy the last command was made on, so commands share one
        // client (`NFR-RELIABILITY-018`); only the edit's own update is
        // stored (`NFR-RELIABILITY-015`).
        let mut crdt = match document.live.take() {
            Some(crdt) => crdt,
            None => document.restored(id, self.pages_by_id)?,
        };
        let delta = match crdt.edit_and_encode_delta(|crdt| command.edit(crdt)) {
            (Ok(()), Some(delta)) => delta,
            (Ok(()), None) => {
                document.live = Some(crdt);
                return Ok(Some(UpdateOutcome::Unchanged {
                    last_event_id: document.last_event_id(),
                }));
            }
            (Err(error), None) => {
                document.live = Some(crdt);
                return Err(RepositoryError::InvalidCommand(error.to_string()));
            }
            // Changed before it failed: the copy is dropped.
            (Err(error), Some(_)) => {
                return Err(RepositoryError::InvalidCommand(error.to_string()));
            }
        };
        let outcome = self.store_change(document, &crdt, actor_id, delta).await?;
        // The copy's client is the server's.
        document.clients.entry(crdt.client_id()).or_insert(None);
        document.live = Some(crdt);
        Ok(Some(outcome))
    }

    async fn list_updates(
        &self,
        id: DocumentId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Option<Vec<DocumentUpdate>>> {
        let documents = self.documents.lock().await;
        let Some(document) = documents.get(&id) else {
            return Ok(None);
        };
        let events = document
            .events
            .iter()
            .rev()
            .filter(|event| before.is_none_or(|before| event.id < before))
            .take(row_limit(limit))
            .cloned()
            .map(|mut event| {
                event.section_changes.clear();
                event
            })
            .collect();
        Ok(Some(events))
    }

    async fn get_document_activity(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentActivity>> {
        let documents = self.documents.lock().await;
        let Some(document) = documents.get(&id) else {
            return Ok(None);
        };
        let last_editor = document.events.last();
        Ok(Some(DocumentActivity {
            author_id: document.author_id,
            author_at: document.author_id.map(|_| document.created_at),
            last_editor_id: last_editor.map(|event| event.actor_id),
            last_editor_at: last_editor.map(|event| event.created_at),
        }))
    }

    async fn list_user_activity(
        &self,
        actor_id: UserId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Vec<UserDocumentActivity>> {
        let documents = self.documents.lock().await;
        let mut results = documents
            .iter()
            .filter(|(_, document)| Self::is_workspace_page(document))
            .filter_map(|(id, document)| {
                let events = document
                    .events
                    .iter()
                    .filter(|event| event.actor_id == actor_id)
                    .collect::<Vec<_>>();
                let latest = events.iter().max_by_key(|event| event.id)?;
                if before.is_some_and(|before| latest.id >= before) {
                    return None;
                }
                Some(UserDocumentActivity {
                    document: DocumentSummary {
                        id: *id,
                        created_at: document.created_at,
                        updated_at: document.updated_at,
                        deleted_at: document.deleted_at,
                        deleted_by: document.deleted_by,
                        properties: document.properties.clone(),
                    },
                    last_activity_at: latest.created_at,
                    activity_count: i64::try_from(events.len()).unwrap_or(i64::MAX),
                    last_event_id: latest.id,
                })
            })
            .collect::<Vec<_>>();
        results.sort_by_key(|left| std::cmp::Reverse(left.last_event_id));
        results.truncate(row_limit(limit));
        Ok(results)
    }

    async fn list_documents_created_by(
        &self,
        actor_id: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        let documents = self.documents.lock().await;
        let mut results = documents
            .iter()
            .filter(|(_, document)| Self::is_workspace_page(document))
            .filter(|(_, document)| document.author_id == Some(actor_id))
            .filter(|(id, document)| {
                before.is_none_or(|(created_at, before_id)| {
                    (document.created_at, **id) < (created_at, before_id)
                })
            })
            .map(|(id, document)| DocumentSummary {
                id: *id,
                created_at: document.created_at,
                updated_at: document.updated_at,
                deleted_at: document.deleted_at,
                deleted_by: document.deleted_by,
                properties: document.properties.clone(),
            })
            .collect::<Vec<_>>();
        results.sort_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| right.id.cmp(&left.id))
        });
        results.truncate(row_limit(limit));
        Ok(results)
    }

    async fn list_documents_mentioning(
        &self,
        member: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentMention>> {
        let documents = self.documents.lock().await;
        let mut results = documents
            .iter()
            .filter(|(_, document)| document.deleted_at.is_none())
            .filter_map(|(id, document)| {
                let mentioned_at = *document.mentions.get(&member)?;
                before
                    .is_none_or(|before| (mentioned_at, *id) < before)
                    .then(|| DocumentMention {
                        document: document.summary(*id),
                        mentioned_at,
                    })
            })
            .collect::<Vec<_>>();
        results.sort_by(|left, right| {
            (right.mentioned_at, right.document.id).cmp(&(left.mentioned_at, left.document.id))
        });
        results.truncate(row_limit(limit));
        Ok(results)
    }

    async fn update_document_properties(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        let Value::Object(updates) = properties else {
            return Err(rejected("Document properties must be a JSON object"));
        };
        let mut merged = match &document.properties {
            Value::Object(current) => current.clone(),
            _ => serde_json::Map::new(),
        };
        for (key, value) in updates {
            merged.insert(key.clone(), value.clone());
        }
        document.properties = Value::Object(merged);
        document.updated_at = Utc::now();
        // DR-0068 6a-3b: the copy commands share was declared from the
        // content type before; the next command restores one declared from
        // the row as it is now.
        if updates.contains_key("content_type") {
            document.live = None;
        }
        Ok(Some(DocumentSummary {
            id,
            created_at: document.created_at,
            updated_at: document.updated_at,
            deleted_at: document.deleted_at,
            deleted_by: document.deleted_by,
            properties: document.properties.clone(),
        }))
    }

    async fn delete_document(&self, id: DocumentId, actor_id: UserId) -> RepositoryResult<bool> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get(&id) else {
            return Ok(false);
        };
        if document.deleted_at.is_some() {
            return Ok(false);
        }
        let now = Utc::now();
        // Trashing a page must also trash the row/checklist documents that
        // inherit its access, otherwise they stay writable while their parent
        // is in the trash. Descendants already in the trash keep their own
        // deletion time so a restore does not revive them.
        let descendants = descendant_ids(&documents, id);
        if let Some(document) = documents.get_mut(&id) {
            document.deleted_at = Some(now);
            document.deleted_by = Some(actor_id);
            document.updated_at = now;
        }
        for child_id in descendants {
            if let Some(child) = documents.get_mut(&child_id)
                && child.deleted_at.is_none()
            {
                child.deleted_at = Some(now);
                child.deleted_by = Some(actor_id);
                child.updated_at = now;
            }
        }
        Ok(true)
    }

    async fn restore_document(&self, id: DocumentId) -> RepositoryResult<Option<DocumentSummary>> {
        let mut documents = self.documents.lock().await;
        let Some(deleted_at) = documents.get(&id).and_then(|document| document.deleted_at) else {
            return Ok(None);
        };
        let now = Utc::now();
        let descendants = descendant_ids(&documents, id);
        for child_id in descendants {
            if let Some(child) = documents.get_mut(&child_id)
                && child.deleted_at == Some(deleted_at)
            {
                child.deleted_at = None;
                child.deleted_by = None;
                child.updated_at = now;
            }
        }
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        document.deleted_at = None;
        document.deleted_by = None;
        document.updated_at = now;
        Ok(Some(DocumentSummary {
            id,
            created_at: document.created_at,
            updated_at: document.updated_at,
            deleted_at: None,
            deleted_by: None,
            properties: document.properties.clone(),
        }))
    }

    async fn list_descendant_ids(&self, id: DocumentId) -> RepositoryResult<Vec<DocumentId>> {
        let documents = self.documents.lock().await;
        Ok(descendant_ids(&documents, id))
    }

    async fn compact_document_updates(
        &self,
        before: DateTime<Utc>,
        keep_per_document: i64,
    ) -> RepositoryResult<u64> {
        let mut documents = self.documents.lock().await;
        let keep = row_limit(keep_per_document);
        let mut removed = 0_u64;
        for document in documents.values_mut() {
            let snapshot_event_id = document.snapshot_event_id;
            let mut stale = document
                .events
                .iter()
                .filter(|event| event.created_at < before && event.id <= snapshot_event_id)
                .map(|event| event.id)
                .collect::<Vec<_>>();
            stale.sort_unstable();
            if stale.len() <= keep {
                continue;
            }
            let remove_count = stale.len() - keep;
            let stale = stale.into_iter().take(remove_count).collect::<HashSet<_>>();
            let before_count = document.events.len();
            document.events.retain(|event| !stale.contains(&event.id));
            removed += (before_count - document.events.len()) as u64;
        }
        Ok(removed)
    }

    async fn purge_trashed_before(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        let mut documents = self.documents.lock().await;
        let roots = documents
            .iter()
            .filter(|(_, document)| {
                document
                    .deleted_at
                    .is_some_and(|deleted_at| deleted_at < before)
            })
            .map(|(id, _)| *id)
            .collect::<Vec<_>>();
        // Descendants go with an expired document only while they are in the
        // trash themselves. A live child stays, with everything below it that
        // has not expired on its own.
        let mut purged = roots.iter().copied().collect::<HashSet<DocumentId>>();
        let mut queue = roots;
        while let Some(current) = queue.pop() {
            let current_id = current.to_string();
            for (child_id, child) in documents.iter() {
                if child.deleted_at.is_some()
                    && child.properties.get("parent").and_then(Value::as_str)
                        == Some(current_id.as_str())
                    && purged.insert(*child_id)
                {
                    queue.push(*child_id);
                }
            }
        }
        let before_count = documents.len();
        documents.retain(|id, _| !purged.contains(id));
        Ok((before_count - documents.len()) as u64)
    }

    async fn blob_paths(&self) -> RepositoryResult<HashSet<String>> {
        let documents = self.documents.lock().await;
        Ok(documents
            .values()
            .filter(|document| is_blob_document(document))
            .filter_map(|document| document.properties.get("path").and_then(Value::as_str))
            .map(ToString::to_string)
            .collect())
    }

    async fn add_blob_referrer(
        &self,
        blob: DocumentId,
        referrer: DocumentId,
        limit: usize,
    ) -> RepositoryResult<bool> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents
            .get_mut(&blob)
            .filter(|document| is_blob_document(document))
        else {
            return Ok(false);
        };
        let Some(properties) = document.properties.as_object_mut() else {
            return Ok(false);
        };
        let referrers = properties
            .entry("referrers")
            .or_insert_with(|| Value::Array(Vec::new()));
        let Some(referrers) = referrers.as_array_mut() else {
            return Ok(false);
        };
        let id = Value::String(referrer.to_string());
        if referrers.contains(&id) || referrers.len() >= limit {
            return Ok(false);
        }
        referrers.push(id);
        Ok(true)
    }

    async fn fill_pending_blob(&self, id: DocumentId, stored: &Value) -> RepositoryResult<bool> {
        let mut documents = self.documents.lock().await;
        let Some(document) = documents
            .get_mut(&id)
            .filter(|document| is_pending_blob(document))
        else {
            return Ok(false);
        };
        if let (Some(properties), Some(stored)) =
            (document.properties.as_object_mut(), stored.as_object())
        {
            for (key, value) in stored {
                properties.insert(key.clone(), value.clone());
            }
        }
        document.updated_at = Utc::now();
        Ok(true)
    }

    async fn purge_pending_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        let mut documents = self.documents.lock().await;
        let stale = documents
            .iter()
            .filter(|(_, document)| is_pending_blob(document) && document.created_at < before)
            .map(|(id, _)| *id)
            .collect::<Vec<_>>();
        for id in &stale {
            documents.remove(id);
        }
        Ok(stale.len() as u64)
    }

    async fn purge_unreferenced_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64> {
        let mut documents = self.documents.lock().await;
        let unreferenced = documents
            .iter()
            .filter(|(_, document)| is_blob_document(document) && document.created_at < before)
            .filter(|(_, document)| {
                !crate::auth::blob_referrers(&document.properties)
                    .iter()
                    .any(|referrer| documents.contains_key(referrer))
            })
            .map(|(id, _)| *id)
            .collect::<Vec<_>>();
        for id in &unreferenced {
            documents.remove(id);
        }
        // The blobs that stay forget referrers that are gone.
        let existing = documents.keys().copied().collect::<HashSet<_>>();
        for document in documents.values_mut() {
            if !is_blob_document(document) {
                continue;
            }
            let Some(referrers) = document
                .properties
                .get_mut("referrers")
                .and_then(Value::as_array_mut)
            else {
                continue;
            };
            referrers.retain(|referrer| {
                referrer
                    .as_str()
                    .and_then(|id| DocumentId::parse(id).ok())
                    .is_some_and(|id| existing.contains(&id))
            });
        }
        Ok(unreferenced.len() as u64)
    }

    async fn claim_due_automations(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<DueAutomation>> {
        let mut documents = self.documents.lock().await;
        let mut due: Vec<(DateTime<Utc>, DocumentId, String)> = documents
            .iter()
            .filter(|(_, document)| document.deleted_at.is_none())
            .flat_map(|(id, document)| {
                document
                    .automations
                    .iter()
                    .filter_map(|(automation_id, automation)| {
                        let due = automation.next_run_at.filter(|due| *due <= now)?;
                        Some((due, *id, automation_id.clone()))
                    })
            })
            .collect();
        due.sort();
        due.truncate(row_limit(limit));
        // Claimed under the lock: moved on before anyone else can claim it.
        Ok(due
            .into_iter()
            .filter_map(|(due_at, document_id, automation_id)| {
                let automation = documents
                    .get_mut(&document_id)?
                    .automations
                    .get_mut(&automation_id)?;
                // FR-AUTO-023, FR-AUTO-068: from the time it was due.
                let next = next_scheduled_run(
                    &automation.definition,
                    automation.anchor_at,
                    Some(due_at),
                    now,
                );
                automation.next_run_at = next.at;
                automation.schedule_error = next.error;
                Some(DueAutomation {
                    document_id,
                    name: automation
                        .definition
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .trim()
                        .to_string(),
                    author_id: automation.author_id,
                    automation_id,
                })
            })
            .collect())
    }

    async fn reschedule_unreadable_automations(&self, now: DateTime<Utc>) -> RepositoryResult<u64> {
        let mut documents = self.documents.lock().await;
        let mut rescheduled = 0;
        for automation in documents
            .values_mut()
            .flat_map(|document| document.automations.values_mut())
            .filter(|automation| automation.schedule_error.is_some())
        {
            // Still unreadable: as it was.
            if let Some(next) = reread_schedule(&automation.definition, automation.anchor_at, now) {
                if next.at.is_some() {
                    rescheduled += 1;
                }
                automation.next_run_at = next.at;
                automation.schedule_error = next.error;
            }
        }
        Ok(rescheduled)
    }

    async fn run_scheduled_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        actor_id: UserId,
        now: DateTime<Utc>,
        plugins: planrs_automation::Answers<'_>,
    ) -> RepositoryResult<Option<ScheduledRun>> {
        let panics = self.panicking_runs.lock().unwrap().contains(automation_id);
        assert!(!panics, "the run of '{automation_id}' panicked");
        let mut documents = self.documents.lock().await;
        let Some(document) = documents.get_mut(&id) else {
            return Ok(None);
        };
        if document.deleted_at.is_some() {
            return Err(RepositoryError::DocumentTrashed);
        }
        // Made like a command: on the copy commands share
        // (`NFR-RELIABILITY-018`), storing only what the run wrote.
        let mut crdt = match document.live.take() {
            Some(crdt) => crdt,
            None => document.restored(id, self.pages_by_id)?,
        };
        let (run, delta) = match crdt.edit_and_encode_delta(|crdt| {
            crdt.run_scheduled_automation_with(automation_id, now.timestamp_millis(), plugins)
        }) {
            (Ok(run), Some(delta)) => (run, delta),
            (Ok(run), None) => {
                document.live = Some(crdt);
                return Ok(Some(ScheduledRun {
                    outcome: UpdateOutcome::Unchanged {
                        last_event_id: document.last_event_id(),
                    },
                    run,
                }));
            }
            (Err(error), None) => {
                document.live = Some(crdt);
                return Err(RepositoryError::InvalidCommand(error.to_string()));
            }
            (Err(error), Some(_)) => {
                return Err(RepositoryError::InvalidCommand(error.to_string()));
            }
        };
        let outcome = self.store_change(document, &crdt, actor_id, delta).await?;
        document.clients.entry(crdt.client_id()).or_insert(None);
        document.live = Some(crdt);
        Ok(Some(ScheduledRun { outcome, run }))
    }

    async fn record_automation_run(
        &self,
        id: DocumentId,
        automation_id: &str,
        at: DateTime<Utc>,
        result: &Value,
    ) -> RepositoryResult<()> {
        let mut documents = self.documents.lock().await;
        if let Some(automation) = documents
            .get_mut(&id)
            .and_then(|document| document.automations.get_mut(automation_id))
        {
            automation.last_run_at = Some(at);
            automation.last_result = Some(result.clone());
        }
        Ok(())
    }

    async fn list_document_automations(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Vec<AutomationSchedule>> {
        let documents = self.documents.lock().await;
        Ok(documents
            .get(&id)
            .into_iter()
            .flat_map(|document| &document.automations)
            .map(|(automation_id, automation)| AutomationSchedule {
                automation: automation_id.clone(),
                every_minutes: automation.every_minutes,
                next_run_at: automation.next_run_at,
                schedule_error: automation.schedule_error.clone(),
                anchor_at: automation.anchor_at,
                last_run_at: automation.last_run_at,
                last_result: automation.last_result.clone(),
            })
            .collect())
    }
}

fn is_pending_blob(document: &MemoryDocument) -> bool {
    is_blob_document(document)
        && document.properties.get("state").and_then(Value::as_str)
            == Some(crate::auth::BLOB_PENDING)
}

fn is_blob_document(document: &MemoryDocument) -> bool {
    document
        .properties
        .get("content_type")
        .and_then(Value::as_str)
        == Some(crate::auth::BLOB_CONTENT_TYPE)
}

/// Applies a document batch to the two in-memory repositories as one unit.
/// Everything that can fail is resolved before the first write, and the writes
/// happen under both repositories' locks.
pub struct InMemoryDocumentBatchWriter {
    documents: std::sync::Arc<InMemoryDocumentRepository>,
    access: std::sync::Arc<InMemoryAccessRepository>,
}

impl InMemoryDocumentBatchWriter {
    pub fn new(
        documents: std::sync::Arc<InMemoryDocumentRepository>,
        access: std::sync::Arc<InMemoryAccessRepository>,
    ) -> Self {
        Self { documents, access }
    }
}

#[async_trait::async_trait]
impl DocumentBatchWriter for InMemoryDocumentBatchWriter {
    async fn apply_document_batch(
        &self,
        actor_id: UserId,
        entries: &[DocumentBatchEntry],
    ) -> Result<Vec<DocumentSummary>, DocumentBatchError> {
        let mut documents = self.documents.documents.lock().await;
        let mut planned: Vec<PlannedDocument> = Vec::with_capacity(entries.len());
        let mut positions = HashMap::new();
        for (index, entry) in entries.iter().enumerate() {
            if documents.contains_key(&entry.id) || positions.contains_key(&entry.id) {
                return Err(DocumentBatchError::IdTaken(entry.id));
            }
            let plan = match entry.source {
                None => {
                    plan_batch_document(index, entry, actor_id, None, self.documents.pages_by_id)?
                }
                Some(source) => {
                    if let Some(position) = positions.get(&source) {
                        let earlier: &PlannedDocument = &planned[*position];
                        plan_batch_document(
                            index,
                            entry,
                            actor_id,
                            Some(earlier.as_source()),
                            self.documents.pages_by_id,
                        )?
                    } else if let Some(stored) = documents.get(&source) {
                        plan_batch_document(
                            index,
                            entry,
                            actor_id,
                            Some(DocumentBatchSource {
                                state: &stored.snapshot,
                                properties: &stored.properties,
                                first_author: stored.author_id,
                            }),
                            self.documents.pages_by_id,
                        )?
                    } else {
                        return Err(DocumentBatchError::SourceMissing(source));
                    }
                }
            };
            positions.insert(entry.id, index);
            planned.push(plan);
        }

        // Nothing below can fail, so the batch is stored whole.
        let mut next_event_id = self.documents.next_event_id.lock().await;
        let mut relations = self.access.relations.lock().await;
        let created_at = Utc::now();
        let mut summaries = Vec::with_capacity(entries.len());
        for (entry, plan) in entries.iter().zip(planned) {
            // The entry's own update is a later edit, as it would be over the
            // WebSocket; a clone's synthetic event is part of its creation.
            let updated_at = if plan.updated { Utc::now() } else { created_at };
            let own_update = plan.events.len().saturating_sub(1);
            let events = plan
                .events
                .into_iter()
                .enumerate()
                .map(|(position, (actor_id, update))| {
                    *next_event_id += 1;
                    DocumentUpdate {
                        id: *next_event_id,
                        actor_id,
                        created_at: if plan.updated && position == own_update {
                            updated_at
                        } else {
                            created_at
                        },
                        update,
                        section_changes: Vec::new(),
                    }
                })
                .collect::<Vec<_>>();
            documents.insert(
                entry.id,
                MemoryDocument {
                    snapshot: plan.state,
                    snapshot_event_id: events.last().map_or(0, |event| event.id),
                    events,
                    created_at,
                    updated_at,
                    deleted_at: None,
                    deleted_by: None,
                    properties: plan.properties.clone(),
                    author_id: plan.author_id,
                    live: None,
                    clients: plan.clients,
                    mentions: plan
                        .mentions
                        .iter()
                        .map(|member| (*member, updated_at))
                        .collect(),
                    automations: plan
                        .automations
                        .into_iter()
                        .map(|scheduled| {
                            (
                                scheduled.id,
                                MemoryAutomation::new(
                                    actor_id,
                                    scheduled.definition,
                                    scheduled.every_minutes,
                                    updated_at,
                                ),
                            )
                        })
                        .collect(),
                },
            );
            for (subject_id, relation) in &entry.relations {
                relations.insert(
                    (
                        subject_id.to_string(),
                        "document".to_string(),
                        entry.id.to_string(),
                    ),
                    relation.clone(),
                );
            }
            summaries.push(DocumentSummary {
                id: entry.id,
                created_at,
                updated_at,
                deleted_at: None,
                deleted_by: None,
                properties: plan.properties,
            });
        }
        Ok(summaries)
    }
}

/// Every document whose parent chain reaches `id`, breadth-first so cycles and
/// self-parenting cannot loop forever.
fn descendant_ids(
    documents: &HashMap<DocumentId, MemoryDocument>,
    id: DocumentId,
) -> Vec<DocumentId> {
    let mut found = Vec::new();
    let mut visited = HashSet::new();
    visited.insert(id);
    let mut queue = vec![id];
    while let Some(current) = queue.pop() {
        let current_id = current.to_string();
        for (child_id, child) in documents {
            if visited.contains(child_id)
                || child.properties.get("parent").and_then(Value::as_str)
                    != Some(current_id.as_str())
            {
                continue;
            }
            visited.insert(*child_id);
            found.push(*child_id);
            queue.push(*child_id);
        }
    }
    found
}

#[cfg(test)]
mod tests {
    //! Document storage requirements.
    //!
    //! - Every CRDT update is appended to the update log. A full state snapshot
    //!   is materialized periodically (every 32 updates in PostgreSQL), so the
    //!   hot path is a small insert plus a projected-properties update rather
    //!   than an `O(document size)` rewrite. Loading replays the bounded tail;
    //!   the server keeps a small in-process cache of decoded documents.
    //! - Update rows older than 30 days are compacted hourly, keeping the
    //!   newest 100 events per document for history and diagnostics.
    //! - Yrs garbage-collects deleted CRDT blocks on transaction commit, so
    //!   stored snapshots are already compacted; compaction only bounds the
    //!   persisted update log.
    //! - Login sessions are hashed and expire after 30 days. An expired
    //!   session resolves to nobody and is deleted by the hourly maintenance.
    //! - Non-structural document properties are projected into the JSONB
    //!   `properties` column for listings, filtering, and references.
    //! - Trashed documents are hidden from ordinary reads, restorable, and
    //!   permanently purged 30 days after `deleted_at`, including their
    //!   trashed descendants and access relations. A descendant that is not
    //!   in the trash is never purged.
    //! - A document's author is whoever wrote its first update and does not
    //!   change when the update log is compacted.

    use super::*;
    use crate::crdt::{CrdtError, SectionType, SetSection};
    use serde_json::json;

    /// One member for a test's writes: a CRDT client is one member's
    /// (`FR-COLLAB-024`).
    fn actor_id() -> UserId {
        UserId::from(uuid::Uuid::from_u128(0x0a))
    }

    // FR-PROP-094 (DR-0068 6a-3b): with pages read by id, the in-memory
    // repository declares a page as PostgreSQL's loads do: its listing is
    // the projection, and a rename moves the listing key.
    #[tokio::test]
    async fn a_page_read_by_id_lists_the_projection_as_postgres_does() {
        let repository = InMemoryDocumentRepository::with_pages_by_id(true);
        let page = repository
            .create_document(&json!({"content_type": "page"}))
            .await
            .unwrap()
            .id;
        let mut client = CrdtDocument::new();
        client.declare_page(&page.to_string()).unwrap();
        let status = client
            .create_property(&page.to_string(), "Status", &json!("Open"), 1)
            .unwrap();
        repository
            .append_update(page, actor_id(), &client.encode_state())
            .await
            .unwrap();
        let listed = |summary: Option<DocumentSummary>| summary.unwrap().properties;
        assert_eq!(
            listed(repository.get_document_summary(page).await.unwrap()),
            json!({"content_type": "page", "Status": "Open"})
        );
        let before = client.state_vector();
        client.rename_property(&status, "State").unwrap();
        repository
            .append_update(page, actor_id(), &client.encode_state_since(&before))
            .await
            .unwrap();
        assert_eq!(
            listed(repository.get_document_summary(page).await.unwrap()),
            json!({"content_type": "page", "State": "Open"})
        );
        let loaded = repository.load_document(page).await.unwrap().unwrap();
        assert_eq!(
            loaded.document().get_properties().unwrap()["State"],
            json!("Open")
        );
    }

    #[tokio::test]
    async fn latest_state_snapshot_advances_with_each_update() {
        let repository = InMemoryDocumentRepository::default();
        let summary = repository
            .create_document(&json!({"content_type": "page"}))
            .await
            .unwrap();
        let mut client = CrdtDocument::new();
        client
            .define_shape(
                "note".into(),
                [("title".into(), SectionType::String)].into(),
            )
            .unwrap();
        client
            .set_section(&SetSection {
                section: "title".into(),
                value: json!("latest"),
            })
            .unwrap();

        let event = repository
            .append_update(summary.id, actor_id(), &client.encode_state())
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        let loaded = repository.load_document(summary.id).await.unwrap().unwrap();

        assert_eq!(loaded.last_event_id, event.id);
        assert_eq!(
            loaded.document().get_section("title").unwrap(),
            Some(json!("latest"))
        );
        assert_eq!(
            repository.documents.lock().await[&summary.id].snapshot_event_id,
            event.id
        );
    }

    #[tokio::test]
    async fn crdt_properties_are_projected_to_the_summary() {
        // Properties by name: a page read by id is the test above.
        let repository = InMemoryDocumentRepository::with_pages_by_id(false);
        let summary = repository
            .create_document(&json!({
                "content_type": "page",
                "folder": "0190a000-0000-7000-8000-000000000001"
            }))
            .await
            .unwrap();
        let mut client = CrdtDocument::new();
        client.define_shape("page".into(), BTreeMap::new()).unwrap();
        client.set_property("status", &json!("Draft")).unwrap();
        let intro_id = planrs_api::PageSectionId::new().to_string();
        let checklist_id = planrs_api::PageSectionId::new().to_string();
        client
            .set_page_blocks(&json!([
                {"id": intro_id, "type": "intro"},
                {"id": checklist_id, "type": "checklist"}
            ]))
            .unwrap();
        assert!(matches!(
            client.set_property("folder", &json!("somewhere-else")),
            Err(CrdtError::StructuralProperty(_))
        ));

        repository
            .append_update(summary.id, actor_id(), &client.encode_state())
            .await
            .unwrap()
            .unwrap();
        let updated = repository
            .get_document_summary(summary.id)
            .await
            .unwrap()
            .unwrap();

        assert_eq!(updated.properties["status"], json!("Draft"));
        assert_eq!(
            updated.properties["folder"],
            json!("0190a000-0000-7000-8000-000000000001")
        );
        assert!(updated.properties.get("blocks").is_none());

        let loaded = repository.load_document(summary.id).await.unwrap().unwrap();
        let snapshot = loaded.document().snapshot().unwrap();
        assert_eq!(
            snapshot.blocks,
            vec![
                json!({"id": intro_id, "type": "intro"}),
                json!({"id": checklist_id, "type": "checklist"})
            ]
        );

        client.remove_property("status").unwrap();
        repository
            .append_update(summary.id, actor_id(), &client.encode_state())
            .await
            .unwrap()
            .unwrap();
        let updated = repository
            .get_document_summary(summary.id)
            .await
            .unwrap()
            .unwrap();
        assert!(updated.properties.get("status").is_none());
        assert_eq!(
            updated.properties["folder"],
            json!("0190a000-0000-7000-8000-000000000001")
        );
    }

    // Requirement: property filtering matches string document properties, so
    // the frontend can list only pages without opening each document.
    #[tokio::test]
    async fn documents_are_filtered_by_string_properties() {
        let repository = InMemoryDocumentRepository::default();
        let page = repository
            .create_document(&json!({"content_type": "page", "title": "Home"}))
            .await
            .unwrap();
        let task = repository
            .create_document(&json!({"content_type": "task", "title": "Build"}))
            .await
            .unwrap();

        let pages = repository
            .list_documents(
                None,
                10,
                &BTreeMap::from([("content_type".into(), "page".into())]),
                false,
            )
            .await
            .unwrap();
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0].id, page.id);
        assert_eq!(pages[0].properties["title"], json!("Home"));

        let all = repository
            .list_documents(None, 10, &BTreeMap::new(), false)
            .await
            .unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().any(|document| document.id == task.id));
    }

    // Requirement: trashed documents disappear from ordinary lists and reject
    // new updates, but remain visible in the trash until purged. A background
    // task permanently deletes them 30 days after `deleted_at`, including
    // descendant documents and every access relation attached to them.
    #[tokio::test]
    async fn trashed_documents_are_hidden_restorable_and_purgeable() {
        let repository = InMemoryDocumentRepository::default();
        let document = repository
            .create_document(&json!({"content_type": "page"}))
            .await
            .unwrap();

        assert!(
            repository
                .delete_document(document.id, actor_id())
                .await
                .unwrap()
        );
        assert!(
            !repository
                .delete_document(document.id, actor_id())
                .await
                .unwrap()
        );

        let active = repository
            .list_documents(None, 10, &BTreeMap::new(), false)
            .await
            .unwrap();
        assert!(active.is_empty());
        let trash = repository
            .list_documents(None, 10, &BTreeMap::new(), true)
            .await
            .unwrap();
        assert_eq!(trash.len(), 1);
        assert_eq!(trash[0].id, document.id);
        assert!(trash[0].deleted_at.is_some());
        let error = repository
            .append_update(document.id, actor_id(), &[])
            .await
            .unwrap_err();
        assert!(matches!(error, RepositoryError::DocumentTrashed));

        let restored = repository
            .restore_document(document.id)
            .await
            .unwrap()
            .unwrap();
        assert!(restored.deleted_at.is_none());
        assert!(
            repository
                .list_documents(None, 10, &BTreeMap::new(), false)
                .await
                .unwrap()
                .iter()
                .any(|item| item.id == document.id)
        );

        repository
            .delete_document(document.id, actor_id())
            .await
            .unwrap();
        let purged = repository
            .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(purged, 1);
        assert!(
            repository
                .list_documents(None, 10, &BTreeMap::new(), true)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn deleting_a_page_trashes_and_restores_its_descendants() {
        let repository = InMemoryDocumentRepository::default();
        let parent = repository
            .create_document(&json!({"content_type": "page"}))
            .await
            .unwrap();
        let child = repository
            .create_document(&json!({
                "content_type": "page",
                "parent": parent.id.to_string()
            }))
            .await
            .unwrap();
        let grandchild = repository
            .create_document(&json!({
                "content_type": "page",
                "parent": child.id.to_string()
            }))
            .await
            .unwrap();
        let separately_trashed = repository
            .create_document(&json!({
                "content_type": "page",
                "parent": parent.id.to_string()
            }))
            .await
            .unwrap();
        repository
            .delete_document(separately_trashed.id, actor_id())
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;

        let descendants = repository.list_descendant_ids(parent.id).await.unwrap();
        assert_eq!(descendants.len(), 3);
        assert!(descendants.contains(&child.id));
        assert!(descendants.contains(&grandchild.id));
        assert!(descendants.contains(&separately_trashed.id));

        assert!(
            repository
                .delete_document(parent.id, actor_id())
                .await
                .unwrap()
        );
        for id in [parent.id, child.id, grandchild.id] {
            let summary = repository.get_document_summary(id).await.unwrap().unwrap();
            assert!(
                summary.deleted_at.is_some(),
                "document {id} was not trashed"
            );
        }
        let parent_deleted_at = repository
            .get_document_summary(parent.id)
            .await
            .unwrap()
            .unwrap()
            .deleted_at;
        assert_eq!(
            repository
                .get_document_summary(child.id)
                .await
                .unwrap()
                .unwrap()
                .deleted_at,
            parent_deleted_at
        );

        repository
            .restore_document(parent.id)
            .await
            .unwrap()
            .unwrap();
        for id in [parent.id, child.id, grandchild.id] {
            let summary = repository.get_document_summary(id).await.unwrap().unwrap();
            assert!(summary.deleted_at.is_none(), "document {id} stayed trashed");
        }
        // A descendant that was trashed separately keeps its own trash entry.
        assert!(
            repository
                .get_document_summary(separately_trashed.id)
                .await
                .unwrap()
                .unwrap()
                .deleted_at
                .is_some()
        );
    }

    #[tokio::test]
    async fn purging_a_page_removes_its_descendants() {
        let repository = InMemoryDocumentRepository::default();
        let parent = repository
            .create_document(&json!({"content_type": "page"}))
            .await
            .unwrap();
        let child = repository
            .create_document(&json!({
                "content_type": "page",
                "parent": parent.id.to_string()
            }))
            .await
            .unwrap();
        let grandchild = repository
            .create_document(&json!({
                "content_type": "page",
                "parent": child.id.to_string()
            }))
            .await
            .unwrap();
        let survivor = repository
            .create_document(&json!({"content_type": "page"}))
            .await
            .unwrap();

        repository
            .delete_document(parent.id, actor_id())
            .await
            .unwrap();
        let purged = repository
            .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(purged, 3);

        for id in [parent.id, child.id, grandchild.id] {
            assert!(
                repository.get_document_summary(id).await.unwrap().is_none(),
                "document {id} survived the purge"
            );
        }
        assert!(
            repository
                .get_document_summary(survivor.id)
                .await
                .unwrap()
                .is_some()
        );
    }

    // Same contract as `purge_keeps_live_descendants_of_a_trashed_document`
    // in `tests/postgres_repository.rs`.
    #[tokio::test]
    async fn purging_keeps_live_descendants_of_a_trashed_page() {
        let repository = InMemoryDocumentRepository::default();
        let create = async |parent: Option<DocumentId>| {
            let mut properties = json!({"content_type": "page"});
            if let Some(parent) = parent {
                properties["parent"] = json!(parent.to_string());
            }
            repository.create_document(&properties).await.unwrap().id
        };
        let parent = create(None).await;
        let trashed_child = create(Some(parent)).await;
        let trashed_grandchild = create(Some(trashed_child)).await;
        let restored_child = create(Some(parent)).await;
        let restored_grandchild = create(Some(restored_child)).await;

        repository
            .delete_document(parent, actor_id())
            .await
            .unwrap();
        repository
            .restore_document(restored_child)
            .await
            .unwrap()
            .unwrap();
        let moved_in = create(Some(parent)).await;

        let purged = repository
            .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(purged, 3);
        for id in [parent, trashed_child, trashed_grandchild] {
            assert!(repository.get_document_summary(id).await.unwrap().is_none());
        }
        for id in [restored_child, restored_grandchild, moved_in] {
            let summary = repository.get_document_summary(id).await.unwrap().unwrap();
            assert!(
                summary.deleted_at.is_none(),
                "live document {id} was purged"
            );
        }
    }

    // Same contract as `compaction_does_not_change_the_author` and
    // `activity_of_a_missing_or_unwritten_document` in
    // `tests/postgres_repository.rs` (DR-0016).
    #[tokio::test]
    async fn compaction_does_not_change_the_author() {
        let repository = InMemoryDocumentRepository::default();
        let first = actor_id();
        let second = UserId::new();
        assert!(
            repository
                .get_document_activity(DocumentId::new())
                .await
                .unwrap()
                .is_none()
        );
        let document = repository
            .create_document(&json!({"content_type": "page", "folder": "projects"}))
            .await
            .unwrap();
        let unwritten = repository
            .get_document_activity(document.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(unwritten.author_id, None);
        assert_eq!(unwritten.author_at, None);
        assert_eq!(unwritten.last_editor_id, None);

        // Each member writes under a CRDT client of their own.
        let mut clients = [CrdtDocument::new(), CrdtDocument::new()];
        for client in &mut clients {
            client.enable_update_recording();
        }
        for index in 0..6 {
            let (client, actor) = if index == 0 {
                (&mut clients[0], first)
            } else {
                (&mut clients[1], second)
            };
            client
                .set_property(&format!("p{index}"), &json!(index))
                .unwrap();
            let update = client.take_recorded_update().unwrap();
            repository
                .append_update(document.id, actor, &update)
                .await
                .unwrap();
        }
        let removed = repository
            .compact_document_updates(Utc::now() + chrono::Duration::days(1), 2)
            .await
            .unwrap();
        assert_eq!(removed, 4);

        let activity = repository
            .get_document_activity(document.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(activity.author_id, Some(first));
        assert_eq!(activity.author_at, Some(document.created_at));
        assert_eq!(activity.last_editor_id, Some(second));
        let created = repository
            .list_documents_created_by(first, None, 10)
            .await
            .unwrap();
        assert_eq!(created.len(), 1);
        assert_eq!(created[0].id, document.id);

        let clone = repository
            .clone_document(document.id, &json!({}))
            .await
            .unwrap()
            .unwrap();
        let clone_activity = repository
            .get_document_activity(clone.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(clone_activity.author_id, Some(first));
        assert_eq!(clone_activity.last_editor_id, Some(first));
    }

    // FR-COLLAB-020: an update the document already holds is answered with
    // the newest event and recorded nowhere: no event, no activity, and the
    // last editor stays who they were.
    #[tokio::test]
    async fn a_replayed_update_records_no_event_activity_or_editor() {
        let repository = InMemoryDocumentRepository::default();
        let editor = actor_id();
        let other = UserId::new();
        let document = repository
            .create_document(&json!({"content_type": "page", "folder": "projects"}))
            .await
            .unwrap();
        let mut client = CrdtDocument::new();
        client.set_property("title", &json!("Once")).unwrap();
        let update = client.encode_state();
        let stored = repository
            .append_update(document.id, editor, &update)
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        let before = repository
            .get_document_activity(document.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(before.last_editor_id, Some(editor));

        // FR-COLLAB-024: another member cannot write under the editor's
        // CRDT client; what the document already holds adds nothing under
        // it, so that is answered like any replay.
        client.set_property("title", &json!("Twice")).unwrap();
        assert!(matches!(
            repository
                .append_update(document.id, other, &client.encode_state())
                .await,
            Err(RepositoryError::ForeignClient)
        ));
        assert!(matches!(
            repository
                .append_update(document.id, other, &update)
                .await
                .unwrap()
                .unwrap(),
            UpdateOutcome::Unchanged { .. }
        ));
        let replayed = repository
            .append_update(document.id, editor, &update)
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(replayed, UpdateOutcome::Unchanged { last_event_id } if last_event_id == stored.id),
            "{replayed:?}"
        );
        assert_eq!(replayed.event_id(), stored.id);

        let events = repository
            .list_updates(document.id, None, 10)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(events.len(), 1, "nothing was appended");
        assert_eq!(events[0].id, stored.id);
        let after = repository
            .get_document_activity(document.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after.author_id, Some(editor));
        assert_eq!(after.last_editor_id, Some(editor));
        assert_eq!(after.last_editor_at, before.last_editor_at);
        let activity = repository
            .list_user_activity(editor, None, 10)
            .await
            .unwrap();
        assert_eq!(activity.len(), 1);
        assert_eq!(activity[0].activity_count, 1);
        assert!(
            repository
                .list_user_activity(other, None, 10)
                .await
                .unwrap()
                .is_empty()
        );
        let loaded = repository
            .load_document(document.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded.last_event_id, stored.id);
    }

    // NFR-RELIABILITY-015, NFR-RELIABILITY-018: a command stores an update
    // that holds only its own edit, not the document it was made on; the
    // next command is made by the same CRDT client; a command refused
    // before it changes anything stores nothing.
    #[tokio::test]
    async fn a_command_stores_only_its_edit_and_a_refused_one_nothing() {
        let repository = InMemoryDocumentRepository::default();
        let document = repository
            .create_document(&json!({"content_type": "page"}))
            .await
            .unwrap();
        let mut client = CrdtDocument::new();
        client
            .define_shape(
                "note".into(),
                [
                    ("title".into(), SectionType::String),
                    ("done".into(), SectionType::Boolean),
                ]
                .into(),
            )
            .unwrap();
        for round in 0..20 {
            client
                .set_property("status", &json!(format!("draft {round}")))
                .unwrap();
        }
        client
            .set_property("notes", &json!("a long note ".repeat(40)))
            .unwrap();
        repository
            .append_update(document.id, actor_id(), &client.encode_state())
            .await
            .unwrap()
            .unwrap();
        let state = repository
            .load_document(document.id)
            .await
            .unwrap()
            .unwrap()
            .state()
            .len();

        let set = |section: &str, value| {
            DocumentCommand::SetSection(SetSection {
                section: section.into(),
                value,
            })
        };
        let stored = repository
            .apply_command(document.id, actor_id(), set("title", json!("Only")))
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        let inserted = |update: &[u8]| {
            crate::crdt::decode_update(update)
                .unwrap()
                .insertions(true)
                .iter()
                .flat_map(|(client, ranges)| {
                    ranges
                        .iter()
                        .map(|range| (client.get(), range.end - range.start))
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>()
        };
        let items = inserted(&stored.update);
        assert_eq!(items.len(), 1, "one new map entry: {items:?}");
        assert_eq!(items[0].1, 1, "one new map entry: {items:?}");
        assert!(
            stored.update.len() < 100 && stored.update.len() * 4 < state,
            "an update of {} bytes next to a state of {state}",
            stored.update.len()
        );
        // The stored update alone brings the client's copy to the edit.
        client.apply_update(&stored.update).unwrap();
        assert_eq!(client.get_section("title").unwrap(), Some(json!("Only")));
        // The next command is made by the same CRDT client.
        let stored = repository
            .apply_command(document.id, actor_id(), set("title", json!("Again")))
            .await
            .unwrap()
            .unwrap()
            .stored()
            .expect("stored");
        assert_eq!(inserted(&stored.update)[0].0, items[0].0, "one client");

        let error = repository
            .apply_command(document.id, actor_id(), set("done", json!("yes")))
            .await
            .unwrap_err();
        assert!(
            matches!(error, RepositoryError::InvalidCommand(_)),
            "{error:?}"
        );
        let events = repository
            .list_updates(document.id, None, 10)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(events.len(), 3, "the refused command stored nothing");
        assert_eq!(events[0].id, stored.id);
        let loaded = repository
            .load_document(document.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded.last_event_id, stored.id);
        assert_eq!(loaded.document().get_section("done").unwrap(), None);
    }

    // Same contract as `sessions_resolve_expire_and_are_revoked` in
    // `tests/postgres_repository.rs`.
    #[tokio::test]
    async fn sessions_resolve_expire_and_are_revoked() {
        let users = std::sync::Arc::new(InMemoryUserRepository::new());
        let repository = InMemorySessionRepository::with_users(users.clone());
        let member = |username: &str| User {
            id: UserId::new(),
            username: username.to_string(),
            password_hash: "not-a-real-hash".to_string(),
            role: "member".to_string(),
            profile: UserProfile::default(),
        };
        let alice = member("alice");
        let bob = member("bob");
        users.create_user(&alice).await.unwrap();
        users.create_user(&bob).await.unwrap();
        for (token, user) in [
            ("alice-1", &alice),
            ("alice-2", &alice),
            ("alice-old", &alice),
            ("bob-1", &bob),
            ("bob-old", &bob),
        ] {
            repository
                .create_session(token, user.id, &user.password_hash)
                .await
                .unwrap();
        }
        assert!(
            repository
                .create_session("alice-1", bob.id, &bob.password_hash)
                .await
                .is_err()
        );
        let expired = Utc::now() - chrono::Duration::seconds(1);
        assert!(repository.set_session_expiry("alice-old", expired).await);
        assert!(repository.set_session_expiry("bob-old", expired).await);

        let user = repository
            .get_session_user("alice-1")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(user.id, alice.id);
        assert_eq!(user.username, "alice");
        for token in ["nobody", "alice-old"] {
            assert!(repository.get_session_user(token).await.unwrap().is_none());
        }

        assert!(repository.delete_session("alice-1").await.unwrap());
        assert!(!repository.delete_session("alice-1").await.unwrap());
        assert!(
            repository
                .get_session_user("alice-1")
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            repository
                .get_session_user("alice-2")
                .await
                .unwrap()
                .is_some()
        );

        assert_eq!(repository.purge_expired_sessions().await.unwrap(), 2);
        assert_eq!(repository.purge_expired_sessions().await.unwrap(), 0);

        assert!(users.soft_delete_user(bob.id, alice.id).await.unwrap());
        assert!(
            repository
                .get_session_user("bob-1")
                .await
                .unwrap()
                .is_none()
        );
        assert!(repository.sessions.lock().await.contains_key("bob-1"));
        assert_eq!(repository.delete_user_sessions(bob.id).await.unwrap(), 1);
        assert_eq!(repository.sessions.lock().await.len(), 1);

        // Without a user table the fake cannot answer, and says so.
        let alone = InMemorySessionRepository::default();
        alone
            .create_session("token", alice.id, &alice.password_hash)
            .await
            .unwrap();
        assert!(alone.get_session_user("token").await.is_err());
        assert!(
            alone
                .change_password(alice.id, "another-hash", None)
                .await
                .is_err()
        );
    }

    /// The token hashes of the stored sessions, valid or not.
    async fn stored_sessions(repository: &InMemorySessionRepository) -> Vec<String> {
        let mut tokens = repository
            .sessions
            .lock()
            .await
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        tokens.sort();
        tokens
    }

    // Same contract as `a_new_password_hash_ends_the_sessions_made_before_it`
    // and `a_password_change_keeps_only_the_session_that_made_it` in
    // `tests/postgres_repository.rs`.
    #[tokio::test]
    async fn sessions_are_bound_to_the_password_hash_they_were_made_with() {
        let users = std::sync::Arc::new(InMemoryUserRepository::new());
        let repository = InMemorySessionRepository::with_users(users.clone());
        let session_user = async |token: &str| {
            repository
                .get_session_user(token)
                .await
                .unwrap()
                .map(|user| user.id)
        };
        let mut alice = User::new("alice".to_string(), "first-hash".to_string());
        let bob = User::new("bob".to_string(), "bob-hash".to_string());
        users.create_user(&alice).await.unwrap();
        users.create_user(&bob).await.unwrap();
        for (token, user_id, hash) in [
            ("alice-1", alice.id, "first-hash"),
            ("alice-2", alice.id, "first-hash"),
            ("alice-stale", alice.id, "an-older-hash"),
            ("bob-1", bob.id, "bob-hash"),
        ] {
            repository
                .create_session(token, user_id, hash)
                .await
                .unwrap();
        }
        assert_eq!(session_user("alice-stale").await, None);
        assert_eq!(session_user("alice-1").await, Some(alice.id));

        // A new hash ends the older sessions; the purge removes what a late
        // login left behind.
        assert!(
            repository
                .change_password(alice.id, "second-hash", None)
                .await
                .unwrap()
        );
        alice.password_hash = "second-hash".to_string();
        // A login that verified the old password and finishes only now.
        repository
            .create_session("alice-late", alice.id, "first-hash")
            .await
            .unwrap();
        for token in ["alice-1", "alice-2", "alice-stale", "alice-late"] {
            assert_eq!(session_user(token).await, None, "{token}");
        }
        assert_eq!(session_user("bob-1").await, Some(bob.id));
        for token in ["alice-3", "alice-4", "alice-5"] {
            repository
                .create_session(token, alice.id, "second-hash")
                .await
                .unwrap();
        }
        assert_eq!(repository.purge_expired_sessions().await.unwrap(), 1);
        assert_eq!(
            stored_sessions(&repository).await,
            ["alice-3", "alice-4", "alice-5", "bob-1"]
        );

        // `change_password` keeps exactly the named session of the account.
        assert!(
            repository
                .change_password(alice.id, "third-hash", Some("alice-4"))
                .await
                .unwrap()
        );
        assert_eq!(session_user("alice-4").await, Some(alice.id));
        assert_eq!(stored_sessions(&repository).await, ["alice-4", "bob-1"]);
        assert_eq!(
            users
                .get_user_by_id(alice.id)
                .await
                .unwrap()
                .unwrap()
                .password_hash,
            "third-hash"
        );
        // Another account's session is neither kept for it nor ended.
        assert!(
            repository
                .change_password(alice.id, "fourth-hash", Some("bob-1"))
                .await
                .unwrap()
        );
        assert_eq!(session_user("bob-1").await, Some(bob.id));
        assert_eq!(stored_sessions(&repository).await, ["bob-1"]);

        // An unknown or soft-deleted account changes nothing.
        assert!(
            !repository
                .change_password(UserId::new(), "any-hash", None)
                .await
                .unwrap()
        );
        assert!(users.soft_delete_user(bob.id, alice.id).await.unwrap());
        assert!(
            !repository
                .change_password(bob.id, "any-hash", Some("bob-1"))
                .await
                .unwrap()
        );
        assert_eq!(stored_sessions(&repository).await, ["bob-1"]);
    }

    // Same contract as `the_last_administrator_cannot_be_demoted_or_deleted`
    // in `tests/postgres_repository.rs`.
    #[tokio::test]
    async fn the_last_administrator_cannot_be_demoted_or_deleted() {
        let users = InMemoryUserRepository::new();
        for (role, is_admin) in [("admin", true), ("steward", true), ("member", false)] {
            users.ensure_role(role, is_admin).await.unwrap();
        }
        let account = |username: &str, role: &str| User {
            role: role.to_string(),
            ..User::new(username.to_string(), "not-a-real-hash".to_string())
        };
        let role_of = async |id: UserId| users.get_user_by_id(id).await.unwrap().unwrap().role;
        let ada = account("ada", "admin");
        let bob = account("bob", "member");
        users.create_user(&ada).await.unwrap();
        users.create_user(&bob).await.unwrap();

        let demoted = User {
            username: "ada-renamed".to_string(),
            role: "member".to_string(),
            ..ada.clone()
        };
        assert!(matches!(
            users.update_user(&demoted.summary()).await,
            Err(RepositoryError::LastAdministrator)
        ));
        let stored = users.get_user_by_id(ada.id).await.unwrap().unwrap();
        assert_eq!(
            (stored.username.as_str(), stored.role.as_str()),
            ("ada", "admin")
        );
        assert!(matches!(
            users.soft_delete_user(ada.id, ada.id).await,
            Err(RepositoryError::LastAdministrator)
        ));
        assert!(users.get_user_by_id(ada.id).await.unwrap().is_some());

        // Another administrating role keeps them one.
        let steward = User {
            role: "steward".to_string(),
            ..ada.clone()
        };
        users.update_user(&steward.summary()).await.unwrap();
        assert_eq!(role_of(ada.id).await, "steward");

        // With a second administrator, one of the two may go.
        users
            .update_user(
                &User {
                    role: "admin".to_string(),
                    ..bob.clone()
                }
                .summary(),
            )
            .await
            .unwrap();
        users.update_user(&ada.summary()).await.unwrap();
        users
            .update_user(
                &User {
                    role: "member".to_string(),
                    ..ada.clone()
                }
                .summary(),
            )
            .await
            .unwrap();
        assert!(matches!(
            users.update_user(&bob.summary()).await,
            Err(RepositoryError::LastAdministrator)
        ));

        // A soft-deleted administrator does not count.
        let carol = account("carol", "admin");
        users.create_user(&carol).await.unwrap();
        assert!(users.soft_delete_user(carol.id, bob.id).await.unwrap());
        assert!(matches!(
            users.soft_delete_user(bob.id, bob.id).await,
            Err(RepositoryError::LastAdministrator)
        ));
        assert_eq!(role_of(bob.id).await, "admin");

        // A member goes freely, and a gone account is not found.
        assert!(users.soft_delete_user(ada.id, bob.id).await.unwrap());
        assert!(!users.soft_delete_user(ada.id, bob.id).await.unwrap());
        assert!(!users.soft_delete_user(carol.id, bob.id).await.unwrap());
        assert!(!users.soft_delete_user(UserId::new(), bob.id).await.unwrap());
    }

    // Requirement: update events are retained for recent history; rows older
    // than 30 days are compacted while keeping the newest 100 per document.
    // Document reads use the latest stored state rather than replaying the
    // event log, and compaction must not change a member's activity totals.
    #[tokio::test]
    async fn compacting_historical_updates_keeps_state_and_recent_events() {
        // Properties by name, so a plain copy writes them.
        let repository = InMemoryDocumentRepository::with_pages_by_id(false);
        let document = repository
            .create_document(&json!({"content_type": "page"}))
            .await
            .unwrap();
        let mut client = CrdtDocument::new();
        for index in 0..6 {
            client
                .set_property(&format!("p{index}"), &json!(index))
                .unwrap();
            repository
                .append_update(document.id, actor_id(), &client.encode_state())
                .await
                .unwrap();
        }

        let removed = repository
            .compact_document_updates(Utc::now() + chrono::Duration::days(1), 2)
            .await
            .unwrap();
        assert_eq!(removed, 4);

        let loaded = repository
            .load_document(document.id)
            .await
            .unwrap()
            .unwrap();
        let properties = loaded.document().get_properties().unwrap();
        assert_eq!(properties.get("p0"), Some(&json!(0)));
        assert_eq!(properties.get("p5"), Some(&json!(5)));

        let events = repository
            .list_updates(document.id, None, 10)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].id, 6);
        assert_eq!(events[1].id, 5);
    }
}
