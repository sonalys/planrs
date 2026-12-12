//! Theme Store index fetching, ed25519 signature verification, TOFU key
//! pinning, update detection, inspection, installation, direct JSON import,
//! and in-place upgrades (DR-0105, `FR-THEME-011`–`016`, `NFR-THEME-003`).

use std::time::Duration;

use futures_util::future::join_all;
use planrs_plugins::{Grant, HttpFailure, HttpMethod, HttpRequest, TransportLimits, Url};
use planrs_themes::version::{compare_versions, is_major_bump, is_newer_version};
use planrs_themes::{
    IndexVersion, MAX_INDEX_BYTES, MAX_THEME_BYTES, SUPPORTED_SCHEMAS, ThemeIndex, ThemeProblem,
    audit_theme_contrast, diff_theme_installation, key_fingerprint, parse_and_validate_theme,
    resolve_artifact_url, sha256_hex, verify_artifact, verifying_key,
};
use tokio::io::AsyncReadExt;
use uuid::Uuid;

use super::{
    AddThemeIndexRequest, AvailableThemeUpdateView, InspectThemeRequest, InspectThemeUpdateRequest,
    InspectThemeUpdateView, InspectThemeView, InstallThemeRequest, MAX_NAME_CHARS, ThemeError,
    ThemeIndexView, ThemeInstallationView, ThemeInstallationsView, ThemeStoreIndexView,
    ThemeStoreInstalledView, ThemeStoreThemeView, ThemeStoreVersionView, ThemeStoreView, Themes,
    UpdateThemeRequest, UpgradeThemeRequest,
};
use crate::ports::themes::{
    NewThemeInstallation, ThemeInstallation, ThemeInstallationPatch, UpgradeThemeInstallation,
};

const FETCH_TIMEOUT: Duration = Duration::from_secs(30);

fn validate_display_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Enter a display name for this theme.".to_owned());
    }
    if trimmed.chars().count() > MAX_NAME_CHARS {
        return Err(format!(
            "A display name is at most {MAX_NAME_CHARS} characters."
        ));
    }
    if trimmed.chars().any(char::is_control) {
        return Err("A display name cannot contain control characters.".to_owned());
    }
    Ok(trimmed.to_owned())
}

enum Download {
    File {
        bytes: Vec<u8>,
        sha256: String,
        public_key: String,
        schema: String,
    },
    Refused {
        sha256: String,
        public_key: String,
        problem: ThemeProblem,
    },
}

impl Themes {
    /// Lists all configured theme store sources (`FR-THEME-011`).
    pub async fn indexes(&self) -> Result<Vec<ThemeIndexView>, ThemeError> {
        Ok(self
            .repository
            .list_indexes()
            .await?
            .into_iter()
            .map(ThemeIndexView::from)
            .collect())
    }

    /// Adds a URL-only theme store source after fetching and validating its
    /// format-v1 JSON (`FR-THEME-011`).
    pub async fn add_index(
        &self,
        request: AddThemeIndexRequest,
        added_by: Option<Uuid>,
    ) -> Result<ThemeIndexView, ThemeError> {
        let url = request.url.trim();
        if url.is_empty() {
            return Err(ThemeError::single("url", "Enter a theme store URL."));
        }
        let parsed = self
            .fetch_index(url)
            .await
            .map_err(|p| ThemeError::Invalid(vec![p]))?;
        let name = if parsed.name.trim().is_empty() {
            url.to_owned()
        } else {
            parsed.name.trim().to_owned()
        };
        let record = self
            .repository
            .add_index(Uuid::now_v7(), url, &name, added_by)
            .await?;
        Ok(ThemeIndexView::from(record))
    }

    /// Removes a theme store source while preserving installed themes (`FR-THEME-011`).
    pub async fn remove_index(&self, id: Uuid) -> Result<(), ThemeError> {
        if self.repository.delete_index(id).await? {
            Ok(())
        } else {
            Err(ThemeError::NotFound)
        }
    }

    /// Lists all installed workspace themes (`FR-THEME-016`).
    pub async fn installations(&self) -> Result<ThemeInstallationsView, ThemeError> {
        let installations = self
            .repository
            .list_installations()
            .await?
            .into_iter()
            .map(ThemeInstallationView::from)
            .collect();
        Ok(ThemeInstallationsView { installations })
    }

