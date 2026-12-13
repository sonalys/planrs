//! Document use cases: create, clone, batch, update, trash, restore, and
//! the placement rules they share.

mod batch;
mod placement;

#[cfg(test)]
pub(crate) use self::batch::MAX_DOCUMENT_BATCH_OPERATIONS;
pub(crate) use self::batch::{
    DocumentBatchOperation, apply_document_batch_service, validate_document_batch_size,
};

use self::placement::{
    refuse_blob_source, stored_creation_properties, validate_document_placement,
    validate_requested_document_id, validate_structural_update,
};
use super::planning::{clone_properties, normalize_folder_property};
use crate::{
    auth::DocumentMeta,
    controller::{
        access::{
            AccessPrincipal, can_create_in_folder, document_access, document_access_by_id,
            document_access_control, document_with_access, effective_relations,
            normalize_folder_key,
        },
        error::{ServiceError, service_backend},
        events::{publish_document_access_change, publish_subject_relations},
        router::AppState,
    },
    ports::repository::{DocumentBatchEntry, DocumentBatchError, DocumentId, DocumentSummary},
};
use serde_json::Value;
use std::collections::HashSet;

/// Publishes `DocumentChanged` access events for every document in `affected`
/// and every blob document that references any of them (`FR-ACCESS-006`).
async fn publish_affected_access_changes(state: &AppState, affected: Vec<DocumentId>) {
    let mut notified = HashSet::with_capacity(affected.len());
    for id in &affected {
        if notified.insert(*id) {
            publish_document_access_change(state, *id);
        }
    }
    match state
        .dependencies
        .document_repository
        .list_referencing_blob_ids(&affected)
        .await
    {
        Ok(blobs) => {
            for blob_id in blobs {
                if notified.insert(blob_id) {
                    publish_document_access_change(state, blob_id);
                }
            }
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to list referencing blobs for access change notification"
            );
        }
    }
}

#[tracing::instrument(name = "workspace.create_document", skip_all)]
#[cfg(test)]
pub(crate) async fn create_document_service(
    state: &AppState,
    principal: &AccessPrincipal,
    properties: Value,
) -> Result<DocumentSummary, ServiceError> {
    create_document_with_id_service(state, principal, properties, None).await
}

/// Create a document, optionally under an id the client chose while it was
/// offline (DR-0022). Replaying the same creation is idempotent: when the id
/// already names a document this caller owns, that document is returned.
#[tracing::instrument(name = "workspace.create_document_with_id", skip_all)]
pub(crate) async fn create_document_with_id_service(
    state: &AppState,
    principal: &AccessPrincipal,
    properties: Value,
    requested_id: Option<DocumentId>,
) -> Result<DocumentSummary, ServiceError> {
    // Every document records an owner, so creation requires a real user.
    let Some(actor_id) = principal.subject_id.user_id() else {
        return Err(ServiceError::Forbidden);
    };
    if let Some(id) = requested_id {
        validate_requested_document_id(id)?;
        let existing = state
            .dependencies
            .document_repository
            .get_document_summary(id)
            .await
            .map_err(service_backend)?;
        if let Some(existing) = existing {
            let owned = state
                .dependencies
                .access_repository
                .get_relation(&principal.subject_id, "document", &id.to_string())
                .await
                .map_err(service_backend)?
                .as_deref()
                == Some("owner");
            // Someone else's document: do not say more than "no".
            return if owned {
                Ok(existing)
            } else {
                Err(ServiceError::Forbidden)
            };
        }
    }
    validate_document_placement(state, principal, &properties).await?;
    let properties = stored_creation_properties(properties);
    let content_type = properties
        .get("content_type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let folder = properties
        .get("folder")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let parent = properties
        .get("parent")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    // Persist the document and its owner relation in one atomic transaction so
    // a partial failure can never strand an ownerless document.
    let entry = DocumentBatchEntry {
        id: requested_id.unwrap_or_default(),
        source: None,
        properties,
        update: None,
        relations: vec![(principal.subject_id.clone(), "owner".to_string())],
        uploaded_blob: None,
    };
    let document = state
        .dependencies
        .document_batch_writer
        .apply_document_batch(actor_id, std::slice::from_ref(&entry))
        .await
        .map_err(|error| match error {
            DocumentBatchError::IdTaken(_) => ServiceError::Forbidden,
            DocumentBatchError::Storage(error) => service_backend(error),
            error => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to create document"
                );
                ServiceError::Backend
            }
        })?
        .into_iter()
        .next()
        .ok_or(ServiceError::Backend)?;
    principal.invalidate_relations();
    publish_subject_relations(state, &principal.subject_id)
        .await
        .map_err(service_backend)?;
    tracing::info!(
        target: "audit",
        event = "document.created",
        actor_id = %principal.subject_id,
        document_id = %document.id,
        content_type = %content_type,
        folder = %folder,
        parent = %parent,
        "Created document"
    );
    Ok(document)
}

