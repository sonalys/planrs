//! Persistence port for authorization relation tuples (`FR-ACCESS`, DR-0003).

use super::{AccessRelation, DocumentId, RepositoryResult, SubjectId, UserId};

/// Result of deleting a non-owner relation atomically (`FR-ACCESS-003`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeleteRelationOutcome {
    Deleted,
    NotFound,
    ProtectedOwner,
}

#[async_trait::async_trait]
pub trait AccessRepository: Sync + Send {
    async fn list_object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Vec<AccessRelation>>;
    /// Relations for several objects of the same type. The default keeps
    /// in-memory/test repositories simple; SQL repositories should override it
    /// with one query so share dialogs do not fan out per ancestor folder.
    async fn list_object_relations_for(
        &self,
        object_type: &str,
        object_ids: &[String],
    ) -> RepositoryResult<Vec<AccessRelation>> {
        let mut relations = Vec::new();
        for object_id in object_ids {
            relations.extend(self.list_object_relations(object_type, object_id).await?);
        }
        Ok(relations)
    }
    async fn list_subject_relations(
        &self,
        subject_id: &SubjectId,
    ) -> RepositoryResult<Vec<AccessRelation>>;
    /// Relations for several subjects in one query (`effective_relations_for`).
    async fn list_subjects_relations(
        &self,
        subject_ids: &[SubjectId],
    ) -> RepositoryResult<Vec<AccessRelation>> {
        let mut relations = Vec::new();
        for subject_id in subject_ids {
            relations.extend(self.list_subject_relations(subject_id).await?);
        }
        Ok(relations)
    }
    /// Inheritance-break rows (`subject_id = 'inherit', relation = 'none'`)
    /// targeting any of `document_ids` or `folder_keys` (`FR-ACCESS-017`,
    /// `FR-ACCESS-019`, DR-0103).
    async fn list_inheritance_breaks(
        &self,
        document_ids: &[DocumentId],
        folder_keys: &[String],
    ) -> RepositoryResult<Vec<AccessRelation>>;
    /// All subfolder inheritance-break rows (`subject_id = 'inherit',
    /// object_type = 'folder', relation = 'none'`) for filtering into
    /// principal-relevant snapshots (`FR-ACCESS-019`, DR-0103).
    async fn list_folder_inheritance_breaks(&self) -> RepositoryResult<Vec<AccessRelation>>;
    /// The relation a subject holds directly on one object, if any.
    async fn get_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Option<String>>;
    /// Whether any of `subject_ids` holds `relation` directly on
    /// `(object_type, object_id)`. Allows targeted capability checks (such as
    /// `system:workspace#admin`) without loading every grant a principal holds.
    async fn has_relation(
        &self,
        subject_ids: &[SubjectId],
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<bool> {
        for subject_id in subject_ids {
            if self
                .get_relation(subject_id, object_type, object_id)
                .await?
                .as_deref()
                == Some(relation)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }
    /// Subject ids that can access the workspace folder or any folder nested
    /// beneath it. Public subjects are excluded.
    async fn list_workspace_member_ids(
        &self,
        workspace_folder: &str,
    ) -> RepositoryResult<Vec<UserId>>;
    async fn set_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<()>;
    /// Atomically sets a non-owner relation unless the subject already owns
    /// `(object_type, object_id)`. Returns `false`, changing nothing, when the
    /// existing relation is `owner` (`FR-ACCESS-003`).
    async fn set_non_owner_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<bool> {
        if self
            .get_relation(subject_id, object_type, object_id)
            .await?
            .as_deref()
            == Some("owner")
        {
            return Ok(false);
        }
        self.set_relation(subject_id, object_type, object_id, relation)
            .await?;
        Ok(true)
    }
    /// Makes `subject_id` the only owner of an object and returns any previous
    /// owner subjects replaced by the transfer. Reassignment is atomic so a
    /// document never loses its owner mid-transfer.
    async fn transfer_owner(
        &self,
        object_type: &str,
        object_id: &str,
        subject_id: &SubjectId,
    ) -> RepositoryResult<Vec<SubjectId>>;
    async fn delete_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<bool>;
    /// Atomically deletes a relation unless it is `owner` (`FR-ACCESS-003`).
    async fn delete_non_owner_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<DeleteRelationOutcome> {
        if self
            .get_relation(subject_id, object_type, object_id)
            .await?
            .as_deref()
            == Some("owner")
        {
            return Ok(DeleteRelationOutcome::ProtectedOwner);
        }
        if self
            .delete_relation(subject_id, object_type, object_id)
            .await?
        {
            Ok(DeleteRelationOutcome::Deleted)
        } else {
            Ok(DeleteRelationOutcome::NotFound)
        }
    }
}
