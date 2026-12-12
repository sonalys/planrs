//! Single sign-on through an `OpenID Connect` provider (DR-0038, DR-0094,
//! `FR-OIDC` in `src/controller/oidc.spec.md`).
//!
//! This module holds the operator's configuration, the protocol client, and
//! the rules that turn the provider's claims into a username, workspace
//! groups, and a profile. The HTTP endpoints and the account changes are in
//! `controller::oidc`.

use std::{
    fmt,
    time::{Duration, Instant},
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use openidconnect::{
    AccessToken, AccessTokenHash, AuthType, AuthorizationCode, ClientId, ClientSecret, CsrfToken,
    IssuerUrl, Nonce, OAuth2TokenResponse, PkceCodeChallenge, PkceCodeVerifier, RedirectUrl, Scope,
    SignatureVerificationError, TokenResponse,
    core::{
        CoreAuthenticationFlow, CoreClient, CoreClientAuthMethod, CoreIdToken, CoreIdTokenVerifier,
        CoreProviderMetadata,
    },
    reqwest,
    url::Url,
};
use serde_json::{Map, Value};
use tokio::sync::Mutex;

use crate::ports::repository::UserProfile;

/// How long one request to the provider may take (`NFR-OIDC-001`).
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(10);
/// How long discovered metadata and signing keys are reused.
const METADATA_LIFETIME: Duration = Duration::from_hours(1);
/// The longest first or last name stored (`FR-OIDC-051`).
pub const MAX_NAME_CHARS: usize = 100;
/// The longest picture URL stored (`FR-OIDC-051`).
pub const MAX_PICTURE_URL_BYTES: usize = 2048;

/// An unusable single sign-on variable. Startup stops on it (`FR-OIDC-002`).
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
#[error("{variable}: {problem}")]
pub struct ConfigError {
    pub variable: &'static str,
    pub problem: String,
}

impl ConfigError {
    fn new(variable: &'static str, problem: impl Into<String>) -> Self {
        Self {
            variable,
            problem: problem.into(),
        }
    }
}

/// A provider-group-to-workspace-group translation from `PLANRS_OIDC_GROUP_MAP`.
/// `workspace_group` is `None` for an entry such as `Everyone=`, which ignores
/// that provider group.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GroupMapping {
    pub provider_group: String,
    pub workspace_group: Option<String>,
}

/// The operator's single sign-on settings, read from `PLANRS_OIDC_*`.
#[derive(Clone)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "each flag is an independent operator switch with its own variable"
)]
pub struct OidcConfig {
    pub issuer: String,
    pub client_id: String,
    client_secret: Option<String>,
    pub redirect_url: String,
    /// Requested scopes besides `openid`, which is always requested.
    pub scopes: Vec<String>,
    /// What the sign-in screen calls the provider.
    pub name: String,
    pub username_claim: String,
    pub groups_claim: String,
    pub allow_new_users: bool,
    pub link_existing_users: bool,
    pub auto_redirect: bool,
    pub group_sync: bool,
    pub default_group: String,
    pub group_map: Vec<GroupMapping>,
    /// Only single sign-on signs anyone in (`FR-OIDC-060`).
    pub disable_password_login: bool,
}

/// The secret never reaches a log (`NFR-OIDC-002`).
impl fmt::Debug for OidcConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("OidcConfig")
            .field("issuer", &self.issuer)
            .field("client_id", &self.client_id)
            .field(
                "client_secret",
                &self.client_secret.as_ref().map(|_| "<redacted>"),
            )
            .field("redirect_url", &self.redirect_url)
            .field("scopes", &self.scopes)
            .field("name", &self.name)
            .field("username_claim", &self.username_claim)
            .field("groups_claim", &self.groups_claim)
            .field("allow_new_users", &self.allow_new_users)
            .field("link_existing_users", &self.link_existing_users)
            .field("auto_redirect", &self.auto_redirect)
            .field("group_sync", &self.group_sync)
            .field("default_group", &self.default_group)
            .field("group_map", &self.group_map)
            .field("disable_password_login", &self.disable_password_login)
            .finish()
    }
}

