//! Invitation links (`FR-MEMBER-002`–`004`, `FR-GRAPHQL-062`, DR-0111).
//!
//! Administrator management (`list`, `create`, `revoke`, `archive`) runs over
//! `/api/graphql`; signed-out redemption (`GET /api/invitations/code/{code}` and
//! `POST /api/invitations/code/{code}/accept`) stays on HTTP/REST because
//! accepting sets the `HttpOnly` session cookie and ignores stale cookies
//! (`FR-AUTH-016`).

use super::error::{ApiOpError, INTERNAL_ERROR_MESSAGE};
use super::groups::require_admin;
use super::router::AppState;
use super::session::{AuthenticatedUser, issue_session_cookie};
use super::users::{USERNAME_RULE, hash_new_password, valid_username, workspace_groups_exist};
use crate::{
    auth::MEMBER_GROUP,
    ports::{
        self,
        repository::{
            Invitation, InvitationId, RepositoryError, SubjectId, UserProfile, UserSummary,
            normalize_groups,
        },
    },
    services::seed::WORKSPACE_FOLDER,
};
use axum::{
    Json,
    extract::{Path, State},
    http::{StatusCode, header::SET_COOKIE},
    response::{IntoResponse, Response},
};
use rand::distr::{Alphanumeric, SampleString};
use std::sync::Arc;

const INVITATION_LIFETIME_DAYS: i64 = 7;

pub(super) struct CreatedInvitationResult {
    pub(super) invitation: Invitation,
    pub(super) code: String,
}

pub(super) async fn create_invitation_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    groups: Option<Vec<String>>,
    username: Option<String>,
    pin_username: bool,
) -> Result<CreatedInvitationResult, ApiOpError> {
    let user = require_admin(state, user).await?;
    // FR-OIDC-061: nobody could accept it.
    if super::oidc::password_login_disabled(state) {
        return Err(ApiOpError::Forbidden(
            super::oidc::PASSWORD_LOGIN_DISABLED.to_string(),
        ));
    }
    if let Err(error) =
        crate::services::seed::seed_groups(state.dependencies.user_repository.as_ref()).await
    {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to seed groups before creating an invitation"
        );
        return Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()));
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
                "Failed to validate invitation groups"
            );
            return Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()));
        }
    }

    let username = username
        .map(|username| username.trim().to_string())
        .filter(|username| !username.is_empty());
    if pin_username && username.is_none() {
        return Err(ApiOpError::BadRequest(
            "A pinned username is required".to_string(),
        ));
    }
    if let Some(username) = username.as_deref()
        && !valid_username(username)
    {
        return Err(ApiOpError::BadRequest(USERNAME_RULE.to_string()));
    }

    let code = Alphanumeric.sample_string(&mut rand::rng(), 32);
    let expires_at = chrono::Utc::now() + chrono::Duration::days(INVITATION_LIFETIME_DAYS);
    let invitation = match state
        .dependencies
        .invitation_repository
        .create_invitation(
            InvitationId::new(),
            &hash_invitation_code(&code),
            &groups,
            username.as_deref(),
            pin_username,
            user.user_id,
            expires_at,
        )
        .await
    {
        Ok(invitation) => invitation,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to create invitation"
            );
            return Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()));
        }
    };
    tracing::info!(
        target: "audit",
        event = "invitation.created",
        actor_id = %user.user_id,
        invitation_id = %invitation.id,
        groups = ?groups,
        username = invitation.username.as_deref().unwrap_or(""),
        username_pinned = invitation.username_pinned,
        expires_at = %invitation.expires_at,
        "Created invitation"
    );
    Ok(CreatedInvitationResult { invitation, code })
}

pub(super) async fn list_invitations_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
) -> Result<Vec<Invitation>, ApiOpError> {
    let _ = require_admin(state, user).await?;
    state
        .dependencies
        .invitation_repository
        .list_invitations()
        .await
        .map_err(|error| {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to list invitations"
            );
            ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string())
        })
}

pub(super) async fn revoke_invitation_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    invitation_id_raw: &str,
) -> Result<bool, ApiOpError> {
    let user = require_admin(state, user).await?;
    let invitation_id = InvitationId::parse(invitation_id_raw)
        .map_err(|_| ApiOpError::BadRequest("Invalid invitation id".to_string()))?;
    match state
        .dependencies
        .invitation_repository
        .revoke_invitation(invitation_id)
        .await
    {
        Ok(true) => {
            tracing::info!(
                target: "audit",
                event = "invitation.revoked",
                actor_id = %user.user_id,
                invitation_id = %invitation_id,
                "Cancelled invitation"
            );
            Ok(true)
        }
        Ok(false) => Err(ApiOpError::Conflict(
            "Invitation is no longer active".to_string(),
        )),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to cancel invitation"
            );
            Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()))
        }
    }
}

pub(super) async fn archive_invitation_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    invitation_id_raw: &str,
) -> Result<bool, ApiOpError> {
    let user = require_admin(state, user).await?;
    let invitation_id = InvitationId::parse(invitation_id_raw)
        .map_err(|_| ApiOpError::BadRequest("Invalid invitation id".to_string()))?;
    match state
        .dependencies
        .invitation_repository
        .archive_invitation(invitation_id)
        .await
    {
        Ok(true) => {
            tracing::info!(
                target: "audit",
                event = "invitation.archived",
                actor_id = %user.user_id,
                invitation_id = %invitation_id,
                "Archived invitation"
            );
            Ok(true)
        }
        Ok(false) => Err(ApiOpError::NotFound("Invitation not found".to_string())),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to archive invitation"
            );
            Err(ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string()))
        }
    }
}

