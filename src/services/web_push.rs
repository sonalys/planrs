use std::{
    error::Error as _,
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use planrs_net::is_public_address;
use reqwest::{
    Client, StatusCode,
    dns::{Addrs, Name, Resolve, Resolving},
    header::{AUTHORIZATION, CONTENT_ENCODING, CONTENT_TYPE},
    redirect::Policy,
};
use ring::{
    aead::{AES_128_GCM, Aad, LessSafeKey, Nonce, UnboundKey},
    agreement::{ECDH_P256, EphemeralPrivateKey, UnparsedPublicKey, agree_ephemeral},
    hkdf::{HKDF_SHA256, KeyType, Salt},
    rand::{SecureRandom as _, SystemRandom},
    signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair as _},
};
use sha2::{Digest as _, Sha256};
use url::{Host, Url};

pub const DEFAULT_VAPID_SUBJECT: &str = "mailto:notifications@planrs.app";
pub const MAX_ENDPOINT_BYTES: usize = 2048;
pub const MAX_PUSH_PLAINTEXT_BYTES: usize = 3500;
const RECORD_SIZE: u32 = 4096;
const SALT_LEN: usize = 16;
const AUTH_SECRET_LEN: usize = 16;
const UNCOMPRESSED_P256_LEN: usize = 65;
const VAPID_TTL_SECS: i64 = 12 * 3600;
const PUSH_TIMEOUT: Duration = Duration::from_secs(10);
const PUSH_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const USER_AGENT: &str = "planrs-web-push/1.0";

#[derive(Debug, thiserror::Error)]
pub enum PushError {
    #[error("Invalid push endpoint")]
    InvalidEndpoint,
    #[error("Invalid push subscription keys")]
    InvalidKeys,
    #[error("Invalid VAPID key configuration")]
    InvalidVapidKey,
    #[error("Push payload exceeds the maximum encrypted size")]
    PayloadTooLarge,
    #[error("Push cryptographic operation failed")]
    Crypto,
    #[error("Push endpoint resolved to a non-public address")]
    AddressRefused,
    #[error("Push delivery request failed: {0}")]
    Transport(String),
    #[error("Push service rejected delivery (HTTP {status}){}", if detail.is_empty() { String::new() } else { format!(": {detail}") })]
    Rejected { status: u16, detail: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VapidKeyMaterial {
    pub private_key_pkcs8: Vec<u8>,
    pub public_key: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PushRequest {
    pub endpoint: String,
    pub authorization: String,
    pub body: Vec<u8>,
    pub ttl_secs: u32,
    pub urgency: &'static str,
    pub topic: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PushDeliveryOutcome {
    Delivered,
    Gone,
    Failed,
}

#[async_trait]
pub trait WebPushTransport: Send + Sync {
    async fn send(&self, request: PushRequest) -> Result<PushDeliveryOutcome, PushError>;
}

struct ExactLen(usize);

impl KeyType for ExactLen {
    fn len(&self) -> usize {
        self.0
    }
}

pub fn generate_vapid_key() -> Result<VapidKeyMaterial, PushError> {
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
        .map_err(|_| PushError::Crypto)?;
    let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
        .map_err(|_| PushError::Crypto)?;
    let public_key = URL_SAFE_NO_PAD.encode(pair.public_key().as_ref());
    Ok(VapidKeyMaterial {
        private_key_pkcs8: pkcs8.as_ref().to_vec(),
        public_key,
    })
}

pub fn vapid_key_from_pkcs8(pkcs8: &[u8]) -> Result<VapidKeyMaterial, PushError> {
    let rng = SystemRandom::new();
    let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8, &rng)
        .map_err(|_| PushError::InvalidVapidKey)?;
    let public_key = URL_SAFE_NO_PAD.encode(pair.public_key().as_ref());
    Ok(VapidKeyMaterial {
        private_key_pkcs8: pkcs8.to_vec(),
        public_key,
    })
}

pub fn validate_vapid_subject(raw: &str) -> Result<String, PushError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.chars().any(char::is_control) {
        return Err(PushError::InvalidVapidKey);
    }
    if trimmed.starts_with("mailto:") || trimmed.starts_with("https://") {
        Ok(trimmed.to_owned())
    } else {
        Err(PushError::InvalidVapidKey)
    }
}

pub fn validate_push_endpoint(raw: &str) -> Result<Url, PushError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_ENDPOINT_BYTES {
        return Err(PushError::InvalidEndpoint);
    }
    let url = Url::parse(trimmed).map_err(|_| PushError::InvalidEndpoint)?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err(PushError::InvalidEndpoint);
    }
    let Some(host) = url.host() else {
        return Err(PushError::InvalidEndpoint);
    };
    match host {
        Host::Ipv4(ip) if !is_public_address(IpAddr::V4(ip)) => {
            return Err(PushError::InvalidEndpoint);
        }
        Host::Ipv6(ip) if !is_public_address(IpAddr::V6(ip)) => {
            return Err(PushError::InvalidEndpoint);
        }
        Host::Domain(domain)
            if domain.is_empty()
                || domain.eq_ignore_ascii_case("localhost")
                || domain.ends_with(".localhost") =>
        {
            return Err(PushError::InvalidEndpoint);
        }
        _ => {}
    }
    Ok(url)
}

