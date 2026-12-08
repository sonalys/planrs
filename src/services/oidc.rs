//! Single sign-on through an `OpenID Connect` provider (DR-0038, `FR-OIDC` in
//! `src/controller/oidc.spec.md`).
//!
//! This module holds the operator's configuration, the protocol client, and
//! the rules that turn the provider's claims into a username, a role, and a
//! profile. The HTTP endpoints and the account changes are in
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

/// A group-to-role translation from `PLANRS_OIDC_ROLE_MAP`. `role` is `None`
/// for an entry such as `Everyone=`, which gives the group no role.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoleMapping {
    pub group: String,
    pub role: Option<String>,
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
    pub default_role: String,
    pub role_map: Vec<RoleMapping>,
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
            .field("default_role", &self.default_role)
            .field("role_map", &self.role_map)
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

        let default_role = value("PLANRS_OIDC_DEFAULT_ROLE").unwrap_or_else(|| "member".into());
        if !valid_role_name(&default_role) {
            return Err(ConfigError::new(
                "PLANRS_OIDC_DEFAULT_ROLE",
                format!("{default_role:?} is not a valid role name"),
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
            default_role,
            role_map: parse_role_map(value("PLANRS_OIDC_ROLE_MAP").as_deref().unwrap_or(""))?,
            disable_password_login,
        }))
    }

    /// The roles the groups translate to, best first (`FR-OIDC-031`,
    /// `FR-OIDC-032`): mapped groups in role-map order, then unmapped groups
    /// whose lowercased names are valid role names in claim order, without
    /// repeats. The map matches a group by its exact name; an unmapped group
    /// matches its role ignoring case, so `Engineering` is `engineering`.
    pub fn candidate_roles(&self, groups: &[String]) -> Vec<Candidate> {
        let mut candidates = Vec::<Candidate>::new();
        let mut add = |role: &str, mapped: bool| {
            if !candidates.iter().any(|known| known.role == role) {
                candidates.push(Candidate {
                    role: role.to_string(),
                    mapped,
                });
            }
        };
        for mapping in &self.role_map {
            if let Some(role) = &mapping.role
                && groups.contains(&mapping.group)
            {
                add(role, true);
            }
        }
        for group in groups {
            let mapped = self.role_map.iter().any(|mapping| mapping.group == *group);
            let role = group.to_ascii_lowercase();
            if !mapped && valid_role_name(&role) {
                add(&role, false);
            }
        }
        candidates
    }
}

/// A role a group translates to, and whether the role map said so.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
    pub role: String,
    pub mapped: bool,
}

/// The role to give (`FR-OIDC-032`): the first candidate that administers
/// the workspace, else the first candidate. A group only reaches an
/// administering role through the role map: a provider group that happens to
/// be named like one is passed over (`FR-OIDC-031`).
pub fn choose_role(candidates: &[Candidate], administers: impl Fn(&str) -> bool) -> Option<&str> {
    let allowed = || {
        candidates
            .iter()
            .filter(|candidate| candidate.mapped || !administers(&candidate.role))
    };
    allowed()
        .find(|candidate| administers(&candidate.role))
        .or_else(|| allowed().next())
        .map(|candidate| candidate.role.as_str())
}

/// The longest role name, so roles from provider groups stay readable.
pub const MAX_ROLE_NAME_CHARS: usize = 64;

/// Whether `name` can be a workspace role: what a `role:` access subject
/// accepts, minus `public`, which `Role::parse` reads as the public principal.
pub fn valid_role_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_ROLE_NAME_CHARS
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

