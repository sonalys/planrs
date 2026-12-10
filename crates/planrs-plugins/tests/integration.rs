//! Integration tests for `planrs-plugins`, consolidated into a single test
//! binary so `wasmtime` and `cranelift` link once instead of once per file.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test helpers fail the test on an unexpected value"
)]

#[path = "integration/background.rs"]
mod background;
#[path = "integration/common.rs"]
mod common;
#[path = "integration/compat.rs"]
mod compat;
#[path = "integration/egress.rs"]
mod egress;
#[path = "integration/index.rs"]
mod index;
#[path = "integration/manifest.rs"]
mod manifest;
#[path = "integration/runtime.rs"]
mod runtime;
#[path = "integration/secrets.rs"]
mod secrets;
#[path = "integration/storage.rs"]
mod storage;
#[path = "integration/types.rs"]
mod types;
