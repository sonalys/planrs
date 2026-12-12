//! [`ThemeRepository`] on PostgreSQL (DR-0105,
//! `migrations/202612120004_themes.sql`).

use std::collections::BTreeMap;

use async_trait::async_trait;
use planrs_themes::ThemeManifest;
use serde_json::Value;
use sqlx::{postgres::PgRow, types::Json};
use uuid::Uuid;

use super::{PostgresRepository, column};
use crate::ports::{
    error::{RepositoryError, RepositoryResult},
    themes::{
        NewThemeInstallation, ThemeIndexRecord, ThemeInstallation, ThemeInstallationPatch,
        ThemeRepository, ThemeSelection, UpgradeThemeInstallation, UserAppearanceRecord,
    },
};

fn is_unique_violation(error: &sqlx::Error) -> bool {
    error
        .as_database_error()
        .is_some_and(sqlx::error::DatabaseError::is_unique_violation)
}

fn json_column<T: serde::de::DeserializeOwned>(row: &PgRow, name: &str) -> RepositoryResult<T> {
    let Json(value) = column::<Json<Value>>(row, name)?;
    serde_json::from_value(value)
        .map_err(RepositoryError::corrupt("A stored theme record is invalid"))
}

fn to_json<T: serde::Serialize>(value: &T) -> RepositoryResult<Json<Value>> {
    serde_json::to_value(value)
        .map(Json)
        .map_err(RepositoryError::corrupt("Failed to encode a theme record"))
}

fn index_from_row(row: &PgRow) -> RepositoryResult<ThemeIndexRecord> {
    Ok(ThemeIndexRecord {
        id: column(row, "id")?,
        url: column(row, "url")?,
        name: column(row, "name")?,
        added_by: column(row, "added_by")?,
        added_at: column(row, "added_at")?,
        last_error: column(row, "last_error")?,
    })
}

fn installation_from_row(row: &PgRow) -> RepositoryResult<ThemeInstallation> {
    Ok(ThemeInstallation {
        id: column(row, "id")?,
        name: column(row, "name")?,
        index_id: column(row, "index_id")?,
        theme_id: column(row, "theme_id")?,
        version: column(row, "version")?,
        artifact_sha256: column(row, "artifact_sha256")?,
        public_key: column(row, "public_key")?,
        manifest: json_column(row, "manifest")?,
        enabled: column(row, "enabled")?,
        is_workspace_default: column(row, "is_workspace_default")?,
        revision: column(row, "revision")?,
        created_by: column(row, "created_by")?,
        created_at: column(row, "created_at")?,
        updated_at: column(row, "updated_at")?,
    })
}

fn appearance_from_row(row: &PgRow) -> RepositoryResult<UserAppearanceRecord> {
    let selection_raw: String = column(row, "theme_selection")?;
    let theme_selection = ThemeSelection::parse(&selection_raw).ok_or_else(|| {
        RepositoryError::corrupt::<String>("Invalid theme_selection value")(selection_raw)
    })?;
    let theme_options: BTreeMap<String, BTreeMap<String, Value>> =
        json_column(row, "theme_options")?;
    let custom_theme = column::<Option<Json<Value>>>(row, "custom_theme")?
        .map(|Json(val)| {
            serde_json::from_value::<ThemeManifest>(val).map_err(RepositoryError::corrupt(
                "A stored custom theme manifest is invalid",
            ))
        })
        .transpose()?;
    Ok(UserAppearanceRecord {
        user_id: column(row, "user_id")?,
        theme_selection,
        theme_installation_id: column(row, "theme_installation_id")?,
        theme_options,
        custom_theme,
        updated_at: column(row, "updated_at")?,
    })
}

const WORKSPACE_DEFAULT_LOCK_KEY: &str = "theme_installations_workspace_default";

