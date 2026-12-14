use crate::ports::repository::RepositoryError;
pub(super) const INTERNAL_ERROR_MESSAGE: &str = "Internal server error";
#[derive(Debug, thiserror::Error)]
pub(crate) enum HandlerError {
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
