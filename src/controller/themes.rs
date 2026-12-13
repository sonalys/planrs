//! GraphQL administrator operations for workspace themes and signed Theme Store
//! (`themes.spec.md`, `FR-GRAPHQL-065`, DR-0105, DR-0111).

use super::error::{ApiOpError, INTERNAL_ERROR_MESSAGE};
use super::groups::require_admin;
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::services::themes::{
    AddThemeIndexRequest, InspectThemeRequest, InspectThemeUpdateRequest, InstallThemeRequest,
    ThemeError, Themes, UpdateThemeRequest, UpgradeThemeRequest,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::sync::Arc;
use uuid::Uuid;

async fn administered<'a>(
    state: &AppState,
    user: Option<&'a AuthenticatedUser>,
) -> Result<(Arc<Themes>, &'a AuthenticatedUser), ApiOpError> {
    let admin = require_admin(state, user).await?;
    let Some(themes) = state.dependencies.themes.clone() else {
        return Err(ApiOpError::NotFound(
            "Themes are not configured.".to_string(),
        ));
    };
    Ok((themes, admin))
}

pub(super) fn theme_error(error: ThemeError) -> ApiOpError {
    match error {
        ThemeError::NotFound => {
            ApiOpError::NotFound("There is no such theme installation or store source.".to_string())
        }
        ThemeError::Invalid(problems) => {
            let message = problems
                .iter()
                .map(|problem| problem.message.as_str())
                .collect::<Vec<_>>()
                .join(" ");
            let message = if message.is_empty() {
                "Theme validation failed.".to_string()
            } else {
                message
            };
            ApiOpError::Problems {
                message,
                problems: problems
                    .into_iter()
                    .map(|problem| (problem.field, problem.message))
                    .collect(),
            }
        }
        ThemeError::Storage(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "A theme request failed in the store"
            );
            ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string())
        }
    }
}

fn parse_uuid(raw: &str) -> Result<Uuid, ApiOpError> {
    Uuid::parse_str(raw).map_err(|_| theme_error(ThemeError::NotFound))
}

fn parse_json<T: DeserializeOwned>(raw: &str) -> Result<T, ApiOpError> {
    serde_json::from_str(raw).map_err(|error| ApiOpError::BadRequest(error.to_string()))
}

fn to_json<T: Serialize>(result: Result<T, ThemeError>) -> Result<String, ApiOpError> {
    let view = result.map_err(theme_error)?;
    serde_json::to_string(&view).map_err(|error| {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to serialize theme response"
        );
        ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string())
    })
}

pub(super) async fn admin_themes_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
) -> Result<String, ApiOpError> {
    let (themes, _) = administered(state, user).await?;
    to_json(themes.installations().await)
}

pub(super) async fn admin_theme_indexes_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
) -> Result<String, ApiOpError> {
    let (themes, _) = administered(state, user).await?;
    to_json(themes.indexes().await)
}

pub(super) async fn admin_theme_store_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
) -> Result<String, ApiOpError> {
    let (themes, _) = administered(state, user).await?;
    to_json(themes.store().await)
}

pub(super) async fn add_theme_index_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    url: String,
) -> Result<String, ApiOpError> {
    let (themes, admin) = administered(state, user).await?;
    to_json(
        themes
            .add_index(AddThemeIndexRequest { url }, Some(*admin.user_id))
            .await,
    )
}

pub(super) async fn remove_theme_index_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    raw_id: &str,
) -> Result<bool, ApiOpError> {
    let (themes, _) = administered(state, user).await?;
    let id = parse_uuid(raw_id)?;
    themes.remove_index(id).await.map_err(theme_error)?;
    Ok(true)
}

pub(super) async fn inspect_theme_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    input_json: &str,
) -> Result<String, ApiOpError> {
    let (themes, _) = administered(state, user).await?;
    let request: InspectThemeRequest = parse_json(input_json)?;
    to_json(themes.inspect(request).await)
}

pub(super) async fn install_theme_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    input_json: &str,
) -> Result<String, ApiOpError> {
    let (themes, admin) = administered(state, user).await?;
    let request: InstallThemeRequest = parse_json(input_json)?;
    to_json(themes.install(request, Some(*admin.user_id)).await)
}

pub(super) async fn update_theme_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    raw_id: &str,
    patch_json: &str,
) -> Result<String, ApiOpError> {
    let (themes, _) = administered(state, user).await?;
    let id = parse_uuid(raw_id)?;
    let request: UpdateThemeRequest = parse_json(patch_json)?;
    to_json(themes.update(id, request).await)
}

pub(super) async fn remove_theme_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    raw_id: &str,
) -> Result<bool, ApiOpError> {
    let (themes, _) = administered(state, user).await?;
    let id = parse_uuid(raw_id)?;
    themes.remove(id).await.map_err(theme_error)?;
    Ok(true)
}

pub(super) async fn inspect_theme_update_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    raw_id: &str,
    input_json: &str,
) -> Result<String, ApiOpError> {
    let (themes, _) = administered(state, user).await?;
    let id = parse_uuid(raw_id)?;
    let request: InspectThemeUpdateRequest = parse_json(input_json)?;
    to_json(themes.inspect_update(id, request).await)
}

pub(super) async fn upgrade_theme_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    raw_id: &str,
    input_json: &str,
) -> Result<String, ApiOpError> {
    let (themes, _) = administered(state, user).await?;
    let id = parse_uuid(raw_id)?;
    let request: UpgradeThemeRequest = parse_json(input_json)?;
    to_json(themes.upgrade(id, request).await)
}
