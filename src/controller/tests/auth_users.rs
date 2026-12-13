//! Authentication, setup, sessions, invitations, and user administration tests.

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

// Requirement: log in with `POST /api/login` and JSON `{username,
// password}`. The returned session cookie is required for GraphQL and
// WebSocket routes, and the GraphQL `me` query returns `{id, username,
// role}`. The cookie is only persisted after the password verifies.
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

    let Err((status, _)) = login(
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
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

// Requirement: a fresh workspace requires setup. The first visitor creates
// the administrator account from the setup screen; that request logs them
// in, grants the admin role workspace administration, creates no documents
// (the web client adds the demo content), and rejects any later attempt.
// FR-WORKSPACE-003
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
    assert_eq!(admin["groups"], json!(["admin"]));

    let users = state
        .dependencies
        .user_repository
        .list_users()
        .await
        .unwrap();
    assert_eq!(users.len(), 1);
    assert_eq!(users[0].groups, vec!["admin".to_string()]);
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
    // FR-WORKSPACE-003, FR-WORKSPACE-006, FR-ACCESS-005: the built-in admin
    // group holds the sole workspace admin relation; it needs no folder or
    // index grant.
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

// Requirement: concurrent first-visitor requests cannot both become the
// administrator.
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
    assert_eq!(users[0].groups, vec!["admin".to_string()]);
}

// Requirement: administrators create single-use invitation links with
// chosen groups. The link carries a URL-encoded code; the visitor redeems it
// to create their own account with those groups. Expired, cancelled, and
// already-used links are rejected. Any administrator can cancel an
// outstanding invitation.
// FR-MEMBER-013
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

    // The same link cannot be redeemed twice.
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

    // A second invitation can be cancelled before it is used.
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

    // Expired invitations are rejected by both validation and redemption.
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

    // A duplicate username does not burn the invitation; the visitor can
    // retry with a different username while the link is still active.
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

    // A pinned username is carried by the invitation and wins over any
    // username submitted by the visitor.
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

    // Members cannot create invitations.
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

// Requirement: administrators can list, create, rename, reset, update groups,
// or remove workspace users through GraphQL (`Query.users`,
// `Mutation.{createUser,updateUser,deleteUser}`). Passwords are bcrypt-hashed
// and never returned; ids are UUIDv7. User-management mutations require admin,
// while a user may still update their own username/password from Settings.
// FR-MEMBER-008, FR-GRAPHQL-061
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

// FR-AUTH-012, FR-AUTH-015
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
    // A plain logout keeps the device's data (FR-AUTH-018).
    assert!(response.headers().get("clear-site-data").is_none());
    // Only the connections opened with the signed-out session end.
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

    // Without a session there is nothing to end, and nothing to reveal.
    let response = logout(
        State(state.clone()),
        Query(LogoutParams::default()),
        axum::http::HeaderMap::new(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
}

// FR-AUTH-018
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

    // The member's own sign-out ends its session and clears the site's
    // storage, never cookies of other sites under the same domain.
    let response = forget(Some("mine"), Some("same-origin")).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let directives = response.headers()["clear-site-data"].to_str().unwrap();
    assert_eq!(directives, "\"storage\"");
    let cookie = response.headers()[SET_COOKIE].to_str().unwrap();
    assert!(cookie.starts_with("session=;"), "{cookie}");
    // A browser that does not say where the request came from still gets it.
    let response = forget(Some("lax"), None).await;
    assert!(response.headers().get("clear-site-data").is_some());

    // A request from another site, or one that ended no session (a
    // cross-site form carries no `SameSite=Lax` cookie), wipes nothing.
    let response = forget(Some("forged"), Some("cross-site")).await;
    assert!(response.headers().get("clear-site-data").is_none());
    let response = forget(None, Some("same-origin")).await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(response.headers().get("clear-site-data").is_none());
}

// FR-AUTH-016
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

    // Data routes refuse the cookie of an ended session, and keep it.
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
    // A live session and no cookie at all are served as before.
    let response = send("POST", "/api/graphql", Some("live"), me.clone()).await;
    assert_eq!(response.status(), StatusCode::OK);
    let response = send("POST", "/api/graphql", None, me.clone()).await;
    assert_eq!(response.status(), StatusCode::OK);

    // The endpoints that work signed out ignore the stale cookie.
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

// FR-AUTH-017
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

    // Without a cookie the connection is the public user, as before.
    let mut public = server.connect_anonymous().await;
    assert!(matches!(
        next_message(&mut public).await,
        ClientMessage::Text(_)
    ));
}

// FR-MEMBER-007, FR-MEMBER-012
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
    // Carol manages the workspace through a grant of her own, so she can
    // act on administrators without holding the `admin` group.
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

    // While another administrator remains, one may leave `admin`.
    assert_eq!(
        gql_code(&set_groups(carol_session(), bob.id, &["member"]).await),
        None
    );

    // Alice is the last administrator: she cannot leave `admin` or be deleted.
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

    // Editing her non-admin groups while keeping `admin` succeeds, including
    // when she edits herself.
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

    // Even with a second admin, an admin cannot remove `admin` from themselves.
    assert_eq!(
        gql_code(&set_groups(carol_session(), bob.id, &["admin", "member"]).await),
        None
    );
    let body = set_groups(alice_session, alice.id, &["member"]).await;
    assert_eq!(gql_code(&body), Some("BAD_REQUEST"), "{body}");
}

/// Whether the server ends the connection within a few seconds.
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

// FR-AUTH-011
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

    // This connection was left open: it still answers.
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

// FR-AUTH-011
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

    // A group membership change: the connection was opened as a member.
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

    // A removed account, and one whose password was replaced.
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

// Requirement: removing a user is a soft delete. The row, access
// relations, document ownership, and activity history are retained so the
// account can be restored later, but the user disappears from listings,
// lookups, and login. Existing sessions are invalidated immediately. A
// deleted username may be reused by a new account. A user cannot remove
// itself, and the last remaining user cannot be removed.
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
        caller,
        "mutation($id: String!) { deleteUser(id: $id) }",
        Some(json!({ "id": bob_id.to_string() })),
    )
    .await;
    assert_eq!(body["data"]["deleteUser"], json!(true), "{body}");

    // The account row and its data remain, but it is invisible to lookups,
    // listings, and new logins.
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
    // Existing sessions are invalidated immediately.
    assert!(
        state
            .dependencies
            .session_repository
            .get_session_user("bob-session-hash")
            .await
            .unwrap()
            .is_none()
    );

    // Ownership and grants are retained for a future restore.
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

    // A deleted username can be reused; the old row stays as history.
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
