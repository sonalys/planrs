//! The blob store on the local filesystem (DR-0042): one file per distinct
//! content, named by its SHA-256, in one directory.
//!
//! A body is written to `<uuid>.part` while it is hashed, and linked as
//! `<sha256>` only after all of it is written and synced, so a key never
//! names a partial file (`FR-BLOB-008`). When `<sha256>` exists already, it
//! is kept as it is, its modification time refreshed, and the new copy is
//! dropped (`FR-BLOB-009`).
//! Bytes are streamed in and out in bounded chunks (`NFR-BLOB-001`).

use crate::ports::blob_store::{
    BlobKey, BlobStore, BlobStoreError, BlobStoreResult, BlobStream, PutBlob, StoredBlob,
};
use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io,
    path::{Path, PathBuf},
    time::SystemTime,
};
use tokio::{
    fs::{self, File, OpenOptions},
    io::AsyncWriteExt,
    sync::RwLock,
};
use tokio_util::io::ReaderStream;
use uuid::Uuid;

/// How much of a blob a download reads from disk at a time.
const READ_CHUNK_BYTES: usize = 64 * 1024;
/// The suffix of a body that is still being written.
const PARTIAL_SUFFIX: &str = ".part";

pub struct FilesystemBlobStore {
    root: PathBuf,
    /// Keeps the sweep from deleting a file that an upload is just
    /// deduplicating onto. Uploads commit under the read side, so they never
    /// wait for one another; the sweep deletes each file under the write
    /// side, after checking again that it is old.
    commits: RwLock<()>,
}

fn storage(context: &'static str) -> impl FnOnce(io::Error) -> BlobStoreError {
    move |source| BlobStoreError::Storage { context, source }
}

impl FilesystemBlobStore {
    /// A store in `root`. Nothing is touched until it is used or
    /// [`prepare`](Self::prepare)d.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            commits: RwLock::new(()),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Creates the directory and proves that files can be written in it, so
    /// a server that could not keep uploads does not start (`FR-BLOB-040`).
    pub async fn prepare(&self) -> io::Result<()> {
        fs::create_dir_all(&self.root).await?;
        // Not a name the store writes, so a sweep never considers it.
        let probe = self.root.join(format!(".write-probe-{}", Uuid::now_v7()));
        fs::write(&probe, b"probe").await?;
        // Stored bytes are linked into place (`FR-BLOB-008`), so a
        // filesystem without hard links would fail every upload.
        let link = self.root.join(format!(".link-probe-{}", Uuid::now_v7()));
        let linked = fs::hard_link(&probe, &link).await;
        let _ = fs::remove_file(&link).await;
        fs::remove_file(&probe).await?;
        linked
    }

    fn blob_path(&self, key: &BlobKey) -> PathBuf {
        self.root.join(key.as_str())
    }

    /// Makes `partial`, all of whose bytes are written, the file of `key`,
    /// unless that file exists; then the existing one is marked as just
    /// stored. `partial` is left for the caller to remove either way. Returns
    /// whether the bytes were already stored.
    async fn commit(&self, file: File, partial: &Path, key: &BlobKey) -> BlobStoreResult<bool> {
        let target = self.blob_path(key);
        // Held until the file is in place or refreshed: the sweep deletes
        // under the write side, so it cannot remove `target` in between.
        let _commit = self.commits.read().await;
        if path_exists(&target).await? {
            return self.refresh(&target).await;
        }
        file.sync_all()
            .await
            .map_err(storage("Failed to sync a blob file"))?;
        drop(file);
        // A link, unlike a rename, never replaces an existing file: when two
        // uploads of the same bytes get here at once, the second finds the
        // first one's file and keeps it (`FR-BLOB-009`).
        match fs::hard_link(partial, &target).await {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                return self.refresh(&target).await;
            }
            Err(error) => return Err(storage("Failed to store a blob file")(error)),
        }
        // The new name must survive a crash once the upload is answered.
        sync_directory(&self.root)
            .await
            .map_err(storage("Failed to sync the blob directory"))?;
        Ok(false)
    }

    /// Marks stored bytes as just stored, for an upload that matched them.
    async fn refresh(&self, target: &Path) -> BlobStoreResult<bool> {
        touch(target)
            .await
            .map_err(storage("Failed to refresh a stored blob file"))?;
        Ok(true)
    }
}

