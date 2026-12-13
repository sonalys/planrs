//! Plugin GraphQL operations (`plugins.spec.md`, `FR-GRAPHQL-064`, DR-0072, DR-0111).
//!
//! Thin: each operation checks administrator capability and translates GraphQL
//! JSON payloads to calls on [`Plugins`] and its view back. When `PLANRS_PLUGINS`
//! is not `on`, every administrator operation answers `PLUGINS_OFF`
//! (`FR-PLUGIN-001`).

use super::error::{ApiOpError, INTERNAL_ERROR_MESSAGE};
use super::groups::require_admin;
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::services::plugins::{
    AddIndexRequest, InspectRequest, InspectUpdateRequest, InstallRequest, LogsRequest,
    PluginError, Plugins, UpdateRequest, UpgradeRequest,
};
use planrs_plugins::LogLevel;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::json;
use std::sync::Arc;
use uuid::Uuid;

/// The log lines a page gives unless asked for another number (`FR-PLUGIN-064`).
const DEFAULT_LOG_PAGE: usize = 200;

async fn administered<'a>(
    state: &AppState,
    user: Option<&'a AuthenticatedUser>,
) -> Result<(Arc<Plugins>, &'a AuthenticatedUser), ApiOpError> {
    let Some(plugins) = state.dependencies.plugins.clone() else {
        return Err(ApiOpError::PluginsOff);
    };
    let user = require_admin(state, user).await?;
    Ok((plugins, user))
}

pub(super) fn plugin_error(error: PluginError) -> ApiOpError {
    match error {
        PluginError::NotFound => {
            ApiOpError::NotFound("There is no such plugin installation or index.".to_string())
        }
        PluginError::Invalid(problems) => {
            let message = problems
                .iter()
                .map(|problem| problem.message.as_str())
                .collect::<Vec<_>>()
                .join("; ");
            let message = if message.is_empty() {
                "Plugin validation failed.".to_string()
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
        PluginError::Storage(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "A plugin request failed in the store"
            );
            ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string())
        }
    }
}

fn parse_uuid(text: &str) -> Result<Uuid, ApiOpError> {
    Uuid::parse_str(text).map_err(|_| {
        ApiOpError::NotFound("There is no such plugin installation or index.".to_string())
    })
}

fn parse_json<T: DeserializeOwned>(raw: &str) -> Result<T, ApiOpError> {
    serde_json::from_str(raw).map_err(|error| ApiOpError::BadRequest(error.to_string()))
}

fn to_json<T: Serialize>(result: Result<T, PluginError>) -> Result<String, ApiOpError> {
    let view = result.map_err(plugin_error)?;
    serde_json::to_string(&view).map_err(|error| {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to serialize plugin response"
        );
        ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string())
    })
}

fn to_done(result: Result<(), PluginError>) -> Result<bool, ApiOpError> {
    result.map_err(plugin_error)?;
    Ok(true)
}

pub(super) async fn admin_plugins_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
) -> Result<String, ApiOpError> {
    let (plugins, _) = administered(state, user).await?;
    to_json(plugins.installations().await)
}

pub(super) async fn admin_plugin_indexes_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
) -> Result<String, ApiOpError> {
    let (plugins, _) = administered(state, user).await?;
    to_json(plugins.indexes().await)
}

pub(super) async fn admin_plugin_store_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
) -> Result<String, ApiOpError> {
    let (plugins, _) = administered(state, user).await?;
    to_json(plugins.store().await)
}

