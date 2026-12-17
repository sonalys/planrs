use super::apk_inject::{
    ApkInjectError, ApkInjectionPlan, plan_apk_origin_injection, validate_android_origin,
};
use super::router::AppState;
use axum::{
    Json,
    body::Body,
    extract::State,
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{
            CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE, ETAG, HOST, ORIGIN,
            REFERER, VARY, X_CONTENT_TYPE_OPTIONS,
        },
    },
    response::{IntoResponse, Response},
};
use bytes::Bytes;
use futures_util::stream;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, SeekFrom},
};
use tokio_util::io::ReaderStream;
use url::Url;

const METADATA_FILENAME: &str = "metadata.json";
const APK_FILENAME: &str = "planrs.apk";
const APK_MEDIA_TYPE: &str = "application/vnd.android.package-archive";
const MAX_METADATA_BYTES: u64 = 16 * 1024;
const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const APK_VARY_HEADERS: &str =
    "Origin, Referer, Forwarded, X-Forwarded-Proto, X-Forwarded-Host, Host";

#[derive(Debug, Clone, Deserialize)]
struct StoredAndroidMetadata {
    version_code: u32,
    version_name: String,
    sha256: String,
    size: u64,
    #[serde(default)]
    min_sdk: Option<u32>,
    #[serde(default)]
    published_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct AndroidReleaseResponse {
    version_code: u32,
    version_name: String,
    sha256: String,
    size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    min_sdk: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    published_at: Option<String>,
    download_url: String,
}

fn is_valid_sha256_hex(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_safe_version_name(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+' | b'_'))
}

async fn load_release(android_dir: &Path) -> Option<(StoredAndroidMetadata, PathBuf)> {
    let metadata_path = android_dir.join(METADATA_FILENAME);
    let apk_path = android_dir.join(APK_FILENAME);

    let meta_stat = tokio::fs::metadata(&metadata_path).await.ok()?;
    if !meta_stat.is_file() || meta_stat.len() > MAX_METADATA_BYTES {
        return None;
    }
    let raw = tokio::fs::read(&metadata_path).await.ok()?;
    let mut parsed: StoredAndroidMetadata = serde_json::from_slice(&raw).ok()?;
    parsed.version_name = parsed.version_name.trim().to_owned();
    parsed.sha256 = parsed.sha256.trim().to_ascii_lowercase();
    if parsed.version_code == 0
        || !is_safe_version_name(&parsed.version_name)
        || !is_valid_sha256_hex(&parsed.sha256)
        || parsed.size == 0
    {
        return None;
    }

    let apk_stat = tokio::fs::metadata(&apk_path).await.ok()?;
    if !apk_stat.is_file() || apk_stat.len() != parsed.size {
        return None;
    }
    Some((parsed, apk_path))
}

fn origin_injection_allowed(headers: &HeaderMap) -> bool {
    headers
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok())
        .is_none_or(|site| site == "same-origin" || site == "none")
}

fn origin_from_url_header(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("null") {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    let host = parsed.host()?;
    let candidate = match parsed.port() {
        Some(port) => format!("https://{host}:{port}"),
        None => format!("https://{host}"),
    };
    validate_android_origin(&candidate).ok()
}

fn first_header_token<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn origin_from_forwarded_header(headers: &HeaderMap) -> Option<String> {
    let first_entry = first_header_token(headers, "forwarded")?;
    let mut proto: Option<&str> = None;
    let mut host: Option<&str> = None;
    for part in first_entry.split(';') {
        let Some((key, value)) = part.trim().split_once('=') else {
            continue;
        };
        let cleaned = value.trim().trim_matches('"').trim();
        if key.trim().eq_ignore_ascii_case("proto") {
            proto = Some(cleaned);
        } else if key.trim().eq_ignore_ascii_case("host") {
            host = Some(cleaned);
        }
    }
    if !proto.is_some_and(|p| p.eq_ignore_ascii_case("https")) {
        return None;
    }
    let raw_host = host.filter(|h| !h.is_empty())?;
    validate_android_origin(&format!("https://{raw_host}")).ok()
}

fn origin_from_forwarded_proto_and_host(headers: &HeaderMap) -> Option<String> {
    let proto = first_header_token(headers, "x-forwarded-proto")?;
    if !proto.eq_ignore_ascii_case("https") {
        return None;
    }
    let raw_host = first_header_token(headers, "x-forwarded-host").or_else(|| {
        headers
            .get(HOST)
            .and_then(|value| value.to_str().ok())
            .map(str::trim)
            .filter(|value| !value.is_empty())
    })?;
    validate_android_origin(&format!("https://{raw_host}")).ok()
}

pub(super) fn request_https_origin(headers: &HeaderMap) -> Option<String> {
    if !origin_injection_allowed(headers) {
        return None;
    }
    if let Some(origin) = headers
        .get(ORIGIN)
        .and_then(|value| value.to_str().ok())
        .and_then(origin_from_url_header)
    {
        return Some(origin);
    }
    if let Some(origin) = headers
        .get(REFERER)
        .and_then(|value| value.to_str().ok())
        .and_then(origin_from_url_header)
    {
        return Some(origin);
    }
    if let Some(origin) = origin_from_forwarded_header(headers) {
        return Some(origin);
    }
    origin_from_forwarded_proto_and_host(headers)
}

async fn hash_injected_apk(path: &Path, plan: &ApkInjectionPlan) -> Result<String, ApkInjectError> {
    let mut file = File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];

    hash_file_range(
        &mut file,
        0,
        plan.signing_block_offset,
        &mut buf,
        &mut hasher,
    )
    .await?;
    hasher.update(&plan.new_signing_block);
    hash_file_range(
        &mut file,
        plan.old_cd_offset,
        plan.eocd_offset - plan.old_cd_offset,
        &mut buf,
        &mut hasher,
    )
    .await?;
    hasher.update(&plan.patched_eocd);

    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    Ok(hex)
}

async fn hash_file_range(
    file: &mut File,
    offset: u64,
    mut remaining: u64,
    buf: &mut [u8],
    hasher: &mut Sha256,
) -> Result<(), ApkInjectError> {
    file.seek(SeekFrom::Start(offset)).await?;
    while remaining > 0 {
        let cap = usize::try_from(remaining.min(u64::try_from(buf.len()).unwrap_or(65_536)))
            .unwrap_or(buf.len());
        let read = file.read(&mut buf[..cap]).await?;
        if read == 0 {
            return Err(ApkInjectError::NotSignedApk);
        }
        hasher.update(&buf[..read]);
        remaining -= u64::try_from(read).unwrap_or(0);
    }
    Ok(())
}

enum StreamStage {
    Prefix {
        file: File,
        remaining: u64,
        plan: ApkInjectionPlan,
    },
    SigningBlock {
        file: File,
        plan: ApkInjectionPlan,
    },
    CentralDirectory {
        file: File,
        remaining: u64,
        patched_eocd: Option<Vec<u8>>,
    },
    Eocd {
        patched_eocd: Vec<u8>,
    },
    Done,
}

fn stream_injected_apk(file: File, plan: ApkInjectionPlan) -> Body {
    let initial = StreamStage::Prefix {
        file,
        remaining: plan.signing_block_offset,
        plan,
    };
    let s = stream::unfold(initial, |state| async move {
        match state {
            StreamStage::Prefix {
                mut file,
                remaining,
                plan,
            } => {
                if remaining == 0 {
                    return Some((
                        Ok::<Bytes, std::io::Error>(Bytes::new()),
                        StreamStage::SigningBlock { file, plan },
                    ));
                }
                let to_read = usize::try_from(
                    remaining.min(u64::try_from(STREAM_CHUNK_BYTES).unwrap_or(65_536)),
                )
                .unwrap_or(STREAM_CHUNK_BYTES);
                let mut buf = vec![0u8; to_read];
                match file.read(&mut buf).await {
                    Ok(0) => Some((
                        Err(std::io::Error::new(
                            std::io::ErrorKind::UnexpectedEof,
                            "unexpected EOF reading APK prefix",
                        )),
                        StreamStage::Done,
                    )),
                    Ok(n) => {
                        buf.truncate(n);
                        let left = remaining.saturating_sub(u64::try_from(n).unwrap_or(0));
                        let next = if left == 0 {
                            StreamStage::SigningBlock { file, plan }
                        } else {
                            StreamStage::Prefix {
                                file,
                                remaining: left,
                                plan,
                            }
                        };
                        Some((Ok(Bytes::from(buf)), next))
                    }
                    Err(err) => Some((Err(err), StreamStage::Done)),
                }
            }
            StreamStage::SigningBlock { mut file, plan } => {
                let bytes = Bytes::from(plan.new_signing_block);
                if let Err(err) = file.seek(SeekFrom::Start(plan.old_cd_offset)).await {
                    return Some((Err(err), StreamStage::Done));
                }
                let cd_len = plan.eocd_offset.saturating_sub(plan.old_cd_offset);
                Some((
                    Ok(bytes),
                    StreamStage::CentralDirectory {
                        file,
                        remaining: cd_len,
                        patched_eocd: Some(plan.patched_eocd),
                    },
                ))
            }
            StreamStage::CentralDirectory {
                mut file,
                remaining,
                patched_eocd,
            } => {
                if remaining == 0 {
                    return patched_eocd
                        .map(|eocd| (Ok(Bytes::new()), StreamStage::Eocd { patched_eocd: eocd }));
                }
                let to_read = usize::try_from(
                    remaining.min(u64::try_from(STREAM_CHUNK_BYTES).unwrap_or(65_536)),
                )
                .unwrap_or(STREAM_CHUNK_BYTES);
                let mut buf = vec![0u8; to_read];
                match file.read(&mut buf).await {
                    Ok(0) => Some((
                        Err(std::io::Error::new(
                            std::io::ErrorKind::UnexpectedEof,
                            "unexpected EOF reading APK central directory",
                        )),
                        StreamStage::Done,
                    )),
                    Ok(n) => {
                        buf.truncate(n);
                        let left = remaining.saturating_sub(u64::try_from(n).unwrap_or(0));
                        let next = if left == 0 {
                            match patched_eocd {
                                Some(eocd) => StreamStage::Eocd { patched_eocd: eocd },
                                None => StreamStage::Done,
                            }
                        } else {
                            StreamStage::CentralDirectory {
                                file,
                                remaining: left,
                                patched_eocd,
                            }
                        };
                        Some((Ok(Bytes::from(buf)), next))
                    }
                    Err(err) => Some((Err(err), StreamStage::Done)),
                }
            }
            StreamStage::Eocd { patched_eocd } => {
                Some((Ok(Bytes::from(patched_eocd)), StreamStage::Done))
            }
            StreamStage::Done => None,
        }
    });
    Body::from_stream(s)
}

fn apk_response_headers(
    response: &mut Response,
    version_name: &str,
    size: u64,
    etag: Option<&str>,
) {
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(APK_MEDIA_TYPE));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(VARY, HeaderValue::from_static(APK_VARY_HEADERS));
    if let Ok(len) = HeaderValue::from_str(&size.to_string()) {
        headers.insert(CONTENT_LENGTH, len);
    }
    let disposition = format!("attachment; filename=\"planrs-{version_name}.apk\"");
    if let Ok(value) = HeaderValue::from_str(&disposition) {
        headers.insert(CONTENT_DISPOSITION, value);
    }
    if let Some(tag) = etag
        && let Ok(value) = HeaderValue::from_str(&format!("\"{tag}\""))
    {
        headers.insert(ETAG, value);
    }
}

