//! Password hashing and verification.
//!
//! bcrypt is deliberately slow, so none of it runs on the async runtime: every
//! hash and verification is a blocking task, and a semaphore bounds how many
//! run at once. Login, setup, and invitation acceptance are reachable without
//! a session; without the bound a burst of them would occupy every core.

use std::sync::LazyLock;

use tokio::sync::Semaphore;

/// bcrypt reads 72 bytes of key, the last of which is the terminator it
/// appends, so this is the longest password it hashes in full. A longer one
/// is refused instead of being silently cut, so two different long passwords
/// never open the same account.
const MAX_PASSWORD_BYTES: usize = 71;

/// Tests hash constantly and gain nothing from a production work factor.
const COST: u32 = if cfg!(test) { 4 } else { bcrypt::DEFAULT_COST };

#[derive(Debug, thiserror::Error)]
pub(super) enum PasswordError {
    #[error("Password must not be empty")]
    Empty,
    #[error("Password must be at most {MAX_PASSWORD_BYTES} bytes")]
    TooLong,
    /// The message never includes the password.
    #[error("Failed to hash the password")]
    Hash(#[source] bcrypt::BcryptError),
    #[error("Password hashing did not complete")]
    Interrupted(#[source] tokio::task::JoinError),
}

impl PasswordError {
    /// True when the password itself is unacceptable and the message is meant
    /// for the person who chose it.
    pub(super) fn is_caller_error(&self) -> bool {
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

/// Hashes on the calling thread. For callers that are already off the async
/// runtime; request handlers use [`hash`].
pub(super) fn hash_blocking(password: &str) -> Result<String, PasswordError> {
    check(password)?;
    bcrypt::non_truncating_hash(password, COST).map_err(PasswordError::Hash)
}

/// Half the cores, so hashing never starves request handling.
static SLOTS: LazyLock<Semaphore> = LazyLock::new(|| {
    let cores = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
    Semaphore::new(cores.div_ceil(2))
});

/// What an absent account is verified against, so a login for an unknown
/// username costs the same as one for a known username.
static ABSENT_ACCOUNT_HASH: LazyLock<Option<String>> =
    LazyLock::new(|| hash_blocking("no account has this password").ok());

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, PasswordError> {
    // The semaphore is never closed; if it were, running unbounded is the
    // lesser failure.
    let _slot = SLOTS.acquire().await.ok();
    tokio::task::spawn_blocking(work)
        .await
        .map_err(PasswordError::Interrupted)
}

/// Hashes a new password off the async runtime.
pub(super) async fn hash(password: String) -> Result<String, PasswordError> {
    // Refuse an unacceptable password before queueing for a slot.
    check(&password)?;
    blocking(move || hash_blocking(&password)).await?
}

/// What the stored hash of an account without a password starts with. bcrypt
/// hashes start with `$2`, so no password verifies against it.
const UNUSABLE_PREFIX: &str = "!no-password!";

/// A stored password hash that no password matches, for an account made by
/// single sign-on (`FR-OIDC-024`). It is random, so sessions bound to it end
/// when the owner later sets a password, as for any password change.
pub(super) fn unusable_hash() -> String {
    use rand::distr::{Alphanumeric, SampleString};
    format!(
        "{UNUSABLE_PREFIX}{}",
        Alphanumeric.sample_string(&mut rand::rng(), 32)
    )
}

/// Whether `password` matches `hash`. `None` stands for an account that does
/// not exist, and an account without a password counts as one: the answer is
/// always `false`, after the same work, so neither can be told from a wrong
/// password by the response time.
pub(super) async fn verify(password: String, hash: Option<String>) -> bool {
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

    // FR-AUTH-002
    #[tokio::test]
    async fn a_password_verifies_only_against_its_own_hash() {
        let stored = hash("correct horse".to_string()).await.unwrap();
        assert_ne!(stored, "correct horse");
        assert!(verify("correct horse".to_string(), Some(stored.clone())).await);
        assert!(!verify("battery staple".to_string(), Some(stored)).await);
    }

    // FR-AUTH-007
    #[tokio::test]
    async fn an_absent_account_never_verifies() {
        assert!(!verify("no account has this password".to_string(), None).await);
        assert!(!verify(String::new(), None).await);
    }

    // FR-OIDC-024, FR-AUTH-007
    #[tokio::test]
    async fn an_account_without_a_password_never_verifies() {
        let stored = unusable_hash();
        assert_ne!(stored, unusable_hash());
        assert!(!verify(String::new(), Some(stored.clone())).await);
        assert!(!verify(stored.clone(), Some(stored.clone())).await);
        assert!(!verify("no account has this password".to_string(), Some(stored)).await);
    }

    // FR-AUTH-008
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
        // bcrypt would otherwise read only the leading bytes and accept it.
        assert!(!verify(overlong, Some(stored)).await);
    }

    // FR-AUTH-002
    #[test]
    fn a_hashing_failure_never_names_the_password() {
        // A real failure for this password: the work factor is out of range.
        let error = PasswordError::Hash(bcrypt::non_truncating_hash("hunter2", 99).unwrap_err());
        assert!(!error.is_caller_error());
        let cause = error.source().map_or_default(ToString::to_string);
        assert!(!format!("{error} {cause}").contains("hunter2"));
    }
}
