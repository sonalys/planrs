//! Single sign-on against a fake identity provider (`FR-OIDC` in
//! `oidc.spec.md`).
//!
//! The provider is a real HTTP server on a local port. It publishes discovery
//! metadata and a JWKS, checks the client secret and the PKCE verifier, and
//! signs RS256 ID tokens, so discovery, the code exchange, the signature and
//! claim checks, and userinfo all run as they do in production. The keys in
//! `testdata/` are throwaway test keys.

use super::events::{AccessEvent, access_subject_key, subscribe_access_events};
use super::router::{AppState, Dependencies, app_with_state};
use crate::{
    adapters::memory::{
        InMemoryAccessRepository, InMemoryDocumentBatchWriter, InMemoryDocumentRepository,
        InMemoryInvitationRepository, InMemoryOnboardingRepository, InMemorySessionRepository,
        InMemoryUserRepository,
    },
    ports::repository::{
        AccessRepository, DocumentId, InvitationId, InvitationRepository, OnboardingRepository,
        SubjectId, User, UserRepository,
    },
    services::oidc::{OidcConfig, OidcProvider},
};
use axum::{
    Form, Json, Router,
    body::{Body, to_bytes},
    extract::State,
    http::{
        HeaderMap, Request, StatusCode,
        header::{AUTHORIZATION, COOKIE, LOCATION, SET_COOKIE},
    },
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use openidconnect::{
    AccessToken, AdditionalClaims, IdToken, IdTokenClaims, JsonWebKeyId, PrivateSigningKey,
    core::{
        CoreGenderClaim, CoreJweContentEncryptionAlgorithm, CoreJwsSigningAlgorithm,
        CoreRsaPrivateSigningKey,
    },
    url::Url,
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};
use tower::ServiceExt;

const CLIENT_ID: &str = "planrs-test";
const CLIENT_SECRET: &str = "test-secret";
const REDIRECT_URL: &str = "https://planrs.test/api/auth/oidc/callback";
const KEY_A: &str = include_str!("testdata/oidc-test-key-a.pem");
const KEY_B: &str = include_str!("testdata/oidc-test-key-b.pem");

/// Any claim, so a test can put groups, names, and pictures in a token.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct TestClaims {
    #[serde(flatten)]
    extra: Map<String, Value>,
}

impl AdditionalClaims for TestClaims {}

type TestIdToken = IdToken<
    TestClaims,
    CoreGenderClaim,
    CoreJweContentEncryptionAlgorithm,
    CoreJwsSigningAlgorithm,
>;

fn signing_key(pem: &str, kid: &str) -> CoreRsaPrivateSigningKey {
    CoreRsaPrivateSigningKey::from_pem(pem, Some(JsonWebKeyId::new(kid.to_string()))).unwrap()
}

/// A change to an approved grant, to break one check at a time.
type Adjustment = Box<dyn FnOnce(&mut Grant)>;

/// What one authorization code will be redeemed for.
#[derive(Clone)]
struct Grant {
    /// Claims besides `iss`, `aud`, `exp`, `iat`, and `nonce`, which may also
    /// be given here to override them.
    claims: Value,
    nonce: String,
    challenge: String,
    /// Sign with this key instead of the published one.
    key: Option<(&'static str, &'static str)>,
    /// The userinfo answer; `None` answers with the token's `sub` only.
    userinfo: Option<(StatusCode, Value)>,
    /// Compute `at_hash` over this token instead of the one returned.
    at_hash_for: Option<String>,
}

struct ProviderState {
    issuer: String,
    /// The PEM and key id the JWKS publishes and tokens are signed with.
    published: Mutex<(&'static str, &'static str)>,
    grants: Mutex<HashMap<String, Grant>>,
    userinfo: Mutex<HashMap<String, (StatusCode, Value)>>,
    publish_userinfo: AtomicBool,
    discovery_down: AtomicBool,
    discoveries: AtomicUsize,
    token_requests: AtomicUsize,
}

async fn discovery(State(provider): State<Arc<ProviderState>>) -> Response {
    provider.discoveries.fetch_add(1, Ordering::SeqCst);
    if provider.discovery_down.load(Ordering::SeqCst) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let issuer = &provider.issuer;
    let mut metadata = json!({
        "issuer": issuer,
        "authorization_endpoint": format!("{issuer}/authorize"),
        "token_endpoint": format!("{issuer}/token"),
        "jwks_uri": format!("{issuer}/jwks"),
        "response_types_supported": ["code"],
        "subject_types_supported": ["public"],
        "id_token_signing_alg_values_supported": ["RS256"],
        "token_endpoint_auth_methods_supported": ["client_secret_basic"],
    });
    if provider.publish_userinfo.load(Ordering::SeqCst) {
        metadata["userinfo_endpoint"] = json!(format!("{issuer}/userinfo"));
    }
    Json(metadata).into_response()
}

async fn jwks(State(provider): State<Arc<ProviderState>>) -> Response {
    let (pem, kid) = *provider.published.lock().unwrap();
    let key = signing_key(pem, kid).as_verification_key();
    Json(json!({ "keys": [key] })).into_response()
}

async fn token(
    State(provider): State<Arc<ProviderState>>,
    headers: HeaderMap,
    Form(form): Form<HashMap<String, String>>,
) -> Response {
    provider.token_requests.fetch_add(1, Ordering::SeqCst);
    let basic = format!(
        "Basic {}",
        STANDARD.encode(format!("{CLIENT_ID}:{CLIENT_SECRET}"))
    );
    if headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        != Some(basic.as_str())
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "invalid_client" })),
        )
            .into_response();
    }
    let invalid_grant = || {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_grant" })),
        )
            .into_response()
    };
    let code = form.get("code").cloned().unwrap_or_default();
    let Some(grant) = provider.grants.lock().unwrap().remove(&code) else {
        return invalid_grant();
    };
    let verifier = form.get("code_verifier").cloned().unwrap_or_default();
    if URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())) != grant.challenge
        || form.get("redirect_uri").map(String::as_str) != Some(REDIRECT_URL)
        || form.get("grant_type").map(String::as_str) != Some("authorization_code")
    {
        return invalid_grant();
    }

    let now = chrono::Utc::now().timestamp();
    let mut claims = json!({
        "iss": provider.issuer,
        "aud": [CLIENT_ID],
        "exp": now + 300,
        "iat": now,
        "nonce": grant.nonce,
    });
    for (name, value) in grant.claims.as_object().unwrap() {
        claims[name] = value.clone();
    }
    let subject = claims["sub"].as_str().unwrap().to_string();
    let claims: IdTokenClaims<TestClaims, CoreGenderClaim> =
        serde_json::from_value(claims).unwrap();
    let (pem, kid) = grant
        .key
        .unwrap_or_else(|| *provider.published.lock().unwrap());
    let access_token = AccessToken::new(format!("access-{code}"));
    let hashed = grant
        .at_hash_for
        .map_or_else(|| access_token.clone(), AccessToken::new);
    let id_token = TestIdToken::new(
        claims,
        &signing_key(pem, kid),
        CoreJwsSigningAlgorithm::RsaSsaPkcs1V15Sha256,
        Some(&hashed),
        None,
    )
    .unwrap();
    provider.userinfo.lock().unwrap().insert(
        access_token.secret().clone(),
        grant
            .userinfo
            .unwrap_or_else(|| (StatusCode::OK, json!({ "sub": subject }))),
    );
    Json(json!({
        "access_token": access_token.secret(),
        "token_type": "Bearer",
        "expires_in": 300,
        "id_token": id_token.to_string(),
    }))
    .into_response()
}

async fn userinfo(State(provider): State<Arc<ProviderState>>, headers: HeaderMap) -> Response {
    let token = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or_default();
    match provider.userinfo.lock().unwrap().get(token) {
        Some((status, body)) => (*status, Json(body.clone())).into_response(),
        None => StatusCode::UNAUTHORIZED.into_response(),
    }
}

/// The outcome of a callback, as the browser sees it.
struct Outcome {
    status: StatusCode,
    location: String,
    cookies: Vec<String>,
}

impl Outcome {
    fn from_response(response: &Response) -> Self {
        Self {
            status: response.status(),
            location: response
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_string(),
            cookies: response
                .headers()
                .get_all(SET_COOKIE)
                .iter()
                .filter_map(|value| value.to_str().ok())
                .map(str::to_string)
                .collect(),
        }
    }