pub fn decode_subscription_keys(
    p256dh: &str,
    auth: &str,
) -> Result<([u8; UNCOMPRESSED_P256_LEN], [u8; AUTH_SECRET_LEN]), PushError> {
    let raw_p256dh = decode_b64_flexible(p256dh)?;
    if raw_p256dh.len() != UNCOMPRESSED_P256_LEN || raw_p256dh[0] != 0x04 {
        return Err(PushError::InvalidKeys);
    }
    let raw_auth = decode_b64_flexible(auth)?;
    if raw_auth.len() != AUTH_SECRET_LEN {
        return Err(PushError::InvalidKeys);
    }
    let mut ua_public = [0u8; UNCOMPRESSED_P256_LEN];
    ua_public.copy_from_slice(&raw_p256dh);
    let mut auth_secret = [0u8; AUTH_SECRET_LEN];
    auth_secret.copy_from_slice(&raw_auth);
    Ok((ua_public, auth_secret))
}

fn decode_b64_flexible(raw: &str) -> Result<Vec<u8>, PushError> {
    let trimmed = raw.trim().trim_end_matches('=');
    if trimmed.is_empty() {
        return Err(PushError::InvalidKeys);
    }
    let url_safe = trimmed.replace('+', "-").replace('/', "_");
    URL_SAFE_NO_PAD
        .decode(url_safe)
        .map_err(|_| PushError::InvalidKeys)
}

fn endpoint_audience(url: &Url) -> Result<String, PushError> {
    let host = url.host_str().ok_or(PushError::InvalidEndpoint)?;
    match url.port() {
        Some(port) => Ok(format!("{}://{host}:{port}", url.scheme())),
        None => Ok(format!("{}://{host}", url.scheme())),
    }
}

pub fn build_vapid_authorization(
    vapid: &VapidKeyMaterial,
    subject: &str,
    endpoint: &Url,
    now_unix: i64,
) -> Result<String, PushError> {
    let rng = SystemRandom::new();
    let pair = EcdsaKeyPair::from_pkcs8(
        &ECDSA_P256_SHA256_FIXED_SIGNING,
        &vapid.private_key_pkcs8,
        &rng,
    )
    .map_err(|_| PushError::InvalidVapidKey)?;
    let aud = endpoint_audience(endpoint)?;
    let exp = now_unix + VAPID_TTL_SECS;

    let header = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims_json = serde_json::json!({
        "aud": aud,
        "exp": exp,
        "sub": subject,
    })
    .to_string();
    let claims = URL_SAFE_NO_PAD.encode(claims_json.as_bytes());
    let signing_input = format!("{header}.{claims}");
    let signature = pair
        .sign(&rng, signing_input.as_bytes())
        .map_err(|_| PushError::Crypto)?;
    let sig_b64 = URL_SAFE_NO_PAD.encode(signature.as_ref());
    let jwt = format!("{signing_input}.{sig_b64}");
    Ok(format!("vapid t={jwt}, k={}", vapid.public_key))
}

