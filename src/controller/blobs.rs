pub(super) mod headers;

pub(crate) use self::headers::{blob_name, media_type_essence};
pub(super) use self::headers::{from_another_origin, internal_error, plain, service_error};

use self::headers::{
    BLOB_CACHE_CONTROL, BLOB_CONTENT_SECURITY_POLICY, DEFAULT_MEDIA_TYPE, content_disposition,
    declared_length, declared_media_type, entity_tag, insert_header, matches_if_none_match,
    not_found, protect_blob_response, too_large, upload_response,
};
use super::access::{
    AccessPrincipal, document_access_by_id, document_access_contexts_with_relations,
    document_access_with_relations, effective_access, effective_relations,
};
use super::error::{ApiErrorCode, ServiceError, api_error_response, service_backend};
use super::events::{publish_document_access_change, publish_subject_relations};
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::{
    auth::{
        AccessLevel, BLOB_CONTENT_TYPE, BLOB_PENDING, BLOB_STORED, MAX_BLOB_REFERRERS,
        blob_referrers,
    },
    ports::{
        blob_store::{BlobKey, BlobStore, BlobStoreError, BlobStream, PutBlob},
        repository::{
            DocumentBatchEntry, DocumentBatchError, DocumentId, DocumentRepository,
            DocumentSummary, RepositoryError, UploadedBlobIndex, UserRepository,
        },
    },
};
use axum::{
    body::Body,
    extract::{Extension, Path, Query, State, rejection::QueryRejection},
    http::{
        HeaderMap, StatusCode,
        header::{
            CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_SECURITY_POLICY,
            CONTENT_TYPE, ETAG, RETRY_AFTER,
        },
    },
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use futures_util::TryStreamExt;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    io,
    sync::Arc,
    time::{Duration, SystemTime},
};
pub const MAX_BLOB_BYTES: u64 = 50 * 1024 * 1024;
pub const BLOB_GRACE_PERIOD: Duration = Duration::from_hours(1);
pub const PENDING_BLOB_LIFETIME: Duration = Duration::from_hours(30 * 24);
#[derive(Debug, Default, serde::Deserialize)]
pub(super) struct UploadQuery {
    document: Option<String>,
    name: Option<String>,
    id: Option<String>,
}
enum RequestedBlob {
    New,
    Pending(DocumentSummary),
    Replayed(DocumentSummary),
}
fn is_pending(document: &DocumentSummary) -> bool {
    document.properties.get("state").and_then(Value::as_str) == Some(BLOB_PENDING)
}
async fn requested_blob(
    state: &AppState,
    principal: &AccessPrincipal,
    id: DocumentId,
) -> Result<RequestedBlob, ServiceError> {
    let Some(existing) = state
        .dependencies
        .document_repository
        .get_document_summary(id)
        .await
        .map_err(service_backend)?
    else {
        return Ok(RequestedBlob::New);
    };
    let is_blob = existing
        .properties
        .get("content_type")
        .and_then(Value::as_str)
        == Some(BLOB_CONTENT_TYPE);
    let owned = state
        .dependencies
        .access_repository
        .get_relation(&principal.subject_id, "document", &id.to_string())
        .await
        .map_err(service_backend)?
        .as_deref()
        == Some("owner");
    if is_blob && owned && is_pending(&existing) {
        Ok(RequestedBlob::Pending(existing))
    } else if is_blob && owned {
        Ok(RequestedBlob::Replayed(existing))
    } else {
        Err(ServiceError::Forbidden)
    }
}
pub(super) async fn require_writable(
    state: &AppState,
    principal: &AccessPrincipal,
    document: DocumentId,
) -> Result<(), ServiceError> {
    match document_access_by_id(state, principal, document).await {
        Ok(Some(access)) if access.can_write() => Ok(()),
        Ok(Some(access)) if access.can_read() => Err(ServiceError::Forbidden),
        Ok(Some(_) | None) => Err(ServiceError::NotFound),
        Err(error) => Err(service_backend(error)),
    }
}
enum BlobCreateError {
    IdTaken,
    Service(ServiceError),
}