    /// The `name=value` of a cookie the response sets, if it sets it.
    fn cookie(&self, name: &str) -> Option<String> {
        self.cookies
            .iter()
            .find(|cookie| cookie.starts_with(&format!("{name}=")))
            .map(|cookie| cookie.split(';').next().unwrap().to_string())
    }

    /// The live session cookie, when the sign-in opened one.
    fn session(&self) -> Option<String> {
        self.cookie("session").filter(|cookie| cookie != "session=")
    }

    fn error(&self) -> Option<String> {
        let url = Url::parse(&format!("https://planrs.test{}", self.location)).unwrap();
        url.query_pairs()
            .find(|(name, _)| name == "sso_error")
            .map(|(_, value)| value.into_owned())
    }

    fn assert_refused(&self, code: &str) {
        assert_eq!(self.status, StatusCode::SEE_OTHER);
        assert_eq!(self.error().as_deref(), Some(code), "{}", self.location);
        assert_eq!(self.session(), None);
    }

    /// A refusal of the browser's own attempt also ends it (FR-OIDC-016).
    fn assert_refused_and_cleared(&self, code: &str) {
        self.assert_refused(code);
        assert_eq!(
            self.cookie("planrs_oidc").as_deref(),
            Some("planrs_oidc="),
            "the pending sign-in is cleared"
        );
    }

    fn assert_signed_in(&self) -> String {
        assert_eq!(self.status, StatusCode::SEE_OTHER, "{}", self.location);
        assert_eq!(self.error(), None, "{}", self.location);
        assert_eq!(self.cookie("planrs_oidc").as_deref(), Some("planrs_oidc="));
        self.session().expect("a session cookie")
    }
}

/// A started sign-in: what the browser holds after the login redirect.
struct Started {
    authorize: Url,
    pending_cookie: String,
}

impl Started {
    fn param(&self, name: &str) -> String {
        self.authorize
            .query_pairs()
            .find(|(key, _)| key == name)
            .map_or_default(|(_, value)| value.into_owned())
    }
}

struct Harness {
    state: Arc<AppState>,
    users: Arc<InMemoryUserRepository>,
    access: Arc<InMemoryAccessRepository>,
    onboarding: Arc<InMemoryOnboardingRepository>,
    invitations: Arc<InMemoryInvitationRepository>,
    provider: Arc<ProviderState>,
    next_code: AtomicUsize,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for Harness {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Harness {
    /// A planrs server with single sign-on configured by `settings` on top of
    /// the provider, the client, and the redirect URL.
    async fn start(settings: &[(&str, &str)]) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let issuer = format!("http://{}", listener.local_addr().unwrap());
        let provider = Arc::new(ProviderState {
            issuer: issuer.clone(),
            published: Mutex::new((KEY_A, "key-a")),
            grants: Mutex::new(HashMap::new()),
            userinfo: Mutex::new(HashMap::new()),
            publish_userinfo: AtomicBool::new(true),
            discovery_down: AtomicBool::new(false),
            discoveries: AtomicUsize::new(0),
            token_requests: AtomicUsize::new(0),
        });
        let routes = Router::new()
            .route("/.well-known/openid-configuration", get(discovery))
            .route("/jwks", get(jwks))
            .route("/token", post(token))
            .route("/userinfo", get(userinfo))
            .with_state(provider.clone());
        let server = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });

        let mut variables: HashMap<String, String> = [
            ("PLANRS_OIDC_ISSUER", issuer.as_str()),
            ("PLANRS_OIDC_CLIENT_ID", CLIENT_ID),
            ("PLANRS_OIDC_CLIENT_SECRET", CLIENT_SECRET),
            ("PLANRS_OIDC_REDIRECT_URL", REDIRECT_URL),
        ]
        .into_iter()
        .map(|(name, value)| (name.to_string(), value.to_string()))
        .collect();
        for (name, value) in settings {
            variables.insert((*name).to_string(), (*value).to_string());
        }
        let config = OidcConfig::from_lookup(|name| variables.get(name).cloned())
            .unwrap()
            .unwrap();

