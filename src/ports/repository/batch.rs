use std::collections::BTreeMap;

use planrs_automation::DocumentTriggerProjection;
use serde_json::Value;

use super::{
    ClientOwners, DocumentId, DocumentSummary, RepositoryError, ScheduledAutomation, SubjectId,
    UserId,
};
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UploadedBlobIndex {
    pub owner_id: UserId,
    pub name: String,
    pub media_type: String,
    pub size: u64,
    pub sha256: String,
}
#[derive(Clone, Debug)]
pub struct DocumentBatchEntry {
    pub id: DocumentId,
    pub source: Option<DocumentId>,
    pub properties: Value,
    pub update: Option<Vec<u8>>,
    pub relations: Vec<(SubjectId, String)>,
    pub uploaded_blob: Option<UploadedBlobIndex>,
}

#[derive(Debug, thiserror::Error)]
pub enum DocumentBatchError {
    #[error("Invalid update for operation {index}: {message}")]
    InvalidUpdate { index: usize, message: String },
    #[error("Document id {0} is already in use")]
    IdTaken(DocumentId),
    #[error("Clone source {0} does not exist")]
    SourceMissing(DocumentId),
    #[error(transparent)]
    Storage(#[from] RepositoryError),
}
#[async_trait::async_trait]
pub trait DocumentBatchWriter: Sync + Send {
    async fn apply_document_batch(
        &self,
        actor_id: UserId,
        entries: &[DocumentBatchEntry],
    ) -> Result<Vec<DocumentSummary>, DocumentBatchError>;
}
pub struct DocumentBatchSource<'a> {
    pub state: &'a [u8],
    pub properties: &'a Value,
    pub first_author: Option<UserId>,
}
pub struct PlannedDocument {
    pub state: Vec<u8>,
    pub properties: Value,
    pub author_id: Option<UserId>,
    pub events: Vec<(UserId, Vec<u8>)>,
    pub clients: ClientOwners,
    pub updated: bool,
    pub mentions: Vec<UserId>,
    pub commenters: Vec<UserId>,
    pub automations: Vec<ScheduledAutomation>,
    pub triggers: DocumentTriggerProjection,
    pub search_chunks: BTreeMap<String, String>,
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
