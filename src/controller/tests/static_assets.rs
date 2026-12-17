use axum::{body::to_bytes, http::StatusCode};

use super::*;
use crate::controller::router::{app_with_state, with_web_dir};
#[tokio::test]
async fn api_responses_are_never_stored_by_the_browser() {
    let app = app_with_state(test_state());
    for (method, uri) in [("GET", "/api/setup"), ("GET", "/api/missing")] {
        let request = axum::http::Request::builder()
            .method(method)
            .uri(uri)
            .body(axum::body::Body::empty())
            .unwrap();
        let response = tower::ServiceExt::oneshot(app.clone(), request)
            .await
            .unwrap();
        assert_eq!(
            response.headers()["cache-control"].to_str().unwrap(),
            "no-store",
            "{uri}"
        );
    }
}

#[tokio::test]
async fn serves_built_frontend_beside_the_api() {
    let dir = std::env::temp_dir().join(format!("planrs-web-{}", Uuid::now_v7()));
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    std::fs::write(
        dir.join("index.html"),
        "<!doctype html><title>planrs</title>",
    )
    .unwrap();
    std::fs::write(dir.join("assets/app.js"), "console.log('planrs')").unwrap();

    let app = with_web_dir(
        Dependencies {
            user_repository: Arc::new(InMemoryUserRepository::new()),
            document_repository: Arc::new(InMemoryDocumentRepository::default()),
            session_repository: Arc::new(InMemorySessionRepository::default()),
            access_repository: Arc::new(InMemoryAccessRepository::default()),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::new()),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: detached_batch_writer(),
            oidc: None,
            blob_store: test_blob_store(),
            link_previews: None,
            repositories: None,
            plugins: None,
            themes: None,
            pool_demand: None,
        },
        &dir,
    );

    let request = |uri: &str| {
        axum::http::Request::builder()
            .uri(uri)
            .body(axum::body::Body::empty())
            .unwrap()
    };

    let response = tower::ServiceExt::oneshot(app.clone(), request("/"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert!(String::from_utf8_lossy(&body).contains("<title>planrs</title>"));

    let response = tower::ServiceExt::oneshot(app.clone(), request("/assets/app.js"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .is_some_and(|value| value.to_str().unwrap().contains("javascript"))
    );
    let response = tower::ServiceExt::oneshot(app, request("/api/missing"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    std::fs::remove_dir_all(&dir).ok();
}
#[tokio::test]
async fn static_assets_and_shell_carry_the_expected_cache_control() {
    let dir = std::env::temp_dir().join(format!("planrs-web-cache-{}", Uuid::now_v7()));
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    std::fs::write(
        dir.join("index.html"),
        "<!doctype html><title>planrs</title>",
    )
    .unwrap();
    std::fs::write(
        dir.join("sw.js"),
        "self.addEventListener('fetch', () => {})",
    )
    .unwrap();
    std::fs::write(dir.join("sw-assets.json"), r#"{"version":"1","assets":[]}"#).unwrap();
    std::fs::write(
        dir.join("manifest.webmanifest"),
        r#"{"name":"planrs","display":"standalone"}"#,
    )
    .unwrap();
    std::fs::write(dir.join("assets/app-abc.js"), "console.log('planrs')").unwrap();

    let app = with_web_dir(
        Dependencies {
            user_repository: Arc::new(InMemoryUserRepository::new()),
            document_repository: Arc::new(InMemoryDocumentRepository::default()),
            session_repository: Arc::new(InMemorySessionRepository::default()),
            access_repository: Arc::new(InMemoryAccessRepository::default()),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::new()),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: detached_batch_writer(),
            oidc: None,
            blob_store: test_blob_store(),
            link_previews: None,
            repositories: None,
            plugins: None,
            themes: None,
            pool_demand: None,
        },
        &dir,
    );

    let get = |uri: &str| {
        axum::http::Request::builder()
            .uri(uri)
            .body(axum::body::Body::empty())
            .unwrap()
    };
    let asset = tower::ServiceExt::oneshot(app.clone(), get("/assets/app-abc.js"))
        .await
        .unwrap();
    assert_eq!(asset.status(), StatusCode::OK);
    assert_eq!(
        asset.headers()[axum::http::header::CACHE_CONTROL]
            .to_str()
            .unwrap(),
        "public, max-age=31536000, immutable"
    );
    let asset_etag = asset
        .headers()
        .get(axum::http::header::ETAG)
        .cloned()
        .unwrap();
    let asset_304 = tower::ServiceExt::oneshot(
        app.clone(),
        axum::http::Request::builder()
            .uri("/assets/app-abc.js")
            .header(axum::http::header::IF_NONE_MATCH, asset_etag)
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(asset_304.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(
        asset_304.headers()[axum::http::header::CACHE_CONTROL]
            .to_str()
            .unwrap(),
        "public, max-age=31536000, immutable"
    );
    for uri in [
        "/",
        "/index.html",
        "/deep/spa/path",
        "/assets/missing-chunk.js",
        "/sw.js",
        "/sw-assets.json",
        "/manifest.webmanifest",
    ] {
        let response = tower::ServiceExt::oneshot(app.clone(), get(uri))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{uri}");
        if uri == "/manifest.webmanifest" {
            assert!(
                response
                    .headers()
                    .get(axum::http::header::CONTENT_TYPE)
                    .is_some_and(|value| value.to_str().unwrap().contains("manifest+json"))
            );
        }
        assert_eq!(
            response.headers()[axum::http::header::CACHE_CONTROL]
                .to_str()
                .unwrap(),
            "no-cache",
            "{uri}"
        );
        if uri == "/" {
            let etag = response
                .headers()
                .get(axum::http::header::ETAG)
                .cloned()
                .unwrap();
            let revalidated = tower::ServiceExt::oneshot(
                app.clone(),
                axum::http::Request::builder()
                    .uri("/")
                    .header(axum::http::header::IF_NONE_MATCH, etag)
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
            assert_eq!(revalidated.status(), StatusCode::NOT_MODIFIED);
            assert_eq!(
                revalidated.headers()[axum::http::header::CACHE_CONTROL]
                    .to_str()
                    .unwrap(),
                "no-cache"
            );
        }
    }
    for (uri, expected_status) in [
        ("/api/setup", StatusCode::OK),
        ("/api/missing", StatusCode::NOT_FOUND),
    ] {
        let response = tower::ServiceExt::oneshot(app.clone(), get(uri))
            .await
            .unwrap();
        assert_eq!(response.status(), expected_status, "{uri}");
        assert_eq!(
            response.headers()[axum::http::header::CACHE_CONTROL]
                .to_str()
                .unwrap(),
            "no-store",
            "{uri}"
        );
    }

    let dynamic_manifest = tower::ServiceExt::oneshot(
        app.clone(),
        get("/manifest.webmanifest?theme_color=%232B2638&background_color=%23252525"),
    )
    .await
    .unwrap();
    assert_eq!(dynamic_manifest.status(), StatusCode::OK);
    assert!(
        dynamic_manifest
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .is_some_and(|value| value.to_str().unwrap().contains("manifest+json"))
    );
    assert_eq!(
        dynamic_manifest.headers()[axum::http::header::CACHE_CONTROL]
            .to_str()
            .unwrap(),
        "no-cache"
    );
    let dynamic_body: Value = serde_json::from_slice(
        &to_bytes(dynamic_manifest.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(dynamic_body["theme_color"], "#2b2638");
    assert_eq!(dynamic_body["background_color"], "#252525");

    let invalid_manifest = tower::ServiceExt::oneshot(
        app.clone(),
        get("/manifest.webmanifest?theme_color=javascript:alert(1)&background_color=%23zzzzzz"),
    )
    .await
    .unwrap();
    assert_eq!(invalid_manifest.status(), StatusCode::OK);
    let invalid_body: Value = serde_json::from_slice(
        &to_bytes(invalid_manifest.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(invalid_body.get("theme_color").is_none());
    assert!(invalid_body.get("background_color").is_none());

    std::fs::remove_dir_all(&dir).ok();
}
#[tokio::test]
async fn precompressed_frontend_assets_are_negotiated_by_accept_encoding() {
    let dir = std::env::temp_dir().join(format!("planrs-web-precomp-{}", Uuid::now_v7()));
    std::fs::create_dir_all(dir.join("assets")).unwrap();

    let index_plain = b"<!doctype html><title>planrs</title>";
    let index_br = b"FAKE-BROTLI-INDEX-BYTES";
    let index_gz = b"FAKE-GZIP-INDEX-BYTES";
    std::fs::write(dir.join("index.html"), index_plain).unwrap();
    std::fs::write(dir.join("index.html.br"), index_br).unwrap();
    std::fs::write(dir.join("index.html.gz"), index_gz).unwrap();

    let asset_plain = b"console.log('planrs')";
    let asset_br = b"FAKE-BROTLI-ASSET-BYTES";
    let asset_gz = b"FAKE-GZIP-ASSET-BYTES";
    std::fs::write(dir.join("assets/app-abc.js"), asset_plain).unwrap();
    std::fs::write(dir.join("assets/app-abc.js.br"), asset_br).unwrap();
    std::fs::write(dir.join("assets/app-abc.js.gz"), asset_gz).unwrap();

    let plain_only = b"console.log('plain')";
    std::fs::write(dir.join("assets/plain-only.js"), plain_only).unwrap();

    let app = with_web_dir(
        Dependencies {
            user_repository: Arc::new(InMemoryUserRepository::new()),
            document_repository: Arc::new(InMemoryDocumentRepository::default()),
            session_repository: Arc::new(InMemorySessionRepository::default()),
            access_repository: Arc::new(InMemoryAccessRepository::default()),
            onboarding_repository: Arc::new(InMemoryOnboardingRepository::new()),
            invitation_repository: Arc::new(InMemoryInvitationRepository::default()),
            document_batch_writer: detached_batch_writer(),
            oidc: None,
            blob_store: test_blob_store(),
            link_previews: None,
            repositories: None,
            plugins: None,
            themes: None,
            pool_demand: None,
        },
        &dir,
    );

    let send = |uri: &str, accept_encoding: Option<&str>| {
        let mut builder = axum::http::Request::builder().uri(uri);
        if let Some(encoding) = accept_encoding {
            builder = builder.header(axum::http::header::ACCEPT_ENCODING, encoding);
        }
        let req = builder.body(axum::body::Body::empty()).unwrap();
        tower::ServiceExt::oneshot(app.clone(), req)
    };
    for accept in ["br, gzip", "gzip, br"] {
        let response = send("/assets/app-abc.js", Some(accept)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[axum::http::header::CONTENT_ENCODING]
                .to_str()
                .unwrap(),
            "br",
            "{accept}"
        );
        assert_eq!(
            response.headers()[axum::http::header::VARY]
                .to_str()
                .unwrap(),
            "accept-encoding",
            "{accept}"
        );
        assert!(
            response.headers()[axum::http::header::CONTENT_TYPE]
                .to_str()
                .unwrap()
                .contains("javascript")
        );
        assert_eq!(
            response.headers()[axum::http::header::CACHE_CONTROL]
                .to_str()
                .unwrap(),
            "public, max-age=31536000, immutable"
        );
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert_eq!(body.as_ref(), asset_br);
    }
    let response = send("/assets/app-abc.js", Some("gzip")).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[axum::http::header::CONTENT_ENCODING]
            .to_str()
            .unwrap(),
        "gzip"
    );
    assert_eq!(
        response.headers()[axum::http::header::VARY]
            .to_str()
            .unwrap(),
        "accept-encoding"
    );
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert_eq!(body.as_ref(), asset_gz);
    let response = send("/assets/app-abc.js", None).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response
            .headers()
            .get(axum::http::header::CONTENT_ENCODING)
            .is_none()
    );
    assert_eq!(
        response.headers()[axum::http::header::VARY]
            .to_str()
            .unwrap(),
        "accept-encoding"
    );
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert_eq!(body.as_ref(), asset_plain);
    let response = send("/assets/plain-only.js", Some("br, gzip"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response
            .headers()
            .get(axum::http::header::CONTENT_ENCODING)
            .is_none()
    );
    assert_eq!(
        response.headers()[axum::http::header::VARY]
            .to_str()
            .unwrap(),
        "accept-encoding"
    );
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert_eq!(body.as_ref(), plain_only);
    for uri in ["/", "/deep/spa/fallback"] {
        let br_res = send(uri, Some("br, gzip")).await.unwrap();
        assert_eq!(br_res.status(), StatusCode::OK, "{uri}");
        assert_eq!(
            br_res.headers()[axum::http::header::CONTENT_ENCODING]
                .to_str()
                .unwrap(),
            "br",
            "{uri}"
        );
        assert_eq!(
            br_res.headers()[axum::http::header::VARY].to_str().unwrap(),
            "accept-encoding",
            "{uri}"
        );
        assert_eq!(
            br_res.headers()[axum::http::header::CACHE_CONTROL]
                .to_str()
                .unwrap(),
            "no-cache",
            "{uri}"
        );
        assert_eq!(
            to_bytes(br_res.into_body(), usize::MAX)
                .await
                .unwrap()
                .as_ref(),
            index_br,
            "{uri}"
        );

        let gz_res = send(uri, Some("gzip")).await.unwrap();
        assert_eq!(gz_res.status(), StatusCode::OK, "{uri}");
        assert_eq!(
            gz_res.headers()[axum::http::header::CONTENT_ENCODING]
                .to_str()
                .unwrap(),
            "gzip",
            "{uri}"
        );
        assert_eq!(
            to_bytes(gz_res.into_body(), usize::MAX)
                .await
                .unwrap()
                .as_ref(),
            index_gz,
            "{uri}"
        );

        let plain_res = send(uri, None).await.unwrap();
        assert_eq!(plain_res.status(), StatusCode::OK, "{uri}");
        assert!(
            plain_res
                .headers()
                .get(axum::http::header::CONTENT_ENCODING)
                .is_none(),
            "{uri}"
        );
        assert_eq!(
            to_bytes(plain_res.into_body(), usize::MAX)
                .await
                .unwrap()
                .as_ref(),
            index_plain,
            "{uri}"
        );
    }

    std::fs::remove_dir_all(&dir).ok();
}
