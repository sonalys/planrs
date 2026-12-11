//! A plugin's manifest (DR-0072): what it is, the settings an administrator
//! fills in, the sandbox it asks for, and the docs of its functions.
//!
//! A plugin's author writes it as `planrs-plugin.toml`; `planrs-plugin pack`
//! checks it, adds the docs of the WIT source, and stores it in the
//! component's custom section [`SECTION`] as UTF-8 JSON (the TOML's tables
//! as objects), so the file's SHA-256 covers it. [`read_manifest`] reads it
//! back from a plugin file.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use url::Url;
use wasmparser::{Parser, Payload};

use crate::index::verifying_key;

/// The name of the custom section that holds the manifest.
pub const SECTION: &str = "planrs-plugin";

/// The host versions this server provides (`host` in the manifest).
pub const SUPPORTED_HOSTS: &[&str] = &["planrs:plugin@0.1.0"];

/// The longest `[sandbox.background]` summary, in characters (`FR-PLUGIN-091`).
const MAX_BACKGROUND_SUMMARY_CHARS: usize = 500;

/// The largest decoded bundled icon read (`FR-PLUGIN-081`): 32 KiB.
pub const MAX_ICON_BYTES: usize = 32 * 1024;

/// The largest manifest section read, docs and bundled icon included.
const MAX_SECTION_BYTES: usize = 256 * 1024;
/// The largest compiled `pattern`, so a setting cannot make the server build
/// a huge automaton.
const MAX_PATTERN_BYTES: usize = 1 << 20;
/// The longest setting key.
const MAX_KEY_CHARS: usize = 64;
/// The longest capability identifier.
const MAX_CAPABILITY_CHARS: usize = 64;

/// A plugin's manifest.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub plugin: PluginInfo,
    /// The settings an administrator fills in, in order.
    #[serde(default)]
    pub config: Vec<Setting>,
    /// What the plugin asks of the sandbox.
    #[serde(default)]
    pub sandbox: SandboxRequest,
    /// The docs of its functions, copied from its WIT by `pack`.
    #[serde(default)]
    pub docs: Docs,
}

/// What the plugin is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PluginInfo {
    /// A dotted identifier, unique in an index: `planrs-examples.weather`.
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub publisher: String,
    #[serde(default)]
    pub homepage: String,
    #[serde(default)]
    pub license: String,
    /// The plugin developer's base64 ed25519 public key (`FR-PLUGIN-080`).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub public_key: String,
    /// Optional bundled icon as a base64 image data URI (`FR-PLUGIN-081`).
    /// In `planrs-plugin.toml`, this may be a relative local file path which
    /// `planrs-plugin pack` embeds as a data URI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// Declared integration capabilities, e.g. `["automations"]` (`FR-PLUGIN-085`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<String>,
    /// The host interface it needs: `planrs:plugin@0.1.0`.
    pub host: String,
}

/// The kind of a setting: the control an administrator is shown, the values
/// it takes, and how the plugin reads it (`config.get`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettingKind {
    /// One line of text.
    Text,
    /// Text never shown again, stored encrypted; the plugin reads it as text.
    Secret,
    /// An `http` or `https` URL; its origin may be a network destination.
    Link,
    /// A whole number.
    Integer,
    /// A number.
    Number,
    Boolean,
    /// One of its `options`, read as the option's value.
    Choice,
    /// A list of texts.
    Texts,
}

/// One choice of a `choice` setting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettingOption {
    pub value: String,
    pub label: String,
}

/// One setting an administrator fills in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Setting {
    /// The name the plugin reads it by: a lower-case identifier.
    pub key: String,
    pub kind: SettingKind,
    pub label: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub help: String,
    #[serde(default)]
    pub required: bool,
    /// The value used when none is set; never for a secret.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<Value>,
    /// The smallest value of a number, inclusive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    /// The largest value of a number, inclusive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    /// The most characters of a text (of each text of `texts`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_length: Option<usize>,
    /// A regular expression the whole text must match (each text of
    /// `texts`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    /// The choices of a `choice` setting.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<SettingOption>,
    /// The heading the form shows it under.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

