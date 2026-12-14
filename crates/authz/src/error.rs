use std::fmt;
pub type Result<T> = std::result::Result<T, Error>;
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    InvalidInput(String),
    InvalidModel(String),
    ResolutionTooComplex,
    Store(String),
}

impl Error {
    pub fn code(&self) -> Option<u16> {
        match self {
            Self::ResolutionTooComplex => Some(2002),
            _ => None,
        }
    }

    pub(crate) fn invalid_input(message: impl Into<String>) -> Self {
        Self::InvalidInput(message.into())
    }

    pub(crate) fn invalid_model(message: impl Into<String>) -> Self {
        Self::InvalidModel(message.into())
    }

    #[allow(dead_code)]
    pub(crate) fn store(message: impl Into<String>) -> Self {
        Self::Store(message.into())
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput(message) => write!(f, "invalid input: {message}"),
            Self::InvalidModel(message) => write!(f, "invalid model: {message}"),
            Self::ResolutionTooComplex => {
                write!(f, "resolution too complex: depth limit exceeded")
            }
            Self::Store(message) => write!(f, "tuple store error: {message}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<serde_json::Error> for Error {
    fn from(error: serde_json::Error) -> Self {
        Self::InvalidInput(error.to_string())
    }
}