    /// Fetches all configured theme store indexes in parallel and checks
    /// installed store themes for newer `SemVer` releases (`FR-THEME-012`).
    pub async fn store(&self) -> Result<ThemeStoreView, ThemeError> {
        let records = self.repository.list_indexes().await?;
        let installations = self.repository.list_installations().await?;

        let fetches = records.iter().map(|record| async move {
            match self.fetch_index(&record.url).await {
                Ok(index) => {
                    let next_name = if index.name.trim().is_empty() {
                        None
                    } else {
                        Some(index.name.trim())
                    };
                    let _ = self
                        .repository
                        .set_index_status(record.id, next_name, None)
                        .await;
                    (record, Ok(index))
                }
                Err(problem) => {
                    let _ = self
                        .repository
                        .set_index_status(record.id, None, Some(&problem.message))
                        .await;
                    (record, Err(problem.message))
                }
            }
        });
        let results = join_all(fetches).await;

        let mut loaded_indexes = Vec::new();
        let mut index_views = Vec::with_capacity(results.len());
        for (record, outcome) in results {
            match outcome {
                Ok(index) => {
                    let themes = index
                        .themes
                        .iter()
                        .map(|entry| {
                            let installed = installations
                                .iter()
                                .filter(|inst| inst.theme_id == entry.id)
                                .map(|inst| ThemeStoreInstalledView {
                                    id: inst.id,
                                    name: inst.name.clone(),
                                })
                                .collect();
                            let fp = key_fingerprint(&entry.public_key).unwrap_or_default();
                            let mut versions: Vec<ThemeStoreVersionView> = entry
                                .versions
                                .iter()
                                .map(|v| ThemeStoreVersionView {
                                    version: v.version.clone(),
                                    sha256: v.sha256.clone(),
                                    size: v.size,
                                    schema: v.schema.clone(),
                                    signature: v.signature.clone(),
                                })
                                .collect();
                            versions.sort_by(|a, b| compare_versions(&b.version, &a.version));
                            ThemeStoreThemeView {
                                id: entry.id.clone(),
                                name: entry.name.clone(),
                                summary: entry.summary.clone(),
                                publisher: entry.publisher.clone(),
                                homepage: entry.homepage.clone(),
                                license: entry.license.clone(),
                                public_key: entry.public_key.clone(),
                                public_key_fingerprint: fp,
                                icon: entry.icon.clone(),
                                schemes: entry.schemes,
                                tags: entry.tags.clone(),
                                preview: entry.preview.clone(),
                                versions,
                                installed,
                            }
                        })
                        .collect();
                    let name = if index.name.trim().is_empty() {
                        record.name.clone()
                    } else {
                        index.name.clone()
                    };
                    index_views.push(ThemeStoreIndexView {
                        id: record.id,
                        url: record.url.clone(),
                        name: name.clone(),
                        description: index.description.clone(),
                        error: None,
                        themes,
                    });
                    loaded_indexes.push((record.id, name, index));
                }
                Err(error) => {
                    index_views.push(ThemeStoreIndexView {
                        id: record.id,
                        url: record.url.clone(),
                        name: record.name.clone(),
                        description: String::new(),
                        error: Some(error),
                        themes: Vec::new(),
                    });
                }
            }
        }

        let updates = detect_updates(&installations, &loaded_indexes);
        Ok(ThemeStoreView {
            indexes: index_views,
            updates,
        })
    }