        let users = Arc::new(InMemoryUserRepository::new());
        let documents = Arc::new(InMemoryDocumentRepository::default());
        let access = Arc::new(InMemoryAccessRepository::sharing(&users));
        let onboarding = Arc::new(InMemoryOnboardingRepository::with_users(users.clone()));
        let invitations = Arc::new(InMemoryInvitationRepository::default());
        crate::services::seed::seed_groups(users.as_ref())
            .await
            .unwrap();
        let state = Arc::new(AppState::new(Dependencies {
            user_repository: users.clone(),
            document_repository: documents.clone(),
            session_repository: Arc::new(InMemorySessionRepository::with_users(users.clone())),
            access_repository: access.clone(),
            onboarding_repository: onboarding.clone(),
            invitation_repository: invitations.clone(),
            document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(
                documents,
                access.clone(),
            )),
            oidc: Some(Arc::new(OidcProvider::new(config).unwrap())),
            blob_store: super::tests::test_blob_store(),
            link_previews: None,
            plugins: None,
            themes: None,
            pool_demand: None,
        }));
        Self {
            state,
            users,
            access,
            onboarding,
            invitations,
            provider,
            next_code: AtomicUsize::new(0),
            server,
        }
    }

    fn app(&self) -> Router {
        app_with_state(self.state.clone())
    }

    /// Setup as the setup screen does it: the `root` administrator with a
    /// password, and the `admin` group grants.
    async fn finish_setup(&self) -> User {
        crate::services::seed::grant_admin_access(self.access.as_ref())
            .await
            .unwrap();
        let root = User::new(
            "root".to_string(),
            crate::services::password::hash_blocking("root-password").unwrap(),
        )
        .with_groups(["admin"]);
        assert!(self.onboarding.create_initial_admin(&root).await.unwrap());
        root
    }

    async fn get(&self, uri: &str, cookie: Option<&str>) -> Response {
        let mut request = Request::get(uri);
        if let Some(cookie) = cookie {
            request = request.header(COOKIE, cookie);
        }
        self.app()
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap()
    }

    async fn post_json(&self, uri: &str, body: &Value, cookie: Option<&str>) -> Response {
        let mut request = Request::post(uri).header("content-type", "application/json");
        if let Some(cookie) = cookie {
            request = request.header(COOKIE, cookie);
        }
        self.app()
            .oneshot(request.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap()
    }

    async fn json(response: Response) -> Value {
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap()
    }

    /// `GET /api/auth/oidc/login`, as the sign-in screen's button does.
    async fn start_sign_in(&self, return_route: Option<&str>) -> Started {
        let uri = match return_route {
            Some(route) => format!("/api/auth/oidc/login?return={}", url_encode(route)),
            None => "/api/auth/oidc/login".to_string(),
        };
        let response = self.get(&uri, None).await;
        let outcome = Outcome::from_response(&response);
        assert_eq!(
            outcome.status,
            StatusCode::SEE_OTHER,
            "{}",
            outcome.location
        );
        Started {
            authorize: Url::parse(&outcome.location).unwrap(),
            pending_cookie: outcome.cookie("planrs_oidc").expect("a pending sign-in"),
        }
    }

    /// The provider approves the sign-in with `claims`, adjusted by `grant`.
    fn approve(&self, started: &Started, claims: Value, grant: impl FnOnce(&mut Grant)) -> String {
        let code = format!("code-{}", self.next_code.fetch_add(1, Ordering::SeqCst));
        let mut approved = Grant {
            claims,
            nonce: started.param("nonce"),
            challenge: started.param("code_challenge"),
            key: None,
            userinfo: None,
            at_hash_for: None,
        };
        grant(&mut approved);
        self.provider
            .grants
            .lock()
            .unwrap()
            .insert(code.clone(), approved);
        code
    }

    async fn callback(&self, query: &str, cookie: Option<&str>) -> Outcome {
        let response = self
            .get(&format!("/api/auth/oidc/callback?{query}"), cookie)
            .await;
        Outcome::from_response(&response)
    }

    /// The whole round trip for one person.
    async fn sign_in_with(&self, claims: Value, grant: impl FnOnce(&mut Grant)) -> Outcome {
        let started = self.start_sign_in(Some("#/page/start")).await;
        let code = self.approve(&started, claims, grant);
        self.callback(
            &format!("code={code}&state={}", url_encode(&started.param("state"))),
            Some(&started.pending_cookie),
        )
        .await
    }

    async fn sign_in(&self, claims: Value) -> Outcome {
        self.sign_in_with(claims, |_| {}).await
    }

    async fn me(&self, session: &str) -> Value {
        let response = self
            .post_json(
                "/api/graphql",
                &json!({ "query": "{ me { id username groups firstName lastName avatarUrl } }" }),
                Some(session),
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        Self::json(response).await["data"]["me"].clone()
    }

    async fn user(&self, username: &str) -> Option<User> {
        self.users.get_user_by_username(username).await.unwrap()
    }

    async fn groups(&self) -> Vec<String> {
        self.users
            .list_groups()
            .await
            .unwrap()
            .into_iter()
            .map(|group| group.name)
            .collect()
    }
}

fn url_encode(value: &str) -> String {
    openidconnect::url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

fn person(sub: &str, username: &str) -> Value {
    json!({ "sub": sub, "preferred_username": username })
}

/// Records every log line as JSON, to read audit events back.
struct CapturedLogs(Arc<Mutex<Vec<u8>>>);

impl CapturedLogs {
    fn start() -> (Self, tracing::subscriber::DefaultGuard) {
        #[derive(Clone)]
        struct Writer(Arc<Mutex<Vec<u8>>>);
        impl std::io::Write for Writer {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let buffer = Arc::new(Mutex::new(Vec::new()));
        let writer = Writer(buffer.clone());
        let subscriber = tracing_subscriber::fmt()
            .json()
            .with_max_level(tracing::Level::INFO)
            .with_writer(move || writer.clone())
            .finish();
        (Self(buffer), tracing::subscriber::set_default(subscriber))
    }

    fn events(&self) -> Vec<Value> {
        String::from_utf8(self.0.lock().unwrap().clone())
            .unwrap()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .map(|line| line["fields"].clone())
            .collect()
    }

    fn has(&self, event: &str, field: &str, value: &str) -> bool {
        self.events()
            .iter()
            .any(|fields| fields["event"] == event && fields[field] == value)
    }
}

// FR-OIDC-001
#[tokio::test]
async fn without_a_provider_the_endpoints_are_missing_and_password_sign_in_is_offered() {
    let harness = Harness::start(&[]).await;
    let state = Arc::new(AppState::new(Dependencies {
        oidc: None,
        blob_store: super::tests::test_blob_store(),
        link_previews: None,
        plugins: None,
        ..clone_dependencies(&harness)
    }));
    let app = app_with_state(state);
    for uri in [
        "/api/auth/oidc/login",
        "/api/auth/oidc/callback?code=x&state=y",
    ] {
        let response = app
            .clone()
            .oneshot(Request::get(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{uri}");
    }
    let response = app
        .oneshot(
            Request::get("/api/auth/methods")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        Harness::json(response).await,
        json!({ "password": true, "oidc": null })
    );
}

fn clone_dependencies(harness: &Harness) -> Dependencies {
    let dependencies = &harness.state.dependencies;
    Dependencies {
        user_repository: dependencies.user_repository.clone(),
        document_repository: dependencies.document_repository.clone(),
        session_repository: dependencies.session_repository.clone(),
        access_repository: dependencies.access_repository.clone(),
        onboarding_repository: dependencies.onboarding_repository.clone(),
        invitation_repository: dependencies.invitation_repository.clone(),
        document_batch_writer: dependencies.document_batch_writer.clone(),
        oidc: dependencies.oidc.clone(),
        blob_store: dependencies.blob_store.clone(),
        link_previews: dependencies.link_previews.clone(),
        plugins: dependencies.plugins.clone(),
        themes: dependencies.themes.clone(),
        pool_demand: dependencies.pool_demand.clone(),
    }
}

// FR-OIDC-004, FR-OIDC-060
#[tokio::test]
async fn the_methods_name_the_provider_and_nothing_else() {
    let harness = Harness::start(&[
        ("PLANRS_OIDC_NAME", "Pocket ID"),
        ("PLANRS_OIDC_AUTO_REDIRECT", "true"),
    ])
    .await;
    let methods = Harness::json(harness.get("/api/auth/methods", None).await).await;
    assert_eq!(
        methods,
        json!({ "password": true, "oidc": { "name": "Pocket ID", "auto_redirect": true } })
    );

    let only_sso = Harness::start(&[("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "true")]).await;
    let methods = Harness::json(only_sso.get("/api/auth/methods", None).await).await;
    assert_eq!(
        methods,
        json!({ "password": false, "oidc": { "name": "SSO", "auto_redirect": false } })
    );
}

// FR-OIDC-010, FR-OIDC-011
#[tokio::test]
async fn login_sends_the_browser_to_the_provider_with_pkce_state_and_nonce() {
    let harness = Harness::start(&[("PLANRS_OIDC_SCOPES", "profile email groups")]).await;
    harness.finish_setup().await;

    let started = harness.start_sign_in(Some("#/page/abc")).await;
    assert_eq!(
        started.authorize.as_str().split('?').next().unwrap(),
        format!("{}/authorize", harness.provider.issuer)
    );
    assert_eq!(started.param("response_type"), "code");
    assert_eq!(started.param("client_id"), CLIENT_ID);
    assert_eq!(started.param("redirect_uri"), REDIRECT_URL);
    assert_eq!(started.param("scope"), "openid profile email groups");
    assert_eq!(started.param("code_challenge_method"), "S256");
    assert!(started.param("code_challenge").len() >= 43);
    assert!(started.param("state").len() >= 16);
    assert!(started.param("nonce").len() >= 16);

    let again = harness.start_sign_in(None).await;
    assert_ne!(again.param("state"), started.param("state"));
    assert_ne!(again.param("nonce"), started.param("nonce"));

    let response = harness
        .get("/api/auth/oidc/login?return=%23%2Fpage%2Fabc", None)
        .await;
    let cookie = Outcome::from_response(&response)
        .cookies
        .into_iter()
        .find(|cookie| cookie.starts_with("planrs_oidc="))
        .unwrap();
    for attribute in [
        "HttpOnly",
        "SameSite=Lax",
        "Path=/api/auth/oidc",
        "Max-Age=600",
        "Secure",
    ] {
        assert!(cookie.contains(attribute), "{cookie} lacks {attribute}");
    }

    // The return route survives the round trip; anything else becomes `#/`.
    let outcome = harness.sign_in_with(person("ada-1", "ada"), |_| {}).await;
    outcome.assert_refused("not_allowed");
    assert_eq!(outcome.location, "/?sso_error=not_allowed#/page/start");
    let started = harness
        .start_sign_in(Some("https://evil.example.com/"))
        .await;
    let code = harness.approve(&started, person("ada-1", "ada"), |_| {});
    let outcome = harness
        .callback(
            &format!("code={code}&state={}", started.param("state")),
            Some(&started.pending_cookie),
        )
        .await;
    assert_eq!(outcome.location, "/?sso_error=not_allowed#/");
}

// FR-OIDC-015, FR-OIDC-018, FR-OIDC-021, FR-OIDC-024, FR-OIDC-033,
// FR-OIDC-050, FR-OIDC-052
#[tokio::test]
async fn a_new_identity_gets_a_member_account_when_new_users_are_allowed() {
    let harness = Harness::start(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "true")]).await;
    harness.finish_setup().await;
    let (logs, _guard) = CapturedLogs::start();

    let outcome = harness
        .sign_in(json!({
            "sub": "ada-1",
            "preferred_username": "ada.lovelace",
            "given_name": "Ada",
            "family_name": "Lovelace",
            "picture": "https://id.example.com/ada.png",
        }))
        .await;
    let session = outcome.assert_signed_in();
    assert_eq!(outcome.location, "/#/page/start");
    let session_cookie = outcome
        .cookies
        .iter()
        .find(|cookie| cookie.starts_with("session="))
        .unwrap();
    assert!(session_cookie.contains("HttpOnly; SameSite=Lax; Path=/; Max-Age=34560000"));

    let ada = harness.user("ada_lovelace").await.expect("the new account");
    assert_eq!(ada.groups, ["member"]);
    assert_eq!(ada.profile.first_name.as_deref(), Some("Ada"));
    assert_eq!(ada.profile.last_name.as_deref(), Some("Lovelace"));
    assert_eq!(
        ada.profile.avatar_url.as_deref(),
        Some("https://id.example.com/ada.png")
    );
    // Like every new member, Ada can read the workspace tree.
    assert_eq!(
        harness
            .access
            .get_relation(
                &SubjectId::user(ada.id),
                "folder",
                crate::services::seed::WORKSPACE_FOLDER
            )
            .await
            .unwrap()
            .as_deref(),
        Some("viewer")
    );

    let me = harness.me(&session).await;
    assert_eq!(
        me,
        json!({
            "id": ada.id.to_string(),
            "username": "ada_lovelace",
            "groups": ["member"],
            "firstName": "Ada",
            "lastName": "Lovelace",
            "avatarUrl": "https://id.example.com/ada.png",
        })
    );

    // FR-OIDC-024: no password opens the account.
    for password in ["", "root-password", ada.password_hash.as_str()] {
        let response = harness
            .post_json(
                "/api/login",
                &json!({ "username": "ada_lovelace", "password": password }),
                None,
            )
            .await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    assert!(logs.has("auth.login_succeeded", "method", "oidc"));
    assert!(logs.has("user.created", "reason", "oidc"));
}

// FR-OIDC-020, FR-OIDC-050, FR-OIDC-052
#[tokio::test]
async fn a_linked_identity_returns_to_its_account_and_the_provider_keeps_the_profile() {
    let harness = Harness::start(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "true")]).await;
    let root = harness.finish_setup().await;
    harness
        .sign_in(json!({
            "sub": "ada-1",
            "preferred_username": "ada",
            "given_name": "Ada",
            "picture": "https://id.example.com/ada.png",
        }))
        .await
        .assert_signed_in();
    let ada = harness.user("ada").await.unwrap();

    // Renamed in planrs, and at the provider: the identity still finds her.
    harness
        .users
        .update_user(&crate::ports::repository::UserSummary {
            username: "countess".to_string(),
            ..ada.summary()
        })
        .await
        .unwrap();
    let outcome = harness
        .sign_in(json!({
            "sub": "ada-1",
            "preferred_username": "ada.byron",
            "given_name": "Augusta",
            "family_name": "King",
        }))
        .await;
    let session = outcome.assert_signed_in();
    let me = harness.me(&session).await;
    assert_eq!(me["id"], ada.id.to_string());
    assert_eq!(me["username"], "countess");
    // The provider's latest word, and no picture any more.
    assert_eq!(me["firstName"], "Augusta");
    assert_eq!(me["lastName"], "King");
    assert_eq!(me["avatarUrl"], Value::Null);
    assert_eq!(harness.users.list_users().await.unwrap().len(), 2);

    // The directory and the administrator's list carry the profile too.
    let root_session = {
        let response = harness
            .post_json(
                "/api/login",
                &json!({ "username": "root", "password": "root-password" }),
                None,
            )
            .await;
        Outcome::from_response(&response).session().unwrap()
    };
    let directory = harness
        .post_json(
            "/api/graphql",
            &json!({ "query": "{ users { id firstName lastName avatarUrl } }" }),
            Some(&root_session),
        )
        .await;
    let directory = Harness::json(directory).await;
    let entry = directory["data"]["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|user| user["id"] == ada.id.to_string())
        .cloned()
        .unwrap();
    assert_eq!(
        entry,
        json!({ "id": ada.id.to_string(), "firstName": "Augusta", "lastName": "King", "avatarUrl": null })
    );
    let root_entry = directory["data"]["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|user| user["id"] == root.id.to_string())
        .cloned()
        .unwrap();
    assert_eq!(root_entry["firstName"], Value::Null);
    assert_eq!(root_entry["lastName"], Value::Null);
    assert_eq!(root_entry["avatarUrl"], Value::Null);
}

// FR-OIDC-022
#[tokio::test]
async fn a_new_identity_is_refused_unless_new_users_are_allowed() {
    let harness = Harness::start(&[]).await;
    harness.finish_setup().await;
    let (logs, _guard) = CapturedLogs::start();
    harness
        .sign_in(person("ada-1", "ada"))
        .await
        .assert_refused_and_cleared("not_allowed");
    assert!(harness.user("ada").await.is_none());
    assert!(logs.has("auth.login_failed", "reason", "not_allowed"));
}

// FR-OIDC-023
#[tokio::test]
async fn an_existing_username_is_linked_only_when_the_operator_opts_in() {
    let refusing = Harness::start(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "true")]).await;
    let root = refusing.finish_setup().await;
    refusing
        .sign_in(person("root-at-idp", "root"))
        .await
        .assert_refused("username_taken");
    assert_eq!(refusing.users.list_users().await.unwrap().len(), 1);

    let linking = Harness::start(&[("PLANRS_OIDC_LINK_EXISTING_USERS", "true")]).await;
    let root_two = linking.finish_setup().await;
    let (logs, _guard) = CapturedLogs::start();
    let session = linking
        .sign_in(person("root-at-idp", "root"))
        .await
        .assert_signed_in();
    assert_eq!(linking.me(&session).await["id"], root_two.id.to_string());
    assert!(logs.has("user.identity_linked", "username", "root"));
    // A second identity from the same provider cannot take the account too.
    linking
        .sign_in(person("impostor", "root"))
        .await
        .assert_refused("username_taken");
    // The first one keeps working, also under a new username.
    let session = linking
        .sign_in(person("root-at-idp", "someone-else"))
        .await
        .assert_signed_in();
    assert_eq!(linking.me(&session).await["id"], root_two.id.to_string());
    drop(root);
}

// FR-OIDC-025
#[tokio::test]
async fn a_deleted_account_leaves_its_identity_free() {
    let harness = Harness::start(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "true")]).await;
    let root = harness.finish_setup().await;
    harness
        .sign_in(person("ada-1", "ada"))
        .await
        .assert_signed_in();
    let first = harness.user("ada").await.unwrap();
    assert!(
        harness
            .users
            .soft_delete_user(first.id, root.id)
            .await
            .unwrap()
    );

    let session = harness
        .sign_in(person("ada-1", "ada"))
        .await
        .assert_signed_in();
    let second = harness.user("ada").await.unwrap();
    assert_ne!(second.id, first.id);
    assert_eq!(harness.me(&session).await["id"], second.id.to_string());
}

// FR-OIDC-012, FR-OIDC-016
#[tokio::test]
async fn a_callback_without_its_pending_sign_in_never_reaches_the_provider() {
    let harness = Harness::start(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "true")]).await;
    harness.finish_setup().await;
    let started = harness.start_sign_in(Some("#/page/x")).await;
    let code = harness.approve(&started, person("ada-1", "ada"), |_| {});
    let state = started.param("state");

    // No cookie: the browser did not start this sign-in.
    let outcome = harness
        .callback(&format!("code={code}&state={state}"), None)
        .await;
    outcome.assert_refused("expired");
    assert_eq!(outcome.location, "/?sso_error=expired#/");
    // Another sign-in's state.
    harness
        .callback(
            &format!("code={code}&state=forged"),
            Some(&started.pending_cookie),
        )
        .await
        .assert_refused("expired");
    harness
        .callback(&format!("code={code}"), Some(&started.pending_cookie))
        .await
        .assert_refused("expired");
    // A pending sign-in older than ten minutes.
    let expired_cookie = {
        let value = started.pending_cookie.trim_start_matches("planrs_oidc=");
        let mut pending: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(value).unwrap()).unwrap();
        pending["created"] = json!(chrono::Utc::now().timestamp() - 601);
        format!(
            "planrs_oidc={}",
            URL_SAFE_NO_PAD.encode(pending.to_string())
        )
    };
    harness
        .callback(&format!("code={code}&state={state}"), Some(&expired_cookie))
        .await
        .assert_refused_and_cleared("expired");
    assert_eq!(harness.provider.token_requests.load(Ordering::SeqCst), 0);

    // The genuine callback still works.
    harness
        .callback(
            &format!("code={code}&state={state}"),
            Some(&started.pending_cookie),
        )
        .await
        .assert_signed_in();
}

