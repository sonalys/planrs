//! Workspace roles and their levels (`FR-MEMBER-008`–`FR-MEMBER-011`,
//! DR-0039).
//!
//! A role's level is one relation from `role:<name>` to the workspace system
//! resource, `admin` or `member`. Grants addressed to the role are ordinary
//! relations, so whoever holds the role gets them.

use super::access::workspace_admin_capability;
use super::events::publish_subject_relations;
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::{
    ports::repository::{RepositoryError, RoleDeletion, RoleSummary, SubjectId},
    services::oidc::valid_role_name,
};
use axum::{
    Json,
    extract::{Extension, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use std::sync::Arc;

/// The roles every workspace has; their levels never change.
const BUILT_IN_ROLES: [&str; 2] = ["admin", "member"];
const ROLE_NAME_RULE: &str = "Use lowercase letters, numbers, hyphens, and underscores";

#[derive(serde::Serialize)]
struct RoleView {
    name: String,
    is_admin: bool,
    builtin: bool,
}

impl From<RoleSummary> for RoleView {
    fn from(role: RoleSummary) -> Self {
        Self {
            builtin: BUILT_IN_ROLES.contains(&role.name.as_str()),
            name: role.name,
            is_admin: role.is_admin,
        }
    }
}

/// The administrator making a request, or the response refusing it: 401
/// signed out, 403 to anyone else.
pub(super) async fn administrator(
    state: &AppState,
    user: Option<Extension<AuthenticatedUser>>,
) -> Result<AuthenticatedUser, Box<Response>> {
    let Some(Extension(user)) = user else {
        return Err(Box::new(StatusCode::UNAUTHORIZED.into_response()));
    };
    match workspace_admin_capability(state, &user).await {
        Ok(true) => Ok(user),
        Ok(false) => Err(Box::new(StatusCode::FORBIDDEN.into_response())),
        Err(response) => Err(response),
    }
}

fn storage_failure(context: &'static str) -> impl FnOnce(RepositoryError) -> Response {
    move |error| {
        tracing::error!(error = &error as &dyn std::error::Error, "{context}");
        StatusCode::INTERNAL_SERVER_ERROR.into_response()
    }
}

#[tracing::instrument(name = "http.list_roles", skip_all)]
pub(super) async fn list_roles(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    if let Err(response) = administrator(&state, user).await {
        return *response;
    }
    match state.dependencies.user_repository.list_roles().await {
        Ok(roles) => {
            Json(roles.into_iter().map(RoleView::from).collect::<Vec<_>>()).into_response()
        }
        Err(error) => storage_failure("Failed to list roles")(error),
    }
}

#[derive(serde::Deserialize)]
pub(super) struct CreateRoleRequest {
    pub(super) name: String,
    #[serde(default)]
    pub(super) is_admin: bool,
}

/// `FR-MEMBER-008`
#[tracing::instrument(name = "http.create_role", skip_all)]
pub(super) async fn create_role(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(payload): Json<CreateRoleRequest>,
) -> Response {
    let actor = match administrator(&state, user).await {
        Ok(actor) => actor,
        Err(response) => return *response,
    };
    let name = payload.name.trim().to_string();
    if !valid_role_name(&name) {
        return (StatusCode::BAD_REQUEST, ROLE_NAME_RULE).into_response();
    }
    match state
        .dependencies
        .user_repository
        .create_role(&name, payload.is_admin)
        .await
    {
        Ok(true) => {}
        Ok(false) => return (StatusCode::CONFLICT, "Role already exists").into_response(),
        Err(error) => return storage_failure("Failed to create a role")(error),
    }
    tracing::info!(
        target: "audit",
        event = "role.created",
        actor_id = %actor.user_id,
        role = %name,
        is_admin = payload.is_admin,
        "Created role"
    );
    (
        StatusCode::CREATED,
        Json(RoleView::from(RoleSummary {
            name,
            is_admin: payload.is_admin,
        })),
    )
        .into_response()
}

#[derive(serde::Deserialize)]
pub(super) struct UpdateRoleRequest {
    pub(super) is_admin: bool,
}

/// `FR-MEMBER-009`
#[tracing::instrument(name = "http.update_role", skip_all)]
pub(super) async fn update_role(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(name): Path<String>,
    Json(payload): Json<UpdateRoleRequest>,
) -> Response {
    let actor = match administrator(&state, user).await {
        Ok(actor) => actor,
        Err(response) => return *response,
    };
    if BUILT_IN_ROLES.contains(&name.as_str()) {
        return (StatusCode::BAD_REQUEST, "Built-in roles cannot be changed").into_response();
    }
    match state
        .dependencies
        .user_repository
        .set_role_level(&name, payload.is_admin)
        .await
    {
        Ok(true) => {}
        Ok(false) => return StatusCode::NOT_FOUND.into_response(),
        Err(error @ RepositoryError::LastAdministrator) => {
            return (StatusCode::BAD_REQUEST, error.to_string()).into_response();
        }
        Err(error) => return storage_failure("Failed to change a role's level")(error),
    }
    // Everyone holding the role gets the new access on their connections.
    if let Err(error) = publish_subject_relations(&state, &SubjectId::role(&name)).await {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to publish a role's new level"
        );
    }
    tracing::info!(
        target: "audit",
        event = "role.updated",
        actor_id = %actor.user_id,
        role = %name,
        is_admin = payload.is_admin,
        "Changed a role's level"
    );
    Json(RoleView::from(RoleSummary {
        name,
        is_admin: payload.is_admin,
    }))
    .into_response()
}

/// `FR-MEMBER-010`
#[tracing::instrument(name = "http.delete_role", skip_all)]
pub(super) async fn delete_role(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(name): Path<String>,
) -> Response {
    const IN_USE: &str = "The role is still held by a member or an active invitation";
    let actor = match administrator(&state, user).await {
        Ok(actor) => actor,
        Err(response) => return *response,
    };
    if BUILT_IN_ROLES.contains(&name.as_str()) {
        return (StatusCode::BAD_REQUEST, "Built-in roles cannot be deleted").into_response();
    }
    // The store checks again in the same unit as the delete; this answers
    // the same for stores that keep invitations apart.
    let invited = match state
        .dependencies
        .invitation_repository
        .list_invitations()
        .await
    {
        Ok(invitations) => invitations
            .iter()
            .any(|invitation| invitation.role == name && invitation.is_active(chrono::Utc::now())),
        Err(error) => return storage_failure("Failed to list invitations")(error),
    };
    if invited {
        return (StatusCode::CONFLICT, IN_USE).into_response();
    }
    match state.dependencies.user_repository.delete_role(&name).await {
        Ok(RoleDeletion::Deleted) => {
            tracing::info!(
                target: "audit",
                event = "role.deleted",
                actor_id = %actor.user_id,
                role = %name,
                "Deleted role"
            );
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(RoleDeletion::NotFound) => StatusCode::NOT_FOUND.into_response(),
        Ok(RoleDeletion::InUse) => (StatusCode::CONFLICT, IN_USE).into_response(),
        Err(error) => storage_failure("Failed to delete a role")(error),
    }
}