async fn path_exists(path: &Path) -> BlobStoreResult<bool> {
    fs::try_exists(path)
        .await
        .map_err(storage("Failed to look up a blob file"))
}

/// Flushes a directory's entries, so a file linked into it stays after a
/// crash.
async fn sync_directory(path: &Path) -> io::Result<()> {
    File::open(path).await?.sync_all().await
}

/// Sets a file's modification time to now without changing its bytes, so
/// the sweep counts it as just stored.
async fn touch(path: &Path) -> io::Result<()> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        std::fs::File::options()
            .write(true)
            .open(path)?
            .set_modified(SystemTime::now())
    })
    .await
    .map_err(io::Error::other)?
}

/// Writes `body` to `file`, counting and hashing it.
async fn write_body(
    file: &mut File,
    body: &mut BlobStream,
    limit: u64,
) -> BlobStoreResult<(BlobKey, u64)> {
    let mut size: u64 = 0;
    let mut hasher = Sha256::new();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(BlobStoreError::Body)?;
        size = size.saturating_add(chunk.len() as u64);
        if size > limit {
            return Err(BlobStoreError::TooLarge { limit });
        }
        hasher.update(&chunk);
        file.write_all(&chunk)
            .await
            .map_err(storage("Failed to write a blob file"))?;
    }
    file.flush()
        .await
        .map_err(storage("Failed to write a blob file"))?;
    Ok((BlobKey::from_sha256(&hasher.finalize()), size))
}

/// Removes a partial file. A file left behind is swept later.
async fn discard_partial(path: &Path) {
    if let Err(error) = fs::remove_file(path).await
        && error.kind() != io::ErrorKind::NotFound
    {
        tracing::warn!(
            error = &error as &dyn std::error::Error,
            "Failed to remove a partial blob file"
        );
    }
}

/// A file the store wrote, by its name.
enum StoredFile {
    /// Stored bytes.
    Blob(BlobKey),
    /// A body that was still being written.
    Partial,
}

/// What a file in the store directory is, by its name; `None` for a file the
/// store did not write.
fn stored_file(name: &str) -> Option<StoredFile> {
    match name.strip_suffix(PARTIAL_SUFFIX) {
        // Only the spelling the store writes.
        Some(stem) => Uuid::parse_str(stem)
            .ok()
            .filter(|uuid| uuid.hyphenated().to_string() == stem)
            .map(|_| StoredFile::Partial),
        None => BlobKey::parse(name).map(StoredFile::Blob),
    }
}

/// When a file was last written, if it is a regular file. Links are not
/// followed: only files the store wrote count.
async fn file_modified(path: &Path) -> Option<SystemTime> {
    let metadata = fs::symlink_metadata(path).await.ok()?;
    if metadata.is_file() {
        metadata.modified().ok()
    } else {
        None
    }
}

