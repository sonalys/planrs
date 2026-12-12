//! Workspace themes, signed Theme Store, and synced user appearance
//! preferences service (DR-0105, `FR-THEME`).

mod dto;
mod store;

use std::collections::BTreeMap;
use std::sync::Arc;

use planrs_plugins::Transport;
use planrs_themes::{
    ThemeManifest, ThemeProblem, parse_and_validate_theme, validate_manifest,
    validate_option_values,
};
use serde_json::Value;
use uuid::Uuid;

use crate::ports::{
    error::RepositoryError,
    themes::{ThemeRepository, ThemeSelection, UserAppearanceRecord},
};

pub use self::dto::{
    AddThemeIndexRequest, AvailableThemeUpdateView, CatalogThemeView, InspectThemeRequest,
    InspectThemeUpdateRequest, InspectThemeUpdateView, InspectThemeView, InstallThemeRequest,
    PatchOption, ThemeCatalogView, ThemeIndexView, ThemeInstallationView, ThemeInstallationsView,
    ThemeStoreIndexView, ThemeStoreInstalledView, ThemeStoreThemeView, ThemeStoreVersionView,
    ThemeStoreView, UpdateAppearanceRequest, UpdateThemeRequest, UpgradeThemeRequest,
    UserAppearanceView,
};

/// Longest human-readable theme installation display name (`FR-THEME-013`).
pub(super) const MAX_NAME_CHARS: usize = 80;
/// Maximum serialized byte size for a user's `theme_options` map (`FR-THEME-021`).
const MAX_THEME_OPTIONS_BYTES: usize = 16 * 1024;
/// Maximum theme option buckets stored per user (`FR-THEME-021`).
const MAX_THEME_OPTION_BUCKETS: usize = 64;
/// Maximum option entries inside a single theme bucket (`FR-THEME-021`).
const MAX_OPTIONS_PER_BUCKET: usize = 32;
/// Maximum character length of a stored string option value (`FR-THEME-021`).
const MAX_OPTION_VALUE_CHARS: usize = 128;

fn validate_theme_options_shape(
    options: &BTreeMap<String, BTreeMap<String, Value>>,
) -> Result<(), ThemeError> {
    if options.len() > MAX_THEME_OPTION_BUCKETS {
        return Err(ThemeError::single(
            "theme_options",
            "Too many saved theme option sets.",
        ));
    }
    let encoded_len = serde_json::to_vec(options).map_or(usize::MAX, |bytes| bytes.len());
    if encoded_len > MAX_THEME_OPTIONS_BYTES {
        return Err(ThemeError::single(
            "theme_options",
            "Saved theme options exceed the 16 KiB limit.",
        ));
    }
    let mut problems = Vec::new();
    for (bucket_key, entries) in options {
        if bucket_key.is_empty()
            || bucket_key.len() > 64
            || bucket_key.chars().any(char::is_control)
        {
            problems.push(ThemeProblem {
                field: "theme_options".to_owned(),
                message: "Theme option group key must be 1..=64 printable characters.".to_owned(),
            });
            continue;
        }
        if entries.len() > MAX_OPTIONS_PER_BUCKET {
            problems.push(ThemeProblem {
                field: format!("theme_options.{bucket_key}"),
                message: "Too many options stored for one theme.".to_owned(),
            });
            continue;
        }
        for (opt_key, value) in entries {
            if opt_key.is_empty() || opt_key.len() > 48 || opt_key.chars().any(char::is_control) {
                problems.push(ThemeProblem {
                    field: format!("theme_options.{bucket_key}"),
                    message: "Option key must be 1..=48 printable characters.".to_owned(),
                });
                continue;
            }
            let valid_value = match value {
                Value::Bool(_) => true,
                Value::String(s) => {
                    s.chars().count() <= MAX_OPTION_VALUE_CHARS && !s.chars().any(char::is_control)
                }
                _ => false,
            };
            if !valid_value {
                problems.push(ThemeProblem {
                    field: format!("theme_options.{bucket_key}.{opt_key}"),
                    message: "Option values must be booleans or short printable strings."
                        .to_owned(),
                });
            }
        }
    }
    if problems.is_empty() {
        Ok(())
    } else {
        Err(ThemeError::Invalid(problems))
    }
}