    /// Downloads, verifies, and audits a store theme version without installing
    /// it (`FR-THEME-013`).
    pub async fn inspect(
        &self,
        request: InspectThemeRequest,
    ) -> Result<InspectThemeView, ThemeError> {
        let download = self
            .download_and_verify(
                request.index_id,
                &request.theme_id,
                &request.version,
                None,
                request.expected_public_key.as_deref(),
            )
            .await?;

        match download {
            Download::Refused {
                sha256,
                public_key,
                problem,
            } => Ok(InspectThemeView {
                sha256,
                public_key_fingerprint: key_fingerprint(&public_key).unwrap_or_default(),
                public_key,
                signature_verified: false,
                manifest: None,
                preview: None,
                contrast: None,
                problems: vec![problem],
            }),
            Download::File {
                bytes,
                sha256,
                public_key,
                schema,
            } => {
                let fp = key_fingerprint(&public_key).unwrap_or_default();
                match parse_and_validate_theme(&bytes, true) {
                    Ok(manifest) => {
                        let mut problems = Vec::new();
                        if manifest.schema != schema {
                            problems.push(ThemeProblem {
                                field: "schema".to_owned(),
                                message: format!(
                                    "Theme manifest schema `{}` does not match index schema `{schema}`.",
                                    manifest.schema
                                ),
                            });
                        }
                        if manifest.id != request.theme_id {
                            problems.push(ThemeProblem {
                                field: "theme_id".to_owned(),
                                message: format!(
                                    "Theme manifest id `{}` does not match index id `{}`.",
                                    manifest.id, request.theme_id
                                ),
                            });
                        }
                        if manifest.version != request.version {
                            problems.push(ThemeProblem {
                                field: "version".to_owned(),
                                message: format!(
                                    "Theme manifest version `{}` does not match index version `{}`.",
                                    manifest.version, request.version
                                ),
                            });
                        }
                        if manifest.public_key.trim() != public_key.trim() {
                            problems.push(ThemeProblem {
                                field: "public_key".to_owned(),
                                message: "Theme manifest public key does not match the store index entry."
                                    .to_owned(),
                            });
                        }
                        let preview = manifest.preview();
                        let contrast = audit_theme_contrast(&manifest);
                        Ok(InspectThemeView {
                            sha256,
                            public_key,
                            public_key_fingerprint: fp,
                            signature_verified: true,
                            manifest: Some(manifest),
                            preview: Some(preview),
                            contrast: Some(contrast),
                            problems,
                        })
                    }
                    Err(validation_problems) => Ok(InspectThemeView {
                        sha256,
                        public_key,
                        public_key_fingerprint: fp,
                        signature_verified: true,
                        manifest: None,
                        preview: None,
                        contrast: None,
                        problems: validation_problems,
                    }),
                }
            }
        }
    }

    /// Installs either a signed store theme (`FR-THEME-013`) or a directly
    /// uploaded `.planrstheme.json` manifest (`FR-THEME-014`).
    pub async fn install(
        &self,
        request: InstallThemeRequest,
        created_by: Option<Uuid>,
    ) -> Result<ThemeInstallationView, ThemeError> {
        if let Some(manifest) = request.manifest {
            let bytes = serde_json::to_vec(&manifest).map_err(|error| {
                ThemeError::single("manifest", format!("Invalid theme JSON: {error}"))
            })?;
            let validated = parse_and_validate_theme(&bytes, false).map_err(ThemeError::Invalid)?;
            let name = match request.name.as_deref() {
                Some(raw) => {
                    validate_display_name(raw).map_err(|msg| ThemeError::single("name", msg))?
                }
                None => validate_display_name(&validated.name)
                    .map_err(|msg| ThemeError::single("name", msg))?,
            };
            let sha256 = sha256_hex(&bytes);
            let inst = self
                .repository
                .create_installation(NewThemeInstallation {
                    id: Uuid::now_v7(),
                    name,
                    index_id: None,
                    theme_id: validated.id.clone(),
                    version: validated.version.clone(),
                    artifact_sha256: sha256,
                    artifact_bytes: bytes,
                    public_key: None,
                    manifest: validated,
                    enabled: request.enabled,
                    is_workspace_default: request.is_workspace_default,
                    created_by,
                })
                .await?;
            return Ok(ThemeInstallationView::from(inst));
        }

        let (Some(index_id), Some(theme_id), Some(version)) =
            (request.index_id, request.theme_id, request.version)
        else {
            return Err(ThemeError::single(
                "theme",
                "Provide either a store theme (index_id, theme_id, version) or a theme manifest.",
            ));
        };

        let download = self
            .download_and_verify(
                index_id,
                &theme_id,
                &version,
                None,
                request.expected_public_key.as_deref(),
            )
            .await?;

        let (bytes, sha256, public_key, index_schema) = match download {
            Download::File {
                bytes,
                sha256,
                public_key,
                schema,
            } => (bytes, sha256, public_key, schema),
            Download::Refused { problem, .. } => {
                return Err(ThemeError::Invalid(vec![problem]));
            }
        };

        let manifest = parse_and_validate_theme(&bytes, true).map_err(ThemeError::Invalid)?;
        if manifest.schema != index_schema {
            return Err(ThemeError::single(
                "schema",
                format!(
                    "Manifest schema `{}` does not match index schema `{index_schema}`.",
                    manifest.schema
                ),
            ));
        }
        if manifest.id != theme_id {
            return Err(ThemeError::single(
                "theme_id",
                format!(
                    "Manifest id `{}` does not match index id `{theme_id}`.",
                    manifest.id
                ),
            ));
        }
        if manifest.version != version {
            return Err(ThemeError::single(
                "version",
                format!(
                    "Manifest version `{}` does not match index version `{version}`.",
                    manifest.version
                ),
            ));
        }
        if manifest.public_key.trim() != public_key.trim() {
            return Err(ThemeError::single(
                "public_key",
                "Manifest public key does not match the store index entry.",
            ));
        }

        let name = match request.name.as_deref() {
            Some(raw) => {
                validate_display_name(raw).map_err(|msg| ThemeError::single("name", msg))?
            }
            None => validate_display_name(&manifest.name)
                .map_err(|msg| ThemeError::single("name", msg))?,
        };

        let inst = self
            .repository
            .create_installation(NewThemeInstallation {
                id: Uuid::now_v7(),
                name,
                index_id: Some(index_id),
                theme_id: manifest.id.clone(),
                version: manifest.version.clone(),
                artifact_sha256: sha256,
                artifact_bytes: bytes,
                public_key: Some(public_key),
                manifest,
                enabled: request.enabled,
                is_workspace_default: request.is_workspace_default,
                created_by,
            })
            .await?;
        Ok(ThemeInstallationView::from(inst))
    }