fn derive_cek_and_nonce(
    ecdh_secret: &[u8],
    ua_public: &[u8; UNCOMPRESSED_P256_LEN],
    as_public: &[u8; UNCOMPRESSED_P256_LEN],
    auth_secret: &[u8; AUTH_SECRET_LEN],
    salt: &[u8; SALT_LEN],
) -> Result<([u8; 16], [u8; 12]), PushError> {
    let mut key_info = Vec::with_capacity(14 + UNCOMPRESSED_P256_LEN * 2);
    key_info.extend_from_slice(b"WebPush: info\0");
    key_info.extend_from_slice(ua_public);
    key_info.extend_from_slice(as_public);

    let prk_key = Salt::new(HKDF_SHA256, auth_secret).extract(ecdh_secret);
    let mut ikm = [0u8; 32];
    prk_key
        .expand(&[&key_info], ExactLen(32))
        .map_err(|_| PushError::Crypto)?
        .fill(&mut ikm)
        .map_err(|_| PushError::Crypto)?;

    let prk = Salt::new(HKDF_SHA256, salt).extract(&ikm);
    let mut cek = [0u8; 16];
    prk.expand(&[b"Content-Encoding: aes128gcm\0"], ExactLen(16))
        .map_err(|_| PushError::Crypto)?
        .fill(&mut cek)
        .map_err(|_| PushError::Crypto)?;

    let mut nonce = [0u8; 12];
    prk.expand(&[b"Content-Encoding: nonce\0"], ExactLen(12))
        .map_err(|_| PushError::Crypto)?
        .fill(&mut nonce)
        .map_err(|_| PushError::Crypto)?;

    Ok((cek, nonce))
}

pub fn encrypt_aes128gcm(
    ua_public: &[u8; UNCOMPRESSED_P256_LEN],
    auth_secret: &[u8; AUTH_SECRET_LEN],
    plaintext: &[u8],
) -> Result<Vec<u8>, PushError> {
    if plaintext.len() > MAX_PUSH_PLAINTEXT_BYTES {
        return Err(PushError::PayloadTooLarge);
    }
    let rng = SystemRandom::new();
    let mut salt = [0u8; SALT_LEN];
    rng.fill(&mut salt).map_err(|_| PushError::Crypto)?;

    let as_private =
        EphemeralPrivateKey::generate(&ECDH_P256, &rng).map_err(|_| PushError::Crypto)?;
    let as_pub_bytes = as_private
        .compute_public_key()
        .map_err(|_| PushError::Crypto)?;
    if as_pub_bytes.as_ref().len() != UNCOMPRESSED_P256_LEN {
        return Err(PushError::Crypto);
    }
    let mut as_public = [0u8; UNCOMPRESSED_P256_LEN];
    as_public.copy_from_slice(as_pub_bytes.as_ref());

    let peer_public = UnparsedPublicKey::new(&ECDH_P256, ua_public);
    let (cek, nonce_bytes) = agree_ephemeral(as_private, &peer_public, |shared_secret| {
        derive_cek_and_nonce(shared_secret, ua_public, &as_public, auth_secret, &salt)
    })
    .map_err(|_| PushError::InvalidKeys)??;

    let mut record = Vec::with_capacity(plaintext.len() + 1 + 16);
    record.extend_from_slice(plaintext);
    record.push(0x02);

    let key = LessSafeKey::new(UnboundKey::new(&AES_128_GCM, &cek).map_err(|_| PushError::Crypto)?);
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce_bytes),
        Aad::empty(),
        &mut record,
    )
    .map_err(|_| PushError::Crypto)?;

    let mut body = Vec::with_capacity(SALT_LEN + 4 + 1 + UNCOMPRESSED_P256_LEN + record.len());
    body.extend_from_slice(&salt);
    body.extend_from_slice(&RECORD_SIZE.to_be_bytes());
    body.push(u8::try_from(UNCOMPRESSED_P256_LEN).map_err(|_| PushError::Crypto)?);
    body.extend_from_slice(&as_public);
    body.extend_from_slice(&record);
    Ok(body)
}

