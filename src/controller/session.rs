use super::error::{HandlerError, client_message};
use super::events::end_session_connections;
use super::router::AppState;
use crate::{
    ports::repository::{User, UserId},
    services::password,
};
use axum::{
    Json,
    extract::{Query, Request, State},
    http::{
        HeaderName, HeaderValue, StatusCode,
        header::{COOKIE, SET_COOKIE},
    },
    middleware::Next,
    response::{IntoResponse, Response},
};
use rand::distr::{Alphanumeric, SampleString};
use std::sync::Arc;

#[derive(Clone, serde::Serialize)]
pub(super) struct AuthenticatedUser {
    pub user_id: UserId,
    pub username: String,
    pub groups: Vec<String>,
}
pub(super) fn session_token(headers: &axum::http::HeaderMap) -> Option<&str> {
    headers
        .get(COOKIE)
        .and_then(|cookie| cookie.to_str().ok())
        .and_then(|cookie| {
            cookie.split(';').find_map(|part| {
                let (name, value) = part.trim().split_once('=')?;
                (name == "session").then_some(value)
            })
        })
}
#[tracing::instrument(name = "http.logout", skip_all)]
pub(super) async fn logout(
    State(state): State<Arc<AppState>>,
    Query(params): Query<LogoutParams>,
    headers: axum::http::HeaderMap,
) -> Response {
    let mut ended = false;
    if let Some(token) = session_token(&headers) {
        let hash = hash_session_token(token);
        let sessions = &state.dependencies.session_repository;
        let owner = sessions
            .get_session_user(&hash)
            .await
            .ok()
            .flatten()
            .map(|user| user.id);
        match sessions.delete_session(&hash).await {
            Ok(true) => {
                ended = true;
                tracing::info!(
                    target: "session",
                    event = "session.closed",
                    kind = "auth",
                    reason = "logout",
                    "Auth session closed"
                );
                if let Some(user_id) = owner {
                    end_session_connections(&state, user_id, &hash);
                }
            }
            Ok(false) => {}
            Err(error) => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to end a session"
                );
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }
    let mut response = StatusCode::NO_CONTENT.into_response();
    let response_headers = response.headers_mut();
    response_headers.insert(SET_COOKIE, session_cookie("", 0));
    let same_origin = headers
        .get("sec-fetch-site")
        .is_none_or(|site| site == "same-origin");
    if params.forget_device && ended && same_origin {
        response_headers.insert(
            HeaderName::from_static("clear-site-data"),
            HeaderValue::from_static("\"storage\""),
        );
    }
    response
}
#[derive(Debug, Default, serde::Deserialize)]
pub(super) struct LogoutParams {
    #[serde(default)]
    pub forget_device: bool,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SessionHash(pub String);
#[derive(Clone, Copy, Debug)]
pub(super) struct EndedSession;
pub(super) const ENDED_SESSION_CLOSE_CODE: u16 = 4401;
fn works_signed_out(path: &str) -> bool {
    matches!(path, "/setup" | "/login" | "/logout")
        || path.starts_with("/auth/")
        || path.starts_with("/invitations/code/")
}
pub(super) async fn recover_session(
    State(state): State<Arc<AppState>>,
    mut request: Request,
    next: Next,
) -> Response {
    let session_id = session_token(request.headers());

    if let Some(session_id) = session_id {
        let token_hash = hash_session_token(session_id);
        match state
            .dependencies
            .session_repository
            .get_session_user(&token_hash)
            .await
        {
            Ok(Some(user)) => {
                let extensions = request.extensions_mut();
                extensions.insert(AuthenticatedUser {
                    user_id: user.id,
                    username: user.username,
                    groups: user.groups,
                });
                extensions.insert(SessionHash(token_hash));
            }
            Ok(None) => {
                let path = request.uri().path();
                let path = path.strip_prefix("/api").unwrap_or(path);
                if path == "/ws" {
                    request.extensions_mut().insert(EndedSession);
                } else if !works_signed_out(path) {
                    return StatusCode::UNAUTHORIZED.into_response();
                }
            }
            Err(error) => {
                tracing::error!(
                    error = &error as &dyn std::error::Error,
                    "Failed to recover session"
                );
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }

    next.run(request).await
}

pub(super) fn hash_session_token(session_id: &str) -> String {
    crate::auth::sha256_hex(session_id.as_bytes())
}
pub(super) async fn issue_session_cookie(
    state: &AppState,
    user: &User,
) -> Result<HeaderValue, HandlerError> {
    let session_id = Alphanumeric.sample_string(&mut rand::rng(), 32);
    state
        .dependencies
        .session_repository
        .create_session(
            &hash_session_token(&session_id),
            user.id,
            &user.password_hash,
        )
        .await?;
    Ok(session_cookie(&session_id, SESSION_COOKIE_LIFETIME_SECONDS))
}
const SESSION_COOKIE_LIFETIME_SECONDS: u32 = 400 * 24 * 60 * 60;
fn session_cookie(token: &str, max_age: u32) -> HeaderValue {
    let secure = if session_cookie_secure() {
        "; Secure"
    } else {
        ""
    };
    let cookie =
        format!("session={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}{secure}");
    HeaderValue::from_str(&cookie)
        .unwrap_or_else(|_| HeaderValue::from_static("session=; Path=/; Max-Age=0"))
}
pub(super) fn session_cookie_secure() -> bool {
    std::env::var("PLANRS_COOKIE_SECURE").map_or(true, |value| {
        !matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "no" | "off"
        )
    })
}

#[derive(serde::Deserialize)]
pub(super) struct LoginRequest {
    pub(super) username: String,
    pub(super) password: String,
}

#[tracing::instrument(name = "http.login", skip_all)]
pub(super) async fn login(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<LoginRequest>,
) -> Result<Response, (StatusCode, String)> {
    if super::oidc::password_login_disabled(&state) {
        return Err((
            StatusCode::FORBIDDEN,
            super::oidc::PASSWORD_LOGIN_DISABLED.to_string(),
        ));
    }
    let user = state
        .dependencies
        .user_repository
        .get_user_by_username(&payload.username)
        .await
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, client_message(error)))?;
    let stored_hash = user.as_ref().map(|user| user.password_hash.clone());
    let verified = password::verify(payload.password, stored_hash).await;
    let Some(user) = user.filter(|_| verified) else {
        tracing::warn!(
            target: "audit",
            event = "auth.login_failed",
            username = %payload.username,
            "Login failed"
        );
        return Err((
            StatusCode::UNAUTHORIZED,
            "Invalid username or password".to_string(),
        ));
    };

    let cookie = issue_session_cookie(&state, &user)
        .await
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, client_message(error)))?;
    tracing::info!(
        target: "session",
        event = "session.opened",
        kind = "auth",
        actor_id = %user.id,
        username = %user.username,
        "Auth session opened"
    );
    tracing::info!(
        target: "audit",
        event = "auth.login_succeeded",
        actor_id = %user.id,
        username = %user.username,
        "Login succeeded"
    );

    let mut response = "Login successful".into_response();
    response.headers_mut().insert(SET_COOKIE, cookie);
    Ok(response)
}