    /// Inspects a candidate store upgrade against an existing installation's
    /// pinned developer key and computes a compatibility diff (`FR-THEME-015`).
    pub async fn inspect_update(
        &self,
        id: Uuid,
        request: InspectThemeUpdateRequest,
    ) -> Result<InspectThemeUpdateView, ThemeError> {
        let Some(existing) = self.repository.get_installation(id).await? else {
            return Err(ThemeError::NotFound);
        };
        let Some(pinned_key) = existing.public_key.as_deref() else {
            return Err(ThemeError::single(
                "version",
                "Locally imported themes cannot be upgraded from a store index.",
            ));
        };

        let download = self
            .download_and_verify(
                request.index_id,
                &existing.theme_id,
                &request.version,
                Some(pinned_key),
                None,
            )
            .await?;

        match download {
            Download::Refused {
                sha256,
                public_key,
                problem,
            } => Ok(InspectThemeUpdateView {
                sha256,
                public_key_fingerprint: key_fingerprint(&public_key).unwrap_or_default(),
                public_key,
                signature_verified: false,
                manifest: None,
                preview: None,
                contrast: None,
                compatibility: None,
                problems: vec![problem],
            }),
            Download::File {
                bytes,
                sha256,
                public_key,
                schema,
            } => {
                let fp = key_fingerprint(&public_key).unwrap_or_default();
                match parse_and_validate_theme(&bytes, true) {
                    Ok(candidate) => {
                        let mut problems = Vec::new();
                        if candidate.schema != schema {
                            problems.push(ThemeProblem {
                                field: "schema".to_owned(),
                                message: format!(
                                    "Candidate schema `{}` does not match index schema `{schema}`.",
                                    candidate.schema
                                ),
                            });
                        }
                        if candidate.id != existing.theme_id {
                            problems.push(ThemeProblem {
                                field: "theme_id".to_owned(),
                                message: format!(
                                    "Candidate manifest id `{}` does not match `{}`.",
                                    candidate.id, existing.theme_id
                                ),
                            });
                        }
                        if candidate.version != request.version {
                            problems.push(ThemeProblem {
                                field: "version".to_owned(),
                                message: format!(
                                    "Candidate version `{}` does not match `{}`.",
                                    candidate.version, request.version
                                ),
                            });
                        }
                        if candidate.public_key.trim() != pinned_key.trim() {
                            problems.push(ThemeProblem {
                                field: "public_key".to_owned(),
                                message: "Candidate public key does not match the installation's pinned developer key."
                                    .to_owned(),
                            });
                        }
                        let preview = candidate.preview();
                        let contrast = audit_theme_contrast(&candidate);
                        let compat = diff_theme_installation(&existing.manifest, &candidate);
                        Ok(InspectThemeUpdateView {
                            sha256,
                            public_key,
                            public_key_fingerprint: fp,
                            signature_verified: true,
                            manifest: Some(candidate),
                            preview: Some(preview),
                            contrast: Some(contrast),
                            compatibility: Some(compat),
                            problems,
                        })
                    }
                    Err(validation_problems) => Ok(InspectThemeUpdateView {
                        sha256,
                        public_key,
                        public_key_fingerprint: fp,
                        signature_verified: true,
                        manifest: None,
                        preview: None,
                        contrast: None,
                        compatibility: None,
                        problems: validation_problems,
                    }),
                }
            }
        }
    }

