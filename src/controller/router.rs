use super::android::{android_apk, android_release};
pub use super::automations::AutomationScheduler;
use super::automations::spawn_scheduler;
use super::avatars::{delete_avatar, download_avatar, upload_avatar};
use super::awareness::AwarenessOwners;
use super::blobs::{download_blob, upload_blob};
use super::events::{AccessEvent, AwarenessEvent, PublishedUpdate};
use super::graphql::execute_graphql_http;
use super::hub::Topics;
use super::invitations::{accept_invitation, get_invitation};
use super::oidc::{oidc_callback, oidc_exchange, oidc_login, sign_in_methods};
use super::push::{
    complete_recurring_task, list_user_recurring_tasks, mark_push_notification_read, push_config,
    send_test_push, subscribe_push, undo_recurring_task, unsubscribe_push, verify_due_recurring,
};
use super::session::{login, logout, recover_session};
use super::setup::{create_initial_admin, setup_status};
use super::ws_session::websocket;
use crate::{
    ports::repository::{DocumentId, UserId},
    ports::{self},
};
use axum::{
    Router,
    extract::{Query, Request},
    http::{
        HeaderValue, StatusCode,
        header::{CACHE_CONTROL, CONTENT_TYPE},
    },
    middleware::{Next, from_fn, from_fn_with_state},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use std::{
    path::{Path as FsPath, PathBuf},
    sync::Arc,
    time::Duration,
};
use tower_http::services::{ServeDir, ServeFile};

pub struct Dependencies {
    pub user_repository: Arc<dyn ports::repository::UserRepository>,
    pub document_repository: Arc<dyn ports::repository::DocumentRepository>,
    pub session_repository: Arc<dyn ports::repository::SessionRepository>,
    pub access_repository: Arc<dyn ports::repository::AccessRepository>,
    pub onboarding_repository: Arc<dyn ports::repository::OnboardingRepository>,
    pub invitation_repository: Arc<dyn ports::repository::InvitationRepository>,
    pub document_batch_writer: Arc<dyn ports::repository::DocumentBatchWriter>,
    pub oidc: Option<Arc<crate::services::oidc::OidcProvider>>,
    pub blob_store: Arc<dyn ports::blob_store::BlobStore>,
    pub link_previews: Option<Arc<dyn ports::link_preview::LinkPreviewFetcher>>,
    pub repositories: Option<Arc<crate::services::repositories::Repositories>>,
    pub plugins: Option<Arc<crate::services::plugins::Plugins>>,
    pub themes: Option<Arc<crate::services::themes::Themes>>,
    pub pool_demand: Option<Arc<dyn ports::pool_demand::PoolDemand>>,
}

pub fn router(dependencies: Dependencies) -> Router {
    with_web_dir(dependencies, default_web_dir())
}
fn default_web_dir() -> PathBuf {
    std::env::var_os("PLANRS_WEB_DIR").map_or_else(|| PathBuf::from("web/dist"), PathBuf::from)
}
fn default_android_dir() -> PathBuf {
    std::env::var_os("PLANRS_ANDROID_DIR")
        .map_or_else(|| PathBuf::from("mobile/dist"), PathBuf::from)
}
pub fn with_web_dir(dependencies: Dependencies, web_dir: impl AsRef<FsPath>) -> Router {
    serve_web_dir(Arc::new(AppState::new(dependencies)), web_dir)
}
pub fn router_with_automations(
    dependencies: Dependencies,
    automation_tick: Duration,
) -> (Router, AutomationScheduler) {
    let state = Arc::new(AppState::new(dependencies));
    let scheduler = spawn_scheduler(state.clone(), automation_tick);
    (serve_web_dir(state, default_web_dir()), scheduler)
}
fn serve_web_dir(state: Arc<AppState>, web_dir: impl AsRef<FsPath>) -> Router {
    let router = app_with_state(state);

    let web_dir = web_dir.as_ref();
    let index = web_dir.join("index.html");
    if index.is_file() {
        let index_fallback = Router::new()
            .fallback_service(
                ServeFile::new(index)
                    .precompressed_br()
                    .precompressed_gzip(),
            )
            .layer(from_fn(static_no_cache));

        let manifest_path = web_dir.join("manifest.webmanifest");
        let manifest_bytes: Option<Arc<[u8]>> = manifest_path
            .is_file()
            .then(|| std::fs::read(&manifest_path).ok().map(Arc::<[u8]>::from))
            .flatten();

        let mut static_files = Router::new();
        if let Some(base_manifest) = manifest_bytes {
            static_files = static_files.route(
                "/manifest.webmanifest",
                get(move |Query(query): Query<ManifestQuery>| {
                    let base = Arc::clone(&base_manifest);
                    async move {
                        let body = render_web_manifest(&base, &query);
                        (
                            [(
                                CONTENT_TYPE,
                                HeaderValue::from_static(
                                    "application/manifest+json; charset=utf-8",
                                ),
                            )],
                            body,
                        )
                            .into_response()
                    }
                }),
            );
        }
        let static_files = static_files
            .fallback_service(
                ServeDir::new(web_dir)
                    .precompressed_br()
                    .precompressed_gzip()
                    .fallback(index_fallback),
            )
            .layer(from_fn(static_cache_control));

        router.fallback_service(static_files)
    } else {
        tracing::info!(
            path = %web_dir.display(),
            "Web frontend not bundled; serving API and WebSocket endpoints only"
        );
        router
    }
}

pub(super) fn app_with_state(state: Arc<AppState>) -> Router {
    let api = Router::new()
        .route("/setup", get(setup_status).post(create_initial_admin))
        .route("/login", post(login))
        .route("/logout", post(logout))
        .route("/auth/methods", get(sign_in_methods))
        .route("/auth/oidc/login", get(oidc_login))
        .route("/auth/oidc/callback", get(oidc_callback))
        .route("/auth/oidc/exchange", post(oidc_exchange))
        .route("/android/release", get(android_release))
        .route("/android/apk", get(android_apk))
        .route("/invitations/code/{code}", get(get_invitation))
        .route("/invitations/code/{code}/accept", post(accept_invitation))
        .route("/blobs", post(upload_blob))
        .route("/blobs/{id}", get(download_blob))
        .route("/me/avatar", post(upload_avatar).delete(delete_avatar))
        .route("/avatars/{file}", get(download_avatar))
        .route("/push/config", get(push_config))
        .route(
            "/push/subscriptions",
            post(subscribe_push).delete(unsubscribe_push),
        )
        .route("/push/recurring-tasks", get(list_user_recurring_tasks))
        .route("/push/verify-due", post(verify_due_recurring))
        .route("/push/complete-recurring", post(complete_recurring_task))
        .route("/push/undo-recurring", post(undo_recurring_task))
        .route("/push/read", post(mark_push_notification_read))
        .route("/push/test", post(send_test_push))
        .route("/graphql", post(execute_graphql_http))
        .route("/ws", get(websocket))
        .fallback(|| async { StatusCode::NOT_FOUND })
        .layer(from_fn_with_state(state.clone(), recover_session))
        .layer(from_fn(no_store))
        .with_state(state);
    Router::new()
        .nest("/api", api)
        .layer(from_fn(crate::telemetry::trace_http))
}
#[derive(serde::Deserialize)]
struct ManifestQuery {
    #[serde(default)]
    theme_color: Option<String>,
    #[serde(default)]
    background_color: Option<String>,
}

fn valid_manifest_hex(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.len() == 7
        && trimmed.starts_with('#')
        && trimmed.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
    {
        Some(trimmed.to_ascii_lowercase())
    } else {
        None
    }
}

fn render_web_manifest(base: &[u8], query: &ManifestQuery) -> Vec<u8> {
    let theme_color = valid_manifest_hex(query.theme_color.as_deref());
    let background_color = valid_manifest_hex(query.background_color.as_deref());
    if theme_color.is_none() && background_color.is_none() {
        return base.to_vec();
    }
    let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(base) else {
        return base.to_vec();
    };
    if let Some(obj) = value.as_object_mut() {
        if let Some(color) = theme_color {
            obj.insert("theme_color".to_owned(), serde_json::Value::String(color));
        }
        if let Some(color) = background_color {
            obj.insert(
                "background_color".to_owned(),
                serde_json::Value::String(color),
            );
        }
    }
    serde_json::to_vec(&value).unwrap_or_else(|_| base.to_vec())
}

async fn no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .entry(CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    response
}

fn is_cacheable_static_status(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::OK | StatusCode::PARTIAL_CONTENT | StatusCode::NOT_MODIFIED
    )
}
async fn static_no_cache(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    if is_cacheable_static_status(response.status()) {
        response
            .headers_mut()
            .entry(CACHE_CONTROL)
            .or_insert(HeaderValue::from_static("no-cache"));
    }
    response
}
async fn static_cache_control(request: Request, next: Next) -> Response {
    let is_fingerprinted_asset = request.uri().path().starts_with("/assets/");
    let mut response = next.run(request).await;
    if is_cacheable_static_status(response.status()) {
        let policy = if is_fingerprinted_asset {
            HeaderValue::from_static("public, max-age=31536000, immutable")
        } else {
            HeaderValue::from_static("no-cache")
        };
        response
            .headers_mut()
            .entry(CACHE_CONTROL)
            .or_insert(policy);
    }
    response
}

