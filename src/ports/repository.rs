//! Persistence repository traits and DTOs, grouped by aggregate (DR-0082).
//!
//! Pure port contracts live in [`accounts`], [`access`], [`documents`], and
//! [`batch`], re-exported here so adapters and tests keep stable paths.
//! Domain planning and scheduling algorithms live in
//! [`crate::services::planning`].

pub mod access;
pub mod accounts;
pub mod batch;
pub mod documents;

pub use self::access::{AccessRepository, DeleteRelationOutcome};
pub use self::accounts::{
    GroupDeletion, GroupSummary, Invitation, InvitationRepository, OnboardingRepository,
    SessionRepository, User, UserProfile, UserRepository, UserSummary, is_builtin_group,
    normalize_groups,
};
pub use self::batch::{
    DocumentBatchEntry, DocumentBatchError, DocumentBatchSource, DocumentBatchWriter,
    PlannedDocument, UploadedBlobIndex,
};
pub use self::documents::{
    AutomationSchedule, BlobKindFilter, ClientOwners, DocumentActivity, DocumentCommand,
    DocumentComment, DocumentMention, DocumentRepository, DocumentSectionChange, DocumentSummary,
    DocumentUpdate, DueAutomation, DuePollDeadline, LoadedDocument, MAX_DOCUMENT_STATE_BYTES,
    NextRun, PluginTriggerInvocation, PollDeadlineCandidate, ProjectedPollDeadline,
    ScheduledAutomation, ScheduledRun, UpdateOutcome, UploadedBlobSummary, UploadedBlobsQuery,
    UserDocumentActivity,
};
pub use super::error::{BoxError, RepositoryError, RepositoryResult};
pub use crate::auth::AccessRelation;
pub use planrs_api::{DocumentId, InvitationId, ObjectId, SubjectId, UserId};
