//! Blob storage (`FR-BLOB`, DR-0042) through the full HTTP stack, against the
//! in-memory repositories and a temporary filesystem store.

use super::access::AccessPrincipal;
use super::blobs::{BLOB_GRACE_PERIOD, BlobMaintenance, MAX_BLOB_BYTES, maintain_blobs};
use super::error::ServiceError;
use super::router::{AppState, Dependencies, app_with_state};
use super::session::hash_session_token;
use crate::{
    adapters::{
        filesystem_blobs::FilesystemBlobStore,
        memory::{
            InMemoryAccessRepository, InMemoryDocumentBatchWriter, InMemoryDocumentRepository,
            InMemoryInvitationRepository, InMemoryOnboardingRepository, InMemorySessionRepository,
            InMemoryUserRepository,
        },
    },
    ports::{
        blob_store::BlobStore,
        repository::{AccessRepository, DocumentId, DocumentSummary, SubjectId, User, UserId},
    },
    services::{
        documents::{
            DocumentBatchOperation, apply_document_batch_service, clone_document_service,
            create_document_service, delete_document_service, update_document_properties_service,
        },
        seed::{PROJECTS_FOLDER, RESOURCES_FOLDER},
    },
};
use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    http::{
        Request, StatusCode,
        header::{
            CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_SECURITY_POLICY,
            CONTENT_TYPE, COOKIE, ETAG, IF_NONE_MATCH, LOCATION, X_CONTENT_TYPE_OPTIONS,
        },
    },
    response::Response,
};
use futures_util::stream;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io,
    sync::Arc,
    time::{Duration, SystemTime},
};
use tokio::{net::TcpListener, time::timeout};
use tokio_tungstenite::tungstenite::Message as ClientMessage;
use uuid::Uuid;

/// A workspace with a temporary blob store, driven through the router.
struct Workspace {
    state: Arc<AppState>,
    app: Router,
    access: Arc<InMemoryAccessRepository>,
    store: Arc<FilesystemBlobStore>,
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(self.store.root());
    }
}

/// A signed-in account.
struct Member {
    id: UserId,
    token: String,
}

impl Member {
    fn principal(&self, groups: &[&str]) -> AccessPrincipal {
        AccessPrincipal::authenticated(
            SubjectId::user(self.id),
            groups.iter().map(|group| (*group).to_string()).collect(),
        )
    }
}

fn sha256(bytes: &[u8]) -> String {
    crate::auth::sha256_hex(bytes)
}

async fn body_bytes(response: Response) -> Bytes {
    to_bytes(response.into_body(), usize::MAX).await.unwrap()
}

async fn json_body(response: Response) -> Value {
    serde_json::from_slice(&body_bytes(response).await).unwrap()
}

fn header<'a>(response: &'a Response, name: &axum::http::HeaderName) -> Option<&'a str> {
    response
        .headers()
        .get(name)
        .map(|value| value.to_str().unwrap())
}