    /// Upgrades a store theme installation in place (`FR-THEME-015`).
    pub async fn upgrade(
        &self,
        id: Uuid,
        request: UpgradeThemeRequest,
    ) -> Result<ThemeInstallationView, ThemeError> {
        let Some(existing) = self.repository.get_installation(id).await? else {
            return Err(ThemeError::NotFound);
        };
        let Some(pinned_key) = existing.public_key.as_deref() else {
            return Err(ThemeError::single(
                "version",
                "Locally imported themes cannot be upgraded from a store index.",
            ));
        };

        let download = self
            .download_and_verify(
                request.index_id,
                &existing.theme_id,
                &request.version,
                Some(pinned_key),
                None,
            )
            .await?;

        let (bytes, sha256, _public_key, index_schema) = match download {
            Download::File {
                bytes,
                sha256,
                public_key,
                schema,
            } => (bytes, sha256, public_key, schema),
            Download::Refused { problem, .. } => {
                return Err(ThemeError::Invalid(vec![problem]));
            }
        };

        let candidate = parse_and_validate_theme(&bytes, true).map_err(ThemeError::Invalid)?;
        if candidate.schema != index_schema {
            return Err(ThemeError::single(
                "schema",
                format!(
                    "Candidate schema `{}` does not match index schema `{index_schema}`.",
                    candidate.schema
                ),
            ));
        }
        if candidate.id != existing.theme_id || candidate.public_key.trim() != pinned_key.trim() {
            return Err(ThemeError::single(
                "public_key",
                "Candidate manifest does not match the installed theme's identity and pinned key.",
            ));
        }
        if candidate.version != request.version {
            return Err(ThemeError::single(
                "version",
                format!(
                    "Candidate version `{}` does not match `{}`.",
                    candidate.version, request.version
                ),
            ));
        }

        let compat = diff_theme_installation(&existing.manifest, &candidate);
        if compat.has_breaking && !request.acknowledge_breaking {
            return Err(ThemeError::single(
                "acknowledge_breaking",
                "This theme update includes breaking changes and requires explicit acknowledgement.",
            ));
        }

        let Some(updated) = self
            .repository
            .upgrade_installation(UpgradeThemeInstallation {
                id,
                index_id: Some(request.index_id),
                version: candidate.version.clone(),
                artifact_sha256: sha256,
                artifact_bytes: bytes,
                manifest: candidate,
            })
            .await?
        else {
            return Err(ThemeError::NotFound);
        };
        let _ = self.repository.delete_unreferenced_artifacts().await;
        Ok(ThemeInstallationView::from(updated))
    }

    /// Renames, enables/disables, or toggles workspace default on an installed
    /// theme (`FR-THEME-016`).
    pub async fn update(
        &self,
        id: Uuid,
        request: UpdateThemeRequest,
    ) -> Result<ThemeInstallationView, ThemeError> {
        let name = match request.name.as_deref() {
            Some(raw) => {
                Some(validate_display_name(raw).map_err(|msg| ThemeError::single("name", msg))?)
            }
            None => None,
        };
        if request.is_workspace_default == Some(true) && request.enabled == Some(false) {
            return Err(ThemeError::single(
                "is_workspace_default",
                "A disabled theme cannot be the workspace default.",
            ));
        }
        let Some(existing) = self.repository.get_installation(id).await? else {
            return Err(ThemeError::NotFound);
        };
        let next_enabled = request.enabled.unwrap_or(existing.enabled);
        if request.is_workspace_default == Some(true) && !next_enabled {
            return Err(ThemeError::single(
                "is_workspace_default",
                "Enable this theme before setting it as the workspace default.",
            ));
        }
        let Some(updated) = self
            .repository
            .update_installation(
                id,
                ThemeInstallationPatch {
                    name,
                    enabled: request.enabled,
                    is_workspace_default: request.is_workspace_default,
                },
            )
            .await?
        else {
            return Err(ThemeError::NotFound);
        };
        Ok(ThemeInstallationView::from(updated))
    }