/// Copy a document's state for the caller while keeping the source author as
/// the clone's creator and mirroring the source's direct access grants. The
/// cloning user does not become an owner, so a readable document cannot be
/// used to mint an owned copy.
#[tracing::instrument(name = "workspace.clone_document", skip_all)]
#[cfg(test)]
pub(crate) async fn clone_document_service(
    state: &AppState,
    principal: &AccessPrincipal,
    source_id: DocumentId,
    properties: Value,
) -> Result<DocumentSummary, ServiceError> {
    clone_document_with_id_service(state, principal, source_id, properties, None).await
}

/// `clone_document_service`, optionally under an id the client chose while it
/// was offline (DR-0022). A replay returns the clone made the first time, as
/// long as the caller can read it.
#[tracing::instrument(name = "workspace.clone_document_with_id", skip_all)]
pub(crate) async fn clone_document_with_id_service(
    state: &AppState,
    principal: &AccessPrincipal,
    source_id: DocumentId,
    properties: Value,
    requested_id: Option<DocumentId>,
) -> Result<DocumentSummary, ServiceError> {
    let Some(actor_id) = principal.subject_id.user_id() else {
        return Err(ServiceError::Forbidden);
    };
    if let Some(id) = requested_id {
        validate_requested_document_id(id)?;
        let existing = state
            .dependencies
            .document_repository
            .get_document_summary(id)
            .await
            .map_err(service_backend)?;
        if let Some(existing) = existing {
            let access = document_access(state, principal, &existing)
                .await
                .map_err(service_backend)?;
            return if access.can_read() {
                Ok(existing)
            } else {
                Err(ServiceError::Forbidden)
            };
        }
    }
    let source = state
        .dependencies
        .document_repository
        .get_document_summary(source_id)
        .await
        .map_err(service_backend)?
        .ok_or(ServiceError::NotFound)?;
    let access = document_access(state, principal, &source)
        .await
        .map_err(service_backend)?;
    if !access.can_read() {
        return Err(ServiceError::NotFound);
    }
    refuse_blob_source(&source.properties)?;
    // The copy is stored with the source's properties under the requested
    // ones, so that is what is placed: a content type or placement the
    // request leaves out comes from the source.
    let merged = clone_properties(&source.properties, &properties);
    validate_document_placement(state, principal, &merged).await?;
    let properties = normalize_folder_property(properties);
    // Mirror direct grants (including `inherit = none` and per-subject `none`
    // overrides) atomically with the clone row so a private clone is never
    // exposed to folder readers between inserts or on partial failure
    // (`FR-ACCESS-017`, `FR-ACCESS-018`, `FR-ACCESS-019`).
    let relations = state
        .dependencies
        .access_repository
        .list_object_relations("document", &source_id.to_string())
        .await
        .map_err(service_backend)?;
    let mut notified = HashSet::new();
    let mut affected_subjects = Vec::new();
    let mut mirrored = Vec::with_capacity(relations.len());
    for relation in relations {
        // `inherit = none` on a brand-new clone is already included in the
        // snapshots of subjects with direct positive grants on the clone; no
        // other session has access or a subscription to the new id.
        if !relation.subject_id.is_inherit() && notified.insert(relation.subject_id.clone()) {
            affected_subjects.push(relation.subject_id.clone());
        }
        mirrored.push((relation.subject_id, relation.relation));
    }
    let entry = DocumentBatchEntry {
        id: requested_id.unwrap_or_default(),
        source: Some(source_id),
        properties,
        update: None,
        relations: mirrored,
        uploaded_blob: None,
    };
    let clone = state
        .dependencies
        .document_batch_writer
        .apply_document_batch(actor_id, std::slice::from_ref(&entry))
        .await
        .map_err(|error| match error {
            DocumentBatchError::IdTaken(_) => ServiceError::Forbidden,
            DocumentBatchError::SourceMissing(_) => ServiceError::NotFound,
            DocumentBatchError::Storage(error) => service_backend(error),
            error @ DocumentBatchError::InvalidUpdate { .. } => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to clone document"
                );
                ServiceError::Backend
            }
        })?
        .into_iter()
        .next()
        .ok_or(ServiceError::Backend)?;
    if !affected_subjects.is_empty() {
        principal.invalidate_relations();
    }
    for subject_id in affected_subjects {
        publish_subject_relations(state, &subject_id)
            .await
            .map_err(service_backend)?;
    }
    tracing::info!(
        target: "audit",
        event = "document.cloned",
        actor_id = %principal.subject_id,
        source_id = %source_id,
        document_id = %clone.id,
        "Cloned document"
    );
    Ok(clone)
}

