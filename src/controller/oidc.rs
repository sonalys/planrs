use super::error::{ApiErrorCode, api_error_response};
use super::events::end_live_sessions;
use super::router::AppState;
use super::session::{issue_session_cookie, session_cookie_secure};
use crate::{
    auth::{ADMIN_GROUP, MEMBER_GROUP},
    ports::repository::{
        GroupSummary, RepositoryError, SubjectId, User, UserId, UserProfile, normalize_groups,
    },
    services::{
        oidc::{self, OidcConfig, OidcProvider, VerifiedIdentity},
        password,
        seed::WORKSPACE_FOLDER,
    },
};
use axum::{
    Json,
    extract::{Query, State},
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{COOKIE, LOCATION, SET_COOKIE},
    },
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::distr::{Alphanumeric, SampleString};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError},
};
const PENDING_COOKIE: &str = "planrs_oidc";
const PENDING_PATH: &str = "/api/auth/oidc";
const PENDING_LIFETIME_SECONDS: i64 = 10 * 60;
const MAX_RETURN_ROUTE_BYTES: usize = 2048;
const MAX_PENDING_COOKIE_BYTES: usize = 3584;
const ANDROID_CLIENT: &str = "android";
const ANDROID_CALLBACK_BASE: &str = "planrs://auth/callback";
const MOBILE_CODE_TTL_SECONDS: i64 = 60;
const MAX_PENDING_MOBILE_CODES: usize = 1024;

#[derive(Default)]
pub(crate) struct MobileOidcCodes {
    entries: Mutex<HashMap<String, PendingMobileExchange>>,
}

struct PendingMobileExchange {
    user_id: UserId,
    challenge: String,
    expires_at: i64,
}

impl MobileOidcCodes {
    pub(super) fn issue(&self, user_id: UserId, challenge: String) -> String {
        let now = chrono::Utc::now().timestamp();
        let code = Alphanumeric.sample_string(&mut rand::rng(), 48);
        let code_hash = crate::auth::sha256_hex(code.as_bytes());
        let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        entries.retain(|_, entry| entry.expires_at > now);
        if entries.len() >= MAX_PENDING_MOBILE_CODES
            && let Some(oldest_key) = entries
                .iter()
                .min_by_key(|(_, entry)| entry.expires_at)
                .map(|(key, _)| key.clone())
        {
            entries.remove(&oldest_key);
        }
        entries.insert(
            code_hash,
            PendingMobileExchange {
                user_id,
                challenge,
                expires_at: now + MOBILE_CODE_TTL_SECONDS,
            },
        );
        code
    }

    pub(super) fn redeem(&self, code: &str, verifier: &str) -> Option<UserId> {
        if code.len() < 32 || code.len() > 128 || !valid_pkce_token(verifier) {
            return None;
        }
        let now = chrono::Utc::now().timestamp();
        let code_hash = crate::auth::sha256_hex(code.as_bytes());
        let entry = {
            let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
            entries.retain(|_, item| item.expires_at > now);
            entries.remove(&code_hash)?
        };
        if entry.expires_at <= now {
            return None;
        }
        let expected = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        if !constant_time_eq(expected.as_bytes(), entry.challenge.as_bytes()) {
            return None;
        }
        Some(entry.user_id)
    }