pub fn topic_from_tag(tag: &str) -> Option<String> {
    let trimmed = tag.trim();
    if trimmed.is_empty() {
        return None;
    }
    let digest = Sha256::digest(trimmed.as_bytes());
    Some(URL_SAFE_NO_PAD.encode(&digest[..24]))
}

pub struct PushTarget<'a> {
    pub endpoint: &'a str,
    pub p256dh: &'a str,
    pub auth: &'a str,
}

pub struct PushMessage<'a> {
    pub plaintext: &'a [u8],
    pub ttl_secs: u32,
    pub urgency: &'static str,
    pub tag: Option<&'a str>,
}

pub fn build_push_request(
    vapid: &VapidKeyMaterial,
    subject: &str,
    target: &PushTarget<'_>,
    message: &PushMessage<'_>,
) -> Result<PushRequest, PushError> {
    let url = validate_push_endpoint(target.endpoint)?;
    let (ua_public, auth_secret) = decode_subscription_keys(target.p256dh, target.auth)?;
    let body = encrypt_aes128gcm(&ua_public, &auth_secret, message.plaintext)?;
    let authorization = build_vapid_authorization(vapid, subject, &url, Utc::now().timestamp())?;
    Ok(PushRequest {
        endpoint: url.to_string(),
        authorization,
        body,
        ttl_secs: message.ttl_secs,
        urgency: message.urgency,
        topic: message.tag.and_then(topic_from_tag),
    })
}

#[derive(Debug, thiserror::Error)]
#[error("The push host resolved to a non-public address")]
struct AddressRefused;

fn public_only(
    addresses: impl IntoIterator<Item = SocketAddr>,
) -> Result<Vec<SocketAddr>, AddressRefused> {
    let addresses = addresses.into_iter().collect::<Vec<_>>();
    if addresses.is_empty()
        || addresses
            .iter()
            .any(|address| !is_public_address(address.ip()))
    {
        return Err(AddressRefused);
    }
    Ok(addresses)
}

#[derive(Default)]
struct GuardedPushResolver;

impl Resolve for GuardedPushResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addresses = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|_| AddressRefused)?;
            Ok(Box::new(public_only(addresses)?.into_iter()) as Addrs)
        })
    }
}

pub struct HttpPushTransport {
    client: Client,
}

impl HttpPushTransport {
    pub fn new() -> Result<Self, PushError> {
        let client = Client::builder()
            .dns_resolver(Arc::new(GuardedPushResolver))
            .no_proxy()
            .redirect(Policy::none())
            .referer(false)
            .https_only(true)
            .connect_timeout(PUSH_CONNECT_TIMEOUT)
            .timeout(PUSH_TIMEOUT)
            .user_agent(USER_AGENT)
            .build()
            .map_err(|error| PushError::Transport(error.to_string()))?;
        Ok(Self { client })
    }
}

#[async_trait]
impl WebPushTransport for HttpPushTransport {
    async fn send(&self, request: PushRequest) -> Result<PushDeliveryOutcome, PushError> {
        let mut builder = self
            .client
            .post(&request.endpoint)
            .header(AUTHORIZATION, request.authorization)
            .header(CONTENT_ENCODING, "aes128gcm")
            .header(CONTENT_TYPE, "application/octet-stream")
            .header("TTL", request.ttl_secs.to_string())
            .header("Urgency", request.urgency)
            .body(request.body);
        if let Some(topic) = request.topic {
            builder = builder.header("Topic", topic);
        }
        let response = builder.send().await.map_err(|error| {
            let mut source = error.source();
            while let Some(cause) = source {
                if cause.is::<AddressRefused>() {
                    return PushError::AddressRefused;
                }
                source = cause.source();
            }
            PushError::Transport(error.to_string())
        })?;
        let status = response.status();
        if status.is_success() {
            Ok(PushDeliveryOutcome::Delivered)
        } else if matches!(status, StatusCode::NOT_FOUND | StatusCode::GONE) {
            Ok(PushDeliveryOutcome::Gone)
        } else {
            let host = Url::parse(&request.endpoint)
                .ok()
                .and_then(|url| url.host_str().map(str::to_owned))
                .unwrap_or_default();
            let raw_body = response.text().await.unwrap_or_default();
            let trimmed = raw_body.trim();
            let detail: String = trimmed
                .char_indices()
                .take_while(|(idx, ch)| idx + ch.len_utf8() <= 512)
                .map(|(_, ch)| ch)
                .collect();
            tracing::warn!(
                status = status.as_u16(),
                host = %host,
                detail = %detail,
                "Push service rejected notification delivery"
            );
            Err(PushError::Rejected {
                status: status.as_u16(),
                detail,
            })
        }
    }
}

