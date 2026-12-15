use super::{PostgresRepository, column, rows::access_relation_from_row};
use crate::ports::repository::{
    AccessRelation, AccessRepository, DeleteRelationOutcome, DocumentId, RepositoryError,
    RepositoryResult, SubjectId, UserId,
};

#[async_trait::async_trait]
impl AccessRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn permission_generation(&self) -> RepositoryResult<i64> {
        sqlx::query_scalar::<_, i64>("SELECT generation FROM access_generation WHERE id = TRUE")
            .fetch_one(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to load permission generation",
            ))
    }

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
    async fn list_subjects_relations(
        &self,
        subject_ids: &[SubjectId],
    ) -> RepositoryResult<Vec<AccessRelation>> {
        if subject_ids.is_empty() {
            return Ok(Vec::new());
        }
        let subjects: Vec<String> = subject_ids
            .iter()
            .map(|subject| subject.as_str().to_string())
            .collect();
        let relations = sqlx::query(
            "SELECT subject_id, object_type, object_id, relation \
             FROM access_relations WHERE subject_id = ANY($1) \
             ORDER BY subject_id, object_type, object_id",
        )
        .bind(&subjects)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list access relations"))?
        .into_iter()
        .map(|row| access_relation_from_row(&row))
        .collect::<RepositoryResult<Vec<_>>>()?;
        Ok(relations)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_inheritance_breaks(
        &self,
        document_ids: &[DocumentId],
        folder_keys: &[String],
    ) -> RepositoryResult<Vec<AccessRelation>> {
        if document_ids.is_empty() && folder_keys.is_empty() {
            return Ok(Vec::new());
        }
        let doc_strings: Vec<String> = document_ids.iter().map(ToString::to_string).collect();
        let relations = sqlx::query(
            "SELECT subject_id, object_type, object_id, relation \
             FROM access_relations \
             WHERE subject_id = $1 \
               AND relation = 'none' \
               AND ( \
                   (object_type = 'document' AND object_id = ANY($2)) \
                   OR (object_type = 'folder' AND object_id = ANY($3)) \
               ) \
             ORDER BY object_type, object_id",
        )
        .bind(SubjectId::INHERIT)
        .bind(&doc_strings)
        .bind(folder_keys)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list inheritance breaks",
        ))?
        .into_iter()
        .map(|row| access_relation_from_row(&row))
        .collect::<RepositoryResult<Vec<_>>>()?;
        Ok(relations)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_folder_inheritance_breaks(&self) -> RepositoryResult<Vec<AccessRelation>> {
        let relations = sqlx::query(
            "SELECT subject_id, object_type, object_id, relation \
             FROM access_relations \
             WHERE subject_id = $1 \
               AND object_type = 'folder' \
               AND relation = 'none' \
             ORDER BY object_id",
        )
        .bind(SubjectId::INHERIT)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list folder inheritance breaks",
        ))?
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
    async fn has_relation(
        &self,
        subject_ids: &[SubjectId],
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<bool> {
        if subject_ids.is_empty() {
            return Ok(false);
        }
        let subjects: Vec<String> = subject_ids
            .iter()
            .map(|subject| subject.as_str().to_string())
            .collect();
        sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS ( \
                 SELECT 1 FROM access_relations \
                 WHERE subject_id = ANY($1) \
                   AND object_type = $2 \
                   AND object_id = $3 \
                   AND relation = $4 \
             )",
        )
        .bind(&subjects)
        .bind(object_type)
        .bind(object_id)
        .bind(relation)
        .fetch_one(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to check access relation"))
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
               AND subject_id <> 'inherit' \
               AND subject_id NOT LIKE 'group:%' \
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
    async fn set_non_owner_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<bool> {
        let result = sqlx::query(
            "INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (subject_id, object_type, object_id) \
             DO UPDATE SET relation = EXCLUDED.relation \
             WHERE access_relations.relation <> 'owner'",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .bind(relation)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to set access relation"))?;
        Ok(result.rows_affected() > 0)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn transfer_owner(
        &self,
        object_type: &str,
        object_id: &str,
        subject_id: &SubjectId,
    ) -> RepositoryResult<Vec<SubjectId>> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to start owner transfer"))?;
        let previous_rows = sqlx::query_scalar::<_, String>(
            "DELETE FROM access_relations \
             WHERE object_type = $1 AND object_id = $2 AND relation = 'owner' \
             RETURNING subject_id",
        )
        .bind(object_type)
        .bind(object_id)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to clear previous owner"))?;
        let previous = previous_rows
            .into_iter()
            .map(|value| {
                SubjectId::parse(&value)
                    .map_err(RepositoryError::corrupt("Invalid access subject id"))
            })
            .collect::<RepositoryResult<Vec<_>>>()?;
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
            .map_err(RepositoryError::storage("Failed to commit owner transfer"))?;
        Ok(previous)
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

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_non_owner_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<DeleteRelationOutcome> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start access relation deletion",
        ))?;
        let existing = sqlx::query_scalar::<_, String>(
            "SELECT relation FROM access_relations \
             WHERE subject_id = $1 AND object_type = $2 AND object_id = $3 \
             FOR UPDATE",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to load access relation"))?;
        let outcome = match existing.as_deref() {
            None => DeleteRelationOutcome::NotFound,
            Some("owner") => DeleteRelationOutcome::ProtectedOwner,
            Some(_) => {
                sqlx::query(
                    "DELETE FROM access_relations \
                     WHERE subject_id = $1 AND object_type = $2 AND object_id = $3",
                )
                .bind(subject_id.as_str())
                .bind(object_type)
                .bind(object_id)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage("Failed to delete access relation"))?;
                DeleteRelationOutcome::Deleted
            }
        };
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit access relation deletion",
            ))?;
        Ok(outcome)
    }
}
