//! Workspace group management (`FR-WORKSPACE-006`, `FR-MEMBER-008`,
//! `FR-MEMBER-010`–`FR-MEMBER-013`, DR-0094): built-in `admin` is the sole
//! administrator group, users may hold multiple groups, and administrators
//! create and delete custom groups.

use super::access::workspace_admin_capability;
use super::events::{
    AccessEvent, access_subject_key, publish_subject_relations, subscribe_access_events,
};
use super::groups::{CreateGroupRequest, create_group, delete_group, list_groups};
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
    extract::{Extension, Path, State},
    http::{Request, StatusCode},
    response::Response,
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

    async fn create(&self, as_user: &User, name: &str) -> (StatusCode, String) {
        read(
            create_group(
                State(self.state.clone()),
                Some(Self::session(as_user)),
                Json(CreateGroupRequest {
                    name: name.to_string(),
                }),
            )
            .await,
        )
        .await
    }

    async fn delete(&self, name: &str) -> (StatusCode, String) {
        read(
            delete_group(
                State(self.state.clone()),
                Some(Self::session(&self.root)),
                Path(name.to_string()),
            )
            .await,
        )
        .await
    }

    async fn groups(&self) -> Value {
        let (status, body) =
            read(list_groups(State(self.state.clone()), Some(Self::session(&self.root))).await)
                .await;
        assert_eq!(status, StatusCode::OK);
        serde_json::from_str(&body).unwrap()
    }

    async fn administers(&self, user: &User) -> bool {
        let user = self.user(user.id).await;
        workspace_admin_capability(&self.state, &Self::session(&user).0)
            .await
            .unwrap()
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

async fn read(response: Response) -> (StatusCode, String) {
    let status = response.status();
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, String::from_utf8(body.to_vec()).unwrap())
}

// FR-WORKSPACE-006, FR-MEMBER-011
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
    let (status, _) = read(
        list_groups(
            State(workspace.state.clone()),
            Some(Workspace::session(&workspace.mia)),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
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

    // PATCH /api/groups/{name} does not exist: only built-in `admin` administers.
    let response = app_with_state(workspace.state.clone())
        .oneshot(
            Request::patch("/api/groups/engineering")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"is_admin":true}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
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
