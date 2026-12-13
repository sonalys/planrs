//! The link preview endpoint (`FR-UNFURL`, DR-0047) through the full HTTP
//! stack, with a fake fetcher, the in-memory repositories, and a temporary
//! blob store.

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
        error::RepositoryError,
        link_preview::{FetchedImage, FetchedPreview, LinkPreviewError, LinkPreviewFetcher},
        repository::{
            AccessRepository, DocumentBatchEntry, DocumentBatchError, DocumentBatchWriter,
            DocumentId, DocumentSummary, SubjectId, User, UserId,
        },
    },
    services::seed::PROJECTS_FOLDER,
};
use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    http::{
        Request, StatusCode,
        header::{CONTENT_TYPE, COOKIE},
    },
    response::Response,
};
use planrs_link_preview::{PageMetadata, PreviewableLink};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};
use tokio::sync::Notify;
use uuid::Uuid;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR not really a picture";

/// Answers every fetch the same, and notes the links it was asked for.
struct FakeFetcher {
    answer: Result<FetchedPreview, LinkPreviewError>,
    links: Mutex<Vec<String>>,
    /// Tells the test a fetch began, then waits until the test lets it end.
    gate: Option<(Arc<Notify>, Arc<Notify>)>,
}

impl FakeFetcher {
    fn answering(answer: Result<FetchedPreview, LinkPreviewError>) -> Arc<Self> {
        Arc::new(Self {
            answer,
            links: Mutex::new(Vec::new()),
            gate: None,
        })
    }

    fn links(&self) -> Vec<String> {
        self.links.lock().unwrap().clone()
    }
}

#[async_trait::async_trait]
impl LinkPreviewFetcher for FakeFetcher {
    async fn fetch(&self, link: &PreviewableLink) -> Result<FetchedPreview, LinkPreviewError> {
        self.links.lock().unwrap().push(link.as_str().to_string());
        if let Some((started, proceed)) = &self.gate {
            started.notify_one();
            proceed.notified().await;
        }
        self.answer.clone()
    }
}

/// A store whose writes all fail.
struct FailingBatchWriter;

#[async_trait::async_trait]
impl DocumentBatchWriter for FailingBatchWriter {
    async fn apply_document_batch(
        &self,
        _actor_id: UserId,
        _entries: &[DocumentBatchEntry],
    ) -> Result<Vec<DocumentSummary>, DocumentBatchError> {
        Err(DocumentBatchError::Storage(RepositoryError::Storage {
            context: "Failed to write documents",
            source: "the database is gone".into(),
        }))
    }
}

/// The preview of `https://example.com/path`, with `image` as its image.
fn preview(image: Option<&'static [u8]>, description: Option<&str>) -> FetchedPreview {
    FetchedPreview {
        metadata: PageMetadata {
            title: "Example Domain".to_string(),
            description: description.map(str::to_string),
            site: "example.com".to_string(),
            image: image.map(|_| PreviewableLink::parse("https://example.com/i.png").unwrap()),
        },
        image: image.map(|bytes| FetchedImage {
            bytes: Bytes::from_static(bytes),
            media_type: "image/png",
        }),
    }
}

#[derive(Clone)]
struct Member {
    id: UserId,
    token: String,
}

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

impl Workspace {
    fn new(fetcher: Option<Arc<FakeFetcher>>) -> Self {
        Self::build(fetcher, false)
    }