impl OidcConfig {
    /// The configuration in the process environment; `None` when
    /// `PLANRS_OIDC_ISSUER` is unset or blank (`FR-OIDC-001`).
    pub fn from_env() -> Result<Option<Self>, ConfigError> {
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    /// The configuration from any variable source, for tests.
    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Option<Self>, ConfigError> {
        let value = |name: &str| {
            get(name)
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        };
        let flag = |name: &'static str, default: bool| match value(name) {
            None => Ok(default),
            Some(raw) => parse_bool(&raw).ok_or_else(|| {
                ConfigError::new(name, format!("must be true or false, got {raw:?}"))
            }),
        };
        let disable_password_login = flag("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", false)?;
        let Some(issuer) = value("PLANRS_OIDC_ISSUER") else {
            if disable_password_login {
                return Err(ConfigError::new(
                    "PLANRS_OIDC_DISABLE_PASSWORD_LOGIN",
                    "needs PLANRS_OIDC_ISSUER, or nobody could sign in",
                ));
            }
            return Ok(None);
        };
        // The issuer is compared with the provider's own exactly, so it is
        // kept as written.
        http_url("PLANRS_OIDC_ISSUER", &issuer)?;
        // FR-OIDC-005: refuse the pre-DR-0094 role variables so an upgraded
        // deployment cannot start silently without its group map or default.
        for (removed, replacement) in [
            ("PLANRS_OIDC_ROLE_MAP", "PLANRS_OIDC_GROUP_MAP"),
            ("PLANRS_OIDC_DEFAULT_ROLE", "PLANRS_OIDC_DEFAULT_GROUP"),
        ] {
            if value(removed).is_some() {
                return Err(ConfigError::new(
                    removed,
                    format!("was renamed to {replacement}"),
                ));
            }
        }
        let client_id = value("PLANRS_OIDC_CLIENT_ID")
            .ok_or_else(|| ConfigError::new("PLANRS_OIDC_CLIENT_ID", "is required"))?;
        let redirect_url = value("PLANRS_OIDC_REDIRECT_URL")
            .ok_or_else(|| ConfigError::new("PLANRS_OIDC_REDIRECT_URL", "is required"))?;
        http_url("PLANRS_OIDC_REDIRECT_URL", &redirect_url)?;

        let mut scopes = Vec::<String>::new();
        for scope in value("PLANRS_OIDC_SCOPES")
            .as_deref()
            .unwrap_or("openid profile email")
            .split(|character: char| character.is_whitespace() || character == ',')
            .filter(|scope| !scope.is_empty() && *scope != "openid")
        {
            if !scopes.iter().any(|known| known == scope) {
                scopes.push(scope.to_string());
            }
        }

        let default_group = value("PLANRS_OIDC_DEFAULT_GROUP").unwrap_or_else(|| "member".into());
        if !valid_group_name(&default_group) {
            return Err(ConfigError::new(
                "PLANRS_OIDC_DEFAULT_GROUP",
                format!("{default_group:?} is not a valid group name"),
            ));
        }

        Ok(Some(Self {
            issuer,
            client_id,
            client_secret: value("PLANRS_OIDC_CLIENT_SECRET"),
            redirect_url,
            scopes,
            name: value("PLANRS_OIDC_NAME").unwrap_or_else(|| "SSO".into()),
            username_claim: value("PLANRS_OIDC_USERNAME_CLAIM")
                .unwrap_or_else(|| "preferred_username".into()),
            groups_claim: value("PLANRS_OIDC_GROUPS_CLAIM").unwrap_or_else(|| "groups".into()),
            allow_new_users: flag("PLANRS_OIDC_ALLOW_NEW_USERS", false)?,
            link_existing_users: flag("PLANRS_OIDC_LINK_EXISTING_USERS", false)?,
            auto_redirect: flag("PLANRS_OIDC_AUTO_REDIRECT", false)?,
            group_sync: flag("PLANRS_OIDC_GROUP_SYNC", false)?,
            default_group,
            group_map: parse_group_map(value("PLANRS_OIDC_GROUP_MAP").as_deref().unwrap_or(""))?,
            disable_password_login,
        }))
    }

