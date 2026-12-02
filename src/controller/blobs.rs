//! Blob upload, download, and references, and the maintenance of blobs
//! nothing uses any more (`FR-BLOB`, DR-0042).
//!
//! A blob's bytes live in the blob store under their SHA-256; its metadata is
//! a read-only `blob` document whose `path` names that key and whose
//! `referrers` are the documents it is read through. Reading the bytes is
//! reading that document, so the document access model decides who may.

use super::access::{AccessPrincipal, document_access, document_access_by_id};
use super::error::{ServiceError, service_backend};
use super::events::{publish_document_access_change, publish_subject_relations};
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::{
    auth::{BLOB_CONTENT_TYPE, BLOB_PENDING, BLOB_STORED, MAX_BLOB_REFERRERS, blob_referrers},
    ports::{
        blob_store::{BlobKey, BlobStore, BlobStoreError, BlobStream, PutBlob},
        repository::{
            DocumentBatchEntry, DocumentBatchError, DocumentId, DocumentRepository,
            DocumentSummary, RepositoryError,
        },
    },
};
use axum::{
    Json,
    body::Body,
    extract::{Extension, Path, Query, State, rejection::QueryRejection},
    http::{
        HeaderMap, HeaderName, HeaderValue, StatusCode,
        header::{
            CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_SECURITY_POLICY,
            CONTENT_TYPE, ETAG, IF_NONE_MATCH, LOCATION, RETRY_AFTER, X_CONTENT_TYPE_OPTIONS,
        },
    },
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use futures_util::TryStreamExt;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fmt::Write as _,
    io,
    sync::Arc,
    time::{Duration, SystemTime},
};

/// The size limit of one blob: 50 MiB (`FR-BLOB-003`).
pub const MAX_BLOB_BYTES: u64 = 50 * 1024 * 1024;
/// The longest blob name, in characters (`FR-BLOB-006`).
const MAX_NAME_CHARS: usize = 255;
/// The longest type or subtype name of a media type (RFC 6838).
const MAX_MEDIA_TYPE_PART: usize = 127;
/// The media type of a body that does not say what it is (`FR-BLOB-002`).
const DEFAULT_MEDIA_TYPE: &str = "application/octet-stream";
/// Raster images a browser shows without running anything; every other
/// media type is downloaded as an attachment (`FR-BLOB-012`).
const INLINE_MEDIA_TYPES: [&str; 5] = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
];
/// How long the maintenance job leaves an unused blob alone: an upload stores
/// its bytes before it creates its document, and a client references a blob
/// after it was uploaded (`FR-BLOB-030`, `FR-BLOB-031`).
pub const BLOB_GRACE_PERIOD: Duration = Duration::from_hours(1);
/// How long a pending blob document waits for its upload before the
/// maintenance job deletes it (`FR-BLOB-032`).
pub const PENDING_BLOB_LIFETIME: Duration = Duration::from_hours(30 * 24);
/// Blob bytes are user content on the app's own origin: never sniffed, never
/// run, never able to load anything (`FR-BLOB-012`).
const BLOB_CONTENT_SECURITY_POLICY: &str = "default-src 'none'; sandbox";
/// Every load revalidates, so a revoked reader stops seeing the bytes, but an
/// unchanged blob costs a `304` (`FR-BLOB-013`).
const BLOB_CACHE_CONTROL: &str = "private, no-cache";

/// `POST /api/blobs?document=…&name=…&id=…` (`FR-BLOB-004`, `FR-BLOB-006`,
/// `FR-BLOB-018`).
#[derive(Debug, Default, serde::Deserialize)]
pub(super) struct UploadQuery {
    document: Option<String>,
    name: Option<String>,
    /// The blob document's id, chosen by a client while it was offline.
    id: Option<String>,
}

/// What an upload's `id` names (`FR-BLOB-018`).
enum RequestedBlob {
    /// Nothing yet: the blob document is created under the id.
    New,
    /// A pending blob document the member created: the upload stores its
    /// bytes (`FR-BLOB-019`).
    Pending(DocumentSummary),
    /// A blob document the member uploaded before: the upload is a replay.
    Replayed(DocumentSummary),
}

/// Whether a blob document waits for its upload (`FR-BLOB-019`). One without
/// a `state` counts as stored (`FR-BLOB-007`).
fn is_pending(document: &DocumentSummary) -> bool {
    document.properties.get("state").and_then(Value::as_str) == Some(BLOB_PENDING)
}

