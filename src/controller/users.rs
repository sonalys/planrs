//! Member accounts and group memberships (`FR-MEMBER-005`–`007`,
//! `FR-MEMBER-012`, `FR-GRAPHQL-061`, DR-0094, DR-0111).

use super::access::{AccessPrincipal, can_manage_workspace};
use super::error::{ApiOpError, INTERNAL_ERROR_MESSAGE};
use super::events::end_live_sessions;
use super::groups::require_admin;
use super::router::AppState;
use super::session::{AuthenticatedUser, SessionHash};
use crate::{
    auth::{ADMIN_GROUP, MEMBER_GROUP},
    ports::{
        self,
        repository::{
            RepositoryError, RepositoryResult, SubjectId, UserId, UserProfile, UserSummary,
            is_builtin_group, normalize_groups,
        },
    },
    services::{password, seed::WORKSPACE_FOLDER},
};
use axum::http::StatusCode;
use std::collections::HashSet;

pub(super) async fn create_user_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    username: String,
    password: String,
    groups: Option<Vec<String>>,
) -> Result<UserSummary, ApiOpError> {
    let actor = require_admin(state, user).await?;
    let actor_id = actor.user_id;
    let username = username.trim().to_string();
    if username.is_empty() {
        return Err(ApiOpError::BadRequest(
            "Username must not be empty".to_string(),
        ));
    }
    if !valid_username(&username) {
        return Err(ApiOpError::BadRequest(USERNAME_RULE.to_string()));
    }
    if password.is_empty() {
        return Err(ApiOpError::BadRequest(
            "Password must not be empty".to_string(),
        ));
    }
    let groups = match groups {
        Some(raw) => {
            let groups = normalize_groups(raw);
            if groups.is_empty() {
                return Err(ApiOpError::BadRequest(
                    "At least one group is required".to_string(),
                ));
            }
            groups
        }
        None => vec![MEMBER_GROUP.to_string()],
    };
    match workspace_groups_exist(state, &groups).await {
        Ok(true) => {}
        Ok(false) => return Err(ApiOpError::BadRequest("Unknown group".to_string())),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to validate user groups"
            );
            return Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()));
        }
    }
    let password_hash = hash_new_password_op(password).await?;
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
            Ok(UserSummary {
                id,
                username,
                groups,
                profile: UserProfile::default(),
            })
        }
        Err(error) if matches!(error, RepositoryError::UsernameTaken) => {
            Err(ApiOpError::Conflict(error.to_string()))
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to create user"
            );
            Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()))
        }
    }
}