#[async_trait::async_trait]
impl BlobStore for FilesystemBlobStore {
    #[tracing::instrument(name = "blob_store.put", skip_all)]
    async fn put(&self, mut body: BlobStream, limit: u64) -> BlobStoreResult<PutBlob> {
        fs::create_dir_all(&self.root)
            .await
            .map_err(storage("Failed to create the blob directory"))?;
        let partial = self
            .root
            .join(format!("{}{PARTIAL_SUFFIX}", Uuid::now_v7()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&partial)
            .await
            .map_err(storage("Failed to create a blob file"))?;
        let committed = match write_body(&mut file, &mut body, limit).await {
            Ok((key, size)) => {
                self.commit(file, &partial, &key)
                    .await
                    .map(|deduplicated| PutBlob {
                        key,
                        size,
                        deduplicated,
                    })
            }
            Err(error) => {
                drop(file);
                Err(error)
            }
        };
        // Linked into place, matched, or failed: the partial file has served
        // its purpose either way.
        discard_partial(&partial).await;
        committed
    }

    #[tracing::instrument(name = "blob_store.get", skip_all)]
    async fn get(&self, key: &BlobKey) -> BlobStoreResult<Option<StoredBlob>> {
        let file = match File::open(self.blob_path(key)).await {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(storage("Failed to open a blob file")(error)),
        };
        let size = file
            .metadata()
            .await
            .map_err(storage("Failed to read a blob file's size"))?
            .len();
        Ok(Some(StoredBlob {
            size,
            body: Box::pin(ReaderStream::with_capacity(file, READ_CHUNK_BYTES)),
        }))
    }

    #[tracing::instrument(name = "blob_store.sweep", skip_all)]
    async fn sweep(&self, older_than: SystemTime, keep: &HashSet<BlobKey>) -> BlobStoreResult<u64> {
        let mut entries = match fs::read_dir(&self.root).await {
            Ok(entries) => entries,
            // Nothing was ever stored.
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
            Err(error) => return Err(storage("Failed to list the blob directory")(error)),
        };
        let mut removed = 0;
        while let Some(entry) = entries
            .next_entry()
            .await
            .map_err(storage("Failed to list the blob directory"))?
        {
            let name = entry.file_name();
            let Some(kind) = name.to_str().and_then(stored_file) else {
                continue;
            };
            if matches!(&kind, StoredFile::Blob(key) if keep.contains(key)) {
                continue;
            }
            let path = entry.path();
            let is_old = |modified: Option<SystemTime>| modified.is_some_and(|at| at < older_than);
            if !is_old(file_modified(&path).await) {
                continue;
            }
            // Again under the write side: an upload that deduplicated onto
            // this file since has made it young.
            let _sweep = self.commits.write().await;
            if !is_old(file_modified(&path).await) {
                continue;
            }
            match fs::remove_file(&path).await {
                Ok(()) => removed += 1,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                // One file that cannot go must not keep the others.
                Err(error) => tracing::warn!(
                    error = &error as &dyn std::error::Error,
                    "Failed to delete an unreferenced blob file"
                ),
            }
        }
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use futures_util::stream;
    use std::time::Duration;

    const HOUR: Duration = Duration::from_hours(1);

    /// A store in a directory of its own, removed when the test ends.
    struct TempStore {
        store: FilesystemBlobStore,
    }

    impl TempStore {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("planrs-blob-store-{}", Uuid::now_v7()));
            Self {
                store: FilesystemBlobStore::new(root),
            }
        }

        fn files(&self) -> Vec<String> {
            let Ok(entries) = std::fs::read_dir(self.store.root()) else {
                return Vec::new();
            };
            let mut names = entries
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect::<Vec<_>>();
            names.sort();
            names
        }

        fn age(&self, name: &str, age: Duration) {
            std::fs::File::options()
                .write(true)
                .open(self.store.root().join(name))
                .unwrap()
                .set_modified(SystemTime::now() - age)
                .unwrap();
        }

        fn modified(&self, name: &str) -> SystemTime {
            std::fs::metadata(self.store.root().join(name))
                .unwrap()
                .modified()
                .unwrap()
        }

        /// Writes a file directly and dates it `age` in the past.
        fn file_aged(&self, name: &str, age: Duration) {
            std::fs::create_dir_all(self.store.root()).unwrap();
            std::fs::write(self.store.root().join(name), b"bytes").unwrap();
            self.age(name, age);
        }

        async fn put(&self, chunks: Vec<io::Result<&'static [u8]>>) -> BlobStoreResult<PutBlob> {
            self.store.put(body(chunks), 1024).await
        }
    }

