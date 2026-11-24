use crate::ports::repository::{Account, AccountRepository, OnboardingRepository};

pub struct InMemoryAccountRepository {
    accounts: std::sync::Mutex<Vec<Account>>,
}

impl InMemoryAccountRepository {
    pub fn new() -> Self {
        InMemoryAccountRepository {
            accounts: std::sync::Mutex::new(Vec::new()),
        }
    }
}

#[async_trait::async_trait]
impl AccountRepository for InMemoryAccountRepository {
    async fn create_account(&self, account: &Account) -> Result<(), String> {
        let mut accounts = self.accounts.lock().unwrap();
        if accounts.iter().any(|a| a.username == account.username) {
            return Err("Username already exists".to_string());
        }
        accounts.push(account.clone());
        Ok(())
    }

    async fn get_account_by_username(&self, username: &str) -> Result<Option<Account>, String> {
        let accounts = self.accounts.lock().unwrap();
        Ok(accounts.iter().find(|a| a.username == username).cloned())
    }
}

pub struct InMemoryOnboardingRepository {
    onboarding_complete: std::sync::Mutex<bool>,
}

impl InMemoryOnboardingRepository {
    pub fn new() -> Self {
        InMemoryOnboardingRepository {
            onboarding_complete: std::sync::Mutex::new(false),
        }
    }
}

#[async_trait::async_trait]
impl OnboardingRepository for InMemoryOnboardingRepository {
    async fn is_onboarding_complete(&self) -> Result<bool, String> {
        let onboarding_complete = self.onboarding_complete.lock().unwrap();
        Ok(*onboarding_complete)
    }
}