pub(super) async fn update_user_op(
    state: &AppState,
    current: Option<&AuthenticatedUser>,
    session: Option<&SessionHash>,
    user_id_raw: &str,
    username: Option<String>,
    password: Option<String>,
    groups: Option<Vec<String>>,
) -> Result<UserSummary, ApiOpError> {
    let Some(current) = current else {
        return Err(ApiOpError::Forbidden("Unauthorized".to_string()));
    };
    let user_id = UserId::parse(user_id_raw)
        .map_err(|_| ApiOpError::BadRequest("Invalid user id".to_string()))?;
    if username.is_none() && password.is_none() && groups.is_none() {
        return Err(ApiOpError::BadRequest("Nothing to update".to_string()));
    }
    let principal = AccessPrincipal::from_user(current);
    let can_manage = can_manage_workspace(state, &principal)
        .await
        .map_err(|error| {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to check workspace administrator access"
            );
            ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string())
        })?;
    if current.user_id != user_id && !can_manage {
        return Err(ApiOpError::Forbidden("Forbidden".to_string()));
    }
    let actor_id = current.user_id;
    let password_changed = password.is_some();
    let existing = match state
        .dependencies
        .user_repository
        .get_user_by_id(user_id)
        .await
    {
        Ok(Some(user)) => user,
        Ok(None) => return Err(ApiOpError::NotFound("User not found".to_string())),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to load user"
            );
            return Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()));
        }
    };
    let username = match username {
        Some(username) => {
            let username = username.trim().to_string();
            if username.is_empty() {
                return Err(ApiOpError::BadRequest(
                    "Username must not be empty".to_string(),
                ));
            }
            if !valid_username(&username) {
                return Err(ApiOpError::BadRequest(USERNAME_RULE.to_string()));
            }
            username
        }
        None => existing.username.clone(),
    };
    let new_password_hash = match password {
        Some(password) => Some(hash_new_password_op(password).await?),
        None => None,
    };
    let existing_groups = normalize_groups(&existing.groups);
    let groups = match groups {
        Some(raw) => {
            if !can_manage {
                return Err(ApiOpError::Forbidden("Forbidden".to_string()));
            }
            let groups = normalize_groups(raw);
            if groups.is_empty() {
                return Err(ApiOpError::BadRequest(
                    "At least one group is required".to_string(),
                ));
            }
            let was_admin = existing_groups.iter().any(|group| group == ADMIN_GROUP);
            let stays_admin = groups.iter().any(|group| group == ADMIN_GROUP);
            if current.user_id == user_id && was_admin && !stays_admin {
                return Err(ApiOpError::BadRequest(
                    "You cannot remove yourself from the admin group".to_string(),
                ));
            }
            match workspace_groups_exist(state, &groups).await {
                Ok(true) => {}
                Ok(false) => return Err(ApiOpError::BadRequest("Unknown group".to_string())),
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        "Failed to validate user groups"
                    );
                    return Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()));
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
        Err(error @ RepositoryError::UsernameTaken) => {
            return Err(ApiOpError::Conflict(error.to_string()));
        }
        Err(error @ RepositoryError::LastAdministrator) => {
            return Err(ApiOpError::BadRequest(error.to_string()));
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to update user"
            );
            return Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()));
        }
    }
    // Someone changing their own password keeps the session they did it
    // with; every other session of the account ends, on any device.
    let keep_session = session
        .filter(|_| current.user_id == existing.id)
        .map(|SessionHash(hash)| hash.as_str());
    if let Some(password_hash) = &new_password_hash
        && let Err(error) = state
            .dependencies
            .session_repository
            .change_password(existing.id, password_hash, keep_session)
            .await
    {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            user_id = %existing.id,
            "Failed to change a password"
        );
        return Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()));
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
        end_live_sessions(state, existing.id, None);
    } else if password_changed {
        end_live_sessions(state, existing.id, keep_session);
    }
    Ok(UserSummary {
        id: existing.id,
        username,
        groups,
        profile: existing.profile,
    })
}

pub(super) async fn delete_user_op(
    state: &AppState,
    current: Option<&AuthenticatedUser>,
    user_id_raw: &str,
) -> Result<bool, ApiOpError> {
    let current = require_admin(state, current).await?;
    let user_id = UserId::parse(user_id_raw)
        .map_err(|_| ApiOpError::BadRequest("Invalid user id".to_string()))?;
    if current.user_id == user_id {
        return Err(ApiOpError::BadRequest(
            "You cannot remove your own user".to_string(),
        ));
    }
    let actor_id = current.user_id;
    let users = match state.dependencies.user_repository.list_users().await {
        Ok(users) => users,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to list users"
            );
            return Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()));
        }
    };
    if users.len() <= 1 {
        return Err(ApiOpError::BadRequest(
            "At least one user is required".to_string(),
        ));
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
            end_live_sessions(state, user_id, None);
            tracing::info!(
                target: "audit",
                event = "user.deleted",
                actor_id = %actor_id,
                user_id = %user_id,
                username = %username,
                "Soft-deleted user"
            );
            Ok(true)
        }
        Ok(false) => Err(ApiOpError::NotFound("User not found".to_string())),
        Err(error @ RepositoryError::LastAdministrator) => {
            Err(ApiOpError::BadRequest(error.to_string()))
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to soft-delete user"
            );
            Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()))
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

async fn hash_new_password_op(password: String) -> Result<String, ApiOpError> {
    password::hash(password).await.map_err(|error| {
        if error.is_caller_error() {
            return ApiOpError::BadRequest(error.to_string());
        }
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to hash a password"
        );
        ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string())
    })
}

/// Hashes a password a user chose, or says how to refuse the REST request
/// (used by signed-out setup & invitation acceptance routes).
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