/// One network destination a plugin asks for: an origin (`url`), or the
/// origin of a `link` setting (`from_config`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NetworkRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_config: Option<String>,
}

/// The single persistent background activity a plugin requests in
/// `[sandbox.background]` (DR-0093, `FR-PLUGIN-090`, `FR-PLUGIN-091`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BackgroundRequest {
    /// Plain-language explanation shown to administrators before install or
    /// upgrade describing what the persistent background activity does.
    pub summary: String,
    /// Requested rolling HTTP request budget per minute for background work.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requests_per_minute: Option<u32>,
    /// Requested rolling trigger event budget per minute for background work.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub events_per_minute: Option<u32>,
}

/// What a plugin asks of the sandbox. An administrator grants each
/// destination or not and sets each limit, up to the server's maximum.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SandboxRequest {
    #[serde(default)]
    pub network: Vec<NetworkRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_mib: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requests_per_call: Option<u32>,
    /// Singular optional persistent background activity declaration
    /// (DR-0093, `FR-PLUGIN-090`, `FR-PLUGIN-091`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<BackgroundRequest>,
}

/// The docs of a plugin's functions and triggers, by their WIT name
/// (`get-issue`, `health-changed`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Docs {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub functions: BTreeMap<String, FunctionDocs>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub triggers: BTreeMap<String, TriggerDocs>,
}

/// The docs of one trigger event (`FR-PLUGIN-090`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TriggerDocs {
    /// When the trigger fires.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub about: String,
    /// Its input parameters, by their WIT name.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub params: BTreeMap<String, String>,
    /// The fields of the event payload record, by `snake_case` path.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, String>,
}

/// The docs of one function.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FunctionDocs {
    /// What it does.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub about: String,
    /// Its parameters, by their WIT name. WIT has no doc comments on
    /// parameters, so only a manifest's author writes these.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub params: BTreeMap<String, String>,
    /// The fields of the records it gives, by `snake_case` path
    /// (`temperature`, `days.high`; a list's items share its path).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, String>,
}

/// Why a manifest cannot be used.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ManifestError {
    #[error("The file has no `planrs-plugin` section: it is not a packed plugin.")]
    Missing,
    #[error("The file has more than one `planrs-plugin` section.")]
    Duplicate,
    #[error("The file is not a WebAssembly component: {0}")]
    NotComponent(String),
    #[error("The manifest cannot be read: {0}")]
    Unreadable(String),
    #[error("The manifest is not valid: {}", .0.join(" "))]
    Invalid(Vec<String>),
}

/// A setting value that does not fit the manifest (FR-PLUGIN-015).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SettingProblem {
    pub key: String,
    pub message: String,
}

impl Manifest {
    /// Reads and checks a `planrs-plugin.toml`.
    pub fn from_toml(text: &str) -> Result<Self, ManifestError> {
        Self::from_toml_in_dir(text, None)
    }

    /// Reads and checks a `planrs-plugin.toml`, resolving a relative `icon`
    /// file path under `base_dir` into a bundled data URI when `base_dir` is
    /// given (`FR-PLUGIN-081`).
    pub fn from_toml_in_dir(text: &str, base_dir: Option<&Path>) -> Result<Self, ManifestError> {
        let mut manifest: Self =
            toml::from_str(text).map_err(|error| ManifestError::Unreadable(error.to_string()))?;
        if let Some(base_dir) = base_dir
            && let Some(icon) = manifest.plugin.icon.as_deref()
        {
            let trimmed = icon.trim();
            if trimmed.is_empty() {
                manifest.plugin.icon = None;
            } else if !trimmed.starts_with("data:") && !trimmed.contains("://") {
                let path = base_dir.join(trimmed);
                let encoded = encode_icon_file(&path).map_err(|why| {
                    ManifestError::Invalid(vec![format!("The icon `{trimmed}` {why}")])
                })?;
                manifest.plugin.icon = Some(encoded);
            }
        }
        manifest.checked()
    }

    /// Reads and checks a manifest as stored in a plugin file.
    pub fn from_json(bytes: &[u8]) -> Result<Self, ManifestError> {
        let manifest: Self = serde_json::from_slice(bytes)
            .map_err(|error| ManifestError::Unreadable(error.to_string()))?;
        manifest.checked()
    }