/// Decides what a client-chosen blob document id names. A replay by the
/// member who uploaded it is answered with the stored document; an id that
/// names anyone else's document, or any other document, is refused without
/// saying more, as for offline document creation (DR-0022, DR-0045).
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

/// The `201`/`200` answer of an upload: the blob document's metadata.
fn upload_response(status: StatusCode, document: &DocumentSummary) -> Response {
    let property = |key: &str| document.properties.get(key).cloned().unwrap_or(Value::Null);
    let mut response = (
        status,
        Json(json!({
            "id": document.id,
            "name": property("name"),
            "media_type": property("media_type"),
            "size": property("size"),
            "sha256": property("sha256"),
        })),
    )
        .into_response();
    insert_header(
        &mut response,
        LOCATION,
        &format!("/api/blobs/{}", document.id),
    );
    response
}

pub(super) fn plain(status: StatusCode, message: impl Into<String>) -> Response {
    (status, message.into()).into_response()
}

fn not_found() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

fn too_large() -> Response {
    plain(
        StatusCode::PAYLOAD_TOO_LARGE,
        format!("A file can be at most {MAX_BLOB_BYTES} bytes"),
    )
}

pub(super) fn internal_error() -> Response {
    StatusCode::INTERNAL_SERVER_ERROR.into_response()
}

pub(super) fn service_error(error: ServiceError) -> Response {
    let status = match &error {
        ServiceError::BadRequest(_) => StatusCode::BAD_REQUEST,
        ServiceError::Forbidden => StatusCode::FORBIDDEN,
        ServiceError::NotFound => StatusCode::NOT_FOUND,
        ServiceError::Backend => StatusCode::INTERNAL_SERVER_ERROR,
    };
    plain(status, error.message())
}

/// The trimmed blob name, `None` when there is none (`FR-BLOB-006`).
pub(super) fn blob_name(name: Option<&str>) -> Result<Option<String>, &'static str> {
    let Some(name) = name.map(str::trim).filter(|name| !name.is_empty()) else {
        return Ok(None);
    };
    if name.chars().count() > MAX_NAME_CHARS {
        return Err("A file name can be at most 255 characters long");
    }
    if name.chars().any(char::is_control) {
        return Err("A file name cannot contain control characters");
    }
    Ok(Some(name.to_string()))
}

/// RFC 9110 `tchar`: the characters of an HTTP token.
fn is_token_char(character: char) -> bool {
    character.is_ascii_alphanumeric() || "!#$%&'*+-.^_`|~".contains(character)
}

fn is_token(value: &str) -> bool {
    !value.is_empty() && value.len() <= MAX_MEDIA_TYPE_PART && value.chars().all(is_token_char)
}

/// The `type/subtype` of a media type, lowercased and without parameters;
/// `None` when it is not a pair of HTTP tokens (`FR-BLOB-002`).
pub(super) fn media_type_essence(value: &str) -> Option<String> {
    let essence = value.split(';').next().unwrap_or_default().trim();
    let (kind, subtype) = essence.split_once('/')?;
    (is_token(kind) && is_token(subtype)).then(|| essence.to_ascii_lowercase())
}

/// The media type an upload's `Content-Type` declares, when it is usable.
fn declared_media_type(headers: &HeaderMap) -> Option<String> {
    headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(media_type_essence)
}

/// The body size a request declares, if it declares a readable one.
fn declared_length(headers: &HeaderMap) -> Option<u64> {
    headers
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse().ok())
}

/// Characters RFC 8187 `attr-char` allows unencoded in `filename*`.
fn is_attr_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&byte)
}

