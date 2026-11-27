use std::sync::Arc;

use tracing::{debug, error, info};

use crate::{ports, seed};

/// Startup preparation for a workspace that has not been set up yet.
///
/// Onboarding no longer invents credentials: the first visitor creates the
/// administrator account through `POST /api/setup`, which seeds the demo
/// workspace once that account exists. Startup only makes the workspace roles
/// available and reports whether setup is still required.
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

    #[tracing::instrument(name = "onboarding", skip(self))]
    /// Seeds the baseline roles and returns `true` when the first visitor must
    /// still create the administrator account.
    pub async fn run(&self) -> Result<bool, String> {
        if let Err(error) = seed::seed_roles(self.user_repository.as_ref()).await {
            error!("Failed to seed workspace roles: {}", error);
            return Err(format!("Failed to seed workspace roles: {error}"));
        }

        match self.onboarding_repository.is_onboarding_complete().await {
            Ok(true) => {
                debug!("Onboarding is already complete");
                Ok(false)
            }
            Ok(false) => {
                info!("Onboarding is not complete; waiting for the first administrator");
                Ok(true)
            }
            Err(error) => {
                error!("Error checking onboarding status: {}", error);
                Err(format!("Error checking onboarding status: {error}"))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::{
        adapters::repository::{InMemoryOnboardingRepository, InMemoryUserRepository},
        ports::repository::{OnboardingRepository, UserRepository},
    };

    // Requirement: a fresh database has no accounts. Startup makes the baseline
    // roles available and reports that setup is still required; it never
    // generates credentials or seeds a workspace on its own. The first visitor
    // creates the administrator account from the setup screen.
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
        assert_eq!(users.list_roles().await.unwrap().len(), 2);

        let admin = ports::repository::User::builder()
            .username("admin".to_string())
            .password("secret".to_string())
            .build()
            .with_role("admin");
        assert!(
            onboarding_repository
                .create_initial_admin(&admin)
                .await
                .unwrap()
        );
        assert!(!onboarding.run().await.unwrap());
    }
}
