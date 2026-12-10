//! The plugin endpoints (`plugins.spec.md`, DR-0072): what administrators
//! manage under `/api/admin/plugins`, and the catalog every signed-in member
//! reads at `/api/plugins/catalog`.
//!
//! Thin: each handler checks who asks and translates HTTP to a call of
//! [`Plugins`] and its view back. When `PLANRS_PLUGINS` is not `on`, every
//! administrator endpoint answers 404 with an empty body and the catalog is
//! empty (`FR-PLUGIN-001`).

use super::error::INTERNAL_ERROR_MESSAGE;
use super::roles::administrator;
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::services::plugins::{
    AddIndexRequest, InspectRequest, InspectUpdateRequest, InstallRequest, LogsRequest,
    PluginError, Plugins, UpdateRequest, UpgradeRequest,
};
use axum::{
    Json,
    extract::{
        Extension, Path, Query, State,
        rejection::{JsonRejection, QueryRejection},
    },
    http::StatusCode,
    response::{IntoResponse, Response},
};
use planrs_automation::plugins::PluginCatalog;
use serde_json::json;
use std::sync::Arc;
use uuid::Uuid;

/// The log lines a page gives unless asked for another number
/// (`FR-PLUGIN-064`).
const DEFAULT_LOG_PAGE: usize = 200;

/// What every administrator endpoint answers while plugins are off: 404 with
/// an empty body (`FR-PLUGIN-001`).
fn plugins_off() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

/// The plugins, when on and the caller administers the workspace; otherwise
/// the response refusing them (`FR-PLUGIN-001`, `FR-PLUGIN-063`).
async fn administered(
    state: &AppState,
    user: Option<Extension<AuthenticatedUser>>,
) -> Result<(Arc<Plugins>, AuthenticatedUser), Box<Response>> {
    let Some(plugins) = state.dependencies.plugins.clone() else {
        return Err(Box::new(plugins_off()));
    };
    let user = administrator(state, user).await?;
    Ok((plugins, user))
}

/// A failure of the plugin service as the client reads it: 404, 422 with
/// the problems by field, or 500 for the store's (DR-0033).
fn failure(error: PluginError) -> Response {
    match error {
        PluginError::NotFound => not_found(),
        PluginError::Invalid(problems) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "problems": problems })),
        )
            .into_response(),
        PluginError::Storage(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "A plugin request failed in the store"
            );
            (StatusCode::INTERNAL_SERVER_ERROR, INTERNAL_ERROR_MESSAGE).into_response()
        }
    }
}

fn not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": "There is no such plugin installation or index." })),
    )
        .into_response()
}

/// A body or query that is not what the endpoint reads.
fn bad_request(message: &str) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "problems": [{ "field": "body", "message": message }] })),
    )
        .into_response()
}

fn body<T>(body: Result<Json<T>, JsonRejection>) -> Result<T, Box<Response>> {
    body.map(|Json(body)| body)
        .map_err(|rejection| Box::new(bad_request(&rejection.body_text())))
}

/// The id in the path, or 404 for one that cannot be any.
fn id(text: &str) -> Result<Uuid, Box<Response>> {
    Uuid::parse_str(text).map_err(|_| Box::new(not_found()))
}

fn answer<T: serde::Serialize>(status: StatusCode, result: Result<T, PluginError>) -> Response {
    match result {
        Ok(view) => (status, Json(view)).into_response(),
        Err(error) => failure(error),
    }
}

fn done(result: Result<(), PluginError>) -> Response {
    match result {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => failure(error),
    }
}

/// `GET /api/admin/plugins`: every installation and its state
/// (`FR-PLUGIN-023`), never a secret (`FR-PLUGIN-033`).
#[tracing::instrument(name = "http.list_plugins", skip_all)]
pub(super) async fn list_plugins(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    let (plugins, _) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    answer(StatusCode::OK, plugins.installations().await)
}

/// `POST /api/admin/plugins`: installs a plugin version (`FR-PLUGIN-015`,
/// `FR-PLUGIN-016`, `FR-PLUGIN-101`); 201 and the installation, off with why
/// when it failed to load.
#[tracing::instrument(name = "http.install_plugin", skip_all)]
pub(super) async fn install_plugin(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    request: Result<Json<InstallRequest>, JsonRejection>,
) -> Response {
    let (plugins, user) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    let request = match body(request) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    answer(
        StatusCode::CREATED,
        plugins.install(request, Some(user.user_id.as_uuid())).await,
    )
}

/// `PATCH /api/admin/plugins/{id}`: changes or renames an installation
/// (`FR-PLUGIN-018`, `FR-PLUGIN-022`, `FR-PLUGIN-102`).
#[tracing::instrument(name = "http.update_plugin", skip_all)]
pub(super) async fn update_plugin(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(installation): Path<String>,
    request: Result<Json<UpdateRequest>, JsonRejection>,
) -> Response {
    let (plugins, _) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    let (installation, request) = match id(&installation).and_then(|id| Ok((id, body(request)?))) {
        Ok(found) => found,
        Err(response) => return *response,
    };
    answer(StatusCode::OK, plugins.update(installation, request).await)
}

/// `DELETE /api/admin/plugins/{id}` (`FR-PLUGIN-017`).
#[tracing::instrument(name = "http.remove_plugin", skip_all)]
pub(super) async fn remove_plugin(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(installation): Path<String>,
) -> Response {
    let (plugins, _) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    match id(&installation) {
        Ok(installation) => done(plugins.remove(installation).await),
        Err(response) => *response,
    }
}

