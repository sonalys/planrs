use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::future::join_all;
use planrs_plugins::index::{
    Index as PluginIndex, IndexPlugin, IndexVersion as PluginIndexVersion, MAX_INDEX_BYTES,
};
use planrs_plugins::{
    Grant, HttpFailure, HttpMethod, HttpRequest, Transport, TransportLimits, Url,
};
use planrs_themes::{IndexTheme, IndexVersion as ThemeIndexVersion, ThemeIndex};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use uuid::Uuid;

use crate::ports::{
    error::RepositoryError,
    repositories::{StoreRepositoryRecord, StoreRepositoryStore},
};

const FETCH_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RepositoryProblem {
    pub field: String,
    pub message: String,
}

impl RepositoryProblem {
    pub fn new(field: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            field: field.into(),
            message: message.into(),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum RepositoryServiceError {
    #[error("not found")]
    NotFound,
    #[error("the request cannot be saved")]
    Invalid(Vec<RepositoryProblem>),
    #[error(transparent)]
    Storage(#[from] RepositoryError),
}

impl RepositoryServiceError {
    pub fn single(field: impl Into<String>, message: impl Into<String>) -> Self {
        Self::Invalid(vec![RepositoryProblem::new(field, message)])
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct AddRepositoryRequest {
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RepositoryView {
    pub id: Uuid,
    pub url: String,
    pub name: String,
    pub added_at: DateTime<Utc>,
    pub last_error: Option<String>,
}

impl From<StoreRepositoryRecord> for RepositoryView {
    fn from(record: StoreRepositoryRecord) -> Self {
        Self {
            id: record.id,
            url: record.url,
            name: record.name,
            added_at: record.added_at,
            last_error: record.last_error,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RepositoryStatusView {
    pub id: Uuid,
    pub url: String,
    pub name: String,
    pub description: String,
    pub added_at: DateTime<Utc>,
    pub last_error: Option<String>,
    pub plugin_count: usize,
    pub theme_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepositoryManifest {
    pub version: u32,
    pub name: String,
    pub description: String,
    pub plugins: Vec<IndexPlugin>,
    pub themes: Vec<IndexTheme>,
}

impl RepositoryManifest {
    pub fn from_json(bytes: &[u8]) -> Result<Self, String> {
        let plugin_index = PluginIndex::from_json(bytes).map_err(|error| error.to_string())?;
        let theme_index = ThemeIndex::from_json(bytes).map_err(|error| error.to_string())?;
        Ok(Self {
            version: plugin_index.version,
            name: plugin_index.name,
            description: plugin_index.description,
            plugins: plugin_index.plugins,
            themes: theme_index.themes,
        })
    }

    pub fn plugin_version(
        &self,
        id: &str,
        version: &str,
    ) -> Option<(&IndexPlugin, &PluginIndexVersion)> {
        let plugin = self.plugins.iter().find(|entry| entry.id == id)?;
        let found = plugin
            .versions
            .iter()
            .find(|entry| entry.version == version)?;
        Some((plugin, found))
    }

    pub fn theme_version(
        &self,
        id: &str,
        version: &str,
    ) -> Option<(&IndexTheme, &ThemeIndexVersion)> {
        let theme = self.themes.iter().find(|entry| entry.id == id)?;
        let found = theme
            .versions
            .iter()
            .find(|entry| entry.version == version)?;
        Some((theme, found))
    }
}

#[derive(Debug, Clone)]
pub struct FetchedRepository {
    pub record: StoreRepositoryRecord,
    pub outcome: Result<RepositoryManifest, String>,
}

pub struct Repositories {
    store: Arc<dyn StoreRepositoryStore>,
    transport: Arc<dyn Transport>,
    allow_file_urls: bool,
}

impl std::fmt::Debug for Repositories {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Repositories")
            .field("allow_file_urls", &self.allow_file_urls)
            .finish_non_exhaustive()
    }
}

impl Repositories {
    #[must_use]
    pub fn new(
        store: Arc<dyn StoreRepositoryStore>,
        transport: Arc<dyn Transport>,
        allow_file_urls: bool,
    ) -> Self {
        Self {
            store,
            transport,
            allow_file_urls,
        }
    }

    pub async fn list(&self) -> Result<Vec<RepositoryView>, RepositoryServiceError> {
        Ok(self
            .store
            .list_repositories()
            .await?
            .into_iter()
            .map(RepositoryView::from)
            .collect())
    }

    pub async fn status(&self) -> Result<Vec<RepositoryStatusView>, RepositoryServiceError> {
        let fetched = self.fetch_all().await?;
        Ok(fetched
            .into_iter()
            .map(|entry| match entry.outcome {
                Ok(manifest) => {
                    let name = if manifest.name.trim().is_empty() {
                        entry.record.name
                    } else {
                        manifest.name
                    };
                    RepositoryStatusView {
                        id: entry.record.id,
                        url: entry.record.url,
                        name,
                        description: manifest.description,
                        added_at: entry.record.added_at,
                        last_error: None,
                        plugin_count: manifest.plugins.len(),
                        theme_count: manifest.themes.len(),
                    }
                }
                Err(error) => RepositoryStatusView {
                    id: entry.record.id,
                    url: entry.record.url,
                    name: entry.record.name,
                    description: String::new(),
                    added_at: entry.record.added_at,
                    last_error: Some(error),
                    plugin_count: 0,
                    theme_count: 0,
                },
            })
            .collect())
    }

    pub async fn add(
        &self,
        request: AddRepositoryRequest,
        added_by: Option<Uuid>,
    ) -> Result<RepositoryView, RepositoryServiceError> {
        let url = request.url.trim().to_owned();
        if url.is_empty() {
            return Err(RepositoryServiceError::single(
                "url",
                "Enter a repository URL.",
            ));
        }
        let manifest = self
            .fetch_manifest(&url)
            .await
            .map_err(|message| RepositoryServiceError::single("url", message))?;
        let name = if manifest.name.trim().is_empty() {
            url.clone()
        } else {
            manifest.name.trim().to_owned()
        };
        let record = StoreRepositoryRecord {
            id: Uuid::now_v7(),
            url,
            name,
            added_by,
            added_at: Utc::now(),
            last_error: None,
        };
        match self.store.add_repository(&record).await {
            Ok(()) => Ok(record.into()),
            Err(RepositoryError::RepositoryTaken) => Err(RepositoryServiceError::single(
                "url",
                "This repository is already added.",
            )),
            Err(error) => Err(error.into()),
        }
    }

    pub async fn remove(&self, id: Uuid) -> Result<(), RepositoryServiceError> {
        if self.store.delete_repository(id).await? {
            Ok(())
        } else {
            Err(RepositoryServiceError::NotFound)
        }
    }

    pub async fn get_record(
        &self,
        id: Uuid,
    ) -> Result<Option<StoreRepositoryRecord>, RepositoryError> {
        self.store.get_repository(id).await
    }

    pub async fn fetch_all(&self) -> Result<Vec<FetchedRepository>, RepositoryError> {
        let records = self.store.list_repositories().await?;
        let fetched = join_all(
            records
                .iter()
                .map(|record| self.fetch_manifest(&record.url)),
        )
        .await;
        let mut results = Vec::with_capacity(records.len());
        for (mut record, outcome) in records.into_iter().zip(fetched) {
            match &outcome {
                Ok(manifest) => {
                    let next_name =
                        (!manifest.name.trim().is_empty()).then_some(manifest.name.trim());
                    self.store
                        .set_repository_status(record.id, next_name, None)
                        .await?;
                    if let Some(name) = next_name {
                        name.clone_into(&mut record.name);
                    }
                    record.last_error = None;
                }
                Err(error) => {
                    self.store
                        .set_repository_status(record.id, None, Some(error))
                        .await?;
                    record.last_error = Some(error.clone());
                }
            }
            results.push(FetchedRepository { record, outcome });
        }
        Ok(results)
    }

    pub async fn fetch_manifest(&self, url: &str) -> Result<RepositoryManifest, String> {
        let parsed =
            Url::parse(url).map_err(|_| "The repository URL is not a valid URL.".to_owned())?;
        let bytes = self
            .fetch_bytes(&parsed, MAX_INDEX_BYTES)
            .await
            .map_err(|why| format!("The repository cannot be read: {why}."))?;
        RepositoryManifest::from_json(&bytes)
    }

    pub async fn fetch_bytes(&self, url: &Url, max: usize) -> Result<Vec<u8>, String> {
        let bytes = match url.scheme() {
            "https" => {
                let grant = Grant::for_origin(url).ok_or("the URL names no host")?;
                let response = self
                    .transport
                    .send(
                        HttpRequest {
                            method: HttpMethod::Get,
                            url: url.clone(),
                            headers: Vec::new(),
                            body: None,
                        },
                        &grant,
                        &TransportLimits {
                            timeout: FETCH_TIMEOUT,
                            max_body_bytes: max,
                        },
                    )
                    .await
                    .map_err(|failure| match failure {
                        HttpFailure::Denied(why) | HttpFailure::Failed(why) => why,
                        HttpFailure::Timeout => "it took too long".to_owned(),
                        HttpFailure::TooLarge => format!("it is larger than {max} bytes"),
                    })?;
                if !(200..300).contains(&response.status) {
                    return Err(format!("the server answered {}", response.status));
                }
                response.body
            }
            "file" if self.allow_file_urls => {
                let path = url
                    .to_file_path()
                    .map_err(|()| "the URL is not a file path".to_owned())?;
                let file = tokio::fs::File::open(&path)
                    .await
                    .map_err(|_| "the file cannot be read".to_owned())?;
                let mut buf = Vec::new();
                file.take((max.saturating_add(1)) as u64)
                    .read_to_end(&mut buf)
                    .await
                    .map_err(|_| "the file cannot be read".to_owned())?;
                buf
            }
            "file" => {
                return Err(
                    "a file: URL is read only when PLANRS_FILE_REPOSITORIES is on".to_owned(),
                );
            }
            _ => return Err("only https:// repository URLs are supported".to_owned()),
        };
        if bytes.len() > max {
            return Err(format!("it is larger than {max} bytes"));
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::RepositoryManifest;

    #[test]
    fn unified_manifest_validates_both_plugins_and_themes() {
        let valid = br#"{
            "version": 1,
            "name": "Unified",
            "description": "Both sections",
            "plugins": [],
            "themes": []
        }"#;
        let parsed = RepositoryManifest::from_json(valid).expect("empty unified repo is valid");
        assert_eq!(parsed.name, "Unified");
        assert!(parsed.plugins.is_empty());
        assert!(parsed.themes.is_empty());

        let bad_theme = br#"{
            "version": 1,
            "name": "Bad Theme",
            "plugins": [],
            "themes": [{ "id": "broken" }]
        }"#;
        assert!(RepositoryManifest::from_json(bad_theme).is_err());

        let bad_plugin = br#"{
            "version": 1,
            "name": "Bad Plugin",
            "plugins": [{ "id": "broken" }],
            "themes": []
        }"#;
        assert!(RepositoryManifest::from_json(bad_plugin).is_err());
    }
}
