//! PostgreSQL persistence tests for Theme Store sources, artifacts,
//! installations (including unique workspace default invariant), and synced
//! user appearance preferences (DR-0105, `FR-THEME-011`, `016`, `021`).

use std::collections::BTreeMap;

use planrs::ports::error::RepositoryError;
use planrs::ports::repository::{User, UserRepository};
use planrs::ports::themes::{
    NewThemeInstallation, ThemeInstallationPatch, ThemeRepository, ThemeSelection,
    UpgradeThemeInstallation, UserAppearanceRecord,
};
use planrs_themes::{ThemeManifest, ThemeSchemes, ThemeVariant, ThemeVariants, sha256_hex};
use uuid::Uuid;

use super::harness::with_database;

fn manifest(id: &str, name: &str) -> ThemeManifest {
    ThemeManifest {
        schema: "planrs:theme@1".to_owned(),
        id: id.to_owned(),
        name: name.to_owned(),
        version: "1.0.0".to_owned(),
        summary: "PG test theme".to_owned(),
        publisher: "Test".to_owned(),
        homepage: String::new(),
        license: "MIT".to_owned(),
        public_key: String::new(),
        icon: None,
        schemes: ThemeSchemes::Both,
        tags: Vec::new(),
        variants: ThemeVariants {
            light: Some(ThemeVariant {
                tokens: BTreeMap::from([("--accent".to_owned(), "#0066cc".to_owned())]),
            }),
            dark: Some(ThemeVariant {
                tokens: BTreeMap::from([("--accent".to_owned(), "#38bdf8".to_owned())]),
            }),
        },
        options: Vec::new(),
    }
}

