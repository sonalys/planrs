use std::{
    collections::HashSet,
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicUsize, Ordering},
    },
};

use super::{InMemoryUserRepository, RelationStore};
use crate::ports::repository::{
    AccessRelation, AccessRepository, ClearOwnerOutcome, DeleteRelationOutcome, DocumentId,
    RepositoryResult, SubjectId, UserId,
    access::{BatchRelationChange, BatchRelationOutcome},
};

pub struct InMemoryAccessRepository {
    pub(super) relations: RelationStore,
    permission_generation: Arc<AtomicI64>,
    subject_reads: AtomicUsize,
}

impl Default for InMemoryAccessRepository {
    fn default() -> Self {
        Self {
            relations: RelationStore::default(),
            permission_generation: Arc::new(AtomicI64::new(1)),
            subject_reads: AtomicUsize::new(0),
        }
    }
}

impl InMemoryAccessRepository {
    pub fn sharing(users: &InMemoryUserRepository) -> Self {
        Self {
            relations: users.relations.clone(),
            permission_generation: users.permission_generation.clone(),
            subject_reads: AtomicUsize::new(0),
        }
    }
    pub fn subject_reads(&self) -> usize {
        self.subject_reads.load(Ordering::Relaxed)
    }
    pub fn generation_counter(&self) -> Arc<AtomicI64> {
        self.permission_generation.clone()
    }
    pub fn bump_permission_generation(&self) -> i64 {
        self.permission_generation.fetch_add(1, Ordering::SeqCst) + 1
    }
}

#[async_trait::async_trait]
impl AccessRepository for InMemoryAccessRepository {
    async fn permission_generation(&self) -> RepositoryResult<i64> {
        Ok(self.permission_generation.load(Ordering::SeqCst))
    }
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