#[tracing::instrument(name = "http.android_release", skip_all)]
pub(super) async fn android_release(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let Some((metadata, apk_path)) = load_release(&state.android_dir).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if let Some(origin) = request_https_origin(&headers)
        && let Ok(plan) = plan_apk_origin_injection(&apk_path, &origin).await
        && let Ok(sha256) = hash_injected_apk(&apk_path, &plan).await
    {
        let mut response = Json(AndroidReleaseResponse {
            version_code: metadata.version_code,
            version_name: metadata.version_name,
            sha256,
            size: plan.total_size,
            min_sdk: metadata.min_sdk,
            published_at: metadata.published_at,
            download_url: "/api/android/apk".to_owned(),
        })
        .into_response();
        response
            .headers_mut()
            .insert(VARY, HeaderValue::from_static(APK_VARY_HEADERS));
        return response;
    }

    let mut response = Json(AndroidReleaseResponse {
        version_code: metadata.version_code,
        version_name: metadata.version_name,
        sha256: metadata.sha256,
        size: metadata.size,
        min_sdk: metadata.min_sdk,
        published_at: metadata.published_at,
        download_url: "/api/android/apk".to_owned(),
    })
    .into_response();
    response
        .headers_mut()
        .insert(VARY, HeaderValue::from_static(APK_VARY_HEADERS));
    response
}

