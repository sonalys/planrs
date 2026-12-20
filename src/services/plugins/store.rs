use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use chrono::Utc;
use planrs_plugins::manifest::{SUPPORTED_HOSTS, SettingKind, SettingProblem};
use planrs_plugins::runtime::STOPPED_WHILE_LOADING;
use planrs_plugins::version::{compare_versions, is_major_bump, is_newer_version};
use planrs_plugins::{
    CandidateSnapshot, Grant, IndexVersion, Inspected, InstalledSnapshot, Limits, LogLevel,
    Manifest, check_settings, diff_installation, key_fingerprint, read_manifest, requested_grants,
    settings_with_defaults, sha256_hex, verify_artifact,
};
use serde_json::{Map, Value};
use uuid::Uuid;

use super::{
    AvailableUpdateView, InspectRequest, InspectUpdateRequest, InspectUpdateView, InspectView,
    InstallRequest, InstallationView, InstallationsView, LogsRequest, MAX_LOG_PAGE, MAX_NAME_CHARS,
    MAX_PLUGIN_BYTES, PluginError, Plugins, Problem, StoreInstalledView, StorePluginView,
    StoreRepositoryView, StoreVersionView, StoreView, UpdateRequest, UpgradeRequest,
};
use crate::ports::plugins::{
    BackgroundStatus, DisabledReason, Installation, LogQuery, SecretChange, StoredLogLine,
};
fn validate_display_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Enter a display name for this plugin installation.".to_owned());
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
    },
    Refused {
        sha256: String,
        public_key: String,
        problem: Problem,
    },
}

