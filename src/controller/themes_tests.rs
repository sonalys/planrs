#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests fail loudly")]

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{
        Method, Request, StatusCode,
        header::{CONTENT_TYPE, COOKIE},
    },
};
use planrs_themes::{
    INDEX_VERSION, IndexTheme, IndexVersion, ThemeIndex, ThemeManifest, ThemeOption,
    ThemeOptionChoice, ThemeOptionKind, ThemeSchemes, ThemeVariant, ThemeVariants,
    generate_keypair, sha256_hex, sign_artifact,
};
use serde_json::{Value, json};
use uuid::Uuid;

use super::router::{AppState, Dependencies, app_with_state};
use super::session::hash_session_token;
use crate::{
    adapters::memory::{
        InMemoryAccessRepository, InMemoryDocumentBatchWriter, InMemoryDocumentRepository,
        InMemoryInvitationRepository, InMemoryOnboardingRepository, InMemorySessionRepository,
        InMemoryUserRepository, plugins::InMemoryPluginRepository,
        repositories::InMemoryStoreRepositoryStore, themes::InMemoryThemeRepository,
    },
    ports::{
        repository::{SessionRepository, User, UserRepository},
        themes::{ThemeRepository, ThemeSelection, UserAppearanceRecord},
    },
    services::{
        plugins::{Plugins, tests::FakeTransport},
        repositories::Repositories,
        themes::Themes,
    },
};

const STORE_INDEX_URL: &str = "https://themes.test/index.json";
const THEME_V1_URL: &str = "https://themes.test/frost-1.0.0.planrstheme.json";
const THEME_V1_1_URL: &str = "https://themes.test/frost-1.1.0.planrstheme.json";
const THEME_V2_URL: &str = "https://themes.test/frost-2.0.0.planrstheme.json";

struct Answer {
    status: StatusCode,
    text: String,
}

impl Answer {
    fn json(&self) -> Value {
        serde_json::from_str(&self.text)
            .unwrap_or_else(|_| panic!("not JSON ({}): {:?}", self.status, self.text))
    }
}

fn sample_manifest(
    version: &str,
    public_key: Option<&str>,
    include_compact_choice: bool,
) -> ThemeManifest {
    let mut light = BTreeMap::new();
    light.insert("--bg".to_owned(), "#f5f7fb".to_owned());
    light.insert("--page".to_owned(), "#ffffff".to_owned());
    light.insert("--surface".to_owned(), "#f8fafc".to_owned());
    light.insert("--code".to_owned(), "#eef2f8".to_owned());
    light.insert("--text".to_owned(), "#111827".to_owned());
    light.insert("--muted".to_owned(), "#4b5563".to_owned());
    light.insert("--accent".to_owned(), "#0066cc".to_owned());
    light.insert("--on-accent".to_owned(), "#ffffff".to_owned());
    light.insert(
        "--shell-bg".to_owned(),
        "linear-gradient(135deg, #e0ecff, #f8fafc)".to_owned(),
    );
    light.insert("--radius-control".to_owned(), "10px".to_owned());

    let mut dark = BTreeMap::new();
    dark.insert("--bg".to_owned(), "#0f172a".to_owned());
    dark.insert("--page".to_owned(), "#1e293b".to_owned());
    dark.insert("--surface".to_owned(), "#273449".to_owned());
    dark.insert("--code".to_owned(), "#1e293b".to_owned());
    dark.insert("--text".to_owned(), "#f8fafc".to_owned());
    dark.insert("--muted".to_owned(), "#94a3b8".to_owned());
    dark.insert("--accent".to_owned(), "#38bdf8".to_owned());
    dark.insert("--on-accent".to_owned(), "#082f49".to_owned());
    dark.insert("--radius-control".to_owned(), "10px".to_owned());

    let mut choices = vec![ThemeOptionChoice {
        value: "balanced".to_owned(),
        label: "Balanced".to_owned(),
        swatch: Some("#0066cc".to_owned()),
        tokens: BTreeMap::from([("--radius-card".to_owned(), "14px".to_owned())]),
        light_tokens: BTreeMap::new(),
        dark_tokens: BTreeMap::new(),
    }];
    if include_compact_choice {
        choices.push(ThemeOptionChoice {
            value: "compact".to_owned(),
            label: "Compact".to_owned(),
            swatch: Some("#4b5563".to_owned()),
            tokens: BTreeMap::from([("--radius-card".to_owned(), "8px".to_owned())]),
            light_tokens: BTreeMap::new(),
            dark_tokens: BTreeMap::new(),
        });
    }

    ThemeManifest {
        schema: "planrs:theme@1".to_owned(),
        id: "planrs-test.frost".to_owned(),
        name: "Frost".to_owned(),
        version: version.to_owned(),
        summary: "A clean test theme".to_owned(),
        publisher: "Planrs Test".to_owned(),
        homepage: "https://themes.test/frost".to_owned(),
        license: "MIT".to_owned(),
        public_key: public_key.unwrap_or_default().to_owned(),
        icon: None,
        schemes: ThemeSchemes::Both,
        tags: vec!["glass".to_owned()],
        variants: ThemeVariants {
            light: Some(ThemeVariant { tokens: light }),
            dark: Some(ThemeVariant { tokens: dark }),
        },
        options: vec![ThemeOption {
            key: "density".to_owned(),
            label: "Density".to_owned(),
            help: "Corner roundness preset".to_owned(),
            kind: ThemeOptionKind::Choice,
            default: json!("balanced"),
            choices,
            target_tokens: Vec::new(),
            true_tokens: BTreeMap::new(),
            false_tokens: BTreeMap::new(),
        }],
    }
}