// FR-OIDC-016
#[tokio::test]
async fn provider_errors_come_back_as_codes() {
    let harness = Harness::start(&[]).await;
    harness.finish_setup().await;
    let started = harness.start_sign_in(Some("#/page/x")).await;
    let state = started.param("state");
    let outcome = harness
        .callback(
            &format!("error=access_denied&state={state}"),
            Some(&started.pending_cookie),
        )
        .await;
    outcome.assert_refused_and_cleared("cancelled");
    assert_eq!(outcome.location, "/?sso_error=cancelled#/page/x");
    harness
        .callback(
            &format!("error=temporarily_unavailable&error_description=%0Aoops&state={state}"),
            Some(&started.pending_cookie),
        )
        .await
        .assert_refused("provider");
    // A code the provider does not know.
    harness
        .callback(
            &format!("code=unknown&state={state}"),
            Some(&started.pending_cookie),
        )
        .await
        .assert_refused("provider");
}

// FR-OIDC-013
#[tokio::test]
async fn an_id_token_that_does_not_verify_opens_no_session() {
    let harness = Harness::start(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "true")]).await;
    harness.finish_setup().await;
    let cases: Vec<(&str, Adjustment)> = vec![
        (
            "another sign-in's nonce",
            Box::new(|grant| grant.nonce = "replayed".to_string()),
        ),
        (
            "a signature by another key under the published key id",
            Box::new(|grant| grant.key = Some((KEY_B, "key-a"))),
        ),
        (
            "a key the provider never published",
            Box::new(|grant| grant.key = Some((KEY_B, "key-unknown"))),
        ),
        (
            "another client's token",
            Box::new(|grant| grant.claims["aud"] = json!(["someone-else"])),
        ),
        (
            "another issuer",
            Box::new(|grant| grant.claims["iss"] = json!("https://evil.example.com")),
        ),
        (
            "an expired token",
            Box::new(|grant| {
                grant.claims["exp"] = json!(chrono::Utc::now().timestamp() - 3600);
            }),
        ),
        (
            "an access token the ID token was not issued with",
            Box::new(|grant| grant.at_hash_for = Some("someone-elses-token".to_string())),
        ),
    ];
    for (case, adjust) in cases {
        let outcome = harness
            .sign_in_with(person("mallory", "mallory"), adjust)
            .await;
        assert_eq!(outcome.error().as_deref(), Some("provider"), "{case}");
        assert_eq!(outcome.session(), None, "{case}");
    }
    assert!(harness.user("mallory").await.is_none());
}

