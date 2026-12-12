//! HTTP endpoints for workspace themes, signed Theme Store, public/member
//! theme catalog, and per-user synced appearance preferences
//! (DR-0105, `FR-THEME-010`–`021`).

use std::sync::Arc;

use axum::{
    Json,
    extract::{Extension, Path, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;
use uuid::Uuid;

use super::{
    error::INTERNAL_ERROR_MESSAGE, groups::administrator, router::AppState,
    session::AuthenticatedUser,
};
use crate::services::themes::{
    AddThemeIndexRequest, InspectThemeRequest, InspectThemeUpdateRequest, InstallThemeRequest,
    ThemeCatalogView, ThemeError, Themes, UpdateAppearanceRequest, UpdateThemeRequest,
    UpgradeThemeRequest,
};

async fn administered(
    state: &AppState,
    user: Option<Extension<AuthenticatedUser>>,
) -> Result<(Arc<Themes>, AuthenticatedUser), Box<Response>> {
    let user = administrator(state, user).await?;
    let Some(themes) = state.dependencies.themes.clone() else {
        return Err(Box::new(StatusCode::NOT_FOUND.into_response()));
    };
    Ok((themes, user))
}

fn failure(error: ThemeError) -> Response {
    match error {
        ThemeError::NotFound => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "There is no such theme installation or store source." })),
        )
            .into_response(),
        ThemeError::Invalid(problems) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "problems": problems })),
        )
            .into_response(),
        ThemeError::Storage(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "A theme request failed in the store"
            );
            (StatusCode::INTERNAL_SERVER_ERROR, INTERNAL_ERROR_MESSAGE).into_response()
        }
    }
}

fn bad_json(error: &JsonRejection) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "error": error.body_text() })),
    )
        .into_response()
}

fn parse_id(raw: &str) -> Result<Uuid, Box<Response>> {
    Uuid::parse_str(raw).map_err(|_| Box::new(failure(ThemeError::NotFound)))
}

/// `GET /api/admin/themes` (`FR-THEME-016`).
#[tracing::instrument(name = "http.themes.list", skip_all)]
pub(super) async fn list_themes(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    let (themes, _) = match administered(&state, user).await {
        Ok(ok) => ok,
        Err(response) => return *response,
    };
    match themes.installations().await {
        Ok(view) => Json(view).into_response(),
        Err(error) => failure(error),
    }
}

/// `GET /api/admin/themes/indexes` (`FR-THEME-011`).
#[tracing::instrument(name = "http.themes.list_indexes", skip_all)]
pub(super) async fn list_theme_indexes(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    let (themes, _) = match administered(&state, user).await {
        Ok(ok) => ok,
        Err(response) => return *response,
    };
    match themes.indexes().await {
        Ok(indexes) => Json(indexes).into_response(),
        Err(error) => failure(error),
    }
}

/// `POST /api/admin/themes/indexes` (`FR-THEME-011`).
#[tracing::instrument(name = "http.themes.add_index", skip_all)]
pub(super) async fn add_theme_index(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    payload: Result<Json<AddThemeIndexRequest>, JsonRejection>,
) -> Response {
    let (themes, admin) = match administered(&state, user).await {
        Ok(ok) => ok,
        Err(response) => return *response,
    };
    let Json(request) = match payload {
        Ok(json) => json,
        Err(error) => return bad_json(&error),
    };
    match themes.add_index(request, Some(*admin.user_id)).await {
        Ok(index) => (StatusCode::CREATED, Json(index)).into_response(),
        Err(error) => failure(error),
    }
}

/// `DELETE /api/admin/themes/indexes/{id}` (`FR-THEME-011`).
#[tracing::instrument(name = "http.themes.remove_index", skip_all)]
pub(super) async fn remove_theme_index(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(raw_id): Path<String>,
) -> Response {
    let (themes, _) = match administered(&state, user).await {
        Ok(ok) => ok,
        Err(response) => return *response,
    };
    let id = match parse_id(&raw_id) {
        Ok(id) => id,
        Err(response) => return *response,
    };
    match themes.remove_index(id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => failure(error),
    }
}

/// `GET /api/admin/themes/store` (`FR-THEME-012`).
#[tracing::instrument(name = "http.themes.store", skip_all)]
pub(super) async fn theme_store(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    let (themes, _) = match administered(&state, user).await {
        Ok(ok) => ok,
        Err(response) => return *response,
    };
    match themes.store().await {
        Ok(view) => Json(view).into_response(),
        Err(error) => failure(error),
    }
}

/// `POST /api/admin/themes/inspect` (`FR-THEME-013`).
#[tracing::instrument(name = "http.themes.inspect", skip_all)]
pub(super) async fn inspect_theme(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    payload: Result<Json<InspectThemeRequest>, JsonRejection>,
) -> Response {
    let (themes, _) = match administered(&state, user).await {
        Ok(ok) => ok,
        Err(response) => return *response,
    };
    let Json(request) = match payload {
        Ok(json) => json,
        Err(error) => return bad_json(&error),
    };
    match themes.inspect(request).await {
        Ok(view) => Json(view).into_response(),
        Err(error) => failure(error),
    }
}

