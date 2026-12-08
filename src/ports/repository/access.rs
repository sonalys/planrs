//! Persistence port for authorization relation tuples (`FR-ACCESS`, DR-0003).

use super::{AccessRelation, RepositoryResult, SubjectId, UserId};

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
    /// The relation a subject holds directly on one object, if any.
    async fn get_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Option<String>>;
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
    /// Makes `subject_id` the only owner of an object. Reassignment is
    /// atomic so a document never loses its owner mid-transfer.
    async fn transfer_owner(
        &self,
        object_type: &str,
        object_id: &str,
        subject_id: &SubjectId,
    ) -> RepositoryResult<()>;
    async fn delete_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<bool>;
}
