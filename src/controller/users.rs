//! Member accounts and group memberships.

use super::access::workspace_admin_capability;
use super::error::INTERNAL_ERROR_MESSAGE;
use super::events::end_live_sessions;
use super::router::AppState;
use super::session::{AuthenticatedUser, SessionHash};
use crate::{
    auth::{ADMIN_GROUP, MEMBER_GROUP},
    ports::repository::{
        RepositoryError, RepositoryResult, SubjectId, UserId, is_builtin_group, normalize_groups,
    },
    ports::{
        self,
        repository::{UserProfile, UserSummary},
    },
    services::{password, seed::WORKSPACE_FOLDER},
};
use axum::{
    Json,
    extract::{Extension, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use std::{collections::HashSet, sync::Arc};

#[derive(serde::Deserialize)]
pub(super) struct CreateUserRequest {
    pub(super) username: String,
    pub(super) password: String,
    #[serde(default)]
    pub(super) groups: Option<Vec<String>>,
}

#[derive(serde::Deserialize)]
pub(super) struct UpdateUserRequest {
    pub(super) username: Option<String>,
    pub(super) password: Option<String>,
    #[serde(default)]
    pub(super) groups: Option<Vec<String>>,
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
    let groups = match payload.groups {
        Some(raw) => {
            let groups = normalize_groups(raw);
            if groups.is_empty() {
                return (StatusCode::BAD_REQUEST, "At least one group is required").into_response();
            }
            groups
        }
        None => vec![MEMBER_GROUP.to_string()],
    };
    match workspace_groups_exist(&state, &groups).await {
        Ok(true) => {}
        Ok(false) => return (StatusCode::BAD_REQUEST, "Unknown group").into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to validate user groups"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    let password_hash = match hash_new_password(payload.password).await {
        Ok(password_hash) => password_hash,
        Err(refusal) => return refusal.into_response(),
    };
    let user = ports::repository::User::new(username.clone(), password_hash).with_groups(&groups);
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
                groups = ?groups,
                "Created user"
            );
            (
                StatusCode::CREATED,
                Json(UserSummary {
                    id,
                    username,
                    groups,
                    profile: UserProfile::default(),
                }),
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
    session: Option<Extension<SessionHash>>,
    Path(user_id): Path<UserId>,
    Json(payload): Json<UpdateUserRequest>,
) -> Response {
    let Some(Extension(current)) = current else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if payload.username.is_none() && payload.password.is_none() && payload.groups.is_none() {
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
    let new_password_hash = match payload.password {
        Some(password) => match hash_new_password(password).await {
            Ok(password_hash) => Some(password_hash),
            Err(refusal) => return refusal.into_response(),
        },
        None => None,
    };
    let existing_groups = normalize_groups(&existing.groups);
    let groups = match payload.groups {
        Some(raw) => {
            if !can_manage {
                return StatusCode::FORBIDDEN.into_response();
            }
            let groups = normalize_groups(raw);
            if groups.is_empty() {
                return (StatusCode::BAD_REQUEST, "At least one group is required").into_response();
            }
            let was_admin = existing_groups.iter().any(|group| group == ADMIN_GROUP);
            let stays_admin = groups.iter().any(|group| group == ADMIN_GROUP);
            if current.user_id == user_id && was_admin && !stays_admin {
                return (
                    StatusCode::BAD_REQUEST,
                    "You cannot remove yourself from the admin group",
                )
                    .into_response();
            }
            match workspace_groups_exist(&state, &groups).await {
                Ok(true) => {}
                Ok(false) => return (StatusCode::BAD_REQUEST, "Unknown group").into_response(),
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        "Failed to validate user groups"
                    );
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            }
            groups
        }
        None => existing_groups.clone(),
    };
    let username_changed = existing.username != username;
    let groups_changed = existing_groups != groups;
    // The password is written separately, by `change_password`, so the
    // session making a change to its own password stays valid throughout.
    let updated = UserSummary {
        id: existing.id,
        username: username.clone(),
        groups: groups.clone(),
        profile: existing.profile.clone(),
    };
    match state
        .dependencies
        .user_repository
        .update_user(&updated)
        .await
    {
        Ok(()) => {}
        Err(error @ (RepositoryError::UsernameTaken | RepositoryError::LastAdministrator)) => {
            let status = if matches!(error, RepositoryError::UsernameTaken) {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_REQUEST
            };
            return (status, error.to_string()).into_response();
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to update user"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    // Someone changing their own password keeps the session they did it
    // with; every other session of the account ends, on any device.
    let keep_session = session
        .filter(|_| current.user_id == existing.id)
        .map(|Extension(SessionHash(hash))| hash);
    if let Some(password_hash) = &new_password_hash
        && let Err(error) = state
            .dependencies
            .session_repository
            .change_password(existing.id, password_hash, keep_session.as_deref())
            .await
    {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            user_id = %existing.id,
            "Failed to change a password"
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    tracing::info!(
        target: "audit",
        event = "user.updated",
        actor_id = %actor_id,
        user_id = %existing.id,
        username = %username,
        groups = ?groups,
        username_changed,
        password_changed,
        groups_changed,
        "Updated user"
    );
    if groups_changed {
        // Every open connection must reconnect to adopt the new group set.
        end_live_sessions(&state, existing.id, None);
    } else if password_changed {
        end_live_sessions(&state, existing.id, keep_session.as_deref());
    }
    Json(UserSummary {
        id: existing.id,
        username,
        groups,
        profile: existing.profile,
    })
    .into_response()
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
            end_live_sessions(&state, user_id, None);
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
        Err(error @ RepositoryError::LastAdministrator) => {
            (StatusCode::BAD_REQUEST, error.to_string()).into_response()
        }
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

pub(super) async fn workspace_groups_exist(
    state: &AppState,
    groups: &[String],
) -> RepositoryResult<bool> {
    if groups.is_empty() {
        return Ok(false);
    }
    if groups.iter().all(|group| is_builtin_group(group)) {
        return Ok(true);
    }
    let known: HashSet<String> = state
        .dependencies
        .user_repository
        .list_groups()
        .await?
        .into_iter()
        .map(|group| group.name)
        .collect();
    Ok(groups
        .iter()
        .all(|group| is_builtin_group(group) || known.contains(group)))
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
