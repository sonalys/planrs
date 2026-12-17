use super::apk_inject::{
    PLANRS_APK_BLOCK_ID, extract_origin_from_apk_bytes, validate_android_origin,
};
use super::router::{AppState, Dependencies, app_with_state};
use crate::adapters::memory::{
    InMemoryAccessRepository, InMemoryDocumentBatchWriter, InMemoryDocumentRepository,
    InMemoryInvitationRepository, InMemoryOnboardingRepository, InMemorySessionRepository,
    InMemoryUserRepository,
};
use axum::{
    body::{Body, to_bytes},
    http::{
        Request, StatusCode,
        header::{CONTENT_DISPOSITION, CONTENT_TYPE, ETAG},
    },
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{path::PathBuf, sync::Arc};
use tower::ServiceExt;

fn test_app(android_dir: PathBuf) -> axum::Router {
    let documents = Arc::new(InMemoryDocumentRepository::default());
    let access = Arc::new(InMemoryAccessRepository::default());
    let dependencies = Dependencies {
        user_repository: Arc::new(InMemoryUserRepository::default()),
        document_repository: documents.clone(),
        session_repository: Arc::new(InMemorySessionRepository::default()),
        access_repository: access.clone(),
        onboarding_repository: Arc::new(InMemoryOnboardingRepository::default()),
        invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
        document_batch_writer: Arc::new(InMemoryDocumentBatchWriter::new(documents, access)),
        oidc: None,
        blob_store: super::tests::test_blob_store(),
        link_previews: None,
        repositories: None,
        plugins: None,
        themes: None,
        pool_demand: None,
    };
    app_with_state(Arc::new(AppState::with_android_dir(
        dependencies,
        android_dir,
    )))
}

fn synthetic_signed_apk() -> Vec<u8> {
    let mut apk = Vec::new();
    let entries = b"PK\x03\x04dummy-zip-entry-payload-aligned-test";
    apk.extend_from_slice(entries);

    let fake_v2_id: u32 = 0x7109_871A;
    let fake_v2_val = b"fake-v2-signature-block";
    let pair_len = u64::try_from(4 + fake_v2_val.len()).unwrap();
    let block_size = u64::try_from(8 + 4 + fake_v2_val.len() + 24).unwrap();
    apk.extend_from_slice(&block_size.to_le_bytes());
    apk.extend_from_slice(&pair_len.to_le_bytes());
    apk.extend_from_slice(&fake_v2_id.to_le_bytes());
    apk.extend_from_slice(fake_v2_val);
    apk.extend_from_slice(&block_size.to_le_bytes());
    apk.extend_from_slice(b"APK Sig Block 42");

    let cd_offset = u32::try_from(apk.len()).unwrap();
    let central_dir = b"PK\x01\x02dummy-central-directory";
    apk.extend_from_slice(central_dir);
    let cd_size = u32::try_from(central_dir.len()).unwrap();

    let mut eocd = [0u8; 22];
    eocd[0..4].copy_from_slice(&0x0605_4B50u32.to_le_bytes());
    eocd[12..16].copy_from_slice(&cd_size.to_le_bytes());
    eocd[16..20].copy_from_slice(&cd_offset.to_le_bytes());
    apk.extend_from_slice(&eocd);
    apk
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "planrs-android-test-{name}-{}",
        uuid::Uuid::now_v7()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn validate_android_origin_requires_https_without_path_or_query() {
    assert_eq!(
        validate_android_origin("https://notes.example.com/").unwrap(),
        "https://notes.example.com"
    );
    assert_eq!(
        validate_android_origin("https://notes.example.com:8443").unwrap(),
        "https://notes.example.com:8443"
    );
    assert!(validate_android_origin("http://notes.example.com").is_err());
    assert!(validate_android_origin("https://notes.example.com/subpath").is_err());
    assert!(validate_android_origin("https://notes.example.com?a=1").is_err());
    assert!(validate_android_origin("https://user:pass@notes.example.com").is_err());
}

#[tokio::test]
async fn release_and_apk_return_not_found_when_unpublished() {
    let dir = temp_dir("empty");
    let app = test_app(dir.clone());

    let rel = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/android/release")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rel.status(), StatusCode::NOT_FOUND);

    let apk = app
        .oneshot(
            Request::builder()
                .uri("/api/android/apk")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(apk.status(), StatusCode::NOT_FOUND);

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn serves_release_metadata_and_injects_origin_into_apk_signing_block() {
    let dir = temp_dir("signed");
    let apk_bytes = synthetic_signed_apk();
    let base_sha = sha256_hex(&apk_bytes);
    std::fs::write(dir.join("planrs.apk"), &apk_bytes).unwrap();
    let metadata = json!({
        "version_code": 7,
        "version_name": "0.2.1",
        "sha256": base_sha,
        "size": apk_bytes.len(),
        "min_sdk": 26,
        "published_at": "2026-12-17T16:00:00Z",
    });
    std::fs::write(dir.join("metadata.json"), metadata.to_string()).unwrap();

    let app = test_app(dir.clone());

    let release_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/android/release")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(release_resp.status(), StatusCode::OK);
    let release_json: Value = serde_json::from_slice(
        &to_bytes(release_resp.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(release_json["version_code"], 7);
    assert_eq!(release_json["version_name"], "0.2.1");
    assert_eq!(release_json["sha256"], base_sha);
    assert_eq!(release_json["download_url"], "/api/android/apk");

    let raw_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/android/apk")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(raw_resp.status(), StatusCode::OK);
    assert_eq!(
        raw_resp.headers().get(CONTENT_TYPE).unwrap(),
        "application/vnd.android.package-archive"
    );
    assert_eq!(
        raw_resp.headers().get(CONTENT_DISPOSITION).unwrap(),
        "attachment; filename=\"planrs-0.2.1.apk\""
    );
    assert_eq!(
        raw_resp.headers().get(ETAG).unwrap(),
        &format!("\"{base_sha}\"")
    );
    let raw_body = to_bytes(raw_resp.into_body(), usize::MAX).await.unwrap();
    assert_eq!(raw_body.as_ref(), apk_bytes.as_slice());

    let origin = "https://workspace.example.org";
    let encoded_origin = "https%3A%2F%2Fworkspace.example.org";

    let injected_meta_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/android/release?origin={encoded_origin}"))
                .header("sec-fetch-site", "same-origin")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(injected_meta_resp.status(), StatusCode::OK);
    let injected_meta: Value = serde_json::from_slice(
        &to_bytes(injected_meta_resp.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();

    let injected_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/android/apk?origin={encoded_origin}"))
                .header("sec-fetch-site", "same-origin")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(injected_resp.status(), StatusCode::OK);
    let injected_bytes = to_bytes(injected_resp.into_body(), usize::MAX)
        .await
        .unwrap();
    assert_eq!(injected_bytes.len(), apk_bytes.len() + 4096);
    assert_eq!(
        injected_meta["size"].as_u64().unwrap(),
        u64::try_from(injected_bytes.len()).unwrap()
    );
    assert_eq!(
        injected_meta["sha256"].as_str().unwrap(),
        sha256_hex(&injected_bytes)
    );
    assert_eq!(
        extract_origin_from_apk_bytes(&injected_bytes).as_deref(),
        Some(origin)
    );
    assert!(
        injected_bytes
            .windows(4)
            .any(|window| window == PLANRS_APK_BLOCK_ID.to_le_bytes())
    );

    let cross_site = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/android/apk?origin={encoded_origin}"))
                .header("sec-fetch-site", "cross-site")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(cross_site.status(), StatusCode::FORBIDDEN);

    let http_origin = app
        .oneshot(
            Request::builder()
                .uri("/api/android/apk?origin=http%3A%2F%2Fworkspace.example.org")
                .header("sec-fetch-site", "same-origin")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(http_origin.status(), StatusCode::BAD_REQUEST);

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn real_built_apk_origin_injection_round_trips() {
    let dir = PathBuf::from("mobile/dist");
    if !dir.join("planrs.apk").is_file() || !dir.join("metadata.json").is_file() {
        return;
    }
    let app = test_app(dir);
    let origin = "https://notes.example.com";
    let encoded = "https%3A%2F%2Fnotes.example.com";
    let resp = app
        .oneshot(
            Request::builder()
                .uri(format!("/api/android/apk?origin={encoded}"))
                .header("sec-fetch-site", "same-origin")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = to_bytes(resp.into_body(), 128 * 1024 * 1024).await.unwrap();
    assert_eq!(
        extract_origin_from_apk_bytes(&bytes).as_deref(),
        Some(origin)
    );
}