    #[cfg(test)]
    pub(super) fn expire_all_for_test(&self) {
        let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        for entry in entries.values_mut() {
            entry.expires_at = 0;
        }
    }
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&a, &b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

fn valid_pkce_token(raw: &str) -> bool {
    (43..=128).contains(&raw.len())
        && raw
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~'))
}

fn valid_pkce_challenge(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if (43..=128).contains(&trimmed.len())
        && trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

fn encode_query_component(raw: &str) -> String {
    url::form_urlencoded::byte_serialize(raw.as_bytes()).collect()
}

fn android_callback_url(param_name: &str, param_value: &str, return_route: &str) -> String {
    format!(
        "{ANDROID_CALLBACK_BASE}?{param_name}={}&return={}",
        encode_query_component(param_value),
        encode_query_component(return_route)
    )
}

#[derive(serde::Serialize)]
struct SignInMethods {
    password: bool,
    oidc: Option<OidcMethod>,
}

#[derive(serde::Serialize)]
struct OidcMethod {
    name: String,
    auto_redirect: bool,
}
pub(super) const PASSWORD_LOGIN_DISABLED: &str = "Password sign-in is disabled; use single sign-on";
pub(super) fn password_login_disabled(state: &AppState) -> bool {
    state
        .dependencies
        .oidc
        .as_ref()
        .is_some_and(|provider| provider.config().disable_password_login)
}
#[tracing::instrument(name = "http.auth_methods", skip_all)]
pub(super) async fn sign_in_methods(State(state): State<Arc<AppState>>) -> Response {
    Json(SignInMethods {
        password: !password_login_disabled(&state),
        oidc: state.dependencies.oidc.as_ref().map(|provider| OidcMethod {
            name: provider.config().name.clone(),
            auto_redirect: provider.config().auto_redirect,
        }),
    })
    .into_response()
}
#[derive(serde::Serialize, serde::Deserialize)]
struct PendingSignIn {
    state: String,
    nonce: String,
    verifier: String,
    #[serde(rename = "return")]
    return_route: String,
    created: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    android_challenge: Option<String>,
}

impl PendingSignIn {
    fn cookie(&self) -> HeaderValue {
        let value = serde_json::to_vec(self).map_or_default(|json| URL_SAFE_NO_PAD.encode(json));
        pending_cookie(&value, PENDING_LIFETIME_SECONDS)
    }

    fn from_headers(headers: &HeaderMap) -> Option<Self> {
        let value = headers
            .get_all(COOKIE)
            .iter()
            .filter_map(|header| header.to_str().ok())
            .flat_map(|header| header.split(';'))
            .find_map(|part| {
                let (name, value) = part.trim().split_once('=')?;
                (name == PENDING_COOKIE).then_some(value)
            })?;
        let json = URL_SAFE_NO_PAD.decode(value).ok()?;
        serde_json::from_slice(&json).ok()
    }

    fn is_fresh(&self) -> bool {
        let age = chrono::Utc::now().timestamp() - self.created;
        (0..=PENDING_LIFETIME_SECONDS).contains(&age)
    }
}
fn pending_cookie(value: &str, max_age: i64) -> HeaderValue {
    let secure = if session_cookie_secure() {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!(
        "{PENDING_COOKIE}={value}; HttpOnly; SameSite=Lax; Path={PENDING_PATH}; Max-Age={max_age}{secure}"
    );
    HeaderValue::from_str(&cookie).unwrap_or_else(|_| {
        HeaderValue::from_static("planrs_oidc=; Path=/api/auth/oidc; Max-Age=0")
    })
}
fn return_route(requested: Option<&str>) -> String {
    requested
        .filter(|route| {
            route.starts_with("#/")
                && route.len() <= MAX_RETURN_ROUTE_BYTES
                && !route.chars().any(char::is_control)
        })
        .unwrap_or("#/")
        .to_string()
}
fn header_safe(location: &str) -> String {
    use std::fmt::Write as _;
    let mut safe = String::with_capacity(location.len());
    for byte in location.bytes() {
        if byte.is_ascii_graphic() {
            safe.push(char::from(byte));
        } else {
            let _ = write!(safe, "%{byte:02X}");
        }
    }
    safe
}
fn see_other(location: &str, cookies: impl IntoIterator<Item = HeaderValue>) -> Response {
    let mut response = StatusCode::SEE_OTHER.into_response();
    let headers = response.headers_mut();
    match HeaderValue::from_str(&header_safe(location)) {
        Ok(location) => {
            headers.insert(LOCATION, location);
        }
        Err(_) => {
            headers.insert(LOCATION, HeaderValue::from_static("/"));
        }
    }
    for cookie in cookies {
        headers.append(SET_COOKIE, cookie);
    }
    response
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Refusal {
    Cancelled,
    Expired,
    NotAllowed,
    UsernameTaken,
    SetupRequired,
    Provider,
    Server,
}

impl Refusal {
    fn code(self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
            Self::Expired => "expired",
            Self::NotAllowed => "not_allowed",
            Self::UsernameTaken => "username_taken",
            Self::SetupRequired => "setup_required",
            Self::Provider => "provider",
            Self::Server => "server",
        }
    }
    fn respond(self, return_route: &str, clear_pending: bool, android_client: bool) -> Response {
        tracing::warn!(
            target: "audit",
            event = "auth.login_failed",
            method = "oidc",
            reason = self.code(),
            "Single sign-on failed"
        );
        let clear = clear_pending.then(|| pending_cookie("", 0));
        let location = if android_client {
            android_callback_url("sso_error", self.code(), return_route)
        } else {
            format!("/?sso_error={}{return_route}", self.code())
        };
        see_other(&location, clear)
    }
}
fn server_error(context: &'static str) -> impl FnOnce(RepositoryError) -> Refusal {
    move |error| {
        tracing::error!(error = &error as &dyn std::error::Error, "{context}");
        Refusal::Server
    }
}
async fn setup_complete(state: &AppState, config: &OidcConfig) -> Result<bool, Refusal> {
    match state
        .dependencies
        .onboarding_repository
        .is_onboarding_complete()
        .await
    {
        Ok(true) => Ok(true),
        Ok(false) if config.disable_password_login => Ok(false),
        Ok(false) => Err(Refusal::SetupRequired),
        Err(error) => Err(server_error("Failed to read the setup state")(error)),
    }
}

#[derive(serde::Deserialize)]
pub(super) struct LoginQuery {
    #[serde(rename = "return")]
    return_route: Option<String>,
    #[serde(default)]
    client: Option<String>,
    #[serde(default)]
    challenge: Option<String>,
}
#[tracing::instrument(name = "http.oidc_login", skip_all)]
pub(super) async fn oidc_login(
    State(state): State<Arc<AppState>>,
    Query(query): Query<LoginQuery>,
) -> Response {
    let Some(provider) = state.dependencies.oidc.clone() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let android_challenge = match query
        .client
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        None => None,
        Some(ANDROID_CLIENT) => {
            let Some(challenge) = valid_pkce_challenge(query.challenge.as_deref()) else {
                return (StatusCode::BAD_REQUEST, "Invalid OIDC PKCE challenge").into_response();
            };
            Some(challenge)
        }
        Some(_) => {
            return (StatusCode::BAD_REQUEST, "Unsupported OIDC client").into_response();
        }
    };
    let is_android = android_challenge.is_some();
    let return_route = return_route(query.return_route.as_deref());
    if let Err(refusal) = setup_complete(&state, provider.config()).await {
        return refusal.respond(&return_route, true, is_android);
    }
    match provider.start().await {
        Ok(start) => {
            let mut pending = PendingSignIn {
                state: start.state,
                nonce: start.nonce,
                verifier: start.pkce_verifier,
                return_route,
                created: chrono::Utc::now().timestamp(),
                android_challenge,
            };
            let mut cookie = pending.cookie();
            if cookie.len() > MAX_PENDING_COOKIE_BYTES {
                pending.return_route = "#/".to_string();
                cookie = pending.cookie();
            }
            see_other(&start.url, [cookie])
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to start single sign-on"
            );
            Refusal::Provider.respond(&return_route, true, is_android)
        }
    }
}

#[derive(serde::Deserialize)]
pub(super) struct CallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}
#[tracing::instrument(name = "http.oidc_callback", skip_all)]
pub(super) async fn oidc_callback(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let Some(provider) = state.dependencies.oidc.clone() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let pending = PendingSignIn::from_headers(&headers);
    let return_route = return_route(
        pending
            .as_ref()
            .map(|pending| pending.return_route.as_str()),
    );
    let android_challenge = pending
        .as_ref()
        .and_then(|pending| pending.android_challenge.clone());
    let ours = pending
        .as_ref()
        .is_some_and(|pending| query.state.as_deref() == Some(pending.state.as_str()));
    match sign_in(&state, &provider, pending, query).await {
        Ok(user) => {
            if let Some(challenge) = android_challenge {
                let mobile_code = state.mobile_oidc_codes.issue(user.id, challenge);
                return see_other(
                    &android_callback_url("code", &mobile_code, &return_route),
                    [pending_cookie("", 0)],
                );
            }
            let session = match issue_session_cookie(&state, &user).await {
                Ok(session) => session,
                Err(error) => {
                    tracing::error!(
                        error = &error as &dyn std::error::Error,
                        "Failed to open a single sign-on session"
                    );
                    return Refusal::Server.respond(&return_route, true, false);
                }
            };
            tracing::info!(
                target: "session",
                event = "session.opened",
                kind = "auth",
                method = "oidc",
                actor_id = %user.id,
                username = %user.username,
                "Auth session opened"
            );
            tracing::info!(
                target: "audit",
                event = "auth.login_succeeded",
                method = "oidc",
                actor_id = %user.id,
                username = %user.username,
                "Login succeeded"
            );
            see_other(
                &format!("/{return_route}"),
                [pending_cookie("", 0), session],
            )
        }
        Err(refusal) => refusal.respond(&return_route, ours, android_challenge.is_some()),
    }
}

