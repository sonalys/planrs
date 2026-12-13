//! Workspace group management (`FR-WORKSPACE-006`, `FR-MEMBER-008`,
//! `FR-MEMBER-010`–`FR-MEMBER-013`, DR-0094): built-in `admin` is the sole
//! administrator group, users may hold multiple groups, and administrators
//! create and delete custom groups.

use super::access::{AccessPrincipal, can_manage_workspace};
use super::events::{
    AccessEvent, access_subject_key, publish_subject_relations, subscribe_access_events,
};
use super::graphql::{GraphqlRequest, execute_graphql};
use super::router::{AppState, Dependencies, app_with_state};
use super::session::AuthenticatedUser;
use crate::{
    adapters::memory::{
        InMemoryAccessRepository, InMemoryDocumentBatchWriter, InMemoryDocumentRepository,
        InMemoryInvitationRepository, InMemoryOnboardingRepository, InMemorySessionRepository,
        InMemoryUserRepository,
    },
    ports::repository::{InvitationId, SubjectId, User, UserRepository},
};
use axum::{
    Json,
    body::{Body, to_bytes},
    extract::{Extension, State},
    http::{Request, StatusCode},
};
use serde_json::{Value, json};
use std::sync::Arc;
use tower::ServiceExt as _;

struct Workspace {
    state: Arc<AppState>,
    root: User,
    mia: User,
}

impl Workspace {
    /// `root` administers through the built-in `admin` group; `mia` is in `member`.
    async fn new() -> Self {
        let users = Arc::new(InMemoryUserRepository::new());
        let documents = Arc::new(InMemoryDocumentRepository::default());
        let access = Arc::new(InMemoryAccessRepository::sharing(&users));
        let state = Arc::new(AppState::new(Dependencies {
            user_repository: users.clone(),
            document_repository: documents.clone(),
            session_repository: Arc::new(InMemorySessionRepository::with_users(users.clone())),
            access_repository: access.clone(),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::with_users(
                users.clone(),
            )),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(documents, access)),
            oidc: None,
            blob_store: super::tests::test_blob_store(),
            link_previews: None,
            plugins: None,
            themes: None,
            pool_demand: None,
        }));
        crate::services::seed::seed_groups(users.as_ref())
            .await
            .unwrap();
        let root = User::new("root".to_string(), "x".to_string()).with_groups(["admin"]);
        let mia = User::new("mia".to_string(), "x".to_string());
        users.create_user(&root).await.unwrap();
        users.create_user(&mia).await.unwrap();
        Self { state, root, mia }
    }

    fn session(user: &User) -> Extension<AuthenticatedUser> {
        Extension(AuthenticatedUser {
            user_id: user.id,
            username: user.username.clone(),
            groups: user.groups.clone(),
        })
    }

    async fn user(&self, id: crate::ports::repository::UserId) -> User {
        self.state
            .dependencies
            .user_repository
            .get_user_by_id(id)
            .await
            .unwrap()
            .unwrap()
    }

    async fn graphql(&self, as_user: Option<&User>, query: &str, variables: Value) -> Value {
        let response = execute_graphql(
            State(self.state.clone()),
            as_user.map(Self::session),
            Json(GraphqlRequest {
                query: query.to_string(),
                variables: Some(variables),
                operation_name: None,
            }),
        )
        .await;
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn create(&self, as_user: &User, name: &str) -> (StatusCode, String) {
        let body = self
            .graphql(
                Some(as_user),
                "mutation($name: String!) { createGroup(name: $name) { name builtin } }",
                json!({ "name": name }),
            )
            .await;
        graphql_status(&body, "createGroup", StatusCode::CREATED)
    }

    async fn delete(&self, name: &str) -> (StatusCode, String) {
        let body = self
            .graphql(
                Some(&self.root),
                "mutation($name: String!) { deleteGroup(name: $name) }",
                json!({ "name": name }),
            )
            .await;
        graphql_status(&body, "deleteGroup", StatusCode::NO_CONTENT)
    }

    async fn groups(&self) -> Value {
        let body = self
            .graphql(Some(&self.root), "{ groups { name builtin } }", json!({}))
            .await;
        assert!(
            body["errors"].as_array().is_none_or(Vec::is_empty),
            "{body}"
        );
        body["data"]["groups"].clone()
    }

    async fn administers(&self, user: &User) -> bool {
        let user = self.user(user.id).await;
        let principal = AccessPrincipal::from_user(&Self::session(&user).0);
        can_manage_workspace(&self.state, &principal).await.unwrap()
    }

    async fn set_groups(&self, user: &User, groups: &[&str]) -> User {
        let updated = User {
            groups: groups.iter().map(|group| (*group).to_string()).collect(),
            ..self.user(user.id).await
        };
        self.state
            .dependencies
            .user_repository
            .update_user(&updated.summary())
            .await
            .unwrap();
        self.user(user.id).await
    }
}