/// Service error translated by `controller::themes` into HTTP responses.
#[derive(Debug)]
pub enum ThemeError {
    NotFound,
    Invalid(Vec<ThemeProblem>),
    Storage(RepositoryError),
}

impl ThemeError {
    pub(super) fn single(field: &str, message: impl Into<String>) -> Self {
        Self::Invalid(vec![ThemeProblem {
            field: field.to_owned(),
            message: message.into(),
        }])
    }
}

impl From<RepositoryError> for ThemeError {
    fn from(error: RepositoryError) -> Self {
        match error {
            RepositoryError::ThemeIndexTaken => {
                Self::single("url", "This theme store source is already added.")
            }
            other => Self::Storage(other),
        }
    }
}

/// Application service managing Theme Store sources, workspace theme
/// installations, public/member catalogs, and synced user appearance
/// preferences (`FR-THEME-010`–`021`).
pub struct Themes {
    pub(super) repository: Arc<dyn ThemeRepository>,
    pub(super) transport: Arc<dyn Transport>,
    pub(super) file_indexes: bool,
}

impl Themes {
    #[must_use]
    pub fn new(
        repository: Arc<dyn ThemeRepository>,
        transport: Arc<dyn Transport>,
        file_indexes: bool,
    ) -> Self {
        Self {
            repository,
            transport,
            file_indexes,
        }
    }

    /// Returns enabled themes for signed-in members, or only the enabled
    /// workspace default theme for unauthenticated public visitors
    /// (`FR-THEME-020`).
    pub async fn catalog(&self, signed_in: bool) -> Result<ThemeCatalogView, ThemeError> {
        let installations = self.repository.list_installations().await?;
        let mut themes = Vec::new();
        let mut workspace_default_id = None;
        for inst in installations {
            if !inst.enabled {
                continue;
            }
            if inst.is_workspace_default {
                workspace_default_id = Some(inst.id);
            }
            if signed_in || inst.is_workspace_default {
                themes.push(CatalogThemeView::from(inst));
            }
        }
        Ok(ThemeCatalogView {
            workspace_default_id,
            themes,
        })
    }

    async fn resolve_effective_selection(
        &self,
        saved: Option<&UserAppearanceRecord>,
    ) -> Result<(ThemeSelection, Option<Uuid>), ThemeError> {
        let Some(record) = saved else {
            return self.workspace_default_or_builtin().await;
        };
        let selection = record.theme_selection;
        let installation_id = record.theme_installation_id;
        let needs_fallback = match selection {
            ThemeSelection::Default => false,
            ThemeSelection::Installed => match installation_id {
                Some(id) => !self
                    .repository
                    .get_installation(id)
                    .await?
                    .is_some_and(|inst| inst.enabled),
                None => true,
            },
            ThemeSelection::Custom => record.custom_theme.is_none(),
        };
        if needs_fallback {
            self.workspace_default_or_builtin().await
        } else {
            Ok((selection, installation_id))
        }
    }

    async fn workspace_default_or_builtin(
        &self,
    ) -> Result<(ThemeSelection, Option<Uuid>), ThemeError> {
        let ws_default = self
            .repository
            .list_installations()
            .await?
            .into_iter()
            .find(|inst| inst.enabled && inst.is_workspace_default);
        if let Some(default_inst) = ws_default {
            Ok((ThemeSelection::Installed, Some(default_inst.id)))
        } else {
            Ok((ThemeSelection::Default, None))
        }
    }

    /// Returns a signed-in user's synced appearance preferences, falling back
    /// cleanly to the workspace default theme (or built-in `Default`) when no
    /// preference is saved yet or a previously selected installation was
    /// removed or disabled (`FR-THEME-021`).
    pub async fn user_appearance(&self, user_id: Uuid) -> Result<UserAppearanceView, ThemeError> {
        let saved = self.repository.get_user_appearance(user_id).await?;
        let (selection, installation_id) = self.resolve_effective_selection(saved.as_ref()).await?;
        let record = saved.unwrap_or_else(|| UserAppearanceRecord::default_for(user_id));

        Ok(UserAppearanceView {
            theme_selection: selection,
            theme_installation_id: installation_id,
            theme_options: record.theme_options,
            custom_theme: record.custom_theme,
        })
    }