    async fn list_subjects_relations(
        &self,
        subject_ids: &[SubjectId],
    ) -> RepositoryResult<Vec<AccessRelation>> {
        if subject_ids.is_empty() {
            return Ok(Vec::new());
        }
        self.subject_reads.fetch_add(1, Ordering::Relaxed);
        let wanted: HashSet<&str> = subject_ids.iter().map(SubjectId::as_str).collect();
        let relations = self.relations.lock().await;
        let mut results = relations
            .iter()
            .filter(|((subject, _, _), _)| wanted.contains(subject.as_str()))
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
            (left.subject_id.as_str(), &left.object_type, &left.object_id).cmp(&(
                right.subject_id.as_str(),
                &right.object_type,
                &right.object_id,
            ))
        });
        Ok(results)
    }

    async fn list_inheritance_breaks(
        &self,
        document_ids: &[DocumentId],
        folder_keys: &[String],
    ) -> RepositoryResult<Vec<AccessRelation>> {
        if document_ids.is_empty() && folder_keys.is_empty() {
            return Ok(Vec::new());
        }
        let doc_set: HashSet<String> = document_ids.iter().map(ToString::to_string).collect();
        let folder_set: HashSet<&str> = folder_keys.iter().map(String::as_str).collect();
        let relations = self.relations.lock().await;
        let mut results: Vec<AccessRelation> = relations
            .iter()
            .filter(|((subject, kind, id), relation)| {
                subject == SubjectId::INHERIT
                    && relation.as_str() == "none"
                    && ((kind == "document" && doc_set.contains(id.as_str()))
                        || (kind == "folder" && folder_set.contains(id.as_str())))
            })
            .map(
                |((subject_id, object_type, object_id), relation)| AccessRelation {
                    subject_id: subject_id.parse().expect("stored subject id is valid"),
                    object_type: object_type.clone(),
                    object_id: object_id.clone().into(),
                    relation: relation.clone(),
                },
            )
            .collect();
        results.sort_by(|left, right| {
            (&left.object_type, &left.object_id).cmp(&(&right.object_type, &right.object_id))
        });
        Ok(results)
    }

    async fn list_folder_inheritance_breaks(&self) -> RepositoryResult<Vec<AccessRelation>> {
        let relations = self.relations.lock().await;
        let mut results: Vec<AccessRelation> = relations
            .iter()
            .filter(|((subject, kind, _), relation)| {
                subject == SubjectId::INHERIT && kind == "folder" && relation.as_str() == "none"
            })
            .map(
                |((subject_id, object_type, object_id), relation)| AccessRelation {
                    subject_id: subject_id.parse().expect("stored subject id is valid"),
                    object_type: object_type.clone(),
                    object_id: object_id.clone().into(),
                    relation: relation.clone(),
                },
            )
            .collect();
        results.sort_by(|left, right| left.object_id.cmp(&right.object_id));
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

    async fn has_relation(
        &self,
        subject_ids: &[SubjectId],
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<bool> {
        let relations = self.relations.lock().await;
        Ok(subject_ids.iter().any(|subject_id| {
            relations
                .get(&(
                    subject_id.to_string(),
                    object_type.to_string(),
                    object_id.to_string(),
                ))
                .map(String::as_str)
                == Some(relation)
        }))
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
                    || subject == SubjectId::INHERIT
                    || (relation != "owner" && relation != "viewer" && relation != "editor")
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
        self.bump_permission_generation();
        Ok(())
    }

    async fn set_non_owner_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<bool> {
        let mut relations = self.relations.lock().await;
        let key = (
            subject_id.to_string(),
            object_type.to_string(),
            object_id.to_string(),
        );
        if relations.get(&key).map(String::as_str) == Some("owner") {
            return Ok(false);
        }
        relations.insert(key, relation.to_string());
        self.bump_permission_generation();
        Ok(true)
    }

    async fn transfer_owner(
        &self,
        object_type: &str,
        object_id: &str,
        subject_id: &SubjectId,
    ) -> RepositoryResult<Vec<SubjectId>> {
        let mut relations = self.relations.lock().await;
        let mut previous = Vec::new();
        relations.retain(|(existing_subject, kind, id), relation| {
            if kind == object_type && id == object_id && relation == "owner" {
                previous.push(
                    existing_subject
                        .parse()
                        .expect("stored subject id is valid"),
                );
                false
            } else {
                true
            }
        });
        relations.insert(
            (
                subject_id.to_string(),
                object_type.to_string(),
                object_id.to_string(),
            ),
            "owner".to_string(),
        );
        self.bump_permission_generation();
        Ok(previous)
    }

    async fn clear_owner(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<ClearOwnerOutcome> {
        let mut relations = self.relations.lock().await;
        if relations
            .get(&(
                SubjectId::INHERIT.to_string(),
                object_type.to_string(),
                object_id.to_string(),
            ))
            .map(String::as_str)
            == Some("none")
        {
            return Ok(ClearOwnerOutcome::Isolated);
        }
        let mut previous = Vec::new();
        relations.retain(|(existing_subject, kind, id), relation| {
            if kind == object_type && id == object_id && relation == "owner" {
                previous.push(
                    existing_subject
                        .parse()
                        .expect("stored subject id is valid"),
                );
                false
            } else {
                true
            }
        });
        if !previous.is_empty() {
            self.bump_permission_generation();
        }
        Ok(ClearOwnerOutcome::Cleared(previous))
    }

    async fn delete_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<bool> {
        let removed = self
            .relations
            .lock()
            .await
            .remove(&(
                subject_id.to_string(),
                object_type.to_string(),
                object_id.to_string(),
            ))
            .is_some();
        if removed {
            self.bump_permission_generation();
        }
        Ok(removed)
    }

    async fn delete_non_owner_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<DeleteRelationOutcome> {
        let mut relations = self.relations.lock().await;
        let key = (
            subject_id.to_string(),
            object_type.to_string(),
            object_id.to_string(),
        );
        match relations.get(&key).map(String::as_str) {
            None => Ok(DeleteRelationOutcome::NotFound),
            Some("owner") => Ok(DeleteRelationOutcome::ProtectedOwner),
            Some(_) => {
                relations.remove(&key);
                self.bump_permission_generation();
                Ok(DeleteRelationOutcome::Deleted)
            }
        }
    }

    async fn apply_non_owner_relation_changes(
        &self,
        changes: &[BatchRelationChange],
        private_owner: Option<&SubjectId>,
    ) -> RepositoryResult<BatchRelationOutcome> {
        if changes.is_empty() {
            return Ok(BatchRelationOutcome::Applied {
                deleted_keys: Vec::new(),
            });
        }
        let mut relations = self.relations.lock().await;
        for change in changes {
            let key = (
                change.subject_id.to_string(),
                change.object_type.clone(),
                change.object_id.clone(),
            );
            if relations.get(&key).map(String::as_str) == Some("owner") {
                return Ok(BatchRelationOutcome::ProtectedOwner);
            }
        }
        let mut deleted_keys = Vec::new();
        let mut private_targets: Vec<(String, String)> = Vec::new();
        let mut mutated = false;
        for change in changes {
            let key = (
                change.subject_id.to_string(),
                change.object_type.clone(),
                change.object_id.clone(),
            );
            match &change.relation {
                Some(relation) => {
                    relations.insert(key, relation.clone());
                    mutated = true;
                    if matches!(change.object_type.as_str(), "folder" | "document")
                        && change.subject_id.is_inherit()
                        && relation == "none"
                    {
                        let target = (change.object_type.clone(), change.object_id.clone());
                        if !private_targets.contains(&target) {
                            private_targets.push(target);
                        }
                    }
                }
                None => {
                    if relations.remove(&key).is_some() {
                        deleted_keys.push((
                            change.subject_id.clone(),
                            change.object_type.clone(),
                            change.object_id.clone(),
                        ));
                        mutated = true;
                    }
                }
            }
        }
        if let Some(owner) = private_owner {
            for (target_type, target_id) in private_targets {
                let has_owner = relations
                    .iter()
                    .any(|((_, object_type, object_id), relation)| {
                        object_type == &target_type
                            && object_id == &target_id
                            && relation == "owner"
                    });
                if !has_owner {
                    relations.insert(
                        (owner.to_string(), target_type, target_id),
                        "owner".to_string(),
                    );
                    mutated = true;
                }
            }
        }
        if mutated {
            self.bump_permission_generation();
        }
        Ok(BatchRelationOutcome::Applied { deleted_keys })
    }
}
