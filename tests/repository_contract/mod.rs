use chrono::{DateTime, Utc};

pub(super) use super::contract_planrs as planrs;

use self::planrs::ports::repository::{
    AccessRepository, DocumentRepository, InvitationRepository, OnboardingRepository,
    SessionRepository, User, UserRepository,
};

pub(super) mod access_contract;
pub(super) mod accounts_sessions_contract;
pub(super) mod documents_contract;
pub(super) mod notifications_contract;

pub(super) trait ContractBackend: Sync + Send {
    fn documents(&self) -> &dyn DocumentRepository;
    fn users(&self) -> &dyn UserRepository;
    fn access(&self) -> &dyn AccessRepository;
    fn sessions(&self) -> &dyn SessionRepository;
    fn onboarding(&self) -> &dyn OnboardingRepository;
    fn invitations(&self) -> &dyn InvitationRepository;
}

pub(self) fn ts(secs: i64, micros: u32) -> DateTime<Utc> {
    DateTime::from_timestamp(secs, micros * 1_000).expect("valid microsecond timestamp")
}

pub(self) fn member(username: &str) -> User {
    User::new(username.to_string(), format!("hash:{username}"))
}

pub(self) fn admin(username: &str) -> User {
    User::new(username.to_string(), format!("hash:{username}")).with_groups(["admin", "member"])
}
