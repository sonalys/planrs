use super::router::{AppState, Dependencies, app_with_state};
use super::session::hash_session_token;
use crate::{
    adapters::memory::{
        InMemoryAccessRepository, InMemoryDocumentBatchWriter, InMemoryDocumentRepository,
        InMemoryInvitationRepository, InMemoryOnboardingRepository, InMemorySessionRepository,
        InMemoryUserRepository, plugins::InMemoryPluginRepository,
        repositories::InMemoryStoreRepositoryStore,
    },
    ports::repository::{SessionRepository, User, UserRepository},
    services::{
        plugins::{
            CallContext, Plugins,
            tests::{
                FIXTURE, FIXTURE_BACKGROUND, FakeTransport, INDEX_URL, SECRET,
                background_index_bytes, index_bytes,
            },
        },
        repositories::Repositories,
    },
};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{
        Method, Request, StatusCode,
        header::{CONTENT_TYPE, COOKIE},
    },
};
use planrs_plugins::{SecretKey, sha256_hex};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use uuid::Uuid;

struct Workspace {
    app: Router,
    state: Arc<AppState>,
    admin: String,
    member: String,
    bodies: Mutex<Vec<String>>,
}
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

impl Workspace {
    async fn new(plugins_on: bool) -> Self {
        let transport = Arc::new(FakeTransport::default());
        let index = index_bytes(&sha256_hex(FIXTURE));
        transport.put(INDEX_URL, index);
        transport.put("https://plugins.test/fixture.wasm", FIXTURE);
        let repositories = Arc::new(Repositories::new(
            Arc::new(InMemoryStoreRepositoryStore::new()),
            transport.clone(),
            false,
        ));
        let plugins = plugins_on.then(|| {
            Arc::new(
                Plugins::new(
                    Arc::new(InMemoryPluginRepository::new()),
                    repositories.clone(),
                    transport.clone(),
                    Some(SecretKey::parse(&SecretKey::generate_base64()).unwrap()),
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
            themes: None,
            pool_demand: None,
        }));
        crate::services::seed::seed_roles(users.as_ref())
            .await
            .unwrap();
        let mut tokens = Vec::new();
        for (name, role) in [("root", "admin"), ("mia", "member")] {
            let user = User::new(name.to_owned(), "x".to_owned()).with_role(role);
            users.create_user(&user).await.unwrap();
            let token = format!("{name}-{}", Uuid::now_v7());
            sessions
                .create_session(&hash_session_token(&token), user.id, &user.password_hash)
                .await
                .unwrap();
            tokens.push(token);
        }
        let member = tokens.pop().unwrap();
        let admin = tokens.pop().unwrap();
        Self {
            app: app_with_state(state.clone()),
            state,
            admin,
            member,
            bodies: Mutex::new(Vec::new()),
        }
    }

    async fn send(
        &self,
        method: Method,
        uri: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> Answer {
        let (path, query_str) = uri.split_once('?').unwrap_or((uri, ""));
        let body_val = body.unwrap_or_else(|| json!({}));
        let body_json = body_val.to_string();
        let (gql_query, variables, field, ok_status, is_catalog) = match (method, path) {
            (Method::GET, "/api/plugins/catalog") => (
                "query { pluginCatalog { pluginsJson } }".to_string(),
                json!({}),
                "pluginCatalog",
                StatusCode::OK,
                true,
            ),
            (Method::GET, "/api/admin/plugins") => (
                "query { adminPlugins }".to_string(),
                json!({}),
                "adminPlugins",
                StatusCode::OK,
                false,
            ),
            (Method::POST, "/api/admin/plugins") => (
                "mutation($inputJson: String!) { installPlugin(inputJson: $inputJson) }"
                    .to_string(),
                json!({ "inputJson": body_json }),
                "installPlugin",
                StatusCode::CREATED,
                false,
            ),
            (Method::GET, "/api/admin/repositories") => (
                "query { adminRepositories }".to_string(),
                json!({}),
                "adminRepositories",
                StatusCode::OK,
                false,
            ),
            (Method::POST, "/api/admin/repositories") => (
                "mutation($url: String!) { addRepository(url: $url) }".to_string(),
                json!({ "url": body_val["url"].as_str().unwrap_or("") }),
                "addRepository",
                StatusCode::CREATED,
                false,
            ),
            (Method::GET, "/api/admin/plugins/store") => (
                "query { adminPluginStore }".to_string(),
                json!({}),
                "adminPluginStore",
                StatusCode::OK,
                false,
            ),
            (Method::POST, "/api/admin/plugins/inspect") => (
                "mutation($inputJson: String!) { inspectPlugin(inputJson: $inputJson) }"
                    .to_string(),
                json!({ "inputJson": body_json }),
                "inspectPlugin",
                StatusCode::OK,
                false,
            ),
            (Method::DELETE, p) if p.starts_with("/api/admin/repositories/") => {
                let id = p.trim_start_matches("/api/admin/repositories/");
                (
                    "mutation($id: String!) { removeRepository(id: $id) }".to_string(),
                    json!({ "id": id }),
                    "removeRepository",
                    StatusCode::NO_CONTENT,
                    false,
                )
            }
            (Method::GET, p) if p.starts_with("/api/admin/plugins/") && p.ends_with("/logs") => {
                let id = p
                    .trim_start_matches("/api/admin/plugins/")
                    .trim_end_matches("/logs");
                let mut vars = serde_json::Map::from_iter([("id".to_string(), json!(id))]);
                for pair in query_str.split('&').filter(|s| !s.is_empty()) {
                    if let Some((k, v)) = pair.split_once('=') {
                        match k {
                            "after" | "before" | "level" => {
                                vars.insert(k.to_string(), json!(v));
                            }
                            "limit" => {
                                if let Ok(n) = v.parse::<i32>() {
                                    vars.insert("limit".to_string(), json!(n));
                                } else {
                                    vars.insert("limit".to_string(), json!(-1));
                                }
                            }
                            _ => {}
                        }
                    }
                }
                (
                    "query($id: String!, $after: String, $before: String, $level: String, $limit: Int) { adminPluginLogs(id: $id, after: $after, before: $before, level: $level, limit: $limit) }".to_string(),
                    Value::Object(vars),
                    "adminPluginLogs",
                    StatusCode::OK,
                    false,
                )
            }
            (Method::POST, p)
                if p.starts_with("/api/admin/plugins/") && p.ends_with("/inspect-update") =>
            {
                let id = p
                    .trim_start_matches("/api/admin/plugins/")
                    .trim_end_matches("/inspect-update");
                (
                    "mutation($id: String!, $inputJson: String!) { inspectPluginUpdate(id: $id, inputJson: $inputJson) }".to_string(),
                    json!({ "id": id, "inputJson": body_json }),
                    "inspectPluginUpdate",
                    StatusCode::OK,
                    false,
                )
            }
            (Method::POST, p)
                if p.starts_with("/api/admin/plugins/") && p.ends_with("/upgrade") =>
            {
                let id = p
                    .trim_start_matches("/api/admin/plugins/")
                    .trim_end_matches("/upgrade");
                (
                    "mutation($id: String!, $inputJson: String!) { upgradePlugin(id: $id, inputJson: $inputJson) }".to_string(),
                    json!({ "id": id, "inputJson": body_json }),
                    "upgradePlugin",
                    StatusCode::OK,
                    false,
                )
            }
            (Method::POST, p)
                if p.starts_with("/api/admin/plugins/") && p.ends_with("/background/restart") =>
            {
                let id = p
                    .trim_start_matches("/api/admin/plugins/")
                    .trim_end_matches("/background/restart");
                (
                    "mutation($id: String!) { restartPluginBackground(id: $id) }".to_string(),
                    json!({ "id": id }),
                    "restartPluginBackground",
                    StatusCode::OK,
                    false,
                )
            }
            (Method::DELETE, p)
                if p.starts_with("/api/admin/plugins/") && p.ends_with("/storage") =>
            {
                let id = p
                    .trim_start_matches("/api/admin/plugins/")
                    .trim_end_matches("/storage");
                (
                    "mutation($id: String!) { clearPluginStorage(id: $id) }".to_string(),
                    json!({ "id": id }),
                    "clearPluginStorage",
                    StatusCode::NO_CONTENT,
                    false,
                )
            }
            (Method::PATCH, p) if p.starts_with("/api/admin/plugins/") => {
                let id = p.trim_start_matches("/api/admin/plugins/");
                (
                    "mutation($id: String!, $patchJson: String!) { updatePlugin(id: $id, patchJson: $patchJson) }".to_string(),
                    json!({ "id": id, "patchJson": body_json }),
                    "updatePlugin",
                    StatusCode::OK,
                    false,
                )
            }
            (Method::DELETE, p) if p.starts_with("/api/admin/plugins/") => {
                let id = p.trim_start_matches("/api/admin/plugins/");
                (
                    "mutation($id: String!) { removePlugin(id: $id) }".to_string(),
                    json!({ "id": id }),
                    "removePlugin",
                    StatusCode::NO_CONTENT,
                    false,
                )
            }
            (method, other) => panic!("unmapped plugin test route: {method} {other}"),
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
        self.bodies.lock().unwrap().push(raw_text.clone());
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
            if code == Some("PLUGINS_OFF") {
                return Answer {
                    status: StatusCode::NOT_FOUND,
                    text: String::new(),
                };
            }
            if let Some(problems) = err["extensions"].get("problems") {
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
        if ok_status == StatusCode::NO_CONTENT {
            return Answer {
                status: StatusCode::NO_CONTENT,
                text: String::new(),
            };
        }
        if is_catalog {
            let plugins: Value = serde_json::from_str(
                parsed["data"][field]["pluginsJson"]
                    .as_str()
                    .unwrap_or("[]"),
            )
            .unwrap();
            return Answer {
                status: ok_status,
                text: json!({ "plugins": plugins }).to_string(),
            };
        }
        let text = parsed["data"][field]
            .as_str()
            .unwrap_or_default()
            .to_string();
        Answer {
            status: ok_status,
            text,
        }
    }

    async fn admin(&self, method: Method, uri: &str, body: Option<Value>) -> Answer {
        self.send(method, uri, Some(&self.admin.clone()), body)
            .await
    }
    async fn install(&self, extra: Value) -> Answer {
        let repo = self
            .admin(
                Method::POST,
                "/api/admin/repositories",
                Some(json!({ "url": INDEX_URL })),
            )
            .await;
        assert_eq!(repo.status, StatusCode::CREATED, "{}", repo.text);
        let mut request = json!({
            "repository_id": repo.json()["id"],
            "plugin_id": "planrs-test.fixture",
            "version": "0.1.0",
            "name": "Fixture",
        });
        for (key, value) in extra.as_object().unwrap() {
            request[key] = value.clone();
        }
        self.admin(Method::POST, "/api/admin/plugins", Some(request))
            .await
    }

    fn plugins(&self) -> Arc<Plugins> {
        self.state.dependencies.plugins.clone().unwrap()
    }
}
#[tokio::test]
async fn plugin_endpoints_are_missing_and_the_catalog_empty_when_plugins_are_off() {
    let workspace = Workspace::new(false).await;
    let id = Uuid::now_v7();
    for (method, uri) in [
        (Method::GET, "/api/admin/plugins".to_owned()),
        (Method::POST, "/api/admin/plugins".to_owned()),
        (Method::GET, "/api/admin/plugins/store".to_owned()),
        (Method::PATCH, format!("/api/admin/plugins/{id}")),
        (Method::GET, format!("/api/admin/plugins/{id}/logs")),
    ] {
        let admin_answer = workspace
            .send(
                method.clone(),
                &uri,
                Some(workspace.admin.as_str()),
                Some(json!({})),
            )
            .await;
        assert_eq!(admin_answer.status, StatusCode::NOT_FOUND, "{method} {uri}");
        assert_eq!(admin_answer.text, "", "{method} {uri}: an empty body");

        let member_answer = workspace
            .send(
                method.clone(),
                &uri,
                Some(workspace.member.as_str()),
                Some(json!({})),
            )
            .await;
        assert_eq!(
            member_answer.status,
            StatusCode::FORBIDDEN,
            "{method} {uri} as non-admin must fail auth before PLUGINS_OFF"
        );

        let anon_answer = workspace
            .send(method.clone(), &uri, None, Some(json!({})))
            .await;
        assert_eq!(
            anon_answer.status,
            StatusCode::UNAUTHORIZED,
            "{method} {uri} unauthenticated must fail auth before PLUGINS_OFF"
        );
    }
    let repos = workspace
        .admin(Method::GET, "/api/admin/repositories", None)
        .await;
    assert_eq!(repos.status, StatusCode::OK);
    assert_eq!(repos.json(), json!([]));
    let catalog = workspace
        .send(
            Method::GET,
            "/api/plugins/catalog",
            Some(&workspace.member),
            None,
        )
        .await;
    assert_eq!(catalog.status, StatusCode::OK);
    assert_eq!(catalog.json(), json!({ "plugins": [] }));
    let signed_out = workspace
        .send(Method::GET, "/api/plugins/catalog", None, None)
        .await;
    assert_eq!(signed_out.status, StatusCode::UNAUTHORIZED);
}
#[tokio::test]
async fn only_administrators_manage_plugins_and_read_their_logs() {
    let workspace = Workspace::new(true).await;
    let installed = workspace.install(json!({})).await.json();
    let id = installed["id"].as_str().unwrap().to_owned();
    for (method, uri) in [
        (Method::GET, "/api/admin/plugins".to_owned()),
        (Method::POST, "/api/admin/plugins".to_owned()),
        (Method::GET, "/api/admin/repositories".to_owned()),
        (Method::POST, "/api/admin/repositories".to_owned()),
        (Method::GET, "/api/admin/plugins/store".to_owned()),
        (Method::POST, "/api/admin/plugins/inspect".to_owned()),
        (Method::PATCH, format!("/api/admin/plugins/{id}")),
        (
            Method::POST,
            format!("/api/admin/plugins/{id}/inspect-update"),
        ),
        (Method::POST, format!("/api/admin/plugins/{id}/upgrade")),
        (Method::DELETE, format!("/api/admin/plugins/{id}")),
        (Method::DELETE, format!("/api/admin/plugins/{id}/storage")),
        (Method::GET, format!("/api/admin/plugins/{id}/logs")),
    ] {
        let signed_out = workspace
            .send(method.clone(), &uri, None, Some(json!({})))
            .await;
        assert_eq!(
            signed_out.status,
            StatusCode::UNAUTHORIZED,
            "{method} {uri}"
        );
        let member = workspace
            .send(
                method.clone(),
                &uri,
                Some(&workspace.member),
                Some(json!({})),
            )
            .await;
        assert_eq!(member.status, StatusCode::FORBIDDEN, "{method} {uri}");
    }
    let still = workspace
        .admin(Method::GET, "/api/admin/plugins", None)
        .await
        .json();
    assert_eq!(still["installations"][0]["name"], "Fixture");
}
#[tokio::test]
async fn an_administrator_installs_a_plugin_and_no_answer_holds_its_secret() {
    let workspace = Workspace::new(true).await;
    let repo = workspace
        .admin(
            Method::POST,
            "/api/admin/repositories",
            Some(json!({ "url": INDEX_URL })),
        )
        .await;
    assert_eq!(repo.status, StatusCode::CREATED);
    let repository_id = repo.json()["id"].clone();
    let repos = workspace
        .admin(Method::GET, "/api/admin/repositories", None)
        .await
        .json();
    assert_eq!(repos.as_array().unwrap().len(), 1);
    assert_eq!(repos[0]["name"], "Test plugins");

    let store = workspace
        .admin(Method::GET, "/api/admin/plugins/store", None)
        .await
        .json();
    let plugin = &store["repositories"][0]["plugins"][0];
    assert_eq!(plugin["id"], "planrs-test.fixture");
    assert_eq!(plugin["installed"], json!([]));

    let inspected = workspace
        .admin(
            Method::POST,
            "/api/admin/plugins/inspect",
            Some(json!({
                "repository_id": repository_id,
                "plugin_id": "planrs-test.fixture",
                "version": "0.1.0",
            })),
        )
        .await
        .json();
    assert_eq!(inspected["problems"], json!([]));
    assert_eq!(inspected["sha256"], sha256_hex(FIXTURE));
    assert!(!inspected["functions"].as_array().unwrap().is_empty());

    let installed = workspace
        .admin(
            Method::POST,
            "/api/admin/plugins",
            Some(json!({
                "repository_id": repository_id,
                "plugin_id": "planrs-test.fixture",
                "version": "0.1.0",
                "name": "Office Fixture",
                "settings": { "level": 2 },
                "secrets": { "token": SECRET },
            })),
        )
        .await;
    assert_eq!(installed.status, StatusCode::CREATED, "{}", installed.text);
    let installed = installed.json();
    assert_eq!(installed["name"], "Office Fixture");
    assert_eq!(installed["plugin_name"], "Fixture");
    assert_eq!(installed["enabled"], true);
    assert_eq!(installed["disabled_reason"], Value::Null);
    assert_eq!(installed["secrets"], json!({ "token": true }));
    assert_eq!(installed["settings"], json!({ "level": 2 }));
    assert_eq!(installed["storage"]["limit"], 1024);

    let listed = workspace
        .admin(Method::GET, "/api/admin/plugins", None)
        .await
        .json();
    assert_eq!(listed["secret_key"], true);
    assert_eq!(
        listed["installations"][0]["secrets"],
        json!({ "token": true })
    );
    let id_str = installed["id"].as_str().unwrap();
    let id = Uuid::parse_str(id_str).unwrap();
    let store = workspace
        .admin(Method::GET, "/api/admin/plugins/store", None)
        .await
        .json();
    assert_eq!(
        store["repositories"][0]["plugins"][0]["installed"],
        json!([{ "id": id_str, "name": "Office Fixture" }])
    );

    let answer = workspace
        .plugins()
        .call(id, "leak", Vec::new(), &CallContext::default())
        .await;
    assert!(answer.is_err());
    let logs = workspace
        .admin(
            Method::GET,
            &format!("/api/admin/plugins/{id_str}/logs"),
            None,
        )
        .await;
    assert_eq!(logs.status, StatusCode::OK);
    assert!(logs.text.contains("[secret]"), "{}", logs.text);

    let catalog = workspace
        .send(
            Method::GET,
            "/api/plugins/catalog",
            Some(&workspace.member),
            None,
        )
        .await
        .json();
    assert_eq!(catalog["plugins"][0]["id"], id_str);
    assert_eq!(catalog["plugins"][0]["name"], "Office Fixture");
    assert!(catalog["plugins"][0].get("settings").is_none());
    let renamed = workspace
        .admin(
            Method::PATCH,
            &format!("/api/admin/plugins/{id_str}"),
            Some(json!({ "name": "Renamed Fixture" })),
        )
        .await;
    assert_eq!(renamed.status, StatusCode::OK, "{}", renamed.text);
    let renamed = renamed.json();
    assert_eq!(renamed["id"], id_str);
    assert_eq!(renamed["name"], "Renamed Fixture");
    assert_eq!(renamed["revision"], installed["revision"]);
    let catalog_after = workspace
        .send(
            Method::GET,
            "/api/plugins/catalog",
            Some(&workspace.member),
            None,
        )
        .await
        .json();
    assert_eq!(catalog_after["plugins"][0]["id"], id_str);
    assert_eq!(catalog_after["plugins"][0]["name"], "Renamed Fixture");

    for body in workspace.bodies.lock().unwrap().iter() {
        assert!(!body.contains(SECRET), "a secret was answered: {body}");
    }
}
#[tokio::test]
async fn what_cannot_be_saved_is_422_with_its_problems_by_field() {
    let workspace = Workspace::new(true).await;
    let refused = workspace
        .install(json!({ "name": "   ", "settings": { "level": 9 } }))
        .await;
    assert_eq!(refused.status, StatusCode::UNPROCESSABLE_ENTITY);
    let problems = refused.json()["problems"].as_array().unwrap().clone();
    let fields: Vec<&str> = problems
        .iter()
        .map(|problem| problem["field"].as_str().unwrap())
        .collect();
    assert_eq!(fields, ["name", "settings.level"]);
    assert!(
        problems
            .iter()
            .all(|problem| problem["message"].is_string())
    );

    let repo = workspace
        .admin(
            Method::POST,
            "/api/admin/repositories",
            Some(json!({ "url": "not-a-url" })),
        )
        .await;
    assert_eq!(repo.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(repo.json()["problems"][0]["field"], "url");

    let malformed = workspace
        .admin(
            Method::POST,
            "/api/admin/plugins",
            Some(json!({ "name": 3 })),
        )
        .await;
    assert_eq!(malformed.status, StatusCode::BAD_REQUEST);
}
#[tokio::test]
async fn an_installation_turned_off_says_an_administrator_did_it() {
    let workspace = Workspace::new(true).await;
    let installed = workspace.install(json!({})).await.json();
    let id = installed["id"].as_str().unwrap().to_owned();
    let off = workspace
        .admin(
            Method::PATCH,
            &format!("/api/admin/plugins/{id}"),
            Some(json!({ "enabled": false })),
        )
        .await;
    assert_eq!(off.status, StatusCode::OK, "{}", off.text);
    let off = off.json();
    assert_eq!(off["enabled"], false);
    assert_eq!(off["disabled_reason"], "admin");
    assert!(off["revision"].as_i64() > installed["revision"].as_i64());
    let catalog = workspace
        .send(
            Method::GET,
            "/api/plugins/catalog",
            Some(&workspace.member),
            None,
        )
        .await
        .json();
    assert_eq!(catalog, json!({ "plugins": [] }));

    let missing = workspace
        .admin(
            Method::PATCH,
            &format!("/api/admin/plugins/{}", Uuid::now_v7()),
            Some(json!({ "enabled": true })),
        )
        .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
    assert!(missing.json()["error"].is_string());

    let removed = workspace
        .admin(Method::DELETE, &format!("/api/admin/plugins/{id}"), None)
        .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT);
    let listed = workspace
        .admin(Method::GET, "/api/admin/plugins", None)
        .await
        .json();
    assert_eq!(listed["installations"], json!([]));
}
#[tokio::test]
async fn the_log_is_paged_oldest_first_and_the_store_can_be_emptied() {
    let workspace = Workspace::new(true).await;
    let installed = workspace.install(json!({})).await.json();
    let id = installed["id"].as_str().unwrap().to_owned();
    let id_uuid = Uuid::parse_str(&id).unwrap();
    for _ in 0..3 {
        workspace
            .plugins()
            .call(id_uuid, "count", Vec::new(), &CallContext::default())
            .await
            .unwrap();
    }
    let workspace = &workspace;
    let logs = |query: &str| {
        let uri = format!("/api/admin/plugins/{id}/logs{query}");
        async move { workspace.admin(Method::GET, &uri, None).await }
    };
    let newest = logs("?limit=2").await.json()["lines"].clone();
    let newest = newest.as_array().unwrap();
    assert_eq!(newest.len(), 2);
    let (first, second) = (
        newest[0]["id"].as_i64().unwrap(),
        newest[1]["id"].as_i64().unwrap(),
    );
    assert!(first < second, "oldest first");
    assert!(
        newest[1]["message"]
            .as_str()
            .unwrap()
            .starts_with("count called")
    );
    assert_eq!(newest[1]["source"], "host");

    let earlier = logs(&format!("?before={first}&limit=1")).await.json()["lines"].clone();
    assert!(earlier[0]["id"].as_i64().unwrap() < first);
    let later = logs(&format!("?after={first}")).await.json()["lines"].clone();
    assert_eq!(later[0]["id"].as_i64(), Some(second));
    let errors = logs("?level=error").await.json()["lines"].clone();
    assert!(
        errors
            .as_array()
            .unwrap()
            .iter()
            .all(|line| line["level"] == "error")
    );
    assert_eq!(logs("?level=loud").await.status, StatusCode::BAD_REQUEST);

    let listed = workspace
        .admin(Method::GET, "/api/admin/plugins", None)
        .await
        .json();
    assert!(listed["installations"][0]["storage"]["used"].as_u64() > Some(0));
    let cleared = workspace
        .admin(
            Method::DELETE,
            &format!("/api/admin/plugins/{id}/storage"),
            None,
        )
        .await;
    assert_eq!(cleared.status, StatusCode::NO_CONTENT);
    let listed = workspace
        .admin(Method::GET, "/api/admin/plugins", None)
        .await
        .json();
    assert_eq!(listed["installations"][0]["storage"]["used"], 0);
}
#[tokio::test]
async fn inspect_update_and_upgrade_endpoints_enforce_breaking_change_acknowledgement() {
    use crate::services::plugins::tests::{DEV_SIGNING_KEY, EXAMPLE_KEY};
    use planrs_plugins::index::{IndexVersion, sign_artifact};

    let transport = Arc::new(FakeTransport::default());
    let base_index = index_bytes(&sha256_hex(FIXTURE));
    transport.put(INDEX_URL, base_index);
    transport.put("https://plugins.test/fixture.wasm", FIXTURE);
    let marker = b"\x0dplanrs-plugin";
    let pos = FIXTURE
        .windows(marker.len())
        .rposition(|window| window == marker)
        .unwrap();
    let mut start = pos - 1;
    while start > 0 && FIXTURE[start] != 0x00 {
        start -= 1;
    }
    let v2_toml = include_str!("../../plugins/fixture/planrs-plugin.toml")
        .replace(r#"version = "0.1.0""#, r#"version = "2.0.0""#);
    let v2_bytes = planrs_plugins::pack(
        &FIXTURE[..start],
        &v2_toml,
        std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/plugins/fixture/wit")),
    )
    .unwrap();
    let v2_sig = sign_artifact(&v2_bytes, DEV_SIGNING_KEY).unwrap();
    transport.put("https://plugins.test/fixture-2.0.0.wasm", v2_bytes.clone());

    let repositories = Arc::new(Repositories::new(
        Arc::new(InMemoryStoreRepositoryStore::new()),
        transport.clone(),
        false,
    ));
    let plugins = Arc::new(
        Plugins::new(
            Arc::new(InMemoryPluginRepository::new()),
            repositories.clone(),
            transport.clone(),
            Some(SecretKey::parse(&SecretKey::generate_base64()).unwrap()),
        )
        .unwrap()
        .publishing_catalog(false),
    );
    let users = Arc::new(InMemoryUserRepository::new());
    let documents = Arc::new(InMemoryDocumentRepository::default());
    let access = Arc::new(InMemoryAccessRepository::sharing(&users));
    let sessions = Arc::new(InMemorySessionRepository::with_users(users.clone()));
    let state = Arc::new(AppState::new(Dependencies {
        user_repository: users.clone(),
        document_repository: documents.clone(),
        session_repository: sessions.clone(),
        access_repository: access.clone(),
        onboarding_repository: Arc::new(InMemoryOnboardingRepository::with_users(users.clone())),
        invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
        document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(documents, access)),
        oidc: None,
        blob_store: super::tests::test_blob_store(),
        link_previews: None,
        repositories: Some(repositories),
        plugins: Some(plugins),
        themes: None,
        pool_demand: None,
    }));
    crate::services::seed::seed_roles(users.as_ref())
        .await
        .unwrap();
    let user = User::new("root".to_owned(), "x".to_owned()).with_role("admin");
    users.create_user(&user).await.unwrap();
    let admin = format!("root-{}", Uuid::now_v7());
    sessions
        .create_session(&hash_session_token(&admin), user.id, &user.password_hash)
        .await
        .unwrap();
    let workspace = Workspace {
        app: app_with_state(state.clone()),
        state,
        admin,
        member: String::new(),
        bodies: Mutex::new(Vec::new()),
    };

    let installed = workspace.install(json!({})).await.json();
    let id = installed["id"].as_str().unwrap().to_owned();
    let repository_id = installed["repository_id"].as_str().unwrap().to_owned();
    assert_eq!(installed["public_key"], EXAMPLE_KEY);
    let mut updated_index: planrs_plugins::Index =
        serde_json::from_slice(&index_bytes(&sha256_hex(FIXTURE))).unwrap();
    updated_index.plugins[0].versions.push(IndexVersion {
        version: "2.0.0".to_owned(),
        url: "fixture-2.0.0.wasm".to_owned(),
        sha256: sha256_hex(&v2_bytes),
        size: v2_bytes.len() as u64,
        host: "planrs:plugin@0.1.0".to_owned(),
        signature: v2_sig,
    });
    transport.put(INDEX_URL, updated_index.to_json());

    let store = workspace
        .admin(Method::GET, "/api/admin/plugins/store", None)
        .await
        .json();
    assert_eq!(store["updates"].as_array().unwrap().len(), 1);
    assert_eq!(store["updates"][0]["latest_version"], "2.0.0");

    let inspected = workspace
        .admin(
            Method::POST,
            &format!("/api/admin/plugins/{id}/inspect-update"),
            Some(json!({ "repository_id": repository_id, "version": "2.0.0" })),
        )
        .await;
    assert_eq!(inspected.status, StatusCode::OK, "{}", inspected.text);
    assert_eq!(inspected.json()["compatibility"]["has_breaking"], true);

    let unacked = workspace
        .admin(
            Method::POST,
            &format!("/api/admin/plugins/{id}/upgrade"),
            Some(json!({ "repository_id": repository_id, "version": "2.0.0" })),
        )
        .await;
    assert_eq!(unacked.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        unacked.json()["problems"][0]["field"],
        "acknowledge_breaking"
    );

    let upgraded = workspace
        .admin(
            Method::POST,
            &format!("/api/admin/plugins/{id}/upgrade"),
            Some(json!({
                "repository_id": repository_id,
                "version": "2.0.0",
                "acknowledge_breaking": true
            })),
        )
        .await;
    assert_eq!(upgraded.status, StatusCode::OK, "{}", upgraded.text);
    assert_eq!(upgraded.json()["version"], "2.0.0");
}
#[tokio::test]
async fn background_restart_endpoint_and_catalog_visibility_enforce_admin_and_grants() {
    let transport = Arc::new(FakeTransport::default());
    transport.put(INDEX_URL, background_index_bytes());
    transport.put(
        "https://plugins.test/fixture-background.wasm",
        FIXTURE_BACKGROUND,
    );
    let repositories = Arc::new(Repositories::new(
        Arc::new(InMemoryStoreRepositoryStore::new()),
        transport.clone(),
        false,
    ));
    let plugins = Arc::new(
        Plugins::new(
            Arc::new(InMemoryPluginRepository::new()),
            repositories.clone(),
            transport,
            Some(SecretKey::parse(&SecretKey::generate_base64()).unwrap()),
        )
        .unwrap()
        .publishing_catalog(false),
    );
    let users = Arc::new(InMemoryUserRepository::new());
    let documents = Arc::new(InMemoryDocumentRepository::default());
    let access = Arc::new(InMemoryAccessRepository::sharing(&users));
    let sessions = Arc::new(InMemorySessionRepository::with_users(users.clone()));
    let state = Arc::new(AppState::new(Dependencies {
        user_repository: users.clone(),
        document_repository: documents.clone(),
        session_repository: sessions.clone(),
        access_repository: access.clone(),
        onboarding_repository: Arc::new(InMemoryOnboardingRepository::with_users(users.clone())),
        invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
        document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(documents, access)),
        oidc: None,
        blob_store: super::tests::test_blob_store(),
        link_previews: None,
        repositories: Some(repositories),
        plugins: Some(plugins),
        themes: None,
        pool_demand: None,
    }));
    crate::services::seed::seed_roles(users.as_ref())
        .await
        .unwrap();
    let admin_user = User::new("root".to_owned(), "x".to_owned()).with_role("admin");
    let member_user = User::new("mia".to_owned(), "x".to_owned()).with_role("member");
    users.create_user(&admin_user).await.unwrap();
    users.create_user(&member_user).await.unwrap();
    let admin = format!("root-{}", Uuid::now_v7());
    let member = format!("mia-{}", Uuid::now_v7());
    sessions
        .create_session(
            &hash_session_token(&admin),
            admin_user.id,
            &admin_user.password_hash,
        )
        .await
        .unwrap();
    sessions
        .create_session(
            &hash_session_token(&member),
            member_user.id,
            &member_user.password_hash,
        )
        .await
        .unwrap();
    let workspace = Workspace {
        app: app_with_state(state.clone()),
        state,
        admin,
        member,
        bodies: Mutex::new(Vec::new()),
    };

    let repo = workspace
        .admin(
            Method::POST,
            "/api/admin/repositories",
            Some(json!({ "url": INDEX_URL })),
        )
        .await
        .json();
    let repository_id = repo["id"].as_str().unwrap();

    let inspect = workspace
        .admin(
            Method::POST,
            "/api/admin/plugins/inspect",
            Some(json!({
                "repository_id": repository_id,
                "plugin_id": "planrs-test.fixture-background",
                "version": "0.1.0"
            })),
        )
        .await;
    assert_eq!(inspect.status, StatusCode::OK, "{}", inspect.text);
    let inspected = inspect.json();
    assert_eq!(inspected["triggers"].as_array().unwrap().len(), 2);
    assert!(
        inspected["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("background"))
    );

    let created = workspace
        .admin(
            Method::POST,
            "/api/admin/plugins",
            Some(json!({
                "repository_id": repository_id,
                "plugin_id": "planrs-test.fixture-background",
                "version": "0.1.0",
                "name": "Background Monitor",
                "settings": { "mode": "normal" }
            })),
        )
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.text);
    let inst = created.json();
    let id = inst["id"].as_str().unwrap();
    assert_eq!(inst["limits"]["background_allowed"], true);
    assert_eq!(inst["triggers"].as_array().unwrap().len(), 2);
    assert_eq!(inst["background"]["status"], "stopped");
    let forbidden = workspace
        .send(
            Method::POST,
            &format!("/api/admin/plugins/{id}/background/restart"),
            Some(&workspace.member),
            None,
        )
        .await;
    assert_eq!(forbidden.status, StatusCode::FORBIDDEN);
    let restarted = workspace
        .admin(
            Method::POST,
            &format!("/api/admin/plugins/{id}/background/restart"),
            None,
        )
        .await;
    assert_eq!(restarted.status, StatusCode::OK, "{}", restarted.text);
    assert_eq!(restarted.json()["revision"], 2);
    let catalog = workspace
        .send(
            Method::GET,
            "/api/plugins/catalog",
            Some(&workspace.member),
            None,
        )
        .await
        .json();
    assert_eq!(
        catalog["plugins"][0]["triggers"].as_array().unwrap().len(),
        2
    );
    let patched = workspace
        .admin(
            Method::PATCH,
            &format!("/api/admin/plugins/{id}"),
            Some(json!({ "limits": { "background_allowed": false } })),
        )
        .await;
    assert_eq!(patched.status, StatusCode::OK, "{}", patched.text);
    assert_eq!(patched.json()["background"]["status"], "not_granted");

    let catalog_after = workspace
        .send(
            Method::GET,
            "/api/plugins/catalog",
            Some(&workspace.member),
            None,
        )
        .await
        .json();
    assert!(
        catalog_after["plugins"][0]
            .get("triggers")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    );

    let refused_restart = workspace
        .admin(
            Method::POST,
            &format!("/api/admin/plugins/{id}/background/restart"),
            None,
        )
        .await;
    assert_eq!(refused_restart.status, StatusCode::UNPROCESSABLE_ENTITY);
}
