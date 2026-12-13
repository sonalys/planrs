//! Persistence port and DTOs for atomic multi-document batches (DR-0022).

use serde_json::Value;

use super::{
    ClientOwners, DocumentId, DocumentSummary, RepositoryError, ScheduledAutomation, SubjectId,
    UserId,
};

/// Uploaded-blob projection entry persisted atomically with a stored user
/// upload (`FR-BLOB-050`, `FR-BLOB-053`, DR-0110).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UploadedBlobIndex {
    pub owner_id: UserId,
    pub name: String,
    pub media_type: String,
    pub size: u64,
    pub sha256: String,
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
    /// When `Some`, atomically indexes this document in `uploaded_blobs` as a
    /// stored user upload (`FR-BLOB-053`).
    pub uploaded_blob: Option<UploadedBlobIndex>,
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
    /// The members with an active comment on the stored document
    /// (`FR-COLLAB-089`): what the copied source and the entry's update
    /// registered.
    pub commenters: Vec<UserId>,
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