    /// The manifest as stored in a plugin file.
    pub fn to_json(&self) -> Vec<u8> {
        // A manifest holds only strings, numbers, and maps with string keys.
        serde_json::to_vec(self).unwrap_or_default()
    }

    fn checked(self) -> Result<Self, ManifestError> {
        let problems = self.problems();
        if problems.is_empty() {
            Ok(self)
        } else {
            Err(ManifestError::Invalid(problems))
        }
    }

    /// The setting named `key`.
    pub fn setting(&self, key: &str) -> Option<&Setting> {
        self.config.iter().find(|setting| setting.key == key)
    }

    /// Whether this server provides the host interface the plugin needs.
    pub fn host_supported(&self) -> bool {
        SUPPORTED_HOSTS.contains(&self.plugin.host.as_str())
    }

    /// Whether this manifest declares a persistent background activity
    /// (`FR-PLUGIN-091`).
    #[must_use]
    pub const fn has_background(&self) -> bool {
        self.sandbox.background.is_some()
    }

    /// The plugin's effective integration capabilities (`FR-PLUGIN-085`,
    /// `FR-PLUGIN-091`): those explicitly declared in the manifest (defaulting
    /// to `["automations"]` when it exports functions or triggers), always
    /// surfacing `"background"` when `[sandbox.background]` is declared and
    /// `"triggers"` when trigger events are declared.
    #[must_use]
    pub fn effective_capabilities_for(
        &self,
        has_functions: bool,
        has_triggers: bool,
    ) -> Vec<String> {
        let mut caps = if !self.plugin.capabilities.is_empty() {
            self.plugin.capabilities.clone()
        } else if has_functions || has_triggers {
            vec!["automations".to_owned()]
        } else {
            Vec::new()
        };
        let push_unique = |list: &mut Vec<String>, cap: &str| {
            if !list.iter().any(|existing| existing == cap) {
                list.push(cap.to_owned());
            }
        };
        if has_triggers {
            push_unique(&mut caps, "automations");
            push_unique(&mut caps, "triggers");
        }
        if self.has_background() {
            push_unique(&mut caps, "background");
        }
        caps
    }

    /// Convenience wrapper for [`Self::effective_capabilities_for`] without
    /// triggers.
    #[must_use]
    pub fn effective_capabilities(&self, has_automation_functions: bool) -> Vec<String> {
        self.effective_capabilities_for(has_automation_functions, false)
    }

    /// Everything wrong with the manifest itself, each in a sentence.
    pub fn problems(&self) -> Vec<String> {
        let mut problems = Vec::new();
        let info = &self.plugin;
        let id_ok = !info.id.is_empty()
            && info.id.len() <= 128
            && info.id.chars().all(|c| {
                c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '-' | '_')
            });
        if !id_ok {
            problems.push(format!(
                "The plugin id `{}` must be lower-case letters, digits, `.`, `-`, and `_`.",
                info.id
            ));
        }
        for (field, value, limit) in [
            ("name", &info.name, 100),
            ("version", &info.version, 64),
            ("host", &info.host, 64),
        ] {
            if value.trim().is_empty() || value.chars().count() > limit {
                problems.push(format!(
                    "The plugin's {field} must be set, in at most {limit} characters."
                ));
            }
        }
        if !info.public_key.is_empty() && verifying_key(&info.public_key).is_err() {
            problems.push(
                "The plugin's `public_key` must be the base64 of an ed25519 public key.".to_owned(),
            );
        }
        if let Some(icon) = info.icon.as_deref()
            && let Err(why) = validate_icon_data_uri(icon)
        {
            problems.push(format!("The plugin's icon is not valid: {why}"));
        }
        let mut caps = BTreeSet::new();
        for cap in &info.capabilities {
            if let Err(why) = validate_capability(cap) {
                problems.push(why);
            } else if !caps.insert(cap.as_str()) {
                problems.push(format!("The capability `{cap}` is declared twice."));
            }
        }

        let mut keys = BTreeSet::new();
        for setting in &self.config {
            problems.extend(setting.problems());
            if !keys.insert(setting.key.as_str()) {
                problems.push(format!("The setting `{}` is declared twice.", setting.key));
            }
        }

