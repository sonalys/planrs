use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use planrs_plugins::secrets::Sealed;
use serde_json::Value;
use sqlx::{Row, postgres::PgRow, types::Json};
use uuid::Uuid;

use super::{PostgresRepository, column, commit_transaction};
use crate::ports::{
    error::{RepositoryError, RepositoryResult},
    plugins::{
        BackgroundStateRecord, BackgroundStatus, DisabledReason, Installation, InstallationState,
        LogQuery, NewLogLine, PluginRepository, SecretChange, StorageChange, StoredLoadError,
        StoredLogLine, level_from_text, level_text, levels_from, source_from_text, source_text,
    },
};
macro_rules! select_installations {
    ($rest:literal) => {
        concat!(
            "SELECT i.id, i.name, i.repository_id, i.plugin_id, i.version, i.artifact_sha256, \
                i.public_key, i.manifest, i.functions, i.triggers, i.settings, i.grants, i.limits, \
                i.enabled, i.disabled_reason, i.load_error, i.revision, i.created_by, \
                i.created_at, i.updated_at, \
                ARRAY(SELECT s.key FROM plugin_secrets s \
                      WHERE s.installation_id = i.id ORDER BY s.key) AS secret_keys, \
                (SELECT COALESCE(SUM(octet_length(t.key) + octet_length(t.value)), 0)::BIGINT \
                 FROM plugin_storage t WHERE t.installation_id = i.id) AS storage_used \
             FROM plugin_installations i ",
            $rest
        )
    };
}

fn json_column<T: serde::de::DeserializeOwned>(row: &PgRow, name: &str) -> RepositoryResult<T> {
    let Json(value) = column::<Json<Value>>(row, name)?;
    serde_json::from_value(value).map_err(RepositoryError::corrupt(
        "A stored plugin installation is invalid",
    ))
}

fn to_json<T: serde::Serialize>(value: &T) -> RepositoryResult<Json<Value>> {
    serde_json::to_value(value)
        .map(Json)
        .map_err(RepositoryError::corrupt(
            "Failed to encode a plugin installation",
        ))
}

fn installation_from_row(row: &PgRow) -> RepositoryResult<Installation> {
    let disabled_reason = column::<Option<String>>(row, "disabled_reason")?
        .map(|text| {
            DisabledReason::parse(&text).ok_or_else(|| {
                RepositoryError::corrupt::<String>("A stored plugin state is invalid")(text)
            })
        })
        .transpose()?;
    let load_error = column::<Option<Json<Value>>>(row, "load_error")?
        .map(|Json(value)| {
            serde_json::from_value::<StoredLoadError>(value).map_err(RepositoryError::corrupt(
                "A stored plugin load error is invalid",
            ))
        })
        .transpose()?;
    let storage_used = u64::try_from(column::<i64>(row, "storage_used")?).unwrap_or(0);
    Ok(Installation {
        id: column(row, "id")?,
        name: column(row, "name")?,
        repository_id: column(row, "repository_id")?,
        plugin_id: column(row, "plugin_id")?,
        version: column(row, "version")?,
        sha256: column(row, "artifact_sha256")?,
        public_key: column(row, "public_key")?,
        manifest: json_column(row, "manifest")?,
        functions: json_column(row, "functions")?,
        triggers: json_column(row, "triggers")?,
        settings: json_column(row, "settings")?,
        grants: json_column(row, "grants")?,
        limits: json_column(row, "limits")?,
        enabled: column(row, "enabled")?,
        disabled_reason,
        load_error,
        revision: column(row, "revision")?,
        created_by: column(row, "created_by")?,
        created_at: column(row, "created_at")?,
        updated_at: column(row, "updated_at")?,
        secret_keys: column(row, "secret_keys")?,
        storage_used,
    })
}

fn background_state_from_row(row: &PgRow) -> RepositoryResult<BackgroundStateRecord> {
    let status_text = column::<String>(row, "status")?;
    let status = BackgroundStatus::parse(&status_text).ok_or_else(|| {
        RepositoryError::corrupt::<String>("A stored plugin background status is invalid")(
            status_text,
        )
    })?;
    let events_emitted = u64::try_from(column::<i64>(row, "events_emitted")?).unwrap_or(0);
    let restarts = u32::try_from(column::<i32>(row, "restarts")?).unwrap_or(0);
    Ok(BackgroundStateRecord {
        installation_id: column(row, "installation_id")?,
        owner_id: column(row, "owner_id")?,
        lease_until: column(row, "lease_until")?,
        status,
        started_at: column(row, "started_at")?,
        last_heartbeat_at: column(row, "last_heartbeat_at")?,
        last_event_at: column(row, "last_event_at")?,
        events_emitted,
        restarts,
        last_error: column(row, "last_error")?,
        updated_at: column(row, "updated_at")?,
    })
}