#[tracing::instrument(
    name = "workspace.update_document",
    skip_all,
    fields(document_id = %document_id)
)]
pub(crate) async fn update_document_properties_service(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
    mut properties: Value,
) -> Result<DocumentSummary, ServiceError> {
    let Some(object) = properties.as_object_mut() else {
        return Err(ServiceError::BadRequest(
            "Properties must be an object".to_string(),
        ));
    };
    if object.is_empty() {
        return Err(ServiceError::BadRequest(
            "At least one property is required".to_string(),
        ));
    }
    if object.keys().any(|key| key.trim().is_empty()) {
        return Err(ServiceError::BadRequest(
            "Property names must not be empty".to_string(),
        ));
    }
    let current = match document_with_access(state, principal, document_id).await {
        Ok(Some((summary, access))) if access.can_write() => summary,
        Ok(Some((_, access))) if access.can_read() => return Err(ServiceError::Forbidden),
        Ok(Some(_) | None) => return Err(ServiceError::NotFound),
        Err(error) => return Err(service_backend(error)),
    };
    if let Some(folder_value) = object.get("folder").filter(|value| !value.is_null()) {
        let Some(normalized) = folder_value.as_str().and_then(normalize_folder_key) else {
            return Err(ServiceError::BadRequest("Invalid folder key".to_string()));
        };
        let relations = effective_relations(state, principal)
            .await
            .map_err(service_backend)?;
        if !can_create_in_folder(principal, &relations, &normalized) {
            return Err(ServiceError::Forbidden);
        }
        object.insert("folder".to_string(), Value::from(normalized));
    }
    validate_structural_update(state, principal, &current, object).await?;
    let structural_change = object.contains_key("folder")
        || object.contains_key("parent")
        || object.contains_key("content_type");
    let changed_fields = object.keys().cloned().collect::<Vec<_>>().join(",");
    let document = state
        .dependencies
        .document_repository
        .update_document_properties(document_id, &properties)
        .await
        .map_err(service_backend)?
        .ok_or(ServiceError::NotFound)?;
    tracing::info!(
        target: "audit",
        event = "document.updated",
        actor_id = %principal.subject_id,
        document_id = %document_id,
        changed_fields = %changed_fields,
        "Updated document properties"
    );
    if structural_change {
        // FR-ACCESS-006: moving or reparenting changes inherited access for
        // the entire descendant subtree and any blobs referencing those docs.
        let mut affected = vec![document_id];
        match state
            .dependencies
            .document_repository
            .list_descendant_ids(document_id)
            .await
        {
            Ok(descendants) => affected.extend(descendants),
            Err(error) => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    document_id = %document_id,
                    "Failed to list descendants for access change notification"
                );
            }
        }
        publish_affected_access_changes(state, affected).await;
    } else {
        publish_document_access_change(state, document_id);
    }
    Ok(document)
}

#[tracing::instrument(
    name = "workspace.delete_document",
    skip_all,
    fields(document_id = %document_id)
)]
pub(crate) async fn delete_document_service(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
) -> Result<bool, ServiceError> {
    match document_access_by_id(state, principal, document_id).await {
        Ok(Some(access)) if access.can_write() => {}
        Ok(Some(access)) if access.can_read() => return Err(ServiceError::Forbidden),
        Ok(Some(_) | None) => return Err(ServiceError::NotFound),
        Err(error) => return Err(service_backend(error)),
    }
    let affected = state
        .dependencies
        .document_repository
        .delete_document_returning_ids(
            document_id,
            principal
                .subject_id
                .user_id()
                .ok_or(ServiceError::Forbidden)?,
        )
        .await
        .map_err(service_backend)?;
    if affected.is_empty() {
        return Err(ServiceError::NotFound);
    }
    publish_affected_access_changes(state, affected).await;
    tracing::info!(
        target: "audit",
        event = "document.deleted",
        actor_id = %principal.subject_id,
        document_id = %document_id,
        "Deleted document"
    );
    Ok(true)
}

#[tracing::instrument(
    name = "workspace.restore_document",
    skip_all,
    fields(document_id = %document_id)
)]
pub(crate) async fn restore_document_service(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
) -> Result<DocumentSummary, ServiceError> {
    let document = state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await
        .map_err(service_backend)?
        .ok_or(ServiceError::NotFound)?;
    // FR-TRASH-005 / FR-DOC-006: public visitors cannot observe trashed
    // documents, so restoring one must return NotFound rather than Forbidden.
    if principal.is_public() && document.deleted_at.is_some() {
        return Err(ServiceError::NotFound);
    }
    let control = document_access_control(state, principal, &document)
        .await
        .map_err(service_backend)?;
    let access = control.document_access(&DocumentMeta::from_properties(
        document.id,
        &document.properties,
    ));
    if !access.can_write() {
        return Err(if access.can_read() {
            ServiceError::Forbidden
        } else {
            ServiceError::NotFound
        });
    }
    let (restored, affected) = state
        .dependencies
        .document_repository
        .restore_document_returning_ids(document_id)
        .await
        .map_err(service_backend)?
        .ok_or(ServiceError::NotFound)?;
    tracing::info!(
        target: "audit",
        event = "document.restored",
        actor_id = %principal.subject_id,
        document_id = %document_id,
        "Restored document"
    );
    publish_affected_access_changes(state, affected).await;
    Ok(restored)
}
