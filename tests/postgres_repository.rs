//! The PostgreSQL repository against a real database: the storage and
//! retention rules of DR-0006 that the in-memory fakes cannot prove
//! (row locking, compaction, purge, sessions, connection settings).
//!
//! Skipped unless `PLANRS_TEST_DATABASE_URL` points at a PostgreSQL database
//! the suite may fill. Each test migrates a schema of its own and drops it at
//! the end, so the suite can be re-run and its tests can run side by side.
//!
//! Consolidated into a single integration test binary so `planrs`, `sqlx`, and
//! `wasmtime` link once instead of once per file.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "test support code reports and fails loudly"
)]

#[path = "postgres_repository/accounts_sessions.rs"]
mod accounts_sessions;
#[path = "postgres_repository/automations_mentions.rs"]
mod automations_mentions;
#[path = "postgres_repository/blobs_trash.rs"]
mod blobs_trash;
#[path = "postgres_repository/documents_cache.rs"]
mod documents_cache;
#[path = "postgres_repository/harness.rs"]
mod harness;
#[path = "postgres_repository/plugins.rs"]
mod plugins;
#[path = "postgres_repository/pool.rs"]
mod pool;
#[path = "postgres_repository/themes.rs"]
mod themes;