impl Workspace {
    fn new() -> Self {
        let users = Arc::new(InMemoryUserRepository::new());
        let documents = Arc::new(InMemoryDocumentRepository::default());
        let access = Arc::new(InMemoryAccessRepository::sharing(&users));
        let store = Arc::new(FilesystemBlobStore::new(
            std::env::temp_dir().join(format!("planrs-blobs-tests-{}", Uuid::now_v7())),
        ));
        let state = Arc::new(AppState::new(Dependencies {
            user_repository: users.clone(),
            document_repository: documents.clone(),
            session_repository: Arc::new(InMemorySessionRepository::with_users(users.clone())),
            access_repository: access.clone(),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::with_users(users)),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(
                documents,
                access.clone(),
            )),
            oidc: None,
            blob_store: store.clone(),
            link_previews: None,
            plugins: None,
            themes: None,
            pool_demand: None,
        }));
        Self {
            app: app_with_state(state.clone()),
            state,
            access,
            store,
        }
    }

    async fn member(&self, username: &str, group: &str) -> Member {
        let user = User::new(username.to_string(), "x".to_string()).with_groups([group]);
        self.state
            .dependencies
            .user_repository
            .create_user(&user)
            .await
            .unwrap();
        let token = format!("{username}-{}", Uuid::now_v7());
        self.state
            .dependencies
            .session_repository
            .create_session(&hash_session_token(&token), user.id, &user.password_hash)
            .await
            .unwrap();
        if group == "admin" {
            crate::services::seed::grant_admin_access(self.access.as_ref())
                .await
                .unwrap();
        }
        Member { id: user.id, token }
    }

    async fn document(&self, properties: Value) -> DocumentId {
        self.state
            .dependencies
            .document_repository
            .create_document(&properties)
            .await
            .unwrap()
            .id
    }

    /// A page in `folder` that `owner` writes.
    async fn page(&self, folder: &str, owner: &Member) -> DocumentId {
        let id = self
            .document(json!({ "content_type": "page", "folder": folder }))
            .await;
        self.grant(
            &SubjectId::user(owner.id),
            "document",
            &id.to_string(),
            "owner",
        )
        .await;
        id
    }

    async fn grant(&self, subject: &SubjectId, object_type: &str, object_id: &str, relation: &str) {
        self.access
            .set_relation(subject, object_type, object_id, relation)
            .await
            .unwrap();
    }

    async fn summary(&self, id: DocumentId) -> Option<DocumentSummary> {
        self.state
            .dependencies
            .document_repository
            .get_document_summary(id)
            .await
            .unwrap()
    }

    async fn blob_documents(&self) -> Vec<DocumentSummary> {
        self.state
            .dependencies
            .document_repository
            .list_documents(
                None,
                1000,
                &BTreeMap::from([("content_type".to_string(), "blob".to_string())]),
                false,
            )
            .await
            .unwrap()
    }

    /// The files in the blob store directory.
    fn files(&self) -> Vec<String> {
        let Ok(entries) = std::fs::read_dir(self.store.root()) else {
            return Vec::new();
        };
        let mut names = entries
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect::<Vec<_>>();
        names.sort();
        names
    }

    async fn send(&self, request: Request<Body>) -> Response {
        tower::ServiceExt::oneshot(self.app.clone(), request)
            .await
            .unwrap()
    }

    async fn upload_with(
        &self,
        member: Option<&Member>,
        query: &str,
        content_type: Option<&str>,
        body: Body,
    ) -> Response {
        let mut request = Request::builder()
            .method("POST")
            .uri(format!("/api/blobs{query}"));
        if let Some(member) = member {
            request = request.header(COOKIE, format!("session={}", member.token));
        }
        if let Some(content_type) = content_type {
            request = request.header(CONTENT_TYPE, content_type);
        }
        self.send(request.body(body).unwrap()).await
    }

    /// Uploads `bytes` for `document`; `name` is sent percent-encoded.
    async fn upload(
        &self,
        member: &Member,
        document: DocumentId,
        name: Option<&str>,
        content_type: Option<&str>,
        bytes: &'static [u8],
    ) -> Response {
        let name = name.map_or_else(String::new, |name| {
            format!("&name={}", percent_encode(name))
        });
        self.upload_with(
            Some(member),
            &format!("?document={document}{name}"),
            content_type,
            Body::from(bytes),
        )
        .await
    }

    /// Uploads `bytes` and returns the new blob document's id.
    async fn uploaded(
        &self,
        member: &Member,
        document: DocumentId,
        bytes: &'static [u8],
    ) -> String {
        let response = self
            .upload(member, document, None, Some("image/png"), bytes)
            .await;
        assert_eq!(response.status(), StatusCode::CREATED);
        json_body(response).await["id"]
            .as_str()
            .unwrap()
            .to_string()
    }

    async fn download(&self, member: Option<&Member>, id: &str) -> Response {
        self.download_with(member, id, None).await
    }

    async fn query_uploaded_blobs(&self, member: Option<&Member>, variables: Value) -> Value {
        let mut request = Request::builder()
            .method("POST")
            .uri("/api/graphql")
            .header(CONTENT_TYPE, "application/json");
        if let Some(member) = member {
            request = request.header(COOKIE, format!("session={}", member.token));
        }
        let body = json!({
            "operationName": "UploadedBlobs",
            "query": "query UploadedBlobs($q: String, $kind: String, $before: String, $limit: Int) { uploadedBlobs(q: $q, kind: $kind, before: $before, limit: $limit) { items { id name mediaType size sha256 createdAt } nextCursor } }",
            "variables": variables,
        });
        let response = self
            .send(request.body(Body::from(body.to_string())).unwrap())
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        json_body(response).await
    }

    async fn download_with(
        &self,
        member: Option<&Member>,
        id: &str,
        if_none_match: Option<&str>,
    ) -> Response {
        let mut request = Request::builder().uri(format!("/api/blobs/{id}"));
        if let Some(member) = member {
            request = request.header(COOKIE, format!("session={}", member.token));
        }
        if let Some(tag) = if_none_match {
            request = request.header(IF_NONE_MATCH, tag);
        }
        self.send(request.body(Body::empty()).unwrap()).await
    }

    async fn reference(&self, member: Option<&Member>, blob: &str, document: &str) -> StatusCode {
        let payload = json!({
            "query": "mutation($blobId: String!, $documentId: String!) { addBlobReference(blobId: $blobId, documentId: $documentId) }",
            "variables": { "blobId": blob, "documentId": document },
        });
        let mut request = Request::builder()
            .method("POST")
            .uri("/api/graphql")
            .header(CONTENT_TYPE, "application/json");
        if let Some(member) = member {
            request = request.header(COOKIE, format!("session={}", member.token));
        }
        let response = self
            .send(request.body(Body::from(payload.to_string())).unwrap())
            .await;
        if response.status() != StatusCode::OK {
            return response.status();
        }
        let body: Value = serde_json::from_slice(&body_bytes(response).await).unwrap();
        if body["data"]["addBlobReference"] == json!(true)
            && body["errors"].as_array().is_none_or(Vec::is_empty)
        {
            return StatusCode::NO_CONTENT;
        }
        let err = &body["errors"][0];
        match err["extensions"]["code"].as_str() {
            Some("BAD_REQUEST") => StatusCode::BAD_REQUEST,
            Some("FORBIDDEN") => {
                if err["message"].as_str() == Some("Unauthorized") {
                    StatusCode::UNAUTHORIZED
                } else {
                    StatusCode::FORBIDDEN
                }
            }
            Some("NOT_FOUND") => StatusCode::NOT_FOUND,
            Some("CONFLICT") => StatusCode::CONFLICT,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    async fn maintain(&self, now: SystemTime) -> BlobMaintenance {
        maintain_blobs(
            self.state.dependencies.document_repository.as_ref(),
            self.store.as_ref(),
            now,
        )
        .await
        .unwrap()
    }
}

/// Query-string encoding for a test name: everything but unreserved ASCII.
fn percent_encode(value: &str) -> String {
    value
        .bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
                char::from(byte).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

const PNG: &[u8] = b"\x89PNG\r\n\x1a\nnot really a picture";

// FR-BLOB-001, FR-BLOB-002, FR-BLOB-007, FR-BLOB-010, FR-BLOB-012,
// FR-BLOB-013, NFR-BLOB-002
#[tokio::test]
async fn an_uploaded_file_is_stored_by_digest_and_served_with_its_headers() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;

    let response = workspace
        .upload(
            &alice,
            page,
            Some("  Holiday.png "),
            Some("Image/PNG; charset=binary"),
            PNG,
        )
        .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let location = header(&response, &LOCATION).unwrap().to_string();
    let created = json_body(response).await;
    let id = created["id"].as_str().unwrap();
    let digest = sha256(PNG);
    assert_eq!(location, format!("/api/blobs/{id}"));
    assert_eq!(
        created,
        json!({
            "id": id,
            "name": "Holiday.png",
            "media_type": "image/png",
            "size": PNG.len(),
            "sha256": digest,
        })
    );

    // The bytes are one file named by their digest; the metadata is a
    // document of its own, owned by the uploader, read through the page.
    assert_eq!(workspace.files(), vec![digest.clone()]);
    let blob_id = DocumentId::parse(id).unwrap();
    assert_ne!(blob_id.to_string(), digest);
    let blob = workspace.summary(blob_id).await.unwrap();
    assert_eq!(
        blob.properties,
        json!({
            "content_type": "blob",
            "state": "stored",
            "name": "Holiday.png",
            "media_type": "image/png",
            "size": PNG.len(),
            "sha256": digest,
            "path": digest,
            "referrers": [page],
        })
    );
    assert_eq!(
        workspace
            .access
            .get_relation(&SubjectId::user(alice.id), "document", id)
            .await
            .unwrap()
            .as_deref(),
        Some("owner")
    );

    let response = workspace.download(Some(&alice), id).await;
    assert_eq!(response.status(), StatusCode::OK);
    let tag = format!("\"{digest}\"");
    let length = PNG.len().to_string();
    let resource_policy = axum::http::HeaderName::from_static("cross-origin-resource-policy");
    for (name, value) in [
        (&CONTENT_TYPE, "image/png"),
        (&CONTENT_LENGTH, length.as_str()),
        (&ETAG, tag.as_str()),
        (&CACHE_CONTROL, "private, no-cache"),
        (&X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (&CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox"),
        (&resource_policy, "same-origin"),
        (&CONTENT_DISPOSITION, "inline"),
    ] {
        assert_eq!(header(&response, name), Some(value), "{name}");
    }
    assert_eq!(body_bytes(response).await, PNG);

    // An unchanged blob costs a 304 without the bytes (FR-BLOB-013).
    let response = workspace
        .download_with(Some(&alice), id, Some(&format!("W/\"x\", {tag}")))
        .await;
    assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(header(&response, &ETAG), Some(tag.as_str()));
    assert_eq!(header(&response, &CACHE_CONTROL), Some("private, no-cache"));
    assert!(body_bytes(response).await.is_empty());
    let response = workspace
        .download_with(Some(&alice), id, Some("\"other\""))
        .await;
    assert_eq!(response.status(), StatusCode::OK);
}

// FR-BLOB-002, FR-BLOB-006, FR-BLOB-012
#[tokio::test]
async fn files_without_a_usable_type_are_octet_streams_and_downloads() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;

    for content_type in [None, Some("not a media type"), Some("text/")] {
        let response = workspace
            .upload(&alice, page, Some("   "), content_type, b"bytes")
            .await;
        assert_eq!(response.status(), StatusCode::CREATED, "{content_type:?}");
        let created = json_body(response).await;
        assert_eq!(created["media_type"], json!("application/octet-stream"));
        // A blank name is no name.
        assert_eq!(created["name"], Value::Null);
        let id = created["id"].as_str().unwrap();
        let blob = workspace
            .summary(DocumentId::parse(id).unwrap())
            .await
            .unwrap();
        assert!(blob.properties.get("name").is_none());

        let response = workspace.download(Some(&alice), id).await;
        assert_eq!(
            header(&response, &CONTENT_TYPE),
            Some("application/octet-stream")
        );
        assert_eq!(header(&response, &CONTENT_DISPOSITION), Some("attachment"));
    }
}

// FR-BLOB-012
#[tokio::test]
async fn markup_is_downloaded_as_a_named_attachment() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let response = workspace
        .upload(
            &alice,
            page,
            Some("Résumé \"final\".html"),
            Some("text/html"),
            b"<script>alert(1)</script>",
        )
        .await;
    let id = json_body(response).await["id"]
        .as_str()
        .unwrap()
        .to_string();

    let response = workspace.download(Some(&alice), &id).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(header(&response, &CONTENT_TYPE), Some("text/html"));
    assert_eq!(
        header(&response, &CONTENT_DISPOSITION),
        Some(
            "attachment; filename=\"R_sum_ _final_.html\"; \
             filename*=UTF-8''R%C3%A9sum%C3%A9%20%22final%22.html"
        )
    );
    assert_eq!(
        header(&response, &CONTENT_SECURITY_POLICY),
        Some("default-src 'none'; sandbox")
    );
    assert_eq!(header(&response, &X_CONTENT_TYPE_OPTIONS), Some("nosniff"));
}

// FR-BLOB-003, FR-BLOB-008
#[tokio::test]
async fn a_file_over_the_limit_is_refused_and_leaves_nothing() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;

    // Refused from the declared length alone, before the body is read.
    let request = Request::builder()
        .method("POST")
        .uri(format!("/api/blobs?document={page}"))
        .header(COOKIE, format!("session={}", alice.token))
        .header(CONTENT_LENGTH, (MAX_BLOB_BYTES + 1).to_string())
        .body(Body::from_stream(stream::pending::<io::Result<Bytes>>()))
        .unwrap();
    let response = timeout(Duration::from_secs(5), workspace.send(request))
        .await
        .expect("the declared length decides");
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // Refused once a body without a length grows past the limit.
    let chunk = Bytes::from(vec![0_u8; 1024 * 1024]);
    let chunks = usize::try_from(MAX_BLOB_BYTES / 1024 / 1024 + 1).unwrap();
    let body = Body::from_stream(stream::iter(
        std::iter::repeat_n(chunk, chunks).map(Ok::<_, io::Error>),
    ));
    let response = workspace
        .upload_with(
            Some(&alice),
            &format!("?document={page}"),
            Some("image/png"),
            body,
        )
        .await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // A body that breaks off is refused too.
    let body = Body::from_stream(stream::iter(vec![
        Ok(Bytes::from_static(b"partial")),
        Err(io::Error::other("connection reset")),
    ]));
    let response = workspace
        .upload_with(Some(&alice), &format!("?document={page}"), None, body)
        .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    assert!(workspace.files().is_empty(), "{:?}", workspace.files());
    assert!(workspace.blob_documents().await.is_empty());
}

// FR-BLOB-018
#[tokio::test]
async fn an_upload_under_a_client_chosen_id_replays_safely() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let bob = workspace.member("bob", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let bobs_page = workspace.page(PROJECTS_FOLDER, &bob).await;
    let id = DocumentId::new();
    let query = |id: &str| format!("?document={page}&name=Offline.png&id={id}");

    // Created under the id the image block already names.
    let response = workspace
        .upload_with(
            Some(&alice),
            &query(&id.to_string()),
            Some("image/png"),
            Body::from(PNG),
        )
        .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let created = json_body(response).await;
    assert_eq!(created["id"], json!(id));
    assert_eq!(created["name"], json!("Offline.png"));

    // A replay of the same upload changes nothing and says what is stored.
    let response = workspace
        .upload_with(
            Some(&alice),
            &query(&id.to_string()),
            Some("image/png"),
            Body::from(PNG),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json_body(response).await, created);
    assert_eq!(workspace.blob_documents().await.len(), 1);
    assert_eq!(workspace.files(), vec![sha256(PNG)]);

    // Someone else's blob, or a document that is not a blob, is refused.
    let response = workspace
        .upload_with(
            Some(&bob),
            &format!("?document={bobs_page}&id={id}"),
            Some("image/png"),
            Body::from(PNG),
        )
        .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response = workspace
        .upload_with(
            Some(&alice),
            &query(&page.to_string()),
            Some("image/png"),
            Body::from(PNG),
        )
        .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);

    // Only a version 7 UUID is an id.
    for invalid in ["123e4567-e89b-42d3-a456-426614174000", "not-an-id"] {
        let response = workspace
            .upload_with(
                Some(&alice),
                &query(invalid),
                Some("image/png"),
                Body::from(PNG),
            )
            .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{invalid}");
    }
    assert_eq!(workspace.blob_documents().await.len(), 1);
}

