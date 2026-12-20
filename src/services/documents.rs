mod batch;
mod placement;

#[cfg(test)]
pub(crate) use self::batch::MAX_DOCUMENT_BATCH_OPERATIONS;
pub(crate) use self::batch::{
    DocumentBatchOperation, apply_document_batch_service, validate_document_batch_size,
};

use self::placement::{
    refuse_blob_source, stored_creation_properties, validate_document_placement,
    validate_document_properties, validate_requested_document_id, validate_structural_update,
};
use super::planning::{clone_properties, normalize_folder_property, normalize_property_keys};
use super::property_schemas::{reconcile_document_with_folder_schema, resolve_folder_schema};
use crate::{
    auth::{BLOB_CONTENT_TYPE, DocumentMeta, USER_PROFILE_CONTENT_TYPE},
    controller::{
        access::{
            AccessPrincipal, can_create_in_folder, can_write_folder, document_access,
            document_access_control, document_with_access, effective_relations,
            normalize_folder_key,
        },
        error::{ServiceError, service_backend},
        events::{
            broadcast_document_update, publish_document_access_change, publish_subject_relations,
        },
        router::AppState,
    },
    crdt::{CrdtDocument, SectionType},
    ports::repository::{
        DocumentBatchEntry, DocumentBatchError, DocumentCommand, DocumentId, DocumentSummary,
        ReconcileSchemaArgs, UpdateOutcome, UserId,
    },
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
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
#[tracing::instrument(name = "workspace.create_document_with_id", skip_all)]
pub(crate) async fn create_document_with_id_service(
    state: &AppState,
    principal: &AccessPrincipal,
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
            let owned = state
                .dependencies
                .access_repository
                .get_relation(&principal.subject_id, "document", &id.to_string())
                .await
                .map_err(service_backend)?
                .as_deref()
                == Some("owner");
            return if owned {
                Ok(existing)
            } else {
                Err(ServiceError::Forbidden)
            };
        }
    }
    if let Some(requested_object) = properties.as_object() {
        validate_document_properties(requested_object)?;
    }
    let properties = normalize_property_keys(properties);
    validate_document_placement(state, principal, &properties, false).await?;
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
            DocumentBatchError::InvalidUpdate { message, .. } => ServiceError::BadRequest(message),
            DocumentBatchError::Storage(error) => service_backend(error),
            error @ DocumentBatchError::SourceMissing(_) => {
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
    if source.deleted_at.is_some() {
        return Err(ServiceError::BadRequest(
            "Trashed documents cannot be cloned".to_string(),
        ));
    }
    refuse_blob_source(&source.properties)?;
    if let Some(requested_object) = properties.as_object() {
        validate_document_properties(requested_object)?;
    }
    let properties = normalize_property_keys(properties);
    let merged = clone_properties(&source.properties, &properties);
    validate_document_placement(state, principal, &merged, true).await?;
    let properties = normalize_folder_property(properties);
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
            DocumentBatchError::InvalidUpdate { message, .. } => ServiceError::BadRequest(message),
            DocumentBatchError::Storage(error) => service_backend(error),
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
    let Some(object) = properties.as_object() else {
        return Err(ServiceError::BadRequest(
            "Properties must be an object".to_string(),
        ));
    };
    if object.is_empty() {
        return Err(ServiceError::BadRequest(
            "At least one property is required".to_string(),
        ));
    }
    validate_document_properties(object)?;
    properties = normalize_property_keys(properties);
    let Some(object) = properties.as_object_mut() else {
        return Err(ServiceError::BadRequest(
            "Properties must be an object".to_string(),
        ));
    };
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
        if !can_write_folder(principal, &relations, &normalized)
            || !can_create_in_folder(principal, &relations, &normalized)
        {
            return Err(ServiceError::Forbidden);
        }
        object.insert("folder".to_string(), Value::from(normalized));
    }
    validate_structural_update(state, principal, &current, object).await?;
    let next_content_type = object
        .get("content_type")
        .and_then(Value::as_str)
        .or_else(|| {
            current
                .properties
                .get("content_type")
                .and_then(Value::as_str)
        });
    let next_parent = match object.get("parent") {
        Some(Value::Null) => None,
        Some(value) => value.as_str().filter(|value| !value.trim().is_empty()),
        None => current
            .properties
            .get("parent")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty()),
    };
    let next_folder = match object.get("folder") {
        Some(Value::Null) => None,
        Some(value) => value
            .as_str()
            .filter(|value| !value.trim().is_empty())
            .map(str::to_owned),
        None => current
            .properties
            .get("folder")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .map(str::to_owned),
    };
    let target_schema = if next_content_type == Some("page")
        && next_parent.is_none()
        && let Some(folder) = next_folder.as_deref()
    {
        let resolved = resolve_folder_schema(state, folder).await?;
        let custom_entries = resolved.custom_effective_entries();
        for schema_entry in &custom_entries {
            if let Some(value) = object.get(&schema_entry.name)
                && (value.is_null()
                    || !planrs_api::property_value_matches_schema(value, schema_entry))
            {
                let message = if schema_entry.property_type == planrs_api::PropertyType::Enum
                    && let Some(options) = schema_entry.options.as_deref()
                {
                    format!(
                        "Property '{}' must be one of {} as required by the directory schema",
                        schema_entry.name,
                        planrs_api::format_enum_options(options)
                    )
                } else {
                    format!(
                        "Property '{}' must have type '{}' as required by the directory schema",
                        schema_entry.name,
                        schema_entry.property_type.as_str()
                    )
                };
                return Err(ServiceError::BadRequest(message));
            }
        }
        Some((resolved, custom_entries))
    } else {
        None
    };
    let is_blob = current
        .properties
        .get("content_type")
        .and_then(Value::as_str)
        == Some(BLOB_CONTENT_TYPE)
        || next_content_type == Some(BLOB_CONTENT_TYPE);
    let structural_change = object.contains_key("folder")
        || object.contains_key("parent")
        || object.contains_key("content_type");
    let changed_fields = object.keys().cloned().collect::<Vec<_>>().join(",");
    let document = if is_blob {
        state
            .dependencies
            .document_repository
            .update_document_properties(document_id, &properties)
            .await
            .map_err(service_backend)?
            .ok_or(ServiceError::NotFound)?
    } else {
        let mut structural_patch = serde_json::Map::new();
        let mut crdt_patch = serde_json::Map::new();
        for (key, value) in object.iter() {
            let trimmed = crate::crdt::trim_property_name(key);
            if matches!(trimmed, "created_at" | "updated_at") {
                continue;
            }
            if crate::crdt::STRUCTURAL_PROPERTY_KEYS.contains(&trimmed) {
                structural_patch.insert(trimmed.to_owned(), value.clone());
            } else if !trimmed.is_empty() {
                crdt_patch.insert(trimmed.to_owned(), value.clone());
            }
        }
        let reconcile = target_schema
            .filter(|(_, custom_entries)| {
                !custom_entries.is_empty() && (structural_change || !crdt_patch.is_empty())
            })
            .map(|(resolved, custom_entries)| ReconcileSchemaArgs {
                folder_key: resolved.folder_key,
                schema_version: resolved.effective_version,
                schema: custom_entries,
            });
        if !structural_patch.is_empty() && !crdt_patch.is_empty() {
            let loaded = state
                .dependencies
                .document_repository
                .load_document(document_id)
                .await
                .map_err(service_backend)?
                .ok_or(ServiceError::NotFound)?;
            let mut preview = loaded.into_document();
            let page_id = document_id.to_string();
            let _ = preview.declare_from_row(true, &page_id, next_content_type);
            let preview_patch = Value::Object(crdt_patch.clone());
            let preview_now = chrono::Utc::now().timestamp_millis();
            crate::services::planning::apply_crdt_property_updates_with_seed(
                &mut preview,
                &page_id,
                Some(&current.properties),
                &preview_patch,
                preview_now,
            )
            .map_err(|error| ServiceError::BadRequest(error.to_string()))?;
            if let Some(ref rec) = reconcile {
                preview
                    .reconcile_properties_with_schema(
                        &page_id,
                        &rec.folder_key,
                        rec.schema_version,
                        &rec.schema,
                        preview_now,
                    )
                    .map_err(|error| ServiceError::BadRequest(error.to_string()))?;
            }
            if preview.encode_state().len() > crate::ports::repository::MAX_DOCUMENT_STATE_BYTES {
                return Err(service_backend(
                    crate::ports::repository::RepositoryError::DocumentTooLarge,
                ));
            }
        }
        let rollback_structural = (!structural_patch.is_empty()).then(|| {
            let expected = structural_patch.clone();
            let mut revert = BTreeMap::new();
            for key in structural_patch.keys() {
                revert.insert(key.clone(), current.properties.get(key).cloned());
            }
            (expected, revert)
        });
        let mut document = if structural_patch.is_empty() {
            current.clone()
        } else {
            state
                .dependencies
                .document_repository
                .update_document_properties(document_id, &Value::Object(structural_patch))
                .await
                .map_err(service_backend)?
                .ok_or(ServiceError::NotFound)?
        };
        if !crdt_patch.is_empty() {
            let crdt_result: Result<DocumentSummary, ServiceError> =
                if let Some(actor_id) = principal.subject_id.user_id() {
                    let command = DocumentCommand::ApplyPropertyUpdates {
                        page_id: document_id.to_string(),
                        updates: Value::Object(crdt_patch),
                        now_ms: chrono::Utc::now().timestamp_millis(),
                        reconcile,
                    };
                    match state
                        .dependencies
                        .document_repository
                        .apply_command(document_id, actor_id, command)
                        .await
                        .map_err(service_backend)
                    {
                        Ok(Some(outcome)) => {
                            if let UpdateOutcome::Stored(event) = outcome {
                                broadcast_document_update(state, document_id, event);
                            }
                            state
                                .dependencies
                                .document_repository
                                .get_document_summary(document_id)
                                .await
                                .map_err(service_backend)
                                .and_then(|summary| summary.ok_or(ServiceError::NotFound))
                        }
                        Ok(None) => Err(ServiceError::NotFound),
                        Err(error) => Err(error),
                    }
                } else {
                    state
                        .dependencies
                        .document_repository
                        .update_document_properties(document_id, &Value::Object(crdt_patch))
                        .await
                        .map_err(service_backend)
                        .and_then(|summary| summary.ok_or(ServiceError::NotFound))
                };
            match crdt_result {
                Ok(updated) => document = updated,
                Err(error) => {
                    if let Some((expected, revert)) = rollback_structural
                        && state
                            .dependencies
                            .document_repository
                            .revert_document_properties_if_matching(document_id, &expected, &revert)
                            .await
                            .unwrap_or(false)
                    {
                        if structural_change {
                            let mut affected = vec![document_id];
                            match state
                                .dependencies
                                .document_repository
                                .list_descendant_ids(document_id)
                                .await
                            {
                                Ok(descendants) => affected.extend(descendants),
                                Err(desc_error) => {
                                    tracing::error!(
                                        error = &desc_error as &dyn std::error::Error,
                                        document_id = %document_id,
                                        "Failed to list descendants for access change notification"
                                    );
                                }
                            }
                            publish_affected_access_changes(state, affected).await;
                        } else {
                            publish_document_access_change(state, document_id);
                        }
                    }
                    return Err(error);
                }
            }
        } else if let Some(rec) = reconcile
            && let Some(actor_id) = principal.subject_id.user_id()
            && reconcile_document_with_folder_schema(
                state,
                document_id,
                actor_id,
                &rec.folder_key,
                rec.schema_version,
                rec.schema,
            )
            .await?
            && let Some(refreshed) = state
                .dependencies
                .document_repository
                .get_document_summary(document_id)
                .await
                .map_err(service_backend)?
        {
            document = refreshed;
        }
        document
    };
    tracing::info!(
        target: "audit",
        event = "document.updated",
        actor_id = %principal.subject_id,
        document_id = %document_id,
        changed_fields = %changed_fields,
        "Updated document properties"
    );
    if structural_change {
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
    let summary = match document_with_access(state, principal, document_id).await {
        Ok(Some((summary, access))) if access.can_write() => summary,
        Ok(Some((_, access))) if access.can_read() => return Err(ServiceError::Forbidden),
        Ok(Some(_) | None) => return Err(ServiceError::NotFound),
        Err(error) => return Err(service_backend(error)),
    };
    if summary
        .properties
        .get("content_type")
        .and_then(Value::as_str)
        == Some(USER_PROFILE_CONTENT_TYPE)
    {
        return Err(ServiceError::Forbidden);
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
    let (mut restored, affected) = state
        .dependencies
        .document_repository
        .restore_document_returning_ids(document_id)
        .await
        .map_err(service_backend)?
        .ok_or(ServiceError::NotFound)?;
    if restored
        .properties
        .get("content_type")
        .and_then(Value::as_str)
        == Some("page")
        && restored
            .properties
            .get("parent")
            .and_then(Value::as_str)
            .is_none_or(|value| value.trim().is_empty())
        && let Some(folder) = restored
            .properties
            .get("folder")
            .and_then(Value::as_str)
            .and_then(normalize_folder_key)
        && let Some(actor_id) = principal.subject_id.user_id()
    {
        let resolved = resolve_folder_schema(state, &folder).await?;
        let custom_entries = resolved.custom_effective_entries();
        if !custom_entries.is_empty()
            && reconcile_document_with_folder_schema(
                state,
                document_id,
                actor_id,
                &resolved.folder_key,
                resolved.effective_version,
                custom_entries,
            )
            .await?
            && let Some(refreshed) = state
                .dependencies
                .document_repository
                .get_document_summary(document_id)
                .await
                .map_err(service_backend)?
        {
            restored = refreshed;
        }
    }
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

#[tracing::instrument(name = "workspace.get_user_profile_document", skip_all)]
pub(crate) async fn get_user_profile_document_service(
    state: &AppState,
    principal: &AccessPrincipal,
    user_id: UserId,
) -> Result<Option<DocumentSummary>, ServiceError> {
    if principal.is_public() {
        return Err(ServiceError::Forbidden);
    }
    state
        .dependencies
        .document_repository
        .get_user_profile_document(user_id)
        .await
        .map_err(service_backend)
}

#[tracing::instrument(name = "workspace.ensure_user_profile_document", skip_all)]
pub(crate) async fn ensure_user_profile_document_service(
    state: &AppState,
    principal: &AccessPrincipal,
) -> Result<DocumentSummary, ServiceError> {
    let Some(actor_id) = principal.subject_id.user_id() else {
        return Err(ServiceError::Forbidden);
    };
    if let Some(existing) = state
        .dependencies
        .document_repository
        .get_user_profile_document(actor_id)
        .await
        .map_err(service_backend)?
    {
        return Ok(existing);
    }
    let mut initial = CrdtDocument::new();
    initial
        .define_shape(
            "page".to_string(),
            BTreeMap::from([
                ("checklist".to_string(), SectionType::Array),
                ("scratch".to_string(), SectionType::String),
            ]),
        )
        .map_err(|error| {
            tracing::error!(
                error = %error,
                "Failed to initialize user profile document shape"
            );
            ServiceError::Backend
        })?;
    let entry = DocumentBatchEntry {
        id: DocumentId::new(),
        source: None,
        properties: json!({
            "content_type": USER_PROFILE_CONTENT_TYPE,
            "owner_user_id": actor_id.to_string(),
            "width": planrs_api::DEFAULT_DOCUMENT_WIDTH,
        }),
        update: Some(initial.encode_state()),
        relations: vec![(principal.subject_id.clone(), "owner".to_string())],
        uploaded_blob: None,
    };
    let document = match state
        .dependencies
        .document_batch_writer
        .apply_document_batch(actor_id, std::slice::from_ref(&entry))
        .await
    {
        Ok(documents) => documents.into_iter().next().ok_or(ServiceError::Backend)?,
        Err(DocumentBatchError::IdTaken(_)) => state
            .dependencies
            .document_repository
            .get_user_profile_document(actor_id)
            .await
            .map_err(service_backend)?
            .ok_or(ServiceError::Backend)?,
        Err(DocumentBatchError::InvalidUpdate { message, .. }) => {
            return Err(ServiceError::BadRequest(message));
        }
        Err(DocumentBatchError::Storage(error)) => return Err(service_backend(error)),
        Err(error @ DocumentBatchError::SourceMissing(_)) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to create user profile document"
            );
            return Err(ServiceError::Backend);
        }
    };
    principal.invalidate_relations();
    publish_subject_relations(state, &principal.subject_id)
        .await
        .map_err(service_backend)?;
    tracing::info!(
        target: "audit",
        event = "document.profile_created",
        actor_id = %principal.subject_id,
        document_id = %document.id,
        "Created user profile document"
    );
    Ok(document)
}