#[derive(serde::Deserialize)]
pub(super) struct MobileExchangeRequest {
    code: String,
    verifier: String,
}

#[tracing::instrument(name = "http.oidc_exchange", skip_all)]
pub(super) async fn oidc_exchange(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<MobileExchangeRequest>,
) -> Response {
    if state.dependencies.oidc.is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Some(user_id) = state
        .mobile_oidc_codes
        .redeem(payload.code.trim(), payload.verifier.trim())
    else {
        return api_error_response(
            StatusCode::UNAUTHORIZED,
            ApiErrorCode::InvalidCredentials,
            "Invalid or expired sign-in code",
        );
    };
    let user = match state
        .dependencies
        .user_repository
        .get_user_by_id(user_id)
        .await
    {
        Ok(Some(user)) => user,
        Ok(None) => {
            return api_error_response(
                StatusCode::UNAUTHORIZED,
                ApiErrorCode::InvalidCredentials,
                "Account is no longer available",
            );
        }
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to load user for mobile OIDC exchange"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let session = match issue_session_cookie(&state, &user).await {
        Ok(session) => session,
        Err(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "Failed to open a mobile single sign-on session"
            );
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    tracing::info!(
        target: "session",
        event = "session.opened",
        kind = "auth",
        method = "oidc",
        actor_id = %user.id,
        username = %user.username,
        "Auth session opened"
    );
    tracing::info!(
        target: "audit",
        event = "auth.login_succeeded",
        method = "oidc",
        actor_id = %user.id,
        username = %user.username,
        "Login succeeded"
    );
    let mut response = StatusCode::NO_CONTENT.into_response();
    response.headers_mut().insert(SET_COOKIE, session);
    response
}

async fn sign_in(
    state: &AppState,
    provider: &OidcProvider,
    pending: Option<PendingSignIn>,
    query: CallbackQuery,
) -> Result<User, Refusal> {
    let pending = pending
        .filter(PendingSignIn::is_fresh)
        .ok_or(Refusal::Expired)?;
    if query.state.as_deref() != Some(pending.state.as_str()) {
        return Err(Refusal::Expired);
    }
    if let Some(error) = query.error {
        let error = if error.len() <= 64 && error.chars().all(|ch| ch.is_ascii_graphic()) {
            error
        } else {
            "unrecognized".to_string()
        };
        tracing::info!(error = %error, "The identity provider answered with an error");
        return Err(if error == "access_denied" {
            Refusal::Cancelled
        } else {
            Refusal::Provider
        });
    }
    let code = query.code.ok_or(Refusal::Provider)?;
    let config = provider.config();
    let setup_done = setup_complete(state, config).await?;

    let identity = provider
        .complete(code, pending.verifier, &pending.nonce)
        .await
        .map_err(|error| {
            tracing::warn!(
                error = &error as &dyn std::error::Error,
                "Single sign-on did not verify"
            );
            Refusal::Provider
        })?;

    let profile = oidc::profile(&identity.claims);
    let first = if setup_done {
        None
    } else {
        first_administrator(state, config, &identity, &profile).await?
    };
    let (mut user, created, known_groups) = if let Some(user) = first {
        (user, true, Vec::new())
    } else {
        let known_groups = state
            .dependencies
            .user_repository
            .list_groups()
            .await
            .map_err(server_error("Failed to list groups"))?;
        let (user, created) = account(state, config, &identity, &profile, &known_groups).await?;
        (user, created, known_groups)
    };
    if !created {
        if config.group_sync {
            sync_groups(state, config, &identity, &known_groups, &mut user).await?;
        }
        if user.profile != profile {
            state
                .dependencies
                .user_repository
                .set_user_profile(user.id, &profile)
                .await
                .map_err(server_error("Failed to update a profile"))?;
            user.profile = profile;
        }
    }

    Ok(user)
}
fn new_user_groups(config: &OidcConfig, identity: &VerifiedIdentity) -> (Vec<String>, Vec<String>) {
    if config.group_sync {
        let claim_groups = oidc::groups(&identity.claims, &config.groups_claim);
        let oidc_groups: Vec<String> = config
            .resolve_groups(&claim_groups)
            .into_iter()
            .filter(|group| group != MEMBER_GROUP)
            .collect();
        let mut groups = oidc_groups.clone();
        groups.push(MEMBER_GROUP.to_string());
        (normalize_groups(groups), oidc_groups)
    } else {
        let mut groups = vec![config.default_group.clone()];
        if !groups.iter().any(|group| group == MEMBER_GROUP) {
            groups.push(MEMBER_GROUP.to_string());
        }
        (normalize_groups(groups), Vec::new())
    }
}
async fn ensure_groups(
    state: &AppState,
    groups: &[String],
    known_groups: &[GroupSummary],
) -> Result<(), Refusal> {
    for group in groups {
        if known_groups.iter().any(|known| known.name == *group) {
            continue;
        }
        let created = state
            .dependencies
            .user_repository
            .create_group(group)
            .await
            .map_err(server_error("Failed to add a group"))?;
        if created {
            tracing::info!(
                target: "audit",
                event = "group.created",
                actor_id = "oidc",
                group = %group,
                "Created a group named by single sign-on"
            );
        }
    }
    Ok(())
}
async fn account(
    state: &AppState,
    config: &OidcConfig,
    identity: &VerifiedIdentity,
    profile: &UserProfile,
    known_groups: &[GroupSummary],
) -> Result<(User, bool), Refusal> {
    let users = &state.dependencies.user_repository;
    if let Some(user) = users
        .get_user_by_identity(&identity.issuer, &identity.subject)
        .await
        .map_err(server_error("Failed to find a linked account"))?
    {
        return Ok((user, false));
    }
    let mut username =
        oidc::username(&identity.claims, &config.username_claim).ok_or(Refusal::Provider)?;
    let exact = oidc::exact_username(&identity.claims, &config.username_claim)
        .is_some_and(|exact| exact == username);
    let mut existing = users
        .get_user_by_username(&username)
        .await
        .map_err(server_error("Failed to load a user"))?;
    if existing.is_some() && !exact {
        let suffix = crate::auth::sha256_hex(
            format!("{}\n{}", identity.issuer, identity.subject).as_bytes(),
        );
        username = format!("{username}-{}", &suffix[..6]);
        existing = users
            .get_user_by_username(&username)
            .await
            .map_err(server_error("Failed to load a user"))?;
    }
    if let Some(existing) = existing {
        if !config.link_existing_users || !exact {
            return Err(Refusal::UsernameTaken);
        }
        return match users
            .link_identity(existing.id, &identity.issuer, &identity.subject)
            .await
        {
            Ok(()) => {
                tracing::info!(
                    target: "audit",
                    event = "user.identity_linked",
                    actor_id = %existing.id,
                    user_id = %existing.id,
                    username = %existing.username,
                    issuer = %identity.issuer,
                    "Linked a single sign-on identity to an existing account"
                );
                Ok((existing, false))
            }
            Err(RepositoryError::IdentityTaken) => Err(Refusal::UsernameTaken),
            Err(error) => Err(server_error("Failed to link an identity")(error)),
        };
    }
    if !config.allow_new_users {
        return Err(Refusal::NotAllowed);
    }
    let (groups, oidc_groups) = new_user_groups(config, identity);
    ensure_groups(state, &groups, known_groups).await?;
    let user = User::new(username, password::unusable_hash())
        .with_groups(&groups)
        .with_profile(profile.clone());
    match users
        .create_user_with_identity(&user, &oidc_groups, &identity.issuer, &identity.subject)
        .await
    {
        Ok(()) => {}
        Err(RepositoryError::UsernameTaken | RepositoryError::IdentityTaken) => {
            return match users
                .get_user_by_identity(&identity.issuer, &identity.subject)
                .await
                .map_err(server_error("Failed to find a linked account"))?
            {
                Some(user) => Ok((user, false)),
                None => Err(Refusal::UsernameTaken),
            };
        }
        Err(error) => return Err(server_error("Failed to create a user")(error)),
    }

    grant_workspace_access(state, &user, "oidc").await;
    Ok((user, true))
}
async fn grant_workspace_access(state: &AppState, user: &User, reason: &'static str) {
    let workspace_subject = SubjectId::user(user.id);
    match state
        .dependencies
        .access_repository
        .set_relation(&workspace_subject, "folder", WORKSPACE_FOLDER, "viewer")
        .await
    {
        Ok(()) => tracing::info!(
            target: "audit",
            event = "access.relation_set",
            actor_id = "oidc",
            subject_id = %workspace_subject,
            object_type = "folder",
            object_id = WORKSPACE_FOLDER,
            relation = "viewer",
            reason = "user_created",
            "Granted workspace access"
        ),
        Err(error) => tracing::warn!(
            target: "audit",
            event = "access.relation_set_failed",
            actor_id = "oidc",
            subject_id = %workspace_subject,
            object_type = "folder",
            object_id = WORKSPACE_FOLDER,
            relation = "viewer",
            error = &error as &dyn std::error::Error,
            "Failed to grant the new user workspace access"
        ),
    }
    tracing::info!(
        target: "audit",
        event = "user.created",
        actor_id = "oidc",
        user_id = %user.id,
        username = %user.username,
        groups = ?user.groups,
        reason,
        "Created user from single sign-on"
    );
}
async fn first_administrator(
    state: &AppState,
    config: &OidcConfig,
    identity: &VerifiedIdentity,
    profile: &UserProfile,
) -> Result<Option<User>, Refusal> {
    crate::services::seed::seed_groups(state.dependencies.user_repository.as_ref())
        .await
        .map_err(server_error("Failed to seed groups during setup"))?;
    crate::services::seed::grant_admin_access(state.dependencies.access_repository.as_ref())
        .await
        .map_err(server_error(
            "Failed to grant the administrator group during setup",
        ))?;
    let username =
        oidc::username(&identity.claims, &config.username_claim).ok_or(Refusal::Provider)?;
    let mut user = User::new(username, password::unusable_hash())
        .with_groups([ADMIN_GROUP, MEMBER_GROUP])
        .with_profile(profile.clone());
    match state
        .dependencies
        .onboarding_repository
        .create_initial_admin_with_identity(&user, &identity.issuer, &identity.subject)
        .await
    {
        Ok(true) => {
            if config.group_sync {
                let claim_groups = oidc::groups(&identity.claims, &config.groups_claim);
                let resolved = config.resolve_claim_groups(&claim_groups);
                if !resolved.is_empty() {
                    let known_groups = state
                        .dependencies
                        .user_repository
                        .list_groups()
                        .await
                        .map_err(server_error("Failed to list groups"))?;
                    ensure_groups(state, &resolved, &known_groups).await?;
                    if let Some(synced) = state
                        .dependencies
                        .user_repository
                        .sync_oidc_groups(user.id, &resolved, None)
                        .await
                        .map_err(server_error("Failed to sync initial administrator groups"))?
                    {
                        user.groups = synced.groups;
                    }
                }
            }
            grant_workspace_access(state, &user, "setup").await;
            Ok(Some(user))
        }
        Ok(false) => Ok(None),
        Err(error) => Err(server_error("Failed to create the workspace administrator")(error)),
    }
}
async fn sync_groups(
    state: &AppState,
    config: &OidcConfig,
    identity: &VerifiedIdentity,
    known_groups: &[GroupSummary],
    user: &mut User,
) -> Result<(), Refusal> {
    let claim_groups = oidc::groups(&identity.claims, &config.groups_claim);
    let resolved_claims = config.resolve_claim_groups(&claim_groups);
    let fallback = if resolved_claims.is_empty() && config.default_group != MEMBER_GROUP {
        let manual_groups = state
            .dependencies
            .user_repository
            .list_manual_user_groups(user.id)
            .await
            .map_err(server_error("Failed to load user groups"))?;
        if manual_groups.iter().any(|group| group != MEMBER_GROUP) {
            None
        } else {
            Some(config.default_group.as_str())
        }
    } else {
        None
    };
    if !resolved_claims.is_empty() {
        ensure_groups(state, &resolved_claims, known_groups).await?;
    } else if let Some(fallback_group) = fallback {
        ensure_groups(state, &[fallback_group.to_string()], known_groups).await?;
    }
    match state
        .dependencies
        .user_repository
        .sync_oidc_groups(user.id, &resolved_claims, fallback)
        .await
    {
        Ok(Some(synced)) => {
            user.username = synced.username;
            user.groups = synced.groups;
            if synced.changed {
                tracing::info!(
                    target: "audit",
                    event = "user.updated",
                    actor_id = "oidc",
                    user_id = %user.id,
                    username = %user.username,
                    groups = ?user.groups,
                    previous_groups = ?synced.previous_groups,
                    groups_changed = true,
                    reason = "oidc_group_sync",
                    "Synced groups from single sign-on"
                );
                end_live_sessions(state, user.id, None);
            }
            Ok(())
        }
        Ok(None) => Ok(()),
        Err(RepositoryError::LastAdministrator) => {
            let wanted_groups = if !resolved_claims.is_empty() {
                resolved_claims
            } else if let Some(fallback_group) = fallback {
                vec![fallback_group.to_string()]
            } else {
                Vec::new()
            };
            tracing::warn!(
                target: "audit",
                event = "user.group_sync_skipped",
                actor_id = "oidc",
                user_id = %user.id,
                username = %user.username,
                groups = ?user.groups,
                wanted_groups = ?wanted_groups,
                reason = "last_administrator",
                "Kept the groups: the workspace needs an administrator"
            );
            Ok(())
        }
        Err(error) => Err(server_error("Failed to sync groups")(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_hash_routes_are_returned_to() {
        assert_eq!(return_route(Some("#/page/abc?x=1")), "#/page/abc?x=1");
        assert_eq!(return_route(None), "#/");
        for refused in [
            "https://evil.example.com",
            "//evil.example.com",
            "/api/users",
            "#page",
            "#/\r\nSet-Cookie: x=y",
        ] {
            assert_eq!(return_route(Some(refused)), "#/", "{refused:?}");
        }
        assert_eq!(return_route(Some(&format!("#/{}", "a".repeat(3000)))), "#/");
    }
    #[test]
    fn a_pending_sign_in_reads_back_from_its_cookie() {
        let pending = PendingSignIn {
            state: "s".into(),
            nonce: "n".into(),
            verifier: "v".into(),
            return_route: "#/page/1".into(),
            created: chrono::Utc::now().timestamp(),
            android_challenge: None,
        };
        let cookie = pending.cookie();
        let cookie = cookie.to_str().unwrap();
        assert!(cookie.contains("HttpOnly; SameSite=Lax; Path=/api/auth/oidc; Max-Age=600"));
        let value = cookie.split(';').next().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            COOKIE,
            HeaderValue::from_str(&format!("session=x; {value}")).unwrap(),
        );
        let read = PendingSignIn::from_headers(&headers).unwrap();
        assert_eq!(read.state, "s");
        assert_eq!(read.return_route, "#/page/1");
        assert!(read.is_fresh());
        let stale = PendingSignIn {
            created: read.created - PENDING_LIFETIME_SECONDS - 1,
            ..read
        };
        assert!(!stale.is_fresh());
    }
}
