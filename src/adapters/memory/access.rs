//! In-memory fake for [`AccessRepository`].

use std::sync::atomic::{AtomicUsize, Ordering};

use super::{InMemoryUserRepository, RelationStore};
use crate::ports::repository::{
    AccessRelation, AccessRepository, RepositoryResult, SubjectId, UserId,
};

#[derive(Default)]
pub struct InMemoryAccessRepository {
    pub(super) relations: RelationStore,
    /// Calls of `list_subject_relations`, each one query in PostgreSQL.
    subject_reads: AtomicUsize,
}

impl InMemoryAccessRepository {
    /// An access repository over the same tuples as `users`, so role levels
    /// written through the user repository reach access checks, as they do
    /// in PostgreSQL's one `access_relations` table.
    pub fn sharing(users: &InMemoryUserRepository) -> Self {
        Self {
            relations: users.relations.clone(),
            subject_reads: AtomicUsize::new(0),
        }
    }

    /// How many times a subject's grants were read (`NFR-WS-005`).
    pub fn subject_reads(&self) -> usize {
        self.subject_reads.load(Ordering::Relaxed)
    }
}

#[async_trait::async_trait]
impl AccessRepository for InMemoryAccessRepository {
    async fn list_object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Vec<AccessRelation>> {
        let relations = self.relations.lock().await;
        Ok(relations
            .iter()
            .filter(|((_, kind, id), _)| kind == object_type && id == object_id)
            .map(
                |((subject_id, object_type, object_id), relation)| AccessRelation {
                    subject_id: subject_id.parse().expect("stored subject id is valid"),
                    object_type: object_type.clone(),
                    object_id: object_id.clone().into(),
                    relation: relation.clone(),
                },
            )
            .collect())
    }

    async fn list_subject_relations(
        &self,
        subject_id: &SubjectId,
    ) -> RepositoryResult<Vec<AccessRelation>> {
        self.subject_reads.fetch_add(1, Ordering::Relaxed);
        let relations = self.relations.lock().await;
        let mut results = relations
            .iter()
            .filter(|((subject, _, _), _)| subject == subject_id.as_str())
            .map(
                |((subject_id, object_type, object_id), relation)| AccessRelation {
                    subject_id: subject_id.parse().expect("stored subject id is valid"),
                    object_type: object_type.clone(),
                    object_id: object_id.clone().into(),
                    relation: relation.clone(),
                },
            )
            .collect::<Vec<_>>();
        results.sort_by(|left, right| {
            (&left.object_type, &left.object_id).cmp(&(&right.object_type, &right.object_id))
        });
        Ok(results)
    }

    async fn get_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Option<String>> {
        let relations = self.relations.lock().await;
        Ok(relations
            .get(&(
                subject_id.to_string(),
                object_type.to_string(),
                object_id.to_string(),
            ))
            .cloned())
    }

    async fn list_workspace_member_ids(
        &self,
        workspace_folder: &str,
    ) -> RepositoryResult<Vec<UserId>> {
        let prefix = format!("{workspace_folder}/");
        let relations = self.relations.lock().await;
        let mut member_ids = relations
            .iter()
            .filter_map(|((subject, kind, id), relation)| {
                if kind != "folder"
                    || subject == crate::auth::PUBLIC_SUBJECT
                    || (relation != "viewer" && relation != "editor")
                {
                    return None;
                }
                (id == workspace_folder || id.starts_with(&prefix))
                    .then(|| subject.parse().ok())
                    .flatten()
            })
            .collect::<Vec<_>>();
        member_ids.sort();
        member_ids.dedup();
        Ok(member_ids)
    }

    async fn set_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<()> {
        self.relations.lock().await.insert(
            (
                subject_id.to_string(),
                object_type.to_string(),
                object_id.to_string(),
            ),
            relation.to_string(),
        );
        Ok(())
    }

    async fn transfer_owner(
        &self,
        object_type: &str,
        object_id: &str,
        subject_id: &SubjectId,
    ) -> RepositoryResult<()> {
        let mut relations = self.relations.lock().await;
        relations.retain(|(_, kind, id), relation| {
            !(kind == object_type && id == object_id && relation == "owner")
        });
        relations.insert(
            (
                subject_id.to_string(),
                object_type.to_string(),
                object_id.to_string(),
            ),
            "owner".to_string(),
        );
        Ok(())
    }

    async fn delete_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<bool> {
        Ok(self
            .relations
            .lock()
            .await
            .remove(&(
                subject_id.to_string(),
                object_type.to_string(),
                object_id.to_string(),
            ))
            .is_some())
    }
}