    /// Validates and persists a signed-in user's appearance preferences
    /// (`FR-THEME-021`, `FR-THEME-003`).
    pub async fn update_user_appearance(
        &self,
        user_id: Uuid,
        request: UpdateAppearanceRequest,
    ) -> Result<UserAppearanceView, ThemeError> {
        let saved_existing = self.repository.get_user_appearance(user_id).await?;
        let (effective_selection, effective_installation_id) = self
            .resolve_effective_selection(saved_existing.as_ref())
            .await?;
        let existing = saved_existing.unwrap_or_else(|| UserAppearanceRecord::default_for(user_id));

        let custom_theme: Option<ThemeManifest> = match request.custom_theme {
            PatchOption::Set(raw) => {
                // Validate serialized size + schema + tokens (public_key optional for personal custom themes).
                let encoded = serde_json::to_vec(&raw).map_err(|error| {
                    ThemeError::single("custom_theme", format!("Invalid custom theme: {error}"))
                })?;
                let validated =
                    parse_and_validate_theme(&encoded, false).map_err(ThemeError::Invalid)?;
                Some(validated)
            }
            PatchOption::Clear => None,
            PatchOption::Keep => existing.custom_theme,
        };

        let next_selection = request.theme_selection.unwrap_or(effective_selection);
        let next_installation_id = match next_selection {
            ThemeSelection::Default | ThemeSelection::Custom => None,
            ThemeSelection::Installed => {
                request.theme_installation_id.or(effective_installation_id)
            }
        };

        let mut active_manifest: Option<ThemeManifest> = None;
        match next_selection {
            ThemeSelection::Default => {}
            ThemeSelection::Installed => {
                let Some(id) = next_installation_id else {
                    return Err(ThemeError::single(
                        "theme_installation_id",
                        "Choose an installed theme.",
                    ));
                };
                let Some(inst) = self.repository.get_installation(id).await? else {
                    return Err(ThemeError::single(
                        "theme_installation_id",
                        "That installed theme no longer exists.",
                    ));
                };
                if !inst.enabled {
                    return Err(ThemeError::single(
                        "theme_installation_id",
                        "That theme is disabled by an administrator.",
                    ));
                }
                active_manifest = Some(inst.manifest);
            }
            ThemeSelection::Custom => {
                let Some(custom) = &custom_theme else {
                    return Err(ThemeError::single(
                        "custom_theme",
                        "Save a custom theme before selecting it.",
                    ));
                };
                let problems = validate_manifest(custom, false);
                if !problems.is_empty() {
                    return Err(ThemeError::Invalid(problems));
                }
                active_manifest = Some(custom.clone());
            }
        }

        let options_explicitly_supplied = request.theme_options.is_some();
        let mut next_options = request.theme_options.unwrap_or(existing.theme_options);
        validate_theme_options_shape(&next_options)?;

        // Validate option values for the active theme key when present; when
        // options were carried over untouched (e.g. after a theme upgrade
        // removed a choice), prune stale entries instead of failing unrelated saves.
        if let Some(manifest) = &active_manifest {
            let key = match next_selection {
                ThemeSelection::Installed => {
                    next_installation_id.map_or_default(|id| id.to_string())
                }
                ThemeSelection::Custom => "custom".to_owned(),
                ThemeSelection::Default => "default".to_owned(),
            };
            if let Some(opts) = next_options.get_mut(&key) {
                if options_explicitly_supplied {
                    let problems = validate_option_values(manifest, opts);
                    if !problems.is_empty() {
                        return Err(ThemeError::Invalid(problems));
                    }
                } else {
                    opts.retain(|opt_key, opt_val| {
                        let single = BTreeMap::from([(opt_key.clone(), opt_val.clone())]);
                        validate_option_values(manifest, &single).is_empty()
                    });
                }
            }
        }

        let next = UserAppearanceRecord {
            user_id,
            theme_selection: next_selection,
            theme_installation_id: next_installation_id,
            theme_options: next_options,
            custom_theme,
            updated_at: existing.updated_at,
        };
        let saved = self.repository.save_user_appearance(&next).await?;
        Ok(UserAppearanceView {
            theme_selection: saved.theme_selection,
            theme_installation_id: saved.theme_installation_id,
            theme_options: saved.theme_options,
            custom_theme: saved.custom_theme,
        })
    }
}