#[async_trait]
impl ThemeRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_indexes(&self) -> RepositoryResult<Vec<ThemeIndexRecord>> {
        let rows = sqlx::query(
            "SELECT id, url, name, added_by, added_at, last_error \
             FROM theme_indexes ORDER BY added_at ASC, id ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list theme indexes"))?;
        rows.iter().map(index_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_index(&self, id: Uuid) -> RepositoryResult<Option<ThemeIndexRecord>> {
        let row = sqlx::query(
            "SELECT id, url, name, added_by, added_at, last_error \
             FROM theme_indexes WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to read a theme index"))?;
        row.as_ref().map(index_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn add_index(
        &self,
        id: Uuid,
        url: &str,
        name: &str,
        added_by: Option<Uuid>,
    ) -> RepositoryResult<ThemeIndexRecord> {
        let row = sqlx::query(
            "INSERT INTO theme_indexes (id, url, name, added_by) \
             VALUES ($1, $2, $3, $4) \
             RETURNING id, url, name, added_by, added_at, last_error",
        )
        .bind(id)
        .bind(url)
        .bind(name)
        .bind(added_by)
        .fetch_one(&self.pool)
        .await
        .map_err(|error| {
            if is_unique_violation(&error) {
                RepositoryError::ThemeIndexTaken
            } else {
                RepositoryError::storage("Failed to add a theme index")(error)
            }
        })?;
        index_from_row(&row)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn set_index_status(
        &self,
        id: Uuid,
        name: Option<&str>,
        last_error: Option<&str>,
    ) -> RepositoryResult<()> {
        sqlx::query(
            "UPDATE theme_indexes \
             SET name = COALESCE($2, name), last_error = $3 \
             WHERE id = $1",
        )
        .bind(id)
        .bind(name)
        .bind(last_error)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to update a theme index"))?;
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_index(&self, id: Uuid) -> RepositoryResult<bool> {
        let result = sqlx::query("DELETE FROM theme_indexes WHERE id = $1")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(RepositoryError::storage("Failed to delete a theme index"))?;
        Ok(result.rows_affected() > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_artifact(&self, sha256: &str) -> RepositoryResult<Option<Vec<u8>>> {
        let row = sqlx::query("SELECT bytes FROM theme_artifacts WHERE sha256 = $1")
            .bind(sha256)
            .fetch_optional(&self.pool)
            .await
            .map_err(RepositoryError::storage("Failed to read a theme artifact"))?;
        row.as_ref()
            .map(|r| column::<Vec<u8>>(r, "bytes"))
            .transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_unreferenced_artifacts(&self) -> RepositoryResult<u64> {
        let result = sqlx::query(
            "DELETE FROM theme_artifacts a \
             WHERE NOT EXISTS ( \
               SELECT 1 FROM theme_installations i WHERE i.artifact_sha256 = a.sha256 \
             )",
        )
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to delete unreferenced theme artifacts",
        ))?;
        Ok(result.rows_affected())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_installations(&self) -> RepositoryResult<Vec<ThemeInstallation>> {
        let rows = sqlx::query(
            "SELECT id, name, index_id, theme_id, version, artifact_sha256, \
                    public_key, manifest, enabled, is_workspace_default, revision, \
                    created_by, created_at, updated_at \
             FROM theme_installations ORDER BY created_at ASC, id ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list theme installations",
        ))?;
        rows.iter().map(installation_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_installation(&self, id: Uuid) -> RepositoryResult<Option<ThemeInstallation>> {
        let row = sqlx::query(
            "SELECT id, name, index_id, theme_id, version, artifact_sha256, \
                    public_key, manifest, enabled, is_workspace_default, revision, \
                    created_by, created_at, updated_at \
             FROM theme_installations WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to read a theme installation",
        ))?;
        row.as_ref().map(installation_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_installation(
        &self,
        new: NewThemeInstallation,
    ) -> RepositoryResult<ThemeInstallation> {
        let manifest_json = to_json(&new.manifest)?;
        let artifact_size = i32::try_from(new.artifact_bytes.len()).map_err(|_| {
            RepositoryError::corrupt::<&str>("Theme artifact size exceeds i32")("overflow")
        })?;
        let effective_default = new.enabled && new.is_workspace_default;
        let mut tx = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start theme transaction",
        ))?;
        sqlx::query(
            "INSERT INTO theme_artifacts (sha256, bytes, size) \
             VALUES ($1, $2, $3) ON CONFLICT (sha256) DO NOTHING",
        )
        .bind(&new.artifact_sha256)
        .bind(&new.artifact_bytes)
        .bind(artifact_size)
        .execute(&mut *tx)
        .await
        .map_err(RepositoryError::storage("Failed to store a theme artifact"))?;
        if effective_default {
            sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
                .bind(WORKSPACE_DEFAULT_LOCK_KEY)
                .execute(&mut *tx)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to lock workspace default theme",
                ))?;
            sqlx::query(
                "UPDATE theme_installations SET is_workspace_default = FALSE \
                 WHERE is_workspace_default = TRUE",
            )
            .execute(&mut *tx)
            .await
            .map_err(RepositoryError::storage(
                "Failed to clear previous workspace default theme",
            ))?;
        }
        let row = sqlx::query(
            "INSERT INTO theme_installations \
             (id, name, index_id, theme_id, version, artifact_sha256, public_key, \
              manifest, enabled, is_workspace_default, created_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) \
             RETURNING id, name, index_id, theme_id, version, artifact_sha256, \
                       public_key, manifest, enabled, is_workspace_default, revision, \
                       created_by, created_at, updated_at",
        )
        .bind(new.id)
        .bind(&new.name)
        .bind(new.index_id)
        .bind(&new.theme_id)
        .bind(&new.version)
        .bind(&new.artifact_sha256)
        .bind(new.public_key.as_deref())
        .bind(manifest_json)
        .bind(new.enabled)
        .bind(effective_default)
        .bind(new.created_by)
        .fetch_one(&mut *tx)
        .await
        .map_err(RepositoryError::storage("Failed to install theme"))?;
        tx.commit()
            .await
            .map_err(RepositoryError::storage("Failed to commit theme install"))?;
        installation_from_row(&row)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn update_installation(
        &self,
        id: Uuid,
        patch: ThemeInstallationPatch,
    ) -> RepositoryResult<Option<ThemeInstallation>> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to start theme update"))?;
        if patch.is_workspace_default == Some(true) {
            sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
                .bind(WORKSPACE_DEFAULT_LOCK_KEY)
                .execute(&mut *tx)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to lock workspace default theme",
                ))?;
        }
        let Some(existing_row) = sqlx::query(
            "SELECT id, name, index_id, theme_id, version, artifact_sha256, \
                    public_key, manifest, enabled, is_workspace_default, revision, \
                    created_by, created_at, updated_at \
             FROM theme_installations WHERE id = $1 FOR UPDATE",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(RepositoryError::storage(
            "Failed to lock theme installation",
        ))?
        else {
            return Ok(None);
        };
        let existing = installation_from_row(&existing_row)?;
        let next_name = patch.name.unwrap_or(existing.name);
        let next_enabled = patch.enabled.unwrap_or(existing.enabled);
        let next_default = if next_enabled {
            patch
                .is_workspace_default
                .unwrap_or(existing.is_workspace_default)
        } else {
            false
        };
        if next_default && !existing.is_workspace_default {
            sqlx::query(
                "UPDATE theme_installations SET is_workspace_default = FALSE \
                 WHERE is_workspace_default = TRUE AND id <> $1",
            )
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(RepositoryError::storage(
                "Failed to clear previous workspace default theme",
            ))?;
        }
        let row = sqlx::query(
            "UPDATE theme_installations \
             SET name = $2, enabled = $3, is_workspace_default = $4, \
                 revision = revision + 1, updated_at = NOW() \
             WHERE id = $1 \
             RETURNING id, name, index_id, theme_id, version, artifact_sha256, \
                       public_key, manifest, enabled, is_workspace_default, revision, \
                       created_by, created_at, updated_at",
        )
        .bind(id)
        .bind(&next_name)
        .bind(next_enabled)
        .bind(next_default)
        .fetch_one(&mut *tx)
        .await
        .map_err(RepositoryError::storage(
            "Failed to update theme installation",
        ))?;
        tx.commit()
            .await
            .map_err(RepositoryError::storage("Failed to commit theme update"))?;
        Ok(Some(installation_from_row(&row)?))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn upgrade_installation(
        &self,
        upgrade: UpgradeThemeInstallation,
    ) -> RepositoryResult<Option<ThemeInstallation>> {
        let manifest_json = to_json(&upgrade.manifest)?;
        let artifact_size = i32::try_from(upgrade.artifact_bytes.len()).map_err(|_| {
            RepositoryError::corrupt::<&str>("Theme artifact size exceeds i32")("overflow")
        })?;
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to start theme upgrade"))?;
        sqlx::query(
            "INSERT INTO theme_artifacts (sha256, bytes, size) \
             VALUES ($1, $2, $3) ON CONFLICT (sha256) DO NOTHING",
        )
        .bind(&upgrade.artifact_sha256)
        .bind(&upgrade.artifact_bytes)
        .bind(artifact_size)
        .execute(&mut *tx)
        .await
        .map_err(RepositoryError::storage("Failed to store a theme artifact"))?;
        let row = sqlx::query(
            "UPDATE theme_installations \
             SET index_id = COALESCE($2, index_id), version = $3, artifact_sha256 = $4, \
                 manifest = $5, revision = revision + 1, updated_at = NOW() \
             WHERE id = $1 \
             RETURNING id, name, index_id, theme_id, version, artifact_sha256, \
                       public_key, manifest, enabled, is_workspace_default, revision, \
                       created_by, created_at, updated_at",
        )
        .bind(upgrade.id)
        .bind(upgrade.index_id)
        .bind(&upgrade.version)
        .bind(&upgrade.artifact_sha256)
        .bind(manifest_json)
        .fetch_optional(&mut *tx)
        .await
        .map_err(RepositoryError::storage(
            "Failed to upgrade theme installation",
        ))?;
        tx.commit()
            .await
            .map_err(RepositoryError::storage("Failed to commit theme upgrade"))?;
        row.as_ref().map(installation_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_installation(&self, id: Uuid) -> RepositoryResult<bool> {
        let result = sqlx::query("DELETE FROM theme_installations WHERE id = $1")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to delete theme installation",
            ))?;
        Ok(result.rows_affected() > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_appearance(
        &self,
        user_id: Uuid,
    ) -> RepositoryResult<Option<UserAppearanceRecord>> {
        let row = sqlx::query(
            "SELECT user_id, theme_selection, theme_installation_id, theme_options, \
                    custom_theme, updated_at \
             FROM user_preferences WHERE user_id = $1",
        )
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to read user appearance"))?;
        row.as_ref().map(appearance_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn save_user_appearance(
        &self,
        record: &UserAppearanceRecord,
    ) -> RepositoryResult<UserAppearanceRecord> {
        let options_json = to_json(&record.theme_options)?;
        let custom_json = record.custom_theme.as_ref().map(to_json).transpose()?;
        let row = sqlx::query(
            "INSERT INTO user_preferences \
             (user_id, theme_selection, theme_installation_id, theme_options, custom_theme, updated_at) \
             VALUES ($1, $2, $3, $4, $5, NOW()) \
             ON CONFLICT (user_id) DO UPDATE SET \
               theme_selection = EXCLUDED.theme_selection, \
               theme_installation_id = EXCLUDED.theme_installation_id, \
               theme_options = EXCLUDED.theme_options, \
               custom_theme = EXCLUDED.custom_theme, \
               updated_at = NOW() \
             RETURNING user_id, theme_selection, theme_installation_id, theme_options, \
                       custom_theme, updated_at",
        )
        .bind(record.user_id)
        .bind(record.theme_selection.as_str())
        .bind(record.theme_installation_id)
        .bind(options_json)
        .bind(custom_json)
        .fetch_one(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to save user appearance"))?;
        appearance_from_row(&row)
    }
}