    /// Workspace groups resolved directly from the provider's `claim_groups`
    /// without applying `default_group` fallback (`FR-OIDC-031`, `FR-OIDC-032`,
    /// `FR-OIDC-038`, DR-0094):
    /// - every exact match in `group_map` whose target is non-empty (an empty
    ///   target ignores that provider group);
    /// - every unmapped provider group whose ASCII-lowercased name passes
    ///   [`valid_group_name`] and is not `admin` (only `group_map` may grant
    ///   `admin`).
    ///
    /// Returns a sorted, deduplicated list (possibly empty).
    pub fn resolve_claim_groups(&self, claim_groups: &[String]) -> Vec<String> {
        let mut resolved = Vec::<String>::new();
        for mapping in &self.group_map {
            if let Some(workspace_group) = &mapping.workspace_group
                && claim_groups.contains(&mapping.provider_group)
            {
                resolved.push(workspace_group.clone());
            }
        }
        for provider_group in claim_groups {
            let mapped = self
                .group_map
                .iter()
                .any(|mapping| mapping.provider_group == *provider_group);
            if mapped {
                continue;
            }
            let workspace_group = provider_group.to_ascii_lowercase();
            if valid_group_name(&workspace_group) && workspace_group != crate::auth::ADMIN_GROUP {
                resolved.push(workspace_group);
            }
        }
        resolved.sort();
        resolved.dedup();
        resolved
    }

    /// All workspace groups resolved from the provider's `claim_groups`,
    /// falling back to `[self.default_group]` when no group resolves
    /// (`FR-OIDC-031`–`FR-OIDC-033`, DR-0094).
    pub fn resolve_groups(&self, claim_groups: &[String]) -> Vec<String> {
        let mut resolved = self.resolve_claim_groups(claim_groups);
        if resolved.is_empty() {
            resolved.push(self.default_group.clone());
        }
        resolved
    }
}

/// The longest group name, so groups from provider claims stay readable.
pub const MAX_GROUP_NAME_CHARS: usize = 64;

/// Whether `name` can be a workspace group: what a `group:` access subject
/// accepts, minus `public`, which stays reserved.
pub fn valid_group_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_GROUP_NAME_CHARS
        && name != "public"
        && name
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-' || ch == '_')
}

fn parse_bool(raw: &str) -> Option<bool> {
    match raw.to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" => Some(true),
        "false" | "0" | "no" | "off" => Some(false),
        _ => None,
    }
}

fn http_url(variable: &'static str, raw: &str) -> Result<Url, ConfigError> {
    let url = Url::parse(raw)
        .map_err(|error| ConfigError::new(variable, format!("{raw:?} is not a URL: {error}")))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(ConfigError::new(
            variable,
            format!("{raw:?} is not an absolute http or https URL"),
        ));
    }
    Ok(url)
}

/// `ProviderGroup=workspace_group` entries separated by commas, semicolons,
/// or newlines. The workspace group follows the last `=`, so a provider group
/// name may contain `=`; an empty right-hand side ignores that provider group.
fn parse_group_map(raw: &str) -> Result<Vec<GroupMapping>, ConfigError> {
    const VARIABLE: &str = "PLANRS_OIDC_GROUP_MAP";
    let mut mappings = Vec::new();
    for entry in raw
        .split([',', ';', '\n'])
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
    {
        let Some((provider_group, workspace_group)) = entry.rsplit_once('=') else {
            return Err(ConfigError::new(
                VARIABLE,
                format!("entry {entry:?} must look like ProviderGroup=group"),
            ));
        };
        let (provider_group, workspace_group) = (provider_group.trim(), workspace_group.trim());
        if provider_group.is_empty() {
            return Err(ConfigError::new(
                VARIABLE,
                format!("entry {entry:?} names no group"),
            ));
        }
        if !workspace_group.is_empty() && !valid_group_name(workspace_group) {
            return Err(ConfigError::new(
                VARIABLE,
                format!(
                    "{workspace_group:?} in {entry:?} is not a valid group name (lowercase letters, digits, - and _)"
                ),
            ));
        }
        mappings.push(GroupMapping {
            provider_group: provider_group.to_string(),
            workspace_group: (!workspace_group.is_empty()).then(|| workspace_group.to_string()),
        });
    }
    Ok(mappings)
}

/// A claim by its exact name, or else by a dotted path into nested objects,
/// so `realm_access.roles` reaches Keycloak's realm roles while an
/// Auth0-style `https://example.com/groups` claim is still found as is.
pub fn claim<'a>(claims: &'a Map<String, Value>, name: &str) -> Option<&'a Value> {
    claims.get(name).or_else(|| {
        let mut parts = name.split('.');
        let mut value = claims.get(parts.next()?)?;
        for part in parts {
            value = value.as_object()?.get(part)?;
        }
        Some(value)
    })
}