// FR-BLOB-018, FR-BLOB-019, FR-BLOB-024, FR-BLOB-032
#[tokio::test]
async fn a_pending_blob_document_waits_for_its_upload() {
    use crate::services::documents::create_document_with_id_service;
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let bob = workspace.member("bob", "member").await;
    let author = alice.principal(&["member"]);
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let bobs_page = workspace.page(RESOURCES_FOLDER, &bob).await;
    // Alice reads Bob's page but cannot write it.
    workspace
        .grant(
            &SubjectId::user(alice.id),
            "document",
            &bobs_page.to_string(),
            "viewer",
        )
        .await;
    // Bob reads Alice's page through its folder.
    workspace
        .grant(
            &SubjectId::user(bob.id),
            "folder",
            PROJECTS_FOLDER,
            "viewer",
        )
        .await;
    let create = |properties: Value, id: DocumentId| {
        let state = workspace.state.clone();
        let author = author.clone();
        async move { create_document_with_id_service(&state, &author, properties, Some(id)).await }
    };

    // Only the properties a client may give, and only writable referrers.
    let refused = |result: Result<DocumentSummary, ServiceError>| match result {
        Err(error) => error,
        Ok(document) => panic!("expected a refusal, made {}", document.id),
    };
    for (properties, expected) in [
        (
            json!({ "content_type": "blob", "referrers": [page], "path": sha256(PNG) }),
            "400",
        ),
        (
            json!({ "content_type": "blob", "referrers": [page], "state": "stored" }),
            "400",
        ),
        (json!({ "content_type": "blob", "referrers": [] }), "400"),
        (
            json!({ "content_type": "blob", "referrers": [page, page] }),
            "400",
        ),
        (
            json!({ "content_type": "blob", "referrers": [page], "name": "bell\u{7}" }),
            "400",
        ),
        (
            json!({ "content_type": "blob", "referrers": [page], "media_type": "not a type" }),
            "400",
        ),
        (
            json!({ "content_type": "blob", "referrers": [bobs_page] }),
            "403",
        ),
        (
            json!({ "content_type": "blob", "referrers": [DocumentId::new()] }),
            "404",
        ),
    ] {
        let error = refused(create(properties.clone(), DocumentId::new()).await);
        let status = match error {
            ServiceError::BadRequest(_) => "400",
            ServiceError::Forbidden => "403",
            ServiceError::NotFound => "404",
            ServiceError::Backend => "500",
        };
        assert_eq!(status, expected, "{properties}");
    }
    assert!(workspace.blob_documents().await.is_empty());

    // The server sets the state.
    let id = DocumentId::new();
    let pending = create(
        json!({
            "content_type": "blob",
            "referrers": [page],
            "name": " Offline.png ",
            "media_type": "Image/PNG",
        }),
        id,
    )
    .await
    .unwrap();
    assert_eq!(
        pending.properties,
        json!({
            "content_type": "blob",
            "state": "pending",
            "referrers": [page],
            "name": "Offline.png",
            "media_type": "image/png",
        })
    );
    assert_eq!(
        workspace
            .access
            .get_relation(&SubjectId::user(alice.id), "document", &id.to_string())
            .await
            .unwrap()
            .as_deref(),
        Some("owner")
    );

    // Readers learn that the bytes are on their way; others see nothing.
    for reader in [&alice, &bob] {
        let response = workspace.download(Some(reader), &id.to_string()).await;
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert_eq!(
            header(&response, &axum::http::header::RETRY_AFTER),
            Some("5")
        );
        // FR-BLOB-012
        assert_eq!(header(&response, &X_CONTENT_TYPE_OPTIONS), Some("nosniff"));
        assert_eq!(
            header(
                &response,
                &axum::http::HeaderName::from_static("cross-origin-resource-policy")
            ),
            Some("same-origin")
        );
    }
    assert_eq!(
        workspace.download(None, &id.to_string()).await.status(),
        StatusCode::NOT_FOUND
    );
    // Nobody else fills it.
    let response = workspace
        .upload_with(
            Some(&bob),
            &format!("?document={page}&id={id}"),
            Some("image/png"),
            Body::from(PNG),
        )
        .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);

    // The upload fills it; the media type and name it does not give stay.
    let response = workspace
        .upload_with(
            Some(&alice),
            &format!("?document={page}&id={id}"),
            None,
            Body::from(PNG),
        )
        .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let uploaded = json_body(response).await;
    assert_eq!(uploaded["id"], json!(id));
    assert_eq!(uploaded["name"], json!("Offline.png"));
    assert_eq!(uploaded["media_type"], json!("image/png"));
    assert_eq!(uploaded["sha256"], json!(sha256(PNG)));
    let stored = workspace.summary(id).await.unwrap();
    assert_eq!(stored.properties["state"], json!("stored"));
    assert_eq!(stored.properties["path"], json!(sha256(PNG)));
    let response = workspace.download(Some(&bob), &id.to_string()).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body_bytes(response).await, PNG);
    // A replay changes nothing.
    let response = workspace
        .upload_with(
            Some(&alice),
            &format!("?document={page}&id={id}"),
            None,
            Body::from(PNG),
        )
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json_body(response).await, uploaded);

    // A device that was offline sends the new page and its image together.
    workspace
        .grant(
            &SubjectId::user(alice.id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await;
    let new_page = DocumentId::new();
    let queued = DocumentId::new();
    let batch = apply_document_batch_service(
        &workspace.state,
        &author,
        vec![
            DocumentBatchOperation {
                id: new_page,
                source_id: None,
                properties: json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
                update: None,
            },
            DocumentBatchOperation {
                id: queued,
                source_id: None,
                properties: json!({ "content_type": "blob", "referrers": [new_page] }),
                update: None,
            },
        ],
    )
    .await
    .unwrap();
    assert_eq!(batch.len(), 2);
    assert_eq!(
        workspace.summary(queued).await.unwrap().properties["state"],
        json!("pending")
    );

    // A pending document whose upload never comes goes after 30 days.
    let soon = SystemTime::now() + Duration::from_hours(2);
    assert_eq!(workspace.maintain(soon).await.documents, 0);
    let later = SystemTime::now() + Duration::from_hours(31 * 24);
    assert_eq!(workspace.maintain(later).await.documents, 1);
    assert!(workspace.summary(queued).await.is_none());
    assert!(workspace.summary(id).await.is_some());
}

// FR-BLOB-019, FR-BLOB-020, FR-BLOB-021
#[tokio::test]
async fn a_document_batch_cannot_forge_or_misuse_a_pending_blob() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let author = alice.principal(&["member"]);
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    workspace
        .grant(
            &SubjectId::user(alice.id),
            "folder",
            PROJECTS_FOLDER,
            "editor",
        )
        .await;
    let batch = |operations: Vec<DocumentBatchOperation>| {
        let state = workspace.state.clone();
        let author = author.clone();
        async move { apply_document_batch_service(&state, &author, operations).await }
    };
    let blob = |id: DocumentId, referrers: Value| DocumentBatchOperation {
        id,
        source_id: None,
        properties: json!({ "content_type": "blob", "referrers": referrers }),
        update: None,
    };
    let refused = |result: Result<Vec<DocumentSummary>, ServiceError>| match result {
        Err(ServiceError::BadRequest(_)) => "400",
        Err(ServiceError::Forbidden) => "403",
        Err(ServiceError::NotFound) => "404",
        Err(ServiceError::Backend) => "500",
        Ok(_) => "created",
    };

    // Content would replace the server's properties, `state` and `path`
    // included.
    let mut forged = crate::crdt::CrdtDocument::new();
    forged.set_property("state", &json!("stored")).unwrap();
    forged.set_property("path", &json!(sha256(PNG))).unwrap();
    let with_content = DocumentBatchOperation {
        update: Some(forged.encode_state()),
        ..blob(DocumentId::new(), json!([page]))
    };
    assert_eq!(refused(batch(vec![with_content]).await), "400");

    // A blob made earlier in the batch is neither a parent, a referrer, nor
    // a source to copy.
    let earlier = DocumentId::new();
    let under = DocumentBatchOperation {
        id: DocumentId::new(),
        source_id: None,
        properties: json!({ "content_type": "page", "parent": earlier }),
        update: None,
    };
    assert_eq!(
        refused(batch(vec![blob(earlier, json!([page])), under]).await),
        "403"
    );
    assert_eq!(
        refused(
            batch(vec![
                blob(earlier, json!([page])),
                blob(DocumentId::new(), json!([earlier])),
            ])
            .await
        ),
        "403"
    );
    let copy = DocumentBatchOperation {
        id: DocumentId::new(),
        source_id: Some(earlier),
        properties: json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
        update: None,
    };
    assert_eq!(
        refused(batch(vec![blob(earlier, json!([page])), copy]).await),
        "400"
    );
    assert!(workspace.blob_documents().await.is_empty());

    // Referrers are stored in their canonical spelling.
    let canonical = DocumentId::new();
    let braced = format!("{{{page}}}");
    batch(vec![blob(canonical, json!([braced]))]).await.unwrap();
    assert_eq!(
        workspace.summary(canonical).await.unwrap().properties["referrers"],
        json!([page.to_string()])
    );

    // The upload that fills it names a document the blob was made for.
    let other = workspace.page(PROJECTS_FOLDER, &alice).await;
    let response = workspace
        .upload_with(
            Some(&alice),
            &format!("?document={other}&id={canonical}"),
            Some("image/png"),
            Body::from(PNG),
        )
        .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        workspace.summary(canonical).await.unwrap().properties["state"],
        json!("pending")
    );
}

