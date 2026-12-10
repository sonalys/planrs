//! Plugin installation, storage quota, log trimming, and artifact GC tests
//! (DR-0072).

use std::collections::BTreeMap;

use chrono::Utc;
use planrs::ports::repository::RepositoryError;
use serde_json::json;
use sqlx::Row;

use super::harness::{Database, with_database};

/// The test plugin, packed (`make plugins`).
const PLUGIN_FIXTURE: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/plugins/fixture/dist/fixture.wasm"
));

/// Keeps the test plugin's file and installs it with display `name`, with a
/// store of `storage_bytes` at most.
async fn plugin_installation(
    database: &Database,
    name: &str,
    storage_bytes: u64,
) -> planrs::ports::plugins::Installation {
    use planrs::ports::plugins::PluginRepository;
    let inspected = planrs_plugins::inspect(PLUGIN_FIXTURE).unwrap();
    database
        .repository
        .put_artifact(&inspected.sha256, PLUGIN_FIXTURE)
        .await
        .unwrap();
    let now = Utc::now();
    let installation = planrs::ports::plugins::Installation {
        id: uuid::Uuid::now_v7(),
        name: name.to_owned(),
        index_id: None,
        plugin_id: inspected.manifest.plugin.id.clone(),
        version: inspected.manifest.plugin.version.clone(),
        sha256: inspected.sha256,
        public_key: inspected.manifest.plugin.public_key.clone(),
        manifest: inspected.manifest,
        functions: inspected.functions,
        triggers: inspected.triggers,
        settings: serde_json::Map::new(),
        grants: Vec::new(),
        limits: planrs_plugins::Limits {
            storage_bytes,
            ..planrs_plugins::Limits::default()
        },
        enabled: true,
        disabled_reason: None,
        load_error: None,
        revision: 1,
        created_by: None,
        created_at: now,
        updated_at: now,
        secret_keys: Vec::new(),
        storage_used: 0,
    };
    database
        .repository
        .create_installation(
            &installation,
            &[(
                "token".to_owned(),
                planrs_plugins::secrets::Sealed {
                    nonce: vec![0; 24],
                    ciphertext: vec![1, 2, 3],
                },
            )],
        )
        .await
        .unwrap();
    installation
}

fn stored_bytes(key: &str, size: usize) -> planrs::ports::plugins::StorageChange {
    planrs::ports::plugins::StorageChange {
        set: BTreeMap::from([(key.to_owned(), vec![7; size])]),
        removed: Vec::new(),
    }
}

// FR-PLUGIN-056, FR-PLUGIN-057, FR-PLUGIN-058: two calls' writes that each
// fit but not together: the quota is checked again in the transaction that
// writes, so one is kept and the other refused whole.
#[tokio::test]
async fn plugin_store_writes_check_the_quota_again_when_they_commit() {
    with_database(|database| async move {
        use planrs::ports::plugins::{PluginRepository, StorageChange};
        let installation = plugin_installation(&database, "fixture", 1024).await;
        let id = installation.id;
        let repository = &database.repository;
        repository
            .commit_storage(id, &stored_bytes("a", 499), 1024)
            .await
            .unwrap();
        assert_eq!(repository.storage_used(id).await.unwrap(), 500);

        let (b, c) = (stored_bytes("b", 399), stored_bytes("c", 399));
        let (first, second) = tokio::join!(
            repository.commit_storage(id, &b, 1024),
            repository.commit_storage(id, &c, 1024),
        );
        let refused = [&first, &second]
            .iter()
            .filter(|result| matches!(result, Err(RepositoryError::PluginStorageFull)))
            .count();
        assert_eq!(refused, 1, "{first:?} {second:?}");
        assert!(first.is_ok() || second.is_ok());
        let store = repository.storage(id).await.unwrap();
        assert_eq!(store.len(), 2, "one write kept whole: {:?}", store.keys());
        assert_eq!(repository.storage_used(id).await.unwrap(), 900);

        repository
            .commit_storage(
                id,
                &StorageChange {
                    set: BTreeMap::new(),
                    removed: vec!["a".to_owned()],
                },
                1024,
            )
            .await
            .unwrap();
        assert_eq!(repository.storage_used(id).await.unwrap(), 400);
        let listed = repository.get_installation(id).await.unwrap().unwrap();
        assert_eq!(listed.storage_used, 400);
        assert_eq!(listed.secret_keys, ["token"]);
        repository.clear_storage(id).await.unwrap();
        assert_eq!(repository.storage_used(id).await.unwrap(), 0);
    })
    .await;
}

