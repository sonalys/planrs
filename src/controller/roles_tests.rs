//! Role management (`FR-MEMBER-008`–`FR-MEMBER-010`, `FR-WORKSPACE-006`):
//! a role's level is one relation on the workspace, and administrators create
//! roles, change their level, and delete them.

use super::access::workspace_admin_capability;
use super::events::{AccessEvent, access_subject_key, subscribe_access_events};
use super::roles::{
    CreateRoleRequest, UpdateRoleRequest, create_role, delete_role, list_roles, update_role,
};
use super::router::{AppState, Dependencies};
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
    body::to_bytes,
    extract::{Extension, Path, State},
    http::StatusCode,
    response::Response,
};
use serde_json::{Value, json};
use std::sync::Arc;

struct Workspace {
    state: Arc<AppState>,
    root: User,
    mia: User,
}

impl Workspace {
    /// `root` administers through the `admin` role; `mia` is a member.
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
        }));
        crate::services::seed::seed_roles(users.as_ref())
            .await
            .unwrap();
        let root = User::new("root".to_string(), "x".to_string()).with_role("admin");
        let mia = User::new("mia".to_string(), "x".to_string());
        users.create_user(&root).await.unwrap();
        users.create_user(&mia).await.unwrap();
        Self { state, root, mia }
    }

    fn session(user: &User) -> Extension<AuthenticatedUser> {
        Extension(AuthenticatedUser {
            user_id: user.id,
            username: user.username.clone(),
            role: user.role.clone(),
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

    async fn create(&self, as_user: &User, name: &str, is_admin: bool) -> (StatusCode, String) {
        read(
            create_role(
                State(self.state.clone()),
                Some(Self::session(as_user)),
                Json(CreateRoleRequest {
                    name: name.to_string(),
                    is_admin,
                }),
            )
            .await,
        )
        .await
    }

    async fn set_level(&self, name: &str, is_admin: bool) -> (StatusCode, String) {
        read(
            update_role(
                State(self.state.clone()),
                Some(Self::session(&self.root)),
                Path(name.to_string()),
                Json(UpdateRoleRequest { is_admin }),
            )
            .await,
        )
        .await
    }

    async fn delete(&self, name: &str) -> (StatusCode, String) {
        read(
            delete_role(
                State(self.state.clone()),
                Some(Self::session(&self.root)),
                Path(name.to_string()),
            )
            .await,
        )
        .await
    }

    async fn roles(&self) -> Value {
        let (status, body) =
            read(list_roles(State(self.state.clone()), Some(Self::session(&self.root))).await)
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

    async fn hold(&self, user: &User, role: &str) -> User {
        let updated = User {
            role: role.to_string(),
            ..self.user(user.id).await
        };
        self.state
            .dependencies
            .user_repository
            .update_user(&updated.summary())
            .await
            .unwrap();
        updated
    }
}

async fn read(response: Response) -> (StatusCode, String) {
    let status = response.status();
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, String::from_utf8(body.to_vec()).unwrap())
}

// FR-WORKSPACE-006, FR-MEMBER-011
#[tokio::test]
async fn roles_are_listed_with_their_level() {
    let workspace = Workspace::new().await;
    assert_eq!(
        workspace.roles().await,
        json!([
            { "name": "admin", "is_admin": true, "builtin": true },
            { "name": "member", "is_admin": false, "builtin": true },
        ])
    );
    let (status, _) = read(
        list_roles(
            State(workspace.state.clone()),
            Some(Workspace::session(&workspace.mia)),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

// FR-MEMBER-008
#[tokio::test]
async fn administrators_create_roles_with_valid_names() {
    let workspace = Workspace::new().await;
    for name in ["", "Engineering", "two words", "public", "eng/ops"] {
        let (status, body) = workspace.create(&workspace.root, name, false).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{name:?}");
        assert_eq!(
            body,
            "Use lowercase letters, numbers, hyphens, and underscores"
        );
    }
    let (status, _) = workspace.create(&workspace.mia, "engineering", false).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, body) = workspace
        .create(&workspace.root, "engineering", false)
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap(),
        json!({ "name": "engineering", "is_admin": false, "builtin": false })
    );
    let (status, body) = workspace.create(&workspace.root, "engineering", true).await;
    assert_eq!(
        (status, body.as_str()),
        (StatusCode::CONFLICT, "Role already exists")
    );

    // The level is one relation on the workspace.
    let relations = workspace
        .state
        .dependencies
        .access_repository
        .list_subject_relations(&SubjectId::role("engineering"))
        .await
        .unwrap();
    assert_eq!(relations.len(), 1);
    assert_eq!(
        (
            relations[0].object_type.as_str(),
            relations[0].object_id.as_str(),
            relations[0].relation.as_str()
        ),
        ("system", crate::auth::WORKSPACE_SYSTEM, "member")
    );

    // A role created at level `admin` administers through that alone.
    let (status, _) = workspace.create(&workspace.root, "steward", true).await;
    assert_eq!(status, StatusCode::CREATED);
    let mia = workspace.hold(&workspace.mia, "steward").await;
    assert!(workspace.administers(&mia).await);
}

// FR-MEMBER-009, FR-MEMBER-007
#[tokio::test]
async fn a_level_change_reaches_holders_and_keeps_an_administrator() {
    let workspace = Workspace::new().await;
    for name in ["admin", "member"] {
        let (status, body) = workspace.set_level(name, false).await;
        assert_eq!(
            (status, body.as_str()),
            (StatusCode::BAD_REQUEST, "Built-in roles cannot be changed")
        );
    }
    assert_eq!(
        workspace.set_level("missing", true).await.0,
        StatusCode::NOT_FOUND
    );

    workspace
        .create(&workspace.root, "engineering", false)
        .await;
    let mia = workspace.hold(&workspace.mia, "engineering").await;
    assert!(!workspace.administers(&mia).await);
    let mut events = subscribe_access_events(
        &workspace.state,
        access_subject_key(&SubjectId::user(mia.id)),
    );
    let (status, body) = workspace.set_level("engineering", true).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap()["is_admin"],
        json!(true)
    );
    assert!(workspace.administers(&mia).await);
    // Her live connections get the role's new relations.
    match events.try_recv() {
        Ok(AccessEvent::Relations(relations)) => {
            assert!(relations.iter().any(|relation| {
                relation.object_type == "system" && relation.relation == "admin"
            }));
        }
        _ => panic!("expected a relations snapshot for the role's holder"),
    }

    // With root moved to `member`, only `engineering` administers: it keeps
    // its level.
    workspace.hold(&workspace.root, "member").await;
    let (status, body) = workspace.set_level("engineering", false).await;
    assert_eq!(
        (status, body.as_str()),
        (StatusCode::BAD_REQUEST, "At least one admin is required")
    );
    assert!(workspace.administers(&mia).await);
}

// FR-MEMBER-010
#[tokio::test]
async fn deleting_a_role_removes_its_level_and_grants() {
    let workspace = Workspace::new().await;
    for name in ["admin", "member"] {
        let (status, body) = workspace.delete(name).await;
        assert_eq!(
            (status, body.as_str()),
            (StatusCode::BAD_REQUEST, "Built-in roles cannot be deleted")
        );
    }
    assert_eq!(workspace.delete("missing").await.0, StatusCode::NOT_FOUND);

    workspace
        .create(&workspace.root, "engineering", false)
        .await;
    let access = &workspace.state.dependencies.access_repository;
    access
        .set_relation(
            &SubjectId::role("engineering"),
            "folder",
            crate::services::seed::WORKSPACE_FOLDER,
            "viewer",
        )
        .await
        .unwrap();

    // Held by a live account.
    workspace.hold(&workspace.mia, "engineering").await;
    let in_use = (
        StatusCode::CONFLICT,
        "The role is still held by a member or an active invitation".to_string(),
    );
    assert_eq!(workspace.delete("engineering").await, in_use);
    workspace.hold(&workspace.mia, "member").await;

    // Offered by an active invitation.
    let invitations = &workspace.state.dependencies.invitation_repository;
    let invitation = InvitationId::new();
    invitations
        .create_invitation(
            invitation,
            "hash",
            "engineering",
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
            .list_subject_relations(&SubjectId::role("engineering"))
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        !workspace
            .roles()
            .await
            .as_array()
            .unwrap()
            .iter()
            .any(|role| role["name"] == "engineering")
    );
}