#[tracing::instrument(name = "http.android_apk", skip_all)]
pub(super) async fn android_apk(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let Some((metadata, apk_path)) = load_release(&state.android_dir).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if let Some(origin) = request_https_origin(&headers) {
        match plan_apk_origin_injection(&apk_path, &origin).await {
            Ok(plan) => match File::open(&apk_path).await {
                Ok(file) => {
                    let size = plan.total_size;
                    let mut response = Response::new(stream_injected_apk(file, plan));
                    apk_response_headers(&mut response, &metadata.version_name, size, None);
                    return response;
                }
                Err(_) => return StatusCode::NOT_FOUND.into_response(),
            },
            Err(ApkInjectError::NotSignedApk | ApkInjectError::InvalidOrigin) => {
                tracing::warn!("Skipping APK origin injection; serving uninjected APK");
            }
            Err(ApkInjectError::Io(error)) => {
                tracing::error!(error = %error, "Failed preparing APK origin injection");
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }

    let Ok(file) = File::open(&apk_path).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let body = Body::from_stream(ReaderStream::with_capacity(file, STREAM_CHUNK_BYTES));
    let mut response = Response::new(body);
    apk_response_headers(
        &mut response,
        &metadata.version_name,
        metadata.size,
        Some(&metadata.sha256),
    );
    response
}