    /// Removes a workspace theme installation and prunes unreferenced artifacts
    /// (`FR-THEME-016`).
    pub async fn remove(&self, id: Uuid) -> Result<(), ThemeError> {
        if !self.repository.delete_installation(id).await? {
            return Err(ThemeError::NotFound);
        }
        let _ = self.repository.delete_unreferenced_artifacts().await;
        Ok(())
    }

    async fn fetch_index(&self, url: &str) -> Result<ThemeIndex, ThemeProblem> {
        let parsed = Url::parse(url).map_err(|_| ThemeProblem {
            field: "url".to_owned(),
            message: "The theme store URL is not a valid URL.".to_owned(),
        })?;
        let bytes = self
            .fetch(&parsed, MAX_INDEX_BYTES)
            .await
            .map_err(|why| ThemeProblem {
                field: "url".to_owned(),
                message: format!("The theme index cannot be read: {why}."),
            })?;
        ThemeIndex::from_json(&bytes).map_err(|error| ThemeProblem {
            field: "url".to_owned(),
            message: error.to_string(),
        })
    }

    async fn fetch(&self, url: &Url, max: usize) -> Result<Vec<u8>, String> {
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
            "file" if self.file_indexes => {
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
                    "a file: URL is read only when PLANRS_THEME_FILE_INDEXES is on".to_owned(),
                );
            }
            _ => return Err("only https:// theme store URLs are supported".to_owned()),
        };
        if bytes.len() > max {
            return Err(format!("it is larger than {max} bytes"));
        }
        Ok(bytes)
    }

    async fn download_and_verify(
        &self,
        index_id: Uuid,
        theme_id: &str,
        version: &str,
        pinned_public_key: Option<&str>,
        expected_public_key: Option<&str>,
    ) -> Result<Download, ThemeError> {
        let Some(index_record) = self.repository.get_index(index_id).await? else {
            return Err(ThemeError::NotFound);
        };
        let index = self
            .fetch_index(&index_record.url)
            .await
            .map_err(|problem| ThemeError::Invalid(vec![problem]))?;
        let Some((theme_entry, version_entry)) = index.version(theme_id, version) else {
            return Err(ThemeError::NotFound);
        };
        let public_key = theme_entry.public_key.trim().to_owned();

        if let Some(pinned) = pinned_public_key
            && pinned.trim() != public_key
        {
            return Ok(Download::Refused {
                sha256: version_entry.sha256.clone(),
                public_key,
                problem: ThemeProblem {
                    field: "public_key".to_owned(),
                    message: "The store index's developer public key does not match this theme's pinned key."
                        .to_owned(),
                },
            });
        }

        if let Some(expected) = expected_public_key.map(str::trim).filter(|s| !s.is_empty()) {
            if verifying_key(expected).is_err() {
                return Ok(Download::Refused {
                    sha256: version_entry.sha256.clone(),
                    public_key,
                    problem: ThemeProblem {
                        field: "expected_public_key".to_owned(),
                        message: "Expected developer public key is not a valid base64 ed25519 key."
                            .to_owned(),
                    },
                });
            }
            if expected != public_key {
                return Ok(Download::Refused {
                    sha256: version_entry.sha256.clone(),
                    public_key,
                    problem: ThemeProblem {
                        field: "expected_public_key".to_owned(),
                        message: "Developer public key does not match the expected key.".to_owned(),
                    },
                });
            }
        }

        let bytes = if let Some(cached) =
            self.repository.get_artifact(&version_entry.sha256).await?
            && sha256_hex(&cached) == version_entry.sha256
        {
            cached
        } else {
            let artifact_url = resolve_artifact_url(&index_record.url, &version_entry.url)
                .map_err(|err| ThemeError::single("url", err.to_string()))?;
            match self.fetch(&artifact_url, MAX_THEME_BYTES).await {
                Ok(bytes) => bytes,
                Err(why) => {
                    return Ok(Download::Refused {
                        sha256: version_entry.sha256.clone(),
                        public_key,
                        problem: ThemeProblem {
                            field: "url".to_owned(),
                            message: format!("The theme file could not be downloaded: {why}."),
                        },
                    });
                }
            }
        };

        if let Some(problem) = verify_downloaded(&bytes, version_entry, &public_key) {
            return Ok(Download::Refused {
                sha256: sha256_hex(&bytes),
                public_key,
                problem,
            });
        }

        Ok(Download::File {
            sha256: version_entry.sha256.clone(),
            bytes,
            public_key,
            schema: version_entry.schema.clone(),
        })
    }
}

