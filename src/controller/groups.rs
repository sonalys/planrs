use super::access::{AccessPrincipal, can_manage_workspace};
use super::error::{ApiOpError, INTERNAL_ERROR_MESSAGE};
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::{
    ports::repository::{GroupDeletion, GroupSummary, RepositoryError, is_builtin_group},
    services::oidc::valid_group_name,
};

const GROUP_NAME_RULE: &str = "Use lowercase letters, numbers, hyphens, and underscores";
pub(super) async fn require_admin<'a>(
    state: &AppState,
    user: Option<&'a AuthenticatedUser>,
) -> Result<&'a AuthenticatedUser, ApiOpError> {
    let Some(user) = user else {
        return Err(ApiOpError::Forbidden("Unauthorized".to_string()));
    };
    let principal = AccessPrincipal::from_user(user);
    match can_manage_workspace(state, &principal).await {
        Ok(true) => Ok(user),
        Ok(false) => Err(ApiOpError::Forbidden("Forbidden".to_string())),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to check workspace administrator access"
            );
            Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()))
        }
    }
}

fn storage_failure(context: &'static str) -> impl FnOnce(RepositoryError) -> ApiOpError {
    move |error| {
        tracing::error!(error = &error as &dyn std::error::Error, "{context}");
        ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string())
    }
}
pub(super) async fn create_group_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    name: String,
) -> Result<GroupSummary, ApiOpError> {
    let actor = require_admin(state, user).await?;
    let name = name.trim().to_string();
    if !valid_group_name(&name) {
        return Err(ApiOpError::BadRequest(GROUP_NAME_RULE.to_string()));
    }
    match state.dependencies.user_repository.create_group(&name).await {
        Ok(true) => {}
        Ok(false) => return Err(ApiOpError::Conflict("Group already exists".to_string())),
        Err(error) => return Err(storage_failure("Failed to create a group")(error)),
    }
    tracing::info!(
        target: "audit",
        event = "group.created",
        actor_id = %actor.user_id,
        group = %name,
        "Created group"
    );
    Ok(GroupSummary::new(name))
}
pub(super) async fn delete_group_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    name: String,
) -> Result<bool, ApiOpError> {
    const IN_USE: &str = "The group is still held by a member or an active invitation";
    let actor = require_admin(state, user).await?;
    if is_builtin_group(&name) {
        return Err(ApiOpError::BadRequest(
            "Built-in groups cannot be deleted".to_string(),
        ));
    }
    let invited = state
        .dependencies
        .invitation_repository
        .list_invitations()
        .await
        .map_err(storage_failure("Failed to list invitations"))?
        .iter()
        .any(|invitation| {
            invitation.groups.iter().any(|group| group == &name)
                && invitation.is_active(chrono::Utc::now())
        });
    if invited {
        return Err(ApiOpError::Conflict(IN_USE.to_string()));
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
            Ok(true)
        }
        Ok(GroupDeletion::NotFound) => Err(ApiOpError::NotFound("Group not found".to_string())),
        Ok(GroupDeletion::InUse) => Err(ApiOpError::Conflict(IN_USE.to_string())),
        Err(error) => Err(storage_failure("Failed to delete a group")(error)),
    }
}
