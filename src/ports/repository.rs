use std::collections::BTreeMap;

#[async_trait::async_trait]
pub trait AccountRepository: Sync + Send {
    async fn create_account(&self, account: &Account) -> Result<(), String>;
    async fn get_account_by_username(&self, username: &str) -> Result<Option<Account>, String>;
    async fn get_account_by_id(&self, id: &str) -> Result<Option<Account>, String>;
    async fn list_accounts(&self) -> Result<Vec<AccountSummary>, String>;
    async fn update_account(&self, account: &Account) -> Result<(), String>;
    async fn delete_account(&self, id: &str) -> Result<bool, String>;
}

pub use crate::auth::AccessRelation;

#[async_trait::async_trait]
pub trait AccessRepository: Sync + Send {
    async fn list_object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> Result<Vec<AccessRelation>, String>;
    async fn list_subject_relations(&self, subject_id: &str)
    -> Result<Vec<AccessRelation>, String>;
    /// Subject ids that can access the workspace folder or any folder nested
    /// beneath it. Public subjects are excluded.
    async fn list_workspace_member_ids(
        &self,
        workspace_folder: &str,
    ) -> Result<Vec<String>, String>;
    async fn set_relation(
        &self,
        subject_id: &str,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> Result<(), String>;
    async fn delete_relation(
        &self,
        subject_id: &str,
        object_type: &str,
        object_id: &str,
    ) -> Result<bool, String>;
}

#[async_trait::async_trait]
pub trait OnboardingRepository: Sync + Send {
    async fn is_onboarding_complete(&self) -> Result<bool, String>;
}

#[async_trait::async_trait]
pub trait SessionRepository: Sync + Send {
    async fn create_session(&self, token_hash: &str, account_id: &str) -> Result<(), String>;
    async fn get_account_id(&self, token_hash: &str) -> Result<Option<String>, String>;
}

#[async_trait::async_trait]
pub trait DocumentRepository: Sync + Send {
    async fn create_document(&self, properties: &Value) -> Result<DocumentSummary, String>;
    async fn list_documents(
        &self,
        before: Option<Uuid>,
        limit: i64,
        properties: &BTreeMap<String, String>,
        trashed: bool,
    ) -> Result<Vec<DocumentSummary>, String>;
    async fn load_document(&self, id: Uuid) -> Result<Option<LoadedDocument>, String>;
    async fn get_document_summary(&self, id: Uuid) -> Result<Option<DocumentSummary>, String>;
    async fn append_update(
        &self,
        id: Uuid,
        actor_id: &str,
        update: &[u8],
    ) -> Result<Option<DocumentUpdate>, String>;
    async fn list_updates(
        &self,
        id: Uuid,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Option<Vec<DocumentUpdate>>, String>;
    async fn get_document_activity(&self, id: Uuid) -> Result<Option<DocumentActivity>, String>;
    async fn list_user_activity(
        &self,
        actor_id: &str,
        before: Option<i64>,
        limit: i64,
    ) -> Result<Vec<UserDocumentActivity>, String>;
    async fn list_documents_created_by(
        &self,
        actor_id: &str,
        before: Option<(DateTime<Utc>, Uuid)>,
        limit: i64,
    ) -> Result<Vec<DocumentSummary>, String>;
    async fn update_document_properties(
        &self,
        id: Uuid,
        properties: &Value,
    ) -> Result<Option<DocumentSummary>, String>;
    async fn delete_document(&self, id: Uuid, actor_id: &str) -> Result<bool, String>;
    async fn restore_document(&self, id: Uuid) -> Result<Option<DocumentSummary>, String>;
    async fn compact_document_updates(
        &self,
        before: DateTime<Utc>,
        keep_per_document: i64,
    ) -> Result<u64, String>;
    async fn purge_trashed_before(&self, before: DateTime<Utc>) -> Result<u64, String>;
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct DocumentSummary {
    pub id: Uuid,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub deleted_at: Option<DateTime<Utc>>,
    pub deleted_by: Option<String>,
    pub properties: Value,
}

pub struct DocumentActivity {
    pub author_id: Option<String>,
    pub author_at: Option<DateTime<Utc>>,
    pub last_editor_id: Option<String>,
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
    pub actor_id: String,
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
pub struct Account {
    pub id: String,
    pub username: String,
    pub password_hash: String,
    pub role: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AccountSummary {
    pub id: String,
    pub username: String,
    pub role: String,
}

#[bon::bon]
impl Account {
    #[builder]
    pub fn new(username: String, password: String) -> Self {
        Account {
            id: Uuid::new_v4().to_string(),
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
use uuid::Uuid;

use crate::crdt::CrdtDocument;
