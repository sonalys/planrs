//! First-run setup: creating the workspace administrator.

use super::router::AppState;
use super::session::issue_session_cookie;
use super::users::{USERNAME_RULE, hash_new_password, valid_username};
use crate::{
    ports::repository::{RepositoryError, SubjectId},
    ports::{
        self,
        repository::{UserProfile, UserSummary},
    },
    services::seed::WORKSPACE_FOLDER,
};
use axum::{
    Json,
    extract::State,
    http::{StatusCode, header::SET_COOKIE},
    response::{IntoResponse, Response},
};
use std::sync::Arc;

#[derive(serde::Serialize)]
struct SetupStatus {
    required: bool,
}

#[tracing::instrument(name = "http.setup_status", skip_all)]
pub(super) async fn setup_status(State(state): State<Arc<AppState>>) -> Response {
    match state
        .dependencies
        .onboarding_repository
        .is_onboarding_complete()
        .await
    {
        Ok(complete) => Json(SetupStatus {
            required: !complete,
        })
        .into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to read setup status"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

#[derive(serde::Deserialize)]
pub(super) struct SetupRequest {
    pub(super) username: String,
    pub(super) password: String,
}

/// Creates the workspace administrator on a fresh database. The first visitor
/// reaches this through the setup screen; the server never generates
/// credentials of its own. Setup installs the baseline groups and the `admin`
/// group grant before the account exists, and creates no documents: the demo
/// content is added from the web client.
#[tracing::instrument(name = "http.setup", skip_all)]
pub(super) async fn create_initial_admin(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<SetupRequest>,
) -> Response {
    // FR-OIDC-061: with password sign-in disabled, setup happens through
    // single sign-on (FR-OIDC-062).
    if super::oidc::password_login_disabled(&state) {
        return (StatusCode::FORBIDDEN, super::oidc::PASSWORD_LOGIN_DISABLED).into_response();
    }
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
    // Setup is reachable without a session. Once it is complete, answer
    // before doing any work: no role writes and no password hashing.
    match state
        .dependencies
        .onboarding_repository
        .is_onboarding_complete()
        .await
    {
        Ok(false) => {}
        Ok(true) => return (StatusCode::CONFLICT, "Setup is already complete").into_response(),
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to read the setup state"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    if let Err(error) =
        crate::services::seed::seed_groups(state.dependencies.user_repository.as_ref()).await
    {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to seed groups during setup"
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    if let Err(error) =
        crate::services::seed::grant_admin_access(state.dependencies.access_repository.as_ref())
            .await
    {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to grant the administrator group during setup"
        );
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }

    let password_hash = match hash_new_password(payload.password).await {
        Ok(password_hash) => password_hash,
        Err(refusal) => return refusal.into_response(),
    };
    let user = ports::repository::User::new(username.clone(), password_hash)
        .with_groups([crate::auth::ADMIN_GROUP]);
    let user_id = user.id;
    match state
        .dependencies
        .onboarding_repository
        .create_initial_admin(&user)
        .await
    {
        Ok(true) => {}
        Ok(false) => {
            return (StatusCode::CONFLICT, "Setup is already complete").into_response();
        }
        Err(error) if matches!(error, RepositoryError::UsernameTaken) => {
            return (StatusCode::CONFLICT, error.to_string()).into_response();
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to create the workspace administrator"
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
            "Failed to grant the setup administrator workspace access"
        );
    }

    tracing::info!(
        target: "audit",
        event = "user.created",
        actor_id = "system",
        user_id = %user_id,
        username = %username,
        groups = ?user.groups,
        reason = "setup",
        "Created workspace administrator"
    );

    let cookie = match issue_session_cookie(&state, &user).await {
        Ok(cookie) => cookie,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to open the setup session"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let mut response = (
        StatusCode::CREATED,
        Json(UserSummary {
            id: user_id,
            username,
            groups: user.groups,
            profile: UserProfile::default(),
        }),
    )
        .into_response();
    response.headers_mut().insert(SET_COOKIE, cookie);
    response
}