impl From<ServiceError> for BlobCreateError {
    fn from(error: ServiceError) -> Self {
        Self::Service(error)
    }
}
async fn create_blob_document(
    state: &AppState,
    principal: &AccessPrincipal,
    id: DocumentId,
    properties: Value,
    uploaded_blob: Option<UploadedBlobIndex>,
) -> Result<DocumentSummary, BlobCreateError> {
    let Some(actor_id) = principal.subject_id.user_id() else {
        return Err(ServiceError::Forbidden.into());
    };
    let entry = DocumentBatchEntry {
        id,
        properties,
        update: None,
        relations: vec![(principal.subject_id.clone(), "owner".to_string())],
        uploaded_blob,
    };
    let document = state
        .dependencies
        .document_batch_writer
        .apply_document_batch(actor_id, std::slice::from_ref(&entry))
        .await
        .map_err(|error| match error {
            DocumentBatchError::IdTaken(_) => BlobCreateError::IdTaken,
            DocumentBatchError::Storage(error) => service_backend(error).into(),
            error @ DocumentBatchError::InvalidUpdate { .. } => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to store a blob document"
                );
                ServiceError::Backend.into()
            }
        })?
        .into_iter()
        .next()
        .ok_or(ServiceError::Backend)?;
    if let Err(error) = publish_subject_relations(state, &principal.subject_id).await {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to publish the relations of a blob's owner"
        );
    }
    tracing::info!(
        target: "audit",
        event = "document.created",
        actor_id = %principal.subject_id,
        document_id = %document.id,
        content_type = %BLOB_CONTENT_TYPE,
        folder = "",
        parent = "",
        "Created document"
    );
    Ok(document)
}
fn stored_properties(media_type: &str, size: u64, key: &BlobKey, name: Option<&str>) -> Value {
    let mut stored = json!({
        "state": BLOB_STORED,
        "media_type": media_type,
        "size": size,
        "sha256": key.as_str(),
        "path": key.as_str(),
    });
    if let (Some(name), Some(stored)) = (name, stored.as_object_mut()) {
        stored.insert("name".to_string(), json!(name));
    }
    stored
}
fn new_blob_properties(stored: &Value, document: DocumentId) -> Value {
    let mut properties = stored.clone();
    if let Some(properties) = properties.as_object_mut() {
        properties.insert("content_type".to_string(), json!(BLOB_CONTENT_TYPE));
        properties.insert("referrers".to_string(), json!([document]));
    }
    properties
}
pub(super) struct CreatedBlob {
    pub(super) id: DocumentId,
    pub(super) size: u64,
}
pub(super) enum CreateBlobError {
    Store(BlobStoreError),
    Service(ServiceError),
}
pub(super) async fn create_blob(
    state: &AppState,
    principal: &AccessPrincipal,
    document: DocumentId,
    media_type: &str,
    name: Option<&str>,
    body: BlobStream,
    limit: u64,
) -> Result<CreatedBlob, CreateBlobError> {
    let PutBlob { key, size, .. } = state
        .dependencies
        .blob_store
        .put(body, limit)
        .await
        .map_err(CreateBlobError::Store)?;
    require_writable(state, principal, document)
        .await
        .map_err(CreateBlobError::Service)?;
    let properties =
        new_blob_properties(&stored_properties(media_type, size, &key, name), document);
    match create_blob_document(state, principal, DocumentId::default(), properties, None).await {
        Ok(created) => Ok(CreatedBlob {
            id: created.id,
            size,
        }),
        Err(BlobCreateError::IdTaken) => Err(CreateBlobError::Service(ServiceError::Backend)),
        Err(BlobCreateError::Service(error)) => Err(CreateBlobError::Service(error)),
    }
}
#[tracing::instrument(name = "http.upload_blob", skip_all)]
pub(super) async fn upload_blob(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    query: Result<Query<UploadQuery>, QueryRejection>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(Extension(user)) = user else {
        return api_error_response(
            StatusCode::UNAUTHORIZED,
            ApiErrorCode::Unauthenticated,
            "Authentication required",
        );
    };
    if from_another_origin(&headers) {
        return api_error_response(
            StatusCode::FORBIDDEN,
            ApiErrorCode::Forbidden,
            "Cross-origin request forbidden",
        );
    }
    let principal = AccessPrincipal::from_user(&user).with_relations_memo();
    let Ok(Query(query)) = query else {
        return plain(StatusCode::BAD_REQUEST, "Invalid query parameters");
    };
    let Some(document) = query.document.as_deref() else {
        return plain(
            StatusCode::BAD_REQUEST,
            "Name the document the file belongs to",
        );
    };
    let Ok(document) = DocumentId::parse(document) else {
        return plain(StatusCode::BAD_REQUEST, "Invalid document");
    };
    let name = match blob_name(query.name.as_deref()) {
        Ok(name) => name,
        Err(message) => return plain(StatusCode::BAD_REQUEST, message),
    };
    let requested = match query.id.as_deref().map(DocumentId::parse) {
        None => None,
        Some(Ok(id)) if id.as_uuid().get_version_num() == 7 => Some(id),
        Some(_) => {
            return plain(
                StatusCode::BAD_REQUEST,
                "The blob id must be a version 7 UUID",
            );
        }
    };
    let mut pending = None;
    if let Some(id) = requested {
        match requested_blob(&state, &principal, id).await {
            Ok(RequestedBlob::New) => {}
            Ok(RequestedBlob::Pending(pending_document)) => {
                if !blob_referrers(&pending_document.properties).contains(&document) {
                    return plain(
                        StatusCode::BAD_REQUEST,
                        "Name a document the blob was made for",
                    );
                }
                pending = Some(pending_document);
            }
            Ok(RequestedBlob::Replayed(existing)) => {
                return upload_response(StatusCode::OK, &existing);
            }
            Err(error) => return service_error(error),
        }
    }
    if declared_length(&headers).is_some_and(|length| length > MAX_BLOB_BYTES) {
        return too_large();
    }
    let fenced = state
        .dependencies
        .access_repository
        .enforces_write_generation_fence();
    let perm_gen_before = if fenced {
        state
            .dependencies
            .access_repository
            .permission_generation()
            .await
            .ok()
    } else {
        None
    };
    if let Err(error) = require_writable(&state, &principal, document).await {
        return service_error(error);
    }
    let media_type = declared_media_type(&headers)
        .or_else(|| {
            pending
                .as_ref()
                .and_then(|document| document.properties.get("media_type"))
                .and_then(Value::as_str)
                .and_then(media_type_essence)
        })
        .unwrap_or_else(|| DEFAULT_MEDIA_TYPE.to_string());

    let stream: BlobStream = Box::pin(body.into_data_stream().map_err(io::Error::other));
    let PutBlob { key, size, .. } = match state
        .dependencies
        .blob_store
        .put(stream, MAX_BLOB_BYTES)
        .await
    {
        Ok(stored) => stored,
        Err(BlobStoreError::TooLarge { .. }) => return too_large(),
        Err(BlobStoreError::Body(error)) => {
            tracing::info!(
                error = &error as &dyn std::error::Error,
                "An upload ended before its body did"
            );
            return plain(StatusCode::BAD_REQUEST, "The upload did not complete");
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to store an upload"
            );
            return internal_error();
        }
    };
    let needs_recheck = if fenced && let Some(gen_before) = perm_gen_before {
        state
            .dependencies
            .access_repository
            .permission_generation()
            .await
            .ok()
            != Some(gen_before)
    } else {
        true
    };
    if needs_recheck {
        principal.invalidate_relations();
        if let Err(error) = require_writable(&state, &principal, document).await {
            return service_error(error);
        }
    }
    let stored = stored_properties(&media_type, size, &key, name.as_deref());
    if let Some(pending) = pending {
        return fill_pending(&state, &principal, &pending, &stored).await;
    }
    let properties = new_blob_properties(&stored, document);
    let id = requested.unwrap_or_default();
    let indexed = UploadedBlobIndex {
        owner_id: user.user_id,
        name: name.unwrap_or_default(),
        media_type,
        size,
        sha256: key.as_str().to_string(),
    };
    match create_blob_document(&state, &principal, id, properties, Some(indexed)).await {
        Ok(created) => upload_response(StatusCode::CREATED, &created),
        Err(BlobCreateError::IdTaken) => match requested_blob(&state, &principal, id).await {
            Ok(RequestedBlob::Replayed(existing)) => upload_response(StatusCode::OK, &existing),
            Ok(RequestedBlob::Pending(pending)) => {
                if !blob_referrers(&pending.properties).contains(&document) {
                    return plain(
                        StatusCode::BAD_REQUEST,
                        "Name a document the blob was made for",
                    );
                }
                fill_pending(&state, &principal, &pending, &stored).await
            }
            Ok(RequestedBlob::New) => internal_error(),
            Err(error) => service_error(error),
        },
        Err(BlobCreateError::Service(error)) => service_error(error),
    }
}
async fn fill_pending(
    state: &AppState,
    principal: &AccessPrincipal,
    pending: &DocumentSummary,
    stored: &Value,
) -> Response {
    let Some(owner_id) = principal.subject_id.user_id() else {
        return service_error(ServiceError::Forbidden);
    };
    let documents = &state.dependencies.document_repository;
    match documents
        .fill_pending_blob(pending.id, owner_id, stored)
        .await
    {
        Ok(true) => match documents.get_document_summary(pending.id).await {
            Ok(Some(filled)) => {
                tracing::info!(
                    target: "audit",
                    event = "blob.uploaded",
                    actor_id = %principal.subject_id,
                    document_id = %filled.id,
                    "Uploaded a pending blob"
                );
                publish_document_access_change(state, filled.id);
                upload_response(StatusCode::CREATED, &filled)
            }
            Ok(None) => not_found(),
            Err(error) => service_error(service_backend(error)),
        },
        Ok(false) => match requested_blob(state, principal, pending.id).await {
            Ok(RequestedBlob::Replayed(existing)) => upload_response(StatusCode::OK, &existing),
            Ok(RequestedBlob::New) => not_found(),
            Ok(RequestedBlob::Pending(_)) => internal_error(),
            Err(error) => service_error(error),
        },
        Err(error) => service_error(service_backend(error)),
    }
}
async fn readable_blob_summary(
    state: &AppState,
    principal: &AccessPrincipal,
    id: &str,
) -> Result<DocumentSummary, ServiceError> {
    let Ok(id) = DocumentId::parse(id) else {
        return Err(ServiceError::NotFound);
    };
    let (document, relations) = tokio::try_join!(
        state
            .dependencies
            .document_repository
            .get_document_summary(id),
        effective_relations(state, principal),
    )
    .map_err(service_backend)?;
    let Some(document) = document else {
        return Err(ServiceError::NotFound);
    };
    if document
        .properties
        .get("content_type")
        .and_then(Value::as_str)
        != Some(BLOB_CONTENT_TYPE)
    {
        return Err(ServiceError::NotFound);
    }
    let access = document_access_with_relations(state, principal, &document, relations.clone())
        .await
        .map_err(service_backend)?;
    if !access.can_read() {
        let blob_access =
            effective_access(principal, AccessLevel::Read, document.deleted_at.is_some());
        if !blob_access.can_read() {
            return Err(ServiceError::NotFound);
        }
        let referrers = state
            .dependencies
            .document_repository
            .list_snapshot_referrer_document_ids(document.id)
            .await
            .map_err(service_backend)?;
        if referrers.is_empty() {
            return Err(ServiceError::NotFound);
        }
        let summaries = state
            .dependencies
            .document_repository
            .get_document_summaries(&referrers)
            .await
            .map_err(service_backend)?;
        let (control, chains) =
            document_access_contexts_with_relations(state, principal, &summaries, relations)
                .await
                .map_err(service_backend)?;
        let readable_via_snapshot = summaries.iter().zip(chains).any(|(summary, chain)| {
            effective_access(
                principal,
                control.document_access(&chain[0]),
                summary.deleted_at.is_some(),
            )
            .can_read()
        });
        if !readable_via_snapshot {
            return Err(ServiceError::NotFound);
        }
    }
    Ok(document)
}
#[tracing::instrument(name = "http.download_blob", skip_all)]
pub(super) async fn download_blob(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let principal = AccessPrincipal::from_extension(user.as_ref()).with_relations_memo();
    let document = match readable_blob_summary(&state, &principal, &id).await {
        Ok(document) => document,
        Err(ServiceError::NotFound) => return not_found(),
        Err(error) => return service_error(error),
    };
    if is_pending(&document) {
        let mut response = plain(StatusCode::CONFLICT, "The file is still being uploaded");
        insert_header(&mut response, RETRY_AFTER, "5");
        insert_header(&mut response, CACHE_CONTROL, "no-store");
        protect_blob_response(&mut response);
        return response;
    }
    let property = |key: &str| document.properties.get(key).and_then(Value::as_str);
    let Some(key) = property("path").and_then(BlobKey::parse) else {
        tracing::error!("A blob document has no valid path");
        return not_found();
    };

    let tag = entity_tag(&key);
    if matches_if_none_match(&headers, &tag) {
        let mut response = StatusCode::NOT_MODIFIED.into_response();
        insert_header(&mut response, ETAG, &tag);
        insert_header(&mut response, CACHE_CONTROL, BLOB_CACHE_CONTROL);
        protect_blob_response(&mut response);
        return response;
    }

    let stored = match state.dependencies.blob_store.get(&key).await {
        Ok(Some(stored)) => stored,
        Ok(None) => {
            tracing::error!("A blob document's bytes are missing from the blob store");
            return not_found();
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to open a blob"
            );
            return internal_error();
        }
    };
    let media_type = property("media_type")
        .and_then(media_type_essence)
        .unwrap_or_else(|| DEFAULT_MEDIA_TYPE.to_string());
    let disposition = content_disposition(&media_type, property("name"));

    let mut response = Body::from_stream(stored.body).into_response();
    insert_header(&mut response, CONTENT_TYPE, &media_type);
    insert_header(&mut response, CONTENT_LENGTH, &stored.size.to_string());
    insert_header(&mut response, ETAG, &tag);
    insert_header(&mut response, CACHE_CONTROL, BLOB_CACHE_CONTROL);
    protect_blob_response(&mut response);
    insert_header(
        &mut response,
        CONTENT_SECURITY_POLICY,
        BLOB_CONTENT_SECURITY_POLICY,
    );
    insert_header(&mut response, CONTENT_DISPOSITION, &disposition);
    response
}
pub(super) enum BlobReferenceError {
    Service(ServiceError),
    Conflict(String),
}

