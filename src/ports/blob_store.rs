//! Where blob bytes are kept (DR-0042, `FR-BLOB-007`). The metadata of a
//! blob is a document; this port only stores and returns bytes, keyed by
//! their content.

use bytes::Bytes;
use futures_util::Stream;
use std::{collections::HashSet, fmt, io, pin::Pin, time::SystemTime};

/// The key bytes are stored under: their SHA-256 digest as 64 lowercase hex
/// digits. Equal bytes have one key, and the bytes under a key never change
/// (`FR-BLOB-007`, `FR-BLOB-009`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct BlobKey(String);

impl BlobKey {
    /// The number of hex digits in a key.
    pub const LENGTH: usize = 64;

    /// A key in its one valid spelling, or `None`.
    pub fn parse(value: &str) -> Option<Self> {
        (value.len() == Self::LENGTH
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
        .then(|| Self(value.to_string()))
    }

    /// The key of a SHA-256 digest (32 bytes).
    pub fn from_sha256(digest: &[u8]) -> Self {
        use std::fmt::Write as _;
        debug_assert_eq!(digest.len() * 2, Self::LENGTH);
        // Lowercase hex, as `planrs_auth::sha256_hex` writes digests.
        let hex = digest
            .iter()
            .fold(String::with_capacity(Self::LENGTH), |mut output, byte| {
                // Writing to a `String` cannot fail.
                let _ = write!(output, "{byte:02x}");
                output
            });
        Self(hex)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for BlobKey {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

/// Blob bytes as they arrive or leave, in chunks.
pub type BlobStream = Pin<Box<dyn Stream<Item = io::Result<Bytes>> + Send>>;

/// A stored blob opened for reading.
pub struct StoredBlob {
    pub size: u64,
    pub body: BlobStream,
}

/// What storing a body did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PutBlob {
    pub key: BlobKey,
    pub size: u64,
    /// The store already held these bytes; they were kept as they were.
    pub deduplicated: bool,
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum BlobStoreError {
    /// The body grew beyond the limit; nothing was kept.
    #[error("The blob exceeds the limit of {limit} bytes")]
    TooLarge { limit: u64 },
    /// The incoming body failed before it ended; nothing was kept.
    #[error("The blob body could not be read")]
    Body(#[source] io::Error),
    /// The store itself failed.
    #[error("{context}")]
    Storage {
        context: &'static str,
        #[source]
        source: io::Error,
    },
}

pub type BlobStoreResult<T> = Result<T, BlobStoreError>;

#[async_trait::async_trait]
pub trait BlobStore: Send + Sync {
    /// Stores `body` under the key of its content and says what it did.
    /// Bytes become readable under their key only once all of them are
    /// stored: a body that fails or grows beyond `limit` leaves nothing
    /// (`FR-BLOB-008`). Bytes already stored under that key are kept as
    /// they are, never rewritten (`FR-BLOB-009`), and count as just stored
    /// for [`sweep`](Self::sweep).
    async fn put(&self, body: BlobStream, limit: u64) -> BlobStoreResult<PutBlob>;
    /// Opens the bytes stored under `key`, or `None` when there are none.
    async fn get(&self, key: &BlobKey) -> BlobStoreResult<Option<StoredBlob>>;
    /// Deletes stored bytes whose key is not in `keep`, and partially written
    /// bodies, when they were last stored before `older_than`; returns how
    /// many were deleted (`FR-BLOB-030`).
    async fn sweep(&self, older_than: SystemTime, keep: &HashSet<BlobKey>) -> BlobStoreResult<u64>;
}