// FR-OIDC-013, FR-OIDC-003
#[tokio::test]
async fn a_rotated_signing_key_is_picked_up_by_rediscovery() {
    let harness = Harness::start(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "true")]).await;
    harness.finish_setup().await;
    harness
        .sign_in(person("ada-1", "ada"))
        .await
        .assert_signed_in();
    let discoveries = harness.provider.discoveries.load(Ordering::SeqCst);
    *harness.provider.published.lock().unwrap() = (KEY_B, "key-b");
    harness
        .sign_in(person("ada-1", "ada"))
        .await
        .assert_signed_in();
    assert_eq!(
        harness.provider.discoveries.load(Ordering::SeqCst),
        discoveries + 1
    );
}

// FR-OIDC-003
#[tokio::test]
async fn an_unreachable_provider_fails_the_attempt_and_the_next_one_retries() {
    let harness = Harness::start(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "true")]).await;
    harness.finish_setup().await;
    harness
        .provider
        .discovery_down
        .store(true, Ordering::SeqCst);
    let response = harness
        .get("/api/auth/oidc/login?return=%23%2Fpage%2Fx", None)
        .await;
    let outcome = Outcome::from_response(&response);
    outcome.assert_refused("provider");
    assert_eq!(outcome.location, "/?sso_error=provider#/page/x");

    harness
        .provider
        .discovery_down
        .store(false, Ordering::SeqCst);
    harness
        .sign_in(person("ada-1", "ada"))
        .await
        .assert_signed_in();
}

// FR-OIDC-014, FR-OIDC-030
#[tokio::test]
async fn userinfo_fills_missing_claims_and_must_be_about_the_same_person() {
    let harness = Harness::start(&[
        ("PLANRS_OIDC_ALLOW_NEW_USERS", "true"),
        ("PLANRS_OIDC_GROUP_SYNC", "true"),
    ])
    .await;
    harness.finish_setup().await;

    // The ID token has no groups or names; userinfo does.
    harness
        .sign_in_with(
            json!({ "sub": "ada-1", "preferred_username": "ada" }),
            |grant| {
                grant.userinfo = Some((
                    StatusCode::OK,
                    json!({
                        "sub": "ada-1",
                        "preferred_username": "not-used",
                        "groups": ["engineering"],
                        "given_name": "Ada",
                    }),
                ));
            },
        )
        .await
        .assert_signed_in();
    let ada = harness.user("ada").await.unwrap();
    assert_eq!(ada.groups, ["engineering"]);
    assert_eq!(ada.profile.first_name.as_deref(), Some("Ada"));

    // A failing userinfo request must not sign in with fewer groups.
    harness
        .sign_in_with(
            json!({ "sub": "ada-1", "preferred_username": "ada" }),
            |grant| {
                grant.userinfo = Some((StatusCode::INTERNAL_SERVER_ERROR, json!({})));
            },
        )
        .await
        .assert_refused("provider");
    harness
        .sign_in_with(
            json!({ "sub": "ada-1", "preferred_username": "ada" }),
            |grant| {
                grant.userinfo =
                    Some((StatusCode::OK, json!({ "sub": "bob", "groups": ["admin"] })));
            },
        )
        .await
        .assert_refused("provider");
    assert_eq!(harness.user("ada").await.unwrap().groups, ["engineering"]);

    // Without a userinfo endpoint the ID token is all there is.
    harness
        .provider
        .publish_userinfo
        .store(false, Ordering::SeqCst);
    let fresh = Harness::start(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "true")]).await;
    fresh.finish_setup().await;
    fresh
        .provider
        .publish_userinfo
        .store(false, Ordering::SeqCst);
    fresh
        .sign_in(person("bob-1", "bob"))
        .await
        .assert_signed_in();
}

// FR-OIDC-030, FR-OIDC-031, FR-OIDC-032, FR-OIDC-033, FR-OIDC-034,
// FR-OIDC-036
#[tokio::test]
async fn groups_sync_all_resolved_groups_and_create_missing_custom_groups() {
    let harness = Harness::start(&[
        ("PLANRS_OIDC_ALLOW_NEW_USERS", "true"),
        ("PLANRS_OIDC_GROUP_SYNC", "true"),
        ("PLANRS_OIDC_GROUP_MAP", "Admins=admin, Everyone="),
    ])
    .await;
    harness.finish_setup().await;
    let (logs, _guard) = CapturedLogs::start();

    // Unmapped valid names become workspace groups; `Ops Team` is invalid and
    // `Everyone` is ignored via the map. Both `engineering` and `design` apply.
    harness
        .sign_in(json!({
            "sub": "ada-1",
            "preferred_username": "ada",
            "groups": ["Everyone", "Ops Team", "engineering", "Design"],
        }))
        .await
        .assert_signed_in();
    let ada = harness.user("ada").await.unwrap();
    assert_eq!(ada.groups, ["design", "engineering"]);
    let groups = harness.groups().await;
    assert!(groups.contains(&"engineering".to_string()));
    assert!(groups.contains(&"design".to_string()));
    assert!(logs.has("group.created", "group", "engineering"));
    assert!(logs.has("group.created", "group", "design"));

    // Adding an explicitly mapped `admin` group preserves her other groups too,
    // and revokes open connections so they reconnect with the new group set.
    let mut revoked =
        subscribe_access_events(&harness.state, access_subject_key(&SubjectId::user(ada.id)));
    harness
        .sign_in(json!({
            "sub": "ada-1",
            "preferred_username": "ada",
            "groups": ["engineering", "Admins"],
        }))
        .await
        .assert_signed_in();
    assert_eq!(
        harness.user("ada").await.unwrap().groups,
        ["admin", "engineering"]
    );
    assert!(matches!(
        revoked.try_recv(),
        Ok(AccessEvent::Revoked { keep_session: None })
    ));
    assert!(logs.has("user.updated", "reason", "oidc_group_sync"));

    // Unmapped `admin` / `Admin` never grants built-in `admin` (FR-OIDC-031).
    harness
        .sign_in(json!({
            "sub": "ada-1",
            "preferred_username": "ada",
            "groups": ["admin", "Admin", "engineering"],
        }))
        .await
        .assert_signed_in();
    assert_eq!(harness.user("ada").await.unwrap().groups, ["engineering"]);

    // No usable group: falls back to the default group (`member`).
    harness
        .sign_in(json!({ "sub": "ada-1", "preferred_username": "ada", "groups": [] }))
        .await
        .assert_signed_in();
    assert_eq!(harness.user("ada").await.unwrap().groups, ["member"]);
    // The same group set again changes nothing and ends no connection.
    let mut quiet =
        subscribe_access_events(&harness.state, access_subject_key(&SubjectId::user(ada.id)));
    harness
        .sign_in(json!({ "sub": "ada-1", "preferred_username": "ada" }))
        .await
        .assert_signed_in();
    assert!(quiet.try_recv().is_err());
}