// FR-BLOB-017
#[tokio::test]
async fn uploads_and_references_from_another_origin_are_refused() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let other = workspace.page(PROJECTS_FOLDER, &alice).await;
    let id = workspace.uploaded(&alice, page, PNG).await;
    let request = |method: &str, uri: String, site: &str| {
        Request::builder()
            .method(method)
            .uri(uri)
            .header(COOKIE, format!("session={}", alice.token))
            .header("sec-fetch-site", site)
            .body(Body::from(PNG))
            .unwrap()
    };
    let graphql_reference = |site: &str| {
        let payload = json!({
            "query": "mutation($blobId: String!, $documentId: String!) { addBlobReference(blobId: $blobId, documentId: $documentId) }",
            "variables": { "blobId": id, "documentId": other.to_string() },
        });
        Request::builder()
            .method("POST")
            .uri("/api/graphql")
            .header(COOKIE, format!("session={}", alice.token))
            .header(CONTENT_TYPE, "application/json")
            .header("sec-fetch-site", site)
            .body(Body::from(payload.to_string()))
            .unwrap()
    };
    for site in ["same-site", "cross-site"] {
        let upload = workspace
            .send(request("POST", format!("/api/blobs?document={page}"), site))
            .await;
        assert_eq!(upload.status(), StatusCode::FORBIDDEN, "{site}");
        let reference = workspace.send(graphql_reference(site)).await;
        assert_eq!(reference.status(), StatusCode::FORBIDDEN, "{site}");
    }
    assert_eq!(workspace.blob_documents().await.len(), 1);
    let stored = workspace
        .summary(DocumentId::parse(&id).unwrap())
        .await
        .unwrap();
    assert_eq!(stored.properties["referrers"], json!([page]));

    // The app's own requests go through.
    let upload = workspace
        .send(request(
            "POST",
            format!("/api/blobs?document={page}"),
            "same-origin",
        ))
        .await;
    assert_eq!(upload.status(), StatusCode::CREATED);
    let reference = workspace.send(graphql_reference("same-origin")).await;
    assert_eq!(reference.status(), StatusCode::OK);
    let body: Value = serde_json::from_slice(&body_bytes(reference).await).unwrap();
    assert_eq!(body["data"]["addBlobReference"], json!(true), "{body}");
}

// FR-BLOB-005
#[tokio::test]
async fn an_upload_without_a_session_is_refused() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let response = workspace
        .upload_with(
            None,
            &format!("?document={page}"),
            Some("image/png"),
            Body::from(PNG),
        )
        .await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(workspace.files().is_empty());
    assert!(workspace.blob_documents().await.is_empty());
}

// FR-BLOB-004
#[tokio::test]
async fn an_upload_needs_a_document_the_member_writes() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let bob = workspace.member("bob", "member").await;
    let own = workspace.page(PROJECTS_FOLDER, &alice).await;
    let shared = workspace.page(PROJECTS_FOLDER, &bob).await;
    workspace
        .grant(
            &SubjectId::user(alice.id),
            "document",
            &shared.to_string(),
            "viewer",
        )
        .await;
    let hidden = workspace.page(PROJECTS_FOLDER, &bob).await;

    for (query, status) in [
        (String::new(), StatusCode::BAD_REQUEST),
        ("?name=a.png".to_string(), StatusCode::BAD_REQUEST),
        ("?document=not-an-id".to_string(), StatusCode::BAD_REQUEST),
        (format!("?document={shared}"), StatusCode::FORBIDDEN),
        (format!("?document={hidden}"), StatusCode::NOT_FOUND),
        (
            format!("?document={}", DocumentId::new()),
            StatusCode::NOT_FOUND,
        ),
        // The old placement parameters are not a document.
        (
            format!("?folder={PROJECTS_FOLDER}"),
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let response = workspace
            .upload_with(Some(&alice), &query, Some("image/png"), Body::from(PNG))
            .await;
        assert_eq!(response.status(), status, "{query}");
    }
    assert!(workspace.files().is_empty());
    assert!(workspace.blob_documents().await.is_empty());

    let response = workspace
        .upload(&alice, own, None, Some("image/png"), PNG)
        .await;
    assert_eq!(response.status(), StatusCode::CREATED);

    // A trashed document is read-only, so nothing is uploaded for it.
    workspace
        .state
        .dependencies
        .document_repository
        .delete_document(own, alice.id)
        .await
        .unwrap();
    let response = workspace
        .upload(&alice, own, None, Some("image/png"), b"other")
        .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

// FR-BLOB-006
#[tokio::test]
async fn names_that_are_too_long_or_have_control_characters_are_refused() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    for name in [
        "a".repeat(256),
        "line\nbreak".to_string(),
        "bell\u{7}".to_string(),
    ] {
        let response = workspace
            .upload(&alice, page, Some(&name), Some("image/png"), PNG)
            .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{name:?}");
    }
    assert!(workspace.files().is_empty());
    assert!(workspace.blob_documents().await.is_empty());

    let longest = "é".repeat(255);
    let response = workspace
        .upload(&alice, page, Some(&longest), Some("image/png"), PNG)
        .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(json_body(response).await["name"], json!(longest));
}

// FR-BLOB-007, FR-BLOB-009
#[tokio::test]
async fn identical_uploads_share_their_bytes_but_not_their_documents() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let bob = workspace.member("bob", "member").await;
    let first_page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let second_page = workspace.page(RESOURCES_FOLDER, &bob).await;

    let first = json_body(
        workspace
            .upload(&alice, first_page, Some("one.png"), Some("image/png"), PNG)
            .await,
    )
    .await;
    let second = json_body(
        workspace
            .upload(
                &bob,
                second_page,
                Some("two.bin"),
                Some("application/x-thing"),
                PNG,
            )
            .await,
    )
    .await;
    assert_ne!(first["id"], second["id"]);
    assert_eq!(first["sha256"], second["sha256"]);
    assert_eq!(workspace.files(), vec![sha256(PNG)]);

    // Each upload keeps its own name, media type, owner, and referrers.
    let first_id = first["id"].as_str().unwrap();
    let second_id = second["id"].as_str().unwrap();
    let response = workspace.download(Some(&alice), first_id).await;
    assert_eq!(header(&response, &CONTENT_TYPE), Some("image/png"));
    assert_eq!(body_bytes(response).await, PNG);
    let response = workspace.download(Some(&bob), second_id).await;
    assert_eq!(
        header(&response, &CONTENT_TYPE),
        Some("application/x-thing")
    );
    assert_eq!(
        header(&response, &CONTENT_DISPOSITION),
        Some("attachment; filename=\"two.bin\"; filename*=UTF-8''two.bin")
    );
    assert_eq!(body_bytes(response).await, PNG);
    // Matching bytes does not open the other member's document.
    assert_eq!(
        workspace.download(Some(&bob), first_id).await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        workspace.download(Some(&alice), second_id).await.status(),
        StatusCode::NOT_FOUND
    );
}

// FR-BLOB-011
#[tokio::test]
async fn blobs_that_cannot_be_read_look_missing() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let bob = workspace.member("bob", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let id = workspace.uploaded(&alice, page, PNG).await;
    // A page bob can read is still not a blob.
    workspace
        .grant(
            &SubjectId::user(bob.id),
            "document",
            &page.to_string(),
            "viewer",
        )
        .await;
    let unreadable_page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let unread = workspace.uploaded(&alice, unreadable_page, b"other").await;

    for (member, id) in [
        (Some(&alice), "not-an-id".to_string()),
        (Some(&alice), DocumentId::new().to_string()),
        (Some(&alice), page.to_string()),
        (Some(&bob), unread.clone()),
        (None, id.clone()),
        (None, unread),
    ] {
        let response = workspace.download(member, &id).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{id}");
        assert_eq!(header(&response, &CACHE_CONTROL), Some("no-store"));
    }
    // Bob reads the page, so he reads the blob shown in it.
    assert_eq!(
        workspace.download(Some(&bob), &id).await.status(),
        StatusCode::OK
    );
}

// FR-BLOB-014
#[tokio::test]
async fn a_blob_whose_bytes_are_missing_is_not_found() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let id = workspace.uploaded(&alice, page, PNG).await;
    std::fs::remove_file(workspace.store.root().join(sha256(PNG))).unwrap();
    assert_eq!(
        workspace.download(Some(&alice), &id).await.status(),
        StatusCode::NOT_FOUND
    );
}

// FR-BLOB-015, FR-BLOB-022
#[tokio::test]
async fn a_reference_lets_the_readers_of_another_document_read_a_blob() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let bob = workspace.member("bob", "member").await;
    let first_page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let second_page = workspace.page(RESOURCES_FOLDER, &alice).await;
    // Bob reads the second page only, through its folder.
    workspace
        .grant(
            &SubjectId::user(bob.id),
            "folder",
            RESOURCES_FOLDER,
            "viewer",
        )
        .await;
    let id = workspace.uploaded(&alice, first_page, PNG).await;
    assert_eq!(
        workspace.download(Some(&bob), &id).await.status(),
        StatusCode::NOT_FOUND
    );

    // Bob cannot reference what he cannot read; Alice reads the blob and
    // writes the second page.
    assert_eq!(
        workspace
            .reference(Some(&bob), &id, &second_page.to_string())
            .await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        workspace
            .reference(Some(&alice), &id, &second_page.to_string())
            .await,
        StatusCode::NO_CONTENT
    );
    let response = workspace.download(Some(&bob), &id).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body_bytes(response).await, PNG);
    // Still read-only for him.
    assert_eq!(
        workspace
            .reference(Some(&bob), &id, &second_page.to_string())
            .await,
        StatusCode::FORBIDDEN
    );

    // Asking again changes nothing.
    assert_eq!(
        workspace
            .reference(Some(&alice), &id, &second_page.to_string())
            .await,
        StatusCode::NO_CONTENT
    );
    let stored = workspace
        .summary(DocumentId::parse(&id).unwrap())
        .await
        .unwrap();
    assert_eq!(
        stored.properties["referrers"],
        json!([first_page, second_page])
    );

    // A referrer passes on what it inherits from its own parent, and public
    // grants reach visitors without a session.
    let row = workspace
        .document(json!({ "content_type": "row", "parent": first_page }))
        .await;
    let carol = workspace.member("carol", "member").await;
    workspace
        .grant(
            &SubjectId::user(carol.id),
            "document",
            &first_page.to_string(),
            "viewer",
        )
        .await;
    let other = workspace.page(RESOURCES_FOLDER, &alice).await;
    let shown = workspace.uploaded(&alice, other, b"row image").await;
    assert_eq!(
        workspace.download(Some(&carol), &shown).await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        workspace
            .reference(Some(&alice), &shown, &row.to_string())
            .await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        workspace.download(Some(&carol), &shown).await.status(),
        StatusCode::OK
    );
    assert_eq!(
        workspace.download(None, &shown).await.status(),
        StatusCode::NOT_FOUND
    );
    workspace
        .grant(
            &SubjectId::public(),
            "document",
            &first_page.to_string(),
            "viewer",
        )
        .await;
    assert_eq!(
        workspace.download(None, &shown).await.status(),
        StatusCode::OK
    );
}

