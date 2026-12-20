use planrs_api::DocumentId;

pub type BoxError = Box<dyn std::error::Error + Send + Sync + 'static>;
pub type RepositoryResult<T> = Result<T, RepositoryError>;

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum RepositoryError {
    #[error("Username already exists")]
    UsernameTaken,
    #[error("Document id {0} is already in use")]
    DocumentIdTaken(DocumentId),
    #[error("Document is in the trash")]
    DocumentTrashed,
    #[error("At least one admin is required")]
    LastAdministrator,
    #[error("The account is already linked to another identity")]
    IdentityTaken,
    #[error("Invalid document update: {0}")]
    InvalidUpdate(String),
    #[error("The update depends on changes the server does not have")]
    MissingPredecessors,
    #[error("The server is busy validating updates")]
    ValidationBusy,
    #[error("Permissions changed while handling the document")]
    PermissionGenerationChanged,
    #[error("The document was restored to a snapshot; stale update discarded")]
    SnapshotEpochMismatch,
    #[error("{0}")]
    InvalidCommand(String),
    #[error("The document would be larger than a document may be")]
    DocumentTooLarge,
    #[error("The update writes under another editing session's identity")]
    ForeignClient,
    #[error("This repository is already added")]
    RepositoryTaken,
    #[error("The plugin's store is full")]
    PluginStorageFull,
    #[error("The plugin's store changed while the call was running")]
    PluginStorageConflict,
    #[error("The plugin background lease was lost")]
    PluginLeaseLost,
    #[error("{context}")]
    Corrupt {
        context: &'static str,
        #[source]
        source: BoxError,
    },
    #[error("{context}")]
    Storage {
        context: &'static str,
        #[source]
        source: BoxError,
    },
}

impl RepositoryError {
    pub fn storage<E: Into<BoxError>>(context: &'static str) -> impl FnOnce(E) -> Self {
        move |source| Self::Storage {
            context,
            source: source.into(),
        }
    }
    pub fn corrupt<E: Into<BoxError>>(context: &'static str) -> impl FnOnce(E) -> Self {
        move |source| Self::Corrupt {
            context,
            source: source.into(),
        }
    }
    pub fn is_caller_error(&self) -> bool {
        matches!(
            self,
            Self::UsernameTaken
                | Self::DocumentIdTaken(_)
                | Self::DocumentTrashed
                | Self::LastAdministrator
                | Self::IdentityTaken
                | Self::InvalidUpdate(_)
                | Self::MissingPredecessors
                | Self::ValidationBusy
                | Self::PermissionGenerationChanged
                | Self::SnapshotEpochMismatch
                | Self::InvalidCommand(_)
                | Self::DocumentTooLarge
                | Self::ForeignClient
                | Self::RepositoryTaken
                | Self::PluginStorageFull
                | Self::PluginStorageConflict
        )
    }
    pub fn from_update_error(error: crate::crdt::CrdtError) -> Self {
        match error {
            crate::crdt::CrdtError::MissingPredecessors => Self::MissingPredecessors,
            error => Self::InvalidUpdate(error.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::error::Error as _;

    use super::*;

    #[test]
    fn storage_and_corrupt_keep_the_cause_out_of_the_message() {
        let storage = RepositoryError::storage::<String>("Failed to lock document")(
            "connection reset".to_string(),
        );
        assert_eq!(storage.to_string(), "Failed to lock document");
        assert_eq!(
            storage.source().map(ToString::to_string).as_deref(),
            Some("connection reset")
        );
        assert!(!storage.is_caller_error());

        let corrupt =
            RepositoryError::corrupt::<String>("Stored document is invalid")("bad".to_string());
        assert_eq!(corrupt.to_string(), "Stored document is invalid");
        assert!(corrupt.source().is_some());
        assert!(!corrupt.is_caller_error());
    }

    #[test]
    fn caller_errors_keep_their_client_facing_text() {
        assert_eq!(
            RepositoryError::UsernameTaken.to_string(),
            "Username already exists"
        );
        assert_eq!(
            RepositoryError::DocumentTrashed.to_string(),
            "Document is in the trash"
        );
        for error in [
            RepositoryError::UsernameTaken,
            RepositoryError::DocumentIdTaken(DocumentId::new()),
            RepositoryError::DocumentTrashed,
            RepositoryError::LastAdministrator,
            RepositoryError::IdentityTaken,
            RepositoryError::InvalidUpdate("truncated".to_string()),
            RepositoryError::DocumentTooLarge,
            RepositoryError::ForeignClient,
            RepositoryError::RepositoryTaken,
            RepositoryError::PluginStorageFull,
            RepositoryError::MissingPredecessors,
            RepositoryError::ValidationBusy,
            RepositoryError::PermissionGenerationChanged,
            RepositoryError::InvalidCommand("shape 'task' is not defined".to_string()),
        ] {
            assert!(error.is_caller_error());
        }
    }
    #[test]
    fn a_refused_update_keeps_why_it_was_refused() {
        assert!(matches!(
            RepositoryError::from_update_error(crate::crdt::CrdtError::MissingPredecessors),
            RepositoryError::MissingPredecessors
        ));
        assert!(matches!(
            RepositoryError::from_update_error(crate::crdt::CrdtError::InvalidUpdate(
                "truncated".to_string()
            )),
            RepositoryError::InvalidUpdate(message) if message.contains("truncated")
        ));
    }
}
