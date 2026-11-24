#[async_trait::async_trait]
pub trait AccountRepository: Sync + Send {
    async fn create_account(&self, account: &Account) -> Result<(), String>;
    async fn get_account_by_username(&self, username: &str) -> Result<Option<Account>, String>;
}

#[async_trait::async_trait]
pub trait OnboardingRepository: Sync + Send {
    async fn is_onboarding_complete(&self) -> Result<bool, String>;
}

#[derive(Clone, Debug)]
pub struct Account {
    pub id: String,
    pub username: String,
    pub password_hash: String,
}

#[bon::bon]
impl Account {
    #[builder]
    pub fn new(id: String, username: String, password: String) -> Self {
        Account {
            id,
            username,
            password_hash: Self::compute_password_hash(&password),
        }
    }

    // Computes a hash of the password using bcrypt.
    fn compute_password_hash(password: &str) -> String {
        bcrypt::hash(password, bcrypt::DEFAULT_COST).unwrap_or_else(|_| {
            panic!("Failed to hash password: {}", password);
        })
    }

    pub fn verify_password(&self, password: &str) -> bool {
        bcrypt::verify(password, &self.password_hash).unwrap_or(false)
    }
}
