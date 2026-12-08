//! Document use cases: create, clone, batch, update, trash, restore, and
//! the placement rules they share.

use super::planning::clone_properties;
use crate::{
    auth::{BLOB_CONTENT_TYPE, BLOB_PENDING, DocumentMeta, MAX_BLOB_REFERRERS},
    controller::{
        access::{
            AccessPrincipal, can_create_in_folder, can_manage_workspace, document_access,
            document_access_by_id, document_access_control, effective_relations, folder_access,
            valid_folder_key,
        },
        blobs::{blob_name, media_type_essence},
        error::{ServiceError, service_backend},
        events::{publish_document_access_change, publish_subject_relations},
        router::AppState,
    },
    ports::{
        self,
        repository::{DocumentId, DocumentSummary, RepositoryError, RepositoryResult, SubjectId},
    },
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub(crate) const MAX_DOCUMENT_BATCH_OPERATIONS: usize = 500;

/// `service_backend` for writing a document under a caller-chosen id. An id
/// taken since it was checked is someone else's document or a concurrent
/// request: do not say more than "no".
fn document_write_error(error: RepositoryError) -> ServiceError {
    match error {
        RepositoryError::DocumentIdTaken(_) => ServiceError::Forbidden,
        error => service_backend(error),
    }
}

/// Validate that the principal may place a new document at the requested
/// folder, parent, or workspace root. Shared by creation and cloning.
async fn validate_document_placement(
    state: &AppState,
    principal: &AccessPrincipal,
    properties: &Value,
) -> Result<(), ServiceError> {
    validate_document_placement_among(state, principal, properties, &HashMap::new(), false).await
}

/// The properties a client may give a pending blob document (`FR-BLOB-019`).
const PENDING_BLOB_KEYS: [&str; 4] = ["content_type", "referrers", "name", "media_type"];

/// Checks a pending blob document a client creates before its upload
/// (`FR-BLOB-019`): only the properties it may name, and only referrers the
/// principal writes, among them documents made earlier in the same batch.
async fn validate_pending_blob(
    state: &AppState,
    principal: &AccessPrincipal,
    object: &serde_json::Map<String, Value>,
    pending: &HashMap<DocumentId, PendingParent>,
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
        match document_access_by_id(state, principal, referrer).await {
            Ok(Some(access)) if access.can_write() => {}
            Ok(Some(access)) if access.can_read() => return Err(ServiceError::Forbidden),
            Ok(Some(_) | None) => return Err(ServiceError::NotFound),
            Err(error) => return Err(service_backend(error)),
        }
    }
    Ok(())
}