// FR-OIDC-035
#[tokio::test]
async fn group_sync_never_removes_the_last_administrator() {
    let harness = Harness::start(&[
        ("PLANRS_OIDC_GROUP_SYNC", "true"),
        ("PLANRS_OIDC_LINK_EXISTING_USERS", "true"),
    ])
    .await;
    let root = harness.finish_setup().await;
    let (logs, _guard) = CapturedLogs::start();
    let session = harness
        .sign_in(json!({ "sub": "root-1", "preferred_username": "root", "groups": [] }))
        .await
        .assert_signed_in();
    assert_eq!(harness.me(&session).await["id"], root.id.to_string());
    assert_eq!(harness.user("root").await.unwrap().groups, ["admin"]);
    assert!(logs.has("user.group_sync_skipped", "reason", "last_administrator"));
}

// FR-OIDC-037
#[tokio::test]
async fn without_group_sync_groups_are_left_alone() {
    let harness = Harness::start(&[
        ("PLANRS_OIDC_ALLOW_NEW_USERS", "true"),
        ("PLANRS_OIDC_DEFAULT_GROUP", "guest"),
    ])
    .await;
    harness.finish_setup().await;
    harness
        .sign_in(json!({ "sub": "ada-1", "preferred_username": "ada", "groups": ["admin"] }))
        .await
        .assert_signed_in();
    let ada = harness.user("ada").await.unwrap();
    // A new account gets the default group, created when missing.
    assert_eq!(ada.groups, ["guest"]);
    assert!(harness.groups().await.contains(&"guest".to_string()));
    harness
        .users
        .update_user(&crate::ports::repository::UserSummary {
            groups: vec!["member".to_string()],
            ..ada.summary()
        })
        .await
        .unwrap();
    harness
        .sign_in(json!({ "sub": "ada-1", "preferred_username": "ada", "groups": ["admin"] }))
        .await
        .assert_signed_in();
    assert_eq!(harness.user("ada").await.unwrap().groups, ["member"]);
}

// FR-OIDC-017
#[tokio::test]
async fn single_sign_on_waits_for_setup_while_passwords_are_on() {
    let harness = Harness::start(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "true")]).await;
    let response = harness
        .get("/api/auth/oidc/login?return=%23%2F", None)
        .await;
    Outcome::from_response(&response).assert_refused("setup_required");
    assert!(harness.users.list_users().await.unwrap().is_empty());
}

// FR-OIDC-060, FR-OIDC-061
#[tokio::test]
async fn with_password_sign_in_disabled_no_password_is_accepted() {
    let harness = Harness::start(&[("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "true")]).await;
    let root = harness.finish_setup().await;

    let mut answers = Vec::new();
    for (username, password) in [("root", "root-password"), ("ghost", "anything")] {
        let response = harness
            .post_json(
                "/api/login",
                &json!({ "username": username, "password": password }),
                None,
            )
            .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(response.headers().get(SET_COOKIE).is_none());
        answers.push(to_bytes(response.into_body(), usize::MAX).await.unwrap());
    }
    assert_eq!(answers[0], answers[1]);

    let response = harness
        .post_json(
            "/api/setup",
            &json!({ "username": "second", "password": "a-password" }),
            None,
        )
        .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);

    let code = "invitation-code";
    harness
        .invitations
        .create_invitation(
            InvitationId::new(),
            &super::invitations::hash_invitation_code(code),
            &["member".to_string()],
            None,
            false,
            root.id,
            chrono::Utc::now() + chrono::Duration::days(1),
        )
        .await
        .unwrap();
    let response = harness
        .post_json(
            &format!("/api/invitations/code/{code}/accept"),
            &json!({ "username": "joiner", "password": "a-password" }),
            None,
        )
        .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(harness.user("joiner").await.is_none());
}

// FR-OIDC-062
#[tokio::test]
async fn with_password_sign_in_disabled_the_first_sign_in_sets_up_the_workspace() {
    let harness = Harness::start(&[("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "true")]).await;
    // Two people start at the same time; neither is allowed in as a new user.
    let first = harness.start_sign_in(None).await;
    let second = harness.start_sign_in(None).await;
    let first_code = harness.approve(
        &first,
        json!({ "sub": "ada-1", "preferred_username": "ada", "given_name": "Ada" }),
        |_| {},
    );
    let second_code = harness.approve(&second, person("bob-1", "bob"), |_| {});
    let first_query = format!("code={first_code}&state={}", first.param("state"));
    let second_query = format!("code={second_code}&state={}", second.param("state"));
    let (one, two) = tokio::join!(
        harness.callback(&first_query, Some(&first.pending_cookie)),
        harness.callback(&second_query, Some(&second.pending_cookie)),
    );
    let outcomes = [one, two];
    let winners = outcomes
        .iter()
        .filter(|outcome| outcome.session().is_some())
        .count();
    assert_eq!(winners, 1);
    assert!(
        outcomes
            .iter()
            .any(|outcome| outcome.error().as_deref() == Some("not_allowed"))
    );

    let users = harness.users.list_users().await.unwrap();
    assert_eq!(users.len(), 1);
    assert_eq!(users[0].groups, ["admin"]);
    assert!(harness.onboarding.is_onboarding_complete().await.unwrap());
    // The starting administrator grants exist (FR-WORKSPACE-003).
    assert_eq!(
        harness
            .access
            .get_relation(
                &SubjectId::group("admin"),
                "system",
                crate::auth::WORKSPACE_SYSTEM
            )
            .await
            .unwrap()
            .as_deref(),
        Some("admin")
    );
    // The administrator comes back through the same identity.
    let winner = users[0].username.clone();
    let sub = if winner == "ada" { "ada-1" } else { "bob-1" };
    let session = harness
        .sign_in(person(sub, "renamed-at-idp"))
        .await
        .assert_signed_in();
    let me = harness.me(&session).await;
    assert_eq!(me["username"], winner);
    assert_eq!(me["groups"], json!(["admin"]));
}

fn pending_with(cookie: &str, change: impl FnOnce(&mut Value)) -> String {
    let value = cookie.trim_start_matches("planrs_oidc=");
    let mut pending: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(value).unwrap()).unwrap();
    change(&mut pending);
    format!(
        "planrs_oidc={}",
        URL_SAFE_NO_PAD.encode(pending.to_string())
    )
}

// FR-OIDC-011
#[tokio::test]
async fn the_return_route_is_checked_again_when_it_comes_back() {
    let harness = Harness::start(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "true")]).await;
    harness.finish_setup().await;
    for (tampered, expected) in [
        ("//evil.example.com", "/#/"),
        ("/\\evil.example.com", "/#/"),
        ("#/página/ü", "/#/p%C3%A1gina/%C3%BC"),
    ] {
        let started = harness.start_sign_in(Some("#/page/x")).await;
        let code = harness.approve(&started, person("ada-1", "ada"), |_| {});
        let cookie = pending_with(&started.pending_cookie, |pending| {
            pending["return"] = json!(tampered);
        });
        let outcome = harness
            .callback(
                &format!("code={code}&state={}", started.param("state")),
                Some(&cookie),
            )
            .await;
        outcome.assert_signed_in();
        assert_eq!(outcome.location, expected, "{tampered:?}");
    }
    // A route too long to keep in the cookie is dropped rather than the
    // cookie itself.
    let long = format!("#/{}", "\"".repeat(1500));
    let started = harness.start_sign_in(Some(&long)).await;
    assert!(started.pending_cookie.len() < 4000);
}

// FR-OIDC-012, FR-OIDC-016
#[tokio::test]
async fn a_forged_callback_neither_cancels_nor_clears_an_attempt() {
    let harness = Harness::start(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "true")]).await;
    harness.finish_setup().await;
    let started = harness.start_sign_in(Some("#/page/x")).await;
    let forged = harness
        .callback(
            "error=access_denied&state=forged",
            Some(&started.pending_cookie),
        )
        .await;
    assert_eq!(forged.error().as_deref(), Some("expired"));
    assert_eq!(forged.cookie("planrs_oidc"), None, "the attempt is kept");
    let code = harness.approve(&started, person("ada-1", "ada"), |_| {});
    harness
        .callback(
            &format!("code={code}&state={}", started.param("state")),
            Some(&started.pending_cookie),
        )
        .await
        .assert_signed_in();
}

