//! Member accounts and roles.

use super::access::workspace_admin_capability;
use super::error::INTERNAL_ERROR_MESSAGE;
use super::events::end_live_sessions;
use super::password;
use super::router::AppState;
use super::session::{AuthenticatedUser, issue_session_cookie};
use crate::{
    ports::repository::{RepositoryError, RepositoryResult, SubjectId, UserId},
    ports::{self, repository::UserSummary},
    seed::WORKSPACE_FOLDER,
};
use axum::{
    Json,
    extract::{Extension, Path, State},
    http::{StatusCode, header::SET_COOKIE},
    response::{IntoResponse, Response},
};
use std::{collections::HashSet, sync::Arc};

#[derive(serde::Deserialize)]
pub(super) struct CreateUserRequest {
    pub(super) username: String,
    pub(super) password: String,
    #[serde(default)]
    pub(super) role: Option<String>,
}

#[derive(serde::Deserialize)]
pub(super) struct UpdateUserRequest {
    pub(super) username: Option<String>,
    pub(super) password: Option<String>,
    #[serde(default)]
    pub(super) role: Option<String>,
}

#[tracing::instrument(name = "http.list_users", skip_all)]
pub(super) async fn list_users(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &user).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
    match state.dependencies.user_repository.list_users().await {
        Ok(users) => Json(users).into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to list users"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[tracing::instrument(name = "http.list_roles", skip_all)]
pub(super) async fn list_roles(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &user).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
    match state.dependencies.user_repository.list_roles().await {
        Ok(roles) => Json(roles).into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to list roles"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[tracing::instrument(name = "http.create_user", skip_all)]
pub(super) async fn create_user(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(payload): Json<CreateUserRequest>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &user).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
    let actor_id = user.user_id;
    let username = payload.username.trim().to_string();
    if username.is_empty() {
        return (StatusCode::BAD_REQUEST, "Username must not be empty").into_response();
    }
    if !valid_username(&username) {
        return (StatusCode::BAD_REQUEST, USERNAME_RULE).into_response();
    }
    if payload.password.is_empty() {
        return (StatusCode::BAD_REQUEST, "Password must not be empty").into_response();
    }
    let role = payload.role.unwrap_or_else(|| "member".to_string());
    match workspace_role_exists(&state, &role).await {
        Ok(true) => {}
        Ok(false) => return (StatusCode::BAD_REQUEST, "Unknown role").into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to validate user role"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    let password_hash = match hash_new_password(payload.password).await {
        Ok(password_hash) => password_hash,
        Err(refusal) => return refusal.into_response(),
    };
    let user = ports::repository::User::new(username.clone(), password_hash).with_role(&role);
    let id = user.id;
    match state.dependencies.user_repository.create_user(&user).await {
        Ok(()) => {
            let workspace_subject = SubjectId::user(id);
            if let Err(error) = state
                .dependencies
                .access_repository
                .set_relation(&workspace_subject, "folder", WORKSPACE_FOLDER, "viewer")
                .await
            {
                tracing::warn!(
                    target: "audit",
                    event = "access.relation_set_failed",
                    actor_id = %actor_id,
                    subject_id = %workspace_subject,
                    object_type = "folder",
                    object_id = WORKSPACE_FOLDER,
                    relation = "viewer",
                    error = &error as &dyn std::error::Error,
                    "Failed to grant the new user workspace access"
                );
            } else {
                tracing::info!(
                    target: "audit",
                    event = "access.relation_set",
                    actor_id = %actor_id,
                    subject_id = %workspace_subject,
                    object_type = "folder",
                    object_id = WORKSPACE_FOLDER,
                    relation = "viewer",
                    reason = "user_created",
                    "Granted workspace access"
                );
            }
            tracing::info!(
                target: "audit",
                event = "user.created",
                actor_id = %actor_id,
                user_id = %id,
                username = %username,
                role = %role,
                "Created user"
            );
            (
                StatusCode::CREATED,
                Json(UserSummary { id, username, role }),
            )
                .into_response()
        }
        Err(error) if matches!(error, RepositoryError::UsernameTaken) => {
            (StatusCode::CONFLICT, error.to_string()).into_response()
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to create user"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[tracing::instrument(name = "http.update_user", skip_all)]
pub(super) async fn update_user(
    State(state): State<Arc<AppState>>,
    current: Option<Extension<AuthenticatedUser>>,
    Path(user_id): Path<UserId>,
    Json(payload): Json<UpdateUserRequest>,
) -> Response {
    let Some(Extension(current)) = current else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if payload.username.is_none() && payload.password.is_none() && payload.role.is_none() {
        return (StatusCode::BAD_REQUEST, "Nothing to update").into_response();
    }
    let can_manage = match workspace_admin_capability(&state, &current).await {
        Ok(can_manage) => can_manage,
        Err(response) => return *response,
    };
    if current.user_id != user_id && !can_manage {
        return StatusCode::FORBIDDEN.into_response();
    }
    let actor_id = current.user_id;
    let password_changed = payload.password.is_some();
    let existing = match state
        .dependencies
        .user_repository
        .get_user_by_id(user_id)
        .await
    {
        Ok(Some(user)) => user,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to load user"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let username = match payload.username {
        Some(username) => {
            let username = username.trim().to_string();
            if username.is_empty() {
                return (StatusCode::BAD_REQUEST, "Username must not be empty").into_response();
            }
            if !valid_username(&username) {
                return (StatusCode::BAD_REQUEST, USERNAME_RULE).into_response();
            }
            username
        }
        None => existing.username.clone(),
    };
    let password_hash = match payload.password {
        Some(password) => match hash_new_password(password).await {
            Ok(password_hash) => password_hash,
            Err(refusal) => return refusal.into_response(),
        },
        None => existing.password_hash.clone(),
    };
    let role = match payload.role {
        Some(role) => {
            if !can_manage {
                return StatusCode::FORBIDDEN.into_response();
            }
            if current.user_id == user_id {
                return (StatusCode::BAD_REQUEST, "You cannot change your own role")
                    .into_response();
            }
            match workspace_role_exists(&state, &role).await {
                Ok(true) => {}
                Ok(false) => return (StatusCode::BAD_REQUEST, "Unknown role").into_response(),
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        "Failed to validate user role"
                    );
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            }
            match would_leave_no_administrator(&state, &existing, Some(&role)).await {
                Ok(false) => {}
                Ok(true) => {
                    return (StatusCode::BAD_REQUEST, "At least one admin is required")
                        .into_response();
                }
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        "Failed to count administrators"
                    );
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            }
            role
        }
        None => existing.role.clone(),
    };
    let username_changed = existing.username != username;
    let role_changed = existing.role != role;
    let updated = ports::repository::User {
        id: existing.id,
        username: username.clone(),
        password_hash,
        role: role.clone(),
    };
    match state
        .dependencies
        .user_repository
        .update_user(&updated)
        .await
    {
        Ok(()) => {
            tracing::info!(
                target: "audit",
                event = "user.updated",
                actor_id = %actor_id,
                user_id = %existing.id,
                username = %username,
                role = %role,
                username_changed,
                password_changed,
                role_changed,
                "Updated user"
            );
            let mut response = Json(UserSummary {
                id: existing.id,
                username,
                role,
            })
            .into_response();
            if password_changed {
                // Whoever holds an older session, on any device, signs in
                // again with the new password. The person who just changed
                // their own password keeps this browser signed in.
                if let Err(error) = state
                    .dependencies
                    .session_repository
                    .delete_user_sessions(existing.id)
                    .await
                {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        user_id = %existing.id,
                        "Failed to invalidate sessions after a password change"
                    );
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
                if current.user_id == existing.id {
                    match issue_session_cookie(&state, existing.id).await {
                        Ok(cookie) => {
                            response.headers_mut().insert(SET_COOKIE, cookie);
                        }
                        Err(error) => {
                            tracing::error!(
                                error = &error as &dyn std::error::Error,
                                "Failed to renew the session after a password change"
                            );
                        }
                    }
                }
            }
            if password_changed || role_changed {
                end_live_sessions(&state, existing.id);
            }
            response
        }
        Err(error) if matches!(error, RepositoryError::UsernameTaken) => {
            (StatusCode::CONFLICT, error.to_string()).into_response()
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to update user"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[tracing::instrument(name = "http.delete_user", skip_all)]
pub(super) async fn delete_user(
    State(state): State<Arc<AppState>>,
    current: Option<Extension<AuthenticatedUser>>,
    Path(user_id): Path<UserId>,
) -> Response {
    let Some(Extension(current)) = current else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &current).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
    if current.user_id == user_id {
        return (StatusCode::BAD_REQUEST, "You cannot remove your own user").into_response();
    }
    let actor_id = current.user_id;
    let users = match state.dependencies.user_repository.list_users().await {
        Ok(users) => users,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to list users"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    if users.len() <= 1 {
        return (StatusCode::BAD_REQUEST, "At least one user is required").into_response();
    }
    if let Some(target) = users.iter().find(|user| user.id == user_id) {
        match would_leave_no_administrator(&state, target, None).await {
            Ok(false) => {}
            Ok(true) => {
                return (StatusCode::BAD_REQUEST, "At least one admin is required").into_response();
            }
            Err(error) => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to count administrators"
                );
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }
    let username = users
        .iter()
        .find(|user| user.id == user_id)
        .map_or_default(|user| user.username.clone());
    match state
        .dependencies
        .user_repository
        .soft_delete_user(user_id, actor_id)
        .await
    {
        Ok(true) => {
            // Soft deletion keeps the row, relations, ownership, and activity
            // history for a future restore. Only the account is unusable; drop
            // its sessions so existing cookies stop working immediately.
            match state
                .dependencies
                .session_repository
                .delete_user_sessions(user_id)
                .await
            {
                Ok(0) => {}
                Ok(count) => {
                    tracing::info!(
                        target: "session",
                        event = "session.closed",
                        kind = "auth",
                        actor_id = %actor_id,
                        user_id = %user_id,
                        username = %username,
                        count,
                        reason = "user_deleted",
                        "Auth sessions closed"
                    );
                }
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        %user_id,
                        "Failed to invalidate sessions"
                    );
                }
            }
            end_live_sessions(&state, user_id);
            tracing::info!(
                target: "audit",
                event = "user.deleted",
                actor_id = %actor_id,
                user_id = %user_id,
                username = %username,
                "Soft-deleted user"
            );
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to soft-delete user"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub(super) const USERNAME_RULE: &str = "Use only letters, numbers, hyphens, and underscores";

pub(super) fn valid_username(username: &str) -> bool {
    !username.is_empty()
        && username
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

/// A user's id and role, whichever record it comes from.
trait RoleHolder {
    fn id(&self) -> UserId;
    fn role(&self) -> &str;
}

impl RoleHolder for ports::repository::User {
    fn id(&self) -> UserId {
        self.id
    }
    fn role(&self) -> &str {
        &self.role
    }
}

impl RoleHolder for UserSummary {
    fn id(&self) -> UserId {
        self.id
    }
    fn role(&self) -> &str {
        &self.role
    }
}

/// Whether giving `user` the role `next`, or removing the account when
/// `next` is `None`, would leave the workspace without an administrator.
/// A role administers the workspace when its `is_admin` flag says so, not by
/// its name.
async fn would_leave_no_administrator(
    state: &AppState,
    user: &impl RoleHolder,
    next: Option<&str>,
) -> RepositoryResult<bool> {
    let admin_roles: HashSet<String> = state
        .dependencies
        .user_repository
        .list_roles()
        .await?
        .into_iter()
        .filter(|role| role.is_admin)
        .map(|role| role.name)
        .collect();
    if !admin_roles.contains(user.role()) || next.is_some_and(|next| admin_roles.contains(next)) {
        return Ok(false);
    }
    let others = state
        .dependencies
        .user_repository
        .list_users()
        .await?
        .iter()
        .filter(|other| other.id != user.id() && admin_roles.contains(&other.role))
        .count();
    Ok(others == 0)
}

pub(super) async fn workspace_role_exists(state: &AppState, role: &str) -> RepositoryResult<bool> {
    if role == "admin" || role == "member" {
        return Ok(true);
    }
    Ok(state
        .dependencies
        .user_repository
        .list_roles()
        .await?
        .iter()
        .any(|candidate| candidate.name == role))
}

/// Hashes a password a user chose, or says how to refuse the request.
pub(super) async fn hash_new_password(password: String) -> Result<String, (StatusCode, String)> {
    password::hash(password).await.map_err(|error| {
        if error.is_caller_error() {
            return (StatusCode::BAD_REQUEST, error.to_string());
        }
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to hash a password"
        );
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            INTERNAL_ERROR_MESSAGE.to_string(),
        )
    })
}
