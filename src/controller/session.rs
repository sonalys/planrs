//! Sign-in sessions: login, logout, the session cookie, and the middleware
//! that turns a cookie into the request's user.

use super::error::{HandlerError, client_message};
use super::password;
use super::router::AppState;
use crate::ports::repository::UserId;
use axum::{
    Json,
    extract::{Request, State},
    http::{
        HeaderValue, StatusCode,
        header::{COOKIE, SET_COOKIE},
    },
    middleware::Next,
    response::{IntoResponse, Response},
};
use rand::distr::{Alphanumeric, SampleString};
use sha2::{Digest, Sha256};
use std::sync::Arc;

#[derive(Clone, serde::Serialize)]
pub(super) struct AuthenticatedUser {
    pub user_id: UserId,
    pub username: String,
    pub role: String,
}

/// The session token a request carries in its cookie, if any.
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

/// Ends the session the request was made with and clears its cookie. The
/// cookie is `HttpOnly`, so only the server can end a session; without this
/// a stored token stays valid for its whole lifetime. A request without a
/// session is answered the same way.
#[tracing::instrument(name = "http.logout", skip_all)]
pub(super) async fn logout(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Response {
    if let Some(token) = session_token(&headers) {
        match state
            .dependencies
            .session_repository
            .delete_session(&hash_session_token(token))
            .await
        {
            Ok(true) => tracing::info!(
                target: "session",
                event = "session.closed",
                kind = "auth",
                reason = "logout",
                "Auth session closed"
            ),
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
    response
        .headers_mut()
        .insert(SET_COOKIE, session_cookie("", 0));
    response
}

pub(super) async fn recover_session(
    State(state): State<Arc<AppState>>,
    mut request: Request,
    next: Next,
) -> Response {
    let session_id = session_token(request.headers());

    if let Some(session_id) = session_id {
        // One query: a live session of an account that still exists.
        match state
            .dependencies
            .session_repository
            .get_session_user(&hash_session_token(session_id))
            .await
        {
            Ok(Some(user)) => {
                request.extensions_mut().insert(AuthenticatedUser {
                    user_id: user.id,
                    username: user.username,
                    role: user.role,
                });
            }
            Ok(None) => {}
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
    format!("{:x}", Sha256::digest(session_id.as_bytes()))
}

/// Persists a new auth session and returns the cookie header that activates it.
pub(super) async fn issue_session_cookie(
    state: &AppState,
    user_id: UserId,
) -> Result<HeaderValue, HandlerError> {
    let session_id = Alphanumeric.sample_string(&mut rand::rng(), 32);
    state
        .dependencies
        .session_repository
        .create_session(&hash_session_token(&session_id), user_id)
        .await?;
    Ok(session_cookie(&session_id, SESSION_LIFETIME_SECONDS))
}

/// How long a session lasts: 30 days, the cookie's lifetime and the stored
/// session's.
const SESSION_LIFETIME_SECONDS: u32 = 30 * 24 * 60 * 60;

/// The `Set-Cookie` value for a session token. A `max_age` of zero removes
/// the cookie.
fn session_cookie(token: &str, max_age: u32) -> HeaderValue {
    let secure = if session_cookie_secure() {
        "; Secure"
    } else {
        ""
    };
    let cookie =
        format!("session={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}{secure}");
    // A token is alphanumeric and the rest is fixed text, so the value is
    // always a valid header; the fallback clears the cookie.
    HeaderValue::from_str(&cookie)
        .unwrap_or_else(|_| HeaderValue::from_static("session=; Path=/; Max-Age=0"))
}

/// Browsers drop `Secure` cookies sent over plain HTTP unless the host is
/// localhost. A deployment that intentionally serves HTTP on a trusted LAN can
/// opt out with `PLANRS_COOKIE_SECURE=false`.
fn session_cookie_secure() -> bool {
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
    let user = state
        .dependencies
        .user_repository
        .get_user_by_username(&payload.username)
        .await
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, client_message(error)))?;

    // An unknown username is verified too, against a hash no password
    // matches, so the response time does not tell the two failures apart.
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

    let cookie = issue_session_cookie(&state, user.id)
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
