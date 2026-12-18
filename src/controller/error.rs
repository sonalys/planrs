use crate::ports::repository::RepositoryError;
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
pub(super) const INTERNAL_ERROR_MESSAGE: &str = "Internal server error";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ApiErrorCode {
    SessionExpired,
    Unauthenticated,
    InvalidCredentials,
    Forbidden,
    BadRequest,
    NotFound,
    Conflict,
    Internal,
}

impl ApiErrorCode {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::SessionExpired => "SESSION_EXPIRED",
            Self::Unauthenticated => "UNAUTHENTICATED",
            Self::InvalidCredentials => "INVALID_CREDENTIALS",
            Self::Forbidden => "FORBIDDEN",
            Self::BadRequest => "BAD_REQUEST",
            Self::NotFound => "NOT_FOUND",
            Self::Conflict => "CONFLICT",
            Self::Internal => "INTERNAL",
        }
    }
}

#[derive(serde::Serialize)]
struct PlanrsErrorBody<'a> {
    planrs_error: bool,
    code: &'a str,
    error: String,
}

pub(crate) fn api_error_response(
    status: StatusCode,
    code: ApiErrorCode,
    message: impl Into<String>,
) -> Response {
    (
        status,
        Json(PlanrsErrorBody {
            planrs_error: true,
            code: code.as_str(),
            error: message.into(),
        }),
    )
        .into_response()
}

#[derive(Debug)]
pub(crate) struct HttpApiError {
    status: StatusCode,
    code: ApiErrorCode,
    message: String,
}

impl HttpApiError {
    pub(crate) fn new(status: StatusCode, code: ApiErrorCode, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }

    pub(crate) fn unauthenticated() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            ApiErrorCode::Unauthenticated,
            "Authentication required",
        )
    }

    pub(crate) fn forbidden(message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, ApiErrorCode::Forbidden, message)
    }

    #[cfg(test)]
    pub(crate) const fn status(&self) -> StatusCode {
        self.status
    }
}

impl From<(StatusCode, String)> for HttpApiError {
    fn from((status, message): (StatusCode, String)) -> Self {
        let code = match status {
            StatusCode::UNAUTHORIZED => ApiErrorCode::Unauthenticated,
            StatusCode::FORBIDDEN => ApiErrorCode::Forbidden,
            StatusCode::BAD_REQUEST => ApiErrorCode::BadRequest,
            StatusCode::NOT_FOUND => ApiErrorCode::NotFound,
            StatusCode::CONFLICT => ApiErrorCode::Conflict,
            _ => ApiErrorCode::Internal,
        };
        Self::new(status, code, message)
    }
}

impl IntoResponse for HttpApiError {
    fn into_response(self) -> Response {
        api_error_response(self.status, self.code, self.message)
    }
}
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
