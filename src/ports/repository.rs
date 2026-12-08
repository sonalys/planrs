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

pub use self::access::AccessRepository;
pub use self::accounts::{
    Invitation, InvitationRepository, OnboardingRepository, RoleDeletion, RoleSummary,
    SessionRepository, User, UserProfile, UserRepository, UserSummary,
};
pub use self::batch::{
    DocumentBatchEntry, DocumentBatchError, DocumentBatchSource, DocumentBatchWriter,
    PlannedDocument,
};
pub use self::documents::{
    AutomationSchedule, ClientOwners, DocumentActivity, DocumentCommand, DocumentMention,
    DocumentRepository, DocumentSectionChange, DocumentSummary, DocumentUpdate, DueAutomation,
    LoadedDocument, MAX_DOCUMENT_STATE_BYTES, NextRun, ScheduledAutomation, ScheduledRun,
    UpdateOutcome, UserDocumentActivity,
};
pub use super::error::{BoxError, RepositoryError, RepositoryResult};
pub use crate::auth::AccessRelation;
pub use planrs_api::{DocumentId, InvitationId, ObjectId, SubjectId, UserId};

// Transitional crate-internal re-exports for storage adapters (`postgres.rs`
// and `memory.rs`) until Wave B4 migrates their imports directly to
// `crate::services::planning`. Keep the public surface above pure traits/DTOs.
#[cfg(test)]
pub(crate) use crate::services::planning::{claim_clients, scheduled_automations};
pub(crate) use crate::services::planning::{
    clone_properties, learnt_schedule, next_scheduled_run, plan_batch_document, reread_schedule,
    tagged_members, whole_milliseconds,
};
