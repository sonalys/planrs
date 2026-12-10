use std::sync::Arc;

use tracing::{debug, info};

use super::seed;
use crate::ports::{self, repository::RepositoryResult};

/// Startup preparation for a workspace that has not been set up yet.
///
/// Onboarding no longer invents credentials: the first visitor creates the
/// administrator account through `POST /api/setup`, which creates that account
/// and the `admin` group grant only; the demo content is added from the web
/// client. Startup only makes the built-in workspace groups available and
/// reports whether setup is still required.
pub struct Onboarding {
    user_repository: Arc<dyn ports::repository::UserRepository>,
    onboarding_repository: Arc<dyn ports::repository::OnboardingRepository>,
}

#[bon::bon]
impl Onboarding {
    #[builder]
    pub fn new(
        user_repository: Arc<dyn ports::repository::UserRepository>,
        onboarding_repository: Arc<dyn ports::repository::OnboardingRepository>,
    ) -> Self {
        Self {
            user_repository,
            onboarding_repository,
        }
    }

    /// Seeds the baseline groups and returns `true` when the first visitor
    /// must still create the administrator account.
    #[tracing::instrument(name = "onboarding", skip(self))]
    pub async fn run(&self) -> RepositoryResult<bool> {
        seed::seed_groups(self.user_repository.as_ref()).await?;
        let complete = self.onboarding_repository.is_onboarding_complete().await?;
        if complete {
            debug!("Onboarding is already complete");
        } else {
            info!("Onboarding is not complete; waiting for the first administrator");
        }
        Ok(!complete)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::{
        adapters::memory::{InMemoryOnboardingRepository, InMemoryUserRepository},
        ports::repository::{OnboardingRepository, UserRepository},
    };

    // Requirement: a fresh database has no accounts. Startup makes the baseline
    // roles available and reports that setup is still required; it never
    // generates credentials or creates documents on its own. The first visitor
    // creates the administrator account from the setup screen, and the demo
    // content is added from the web client.
    #[tokio::test]
    async fn onboarding_waits_for_the_first_administrator() {
        let users = Arc::new(InMemoryUserRepository::new());
        let onboarding_repository =
            Arc::new(InMemoryOnboardingRepository::with_users(users.clone()));

        let onboarding = Onboarding::builder()
            .user_repository(users.clone())
            .onboarding_repository(onboarding_repository.clone())
            .build();

        assert!(onboarding.run().await.unwrap());
        assert!(users.list_users().await.unwrap().is_empty());
        assert_eq!(users.list_groups().await.unwrap().len(), 2);

        let admin =
            ports::repository::User::new("admin".to_string(), "not-a-real-hash".to_string())
                .with_groups(["admin"]);
        assert!(
            onboarding_repository
                .create_initial_admin(&admin)
                .await
                .unwrap()
        );
        assert!(!onboarding.run().await.unwrap());
    }
}
