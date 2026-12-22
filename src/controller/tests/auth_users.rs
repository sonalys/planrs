use std::collections::BTreeMap;

use axum::{
    Json,
    body::to_bytes,
    extract::{Path, Query, State},
    http::{
        StatusCode,
        header::{COOKIE, SET_COOKIE},
    },
};
use serde_json::json;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message as ClientMessage;

use super::*;
use crate::{
    controller::{
        events::{AccessEvent, access_subject_key, subscribe_access_events},
        graphql::{GraphqlRequest, execute_graphql},
        invitations::{
            AcceptInvitationRequest, accept_invitation, get_invitation, hash_invitation_code,
        },
        router::app_with_state,
        session::{LoginRequest, LogoutParams, login, logout},
        setup::{SetupRequest, create_initial_admin, setup_status},
    },
    ports::repository::InvitationId,
    services::documents::create_document_service,
};

async fn gql(
    state: &Arc<AppState>,
    caller: Option<Extension<AuthenticatedUser>>,
    query: &str,
    variables: Option<Value>,
) -> Value {
    let response = execute_graphql(
        State(state.clone()),
        caller,
        Json(GraphqlRequest {
            query: query.to_string(),
            variables,
            operation_name: None,
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

fn gql_code(body: &Value) -> Option<&str> {
    body["errors"]
        .as_array()
        .and_then(|errors| errors.first())
        .and_then(|error| error["extensions"]["code"].as_str())
}
#[tokio::test]
async fn login_sets_persisted_session_only_after_password_verification() {
    let user_repository = Arc::new(InMemoryUserRepository::new());
    let session_repository = Arc::new(InMemorySessionRepository::with_users(
        user_repository.clone(),
    ));
    let user = test_user("alice".to_string(), "correct-password");
    let user_id = user.id;
    user_repository.create_user(&user).await.unwrap();

    let state = Arc::new(AppState::new(Dependencies {
        user_repository,
        document_repository: Arc::new(InMemoryDocumentRepository::default()),
        session_repository: session_repository.clone(),
        access_repository: Arc::new(InMemoryAccessRepository::default()),
        onboarding_repository: Arc::new(InMemoryOnboardingRepository::new()),
        invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
        document_batch_writer: detached_batch_writer(),
        oidc: None,
        blob_store: test_blob_store(),
        link_previews: None,
        repositories: None,
        plugins: None,
        themes: None,
        pool_demand: None,
    }));
    let response = login(
        State(state.clone()),
        Json(LoginRequest {
            username: "alice".to_string(),
            password: "correct-password".to_string(),
        }),
    )
    .await
    .unwrap();

    let cookie = response
        .headers()
        .get(SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap();
    assert!(cookie.starts_with("session="));
    assert!(cookie.contains("HttpOnly"));
    assert!(cookie.contains("SameSite=Lax"));
    assert!(cookie.contains("Path=/"));
    assert!(cookie.contains("Max-Age=34560000"));
    assert!(cookie.contains("Secure"));
    let session_id = cookie
        .split(';')
        .next()
        .unwrap()
        .strip_prefix("session=")
        .unwrap();
    assert_eq!(
        session_repository
            .get_session_user(&hash_session_token(session_id))
            .await
            .unwrap()
            .map(|user| user.id),
        Some(user_id)
    );

    let Err(error) = login(
        State(state.clone()),
        Json(LoginRequest {
            username: "alice".to_string(),
            password: "wrong-password".to_string(),
        }),
    )
    .await
    else {
        panic!("invalid password should fail");
    };
    assert_eq!(error.status(), StatusCode::UNAUTHORIZED);
}
#[tokio::test]
async fn first_visitor_creates_the_admin_account_without_documents() {
    let state = test_state();
    let response = setup_status(State(state.clone())).await;
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let status: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(status["required"], true);

    let response = create_initial_admin(
        State(state.clone()),
        Json(SetupRequest {
            username: "admin".to_string(),
            password: "secret".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let cookie = response
        .headers()
        .get(SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(cookie.starts_with("session="));
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let admin: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(admin["username"], "admin");
    assert_eq!(admin["groups"], json!(["admin", "member"]));

    let users = state
        .dependencies
        .user_repository
        .list_users()
        .await
        .unwrap();
    assert_eq!(users.len(), 1);
    assert_eq!(
        users[0].groups,
        vec!["admin".to_string(), "member".to_string()]
    );
    let documents = state
        .dependencies
        .document_repository
        .list_documents(None, 10, &BTreeMap::new(), false)
        .await
        .unwrap();
    assert!(documents.is_empty(), "setup must not create documents");
    let index = state
        .dependencies
        .document_repository
        .list_documents(
            None,
            10,
            &BTreeMap::from([("content_type".to_string(), "workspace-index".to_string())]),
            false,
        )
        .await
        .unwrap();
    assert!(index.is_empty(), "setup must not create a workspace index");
    let admin_relations = state
        .dependencies
        .access_repository
        .list_subject_relations(&SubjectId::group("admin"))
        .await
        .unwrap();
    let granted: Vec<_> = admin_relations
        .iter()
        .map(|granted| {
            (
                granted.object_type.as_str(),
                granted.object_id.as_str(),
                granted.relation.as_str(),
            )
        })
        .collect();
    assert_eq!(
        granted,
        [("system", crate::auth::WORKSPACE_SYSTEM, "admin")],
        "the admin group holds exactly the workspace admin grant"
    );
    let relations = state
        .dependencies
        .access_repository
        .list_subject_relations(&SubjectId::user(users[0].id))
        .await
        .unwrap();
    assert!(relations.iter().any(|relation| {
        relation.object_type == "folder" && relation.object_id.as_str() == WORKSPACE_FOLDER
    }));

    let response = setup_status(State(state.clone())).await;
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let status: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(status["required"], false);

    let response = create_initial_admin(
        State(state.clone()),
        Json(SetupRequest {
            username: "intruder".to_string(),
            password: "secret".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
}
#[tokio::test]
async fn concurrent_setup_creates_exactly_one_admin() {
    let state = test_state();
    let first = create_initial_admin(
        State(state.clone()),
        Json(SetupRequest {
            username: "first".to_string(),
            password: "first-password".to_string(),
        }),
    );
    let second = create_initial_admin(
        State(state.clone()),
        Json(SetupRequest {
            username: "second".to_string(),
            password: "second-password".to_string(),
        }),
    );
    let (first, second) = tokio::join!(first, second);
    let mut statuses = [first.status().as_u16(), second.status().as_u16()];
    statuses.sort_unstable();
    assert_eq!(statuses, [201, 409]);
    let users = state
        .dependencies
        .user_repository
        .list_users()
        .await
        .unwrap();
    assert_eq!(users.len(), 1);
    assert_eq!(
        users[0].groups,
        vec!["admin".to_string(), "member".to_string()]
    );
}
#[tokio::test]
async fn invitations_create_members_and_can_be_cancelled() {
    let state = test_state();
    grant_admin_relations(&state).await;
    state
        .dependencies
        .user_repository
        .ensure_group("engineering")
        .await
        .unwrap();
    let admin = test_user("admin".to_string(), "secret").with_groups(["admin"]);
    let admin_id = admin.id;
    state
        .dependencies
        .user_repository
        .create_user(&admin)
        .await
        .unwrap();
    let caller = authenticated(admin_id, "admin", "admin");

    let create_inv = async |caller: Option<Extension<AuthenticatedUser>>,
                            groups: Option<Vec<&str>>,
                            username: Option<&str>,
                            pin_username: bool| {
        gql(
            &state,
            caller,
            r"mutation($groups: [String!], $username: String, $pinUsername: Boolean) {
                createInvitation(groups: $groups, username: $username, pinUsername: $pinUsername) {
                    code
                    invitation { id groups username usernamePinned expiresAt }
                }
            }",
            Some(json!({
                "groups": groups,
                "username": username,
                "pinUsername": pin_username,
            })),
        )
        .await
    };

    let body = create_inv(
        caller.clone(),
        Some(vec!["member", "engineering"]),
        None,
        false,
    )
    .await;
    assert_eq!(gql_code(&body), None, "{body}");
    let created = &body["data"]["createInvitation"];
    let code = created["code"].as_str().unwrap().to_string();
    let invitation_id = InvitationId::parse(created["invitation"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        created["invitation"]["groups"],
        json!(["engineering", "member"])
    );
    assert!(created["invitation"]["expiresAt"].is_string());

    let response = get_invitation(State(state.clone()), Path(code.clone())).await;
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let details: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(details["groups"], json!(["engineering", "member"]));

    let response = accept_invitation(
        State(state.clone()),
        Path(code.clone()),
        Json(AcceptInvitationRequest {
            username: "bob".to_string(),
            password: "bob-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let cookie = response
        .headers()
        .get(SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(cookie.starts_with("session="));
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let bob: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(bob["groups"], json!(["engineering", "member"]));
    let response = accept_invitation(
        State(state.clone()),
        Path(code.clone()),
        Json(AcceptInvitationRequest {
            username: "carol".to_string(),
            password: "carol-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let body = create_inv(caller.clone(), Some(vec!["admin"]), None, false).await;
    let created = &body["data"]["createInvitation"];
    let cancelled_id = InvitationId::parse(created["invitation"]["id"].as_str().unwrap()).unwrap();
    let cancelled_code = created["code"].as_str().unwrap().to_string();
    let body = gql(
        &state,
        caller.clone(),
        "mutation($id: String!) { revokeInvitation(id: $id) }",
        Some(json!({ "id": cancelled_id.to_string() })),
    )
    .await;
    assert_eq!(body["data"]["revokeInvitation"], json!(true), "{body}");
    let response = accept_invitation(
        State(state.clone()),
        Path(cancelled_code),
        Json(AcceptInvitationRequest {
            username: "carol".to_string(),
            password: "carol-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let expired_code = "expired-invitation-code";
    state
        .dependencies
        .invitation_repository
        .create_invitation(
            InvitationId::new(),
            &hash_invitation_code(expired_code),
            &["member".to_string()],
            None,
            false,
            admin_id,
            chrono::Utc::now() - chrono::Duration::days(1),
        )
        .await
        .unwrap();
    let response = get_invitation(State(state.clone()), Path(expired_code.to_string())).await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let response = accept_invitation(
        State(state.clone()),
        Path(expired_code.to_string()),
        Json(AcceptInvitationRequest {
            username: "dave".to_string(),
            password: "dave-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let body = create_inv(caller.clone(), Some(vec!["member"]), None, false).await;
    let retry_code = body["data"]["createInvitation"]["code"]
        .as_str()
        .unwrap()
        .to_string();
    let response = accept_invitation(
        State(state.clone()),
        Path(retry_code.clone()),
        Json(AcceptInvitationRequest {
            username: "bob".to_string(),
            password: "other-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    let response = accept_invitation(
        State(state.clone()),
        Path(retry_code),
        Json(AcceptInvitationRequest {
            username: "erin".to_string(),
            password: "erin-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let body = create_inv(caller.clone(), None, Some("pinned_user"), true).await;
    assert_eq!(gql_code(&body), None, "{body}");
    let created = &body["data"]["createInvitation"];
    assert_eq!(created["invitation"]["username"], "pinned_user");
    assert_eq!(created["invitation"]["usernamePinned"], true);
    assert_eq!(created["invitation"]["groups"], json!(["member"]));
    let pinned_code = created["code"].as_str().unwrap().to_string();
    let response = get_invitation(State(state.clone()), Path(pinned_code.clone())).await;
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let details: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(details["username"], "pinned_user");
    assert_eq!(details["username_pinned"], true);
    let response = accept_invitation(
        State(state.clone()),
        Path(pinned_code),
        Json(AcceptInvitationRequest {
            username: "ignored_name".to_string(),
            password: "pinned-password".to_string(),
        }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let created_user: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(created_user["username"], "pinned_user");

    let body = gql(
        &state,
        caller.clone(),
        "mutation($id: String!) { archiveInvitation(id: $id) }",
        Some(json!({ "id": invitation_id.to_string() })),
    )
    .await;
    assert_eq!(body["data"]["archiveInvitation"], json!(true), "{body}");

    let body = gql(&state, caller, "{ invitations { id } }", None).await;
    assert_eq!(gql_code(&body), None, "{body}");
    let invitations = body["data"]["invitations"].as_array().unwrap();
    assert_eq!(invitations.len(), 4);
    assert!(
        !invitations
            .iter()
            .any(|invitation| { invitation["id"] == json!(invitation_id.to_string()) })
    );
    let member = test_user("member".to_string(), "secret");
    let member_id = member.id;
    state
        .dependencies
        .user_repository
        .create_user(&member)
        .await
        .unwrap();
    let body = create_inv(
        authenticated(member_id, "member", "member"),
        Some(vec!["admin"]),
        None,
        false,
    )
    .await;
    assert_eq!(gql_code(&body), Some("FORBIDDEN"), "{body}");
}
#[tokio::test]
async fn users_can_be_managed() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let alice = test_user("alice".to_string(), "secret").with_groups(["admin"]);
    let alice_id = alice.id;
    assert_eq!(alice_id.as_uuid().get_version_num(), 7);
    state
        .dependencies
        .user_repository
        .create_user(&alice)
        .await
        .unwrap();
    let caller = Some(Extension(AuthenticatedUser {
        user_id: alice_id,
        username: "alice".to_string(),
        groups: vec!["admin".to_string()],
    }));

    let body = gql(
        &state,
        caller.clone(),
        r"mutation($username: String!, $password: String!, $groups: [String!]) {
            createUser(username: $username, password: $password, groups: $groups) {
                id username groups
            }
        }",
        Some(json!({ "username": "bob", "password": "password", "groups": null })),
    )
    .await;
    assert_eq!(gql_code(&body), None, "{body}");
    let created = &body["data"]["createUser"];
    let bob_id = UserId::parse(created["id"].as_str().unwrap()).unwrap();
    assert_eq!(bob_id.as_uuid().get_version_num(), 7);
    assert_eq!(created["username"], "bob");
    assert_eq!(created["groups"], json!(["member"]));

    let body = gql(
        &state,
        caller.clone(),
        "{ users { id username groups } }",
        None,
    )
    .await;
    assert_eq!(gql_code(&body), None, "{body}");
    assert_eq!(body["data"]["users"].as_array().unwrap().len(), 2);

    let body = gql(
        &state,
        caller.clone(),
        r"mutation($id: String!, $username: String, $password: String) {
            updateUser(id: $id, username: $username, password: $password) { id username }
        }",
        Some(json!({
            "id": bob_id.to_string(),
            "username": "robert",
            "password": "new-password",
        })),
    )
    .await;
    assert_eq!(gql_code(&body), None, "{body}");
    assert_eq!(body["data"]["updateUser"]["username"], "robert");

    let body = gql(
        &state,
        caller.clone(),
        "mutation($id: String!) { deleteUser(id: $id) }",
        Some(json!({ "id": bob_id.to_string() })),
    )
    .await;
    assert_eq!(body["data"]["deleteUser"], json!(true), "{body}");

    let body = gql(
        &state,
        caller,
        "mutation($id: String!) { deleteUser(id: $id) }",
        Some(json!({ "id": alice_id.to_string() })),
    )
    .await;
    assert_eq!(gql_code(&body), Some("BAD_REQUEST"), "{body}");
}
#[tokio::test]
async fn logout_ends_the_session_and_clears_the_cookie() {
    let state = test_state();
    let user = test_user("alice".to_string(), "secret");
    state
        .dependencies
        .user_repository
        .create_user(&user)
        .await
        .unwrap();
    let sessions = &state.dependencies.session_repository;
    for token in ["this-device", "another-device"] {
        sessions
            .create_session(&hash_session_token(token), user.id, &user.password_hash)
            .await
            .unwrap();
    }
    let signed_in = async |token: &str| {
        sessions
            .get_session_user(&hash_session_token(token))
            .await
            .unwrap()
            .is_some()
    };

    let mut connections =
        subscribe_access_events(&state, access_subject_key(&SubjectId::user(user.id)));
    let mut headers = axum::http::HeaderMap::new();
    headers.insert(COOKIE, "theme=dark; session=this-device".parse().unwrap());
    let response = logout(
        State(state.clone()),
        Query(LogoutParams::default()),
        headers,
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(response.headers().get("clear-site-data").is_none());
    assert!(matches!(
        connections.try_recv(),
        Ok(AccessEvent::SessionEnded { session }) if session == hash_session_token("this-device")
    ));
    assert!(connections.try_recv().is_err());
    let cookie = response.headers()[SET_COOKIE].to_str().unwrap();
    assert!(cookie.starts_with("session=;"), "{cookie}");
    assert!(cookie.contains("Max-Age=0"), "{cookie}");
    assert!(cookie.contains("HttpOnly"), "{cookie}");

    assert!(!signed_in("this-device").await);
    assert!(
        signed_in("another-device").await,
        "other devices stay signed in"
    );
    let response = logout(
        State(state.clone()),
        Query(LogoutParams::default()),
        axum::http::HeaderMap::new(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
}
#[tokio::test]
async fn a_logout_that_forgets_the_device_clears_storage_but_not_cookies() {
    let state = test_state();
    let user = test_user("alice".to_string(), "secret");
    state
        .dependencies
        .user_repository
        .create_user(&user)
        .await
        .unwrap();
    for token in ["mine", "forged", "lax"] {
        state
            .dependencies
            .session_repository
            .create_session(&hash_session_token(token), user.id, &user.password_hash)
            .await
            .unwrap();
    }
    let forget = |token: Option<&str>, site: Option<&str>| {
        let state = state.clone();
        let mut headers = axum::http::HeaderMap::new();
        if let Some(token) = token {
            headers.insert(COOKIE, format!("session={token}").parse().unwrap());
        }
        if let Some(site) = site {
            headers.insert("sec-fetch-site", site.parse().unwrap());
        }
        async move {
            logout(
                State(state),
                Query(LogoutParams {
                    forget_device: true,
                }),
                headers,
            )
            .await
        }
    };
    let response = forget(Some("mine"), Some("same-origin")).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let directives = response.headers()["clear-site-data"].to_str().unwrap();
    assert_eq!(directives, "\"storage\"");
    let cookie = response.headers()[SET_COOKIE].to_str().unwrap();
    assert!(cookie.starts_with("session=;"), "{cookie}");
    let response = forget(Some("lax"), None).await;
    assert!(response.headers().get("clear-site-data").is_some());
    let response = forget(Some("forged"), Some("cross-site")).await;
    assert!(response.headers().get("clear-site-data").is_none());
    let response = forget(None, Some("same-origin")).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(response.headers().get("clear-site-data").is_none());
}
#[tokio::test]
async fn an_ended_session_is_refused_rather_than_served_as_the_public_user() {
    let state = test_state();
    let user = test_user("alice".to_string(), "secret");
    state
        .dependencies
        .user_repository
        .create_user(&user)
        .await
        .unwrap();
    state
        .dependencies
        .session_repository
        .create_session(&hash_session_token("live"), user.id, &user.password_hash)
        .await
        .unwrap();
    let app = app_with_state(state);
    let send = async |method: &str, uri: &str, cookie: Option<&str>, body: Value| {
        let mut request = axum::http::Request::builder()
            .method(method)
            .uri(uri)
            .header(axum::http::header::CONTENT_TYPE, "application/json");
        if let Some(token) = cookie {
            request = request.header(COOKIE, format!("session={token}"));
        }
        let request = request
            .body(axum::body::Body::from(body.to_string()))
            .unwrap();
        tower::ServiceExt::oneshot(app.clone(), request)
            .await
            .unwrap()
    };
    let me = json!({ "query": "{ me { id } }" });
    for (method, uri, body) in [
        ("POST", "/api/graphql", me.clone()),
        (
            "GET",
            "/api/blobs/00000000-0000-0000-0000-000000000000",
            Value::Null,
        ),
    ] {
        let response = send(method, uri, Some("ended"), body).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{uri}");
        assert!(response.headers().get(SET_COOKIE).is_none(), "{uri}");
    }
    let response = send("POST", "/api/graphql", Some("live"), me.clone()).await;
    assert_eq!(response.status(), StatusCode::OK);
    let response = send("POST", "/api/graphql", None, me.clone()).await;
    assert_eq!(response.status(), StatusCode::OK);
    for (method, uri, body) in [
        ("GET", "/api/setup", Value::Null),
        ("GET", "/api/auth/methods", Value::Null),
        ("GET", "/api/invitations/code/unknown", Value::Null),
        ("POST", "/api/logout", Value::Null),
        (
            "POST",
            "/api/login",
            json!({ "username": "alice", "password": "secret" }),
        ),
    ] {
        let response = send(method, uri, Some("ended"), body).await;
        assert_ne!(response.status(), StatusCode::UNAUTHORIZED, "{uri}");
    }
}
#[tokio::test]
async fn an_ended_session_closes_the_websocket_with_4401() {
    let server = TestServer::start().await;
    let (_, token) = server.session("alice", "member").await;
    server
        .state
        .dependencies
        .session_repository
        .delete_session(&hash_session_token(&token))
        .await
        .unwrap();

    let mut socket = server.connect(&token).await;
    match next_message(&mut socket).await {
        ClientMessage::Close(Some(frame)) => assert_eq!(u16::from(frame.code), 4401),
        other => panic!("expected a 4401 close, got {other:?}"),
    }
    let mut public = server.connect_anonymous().await;
    assert!(matches!(
        next_message(&mut public).await,
        ClientMessage::Text(_)
    ));
}
#[tokio::test]
async fn the_last_administrator_keeps_the_admin_group_and_the_account() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let users = &state.dependencies.user_repository;
    crate::services::seed::seed_groups(users.as_ref())
        .await
        .unwrap();
    users.ensure_group("engineering").await.unwrap();

    let alice = test_user("alice".to_string(), "secret").with_groups(["admin", "engineering"]);
    let bob = test_user("bob".to_string(), "secret").with_groups(["admin"]);
    let carol = test_user("carol".to_string(), "secret");
    for user in [&alice, &bob, &carol] {
        users.create_user(user).await.unwrap();
    }
    state
        .dependencies
        .access_repository
        .set_relation(&SubjectId::user(carol.id), "system", "workspace", "admin")
        .await
        .unwrap();
    let carol_session = || {
        Some(Extension(AuthenticatedUser {
            user_id: carol.id,
            username: carol.username.clone(),
            groups: carol.groups.clone(),
        }))
    };
    let set_groups = async |caller: Option<Extension<AuthenticatedUser>>,
                            target: UserId,
                            groups: &[&str]| {
        gql(
            &state,
            caller,
            "mutation($id: String!, $groups: [String!]) { updateUser(id: $id, groups: $groups) { id groups } }",
            Some(json!({ "id": target.to_string(), "groups": groups })),
        )
        .await
    };
    let groups_of = async |id: UserId| users.get_user_by_id(id).await.unwrap().unwrap().groups;
    assert_eq!(
        gql_code(&set_groups(carol_session(), bob.id, &["member"]).await),
        None
    );
    assert_eq!(
        gql_code(&set_groups(carol_session(), alice.id, &["member", "engineering"]).await),
        Some("BAD_REQUEST")
    );
    assert_eq!(
        groups_of(alice.id).await,
        vec!["admin".to_string(), "engineering".to_string()]
    );
    let body = gql(
        &state,
        carol_session(),
        "mutation($id: String!) { deleteUser(id: $id) }",
        Some(json!({ "id": alice.id.to_string() })),
    )
    .await;
    assert_eq!(gql_code(&body), Some("BAD_REQUEST"), "{body}");
    let alice_session = Some(Extension(AuthenticatedUser {
        user_id: alice.id,
        username: alice.username.clone(),
        groups: vec!["admin".to_string(), "engineering".to_string()],
    }));
    let body = set_groups(alice_session.clone(), alice.id, &["admin", "member"]).await;
    assert_eq!(gql_code(&body), None, "{body}");
    assert_eq!(
        groups_of(alice.id).await,
        vec!["admin".to_string(), "member".to_string()]
    );
    assert_eq!(
        gql_code(&set_groups(carol_session(), bob.id, &["admin", "member"]).await),
        None
    );
    let body = set_groups(alice_session, alice.id, &["member"]).await;
    assert_eq!(gql_code(&body), Some("BAD_REQUEST"), "{body}");
}
async fn closes(socket: &mut ClientSocket) -> bool {
    timeout(Duration::from_secs(5), async {
        loop {
            match socket.next().await {
                None | Some(Err(_) | Ok(ClientMessage::Close(_))) => break,
                Some(Ok(_)) => {}
            }
        }
    })
    .await
    .is_ok()
}
#[tokio::test]
async fn changing_your_own_password_keeps_this_session_and_ends_the_others() {
    let server = TestServer::start().await;
    let (alice_id, this_device) = server.session("alice", "member").await;
    let alice = server
        .state
        .dependencies
        .user_repository
        .get_user_by_id(alice_id)
        .await
        .unwrap()
        .unwrap();
    let other_device = "alice-other-device";
    let sessions = &server.state.dependencies.session_repository;
    sessions
        .create_session(
            &hash_session_token(other_device),
            alice_id,
            &alice.password_hash,
        )
        .await
        .unwrap();
    let mut here = server.connect(&this_device).await;
    consume_initial_access(&mut here).await;
    let mut there = server.connect(other_device).await;
    consume_initial_access(&mut there).await;
    let mut access_events = subscribe_access_events(
        &server.state,
        access_subject_key(&SubjectId::user(alice_id)),
    );

    let app = app_with_state(server.state.clone());
    let request = axum::http::Request::builder()
        .method("POST")
        .uri("/api/graphql")
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .header(COOKIE, format!("session={this_device}"))
        .body(axum::body::Body::from(
            json!({
                "query": "mutation($id: String!, $password: String) { updateUser(id: $id, password: $password) { id } }",
                "variables": { "id": alice_id.to_string(), "password": "a-new-password" }
            })
            .to_string(),
        ))
        .unwrap();
    let response = tower::ServiceExt::oneshot(app, request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let has_set_cookie = response.headers().get(SET_COOKIE).is_some();
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(gql_code(&body), None, "{body}");
    assert!(
        matches!(
            access_events.try_recv(),
            Ok(AccessEvent::Revoked {
                keep_session: Some(kept),
            }) if kept == hash_session_token(&this_device)
        ),
        "password-only update preserves the caller's session rather than revoking all"
    );
    assert!(
        !has_set_cookie,
        "the session stays; no new cookie is needed"
    );

    assert!(closes(&mut there).await, "the other device is disconnected");
    let resolves = async |token: &str| {
        sessions
            .get_session_user(&hash_session_token(token))
            .await
            .unwrap()
            .is_some()
    };
    assert!(resolves(&this_device).await);
    assert!(!resolves(other_device).await);
    let document = server
        .document(json!({ "content_type": "page", "folder": WORKSPACE_FOLDER }))
        .await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "document",
            &document.id.to_string(),
            "viewer",
        )
        .await;
    assert!(!subscribe_stream(&mut here, document.id).await.is_empty());
}
#[tokio::test]
async fn open_connections_end_when_the_account_behind_them_changes() {
    let server = TestServer::start().await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let admin = || {
        Some(Extension(AuthenticatedUser {
            user_id: admin_id,
            username: "admin".to_string(),
            groups: vec!["admin".to_string()],
        }))
    };
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let mut bob = server.connect(&bob_token).await;
    consume_initial_access(&mut bob).await;
    let body = gql(
        &server.state,
        admin(),
        "mutation($id: String!, $groups: [String!]) { updateUser(id: $id, groups: $groups) { id } }",
        Some(json!({ "id": bob_id.to_string(), "groups": ["admin"] })),
    )
    .await;
    assert_eq!(gql_code(&body), None, "{body}");
    assert!(
        closes(&mut bob).await,
        "a group membership change ends the connection"
    );
    let (carol_id, carol_token) = server.session("carol", "member").await;
    let mut carol = server.connect(&carol_token).await;
    consume_initial_access(&mut carol).await;
    let mut bystander = server.connect(&bob_token).await;
    consume_initial_access(&mut bystander).await;
    let body = gql(
        &server.state,
        admin(),
        "mutation($id: String!, $password: String) { updateUser(id: $id, password: $password) { id } }",
        Some(json!({ "id": carol_id.to_string(), "password": "a-new-password" })),
    )
    .await;
    assert_eq!(gql_code(&body), None, "{body}");
    assert!(
        closes(&mut carol).await,
        "a new password ends the connection"
    );
    assert!(
        server
            .state
            .dependencies
            .session_repository
            .get_session_user(&hash_session_token(&carol_token))
            .await
            .unwrap()
            .is_none(),
        "a new password ends the stored sessions too"
    );

    let body = gql(
        &server.state,
        admin(),
        "mutation($id: String!) { deleteUser(id: $id) }",
        Some(json!({ "id": bob_id.to_string() })),
    )
    .await;
    assert_eq!(body["data"]["deleteUser"], json!(true), "{body}");
    assert!(
        closes(&mut bystander).await,
        "a removed account is disconnected"
    );
}
#[tokio::test]
async fn soft_deleting_a_user_keeps_their_data_and_blocks_login() {
    let state = test_state();
    grant_admin_relations(&state).await;
    let alice = test_user("alice".to_string(), "secret").with_groups(["admin"]);
    let alice_id = alice.id;
    let bob = test_user("bob".to_string(), "secret");
    let bob_id = bob.id;
    for user in [&alice, &bob] {
        state
            .dependencies
            .user_repository
            .create_user(user)
            .await
            .unwrap();
    }
    state
        .dependencies
        .access_repository
        .set_relation(
            &SubjectId::user(bob_id),
            "folder",
            WORKSPACE_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    state
        .dependencies
        .session_repository
        .create_session("bob-session-hash", bob_id, &bob.password_hash)
        .await
        .unwrap();
    let document = create_document_service(
        &state,
        &member_principal(bob_id),
        json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Bob's page"
        }),
    )
    .await
    .unwrap();
    let caller = Some(Extension(AuthenticatedUser {
        user_id: alice_id,
        username: "alice".to_string(),
        groups: vec!["admin".to_string()],
    }));

    let body = gql(
        &state,
        caller.clone(),
        "mutation($id: String!) { deleteUser(id: $id) }",
        Some(json!({ "id": bob_id.to_string() })),
    )
    .await;
    assert_eq!(body["data"]["deleteUser"], json!(true), "{body}");
    let active_users = gql(&state, caller.clone(), "{ users { id username } }", None).await;
    assert!(
        active_users["data"]["users"]
            .as_array()
            .unwrap()
            .iter()
            .all(|user| user["id"] != bob_id.to_string()),
        "{active_users}"
    );
    let all_users = gql(
        &state,
        caller.clone(),
        "{ users(includeDeleted: true) { id username groups deletedAt } }",
        None,
    )
    .await;
    let deleted_bob = all_users["data"]["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|user| user["id"] == bob_id.to_string())
        .expect("soft-deleted user present when includeDeleted is true");
    assert_eq!(deleted_bob["username"], "bob");
    assert_eq!(deleted_bob["groups"], json!([]));
    assert!(deleted_bob["deletedAt"].is_string());
    let activity = gql(
        &state,
        caller,
        "query($id: String!) { documentActivity(id: $id) { author { id username } } }",
        Some(json!({ "id": document.id.to_string() })),
    )
    .await;
    assert_eq!(
        activity["data"]["documentActivity"]["author"],
        json!({ "id": bob_id.to_string(), "username": "bob" }),
        "{activity}"
    );
    assert!(
        state
            .dependencies
            .user_repository
            .get_user_by_id(bob_id)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        state
            .dependencies
            .user_repository
            .get_user_by_username("bob")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        state
            .dependencies
            .user_repository
            .list_users()
            .await
            .unwrap()
            .iter()
            .all(|user| user.id != bob_id)
    );
    assert!(
        state
            .dependencies
            .session_repository
            .get_session_user("bob-session-hash")
            .await
            .unwrap()
            .is_none()
    );
    let owners = state
        .dependencies
        .access_repository
        .list_object_relations("document", &document.id.to_string())
        .await
        .unwrap()
        .into_iter()
        .filter(|relation| relation.relation == "owner")
        .map(|relation| relation.subject_id)
        .collect::<Vec<_>>();
    assert_eq!(owners, vec![SubjectId::user(bob_id)]);
    assert!(
        state
            .dependencies
            .access_repository
            .list_subject_relations(&SubjectId::user(bob_id))
            .await
            .unwrap()
            .iter()
            .any(|relation| relation.object_type == "folder")
    );
    let replacement = test_user("bob".to_string(), "secret");
    state
        .dependencies
        .user_repository
        .create_user(&replacement)
        .await
        .unwrap();
    assert!(
        state
            .dependencies
            .user_repository
            .get_user_by_username("bob")
            .await
            .unwrap()
            .is_some_and(|user| user.id == replacement.id)
    );
}
#[tokio::test]
async fn auth_and_permission_errors_include_acknowledged_planrs_error_body() {
    let state = test_state();
    let user = test_user("alice".to_string(), "secret");
    state
        .dependencies
        .user_repository
        .create_user(&user)
        .await
        .unwrap();
    let app = app_with_state(state);
    let read_json = async |response: axum::response::Response| -> Value {
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    };

    let expired = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/graphql")
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .header(COOKIE, "session=expired-token")
            .body(axum::body::Body::from(
                json!({ "query": "{ me { id } }" }).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(expired.status(), StatusCode::UNAUTHORIZED);
    let expired_body = read_json(expired).await;
    assert_eq!(expired_body["planrs_error"], json!(true));
    assert_eq!(expired_body["code"], json!("SESSION_EXPIRED"));

    let unauth_push = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri("/api/push/recurring-tasks")
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(unauth_push.status(), StatusCode::UNAUTHORIZED);
    let unauth_push_body = read_json(unauth_push).await;
    assert_eq!(unauth_push_body["planrs_error"], json!(true));
    assert_eq!(unauth_push_body["code"], json!("UNAUTHENTICATED"));

    let bad_login = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/login")
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .body(axum::body::Body::from(
                json!({ "username": "alice", "password": "wrong" }).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(bad_login.status(), StatusCode::UNAUTHORIZED);
    let bad_login_body = read_json(bad_login).await;
    assert_eq!(bad_login_body["planrs_error"], json!(true));
    assert_eq!(bad_login_body["code"], json!("INVALID_CREDENTIALS"));

    let cross_origin = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/graphql")
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .header("sec-fetch-site", "cross-site")
            .body(axum::body::Body::from(
                json!({ "query": "{ me { id } }" }).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(cross_origin.status(), StatusCode::FORBIDDEN);
    let cross_origin_body = read_json(cross_origin).await;
    assert_eq!(cross_origin_body["planrs_error"], json!(true));
    assert_eq!(cross_origin_body["code"], json!("FORBIDDEN"));

    let gql_forbidden = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/graphql")
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .body(axum::body::Body::from(
                json!({ "query": "{ users { id } }" }).to_string(),
            ))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(gql_forbidden.status(), StatusCode::OK);
    let gql_body = read_json(gql_forbidden).await;
    assert_eq!(
        gql_body["errors"][0]["extensions"]["planrs_error"],
        json!(true)
    );
    assert_eq!(
        gql_body["errors"][0]["extensions"]["code"],
        json!("FORBIDDEN")
    );
}

#[tokio::test]
async fn non_oidc_users_can_update_their_name_and_external_avatar_url() {
    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let app = app_with_state(server.state.clone());

    let post_gql = async |token: &str, query: &str, variables: Value| {
        let request = axum::http::Request::builder()
            .method("POST")
            .uri("/api/graphql")
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .header(COOKIE, format!("session={token}"))
            .body(axum::body::Body::from(
                json!({ "query": query, "variables": variables }).to_string(),
            ))
            .unwrap();
        let response = tower::ServiceExt::oneshot(app.clone(), request)
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice::<Value>(&bytes).unwrap()
    };

    let me = post_gql(
        &alice_token,
        "{ me { id username firstName lastName avatarUrl oidcManaged } }",
        json!({}),
    )
    .await;
    assert_eq!(me["data"]["me"]["oidcManaged"], json!(false));
    assert_eq!(me["data"]["me"]["firstName"], Value::Null);
    assert_eq!(me["data"]["me"]["lastName"], Value::Null);
    assert_eq!(me["data"]["me"]["avatarUrl"], Value::Null);

    let updated = post_gql(
        &alice_token,
        "mutation($id: String!, $firstName: String, $lastName: String, $avatarUrl: String) { \
            updateUser(id: $id, firstName: $firstName, lastName: $lastName, avatarUrl: $avatarUrl) { \
                id username firstName lastName avatarUrl \
            } \
        }",
        json!({
            "id": alice_id.to_string(),
            "firstName": "  Ada  ",
            "lastName": "Lovelace",
            "avatarUrl": "https://example.com/ada.png",
        }),
    )
    .await;
    assert_eq!(gql_code(&updated), None, "{updated}");
    assert_eq!(updated["data"]["updateUser"]["firstName"], json!("Ada"));
    assert_eq!(updated["data"]["updateUser"]["lastName"], json!("Lovelace"));
    assert_eq!(
        updated["data"]["updateUser"]["avatarUrl"],
        json!("https://example.com/ada.png")
    );

    let me = post_gql(
        &alice_token,
        "{ me { firstName lastName avatarUrl oidcManaged } }",
        json!({}),
    )
    .await;
    assert_eq!(
        me["data"]["me"],
        json!({
            "firstName": "Ada",
            "lastName": "Lovelace",
            "avatarUrl": "https://example.com/ada.png",
            "oidcManaged": false,
        })
    );

    let partial = post_gql(
        &alice_token,
        "mutation($id: String!, $lastName: String) { \
            updateUser(id: $id, lastName: $lastName) { firstName lastName avatarUrl } \
        }",
        json!({
            "id": alice_id.to_string(),
            "lastName": "",
        }),
    )
    .await;
    assert_eq!(gql_code(&partial), None, "{partial}");
    assert_eq!(partial["data"]["updateUser"]["firstName"], json!("Ada"));
    assert_eq!(partial["data"]["updateUser"]["lastName"], Value::Null);
    assert_eq!(
        partial["data"]["updateUser"]["avatarUrl"],
        json!("https://example.com/ada.png")
    );

    let cleared_avatar = post_gql(
        &alice_token,
        "mutation($id: String!, $avatarUrl: String) { \
            updateUser(id: $id, avatarUrl: $avatarUrl) { firstName lastName avatarUrl } \
        }",
        json!({
            "id": alice_id.to_string(),
            "avatarUrl": "",
        }),
    )
    .await;
    assert_eq!(gql_code(&cleared_avatar), None, "{cleared_avatar}");
    assert_eq!(
        cleared_avatar["data"]["updateUser"]["firstName"],
        json!("Ada")
    );
    assert_eq!(
        cleared_avatar["data"]["updateUser"]["avatarUrl"],
        Value::Null
    );

    for bad_avatar in [
        "javascript:alert(1)",
        "data:image/png;base64,AAAA",
        &format!("/api/avatars/{}.png", "a".repeat(64)),
    ] {
        let rejected = post_gql(
            &alice_token,
            "mutation($id: String!, $avatarUrl: String) { \
                updateUser(id: $id, avatarUrl: $avatarUrl) { avatarUrl } \
            }",
            json!({
                "id": alice_id.to_string(),
                "avatarUrl": bad_avatar,
            }),
        )
        .await;
        assert_eq!(gql_code(&rejected), Some("BAD_REQUEST"), "{bad_avatar}");
    }

    let control_name = post_gql(
        &alice_token,
        "mutation($id: String!, $firstName: String) { \
            updateUser(id: $id, firstName: $firstName) { firstName } \
        }",
        json!({
            "id": alice_id.to_string(),
            "firstName": "Ada\nEvil",
        }),
    )
    .await;
    assert_eq!(gql_code(&control_name), Some("BAD_REQUEST"));

    let long_name = post_gql(
        &alice_token,
        "mutation($id: String!, $firstName: String) { \
            updateUser(id: $id, firstName: $firstName) { firstName } \
        }",
        json!({
            "id": alice_id.to_string(),
            "firstName": "a".repeat(101),
        }),
    )
    .await;
    assert_eq!(gql_code(&long_name), Some("BAD_REQUEST"));
}

#[tokio::test]
async fn non_oidc_users_can_upload_fetch_and_remove_avatars_safely() {
    use crate::controller::blobs::{BLOB_GRACE_PERIOD, maintain_blobs};
    use crate::ports::blob_store::BlobStream;
    use futures_util::stream;
    use std::time::SystemTime;

    let server = TestServer::start().await;
    let (alice_id, alice_token) = server.session("alice", "member").await;
    let (_bob_id, bob_token) = server.session("bob", "member").await;
    server
        .grant(
            &SubjectId::user(alice_id),
            "folder",
            WORKSPACE_FOLDER,
            "viewer",
        )
        .await;
    server
        .state
        .dependencies
        .user_repository
        .set_user_profile(
            alice_id,
            &crate::ports::repository::UserProfile {
                first_name: Some("Alice".to_string()),
                last_name: Some("Liddell".to_string()),
                avatar_url: None,
            },
        )
        .await
        .unwrap();

    let app = app_with_state(server.state.clone());
    let png = b"\x89PNG\r\n\x1a\navatar-image-bytes";

    let unauth = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/me/avatar")
            .body(axum::body::Body::from(png.as_slice()))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    let cross_origin = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/me/avatar")
            .header(COOKIE, format!("session={alice_token}"))
            .header("sec-fetch-site", "cross-site")
            .body(axum::body::Body::from(png.as_slice()))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(cross_origin.status(), StatusCode::FORBIDDEN);

    let bad_format = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/me/avatar")
            .header(COOKIE, format!("session={alice_token}"))
            .header(axum::http::header::CONTENT_TYPE, "image/svg+xml")
            .body(axum::body::Body::from("<svg></svg>"))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(bad_format.status(), StatusCode::BAD_REQUEST);

    let uploaded = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/me/avatar")
            .header(COOKIE, format!("session={alice_token}"))
            .header(axum::http::header::CONTENT_TYPE, "image/png")
            .body(axum::body::Body::from(png.as_slice()))
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(uploaded.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(uploaded.into_body(), usize::MAX).await.unwrap()).unwrap();
    let avatar_url = body["avatar_url"].as_str().unwrap().to_string();
    let file = avatar_url
        .strip_prefix("/api/avatars/")
        .expect("uploaded avatar URL should start with /api/avatars/");
    let (hash, ext) = file
        .rsplit_once('.')
        .expect("avatar URL should include an extension");
    assert_eq!(hash.len(), 64, "{avatar_url}");
    assert_eq!(ext, "png", "{avatar_url}");
    assert_eq!(body["first_name"], json!("Alice"));
    assert_eq!(body["last_name"], json!("Liddell"));

    let unauth_get = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri(&avatar_url)
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(unauth_get.status(), StatusCode::UNAUTHORIZED);

    let fetched = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri(&avatar_url)
            .header(COOKIE, format!("session={bob_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(fetched.status(), StatusCode::OK);
    assert_eq!(
        fetched.headers()[axum::http::header::CONTENT_TYPE],
        "image/png"
    );
    assert_eq!(
        fetched.headers()[axum::http::header::CONTENT_DISPOSITION],
        "inline"
    );
    assert_eq!(
        fetched.headers()[axum::http::header::X_CONTENT_TYPE_OPTIONS],
        "nosniff"
    );
    let etag = fetched.headers()[axum::http::header::ETAG]
        .to_str()
        .unwrap()
        .to_string();
    let fetched_bytes = to_bytes(fetched.into_body(), usize::MAX).await.unwrap();
    assert_eq!(fetched_bytes.as_ref(), png);

    let not_modified = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri(&avatar_url)
            .header(COOKIE, format!("session={bob_token}"))
            .header(axum::http::header::IF_NONE_MATCH, &etag)
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(not_modified.status(), StatusCode::NOT_MODIFIED);

    let private_bytes = bytes::Bytes::from_static(b"\x89PNG\r\n\x1a\nprivate-document-blob");
    let stream: BlobStream = Box::pin(stream::once(async move { Ok(private_bytes) }));
    let private_put = server
        .state
        .dependencies
        .blob_store
        .put(stream, 1024)
        .await
        .unwrap();
    let probed_private = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri(format!("/api/avatars/{}.png", private_put.key))
            .header(COOKIE, format!("session={bob_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(probed_private.status(), StatusCode::NOT_FOUND);

    let future = SystemTime::now() + BLOB_GRACE_PERIOD + Duration::from_secs(60);
    let kept = maintain_blobs(
        server.state.dependencies.document_repository.as_ref(),
        server.state.dependencies.user_repository.as_ref(),
        server.state.dependencies.blob_store.as_ref(),
        future,
    )
    .await
    .unwrap();
    assert_eq!(kept.files, 1);

    let still_there = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri(&avatar_url)
            .header(COOKIE, format!("session={alice_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(still_there.status(), StatusCode::OK);

    let removed = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("DELETE")
            .uri("/api/me/avatar")
            .header(COOKIE, format!("session={alice_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(removed.status(), StatusCode::OK);
    let removed_body: Value =
        serde_json::from_slice(&to_bytes(removed.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(removed_body["avatar_url"], Value::Null);
    assert_eq!(removed_body["first_name"], json!("Alice"));

    let gone = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .method("GET")
            .uri(&avatar_url)
            .header(COOKIE, format!("session={alice_token}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(gone.status(), StatusCode::NOT_FOUND);

    let swept = maintain_blobs(
        server.state.dependencies.document_repository.as_ref(),
        server.state.dependencies.user_repository.as_ref(),
        server.state.dependencies.blob_store.as_ref(),
        future,
    )
    .await
    .unwrap();
    assert_eq!(swept.files, 1);
}