// FR-BLOB-016
#[tokio::test]
async fn a_blob_has_at_most_sixty_four_referrers() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let first_page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let id = workspace.uploaded(&alice, first_page, PNG).await;
    let mut referrers = vec![first_page];
    while referrers.len() < crate::auth::MAX_BLOB_REFERRERS {
        let page = workspace.page(PROJECTS_FOLDER, &alice).await;
        assert_eq!(
            workspace
                .reference(Some(&alice), &id, &page.to_string())
                .await,
            StatusCode::NO_CONTENT
        );
        referrers.push(page);
    }

    let one_too_many = workspace.page(PROJECTS_FOLDER, &alice).await;
    assert_eq!(
        workspace
            .reference(Some(&alice), &id, &one_too_many.to_string())
            .await,
        StatusCode::CONFLICT
    );
    // An existing referrer is still accepted, and nothing changed.
    assert_eq!(
        workspace
            .reference(Some(&alice), &id, &first_page.to_string())
            .await,
        StatusCode::NO_CONTENT
    );
    let blob = workspace
        .summary(DocumentId::parse(&id).unwrap())
        .await
        .unwrap();
    assert_eq!(blob.properties["referrers"], json!(referrers));
}

// FR-BLOB-015
#[tokio::test]
async fn references_are_refused_without_access() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let bob = workspace.member("bob", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let id = workspace.uploaded(&alice, page, PNG).await;
    let readable = workspace.page(PROJECTS_FOLDER, &bob).await;
    workspace
        .grant(
            &SubjectId::user(alice.id),
            "document",
            &readable.to_string(),
            "viewer",
        )
        .await;
    let hidden = workspace.page(PROJECTS_FOLDER, &bob).await;
    let bobs = workspace.page(RESOURCES_FOLDER, &bob).await;
    let target = workspace.page(RESOURCES_FOLDER, &alice).await.to_string();

    assert_eq!(
        workspace.reference(None, &id, &target).await,
        StatusCode::UNAUTHORIZED
    );
    for (member, blob, document, status) in [
        (
            &alice,
            "not-an-id".to_string(),
            target.clone(),
            StatusCode::NOT_FOUND,
        ),
        (
            &alice,
            DocumentId::new().to_string(),
            target.clone(),
            StatusCode::NOT_FOUND,
        ),
        (
            &alice,
            page.to_string(),
            target.clone(),
            StatusCode::NOT_FOUND,
        ),
        (&bob, id.clone(), bobs.to_string(), StatusCode::NOT_FOUND),
        (
            &alice,
            id.clone(),
            "not-an-id".to_string(),
            StatusCode::BAD_REQUEST,
        ),
        (
            &alice,
            id.clone(),
            DocumentId::new().to_string(),
            StatusCode::NOT_FOUND,
        ),
        (
            &alice,
            id.clone(),
            hidden.to_string(),
            StatusCode::NOT_FOUND,
        ),
        (
            &alice,
            id.clone(),
            readable.to_string(),
            StatusCode::FORBIDDEN,
        ),
        // A blob document is read-only, so it refers to nothing.
        (&alice, id.clone(), id.clone(), StatusCode::FORBIDDEN),
    ] {
        assert_eq!(
            workspace.reference(Some(member), &blob, &document).await,
            status,
            "{blob} -> {document}"
        );
    }
    let stored = workspace
        .summary(DocumentId::parse(&id).unwrap())
        .await
        .unwrap();
    assert_eq!(stored.properties["referrers"], json!([page]));
}

// FR-BLOB-020
#[tokio::test]
async fn a_blob_document_is_read_only_for_its_owner_and_administrators() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let root = workspace.member("root", "admin").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let id = workspace.uploaded(&alice, page, PNG).await;
    let blob_id = DocumentId::parse(&id).unwrap();
    // The administrator reads it through a grant of their own.
    workspace
        .grant(&SubjectId::user(root.id), "document", &id, "editor")
        .await;

    for principal in [alice.principal(&["member"]), root.principal(&["admin"])] {
        for patch in [
            json!({ "path": "0".repeat(64) }),
            json!({ "referrers": [] }),
            json!({ "parent": page }),
            json!({ "folder": RESOURCES_FOLDER }),
        ] {
            let result = update_document_properties_service(
                &workspace.state,
                &principal,
                blob_id,
                patch.clone(),
            )
            .await;
            assert!(matches!(result, Err(ServiceError::Forbidden)), "{patch}");
        }
        let result = delete_document_service(&workspace.state, &principal, blob_id).await;
        assert!(matches!(result, Err(ServiceError::Forbidden)));
    }
    let blob = workspace.summary(blob_id).await.unwrap();
    assert_eq!(blob.properties["referrers"], json!([page]));
    assert!(blob.deleted_at.is_none());

    // CRDT updates over the socket are refused like a reader's.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = workspace.app.clone();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut socket =
        super::ws_test_client::connect(&format!("ws://{address}/api/ws"), Some(&alice.token)).await;
    let mut send = async |message: Value| {
        socket
            .send(ClientMessage::Text(message.to_string().into()))
            .await
            .unwrap();
    };
    send(json!({
        "type": "subscribe",
        "document_id": blob_id,
        "mode": { "kind": "stream" },
    }))
    .await;
    send(json!({
        "type": "set_section",
        "document_id": blob_id,
        "operation": { "section": "title", "value": "Renamed" },
    }))
    .await;
    let mut frame = blob_id.as_uuid().as_bytes().to_vec();
    frame.extend_from_slice(&[1, 2, 3]);
    socket
        .send(ClientMessage::Binary(frame.into()))
        .await
        .unwrap();
    let mut subscribed = false;
    let mut refusals = 0;
    while refusals < 2 {
        let message = timeout(Duration::from_secs(5), socket.next())
            .await
            .expect("websocket message timed out")
            .unwrap()
            .unwrap();
        let ClientMessage::Text(text) = message else {
            continue;
        };
        let message: Value = serde_json::from_str(&text).unwrap();
        match message["type"].as_str() {
            Some("subscribed") => subscribed = true,
            // The command is refused with an error, the binary update with
            // a final `update_rejected` (FR-COLLAB-018).
            Some("error") => {
                assert_eq!(message["message"], json!("Forbidden"), "{message}");
                refusals += 1;
            }
            Some("update_rejected") => {
                assert_eq!(message["message"], json!("Forbidden"), "{message}");
                assert_eq!(message["retry"], json!(false), "{message}");
                refusals += 1;
            }
            _ => {}
        }
    }
    assert!(subscribed);
    server.abort();
}

// FR-BLOB-021
#[tokio::test]
async fn only_an_upload_makes_a_blob_document() {
    fn reserved<T>(result: Result<T, ServiceError>) {
        match result {
            Err(ServiceError::BadRequest(_)) => {}
            Err(error) => panic!("expected a bad request, got {error:?}"),
            Ok(_) => panic!("expected a bad request"),
        }
    }

    let workspace = Workspace::new();
    let root = workspace.member("root", "admin").await;
    let admin = root.principal(&["admin"]);
    let page = workspace.page(PROJECTS_FOLDER, &root).await;
    let id = workspace.uploaded(&root, page, PNG).await;
    let blob_id = DocumentId::parse(&id).unwrap();
    let blob = json!({
        "content_type": "blob",
        "folder": PROJECTS_FOLDER,
        "path": sha256(PNG),
        "referrers": [page],
    });
    reserved(create_document_service(&workspace.state, &admin, blob.clone()).await);
    // Copying a blob document would make one too, and a copy under another
    // content type would carry its path and referrers into a writable
    // document.
    for overrides in [
        json!({ "folder": PROJECTS_FOLDER }),
        json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
    ] {
        reserved(clone_document_service(&workspace.state, &admin, blob_id, overrides).await);
    }
    reserved(
        apply_document_batch_service(
            &workspace.state,
            &admin,
            vec![DocumentBatchOperation {
                id: DocumentId::new(),
                source_id: Some(blob_id),
                properties: json!({ "content_type": "page", "folder": PROJECTS_FOLDER }),
                update: None,
            }],
        )
        .await,
    );
    for operation in [
        DocumentBatchOperation {
            id: DocumentId::new(),
            source_id: None,
            properties: blob.clone(),
            update: None,
        },
        DocumentBatchOperation {
            id: DocumentId::new(),
            source_id: Some(blob_id),
            properties: json!({ "folder": PROJECTS_FOLDER }),
            update: None,
        },
    ] {
        reserved(apply_document_batch_service(&workspace.state, &admin, vec![operation]).await);
    }
    reserved(
        update_document_properties_service(
            &workspace.state,
            &admin,
            page,
            json!({ "content_type": "blob" }),
        )
        .await,
    );
    assert_eq!(workspace.blob_documents().await.len(), 1);
    assert_eq!(
        workspace.summary(page).await.unwrap().properties["content_type"],
        json!("page")
    );

    // GraphQL reports the refusal as it reads.
    let request = Request::builder()
        .method("POST")
        .uri("/api/graphql")
        .header(COOKIE, format!("session={}", root.token))
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "query": "mutation($p: String!) { createDocument(propertiesJson: $p) { id } }",
                "variables": { "p": blob.to_string() },
            })
            .to_string(),
        ))
        .unwrap();
    let response = json_body(workspace.send(request).await).await;
    assert_eq!(
        response["errors"][0]["message"],
        json!("A pending blob document may only name its referrers, name, and media type"),
        "{response}"
    );
}