/// `DELETE /api/admin/plugins/{id}/storage` (`FR-PLUGIN-058`).
#[tracing::instrument(name = "http.clear_plugin_storage", skip_all)]
pub(super) async fn clear_plugin_storage(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(installation): Path<String>,
) -> Response {
    let (plugins, _) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    match id(&installation) {
        Ok(installation) => done(plugins.clear_storage(installation).await),
        Err(response) => *response,
    }
}

/// `GET /api/admin/plugins/{id}/logs?after=&before=&level=&limit=`: a page
/// of the log, oldest first, for administrators only (`FR-PLUGIN-063`,
/// `FR-PLUGIN-064`).
#[tracing::instrument(name = "http.plugin_logs", skip_all)]
pub(super) async fn plugin_logs(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(installation): Path<String>,
    query: Result<Query<LogsRequest>, QueryRejection>,
) -> Response {
    let (plugins, _) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    let installation = match id(&installation) {
        Ok(installation) => installation,
        Err(response) => return *response,
    };
    let Ok(Query(mut request)) = query else {
        return bad_request(
            "Ask with after, before, and limit as numbers and level as debug, info, warn, or \
             error.",
        );
    };
    request.limit = Some(request.limit.unwrap_or(DEFAULT_LOG_PAGE));
    match plugins.logs(installation, request).await {
        Ok(lines) => Json(json!({ "lines": lines })).into_response(),
        Err(error) => failure(error),
    }
}

/// `GET /api/admin/plugins/indexes`: the indexes added.
#[tracing::instrument(name = "http.list_plugin_indexes", skip_all)]
pub(super) async fn list_plugin_indexes(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    let (plugins, _) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    answer(StatusCode::OK, plugins.indexes().await)
}

/// `POST /api/admin/plugins/indexes` (`FR-PLUGIN-002`, `FR-PLUGIN-003`): 201
/// and the index, or 422 naming why it cannot be trusted.
#[tracing::instrument(name = "http.add_plugin_index", skip_all)]
pub(super) async fn add_plugin_index(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    request: Result<Json<AddIndexRequest>, JsonRejection>,
) -> Response {
    let (plugins, user) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    let request = match body(request) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    answer(
        StatusCode::CREATED,
        plugins
            .add_index(request, Some(user.user_id.as_uuid()))
            .await,
    )
}

/// `DELETE /api/admin/plugins/indexes/{id}` (`FR-PLUGIN-005`).
#[tracing::instrument(name = "http.remove_plugin_index", skip_all)]
pub(super) async fn remove_plugin_index(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(index): Path<String>,
) -> Response {
    let (plugins, _) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    match id(&index) {
        Ok(index) => done(plugins.remove_index(index).await),
        Err(response) => *response,
    }
}

/// `GET /api/admin/plugins/store` (`FR-PLUGIN-004`).
#[tracing::instrument(name = "http.plugin_store", skip_all)]
pub(super) async fn plugin_store(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    let (plugins, _) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    answer(StatusCode::OK, plugins.store().await)
}

/// `POST /api/admin/plugins/inspect` (`FR-PLUGIN-010`–`013`, `FR-PLUGIN-080`).
#[tracing::instrument(name = "http.inspect_plugin", skip_all)]
pub(super) async fn inspect_plugin(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    request: Result<Json<InspectRequest>, JsonRejection>,
) -> Response {
    let (plugins, _) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    let request = match body(request) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    answer(StatusCode::OK, plugins.inspect(request).await)
}

/// `POST /api/admin/plugins/{id}/inspect-update` (`FR-PLUGIN-083`).
#[tracing::instrument(name = "http.inspect_plugin_update", skip_all)]
pub(super) async fn inspect_plugin_update(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(installation): Path<String>,
    request: Result<Json<InspectUpdateRequest>, JsonRejection>,
) -> Response {
    let (plugins, _) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    let (installation, request) = match id(&installation).and_then(|id| Ok((id, body(request)?))) {
        Ok(found) => found,
        Err(response) => return *response,
    };
    answer(
        StatusCode::OK,
        plugins.inspect_update(installation, request).await,
    )
}

/// `POST /api/admin/plugins/{id}/upgrade` (`FR-PLUGIN-083`, `FR-PLUGIN-084`).
#[tracing::instrument(name = "http.upgrade_plugin", skip_all)]
pub(super) async fn upgrade_plugin(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(installation): Path<String>,
    request: Result<Json<UpgradeRequest>, JsonRejection>,
) -> Response {
    let (plugins, _) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    let (installation, request) = match id(&installation).and_then(|id| Ok((id, body(request)?))) {
        Ok(found) => found,
        Err(response) => return *response,
    };
    answer(StatusCode::OK, plugins.upgrade(installation, request).await)
}

/// `POST /api/admin/plugins/{id}/background/restart`: clears crash-loop state
/// and requests a clean restart of the installation's persistent background
/// activity (`FR-PLUGIN-096`).
#[tracing::instrument(name = "http.restart_plugin_background", skip_all)]
pub(super) async fn restart_plugin_background(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(installation): Path<String>,
) -> Response {
    let (plugins, _) = match administered(&state, user).await {
        Ok(found) => found,
        Err(response) => return *response,
    };
    match id(&installation) {
        Ok(installation) => answer(
            StatusCode::OK,
            plugins.restart_background(installation).await,
        ),
        Err(response) => *response,
    }
}

/// `GET /api/plugins/catalog`: the typed functions of every enabled
/// installation, for any signed-in member; empty while plugins are off
/// (`FR-PLUGIN-001`, `FR-PLUGIN-070`).
#[tracing::instrument(name = "http.plugin_catalog", skip_all)]
pub(super) async fn plugin_catalog(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    if user.is_none() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(plugins) = state.dependencies.plugins.clone() else {
        return Json(PluginCatalog::default()).into_response();
    };
    answer(StatusCode::OK, plugins.catalog_from_db().await)
}