/// `POST /api/admin/themes` (`FR-THEME-013`, `FR-THEME-014`).
#[tracing::instrument(name = "http.themes.install", skip_all)]
pub(super) async fn install_theme(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    payload: Result<Json<InstallThemeRequest>, JsonRejection>,
) -> Response {
    let (themes, admin) = match administered(&state, user).await {
        Ok(ok) => ok,
        Err(response) => return *response,
    };
    let Json(request) = match payload {
        Ok(json) => json,
        Err(error) => return bad_json(&error),
    };
    match themes.install(request, Some(*admin.user_id)).await {
        Ok(view) => (StatusCode::CREATED, Json(view)).into_response(),
        Err(error) => failure(error),
    }
}

/// `PATCH /api/admin/themes/{id}` (`FR-THEME-016`).
#[tracing::instrument(name = "http.themes.update", skip_all)]
pub(super) async fn update_theme(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(raw_id): Path<String>,
    payload: Result<Json<UpdateThemeRequest>, JsonRejection>,
) -> Response {
    let (themes, _) = match administered(&state, user).await {
        Ok(ok) => ok,
        Err(response) => return *response,
    };
    let id = match parse_id(&raw_id) {
        Ok(id) => id,
        Err(response) => return *response,
    };
    let Json(request) = match payload {
        Ok(json) => json,
        Err(error) => return bad_json(&error),
    };
    match themes.update(id, request).await {
        Ok(view) => Json(view).into_response(),
        Err(error) => failure(error),
    }
}

/// `DELETE /api/admin/themes/{id}` (`FR-THEME-016`).
#[tracing::instrument(name = "http.themes.remove", skip_all)]
pub(super) async fn remove_theme(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(raw_id): Path<String>,
) -> Response {
    let (themes, _) = match administered(&state, user).await {
        Ok(ok) => ok,
        Err(response) => return *response,
    };
    let id = match parse_id(&raw_id) {
        Ok(id) => id,
        Err(response) => return *response,
    };
    match themes.remove(id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => failure(error),
    }
}

/// `POST /api/admin/themes/{id}/inspect-update` (`FR-THEME-015`).
#[tracing::instrument(name = "http.themes.inspect_update", skip_all)]
pub(super) async fn inspect_theme_update(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(raw_id): Path<String>,
    payload: Result<Json<InspectThemeUpdateRequest>, JsonRejection>,
) -> Response {
    let (themes, _) = match administered(&state, user).await {
        Ok(ok) => ok,
        Err(response) => return *response,
    };
    let id = match parse_id(&raw_id) {
        Ok(id) => id,
        Err(response) => return *response,
    };
    let Json(request) = match payload {
        Ok(json) => json,
        Err(error) => return bad_json(&error),
    };
    match themes.inspect_update(id, request).await {
        Ok(view) => Json(view).into_response(),
        Err(error) => failure(error),
    }
}

/// `POST /api/admin/themes/{id}/upgrade` (`FR-THEME-015`).
#[tracing::instrument(name = "http.themes.upgrade", skip_all)]
pub(super) async fn upgrade_theme(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    Path(raw_id): Path<String>,
    payload: Result<Json<UpgradeThemeRequest>, JsonRejection>,
) -> Response {
    let (themes, _) = match administered(&state, user).await {
        Ok(ok) => ok,
        Err(response) => return *response,
    };
    let id = match parse_id(&raw_id) {
        Ok(id) => id,
        Err(response) => return *response,
    };
    let Json(request) = match payload {
        Ok(json) => json,
        Err(error) => return bad_json(&error),
    };
    match themes.upgrade(id, request).await {
        Ok(view) => Json(view).into_response(),
        Err(error) => failure(error),
    }
}

/// `GET /api/themes/catalog` (`FR-THEME-020`).
/// Signed-in members see all enabled themes; unauthenticated visitors see only
/// the enabled workspace default theme (if any).
#[tracing::instrument(name = "http.themes.catalog", skip_all)]
pub(super) async fn theme_catalog(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    let Some(themes) = state.dependencies.themes.clone() else {
        return Json(ThemeCatalogView {
            workspace_default_id: None,
            themes: Vec::new(),
        })
        .into_response();
    };
    match themes.catalog(user.is_some()).await {
        Ok(view) => Json(view).into_response(),
        Err(error) => failure(error),
    }
}

/// `GET /api/me/appearance` (`FR-THEME-021`).
#[tracing::instrument(name = "http.themes.get_my_appearance", skip_all)]
pub(super) async fn get_my_appearance(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let Some(themes) = state.dependencies.themes.clone() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match themes.user_appearance(*user.user_id).await {
        Ok(view) => Json(view).into_response(),
        Err(error) => failure(error),
    }
}

/// `PATCH /api/me/appearance` (`FR-THEME-021`).
#[tracing::instrument(name = "http.themes.update_my_appearance", skip_all)]
pub(super) async fn update_my_appearance(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<AuthenticatedUser>>,
    payload: Result<Json<UpdateAppearanceRequest>, JsonRejection>,
) -> Response {
    let Some(Extension(user)) = user else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let Some(themes) = state.dependencies.themes.clone() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Json(request) = match payload {
        Ok(json) => json,
        Err(error) => return bad_json(&error),
    };
    match themes.update_user_appearance(*user.user_id, request).await {
        Ok(view) => Json(view).into_response(),
        Err(error) => failure(error),
    }
}
