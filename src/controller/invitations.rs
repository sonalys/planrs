//! Invitation links.

use super::access::workspace_admin_capability;
use super::router::AppState;
use super::session::{AuthenticatedUser, issue_session_cookie};
use super::users::{USERNAME_RULE, hash_new_password, valid_username, workspace_groups_exist};
use crate::{
    auth::MEMBER_GROUP,
    ports::repository::{InvitationId, RepositoryError, SubjectId, normalize_groups},
    ports::{
        self,
        repository::{UserProfile, UserSummary},
    },
    services::seed::WORKSPACE_FOLDER,
};
use axum::{
    Json,
    extract::{Extension, Path, State},
    http::{StatusCode, header::SET_COOKIE},
    response::{IntoResponse, Response},
};
use rand::distr::{Alphanumeric, SampleString};
use std::sync::Arc;

const INVITATION_LIFETIME_DAYS: i64 = 7;

#[derive(serde::Deserialize)]
pub(super) struct CreateInvitationRequest {
    #[serde(default)]
    pub(super) groups: Option<Vec<String>>,
    #[serde(default)]
    pub(super) username: Option<String>,
    #[serde(default)]
    pub(super) pin_username: bool,
}

#[derive(serde::Serialize)]
struct CreatedInvitation {
    invitation: ports::repository::Invitation,
    code: String,
}

#[tracing::instrument(name = "http.create_invitation", skip_all)]
pub(super) async fn create_invitation(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Json(payload): Json<CreateInvitationRequest>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &user).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
    // FR-OIDC-061: nobody could accept it.
    if super::oidc::password_login_disabled(&state) {
        return (StatusCode::FORBIDDEN, super::oidc::PASSWORD_LOGIN_DISABLED).into_response();
    }
    if let Err(error) =
        crate::services::seed::seed_groups(state.dependencies.user_repository.as_ref()).await
    {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to seed groups before creating an invitation"
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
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
                "Failed to validate invitation groups"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }

    let username = payload
        .username
        .map(|username| username.trim().to_string())
        .filter(|username| !username.is_empty());
    if payload.pin_username && username.is_none() {
        return (StatusCode::BAD_REQUEST, "A pinned username is required").into_response();
    }
    if let Some(username) = username.as_deref()
        && !valid_username(username)
    {
        return (StatusCode::BAD_REQUEST, USERNAME_RULE).into_response();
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
            payload.pin_username,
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
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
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
    (
        StatusCode::CREATED,
        Json(CreatedInvitation { invitation, code }),
    )
        .into_response()
}

#[tracing::instrument(name = "http.list_invitations", skip_all)]
pub(super) async fn list_invitations(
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
    match state
        .dependencies
        .invitation_repository
        .list_invitations()
        .await
    {
        Ok(invitations) => Json(invitations).into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to list invitations"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[tracing::instrument(name = "http.revoke_invitation", skip_all)]
pub(super) async fn revoke_invitation(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(invitation_id): Path<InvitationId>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &user).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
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
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => (StatusCode::CONFLICT, "Invitation is no longer active").into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to cancel invitation"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[tracing::instrument(name = "http.archive_invitation", skip_all)]
pub(super) async fn archive_invitation(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(invitation_id): Path<InvitationId>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    match workspace_admin_capability(&state, &user).await {
        Ok(true) => {}
        Ok(false) => return StatusCode::FORBIDDEN.into_response(),
        Err(response) => return *response,
    }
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
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to archive invitation"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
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