fn log_line_from_row(row: &PgRow) -> RepositoryResult<StoredLogLine> {
    let corrupt = |text: String| {
        RepositoryError::corrupt::<String>("A stored plugin log line is invalid")(text)
    };
    let level = column::<String>(row, "level")?;
    let source = column::<String>(row, "source")?;
    Ok(StoredLogLine {
        id: column(row, "id")?,
        at: column(row, "at")?,
        level: level_from_text(&level).ok_or_else(|| corrupt(level.clone()))?,
        source: source_from_text(&source).ok_or_else(|| corrupt(source.clone()))?,
        message: column(row, "message")?,
        call_id: column(row, "call_id")?,
        automation_id: column(row, "automation_id")?,
        document_id: column(row, "document_id")?,
    })
}

#[async_trait::async_trait]
impl PluginRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn put_artifact(&self, sha256: &str, bytes: &[u8]) -> RepositoryResult<()> {
        let size = i32::try_from(bytes.len()).map_err(RepositoryError::storage(
            "A plugin file is too large to keep",
        ))?;
        sqlx::query(
            "INSERT INTO plugin_artifacts (sha256, bytes, size) VALUES ($1, $2, $3) \
             ON CONFLICT (sha256) DO NOTHING",
        )
        .bind(sha256)
        .bind(bytes)
        .bind(size)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to keep a plugin file"))?;
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_artifact(&self, sha256: &str) -> RepositoryResult<Option<Vec<u8>>> {
        let row = sqlx::query("SELECT bytes FROM plugin_artifacts WHERE sha256 = $1")
            .bind(sha256)
            .fetch_optional(&self.pool)
            .await
            .map_err(RepositoryError::storage("Failed to read a plugin file"))?;
        row.as_ref().map(|row| column(row, "bytes")).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_unreferenced_artifacts(&self) -> RepositoryResult<u64> {
        let done = sqlx::query(
            "DELETE FROM plugin_artifacts a WHERE NOT EXISTS \
                (SELECT 1 FROM plugin_installations i WHERE i.artifact_sha256 = a.sha256)",
        )
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to remove unused plugin files",
        ))?;
        Ok(done.rows_affected())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_installations(&self) -> RepositoryResult<Vec<Installation>> {
        let rows = sqlx::query(select_installations!(
            "ORDER BY lower(i.name), i.created_at, i.id"
        ))
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list plugin installations",
        ))?;
        rows.iter().map(installation_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_installation(&self, id: Uuid) -> RepositoryResult<Option<Installation>> {
        let row = sqlx::query(select_installations!("WHERE i.id = $1"))
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to load a plugin installation",
            ))?;
        row.as_ref().map(installation_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_installation(
        &self,
        installation: &Installation,
        secrets: &[(String, Sealed)],
    ) -> RepositoryResult<()> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start installing a plugin",
        ))?;
        sqlx::query(
            "INSERT INTO plugin_installations \
                (id, name, repository_id, plugin_id, version, artifact_sha256, public_key, manifest, \
                 functions, triggers, settings, grants, limits, enabled, disabled_reason, \
                 load_error, revision, created_by, created_at, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, \
                     $17, $18, $19, $20)",
        )
        .bind(installation.id)
        .bind(&installation.name)
        .bind(installation.repository_id)
        .bind(&installation.plugin_id)
        .bind(&installation.version)
        .bind(&installation.sha256)
        .bind(&installation.public_key)
        .bind(to_json(&installation.manifest)?)
        .bind(to_json(&installation.functions)?)
        .bind(to_json(&installation.triggers)?)
        .bind(to_json(&installation.settings)?)
        .bind(to_json(&installation.grants)?)
        .bind(to_json(&installation.limits)?)
        .bind(installation.enabled)
        .bind(installation.disabled_reason.map(DisabledReason::as_str))
        .bind(installation.load_error.as_ref().map(to_json).transpose()?)
        .bind(installation.revision)
        .bind(installation.created_by)
        .bind(installation.created_at)
        .bind(installation.updated_at)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to install a plugin"))?;
        for (key, sealed) in secrets {
            sqlx::query(
                "INSERT INTO plugin_secrets (installation_id, key, nonce, ciphertext) \
                 VALUES ($1, $2, $3, $4)",
            )
            .bind(installation.id)
            .bind(key)
            .bind(&sealed.nonce)
            .bind(&sealed.ciphertext)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to keep a plugin secret"))?;
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage("Failed to install a plugin"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn update_installation(
        &self,
        installation: &Installation,
        secrets: &[SecretChange],
    ) -> RepositoryResult<Option<Installation>> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start changing a plugin installation",
        ))?;
        let done = sqlx::query(
            "UPDATE plugin_installations SET name = $2, settings = $3, grants = $4, limits = $5, \
                enabled = $6, disabled_reason = $7, load_error = $8, \
                revision = revision + 1, updated_at = now() \
             WHERE id = $1",
        )
        .bind(installation.id)
        .bind(&installation.name)
        .bind(to_json(&installation.settings)?)
        .bind(to_json(&installation.grants)?)
        .bind(to_json(&installation.limits)?)
        .bind(installation.enabled)
        .bind(installation.disabled_reason.map(DisabledReason::as_str))
        .bind(installation.load_error.as_ref().map(to_json).transpose()?)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to change a plugin installation",
        ))?;
        if done.rows_affected() == 0 {
            return Ok(None);
        }
        for (key, sealed) in secrets {
            match sealed {
                Some(sealed) => sqlx::query(
                    "INSERT INTO plugin_secrets (installation_id, key, nonce, ciphertext) \
                     VALUES ($1, $2, $3, $4) \
                     ON CONFLICT (installation_id, key) \
                     DO UPDATE SET nonce = EXCLUDED.nonce, ciphertext = EXCLUDED.ciphertext",
                )
                .bind(installation.id)
                .bind(key)
                .bind(&sealed.nonce)
                .bind(&sealed.ciphertext),
                None => sqlx::query(
                    "DELETE FROM plugin_secrets WHERE installation_id = $1 AND key = $2",
                )
                .bind(installation.id)
                .bind(key),
            }
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to change a plugin secret"))?;
        }
        let row = sqlx::query(select_installations!("WHERE i.id = $1"))
            .bind(installation.id)
            .fetch_one(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to load a plugin installation",
            ))?;
        let saved = installation_from_row(&row)?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to change a plugin installation",
            ))?;
        Ok(Some(saved))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn upgrade_installation(
        &self,
        installation: &Installation,
        secrets: &[SecretChange],
    ) -> RepositoryResult<Option<Installation>> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start upgrading a plugin installation",
        ))?;
        let done = sqlx::query(
            "UPDATE plugin_installations SET repository_id = $2, version = $3, artifact_sha256 = $4, \
                manifest = $5, functions = $6, triggers = $7, settings = $8, grants = $9, \
                limits = $10, enabled = $11, disabled_reason = $12, load_error = $13, \
                revision = revision + 1, updated_at = now() \
             WHERE id = $1",
        )
        .bind(installation.id)
        .bind(installation.repository_id)
        .bind(&installation.version)
        .bind(&installation.sha256)
        .bind(to_json(&installation.manifest)?)
        .bind(to_json(&installation.functions)?)
        .bind(to_json(&installation.triggers)?)
        .bind(to_json(&installation.settings)?)
        .bind(to_json(&installation.grants)?)
        .bind(to_json(&installation.limits)?)
        .bind(installation.enabled)
        .bind(installation.disabled_reason.map(DisabledReason::as_str))
        .bind(installation.load_error.as_ref().map(to_json).transpose()?)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to upgrade a plugin installation",
        ))?;
        if done.rows_affected() == 0 {
            return Ok(None);
        }
        for (key, sealed) in secrets {
            match sealed {
                Some(sealed) => sqlx::query(
                    "INSERT INTO plugin_secrets (installation_id, key, nonce, ciphertext) \
                     VALUES ($1, $2, $3, $4) \
                     ON CONFLICT (installation_id, key) \
                     DO UPDATE SET nonce = EXCLUDED.nonce, ciphertext = EXCLUDED.ciphertext",
                )
                .bind(installation.id)
                .bind(key)
                .bind(&sealed.nonce)
                .bind(&sealed.ciphertext),
                None => sqlx::query(
                    "DELETE FROM plugin_secrets WHERE installation_id = $1 AND key = $2",
                )
                .bind(installation.id)
                .bind(key),
            }
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to change a plugin secret"))?;
        }
        let row = sqlx::query(select_installations!("WHERE i.id = $1"))
            .bind(installation.id)
            .fetch_one(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to load a plugin installation",
            ))?;
        let saved = installation_from_row(&row)?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to upgrade a plugin installation",
            ))?;
        Ok(Some(saved))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_installation(&self, id: Uuid) -> RepositoryResult<bool> {
        let done = sqlx::query("DELETE FROM plugin_installations WHERE id = $1")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to remove a plugin installation",
            ))?;
        Ok(done.rows_affected() > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn secrets(&self, id: Uuid) -> RepositoryResult<Vec<(String, Sealed)>> {
        let rows = sqlx::query(
            "SELECT key, nonce, ciphertext FROM plugin_secrets \
             WHERE installation_id = $1 ORDER BY key",
        )
        .bind(id)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to read plugin secrets"))?;
        rows.iter()
            .map(|row| {
                Ok((
                    column(row, "key")?,
                    Sealed {
                        nonce: column(row, "nonce")?,
                        ciphertext: column(row, "ciphertext")?,
                    },
                ))
            })
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn turn_off(
        &self,
        id: Uuid,
        revision: Option<i64>,
        reason: DisabledReason,
        load_error: Option<&StoredLoadError>,
    ) -> RepositoryResult<bool> {
        let result = sqlx::query(
            "UPDATE plugin_installations SET enabled = false, disabled_reason = $2, \
                load_error = COALESCE($3, load_error), revision = revision + 1, \
                updated_at = now() \
             WHERE id = $1 AND ($4::bigint IS NULL OR revision = $4)",
        )
        .bind(id)
        .bind(reason.as_str())
        .bind(load_error.map(to_json).transpose()?)
        .bind(revision)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to turn a plugin off"))?;
        Ok(result.rows_affected() > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn turn_on(&self, id: Uuid) -> RepositoryResult<()> {
        sqlx::query(
            "UPDATE plugin_installations SET enabled = true, disabled_reason = NULL, \
                load_error = NULL, revision = revision + 1, updated_at = now() \
             WHERE id = $1",
        )
        .bind(id)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to turn a plugin on"))?;
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn rename_installation(
        &self,
        id: Uuid,
        name: &str,
    ) -> RepositoryResult<Option<Installation>> {
        let done = sqlx::query(
            "UPDATE plugin_installations SET name = $2, updated_at = now() WHERE id = $1",
        )
        .bind(id)
        .bind(name)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to rename a plugin installation",
        ))?;
        if done.rows_affected() == 0 {
            return Ok(None);
        }
        self.get_installation(id).await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn revision_and_state(&self, id: Uuid) -> RepositoryResult<Option<InstallationState>> {
        let row = sqlx::query(
            "SELECT id, name, revision, enabled FROM plugin_installations WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to read a plugin's state"))?;
        row.as_ref()
            .map(|row| {
                Ok(InstallationState {
                    id: column(row, "id")?,
                    name: column(row, "name")?,
                    revision: column(row, "revision")?,
                    enabled: column(row, "enabled")?,
                })
            })
            .transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn bump_revision(&self, id: Uuid) -> RepositoryResult<bool> {
        let done = sqlx::query(
            "UPDATE plugin_installations SET revision = revision + 1, updated_at = now() \
             WHERE id = $1",
        )
        .bind(id)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to raise a plugin installation's revision",
        ))?;
        Ok(done.rows_affected() > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_background_state(
        &self,
        id: Uuid,
    ) -> RepositoryResult<Option<BackgroundStateRecord>> {
        let row = sqlx::query(
            "SELECT installation_id, owner_id, lease_until, status, started_at, \
                    last_heartbeat_at, last_event_at, events_emitted, restarts, last_error, \
                    updated_at \
             FROM plugin_background_state WHERE installation_id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to read a plugin background state",
        ))?;
        row.as_ref().map(background_state_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_background_states(&self) -> RepositoryResult<Vec<BackgroundStateRecord>> {
        let rows = sqlx::query(
            "SELECT installation_id, owner_id, lease_until, status, started_at, \
                    last_heartbeat_at, last_event_at, events_emitted, restarts, last_error, \
                    updated_at \
             FROM plugin_background_state",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list plugin background states",
        ))?;
        rows.iter().map(background_state_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn claim_background_lease(
        &self,
        installation_id: Uuid,
        owner_id: Uuid,
        now: DateTime<Utc>,
        lease_until: DateTime<Utc>,
    ) -> RepositoryResult<bool> {
        let done = sqlx::query(
            "INSERT INTO plugin_background_state \
                (installation_id, owner_id, lease_until, status, started_at, last_heartbeat_at, \
                 updated_at) \
             VALUES ($1, $2, $4, 'running', $3, $3, $3) \
             ON CONFLICT (installation_id) DO UPDATE SET \
                owner_id = $2, \
                lease_until = $4, \
                status = 'running', \
                started_at = $3, \
                last_heartbeat_at = $3, \
                updated_at = $3 \
             WHERE plugin_background_state.owner_id IS NULL \
                OR plugin_background_state.owner_id = $2 \
                OR plugin_background_state.lease_until IS NULL \
                OR plugin_background_state.lease_until <= $3",
        )
        .bind(installation_id)
        .bind(owner_id)
        .bind(now)
        .bind(lease_until)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to claim a plugin background lease",
        ))?;
        Ok(done.rows_affected() > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn renew_background_lease(
        &self,
        installation_id: Uuid,
        owner_id: Uuid,
        now: DateTime<Utc>,
        lease_until: DateTime<Utc>,
    ) -> RepositoryResult<bool> {
        let done = sqlx::query(
            "UPDATE plugin_background_state \
             SET lease_until = $4, last_heartbeat_at = $3, updated_at = $3 \
             WHERE installation_id = $1 AND owner_id = $2",
        )
        .bind(installation_id)
        .bind(owner_id)
        .bind(now)
        .bind(lease_until)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to renew a plugin background lease",
        ))?;
        Ok(done.rows_affected() > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn release_background_lease(
        &self,
        installation_id: Uuid,
        owner_id: Uuid,
        status: BackgroundStatus,
        restarts: Option<u32>,
        last_error: Option<&str>,
        now: DateTime<Utc>,
    ) -> RepositoryResult<()> {
        let restarts = restarts.map(|count| i32::try_from(count).unwrap_or(i32::MAX));
        sqlx::query(
            "UPDATE plugin_background_state \
             SET owner_id = NULL, lease_until = NULL, status = $3, \
                 restarts = COALESCE($4, restarts), last_error = $5, updated_at = $6 \
             WHERE installation_id = $1 AND owner_id = $2",
        )
        .bind(installation_id)
        .bind(owner_id)
        .bind(status.as_str())
        .bind(restarts)
        .bind(last_error)
        .bind(now)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to release a plugin background lease",
        ))?;
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn record_background_event(
        &self,
        installation_id: Uuid,
        at: DateTime<Utc>,
    ) -> RepositoryResult<()> {
        sqlx::query(
            "UPDATE plugin_background_state \
             SET last_event_at = $2, events_emitted = events_emitted + 1, updated_at = $2 \
             WHERE installation_id = $1",
        )
        .bind(installation_id)
        .bind(at)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to record a plugin background event",
        ))?;
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn mark_background_healthy(
        &self,
        installation_id: Uuid,
        owner_id: Uuid,
        now: DateTime<Utc>,
    ) -> RepositoryResult<()> {
        sqlx::query(
            "UPDATE plugin_background_state \
             SET restarts = 0, last_error = NULL, updated_at = $3 \
             WHERE installation_id = $1 AND owner_id = $2",
        )
        .bind(installation_id)
        .bind(owner_id)
        .bind(now)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to mark a plugin background activity healthy",
        ))?;
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn reset_background_state(
        &self,
        installation_id: Uuid,
        status: BackgroundStatus,
        now: DateTime<Utc>,
    ) -> RepositoryResult<()> {
        sqlx::query(
            "UPDATE plugin_background_state \
             SET restarts = 0, last_error = NULL, \
                 status = CASE WHEN owner_id IS NULL OR lease_until IS NULL OR lease_until <= $3 \
                               THEN $2 ELSE status END, \
                 updated_at = $3 \
             WHERE installation_id = $1",
        )
        .bind(installation_id)
        .bind(status.as_str())
        .bind(now)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to reset a plugin background state",
        ))?;
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn storage(&self, id: Uuid) -> RepositoryResult<BTreeMap<String, Vec<u8>>> {
        let rows = sqlx::query("SELECT key, value FROM plugin_storage WHERE installation_id = $1")
            .bind(id)
            .fetch_all(&self.pool)
            .await
            .map_err(RepositoryError::storage("Failed to read a plugin's store"))?;
        rows.iter()
            .map(|row| Ok((column(row, "key")?, column(row, "value")?)))
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn storage_get(&self, id: Uuid, key: &str) -> RepositoryResult<Option<Vec<u8>>> {
        let row =
            sqlx::query("SELECT value FROM plugin_storage WHERE installation_id = $1 AND key = $2")
                .bind(id)
                .bind(key)
                .fetch_optional(&self.pool)
                .await
                .map_err(RepositoryError::storage("Failed to read a plugin's store"))?;
        row.as_ref().map(|row| column(row, "value")).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn storage_keys(&self, id: Uuid) -> RepositoryResult<Vec<String>> {
        let rows =
            sqlx::query("SELECT key FROM plugin_storage WHERE installation_id = $1 ORDER BY key")
                .bind(id)
                .fetch_all(&self.pool)
                .await
                .map_err(RepositoryError::storage("Failed to read a plugin's store"))?;
        rows.iter().map(|row| column(row, "key")).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn commit_storage(
        &self,
        id: Uuid,
        change: &StorageChange,
        quota: u64,
    ) -> RepositoryResult<()> {
        self.commit_storage_inner(id, None, change, quota).await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn commit_background_storage(
        &self,
        id: Uuid,
        owner_id: Uuid,
        now: DateTime<Utc>,
        change: &StorageChange,
        quota: u64,
    ) -> RepositoryResult<()> {
        self.commit_storage_inner(id, Some((owner_id, now)), change, quota)
            .await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn clear_storage(&self, id: Uuid) -> RepositoryResult<()> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start emptying a plugin's store",
        ))?;
        let exists = sqlx::query("SELECT 1 FROM plugin_installations WHERE id = $1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to lock a plugin's store"))?;
        if exists.is_none() {
            return Ok(());
        }
        sqlx::query("DELETE FROM plugin_storage WHERE installation_id = $1")
            .bind(id)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to empty a plugin's store"))?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage("Failed to empty a plugin's store"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn storage_used(&self, id: Uuid) -> RepositoryResult<u64> {
        let used: i64 = sqlx::query(
            "SELECT COALESCE(SUM(octet_length(key) + octet_length(value)), 0)::BIGINT AS used \
             FROM plugin_storage WHERE installation_id = $1",
        )
        .bind(id)
        .fetch_one(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to measure a plugin's store",
        ))?
        .try_get("used")
        .map_err(RepositoryError::corrupt("Failed to decode a stored column"))?;
        Ok(u64::try_from(used).unwrap_or(0))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn append_logs(&self, id: Uuid, lines: &[NewLogLine]) -> RepositoryResult<()> {
        if lines.is_empty() {
            return Ok(());
        }
        let levels: Vec<&str> = lines.iter().map(|line| level_text(line.level)).collect();
        let sources: Vec<&str> = lines.iter().map(|line| source_text(line.source)).collect();
        let messages: Vec<&str> = lines.iter().map(|line| line.message.as_str()).collect();
        let call_ids: Vec<Option<Uuid>> = lines.iter().map(|line| line.call_id).collect();
        let automation_ids: Vec<Option<&str>> = lines
            .iter()
            .map(|line| line.automation_id.as_deref())
            .collect();
        let document_ids: Vec<Option<Uuid>> = lines.iter().map(|line| line.document_id).collect();
        sqlx::query(
            "INSERT INTO plugin_logs \
                (installation_id, level, source, message, call_id, automation_id, document_id) \
             SELECT $1::UUID, l.level, l.source, l.message, l.call_id, l.automation_id, \
                    l.document_id \
             FROM UNNEST($2::text[], $3::text[], $4::text[], $5::uuid[], $6::text[], \
                         $7::uuid[]) WITH ORDINALITY \
                 AS l (level, source, message, call_id, automation_id, document_id, n) \
             ORDER BY l.n",
        )
        .bind(id)
        .bind(levels)
        .bind(sources)
        .bind(messages)
        .bind(call_ids)
        .bind(automation_ids)
        .bind(document_ids)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to write a plugin's log"))?;
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn log_page(&self, id: Uuid, query: &LogQuery) -> RepositoryResult<Vec<StoredLogLine>> {
        let levels = levels_from(query.level);
        let limit = i64::try_from(query.limit).unwrap_or(i64::MAX);
        if limit <= 0 || query.before == Some(i64::MIN) {
            return Ok(Vec::new());
        }
        let filter_by_level = levels.len() < 4;
        let after = query.after.filter(|&value| value > i64::MIN);
        let rows = match (after, query.before, filter_by_level) {
            (Some(after), Some(before), true) => {
                sqlx::query(
                    "SELECT p.id, p.at, p.level, p.source, p.message, p.call_id, \
                            p.automation_id, p.document_id \
                     FROM unnest($2::text[]) AS lvl \
                     CROSS JOIN LATERAL ( \
                         SELECT id, at, level, source, message, call_id, automation_id, document_id \
                         FROM plugin_logs \
                         WHERE installation_id = $1 AND level = lvl \
                           AND (-id) < $3 AND (-id) > $4 \
                         ORDER BY (-id) DESC LIMIT $5 \
                     ) AS p \
                     ORDER BY p.id ASC LIMIT $5",
                )
                .bind(id)
                .bind(&levels)
                .bind(-after)
                .bind(-before)
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
            (Some(after), Some(before), false) => {
                sqlx::query(
                    "SELECT id, at, level, source, message, call_id, automation_id, document_id \
                     FROM plugin_logs \
                     WHERE installation_id = $1 AND (-id) < $3 AND (-id) > $4 \
                       AND level = ANY($2) \
                     ORDER BY (-id) DESC LIMIT $5",
                )
                .bind(id)
                .bind(&levels)
                .bind(-after)
                .bind(-before)
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
            (Some(after), None, true) => {
                sqlx::query(
                    "SELECT p.id, p.at, p.level, p.source, p.message, p.call_id, \
                            p.automation_id, p.document_id \
                     FROM unnest($2::text[]) AS lvl \
                     CROSS JOIN LATERAL ( \
                         SELECT id, at, level, source, message, call_id, automation_id, document_id \
                         FROM plugin_logs \
                         WHERE installation_id = $1 AND level = lvl AND (-id) < $3 \
                         ORDER BY (-id) DESC LIMIT $4 \
                     ) AS p \
                     ORDER BY p.id ASC LIMIT $4",
                )
                .bind(id)
                .bind(&levels)
                .bind(-after)
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
            (Some(after), None, false) => {
                sqlx::query(
                    "SELECT id, at, level, source, message, call_id, automation_id, document_id \
                     FROM plugin_logs \
                     WHERE installation_id = $1 AND (-id) < $3 AND level = ANY($2) \
                     ORDER BY (-id) DESC LIMIT $4",
                )
                .bind(id)
                .bind(&levels)
                .bind(-after)
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
            (None, Some(before), true) => {
                sqlx::query(
                    "SELECT id, at, level, source, message, call_id, automation_id, document_id \
                     FROM ( \
                         SELECT p.id, p.at, p.level, p.source, p.message, p.call_id, \
                                p.automation_id, p.document_id \
                         FROM unnest($2::text[]) AS lvl \
                         CROSS JOIN LATERAL ( \
                             SELECT id, at, level, source, message, call_id, \
                                    automation_id, document_id \
                             FROM plugin_logs \
                             WHERE installation_id = $1 AND level = lvl AND (-id) > $3 \
                             ORDER BY (-id) ASC LIMIT $4 \
                         ) AS p \
                         ORDER BY p.id DESC LIMIT $4 \
                     ) AS newest \
                     ORDER BY id ASC",
                )
                .bind(id)
                .bind(&levels)
                .bind(-before)
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
            (None, Some(before), false) => {
                sqlx::query(
                    "SELECT id, at, level, source, message, call_id, automation_id, document_id \
                     FROM ( \
                         SELECT id, at, level, source, message, call_id, automation_id, document_id \
                         FROM plugin_logs \
                         WHERE installation_id = $1 AND (-id) > $3 AND level = ANY($2) \
                         ORDER BY (-id) ASC LIMIT $4 \
                     ) AS newest \
                     ORDER BY id ASC",
                )
                .bind(id)
                .bind(&levels)
                .bind(-before)
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
            (None, None, true) => {
                sqlx::query(
                    "SELECT id, at, level, source, message, call_id, automation_id, document_id \
                     FROM ( \
                         SELECT p.id, p.at, p.level, p.source, p.message, p.call_id, \
                                p.automation_id, p.document_id \
                         FROM unnest($2::text[]) AS lvl \
                         CROSS JOIN LATERAL ( \
                             SELECT id, at, level, source, message, call_id, \
                                    automation_id, document_id \
                             FROM plugin_logs \
                             WHERE installation_id = $1 AND level = lvl \
                             ORDER BY (-id) ASC LIMIT $3 \
                         ) AS p \
                         ORDER BY p.id DESC LIMIT $3 \
                     ) AS newest \
                     ORDER BY id ASC",
                )
                .bind(id)
                .bind(&levels)
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
            (None, None, false) => {
                sqlx::query(
                    "SELECT id, at, level, source, message, call_id, automation_id, document_id \
                     FROM ( \
                         SELECT id, at, level, source, message, call_id, automation_id, document_id \
                         FROM plugin_logs \
                         WHERE installation_id = $1 AND level = ANY($2) \
                         ORDER BY (-id) ASC LIMIT $3 \
                     ) AS newest \
                     ORDER BY id ASC",
                )
                .bind(id)
                .bind(&levels)
                .bind(limit)
                .fetch_all(&self.pool)
                .await
            }
        }
        .map_err(RepositoryError::storage("Failed to read a plugin's log"))?;
        rows.iter().map(log_line_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn trim_logs(&self, before: DateTime<Utc>, keep_newest: i64) -> RepositoryResult<u64> {
        let old = sqlx::query("DELETE FROM plugin_logs WHERE at < $1")
            .bind(before)
            .execute(&self.pool)
            .await
            .map_err(RepositoryError::storage("Failed to trim plugin logs"))?;
        let many = sqlx::query(
            "WITH cutoffs AS ( \
                 SELECT i.id AS installation_id, c.cutoff_id \
                 FROM plugin_installations i \
                 CROSS JOIN LATERAL ( \
                     SELECT l.id AS cutoff_id \
                     FROM plugin_logs l \
                     WHERE l.installation_id = i.id \
                     ORDER BY (-l.id) ASC \
                     OFFSET $1 \
                     LIMIT 1 \
                 ) AS c \
             ) \
             DELETE FROM plugin_logs l \
             USING cutoffs c \
             WHERE l.installation_id = c.installation_id \
               AND (-l.id) >= (-c.cutoff_id)",
        )
        .bind(keep_newest.max(0))
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to trim plugin logs"))?;
        Ok(old.rows_affected() + many.rows_affected())
    }
}

impl PostgresRepository {
    async fn commit_storage_inner(
        &self,
        id: Uuid,
        lease_owner: Option<(Uuid, DateTime<Utc>)>,
        change: &StorageChange,
        quota: u64,
    ) -> RepositoryResult<()> {
        if change.is_empty() {
            return Ok(());
        }
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start writing a plugin's store",
        ))?;
        let exists = sqlx::query("SELECT 1 FROM plugin_installations WHERE id = $1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to lock a plugin's store"))?;
        if exists.is_none() {
            return if lease_owner.is_some() {
                Err(RepositoryError::PluginLeaseLost)
            } else {
                Ok(())
            };
        }
        if let Some((owner_id, now)) = lease_owner {
            let valid = sqlx::query(
                "SELECT 1 FROM plugin_background_state \
                 WHERE installation_id = $1 \
                   AND owner_id = $2 \
                   AND lease_until IS NOT NULL \
                   AND lease_until > $3 \
                 FOR SHARE",
            )
            .bind(id)
            .bind(owner_id)
            .bind(now)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to verify plugin background lease",
            ))?;
            if valid.is_none() {
                return Err(RepositoryError::PluginLeaseLost);
            }
        }
        if !change.expected.is_empty() {
            let expected_keys: Vec<&str> = change.expected.keys().map(String::as_str).collect();
            let current_rows = sqlx::query(
                "SELECT key, value FROM plugin_storage WHERE installation_id = $1 AND key = ANY($2)",
            )
            .bind(id)
            .bind(&expected_keys)
            .fetch_all(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to verify a plugin's store"))?;
            let mut current: BTreeMap<String, Vec<u8>> = BTreeMap::new();
            for row in &current_rows {
                current.insert(column(row, "key")?, column(row, "value")?);
            }
            for (key, expected) in &change.expected {
                if current.get(key) != expected.as_ref() {
                    return Err(RepositoryError::PluginStorageConflict);
                }
            }
        }
        if !change.removed.is_empty() {
            sqlx::query("DELETE FROM plugin_storage WHERE installation_id = $1 AND key = ANY($2)")
                .bind(id)
                .bind(&change.removed)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage("Failed to write a plugin's store"))?;
        }
        if !change.set.is_empty() {
            let set_keys: Vec<&str> = change.set.keys().map(String::as_str).collect();
            let set_vals: Vec<&[u8]> = change.set.values().map(Vec::as_slice).collect();
            sqlx::query(
                "INSERT INTO plugin_storage (installation_id, key, value) \
                 SELECT $1, entry.key, entry.value \
                 FROM unnest($2::text[], $3::bytea[]) AS entry(key, value) \
                 ON CONFLICT (installation_id, key) DO UPDATE SET value = EXCLUDED.value",
            )
            .bind(id)
            .bind(&set_keys)
            .bind(&set_vals)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to write a plugin's store"))?;
            let used: i64 = sqlx::query(
                "SELECT COALESCE(SUM(octet_length(key) + octet_length(value)), 0)::BIGINT AS used \
                 FROM plugin_storage WHERE installation_id = $1",
            )
            .bind(id)
            .fetch_one(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to measure a plugin's store",
            ))?
            .try_get("used")
            .map_err(RepositoryError::corrupt("Failed to decode a stored column"))?;
            if u64::try_from(used).unwrap_or(u64::MAX) > quota {
                return Err(RepositoryError::PluginStorageFull);
            }
        }
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage("Failed to write a plugin's store"))
    }
}