// FR-BLOB-030, FR-BLOB-031
#[tokio::test]
async fn maintenance_removes_blobs_nothing_refers_to_and_their_bytes() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let documents = workspace.state.dependencies.document_repository.clone();
    let gone = workspace.page(PROJECTS_FOLDER, &alice).await;
    let trashed = workspace.page(PROJECTS_FOLDER, &alice).await;
    let live = workspace.page(PROJECTS_FOLDER, &alice).await;
    // Two documents name the same bytes; only one of them loses its page.
    let of_gone = workspace.uploaded(&alice, gone, PNG).await;
    let of_live = workspace.uploaded(&alice, live, PNG).await;
    let of_trashed = workspace.uploaded(&alice, trashed, b"trashed").await;
    let both = workspace.uploaded(&alice, gone, b"shared").await;
    assert_eq!(
        workspace
            .reference(Some(&alice), &both, &live.to_string())
            .await,
        StatusCode::NO_CONTENT
    );
    // Bytes of an upload that never got its document.
    let orphan = workspace
        .store
        .put(
            Box::pin(stream::iter(vec![Ok(Bytes::from_static(b"orphan"))])),
            1024,
        )
        .await
        .unwrap();

    // The first page is purged from the trash, the second only trashed.
    documents.delete_document(gone, alice.id).await.unwrap();
    documents
        .purge_trashed_before(chrono::Utc::now() + chrono::Duration::days(1))
        .await
        .unwrap();
    documents.delete_document(trashed, alice.id).await.unwrap();

    // Within the grace period nothing goes.
    assert_eq!(
        workspace.maintain(SystemTime::now()).await,
        BlobMaintenance::default()
    );
    let mut files = vec![
        sha256(PNG),
        sha256(b"trashed"),
        sha256(b"shared"),
        orphan.key.to_string(),
    ];
    files.sort();
    assert_eq!(workspace.files(), files);

    let later = SystemTime::now() + BLOB_GRACE_PERIOD + Duration::from_secs(60);
    assert_eq!(
        workspace.maintain(later).await,
        BlobMaintenance {
            documents: 1,
            files: 1,
        }
    );
    let exists = async |id: &str| {
        workspace
            .summary(DocumentId::parse(id).unwrap())
            .await
            .is_some()
    };
    assert!(!exists(&of_gone).await);
    assert!(exists(&of_live).await);
    assert!(exists(&of_trashed).await);
    assert!(exists(&both).await);
    // FR-BLOB-016: a blob that stays forgets the referrer that is gone.
    let stored = workspace
        .summary(DocumentId::parse(&both).unwrap())
        .await
        .unwrap();
    assert_eq!(stored.properties["referrers"], json!([live]));
    // The bytes the removed document named are still named by another.
    files.retain(|file| *file != orphan.key.to_string());
    assert_eq!(workspace.files(), files);
    assert_eq!(
        workspace.download(Some(&alice), &of_live).await.status(),
        StatusCode::OK
    );

    // Once no document names them, the bytes go too. The trashed page is
    // restored first, so only the live page is purged.
    documents.restore_document(trashed).await.unwrap();
    documents.delete_document(live, alice.id).await.unwrap();
    documents
        .purge_trashed_before(chrono::Utc::now() + chrono::Duration::days(1))
        .await
        .unwrap();
    assert_eq!(
        workspace.maintain(later).await,
        BlobMaintenance {
            documents: 2,
            files: 2,
        }
    );
    assert!(!exists(&of_live).await);
    assert!(!exists(&both).await);
    assert_eq!(workspace.files(), vec![sha256(b"trashed")]);
}

// FR-BLOB-030
#[tokio::test]
async fn bytes_a_new_upload_matches_count_as_new_again() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let orphan = workspace
        .store
        .put(
            Box::pin(stream::iter(vec![Ok(Bytes::from_static(PNG))])),
            1024,
        )
        .await
        .unwrap();
    let path = workspace.store.root().join(orphan.key.as_str());
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(SystemTime::now() - 2 * BLOB_GRACE_PERIOD)
        .unwrap();

    let response = workspace
        .upload(&alice, page, None, Some("image/png"), PNG)
        .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
    assert!(modified > SystemTime::now() - BLOB_GRACE_PERIOD);
    assert_eq!(
        workspace.maintain(SystemTime::now()).await,
        BlobMaintenance::default()
    );
    assert_eq!(workspace.files(), vec![orphan.key.to_string()]);
}

// FR-TRASH-005, FR-TRASH-001, FR-BLOB-022: a trashed referrer or trashed
// ancestor must never grant anonymous public-link blob downloads, while
// authenticated readers of the trashed page still view its images.
#[tokio::test]
async fn trashed_public_referrers_and_ancestors_never_leak_blobs_to_public() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let bob = workspace.member("bob", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let child = workspace
        .state
        .dependencies
        .document_repository
        .create_document(&json!({ "content_type": "page", "parent": page }))
        .await
        .unwrap()
        .id;
    workspace
        .grant(
            &SubjectId::user(alice.id),
            "document",
            &child.to_string(),
            "owner",
        )
        .await;
    workspace
        .grant(&SubjectId::public(), "folder", PROJECTS_FOLDER, "viewer")
        .await;
    workspace
        .grant(
            &SubjectId::user(bob.id),
            "folder",
            PROJECTS_FOLDER,
            "viewer",
        )
        .await;

    let page_blob = workspace.uploaded(&alice, page, PNG).await;
    let child_blob = workspace.uploaded(&alice, child, PNG).await;

    // Live: public visitors and authenticated readers can download both blobs.
    assert_eq!(
        workspace.download(None, &page_blob).await.status(),
        StatusCode::OK
    );
    assert_eq!(
        workspace.download(None, &child_blob).await.status(),
        StatusCode::OK
    );

    // Trash `page` (which also trashes `child`), then restore `child` alone
    // (`FR-TRASH-004`) so `child` is a live referrer under a trashed ancestor.
    workspace
        .state
        .dependencies
        .document_repository
        .delete_document(page, alice.id)
        .await
        .unwrap();
    workspace
        .state
        .dependencies
        .document_repository
        .restore_document(child)
        .await
        .unwrap();

    // FR-TRASH-005: public visitors cannot download via a trashed referrer OR
    // via a live referrer whose only public access came from a trashed parent.
    assert_eq!(
        workspace.download(None, &page_blob).await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        workspace.download(None, &child_blob).await.status(),
        StatusCode::NOT_FOUND
    );

    // FR-TRASH-001 + FR-BLOB-022: authenticated readers who can still read the
    // trashed page can still view its images.
    assert_eq!(
        workspace.download(Some(&bob), &page_blob).await.status(),
        StatusCode::OK
    );
    assert_eq!(
        workspace.download(Some(&bob), &child_blob).await.status(),
        StatusCode::OK
    );

    // Restoring `page` makes public downloads work again.
    workspace
        .state
        .dependencies
        .document_repository
        .restore_document(page)
        .await
        .unwrap();
    assert_eq!(
        workspace.download(None, &page_blob).await.status(),
        StatusCode::OK
    );
    assert_eq!(
        workspace.download(None, &child_blob).await.status(),
        StatusCode::OK
    );
}

