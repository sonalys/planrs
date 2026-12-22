use super::{AccessRelation, DocumentId, RepositoryResult, SubjectId, UserId};
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeleteRelationOutcome {
    Deleted,
    NotFound,
    ProtectedOwner,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClearOwnerOutcome {
    Cleared(Vec<SubjectId>),
    Isolated,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchRelationChange {
    pub subject_id: SubjectId,
    pub object_type: String,
    pub object_id: String,
    pub relation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BatchRelationOutcome {
    Applied {
        deleted_keys: Vec<(SubjectId, String, String)>,
    },
    ProtectedOwner,
}

#[async_trait::async_trait]
pub trait AccessRepository: Sync + Send {
    fn enforces_write_generation_fence(&self) -> bool {
        false
    }
    async fn permission_generation(&self) -> RepositoryResult<i64> {
        Ok(1)
    }
    async fn list_object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Vec<AccessRelation>>;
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
    async fn list_inheritance_breaks(
        &self,
        document_ids: &[DocumentId],
        folder_keys: &[String],
    ) -> RepositoryResult<Vec<AccessRelation>>;
    async fn list_folder_inheritance_breaks(&self) -> RepositoryResult<Vec<AccessRelation>>;
    async fn get_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Option<String>>;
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
    async fn transfer_owner(
        &self,
        object_type: &str,
        object_id: &str,
        subject_id: &SubjectId,
    ) -> RepositoryResult<Vec<SubjectId>>;
    async fn clear_owner(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<ClearOwnerOutcome> {
        if self
            .get_relation(&SubjectId::inherit(), object_type, object_id)
            .await?
            .as_deref()
            == Some("none")
        {
            return Ok(ClearOwnerOutcome::Isolated);
        }
        let existing = self.list_object_relations(object_type, object_id).await?;
        let mut previous = Vec::new();
        for relation in existing {
            if relation.relation == "owner"
                && self
                    .delete_relation(&relation.subject_id, object_type, object_id)
                    .await?
            {
                previous.push(relation.subject_id);
            }
        }
        Ok(ClearOwnerOutcome::Cleared(previous))
    }
    async fn delete_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<bool>;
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
    async fn apply_non_owner_relation_changes(
        &self,
        changes: &[BatchRelationChange],
        private_owner: Option<&SubjectId>,
    ) -> RepositoryResult<BatchRelationOutcome> {
        let mut deleted_keys = Vec::new();
        let mut private_targets: Vec<(String, String)> = Vec::new();
        for change in changes {
            match &change.relation {
                Some(relation) => {
                    if !self
                        .set_non_owner_relation(
                            &change.subject_id,
                            &change.object_type,
                            &change.object_id,
                            relation,
                        )
                        .await?
                    {
                        return Ok(BatchRelationOutcome::ProtectedOwner);
                    }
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
                None => match self
                    .delete_non_owner_relation(
                        &change.subject_id,
                        &change.object_type,
                        &change.object_id,
                    )
                    .await?
                {
                    DeleteRelationOutcome::ProtectedOwner => {
                        return Ok(BatchRelationOutcome::ProtectedOwner);
                    }
                    DeleteRelationOutcome::Deleted => {
                        deleted_keys.push((
                            change.subject_id.clone(),
                            change.object_type.clone(),
                            change.object_id.clone(),
                        ));
                    }
                    DeleteRelationOutcome::NotFound => {}
                },
            }
        }
        if let Some(owner) = private_owner {
            for (object_type, object_id) in private_targets {
                let existing = self.list_object_relations(&object_type, &object_id).await?;
                if !existing.iter().any(|relation| relation.relation == "owner") {
                    self.set_relation(owner, &object_type, &object_id, "owner")
                        .await?;
                }
            }
        }
        Ok(BatchRelationOutcome::Applied { deleted_keys })
    }
}
