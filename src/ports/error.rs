//! The error every repository port returns.
//!
//! Adapters keep their own error types (a database driver's, a decoder's) out
//! of the port signatures: the cause travels as a boxed `source`, and callers
//! branch on the variant instead of on message text.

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
    /// The change would leave no live account whose role administers the
    /// workspace.
    #[error("At least one admin is required")]
    LastAdministrator,
    /// The account already has an identity from that provider, or the
    /// identity already belongs to another live account (`FR-OIDC-020`).
    #[error("The account is already linked to another identity")]
    IdentityTaken,
    /// A client-supplied CRDT update does not decode or apply.
    #[error("Invalid document update: {0}")]
    InvalidUpdate(String),
    /// A client-supplied CRDT update builds on changes the stored document
    /// does not have. Nothing was stored; the client may send it again once
    /// it has sent what it depends on (`FR-COLLAB-021`).
    #[error("The update depends on changes the server does not have")]
    MissingPredecessors,
    /// A client's document command the document refused, such as a value
    /// of the wrong type for its section. Nothing was stored; the text is
    /// the document's reason.
    #[error("{0}")]
    InvalidCommand(String),
    /// A client's change would make the document's stored state larger
    /// than the server can send a subscriber (`FR-COLLAB-022`). Nothing was
    /// stored.
    #[error("The document would be larger than a document may be")]
    DocumentTooLarge,
    /// A client's update adds items under a CRDT client id that another
    /// member, or nobody, writes under (`FR-COLLAB-024`). Nothing was
    /// stored.
    #[error("The update writes under another editing session's identity")]
    ForeignClient,
    /// Another plugin installation has the alias (`FR-PLUGIN-014`).
    #[error("Another installation has this alias")]
    PluginAliasTaken,
    /// The plugin index is already added (`FR-PLUGIN-002`).
    #[error("This index is already added")]
    PluginIndexTaken,
    /// A plugin call's writes would make its installation's store larger
    /// than its limit; nothing was written (`FR-PLUGIN-056`,
    /// `FR-PLUGIN-057`).
    #[error("The plugin's store is full")]
    PluginStorageFull,
    /// Stored data failed to decode; a bug or corruption, never the caller's
    /// fault.
    #[error("{context}")]
    Corrupt {
        context: &'static str,
        #[source]
        source: BoxError,
    },
    /// The backing store failed.
    #[error("{context}")]
    Storage {
        context: &'static str,
        #[source]
        source: BoxError,
    },
}

impl RepositoryError {
    /// Wraps a backing-store failure, for `map_err`:
    /// `.map_err(RepositoryError::storage("Failed to lock document"))`.
    pub fn storage<E: Into<BoxError>>(context: &'static str) -> impl FnOnce(E) -> Self {
        move |source| Self::Storage {
            context,
            source: source.into(),
        }
    }

    /// Wraps a failure to decode stored data, for `map_err`.
    pub fn corrupt<E: Into<BoxError>>(context: &'static str) -> impl FnOnce(E) -> Self {
        move |source| Self::Corrupt {
            context,
            source: source.into(),
        }
    }

    /// True when the caller caused the error and its `Display` text is safe
    /// to show them. Everything else may describe the store's internals.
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
                | Self::InvalidCommand(_)
                | Self::DocumentTooLarge
                | Self::ForeignClient
                | Self::PluginAliasTaken
                | Self::PluginIndexTaken
                | Self::PluginStorageFull
        )
    }

    /// The error for a client-supplied update the document refused: one
    /// missing its predecessors keeps its own variant (`FR-COLLAB-021`),
    /// any other is invalid.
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
            RepositoryError::PluginAliasTaken,
            RepositoryError::PluginIndexTaken,
            RepositoryError::PluginStorageFull,
            RepositoryError::MissingPredecessors,
            RepositoryError::InvalidCommand("shape 'task' is not defined".to_string()),
        ] {
            assert!(error.is_caller_error());
        }
    }

    // FR-COLLAB-021: an update missing its predecessors is told apart from
    // an invalid one.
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
