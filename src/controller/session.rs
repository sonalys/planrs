use super::error::{ApiErrorCode, HandlerError, HttpApiError, api_error_response, client_message};
use super::events::end_session_connections;
use super::router::AppState;
use crate::{
    ports::{
        pool_demand::{PoolDemand, SessionDemandGuard},
        repository::{User, UserId, UserProfile},
    },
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
use std::{
    collections::{HashMap, hash_map::Entry},
    sync::{
        Arc, Mutex, OnceLock, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

const HTTP_POOL_WARM_HOLD: Duration = Duration::from_secs(2);
static NEXT_LEASE_TOKEN: AtomicU64 = AtomicU64::new(1);

fn http_pool_warm_leases() -> &'static Mutex<HashMap<usize, (u64, tokio::time::Instant)>> {
    static LEASES: OnceLock<Mutex<HashMap<usize, (u64, tokio::time::Instant)>>> = OnceLock::new();
    LEASES.get_or_init(|| Mutex::new(HashMap::new()))
}

struct LeaseRemovalGuard(usize, u64);

impl Drop for LeaseRemovalGuard {
    fn drop(&mut self) {
        let mut leases = http_pool_warm_leases()
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if leases
            .get(&self.0)
            .is_some_and(|(token, _)| *token == self.1)
        {
            leases.remove(&self.0);
        }
    }
}

fn touch_http_pool_demand_with_hold(demand: &Arc<dyn PoolDemand>, hold: Duration) {
    let key = Arc::as_ptr(demand).cast::<()>() as usize;
    let deadline = tokio::time::Instant::now() + hold;
    let spawned_token = {
        let mut leases = http_pool_warm_leases()
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        match leases.entry(key) {
            Entry::Occupied(mut slot) => {
                slot.get_mut().1 = deadline;
                None
            }
            Entry::Vacant(slot) => {
                let token = NEXT_LEASE_TOKEN.fetch_add(1, Ordering::Relaxed);
                slot.insert((token, deadline));
                Some(token)
            }
        }
    };
    if let Some(token) = spawned_token {
        let guard = SessionDemandGuard::acquire(Some(demand));
        tokio::spawn(async move {
            let _demand_guard = guard;
            let _remove_guard = LeaseRemovalGuard(key, token);
            loop {
                let next_deadline = {
                    let mut leases = http_pool_warm_leases()
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner);
                    match leases.get(&key).copied() {
                        Some((entry_token, target))
                            if entry_token == token && target > tokio::time::Instant::now() =>
                        {
                            target
                        }
                        Some((entry_token, _)) if entry_token == token => {
                            leases.remove(&key);
                            return;
                        }
                        _ => return,
                    }
                };
                tokio::time::sleep_until(next_deadline).await;
            }
        });
    }
}

fn touch_http_pool_demand(demand: &Arc<dyn PoolDemand>) {
    touch_http_pool_demand_with_hold(demand, HTTP_POOL_WARM_HOLD);
}

#[derive(Clone, serde::Serialize)]
pub(super) struct AuthenticatedUser {
    pub user_id: UserId,
    pub username: String,
    pub groups: Vec<String>,
}
#[derive(Clone)]
pub(super) struct AuthenticatedUserProfile {
    pub profile: UserProfile,
    pub oidc_managed: bool,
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
        || path.starts_with("/android/")
        || path.starts_with("/invitations/code/")
}
pub(super) async fn recover_session(
    State(state): State<Arc<AppState>>,
    mut request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path();
    let api_path = path.strip_prefix("/api").unwrap_or(path);
    if api_path != "/ws"
        && let Some(demand) = state.dependencies.pool_demand.as_ref()
    {
        touch_http_pool_demand(demand);
    }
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
                extensions.insert(AuthenticatedUserProfile {
                    profile: user.profile,
                    oidc_managed: user.oidc_managed,
                });
                extensions.insert(SessionHash(token_hash));
            }
            Ok(None) => {
                let path = request.uri().path();
                let path = path.strip_prefix("/api").unwrap_or(path);
                if path == "/ws" {
                    request.extensions_mut().insert(EndedSession);
                } else if !works_signed_out(path) {
                    return api_error_response(
                        StatusCode::UNAUTHORIZED,
                        ApiErrorCode::SessionExpired,
                        "Session expired",
                    );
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
) -> Result<Response, HttpApiError> {
    if super::oidc::password_login_disabled(&state) {
        return Err(HttpApiError::forbidden(
            super::oidc::PASSWORD_LOGIN_DISABLED,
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
        return Err(HttpApiError::new(
            StatusCode::UNAUTHORIZED,
            ApiErrorCode::InvalidCredentials,
            "Invalid username or password",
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

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use std::time::Duration;

    use super::{LeaseRemovalGuard, http_pool_warm_leases, touch_http_pool_demand_with_hold};
    use crate::ports::pool_demand::PoolDemand;

    #[derive(Default)]
    struct CountingDemand {
        active: AtomicUsize,
        opened: AtomicUsize,
        closed: AtomicUsize,
    }

    impl PoolDemand for CountingDemand {
        fn session_opened(&self) {
            self.active.fetch_add(1, Ordering::AcqRel);
            self.opened.fetch_add(1, Ordering::AcqRel);
        }

        fn session_closed(&self) {
            self.active.fetch_sub(1, Ordering::AcqRel);
            self.closed.fetch_add(1, Ordering::AcqRel);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn http_pool_demand_coalesces_bursts_and_releases_after_hold() {
        let counter = Arc::new(CountingDemand::default());
        let demand: Arc<dyn PoolDemand> = counter.clone();

        touch_http_pool_demand_with_hold(&demand, Duration::from_secs(2));
        assert_eq!(counter.opened.load(Ordering::Acquire), 1);
        assert_eq!(counter.active.load(Ordering::Acquire), 1);

        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        touch_http_pool_demand_with_hold(&demand, Duration::from_secs(2));
        assert_eq!(counter.opened.load(Ordering::Acquire), 1);
        assert_eq!(counter.active.load(Ordering::Acquire), 1);

        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        assert_eq!(counter.active.load(Ordering::Acquire), 1);

        tokio::time::advance(Duration::from_secs(2)).await;
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert_eq!(counter.active.load(Ordering::Acquire), 0);
        assert_eq!(counter.closed.load(Ordering::Acquire), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn http_pool_demand_guard_drop_preserves_newer_lease_token() {
        let counter = Arc::new(CountingDemand::default());
        let demand: Arc<dyn PoolDemand> = counter.clone();
        let key = Arc::as_ptr(&demand).cast::<()>() as usize;

        touch_http_pool_demand_with_hold(&demand, Duration::from_secs(2));
        assert_eq!(counter.opened.load(Ordering::Acquire), 1);
        assert_eq!(counter.active.load(Ordering::Acquire), 1);

        let stale_token = {
            let leases = http_pool_warm_leases()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            leases.get(&key).map(|(token, _)| *token).unwrap()
        };
        drop(LeaseRemovalGuard(key, stale_token.saturating_sub(1)));
        assert!(
            http_pool_warm_leases()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .contains_key(&key)
        );

        tokio::time::advance(Duration::from_secs(2)).await;
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert_eq!(counter.active.load(Ordering::Acquire), 0);
        assert_eq!(counter.closed.load(Ordering::Acquire), 1);

        touch_http_pool_demand_with_hold(&demand, Duration::from_secs(2));
        assert_eq!(counter.opened.load(Ordering::Acquire), 2);
        assert_eq!(counter.active.load(Ordering::Acquire), 1);

        drop(LeaseRemovalGuard(key, stale_token));
        assert!(
            http_pool_warm_leases()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .contains_key(&key)
        );

        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        assert_eq!(counter.active.load(Ordering::Acquire), 1);

        tokio::time::advance(Duration::from_secs(1)).await;
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert_eq!(counter.active.load(Ordering::Acquire), 0);
        assert_eq!(counter.closed.load(Ordering::Acquire), 2);
    }
}
