use super::error::{ApiOpError, INTERNAL_ERROR_MESSAGE};
use super::groups::require_admin;
use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::services::repositories::{AddRepositoryRequest, Repositories, RepositoryServiceError};
use serde::Serialize;
use std::sync::Arc;
use uuid::Uuid;

async fn administered<'a>(
    state: &AppState,
    user: Option<&'a AuthenticatedUser>,
) -> Result<(Arc<Repositories>, &'a AuthenticatedUser), ApiOpError> {
    let admin = require_admin(state, user).await?;
    let Some(repositories) = state.dependencies.repositories.clone() else {
        return Err(ApiOpError::NotFound(
            "Repositories are not configured.".to_string(),
        ));
    };
    Ok((repositories, admin))
}

fn repository_error(error: RepositoryServiceError) -> ApiOpError {
    match error {
        RepositoryServiceError::NotFound => {
            ApiOpError::NotFound("There is no such repository.".to_string())
        }
        RepositoryServiceError::Invalid(problems) => {
            let message = problems
                .iter()
                .map(|problem| problem.message.as_str())
                .collect::<Vec<_>>()
                .join("; ");
            let message = if message.is_empty() {
                "Repository validation failed.".to_string()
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
        RepositoryServiceError::Storage(error) => {
            tracing::error!(
                error = &error as &dyn std::error::Error,
                "A repository request failed in the store"
            );
            ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string())
        }
    }
}

fn parse_uuid(raw: &str) -> Result<Uuid, ApiOpError> {
    Uuid::parse_str(raw).map_err(|_| repository_error(RepositoryServiceError::NotFound))
}

fn to_json<T: Serialize>(result: Result<T, RepositoryServiceError>) -> Result<String, ApiOpError> {
    let view = result.map_err(repository_error)?;
    serde_json::to_string(&view).map_err(|error| {
        tracing::error!(
            error = &error as &dyn std::error::Error,
            "Failed to serialize repository response"
        );
        ApiOpError::Internal(INTERNAL_ERROR_MESSAGE.to_string())
    })
}

pub(super) async fn admin_repositories_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
) -> Result<String, ApiOpError> {
    let (repositories, _) = administered(state, user).await?;
    to_json(repositories.list().await)
}

pub(super) async fn admin_repositories_status_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
) -> Result<String, ApiOpError> {
    let (repositories, _) = administered(state, user).await?;
    to_json(repositories.status().await)
}

pub(super) async fn add_repository_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    url: String,
) -> Result<String, ApiOpError> {
    let (repositories, admin) = administered(state, user).await?;
    to_json(
        repositories
            .add(AddRepositoryRequest { url }, Some(admin.user_id.as_uuid()))
            .await,
    )
}

pub(super) async fn remove_repository_op(
    state: &AppState,
    user: Option<&AuthenticatedUser>,
    raw_id: &str,
) -> Result<bool, ApiOpError> {
    let (repositories, _) = administered(state, user).await?;
    let id = parse_uuid(raw_id)?;
    repositories.remove(id).await.map_err(repository_error)?;
    Ok(true)
}
