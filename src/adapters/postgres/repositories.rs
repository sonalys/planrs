use async_trait::async_trait;
use sqlx::postgres::PgRow;
use uuid::Uuid;

use super::{PostgresRepository, column};
use crate::ports::{
    error::{RepositoryError, RepositoryResult},
    repositories::{StoreRepositoryRecord, StoreRepositoryStore},
};

fn is_unique_violation(error: &sqlx::Error) -> bool {
    error
        .as_database_error()
        .is_some_and(sqlx::error::DatabaseError::is_unique_violation)
}

fn repository_from_row(row: &PgRow) -> RepositoryResult<StoreRepositoryRecord> {
    Ok(StoreRepositoryRecord {
        id: column(row, "id")?,
        url: column(row, "url")?,
        name: column(row, "name")?,
        added_by: column(row, "added_by")?,
        added_at: column(row, "added_at")?,
        last_error: column(row, "last_error")?,
    })
}

#[async_trait]
impl StoreRepositoryStore for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_repositories(&self) -> RepositoryResult<Vec<StoreRepositoryRecord>> {
        let rows = sqlx::query(
            "SELECT id, url, name, added_by, added_at, last_error \
             FROM repositories ORDER BY added_at ASC, id ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list repositories"))?;
        rows.iter().map(repository_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_repository(&self, id: Uuid) -> RepositoryResult<Option<StoreRepositoryRecord>> {
        let row = sqlx::query(
            "SELECT id, url, name, added_by, added_at, last_error \
             FROM repositories WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load a repository"))?;
        row.as_ref().map(repository_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn add_repository(&self, record: &StoreRepositoryRecord) -> RepositoryResult<()> {
        sqlx::query(
            "INSERT INTO repositories (id, url, name, added_by, added_at, last_error) \
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(record.id)
        .bind(&record.url)
        .bind(&record.name)
        .bind(record.added_by)
        .bind(record.added_at)
        .bind(&record.last_error)
        .execute(&self.pool)
        .await
        .map_err(|error| {
            if is_unique_violation(&error) {
                RepositoryError::RepositoryTaken
            } else {
                RepositoryError::storage("Failed to add a repository")(error)
            }
        })?;
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn set_repository_status(
        &self,
        id: Uuid,
        name: Option<&str>,
        last_error: Option<&str>,
    ) -> RepositoryResult<()> {
        sqlx::query(
            "UPDATE repositories \
             SET name = COALESCE($2, name), last_error = $3 \
             WHERE id = $1",
        )
        .bind(id)
        .bind(name)
        .bind(last_error)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to update a repository"))?;
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_repository(&self, id: Uuid) -> RepositoryResult<bool> {
        let done = sqlx::query("DELETE FROM repositories WHERE id = $1")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(RepositoryError::storage("Failed to remove a repository"))?;
        Ok(done.rows_affected() > 0)
    }
}