fn claim_text(claims: &Map<String, Value>, name: &str) -> Option<String> {
    claim(claims, name)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// The groups in the configured claim: a list of strings or one string.
pub fn groups(claims: &Map<String, Value>, name: &str) -> Vec<String> {
    match claim(claims, name) {
        Some(Value::Array(values)) => values
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        Some(Value::String(value)) => vec![value.clone()],
        _ => Vec::new(),
    }
}

/// The username for a new account (`FR-OIDC-021`): the configured claim,
/// else `email`, else `sub`, with every character the username rule does not
/// allow replaced by `_`. A claim that would lose more than half of its
/// characters that way, such as a name in another script, gives way to the
/// next one.
pub fn username(claims: &Map<String, Value>, name: &str) -> Option<String> {
    let mut fallback = None;
    for raw in [
        claim_text(claims, name),
        claim_text(claims, "email"),
        claim_text(claims, "sub"),
    ]
    .into_iter()
    .flatten()
    {
        let mut replaced = 0_usize;
        let clean: String = raw
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                    ch
                } else {
                    replaced += 1;
                    '_'
                }
            })
            .collect();
        if replaced * 2 <= clean.chars().count() {
            return Some(clean);
        }
        fallback.get_or_insert(clean);
    }
    fallback
}

/// The configured username claim, when it already is a valid username as
/// is. Only such a name may take over an existing account of that name
/// (`FR-OIDC-023`): a name changed to fit, or one from the `email` or `sub`
/// fallbacks, never does.
pub fn exact_username(claims: &Map<String, Value>, name: &str) -> Option<String> {
    claim_text(claims, name).filter(|raw| {
        raw.chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    })
}

/// The person's name and picture as the provider states them
/// (`FR-OIDC-050`, `FR-OIDC-051`).
pub fn profile(claims: &Map<String, Value>) -> UserProfile {
    UserProfile {
        first_name: claim_text(claims, "given_name").and_then(|name| bounded_name(&name)),
        last_name: claim_text(claims, "family_name").and_then(|name| bounded_name(&name)),
        avatar_url: claim_text(claims, "picture").and_then(|url| picture_url(&url)),
    }
}

fn bounded_name(name: &str) -> Option<String> {
    let name = name
        .chars()
        .filter(|ch| !ch.is_control())
        .take(MAX_NAME_CHARS)
        .collect::<String>();
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_string())
}

