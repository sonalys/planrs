use super::placement::{
    PendingParent, PlacementCache, refuse_blob_source, stored_creation_properties,
    validate_document_placement_among, validate_document_properties,
    validate_requested_document_id,
};
use crate::{
    auth::{BLOB_CONTENT_TYPE, DocumentMeta, MAX_ANCESTORS, blob_referrers},
    controller::{
        access::{AccessPrincipal, append_inheritance_breaks_for_metas, effective_relations},
        error::{ServiceError, service_backend},
        events::publish_subject_relations,
        router::AppState,
    },
    ports::{
        self,
        repository::{DocumentId, DocumentSummary, SubjectId},
    },
    services::planning::{clone_properties, normalize_folder_property, normalize_property_keys},
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub(crate) const MAX_DOCUMENT_BATCH_OPERATIONS: usize = 500;
pub(crate) struct DocumentBatchOperation {
    pub(crate) id: DocumentId,
    pub(crate) source_id: Option<DocumentId>,
    pub(crate) properties: Value,
    pub(crate) update: Option<Vec<u8>>,
}

pub(crate) fn validate_document_batch_size(operations: usize) -> Result<(), ServiceError> {
    if operations > MAX_DOCUMENT_BATCH_OPERATIONS {
        return Err(ServiceError::BadRequest(format!(
            "A document batch is limited to {MAX_DOCUMENT_BATCH_OPERATIONS} operations"
        )));
    }
    Ok(())
}
async fn replayed_document_batch(
    state: &AppState,
    principal: &AccessPrincipal,
    operations: &[DocumentBatchOperation],
) -> Result<Vec<DocumentSummary>, ServiceError> {
    let ids: Vec<DocumentId> = operations.iter().map(|operation| operation.id).collect();
    let has_clones = operations
        .iter()
        .any(|operation| operation.source_id.is_some());
    let (mut relations, summaries) =
        tokio::try_join!(effective_relations(state, principal), async {
            if has_clones {
                state
                    .dependencies
                    .document_repository
                    .get_document_summaries_with_ancestors(&ids, MAX_ANCESTORS)
                    .await
            } else {
                state
                    .dependencies
                    .document_repository
                    .get_document_summaries(&ids)
                    .await
            }
        })
        .map_err(service_backend)?;
    let metas: Vec<DocumentMeta> = summaries
        .iter()
        .map(|summary| DocumentMeta::from_properties(summary.id, &summary.properties))
        .collect();
    append_inheritance_breaks_for_metas(state, &metas, &mut relations)
        .await
        .map_err(service_backend)?;
    let owned_docs: HashSet<DocumentId> = relations
        .iter()
        .filter(|relation| {
            relation.subject_id == principal.subject_id
                && relation.object_type == "document"
                && relation.relation == "owner"
        })
        .filter_map(|relation| DocumentId::parse(relation.object_id.as_str()).ok())
        .collect();
    let cache = PlacementCache::new(principal, relations, summaries);
    let mut documents = Vec::with_capacity(operations.len());
    for operation in operations {
        let document = cache
            .summary(operation.id)
            .cloned()
            .ok_or(ServiceError::Forbidden)?;
        let allowed = if operation.source_id.is_some() {
            cache
                .document_access_by_id(state, principal, operation.id)
                .await?
                .is_some_and(crate::auth::AccessLevel::can_read)
        } else {
            owned_docs.contains(&operation.id)
        };
        if !allowed {
            return Err(ServiceError::Forbidden);
        }
        documents.push(document);
    }
    Ok(documents)
}
#[tracing::instrument(
    name = "workspace.apply_document_batch",
    skip_all,
    fields(operations = operations.len())
)]
pub(crate) async fn apply_document_batch_service(
    state: &AppState,
    principal: &AccessPrincipal,
    mut operations: Vec<DocumentBatchOperation>,
) -> Result<Vec<DocumentSummary>, ServiceError> {
    let Some(actor_id) = principal.subject_id.user_id() else {
        return Err(ServiceError::Forbidden);
    };
    validate_document_batch_size(operations.len())?;
    let Some(first) = operations.first() else {
        return Ok(Vec::new());
    };
    let mut ids = HashSet::new();
    for operation in &operations {
        validate_requested_document_id(operation.id)?;
        if !ids.insert(operation.id) {
            return Err(ServiceError::BadRequest(
                "Document ids must be unique within a batch".to_string(),
            ));
        }
    }
    if state
        .dependencies
        .document_repository
        .get_document_summary(first.id)
        .await
        .map_err(service_backend)?
        .is_some()
    {
        return replayed_document_batch(state, principal, &operations).await;
    }
    for operation in &mut operations {
        let object = operation
            .properties
            .as_object()
            .ok_or_else(|| ServiceError::BadRequest("Properties must be an object".to_string()))?;
        validate_document_properties(object)?;
        operation.properties = normalize_property_keys(std::mem::take(&mut operation.properties));
    }
    let mut seen_earlier = HashSet::with_capacity(operations.len());
    let mut external_ids = Vec::new();
    let mut seen_external = HashSet::new();
    let mut external_sources = Vec::new();
    let mut seen_sources = HashSet::new();
    for operation in &operations {
        if let Some(source_id) = operation.source_id
            && !seen_earlier.contains(&source_id)
        {
            if seen_external.insert(source_id) {
                external_ids.push(source_id);
            }
            if seen_sources.insert(source_id) {
                external_sources.push(source_id.to_string());
            }
        }
        if let Some(parent_id) = operation
            .properties
            .get("parent")
            .and_then(Value::as_str)
            .and_then(|parent| DocumentId::parse(parent).ok())
            && !seen_earlier.contains(&parent_id)
            && seen_external.insert(parent_id)
        {
            external_ids.push(parent_id);
        }
        if operation
            .properties
            .get("content_type")
            .and_then(Value::as_str)
            == Some(BLOB_CONTENT_TYPE)
        {
            for referrer in blob_referrers(&operation.properties) {
                if !seen_earlier.contains(&referrer) && seen_external.insert(referrer) {
                    external_ids.push(referrer);
                }
            }
        }
        seen_earlier.insert(operation.id);
    }
    let (mut effective, summaries, direct_rows) = tokio::try_join!(
        effective_relations(state, principal),
        async {
            if external_ids.is_empty() {
                Ok(Vec::new())
            } else {
                state
                    .dependencies
                    .document_repository
                    .get_document_summaries_with_ancestors(&external_ids, MAX_ANCESTORS + 1)
                    .await
            }
        },
        async {
            if external_sources.is_empty() {
                Ok(Vec::new())
            } else {
                state
                    .dependencies
                    .access_repository
                    .list_object_relations_for("document", &external_sources)
                    .await
            }
        },
    )
    .map_err(service_backend)?;
    let summary_metas: Vec<DocumentMeta> = summaries
        .iter()
        .map(|summary| DocumentMeta::from_properties(summary.id, &summary.properties))
        .collect();
    append_inheritance_breaks_for_metas(state, &summary_metas, &mut effective)
        .await
        .map_err(service_backend)?;
    let mut source_relations: HashMap<DocumentId, Vec<(SubjectId, String)>> = HashMap::new();
    for relation in direct_rows {
        if let Ok(document_id) = DocumentId::parse(relation.object_id.as_str()) {
            source_relations
                .entry(document_id)
                .or_default()
                .push((relation.subject_id, relation.relation));
        }
    }
    let cache = PlacementCache::new(principal, effective, summaries);
    let mut pending = HashMap::new();
    let mut relations: HashMap<DocumentId, Vec<(SubjectId, String)>> = HashMap::new();
    let mut stored_properties: HashMap<DocumentId, Value> = HashMap::new();
    let mut entries = Vec::with_capacity(operations.len());
    for operation in operations {
        let source = match operation.source_id {
            None => None,
            Some(source_id) => Some(
                if let (Some(parent), Some(direct), Some(properties)) = (
                    pending.get(&source_id),
                    relations.get(&source_id),
                    stored_properties.get(&source_id),
                ) {
                    refuse_blob_source(properties)?;
                    (*parent, direct.clone(), properties.clone())
                } else {
                    let source = cache
                        .summary(source_id)
                        .cloned()
                        .ok_or(ServiceError::NotFound)?;
                    let access = cache
                        .document_access_by_id(state, principal, source_id)
                        .await?
                        .ok_or(ServiceError::NotFound)?;
                    if !access.can_read() {
                        return Err(ServiceError::NotFound);
                    }
                    if source.deleted_at.is_some() {
                        return Err(ServiceError::BadRequest(
                            "Trashed documents cannot be cloned".to_string(),
                        ));
                    }
                    refuse_blob_source(&source.properties)?;
                    let direct = source_relations
                        .get(&source_id)
                        .cloned()
                        .unwrap_or_default();
                    let parent = if access.can_write() {
                        PendingParent::Writable
                    } else {
                        PendingParent::ReadOnlyCopy
                    };
                    (parent, direct, source.properties)
                },
            ),
        };
        let properties = match &source {
            None => operation.properties.clone(),
            Some((_, _, source_properties)) => {
                clone_properties(source_properties, &operation.properties)
            }
        };
        validate_document_placement_among(
            state,
            principal,
            &properties,
            &pending,
            operation.source_id.is_some(),
            Some(&cache),
        )
        .await?;
        let is_blob =
            properties.get("content_type").and_then(Value::as_str) == Some(BLOB_CONTENT_TYPE);
        if is_blob && operation.update.is_some() {
            return Err(ServiceError::BadRequest(
                "A blob document has no content to update".to_string(),
            ));
        }
        let (parent, direct) = match source {
            None => {
                let direct = vec![(principal.subject_id.clone(), "owner".to_string())];
                let parent = if is_blob {
                    PendingParent::Blob
                } else {
                    PendingParent::Writable
                };
                (parent, direct)
            }
            Some((parent, direct, _)) => (parent, direct),
        };
        let entry_properties = if operation.source_id.is_none() {
            let stored = stored_creation_properties(operation.properties);
            stored_properties.insert(operation.id, stored.clone());
            stored
        } else {
            stored_properties.insert(operation.id, properties);
            normalize_folder_property(operation.properties)
        };
        pending.insert(operation.id, parent);
        relations.insert(operation.id, direct.clone());
        entries.push(ports::repository::DocumentBatchEntry {
            id: operation.id,
            source: operation.source_id,
            properties: entry_properties,
            update: operation.update,
            relations: direct,
            uploaded_blob: None,
        });
    }

    let documents = state
        .dependencies
        .document_batch_writer
        .apply_document_batch(actor_id, &entries)
        .await
        .map_err(|error| match error {
            ports::repository::DocumentBatchError::InvalidUpdate { index, message } => {
                ServiceError::BadRequest(format!("Invalid update for operation {index}: {message}"))
            }
            ports::repository::DocumentBatchError::IdTaken(_) => ServiceError::Forbidden,
            ports::repository::DocumentBatchError::SourceMissing(_) => ServiceError::NotFound,
            ports::repository::DocumentBatchError::Storage(error) => service_backend(error),
        })?;

    principal.invalidate_relations();
    let mut notified = HashSet::new();
    for (subject_id, _) in entries.iter().flat_map(|entry| &entry.relations) {
        if !subject_id.is_inherit()
            && notified.insert(subject_id.clone())
            && let Err(error) = publish_subject_relations(state, subject_id).await
        {
            tracing::error!(error = &error as &dyn std::error::Error, subject_id = %subject_id, "Failed to publish batch relations");
        }
    }
    let batch_size = entries.len();
    for (entry, document) in entries.iter().zip(&documents) {
        match entry.source {
            None => {
                let property = |key: &str| {
                    document
                        .properties
                        .get(key)
                        .and_then(Value::as_str)
                        .unwrap_or("")
                };
                tracing::info!(
                    target: "audit",
                    event = "document.created",
                    actor_id = %principal.subject_id,
                    document_id = %document.id,
                    content_type = %property("content_type"),
                    folder = %property("folder"),
                    parent = %property("parent"),
                    batch_size,
                    "Created document"
                );
            }
            Some(source_id) => tracing::info!(
                target: "audit",
                event = "document.cloned",
                actor_id = %principal.subject_id,
                source_id = %source_id,
                document_id = %document.id,
                batch_size,
                "Cloned document"
            ),
        }
    }
    Ok(documents)
}
