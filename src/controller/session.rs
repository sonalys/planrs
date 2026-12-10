//! Sign-in sessions: login, logout, the session cookie, and the middleware
//! that turns a cookie into the request's user.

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

/// Ends the session the request was made with, and the connections opened
/// with it, and clears its cookie (`FR-AUTH-012`, `FR-AUTH-015`). The cookie
/// is `HttpOnly`, so only the server can end a session; without this a
/// stored token stays valid for its whole lifetime. A request without a
/// session is answered the same way.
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
        // Whose connections to end; a session that no longer resolves has
        // none worth finding, so a failed lookup only skips that step.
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
    // Only the member's own sign-out may wipe the device: a cross-site form
    // posting here carries no `SameSite=Lax` cookie, so it ends no session,
    // and browsers that say where a request came from must say this origin.
    let same_origin = headers
        .get("sec-fetch-site")
        .is_none_or(|site| site == "same-origin");
    if params.forget_device && ended && same_origin {
        // Not "cookies": that directive reaches every site under the
        // registrable domain, such as the identity provider. Not "cache":
        // API responses are never stored (FR-API-008), and Chromium holds
        // the response for seconds while it walks the whole HTTP cache
        // (FR-AUTH-018, DR-0040).
        response_headers.insert(
            HeaderName::from_static("clear-site-data"),
            HeaderValue::from_static("\"storage\""),
        );
    }
    response
}

/// `POST /api/logout?forget_device=true` asks the browser to clear the
/// site's storage and cache too, for a sign-out that leaves nothing on the
/// device (`FR-AUTH-018`, `FR-SESSION-004`).
#[derive(Debug, Default, serde::Deserialize)]
pub(super) struct LogoutParams {
    #[serde(default)]
    pub forget_device: bool,
}

/// The hash of the session token a request was authenticated with. Lets a
/// handler act on its own session, as a password change does to stay signed
/// in, and a WebSocket connection tell its own session from the account's
/// others.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SessionHash(pub String);

/// The WebSocket upgrade presented a session cookie that belongs to no live
/// session. The connection is accepted and closed with `4401` at once
/// (`FR-AUTH-017`), because a browser cannot read the status of a refused
/// upgrade.
#[derive(Clone, Copy, Debug)]
pub(super) struct EndedSession;

/// The WebSocket close code for an ended session (`FR-AUTH-017`).
pub(super) const ENDED_SESSION_CLOSE_CODE: u16 = 4401;

/// The endpoints that work signed out, and so ignore the cookie of an ended
/// session (`FR-AUTH-016`): a stale cookie must not stop anyone from setting
/// up, signing in, signing out, or opening an invitation.
fn works_signed_out(path: &str) -> bool {
    matches!(path, "/setup" | "/login" | "/logout")
        || path.starts_with("/auth/")
        || path.starts_with("/invitations/code/")
}

/// Turns the session cookie into the request's user. A cookie whose session
/// has ended is refused with `401` rather than served as the public user
/// (`FR-AUTH-016`), so a device with unsent changes learns that it must sign
/// in again instead of replaying them as the public user. The cookie stays:
/// clearing it here would let the next request of a burst go out as the
/// public user after all (DR-0040).
pub(super) async fn recover_session(
    State(state): State<Arc<AppState>>,
    mut request: Request,
    next: Next,
) -> Response {
    let session_id = session_token(request.headers());

    if let Some(session_id) = session_id {
        let token_hash = hash_session_token(session_id);
        // One query: a valid session of an account that still exists.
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
                // Routing inside `/api` sees the path without the prefix;
                // strip it anyway so the rule does not depend on nesting.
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

/// Persists a new auth session and returns the cookie header that activates
/// it. The session is bound to the password hash `user` was read with, so it
/// is refused if the password changed while it was being made.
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

/// How long the session cookie lasts: 400 days, the most browsers keep a
/// cookie, well past the stored session's 30 days (`interval '30 days'` in
/// the PostgreSQL adapter). A browser that dropped the cookie with the
/// session would send the next request without one and be served as the
/// public user; kept, it presents the ended session and gets `401`, so a
/// device with unsent changes learns to sign in again (FR-AUTH-003,
/// FR-AUTH-016).
const SESSION_COOKIE_LIFETIME_SECONDS: u32 = 400 * 24 * 60 * 60;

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
    // FR-OIDC-060: one answer for every username, before any lookup.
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