fn picture_url(raw: &str) -> Option<String> {
    if raw.len() > MAX_PICTURE_URL_BYTES {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    (matches!(url.scheme(), "http" | "https") && url.host_str().is_some()).then(|| url.to_string())
}

/// Why talking to the provider failed. Messages never carry a code, token,
/// or secret (`NFR-OIDC-002`).
#[derive(Debug, thiserror::Error)]
pub enum OidcError {
    #[error("The identity provider's configuration could not be read")]
    Discovery(#[source] BoxError),
    #[error("The single sign-on settings do not fit the provider")]
    Configuration(#[source] BoxError),
    #[error("The identity provider refused the authorization code")]
    Token(#[source] BoxError),
    #[error("The identity provider returned no ID token")]
    MissingIdToken,
    #[error("The ID token did not verify")]
    IdToken(#[source] BoxError),
    #[error("The identity provider's userinfo request failed")]
    UserInfo(#[source] BoxError),
}

type BoxError = Box<dyn std::error::Error + Send + Sync + 'static>;

/// What starts one sign-in: where to send the browser, and the secrets the
/// callback needs back from the pending-sign-in cookie.
pub struct AuthorizationStart {
    pub url: String,
    pub state: String,
    pub nonce: String,
    pub pkce_verifier: String,
}

/// A verified identity and every claim the provider made about it.
#[derive(Debug)]
pub struct VerifiedIdentity {
    pub issuer: String,
    pub subject: String,
    pub claims: Map<String, Value>,
}

struct CachedMetadata {
    metadata: CoreProviderMetadata,
    fetched: Instant,
}

/// The configured provider and its HTTP client.
pub struct OidcProvider {
    config: OidcConfig,
    http: reqwest::Client,
    metadata: Mutex<Option<CachedMetadata>>,
}

impl OidcProvider {
    pub fn new(config: OidcConfig) -> Result<Self, OidcError> {
        // Following redirects would let the provider point the server
        // anywhere (`NFR-OIDC-001`).
        let http = reqwest::ClientBuilder::new()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(PROVIDER_TIMEOUT)
            .build()
            .map_err(|error| OidcError::Configuration(error.into()))?;
        Ok(Self {
            config,
            http,
            metadata: Mutex::new(None),
        })
    }

    pub fn config(&self) -> &OidcConfig {
        &self.config
    }

    /// The provider's metadata and keys, discovered on first use and again
    /// after [`METADATA_LIFETIME`] or when `refresh` asks for it. A failed
    /// discovery is not kept, so the next sign-in tries again
    /// (`FR-OIDC-003`).
    async fn metadata(&self, refresh: bool) -> Result<CoreProviderMetadata, OidcError> {
        let mut cached = self.metadata.lock().await;
        if !refresh
            && let Some(cached) = cached.as_ref()
            && cached.fetched.elapsed() < METADATA_LIFETIME
        {
            return Ok(cached.metadata.clone());
        }
        let issuer = IssuerUrl::new(self.config.issuer.clone())
            .map_err(|error| OidcError::Configuration(error.into()))?;
        let metadata = CoreProviderMetadata::discover_async(issuer, &self.http)
            .await
            .map_err(|error| OidcError::Discovery(error.into()))?;
        *cached = Some(CachedMetadata {
            metadata: metadata.clone(),
            fetched: Instant::now(),
        });
        Ok(metadata)
    }

    fn redirect_url(&self) -> Result<RedirectUrl, OidcError> {
        RedirectUrl::new(self.config.redirect_url.clone())
            .map_err(|error| OidcError::Configuration(error.into()))
    }

    fn client_secret(&self) -> Option<ClientSecret> {
        self.config.client_secret.clone().map(ClientSecret::new)
    }

    /// Starts a sign-in: PKCE, a new `state` and `nonce`, and the configured
    /// scopes (`FR-OIDC-010`).
    pub async fn start(&self) -> Result<AuthorizationStart, OidcError> {
        let metadata = self.metadata(false).await?;
        let client = CoreClient::from_provider_metadata(
            metadata,
            ClientId::new(self.config.client_id.clone()),
            self.client_secret(),
        )
        .set_redirect_uri(self.redirect_url()?);
        let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
        let mut request = client
            .authorize_url(
                CoreAuthenticationFlow::AuthorizationCode,
                CsrfToken::new_random,
                Nonce::new_random,
            )
            .set_pkce_challenge(challenge);
        for scope in &self.config.scopes {
            request = request.add_scope(Scope::new(scope.clone()));
        }
        let (url, state, nonce) = request.url();
        Ok(AuthorizationStart {
            url: url.to_string(),
            state: state.secret().clone(),
            nonce: nonce.secret().clone(),
            pkce_verifier: verifier.secret().clone(),
        })
    }

    /// Redeems the authorization code and verifies the ID token it brings
    /// (`FR-OIDC-013`), then adds the userinfo claims it lacks
    /// (`FR-OIDC-014`).
    pub async fn complete(
        &self,
        code: String,
        pkce_verifier: String,
        nonce: &str,
    ) -> Result<VerifiedIdentity, OidcError> {
        let metadata = self.metadata(false).await?;
        let mut client = CoreClient::from_provider_metadata(
            metadata.clone(),
            ClientId::new(self.config.client_id.clone()),
            self.client_secret(),
        )
        .set_redirect_uri(self.redirect_url()?);
        if self.config.client_secret.is_some() && posts_client_secret(&metadata) {
            client = client.set_auth_type(AuthType::RequestBody);
        }
        let token = client
            .exchange_code(AuthorizationCode::new(code))
            .map_err(|error| OidcError::Configuration(error.into()))?
            .set_pkce_verifier(PkceCodeVerifier::new(pkce_verifier))
            .request_async(&self.http)
            .await
            .map_err(|error| OidcError::Token(error.into()))?;
        let id_token = token.id_token().ok_or(OidcError::MissingIdToken)?;
        let nonce = Nonce::new(nonce.to_string());

        let verified = match verify_id_token(
            id_token,
            &client.id_token_verifier(),
            &nonce,
            token.access_token(),
        ) {
            // The provider may have rotated its signing key since discovery.
            Err(VerifyError::UnknownKey) => {
                let metadata = self.metadata(true).await?;
                let client = CoreClient::from_provider_metadata(
                    metadata,
                    ClientId::new(self.config.client_id.clone()),
                    self.client_secret(),
                );
                verify_id_token(
                    id_token,
                    &client.id_token_verifier(),
                    &nonce,
                    token.access_token(),
                )
            }
            result => result,
        };
        let (issuer, subject) = verified.map_err(|error| OidcError::IdToken(error.into()))?;

        // The token verified, so its payload is the provider's word.
        let mut claims = jwt_payload(&id_token.to_string())
            .ok_or_else(|| OidcError::IdToken("unreadable ID token payload".into()))?;
        if let Some(endpoint) = metadata.userinfo_endpoint() {
            let userinfo = self
                .userinfo(endpoint.url().clone(), token.access_token(), &subject)
                .await?;
            for (name, value) in userinfo {
                claims.entry(name).or_insert(value);
            }
        }
        Ok(VerifiedIdentity {
            issuer,
            subject,
            claims,
        })
    }

    /// The userinfo claims for the token's holder, refused when they are
    /// about someone else.
    async fn userinfo(
        &self,
        endpoint: Url,
        access_token: &AccessToken,
        subject: &str,
    ) -> Result<Map<String, Value>, OidcError> {
        let response = self
            .http
            .get(endpoint)
            .bearer_auth(access_token.secret())
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(|error| OidcError::UserInfo(error.into()))?;
        let status = response.status();
        if !status.is_success() {
            return Err(OidcError::UserInfo(
                format!("the provider answered {status}").into(),
            ));
        }
        let body = response
            .bytes()
            .await
            .map_err(|error| OidcError::UserInfo(error.into()))?;
        let claims: Map<String, Value> =
            serde_json::from_slice(&body).map_err(|error| OidcError::UserInfo(error.into()))?;
        if claims.get("sub").and_then(Value::as_str) != Some(subject) {
            return Err(OidcError::UserInfo(
                "the userinfo response is for another subject".into(),
            ));
        }
        Ok(claims)
    }
}

/// Whether the provider only takes the client secret in the request body.
fn posts_client_secret(metadata: &CoreProviderMetadata) -> bool {
    metadata
        .token_endpoint_auth_methods_supported()
        .is_some_and(|methods| {
            methods.contains(&CoreClientAuthMethod::ClientSecretPost)
                && !methods.contains(&CoreClientAuthMethod::ClientSecretBasic)
        })
}

#[derive(Debug, thiserror::Error)]
enum VerifyError {
    #[error("The ID token is signed with a key the provider does not publish")]
    UnknownKey,
    #[error("The access token does not match the ID token's at_hash")]
    AccessTokenMismatch,
    #[error(transparent)]
    Claims(#[from] openidconnect::ClaimsVerificationError),
    #[error(transparent)]
    Signature(#[from] SignatureVerificationError),
    #[error("{0}")]
    Signing(String),
}

/// Verifies signature, issuer, audience, expiry, and nonce, and that the
/// access token is the one the ID token was issued with.
fn verify_id_token(
    id_token: &CoreIdToken,
    verifier: &CoreIdTokenVerifier<'_>,
    nonce: &Nonce,
    access_token: &AccessToken,
) -> Result<(String, String), VerifyError> {
    let claims = match id_token.claims(verifier, nonce) {
        Ok(claims) => claims,
        Err(openidconnect::ClaimsVerificationError::SignatureVerification(
            SignatureVerificationError::NoMatchingKey,
        )) => return Err(VerifyError::UnknownKey),
        Err(error) => return Err(error.into()),
    };
    if let Some(expected) = claims.access_token_hash() {
        let actual = AccessTokenHash::from_token(
            access_token,
            id_token.signing_alg()?,
            id_token.signing_key(verifier)?,
        )
        .map_err(|error| VerifyError::Signing(error.to_string()))?;
        if actual != *expected {
            return Err(VerifyError::AccessTokenMismatch);
        }
    }
    Ok((claims.issuer().to_string(), claims.subject().to_string()))
}

/// The claims of a compact JWT, without checking anything: only for a token
/// that already verified.
fn jwt_payload(token: &str) -> Option<Map<String, Value>> {
    let payload = token.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    serde_json::from_slice(&bytes).ok()
}

#[cfg(test)]
mod tests;
