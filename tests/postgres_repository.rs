#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "test support code reports and fails loudly"
)]

use planrs as contract_planrs;

#[path = "postgres_repository/accounts_sessions.rs"]
mod accounts_sessions;
#[path = "postgres_repository/automations_mentions.rs"]
mod automations_mentions;
#[path = "postgres_repository/blobs_trash.rs"]
mod blobs_trash;
#[path = "postgres_repository/contract.rs"]
mod contract;
#[path = "postgres_repository/documents_cache.rs"]
mod documents_cache;
#[path = "postgres_repository/harness.rs"]
mod harness;
#[path = "postgres_repository/plugins.rs"]
mod plugins;
#[path = "postgres_repository/pool.rs"]
mod pool;
#[path = "repository_contract/mod.rs"]
mod repository_contract;
#[path = "postgres_repository/themes.rs"]
mod themes;