pub(crate) struct AppState {
    pub(crate) dependencies: Dependencies,
    pub(super) updates: Topics<DocumentId, Arc<PublishedUpdate>>,
    pub(super) awareness: Topics<DocumentId, AwarenessEvent>,
    pub(super) awareness_owners: AwarenessOwners,
    pub(super) access: Topics<String, AccessEvent>,
    pub(super) notifications: Topics<UserId, super::events::NotificationEvent>,
    pub(super) recurring_tasks: tokio::sync::broadcast::Sender<super::events::RecurringTasksEvent>,
    pub(super) automation_runs: super::automations::AutomationRunCoordinator,
    pub(crate) cursor_key: planrs_plugins::SecretKey,
    pub(crate) web_push: Arc<crate::services::web_push::WebPushRuntime>,
    pub(crate) mobile_oidc_codes: super::oidc::MobileOidcCodes,
    pub(crate) android_dir: PathBuf,
}

impl AppState {
    pub(super) fn new(dependencies: Dependencies) -> Self {
        let web_push = match crate::services::web_push::WebPushRuntime::from_env() {
            Ok(runtime) => Arc::new(runtime),
            Err(error) => {
                tracing::warn!(
                    error = %error,
                    "Disabling web push notifications due to invalid configuration"
                );
                Arc::new(crate::services::web_push::WebPushRuntime::with_transport(
                    Arc::new(DisabledPushTransport),
                    false,
                ))
            }
        };
        Self {
            dependencies,
            updates: Topics::new(256),
            awareness: Topics::new(256),
            awareness_owners: AwarenessOwners::default(),
            access: Topics::new(64),
            notifications: Topics::new(128),
            recurring_tasks: tokio::sync::broadcast::channel(128).0,
            automation_runs: super::automations::AutomationRunCoordinator::default(),
            cursor_key: planrs_plugins::SecretKey::generate(),
            web_push,
            mobile_oidc_codes: super::oidc::MobileOidcCodes::default(),
            android_dir: default_android_dir(),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_android_dir(dependencies: Dependencies, android_dir: PathBuf) -> Self {
        Self {
            android_dir,
            ..Self::new(dependencies)
        }
    }

    #[cfg(test)]
    pub(crate) fn with_web_push(
        dependencies: Dependencies,
        web_push: Arc<crate::services::web_push::WebPushRuntime>,
    ) -> Self {
        Self {
            web_push,
            ..Self::new(dependencies)
        }
    }
}

struct DisabledPushTransport;

#[async_trait::async_trait]
impl crate::services::web_push::WebPushTransport for DisabledPushTransport {
    async fn send(
        &self,
        _request: crate::services::web_push::PushRequest,
    ) -> Result<crate::services::web_push::PushDeliveryOutcome, crate::services::web_push::PushError>
    {
        Ok(crate::services::web_push::PushDeliveryOutcome::Failed)
    }
}
