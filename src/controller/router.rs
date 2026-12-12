//! The route table and the state every handler shares.

pub use super::automations::AutomationScheduler;
use super::automations::{list_automations, spawn_scheduler};
use super::awareness::AwarenessOwners;
use super::blobs::{download_blob, reference_blob, upload_blob};
use super::events::{AccessEvent, AwarenessEvent, PublishedUpdate};
use super::graphql::execute_graphql;
use super::groups::{create_group, delete_group, list_groups};
use super::hub::Topics;
use super::invitations::{
    accept_invitation, archive_invitation, create_invitation, get_invitation, list_invitations,
    revoke_invitation,
};
use super::link_previews::preview_link;
use super::oidc::{oidc_callback, oidc_login, sign_in_methods};
use super::plugins::{
    add_plugin_index, clear_plugin_storage, inspect_plugin, inspect_plugin_update, install_plugin,
    list_plugin_indexes, list_plugins, plugin_catalog, plugin_logs, plugin_store, remove_plugin,
    remove_plugin_index, restart_plugin_background, update_plugin, upgrade_plugin,
};
use super::session::{login, logout, recover_session};
use super::setup::{create_initial_admin, setup_status};
use super::themes::{
    add_theme_index, get_my_appearance, inspect_theme, inspect_theme_update, install_theme,
    list_theme_indexes, list_themes, remove_theme, remove_theme_index, theme_catalog, theme_store,
    update_my_appearance, update_theme, upgrade_theme,
};
use super::users::{create_user, delete_user, list_users, update_user};
use super::ws_session::websocket;
use crate::{
    ports::repository::DocumentId,
    ports::{self},
};
use axum::{
    Router,
    extract::Request,
    http::{HeaderValue, StatusCode, header::CACHE_CONTROL},
    middleware::{Next, from_fn, from_fn_with_state},
    response::Response,
    routing::{delete, get, patch, post, put},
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
    /// Writes documents and their access relations as one unit (DR-0022).
    pub document_batch_writer: Arc<dyn ports::repository::DocumentBatchWriter>,
    /// The single sign-on provider, when `PLANRS_OIDC_ISSUER` configures one
    /// (DR-0038).
    pub oidc: Option<Arc<crate::services::oidc::OidcProvider>>,
    /// Where uploaded files' bytes are kept (DR-0042).
    pub blob_store: Arc<dyn ports::blob_store::BlobStore>,
    /// Fetches linked pages for their previews; `None` when
    /// `PLANRS_LINK_PREVIEWS` turns them off (DR-0047, `FR-UNFURL-040`).
    pub link_previews: Option<Arc<dyn ports::link_preview::LinkPreviewFetcher>>,
    /// The server's WebAssembly plugins; `None` when `PLANRS_PLUGINS` is not
    /// `on` (DR-0072, `FR-PLUGIN-001`).
    pub plugins: Option<Arc<crate::services::plugins::Plugins>>,
    /// Workspace themes, signed Theme Store, and synced user appearance
    /// preferences (DR-0105, `FR-THEME-010`).
    pub themes: Option<Arc<crate::services::themes::Themes>>,
    /// Signals live WebSocket demand to the database connection pool so it
    /// stays pre-warmed while sessions are open and drains to zero when idle
    /// (`NFR-RELIABILITY-043`).
    pub pool_demand: Option<Arc<dyn ports::pool_demand::PoolDemand>>,
}

pub fn router(dependencies: Dependencies) -> Router {
    with_web_dir(dependencies, default_web_dir())
}

/// Directory containing the built web frontend. Defaults to `web/dist` so
/// `cargo run` works from the repository root; the container image points this
/// at the bundled frontend with `PLANRS_WEB_DIR`.
fn default_web_dir() -> PathBuf {
    std::env::var_os("PLANRS_WEB_DIR").map_or_else(|| PathBuf::from("web/dist"), PathBuf::from)
}

/// Builds the API router and, when [`web_dir`] contains a built frontend,
/// serves it from the same origin. Static files are deliberately outside the
/// session middleware: assets do not need a database lookup.
pub fn with_web_dir(dependencies: Dependencies, web_dir: impl AsRef<FsPath>) -> Router {
    serve_web_dir(Arc::new(AppState::new(dependencies)), web_dir)
}

/// [`router`], with the server's runs of scheduled document automations
/// every `automation_tick` on the same state, so what a run stores reaches
/// the pages open on this server (`NFR-AUTO-001`). Call it inside the
/// runtime: it spawns the scheduler, which runs until it is stopped.
pub fn router_with_automations(
    dependencies: Dependencies,
    automation_tick: Duration,
) -> (Router, AutomationScheduler) {
    let state = Arc::new(AppState::new(dependencies));
    let scheduler = spawn_scheduler(state.clone(), automation_tick);
    (serve_web_dir(state, default_web_dir()), scheduler)
}