pub(super) async fn admin_plugin_logs_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    installation: &str,
    after: Option<&str>,
    before: Option<&str>,
    level: Option<&str>,
    limit: Option<i32>,
) -> Result<String, ApiOpError> {
    const BAD_QUERY: &str =
        "Ask with after, before, and limit as numbers and level as debug, info, warn, or error.";
    let (plugins, _) = administered(state, user).await?;
    let installation = parse_uuid(installation)?;
    let parse_i64 = |raw: Option<&str>| -> Result<Option<i64>, ApiOpError> {
        raw.map(|value| {
            value
                .trim()
                .parse::<i64>()
                .map_err(|_| ApiOpError::BadRequest(BAD_QUERY.to_string()))
        })
        .transpose()
    };
    let parsed_level = level
        .map(|raw| {
            serde_json::from_value::<LogLevel>(json!(raw))
                .map_err(|_| ApiOpError::BadRequest(BAD_QUERY.to_string()))
        })
        .transpose()?;
    let parsed_limit = match limit {
        Some(value) => Some(
            usize::try_from(value).map_err(|_| ApiOpError::BadRequest(BAD_QUERY.to_string()))?,
        ),
        None => Some(DEFAULT_LOG_PAGE),
    };
    let request = LogsRequest {
        after: parse_i64(after)?,
        before: parse_i64(before)?,
        level: parsed_level,
        limit: parsed_limit,
    };
    let lines = plugins
        .logs(installation, request)
        .await
        .map_err(plugin_error)?;
    serde_json::to_string(&json!({ "lines": lines })).map_err(|error| {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to serialize plugin logs"
        );
        ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string())
    })
}

pub(super) async fn add_plugin_index_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    input_json: &str,
) -> Result<String, ApiOpError> {
    let (plugins, user) = administered(state, user).await?;
    let request: AddIndexRequest = parse_json(input_json)?;
    to_json(
        plugins
            .add_index(request, Some(user.user_id.as_uuid()))
            .await,
    )
}

pub(super) async fn remove_plugin_index_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    index: &str,
) -> Result<bool, ApiOpError> {
    let (plugins, _) = administered(state, user).await?;
    let index = parse_uuid(index)?;
    to_done(plugins.remove_index(index).await)
}

pub(super) async fn inspect_plugin_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    input_json: &str,
) -> Result<String, ApiOpError> {
    let (plugins, _) = administered(state, user).await?;
    let request: InspectRequest = parse_json(input_json)?;
    to_json(plugins.inspect(request).await)
}

pub(super) async fn install_plugin_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    input_json: &str,
) -> Result<String, ApiOpError> {
    let (plugins, user) = administered(state, user).await?;
    let request: InstallRequest = parse_json(input_json)?;
    to_json(plugins.install(request, Some(user.user_id.as_uuid())).await)
}

pub(super) async fn update_plugin_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    installation: &str,
    patch_json: &str,
) -> Result<String, ApiOpError> {
    let (plugins, _) = administered(state, user).await?;
    let installation = parse_uuid(installation)?;
    let request: UpdateRequest = parse_json(patch_json)?;
    to_json(plugins.update(installation, request).await)
}

pub(super) async fn remove_plugin_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    installation: &str,
) -> Result<bool, ApiOpError> {
    let (plugins, _) = administered(state, user).await?;
    let installation = parse_uuid(installation)?;
    to_done(plugins.remove(installation).await)
}

pub(super) async fn inspect_plugin_update_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    installation: &str,
    input_json: &str,
) -> Result<String, ApiOpError> {
    let (plugins, _) = administered(state, user).await?;
    let installation = parse_uuid(installation)?;
    let request: InspectUpdateRequest = parse_json(input_json)?;
    to_json(plugins.inspect_update(installation, request).await)
}

pub(super) async fn upgrade_plugin_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    installation: &str,
    input_json: &str,
) -> Result<String, ApiOpError> {
    let (plugins, _) = administered(state, user).await?;
    let installation = parse_uuid(installation)?;
    let request: UpgradeRequest = parse_json(input_json)?;
    to_json(plugins.upgrade(installation, request).await)
}

pub(super) async fn restart_plugin_background_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    installation: &str,
) -> Result<String, ApiOpError> {
    let (plugins, _) = administered(state, user).await?;
    let installation = parse_uuid(installation)?;
    to_json(plugins.restart_background(installation).await)
}

pub(super) async fn clear_plugin_storage_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    installation: &str,
) -> Result<bool, ApiOpError> {
    let (plugins, _) = administered(state, user).await?;
    let installation = parse_uuid(installation)?;
    to_done(plugins.clear_storage(installation).await)
}
