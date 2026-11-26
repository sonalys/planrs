use rand::distr::{Alphanumeric, SampleString};
use std::sync::Arc;

use tracing::{debug, error, info};

use crate::ports;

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

    pub async fn run(&self) -> Result<bool, String> {
        match self.onboarding_repository.is_onboarding_complete().await {
            Ok(true) => {
                debug!("Onboarding is already complete");
                Ok(false)
            }
            Ok(false) => {
                info!("Onboarding is not complete, proceeding with onboarding process");

                let random_username = Alphanumeric.sample_string(&mut rand::rng(), 5);
                let random_password = Alphanumeric.sample_string(&mut rand::rng(), 5);

                let user = ports::repository::User::builder()
                    .username(random_username)
                    .password(random_password.clone())
                    .build()
                    .with_role("admin");

                match self.user_repository.create_user(&user).await {
                    Ok(_) => {
                        info!(
                            username = user.username.clone(),
                            password = random_password.clone(),
                            "Created onboarding user",
                        );

                        Ok(true)
                    }
                    Err(e) => {
                        error!("Failed to create user: {}", e);
                        Err(format!("Failed to create user: {}", e))
                    }
                }
            }
            Err(e) => {
                error!("Error checking onboarding status: {}", e);
                Err(format!("Error checking onboarding status: {}", e))
            }
        }
    }
}
