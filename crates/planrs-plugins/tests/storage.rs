//! An installation's store as calls see it: the store when the call started,
//! writes kept only when it succeeds, and its quota (FR-PLUGIN-056,
//! FR-PLUGIN-057).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "test helpers fail the test on an unexpected value"
)]

mod common;

use std::collections::BTreeMap;

use common::{fixture, quiet};
use planrs_plugins::{CallContext, Limits, Runtime};
use serde_json::json;

fn store(entries: &[(&str, &str)]) -> BTreeMap<String, Vec<u8>> {
    entries
        .iter()
        .map(|(key, value)| ((*key).to_owned(), value.as_bytes().to_vec()))
        .collect()
}

fn with_store(storage: BTreeMap<String, Vec<u8>>) -> CallContext {
    CallContext { storage, ..quiet() }
}

// FR-PLUGIN-057
#[tokio::test]
async fn a_call_reads_the_store_as_it_started_and_gives_back_its_writes() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(&runtime, Limits::default()).await;

    let first = loaded.call("count", vec![], quiet()).await;
    assert_eq!(first.answer.unwrap(), json!(1));
    let stored = first.storage.unwrap();
    assert_eq!(stored, store(&[("count", "1")]));

    let second = loaded.call("count", vec![], with_store(stored)).await;
    assert_eq!(second.answer.unwrap(), json!(2));
    assert_eq!(second.storage.unwrap(), store(&[("count", "2")]));

    let read = loaded
        .call(
            "stored",
            vec![json!("greeting")],
            with_store(store(&[("greeting", "hi")])),
        )
        .await;
    assert_eq!(read.answer.unwrap(), json!("hi"));
    // Nothing changed, so there is no new store to write.
    assert_eq!(read.storage, None);
}

// FR-PLUGIN-057
#[tokio::test]
async fn a_failed_calls_writes_are_dropped() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(&runtime, Limits::default()).await;
    let outcome = loaded
        .call(
            "fail",
            vec![json!("boom")],
            with_store(store(&[("kept", "yes")])),
        )
        .await;
    assert_eq!(outcome.answer.unwrap_err(), "boom");
    assert_eq!(outcome.storage, None);
}

// FR-PLUGIN-056
#[tokio::test]
async fn a_write_past_the_quota_is_refused_counting_keys_and_values() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(
        &runtime,
        Limits {
            storage_bytes: 16,
            ..Limits::default()
        },
    )
    .await;

    // 3 + 20 bytes do not fit 16.
    let refused = loaded
        .call("put", vec![json!("key"), json!("x".repeat(20))], quiet())
        .await;
    assert_eq!(refused.answer.unwrap_err(), "quota-exceeded: 0 of 16");
    assert_eq!(refused.storage, None);
    assert!(
        refused
            .logs
            .iter()
            .any(|line| line.message.starts_with("Refused a write of 23 bytes"))
    );

    // 3 + 13 bytes fit exactly.
    let kept = loaded
        .call("put", vec![json!("key"), json!("x".repeat(13))], quiet())
        .await;
    assert_eq!(kept.answer, Ok(serde_json::Value::Null));
    let full = kept.storage.unwrap();

    // Replacing a value counts only the new one; another key does not fit.
    let replaced = loaded
        .call(
            "put",
            vec![json!("key"), json!("short")],
            with_store(full.clone()),
        )
        .await;
    assert_eq!(replaced.storage.unwrap(), store(&[("key", "short")]));
    let another = loaded
        .call("put", vec![json!("k2"), json!("v")], with_store(full))
        .await;
    assert_eq!(another.answer.unwrap_err(), "quota-exceeded: 16 of 16");
}