    fn build(fetcher: Option<Arc<FakeFetcher>>, failing_writes: bool) -> Self {
        let users = Arc::new(InMemoryUserRepository::new());
        let documents = Arc::new(InMemoryDocumentRepository::default());
        let access = Arc::new(InMemoryAccessRepository::sharing(&users));
        let store = Arc::new(FilesystemBlobStore::new(
            std::env::temp_dir().join(format!("planrs-link-preview-tests-{}", Uuid::now_v7())),
        ));
        let document_batch_writer: Arc<dyn DocumentBatchWriter> = if failing_writes {
            Arc::new(FailingBatchWriter)
        } else {
            Arc::new(InMemoryDocumentBatchWriter::new(
                documents.clone(),
                access.clone(),
            ))
        };
        let link_previews = fetcher.map(|fetcher| fetcher as Arc<dyn LinkPreviewFetcher>);
        let state = Arc::new(AppState::new(Dependencies {
            user_repository: users.clone(),
            document_repository: documents,
            session_repository: Arc::new(InMemorySessionRepository::with_users(users.clone())),
            access_repository: access.clone(),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::with_users(users)),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer,
            oidc: None,
            blob_store: store.clone(),
            link_previews,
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

    async fn member(&self, username: &str) -> Member {
        let user = User::new(username.to_string(), "x".to_string()).with_groups(["member"]);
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
        Member { id: user.id, token }
    }

    async fn grant(&self, member: &Member, document: DocumentId, relation: &str) {
        self.access
            .set_relation(
                &SubjectId::user(member.id),
                "document",
                &document.to_string(),
                relation,
            )
            .await
            .unwrap();
    }

    /// A page `owner` writes.
    async fn page(&self, owner: &Member) -> DocumentId {
        let id = self
            .state
            .dependencies
            .document_repository
            .create_document(&json!({ "content_type": "page", "folder": PROJECTS_FOLDER }))
            .await
            .unwrap()
            .id;
        self.grant(owner, id, "owner").await;
        id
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

    fn files(&self) -> Vec<String> {
        let Ok(entries) = std::fs::read_dir(self.store.root()) else {
            return Vec::new();
        };
        entries
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect()
    }

    async fn send(&self, request: Request<Body>) -> Response {
        tower::ServiceExt::oneshot(self.app.clone(), request)
            .await
            .unwrap()
    }

    /// Calls GraphQL `Mutation.previewLink(documentId, url)` through `/api/graphql`
    /// (`FR-GRAPHQL-063`, `FR-UNFURL-001`) and maps GraphQL status/data into a
    /// response so every test drives the full HTTP + GraphQL stack.
    async fn preview_graphql(
        &self,
        member: Option<&Member>,
        document_id: &str,
        url: &str,
        site: Option<&str>,
    ) -> Response {
        let payload = json!({
            "query": "mutation($documentId: String!, $url: String!) { previewLink(documentId: $documentId, url: $url) { url title description site image { id mediaType size } } }",
            "variables": { "documentId": document_id, "url": url },
        });
        let mut req = Request::builder()
            .method("POST")
            .uri("/api/graphql")
            .header(CONTENT_TYPE, "application/json");
        if let Some(member) = member {
            req = req.header(COOKIE, format!("session={}", member.token));
        }
        if let Some(site) = site {
            req = req.header("sec-fetch-site", site);
        }
        let response = self
            .send(req.body(Body::from(payload.to_string())).unwrap())
            .await;
        if response.status() != StatusCode::OK {
            return response;
        }
        let bytes = body_bytes(response).await;
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        if let Some(errors) = body["errors"].as_array()
            && !errors.is_empty()
        {
            let err = &errors[0];
            let msg = err["message"].as_str().unwrap_or_default().to_string();
            let status = match err["extensions"]["code"].as_str() {
                Some("BAD_REQUEST") => StatusCode::BAD_REQUEST,
                Some("FORBIDDEN") => {
                    if msg == "Unauthorized" {
                        StatusCode::UNAUTHORIZED
                    } else {
                        StatusCode::FORBIDDEN
                    }
                }
                Some("NOT_FOUND") => StatusCode::NOT_FOUND,
                Some("UNPROCESSABLE_ENTITY") => StatusCode::UNPROCESSABLE_ENTITY,
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            };
            return Response::builder()
                .status(status)
                .body(Body::from(msg))
                .unwrap();
        }
        let data = &body["data"]["previewLink"];
        let image = if data["image"].is_null() {
            Value::Null
        } else {
            json!({
                "id": data["image"]["id"],
                "media_type": data["image"]["mediaType"],
                "size": data["image"]["size"],
            })
        };
        let mapped = json!({
            "url": data["url"],
            "title": data["title"],
            "description": data["description"],
            "site": data["site"],
            "image": image,
        });
        Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, "application/json")
            .body(Body::from(mapped.to_string()))
            .unwrap()
    }

    async fn ask(&self, member: Option<&Member>, query: &str, body: Value) -> Response {
        let document = query.strip_prefix("?document=").unwrap_or("");
        let url = body["url"].as_str().unwrap_or("");
        self.preview_graphql(member, document, url, None).await
    }

    /// Asks for `url`'s preview in `document`.
    async fn preview(&self, member: &Member, document: DocumentId, url: &str) -> Response {
        self.preview_graphql(Some(member), &document.to_string(), url, None)
            .await
    }
}

fn graphql_request(
    member: Option<&Member>,
    content_type: Option<&str>,
    site: Option<&str>,
    body: String,
) -> Request<Body> {
    let mut request = Request::builder().method("POST").uri("/api/graphql");
    if let Some(member) = member {
        request = request.header(COOKIE, format!("session={}", member.token));
    }
    if let Some(content_type) = content_type {
        request = request.header(CONTENT_TYPE, content_type);
    }
    if let Some(site) = site {
        request = request.header("sec-fetch-site", site);
    }
    request.body(Body::from(body)).unwrap()
}

async fn body_bytes(response: Response) -> Bytes {
    to_bytes(response.into_body(), usize::MAX).await.unwrap()
}

async fn json_body(response: Response) -> Value {
    serde_json::from_slice(&body_bytes(response).await).unwrap()
}

// FR-UNFURL-001, FR-UNFURL-005, FR-UNFURL-031
#[tokio::test]
async fn a_preview_answers_the_page_and_keeps_its_image_as_a_blob_of_the_document() {
    let fetcher = FakeFetcher::answering(Ok(preview(Some(PNG), Some("An example"))));
    let workspace = Workspace::new(Some(fetcher.clone()));
    let alice = workspace.member("alice").await;
    let bob = workspace.member("bob").await;
    let page = workspace.page(&alice).await;
    workspace.grant(&bob, page, "viewer").await;

    let response = workspace
        .preview(&alice, page, "https://Example.com/path?q=1#section")
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    let answer = json_body(response).await;
    let id = answer["image"]["id"].as_str().unwrap().to_string();
    assert_eq!(
        answer,
        json!({
            "url": "https://example.com/path?q=1",
            "title": "Example Domain",
            "description": "An example",
            "site": "example.com",
            "image": { "id": id, "media_type": "image/png", "size": PNG.len() },
        })
    );
    // The fragment is dropped before the link is fetched.
    assert_eq!(fetcher.links(), ["https://example.com/path?q=1"]);

    // The thumbnail is a blob exactly as an upload for the page makes one:
    // the member owns it and the page is its first referrer.
    let digest = crate::auth::sha256_hex(PNG);
    let blobs = workspace.blob_documents().await;
    assert_eq!(blobs.len(), 1);
    assert_eq!(blobs[0].id.to_string(), id);
    assert_eq!(
        blobs[0].properties,
        json!({
            "content_type": "blob",
            "state": "stored",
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
            .get_relation(&SubjectId::user(alice.id), "document", &id)
            .await
            .unwrap()
            .as_deref(),
        Some("owner")
    );
    assert_eq!(workspace.files(), [digest]);

    // Whoever reads the page reads its thumbnail.
    let download = Request::builder()
        .uri(format!("/api/blobs/{id}"))
        .header(COOKIE, format!("session={}", bob.token))
        .body(Body::empty())
        .unwrap();
    let response = workspace.send(download).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body_bytes(response).await, PNG);
}

// FR-UNFURL-001, FR-UNFURL-030
#[tokio::test]
async fn a_preview_without_an_image_creates_nothing() {
    let fetcher = FakeFetcher::answering(Ok(preview(None, None)));
    let workspace = Workspace::new(Some(fetcher));
    let alice = workspace.member("alice").await;
    let page = workspace.page(&alice).await;

    let response = workspace
        .preview(&alice, page, "https://example.com/path")
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        json_body(response).await,
        json!({
            "url": "https://example.com/path",
            "title": "Example Domain",
            "description": null,
            "site": "example.com",
            "image": null,
        })
    );
    assert!(workspace.blob_documents().await.is_empty());
    assert!(workspace.files().is_empty());
}

// FR-UNFURL-002
#[tokio::test]
async fn a_request_without_a_session_is_refused() {
    let fetcher = FakeFetcher::answering(Ok(preview(Some(PNG), None)));
    let workspace = Workspace::new(Some(fetcher.clone()));
    let alice = workspace.member("alice").await;
    let page = workspace.page(&alice).await;

    let response = workspace
        .ask(
            None,
            &format!("?document={page}"),
            json!({ "url": "https://example.com/" }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(fetcher.links().is_empty());
}

// FR-UNFURL-004
#[tokio::test]
async fn requests_from_another_origin_are_refused() {
    let fetcher = FakeFetcher::answering(Ok(preview(None, None)));
    let workspace = Workspace::new(Some(fetcher.clone()));
    let alice = workspace.member("alice").await;
    let page = workspace.page(&alice).await;
    for site in ["same-site", "cross-site"] {
        let response = workspace
            .preview_graphql(
                Some(&alice),
                &page.to_string(),
                "https://example.com/",
                Some(site),
            )
            .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{site}");
    }
    assert!(fetcher.links().is_empty());
    for site in ["same-origin", "none"] {
        let response = workspace
            .preview_graphql(
                Some(&alice),
                &page.to_string(),
                "https://example.com/",
                Some(site),
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK, "{site}");
    }
}

// FR-UNFURL-003
#[tokio::test]
async fn the_document_must_be_one_the_member_writes() {
    let fetcher = FakeFetcher::answering(Ok(preview(Some(PNG), None)));
    let workspace = Workspace::new(Some(fetcher.clone()));
    let alice = workspace.member("alice").await;
    let bob = workspace.member("bob").await;
    let own = workspace.page(&alice).await;
    let shared = workspace.page(&bob).await;
    workspace.grant(&alice, shared, "viewer").await;
    let hidden = workspace.page(&bob).await;
    let trashed = workspace.page(&alice).await;
    workspace
        .state
        .dependencies
        .document_repository
        .delete_document(trashed, alice.id)
        .await
        .unwrap();

    let url = json!({ "url": "https://example.com/" });
    for (query, status) in [
        (String::new(), StatusCode::BAD_REQUEST),
        ("?document=".to_string(), StatusCode::BAD_REQUEST),
        ("?document=not-an-id".to_string(), StatusCode::BAD_REQUEST),
        (
            format!("?folder={PROJECTS_FOLDER}"),
            StatusCode::BAD_REQUEST,
        ),
        (format!("?document={shared}"), StatusCode::FORBIDDEN),
        // A trashed document is read-only.
        (format!("?document={trashed}"), StatusCode::FORBIDDEN),
        (format!("?document={hidden}"), StatusCode::NOT_FOUND),
        (
            format!("?document={}", DocumentId::new()),
            StatusCode::NOT_FOUND,
        ),
    ] {
        let response = workspace.ask(Some(&alice), &query, url.clone()).await;
        assert_eq!(response.status(), status, "{query}");
    }
    // Decided before anything is fetched.
    assert!(fetcher.links().is_empty());
    assert!(workspace.blob_documents().await.is_empty());

    let response = workspace
        .ask(Some(&alice), &format!("?document={own}"), url)
        .await;
    assert_eq!(response.status(), StatusCode::OK);
}

// FR-UNFURL-003, FR-UNFURL-031
#[tokio::test]
async fn access_is_decided_again_before_the_thumbnail_is_created() {
    let started = Arc::new(Notify::new());
    let proceed = Arc::new(Notify::new());
    let fetcher = Arc::new(FakeFetcher {
        answer: Ok(preview(Some(PNG), None)),
        links: Mutex::new(Vec::new()),
        gate: Some((started.clone(), proceed.clone())),
    });
    let workspace = Arc::new(Workspace::new(Some(fetcher)));
    let alice = workspace.member("alice").await;
    let page = workspace.page(&alice).await;

    let asking = {
        let workspace = workspace.clone();
        let alice = alice.clone();
        tokio::spawn(async move {
            workspace
                .preview(&alice, page, "https://example.com/")
                .await
        })
    };
    // While the page is fetched, the document goes to the trash and becomes
    // read-only.
    started.notified().await;
    workspace
        .state
        .dependencies
        .document_repository
        .delete_document(page, alice.id)
        .await
        .unwrap();
    proceed.notify_one();

    let response = asking.await.unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(workspace.blob_documents().await.is_empty());
}

// FR-UNFURL-005
#[tokio::test]
async fn bodies_that_are_not_a_previewable_link_are_refused() {
    let fetcher = FakeFetcher::answering(Ok(preview(None, None)));
    let workspace = Workspace::new(Some(fetcher.clone()));
    let alice = workspace.member("alice").await;
    let page = workspace.page(&alice).await;
    let valid_gql = json!({
        "query": "mutation($documentId: String!, $url: String!) { previewLink(documentId: $documentId, url: $url) { url } }",
        "variables": { "documentId": page.to_string(), "url": "https://example.com/" },
    })
    .to_string();

    for content_type in [
        None,
        Some("text/plain"),
        Some("application/x-www-form-urlencoded"),
    ] {
        let status = workspace
            .send(graphql_request(
                Some(&alice),
                content_type,
                None,
                valid_gql.clone(),
            ))
            .await
            .status();
        assert_eq!(
            status,
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "{content_type:?}"
        );
    }
    let too_long = format!("https://example.com/{}", "a".repeat(4096));
    for url in [
        "",
        "example.com",
        "http://example.com/",
        "javascript:alert(1)",
        "https://user:secret@example.com/",
        "https://localhost/",
        "https://127.0.0.1/",
        "https://[::1]/",
        "https://169.254.169.254/latest/meta-data/",
        "https://example.com:8443/",
        too_long.as_str(),
    ] {
        let status = workspace.preview(&alice, page, url).await.status();
        assert_eq!(status, StatusCode::BAD_REQUEST, "{url}");
    }
    assert!(fetcher.links().is_empty());

    // A charset on the media type is fine.
    assert_eq!(
        workspace
            .send(graphql_request(
                Some(&alice),
                Some("application/json; charset=utf-8"),
                None,
                valid_gql,
            ))
            .await
            .status(),
        StatusCode::OK
    );

    // Legacy REST /api/link-previews is removed (DR-0111).
    let legacy = workspace
        .send(
            Request::builder()
                .method("POST")
                .uri(format!("/api/link-previews?document={page}"))
                .header(COOKIE, format!("session={}", alice.token))
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({ "url": "https://example.com/" }).to_string(),
                ))
                .unwrap(),
        )
        .await;
    assert_eq!(legacy.status(), StatusCode::NOT_FOUND);
}

// FR-UNFURL-013
#[tokio::test]
async fn every_failure_answers_the_same_and_creates_nothing() {
    let mut answers = Vec::new();
    for reason in [
        LinkPreviewError::Address,
        LinkPreviewError::Unreachable,
        LinkPreviewError::Timeout,
        LinkPreviewError::Redirect,
        LinkPreviewError::Status,
        LinkPreviewError::NotHtml,
        LinkPreviewError::NoTitle,
    ] {
        let workspace = Workspace::new(Some(FakeFetcher::answering(Err(reason))));
        let alice = workspace.member("alice").await;
        let page = workspace.page(&alice).await;
        let response = workspace
            .preview(&alice, page, "https://example.com/")
            .await;
        assert_eq!(
            response.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "{reason:?}"
        );
        answers.push(body_bytes(response).await);
        assert!(workspace.blob_documents().await.is_empty());
        assert!(workspace.files().is_empty());
    }
    assert!(answers.windows(2).all(|pair| pair[0] == pair[1]));
}

// FR-UNFURL-032
#[tokio::test]
async fn a_thumbnail_whose_document_cannot_be_created_is_an_error() {
    let fetcher = FakeFetcher::answering(Ok(preview(Some(PNG), None)));
    let workspace = Workspace::build(Some(fetcher), true);
    let alice = workspace.member("alice").await;
    let page = workspace.page(&alice).await;

    let response = workspace
        .preview(&alice, page, "https://example.com/")
        .await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    // The message does not repeat the store's failure.
    let message = String::from_utf8(body_bytes(response).await.to_vec()).unwrap();
    assert!(!message.contains("database"), "{message}");
    assert!(workspace.blob_documents().await.is_empty());
}

// FR-UNFURL-040
#[tokio::test]
async fn the_endpoint_is_missing_while_previews_are_off() {
    let workspace = Workspace::new(None);
    let alice = workspace.member("alice").await;
    let page = workspace.page(&alice).await;

    let response = workspace
        .preview(&alice, page, "https://example.com/")
        .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let response = workspace
        .ask(
            None,
            &format!("?document={page}"),
            json!({ "url": "https://example.com/" }),
        )
        .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert!(workspace.blob_documents().await.is_empty());
}