// FR-THEME-011, FR-THEME-015, FR-THEME-016, FR-THEME-021
#[tokio::test]
async fn theme_installations_workspace_default_artifact_gc_and_user_preferences_persist() {
    with_database(|database| async move {
        let repo = &database.repository;
        repo.ensure_group("member").await.unwrap();
        let user = User::new("theme-owner".to_owned(), "hash".to_owned());
        repo.create_user(&user).await.unwrap();

        let idx = repo
            .add_index(
                Uuid::now_v7(),
                "https://themes.test/index.json",
                "Test Store",
                Some(*user.id),
            )
            .await
            .unwrap();
        assert_eq!(repo.list_indexes().await.unwrap().len(), 1);

        // Duplicate index URL maps cleanly to ThemeIndexTaken.
        let dup = repo
            .add_index(
                Uuid::now_v7(),
                "https://themes.test/index.json",
                "Duplicate",
                Some(*user.id),
            )
            .await;
        assert!(matches!(dup, Err(RepositoryError::ThemeIndexTaken)));

        let m1 = manifest("planrs-test.one", "One");
        let bytes1 = serde_json::to_vec(&m1).unwrap();
        let sha1 = sha256_hex(&bytes1);

        let m2 = manifest("planrs-test.two", "Two");
        let bytes2 = serde_json::to_vec(&m2).unwrap();
        let sha2 = sha256_hex(&bytes2);

        let inst1 = repo
            .create_installation(NewThemeInstallation {
                id: Uuid::now_v7(),
                index_id: Some(idx.id),
                theme_id: m1.id.clone(),
                name: "One".to_owned(),
                version: "1.0.0".to_owned(),
                artifact_sha256: sha1.clone(),
                artifact_bytes: bytes1.clone(),
                public_key: None,
                manifest: m1.clone(),
                enabled: true,
                is_workspace_default: true,
                created_by: Some(*user.id),
            })
            .await
            .unwrap();
        assert!(inst1.is_workspace_default);
        assert_eq!(repo.get_artifact(&sha1).await.unwrap(), Some(bytes1));

        // Creating a second default atomically clears the first.
        let inst2 = repo
            .create_installation(NewThemeInstallation {
                id: Uuid::now_v7(),
                index_id: Some(idx.id),
                theme_id: m2.id.clone(),
                name: "Two".to_owned(),
                version: "1.0.0".to_owned(),
                artifact_sha256: sha2.clone(),
                artifact_bytes: bytes2.clone(),
                public_key: None,
                manifest: m2.clone(),
                enabled: true,
                is_workspace_default: true,
                created_by: Some(*user.id),
            })
            .await
            .unwrap();
        assert!(inst2.is_workspace_default);
        assert!(
            !repo
                .get_installation(inst1.id)
                .await
                .unwrap()
                .unwrap()
                .is_workspace_default
        );

        // Concurrent workspace-default promotion serializes without 23505 failure.
        let (r1, r2) = tokio::join!(
            repo.update_installation(
                inst1.id,
                ThemeInstallationPatch {
                    name: None,
                    enabled: None,
                    is_workspace_default: Some(true),
                },
            ),
            repo.update_installation(
                inst2.id,
                ThemeInstallationPatch {
                    name: None,
                    enabled: None,
                    is_workspace_default: Some(true),
                },
            ),
        );
        assert!(r1.is_ok(), "concurrent default update 1 failed: {r1:?}");
        assert!(r2.is_ok(), "concurrent default update 2 failed: {r2:?}");
        let all = repo.list_installations().await.unwrap();
        assert_eq!(
            all.iter().filter(|i| i.is_workspace_default).count(),
            1,
            "exactly one workspace default must remain"
        );

        // Ensure inst2 is default, then disabling it with is_workspace_default: None clears default.
        repo.update_installation(
            inst2.id,
            ThemeInstallationPatch {
                name: None,
                enabled: Some(true),
                is_workspace_default: Some(true),
            },
        )
        .await
        .unwrap();
        let updated = repo
            .update_installation(
                inst2.id,
                ThemeInstallationPatch {
                    name: None,
                    enabled: Some(false),
                    is_workspace_default: None,
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert!(!updated.enabled);
        assert!(!updated.is_workspace_default);

        // Upgrading installation atomically stores the new artifact and bumps revision.
        let mut m2_v2 = m2.clone();
        m2_v2.version = "2.0.0".to_owned();
        let bytes2_v2 = serde_json::to_vec(&m2_v2).unwrap();
        let sha2_v2 = sha256_hex(&bytes2_v2);
        let upgraded = repo
            .upgrade_installation(UpgradeThemeInstallation {
                id: inst2.id,
                index_id: Some(idx.id),
                version: "2.0.0".to_owned(),
                artifact_sha256: sha2_v2.clone(),
                artifact_bytes: bytes2_v2.clone(),
                manifest: m2_v2,
            })
            .await
            .unwrap()
            .unwrap();
        assert_eq!(upgraded.version, "2.0.0");
        assert_eq!(upgraded.revision, updated.revision + 1);
        assert_eq!(repo.get_artifact(&sha2_v2).await.unwrap(), Some(bytes2_v2));

        // Deleting an index ON DELETE SET NULLs installations.index_id while keeping installations.
        assert!(repo.delete_index(idx.id).await.unwrap());
        let after_idx_del = repo.get_installation(inst1.id).await.unwrap().unwrap();
        assert_eq!(after_idx_del.index_id, None);

        // Save and reload user appearance preferences.
        let saved = repo
            .save_user_appearance(&UserAppearanceRecord {
                user_id: *user.id,
                theme_selection: ThemeSelection::Installed,
                theme_installation_id: Some(inst1.id),
                theme_options: BTreeMap::new(),
                custom_theme: Some(m1.clone()),
                updated_at: chrono::Utc::now(),
            })
            .await
            .unwrap();
        assert_eq!(saved.theme_selection, ThemeSelection::Installed);
        assert_eq!(saved.theme_installation_id, Some(inst1.id));
        assert!(saved.custom_theme.is_some());

        // Deleting an installation ON DELETE SET NULLs user_preferences.theme_installation_id
        // and allows artifact GC to reclaim unreferenced blobs (sha1 + old sha2).
        assert!(repo.delete_installation(inst1.id).await.unwrap());
        let reloaded_pref = repo.get_user_appearance(*user.id).await.unwrap().unwrap();
        assert_eq!(reloaded_pref.theme_installation_id, None);
        assert_eq!(repo.delete_unreferenced_artifacts().await.unwrap(), 2);
        assert!(repo.get_artifact(&sha1).await.unwrap().is_none());
        assert!(repo.get_artifact(&sha2).await.unwrap().is_none());
        assert!(repo.get_artifact(&sha2_v2).await.unwrap().is_some());
    })
    .await;
}