pub struct WebPushRuntime {
    pub enabled: bool,
    pub subject: String,
    pub env_vapid_key: Option<VapidKeyMaterial>,
    pub transport: Arc<dyn WebPushTransport>,
    cached_vapid: tokio::sync::OnceCell<VapidKeyMaterial>,
}

impl WebPushRuntime {
    pub fn from_env() -> Result<Self, PushError> {
        let enabled = std::env::var("PLANRS_WEB_PUSH").map_or(true, |value| {
            !matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "0" | "false" | "no" | "off"
            )
        });
        let subject = match std::env::var("PLANRS_VAPID_SUBJECT") {
            Ok(raw) if !raw.trim().is_empty() => validate_vapid_subject(&raw)?,
            _ => DEFAULT_VAPID_SUBJECT.to_owned(),
        };
        let env_vapid_key = match std::env::var("PLANRS_VAPID_PRIVATE_KEY_PKCS8") {
            Ok(raw) if !raw.trim().is_empty() => {
                let bytes = decode_b64_flexible(&raw).map_err(|_| PushError::InvalidVapidKey)?;
                Some(vapid_key_from_pkcs8(&bytes)?)
            }
            _ => None,
        };
        let transport: Arc<dyn WebPushTransport> = Arc::new(HttpPushTransport::new()?);
        Ok(Self {
            enabled,
            subject,
            env_vapid_key,
            transport,
            cached_vapid: tokio::sync::OnceCell::new(),
        })
    }

    pub fn with_transport(transport: Arc<dyn WebPushTransport>, enabled: bool) -> Self {
        Self {
            enabled,
            subject: DEFAULT_VAPID_SUBJECT.to_owned(),
            env_vapid_key: None,
            transport,
            cached_vapid: tokio::sync::OnceCell::new(),
        }
    }

    pub fn cached_vapid(&self) -> &tokio::sync::OnceCell<VapidKeyMaterial> {
        &self.cached_vapid
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{ECDSA_P256_SHA256_FIXED, UnparsedPublicKey as VerifyPublicKey};

    #[test]
    fn aes128gcm_round_trips_and_matches_rfc8188_header_layout() {
        let rng = SystemRandom::new();
        let ua_private = EphemeralPrivateKey::generate(&ECDH_P256, &rng).unwrap();
        let ua_public_bytes = ua_private.compute_public_key().unwrap();
        let mut ua_public = [0u8; UNCOMPRESSED_P256_LEN];
        ua_public.copy_from_slice(ua_public_bytes.as_ref());

        let mut auth_secret = [0u8; AUTH_SECRET_LEN];
        rng.fill(&mut auth_secret).unwrap();

        let plaintext = br#"{"title":"Task due: Water plants","body":"Water plants is due."}"#;
        let encrypted = encrypt_aes128gcm(&ua_public, &auth_secret, plaintext).unwrap();

        assert_eq!(encrypted.len(), 86 + plaintext.len() + 1 + 16);
        let mut salt = [0u8; SALT_LEN];
        salt.copy_from_slice(&encrypted[..16]);
        assert_eq!(
            u32::from_be_bytes(encrypted[16..20].try_into().unwrap()),
            RECORD_SIZE
        );
        assert_eq!(encrypted[20], 65);
        let mut as_public = [0u8; UNCOMPRESSED_P256_LEN];
        as_public.copy_from_slice(&encrypted[21..86]);
        assert_eq!(as_public[0], 0x04);

        let as_peer = UnparsedPublicKey::new(&ECDH_P256, &as_public);
        let (cek, nonce_bytes) = agree_ephemeral(ua_private, &as_peer, |shared_secret| {
            derive_cek_and_nonce(shared_secret, &ua_public, &as_public, &auth_secret, &salt)
        })
        .unwrap()
        .unwrap();

        let mut ciphertext = encrypted[86..].to_vec();
        let key = LessSafeKey::new(UnboundKey::new(&AES_128_GCM, &cek).unwrap());
        let opened = key
            .open_in_place(
                Nonce::assume_unique_for_key(nonce_bytes),
                Aad::empty(),
                &mut ciphertext,
            )
            .unwrap();
        assert_eq!(opened.last().copied(), Some(0x02));
        assert_eq!(&opened[..opened.len() - 1], plaintext);
    }

    #[test]
    fn vapid_jwt_signature_verifies_against_public_key() {
        let vapid = generate_vapid_key().unwrap();
        let endpoint =
            Url::parse("https://fcm.googleapis.com/fcm/send/example-token-12345").unwrap();
        let header =
            build_vapid_authorization(&vapid, DEFAULT_VAPID_SUBJECT, &endpoint, 1_700_000_000)
                .unwrap();
        let rest = header.strip_prefix("vapid t=").unwrap();
        let (jwt, key_part) = rest.split_once(", k=").unwrap();
        assert_eq!(key_part, vapid.public_key);

        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);
        let claims: serde_json::Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
        assert_eq!(claims["aud"], "https://fcm.googleapis.com");
        assert_eq!(claims["sub"], DEFAULT_VAPID_SUBJECT);
        assert_eq!(claims["exp"], 1_700_000_000 + VAPID_TTL_SECS);

        let sig = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
        assert_eq!(sig.len(), 64);
        let pub_bytes = URL_SAFE_NO_PAD.decode(&vapid.public_key).unwrap();
        assert_eq!(pub_bytes.len(), 65);
        let signing_input = format!("{}.{}", parts[0], parts[1]);
        VerifyPublicKey::new(&ECDSA_P256_SHA256_FIXED, &pub_bytes)
            .verify(signing_input.as_bytes(), &sig)
            .unwrap();

        let mozilla_endpoint =
            Url::parse("https://updates.push.services.mozilla.com/wpush/v2/firefox-sub").unwrap();
        let mozilla_header = build_vapid_authorization(
            &vapid,
            DEFAULT_VAPID_SUBJECT,
            &mozilla_endpoint,
            1_700_000_000,
        )
        .unwrap();
        let mozilla_jwt = mozilla_header
            .strip_prefix("vapid t=")
            .unwrap()
            .split_once(", k=")
            .unwrap()
            .0;
        let mozilla_claims: serde_json::Value = serde_json::from_slice(
            &URL_SAFE_NO_PAD
                .decode(mozilla_jwt.split('.').nth(1).unwrap())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            mozilla_claims["aud"],
            "https://updates.push.services.mozilla.com"
        );
    }

    #[test]
    fn rejects_non_https_and_private_push_endpoints() {
        assert!(validate_push_endpoint("https://fcm.googleapis.com/fcm/send/abc").is_ok());
        assert!(validate_push_endpoint("https://web.push.apple.com/abc").is_ok());
        assert!(
            validate_push_endpoint("https://updates.push.services.mozilla.com/wpush/v2/abc")
                .is_ok()
        );
        for bad in [
            "http://fcm.googleapis.com/fcm/send/abc",
            "https://localhost/push",
            "https://127.0.0.1/push",
            "https://169.254.169.254/latest/meta-data",
            "https://10.0.0.1/push",
            "https://user:pass@fcm.googleapis.com/push",
            "",
        ] {
            assert!(validate_push_endpoint(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn topic_is_valid_rfc8030_length_and_deterministic() {
        let topic = topic_from_tag("recurring:doc-1:Task due: Water plants:count:1@123").unwrap();
        assert_eq!(topic.len(), 32);
        assert!(
            topic
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
        );
        assert_eq!(
            topic_from_tag("recurring:doc-1:Task due: Water plants:count:1@123").as_deref(),
            Some(topic.as_str())
        );
        assert_eq!(topic_from_tag("   "), None);
    }
}
