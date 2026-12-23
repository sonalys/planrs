use std::sync::LazyLock;

use tokio::sync::Semaphore;
const MAX_PASSWORD_BYTES: usize = 71;
const COST: u32 = if cfg!(test) { 4 } else { bcrypt::DEFAULT_COST };

#[derive(Debug, thiserror::Error)]
pub(crate) enum PasswordError {
    #[error("Password must not be empty")]
    Empty,
    #[error("Password must be at most {MAX_PASSWORD_BYTES} bytes")]
    TooLong,
    #[error("Failed to hash the password")]
    Hash(#[source] bcrypt::BcryptError),
    #[error("Password hashing did not complete")]
    Interrupted(#[source] tokio::task::JoinError),
}

impl PasswordError {
    pub(crate) fn is_caller_error(&self) -> bool {
        matches!(self, Self::Empty | Self::TooLong)
    }
}

fn check(password: &str) -> Result<(), PasswordError> {
    if password.is_empty() {
        Err(PasswordError::Empty)
    } else if password.len() > MAX_PASSWORD_BYTES {
        Err(PasswordError::TooLong)
    } else {
        Ok(())
    }
}
pub(crate) fn hash_blocking(password: &str) -> Result<String, PasswordError> {
    check(password)?;
    bcrypt::non_truncating_hash(password, COST).map_err(PasswordError::Hash)
}
static SLOTS: LazyLock<Semaphore> = LazyLock::new(|| {
    let cores = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
    Semaphore::new(cores.div_ceil(2))
});
static ABSENT_ACCOUNT_HASH: LazyLock<Option<String>> = LazyLock::new(|| {
    use rand::distr::{Alphanumeric, SampleString};
    let secret = Alphanumeric.sample_string(&mut rand::rng(), 32);
    hash_blocking(&secret).ok()
});

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, PasswordError> {
    let _slot = SLOTS.acquire().await.ok();
    tokio::task::spawn_blocking(work)
        .await
        .map_err(PasswordError::Interrupted)
}
pub(crate) async fn hash(password: String) -> Result<String, PasswordError> {
    check(&password)?;
    blocking(move || hash_blocking(&password)).await?
}
const UNUSABLE_PREFIX: &str = "!no-password!";
pub(crate) fn unusable_hash() -> String {
    use rand::distr::{Alphanumeric, SampleString};
    format!(
        "{UNUSABLE_PREFIX}{}",
        Alphanumeric.sample_string(&mut rand::rng(), 32)
    )
}
pub(crate) async fn verify(password: String, hash: Option<String>) -> bool {
    let hash = hash.filter(|hash| !hash.starts_with(UNUSABLE_PREFIX));
    blocking(move || {
        let known = hash.is_some();
        let Some(hash) = hash.or_else(|| ABSENT_ACCOUNT_HASH.clone()) else {
            return false;
        };
        let matches = bcrypt::non_truncating_verify(&password, &hash).unwrap_or(false);
        known && matches
    })
    .await
    .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use std::error::Error as _;

    use super::*;
    #[tokio::test]
    async fn a_password_verifies_only_against_its_own_hash() {
        let stored = hash("correct horse".to_string()).await.unwrap();
        assert_ne!(stored, "correct horse");
        assert!(verify("correct horse".to_string(), Some(stored.clone())).await);
        assert!(!verify("battery staple".to_string(), Some(stored)).await);
    }
    #[tokio::test]
    async fn an_absent_account_never_verifies() {
        assert!(!verify("no account has this password".to_string(), None).await);
        assert!(!verify(String::new(), None).await);
    }
    #[tokio::test]
    async fn an_account_without_a_password_never_verifies() {
        let stored = unusable_hash();
        assert_ne!(stored, unusable_hash());
        assert!(!verify(String::new(), Some(stored.clone())).await);
        assert!(!verify(stored.clone(), Some(stored.clone())).await);
        assert!(!verify("no account has this password".to_string(), Some(stored)).await);
    }
    #[tokio::test]
    async fn empty_and_overlong_passwords_are_refused() {
        assert!(matches!(
            hash(String::new()).await,
            Err(PasswordError::Empty)
        ));
        let longest = "a".repeat(MAX_PASSWORD_BYTES);
        let stored = hash(longest.clone()).await.unwrap();
        let overlong = format!("{longest}b");
        let error = hash(overlong.clone()).await.unwrap_err();
        assert!(matches!(error, PasswordError::TooLong));
        assert!(error.is_caller_error());
        assert!(!verify(overlong, Some(stored)).await);
    }
    #[test]
    fn a_hashing_failure_never_names_the_password() {
        let error = PasswordError::Hash(bcrypt::non_truncating_hash("hunter2", 99).unwrap_err());
        assert!(!error.is_caller_error());
        let cause = error.source().map_or_default(ToString::to_string);
        assert!(!format!("{error} {cause}").contains("hunter2"));
    }
}
