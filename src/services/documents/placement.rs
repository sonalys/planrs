use crate::{
    auth::{
        AccessControl, AccessLevel, AccessRelation, BLOB_CONTENT_TYPE, BLOB_PENDING, DocumentMeta,
        MAX_ANCESTORS, MAX_BLOB_REFERRERS, USER_PROFILE_CONTENT_TYPE,
    },
    controller::{
        access::{
            AccessPrincipal, can_create_in_folder, can_manage_workspace, document_access,
            document_access_by_id, effective_access, effective_relations, normalize_folder_key,
        },
        blobs::{blob_name, media_type_essence},
        error::{ServiceError, service_backend},
        router::AppState,
    },
    ports::repository::{DocumentId, DocumentSummary},
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
const PENDING_BLOB_KEYS: [&str; 4] = ["content_type", "referrers", "name", "media_type"];
pub(super) const MAX_DOCUMENT_TITLE_CHARS: usize = 1024;

fn contains_nul_char(value: &Value) -> bool {
    let mut stack = vec![value];
    while let Some(current) = stack.pop() {
        match current {
            Value::String(text) => {
                if text.contains('\0') {
                    return true;
                }
            }
            Value::Array(items) => stack.extend(items.iter()),
            Value::Object(map) => {
                for (key, val) in map {
                    if key.contains('\0') {
                        return true;
                    }
                    stack.push(val);
                }
            }
            Value::Null | Value::Bool(_) | Value::Number(_) => {}
        }
    }
    false
}

pub(super) fn validate_document_properties(
    object: &serde_json::Map<String, Value>,
) -> Result<(), ServiceError> {
    let mut seen_keys = HashSet::with_capacity(object.len());
    for (key, value) in object {
        let trimmed = crate::crdt::trim_property_name(key);
        if key.trim().is_empty() || trimmed.is_empty() {
            return Err(ServiceError::BadRequest(
                "Property names must not be empty".to_string(),
            ));
        }
        if !seen_keys.insert(trimmed) {
            return Err(ServiceError::BadRequest(
                "Duplicate property name".to_string(),
            ));
        }
        if key.contains('\0') || contains_nul_char(value) {
            return Err(ServiceError::BadRequest(
                "Properties must not contain NUL characters".to_string(),
            ));
        }
        if trimmed == "title" {
            match value {
                Value::Null => {}
                Value::String(title) => {
                    if title.chars().count() > MAX_DOCUMENT_TITLE_CHARS {
                        return Err(ServiceError::BadRequest(format!(
                            "Document title must be at most {MAX_DOCUMENT_TITLE_CHARS} characters"
                        )));
                    }
                }
                _ => {
                    return Err(ServiceError::BadRequest(
                        "Document title must be a string".to_string(),
                    ));
                }
            }
        }
        if trimmed == "content_type" {
            match value {
                Value::String(text) if !text.trim().is_empty() => {}
                _ => {
                    return Err(ServiceError::BadRequest(
                        "Document content_type must be a non-empty string".to_string(),
                    ));
                }
            }
        }
        if trimmed == "parent" {
            match value {
                Value::Null => {}
                Value::String(parent) if DocumentId::parse(parent).is_ok() => {}
                _ => {
                    return Err(ServiceError::BadRequest("Invalid parent".to_string()));
                }
            }
        }
        if trimmed == "folder" {
            match value {
                Value::Null => {}
                Value::String(folder) if normalize_folder_key(folder).is_some() => {}
                _ => {
                    return Err(ServiceError::BadRequest("Invalid folder key".to_string()));
                }
            }
        }
        if trimmed == "referrers" {
            let valid = value.as_array().is_some_and(|items| {
                items.iter().all(|item| {
                    item.as_str()
                        .is_some_and(|id| DocumentId::parse(id).is_ok())
                })
            });
            if !valid {
                return Err(ServiceError::BadRequest("Invalid referrers".to_string()));
            }
        }
    }
    Ok(())
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PendingParent {
    Writable,
    ReadOnlyCopy,
    Blob,
}
pub(super) struct PlacementCache {
    is_admin: bool,
    summaries: HashMap<DocumentId, DocumentSummary>,
    control: AccessControl,
}

impl PlacementCache {
    pub(super) fn new(
        principal: &AccessPrincipal,
        relations: Vec<AccessRelation>,
        summaries: Vec<DocumentSummary>,
    ) -> Self {
        let public = principal.is_public();
        let mut by_id = HashMap::with_capacity(summaries.len());
        let mut metas = Vec::with_capacity(summaries.len());
        for summary in summaries {
            if !(public && summary.deleted_at.is_some()) {
                metas.push(DocumentMeta::from_properties(
                    summary.id,
                    &summary.properties,
                ));
            }
            by_id.insert(summary.id, summary);
        }
        let control = AccessControl::for_principal(principal.auth_principal(), relations, metas);
        let is_admin = control.is_admin();
        Self {
            is_admin,
            summaries: by_id,
            control,
        }
    }

    pub(super) fn summary(&self, id: DocumentId) -> Option<&DocumentSummary> {
        self.summaries.get(&id)
    }

    pub(super) fn is_admin(&self) -> bool {
        self.is_admin
    }

    pub(super) fn can_create_in_folder(&self, key: &str) -> bool {
        self.control.can_create_folder(key)
    }

    pub(super) async fn document_access_by_id(
        &self,
        state: &AppState,
        principal: &AccessPrincipal,
        id: DocumentId,
    ) -> Result<Option<AccessLevel>, ServiceError> {
        let Some(summary) = self.summaries.get(&id) else {
            return Ok(None);
        };
        let is_blob = summary
            .properties
            .get("content_type")
            .and_then(Value::as_str)
            == Some(BLOB_CONTENT_TYPE);
        if is_blob {
            return document_access(state, principal, summary)
                .await
                .map(Some)
                .map_err(service_backend);
        }
        let access = effective_access(
            principal,
            self.control.document_access_by_id(id),
            summary.deleted_at.is_some(),
        );
        Ok(Some(access))
    }
}
pub(super) async fn validate_document_placement(
    state: &AppState,
    principal: &AccessPrincipal,
    properties: &Value,
    cloning: bool,
) -> Result<(), ServiceError> {
    validate_document_placement_among(state, principal, properties, &HashMap::new(), cloning, None)
        .await
}
async fn validate_pending_blob(
    state: &AppState,
    principal: &AccessPrincipal,
    object: &serde_json::Map<String, Value>,
    pending: &HashMap<DocumentId, PendingParent>,
    cache: Option<&PlacementCache>,
) -> Result<(), ServiceError> {
    let bad = |message: &str| ServiceError::BadRequest(message.to_string());
    if object
        .keys()
        .any(|key| !PENDING_BLOB_KEYS.contains(&key.as_str()))
    {
        return Err(bad(
            "A pending blob document may only name its referrers, name, and media type",
        ));
    }
    if let Some(name) = object.get("name") {
        let name = name
            .as_str()
            .ok_or_else(|| bad("A file name must be text"))?;
        blob_name(Some(name)).map_err(bad)?;
    }
    if let Some(media_type) = object.get("media_type") {
        media_type
            .as_str()
            .and_then(media_type_essence)
            .ok_or_else(|| bad("Invalid media type"))?;
    }
    let referrers = object
        .get("referrers")
        .and_then(Value::as_array)
        .filter(|referrers| (1..=MAX_BLOB_REFERRERS).contains(&referrers.len()))
        .ok_or_else(|| bad("A pending blob document needs one to 64 referrers"))?;
    let mut seen = HashSet::new();
    for referrer in referrers {
        let referrer = referrer
            .as_str()
            .and_then(|id| DocumentId::parse(id).ok())
            .filter(|id| seen.insert(*id))
            .ok_or_else(|| bad("Invalid referrer"))?;
        match pending.get(&referrer) {
            Some(PendingParent::Writable) => continue,
            Some(PendingParent::ReadOnlyCopy | PendingParent::Blob) => {
                return Err(ServiceError::Forbidden);
            }
            None => {}
        }
        let access = match cache {
            Some(cache) => {
                cache
                    .document_access_by_id(state, principal, referrer)
                    .await?
            }
            None => document_access_by_id(state, principal, referrer)
                .await
                .map_err(service_backend)?,
        };
        match access {
            Some(access) if access.can_write() => {}
            Some(access) if access.can_read() => return Err(ServiceError::Forbidden),
            Some(_) | None => return Err(ServiceError::NotFound),
        }
    }
    Ok(())
}
fn validate_document_width(object: &serde_json::Map<String, Value>) -> Result<(), ServiceError> {
    if let Some(width) = object.get(planrs_api::DOCUMENT_WIDTH_PROPERTY)
        && width
            .as_str()
            .and_then(planrs_api::DocumentWidth::parse)
            .is_none()
    {
        return Err(ServiceError::BadRequest(
            "Invalid document width; expected \"thin\", \"wide\", or \"full\"".to_string(),
        ));
    }
    Ok(())
}

pub(super) fn stored_creation_properties(properties: Value) -> Value {
    let content_type = properties
        .get("content_type")
        .and_then(Value::as_str)
        .unwrap_or("");
    if content_type != BLOB_CONTENT_TYPE {
        let needs_default_width = !matches!(content_type, "workspace-index" | "access-index");
        let mut normalized = crate::services::planning::normalize_folder_property(properties);
        if let Some(object) = normalized.as_object_mut() {
            object.remove("created_at");
            object.remove("updated_at");
            if needs_default_width && !object.contains_key(planrs_api::DOCUMENT_WIDTH_PROPERTY) {
                object.insert(
                    planrs_api::DOCUMENT_WIDTH_PROPERTY.to_string(),
                    Value::from(planrs_api::DEFAULT_DOCUMENT_WIDTH),
                );
            }
        }
        return normalized;
    }
    let mut stored = serde_json::Map::new();
    stored.insert("content_type".to_string(), Value::from(BLOB_CONTENT_TYPE));
    stored.insert("state".to_string(), Value::from(BLOB_PENDING));
    let referrers = properties
        .get("referrers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter_map(|id| DocumentId::parse(id).ok())
        .map(|id| Value::from(id.to_string()))
        .collect::<Vec<_>>();
    stored.insert("referrers".to_string(), Value::Array(referrers));
    if let Some(Ok(Some(name))) = properties
        .get("name")
        .and_then(Value::as_str)
        .map(|name| blob_name(Some(name)))
    {
        stored.insert("name".to_string(), Value::from(name));
    }
    if let Some(media_type) = properties
        .get("media_type")
        .and_then(Value::as_str)
        .and_then(media_type_essence)
    {
        stored.insert("media_type".to_string(), Value::from(media_type));
    }
    Value::Object(stored)
}
pub(super) fn refuse_blob_source(source_properties: &Value) -> Result<(), ServiceError> {
    if source_properties
        .get("content_type")
        .and_then(Value::as_str)
        == Some(BLOB_CONTENT_TYPE)
    {
        Err(ServiceError::BadRequest(
            "Blob documents are created by uploading a file".to_string(),
        ))
    } else {
        Ok(())
    }
}
pub(super) async fn validate_document_placement_among(
    state: &AppState,
    principal: &AccessPrincipal,
    properties: &Value,
    pending: &HashMap<DocumentId, PendingParent>,
    cloning: bool,
    cache: Option<&PlacementCache>,
) -> Result<(), ServiceError> {
    let object = properties
        .as_object()
        .ok_or_else(|| ServiceError::BadRequest("Properties must be an object".to_string()))?;
    validate_document_properties(object)?;
    let content_type = properties
        .get("content_type")
        .and_then(Value::as_str)
        .unwrap_or("");
    if content_type == USER_PROFILE_CONTENT_TYPE || object.contains_key("owner_user_id") {
        return Err(ServiceError::Forbidden);
    }
    if content_type == BLOB_CONTENT_TYPE {
        if cloning {
            return Err(ServiceError::BadRequest(
                "Blob documents are created by uploading a file".to_string(),
            ));
        }
        return validate_pending_blob(state, principal, object, pending, cache).await;
    }
    validate_document_width(object)?;
    if matches!(content_type, "workspace-index" | "access-index") {
        let is_admin = match cache {
            Some(cache) => cache.is_admin(),
            None => can_manage_workspace(state, principal)
                .await
                .map_err(service_backend)?,
        };
        if !is_admin {
            return Err(ServiceError::Forbidden);
        }
    } else if let Some(folder_value) = properties.get("folder").filter(|value| !value.is_null()) {
        let Some(folder) = folder_value.as_str().and_then(normalize_folder_key) else {
            return Err(ServiceError::BadRequest("Invalid folder key".to_string()));
        };
        let allowed = if let Some(cache) = cache {
            cache.can_create_in_folder(&folder)
        } else {
            let relations = effective_relations(state, principal)
                .await
                .map_err(service_backend)?;
            can_create_in_folder(principal, &relations, &folder)
        };
        if !allowed {
            return Err(ServiceError::Forbidden);
        }
    } else if let Some(parent_value) = properties.get("parent").filter(|value| !value.is_null()) {
        let parent_id = parent_value
            .as_str()
            .and_then(|parent| DocumentId::parse(parent).ok())
            .ok_or_else(|| ServiceError::BadRequest("Invalid parent".to_string()))?;
        if let Some(parent) = pending.get(&parent_id) {
            return match parent {
                PendingParent::Writable => Ok(()),
                PendingParent::ReadOnlyCopy if cloning => Ok(()),
                PendingParent::ReadOnlyCopy | PendingParent::Blob => Err(ServiceError::Forbidden),
            };
        }
        let access = match cache {
            Some(cache) => {
                cache
                    .document_access_by_id(state, principal, parent_id)
                    .await?
            }
            None => document_access_by_id(state, principal, parent_id)
                .await
                .map_err(service_backend)?,
        };
        match access {
            Some(access) if access.can_write() => {}
            Some(access) if access.can_read() => return Err(ServiceError::Forbidden),
            Some(_) | None => return Err(ServiceError::NotFound),
        }
    } else {
        let is_admin = match cache {
            Some(cache) => cache.is_admin(),
            None => can_manage_workspace(state, principal)
                .await
                .map_err(service_backend)?,
        };
        if !is_admin {
            return Err(ServiceError::Forbidden);
        }
    }
    Ok(())
}
pub(super) fn validate_requested_document_id(id: DocumentId) -> Result<(), ServiceError> {
    if id.as_uuid().get_version_num() == 7 {
        Ok(())
    } else {
        Err(ServiceError::BadRequest(
            "Document id must be a version 7 UUID".to_string(),
        ))
    }
}
async fn is_ancestor_or_self(
    state: &AppState,
    candidate: DocumentId,
    start: DocumentId,
) -> Result<bool, ServiceError> {
    if start == candidate {
        return Ok(true);
    }
    let summaries = state
        .dependencies
        .document_repository
        .get_document_summaries_with_ancestors(&[start], MAX_ANCESTORS)
        .await
        .map_err(service_backend)?;
    let parents: HashMap<DocumentId, Option<DocumentId>> = summaries
        .into_iter()
        .map(|summary| {
            let parent = summary
                .properties
                .get("parent")
                .and_then(Value::as_str)
                .and_then(|parent| DocumentId::parse(parent).ok());
            (summary.id, parent)
        })
        .collect();
    let mut current = Some(start);
    let mut visited = HashSet::new();
    for _ in 0..=MAX_ANCESTORS {
        let Some(id) = current else {
            return Ok(false);
        };
        if id == candidate {
            return Ok(true);
        }
        if !visited.insert(id) {
            return Ok(false);
        }
        current = parents.get(&id).copied().flatten();
    }
    Ok(false)
}
fn is_system_content_type(content_type: &str) -> bool {
    matches!(
        content_type,
        "workspace-index" | "access-index" | USER_PROFILE_CONTENT_TYPE
    )
}
pub(super) async fn validate_structural_update(
    state: &AppState,
    principal: &AccessPrincipal,
    current: &DocumentSummary,
    patch: &serde_json::Map<String, Value>,
) -> Result<(), ServiceError> {
    let is_profile = current
        .properties
        .get("content_type")
        .and_then(Value::as_str)
        == Some(USER_PROFILE_CONTENT_TYPE);
    if is_profile
        && (patch.contains_key("content_type")
            || patch.contains_key("folder")
            || patch.contains_key("parent")
            || patch.contains_key("owner_user_id"))
    {
        return Err(ServiceError::Forbidden);
    }
    if patch.contains_key("owner_user_id")
        || patch.get("content_type").and_then(Value::as_str) == Some(USER_PROFILE_CONTENT_TYPE)
    {
        return Err(ServiceError::Forbidden);
    }
    if !crate::crdt::STRUCTURAL_PROPERTY_KEYS
        .iter()
        .any(|key| patch.contains_key(*key))
    {
        return Ok(());
    }
    validate_document_width(patch)?;
    let document_id = current.id;
    let text = |properties: &Value, key: &str| {
        properties
            .get(key)
            .and_then(Value::as_str)
            .map(ToString::to_string)
    };
    let next = |key: &str| match patch.get(key) {
        Some(value) => value.as_str().map(ToString::to_string),
        None => text(&current.properties, key),
    };
    let mut needs_admin = false;

    if patch.contains_key("content_type") {
        let before = text(&current.properties, "content_type").unwrap_or_default();
        let after = next("content_type").unwrap_or_default();
        if before != after && (before == BLOB_CONTENT_TYPE || after == BLOB_CONTENT_TYPE) {
            return Err(ServiceError::BadRequest(
                "A document's content type cannot change to or from blob".to_string(),
            ));
        }
        needs_admin |=
            before != after && (is_system_content_type(&before) || is_system_content_type(&after));
    }

    if let Some(parent) = patch.get("parent").filter(|parent| !parent.is_null()) {
        let parent_id = parent
            .as_str()
            .and_then(|parent| DocumentId::parse(parent).ok())
            .filter(|parent_id| *parent_id != document_id)
            .ok_or_else(|| ServiceError::BadRequest("Invalid parent".to_string()))?;
        match document_access_by_id(state, principal, parent_id).await {
            Ok(Some(access)) if access.can_write() => {}
            Ok(Some(access)) if access.can_read() => return Err(ServiceError::Forbidden),
            Ok(Some(_) | None) => return Err(ServiceError::NotFound),
            Err(error) => return Err(service_backend(error)),
        }
        if is_ancestor_or_self(state, document_id, parent_id).await? {
            return Err(ServiceError::BadRequest(
                "A document cannot be placed under itself or a document inside it".to_string(),
            ));
        }
    }
    let placed =
        |folder: Option<String>, parent: Option<String>| folder.is_some() || parent.is_some();
    let was_placed = placed(
        text(&current.properties, "folder"),
        text(&current.properties, "parent"),
    );
    needs_admin |= was_placed && !placed(next("folder"), next("parent"));

    if needs_admin
        && !can_manage_workspace(state, principal)
            .await
            .map_err(service_backend)?
    {
        return Err(ServiceError::Forbidden);
    }
    Ok(())
}