fn signed_index_bytes(
    signing_key: &str,
    public_key: &str,
    versions: Vec<(&str, &str, &[u8])>,
) -> Vec<u8> {
    let entries = versions
        .into_iter()
        .map(|(version, url, bytes)| IndexVersion {
            version: version.to_owned(),
            url: url.to_owned(),
            sha256: sha256_hex(bytes),
            size: bytes.len() as u64,
            schema: "planrs:theme@1".to_owned(),
            signature: sign_artifact(bytes, signing_key).unwrap(),
        })
        .collect();
    let index = ThemeIndex {
        version: INDEX_VERSION,
        name: "Test Theme Store".to_owned(),
        description: "Signed test themes".to_owned(),
        plugins: Vec::new(),
        themes: vec![IndexTheme {
            id: "planrs-test.frost".to_owned(),
            name: "Frost".to_owned(),
            summary: "A clean test theme".to_owned(),
            publisher: "Planrs Test".to_owned(),
            homepage: "https://themes.test/frost".to_owned(),
            license: "MIT".to_owned(),
            public_key: public_key.to_owned(),
            icon: None,
            schemes: ThemeSchemes::Both,
            tags: vec!["glass".to_owned()],
            preview: None,
            versions: entries,
        }],
    };
    serde_json::to_vec(&index).unwrap()
}

struct Workspace {
    app: Router,
    transport: Arc<FakeTransport>,
    themes_repo: Arc<InMemoryThemeRepository>,
    admin: String,
    member: String,
    member_id: Uuid,
    signing_key: String,
    public_key: String,
    v1_bytes: Vec<u8>,
}

impl Workspace {
    async fn new(file_repositories: bool) -> Self {
        Self::with_plugins(file_repositories, false).await
    }