        for request in &self.sandbox.network {
            match (&request.url, &request.from_config) {
                (Some(url), None) => {
                    if let Err(why) = origin_of(url) {
                        problems.push(format!("The network destination `{url}` {why}"));
                    }
                }
                (None, Some(key)) => {
                    if self
                        .setting(key)
                        .is_none_or(|setting| setting.kind != SettingKind::Link)
                    {
                        problems.push(format!(
                            "The network destination `from_config = \"{key}\"` must name a `link` setting."
                        ));
                    }
                }
                _ => problems.push(
                    "A network destination is either `url` or `from_config`, not both or neither."
                        .to_owned(),
                ),
            }
        }
        if let Some(bg) = &self.sandbox.background {
            if bg.summary.trim().is_empty()
                || bg.summary.chars().count() > MAX_BACKGROUND_SUMMARY_CHARS
            {
                problems.push(format!(
                    "The `[sandbox.background]` section requires a non-empty `summary` of at most {MAX_BACKGROUND_SUMMARY_CHARS} characters."
                ));
            }
            if let Some(rpm) = bg.requests_per_minute
                && !(1..=crate::runtime::MAX_BACKGROUND_REQUESTS_PER_MINUTE).contains(&rpm)
            {
                problems.push(format!(
                    "The `[sandbox.background]` `requests_per_minute` must be between 1 and {}.",
                    crate::runtime::MAX_BACKGROUND_REQUESTS_PER_MINUTE
                ));
            }
            if let Some(epm) = bg.events_per_minute
                && !(1..=crate::runtime::MAX_BACKGROUND_EVENTS_PER_MINUTE).contains(&epm)
            {
                problems.push(format!(
                    "The `[sandbox.background]` `events_per_minute` must be between 1 and {}.",
                    crate::runtime::MAX_BACKGROUND_EVENTS_PER_MINUTE
                ));
            }
        }
        problems
    }
}

impl Setting {
    fn problems(&self) -> Vec<String> {
        let key = &self.key;
        let mut problems = Vec::new();
        if !is_identifier(key) {
            problems.push(format!(
                "The setting key `{key}` must be a lower-case identifier of at most {MAX_KEY_CHARS} characters."
            ));
        }
        if self.label.trim().is_empty() {
            problems.push(format!("The setting `{key}` needs a label."));
        }
        let numeric = matches!(self.kind, SettingKind::Integer | SettingKind::Number);
        let textual = matches!(
            self.kind,
            SettingKind::Text | SettingKind::Secret | SettingKind::Link | SettingKind::Texts
        );
        if (self.min.is_some() || self.max.is_some()) && !numeric {
            problems.push(format!(
                "The setting `{key}` has `min` or `max`, which only numbers have."
            ));
        }
        if let (Some(min), Some(max)) = (self.min, self.max)
            && min > max
        {
            problems.push(format!("The setting `{key}` has `min` above `max`."));
        }
        if self.max_length.is_some() && !textual {
            problems.push(format!(
                "The setting `{key}` has `max_length`, which only texts have."
            ));
        }
        if let Some(pattern) = &self.pattern {
            if !matches!(self.kind, SettingKind::Text | SettingKind::Texts) {
                problems.push(format!(
                    "The setting `{key}` has `pattern`, which only `text` and `texts` have."
                ));
            } else if let Err(why) = compile_pattern(pattern) {
                problems.push(format!("The setting `{key}` has a `pattern` that {why}"));
            }
        }
        match self.kind {
            SettingKind::Choice => {
                if self.options.is_empty() {
                    problems.push(format!("The choice `{key}` needs `options`."));
                }
                let mut values = BTreeSet::new();
                for option in &self.options {
                    if !values.insert(option.value.as_str()) {
                        problems.push(format!(
                            "The choice `{key}` has the option `{}` twice.",
                            option.value
                        ));
                    }
                }
            }
            _ if !self.options.is_empty() => problems.push(format!(
                "The setting `{key}` has `options`, which only choices have."
            )),
            _ => {}
        }
        match (&self.default, self.kind) {
            (Some(_), SettingKind::Secret) => {
                problems.push(format!("The secret `{key}` cannot have a default."));
            }
            (Some(default), _) => {
                if let Err(why) = self.check_value(default) {
                    problems.push(format!("The default of `{key}` does not fit: {why}"));
                }
            }
            (None, _) => {}
        }
        problems
    }