// FR-OIDC-021, FR-OIDC-023
#[tokio::test]
async fn only_an_exact_username_links_and_adjusted_names_get_a_suffix() {
    let harness = Harness::start(&[
        ("PLANRS_OIDC_ALLOW_NEW_USERS", "true"),
        ("PLANRS_OIDC_LINK_EXISTING_USERS", "true"),
    ])
    .await;
    harness.finish_setup().await;
    let existing = User::new("ada_l".to_string(), "x".to_string());
    harness.users.create_user(&existing).await.unwrap();

    // `ada.l` had to change to fit: it is someone else, with a suffix.
    let session = harness
        .sign_in(person("dotted", "ada.l"))
        .await
        .assert_signed_in();
    let me = harness.me(&session).await;
    assert_ne!(me["id"], existing.id.to_string());
    let suffixed = me["username"].as_str().unwrap().to_string();
    assert!(suffixed.starts_with("ada_l-") && suffixed.len() == "ada_l-".len() + 6);

    // The exact name links to the existing account.
    let session = harness
        .sign_in(person("exact", "ada_l"))
        .await
        .assert_signed_in();
    assert_eq!(harness.me(&session).await["id"], existing.id.to_string());

    // A name from the `email` fallback never links either.
    let bob = User::new("bob".to_string(), "x".to_string());
    harness.users.create_user(&bob).await.unwrap();
    let session = harness
        .sign_in(json!({ "sub": "bob-mail", "email": "bob" }))
        .await
        .assert_signed_in();
    assert_ne!(harness.me(&session).await["id"], bob.id.to_string());
}

// FR-OIDC-031
#[tokio::test]
async fn a_provider_group_named_admin_grants_nothing_without_an_explicit_map() {
    let harness = Harness::start(&[
        ("PLANRS_OIDC_ALLOW_NEW_USERS", "true"),
        ("PLANRS_OIDC_GROUP_SYNC", "true"),
    ])
    .await;
    harness.finish_setup().await;
    harness
        .sign_in(json!({ "sub": "eve-1", "preferred_username": "eve", "groups": ["admin"] }))
        .await
        .assert_signed_in();
    assert_eq!(harness.user("eve").await.unwrap().groups, ["member"]);
}

