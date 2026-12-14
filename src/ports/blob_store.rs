use bytes::Bytes;
use futures_util::Stream;
use std::{collections::HashSet, fmt, io, pin::Pin, time::SystemTime};
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct BlobKey(String);

impl BlobKey {
    pub const LENGTH: usize = 64;
    pub fn parse(value: &str) -> Option<Self> {
        (value.len() == Self::LENGTH
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
        .then(|| Self(value.to_string()))
    }
    pub fn from_sha256(digest: &[u8]) -> Self {
        use std::fmt::Write as _;
        debug_assert_eq!(digest.len() * 2, Self::LENGTH);
        let hex = digest
            .iter()
            .fold(String::with_capacity(Self::LENGTH), |mut output, byte| {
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
pub type BlobStream = Pin<Box<dyn Stream<Item = io::Result<Bytes>> + Send>>;
pub struct StoredBlob {
    pub size: u64,
    pub body: BlobStream,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PutBlob {
    pub key: BlobKey,
    pub size: u64,
    pub deduplicated: bool,
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum BlobStoreError {
    #[error("The blob exceeds the limit of {limit} bytes")]
    TooLarge { limit: u64 },
    #[error("The blob body could not be read")]
    Body(#[source] io::Error),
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
    async fn put(&self, body: BlobStream, limit: u64) -> BlobStoreResult<PutBlob>;
    async fn get(&self, key: &BlobKey) -> BlobStoreResult<Option<StoredBlob>>;
    async fn sweep(&self, older_than: SystemTime, keep: &HashSet<BlobKey>) -> BlobStoreResult<u64>;
}
