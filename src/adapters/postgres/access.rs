//! [`AccessRepository`] on PostgreSQL.

use super::{PostgresRepository, column, rows::access_relation_from_row};
use crate::ports::repository::{
    AccessRelation, AccessRepository, RepositoryError, RepositoryResult, SubjectId, UserId,
};

#[async_trait::async_trait]
impl AccessRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Vec<AccessRelation>> {
        let relations = sqlx::query(
            "SELECT subject_id, object_type, object_id, relation \
             FROM access_relations WHERE object_type = $1 AND object_id = $2 \
             ORDER BY subject_id ASC",
        )
        .bind(object_type)
        .bind(object_id)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list access relations"))?
        .into_iter()
        .map(|row| access_relation_from_row(&row))
        .collect::<RepositoryResult<Vec<_>>>()?;
        Ok(relations)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_object_relations_for(
        &self,
        object_type: &str,
        object_ids: &[String],
    ) -> RepositoryResult<Vec<AccessRelation>> {
        if object_ids.is_empty() {
            return Ok(Vec::new());
        }
        let relations = sqlx::query(
            "SELECT subject_id, object_type, object_id, relation \
             FROM access_relations WHERE object_type = $1 AND object_id = ANY($2) \
             ORDER BY object_id ASC, subject_id ASC",
        )
        .bind(object_type)
        .bind(object_ids.to_vec())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list access relations"))?
        .into_iter()
        .map(|row| access_relation_from_row(&row))
        .collect::<RepositoryResult<Vec<_>>>()?;
        Ok(relations)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_subject_relations(
        &self,
        subject_id: &SubjectId,
    ) -> RepositoryResult<Vec<AccessRelation>> {
        let relations = sqlx::query(
            "SELECT subject_id, object_type, object_id, relation \
             FROM access_relations WHERE subject_id = $1 \
             ORDER BY object_type, object_id",
        )
        .bind(subject_id.as_str())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list access relations"))?
        .into_iter()
        .map(|row| access_relation_from_row(&row))
        .collect::<RepositoryResult<Vec<_>>>()?;
        Ok(relations)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Option<String>> {
        sqlx::query_scalar::<_, String>(
            "SELECT relation FROM access_relations \
             WHERE subject_id = $1 AND object_type = $2 AND object_id = $3",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load access relation"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_workspace_member_ids(
        &self,
        workspace_folder: &str,
    ) -> RepositoryResult<Vec<UserId>> {
        let rows = sqlx::query(
            "SELECT DISTINCT subject_id FROM access_relations \
             WHERE object_type = 'folder' \
               AND (object_id = $1 OR object_id LIKE $1 || '/%') \
               AND subject_id <> '*' \
               AND subject_id NOT LIKE 'role:%' \
               AND relation IN ('viewer', 'editor') \
             ORDER BY subject_id ASC",
        )
        .bind(workspace_folder)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list workspace members"))?;
        rows.into_iter()
            .map(|row| {
                let value: String = column(&row, "subject_id")?;
                UserId::parse(&value)
                    .map_err(RepositoryError::corrupt("Invalid workspace member id"))
            })
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn set_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<()> {
        sqlx::query(
            "INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (subject_id, object_type, object_id) \
             DO UPDATE SET relation = EXCLUDED.relation",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .bind(relation)
        .execute(&self.pool)
        .await
        .map(|_| ())
        .map_err(RepositoryError::storage("Failed to set access relation"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn transfer_owner(
        &self,
        object_type: &str,
        object_id: &str,
        subject_id: &SubjectId,
    ) -> RepositoryResult<()> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to start owner transfer"))?;
        sqlx::query(
            "DELETE FROM access_relations \
             WHERE object_type = $1 AND object_id = $2 AND relation = 'owner'",
        )
        .bind(object_type)
        .bind(object_id)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to clear previous owner"))?;
        sqlx::query(
            "INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
             VALUES ($1, $2, $3, 'owner') \
             ON CONFLICT (subject_id, object_type, object_id) \
             DO UPDATE SET relation = 'owner'",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to set the new owner"))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage("Failed to commit owner transfer"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<bool> {
        sqlx::query(
            "DELETE FROM access_relations \
             WHERE subject_id = $1 AND object_type = $2 AND object_id = $3",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .execute(&self.pool)
        .await
        .map(|result| result.rows_affected() > 0)
        .map_err(RepositoryError::storage("Failed to delete access relation"))
    }
}