fn graphql_status(body: &Value, field: &str, ok_status: StatusCode) -> (StatusCode, String) {
    if let Some(errors) = body["errors"].as_array()
        && !errors.is_empty()
    {
        let status = match errors[0]["extensions"]["code"].as_str() {
            Some("BAD_REQUEST") => StatusCode::BAD_REQUEST,
            Some("FORBIDDEN") => StatusCode::FORBIDDEN,
            Some("NOT_FOUND") => StatusCode::NOT_FOUND,
            Some("CONFLICT") => StatusCode::CONFLICT,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        let message = errors[0]["message"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        return (status, message);
    }
    let payload = if ok_status == StatusCode::NO_CONTENT {
        String::new()
    } else {
        body["data"][field].to_string()
    };
    (ok_status, payload)
}

// FR-WORKSPACE-006, FR-MEMBER-011, FR-GRAPHQL-034
#[tokio::test]
async fn groups_are_listed_with_built_in_flags() {
    let workspace = Workspace::new().await;
    assert_eq!(
        workspace.groups().await,
        json!([
            { "name": "admin", "builtin": true },
            { "name": "member", "builtin": true },
        ])
    );
    // Authenticated members can read the group directory (FR-GRAPHQL-034);
    // unauthenticated visitors are refused.
    let member_groups = workspace
        .graphql(
            Some(&workspace.mia),
            "{ groups { name builtin } }",
            json!({}),
        )
        .await;
    assert_eq!(
        member_groups["data"]["groups"],
        json!([
            { "name": "admin", "builtin": true },
            { "name": "member", "builtin": true },
        ])
    );
    let anon = workspace
        .graphql(None, "{ groups { name builtin } }", json!({}))
        .await;
    assert_eq!(anon["errors"][0]["extensions"]["code"], "FORBIDDEN");
}

// FR-MEMBER-008, FR-WORKSPACE-006
#[tokio::test]
async fn administrators_create_non_admin_groups_with_valid_names() {
    let workspace = Workspace::new().await;
    for name in ["", "Engineering", "two words", "public", "eng/ops"] {
        let (status, body) = workspace.create(&workspace.root, name).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{name:?}");
        assert_eq!(
            body,
            "Use lowercase letters, numbers, hyphens, and underscores"
        );
    }
    let (status, _) = workspace.create(&workspace.mia, "engineering").await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, body) = workspace.create(&workspace.root, "engineering").await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap(),
        json!({ "name": "engineering", "builtin": false })
    );
    let (status, body) = workspace.create(&workspace.root, "engineering").await;
    assert_eq!(
        (status, body.as_str()),
        (StatusCode::CONFLICT, "Group already exists")
    );

    // Custom groups carry no system-level workspace capability.
    let relations = workspace
        .state
        .dependencies
        .access_repository
        .list_subject_relations(&SubjectId::group("engineering"))
        .await
        .unwrap();
    assert!(relations.is_empty());

    let mia = workspace
        .set_groups(&workspace.mia, &["member", "engineering"])
        .await;
    assert!(!workspace.administers(&mia).await);

    // Legacy REST /api/groups/{name} does not exist (DR-0111).
    let response = app_with_state(workspace.state.clone())
        .oneshot(
            Request::patch("/api/groups/engineering")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"is_admin":true}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
}

