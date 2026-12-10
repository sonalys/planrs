//! Workspace groups (`FR-WORKSPACE-006`, `FR-MEMBER-008`, `FR-MEMBER-010`,
//! `FR-MEMBER-011`, DR-0094).
//!
//! Built-in `admin` is the sole administrator group (`group:admin` on
//! `system:workspace#admin`). Built-in `member` and all custom groups carry no
//! built-in administrative privileges; grants addressed to `group:<name>` are
//! ordinary relations shared by every user belonging to that group.

use super::access::workspace_admin_capability;
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::{
    ports::repository::{GroupDeletion, GroupSummary, RepositoryError, is_builtin_group},
    services::oidc::valid_group_name,
};
use axum::{
    Json,
    extract::{Extension, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use std::sync::Arc;

const GROUP_NAME_RULE: &str = "Use lowercase letters, numbers, hyphens, and underscores";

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

#[tracing::instrument(name = "http.list_groups", skip_all)]
pub(super) async fn list_groups(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    if let Err(response) = administrator(&state, user).await {
        return *response;
    }
    match state.dependencies.user_repository.list_groups().await {
        Ok(groups) => Json(groups).into_response(),
        Err(error) => storage_failure("Failed to list groups")(error),
    }
}

#[derive(serde::Deserialize)]
pub(super) struct CreateGroupRequest {
    pub(super) name: String,
}

/// `FR-MEMBER-008`
#[tracing::instrument(name = "http.create_group", skip_all)]
pub(super) async fn create_group(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(payload): Json<CreateGroupRequest>,
) -> Response {
    let actor = match administrator(&state, user).await {
        Ok(actor) => actor,
        Err(response) => return *response,
    };
    let name = payload.name.trim().to_string();
    if !valid_group_name(&name) {
        return (StatusCode::BAD_REQUEST, GROUP_NAME_RULE).into_response();
    }
    match state.dependencies.user_repository.create_group(&name).await {
        Ok(true) => {}
        Ok(false) => return (StatusCode::CONFLICT, "Group already exists").into_response(),
        Err(error) => return storage_failure("Failed to create a group")(error),
    }
    tracing::info!(
        target: "audit",
        event = "group.created",
        actor_id = %actor.user_id,
        group = %name,
        "Created group"
    );
    (StatusCode::CREATED, Json(GroupSummary::new(name))).into_response()
}

/// `FR-MEMBER-010`
#[tracing::instrument(name = "http.delete_group", skip_all)]
pub(super) async fn delete_group(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(name): Path<String>,
) -> Response {
    const IN_USE: &str = "The group is still held by a member or an active invitation";
    let actor = match administrator(&state, user).await {
        Ok(actor) => actor,
        Err(response) => return *response,
    };
    if is_builtin_group(&name) {
        return (StatusCode::BAD_REQUEST, "Built-in groups cannot be deleted").into_response();
    }
    // The store checks again in the same unit as the delete; this answers
    // the same for stores that keep invitations apart.
    let invited = match state
        .dependencies
        .invitation_repository
        .list_invitations()
        .await
    {
        Ok(invitations) => invitations.iter().any(|invitation| {
            invitation.groups.iter().any(|group| group == &name)
                && invitation.is_active(chrono::Utc::now())
        }),
        Err(error) => return storage_failure("Failed to list invitations")(error),
    };
    if invited {
        return (StatusCode::CONFLICT, IN_USE).into_response();
    }
    match state.dependencies.user_repository.delete_group(&name).await {
        Ok(GroupDeletion::Deleted) => {
            tracing::info!(
                target: "audit",
                event = "group.deleted",
                actor_id = %actor.user_id,
                group = %name,
                "Deleted group"
            );
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(GroupDeletion::NotFound) => StatusCode::NOT_FOUND.into_response(),
        Ok(GroupDeletion::InUse) => (StatusCode::CONFLICT, IN_USE).into_response(),
        Err(error) => storage_failure("Failed to delete a group")(error),
    }
}