#[tracing::instrument(name = "http.get_invitation", skip_all)]
pub(super) async fn get_invitation(
    State(state): State<Arc<AppState>>,
    Path(code): Path<String>,
) -> Response {
    let invitation = match state
        .dependencies
        .invitation_repository
        .find_invitation_by_code(&hash_invitation_code(&code))
        .await
    {
        Ok(Some(invitation)) if invitation.is_active(chrono::Utc::now()) => invitation,
        Ok(_) => {
            return (StatusCode::NOT_FOUND, "Invitation is invalid or expired").into_response();
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to load invitation"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    Json(serde_json::json!({
        "groups": invitation.groups,
        "username": invitation.username,
        "username_pinned": invitation.username_pinned,
        "expires_at": invitation.expires_at,
    }))
    .into_response()
}

#[derive(serde::Deserialize)]
pub(super) struct AcceptInvitationRequest {
    pub(super) username: String,
    pub(super) password: String,
}

#[tracing::instrument(name = "http.accept_invitation", skip_all)]
pub(super) async fn accept_invitation(
    State(state): State<Arc<AppState>>,
    Path(code): Path<String>,
    Json(payload): Json<AcceptInvitationRequest>,
) -> Response {
    // FR-OIDC-061
    if super::oidc::password_login_disabled(&state) {
        return (StatusCode::FORBIDDEN, super::oidc::PASSWORD_LOGIN_DISABLED).into_response();
    }
    if payload.password.is_empty() {
        return (StatusCode::BAD_REQUEST, "Password must not be empty").into_response();
    }
    let code_hash = hash_invitation_code(&code);
    let invitation = match state
        .dependencies
        .invitation_repository
        .find_invitation_by_code(&code_hash)
        .await
    {
        Ok(Some(invitation)) if invitation.is_active(chrono::Utc::now()) => invitation,
        Ok(_) => {
            return (StatusCode::NOT_FOUND, "Invitation is invalid or expired").into_response();
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to load invitation"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    let username = if invitation.username_pinned {
        invitation.username.clone().unwrap_or_default()
    } else {
        payload.username.trim().to_string()
    };
    if username.is_empty() {
        return (StatusCode::BAD_REQUEST, "Username must not be empty").into_response();
    }
    if !valid_username(&username) {
        return (StatusCode::BAD_REQUEST, USERNAME_RULE).into_response();
    }

    let password_hash = match hash_new_password(payload.password).await {
        Ok(password_hash) => password_hash,
        Err(refusal) => return refusal.into_response(),
    };
    let user = ports::repository::User::new(username.clone(), password_hash)
        .with_groups(&invitation.groups);
    let user_id = user.id;
    // The invitation's `used_by` references the new account, so create the
    // account first. If the link was redeemed concurrently, remove this
    // losing account again and surface the invitation as unavailable.
    match state.dependencies.user_repository.create_user(&user).await {
        Ok(()) => {}
        Err(error) if matches!(error, RepositoryError::UsernameTaken) => {
            return (StatusCode::CONFLICT, error.to_string()).into_response();
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to create invited user"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    match state
        .dependencies
        .invitation_repository
        .consume_invitation(&code_hash, user_id)
        .await
    {
        Ok(Some(_)) => {}
        Ok(None) => {
            if let Err(error) = state
                .dependencies
                .user_repository
                .soft_delete_user(user_id, user_id)
                .await
            {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to roll back duplicate invitation account"
                );
            }
            return (StatusCode::NOT_FOUND, "Invitation is invalid or expired").into_response();
        }
        Err(error) => {
            if let Err(cleanup_error) = state
                .dependencies
                .user_repository
                .soft_delete_user(user_id, user_id)
                .await
            {
                tracing::error!(
                    error = &cleanup_error as &dyn std::error::Error,
                    "Failed to roll back invitation account"
                );
            }
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to consume invitation"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    let workspace_subject = SubjectId::user(user_id);
    if let Err(error) = state
        .dependencies
        .access_repository
        .set_relation(&workspace_subject, "folder", WORKSPACE_FOLDER, "viewer")
        .await
    {
        tracing::warn!(
            target: "audit",
            event = "access.relation_set_failed",
            actor_id = "system",
            subject_id = %workspace_subject,
            object_type = "folder",
            object_id = WORKSPACE_FOLDER,
            relation = "viewer",
            error = &error as &dyn std::error::Error,
            "Failed to grant invited user workspace access"
        );
    } else {
        tracing::info!(
            target: "audit",
            event = "access.relation_set",
            actor_id = "system",
            subject_id = %workspace_subject,
            object_type = "folder",
            object_id = WORKSPACE_FOLDER,
            relation = "viewer",
            reason = "invitation_accepted",
            "Granted invited user workspace access"
        );
    }
    tracing::info!(
        target: "audit",
        event = "user.created",
        actor_id = "invitation",
        user_id = %user_id,
        username = %username,
        groups = ?invitation.groups,
        invitation_id = %invitation.id,
        "Created invited user"
    );
    tracing::info!(
        target: "audit",
        event = "invitation.accepted",
        actor_id = %user_id,
        invitation_id = %invitation.id,
        "Accepted invitation"
    );

    let cookie = match issue_session_cookie(&state, &user).await {
        Ok(cookie) => cookie,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to open the invitation session"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let mut response = (
        StatusCode::CREATED,
        Json(UserSummary {
            id: user_id,
            username,
            groups: invitation.groups,
            profile: UserProfile::default(),
        }),
    )
        .into_response();
    response.headers_mut().insert(SET_COOKIE, cookie);
    response
}

pub(super) fn hash_invitation_code(code: &str) -> String {
    crate::auth::sha256_hex(code.as_bytes())
}
