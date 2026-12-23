use super::placement::{
    PendingParent, PlacementCache, stored_creation_properties, validate_document_placement_among,
    validate_document_properties, validate_requested_document_id,
};
use crate::{
    auth::{BLOB_CONTENT_TYPE, DocumentMeta, MAX_ANCESTORS, blob_referrers},
    controller::{
        access::{AccessPrincipal, append_inheritance_breaks_for_metas, effective_relations},
        error::{ServiceError, service_backend},
        events::{RecurringTasksEvent, publish_recurring_tasks_changed, publish_subject_relations},
        router::AppState,
    },
    ports::{
        self,
        repository::{DocumentId, DocumentSummary},
    },
    services::planning::normalize_property_keys,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub(crate) const MAX_DOCUMENT_BATCH_OPERATIONS: usize = 500;
pub(crate) struct DocumentBatchOperation {
    pub(crate) id: DocumentId,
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
    let (relations, summaries) = tokio::try_join!(
        effective_relations(state, principal),
        state
            .dependencies
            .document_repository
            .get_document_summaries(&ids),
    )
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
    let by_id: HashMap<DocumentId, DocumentSummary> = summaries
        .into_iter()
        .map(|summary| (summary.id, summary))
        .collect();
    let mut documents = Vec::with_capacity(operations.len());
    for operation in operations {
        let document = by_id
            .get(&operation.id)
            .cloned()
            .ok_or(ServiceError::Forbidden)?;
        if !owned_docs.contains(&operation.id) {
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
    for operation in &operations {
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
    let (mut effective, summaries) =
        tokio::try_join!(effective_relations(state, principal), async {
            if external_ids.is_empty() {
                Ok(Vec::new())
            } else {
                state
                    .dependencies
                    .document_repository
                    .get_document_summaries_with_ancestors(&external_ids, MAX_ANCESTORS + 1)
                    .await
            }
        })
        .map_err(service_backend)?;
    let summary_metas: Vec<DocumentMeta> = summaries
        .iter()
        .map(|summary| DocumentMeta::from_properties(summary.id, &summary.properties))
        .collect();
    append_inheritance_breaks_for_metas(state, &summary_metas, &mut effective)
        .await
        .map_err(service_backend)?;
    let cache = PlacementCache::new(principal, effective, summaries);
    let mut pending = HashMap::new();
    let mut entries = Vec::with_capacity(operations.len());
    for operation in operations {
        validate_document_placement_among(
            state,
            principal,
            &operation.properties,
            &pending,
            Some(&cache),
        )
        .await?;
        let is_blob = operation
            .properties
            .get("content_type")
            .and_then(Value::as_str)
            == Some(BLOB_CONTENT_TYPE);
        if is_blob && operation.update.is_some() {
            return Err(ServiceError::BadRequest(
                "A blob document has no content to update".to_string(),
            ));
        }
        let parent = if is_blob {
            PendingParent::Blob
        } else {
            PendingParent::Writable
        };
        let entry_properties = stored_creation_properties(operation.properties);
        pending.insert(operation.id, parent);
        entries.push(ports::repository::DocumentBatchEntry {
            id: operation.id,
            properties: entry_properties,
            update: operation.update,
            relations: vec![(principal.subject_id.clone(), "owner".to_string())],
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
            ports::repository::DocumentBatchError::Storage(error) => service_backend(error),
        })?;

    principal.invalidate_relations();
    if !principal.subject_id.is_inherit()
        && let Err(error) = publish_subject_relations(state, &principal.subject_id).await
    {
        tracing::error!(error = &error as &dyn std::error::Error, subject_id = %principal.subject_id, "Failed to publish batch relations");
    }
    if entries.iter().any(|entry| entry.update.is_some()) {
        publish_recurring_tasks_changed(state, RecurringTasksEvent::All);
    }
    let batch_size = entries.len();
    for document in &documents {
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
    Ok(documents)
}