fn verify_downloaded(bytes: &[u8], entry: &IndexVersion, public_key: &str) -> Option<ThemeProblem> {
    if bytes.len() as u64 != entry.size {
        return Some(ThemeProblem {
            field: "version".to_owned(),
            message: format!(
                "Downloaded theme size ({} bytes) does not match index ({} bytes).",
                bytes.len(),
                entry.size
            ),
        });
    }
    let digest = sha256_hex(bytes);
    if digest != entry.sha256 {
        return Some(ThemeProblem {
            field: "version".to_owned(),
            message: "Downloaded theme SHA-256 does not match the store index.".to_owned(),
        });
    }
    if let Err(err) = verify_artifact(bytes, &entry.signature, public_key) {
        return Some(ThemeProblem {
            field: "signature".to_owned(),
            message: err.to_string(),
        });
    }
    None
}

fn detect_updates(
    installations: &[ThemeInstallation],
    indexes: &[(Uuid, String, ThemeIndex)],
) -> Vec<AvailableThemeUpdateView> {
    let mut updates = Vec::new();
    for inst in installations {
        let Some(pinned_key) = inst.public_key.as_deref() else {
            continue;
        };
        let mut best: Option<(&Uuid, &str, &str, &IndexVersion)> = None;
        for (index_id, index_name, index) in indexes {
            let Some(theme) = index.themes.iter().find(|t| t.id == inst.theme_id) else {
                continue;
            };
            for ver in &theme.versions {
                if !is_newer_version(&inst.version, &ver.version) {
                    continue;
                }
                let cand_matches = theme.public_key.trim() == pinned_key.trim();
                let replace = match best {
                    None => true,
                    Some((best_idx, _, best_key, best_ver)) => {
                        let best_matches = best_key.trim() == pinned_key.trim();
                        match cand_matches.cmp(&best_matches) {
                            std::cmp::Ordering::Greater => true,
                            std::cmp::Ordering::Less => false,
                            std::cmp::Ordering::Equal => {
                                match compare_versions(&ver.version, &best_ver.version) {
                                    std::cmp::Ordering::Greater => true,
                                    std::cmp::Ordering::Equal => {
                                        inst.index_id == Some(*index_id)
                                            && inst.index_id != Some(*best_idx)
                                    }
                                    std::cmp::Ordering::Less => false,
                                }
                            }
                        }
                    }
                };
                if replace {
                    best = Some((
                        index_id,
                        index_name.as_str(),
                        theme.public_key.as_str(),
                        ver,
                    ));
                }
            }
        }
        if let Some((index_id, index_name, candidate_key, ver)) = best {
            updates.push(AvailableThemeUpdateView {
                installation_id: inst.id,
                name: inst.name.clone(),
                theme_id: inst.theme_id.clone(),
                current_version: inst.version.clone(),
                latest_version: ver.version.clone(),
                index_id: *index_id,
                index_name: index_name.to_owned(),
                major_bump: is_major_bump(&inst.version, &ver.version),
                schema_changed: ver.schema != inst.manifest.schema,
                schema_unsupported: !SUPPORTED_SCHEMAS.contains(&ver.schema.as_str()),
                key_mismatch: candidate_key.trim() != pinned_key.trim(),
            });
        }
    }
    updates
}