// FR-OIDC-030, FR-OIDC-031, FR-OIDC-032, FR-OIDC-034, FR-OIDC-036, FR-MEMBER-013
#[tokio::test]
async fn synced_groups_drive_rebac_admin_and_multi_group_document_access() {
    let harness = Harness::start(&[
        ("PLANRS_OIDC_ALLOW_NEW_USERS", "true"),
        ("PLANRS_OIDC_GROUP_SYNC", "true"),
        ("PLANRS_OIDC_GROUP_MAP", "Admins=admin"),
    ])
    .await;
    harness.finish_setup().await;

    let workspace_folder = crate::auth::WORKSPACE_FOLDER;
    let eng_folder = format!("{workspace_folder}/0190a000-0000-7000-8000-000000000010");
    let design_folder = format!("{workspace_folder}/0190a000-0000-7000-8000-000000000011");

    let workspace_doc = DocumentId::new();
    let eng_doc = DocumentId::new();
    let design_doc = DocumentId::new();
    let direct_design_doc = DocumentId::new();
    let documents = &harness.state.dependencies.document_repository;
    for (id, props) in [
        (
            workspace_doc,
            json!({ "content_type": "page", "title": "Workspace Runbook", "folder": workspace_folder }),
        ),
        (
            eng_doc,
            json!({ "content_type": "page", "title": "Eng Spec", "folder": eng_folder }),
        ),
        (
            design_doc,
            json!({ "content_type": "page", "title": "Design Folder Doc", "folder": design_folder }),
        ),
        (
            direct_design_doc,
            json!({ "content_type": "page", "title": "Design Direct Doc" }),
        ),
    ] {
        documents.create_document_with_id(id, &props).await.unwrap();
    }
    harness
        .access
        .set_relation(
            &SubjectId::group("engineering"),
            "folder",
            &eng_folder,
            "editor",
        )
        .await
        .unwrap();
    harness
        .access
        .set_relation(
            &SubjectId::group("design"),
            "folder",
            &design_folder,
            "viewer",
        )
        .await
        .unwrap();
    harness
        .access
        .set_relation(
            &SubjectId::group("design"),
            "document",
            &direct_design_doc.to_string(),
            "viewer",
        )
        .await
        .unwrap();

    let can_read = async |session: &str, id: DocumentId| -> bool {
        let response = harness
            .post_json(
                "/api/graphql",
                &json!({
                    "query": "query($id: String!) { document(id: $id) { id } }",
                    "variables": { "id": id.to_string() }
                }),
                Some(session),
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        !Harness::json(response).await["data"]["document"].is_null()
    };
    let can_write = async |session: &str, id: DocumentId| -> (bool, Value) {
        let props = json!({ "title": "Updated" });
        let response = harness
            .post_json(
                "/api/graphql",
                &json!({
                    "query": "mutation($id: String!, $props: String!) { updateDocumentProperties(id: $id, propertiesJson: $props) { id } }",
                    "variables": { "id": id.to_string(), "props": props.to_string() }
                }),
                Some(session),
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = Harness::json(response).await;
        let ok = body["errors"].as_array().is_none_or(Vec::is_empty)
            && !body["data"]["updateDocumentProperties"].is_null();
        (ok, body)
    };

    // Multi-group non-admin sign-in inherits folder `editor` (read+write) from
    // `engineering` and folder + direct `viewer` (read-only) from `design`,
    // without workspace-folder write or REST admin access (new accounts receive
    // workspace-folder viewer via `FR-OIDC-021`).
    let session = harness
        .sign_in(json!({
            "sub": "ada-1",
            "preferred_username": "ada",
            "groups": ["Engineering", "Design"],
        }))
        .await
        .assert_signed_in();
    assert!(can_read(&session, eng_doc).await);
    let (ok, body) = can_write(&session, eng_doc).await;
    assert!(ok, "engineering folder editor must allow write: {body}");
    assert!(can_read(&session, design_doc).await);
    assert!(!can_write(&session, design_doc).await.0);
    assert!(can_read(&session, direct_design_doc).await);
    assert!(!can_write(&session, direct_design_doc).await.0);
    assert!(can_read(&session, workspace_doc).await);
    assert!(!can_write(&session, workspace_doc).await.0);
    let can_admin = async |session: &str| {
        let response = harness
            .post_json(
                "/api/graphql",
                &json!({ "query": "{ invitations { id } }" }),
                Some(session),
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = Harness::json(response).await;
        body["data"]["invitations"].is_array()
            && body["errors"].as_array().is_none_or(Vec::is_empty)
    };
    assert!(!can_admin(&session).await);

    // Explicit admin map plus Engineering grants workspace administration
    // (including workspace-folder write) and retains engineering access while
    // dropping direct design-group access.
    let session = harness
        .sign_in(json!({
            "sub": "ada-1",
            "preferred_username": "ada",
            "groups": ["Admins", "Engineering"],
        }))
        .await
        .assert_signed_in();
    assert_eq!(
        harness.me(&session).await["groups"],
        json!(["admin", "engineering"])
    );
    assert!(can_admin(&session).await);
    assert!(can_read(&session, workspace_doc).await);
    let (ok, body) = can_write(&session, workspace_doc).await;
    assert!(ok, "admin group must allow workspace folder write: {body}");
    assert!(can_read(&session, eng_doc).await);
    assert!(can_write(&session, eng_doc).await.0);
    assert!(!can_read(&session, direct_design_doc).await);

    // Removing `Admins` and `Engineering` revokes admin and folder-editor
    // access while restoring `design` read-only access (root remains admin).
    let session = harness
        .sign_in(json!({
            "sub": "ada-1",
            "preferred_username": "ada",
            "groups": ["Design"],
        }))
        .await
        .assert_signed_in();
    assert_eq!(harness.me(&session).await["groups"], json!(["design"]));
    assert!(!can_admin(&session).await);
    assert!(!can_write(&session, workspace_doc).await.0);
    assert!(!can_write(&session, eng_doc).await.0);
    assert!(can_read(&session, design_doc).await);
    assert!(!can_write(&session, design_doc).await.0);
    assert!(can_read(&session, direct_design_doc).await);
}

// FR-OIDC-035, FR-OIDC-038, FR-OIDC-062
#[tokio::test]
async fn initial_sso_admin_syncs_claim_groups_while_keeping_admin() {
    let harness = Harness::start(&[
        ("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "true"),
        ("PLANRS_OIDC_GROUP_SYNC", "true"),
        ("PLANRS_OIDC_GROUP_MAP", "Admins=admin"),
    ])
    .await;

    let session = harness
        .sign_in(json!({
            "sub": "ada-1",
            "preferred_username": "ada",
            "groups": ["Engineering", "Design"],
        }))
        .await
        .assert_signed_in();
    assert_eq!(
        harness.me(&session).await["groups"],
        json!(["admin", "design", "engineering"])
    );
    let groups = harness.groups().await;
    assert!(groups.contains(&"design".to_string()));
    assert!(groups.contains(&"engineering".to_string()));
    let admin_check = Harness::json(
        harness
            .post_json(
                "/api/graphql",
                &json!({ "query": "{ invitations { id } }" }),
                Some(&session),
            )
            .await,
    )
    .await;
    assert!(admin_check["data"]["invitations"].is_array());
    assert!(admin_check["errors"].as_array().is_none_or(Vec::is_empty));

    // Follow-up sign-in without `Admins` would leave no administrator, so
    // `FR-OIDC-035` keeps the existing groups unchanged and still signs in.
    let session = harness
        .sign_in(json!({
            "sub": "ada-1",
            "preferred_username": "ada",
            "groups": ["Design", "Ops"],
        }))
        .await
        .assert_signed_in();
    assert_eq!(
        harness.me(&session).await["groups"],
        json!(["admin", "design", "engineering"])
    );

    // With an empty groups claim, the initial administrator gets only `admin`
    // (never injecting `PLANRS_OIDC_DEFAULT_GROUP`).
    let empty_claim = Harness::start(&[
        ("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "true"),
        ("PLANRS_OIDC_GROUP_SYNC", "true"),
        ("PLANRS_OIDC_DEFAULT_GROUP", "guest"),
    ])
    .await;
    let session = empty_claim
        .sign_in(json!({
            "sub": "root-1",
            "preferred_username": "root",
            "groups": [],
        }))
        .await
        .assert_signed_in();
    assert_eq!(empty_claim.me(&session).await["groups"], json!(["admin"]));
    assert!(!empty_claim.groups().await.contains(&"guest".to_string()));

    // With group sync disabled, initial SSO setup keeps only `admin` and does
    // not create custom groups from provider claims.
    let sync_off = Harness::start(&[
        ("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "true"),
        ("PLANRS_OIDC_GROUP_SYNC", "false"),
    ])
    .await;
    let session = sync_off
        .sign_in(json!({
            "sub": "root-2",
            "preferred_username": "root",
            "groups": ["Engineering"],
        }))
        .await
        .assert_signed_in();
    assert_eq!(sync_off.me(&session).await["groups"], json!(["admin"]));
    assert!(!sync_off.groups().await.contains(&"engineering".to_string()));
}

// FR-OIDC-038, FR-OIDC-062
#[tokio::test]
async fn concurrent_initial_sso_setup_does_not_create_groups_for_unauthorized_loser() {
    let harness = Harness::start(&[
        ("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "true"),
        ("PLANRS_OIDC_GROUP_SYNC", "true"),
        ("PLANRS_OIDC_ALLOW_NEW_USERS", "false"),
    ])
    .await;
    let first = harness.start_sign_in(None).await;
    let second = harness.start_sign_in(None).await;
    let first_code = harness.approve(
        &first,
        json!({ "sub": "ada-1", "preferred_username": "ada", "groups": ["Alpha"] }),
        |_| {},
    );
    let second_code = harness.approve(
        &second,
        json!({ "sub": "bob-1", "preferred_username": "bob", "groups": ["Beta"] }),
        |_| {},
    );
    let first_query = format!("code={first_code}&state={}", first.param("state"));
    let second_query = format!("code={second_code}&state={}", second.param("state"));
    let (one, two) = tokio::join!(
        harness.callback(&first_query, Some(&first.pending_cookie)),
        harness.callback(&second_query, Some(&second.pending_cookie)),
    );
    let (winner, loser) = if one.error().is_none() {
        (one, two)
    } else {
        (two, one)
    };
    let session = winner.assert_signed_in();
    assert_eq!(loser.error().as_deref(), Some("not_allowed"));

    let me = harness.me(&session).await;
    let (expected_group, loser_group) = if me["username"] == "ada" {
        ("alpha", "beta")
    } else {
        ("beta", "alpha")
    };
    assert_eq!(me["groups"], json!(["admin", expected_group]));
    let groups = harness.groups().await;
    assert!(groups.contains(&expected_group.to_string()));
    assert!(!groups.contains(&loser_group.to_string()));
}

// FR-OIDC-030, FR-OIDC-036
#[tokio::test]
async fn group_sync_skips_redundant_writes_for_hyphenated_and_underscored_groups() {
    let harness = Harness::start(&[
        ("PLANRS_OIDC_ALLOW_NEW_USERS", "true"),
        ("PLANRS_OIDC_GROUP_SYNC", "true"),
    ])
    .await;
    harness.finish_setup().await;
    harness
        .sign_in(json!({
            "sub": "ada-1",
            "preferred_username": "ada",
            "groups": ["engineering", "eng_lead", "eng-ops"],
        }))
        .await
        .assert_signed_in();
    let ada = harness.user("ada").await.unwrap();
    assert_eq!(ada.groups, ["eng-ops", "eng_lead", "engineering"]);

    let (logs, _guard) = CapturedLogs::start();
    let mut quiet =
        subscribe_access_events(&harness.state, access_subject_key(&SubjectId::user(ada.id)));
    harness
        .sign_in(json!({
            "sub": "ada-1",
            "preferred_username": "ada",
            "groups": ["eng-ops", "engineering", "eng_lead"],
        }))
        .await
        .assert_signed_in();
    assert!(quiet.try_recv().is_err());
    assert!(!logs.has("user.updated", "reason", "oidc_group_sync"));
}

// FR-OIDC-020
#[tokio::test]
async fn the_same_first_sign_in_from_two_tabs_makes_one_account() {
    let harness = Harness::start(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "true")]).await;
    harness.finish_setup().await;
    let first = harness.start_sign_in(None).await;
    let second = harness.start_sign_in(None).await;
    let first_code = harness.approve(&first, person("ada-1", "ada"), |_| {});
    let second_code = harness.approve(&second, person("ada-1", "ada"), |_| {});
    let first_query = format!("code={first_code}&state={}", first.param("state"));
    let second_query = format!("code={second_code}&state={}", second.param("state"));
    let (one, two) = tokio::join!(
        harness.callback(&first_query, Some(&first.pending_cookie)),
        harness.callback(&second_query, Some(&second.pending_cookie)),
    );
    let one = one.assert_signed_in();
    let two = two.assert_signed_in();
    assert_eq!(harness.me(&one).await["id"], harness.me(&two).await["id"]);
    assert_eq!(harness.users.list_users().await.unwrap().len(), 2);
}

// FR-OIDC-061
#[tokio::test]
async fn with_password_sign_in_disabled_no_invitation_is_created() {
    let harness = Harness::start(&[("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "true")]).await;
    let root = harness.finish_setup().await;
    let response = super::graphql::execute_graphql(
        State(harness.state.clone()),
        Some(axum::extract::Extension(
            super::session::AuthenticatedUser {
                user_id: root.id,
                username: root.username.clone(),
                groups: root.groups.clone(),
            },
        )),
        Json(super::graphql::GraphqlRequest {
            query: r#"mutation { createInvitation(groups: ["member"]) { code } }"#.to_string(),
            variables: None,
            operation_name: None,
        }),
    )
    .await;
    let body = Harness::json(response).await;
    assert_eq!(body["errors"][0]["extensions"]["code"], "FORBIDDEN");
    assert!(
        harness
            .invitations
            .list_invitations()
            .await
            .unwrap()
            .is_empty()
    );
}
