use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct RoleSummary {
    pub name: String,
    pub is_admin: bool,
}

#[async_trait::async_trait]
pub trait UserRepository: Sync + Send {
    async fn create_user(&self, user: &User) -> Result<(), String>;
    /// Idempotently make a workspace role available for assignment.
    async fn ensure_role(&self, name: &str, is_admin: bool) -> Result<(), String>;
    async fn list_roles(&self) -> Result<Vec<RoleSummary>, String>;
    async fn get_user_by_username(&self, username: &str) -> Result<Option<User>, String>;
    async fn get_user_by_id(&self, id: UserId) -> Result<Option<User>, String>;
    async fn list_users(&self) -> Result<Vec<UserSummary>, String>;
    async fn update_user(&self, user: &User) -> Result<(), String>;
    /// Soft-deletes a user. The row, its relations, and document references are
    /// retained; only lookup, login, and listing treat the account as gone.
    async fn soft_delete_user(&self, id: UserId, actor_id: UserId) -> Result<bool, String>;
}

pub use crate::auth::AccessRelation;
pub use planrs_api::{DocumentId, InvitationId, ObjectId, SubjectId, UserId};

#[async_trait::async_trait]
pub trait AccessRepository: Sync + Send {
    async fn list_object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> Result<Vec<AccessRelation>, String>;
    /// Relations for several objects of the same type. The default keeps
    /// in-memory/test repositories simple; SQL repositories should override it
    /// with one query so share dialogs do not fan out per ancestor folder.
    async fn list_object_relations_for(
        &self,
        object_type: &str,
        object_ids: &[String],
    ) -> Result<Vec<AccessRelation>, String> {
        let mut relations = Vec::new();
        for object_id in object_ids {
            relations.extend(self.list_object_relations(object_type, object_id).await?);
        }
        Ok(relations)
    }
    async fn list_subject_relations(
        &self,
        subject_id: &SubjectId,
    ) -> Result<Vec<AccessRelation>, String>;
    /// The relation a subject holds directly on one object, if any.
    async fn get_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> Result<Option<String>, String>;
    /// Subject ids that can access the workspace folder or any folder nested
    /// beneath it. Public subjects are excluded.
    async fn list_workspace_member_ids(
        &self,
        workspace_folder: &str,
    ) -> Result<Vec<UserId>, String>;
    async fn set_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> Result<(), String>;
    /// Makes `subject_id` the only owner of an object. Reassignment is
    /// atomic so a document never loses its owner mid-transfer.
    async fn transfer_owner(
        &self,
        object_type: &str,
        object_id: &str,
        subject_id: &SubjectId,
    ) -> Result<(), String>;
    async fn delete_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> Result<bool, String>;
}

#[async_trait::async_trait]
pub trait OnboardingRepository: Sync + Send {
    async fn is_onboarding_complete(&self) -> Result<bool, String>;
    /// Creates the first workspace account only while the workspace has never
    /// had a user. Returns `false` when setup already completed, so concurrent
    /// setup requests cannot both become the administrator and a workspace
    /// whose accounts were deleted cannot be claimed anonymously.
    async fn create_initial_admin(&self, user: &User) -> Result<bool, String>;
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
    ) -> Result<Invitation, String>;
    async fn list_invitations(&self) -> Result<Vec<Invitation>, String>;
    async fn find_invitation_by_code(&self, code_hash: &str) -> Result<Option<Invitation>, String>;
    /// Atomically marks an invite as used by the pending user id. Returns
    /// `None` when the invite is already used, cancelled, or expired.
    async fn consume_invitation(
        &self,
        code_hash: &str,
        user_id: UserId,
    ) -> Result<Option<Invitation>, String>;
    /// Cancels an active invite. Used or expired invites cannot be revoked.
    async fn revoke_invitation(&self, id: InvitationId) -> Result<bool, String>;
    /// Hides an invitation from the admin list without deleting its history.
    async fn archive_invitation(&self, id: InvitationId) -> Result<bool, String>;
}

#[async_trait::async_trait]
pub trait SessionRepository: Sync + Send {
    async fn create_session(&self, token_hash: &str, user_id: UserId) -> Result<(), String>;
    async fn get_user_id(&self, token_hash: &str) -> Result<Option<UserId>, String>;
    /// Invalidates every session for a user, for example when the account is
    /// soft-deleted.
    async fn delete_user_sessions(&self, user_id: UserId) -> Result<u64, String>;
}