// FR-MEMBER-012, FR-MEMBER-013
#[tokio::test]
async fn group_grant_fan_out_preserves_all_groups_held_by_a_member() {
    let workspace = Workspace::new().await;
    workspace.create(&workspace.root, "engineering").await;
    workspace.create(&workspace.root, "design").await;
    let mia = workspace
        .set_groups(&workspace.mia, &["member", "engineering", "design"])
        .await;
    assert_eq!(mia.groups, ["design", "engineering", "member"]);

    let access = &workspace.state.dependencies.access_repository;
    access
        .set_relation(
            &SubjectId::group("design"),
            "folder",
            crate::services::seed::RESOURCES_FOLDER,
            "viewer",
        )
        .await
        .unwrap();
    let mut events = subscribe_access_events(
        &workspace.state,
        access_subject_key(&SubjectId::user(mia.id)),
    );
    access
        .set_relation(
            &SubjectId::group("engineering"),
            "folder",
            crate::services::seed::PROJECTS_FOLDER,
            "editor",
        )
        .await
        .unwrap();
    publish_subject_relations(&workspace.state, &SubjectId::group("engineering"))
        .await
        .unwrap();

    match events.try_recv() {
        Ok(AccessEvent::Relations(relations)) => {
            assert!(relations.iter().any(|relation| {
                relation.subject_id == SubjectId::group("engineering")
                    && relation.relation == "editor"
            }));
            assert!(relations.iter().any(|relation| {
                relation.subject_id == SubjectId::group("design") && relation.relation == "viewer"
            }));
        }
        _ => panic!("expected a relations snapshot containing grants from all groups"),
    }
}

// FR-MEMBER-010
#[tokio::test]
async fn deleting_a_group_removes_its_grants_when_unused() {
    let workspace = Workspace::new().await;
    for name in ["admin", "member"] {
        let (status, body) = workspace.delete(name).await;
        assert_eq!(
            (status, body.as_str()),
            (StatusCode::BAD_REQUEST, "Built-in groups cannot be deleted")
        );
    }
    assert_eq!(workspace.delete("missing").await.0, StatusCode::NOT_FOUND);

    workspace.create(&workspace.root, "engineering").await;
    let access = &workspace.state.dependencies.access_repository;
    access
        .set_relation(
            &SubjectId::group("engineering"),
            "folder",
            crate::services::seed::WORKSPACE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();

    // Held by a live account alongside another group.
    workspace
        .set_groups(&workspace.mia, &["member", "engineering"])
        .await;
    let in_use = (
        StatusCode::CONFLICT,
        "The group is still held by a member or an active invitation".to_string(),
    );
    assert_eq!(workspace.delete("engineering").await, in_use);
    workspace.set_groups(&workspace.mia, &["member"]).await;

    // Offered by an active invitation alongside another group.
    let invitations = &workspace.state.dependencies.invitation_repository;
    let invitation = InvitationId::new();
    invitations
        .create_invitation(
            invitation,
            "hash",
            &["member".to_string(), "engineering".to_string()],
            None,
            false,
            workspace.root.id,
            chrono::Utc::now() + chrono::Duration::days(1),
        )
        .await
        .unwrap();
    assert_eq!(workspace.delete("engineering").await, in_use);
    assert!(invitations.revoke_invitation(invitation).await.unwrap());

    assert_eq!(
        workspace.delete("engineering").await.0,
        StatusCode::NO_CONTENT
    );
    assert!(
        access
            .list_subject_relations(&SubjectId::group("engineering"))
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        !workspace
            .groups()
            .await
            .as_array()
            .unwrap()
            .iter()
            .any(|group| group["name"] == "engineering")
    );
}