    async fn with_plugins(file_repositories: bool, plugins_on: bool) -> Self {
        let (signing_key, public_key) = generate_keypair();
        let v1_manifest = sample_manifest("1.0.0", Some(&public_key), true);
        let v1_bytes = serde_json::to_vec(&v1_manifest).unwrap();
        let transport = Arc::new(FakeTransport::default());
        transport.put(THEME_V1_URL, v1_bytes.clone());
        transport.put(
            STORE_INDEX_URL,
            signed_index_bytes(
                &signing_key,
                &public_key,
                vec![("1.0.0", THEME_V1_URL, &v1_bytes)],
            ),
        );

        let repositories = Arc::new(Repositories::new(
            Arc::new(InMemoryStoreRepositoryStore::new()),
            transport.clone(),
            file_repositories,
        ));
        let themes_repo = Arc::new(InMemoryThemeRepository::new());
        let themes = Arc::new(Themes::new(themes_repo.clone(), repositories.clone()));
        let plugins = plugins_on.then(|| {
            Arc::new(
                Plugins::new(
                    Arc::new(InMemoryPluginRepository::new()),
                    repositories.clone(),
                    transport.clone(),
                    Some(
                        planrs_plugins::SecretKey::parse(
                            &planrs_plugins::SecretKey::generate_base64(),
                        )
                        .unwrap(),
                    ),
                )
                .unwrap()
                .publishing_catalog(false),
            )
        });

        let users = Arc::new(InMemoryUserRepository::new());
        let documents = Arc::new(InMemoryDocumentRepository::default());
        let access = Arc::new(InMemoryAccessRepository::sharing(&users));
        let sessions = Arc::new(InMemorySessionRepository::with_users(users.clone()));
        let state = Arc::new(AppState::new(Dependencies {
            user_repository: users.clone(),
            document_repository: documents.clone(),
            session_repository: sessions.clone(),
            access_repository: access.clone(),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::with_users(
                users.clone(),
            )),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(documents, access)),
            oidc: None,
            blob_store: super::tests::test_blob_store(),
            link_previews: None,
            repositories: Some(repositories),
            plugins,
            themes: Some(themes),
            pool_demand: None,
        }));
        crate::services::seed::seed_roles(users.as_ref())
            .await
            .unwrap();
        let mut tokens = Vec::new();
        let mut user_ids = Vec::new();
        for (name, role) in [("root", "admin"), ("mia", "member")] {
            let user = User::new(name.to_owned(), "x".to_owned()).with_role(role);
            users.create_user(&user).await.unwrap();
            let token = format!("{name}-{}", Uuid::now_v7());
            sessions
                .create_session(&hash_session_token(&token), user.id, &user.password_hash)
                .await
                .unwrap();
            tokens.push(token);
            user_ids.push(user.id);
        }
        let member = tokens.pop().unwrap();
        let admin = tokens.pop().unwrap();
        let member_id = *user_ids.pop().unwrap();
        Self {
            app: app_with_state(state),
            transport,
            themes_repo,
            admin,
            member,
            member_id,
            signing_key,
            public_key,
            v1_bytes,
        }
    }

    async fn send(
        &self,
        method: Method,
        uri: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> Answer {
        enum Kind {
            JsonString,
            NoContent,
            ThemeCatalog,
            UserAppearance,
        }
        let body_val = body.unwrap_or_else(|| json!({}));
        let body_json = body_val.to_string();
        let (gql_query, variables, field, ok_status, kind) = match (method, uri) {
            (Method::GET, "/api/themes/catalog") => (
                "query { themeCatalog { workspaceDefaultId themesJson } }".to_string(),
                json!({}),
                "themeCatalog",
                StatusCode::OK,
                Kind::ThemeCatalog,
            ),
            (Method::GET, "/api/me/appearance") => (
                "query { myAppearance { themeSelection themeInstallationId themeOptionsJson customThemeJson } }".to_string(),
                json!({}),
                "myAppearance",
                StatusCode::OK,
                Kind::UserAppearance,
            ),
            (Method::PATCH, "/api/me/appearance") => (
                "mutation($patchJson: String!) { updateMyAppearance(patchJson: $patchJson) { themeSelection themeInstallationId themeOptionsJson customThemeJson } }".to_string(),
                json!({ "patchJson": body_json }),
                "updateMyAppearance",
                StatusCode::OK,
                Kind::UserAppearance,
            ),
            (Method::GET, "/api/admin/themes") => (
                "query { adminThemes }".to_string(),
                json!({}),
                "adminThemes",
                StatusCode::OK,
                Kind::JsonString,
            ),
            (Method::POST, "/api/admin/themes") => (
                "mutation($inputJson: String!) { installTheme(inputJson: $inputJson) }".to_string(),
                json!({ "inputJson": body_json }),
                "installTheme",
                StatusCode::CREATED,
                Kind::JsonString,
            ),
            (Method::GET, "/api/admin/repositories") => (
                "query { adminRepositories }".to_string(),
                json!({}),
                "adminRepositories",
                StatusCode::OK,
                Kind::JsonString,
            ),
            (Method::GET, "/api/admin/repositories/status") => (
                "query { adminRepositoriesStatus }".to_string(),
                json!({}),
                "adminRepositoriesStatus",
                StatusCode::OK,
                Kind::JsonString,
            ),
            (Method::POST, "/api/admin/repositories") => (
                "mutation($url: String!) { addRepository(url: $url) }".to_string(),
                json!({ "url": body_val["url"].as_str().unwrap_or("") }),
                "addRepository",
                StatusCode::CREATED,
                Kind::JsonString,
            ),
            (Method::GET, "/api/admin/plugins/store") => (
                "query { adminPluginStore }".to_string(),
                json!({}),
                "adminPluginStore",
                StatusCode::OK,
                Kind::JsonString,
            ),
            (Method::GET, "/api/admin/themes/store") => (
                "query { adminThemeStore }".to_string(),
                json!({}),
                "adminThemeStore",
                StatusCode::OK,
                Kind::JsonString,
            ),
            (Method::POST, "/api/admin/themes/inspect") => (
                "mutation($inputJson: String!) { inspectTheme(inputJson: $inputJson) }".to_string(),
                json!({ "inputJson": body_json }),
                "inspectTheme",
                StatusCode::OK,
                Kind::JsonString,
            ),
            (Method::DELETE, p) if p.starts_with("/api/admin/repositories/") => {
                let id = p.trim_start_matches("/api/admin/repositories/");
                (
                    "mutation($id: String!) { removeRepository(id: $id) }".to_string(),
                    json!({ "id": id }),
                    "removeRepository",
                    StatusCode::NO_CONTENT,
                    Kind::NoContent,
                )
            }
            (Method::POST, p)
                if p.starts_with("/api/admin/themes/") && p.ends_with("/inspect-update") =>
            {
                let id = p
                    .trim_start_matches("/api/admin/themes/")
                    .trim_end_matches("/inspect-update");
                (
                    "mutation($id: String!, $inputJson: String!) { inspectThemeUpdate(id: $id, inputJson: $inputJson) }".to_string(),
                    json!({ "id": id, "inputJson": body_json }),
                    "inspectThemeUpdate",
                    StatusCode::OK,
                    Kind::JsonString,
                )
            }
            (Method::POST, p)
                if p.starts_with("/api/admin/themes/") && p.ends_with("/upgrade") =>
            {
                let id = p
                    .trim_start_matches("/api/admin/themes/")
                    .trim_end_matches("/upgrade");
                (
                    "mutation($id: String!, $inputJson: String!) { upgradeTheme(id: $id, inputJson: $inputJson) }".to_string(),
                    json!({ "id": id, "inputJson": body_json }),
                    "upgradeTheme",
                    StatusCode::OK,
                    Kind::JsonString,
                )
            }
            (Method::PATCH, p) if p.starts_with("/api/admin/themes/") => {
                let id = p.trim_start_matches("/api/admin/themes/");
                (
                    "mutation($id: String!, $patchJson: String!) { updateTheme(id: $id, patchJson: $patchJson) }".to_string(),
                    json!({ "id": id, "patchJson": body_json }),
                    "updateTheme",
                    StatusCode::OK,
                    Kind::JsonString,
                )
            }
            (Method::DELETE, p) if p.starts_with("/api/admin/themes/") => {
                let id = p.trim_start_matches("/api/admin/themes/");
                (
                    "mutation($id: String!) { removeTheme(id: $id) }".to_string(),
                    json!({ "id": id }),
                    "removeTheme",
                    StatusCode::NO_CONTENT,
                    Kind::NoContent,
                )
            }
            (method, other) => panic!("unmapped theme test route: {method} {other}"),
        };
        let payload = json!({ "query": gql_query, "variables": variables });
        let mut request = Request::builder()
            .method(Method::POST)
            .uri("/api/graphql")
            .header(CONTENT_TYPE, "application/json");
        if let Some(token) = token {
            request = request.header(COOKIE, format!("session={token}"));
        }
        let response = tower::ServiceExt::oneshot(
            self.app.clone(),
            request.body(Body::from(payload.to_string())).unwrap(),
        )
        .await
        .unwrap();
        let http_status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let raw_text = String::from_utf8(bytes.to_vec()).unwrap();
        if http_status != StatusCode::OK {
            return Answer {
                status: http_status,
                text: raw_text,
            };
        }
        let parsed: Value = serde_json::from_str(&raw_text).unwrap();
        if let Some(errors) = parsed["errors"].as_array()
            && !errors.is_empty()
        {
            let err = &errors[0];
            let msg = err["message"].as_str().unwrap_or_default();
            let code = err["extensions"]["code"].as_str();
            if code == Some("UNPROCESSABLE_ENTITY")
                && let Some(problems) = err["extensions"].get("problems")
            {
                return Answer {
                    status: StatusCode::UNPROCESSABLE_ENTITY,
                    text: json!({ "problems": problems }).to_string(),
                };
            }
            let status = match code {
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
            return Answer {
                status,
                text: json!({ "error": msg }).to_string(),
            };
        }
        match kind {
            Kind::NoContent => Answer {
                status: StatusCode::NO_CONTENT,
                text: String::new(),
            },
            Kind::JsonString => Answer {
                status: ok_status,
                text: parsed["data"][field]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
            },
            Kind::ThemeCatalog => {
                let cat = &parsed["data"][field];
                let themes: Value =
                    serde_json::from_str(cat["themesJson"].as_str().unwrap_or("[]")).unwrap();
                Answer {
                    status: ok_status,
                    text: json!({
                        "workspace_default_id": cat["workspaceDefaultId"],
                        "themes": themes,
                    })
                    .to_string(),
                }
            }
            Kind::UserAppearance => {
                let app = &parsed["data"][field];
                let theme_options: Value =
                    serde_json::from_str(app["themeOptionsJson"].as_str().unwrap_or("{}")).unwrap();
                let custom_theme: Value = app["customThemeJson"]
                    .as_str()
                    .and_then(|raw| serde_json::from_str(raw).ok())
                    .unwrap_or(Value::Null);
                Answer {
                    status: ok_status,
                    text: json!({
                        "theme_selection": app["themeSelection"],
                        "theme_installation_id": app["themeInstallationId"],
                        "theme_options": theme_options,
                        "custom_theme": custom_theme,
                    })
                    .to_string(),
                }
            }
        }
    }

    async fn admin(&self, method: Method, uri: &str, body: Option<Value>) -> Answer {
        self.send(method, uri, Some(&self.admin), body).await
    }

    async fn member(&self, method: Method, uri: &str, body: Option<Value>) -> Answer {
        self.send(method, uri, Some(&self.member), body).await
    }

    async fn add_store_repository(&self) -> String {
        let res = self
            .admin(
                Method::POST,
                "/api/admin/repositories",
                Some(json!({ "url": STORE_INDEX_URL })),
            )
            .await;
        assert_eq!(res.status, StatusCode::CREATED, "{}", res.text);
        res.json()["id"].as_str().unwrap().to_owned()
    }
}
#[tokio::test]
async fn admin_theme_routes_enforce_admin_role_and_gate_file_repositories() {
    let ws = Workspace::new(false).await;
    let fake_id = Uuid::now_v7();
    for (method, uri) in [
        (Method::GET, "/api/admin/themes".to_owned()),
        (Method::POST, "/api/admin/themes".to_owned()),
        (Method::GET, "/api/admin/repositories".to_owned()),
        (Method::GET, "/api/admin/repositories/status".to_owned()),
        (Method::POST, "/api/admin/repositories".to_owned()),
        (Method::GET, "/api/admin/themes/store".to_owned()),
        (Method::POST, "/api/admin/themes/inspect".to_owned()),
        (Method::PATCH, format!("/api/admin/themes/{fake_id}")),
        (Method::DELETE, format!("/api/admin/themes/{fake_id}")),
    ] {
        let anon = ws.send(method.clone(), &uri, None, Some(json!({}))).await;
        assert_eq!(anon.status, StatusCode::UNAUTHORIZED, "{method} {uri}");
        let member = ws
            .send(method.clone(), &uri, Some(&ws.member), Some(json!({})))
            .await;
        assert_eq!(member.status, StatusCode::FORBIDDEN, "{method} {uri}");
    }
    for (method, uri) in [
        (Method::PATCH, "/api/admin/themes/not-a-uuid"),
        (Method::DELETE, "/api/admin/themes/not-a-uuid"),
        (Method::DELETE, "/api/admin/repositories/not-a-uuid"),
        (Method::POST, "/api/admin/themes/not-a-uuid/inspect-update"),
        (Method::POST, "/api/admin/themes/not-a-uuid/upgrade"),
    ] {
        let anon = ws.send(method.clone(), uri, None, Some(json!({}))).await;
        assert_eq!(anon.status, StatusCode::UNAUTHORIZED, "{method} {uri}");
        let member = ws
            .send(method.clone(), uri, Some(&ws.member), Some(json!({})))
            .await;
        assert_eq!(member.status, StatusCode::FORBIDDEN, "{method} {uri}");
        let admin = ws
            .send(method.clone(), uri, Some(&ws.admin), Some(json!({})))
            .await;
        assert_eq!(admin.status, StatusCode::NOT_FOUND, "{method} {uri}");
    }
    let plain_http = ws
        .admin(
            Method::POST,
            "/api/admin/repositories",
            Some(json!({ "url": "http://themes.test/index.json" })),
        )
        .await;
    assert_eq!(plain_http.status, StatusCode::UNPROCESSABLE_ENTITY);
    let dir = std::env::temp_dir().join(format!("planrs-theme-test-{}", Uuid::now_v7()));
    std::fs::create_dir_all(&dir).unwrap();
    let index_path = dir.join("index.json");
    let theme_path = dir.join("frost.planrstheme.json");
    std::fs::write(&theme_path, &ws.v1_bytes).unwrap();
    let file_index = signed_index_bytes(
        &ws.signing_key,
        &ws.public_key,
        vec![("1.0.0", "frost.planrstheme.json", &ws.v1_bytes)],
    );
    std::fs::write(&index_path, &file_index).unwrap();
    let file_url = planrs_plugins::Url::from_file_path(&index_path)
        .unwrap()
        .to_string();

    let rejected = ws
        .admin(
            Method::POST,
            "/api/admin/repositories",
            Some(json!({ "url": file_url })),
        )
        .await;
    assert_eq!(
        rejected.status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "{}",
        rejected.text
    );
    let ws_file = Workspace::new(true).await;
    let file_index_2 = signed_index_bytes(
        &ws_file.signing_key,
        &ws_file.public_key,
        vec![("1.0.0", "frost.planrstheme.json", &ws_file.v1_bytes)],
    );
    std::fs::write(&theme_path, &ws_file.v1_bytes).unwrap();
    std::fs::write(&index_path, &file_index_2).unwrap();
    let added = ws_file
        .admin(
            Method::POST,
            "/api/admin/repositories",
            Some(json!({ "url": file_url })),
        )
        .await;
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(added.status, StatusCode::CREATED, "{}", added.text);
}
#[tokio::test]
async fn unified_repository_serves_both_plugins_and_themes_and_removal_clears_both_stores() {
    let ws = Workspace::with_plugins(true, true).await;
    let url = format!(
        "file://{}/repository/index.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let added = ws
        .admin(
            Method::POST,
            "/api/admin/repositories",
            Some(json!({ "url": url })),
        )
        .await;
    assert_eq!(added.status, StatusCode::CREATED, "{}", added.text);
    let repo_id = added.json()["id"].as_str().unwrap().to_owned();
    assert_eq!(added.json()["name"], "planrs");

    let status = ws
        .admin(Method::GET, "/api/admin/repositories/status", None)
        .await;
    assert_eq!(status.status, StatusCode::OK, "{}", status.text);
    assert_eq!(status.json().as_array().unwrap().len(), 1);
    assert!(status.json()[0]["plugin_count"].as_u64().unwrap() >= 2);
    assert!(status.json()[0]["theme_count"].as_u64().unwrap() >= 1);

    let plugin_store = ws
        .admin(Method::GET, "/api/admin/plugins/store", None)
        .await;
    assert_eq!(plugin_store.status, StatusCode::OK, "{}", plugin_store.text);
    assert_eq!(
        plugin_store.json()["repositories"][0]["id"],
        repo_id.as_str()
    );
    assert!(
        !plugin_store.json()["repositories"][0]["plugins"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    let theme_store = ws.admin(Method::GET, "/api/admin/themes/store", None).await;
    assert_eq!(theme_store.status, StatusCode::OK, "{}", theme_store.text);
    assert_eq!(
        theme_store.json()["repositories"][0]["id"],
        repo_id.as_str()
    );
    assert!(
        !theme_store.json()["repositories"][0]["themes"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    let removed = ws
        .admin(
            Method::DELETE,
            &format!("/api/admin/repositories/{repo_id}"),
            None,
        )
        .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT);

    let plugin_store_after = ws
        .admin(Method::GET, "/api/admin/plugins/store", None)
        .await;
    assert_eq!(plugin_store_after.json()["repositories"], json!([]));
    let theme_store_after = ws.admin(Method::GET, "/api/admin/themes/store", None).await;
    assert_eq!(theme_store_after.json()["repositories"], json!([]));
}
#[tokio::test]
async fn store_inspect_install_signature_pin_default_and_repository_removal_work_end_to_end() {
    let ws = Workspace::new(false).await;
    let repository_id = ws.add_store_repository().await;
    let dup = ws
        .admin(
            Method::POST,
            "/api/admin/repositories",
            Some(json!({ "url": STORE_INDEX_URL })),
        )
        .await;
    assert_eq!(dup.status, StatusCode::UNPROCESSABLE_ENTITY);
    let store = ws.admin(Method::GET, "/api/admin/themes/store", None).await;
    assert_eq!(store.status, StatusCode::OK, "{}", store.text);
    assert_eq!(
        store.json()["repositories"][0]["themes"][0]["id"],
        "planrs-test.frost"
    );
    let (_, other_pub) = generate_keypair();
    let bad_inspect = ws
        .admin(
            Method::POST,
            "/api/admin/themes/inspect",
            Some(json!({
                "repository_id": repository_id,
                "theme_id": "planrs-test.frost",
                "version": "1.0.0",
                "expected_public_key": other_pub,
            })),
        )
        .await;
    assert_eq!(bad_inspect.status, StatusCode::OK, "{}", bad_inspect.text);
    let bad_problems = bad_inspect.json()["problems"].as_array().unwrap().clone();
    assert!(!bad_problems.is_empty());
    assert_eq!(bad_problems[0]["field"], "expected_public_key");
    assert!(bad_problems[0]["message"].as_str().is_some());
    let mut tampered_bytes = ws.v1_bytes.clone();
    tampered_bytes[0] = b' ';
    ws.transport.put(THEME_V1_URL, tampered_bytes);
    let tampered_inspect = ws
        .admin(
            Method::POST,
            "/api/admin/themes/inspect",
            Some(json!({
                "repository_id": repository_id,
                "theme_id": "planrs-test.frost",
                "version": "1.0.0",
            })),
        )
        .await;
    assert_eq!(tampered_inspect.status, StatusCode::OK);
    assert_eq!(tampered_inspect.json()["signature_verified"], false);
    assert!(
        !tampered_inspect.json()["problems"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    ws.transport.put(THEME_V1_URL, ws.v1_bytes.clone());
    let inspect = ws
        .admin(
            Method::POST,
            "/api/admin/themes/inspect",
            Some(json!({
                "repository_id": repository_id,
                "theme_id": "planrs-test.frost",
                "version": "1.0.0",
                "expected_public_key": ws.public_key,
            })),
        )
        .await;
    assert_eq!(inspect.status, StatusCode::OK, "{}", inspect.text);
    assert!(inspect.json()["problems"].as_array().unwrap().is_empty());
    assert!(inspect.json()["contrast"]["passed"].as_bool().unwrap());
    let installed = ws
        .admin(
            Method::POST,
            "/api/admin/themes",
            Some(json!({
                "repository_id": repository_id,
                "theme_id": "planrs-test.frost",
                "version": "1.0.0",
                "name": "Frost Glass",
                "is_workspace_default": true,
            })),
        )
        .await;
    assert_eq!(installed.status, StatusCode::CREATED, "{}", installed.text);
    let inst_id = installed.json()["id"].as_str().unwrap().to_owned();
    assert_eq!(installed.json()["is_workspace_default"], true);
    let direct_manifest = sample_manifest("1.0.0", None, false);
    let imported = ws
        .admin(
            Method::POST,
            "/api/admin/themes",
            Some(json!({
                "manifest": direct_manifest,
                "name": "Direct Import",
                "is_workspace_default": true,
            })),
        )
        .await;
    assert_eq!(imported.status, StatusCode::CREATED, "{}", imported.text);
    let import_id = imported.json()["id"].as_str().unwrap().to_owned();

    let listed = ws.admin(Method::GET, "/api/admin/themes", None).await;
    assert_eq!(listed.status, StatusCode::OK);
    let items = listed.json()["installations"].as_array().unwrap().clone();
    let frost = items.iter().find(|i| i["id"] == inst_id).unwrap();
    let direct = items.iter().find(|i| i["id"] == import_id).unwrap();
    assert_eq!(frost["is_workspace_default"], false);
    assert_eq!(direct["is_workspace_default"], true);
    let disabled = ws
        .admin(
            Method::PATCH,
            &format!("/api/admin/themes/{import_id}"),
            Some(json!({ "enabled": false })),
        )
        .await;
    assert_eq!(disabled.status, StatusCode::OK, "{}", disabled.text);
    assert_eq!(disabled.json()["enabled"], false);
    assert_eq!(disabled.json()["is_workspace_default"], false);
    let del_repo = ws
        .admin(
            Method::DELETE,
            &format!("/api/admin/repositories/{repository_id}"),
            None,
        )
        .await;
    assert_eq!(del_repo.status, StatusCode::NO_CONTENT);
    let listed_after = ws.admin(Method::GET, "/api/admin/themes", None).await;
    assert_eq!(
        listed_after.json()["installations"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}
#[tokio::test]
async fn upgrades_enforce_tofu_key_pinning_and_breaking_acknowledgement() {
    let ws = Workspace::new(false).await;
    let repository_id = ws.add_store_repository().await;
    let installed = ws
        .admin(
            Method::POST,
            "/api/admin/themes",
            Some(json!({
                "repository_id": repository_id,
                "theme_id": "planrs-test.frost",
                "version": "1.0.0",
            })),
        )
        .await;
    assert_eq!(installed.status, StatusCode::CREATED, "{}", installed.text);
    let inst_id = installed.json()["id"].as_str().unwrap().to_owned();
    let v1_1 = serde_json::to_vec(&sample_manifest("1.1.0", Some(&ws.public_key), true)).unwrap();
    let v2_0 = serde_json::to_vec(&sample_manifest("2.0.0", Some(&ws.public_key), false)).unwrap();
    ws.transport.put(THEME_V1_1_URL, v1_1.clone());
    ws.transport.put(THEME_V2_URL, v2_0.clone());
    ws.transport.put(
        STORE_INDEX_URL,
        signed_index_bytes(
            &ws.signing_key,
            &ws.public_key,
            vec![
                ("1.0.0", THEME_V1_URL, &ws.v1_bytes),
                ("1.1.0", THEME_V1_1_URL, &v1_1),
                ("2.0.0", THEME_V2_URL, &v2_0),
            ],
        ),
    );
    let store = ws.admin(Method::GET, "/api/admin/themes/store", None).await;
    assert_eq!(store.json()["updates"][0]["latest_version"], "2.0.0");
    assert_eq!(store.json()["updates"][0]["major_bump"], true);
    let ok_1_1 = ws
        .admin(
            Method::POST,
            &format!("/api/admin/themes/{inst_id}/upgrade"),
            Some(json!({ "repository_id": repository_id, "version": "1.1.0" })),
        )
        .await;
    assert_eq!(ok_1_1.status, StatusCode::OK, "{}", ok_1_1.text);
    assert_eq!(ok_1_1.json()["version"], "1.1.0");
    let inspect_v2 = ws
        .admin(
            Method::POST,
            &format!("/api/admin/themes/{inst_id}/inspect-update"),
            Some(json!({ "repository_id": repository_id, "version": "2.0.0" })),
        )
        .await;
    assert_eq!(inspect_v2.status, StatusCode::OK, "{}", inspect_v2.text);
    assert_eq!(inspect_v2.json()["compatibility"]["has_breaking"], true);
    let refused_v2 = ws
        .admin(
            Method::POST,
            &format!("/api/admin/themes/{inst_id}/upgrade"),
            Some(json!({ "repository_id": repository_id, "version": "2.0.0" })),
        )
        .await;
    assert_eq!(refused_v2.status, StatusCode::UNPROCESSABLE_ENTITY);
    let ok_v2 = ws
        .admin(
            Method::POST,
            &format!("/api/admin/themes/{inst_id}/upgrade"),
            Some(json!({
                "repository_id": repository_id,
                "version": "2.0.0",
                "acknowledge_breaking": true,
            })),
        )
        .await;
    assert_eq!(ok_v2.status, StatusCode::OK, "{}", ok_v2.text);
    assert_eq!(ok_v2.json()["version"], "2.0.0");
    let (rogue_sec, rogue_pub) = generate_keypair();
    let v2_1 = serde_json::to_vec(&sample_manifest("2.1.0", Some(&rogue_pub), false)).unwrap();
    let v2_1_url = "https://themes.test/frost-2.1.0.planrstheme.json";
    ws.transport.put(v2_1_url, v2_1.clone());
    ws.transport.put(
        STORE_INDEX_URL,
        signed_index_bytes(&rogue_sec, &rogue_pub, vec![("2.1.0", v2_1_url, &v2_1)]),
    );
    let rogue_upgrade = ws
        .admin(
            Method::POST,
            &format!("/api/admin/themes/{inst_id}/upgrade"),
            Some(json!({
                "repository_id": repository_id,
                "version": "2.1.0",
                "acknowledge_breaking": true,
            })),
        )
        .await;
    assert_eq!(
        rogue_upgrade.status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "{}",
        rogue_upgrade.text
    );
}
#[tokio::test]
async fn catalog_visibility_and_synced_user_appearance_work_with_fallbacks() {
    let ws = Workspace::new(false).await;
    let default_inst = ws
        .admin(
            Method::POST,
            "/api/admin/themes",
            Some(json!({
                "manifest": sample_manifest("1.0.0", None, true),
                "name": "Workspace Glass",
                "enabled": true,
                "is_workspace_default": true,
            })),
        )
        .await
        .json();
    let default_id = default_inst["id"].as_str().unwrap().to_owned();

    let extra_inst = ws
        .admin(
            Method::POST,
            "/api/admin/themes",
            Some(json!({
                "manifest": sample_manifest("1.0.0", None, true),
                "name": "Secondary Theme",
                "enabled": true,
            })),
        )
        .await
        .json();
    let extra_id = extra_inst["id"].as_str().unwrap().to_owned();

    let _disabled_inst = ws
        .admin(
            Method::POST,
            "/api/admin/themes",
            Some(json!({
                "manifest": sample_manifest("1.0.0", None, true),
                "name": "Disabled Theme",
                "enabled": false,
            })),
        )
        .await;
    let public_cat = ws
        .send(Method::GET, "/api/themes/catalog", None, None)
        .await;
    assert_eq!(public_cat.status, StatusCode::OK);
    assert_eq!(public_cat.json()["workspace_default_id"], default_id);
    assert_eq!(public_cat.json()["themes"].as_array().unwrap().len(), 1);
    assert_eq!(public_cat.json()["themes"][0]["id"], default_id);
    assert_eq!(public_cat.json()["themes"][0]["publisher"], "Planrs Test");
    assert_eq!(public_cat.json()["themes"][0]["contrast"]["passed"], true);
    let fresh_opt = ws
        .member(
            Method::PATCH,
            "/api/me/appearance",
            Some(json!({
                "theme_options": {
                    default_id.clone(): { "density": "compact" }
                }
            })),
        )
        .await;
    assert_eq!(fresh_opt.status, StatusCode::OK, "{}", fresh_opt.text);
    assert_eq!(fresh_opt.json()["theme_selection"], "installed");
    assert_eq!(fresh_opt.json()["theme_installation_id"], default_id);
    let member_cat = ws.member(Method::GET, "/api/themes/catalog", None).await;
    assert_eq!(member_cat.status, StatusCode::OK);
    assert_eq!(member_cat.json()["themes"].as_array().unwrap().len(), 2);
    let anon_pref = ws.send(Method::GET, "/api/me/appearance", None, None).await;
    assert_eq!(anon_pref.status, StatusCode::UNAUTHORIZED);
    let saved = ws
        .member(
            Method::PATCH,
            "/api/me/appearance",
            Some(json!({
                "theme_selection": "installed",
                "theme_installation_id": extra_id,
                "theme_options": {
                    extra_id.clone(): { "density": "compact" }
                }
            })),
        )
        .await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.text);
    assert_eq!(saved.json()["theme_selection"], "installed");
    assert_eq!(saved.json()["theme_installation_id"], extra_id);
    let bad_opt = ws
        .member(
            Method::PATCH,
            "/api/me/appearance",
            Some(json!({
                "theme_selection": "installed",
                "theme_installation_id": extra_id,
                "theme_options": {
                    extra_id.clone(): { "density": "nonexistent" }
                }
            })),
        )
        .await;
    assert_eq!(bad_opt.status, StatusCode::UNPROCESSABLE_ENTITY);
    let dis = ws
        .admin(
            Method::PATCH,
            &format!("/api/admin/themes/{extra_id}"),
            Some(json!({ "enabled": false })),
        )
        .await;
    assert_eq!(dis.status, StatusCode::OK);
    let fallback_ws = ws.member(Method::GET, "/api/me/appearance", None).await;
    assert_eq!(fallback_ws.status, StatusCode::OK);
    assert_eq!(fallback_ws.json()["theme_selection"], "installed");
    assert_eq!(fallback_ws.json()["theme_installation_id"], default_id);
    let patch_after_disable = ws
        .member(
            Method::PATCH,
            "/api/me/appearance",
            Some(json!({
                "theme_options": {
                    default_id.clone(): { "density": "balanced" }
                }
            })),
        )
        .await;
    assert_eq!(
        patch_after_disable.status,
        StatusCode::OK,
        "{}",
        patch_after_disable.text
    );
    assert_eq!(patch_after_disable.json()["theme_selection"], "installed");
    assert_eq!(
        patch_after_disable.json()["theme_installation_id"],
        default_id
    );
    let del_default = ws
        .admin(
            Method::DELETE,
            &format!("/api/admin/themes/{default_id}"),
            None,
        )
        .await;
    assert_eq!(del_default.status, StatusCode::NO_CONTENT);
    let fallback = ws.member(Method::GET, "/api/me/appearance", None).await;
    assert_eq!(fallback.status, StatusCode::OK);
    assert_eq!(fallback.json()["theme_selection"], "default");
    assert!(fallback.json()["theme_installation_id"].is_null());
    let malformed = ws
        .member(
            Method::PATCH,
            "/api/me/appearance",
            Some(json!({
                "theme_selection": "custom",
                "custom_theme": { "schema": "planrs:theme@1" }
            })),
        )
        .await;
    assert_eq!(malformed.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(malformed.json()["problems"].is_array());
    let mut unsafe_custom = sample_manifest("1.0.0", None, true);
    unsafe_custom
        .variants
        .light
        .as_mut()
        .unwrap()
        .tokens
        .insert(
            "--shell-bg".to_owned(),
            "url(https://evil.test/bg.png)".to_owned(),
        );
    let rejected_custom = ws
        .member(
            Method::PATCH,
            "/api/me/appearance",
            Some(json!({
                "theme_selection": "custom",
                "custom_theme": unsafe_custom,
            })),
        )
        .await;
    assert_eq!(rejected_custom.status, StatusCode::UNPROCESSABLE_ENTITY);
    let mut bad_map_custom = sample_manifest("1.0.0", None, true);
    bad_map_custom
        .variants
        .light
        .as_mut()
        .unwrap()
        .tokens
        .insert(
            "--map-style".to_owned(),
            "https://evil.test/style.json".to_owned(),
        );
    let rejected_map = ws
        .member(
            Method::PATCH,
            "/api/me/appearance",
            Some(json!({
                "theme_selection": "custom",
                "custom_theme": bad_map_custom,
            })),
        )
        .await;
    assert_eq!(rejected_map.status, StatusCode::UNPROCESSABLE_ENTITY);

    let mut safe_custom = sample_manifest("1.0.0", None, true);
    let light_tokens = &mut safe_custom.variants.light.as_mut().unwrap().tokens;
    light_tokens.insert("--map-style".to_owned(), "positron".to_owned());
    light_tokens.insert("--map-bg".to_owned(), "#f3f2ed".to_owned());
    light_tokens.insert("--map-road".to_owned(), "#78756d".to_owned());
    let saved_custom = ws
        .member(
            Method::PATCH,
            "/api/me/appearance",
            Some(json!({
                "theme_selection": "custom",
                "custom_theme": safe_custom,
            })),
        )
        .await;
    assert_eq!(saved_custom.status, StatusCode::OK, "{}", saved_custom.text);
    assert_eq!(saved_custom.json()["theme_selection"], "custom");
    assert_eq!(
        saved_custom.json()["custom_theme"]["id"],
        "planrs-test.frost"
    );
    assert_eq!(
        saved_custom.json()["custom_theme"]["variants"]["light"]["tokens"]["--map-style"],
        "positron"
    );
    let valid_default_opts = ws
        .member(
            Method::PATCH,
            "/api/me/appearance",
            Some(json!({
                "theme_selection": "default",
                "theme_options": {
                    "default": {
                        "accent": "hue:285",
                        "surface_tint": "subtle",
                        "corners": "rounded",
                        "layout": "floating"
                    }
                }
            })),
        )
        .await;
    assert_eq!(
        valid_default_opts.status,
        StatusCode::OK,
        "{}",
        valid_default_opts.text
    );
    assert_eq!(
        valid_default_opts.json()["theme_options"]["default"]["accent"],
        "hue:285"
    );
    assert_eq!(
        valid_default_opts.json()["theme_options"]["default"]["surface_tint"],
        "subtle"
    );

    let invalid_default_hue = ws
        .member(
            Method::PATCH,
            "/api/me/appearance",
            Some(json!({
                "theme_selection": "default",
                "theme_options": {
                    "default": {
                        "accent": "hue:420"
                    }
                }
            })),
        )
        .await;
    assert_eq!(invalid_default_hue.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(
        invalid_default_hue.json()["problems"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["field"] == "theme_options.accent")
    );
    let omit_selection_ok = ws
        .member(
            Method::PATCH,
            "/api/me/appearance",
            Some(json!({
                "theme_options": {
                    "default": {
                        "accent": "emerald",
                        "surface_tint": "rich"
                    }
                }
            })),
        )
        .await;
    assert_eq!(
        omit_selection_ok.status,
        StatusCode::OK,
        "{}",
        omit_selection_ok.text
    );
    assert_eq!(
        omit_selection_ok.json()["theme_options"]["default"]["accent"],
        "emerald"
    );

    for (bad_body, expected_field) in [
        (
            json!({ "theme_options": { "default": { "unknown_key": "x" } } }),
            "theme_options.unknown_key",
        ),
        (
            json!({ "theme_options": { "default": { "accent": true } } }),
            "theme_options.accent",
        ),
        (
            json!({ "theme_options": { "default": { "surface_tint": "neon" } } }),
            "theme_options.surface_tint",
        ),
        (
            json!({ "theme_options": { "default": { "corners": "pill" } } }),
            "theme_options.corners",
        ),
        (
            json!({ "theme_options": { "default": { "layout": "grid" } } }),
            "theme_options.layout",
        ),
    ] {
        let res = ws
            .member(Method::PATCH, "/api/me/appearance", Some(bad_body))
            .await;
        assert_eq!(res.status, StatusCode::UNPROCESSABLE_ENTITY, "{}", res.text);
        assert!(
            res.json()["problems"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["field"] == expected_field),
            "expected problem on {expected_field}, got {}",
            res.text
        );
    }
    let mut record = UserAppearanceRecord::default_for(ws.member_id);
    record.theme_selection = ThemeSelection::Default;
    record.theme_options.insert(
        "default".to_owned(),
        BTreeMap::from([
            ("accent".to_owned(), json!("emerald")),
            ("legacy_stale_key".to_owned(), json!("old")),
        ]),
    );
    ws.themes_repo.save_user_appearance(&record).await.unwrap();

    let pruned = ws
        .member(
            Method::PATCH,
            "/api/me/appearance",
            Some(json!({ "theme_selection": "default" })),
        )
        .await;
    assert_eq!(pruned.status, StatusCode::OK, "{}", pruned.text);
    let default_opts = pruned.json()["theme_options"]["default"]
        .as_object()
        .unwrap()
        .clone();
    assert_eq!(default_opts.get("accent"), Some(&json!("emerald")));
    assert!(!default_opts.contains_key("legacy_stale_key"));
}
