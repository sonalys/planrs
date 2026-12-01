//! Conformance suite against the in-memory store and the gluesql store.
//!
//! The same fixtures and assertions are also run against PostgreSQL in
//! `conformance_postgres.rs`.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "test support code reports and fails loudly"
)]

mod common;

use std::sync::Arc;

use authz::{GlueStore, RelationshipTuple, TupleStore};

#[test]
fn conformance_memory() {
    common::run_suite("memory", common::memory_factory);
}

#[cfg(feature = "gluesql")]
#[test]
fn conformance_gluesql() {
    common::run_suite("gluesql", |tuples| {
        let store = GlueStore::new().map_err(|error| error.to_string())?;
        store
            .replace_tuples(tuples.to_vec())
            .map_err(|error| error.to_string())?;
        Ok(Arc::new(store) as Arc<dyn TupleStore>)
    });
}

#[cfg(not(feature = "gluesql"))]
#[test]
fn conformance_gluesql_is_skipped_without_the_feature() {
    eprintln!("gluesql conformance skipped: enable the `gluesql` feature");
}

// Keep the imports meaningful when the gluesql feature is disabled.
#[allow(dead_code)]
fn _assert_types(_: &[RelationshipTuple]) {}