#[async_trait::async_trait]
pub trait DocumentRepository: Sync + Send {
    async fn create_document(&self, properties: &Value) -> Result<DocumentSummary, String> {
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
    ) -> Result<DocumentSummary, String>;
    /// Copy a document's CRDT state under a new id without changing who
    /// authored it. The first stored event belongs to the source author, so
    /// `created by` and `updated by` stay with the original author instead of
    /// the cloning user. `properties` override placement fields; listing
    /// fields come from the source summary.
    async fn clone_document(
        &self,
        source: DocumentId,
        properties: &Value,
    ) -> Result<Option<DocumentSummary>, String> {
        self.clone_document_with_id(source, DocumentId::new(), properties)
            .await
    }
    /// `clone_document` under an id the caller chose.
    async fn clone_document_with_id(
        &self,
        source: DocumentId,
        id: DocumentId,
        properties: &Value,
    ) -> Result<Option<DocumentSummary>, String>;
    async fn list_documents(
        &self,
        before: Option<DocumentId>,
        limit: i64,
        properties: &BTreeMap<String, String>,
        trashed: bool,
    ) -> Result<Vec<DocumentSummary>, String>;
    async fn load_document(&self, id: DocumentId) -> Result<Option<LoadedDocument>, String>;
    async fn get_document_summary(&self, id: DocumentId)
    -> Result<Option<DocumentSummary>, String>;
    async fn append_update(
        &self,
        id: DocumentId,
        actor_id: UserId,
        update: &[u8],
    ) -> Result<Option<DocumentUpdate>, String>;
    async fn list_updates(
        &self,
        id: DocumentId,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Option<Vec<DocumentUpdate>>, String>;
    async fn get_document_activity(
        &self,
        id: DocumentId,
    ) -> Result<Option<DocumentActivity>, String>;
    async fn list_user_activity(
        &self,
        actor_id: UserId,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Vec<UserDocumentActivity>, String>;
    async fn list_documents_created_by(
        &self,
        actor_id: UserId,
        before: Option<(DateTime<Utc>, DocumentId)>,
        limit: i64,
    ) -> Result<Vec<DocumentSummary>, String>;
    async fn update_document_properties(
        &self,
        id: DocumentId,
        properties: &Value,
    ) -> Result<Option<DocumentSummary>, String>;
    async fn delete_document(&self, id: DocumentId, actor_id: UserId) -> Result<bool, String>;
    async fn restore_document(&self, id: DocumentId) -> Result<Option<DocumentSummary>, String>;
    /// All documents whose `parent` chain leads to `id`, including trashed
    /// descendants. Used to notify live subscriptions when a subtree moves to
    /// or out of the trash.
    async fn list_descendant_ids(&self, id: DocumentId) -> Result<Vec<DocumentId>, String>;
    async fn compact_document_updates(
        &self,
        before: DateTime<Utc>,
        keep_per_document: i64,
    ) -> Result<u64, String>;
    async fn purge_trashed_before(&self, before: DateTime<Utc>) -> Result<u64, String>;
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

pub struct LoadedDocument {
    pub document: CrdtDocument,
    pub last_event_id: i64,
}

#[derive(Clone, Debug)]
pub struct DocumentUpdate {
    pub id: i64,
    pub actor_id: UserId,
    pub created_at: DateTime<Utc>,
    pub update: Vec<u8>,
    pub section_changes: Vec<DocumentSectionChange>,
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
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct UserSummary {
    pub id: UserId,
    pub username: String,
    pub role: String,
}

#[bon::bon]
impl User {
    #[builder]
    pub fn new(username: String, password: String) -> Self {
        User {
            id: UserId::new(),
            username,
            password_hash: Self::compute_password_hash(&password),
            role: "member".to_string(),
        }
    }

    pub fn with_role(mut self, role: &str) -> Self {
        self.role = role.to_string();
        self
    }

    pub fn hash_password(password: &str) -> String {
        Self::compute_password_hash(password)
    }

    // Computes a hash of the password using bcrypt.
    fn compute_password_hash(password: &str) -> String {
        bcrypt::hash(password, bcrypt::DEFAULT_COST).unwrap_or_else(|_| {
            panic!("Failed to hash password: {}", password);
        })
    }

    pub fn verify_password(&self, password: &str) -> bool {
        bcrypt::verify(password, &self.password_hash).unwrap_or(false)
    }
}
use chrono::{DateTime, Utc};
use serde_json::Value;

use crate::crdt::CrdtDocument;
