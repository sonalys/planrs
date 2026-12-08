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
use super::planning::clone_properties;
use crate::{
    auth::DocumentMeta,
    controller::{
        access::{
            AccessPrincipal, document_access, document_access_by_id, document_access_control,
            effective_relations, folder_access, valid_folder_key,
        },
        error::{ServiceError, service_backend},
        events::{publish_document_access_change, publish_subject_relations},
        router::AppState,
    },
    ports::repository::{DocumentId, DocumentSummary, RepositoryError},
};
use serde_json::Value;

/// `service_backend` for writing a document under a caller-chosen id. An id
/// taken since it was checked is someone else's document or a concurrent
/// request: do not say more than "no".
fn document_write_error(error: RepositoryError) -> ServiceError {
    match error {
        RepositoryError::DocumentIdTaken(_) => ServiceError::Forbidden,
        error => service_backend(error),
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
    if principal.subject_id.user_id().is_none() {
        return Err(ServiceError::Forbidden);
    }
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
                .list_object_relations("document", &id.to_string())
                .await
                .map_err(service_backend)?
                .into_iter()
                .any(|relation| {
                    relation.subject_id == principal.subject_id && relation.relation == "owner"
                });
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
        .unwrap_or("");
    let document = state
        .dependencies
        .document_repository
        .create_document_with_id(requested_id.unwrap_or_default(), &properties)
        .await
        .map_err(document_write_error)?;
    // Record ownership for authenticated creators. Ownership is a relation
    // grant: it always allows access and lets authors manage sharing.
    if principal.subject_id.user_id().is_some() {
        state
            .dependencies
            .access_repository
            .set_relation(
                &principal.subject_id,
                "document",
                &document.id.to_string(),
                "owner",
            )
            .await
            .map_err(service_backend)?;
        publish_subject_relations(state, &principal.subject_id)
            .await
            .map_err(service_backend)?;
    }
    let folder = properties
        .get("folder")
        .and_then(Value::as_str)
        .unwrap_or("");
    let parent = properties
        .get("parent")
        .and_then(Value::as_str)
        .unwrap_or("");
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
    if principal.subject_id.user_id().is_none() {
        return Err(ServiceError::Forbidden);
    }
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
    validate_document_placement(
        state,
        principal,
        &clone_properties(&source.properties, &properties),
    )
    .await?;
    let clone = state
        .dependencies
        .document_repository
        .clone_document_with_id(source_id, requested_id.unwrap_or_default(), &properties)
        .await
        .map_err(document_write_error)?
        .ok_or(ServiceError::NotFound)?;
    // Mirror direct grants so the clone is accessible to exactly the people
    // who could already access the source. Folder-derived grants still apply
    // to the clone from its placement, as for any new document.
    let relations = state
        .dependencies
        .access_repository
        .list_object_relations("document", &source_id.to_string())
        .await
        .map_err(service_backend)?;
    for relation in relations {
        state
            .dependencies
            .access_repository
            .set_relation(
                &relation.subject_id,
                "document",
                &clone.id.to_string(),
                &relation.relation,
            )
            .await
            .map_err(service_backend)?;
        publish_subject_relations(state, &relation.subject_id)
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
    properties: Value,
) -> Result<DocumentSummary, ServiceError> {
    let object = properties
        .as_object()
        .ok_or_else(|| ServiceError::BadRequest("Properties must be an object".to_string()))?;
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
    match document_access_by_id(state, principal, document_id).await {
        Ok(Some(access)) if access.can_write() => {}
        Ok(Some(access)) if access.can_read() => return Err(ServiceError::Forbidden),
        Ok(Some(_) | None) => return Err(ServiceError::NotFound),
        Err(error) => return Err(service_backend(error)),
    }
    if let Some(folder) = properties.get("folder").and_then(Value::as_str) {
        if !valid_folder_key(folder) {
            return Err(ServiceError::BadRequest("Invalid folder key".to_string()));
        }
        let relations = effective_relations(state, principal)
            .await
            .map_err(service_backend)?;
        if !folder_access(principal, &relations, folder).can_write() {
            return Err(ServiceError::Forbidden);
        }
    }
    validate_structural_update(state, principal, document_id, object).await?;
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
    publish_document_access_change(state, document_id);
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
    let descendants = state
        .dependencies
        .document_repository
        .list_descendant_ids(document_id)
        .await
        .map_err(service_backend)?;
    let deleted = state
        .dependencies
        .document_repository
        .delete_document(
            document_id,
            principal
                .subject_id
                .user_id()
                .ok_or(ServiceError::Forbidden)?,
        )
        .await
        .map_err(service_backend)?;
    if deleted {
        for affected in std::iter::once(document_id).chain(descendants) {
            publish_document_access_change(state, affected);
        }
        tracing::info!(
            target: "audit",
            event = "document.deleted",
            actor_id = %principal.subject_id,
            document_id = %document_id,
            "Deleted document"
        );
        Ok(true)
    } else {
        Err(ServiceError::NotFound)
    }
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
    let descendants = state
        .dependencies
        .document_repository
        .list_descendant_ids(document_id)
        .await
        .map_err(service_backend)?;
    let restored = state
        .dependencies
        .document_repository
        .restore_document(document_id)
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
    for affected in std::iter::once(document_id).chain(descendants) {
        publish_document_access_change(state, affected);
    }
    Ok(restored)
}