// FR-BLOB-009, FR-BLOB-030, FR-BLOB-031, FR-BLOB-033
#[tokio::test]
async fn a_cleaned_up_blob_can_be_resynced_under_its_original_id_and_deduplicated_by_hash() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let bob = workspace.member("bob", "member").await;
    let documents = workspace.state.dependencies.document_repository.clone();
    let alice_page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let bob_page = workspace.page(RESOURCES_FOLDER, &bob).await;
    let other_page = workspace.page(PROJECTS_FOLDER, &alice).await;

    // Upload identical bytes to two pages: stored once on disk under SHA-256.
    let purged_blob = workspace.uploaded(&alice, alice_page, PNG).await;
    let second_bytes: &[u8] = b"\x89PNG\r\n\x1a\nonly on first page";
    let unique_blob = workspace.uploaded(&alice, alice_page, second_bytes).await;
    let sibling_blob = workspace.uploaded(&alice, other_page, PNG).await;
    assert_ne!(purged_blob, sibling_blob);
    let mut expected_files = vec![sha256(PNG), sha256(second_bytes)];
    expected_files.sort();
    assert_eq!(workspace.files(), expected_files);

    // Purge `alice_page` and run maintenance past the grace period: both blobs
    // belonging only to `alice_page` are deleted, and `second_bytes` is swept
    // from disk while `PNG` stays because `sibling_blob` still names it.
    documents
        .delete_document(alice_page, alice.id)
        .await
        .unwrap();
    documents
        .purge_trashed_before(chrono::Utc::now() + chrono::Duration::days(1))
        .await
        .unwrap();
    let later = SystemTime::now() + BLOB_GRACE_PERIOD + Duration::from_secs(60);
    assert_eq!(
        workspace.maintain(later).await,
        BlobMaintenance {
            documents: 2,
            files: 1,
        }
    );
    assert_eq!(workspace.files(), vec![sha256(PNG)]);
    assert_eq!(
        workspace
            .download(Some(&alice), &purged_blob)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        workspace
            .download(Some(&alice), &unique_blob)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );

    // Bob comes online with `bob_page` referencing `unique_blob` (whose bytes
    // were swept) and `purged_blob` (whose bytes remain via `sibling_blob`).
    // Adding references returns 404 because both blob documents were deleted.
    assert_eq!(
        workspace
            .reference(Some(&bob), &unique_blob, &bob_page.to_string())
            .await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        workspace
            .reference(Some(&bob), &purged_blob, &bob_page.to_string())
            .await,
        StatusCode::NOT_FOUND
    );

    // Re-uploading `unique_blob` under its original UUIDv7 id recreates both
    // the blob document (owned by Bob, referred to by `bob_page`) and the
    // swept file on disk under its SHA-256.
    let restored_unique = workspace
        .upload_with(
            Some(&bob),
            &format!("?document={bob_page}&id={unique_blob}&name=Restored.png"),
            Some("image/png"),
            Body::from(second_bytes),
        )
        .await;
    assert_eq!(restored_unique.status(), StatusCode::CREATED);
    let unique_json = json_body(restored_unique).await;
    assert_eq!(unique_json["id"], json!(unique_blob));
    assert_eq!(unique_json["sha256"], json!(sha256(second_bytes)));

    // Re-uploading `purged_blob` under its original UUIDv7 id recreates the
    // blob document and deduplicates onto the existing SHA-256 file on disk.
    let restored_shared = workspace
        .upload_with(
            Some(&bob),
            &format!("?document={bob_page}&id={purged_blob}&name=Shared.png"),
            Some("image/png"),
            Body::from(PNG),
        )
        .await;
    assert_eq!(restored_shared.status(), StatusCode::CREATED);
    assert_eq!(
        json_body(restored_shared).await["sha256"],
        json!(sha256(PNG))
    );
    assert_eq!(workspace.files(), expected_files);

    // Bob can read both restored blobs, and Alice does NOT retain stale
    // ownership of the blobs Bob recreated on his private page.
    let downloaded = workspace.download(Some(&bob), &unique_blob).await;
    assert_eq!(downloaded.status(), StatusCode::OK);
    assert_eq!(body_bytes(downloaded).await, second_bytes);
    let downloaded = workspace.download(Some(&bob), &purged_blob).await;
    assert_eq!(downloaded.status(), StatusCode::OK);
    assert_eq!(body_bytes(downloaded).await, PNG);
    assert_eq!(
        workspace
            .download(Some(&alice), &unique_blob)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        workspace
            .download(Some(&alice), &purged_blob)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
}

// FR-BLOB-032, FR-BLOB-033
#[tokio::test]
async fn a_purged_pending_blob_can_be_recreated_by_its_late_upload() {
    use super::blobs::PENDING_BLOB_LIFETIME;
    use crate::services::documents::create_document_with_id_service;

    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let blob_id = DocumentId::new();
    create_document_with_id_service(
        &workspace.state,
        &alice.principal(&["member"]),
        json!({
            "content_type": "blob",
            "referrers": [page],
            "name": "Late.png",
            "media_type": "image/png",
        }),
        Some(blob_id),
    )
    .await
    .unwrap();

    // Maintenance purges the stale pending blob after 30 days.
    let after_expiry = SystemTime::now() + PENDING_BLOB_LIFETIME + Duration::from_secs(60);
    assert_eq!(
        workspace.maintain(after_expiry).await,
        BlobMaintenance {
            documents: 1,
            files: 0,
        }
    );
    assert!(workspace.summary(blob_id).await.is_none());

    // The offline client reconnects and uploads under the original id.
    let response = workspace
        .upload_with(
            Some(&alice),
            &format!("?document={page}&id={blob_id}&name=Late.png"),
            Some("image/png"),
            Body::from(PNG),
        )
        .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(json_body(response).await["id"], json!(blob_id));
    let downloaded = workspace.download(Some(&alice), &blob_id.to_string()).await;
    assert_eq!(downloaded.status(), StatusCode::OK);
    assert_eq!(body_bytes(downloaded).await, PNG);
}