impl From<ServiceError> for BlobReferenceError {
    fn from(error: ServiceError) -> Self {
        Self::Service(error)
    }
}
pub(super) async fn add_blob_reference_for_principal(
    state: &AppState,
    principal: &AccessPrincipal,
    id: &str,
    document: &str,
) -> Result<(), BlobReferenceError> {
    let blob = readable_blob_summary(state, principal, id).await?;
    let Ok(document) = DocumentId::parse(document) else {
        return Err(ServiceError::BadRequest("Invalid document".to_string()).into());
    };
    require_writable(state, principal, document).await?;
    if blob_referrers(&blob.properties).contains(&document) {
        return Ok(());
    }
    let added = state
        .dependencies
        .document_repository
        .add_blob_referrer(blob.id, document, MAX_BLOB_REFERRERS)
        .await
        .map_err(service_backend)?;
    if !added {
        return match state
            .dependencies
            .document_repository
            .get_document_summary(blob.id)
            .await
            .map_err(service_backend)?
        {
            Some(blob) if blob_referrers(&blob.properties).contains(&document) => Ok(()),
            Some(_) => Err(BlobReferenceError::Conflict(format!(
                "A file can be used by at most {MAX_BLOB_REFERRERS} documents"
            ))),
            None => Err(ServiceError::NotFound.into()),
        };
    }
    tracing::info!(
        target: "audit",
        event = "blob.referenced",
        actor_id = %principal.subject_id,
        document_id = %blob.id,
        referrer_id = %document,
        "Referenced blob"
    );
    publish_document_access_change(state, blob.id);
    Ok(())
}
#[derive(Debug, thiserror::Error)]
pub enum BlobMaintenanceError {
    #[error("Failed to maintain blob documents")]
    Repository(#[from] RepositoryError),
    #[error("Failed to sweep the blob store")]
    Store(#[from] BlobStoreError),
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BlobMaintenance {
    pub documents: u64,
    pub files: u64,
}
#[tracing::instrument(name = "maintenance.blobs", skip_all)]
pub async fn maintain_blobs(
    documents: &dyn DocumentRepository,
    users: &dyn UserRepository,
    blobs: &dyn BlobStore,
    now: SystemTime,
) -> Result<BlobMaintenance, BlobMaintenanceError> {
    let cutoff = now
        .checked_sub(BLOB_GRACE_PERIOD)
        .unwrap_or(SystemTime::UNIX_EPOCH);
    let stale_pending = now
        .checked_sub(PENDING_BLOB_LIFETIME)
        .unwrap_or(SystemTime::UNIX_EPOCH);
    let purged = documents
        .purge_unreferenced_blobs(DateTime::<Utc>::from(cutoff))
        .await?
        + documents
            .purge_pending_blobs(DateTime::<Utc>::from(stale_pending))
            .await?;
    let mut keep = documents
        .blob_paths()
        .await?
        .iter()
        .filter_map(|path| BlobKey::parse(path))
        .collect::<HashSet<_>>();
    keep.extend(users.avatar_blob_keys().await?);
    let files = blobs.sweep(cutoff, &keep).await?;
    Ok(BlobMaintenance {
        documents: purged,
        files,
    })
}
