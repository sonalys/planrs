use std::collections::{BTreeMap, HashMap, HashSet};

/// A role and whether its level administers the workspace. The level is one
/// relation from `role:<name>` to the workspace system resource, `admin` or
/// `member` (`FR-WORKSPACE-006`, DR-0039); `is_admin` is read from it.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct RoleSummary {
    pub name: String,
    pub is_admin: bool,
}

/// What deleting a role did (`FR-MEMBER-010`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RoleDeletion {
    Deleted,
    NotFound,
    /// A live account or an active invitation still holds the role.
    InUse,
}

#[async_trait::async_trait]
pub trait UserRepository: Sync + Send {
    async fn create_user(&self, user: &User) -> RepositoryResult<()>;
    /// Idempotently makes a workspace role available at the given level, for
    /// startup seeding: it sets the level without the last-administrator
    /// check.
    async fn ensure_role(&self, name: &str, is_admin: bool) -> RepositoryResult<()>;
    async fn list_roles(&self) -> RepositoryResult<Vec<RoleSummary>>;
    /// Creates a role at the given level. Returns `false`, changing nothing,
    /// when a role of that name exists (`FR-MEMBER-008`, `FR-OIDC-034`).
    async fn create_role(&self, name: &str, is_admin: bool) -> RepositoryResult<bool>;
    /// Sets a role's level. Returns `false` for an unknown role. Fails with
    /// [`RepositoryError::LastAdministrator`], writing nothing, when no live
    /// account would be left whose role administers the workspace
    /// (`FR-MEMBER-009`).
    async fn set_role_level(&self, name: &str, is_admin: bool) -> RepositoryResult<bool>;
    /// Deletes a role no live account and no active invitation holds, with
    /// its level and every grant addressed to it; deleted accounts and past
    /// invitations that named it name `member` instead (`FR-MEMBER-010`).
    async fn delete_role(&self, name: &str) -> RepositoryResult<RoleDeletion>;
    async fn get_user_by_username(&self, username: &str) -> RepositoryResult<Option<User>>;
    async fn get_user_by_id(&self, id: UserId) -> RepositoryResult<Option<User>>;
    async fn list_users(&self) -> RepositoryResult<Vec<UserSummary>>;
    /// Writes the account's username and role.
    ///
    /// Fails with [`RepositoryError::LastAdministrator`], writing nothing, when
    /// the change would leave no live account whose role administers the
    /// workspace (`RoleSummary::is_admin`). The check and the write are one
    /// unit, and changes that can affect administrators are serialized, so two
    /// administrators demoting each other cannot both succeed.
    ///
    /// The password is not part of it: it changes only through
    /// [`SessionRepository::change_password`], so a write based on an older
    /// read cannot put back a password changed since, nor revive the
    /// sessions that change ended.
    async fn update_user(&self, user: &UserSummary) -> RepositoryResult<()>;
    /// Soft-deletes a user. The row, its relations, and document references are
    /// retained; only lookup, login, and listing treat the account as gone.
    /// Fails with [`RepositoryError::LastAdministrator`] like `update_user`.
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
    /// [`RepositoryError::IdentityTaken`], linking nothing, when the account
    /// already has an identity from `issuer` or the identity belongs to
    /// another live account.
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

pub use super::error::{BoxError, RepositoryError, RepositoryResult};
pub use crate::auth::AccessRelation;
pub use planrs_api::{DocumentId, InvitationId, ObjectId, SubjectId, UserId};

#[async_trait::async_trait]
pub trait AccessRepository: Sync + Send {
    async fn list_object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Vec<AccessRelation>>;
    /// Relations for several objects of the same type. The default keeps
    /// in-memory/test repositories simple; SQL repositories should override it
    /// with one query so share dialogs do not fan out per ancestor folder.
    async fn list_object_relations_for(
        &self,
        object_type: &str,
        object_ids: &[String],
    ) -> RepositoryResult<Vec<AccessRelation>> {
        let mut relations = Vec::new();
        for object_id in object_ids {
            relations.extend(self.list_object_relations(object_type, object_id).await?);
        }
        Ok(relations)
    }
    async fn list_subject_relations(
        &self,
        subject_id: &SubjectId,
    ) -> RepositoryResult<Vec<AccessRelation>>;
    /// The relation a subject holds directly on one object, if any.
    async fn get_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Option<String>>;
    /// Subject ids that can access the workspace folder or any folder nested
    /// beneath it. Public subjects are excluded.
    async fn list_workspace_member_ids(
        &self,
        workspace_folder: &str,
    ) -> RepositoryResult<Vec<UserId>>;
    async fn set_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<()>;
    /// Makes `subject_id` the only owner of an object. Reassignment is
    /// atomic so a document never loses its owner mid-transfer.
    async fn transfer_owner(
        &self,
        object_type: &str,
        object_id: &str,
        subject_id: &SubjectId,
    ) -> RepositoryResult<()>;
    async fn delete_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<bool>;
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
    pub role: String,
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
        role: &str,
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

#[async_trait::async_trait]
pub trait DocumentRepository: Sync + Send {
    async fn create_document(&self, properties: &Value) -> RepositoryResult<DocumentSummary> {
        self.create_document_with_id(DocumentId::new(), properties)
            .await
    }
    /// Create a document under an id the caller chose. A client that created
    /// the document while offline replays the creation with the id it has
    /// been using since. Fails when the id is already taken.
    async fn create_document_with_id(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<DocumentSummary>;
    /// Copy a document's CRDT state under a new id without changing who
    /// authored it. The clone's first stored event belongs to the source's
    /// author, who stays the author after the source's log is compacted, so
    /// `created by` and `updated by` stay with the original author instead of
    /// the cloning user. `properties` override placement fields; listing
    /// fields come from the source summary.
    async fn clone_document(
        &self,
        source: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>> {
        self.clone_document_with_id(source, DocumentId::new(), properties)
            .await
    }
    /// `clone_document` under an id the caller chose.
    async fn clone_document_with_id(
        &self,
        source: DocumentId,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>>;
    async fn list_documents(
        &self,
        before: Option<DocumentId>,
        limit: i64,
        properties: &BTreeMap<String, String>,
        trashed: bool,
    ) -> RepositoryResult<Vec<DocumentSummary>>;
    async fn load_document(&self, id: DocumentId) -> RepositoryResult<Option<LoadedDocument>>;
    /// `load_documents` for readers that hold part of some documents:
    /// `known` maps a document to the reader's encoded state vector, and
    /// such a document may be answered with only what that vector lacks
    /// ([`LoadedDocument::is_since`]). A whole state is always a valid
    /// answer, which the default gives (`FR-COLLAB-023`).
    async fn load_documents_since(
        &self,
        ids: &[DocumentId],
        known: &HashMap<DocumentId, Vec<u8>>,
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        let _ = known;
        self.load_documents(ids).await
    }
    /// `load_document` for several documents at once, keyed by id; a
    /// document that does not exist has no entry. A document that exists
    /// but cannot be read, such as one whose stored state does not decode,
    /// has the error `load_document` gives for it, so it fails alone and the
    /// others are still served (`FR-WS-015`). The outer error is a failure
    /// of the read as a whole. The default loads one at a time; SQL
    /// repositories should override it so a batch of subscriptions reads
    /// storage a fixed number of times (`NFR-WS-005`).
    async fn load_documents(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<HashMap<DocumentId, RepositoryResult<LoadedDocument>>> {
        let mut loaded = HashMap::with_capacity(ids.len());
        for &id in ids {
            if loaded.contains_key(&id) {
                continue;
            }
            if let Some(document) = self.load_document(id).await.transpose() {
                loaded.insert(id, document);
            }
        }
        Ok(loaded)
    }
    async fn get_document_summary(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentSummary>>;
    /// The summaries of the documents of `ids` that exist, in no particular
    /// order. The default reads one at a time; SQL repositories should
    /// override it with one query (`NFR-WS-005`).
    async fn get_document_summaries(
        &self,
        ids: &[DocumentId],
    ) -> RepositoryResult<Vec<DocumentSummary>> {
        let mut seen = HashSet::with_capacity(ids.len());
        let mut summaries = Vec::with_capacity(ids.len());
        for &id in ids {
            if !seen.insert(id) {
                continue;
            }
            if let Some(summary) = self.get_document_summary(id).await? {
                summaries.push(summary);
            }
        }
        Ok(summaries)
    }
    /// Applies a client's update to the document and appends what it added
    /// to the log; `None` when the document does not exist. An update that
    /// adds nothing is stored nowhere and answered with the newest event
    /// (`FR-COLLAB-020`). One that builds on changes the document lacks fails
    /// with [`RepositoryError::MissingPredecessors`], storing nothing
    /// (`FR-COLLAB-021`).
    async fn append_update(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
    ) -> RepositoryResult<Option<UpdateOutcome>>;
    /// Makes `command` on the document and appends what it changed to the
    /// log, as [`Self::append_update`] does for a client's update; `None`
    /// when the document does not exist. The stored update holds only this
    /// edit (`NFR-RELIABILITY-015`), and the edits made on one copy the
    /// repository holds in memory share one CRDT client
    /// (`NFR-RELIABILITY-018`). A command that changes nothing is stored
    /// nowhere and answered with the newest event. One the document refuses
    /// fails with [`RepositoryError::InvalidCommand`], storing nothing.
    async fn apply_command(
        &self,
        id: DocumentId,
        actor_id: UserId,
        command: DocumentCommand,
    ) -> RepositoryResult<Option<UpdateOutcome>>;
    async fn list_updates(
        &self,
        id: DocumentId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Option<Vec<DocumentUpdate>>>;
    /// Who created and who last edited a document; `None` when it does not
    /// exist. The author is whoever wrote its first update, at the time the
    /// document was created, and does not change when the update log is
    /// compacted.
    async fn get_document_activity(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Option<DocumentActivity>>;
    async fn list_user_activity(
        &self,
        actor_id: UserId,
        before: Option<i64>,
        limit: i64,
    ) -> RepositoryResult<Vec<UserDocumentActivity>>;
    async fn list_documents_created_by(
        &self,
        actor_id: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentSummary>>;
    /// The documents not in trash that tag `member` (`FR-COLLAB-031`), most
    /// recently tagged first, each with when it tagged them; `before` is the
    /// `(mentioned_at, id)` of the last one of the previous page. Who may
    /// read them is the caller's to check.
    async fn list_documents_mentioning(
        &self,
        member: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> RepositoryResult<Vec<DocumentMention>>;
    async fn update_document_properties(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> RepositoryResult<Option<DocumentSummary>>;
    async fn delete_document(&self, id: DocumentId, actor_id: UserId) -> RepositoryResult<bool>;
    async fn restore_document(&self, id: DocumentId) -> RepositoryResult<Option<DocumentSummary>>;
    /// All documents whose `parent` chain leads to `id`, including trashed
    /// descendants. Used to notify live subscriptions when a subtree moves to
    /// or out of the trash.
    async fn list_descendant_ids(&self, id: DocumentId) -> RepositoryResult<Vec<DocumentId>>;
    async fn compact_document_updates(
        &self,
        before: DateTime<Utc>,
        keep_per_document: i64,
    ) -> RepositoryResult<u64>;
    /// Hard-deletes every document trashed before `before`, together with
    /// its descendants that are in the trash themselves and their access
    /// relations. A live descendant is kept.
    async fn purge_trashed_before(&self, before: DateTime<Utc>) -> RepositoryResult<u64>;
    /// The `path` of every blob document: the blob store keys still in use
    /// (`FR-BLOB-030`).
    async fn blob_paths(&self) -> RepositoryResult<HashSet<String>>;
    /// Appends `referrer` to the `referrers` of the blob document `blob`, as
    /// one step. Returns `false`, changing nothing, when `blob` is not a
    /// blob document, already names `referrer`, or names `limit` referrers
    /// (`FR-BLOB-015`).
    async fn add_blob_referrer(
        &self,
        blob: DocumentId,
        referrer: DocumentId,
        limit: usize,
    ) -> RepositoryResult<bool>;
    /// Hard-deletes, with their access relations, the blob documents created
    /// before `before` none of whose referrers exists any more; a trashed
    /// referrer still exists. The blob documents that stay lose the
    /// referrers that no longer exist. Returns how many were deleted
    /// (`FR-BLOB-031`, `FR-BLOB-016`).
    async fn purge_unreferenced_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64>;
    /// Merges `stored` into the properties of the pending blob document `id`
    /// (`state: "pending"`), as one step. Returns `false`, changing nothing,
    /// when `id` is not a pending blob document (`FR-BLOB-018`).
    async fn fill_pending_blob(&self, id: DocumentId, stored: &Value) -> RepositoryResult<bool>;
    /// Hard-deletes, with their access relations, the pending blob documents
    /// created before `before`, whose bytes never arrived. Returns how many
    /// were deleted (`FR-BLOB-032`).
    async fn purge_pending_blobs(&self, before: DateTime<Utc>) -> RepositoryResult<u64>;
    /// Claims at most `limit` scheduled automations due at `now`, of
    /// documents not in trash, earliest first, and in the same transaction
    /// moves each one's next run to its schedule's first time after the
    /// later of its due time and `now` ([`next_scheduled_run`]): a claim
    /// made meanwhile, by this server or another, does not return it again,
    /// and a schedule missed for many times is claimed once (`FR-AUTO-021`,
    /// `FR-AUTO-023`, `FR-AUTO-024`, DR-0064).
    async fn claim_due_automations(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> RepositoryResult<Vec<DueAutomation>>;
    /// Reads again, at `now`, the schedules the server could not turn into
    /// a next run (`schedule_error`), for when this version reads what an
    /// older one could not (a time zone its tz database did not know); a
    /// date that had passed stays as it was. Returns how many now run
    /// (`FR-AUTO-069`, DR-0064).
    async fn reschedule_unreadable_automations(&self, now: DateTime<Utc>) -> RepositoryResult<u64>;
    /// Runs the document's automation `automation_id` because its schedule
    /// came due, as `actor_id`, and appends what it wrote to the log as
    /// [`Self::apply_command`] appends a command: the server's own edit,
    /// stored as one update, or none when it wrote nothing (`FR-AUTO-020`).
    /// `None` when the document does not exist. One the document cannot run
    /// (removed, disabled, or without a schedule) fails with
    /// [`RepositoryError::InvalidCommand`], storing nothing. Who may write
    /// the document is the caller's to check. No plugin call is answered:
    /// [`Self::run_scheduled_automation_with`] with none, by the catalog set
    /// last ([`planrs_automation::plugins::catalog`]).
    async fn run_scheduled_automation(
        &self,
        id: DocumentId,
        automation_id: &str,
        actor_id: UserId,
        now: DateTime<Utc>,
    ) -> RepositoryResult<Option<ScheduledRun>> {
        let catalog = planrs_automation::plugins::catalog();
        let answers = planrs_automation::plugins::PluginAnswers::new();
        self.run_scheduled_automation_with(
            id,
            automation_id,
            actor_id,
            now,
            planrs_automation::Answers {
                catalog: &catalog,
                answers: &answers,
            },
        )
        .await
    }
    /// [`Self::run_scheduled_automation`], its plugin calls typed by
    /// `plugins.catalog` and answered from `plugins.answers` (DR-0073): a
    /// run that reaches a call it has no answer for
    /// stores nothing and reports the call
    /// ([`AutomationResult::NeedsCall`](crate::crdt::AutomationResult::NeedsCall)).
    /// The document is not held once it returns: the caller makes the call
    /// and runs it again with the answer (`FR-AUTO-135`).
    async fn run_scheduled_automation_with(
        &self,
        id: DocumentId,
        automation_id: &str,
        actor_id: UserId,
        now: DateTime<Utc>,
        plugins: planrs_automation::Answers<'_>,
    ) -> RepositoryResult<Option<ScheduledRun>>;
    /// Records what the server's run of a scheduled automation at `at` came
    /// to; nothing when the document no longer schedules it
    /// (`FR-AUTO-022`, `FR-AUTO-025`).
    async fn record_automation_run(
        &self,
        id: DocumentId,
        automation_id: &str,
        at: DateTime<Utc>,
        result: &Value,
    ) -> RepositoryResult<()>;
    /// The scheduled automations of a document the server runs, in
    /// ascending order of id, with how their runs went (`FR-AUTO-025`). Who
    /// may read them is the caller's to check.
    async fn list_document_automations(
        &self,
        id: DocumentId,
    ) -> RepositoryResult<Vec<AutomationSchedule>>;
}

/// A scheduled automation of a document, as the server projects it from the
/// document's register (`FR-AUTO-021`): an enabled automation that can run
/// and has a schedule.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScheduledAutomation {
    pub id: String,
    /// Its definition as the register stores it.
    pub definition: Value,
    /// Its shortest interval, when one of its schedules is an interval
    /// (DR-0064).
    pub every_minutes: Option<u32>,
}

/// When a scheduled automation runs next, or why the server cannot run it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NextRun {
    /// `None` when no schedule has a time left, or one cannot be read.
    pub at: Option<DateTime<Utc>>,
    /// What keeps the server from running it, such as a time zone it does
    /// not know (`FR-AUTO-069`).
    pub error: Option<String>,
}

/// When the automation `definition` runs next (DR-0064, `FR-AUTO-020`,
/// `FR-AUTO-023`, `FR-AUTO-068`): the earliest of its schedules after the
/// later of `due`, when it was last due, and `now`, its intervals counted
/// from `anchor`, when the server learnt it; a time missed while no server
/// ran is run once. One function decides it for every store.
#[must_use]
pub fn next_scheduled_run(
    definition: &Value,
    anchor: Option<DateTime<Utc>>,
    due: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> NextRun {
    // NFR-AUTO-002: a panic reading it is its schedule's error.
    let next = planrs_automation::contained(|| {
        planrs_automation::parse(definition).and_then(|automation| {
            planrs_automation::schedule::next_run(
                &automation,
                anchor.map(|anchor| anchor.timestamp_millis()),
                due.map(|due| due.timestamp_millis()),
                now.timestamp_millis(),
            )
        })
    })
    .and_then(|next| next);
    match next {
        Ok(at) => NextRun {
            at: at.and_then(DateTime::from_timestamp_millis),
            error: None,
        },
        Err(error) => NextRun {
            at: None,
            error: Some(error),
        },
    }
}

/// The scheduled automations of `document` (`FR-AUTO-021`), in ascending
/// order of id: those enabled, that can run, and that have a schedule. One
/// removed, disabled, that cannot run, or without a schedule is not one.
/// One that calls a plugin is one whatever plugins are loaded now
/// (DR-0073): its run fails at a call of one that is off.
///
/// Only the first [`MAX_AUTOMATIONS`] of the register, in ascending order of
/// id, are the document's automations, as the core runs them
/// (`FR-AUTO-001`): an update made past the core's check cannot make the
/// server schedule more.
#[must_use]
pub fn scheduled_automations(document: &CrdtDocument) -> Vec<ScheduledAutomation> {
    document
        .automations()
        .into_iter()
        .take(MAX_AUTOMATIONS)
        .filter_map(|(id, definition)| {
            // NFR-AUTO-002: one that cannot be read, or stops reading it,
            // is not scheduled; the others are.
            let read = planrs_automation::contained(|| {
                let automation = document.parse_automation(&definition).ok()?;
                let analysis = planrs_automation::analyze_stored(&automation).ok()?;
                Some((automation, analysis))
            });
            let (automation, analysis) = match read {
                Ok(read) => read?,
                Err(message) => {
                    tracing::error!(automation = %id, "{message} while the server read it");
                    return None;
                }
            };
            if !automation.enabled {
                return None;
            }
            if !analysis.needs_server {
                return None;
            }
            let every_minutes = analysis.every_minutes;
            Some(ScheduledAutomation {
                id,
                definition,
                every_minutes,
            })
        })
        .collect()
}

/// When a schedule the server learns at `now` runs first: its intervals
/// count from `now`. One with no time left already (a date that has passed)
/// is not run, and says so (`FR-AUTO-066`).
#[must_use]
pub fn learnt_schedule(definition: &Value, now: DateTime<Utc>) -> NextRun {
    let next = next_scheduled_run(definition, Some(now), None, now);
    if next.at.is_none() && next.error.is_none() {
        return NextRun {
            at: None,
            error: Some(no_time_left(definition)),
        };
    }
    next
}

/// Why a schedule with no time left does not run: a date that had passed
/// when every schedule is one, otherwise a pattern that names no time.
fn no_time_left(definition: &Value) -> String {
    let only_dates = planrs_automation::parse(definition).is_ok_and(|automation| {
        automation.when.iter().all(|trigger| match trigger {
            planrs_automation::Trigger::Schedule(schedule) => schedule.at.is_some(),
            _ => true,
        })
    });
    if only_dates {
        "its time had passed when the server learnt it".to_owned()
    } else {
        "none of its schedules has a time left".to_owned()
    }
}

/// `now` in whole milliseconds, the precision run times are computed in:
/// an anchor stored with more would not be the one its first run was
/// counted from.
#[must_use]
pub fn whole_milliseconds(now: DateTime<Utc>) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(now.timestamp_millis()).unwrap_or(now)
}

/// What a schedule read again at `now` comes to: a next run, or why there
/// is none (`FR-AUTO-069`). `None` while it still cannot be read.
#[must_use]
pub fn reread_schedule(
    definition: &Value,
    anchor: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> Option<NextRun> {
    let next = next_scheduled_run(definition, anchor, None, now);
    match (next.at, next.error) {
        (Some(at), _) => Some(NextRun {
            at: Some(at),
            error: None,
        }),
        (None, Some(_)) => None,
        (None, None) => Some(NextRun {
            at: None,
            error: Some(no_time_left(definition)),
        }),
    }
}

/// A scheduled automation a claim found due (`FR-AUTO-020`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DueAutomation {
    pub document_id: DocumentId,
    pub automation_id: String,
    /// The member whose update last changed it: the run writes with their
    /// access.
    pub author_id: UserId,
    /// Its name, for a run that fails before it starts.
    pub name: String,
}

/// What the server's run of a scheduled automation stored and came to.
#[derive(Clone, Debug)]
pub struct ScheduledRun {
    /// The update it stored, or the newest event when it wrote nothing.
    pub outcome: UpdateOutcome,
    pub run: AutomationRun,
}

/// A scheduled automation the server runs, and how its last run went
/// (`FR-AUTO-025`).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct AutomationSchedule {
    /// The automation's id.
    pub automation: String,
    /// Its shortest interval, when it has one (DR-0064).
    pub every_minutes: Option<u32>,
    /// `None` when no schedule has a time left (`FR-AUTO-066`), or the
    /// server cannot run it.
    pub next_run_at: Option<DateTime<Utc>>,
    /// Why the server cannot run it, such as a time zone it does not know
    /// (`FR-AUTO-069`).
    pub schedule_error: Option<String>,
    /// When the server learnt it: its intervals count from it
    /// (`FR-AUTO-068`); `None` for one learnt before this was kept.
    pub anchor_at: Option<DateTime<Utc>>,
    /// When the server last ran it; `None` before the first run.
    pub last_run_at: Option<DateTime<Utc>>,
    /// What that run came to, as [`AutomationRun`] reports it.
    pub last_result: Option<Value>,
}

/// One document of a batch, already authorized and resolved by the caller.
#[derive(Clone, Debug)]
pub struct DocumentBatchEntry {
    pub id: DocumentId,
    /// `Some` clones that document, which is either stored already or an
    /// earlier entry of the same batch. `None` creates an empty document.
    pub source: Option<DocumentId>,
    /// The requested properties: the whole set for a creation, the overrides
    /// for a clone.
    pub properties: Value,
    /// A CRDT update applied to the new document as the batch's actor.
    pub update: Option<Vec<u8>>,
    /// Direct `document` relations to store on the new document, as
    /// `(subject, relation)`.
    pub relations: Vec<(SubjectId, String)>,
}

#[derive(Debug, thiserror::Error)]
pub enum DocumentBatchError {
    /// The update of the entry at `index` does not decode or apply.
    #[error("Invalid update for operation {index}: {message}")]
    InvalidUpdate { index: usize, message: String },
    /// An entry's id already names a document.
    #[error("Document id {0} is already in use")]
    IdTaken(DocumentId),
    /// A clone source is neither stored nor an earlier entry.
    #[error("Clone source {0} does not exist")]
    SourceMissing(DocumentId),
    #[error(transparent)]
    Storage(#[from] RepositoryError),
}

/// Unit of work for documents that must exist together or not at all: their
/// rows, update events, activity summaries, and access relations.
#[async_trait::async_trait]
pub trait DocumentBatchWriter: Sync + Send {
    /// Applies `entries` in order and returns one summary per entry. On any
    /// error nothing from the batch is stored.
    async fn apply_document_batch(
        &self,
        actor_id: UserId,
        entries: &[DocumentBatchEntry],
    ) -> Result<Vec<DocumentSummary>, DocumentBatchError>;
}

/// The stored document a clone copies, as a batch writer sees it.
pub struct DocumentBatchSource<'a> {
    pub state: &'a [u8],
    pub properties: &'a Value,
    /// Who wrote the source's first event, if it ever had one. Adapters read
    /// this from the document, not from its update log: compaction deletes
    /// the oldest events.
    pub first_author: Option<UserId>,
}

/// What one batch entry stores. Computed in one place so every adapter
/// persists the same document for the same entry.
pub struct PlannedDocument {
    pub state: Vec<u8>,
    pub properties: Value,
    pub author_id: Option<UserId>,
    /// Update events in order, as `(actor, update)`.
    pub events: Vec<(UserId, Vec<u8>)>,
    /// The CRDT clients the entry's own update wrote under: its actor's
    /// from now on (`FR-COLLAB-024`). What a copied source wrote under is
    /// nobody's.
    pub clients: ClientOwners,
    /// Whether the entry's own update was applied, which moves `updated_at`.
    pub updated: bool,
    /// The members the stored document tags (`FR-COLLAB-031`): what the
    /// copied source and the entry's update registered.
    pub mentions: Vec<UserId>,
    /// The scheduled automations of the stored document (`FR-AUTO-021`):
    /// what the copied source and the entry's update hold. They are the
    /// batch's actor's, who made the document.
    pub automations: Vec<ScheduledAutomation>,
}

impl PlannedDocument {
    pub fn as_source(&self) -> DocumentBatchSource<'_> {
        DocumentBatchSource {
            state: &self.state,
            properties: &self.properties,
            first_author: self.author_id,
        }
    }
}

/// Properties of a clone: the source's, with the requested keys on top.
/// Placement is either folder-based or parent-based, so a requested `folder`
/// or `parent` replaces both of the source's placement keys.
pub fn clone_properties(source: &Value, requested: &Value) -> Value {
    let mut merged = source.clone();
    let requested_placement =
        requested.get("folder").is_some() || requested.get("parent").is_some();
    if let Some(target) = merged.as_object_mut() {
        if requested_placement {
            target.remove("folder");
            target.remove("parent");
        }
        if let Some(overrides) = requested.as_object() {
            for (key, value) in overrides {
                target.insert(key.clone(), value.clone());
            }
        }
    }
    merged
}

/// Resolve one batch entry to the document it stores: an empty document or a
/// copy of `source`, then the entry's update on top, with the same effects as
/// `create_document_with_id` or `clone_document_with_id` followed by
/// `append_update`. With `pages_by_id` ([`crate::crdt::PAGES_BY_ID`]), a
/// page's update is read as a declared page's (DR-0068 6a-3b).
pub fn plan_batch_document(
    index: usize,
    entry: &DocumentBatchEntry,
    actor_id: UserId,
    source: Option<DocumentBatchSource<'_>>,
    pages_by_id: bool,
) -> Result<PlannedDocument, DocumentBatchError> {
    let copied = source.is_some();
    let mut planned = match source {
        None => PlannedDocument {
            state: CrdtDocument::new().encode_state(),
            properties: entry.properties.clone(),
            author_id: None,
            events: Vec::new(),
            updated: false,
            clients: ClientOwners::new(),
            mentions: Vec::new(),
            automations: Vec::new(),
        },
        // One synthetic event records the copied state as the source
        // author's work, so the clone's creator is not the cloning user.
        Some(source) => PlannedDocument {
            state: source.state.to_vec(),
            properties: clone_properties(source.properties, &entry.properties),
            author_id: source.first_author,
            events: source
                .first_author
                .map(|author| (author, source.state.to_vec()))
                .into_iter()
                .collect(),
            updated: false,
            clients: ClientOwners::new(),
            mentions: Vec::new(),
            automations: Vec::new(),
        },
    };
    let Some(update) = &entry.update else {
        // FR-COLLAB-031, FR-AUTO-021: a copy tags whom its source tags, and
        // schedules what its source schedules.
        if copied {
            let document = CrdtDocument::restore(&planned.state, &[])
                .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
            planned.mentions = tagged_members(&document);
            planned.automations = scheduled_automations(&document);
        }
        return Ok(planned);
    };
    let mut document = CrdtDocument::restore(&planned.state, &[])
        .map_err(RepositoryError::corrupt("Stored document is invalid"))?;
    // DR-0068 6a-3b: a page is declared from the properties it is created
    // with, so its listing is the projection its update writes by id; a
    // copy keeps its source's state, so it keeps its properties' ids
    // (`FR-PROP-092`).
    document
        .declare_from_row(
            pages_by_id,
            &entry.id.to_string(),
            planned
                .properties
                .get("content_type")
                .and_then(Value::as_str),
        )
        .map_err(|error| DocumentBatchError::InvalidUpdate {
            index,
            message: error.to_string(),
        })?;
    planned.mentions = tagged_members(&document);
    planned.automations = scheduled_automations(&document);
    // An update that builds on changes the new document lacks can never
    // apply to it, so it is refused like any other invalid update.
    let invalid = |message: String| DocumentBatchError::InvalidUpdate { index, message };
    let decoded = crate::crdt::decode_update(update).map_err(|error| invalid(error.to_string()))?;
    // FR-COLLAB-024: the entry's update writes under clients of its own,
    // never under one the copied source wrote under.
    let claims = claim_clients(
        &planned.clients,
        decoded.clients(),
        Some(actor_id),
        document.held_clocks(),
    )
    .map_err(|error| invalid(error.to_string()))?;
    let Some(delta) = document
        .apply_update_and_encode_delta(decoded)
        .map_err(|error| invalid(error.to_string()))?
    else {
        // It adds nothing, so there is nothing to store: the entry is
        // created as if it had no update (`FR-COLLAB-020`).
        return Ok(planned);
    };
    if let Some(projected) = document
        .get_properties()
        .ok()
        .and_then(|properties| crate::crdt::crdt_properties(&Value::Object(properties)))
    {
        // Structural keys live on the row, outside the CRDT.
        let mut next = serde_json::Map::new();
        for key in crate::crdt::STRUCTURAL_PROPERTY_KEYS {
            if let Some(value) = planned.properties.get(key).filter(|value| !value.is_null()) {
                next.insert(key.to_string(), value.clone());
            }
        }
        for (key, value) in projected {
            next.entry(key).or_insert(value);
        }
        planned.properties = Value::Object(next);
    }
    planned.state = document.encode_state();
    planned.mentions = tagged_members(&document);
    planned.automations = scheduled_automations(&document);
    planned.author_id = planned.author_id.or(Some(actor_id));
    planned.events.push((actor_id, delta));
    planned.updated = true;
    planned
        .clients
        .extend(claims.into_iter().map(|client| (client, Some(actor_id))));
    Ok(planned)
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct DocumentSummary {
    pub id: DocumentId,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub deleted_at: Option<DateTime<Utc>>,
    pub deleted_by: Option<UserId>,
    pub properties: Value,
}

pub struct DocumentActivity {
    pub author_id: Option<UserId>,
    pub author_at: Option<DateTime<Utc>>,
    pub last_editor_id: Option<UserId>,
    pub last_editor_at: Option<DateTime<Utc>>,
}

pub struct UserDocumentActivity {
    pub document: DocumentSummary,
    pub last_activity_at: DateTime<Utc>,
    pub activity_count: i64,
    pub last_event_id: i64,
}

/// A document that tags a member, and when the update that registered the
/// member was stored (`FR-COLLAB-031`).
pub struct DocumentMention {
    pub document: DocumentSummary,
    pub mentioned_at: DateTime<Utc>,
}

/// Who writes under each CRDT client id of a document: the member who
/// first wrote under it, or `None` for the server's own edits
/// (`FR-COLLAB-024`).
pub type ClientOwners = HashMap<u64, Option<UserId>>;

/// The clients `owner` must claim for an update that holds items of
/// `clients`, each given with the clock its items end at. `held` is the
/// clock the document's items of a client end at, zero when it has none.
/// Only a client the update adds items under counts: items the document
/// already holds, of whoever, are not written again. A client the document
/// holds items of with nobody recorded (copied from another document) is
/// nobody's: nobody writes under it again.
///
/// # Errors
///
/// [`RepositoryError::ForeignClient`] when the update adds items under a
/// client that is another's, or nobody's.
pub fn claim_clients(
    owners: &ClientOwners,
    clients: &[(u64, u32)],
    owner: Option<UserId>,
    held: impl Fn(u64) -> u32,
) -> RepositoryResult<Vec<u64>> {
    let mut claims = Vec::new();
    for &(client, end) in clients {
        let recorded = owners.get(&client);
        // The owner's own client: the common case, and it needs no clock.
        if recorded.is_some_and(|recorded| *recorded == owner) {
            continue;
        }
        let held = held(client);
        if end <= held {
            continue;
        }
        if recorded.is_some() || held > 0 {
            return Err(RepositoryError::ForeignClient);
        }
        claims.push(client);
    }
    Ok(claims)
}

/// The members `document` tags, from its register (`FR-COLLAB-031`), each
/// once and in order. An entry that is not a member's id names nobody and
/// is left out.
#[must_use]
pub fn tagged_members(document: &CrdtDocument) -> Vec<UserId> {
    document
        .mentions()
        .iter()
        .filter_map(|id| UserId::parse(id).ok())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect()
}

/// The largest encoded state a document may have (`FR-COLLAB-022`): what the
/// server can still send a subscriber as one update.
pub const MAX_DOCUMENT_STATE_BYTES: usize = 256 * 1024 * 1024;

/// A document as the repository holds it: its encoded state, encoded once
/// and shared by every read until the document changes, and the newest
/// event it holds. The document itself is built from the
/// state only when something reads it (`NFR-RELIABILITY-019`).
pub struct LoadedDocument {
    state: Arc<[u8]>,
    document: OnceLock<CrdtDocument>,
    pub last_event_id: i64,
    /// `state` holds only what a reader's state vector lacked
    /// (`FR-COLLAB-023`): an update to apply to what the reader holds, not
    /// a document.
    since: bool,
    /// The page the repository's copy was declared (DR-0068 (l)), so the
    /// document built from `state` reads its properties as that copy does.
    page: Option<String>,
}

impl LoadedDocument {
    /// The document whose encoded state is `state`, declared the page
    /// `page` when its copy was. `state` must be the state of a document
    /// the repository holds, valid already: it is not validated again.
    pub(crate) fn new(state: Arc<[u8]>, last_event_id: i64, page: Option<&str>) -> Self {
        Self {
            state,
            document: OnceLock::new(),
            last_event_id,
            since: false,
            page: page.map(str::to_owned),
        }
    }

    /// What the document holds beyond a reader's state vector, as an
    /// update for that reader (`FR-COLLAB-023`).
    pub(crate) fn since(update: Vec<u8>, last_event_id: i64) -> Self {
        Self {
            state: update.into(),
            document: OnceLock::new(),
            last_event_id,
            since: true,
            page: None,
        }
    }

    /// The document built from `state`, declared as its copy was.
    fn rebuilt(&self) -> CrdtDocument {
        let mut document = CrdtDocument::rebuild(&self.state);
        if let Some(page) = &self.page
            && let Err(error) = document.declare_page(page)
        {
            tracing::error!(%error, "could not declare a loaded page");
        }
        document
    }

    /// Whether [`Self::state`] is only what a reader's state vector lacked.
    pub fn is_since(&self) -> bool {
        self.since
    }

    /// `document`, built already, and its encoded state.
    #[cfg(test)]
    pub(crate) fn from_document(document: CrdtDocument, last_event_id: i64) -> Self {
        Self {
            state: document.encode_state().into(),
            page: document.declared_page().map(str::to_owned),
            document: OnceLock::from(document),
            last_event_id,
            since: false,
        }
    }

    /// The document's encoded state, as a subscriber receives it.
    pub fn state(&self) -> &[u8] {
        &self.state
    }

    /// The document, built from [`Self::state`] the first time it is read.
    pub fn document(&self) -> &CrdtDocument {
        debug_assert!(!self.since, "a partial state is not a document");
        self.document.get_or_init(|| self.rebuilt())
    }

    /// The document, to change as a copy of its own: the repository's
    /// state does not move with it.
    pub fn into_document(self) -> CrdtDocument {
        let mut loaded = self;
        loaded.document.take().unwrap_or_else(|| loaded.rebuilt())
    }
}

/// An edit the server makes to a document itself, on behalf of a client's
/// WebSocket command.
#[derive(Clone, Debug)]
pub enum DocumentCommand {
    DefineShape {
        name: String,
        sections: BTreeMap<String, SectionType>,
    },
    SetSection(SetSection),
}

impl DocumentCommand {
    /// Makes the command on `document`.
    pub(crate) fn edit(&self, document: &mut CrdtDocument) -> Result<(), CrdtError> {
        match self {
            Self::DefineShape { name, sections } => document
                .define_shape(name.clone(), sections.clone())
                .map(drop),
            Self::SetSection(operation) => document.set_section(operation),
        }
    }
}

#[derive(Clone, Debug)]
pub struct DocumentUpdate {
    pub id: i64,
    pub actor_id: UserId,
    pub created_at: DateTime<Utc>,
    pub update: Vec<u8>,
    pub section_changes: Vec<DocumentSectionChange>,
}

/// What [`DocumentRepository::append_update`] did with an update.
#[derive(Clone, Debug)]
pub enum UpdateOutcome {
    /// The update added to the document; this event holds what it added.
    Stored(DocumentUpdate),
    /// The document already held everything the update carries, so nothing
    /// was stored (`FR-COLLAB-020`). `last_event_id` is the document's
    /// newest event.
    Unchanged { last_event_id: i64 },
}

impl UpdateOutcome {
    /// The event that holds the update: the stored one, or the newest event
    /// of a document that already held it.
    pub fn event_id(&self) -> i64 {
        match self {
            Self::Stored(event) => event.id,
            Self::Unchanged { last_event_id } => *last_event_id,
        }
    }

    /// The stored event, if the update added anything.
    pub fn stored(self) -> Option<DocumentUpdate> {
        match self {
            Self::Stored(event) => Some(event),
            Self::Unchanged { .. } => None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct DocumentSectionChange {
    pub section: String,
    pub value: Option<Value>,
}

#[derive(Clone, Debug)]
pub struct User {
    pub id: UserId,
    pub username: String,
    pub password_hash: String,
    pub role: String,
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
    pub role: String,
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
            role: "member".to_string(),
            profile: UserProfile::default(),
        }
    }

    /// The account without its password hash: what `update_user` writes.
    pub fn summary(&self) -> UserSummary {
        UserSummary {
            id: self.id,
            username: self.username.clone(),
            role: self.role.clone(),
            profile: self.profile.clone(),
        }
    }

    #[must_use]
    pub fn with_role(mut self, role: &str) -> Self {
        self.role = role.to_string();
        self
    }

    #[must_use]
    pub fn with_profile(mut self, profile: UserProfile) -> Self {
        self.profile = profile;
        self
    }
}
use std::sync::{Arc, OnceLock};

use chrono::{DateTime, Utc};
use serde_json::Value;

use crate::crdt::{
    AutomationRun, CrdtDocument, CrdtError, MAX_AUTOMATIONS, SectionType, SetSection,
};

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const PAGE: &str = "01a24223-0aeb-76e9-8b37-c011d5f64fcc";

    /// A page's state holding `Status` by id and `title` by name.
    fn page_state() -> Arc<[u8]> {
        let mut device = CrdtDocument::new();
        device.set_property("title", &json!("Plan")).unwrap();
        device.declare_page(PAGE).unwrap();
        device
            .create_property(PAGE, "Status", &json!("Open"), 10)
            .unwrap();
        device.encode_state().into()
    }

    // FR-PROP-094 (DR-0068 6a-3b): a document a reader builds from a loaded
    // state is declared as the repository's copy was, whether read in place
    // or taken as a copy of its own; one whose copy was not declared reads
    // its properties by stored key.
    #[test]
    fn a_loaded_document_is_declared_as_its_copy_was() {
        let declared = LoadedDocument::new(page_state(), 1, Some(PAGE));
        assert_eq!(
            declared.document().get_properties().unwrap()["Status"],
            json!("Open")
        );
        let taken = LoadedDocument::new(page_state(), 1, Some(PAGE)).into_document();
        assert_eq!(taken.declared_page(), Some(PAGE));
        assert_eq!(taken.get_properties().unwrap()["Status"], json!("Open"));

        let undeclared = LoadedDocument::new(page_state(), 1, None);
        let properties = undeclared.document().get_properties().unwrap();
        assert!(!properties.contains_key("Status"));
        assert_eq!(properties["title"], json!("Plan"));
        assert_eq!(undeclared.into_document().declared_page(), None);
    }
}