    /// Whether `value` fits this setting; why not, in a sentence.
    pub fn check_value(&self, value: &Value) -> Result<(), String> {
        match self.kind {
            SettingKind::Text | SettingKind::Secret => {
                let text = value.as_str().ok_or("It must be text.")?;
                self.check_text(text)
            }
            SettingKind::Link => {
                let text = value.as_str().ok_or("It must be a link.")?;
                self.check_length(text)?;
                let url = Url::parse(text).map_err(|_| "It must be a link.".to_owned())?;
                if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
                    return Err("It must be an `http` or `https` link.".to_owned());
                }
                Ok(())
            }
            SettingKind::Integer => {
                let number = value.as_i64().ok_or("It must be a whole number.")?;
                #[expect(
                    clippy::cast_precision_loss,
                    reason = "bounds are compared as numbers; whole numbers past 2^53 are not settings"
                )]
                let number = number as f64;
                self.check_range(number)
            }
            SettingKind::Number => {
                let number = value
                    .as_f64()
                    .filter(|number| number.is_finite())
                    .ok_or("It must be a number.")?;
                self.check_range(number)
            }
            SettingKind::Boolean => value
                .as_bool()
                .map(|_| ())
                .ok_or_else(|| "It must be true or false.".to_owned()),
            SettingKind::Choice => {
                let text = value.as_str().ok_or("It must be one of its choices.")?;
                if self.options.iter().any(|option| option.value == text) {
                    Ok(())
                } else {
                    let choices = self
                        .options
                        .iter()
                        .map(|option| option.value.as_str())
                        .collect::<Vec<_>>()
                        .join(", ");
                    Err(format!("It must be one of: {choices}."))
                }
            }
            SettingKind::Texts => {
                let items = value.as_array().ok_or("It must be a list of texts.")?;
                for item in items {
                    let text = item.as_str().ok_or("It must be a list of texts.")?;
                    self.check_text(text)?;
                }
                Ok(())
            }
        }
    }

    fn check_text(&self, text: &str) -> Result<(), String> {
        self.check_length(text)?;
        if let Some(pattern) = &self.pattern {
            let pattern = compile_pattern(pattern)?;
            if !pattern.is_match(text) {
                return Err("It does not have the form the plugin expects.".to_owned());
            }
        }
        Ok(())
    }

    fn check_length(&self, text: &str) -> Result<(), String> {
        match self.max_length {
            Some(limit) if text.chars().count() > limit => {
                Err(format!("It must be at most {limit} characters."))
            }
            _ => Ok(()),
        }
    }

    fn check_range(&self, number: f64) -> Result<(), String> {
        match (self.min, self.max) {
            (Some(min), Some(max)) if !(min..=max).contains(&number) => {
                Err(format!("It must be from {min} to {max}."))
            }
            (Some(min), None) if number < min => Err(format!("It must be at least {min}.")),
            (None, Some(max)) if number > max => Err(format!("It must be at most {max}.")),
            _ => Ok(()),
        }
    }
}