impl Plugins {
    pub async fn store(&self) -> Result<StoreView, PluginError> {
        let installations = self.repository.list_installations().await?;
        let fetched = self.repositories.fetch_all().await?;
        let mut repositories = Vec::with_capacity(fetched.len());
        for entry in fetched {
            let record = entry.record;
            let view = match entry.outcome {
                Ok(manifest) => StoreRepositoryView {
                    id: record.id,
                    url: record.url,
                    name: if manifest.name.trim().is_empty() {
                        record.name
                    } else {
                        manifest.name
                    },
                    description: manifest.description,
                    error: None,
                    plugins: manifest
                        .plugins
                        .into_iter()
                        .map(|plugin| {
                            let public_key_fingerprint =
                                key_fingerprint(&plugin.public_key).unwrap_or_default();
                            let mut versions: Vec<StoreVersionView> = plugin
                                .versions
                                .into_iter()
                                .map(|version| StoreVersionView {
                                    version: version.version,
                                    sha256: version.sha256,
                                    size: version.size,
                                    host: version.host,
                                    signature: version.signature,
                                })
                                .collect();
                            versions.sort_by(|a, b| compare_versions(&a.version, &b.version));
                            StorePluginView {
                                installed: installations
                                    .iter()
                                    .filter(|installation| installation.plugin_id == plugin.id)
                                    .map(|installation| StoreInstalledView {
                                        id: installation.id,
                                        name: installation.name.clone(),
                                    })
                                    .collect(),
                                versions,
                                id: plugin.id,
                                name: plugin.name,
                                summary: plugin.summary,
                                publisher: plugin.publisher,
                                homepage: plugin.homepage,
                                license: plugin.license,
                                public_key: plugin.public_key,
                                public_key_fingerprint,
                                icon: plugin.icon,
                                capabilities: if plugin.capabilities.is_empty() {
                                    vec!["automations".to_owned()]
                                } else {
                                    plugin.capabilities
                                },
                            }
                        })
                        .collect(),
                },
                Err(error) => StoreRepositoryView {
                    id: record.id,
                    url: record.url,
                    name: record.name,
                    description: String::new(),
                    error: Some(error),
                    plugins: Vec::new(),
                },
            };
            repositories.push(view);
        }
        let updates = detect_updates(&installations, &repositories);
        Ok(StoreView {
            repositories,
            updates,
        })
    }
    async fn download(
        &self,
        repository_id: Uuid,
        plugin_id: &str,
        version: &str,
        expected_public_key: Option<&str>,
        pinned_public_key: Option<&str>,
    ) -> Result<Download, PluginError> {
        let refused =
            |sha256: &str, public_key: &str, field: &str, message: String| Download::Refused {
                sha256: sha256.to_owned(),
                public_key: public_key.to_owned(),
                problem: Problem::new(field, message),
            };
        let Some(record) = self.repositories.get_record(repository_id).await? else {
            return Ok(refused(
                "",
                "",
                "repository_id",
                "There is no such repository.".to_owned(),
            ));
        };
        let manifest = match self.repositories.fetch_manifest(&record.url).await {
            Ok(manifest) => manifest,
            Err(message) => return Ok(refused("", "", "repository_id", message)),
        };
        let Some((plugin, entry)) = manifest.plugin_version(plugin_id, version) else {
            return Ok(refused(
                "",
                "",
                "version",
                format!("The repository has no version {version} of {plugin_id}."),
            ));
        };
        let developer_key = plugin.public_key.trim().to_owned();
        if let Some(pinned) = pinned_public_key.map(str::trim).filter(|k| !k.is_empty())
            && pinned != developer_key
        {
            return Ok(refused(
                &entry.sha256,
                &developer_key,
                "public_key",
                "This update is signed by a different developer key than the installed plugin."
                    .to_owned(),
            ));
        }
        if let Some(expected) = expected_public_key.map(str::trim).filter(|k| !k.is_empty())
            && expected != developer_key
        {
            return Ok(refused(
                &entry.sha256,
                &developer_key,
                "expected_public_key",
                "The plugin's developer public key does not match the expected public key."
                    .to_owned(),
            ));
        }
        let expected_sha = entry.sha256.to_ascii_lowercase();
        let kept = match self.repository.get_artifact(&expected_sha).await? {
            Some(bytes) => sha256_blocking(bytes)
                .await
                .filter(|(_, actual)| *actual == expected_sha)
                .map(|(bytes, _)| bytes),
            None => None,
        };
        let bytes = if let Some(bytes) = kept {
            bytes
        } else {
            let url = match planrs_plugins::index::resolve_artifact_url(&record.url, &entry.url) {
                Ok(url) => url,
                Err(error) => {
                    return Ok(refused(
                        &expected_sha,
                        &developer_key,
                        "plugin",
                        error.to_string(),
                    ));
                }
            };
            let bytes = match self.repositories.fetch_bytes(&url, MAX_PLUGIN_BYTES).await {
                Ok(bytes) => bytes,
                Err(why) => {
                    return Ok(refused(
                        &expected_sha,
                        &developer_key,
                        "plugin",
                        format!("The plugin file cannot be downloaded: {why}."),
                    ));
                }
            };
            let Some((bytes, actual)) = sha256_blocking(bytes).await else {
                return Ok(refused(
                    &expected_sha,
                    &developer_key,
                    "plugin",
                    "The plugin file cannot be read.".to_owned(),
                ));
            };
            if actual != expected_sha {
                return Ok(refused(
                    &expected_sha,
                    &developer_key,
                    "plugin",
                    format!(
                        "The plugin file's SHA-256 is {actual}, not the {expected_sha} its repository names."
                    ),
                ));
            }
            bytes
        };
        if let Err(error) = verify_artifact(&bytes, &entry.signature, &developer_key) {
            return Ok(refused(
                &expected_sha,
                &developer_key,
                "plugin",
                format!("Developer signature verification failed: {error}"),
            ));
        }
        if let Some(problem) = entry_problem(plugin_id, version, &developer_key, entry, &bytes) {
            return Ok(Download::Refused {
                sha256: expected_sha,
                public_key: developer_key,
                problem,
            });
        }
        Ok(Download::File {
            bytes,
            sha256: expected_sha,
            public_key: developer_key,
        })
    }
    pub async fn inspect(&self, request: InspectRequest) -> Result<InspectView, PluginError> {
        match self
            .download(
                request.repository_id,
                &request.plugin_id,
                &request.version,
                request.expected_public_key.as_deref(),
                None,
            )
            .await?
        {
            Download::Refused {
                sha256,
                public_key,
                problem,
            } => Ok(InspectView {
                sha256,
                public_key_fingerprint: key_fingerprint(&public_key).unwrap_or_default(),
                public_key,
                signature_verified: false,
                manifest: None,
                functions: Vec::new(),
                triggers: Vec::new(),
                capabilities: Vec::new(),
                problems: vec![problem.message],
            }),
            Download::File {
                bytes,
                sha256,
                public_key,
            } => {
                let public_key_fingerprint = key_fingerprint(&public_key).unwrap_or_default();
                match inspect_blocking(&bytes).await {
                    Ok(inspected) => {
                        self.repository.put_artifact(&sha256, &bytes).await?;
                        let capabilities = inspected.manifest.effective_capabilities_for(
                            !inspected.functions.is_empty(),
                            !inspected.triggers.is_empty(),
                        );
                        Ok(InspectView {
                            sha256,
                            public_key,
                            public_key_fingerprint,
                            signature_verified: true,
                            manifest: Some(inspected.manifest),
                            functions: inspected.functions,
                            triggers: inspected.triggers,
                            capabilities,
                            problems: Vec::new(),
                        })
                    }
                    Err(problems) => Ok(InspectView {
                        sha256,
                        public_key,
                        public_key_fingerprint,
                        signature_verified: true,
                        manifest: read_manifest(&bytes).ok(),
                        functions: Vec::new(),
                        triggers: Vec::new(),
                        capabilities: Vec::new(),
                        problems,
                    }),
                }
            }
        }
    }
    pub async fn inspect_update(
        &self,
        id: Uuid,
        request: InspectUpdateRequest,
    ) -> Result<InspectUpdateView, PluginError> {
        let current = self
            .repository
            .get_installation(id)
            .await?
            .ok_or(PluginError::NotFound)?;
        match self
            .download(
                request.repository_id,
                &current.plugin_id,
                &request.version,
                None,
                Some(&current.public_key),
            )
            .await?
        {
            Download::Refused {
                sha256,
                public_key,
                problem,
            } => Ok(InspectUpdateView {
                sha256,
                public_key_fingerprint: key_fingerprint(&public_key).unwrap_or_default(),
                public_key,
                signature_verified: false,
                manifest: None,
                functions: Vec::new(),
                triggers: Vec::new(),
                capabilities: Vec::new(),
                compatibility: None,
                problems: vec![problem.message],
            }),
            Download::File {
                bytes,
                sha256,
                public_key,
            } => {
                let public_key_fingerprint = key_fingerprint(&public_key).unwrap_or_default();
                match inspect_blocking(&bytes).await {
                    Ok(inspected) => {
                        self.repository.put_artifact(&sha256, &bytes).await?;
                        let secret_keys: BTreeSet<String> =
                            current.secret_keys.iter().cloned().collect();
                        let compatibility = diff_installation(
                            InstalledSnapshot {
                                manifest: &current.manifest,
                                functions: &current.functions,
                                triggers: &current.triggers,
                                settings: &current.settings,
                                secret_keys: &secret_keys,
                                grants: &current.grants,
                                limits: current.limits,
                            },
                            CandidateSnapshot {
                                manifest: &inspected.manifest,
                                functions: &inspected.functions,
                                triggers: &inspected.triggers,
                            },
                        );
                        let capabilities = inspected.manifest.effective_capabilities_for(
                            !inspected.functions.is_empty(),
                            !inspected.triggers.is_empty(),
                        );
                        Ok(InspectUpdateView {
                            sha256,
                            public_key,
                            public_key_fingerprint,
                            signature_verified: true,
                            manifest: Some(inspected.manifest),
                            functions: inspected.functions,
                            triggers: inspected.triggers,
                            capabilities,
                            compatibility: Some(compatibility),
                            problems: Vec::new(),
                        })
                    }
                    Err(problems) => Ok(InspectUpdateView {
                        sha256,
                        public_key,
                        public_key_fingerprint,
                        signature_verified: true,
                        manifest: read_manifest(&bytes).ok(),
                        functions: Vec::new(),
                        triggers: Vec::new(),
                        capabilities: Vec::new(),
                        compatibility: None,
                        problems,
                    }),
                }
            }
        }
    }
    pub async fn install(
        &self,
        request: InstallRequest,
        created_by: Option<Uuid>,
    ) -> Result<InstallationView, PluginError> {
        let mut problems = Vec::new();
        let explicit_name = match request.name.as_deref() {
            Some(raw) => match validate_display_name(raw) {
                Ok(valid) => Some(valid),
                Err(why) => {
                    problems.push(Problem::new("name", why));
                    None
                }
            },
            None => None,
        };
        let (bytes, sha256, public_key) = match self
            .download(
                request.repository_id,
                &request.plugin_id,
                &request.version,
                request.expected_public_key.as_deref(),
                None,
            )
            .await?
        {
            Download::File {
                bytes,
                sha256,
                public_key,
            } => (bytes, sha256, public_key),
            Download::Refused { problem, .. } => {
                problems.push(problem);
                return Err(PluginError::Invalid(problems));
            }
        };
        let inspected = match inspect_blocking(&bytes).await {
            Ok(inspected) => inspected,
            Err(found) => {
                problems.extend(found.into_iter().map(|why| Problem::new("plugin", why)));
                return Err(PluginError::Invalid(problems));
            }
        };
        let manifest = inspected.manifest;
        let name = if let Some(valid) = explicit_name {
            valid
        } else if request.name.is_some() {
            String::new()
        } else {
            let default_name = manifest.plugin.name.trim();
            if default_name.is_empty() {
                "Plugin".to_owned()
            } else {
                default_name.chars().take(MAX_NAME_CHARS).collect()
            }
        };
        let settings = without_nulls(request.settings);
        let secrets: BTreeMap<String, String> = request
            .secrets
            .into_iter()
            .filter(|(_, value)| !value.is_empty())
            .collect();
        let secret_keys = secrets.keys().cloned().collect();
        problems.extend(setting_problems(&manifest, &settings, &secret_keys));
        if self.secret_key.is_none() {
            problems.extend(secrets.keys().map(|key| {
                Problem::new(
                    format!("secrets.{key}"),
                    "A secret cannot be saved: PLANRS_SECRET_KEY is not set.",
                )
            }));
        }
        let grants = request.grants.unwrap_or_else(|| {
            requested_grants(
                &manifest.sandbox,
                &settings_with_defaults(&manifest, &settings),
            )
        });
        problems.extend(grant_problems(&grants));
        let mut limits = request
            .limits
            .unwrap_or_default()
            .over(Limits::from_request(&manifest.sandbox));
        limits.background_allowed &= manifest.has_background();
        if !problems.is_empty() {
            return Err(PluginError::Invalid(problems));
        }
        if inspected.has_validation {
            let validation = self
                .runtime
                .validate_settings(bytes.clone(), settings.clone(), secrets.clone(), limits)
                .await;
            let plugin_problems = match validation {
                Ok(found) => map_validation_problems(&manifest, found),
                Err(why) => vec![Problem::new("settings", why)],
            };
            if !plugin_problems.is_empty() {
                return Err(PluginError::Invalid(plugin_problems));
            }
        }

        let id = Uuid::now_v7();
        let sealed = self.seal(id, secrets)?;
        self.repository.put_artifact(&sha256, &bytes).await?;
        let now = Utc::now();
        let installation = Installation {
            id,
            name,
            repository_id: Some(request.repository_id),
            plugin_id: manifest.plugin.id.clone(),
            version: manifest.plugin.version.clone(),
            sha256,
            public_key,
            manifest,
            functions: inspected.functions,
            triggers: inspected.triggers,
            settings,
            grants,
            limits,
            enabled: request.enabled,
            disabled_reason: (!request.enabled).then_some(DisabledReason::Admin),
            load_error: None,
            revision: 1,
            created_by,
            created_at: now,
            updated_at: now,
            secret_keys: Vec::new(),
            storage_used: 0,
        };
        self.repository
            .create_installation(&installation, &sealed)
            .await?;
        self.host_line(
            &installation,
            LogLevel::Info,
            format!(
                "Installed {} {} as \"{}\"{}.",
                installation.plugin_id,
                installation.version,
                installation.name,
                if installation.enabled {
                    ""
                } else {
                    ", turned off"
                }
            ),
        )
        .await;
        if installation.enabled {
            self.load_or_turn_off(&installation).await;
        }
        self.refresh_catalog().await?;
        self.notify_background();
        self.installation(id).await
    }
    pub async fn upgrade(
        &self,
        id: Uuid,
        request: UpgradeRequest,
    ) -> Result<InstallationView, PluginError> {
        let current = self
            .repository
            .get_installation(id)
            .await?
            .ok_or(PluginError::NotFound)?;
        let (bytes, sha256, _public_key) = match self
            .download(
                request.repository_id,
                &current.plugin_id,
                &request.version,
                None,
                Some(&current.public_key),
            )
            .await?
        {
            Download::File {
                bytes,
                sha256,
                public_key,
            } => (bytes, sha256, public_key),
            Download::Refused { problem, .. } => {
                return Err(PluginError::Invalid(vec![problem]));
            }
        };
        let inspected = match inspect_blocking(&bytes).await {
            Ok(inspected) => inspected,
            Err(found) => {
                return Err(PluginError::Invalid(
                    found
                        .into_iter()
                        .map(|why| Problem::new("plugin", why))
                        .collect(),
                ));
            }
        };

        let existing_secret_keys: BTreeSet<String> = current.secret_keys.iter().cloned().collect();
        let compatibility = diff_installation(
            InstalledSnapshot {
                manifest: &current.manifest,
                functions: &current.functions,
                triggers: &current.triggers,
                settings: &current.settings,
                secret_keys: &existing_secret_keys,
                grants: &current.grants,
                limits: current.limits,
            },
            CandidateSnapshot {
                manifest: &inspected.manifest,
                functions: &inspected.functions,
                triggers: &inspected.triggers,
            },
        );

        let mut problems = Vec::new();
        if compatibility.has_breaking && !request.acknowledge_breaking {
            problems.push(Problem::new(
                "acknowledge_breaking",
                "This update contains breaking changes that must be acknowledged before updating.",
            ));
        }

        let manifest = inspected.manifest;
        let mut next_settings = if let Some(settings) = request.settings {
            without_nulls(settings)
        } else {
            current
                .settings
                .iter()
                .filter(|(key, _)| {
                    manifest
                        .setting(key)
                        .is_some_and(|setting| setting.kind != SettingKind::Secret)
                })
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        };
        next_settings.retain(|key, _| manifest.setting(key).is_some());

        let mut next_secret_keys = existing_secret_keys;
        let mut secret_changes: Vec<SecretChange> = Vec::new();
        let removed_secrets: Vec<String> = next_secret_keys
            .iter()
            .filter(|key| {
                manifest
                    .setting(key)
                    .is_none_or(|setting| setting.kind != SettingKind::Secret)
            })
            .cloned()
            .collect();
        for key in removed_secrets {
            next_secret_keys.remove(&key);
            secret_changes.push((key, None));
        }
        let mut secret_edits: BTreeMap<String, Option<String>> = BTreeMap::new();
        if let Some(secrets) = request.secrets {
            let mut set = BTreeMap::new();
            for (key, value) in secrets {
                if let Some(value) = value.filter(|value| !value.is_empty()) {
                    next_secret_keys.insert(key.clone());
                    secret_edits.insert(key.clone(), Some(value.clone()));
                    set.insert(key, value);
                } else {
                    next_secret_keys.remove(&key);
                    secret_edits.insert(key.clone(), None);
                    secret_changes.push((key, None));
                }
            }
            match self.seal(id, set) {
                Ok(sealed) => {
                    secret_changes
                        .extend(sealed.into_iter().map(|(key, sealed)| (key, Some(sealed))));
                }
                Err(PluginError::Invalid(found)) => problems.extend(found),
                Err(error) => return Err(error),
            }
        }
        problems.extend(setting_problems(
            &manifest,
            &next_settings,
            &next_secret_keys,
        ));
        let next_grants = request.grants.unwrap_or_else(|| current.grants.clone());
        problems.extend(grant_problems(&next_grants));
        let mut base_limits = current.limits;
        if !current.manifest.has_background() && manifest.has_background() {
            let requested = Limits::from_request(&manifest.sandbox);
            base_limits.background_allowed = requested.background_allowed;
            base_limits.background_requests_per_minute = requested.background_requests_per_minute;
            base_limits.background_events_per_minute = requested.background_events_per_minute;
        }
        let mut next_limits = request
            .limits
            .map_or_else(|| base_limits.clamped(), |limits| limits.over(base_limits));
        next_limits.background_allowed &= manifest.has_background();
        if !problems.is_empty() {
            return Err(PluginError::Invalid(problems));
        }
        if inspected.has_validation {
            let candidate_secrets = self
                .candidate_secrets_for(id, &manifest, &secret_edits)
                .await?;
            let validation = self
                .runtime
                .validate_settings(
                    bytes.clone(),
                    next_settings.clone(),
                    candidate_secrets,
                    next_limits,
                )
                .await;
            let plugin_problems = match validation {
                Ok(found) => map_validation_problems(&manifest, found),
                Err(why) => vec![Problem::new("settings", why)],
            };
            if !plugin_problems.is_empty() {
                return Err(PluginError::Invalid(plugin_problems));
            }
        }

        self.repository.put_artifact(&sha256, &bytes).await?;
        let previous_version = current.version.clone();
        let mut next = current.clone();
        next.repository_id = Some(request.repository_id);
        next.version = manifest.plugin.version.clone();
        next.sha256 = sha256;
        next.manifest = manifest;
        next.functions = inspected.functions;
        next.triggers = inspected.triggers;
        next.settings = next_settings;
        next.grants = next_grants;
        next.limits = next_limits;
        if next.enabled {
            next.disabled_reason = None;
            next.load_error = None;
        }

        let saved = self
            .repository
            .upgrade_installation(&next, &secret_changes)
            .await?
            .ok_or(PluginError::NotFound)?;
        self.forget(id);
        let reset_status = if !saved.enabled {
            BackgroundStatus::Disabled
        } else if !saved.limits.background_allowed {
            BackgroundStatus::NotGranted
        } else {
            BackgroundStatus::Stopped
        };
        self.repository
            .reset_background_state(id, reset_status, Utc::now())
            .await?;
        self.repository.delete_unreferenced_artifacts().await?;
        self.host_line(
            &saved,
            LogLevel::Info,
            format!("Updated from {previous_version} to {}.", saved.version),
        )
        .await;
        if saved.enabled {
            self.load_or_turn_off(&saved).await;
        }
        self.refresh_catalog().await?;
        self.notify_background();
        self.installation(id).await
    }
    async fn candidate_secrets_for(
        &self,
        id: Uuid,
        manifest: &Manifest,
        edits: &BTreeMap<String, Option<String>>,
    ) -> Result<BTreeMap<String, String>, PluginError> {
        let sealed = self.repository.secrets(id).await?;
        let mut plain = BTreeMap::new();
        if !sealed.is_empty() {
            let Some(key) = &self.secret_key else {
                return Err(PluginError::Invalid(vec![Problem::new(
                    "settings",
                    "PLANRS_SECRET_KEY is not set, so existing secrets cannot be decrypted for validation.",
                )]));
            };
            let installation = id.to_string();
            for (name, value) in sealed {
                if manifest
                    .setting(&name)
                    .is_some_and(|setting| setting.kind == SettingKind::Secret)
                {
                    let decrypted = key.decrypt(&installation, &name, &value).map_err(|error| {
                        PluginError::Invalid(vec![Problem::new(
                            format!("secrets.{name}"),
                            error.to_string(),
                        )])
                    })?;
                    plain.insert(name, decrypted);
                }
            }
        }
        for (name, edit) in edits {
            match edit {
                Some(value) => {
                    plain.insert(name.clone(), value.clone());
                }
                None => {
                    plain.remove(name);
                }
            }
        }
        Ok(plain)
    }
    async fn validate_existing_installation_settings(
        &self,
        current: &Installation,
        next_settings: &Map<String, Value>,
        secret_edits: &BTreeMap<String, Option<String>>,
        next_limits: Limits,
    ) -> Result<(), PluginError> {
        if let Some(loaded) = self.current(current.id, current.revision) {
            if !loaded.has_validation() {
                return Ok(());
            }
            if loaded.limits() == next_limits {
                let candidate_secrets = self
                    .candidate_secrets_for(current.id, &current.manifest, secret_edits)
                    .await?;
                let validation = loaded
                    .validate_settings(next_settings, &candidate_secrets)
                    .await;
                let plugin_problems = match validation {
                    Ok(found) => map_validation_problems(&current.manifest, found),
                    Err(why) => vec![Problem::new("settings", why)],
                };
                if !plugin_problems.is_empty() {
                    return Err(PluginError::Invalid(plugin_problems));
                }
                return Ok(());
            }
        }
        let Some(bytes) = self.repository.get_artifact(&current.sha256).await? else {
            return Ok(());
        };
        let inspected = inspect_blocking(&bytes).await.map_err(|found| {
            PluginError::Invalid(
                found
                    .into_iter()
                    .map(|why| Problem::new("plugin", why))
                    .collect(),
            )
        })?;
        if !inspected.has_validation {
            return Ok(());
        }
        let candidate_secrets = self
            .candidate_secrets_for(current.id, &current.manifest, secret_edits)
            .await?;
        let validation = self
            .runtime
            .validate_settings(bytes, next_settings.clone(), candidate_secrets, next_limits)
            .await;
        let plugin_problems = match validation {
            Ok(found) => map_validation_problems(&current.manifest, found),
            Err(why) => vec![Problem::new("settings", why)],
        };
        if !plugin_problems.is_empty() {
            return Err(PluginError::Invalid(plugin_problems));
        }
        Ok(())
    }
    fn seal(
        &self,
        id: Uuid,
        secrets: BTreeMap<String, String>,
    ) -> Result<Vec<(String, planrs_plugins::secrets::Sealed)>, PluginError> {
        if secrets.is_empty() {
            return Ok(Vec::new());
        }
        let Some(key) = &self.secret_key else {
            return Err(PluginError::Invalid(
                secrets
                    .keys()
                    .map(|name| {
                        Problem::new(
                            format!("secrets.{name}"),
                            "A secret cannot be saved: PLANRS_SECRET_KEY is not set.",
                        )
                    })
                    .collect(),
            ));
        };
        let installation = id.to_string();
        secrets
            .into_iter()
            .map(
                |(name, value)| match key.encrypt(&installation, &name, &value) {
                    Ok(sealed) => Ok((name, sealed)),
                    Err(error) => Err(PluginError::Invalid(vec![Problem::new(
                        format!("secrets.{name}"),
                        error.to_string(),
                    )])),
                },
            )
            .collect()
    }
    pub async fn installations(&self) -> Result<InstallationsView, PluginError> {
        let installations = self.repository.list_installations().await?;
        let mut states: std::collections::HashMap<Uuid, _> = self
            .repository
            .list_background_states()
            .await?
            .into_iter()
            .map(|state| (state.installation_id, state))
            .collect();
        Ok(InstallationsView {
            secret_key: self.has_secret_key(),
            installations: installations
                .into_iter()
                .map(|installation| {
                    let state = states.remove(&installation.id);
                    InstallationView::from_installation(installation, state)
                })
                .collect(),
        })
    }
    pub async fn installation(&self, id: Uuid) -> Result<InstallationView, PluginError> {
        let installation = self
            .repository
            .get_installation(id)
            .await?
            .ok_or(PluginError::NotFound)?;
        let state = self.repository.get_background_state(id).await?;
        Ok(InstallationView::from_installation(installation, state))
    }
    pub async fn update(
        &self,
        id: Uuid,
        request: UpdateRequest,
    ) -> Result<InstallationView, PluginError> {
        let current = self
            .repository
            .get_installation(id)
            .await?
            .ok_or(PluginError::NotFound)?;
        let mut next = current.clone();
        let mut problems = Vec::new();
        let mut lines = Vec::new();
        let runtime_changed = request.settings.is_some()
            || request.secrets.is_some()
            || request.grants.is_some()
            || request.limits.is_some()
            || request.enabled.is_some();
        let settings_or_secrets_changed = request.settings.is_some() || request.secrets.is_some();
        if let Some(raw_name) = request.name {
            match validate_display_name(&raw_name) {
                Ok(valid) => {
                    if valid != current.name {
                        lines.push(format!(
                            "Renamed from \"{}\" to \"{}\".",
                            current.name, valid
                        ));
                        next.name = valid;
                    }
                }
                Err(why) => problems.push(Problem::new("name", why)),
            }
        }
        if !runtime_changed {
            if !problems.is_empty() {
                return Err(PluginError::Invalid(problems));
            }
            let saved = self
                .repository
                .rename_installation(id, &next.name)
                .await?
                .ok_or(PluginError::NotFound)?;
            for message in lines {
                self.host_line(&saved, LogLevel::Info, message).await;
            }
            self.refresh_catalog().await?;
            return self.installation(id).await;
        }
        if let Some(settings) = request.settings {
            next.settings = without_nulls(settings);
            lines.push("Its settings were changed.".to_owned());
        }
        let mut secret_keys: BTreeSet<String> = current.secret_keys.iter().cloned().collect();
        let mut changes: Vec<SecretChange> = Vec::new();
        let mut secret_edits: BTreeMap<String, Option<String>> = BTreeMap::new();
        if let Some(secrets) = request.secrets {
            let mut set = BTreeMap::new();
            for (key, value) in secrets {
                if let Some(value) = value.filter(|value| !value.is_empty()) {
                    secret_keys.insert(key.clone());
                    secret_edits.insert(key.clone(), Some(value.clone()));
                    set.insert(key, value);
                } else {
                    secret_keys.remove(&key);
                    secret_edits.insert(key.clone(), None);
                    changes.push((key, None));
                }
            }
            match self.seal(id, set) {
                Ok(sealed) => {
                    changes.extend(sealed.into_iter().map(|(key, sealed)| (key, Some(sealed))));
                }
                Err(PluginError::Invalid(found)) => problems.extend(found),
                Err(error) => return Err(error),
            }
            lines.push("Its secrets were changed.".to_owned());
        }
        problems.extend(setting_problems(
            &next.manifest,
            &next.settings,
            &secret_keys,
        ));
        if let Some(grants) = request.grants {
            problems.extend(grant_problems(&grants));
            let hosts = grants
                .iter()
                .map(|grant| format!("{}://{}", grant.scheme, grant.host))
                .collect::<Vec<_>>();
            lines.push(if hosts.is_empty() {
                "Its grants were changed: none.".to_owned()
            } else {
                format!("Its grants were changed: {}.", hosts.join(", "))
            });
            next.grants = grants;
        }
        if let Some(limits) = request.limits {
            let mut next_limits = limits.over(current.limits);
            next_limits.background_allowed &= next.manifest.has_background();
            if next_limits.background_allowed != current.limits.background_allowed {
                lines.push(if next_limits.background_allowed {
                    "Background activity was allowed by an administrator.".to_owned()
                } else {
                    "Background activity was disallowed by an administrator.".to_owned()
                });
            }
            next.limits = next_limits;
            lines.push("Its limits were changed.".to_owned());
        }
        match request.enabled {
            Some(true) => {
                next.enabled = true;
                next.disabled_reason = None;
                next.load_error = None;
                lines.push("Turned on by an administrator.".to_owned());
            }
            Some(false) => {
                next.enabled = false;
                next.disabled_reason = Some(DisabledReason::Admin);
                lines.push("Turned off by an administrator.".to_owned());
            }
            None => {}
        }
        if !problems.is_empty() {
            return Err(PluginError::Invalid(problems));
        }
        if settings_or_secrets_changed {
            self.validate_existing_installation_settings(
                &current,
                &next.settings,
                &secret_edits,
                next.limits,
            )
            .await?;
        }
        let saved = self
            .repository
            .update_installation(&next, &changes)
            .await?
            .ok_or(PluginError::NotFound)?;
        self.forget(id);
        let reset_status = if !saved.enabled {
            BackgroundStatus::Disabled
        } else if !saved.limits.background_allowed {
            BackgroundStatus::NotGranted
        } else {
            BackgroundStatus::Stopped
        };
        self.repository
            .reset_background_state(id, reset_status, Utc::now())
            .await?;
        for message in lines {
            self.host_line(&saved, LogLevel::Info, message).await;
        }
        if saved.enabled {
            self.load_or_turn_off(&saved).await;
        }
        self.refresh_catalog().await?;
        self.notify_background();
        self.installation(id).await
    }
    pub async fn restart_background(&self, id: Uuid) -> Result<InstallationView, PluginError> {
        let installation = self
            .repository
            .get_installation(id)
            .await?
            .ok_or(PluginError::NotFound)?;
        if !installation.manifest.has_background() {
            return Err(PluginError::Invalid(vec![Problem::new(
                "background",
                "This plugin does not declare a persistent background activity.",
            )]));
        }
        if !installation.enabled {
            return Err(PluginError::Invalid(vec![Problem::new(
                "enabled",
                "Turn this plugin on before restarting its background activity.",
            )]));
        }
        if !installation.limits.background_allowed {
            return Err(PluginError::Invalid(vec![Problem::new(
                "limits.background_allowed",
                "Allow persistent background activity in sandbox limits before restarting it.",
            )]));
        }
        self.repository
            .reset_background_state(id, BackgroundStatus::Restarting, Utc::now())
            .await?;
        if !self.repository.bump_revision(id).await? {
            return Err(PluginError::NotFound);
        }
        self.forget(id);
        self.host_line(
            &installation,
            LogLevel::Info,
            "Background activity restart requested by an administrator.".to_owned(),
        )
        .await;
        self.notify_background();
        self.installation(id).await
    }
    pub async fn remove(&self, id: Uuid) -> Result<(), PluginError> {
        if !self.repository.delete_installation(id).await? {
            return Err(PluginError::NotFound);
        }
        self.forget(id);
        self.repository.delete_unreferenced_artifacts().await?;
        self.refresh_catalog().await?;
        self.notify_background();
        Ok(())
    }
    pub async fn clear_storage(&self, id: Uuid) -> Result<(), PluginError> {
        let installation = self
            .repository
            .get_installation(id)
            .await?
            .ok_or(PluginError::NotFound)?;
        self.repository.clear_storage(id).await?;
        self.host_line(
            &installation,
            LogLevel::Info,
            "Its store was emptied by an administrator.".to_owned(),
        )
        .await;
        Ok(())
    }
    pub async fn logs(
        &self,
        id: Uuid,
        request: LogsRequest,
    ) -> Result<Vec<StoredLogLine>, PluginError> {
        if self.repository.get_installation(id).await?.is_none() {
            return Err(PluginError::NotFound);
        }
        let query = LogQuery {
            after: request.after,
            before: request.before,
            level: request.level,
            limit: request.limit.unwrap_or(MAX_LOG_PAGE).clamp(1, MAX_LOG_PAGE),
        };
        Ok(self.repository.log_page(id, &query).await?)
    }
}
fn detect_updates(
    installations: &[Installation],
    repositories: &[StoreRepositoryView],
) -> Vec<AvailableUpdateView> {
    let mut updates = Vec::new();
    for installation in installations {
        let mut best: Option<(&StoreRepositoryView, &StorePluginView, &StoreVersionView)> = None;
        let matching_repositories = repositories
            .iter()
            .filter(|repository| repository.error.is_none())
            .filter_map(|repository| {
                repository
                    .plugins
                    .iter()
                    .find(|plugin| plugin.id == installation.plugin_id)
                    .map(|plugin| (repository, plugin))
            });
        for (repository, plugin) in matching_repositories {
            let Some(latest) = plugin
                .versions
                .iter()
                .filter(|candidate| is_newer_version(&installation.version, &candidate.version))
                .max_by(|a, b| compare_versions(&a.version, &b.version))
            else {
                continue;
            };
            let take = match best {
                None => true,
                Some((prev_repository, _, prev_version)) => {
                    match compare_versions(&latest.version, &prev_version.version) {
                        std::cmp::Ordering::Greater => true,
                        std::cmp::Ordering::Equal => {
                            installation.repository_id == Some(repository.id)
                                && installation.repository_id != Some(prev_repository.id)
                        }
                        std::cmp::Ordering::Less => false,
                    }
                }
            };
            if take {
                best = Some((repository, plugin, latest));
            }
        }
        if let Some((repository, plugin, latest)) = best {
            let key_mismatch = !installation.public_key.is_empty()
                && installation.public_key.trim() != plugin.public_key.trim();
            updates.push(AvailableUpdateView {
                installation_id: installation.id,
                name: installation.name.clone(),
                plugin_id: installation.plugin_id.clone(),
                current_version: installation.version.clone(),
                latest_version: latest.version.clone(),
                repository_id: repository.id,
                repository_name: repository.name.clone(),
                major_bump: is_major_bump(&installation.version, &latest.version),
                host_changed: latest.host != installation.manifest.plugin.host,
                host_unsupported: !SUPPORTED_HOSTS.contains(&latest.host.as_str()),
                key_mismatch,
            });
        }
    }
    updates
}
async fn sha256_blocking(bytes: Vec<u8>) -> Option<(Vec<u8>, String)> {
    tokio::task::spawn_blocking(move || {
        let digest = sha256_hex(&bytes);
        (bytes, digest)
    })
    .await
    .ok()
}
async fn inspect_blocking(bytes: &[u8]) -> Result<Inspected, Vec<String>> {
    let bytes: Arc<[u8]> = Arc::from(bytes);
    tokio::task::spawn_blocking(move || planrs_plugins::inspect(&bytes))
        .await
        .unwrap_or_else(|_| Err(vec![STOPPED_WHILE_LOADING.to_owned()]))
}
fn entry_problem(
    plugin_id: &str,
    version: &str,
    developer_public_key: &str,
    entry: &IndexVersion,
    bytes: &[u8],
) -> Option<Problem> {
    if u64::try_from(bytes.len()).ok() != Some(entry.size) {
        return Some(Problem::new(
            "plugin",
            format!(
                "The plugin file is {} bytes, not the {} its repository names.",
                bytes.len(),
                entry.size
            ),
        ));
    }
    let manifest = read_manifest(bytes).ok()?;
    let plugin = &manifest.plugin;
    if plugin.id != plugin_id {
        return Some(Problem::new(
            "plugin",
            format!(
                "The plugin file is {}, not the {plugin_id} its repository names.",
                plugin.id
            ),
        ));
    }
    if plugin.version != version {
        return Some(Problem::new(
            "version",
            format!(
                "The plugin file is version {}, not the {version} its repository names.",
                plugin.version
            ),
        ));
    }
    if plugin.host != entry.host {
        return Some(Problem::new(
            "plugin",
            format!(
                "The plugin file needs the host `{}`, not the `{}` its repository names.",
                plugin.host, entry.host
            ),
        ));
    }
    if plugin.public_key.trim().is_empty() {
        return Some(Problem::new(
            "plugin",
            "The plugin file's manifest does not declare a developer public key.".to_owned(),
        ));
    }
    if plugin.public_key.trim() != developer_public_key.trim() {
        return Some(Problem::new(
            "plugin",
            "The plugin file's manifest public key does not match the repository's developer public key."
                .to_owned(),
        ));
    }
    None
}
fn without_nulls(settings: Map<String, Value>) -> Map<String, Value> {
    settings
        .into_iter()
        .filter(|(_, value)| !value.is_null())
        .collect()
}
fn map_validation_problems(manifest: &Manifest, problems: Vec<SettingProblem>) -> Vec<Problem> {
    problems
        .into_iter()
        .map(|problem| match manifest.setting(&problem.key) {
            Some(setting) if setting.kind == SettingKind::Secret => {
                Problem::new(format!("secrets.{}", problem.key), problem.message)
            }
            Some(_) => Problem::new(format!("settings.{}", problem.key), problem.message),
            None => Problem::new("settings", problem.message),
        })
        .collect()
}
fn setting_problems(
    manifest: &Manifest,
    settings: &Map<String, Value>,
    secret_keys: &BTreeSet<String>,
) -> Vec<Problem> {
    check_settings(manifest, settings, secret_keys)
        .into_iter()
        .map(|problem| {
            let secret = secret_keys.contains(&problem.key)
                || manifest
                    .setting(&problem.key)
                    .is_some_and(|setting| setting.kind == SettingKind::Secret);
            let group = if secret { "secrets" } else { "settings" };
            Problem::new(format!("{group}.{}", problem.key), problem.message)
        })
        .collect()
}
fn grant_problems(grants: &[Grant]) -> Vec<Problem> {
    grants
        .iter()
        .enumerate()
        .filter_map(|(n, grant)| {
            grant
                .problem()
                .map(|why| Problem::new(format!("grants[{n}]"), why))
        })
        .collect()
}
