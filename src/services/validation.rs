use std::{
    num::NonZeroUsize,
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};

use tokio::sync::Semaphore;

#[cfg(test)]
use crate::crdt::decode_update;
#[cfg(test)]
use crate::ports::repository::RepositoryResult;
use crate::{
    crdt::{update_hash_id, update_id},
    ports::repository::RepositoryError,
};

pub(crate) const DEFAULT_VALIDATION_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("The server is busy validating updates")]
pub(crate) struct ValidationBusy;

impl From<ValidationBusy> for RepositoryError {
    fn from(_: ValidationBusy) -> Self {
        Self::ValidationBusy
    }
}

pub(crate) struct ValidationPool {
    permits: Arc<Semaphore>,
    timeout: Duration,
}

impl ValidationPool {
    pub(crate) fn global() -> &'static Self {
        static POOL: OnceLock<ValidationPool> = OnceLock::new();
        POOL.get_or_init(|| {
            let permits = std::thread::available_parallelism().map_or(4, NonZeroUsize::get);
            Self::new(permits, DEFAULT_VALIDATION_TIMEOUT)
        })
    }

    pub(crate) fn new(permits: usize, timeout: Duration) -> Self {
        Self {
            permits: Arc::new(Semaphore::new(permits.max(1))),
            timeout,
        }
    }

    pub(crate) async fn run<T, F>(&self, work: F) -> Result<T, ValidationBusy>
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        let deadline = Instant::now() + self.timeout;
        let permit = tokio::time::timeout(self.timeout, self.permits.clone().acquire_owned())
            .await
            .map_err(|_| ValidationBusy)?
            .map_err(|_| ValidationBusy)?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            drop(permit);
            return Err(ValidationBusy);
        }
        let handle = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            work()
        });
        tokio::time::timeout(remaining, handle)
            .await
            .map_err(|_| ValidationBusy)?
            .map_err(|_| ValidationBusy)
    }

    #[cfg(test)]
    pub(crate) async fn validate_update(&self, bytes: Vec<u8>) -> RepositoryResult<()> {
        self.run(move || decode_update(&bytes).map(|_| ()))
            .await
            .map_err(RepositoryError::from)?
            .map_err(RepositoryError::from_update_error)
    }

    pub(crate) async fn update_id(&self, bytes: Vec<u8>) -> Result<String, ValidationBusy> {
        self.run(move || update_id(&bytes).unwrap_or_else(|_| update_hash_id(&bytes)))
            .await
    }

    #[cfg(test)]
    fn available_permits(&self) -> usize {
        self.permits.available_permits()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crdt::CrdtDocument;
    use serde_json::json;
    use std::sync::mpsc;

    fn sample_update() -> Vec<u8> {
        let mut document = CrdtDocument::new();
        document.enable_update_recording();
        document.set_property("title", &json!("Hello")).unwrap();
        document.take_recorded_update().unwrap()
    }

    #[tokio::test]
    async fn validates_updates_and_computes_ids_on_blocking_pool() {
        let pool = ValidationPool::new(2, Duration::from_secs(2));
        let valid = sample_update();
        pool.validate_update(valid.clone()).await.unwrap();

        let id = pool.update_id(valid).await.unwrap();
        assert!(id.contains(':'));

        let bad = pool.validate_update(b"not-a-valid-update".to_vec()).await;
        assert!(matches!(bad, Err(RepositoryError::InvalidUpdate(_))));

        let bad_id = pool
            .update_id(b"not-a-valid-update".to_vec())
            .await
            .unwrap();
        assert!(bad_id.starts_with("h:"));
    }

    #[tokio::test]
    async fn enforces_concurrency_cap_and_holds_permit_past_timeout() {
        let pool = Arc::new(ValidationPool::new(1, Duration::from_millis(60)));
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();

        let first_pool = Arc::clone(&pool);
        let first = tokio::spawn(async move {
            first_pool
                .run(move || {
                    let _ = started_tx.send(());
                    let _ = release_rx.recv();
                    42usize
                })
                .await
        });

        tokio::task::spawn_blocking(move || started_rx.recv().unwrap())
            .await
            .unwrap();
        assert_eq!(pool.available_permits(), 0);

        let second = pool.validate_update(sample_update()).await;
        assert!(matches!(second, Err(RepositoryError::ValidationBusy)));

        let first_result = first.await.unwrap();
        assert_eq!(first_result, Err(ValidationBusy));
        assert_eq!(pool.available_permits(), 0);

        let _ = release_tx.send(());
        for _ in 0..50 {
            if pool.available_permits() == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(pool.available_permits(), 1);
        assert!(pool.validate_update(sample_update()).await.is_ok());
    }
}