// FR-PLUGIN-062, FR-PLUGIN-064: lines older than the retention go, and an
// installation keeps only its newest; a page is oldest first.
#[tokio::test]
async fn plugin_logs_are_trimmed_by_age_and_by_count() {
    with_database(|database| async move {
        use planrs::ports::plugins::{LogQuery, NewLogLine, PluginRepository};
        use planrs_plugins::{LogLevel, LogSource};
        let installation = plugin_installation(&database, "fixture", 1024).await;
        let other = plugin_installation(&database, "other", 1024).await;
        let id = installation.id;
        let repository = &database.repository;
        let lines: Vec<NewLogLine> = (0..10)
            .map(|n| NewLogLine {
                level: if n % 2 == 0 {
                    LogLevel::Info
                } else {
                    LogLevel::Error
                },
                source: LogSource::Plugin,
                message: format!("line {n}"),
                call_id: None,
                automation_id: Some("a1".to_owned()),
                document_id: None,
            })
            .collect();
        repository.append_logs(id, &lines).await.unwrap();
        repository.append_logs(other.id, &lines[..2]).await.unwrap();
        let page = |after, before, level, limit| LogQuery {
            after,
            before,
            level,
            limit,
        };
        let all = repository
            .log_page(id, &page(None, None, None, 500))
            .await
            .unwrap();
        let messages = |lines: &[planrs::ports::plugins::StoredLogLine]| {
            lines
                .iter()
                .map(|line| line.message.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            messages(&all),
            (0..10).map(|n| format!("line {n}")).collect::<Vec<_>>()
        );
        let newest = repository
            .log_page(id, &page(None, None, None, 2))
            .await
            .unwrap();
        assert_eq!(messages(&newest), ["line 8", "line 9"]);
        let errors = repository
            .log_page(id, &page(Some(all[2].id), None, Some(LogLevel::Warn), 2))
            .await
            .unwrap();
        assert_eq!(messages(&errors), ["line 3", "line 5"]);

        // The first three are eight days old.
        sqlx::query(
            "UPDATE plugin_logs SET at = now() - interval '8 days' \
             WHERE installation_id = $1 AND id <= $2",
        )
        .bind(id)
        .bind(all[2].id)
        .execute(&database.pool)
        .await
        .unwrap();
        let trimmed = repository
            .trim_logs(Utc::now() - chrono::Duration::days(7), 5)
            .await
            .unwrap();
        assert_eq!(trimmed, 5, "three too old, then two past the newest five");
        let kept = repository
            .log_page(id, &page(None, None, None, 500))
            .await
            .unwrap();
        assert_eq!(
            messages(&kept),
            ["line 5", "line 6", "line 7", "line 8", "line 9"]
        );
        let others = repository
            .log_page(other.id, &page(None, None, None, 500))
            .await
            .unwrap();
        assert_eq!(others.len(), 2, "each installation keeps its own newest");
    })
    .await;
}

// FR-PLUGIN-005, FR-PLUGIN-017, FR-PLUGIN-018, FR-PLUGIN-101, FR-PLUGIN-102:
// multiple installations may share a display name; renaming keeps id and
// revision unchanged; runtime changes raise the revision; removing an
// installation removes its secrets, store, and log; a file nothing uses is
// deleted, and an index removed keeps what was installed from it.
#[tokio::test]
async fn plugin_installations_cascade_and_unused_files_are_deleted() {
    with_database(|database| async move {
        use planrs::ports::plugins::{
            DisabledReason, NewLogLine, PluginIndexRecord, PluginRepository,
        };
        let repository = &database.repository;
        let index = PluginIndexRecord {
            id: uuid::Uuid::now_v7(),
            url: "https://plugins.test/index.json".to_owned(),
            name: "Test plugins".to_owned(),
            added_by: None,
            added_at: Utc::now(),
            last_error: None,
        };
        repository.add_index(&index).await.unwrap();
        assert!(matches!(
            repository.add_index(&index).await,
            Err(RepositoryError::PluginIndexTaken)
        ));
        let installation = plugin_installation(&database, "Fixture", 1024).await;
        sqlx::query("UPDATE plugin_installations SET index_id = $2 WHERE id = $1")
            .bind(installation.id)
            .bind(index.id)
            .execute(&database.pool)
            .await
            .unwrap();
        // Multiple installations may share the same human-readable display name (FR-PLUGIN-101).
        let mut duplicate = installation.clone();
        duplicate.id = uuid::Uuid::now_v7();
        repository
            .create_installation(&duplicate, &[])
            .await
            .unwrap();
        assert!(repository.delete_installation(duplicate.id).await.unwrap());

        let installation = repository
            .get_installation(installation.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(installation.index_id, Some(index.id));

        // FR-PLUGIN-102: renaming updates display name without bumping revision.
        let renamed = repository
            .rename_installation(installation.id, "Office Fixture")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(renamed.name, "Office Fixture");
        assert_eq!(renamed.revision, installation.revision);

        let mut changed = renamed.clone();
        changed.settings.insert("level".to_owned(), json!(4));
        let saved = repository
            .update_installation(&changed, &[("token".to_owned(), None)])
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.revision, installation.revision + 1);
        assert_eq!(saved.settings["level"], 4);
        assert!(saved.secret_keys.is_empty());

        // FR-PLUGIN-084: in-place upgrade updates version/manifest/artifact
        // while keeping id, display name, and pinned developer public key.
        let mut upgraded_in = saved.clone();
        upgraded_in.version = "0.2.0".to_owned();
        upgraded_in.manifest.plugin.version = "0.2.0".to_owned();
        let upgraded = repository
            .upgrade_installation(&upgraded_in, &[])
            .await
            .unwrap()
            .unwrap();
        assert_eq!(upgraded.name, "Office Fixture");
        assert_eq!(upgraded.version, "0.2.0");
        assert_eq!(upgraded.public_key, installation.public_key);
        assert_eq!(upgraded.revision, installation.revision + 2);
        // Not at a revision it no longer has (FR-PLUGIN-021).
        assert!(
            !repository
                .turn_off(
                    installation.id,
                    Some(installation.revision),
                    DisabledReason::LoadFailed,
                    None,
                )
                .await
                .unwrap()
        );
        assert!(
            repository
                .turn_off(installation.id, None, DisabledReason::Admin, None)
                .await
                .unwrap()
        );
        let state = repository
            .revision_and_state(installation.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (state.revision, state.enabled, state.name.as_str()),
            (installation.revision + 3, false, "Office Fixture")
        );

        assert!(repository.delete_index(index.id).await.unwrap());
        let kept = repository
            .get_installation(installation.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(kept.index_id, None);

        repository.put_artifact("unused", b"bytes").await.unwrap();
        assert_eq!(repository.delete_unreferenced_artifacts().await.unwrap(), 1);
        assert!(repository.get_artifact("unused").await.unwrap().is_none());
        assert!(
            repository
                .get_artifact(&installation.sha256)
                .await
                .unwrap()
                .is_some()
        );

        repository
            .commit_storage(installation.id, &stored_bytes("a", 10), 1024)
            .await
            .unwrap();
        repository
            .append_logs(
                installation.id,
                &[NewLogLine {
                    level: planrs_plugins::LogLevel::Info,
                    source: planrs_plugins::LogSource::Host,
                    message: "Loaded.".to_owned(),
                    call_id: None,
                    automation_id: None,
                    document_id: None,
                }],
            )
            .await
            .unwrap();
        assert!(
            repository
                .delete_installation(installation.id)
                .await
                .unwrap()
        );
        for table in ["plugin_secrets", "plugin_storage", "plugin_logs"] {
            let left: i64 =
                sqlx::query(sqlx::AssertSqlSafe(format!("SELECT count(*) FROM {table}")))
                    .fetch_one(&database.pool)
                    .await
                    .unwrap()
                    .get(0);
            assert_eq!(left, 0, "{table}");
        }
        assert_eq!(repository.delete_unreferenced_artifacts().await.unwrap(), 1);
    })
    .await;
}

// FR-PLUGIN-094, FR-PLUGIN-096, FR-PLUGIN-097: cluster-wide single-instance
// background leases, renewal, expiry takeover, event telemetry, and cascade.
#[tokio::test]
async fn plugin_background_leases_enforce_single_owner_and_cascade_on_delete() {
    with_database(|database| async move {
        use planrs::ports::plugins::{BackgroundStatus, PluginRepository};
        let repository = &database.repository;
        let installation = plugin_installation(&database, "bg_pg", 1024).await;
        let owner_a = uuid::Uuid::now_v7();
        let owner_b = uuid::Uuid::now_v7();
        let now = Utc::now();
        let lease_until = now + chrono::Duration::seconds(30);

        // Node A claims the lease; Node B is rejected while the lease is live.
        assert!(
            repository
                .claim_background_lease(installation.id, owner_a, now, lease_until)
                .await
                .unwrap()
        );
        assert!(
            !repository
                .claim_background_lease(installation.id, owner_b, now, lease_until)
                .await
                .unwrap()
        );
        assert!(
            repository
                .renew_background_lease(
                    installation.id,
                    owner_a,
                    now + chrono::Duration::seconds(5),
                    lease_until + chrono::Duration::seconds(5),
                )
                .await
                .unwrap()
        );
        assert!(
            !repository
                .renew_background_lease(installation.id, owner_b, now, lease_until)
                .await
                .unwrap()
        );

        // Record emitted trigger telemetry without bumping installation revision.
        let before_rev = repository
            .revision_and_state(installation.id)
            .await
            .unwrap()
            .unwrap()
            .revision;
        repository
            .record_background_event(installation.id, now + chrono::Duration::seconds(6))
            .await
            .unwrap();
        let after_rev = repository
            .revision_and_state(installation.id)
            .await
            .unwrap()
            .unwrap()
            .revision;
        assert_eq!(before_rev, after_rev);

        let state = repository
            .get_background_state(installation.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(state.status, BackgroundStatus::Running);
        assert_eq!(state.events_emitted, 1);
        assert!(state.last_event_at.is_some());

        // After lease expiry, Node B can take over cleanly.
        let after_expiry = lease_until + chrono::Duration::seconds(10);
        assert!(
            repository
                .claim_background_lease(
                    installation.id,
                    owner_b,
                    after_expiry,
                    after_expiry + chrono::Duration::seconds(30),
                )
                .await
                .unwrap()
        );
        // Node A releasing now must not clobber Node B's lease.
        repository
            .release_background_lease(
                installation.id,
                owner_a,
                BackgroundStatus::Stopped,
                None,
                None,
                after_expiry,
            )
            .await
            .unwrap();
        let owned_by_b = repository
            .get_background_state(installation.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(owned_by_b.owner_id, Some(owner_b));
        assert_eq!(owned_by_b.status, BackgroundStatus::Running);

        // Deleting the installation cascades plugin_background_state.
        assert!(
            repository
                .delete_installation(installation.id)
                .await
                .unwrap()
        );
        assert!(
            repository
                .get_background_state(installation.id)
                .await
                .unwrap()
                .is_none()
        );
    })
    .await;
}