// FR-BLOB-050: GraphQL `uploadedBlobs` requires authentication and returns only
// the caller's own uploaded blobs newest-first, never another member's blobs
// even when readable through a shared page.
#[tokio::test]
async fn uploaded_blobs_graphql_requires_auth_and_is_strictly_owner_scoped() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let bob = workspace.member("bob", "member").await;
    let alice_page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let bob_page = workspace.page(RESOURCES_FOLDER, &bob).await;

    // Unauthenticated callers are refused with FORBIDDEN.
    let unauth = workspace.query_uploaded_blobs(None, json!({})).await;
    assert_eq!(
        unauth["errors"][0]["extensions"]["code"],
        json!("FORBIDDEN")
    );

    // Share Bob's page with Alice as a viewer so Alice can download Bob's blob,
    // verifying `uploadedBlobs` still excludes blobs Alice did not upload.
    workspace
        .grant(
            &SubjectId::user(alice.id),
            "document",
            &bob_page.to_string(),
            "viewer",
        )
        .await;

    let bob_blob = json_body(
        workspace
            .upload(
                &bob,
                bob_page,
                Some("bob-photo.png"),
                Some("image/png"),
                PNG,
            )
            .await,
    )
    .await;
    assert_eq!(
        workspace
            .download(Some(&alice), bob_blob["id"].as_str().unwrap())
            .await
            .status(),
        StatusCode::OK
    );

    // Alice uploads one unnamed and one named file.
    let unnamed = json_body(
        workspace
            .upload(&alice, alice_page, None, Some("image/png"), PNG)
            .await,
    )
    .await;
    let named = json_body(
        workspace
            .upload(
                &alice,
                alice_page,
                Some("Budget Q4.pdf"),
                Some("application/pdf"),
                b"%PDF-1.7",
            )
            .await,
    )
    .await;

    let body = workspace
        .query_uploaded_blobs(Some(&alice), json!({}))
        .await;
    assert!(
        body["errors"].as_array().is_none_or(Vec::is_empty),
        "{body}"
    );
    let page = &body["data"]["uploadedBlobs"];
    let items = page["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(page["nextCursor"], Value::Null);

    let by_id: BTreeMap<&str, &Value> = items
        .iter()
        .map(|item| (item["id"].as_str().unwrap(), item))
        .collect();
    assert!(!by_id.contains_key(bob_blob["id"].as_str().unwrap()));
    let unnamed_item = by_id[unnamed["id"].as_str().unwrap()];
    assert_eq!(unnamed_item["name"], Value::Null);
    assert_eq!(unnamed_item["mediaType"], json!("image/png"));
    assert_eq!(unnamed_item["size"], json!(PNG.len()));
    assert_eq!(unnamed_item["sha256"], json!(sha256(PNG)));
    assert!(unnamed_item["createdAt"].as_str().is_some());

    let named_item = by_id[named["id"].as_str().unwrap()];
    assert_eq!(named_item["name"], json!("Budget Q4.pdf"));
    assert_eq!(named_item["mediaType"], json!("application/pdf"));
    assert_eq!(named_item["size"], json!(8));
    assert_eq!(named_item["sha256"], json!(sha256(b"%PDF-1.7")));

    // Bob sees only his own upload.
    let bob_body = workspace.query_uploaded_blobs(Some(&bob), json!({})).await;
    let bob_items = bob_body["data"]["uploadedBlobs"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(bob_items.len(), 1);
    assert_eq!(bob_items[0]["id"], bob_blob["id"]);
}

// FR-BLOB-051: kind filter, limit clamping, keyset cursor pagination, and
// BAD_REQUEST validation on invalid kind or cursor.
#[tokio::test]
async fn uploaded_blobs_graphql_filters_by_kind_and_paginates_with_keyset_cursors() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;

    for (name, media_type, bytes) in [
        ("one.png", "image/png", PNG),
        ("two.pdf", "application/pdf", b"pdf-two".as_slice()),
        ("three.jpg", "image/jpeg", b"jpg-three".as_slice()),
        ("four.txt", "text/plain", b"txt-four".as_slice()),
        ("five.webp", "image/webp", b"webp-five".as_slice()),
    ] {
        let response = workspace
            .upload(&alice, page, Some(name), Some(media_type), bytes)
            .await;
        assert_eq!(response.status(), StatusCode::CREATED);
    }

    // Invalid `kind` or malformed `before` fails with BAD_REQUEST.
    let bad_kind = workspace
        .query_uploaded_blobs(Some(&alice), json!({ "kind": "video" }))
        .await;
    assert_eq!(
        bad_kind["errors"][0]["extensions"]["code"],
        json!("BAD_REQUEST")
    );
    for bad_cursor in [
        "not-a-cursor",
        "not-a-date|0190a000-0000-7000-8000-000000000001",
        "2026-01-01T00:00:00Z|not-a-uuid",
    ] {
        let bad = workspace
            .query_uploaded_blobs(Some(&alice), json!({ "before": bad_cursor }))
            .await;
        assert_eq!(
            bad["errors"][0]["extensions"]["code"],
            json!("BAD_REQUEST"),
            "{bad_cursor}"
        );
    }

    // `kind: "image"` returns only image/* uploads (3 items).
    let images_body = workspace
        .query_uploaded_blobs(Some(&alice), json!({ "kind": "image" }))
        .await;
    let image_items = images_body["data"]["uploadedBlobs"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(image_items.len(), 3);
    assert!(
        image_items
            .iter()
            .all(|item| item["mediaType"].as_str().unwrap().starts_with("image/"))
    );

    // Keyset pagination with `limit: 2` traverses all 5 blobs in descending
    // `(createdAt, id)` order without duplicates.
    let mut seen: Vec<(String, String)> = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0;
    loop {
        let vars = match &cursor {
            Some(before) => json!({ "limit": 2, "before": before }),
            None => json!({ "limit": 2 }),
        };
        let body = workspace.query_uploaded_blobs(Some(&alice), vars).await;
        assert!(
            body["errors"].as_array().is_none_or(Vec::is_empty),
            "{body}"
        );
        let result = &body["data"]["uploadedBlobs"];
        let items = result["items"].as_array().unwrap();
        assert!(!items.is_empty());
        assert!(items.len() <= 2);
        for item in items {
            let created_at = item["createdAt"].as_str().unwrap().to_string();
            assert!(
                created_at.ends_with('Z'),
                "createdAt should use canonical UTC Z format, got {created_at}"
            );
            seen.push((created_at, item["id"].as_str().unwrap().to_string()));
        }
        pages += 1;
        cursor = result["nextCursor"].as_str().map(str::to_string);
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(pages, 3);
    assert_eq!(seen.len(), 5);
    let unique: std::collections::BTreeSet<&str> = seen.iter().map(|(_, id)| id.as_str()).collect();
    assert_eq!(unique.len(), 5);
    for pair in seen.windows(2) {
        let left_ts = chrono::DateTime::parse_from_rfc3339(&pair[0].0).unwrap();
        let right_ts = chrono::DateTime::parse_from_rfc3339(&pair[1].0).unwrap();
        assert!(
            (left_ts, &pair[0].1) > (right_ts, &pair[1].1),
            "expected strictly descending (createdAt, id) order: {pair:?}"
        );
    }

    // Combined `kind` + `q` + `before` pagination over HTTP GraphQL.
    let filtered_p1 = workspace
        .query_uploaded_blobs(
            Some(&alice),
            json!({ "kind": "image", "q": "image/", "limit": 1 }),
        )
        .await;
    assert_eq!(
        filtered_p1["data"]["uploadedBlobs"]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let filtered_cursor = filtered_p1["data"]["uploadedBlobs"]["nextCursor"]
        .as_str()
        .unwrap()
        .to_string();
    let filtered_p2 = workspace
        .query_uploaded_blobs(
            Some(&alice),
            json!({ "kind": "image", "q": "image/", "before": filtered_cursor, "limit": 5 }),
        )
        .await;
    assert_eq!(
        filtered_p2["data"]["uploadedBlobs"]["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        filtered_p2["data"]["uploadedBlobs"]["nextCursor"],
        Value::Null
    );

    // Exact page-size match (`limit: 5` on 5 items) returns `nextCursor: null`.
    let exact = workspace
        .query_uploaded_blobs(Some(&alice), json!({ "limit": 5 }))
        .await;
    assert_eq!(
        exact["data"]["uploadedBlobs"]["items"]
            .as_array()
            .unwrap()
            .len(),
        5
    );
    assert_eq!(exact["data"]["uploadedBlobs"]["nextCursor"], Value::Null);

    // `limit: 0` and negative `limit` clamp to 1; `limit: 500` clamps to 100.
    for low_limit in [0, -5] {
        let clamped_min = workspace
            .query_uploaded_blobs(Some(&alice), json!({ "limit": low_limit }))
            .await;
        assert_eq!(
            clamped_min["data"]["uploadedBlobs"]["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(clamped_min["data"]["uploadedBlobs"]["nextCursor"].is_string());
    }
    let clamped_max = workspace
        .query_uploaded_blobs(Some(&alice), json!({ "limit": 500 }))
        .await;
    assert_eq!(
        clamped_max["data"]["uploadedBlobs"]["items"]
            .as_array()
            .unwrap()
            .len(),
        5
    );
}

// FR-BLOB-052: case-insensitive multi-token substring search across name and
// mediaType, literal LIKE wildcard matching, and BAD_REQUEST on overlong or
// control-character queries.
#[tokio::test]
async fn uploaded_blobs_graphql_searches_tokens_and_escapes_wildcards() {
    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;

    for (name, media_type, bytes) in [
        ("Q4 Roadmap.pdf", "application/pdf", b"roadmap".as_slice()),
        ("100%_final_v2.png", "image/png", PNG),
        ("1000-final-v2.png", "image/png", b"other-png".as_slice()),
        (
            "Architecture Diagram.webp",
            "image/webp",
            b"webp".as_slice(),
        ),
    ] {
        let response = workspace
            .upload(&alice, page, Some(name), Some(media_type), bytes)
            .await;
        assert_eq!(response.status(), StatusCode::CREATED);
    }

    let body = workspace
        .query_uploaded_blobs(Some(&alice), json!({ "q": "roadmap PDF" }))
        .await;
    let items = body["data"]["uploadedBlobs"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["name"], json!("Q4 Roadmap.pdf"));

    let wildcard = workspace
        .query_uploaded_blobs(Some(&alice), json!({ "q": "100%_final" }))
        .await;
    let items = wildcard["data"]["uploadedBlobs"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["name"], json!("100%_final_v2.png"));

    let too_long = "a".repeat(201);
    let err_len = workspace
        .query_uploaded_blobs(Some(&alice), json!({ "q": too_long }))
        .await;
    assert_eq!(
        err_len["errors"][0]["extensions"]["code"],
        json!("BAD_REQUEST")
    );
    let err_ctrl = workspace
        .query_uploaded_blobs(Some(&alice), json!({ "q": "bad\nquery" }))
        .await;
    assert_eq!(
        err_ctrl["errors"][0]["extensions"]["code"],
        json!("BAD_REQUEST")
    );
}

// FR-BLOB-053, FR-BLOB-054: excludes pending blobs until filled, excludes
// link-preview thumbnails, includes re-synced blobs recreated under
// FR-BLOB-033, and removes purged blobs from GraphQL `uploadedBlobs`.
#[tokio::test]
async fn uploaded_blobs_graphql_excludes_pending_and_link_previews_and_tracks_lifecycle() {
    use crate::services::documents::create_document_with_id_service;

    let workspace = Workspace::new();
    let alice = workspace.member("alice", "member").await;
    let page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let principal = alice.principal(&["member"]);

    // Link-preview thumbnail created via `create_blob` is NOT listed.
    let preview = super::blobs::create_blob(
        &workspace.state,
        &principal,
        page,
        "image/png",
        None,
        Box::pin(stream::once(async { Ok(Bytes::from_static(PNG)) })),
        MAX_BLOB_BYTES,
    )
    .await
    .ok()
    .expect("create link-preview blob");
    assert_eq!(
        workspace
            .download(Some(&alice), &preview.id.to_string())
            .await
            .status(),
        StatusCode::OK
    );

    // Pending blob document is NOT listed until filled.
    let pending_id = DocumentId::new();
    create_document_with_id_service(
        &workspace.state,
        &principal,
        json!({
            "content_type": "blob",
            "referrers": [page],
            "name": "Queued.png",
            "media_type": "image/png",
        }),
        Some(pending_id),
    )
    .await
    .unwrap();

    let before_fill = workspace
        .query_uploaded_blobs(Some(&alice), json!({}))
        .await;
    assert_eq!(
        before_fill["data"]["uploadedBlobs"]["items"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    // Filling the pending blob with an explicit `&name=...` override updates
    // the indexed name, and replaying the same upload (`200 OK`) keeps one row.
    let fill = workspace
        .upload_with(
            Some(&alice),
            &format!("?document={page}&id={pending_id}&name=Filled+Override.png"),
            Some("image/png"),
            Body::from(PNG),
        )
        .await;
    assert_eq!(fill.status(), StatusCode::CREATED);

    let replay = workspace
        .upload_with(
            Some(&alice),
            &format!("?document={page}&id={pending_id}"),
            Some("image/png"),
            Body::from(PNG),
        )
        .await;
    assert_eq!(replay.status(), StatusCode::OK);

    let after_fill = workspace
        .query_uploaded_blobs(Some(&alice), json!({}))
        .await;
    let items = after_fill["data"]["uploadedBlobs"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], json!(pending_id));
    assert_eq!(items[0]["name"], json!("Filled Override.png"));

    // Deleting and purging the referencing page + running blob maintenance
    // removes the blob from `uploadedBlobs` (FR-BLOB-054).
    let documents = &workspace.state.dependencies.document_repository;
    documents.delete_document(page, alice.id).await.unwrap();
    documents
        .purge_trashed_before(chrono::Utc::now() + chrono::Duration::days(1))
        .await
        .unwrap();
    let later = SystemTime::now() + BLOB_GRACE_PERIOD + Duration::from_secs(60);
    let maintained = workspace.maintain(later).await;
    assert_eq!(maintained.documents, 2);

    let after_purge = workspace
        .query_uploaded_blobs(Some(&alice), json!({}))
        .await;
    assert_eq!(
        after_purge["data"]["uploadedBlobs"]["items"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    // Re-syncing the purged blob onto a new page under its original UUIDv7
    // recreates the index entry (FR-BLOB-033, FR-BLOB-053).
    let new_page = workspace.page(PROJECTS_FOLDER, &alice).await;
    let recreated = workspace
        .upload_with(
            Some(&alice),
            &format!("?document={new_page}&id={pending_id}&name=Resynced.png"),
            Some("image/png"),
            Body::from(PNG),
        )
        .await;
    assert_eq!(recreated.status(), StatusCode::CREATED);

    let after_resync = workspace
        .query_uploaded_blobs(Some(&alice), json!({}))
        .await;
    let items = after_resync["data"]["uploadedBlobs"]["items"]
        .as_array()
        .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], json!(pending_id));
    assert_eq!(items[0]["name"], json!("Resynced.png"));
}
