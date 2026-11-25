use rand::distr::{Alphanumeric, SampleString};
use std::sync::Arc;

use tracing::{debug, error, info};

use crate::ports;

pub struct Onboarding {
    account_repository: Arc<dyn ports::repository::AccountRepository>,
    onboarding_repository: Arc<dyn ports::repository::OnboardingRepository>,
}

#[bon::bon]
impl Onboarding {
    #[builder]
    pub fn new(
        account_repository: Arc<dyn ports::repository::AccountRepository>,
        onboarding_repository: Arc<dyn ports::repository::OnboardingRepository>,
    ) -> Self {
        Self {
            account_repository,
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

                let account = ports::repository::Account::builder()
                    .id("1".to_string())
                    .username(random_username)
                    .password(random_password.clone())
                    .build()
                    .with_role("admin");

                match self.account_repository.create_account(&account).await {
                    Ok(_) => {
                        info!(
                            username = account.username.clone(),
                            password = random_password.clone(),
                            "Created onboarding account",
                        );

                        Ok(true)
                    }
                    Err(e) => {
                        error!("Failed to create account: {}", e);
                        Err(format!("Failed to create account: {}", e))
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
