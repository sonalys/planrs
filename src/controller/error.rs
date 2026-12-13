//! Errors as handlers see them, and what of them a client is told.

use crate::ports::repository::RepositoryError;

/// What a client is told when a request fails for a reason that is not
/// theirs. The cause goes to the log, never to the response.
pub(super) const INTERNAL_ERROR_MESSAGE: &str = "Internal server error";

/// Why a controller helper failed.
#[derive(Debug, thiserror::Error)]
pub(crate) enum HandlerError {
    /// Text written for the client: a validation message, a refusal, or a
    /// transport failure of their own connection.
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Repository(#[from] RepositoryError),
}

impl From<String> for HandlerError {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

impl HandlerError {
    /// The one rule for showing a failure to a client: an error the caller
    /// caused is shown as it reads; any other repository error is logged once
    /// and replaced by a generic message.
    pub(crate) fn into_client_message(self) -> String {
        match self {
            Self::Message(message) => message,
            Self::Repository(error) if error.is_caller_error() => error.to_string(),
            Self::Repository(error) => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Repository request failed"
                );
                INTERNAL_ERROR_MESSAGE.to_string()
            }
        }
    }
}

/// [`HandlerError::into_client_message`] for anything that converts to one.
pub(crate) fn client_message(error: impl Into<HandlerError>) -> String {
    error.into().into_client_message()
}

#[derive(Debug)]
pub(crate) enum ServiceError {
    BadRequest(String),
    Forbidden,
    NotFound,
    Backend,
}

impl ServiceError {
    pub(super) fn message(self) -> String {
        match self {
            Self::BadRequest(message) => message,
            Self::Forbidden => "Forbidden".to_string(),
            Self::NotFound => "Not found".to_string(),
            Self::Backend => "Internal error".to_string(),
        }
    }
}

/// Structured controller error returned by GraphQL-backed operations.
#[derive(Debug)]
pub(super) enum ApiOpError {
    BadRequest(String),
    Forbidden(String),
    NotFound(String),
    Conflict(String),
    UnprocessableEntity(String),
    PluginsOff,
    Problems {
        message: String,
        problems: Vec<(String, String)>,
    },
    Internal(String),
}

impl From<ServiceError> for ApiOpError {
    fn from(error: ServiceError) -> Self {
        match error {
            ServiceError::BadRequest(message) => Self::BadRequest(message),
            ServiceError::Forbidden => Self::Forbidden("Forbidden".to_string()),
            ServiceError::NotFound => Self::NotFound("Not found".to_string()),
            ServiceError::Backend => Self::Internal("Internal error".to_string()),
        }
    }
}

/// A failed dependency of a workspace service. An error the caller caused
/// keeps its text; anything else is logged and reported as a backend failure.
pub(crate) fn service_backend(error: impl Into<HandlerError>) -> ServiceError {
    match error.into() {
        HandlerError::Repository(error) if error.is_caller_error() => {
            ServiceError::BadRequest(error.to_string())
        }
        error => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Workspace service failed"
            );
            ServiceError::Backend
        }
    }
}
