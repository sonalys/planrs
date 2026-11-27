use std::fmt;

/// Result type used throughout the crate.
pub type Result<T> = std::result::Result<T, Error>;

/// Authorization engine errors.
///
/// A denied permission is *not* an error: checks return `Ok(false)`.
/// Errors describe malformed input, an invalid model, a broken store, or a
/// resolution that exceeded the configured depth limit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// A model, tuple, or object string could not be parsed.
    InvalidInput(String),
    /// The model is structurally invalid.
    InvalidModel(String),
    /// Resolution exceeded the step limit.
    ResolutionTooComplex,
    /// The underlying tuple store failed.
    Store(String),
}

impl Error {
    /// Compatibility code used by the SQL-shaped API.
    ///
    /// * `2002` — resolution too complex.
    /// * `2003` — relation exists but is not exposed (never raised here;
    ///   exposure is a deployment concern, not a model concern).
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

/// A validation error carrying an OpenFGA-compatible error code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidationError {
    pub code: u16,
    pub message: String,
}

impl ValidationError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            code: 2000,
            message: message.into(),
        }
    }
}

impl fmt::Display for ValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ValidationError {}

impl From<ValidationError> for Error {
    fn from(error: ValidationError) -> Self {
        Self::InvalidInput(error.message)
    }
}