    impl Drop for TempStore {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.store.root());
        }
    }

    fn body(chunks: Vec<io::Result<&'static [u8]>>) -> BlobStream {
        Box::pin(stream::iter(
            chunks
                .into_iter()
                .map(|chunk| chunk.map(Bytes::from_static)),
        ))
    }

    async fn read_all(blob: StoredBlob) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut stream = blob.body;
        while let Some(chunk) = stream.next().await {
            bytes.extend_from_slice(&chunk.unwrap());
        }
        bytes
    }

    /// `sha256("hello world")`.
    const HELLO_WORLD: &str = "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9";

    // FR-BLOB-007, FR-BLOB-008, NFR-BLOB-001
    #[tokio::test]
    async fn bytes_are_stored_under_their_sha256() {
        let temp = TempStore::new();
        let stored = temp.put(vec![Ok(b"hello "), Ok(b"world")]).await.unwrap();
        assert_eq!(
            stored,
            PutBlob {
                key: BlobKey::parse(HELLO_WORLD).unwrap(),
                size: 11,
                deduplicated: false,
            }
        );
        // No partial file is left beside it.
        assert_eq!(temp.files(), vec![HELLO_WORLD.to_string()]);

        let blob = temp.store.get(&stored.key).await.unwrap().unwrap();
        assert_eq!(blob.size, 11);
        assert_eq!(read_all(blob).await, b"hello world");
    }

    // FR-BLOB-007, FR-BLOB-009, FR-BLOB-030
    #[tokio::test]
    async fn equal_bytes_are_stored_once_and_marked_as_just_stored() {
        let temp = TempStore::new();
        let first = temp.put(vec![Ok(b"hello world")]).await.unwrap();
        temp.age(HELLO_WORLD, 2 * HOUR);
        let aged = temp.modified(HELLO_WORLD);

        let second = temp.put(vec![Ok(b"hello "), Ok(b"world")]).await.unwrap();
        assert_eq!(second.key, first.key);
        assert_eq!(second.size, 11);
        assert!(second.deduplicated);
        assert_eq!(temp.files(), vec![HELLO_WORLD.to_string()]);
        // Refreshed, so a sweep running now keeps it for the new upload.
        assert!(temp.modified(HELLO_WORLD) > aged + HOUR);
        let removed = temp
            .store
            .sweep(SystemTime::now() - HOUR, &HashSet::new())
            .await
            .unwrap();
        assert_eq!(removed, 0);

        let blob = temp.store.get(&first.key).await.unwrap().unwrap();
        assert_eq!(read_all(blob).await, b"hello world");
    }

    // NFR-BLOB-001
    #[tokio::test]
    async fn a_large_blob_is_read_back_in_bounded_chunks() {
        let temp = TempStore::new();
        let bytes = vec![7_u8; READ_CHUNK_BYTES * 3 + 5];
        let stored = temp
            .store
            .put(
                Box::pin(stream::iter(vec![Ok(Bytes::from(bytes.clone()))])),
                u64::MAX,
            )
            .await
            .unwrap();
        assert_eq!(stored.size, bytes.len() as u64);
        let mut stream = temp.store.get(&stored.key).await.unwrap().unwrap().body;
        let mut total = 0;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.unwrap();
            assert!(chunk.len() <= READ_CHUNK_BYTES);
            total += chunk.len();
        }
        assert_eq!(total, bytes.len());
    }

    // FR-BLOB-008
    #[tokio::test]
    async fn a_body_over_the_limit_leaves_nothing() {
        let temp = TempStore::new();
        let error = temp
            .store
            .put(body(vec![Ok(b"12345"), Ok(b"6789")]), 8)
            .await
            .unwrap_err();
        assert!(
            matches!(error, BlobStoreError::TooLarge { limit: 8 }),
            "{error:?}"
        );
        assert!(temp.files().is_empty(), "{:?}", temp.files());

        // Exactly the limit is accepted.
        let stored = temp
            .store
            .put(body(vec![Ok(b"1234"), Ok(b"5678")]), 8)
            .await
            .unwrap();
        assert_eq!(stored.size, 8);
    }

    // FR-BLOB-008
    #[tokio::test]
    async fn a_failing_body_leaves_nothing() {
        let temp = TempStore::new();
        let error = temp
            .put(vec![
                Ok(b"partial"),
                Err(io::Error::other("connection reset")),
            ])
            .await
            .unwrap_err();
        assert!(matches!(error, BlobStoreError::Body(_)), "{error:?}");
        assert!(temp.files().is_empty(), "{:?}", temp.files());
    }

    #[tokio::test]
    async fn missing_keys_read_as_none() {
        let temp = TempStore::new();
        let key = BlobKey::parse(HELLO_WORLD).unwrap();
        assert!(temp.store.get(&key).await.unwrap().is_none());
    }

    #[test]
    fn keys_have_one_spelling() {
        assert!(BlobKey::parse(HELLO_WORLD).is_some());
        assert!(BlobKey::parse(&HELLO_WORLD.to_uppercase()).is_none());
        assert!(BlobKey::parse(&HELLO_WORLD[1..]).is_none());
        assert!(BlobKey::parse(&format!("{HELLO_WORLD}0")).is_none());
        assert!(BlobKey::parse(&HELLO_WORLD.replace('b', "g")).is_none());
        assert!(BlobKey::parse(&Uuid::now_v7().to_string()).is_none());
    }

    // FR-BLOB-040
    #[tokio::test]
    async fn prepare_creates_a_writable_directory_and_leaves_it_empty() {
        let temp = TempStore::new();
        temp.store.prepare().await.unwrap();
        assert!(temp.store.root().is_dir());
        assert!(temp.files().is_empty());

        // A path that is a file cannot be a blob directory.
        let file = TempStore::new();
        std::fs::write(file.store.root(), b"not a directory").unwrap();
        assert!(file.store.prepare().await.is_err());
        std::fs::remove_file(file.store.root()).unwrap();
    }

    // FR-BLOB-030
    #[tokio::test]
    async fn sweep_removes_old_orphans_and_partials_and_keeps_the_rest() {
        let temp = TempStore::new();
        let digest = |seed: u8| BlobKey::from_sha256(&Sha256::digest([seed]));
        let referenced_old = digest(1);
        let orphan_old = digest(2);
        let orphan_young = digest(3);
        let partial_old = format!("{}.part", Uuid::now_v7());
        let partial_young = format!("{}.part", Uuid::now_v7());
        temp.file_aged(referenced_old.as_str(), 2 * HOUR);
        temp.file_aged(orphan_old.as_str(), 2 * HOUR);
        temp.file_aged(orphan_young.as_str(), Duration::ZERO);
        temp.file_aged(&partial_old, 2 * HOUR);
        temp.file_aged(&partial_young, Duration::ZERO);
        // Files the store did not write are never touched.
        let uppercase = orphan_old.as_str().to_uppercase();
        let foreign_part = format!("{}.part", orphan_old.as_str());
        for name in ["README", uppercase.as_str(), foreign_part.as_str()] {
            temp.file_aged(name, 2 * HOUR);
        }

        let keep = HashSet::from([referenced_old.clone()]);
        let removed = temp
            .store
            .sweep(SystemTime::now() - HOUR, &keep)
            .await
            .unwrap();
        assert_eq!(removed, 2);
        let mut expected = vec![
            referenced_old.to_string(),
            orphan_young.to_string(),
            partial_young,
            "README".to_string(),
            uppercase,
            foreign_part,
        ];
        expected.sort();
        assert_eq!(temp.files(), expected);
    }

    #[tokio::test]
    async fn sweep_of_a_missing_directory_removes_nothing() {
        let temp = TempStore::new();
        let removed = temp
            .store
            .sweep(SystemTime::now(), &HashSet::new())
            .await
            .unwrap();
        assert_eq!(removed, 0);
    }
}
