#[async_trait::async_trait]
pub trait AccountRepository {
    async fn create_account(&self, account: &Account) -> Result<(), String>;
    async fn get_account_by_username(&self, username: &str) -> Result<Option<Account>, String>;
}

#[async_trait::async_trait]
pub trait OnboardingRepository {
    async fn is_onboarding_complete(&self) -> Result<bool, String>;
}

#[derive(Clone, Debug)]
pub struct Account {
    pub id: String,
    pub username: String,
    pub password: String,
}

#[bon::bon]
impl Account {
    #[builder]
    pub fn new(id: String, username: String, password: String) -> Self {
        Account {
            id,
            username,
            password,
        }
    }
}