fn is_identifier(key: &str) -> bool {
    let mut chars = key.chars();
    chars.next().is_some_and(|first| first.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        && key.len() <= MAX_KEY_CHARS
}

/// Checks a capability identifier (`FR-PLUGIN-085`): lower-case ASCII letters,
/// digits, and `-`, starting with a letter, at most 64 characters.
pub fn validate_capability(cap: &str) -> Result<(), String> {
    let mut chars = cap.chars();
    let ok = chars.next().is_some_and(|first| first.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !cap.ends_with('-')
        && cap.len() <= MAX_CAPABILITY_CHARS;
    if ok {
        Ok(())
    } else {
        Err(format!(
            "The capability `{cap}` must be lower-case letters, digits, and `-` (at most {MAX_CAPABILITY_CHARS} characters)."
        ))
    }
}

/// Validates a bundled plugin icon data URI (`FR-PLUGIN-081`): only base64
/// `image/svg+xml`, `image/png`, `image/webp`, or `image/jpeg`, at most
/// [`MAX_ICON_BYTES`] decoded bytes, and no external URLs or active script
/// content in SVG payloads.
pub fn validate_icon_data_uri(icon: &str) -> Result<(), String> {
    const ALLOWED_PREFIXES: &[(&str, &str)] = &[
        ("data:image/svg+xml;base64,", "svg"),
        ("data:image/png;base64,", "png"),
        ("data:image/webp;base64,", "webp"),
        ("data:image/jpeg;base64,", "jpeg"),
    ];
    let trimmed = icon.trim();
    let Some((kind, payload)) = ALLOWED_PREFIXES
        .iter()
        .find_map(|(prefix, kind)| trimmed.strip_prefix(prefix).map(|rest| (*kind, rest)))
    else {
        return Err(
            "icons must be bundled as a base64 `data:image/(svg+xml|png|webp|jpeg);base64,...` URI (external URLs are not allowed)."
                .to_owned(),
        );
    };
    let bytes = BASE64
        .decode(payload)
        .map_err(|_| "its base64 data cannot be decoded.".to_owned())?;
    if bytes.is_empty() {
        return Err("it is empty.".to_owned());
    }
    if bytes.len() > MAX_ICON_BYTES {
        return Err(format!(
            "it is {} bytes, larger than the {MAX_ICON_BYTES}-byte limit.",
            bytes.len()
        ));
    }
    match kind {
        "png" if bytes.starts_with(b"\x89PNG\r\n\x1a\n") => Ok(()),
        "png" => Err("it is not a PNG image.".to_owned()),
        "jpeg" if bytes.starts_with(&[0xff, 0xd8, 0xff]) => Ok(()),
        "jpeg" => Err("it is not a JPEG image.".to_owned()),
        "webp" if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" => {
            Ok(())
        }
        "webp" => Err("it is not a WebP image.".to_owned()),
        "svg" => validate_svg_bytes(&bytes),
        _ => Err("unsupported icon format.".to_owned()),
    }
}

fn validate_svg_bytes(bytes: &[u8]) -> Result<(), String> {
    const FORBIDDEN: &[&str] = &[
        "<script",
        "javascript:",
        "<foreignobject",
        "onload=",
        "onerror=",
        "onclick=",
        "onmouseover=",
        "onfocus=",
        "href=\"http",
        "href='http",
        "url(http",
        "url(\"http",
        "url('http",
    ];
    let text = std::str::from_utf8(bytes).map_err(|_| "the SVG icon is not UTF-8.".to_owned())?;
    let lower = text.to_ascii_lowercase();
    if !lower.contains("<svg") || !lower.contains("</svg>") {
        return Err("it is not an SVG document.".to_owned());
    }
    for needle in FORBIDDEN {
        if lower.contains(needle) {
            return Err(format!(
                "the SVG icon contains forbidden content (`{needle}`)."
            ));
        }
    }
    Ok(())
}

/// Reads a local icon file (`.svg`, `.png`, `.webp`, `.jpg`/`.jpeg`) and
/// encodes it as a validated bundled data URI (`FR-PLUGIN-081`).
pub fn encode_icon_file(path: &Path) -> Result<String, String> {
    let mime = match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("jpg" | "jpeg") => "image/jpeg",
        _ => return Err("must be an .svg, .png, .webp, or .jpg/.jpeg file.".to_owned()),
    };
    let bytes = std::fs::read(path).map_err(|error| format!("cannot be read: {error}"))?;
    let uri = format!("data:{mime};base64,{}", BASE64.encode(&bytes));
    validate_icon_data_uri(&uri)?;
    Ok(uri)
}

/// A `pattern` compiled to match a whole text, within a size limit.
fn compile_pattern(pattern: &str) -> Result<Regex, String> {
    RegexBuilder::new(&format!("^(?:{pattern})$"))
        .size_limit(MAX_PATTERN_BYTES)
        .build()
        .map_err(|_| "is not a regular expression this server accepts.".to_owned())
}