/// The API over `state`, and the built frontend in `web_dir` when there is
/// one.
fn serve_web_dir(state: Arc<AppState>, web_dir: impl AsRef<FsPath>) -> Router {
    let router = app_with_state(state);

    let web_dir = web_dir.as_ref();
    let index = web_dir.join("index.html");
    if index.is_file() {
        // The frontend uses hash routes, so `index.html` only has to answer
        // `/` and the SPA fallback for missing paths. Marking fallback
        // responses `no-cache` here ensures a missing `/assets/*` path that
        // falls back to `index.html` is never cached as an immutable asset
        // (FR-API-009, FR-API-010).
        let index_fallback = Router::new()
            .fallback_service(
                ServeFile::new(index)
                    .precompressed_br()
                    .precompressed_gzip(),
            )
            .layer(from_fn(static_no_cache));

        let static_files = Router::new()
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
        .route("/users", get(list_users).post(create_user))
        .route("/groups", get(list_groups).post(create_group))
        .route("/groups/{name}", delete(delete_group))
        .route("/users/{user_id}", patch(update_user).delete(delete_user))
        .route(
            "/invitations",
            get(list_invitations).post(create_invitation),
        )
        .route("/invitations/{invitation_id}", delete(revoke_invitation))
        .route(
            "/invitations/{invitation_id}/archive",
            post(archive_invitation),
        )
        .route("/invitations/code/{code}", get(get_invitation))
        .route("/invitations/code/{code}/accept", post(accept_invitation))
        .route("/blobs", post(upload_blob))
        .route("/blobs/{id}", get(download_blob))
        .route("/blobs/{id}/references/{document}", put(reference_blob))
        .route("/documents/{id}/automations", get(list_automations))
        .route("/link-previews", post(preview_link))
        .route("/admin/plugins", get(list_plugins).post(install_plugin))
        .route(
            "/admin/plugins/indexes",
            get(list_plugin_indexes).post(add_plugin_index),
        )
        .route("/admin/plugins/indexes/{id}", delete(remove_plugin_index))
        .route("/admin/plugins/store", get(plugin_store))
        .route("/admin/plugins/inspect", post(inspect_plugin))
        .route(
            "/admin/plugins/{id}",
            patch(update_plugin).delete(remove_plugin),
        )
        .route(
            "/admin/plugins/{id}/inspect-update",
            post(inspect_plugin_update),
        )
        .route("/admin/plugins/{id}/upgrade", post(upgrade_plugin))
        .route(
            "/admin/plugins/{id}/background/restart",
            post(restart_plugin_background),
        )
        .route("/admin/plugins/{id}/storage", delete(clear_plugin_storage))
        .route("/admin/plugins/{id}/logs", get(plugin_logs))
        .route("/plugins/catalog", get(plugin_catalog))
        .route("/admin/themes", get(list_themes).post(install_theme))
        .route(
            "/admin/themes/indexes",
            get(list_theme_indexes).post(add_theme_index),
        )
        .route("/admin/themes/indexes/{id}", delete(remove_theme_index))
        .route("/admin/themes/store", get(theme_store))
        .route("/admin/themes/inspect", post(inspect_theme))
        .route(
            "/admin/themes/{id}",
            patch(update_theme).delete(remove_theme),
        )
        .route(
            "/admin/themes/{id}/inspect-update",
            post(inspect_theme_update),
        )
        .route("/admin/themes/{id}/upgrade", post(upgrade_theme))
        .route("/themes/catalog", get(theme_catalog))
        .route(
            "/me/appearance",
            get(get_my_appearance).patch(update_my_appearance),
        )
        .route("/graphql", post(execute_graphql))
        .route("/ws", get(websocket))
        .fallback(|| async { StatusCode::NOT_FOUND })
        .layer(from_fn_with_state(state.clone(), recover_session))
        .layer(from_fn(no_store))
        .with_state(state);

    // Every API route lives under `/api`, leaving the rest of the origin for
    // the built frontend and its static assets.
    Router::new()
        .nest("/api", api)
        .layer(from_fn(crate::telemetry::trace_http))
}

/// API responses carry workspace data or say who is signed in; none of it
/// belongs in the browser's HTTP cache, so a sign-out has no cache to clear
/// (FR-API-008, DR-0040). A handler that sets its own policy keeps it.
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

/// Marks SPA fallback `index.html` responses with `Cache-Control: no-cache`
/// before the outer static cache layer inspects the request path (FR-API-009).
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

/// Applies immutable caching to fingerprinted `/assets/*` responses and
/// `no-cache` to the HTML shell, `/sw.js`, `/sw-assets.json`, and other
/// non-fingerprinted static files (FR-API-009). Preserves any explicit
/// `Cache-Control` already set.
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
    /// Which connection publishes each awareness client (DR-0036).
    pub(super) awareness_owners: AwarenessOwners,
    pub(super) access: Topics<String, AccessEvent>,
    /// Coordinates per-automation concurrency across overlapping runs (`FR-AUTO-274`).
    pub(super) automation_runs: super::automations::AutomationRunCoordinator,
}

impl AppState {
    pub(super) fn new(dependencies: Dependencies) -> Self {
        Self {
            dependencies,
            updates: Topics::new(256),
            awareness: Topics::new(256),
            awareness_owners: AwarenessOwners::default(),
            access: Topics::new(64),
            automation_runs: super::automations::AutomationRunCoordinator::default(),
        }
    }
}