/// `Group=role` entries separated by commas, semicolons, or newlines. The
/// role follows the last `=`, so a group name may contain `=`; an empty role
/// gives the group none.
fn parse_role_map(raw: &str) -> Result<Vec<RoleMapping>, ConfigError> {
    const VARIABLE: &str = "PLANRS_OIDC_ROLE_MAP";
    let mut mappings = Vec::new();
    for entry in raw
        .split([',', ';', '\n'])
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
    {
        let Some((group, role)) = entry.rsplit_once('=') else {
            return Err(ConfigError::new(
                VARIABLE,
                format!("entry {entry:?} must look like Group=role"),
            ));
        };
        let (group, role) = (group.trim(), role.trim());
        if group.is_empty() {
            return Err(ConfigError::new(
                VARIABLE,
                format!("entry {entry:?} names no group"),
            ));
        }
        if !role.is_empty() && !valid_role_name(role) {
            return Err(ConfigError::new(
                VARIABLE,
                format!(
                    "{role:?} in {entry:?} is not a valid role name (lowercase letters, digits, - and _)"
                ),
            ));
        }
        mappings.push(RoleMapping {
            group: group.to_string(),
            role: (!role.is_empty()).then(|| role.to_string()),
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
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashMap;

    fn config(variables: &[(&str, &str)]) -> Result<Option<OidcConfig>, ConfigError> {
        let variables: HashMap<String, String> = variables
            .iter()
            .map(|(name, value)| ((*name).to_string(), (*value).to_string()))
            .collect();
        OidcConfig::from_lookup(|name| variables.get(name).cloned())
    }

    const REQUIRED: [(&str, &str); 3] = [
        ("PLANRS_OIDC_ISSUER", "https://id.example.com"),
        ("PLANRS_OIDC_CLIENT_ID", "planrs"),
        (
            "PLANRS_OIDC_REDIRECT_URL",
            "https://planrs.example.com/api/auth/oidc/callback",
        ),
    ];

    fn with(extra: &[(&'static str, &'static str)]) -> Result<Option<OidcConfig>, ConfigError> {
        let mut variables = REQUIRED.to_vec();
        variables.extend_from_slice(extra);
        config(&variables)
    }

    fn claims(value: Value) -> Map<String, Value> {
        match value {
            Value::Object(claims) => claims,
            other => panic!("not a claims object: {other}"),
        }
    }

    // FR-OIDC-001
    #[test]
    fn single_sign_on_is_off_without_an_issuer() {
        assert_eq!(config(&[]).unwrap().map(|_| ()), None);
        assert_eq!(
            config(&[("PLANRS_OIDC_ISSUER", "  "), ("PLANRS_OIDC_CLIENT_ID", "x")])
                .unwrap()
                .map(|_| ()),
            None
        );
    }

    // FR-OIDC-002, FR-OIDC-004, FR-OIDC-010, FR-OIDC-021, FR-OIDC-030, FR-OIDC-033
    #[test]
    fn defaults_fill_every_optional_variable() {
        let config = with(&[]).unwrap().unwrap();
        assert_eq!(config.issuer, "https://id.example.com");
        assert_eq!(config.client_secret, None);
        assert_eq!(config.scopes, ["profile", "email"]);
        assert_eq!(config.name, "SSO");
        assert_eq!(config.username_claim, "preferred_username");
        assert_eq!(config.groups_claim, "groups");
        assert!(!config.allow_new_users);
        assert!(!config.link_existing_users);
        assert!(!config.auto_redirect);
        assert!(!config.group_sync);
        assert_eq!(config.default_role, "member");
        assert!(config.role_map.is_empty());
        assert!(!config.disable_password_login);
        assert!(
            with(&[("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "true")])
                .unwrap()
                .unwrap()
                .disable_password_login
        );
    }

    // FR-OIDC-002, FR-OIDC-060
    #[test]
    fn password_login_cannot_be_disabled_without_a_provider() {
        assert_eq!(
            config(&[("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "true")])
                .unwrap_err()
                .variable,
            "PLANRS_OIDC_DISABLE_PASSWORD_LOGIN"
        );
        assert_eq!(
            config(&[("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "false")])
                .unwrap()
                .map(|_| ()),
            None
        );
    }

    // FR-OIDC-002, FR-OIDC-010
    #[test]
    fn every_variable_is_read() {
        let config = with(&[
            ("PLANRS_OIDC_CLIENT_SECRET", " s3cret "),
            ("PLANRS_OIDC_SCOPES", "openid profile, email groups groups"),
            ("PLANRS_OIDC_NAME", "Pocket ID"),
            ("PLANRS_OIDC_USERNAME_CLAIM", "email"),
            ("PLANRS_OIDC_GROUPS_CLAIM", "realm_access.roles"),
            ("PLANRS_OIDC_ALLOW_NEW_USERS", "yes"),
            ("PLANRS_OIDC_LINK_EXISTING_USERS", "1"),
            ("PLANRS_OIDC_AUTO_REDIRECT", "ON"),
            ("PLANRS_OIDC_GROUP_SYNC", "true"),
            ("PLANRS_OIDC_DEFAULT_ROLE", "guest"),
            (
                "PLANRS_OIDC_ROLE_MAP",
                "Admin=admin, Staff = member; Everyone=\nteam=eng=engineering",
            ),
        ])
        .unwrap()
        .unwrap();
        assert_eq!(config.client_secret.as_deref(), Some("s3cret"));
        assert_eq!(config.scopes, ["profile", "email", "groups"]);
        assert_eq!(config.name, "Pocket ID");
        assert_eq!(config.username_claim, "email");
        assert_eq!(config.groups_claim, "realm_access.roles");
        assert!(config.allow_new_users);
        assert!(config.link_existing_users);
        assert!(config.auto_redirect);
        assert!(config.group_sync);
        assert_eq!(config.default_role, "guest");
        let mapping = |group: &str, role: Option<&str>| RoleMapping {
            group: group.to_string(),
            role: role.map(str::to_string),
        };
        assert_eq!(
            config.role_map,
            [
                mapping("Admin", Some("admin")),
                mapping("Staff", Some("member")),
                mapping("Everyone", None),
                // The role follows the last `=`.
                mapping("team=eng", Some("engineering")),
            ]
        );
    }

    // NFR-OIDC-002
    #[test]
    fn the_client_secret_never_reaches_a_log() {
        let config = with(&[("PLANRS_OIDC_CLIENT_SECRET", "s3cret")])
            .unwrap()
            .unwrap();
        let printed = format!("{config:?}");
        assert!(!printed.contains("s3cret"));
        assert!(printed.contains("<redacted>"));
    }

    // FR-OIDC-002
    #[test]
    fn unusable_values_stop_startup_naming_the_variable() {
        let refused = |extra: &[(&'static str, &'static str)]| with(extra).unwrap_err().variable;
        assert_eq!(
            config(&[("PLANRS_OIDC_ISSUER", "https://id.example.com")])
                .unwrap_err()
                .variable,
            "PLANRS_OIDC_CLIENT_ID"
        );
        assert_eq!(
            config(&[
                ("PLANRS_OIDC_ISSUER", "https://id.example.com"),
                ("PLANRS_OIDC_CLIENT_ID", "planrs"),
            ])
            .unwrap_err()
            .variable,
            "PLANRS_OIDC_REDIRECT_URL"
        );
        assert_eq!(
            refused(&[("PLANRS_OIDC_ISSUER", "id.example.com")]),
            "PLANRS_OIDC_ISSUER"
        );
        assert_eq!(
            refused(&[("PLANRS_OIDC_ISSUER", "ftp://id.example.com")]),
            "PLANRS_OIDC_ISSUER"
        );
        assert_eq!(
            refused(&[("PLANRS_OIDC_REDIRECT_URL", "/api/auth/oidc/callback")]),
            "PLANRS_OIDC_REDIRECT_URL"
        );
        assert_eq!(
            refused(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "maybe")]),
            "PLANRS_OIDC_ALLOW_NEW_USERS"
        );
        assert_eq!(
            refused(&[("PLANRS_OIDC_AUTO_REDIRECT", "2")]),
            "PLANRS_OIDC_AUTO_REDIRECT"
        );
        assert_eq!(
            refused(&[("PLANRS_OIDC_DEFAULT_ROLE", "Member")]),
            "PLANRS_OIDC_DEFAULT_ROLE"
        );
        assert_eq!(
            refused(&[("PLANRS_OIDC_DEFAULT_ROLE", "public")]),
            "PLANRS_OIDC_DEFAULT_ROLE"
        );
        assert_eq!(
            refused(&[("PLANRS_OIDC_ROLE_MAP", "Admin")]),
            "PLANRS_OIDC_ROLE_MAP"
        );
        assert_eq!(
            refused(&[("PLANRS_OIDC_ROLE_MAP", "=admin")]),
            "PLANRS_OIDC_ROLE_MAP"
        );
        assert_eq!(
            refused(&[("PLANRS_OIDC_ROLE_MAP", "Admin=Admin")]),
            "PLANRS_OIDC_ROLE_MAP"
        );
        assert_eq!(
            refused(&[("PLANRS_OIDC_ROLE_MAP", "Everyone=public")]),
            "PLANRS_OIDC_ROLE_MAP"
        );
    }

    // FR-OIDC-031
    #[test]
    fn groups_translate_through_the_map_or_keep_a_valid_name() {
        let config = with(&[("PLANRS_OIDC_ROLE_MAP", "Admin=admin,Everyone=,staff=member")])
            .unwrap()
            .unwrap();
        let roles = |names: &[&str]| {
            let groups: Vec<String> = names.iter().map(|name| (*name).to_string()).collect();
            config
                .candidate_roles(&groups)
                .into_iter()
                .map(|candidate| (candidate.role, candidate.mapped))
                .collect::<Vec<_>>()
        };
        assert_eq!(roles(&["Admin"]), [("admin".to_string(), true)]);
        // A mapped group with no role, and names that are not role names in
        // any case.
        let long = "a".repeat(MAX_ROLE_NAME_CHARS + 1);
        assert!(
            roles(&[
                "Everyone", "Ops Team", "/eng", "public", "Public", "Ärzte", "", &long
            ])
            .is_empty()
        );
        // The map wins over the group's own name.
        assert_eq!(roles(&["staff"]), [("member".to_string(), true)]);
        assert_eq!(
            roles(&["engineering", "design-team"]),
            [
                ("engineering".to_string(), false),
                ("design-team".to_string(), false)
            ]
        );
    }

    // FR-OIDC-031
    #[test]
    fn an_unmapped_group_matches_its_role_ignoring_case() {
        let config = with(&[("PLANRS_OIDC_ROLE_MAP", "Staff=member")])
            .unwrap()
            .unwrap();
        let groups: Vec<String> = [
            "Engineering",
            "engineering",
            "Design-Team",
            "STAFF",
            "Staff",
        ]
        .iter()
        .map(|name| (*name).to_string())
        .collect();
        // The map matches `Staff` exactly; `STAFF` is not that group, so it
        // matches the role `staff` by name like any other unmapped group.
        assert_eq!(
            config.candidate_roles(&groups),
            [
                candidate("member", true),
                candidate("engineering", false),
                candidate("design-team", false),
                candidate("staff", false),
            ]
        );
    }

    fn candidate(role: &str, mapped: bool) -> Candidate {
        Candidate {
            role: role.to_string(),
            mapped,
        }
    }

    // FR-OIDC-032
    #[test]
    fn mapped_roles_come_first_and_administrators_win() {
        let config = with(&[("PLANRS_OIDC_ROLE_MAP", "Staff=member,Admin=admin")])
            .unwrap()
            .unwrap();
        let groups: Vec<String> = ["design", "Admin", "Staff", "design"]
            .iter()
            .map(|name| (*name).to_string())
            .collect();
        let candidates = config.candidate_roles(&groups);
        assert_eq!(
            candidates,
            [
                candidate("member", true),
                candidate("admin", true),
                candidate("design", false)
            ]
        );
        assert_eq!(
            choose_role(&candidates, |role| role == "admin"),
            Some("admin")
        );
        assert_eq!(choose_role(&candidates, |_| false), Some("member"));
        assert_eq!(choose_role(&[], |_| true), None);
    }

    // FR-OIDC-031, FR-OIDC-032
    #[test]
    fn an_unmapped_group_never_reaches_an_administering_role() {
        let config = with(&[]).unwrap().unwrap();
        let groups: Vec<String> = ["admin", "steward", "engineering"]
            .iter()
            .map(|name| (*name).to_string())
            .collect();
        let candidates = config.candidate_roles(&groups);
        let administers = |role: &str| role == "admin" || role == "steward";
        assert_eq!(choose_role(&candidates, administers), Some("engineering"));
        assert_eq!(choose_role(&[candidate("admin", false)], administers), None);
        // Ignoring case does not open a way around the map.
        let groups: Vec<String> = ["Admin", "STEWARD"]
            .iter()
            .map(|name| (*name).to_string())
            .collect();
        assert_eq!(
            choose_role(&config.candidate_roles(&groups), administers),
            None
        );
    }

    // FR-OIDC-030
    #[test]
    fn groups_come_from_a_list_a_string_or_a_nested_claim() {
        let claims = claims(json!({
            "groups": ["a", 7, "b"],
            "role": "solo",
            "realm_access": { "roles": ["x", "y"] },
            "https://example.com/groups": ["namespaced"],
        }));
        assert_eq!(groups(&claims, "groups"), ["a", "b"]);
        assert_eq!(groups(&claims, "role"), ["solo"]);
        assert_eq!(groups(&claims, "realm_access.roles"), ["x", "y"]);
        assert_eq!(
            groups(&claims, "https://example.com/groups"),
            ["namespaced"]
        );
        assert!(groups(&claims, "missing").is_empty());
    }

    // FR-OIDC-021
    #[test]
    fn usernames_fall_back_and_fit_the_username_rule() {
        let full = claims(json!({
            "sub": "1234",
            "email": "ada.lovelace@example.com",
            "preferred_username": "ada",
        }));
        assert_eq!(
            username(&full, "preferred_username").as_deref(),
            Some("ada")
        );
        assert_eq!(
            username(&full, "email").as_deref(),
            Some("ada_lovelace_example_com")
        );
        let no_username =
            claims(json!({ "sub": "1234", "email": "ada@example.com", "preferred_username": " " }));
        assert_eq!(
            username(&no_username, "preferred_username").as_deref(),
            Some("ada_example_com")
        );
        let only_sub = claims(json!({ "sub": "a1b2/c3" }));
        assert_eq!(
            username(&only_sub, "preferred_username").as_deref(),
            Some("a1b2_c3")
        );
        assert_eq!(username(&claims(json!({})), "preferred_username"), None);
        // A name that would mostly become `_` gives way to the next claim.
        let script = claims(
            json!({ "sub": "s-1", "email": "lei@example.com", "preferred_username": "李雷" }),
        );
        assert_eq!(
            username(&script, "preferred_username").as_deref(),
            Some("lei_example_com")
        );
        let only_script = claims(json!({ "sub": "李雷" }));
        assert_eq!(
            username(&only_script, "preferred_username").as_deref(),
            Some("__")
        );
        assert_eq!(
            username(
                &claims(json!({ "preferred_username": "Zoë K" })),
                "preferred_username"
            )
            .as_deref(),
            Some("Zo__K")
        );
    }

    // FR-OIDC-023
    #[test]
    fn only_an_unchanged_username_claim_is_exact() {
        let claims = claims(json!({
            "sub": "1",
            "email": "ada@example.com",
            "preferred_username": "ada.l",
            "nickname": "ada_l",
        }));
        assert_eq!(exact_username(&claims, "preferred_username"), None);
        assert_eq!(
            exact_username(&claims, "nickname").as_deref(),
            Some("ada_l")
        );
        // The fallbacks never count.
        assert_eq!(exact_username(&claims, "missing"), None);
    }

    // FR-OIDC-050, FR-OIDC-051
    #[test]
    fn names_are_bounded_and_pictures_must_be_web_urls() {
        let long = "x".repeat(MAX_NAME_CHARS + 20);
        let profile = profile(&claims(json!({
            "given_name": "  Ada\u{0007} ",
            "family_name": long,
            "picture": "https://id.example.com/api/users/1/profile-picture.png",
        })));
        assert_eq!(profile.first_name.as_deref(), Some("Ada"));
        assert_eq!(
            profile.last_name.map(|name| name.chars().count()),
            Some(MAX_NAME_CHARS)
        );
        assert_eq!(
            profile.avatar_url.as_deref(),
            Some("https://id.example.com/api/users/1/profile-picture.png")
        );

        for picture in [
            json!("javascript:alert(1)"),
            json!("data:image/png;base64,AAAA"),
            json!("/relative.png"),
            json!(format!(
                "https://example.com/{}",
                "a".repeat(MAX_PICTURE_URL_BYTES)
            )),
            json!(42),
        ] {
            let profile = super::profile(&claims(json!({ "picture": picture })));
            assert_eq!(profile.avatar_url, None, "{picture}");
        }
        assert_eq!(
            super::profile(&claims(json!({ "given_name": "   " }))),
            UserProfile::default()
        );
    }

    #[test]
    fn a_verified_payload_reads_back_as_claims() {
        let payload = URL_SAFE_NO_PAD.encode(br#"{"sub":"1","groups":["a"]}"#);
        let claims = jwt_payload(&format!("header.{payload}.signature")).unwrap();
        assert_eq!(claims.get("sub"), Some(&json!("1")));
        assert_eq!(jwt_payload("not-a-token"), None);
    }
}