/// Validates an `http` or `https` origin URL, including wildcard domain and
/// subdomain origins (`https://*.example.com`, `https://*`, `FR-PLUGIN-048`).
pub(crate) fn origin_of(text: &str) -> Result<crate::egress::Grant, &'static str> {
    crate::egress::Grant::parse_origin(text)
}

/// Reads the manifest from a plugin file's top-level `planrs-plugin` custom
/// section (FR-PLUGIN-013).
pub fn read_manifest(component: &[u8]) -> Result<Manifest, ManifestError> {
    let data = manifest_section(component)?.ok_or(ManifestError::Missing)?;
    Manifest::from_json(data)
}

/// The bytes of the component's top-level `planrs-plugin` section, if it has
/// one. Sections of nested modules and components are not the plugin's.
pub(crate) fn manifest_section(component: &[u8]) -> Result<Option<&[u8]>, ManifestError> {
    let mut depth = 0_usize;
    let mut found = None;
    for payload in Parser::new(0).parse_all(component) {
        let payload = payload.map_err(|error| ManifestError::NotComponent(error.to_string()))?;
        match payload {
            Payload::Version { encoding, .. } => {
                if depth == 0 && encoding != wasmparser::Encoding::Component {
                    return Err(ManifestError::NotComponent(
                        "it is a core module; build it as a component (for example with `--target wasm32-wasip2`)."
                            .to_owned(),
                    ));
                }
                depth += 1;
            }
            Payload::End(_) => depth = depth.saturating_sub(1),
            Payload::CustomSection(section) if depth == 1 && section.name() == SECTION => {
                if found.is_some() {
                    return Err(ManifestError::Duplicate);
                }
                if section.data().len() > MAX_SECTION_BYTES {
                    return Err(ManifestError::Unreadable(format!(
                        "it is larger than {MAX_SECTION_BYTES} bytes."
                    )));
                }
                found = Some(section.data());
            }
            _ => {}
        }
    }
    Ok(found)
}

/// Checks an installation's settings against the manifest (FR-PLUGIN-015):
/// every key is a setting of the plugin and not a secret, every value fits
/// its setting, and every required setting is set (`secrets_set` names the
/// secrets that are). Defaults count as set.
pub fn check_settings(
    manifest: &Manifest,
    settings: &Map<String, Value>,
    secrets_set: &BTreeSet<String>,
) -> Vec<SettingProblem> {
    let mut problems = Vec::new();
    let mut problem = |key: &str, message: String| {
        problems.push(SettingProblem {
            key: key.to_owned(),
            message,
        });
    };
    for key in settings.keys() {
        match manifest.setting(key) {
            None => problem(key, "This plugin has no such setting.".to_owned()),
            Some(setting) if setting.kind == SettingKind::Secret => {
                problem(
                    key,
                    "A secret is saved as a secret, not as a setting.".to_owned(),
                );
            }
            Some(_) => {}
        }
    }
    for key in secrets_set {
        if manifest
            .setting(key)
            .is_none_or(|setting| setting.kind != SettingKind::Secret)
        {
            problem(key, "This plugin has no such secret.".to_owned());
        }
    }
    for setting in &manifest.config {
        let key = &setting.key;
        if setting.kind == SettingKind::Secret {
            if setting.required && !secrets_set.contains(key) {
                problem(key, format!("{} is required.", setting.label));
            }
            continue;
        }
        match settings.get(key).filter(|value| !value.is_null()) {
            Some(value) => {
                if let Err(why) = setting.check_value(value) {
                    problem(key, format!("{}: {why}", setting.label));
                }
            }
            None if setting.required && setting.default.is_none() => {
                problem(key, format!("{} is required.", setting.label));
            }
            None => {}
        }
    }
    problems
}

/// The settings with each unset one that has a default set to it, without
/// `null`s.
pub fn settings_with_defaults(
    manifest: &Manifest,
    settings: &Map<String, Value>,
) -> Map<String, Value> {
    let mut filled = settings
        .iter()
        .filter(|(_, value)| !value.is_null())
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect::<Map<_, _>>();
    for setting in &manifest.config {
        if let Some(default) = &setting.default
            && setting.kind != SettingKind::Secret
            && !filled.contains_key(&setting.key)
        {
            filled.insert(setting.key.clone(), default.clone());
        }
    }
    filled
}