/// `filename*` value: UTF-8, percent-encoded (RFC 8187, RFC 6266).
fn encode_ext_value(name: &str) -> String {
    let mut encoded = String::from("UTF-8''");
    for byte in name.bytes() {
        if is_attr_char(byte) {
            encoded.push(char::from(byte));
        } else {
            // Writing to a `String` cannot fail.
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

/// `filename` value for clients without `filename*`: printable ASCII only,
/// and nothing a quoted string or a percent decoder would read differently.
fn ascii_file_name(name: &str) -> String {
    name.chars()
        .map(|character| {
            if character.is_ascii() && !character.is_ascii_control() && !"\"\\%".contains(character)
            {
                character
            } else {
                '_'
            }
        })
        .collect()
}

/// How a browser handles a downloaded blob (`FR-BLOB-012`).
fn content_disposition(media_type: &str, name: Option<&str>) -> String {
    if INLINE_MEDIA_TYPES.contains(&media_type) {
        return "inline".to_string();
    }
    match name {
        Some(name) => format!(
            "attachment; filename=\"{}\"; filename*={}",
            ascii_file_name(name),
            encode_ext_value(name)
        ),
        None => "attachment".to_string(),
    }
}

/// The bytes under a key never change, so the key is their entity tag
/// (`FR-BLOB-013`).
fn entity_tag(key: &BlobKey) -> String {
    format!("\"{key}\"")
}

/// Whether `If-None-Match` names `tag` (RFC 9110 weak comparison).
fn matches_if_none_match(headers: &HeaderMap, tag: &str) -> bool {
    headers
        .get_all(IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .any(|candidate| {
            candidate == "*" || candidate.strip_prefix("W/").unwrap_or(candidate) == tag
        })
}

/// Whether the browser says the request comes from a page of another origin.
/// The upload takes any body, so a form on a sibling site (which still sends
/// the `SameSite=Lax` cookie) could otherwise upload in a member's name
/// (`FR-BLOB-017`). Clients that send no `Sec-Fetch-Site` are not browsers.
pub(super) fn from_another_origin(headers: &HeaderMap) -> bool {
    headers
        .get("sec-fetch-site")
        .is_some_and(|site| site != "same-origin" && site != "none")
}

/// What every answer about a blob carries: never sniffed, and only the app
/// itself embeds it, not a page of a sibling site that the member's cookie
/// would also reach (`FR-BLOB-012`).
fn protect_blob_response(response: &mut Response) {
    insert_header(response, X_CONTENT_TYPE_OPTIONS, "nosniff");
    insert_header(
        response,
        HeaderName::from_static("cross-origin-resource-policy"),
        "same-origin",
    );
}

fn insert_header(response: &mut Response, name: HeaderName, value: &str) {
    match HeaderValue::from_str(value) {
        Ok(value) => {
            response.headers_mut().insert(name, value);
        }
        Err(error) => tracing::error!(
            error = &error as &dyn std::error::Error,
            header = %name,
            "Failed to set a blob response header"
        ),
    }
}

/// Whether the principal may make `document` refer to a blob: they must be
/// able to write it (`FR-BLOB-004`, `FR-BLOB-015`, `FR-UNFURL-003`).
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

/// Why a blob document was not stored.
enum BlobCreateError {
    /// The id names a document already (`FR-BLOB-018`).
    IdTaken,
    Service(ServiceError),
}

impl From<ServiceError> for BlobCreateError {
    fn from(error: ServiceError) -> Self {
        Self::Service(error)
    }
}

/// Stores a blob document with its owner relation as one unit, so a failure
/// leaves neither (`FR-BLOB-008`). Access was checked by the caller; the
/// reserved content type is allowed here alone (`FR-BLOB-021`).
async fn create_blob_document(
    state: &AppState,
    principal: &AccessPrincipal,
    id: DocumentId,
    properties: Value,
) -> Result<DocumentSummary, BlobCreateError> {
    // Every document records an owner, so creation requires a real user.
    let Some(actor_id) = principal.subject_id.user_id() else {
        return Err(ServiceError::Forbidden.into());
    };
    let entry = DocumentBatchEntry {
        id,
        source: None,
        properties,
        update: None,
        relations: vec![(principal.subject_id.clone(), "owner".to_string())],
    };
    let document = state
        .dependencies
        .document_batch_writer
        .apply_document_batch(actor_id, std::slice::from_ref(&entry))
        .await
        .map_err(|error| match error {
            DocumentBatchError::IdTaken(_) => BlobCreateError::IdTaken,
            DocumentBatchError::Storage(error) => service_backend(error).into(),
            error => {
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
    // The document is stored; a failed notification must not report the
    // upload as failed.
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

/// What a blob document records about stored bytes (`FR-BLOB-007`).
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

/// The properties of a new blob document for stored bytes, with `document`
/// as its first referrer (`FR-BLOB-004`, `FR-BLOB-007`).
fn new_blob_properties(stored: &Value, document: DocumentId) -> Value {
    let mut properties = stored.clone();
    if let Some(properties) = properties.as_object_mut() {
        properties.insert("content_type".to_string(), json!(BLOB_CONTENT_TYPE));
        properties.insert("referrers".to_string(), json!([document]));
    }
    properties
}

/// A blob document [`create_blob`] made.
pub(super) struct CreatedBlob {
    pub(super) id: DocumentId,
    pub(super) size: u64,
}

/// Why [`create_blob`] left nothing a client can read.
pub(super) enum CreateBlobError {
    /// The bytes were not stored (`FR-BLOB-003`, `FR-BLOB-008`).
    Store(BlobStoreError),
    /// Access changed while the bytes were stored, or the document could not
    /// be created (`FR-BLOB-004`, `FR-BLOB-008`).
    Service(ServiceError),
}

/// Stores `body` and creates a new blob document for it under a new id, as
/// an upload for `document` without an `id` does: the principal owns it and
/// `document` is its first referrer (`FR-BLOB-004`, `FR-BLOB-007`,
/// `FR-UNFURL-031`). The caller decided access before reading the body; it is
/// decided again once the bytes are stored, before a document makes them
/// reachable.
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
    // Bytes no document names are left to the maintenance job: other uploads
    // of the same bytes may be using them (`FR-BLOB-030`).
    require_writable(state, principal, document)
        .await
        .map_err(CreateBlobError::Service)?;
    let properties =
        new_blob_properties(&stored_properties(media_type, size, &key, name), document);
    match create_blob_document(state, principal, DocumentId::default(), properties).await {
        Ok(created) => Ok(CreatedBlob {
            id: created.id,
            size,
        }),
        // A new id names nothing yet.
        Err(BlobCreateError::IdTaken) => Err(CreateBlobError::Service(ServiceError::Backend)),
        Err(BlobCreateError::Service(error)) => Err(CreateBlobError::Service(error)),
    }
}

/// `POST /api/blobs?document=…&name=…` with the file as the raw request
/// body (`FR-BLOB-001`–`FR-BLOB-008`).
#[tracing::instrument(name = "http.upload_blob", skip_all)]
pub(super) async fn upload_blob(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    query: Result<Query<UploadQuery>, QueryRejection>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if from_another_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let principal = AccessPrincipal::from_user(&user);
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
    // FR-BLOB-018: a client that was offline names the id it already gave
    // the image block. A replay is answered before any byte is read.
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
                // The bytes go to the readers of the documents the blob was
                // made for: the upload names one of them, and must still be
                // able to write it (FR-BLOB-018).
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
    // Decided before a byte is read (`FR-BLOB-004`).
    if let Err(error) = require_writable(&state, &principal, document).await {
        return service_error(error);
    }
    // A pending blob document may know the media type an upload without a
    // usable `Content-Type` does not say (`FR-BLOB-002`, `FR-BLOB-019`).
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

    // Access can change while a large body arrives: decide again on what
    // holds now, before a document makes the bytes reachable. Bytes no
    // document names are left to the maintenance job: other uploads of the
    // same bytes may be using them (`FR-BLOB-030`).
    if let Err(error) = require_writable(&state, &principal, document).await {
        return service_error(error);
    }
    let stored = stored_properties(&media_type, size, &key, name.as_deref());
    if let Some(pending) = pending {
        return fill_pending(&state, &principal, &pending, &stored).await;
    }
    let properties = new_blob_properties(&stored, document);
    let id = requested.unwrap_or_default();
    match create_blob_document(&state, &principal, id, properties).await {
        Ok(created) => upload_response(StatusCode::CREATED, &created),
        // The same upload replayed concurrently: the other request stored
        // it first (FR-BLOB-018).
        Err(BlobCreateError::IdTaken) => match requested_blob(&state, &principal, id).await {
            Ok(RequestedBlob::Replayed(existing)) => upload_response(StatusCode::OK, &existing),
            // The member made it pending meanwhile: the bytes are its own.
            Ok(RequestedBlob::Pending(pending)) => {
                fill_pending(&state, &principal, &pending, &stored).await
            }
            Ok(RequestedBlob::New) => internal_error(),
            Err(error) => service_error(error),
        },
        Err(BlobCreateError::Service(error)) => service_error(error),
    }
}

/// Stores an upload's bytes into the member's pending blob document
/// (`FR-BLOB-018`). Of two uploads into it at once, the second finds it
/// stored and is answered as a replay.
async fn fill_pending(
    state: &AppState,
    principal: &AccessPrincipal,
    pending: &DocumentSummary,
    stored: &Value,
) -> Response {
    let documents = &state.dependencies.document_repository;
    match documents.fill_pending_blob(pending.id, stored).await {
        Ok(true) => match documents.get_document_summary(pending.id).await {
            Ok(Some(filled)) => {
                tracing::info!(
                    target: "audit",
                    event = "blob.uploaded",
                    actor_id = %principal.subject_id,
                    document_id = %filled.id,
                    "Uploaded a pending blob"
                );
                // Open subscriptions see the stored state.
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

/// The blob document `id` names, when the principal can read it; `None`
/// when it should look missing (`FR-BLOB-011`).
async fn readable_blob(
    state: &AppState,
    principal: &AccessPrincipal,
    id: &str,
) -> Result<Option<DocumentSummary>, Box<Response>> {
    let Ok(id) = DocumentId::parse(id) else {
        return Ok(None);
    };
    let document = match state
        .dependencies
        .document_repository
        .get_document_summary(id)
        .await
    {
        Ok(Some(document)) => document,
        Ok(None) => return Ok(None),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to load a blob document"
            );
            return Err(Box::new(internal_error()));
        }
    };
    if document
        .properties
        .get("content_type")
        .and_then(Value::as_str)
        != Some(BLOB_CONTENT_TYPE)
    {
        return Ok(None);
    }
    match document_access(state, principal, &document).await {
        Ok(access) if access.can_read() => Ok(Some(document)),
        Ok(_) => Ok(None),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to check access to a blob document"
            );
            Err(Box::new(internal_error()))
        }
    }
}

/// `GET /api/blobs/{id}`: the bytes of a blob document the principal can
/// read (`FR-BLOB-010`–`FR-BLOB-014`). Anything else looks missing.
#[tracing::instrument(name = "http.download_blob", skip_all)]
pub(super) async fn download_blob(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let principal = AccessPrincipal::from_extension(user.as_ref());
    let document = match readable_blob(&state, &principal, &id).await {
        Ok(Some(document)) => document,
        Ok(None) => return not_found(),
        Err(response) => return *response,
    };
    // FR-BLOB-024: the bytes are on their way; the reader tries again.
    if is_pending(&document) {
        let mut response = plain(StatusCode::CONFLICT, "The file is still being uploaded");
        insert_header(&mut response, RETRY_AFTER, "5");
        insert_header(&mut response, CACHE_CONTROL, "no-store");
        protect_blob_response(&mut response);
        return response;
    }
    let property = |key: &str| document.properties.get(key).and_then(Value::as_str);
    // Only the upload writes `path`, but it is parsed before the store sees
    // it all the same (DR-0042).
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

/// `PUT /api/blobs/{id}/references/{document}`: makes `document` refer to
/// the blob, so its readers read the blob too (`FR-BLOB-015`). Whoever reads
/// the blob and writes the document may; asking again changes nothing.
#[tracing::instrument(name = "http.reference_blob", skip_all)]
pub(super) async fn reference_blob(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path((id, document)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if from_another_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let principal = AccessPrincipal::from_user(&user);
    let blob = match readable_blob(&state, &principal, &id).await {
        Ok(Some(blob)) => blob,
        Ok(None) => return not_found(),
        Err(response) => return *response,
    };
    let Ok(document) = DocumentId::parse(&document) else {
        return plain(StatusCode::BAD_REQUEST, "Invalid document");
    };
    if let Err(error) = require_writable(&state, &principal, document).await {
        return service_error(error);
    }
    if blob_referrers(&blob.properties).contains(&document) {
        return StatusCode::NO_CONTENT.into_response();
    }
    let added = match state
        .dependencies
        .document_repository
        .add_blob_referrer(blob.id, document, MAX_BLOB_REFERRERS)
        .await
    {
        Ok(added) => added,
        Err(error) => return service_error(service_backend(error)),
    };
    if !added {
        // Someone else's request changed the blob since it was read.
        return match state
            .dependencies
            .document_repository
            .get_document_summary(blob.id)
            .await
        {
            Ok(Some(blob)) if blob_referrers(&blob.properties).contains(&document) => {
                StatusCode::NO_CONTENT.into_response()
            }
            Ok(Some(_)) => plain(
                StatusCode::CONFLICT,
                format!("A file can be used by at most {MAX_BLOB_REFERRERS} documents"),
            ),
            Ok(None) => not_found(),
            Err(error) => service_error(service_backend(error)),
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
    // Open subscriptions to the blob document re-evaluate who reads it.
    publish_document_access_change(&state, blob.id);
    StatusCode::NO_CONTENT.into_response()
}

/// Why blob maintenance stopped.
#[derive(Debug, thiserror::Error)]
pub enum BlobMaintenanceError {
    #[error("Failed to maintain blob documents")]
    Repository(#[from] RepositoryError),
    #[error("Failed to sweep the blob store")]
    Store(#[from] BlobStoreError),
}

/// What one run of [`maintain_blobs`] deleted.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BlobMaintenance {
    /// Blob documents none of whose referrers exists any more.
    pub documents: u64,
    /// Stored bytes no blob document names, and abandoned partial uploads.
    pub files: u64,
}

/// The hourly maintenance of blobs, as of `now`: deletes the blob documents
/// none of whose referrers exists any more (`FR-BLOB-031`), then the stored
/// bytes no remaining blob document names (`FR-BLOB-030`). Both only once
/// they are older than [`BLOB_GRACE_PERIOD`].
#[tracing::instrument(name = "maintenance.blobs", skip_all)]
pub async fn maintain_blobs(
    documents: &dyn DocumentRepository,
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
    // Read before the store is listed: bytes are stored before their
    // document, so anything stored after this read is younger than the
    // cutoff and stays.
    let keep = documents
        .blob_paths()
        .await?
        .iter()
        .filter_map(|path| BlobKey::parse(path))
        .collect::<HashSet<_>>();
    let files = blobs.sweep(cutoff, &keep).await?;
    Ok(BlobMaintenance {
        documents: purged,
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // FR-BLOB-002
    #[test]
    fn media_types_are_token_pairs_without_parameters() {
        assert_eq!(
            media_type_essence("Image/PNG; charset=binary").as_deref(),
            Some("image/png")
        );
        assert_eq!(
            media_type_essence("application/vnd.example+json").as_deref(),
            Some("application/vnd.example+json")
        );
        for invalid in [
            "",
            "image",
            "image/",
            "/png",
            "image/png/x",
            "ima ge/png",
            "image/p\"ng",
            "text/(html)",
        ] {
            assert_eq!(media_type_essence(invalid), None, "{invalid:?}");
        }
        let long = format!("image/{}", "a".repeat(MAX_MEDIA_TYPE_PART + 1));
        assert_eq!(media_type_essence(&long), None);
    }

    // FR-BLOB-006
    #[test]
    fn names_are_trimmed_bounded_and_free_of_control_characters() {
        assert_eq!(blob_name(None), Ok(None));
        assert_eq!(blob_name(Some("   ")), Ok(None));
        assert_eq!(
            blob_name(Some("  Café menu.pdf ")),
            Ok(Some("Café menu.pdf".to_string()))
        );
        assert_eq!(
            blob_name(Some(&"é".repeat(MAX_NAME_CHARS))),
            Ok(Some("é".repeat(MAX_NAME_CHARS)))
        );
        assert!(blob_name(Some(&"a".repeat(MAX_NAME_CHARS + 1))).is_err());
        assert!(blob_name(Some("tab\there")).is_err());
        assert!(blob_name(Some("bell\u{7}")).is_err());
        assert!(blob_name(Some("c1\u{85}control")).is_err());
    }

    // FR-BLOB-012
    #[test]
    fn dispositions_are_inline_only_for_raster_images() {
        assert_eq!(content_disposition("image/png", Some("a.png")), "inline");
        assert_eq!(content_disposition("image/avif", None), "inline");
        assert_eq!(content_disposition("image/svg+xml", None), "attachment");
        assert_eq!(
            content_disposition("text/html", Some("Rés \"q\" 100%.html")),
            "attachment; filename=\"R_s _q_ 100_.html\"; \
             filename*=UTF-8''R%C3%A9s%20%22q%22%20100%25.html"
        );
    }

    // FR-BLOB-013
    #[test]
    fn if_none_match_uses_weak_comparison() {
        let key = BlobKey::parse(&"ab".repeat(32)).unwrap();
        let tag = entity_tag(&key);
        let with = |value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(IF_NONE_MATCH, HeaderValue::from_str(value).unwrap());
            matches_if_none_match(&headers, &tag)
        };
        assert!(with(&tag));
        assert!(with(&format!("W/{tag}")));
        assert!(with(&format!("\"other\", {tag}")));
        assert!(with("*"));
        assert!(!with("\"other\""));
        assert!(!with(key.as_str()));
        assert!(!matches_if_none_match(&HeaderMap::new(), &tag));
    }
}