/// What a creation stores: the requested properties, and for a pending blob
/// document the normalized ones with `state: "pending"`, which only the
/// server sets (`FR-BLOB-019`). Call after the properties were validated.
fn stored_creation_properties(properties: Value) -> Value {
    if properties.get("content_type").and_then(Value::as_str) != Some(BLOB_CONTENT_TYPE) {
        return properties;
    }
    let mut stored = serde_json::Map::new();
    stored.insert("content_type".to_string(), Value::from(BLOB_CONTENT_TYPE));
    stored.insert("state".to_string(), Value::from(BLOB_PENDING));
    // Stored in the one spelling every reader of `referrers` (the purge SQL
    // among them) understands.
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

/// A blob document is never copied, not even into another content type: a
/// copy would carry the blob's path and referrers into a document its
/// cloner writes (`FR-BLOB-021`, DR-0042).
fn refuse_blob_source(source_properties: &Value) -> Result<(), ServiceError> {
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

/// What a document made earlier in the same request is as a parent for a
/// later one. It is not stored yet, so its access is derived from how it is
/// made.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PendingParent {
    /// The principal will be able to write it, so anything may go under it.
    Writable,
    /// A copy of a document the principal can only read.
    ReadOnlyCopy,
    /// A pending blob document: never writable, so never a parent or a
    /// referrer (`FR-BLOB-019`, `FR-BLOB-020`).
    Blob,
}

/// `validate_document_placement` for a document that is made together with
/// others. `pending` holds the documents made earlier in the same request,
/// which are valid parents although they are not stored yet; `cloning` says
/// whether the document being placed is itself a copy.
async fn validate_document_placement_among(
    state: &AppState,
    principal: &AccessPrincipal,
    properties: &Value,
    pending: &HashMap<DocumentId, PendingParent>,
    cloning: bool,
) -> Result<(), ServiceError> {
    let object = properties
        .as_object()
        .ok_or_else(|| ServiceError::BadRequest("Properties must be an object".to_string()))?;
    if object.keys().any(|key| key.trim().is_empty()) {
        return Err(ServiceError::BadRequest(
            "Property names must not be empty".to_string(),
        ));
    }
    let content_type = properties
        .get("content_type")
        .and_then(Value::as_str)
        .unwrap_or("");
    // A blob document's properties describe stored bytes: only an upload
    // makes a stored one, and a client may only make one waiting for its
    // upload (`FR-BLOB-019`, `FR-BLOB-021`, DR-0045).
    if content_type == BLOB_CONTENT_TYPE {
        if cloning {
            return Err(ServiceError::BadRequest(
                "Blob documents are created by uploading a file".to_string(),
            ));
        }
        return validate_pending_blob(state, principal, object, pending).await;
    }
    if matches!(content_type, "workspace-index" | "access-index") {
        if !can_manage_workspace(state, principal)
            .await
            .map_err(service_backend)?
        {
            return Err(ServiceError::Forbidden);
        }
    } else if let Some(folder) = properties.get("folder").and_then(Value::as_str) {
        if !valid_folder_key(folder) {
            return Err(ServiceError::BadRequest("Invalid folder key".to_string()));
        }
        let relations = effective_relations(state, principal)
            .await
            .map_err(service_backend)?;
        if !can_create_in_folder(principal, &relations, folder) {
            return Err(ServiceError::Forbidden);
        }
    } else if let Some(parent) = properties.get("parent").and_then(Value::as_str) {
        // Checklist items and table rows are child documents created under a
        // writable parent page instead of a folder, so write access to the
        // parent is the creation grant for that path.
        let parent_id = DocumentId::parse(parent)
            .map_err(|_| ServiceError::BadRequest("Invalid parent".to_string()))?;
        if let Some(parent) = pending.get(&parent_id) {
            return match parent {
                PendingParent::Writable => Ok(()),
                // A page is copied together with the documents that are part
                // of it, also by someone who can only read it (DR-0016):
                // each copy mirrors its own source's grants, so placing one
                // copy under another gives the principal nothing they did
                // not have. A new document under the copy would be theirs,
                // inside a page they cannot write, so that stays refused.
                PendingParent::ReadOnlyCopy if cloning => Ok(()),
                PendingParent::ReadOnlyCopy | PendingParent::Blob => Err(ServiceError::Forbidden),
            };
        }
        match document_access_by_id(state, principal, parent_id).await {
            Ok(Some(access)) if access.can_write() => {}
            Ok(Some(access)) if access.can_read() => return Err(ServiceError::Forbidden),
            Ok(Some(_) | None) => return Err(ServiceError::NotFound),
            Err(error) => return Err(service_backend(error)),
        }
    } else if !can_manage_workspace(state, principal)
        .await
        .map_err(service_backend)?
    {
        return Err(ServiceError::Forbidden);
    }
    Ok(())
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

/// A client-chosen document id must be a `UUIDv7`, like the ids the server
/// allocates: listings page by id order, which is creation order for v7.
fn validate_requested_document_id(id: DocumentId) -> Result<(), ServiceError> {
    if id.as_uuid().get_version_num() == 7 {
        Ok(())
    } else {
        Err(ServiceError::BadRequest(
            "Document id must be a version 7 UUID".to_string(),
        ))
    }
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

/// One operation of `applyDocumentBatch`, with its arguments parsed.
pub(crate) struct DocumentBatchOperation {
    pub(crate) id: DocumentId,
    /// `Some` clones that document; `None` creates an empty one.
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

async fn is_document_owner(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
) -> RepositoryResult<bool> {
    Ok(state
        .dependencies
        .access_repository
        .get_relation(&principal.subject_id, "document", &document_id.to_string())
        .await?
        .as_deref()
        == Some("owner"))
}

/// A batch whose first document exists was applied before, because batches
/// are stored whole. Answer the replay with the stored documents, provided
/// the caller is who a first application would have made them for.
async fn replayed_document_batch(
    state: &AppState,
    principal: &AccessPrincipal,
    operations: &[DocumentBatchOperation],
) -> Result<Vec<DocumentSummary>, ServiceError> {
    let mut documents = Vec::with_capacity(operations.len());
    for operation in operations {
        let document = state
            .dependencies
            .document_repository
            .get_document_summary(operation.id)
            .await
            .map_err(service_backend)?
            .ok_or(ServiceError::Forbidden)?;
        let allowed = if operation.source_id.is_some() {
            document_access(state, principal, &document)
                .await
                .map_err(service_backend)?
                .can_read()
        } else {
            is_document_owner(state, principal, operation.id)
                .await
                .map_err(service_backend)?
        };
        if !allowed {
            return Err(ServiceError::Forbidden);
        }
        documents.push(document);
    }
    Ok(documents)
}

/// Create and clone several documents as one unit (DR-0022): every document,
/// its content, and its access relations are stored, or none are. Operations
/// apply in order, and a later one may name an earlier one as its parent or
/// clone source. Each operation has the effect of `createDocument` or
/// `cloneDocument`, optionally followed by one content update from the caller,
/// with one addition: a clone may be placed under an earlier clone the caller
/// cannot write, so a read-only page can be copied with its parts.
#[tracing::instrument(
    name = "workspace.apply_document_batch",
    skip_all,
    fields(operations = operations.len())
)]
pub(crate) async fn apply_document_batch_service(
    state: &AppState,
    principal: &AccessPrincipal,
    operations: Vec<DocumentBatchOperation>,
) -> Result<Vec<DocumentSummary>, ServiceError> {
    // Every document records an owner, so creation requires a real user.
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

    // Authorize the whole batch before anything is written. For each earlier
    // operation, keep what it is as a parent and which direct relations it
    // will carry, so later operations can use it as a parent or as a clone
    // source.
    let mut pending = HashMap::new();
    let mut relations: HashMap<DocumentId, Vec<(SubjectId, String)>> = HashMap::new();
    // What each earlier operation stores as its properties, so a clone of it
    // is placed by what it will hold.
    let mut stored_properties: HashMap<DocumentId, Value> = HashMap::new();
    let mut entries = Vec::with_capacity(operations.len());
    for operation in operations {
        // A clone mirrors its source's direct grants, so it is writable
        // exactly when the source is.
        let source = match operation.source_id {
            None => None,
            Some(source_id) => Some(
                if let (Some(parent), Some(direct), Some(properties)) = (
                    pending.get(&source_id),
                    relations.get(&source_id),
                    stored_properties.get(&source_id),
                ) {
                    // A pending blob made earlier in the batch is copied no
                    // more than a stored one (FR-BLOB-021).
                    refuse_blob_source(properties)?;
                    (*parent, direct.clone(), properties.clone())
                } else {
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
                    let direct = state
                        .dependencies
                        .access_repository
                        .list_object_relations("document", &source_id.to_string())
                        .await
                        .map_err(service_backend)?
                        .into_iter()
                        .map(|relation| (relation.subject_id, relation.relation))
                        .collect();
                    let parent = if access.can_write() {
                        PendingParent::Writable
                    } else {
                        PendingParent::ReadOnlyCopy
                    };
                    (parent, direct, source.properties)
                },
            ),
        };
        // A copy is stored with its source's properties under the requested
        // ones, so that is what is placed (FR-DOC-013).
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
        )
        .await?;
        let is_blob =
            properties.get("content_type").and_then(Value::as_str) == Some(BLOB_CONTENT_TYPE);
        // A blob document's properties are the server's: a content update
        // would replace them with whatever its CRDT says, `state` and `path`
        // included (FR-BLOB-019, FR-BLOB-020).
        if is_blob && operation.update.is_some() {
            return Err(ServiceError::BadRequest(
                "A blob document has no content to update".to_string(),
            ));
        }
        let (parent, direct) = match source {
            None => {
                // The caller owns what they create. Administrators write a
                // workspace index through their level alone (FR-ACCESS-005).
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
        stored_properties.insert(operation.id, properties);
        pending.insert(operation.id, parent);
        relations.insert(operation.id, direct.clone());
        entries.push(ports::repository::DocumentBatchEntry {
            id: operation.id,
            source: operation.source_id,
            properties: if operation.source_id.is_none() {
                stored_creation_properties(operation.properties)
            } else {
                operation.properties
            },
            // Applied whether or not the caller can write the copy: a copy
            // refers to the copies of its parts only once its references are
            // rewritten. Placing the document already took create access,
            // the update is recorded as the caller's edit, and ownership and
            // grants still come from the source.
            update: operation.update,
            relations: direct,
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
            // Someone else's document, or a concurrent request that took the
            // id first: do not say more than "no".
            ports::repository::DocumentBatchError::IdTaken(_) => ServiceError::Forbidden,
            ports::repository::DocumentBatchError::SourceMissing(_) => ServiceError::NotFound,
            ports::repository::DocumentBatchError::Storage(error) => service_backend(error),
        })?;

    // The batch is committed. A failed notification must not report it as
    // failed: the caller would retry something that is already stored.
    let mut notified = HashSet::new();
    for (subject_id, _) in entries.iter().flat_map(|entry| &entry.relations) {
        if notified.insert(subject_id.clone())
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

/// Whether `candidate` is `start` or one of its ancestors, following `parent`
/// links as far as access is resolved (`MAX_ANCESTORS`). Giving `candidate`
/// the parent `start` would then close a loop.
async fn is_ancestor_or_self(
    state: &AppState,
    candidate: DocumentId,
    start: DocumentId,
) -> Result<bool, ServiceError> {
    let mut current = Some(start);
    for _ in 0..=crate::auth::MAX_ANCESTORS {
        let Some(id) = current else {
            return Ok(false);
        };
        if id == candidate {
            return Ok(true);
        }
        current = state
            .dependencies
            .document_repository
            .get_document_summary(id)
            .await
            .map_err(service_backend)?
            .and_then(|document| {
                document
                    .properties
                    .get("parent")
                    .and_then(Value::as_str)
                    .and_then(|parent| DocumentId::parse(parent).ok())
            });
    }
    // A chain longer than access resolves; the document is not inside it as
    // far as anyone can inherit from it.
    Ok(false)
}

/// Content types whose documents every member reads, or that hold workspace
/// structure. Only an administrator makes one or turns one into something
/// else.
fn is_system_content_type(content_type: &str) -> bool {
    matches!(content_type, "workspace-index" | "access-index")
}

/// Access is derived from a document's content type, folder, and parent, so
/// writing a document is not enough to change them: an update must not move
/// the document to a placement the principal could not have created it at.
/// The `folder` itself is checked by the caller.
async fn validate_structural_update(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
    patch: &serde_json::Map<String, Value>,
) -> Result<(), ServiceError> {
    if !crate::crdt::STRUCTURAL_PROPERTY_KEYS
        .iter()
        .any(|key| patch.contains_key(*key))
    {
        return Ok(());
    }
    let current = state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await
        .map_err(service_backend)?
        .ok_or(ServiceError::NotFound)?;
    let text = |properties: &Value, key: &str| {
        properties
            .get(key)
            .and_then(Value::as_str)
            .map(ToString::to_string)
    };
    // A patch value replaces the stored one, and `null` removes it.
    let next = |key: &str| match patch.get(key) {
        Some(value) => value.as_str().map(ToString::to_string),
        None => text(&current.properties, key),
    };
    let mut needs_admin = false;

    if patch.contains_key("content_type") {
        let before = text(&current.properties, "content_type").unwrap_or_default();
        let after = next("content_type").unwrap_or_default();
        // Only an upload makes a blob document, and its metadata never
        // changes (`FR-BLOB-020`, `FR-BLOB-021`).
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
        // A document inherits from its parent, so only someone who may
        // write the parent may put a document under it.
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

    // Losing both placements makes a root document, which only an
    // administrator creates.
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
