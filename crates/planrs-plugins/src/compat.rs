//! Compatibility and breaking-change analysis between an installed plugin and
//! a candidate update (DR-0084, `FR-PLUGIN-083`, `FR-PLUGIN-085`).

use std::collections::{BTreeMap, BTreeSet};

use planrs_automation::dsl::Type;
use planrs_automation::plugins::{PluginFunction, PluginFunctionKind, PluginTrigger};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::egress::{Grant, requested_grants};
use crate::manifest::{Manifest, SettingKind, settings_with_defaults};
use crate::runtime::Limits;
use crate::version::{is_downgrade, is_major_bump, is_pre_one_minor_bump};

/// How disruptive a detected change is when updating an installation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeSeverity {
    /// Breaks existing automations, settings, capabilities, or host API;
    /// requires explicit administrator acknowledgement (`FR-PLUGIN-083`).
    Breaking,
    /// Notable permission, capability, or pre-1.0 behavioral notice.
    Warning,
    /// Additive or non-breaking improvement.
    Info,
}

/// Which surface of the plugin changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeCategory {
    Version,
    Host,
    Capability,
    Api,
    Config,
    Sandbox,
}

/// One change found between the current installation and the candidate update.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompatibilityChange {
    pub severity: ChangeSeverity,
    pub category: ChangeCategory,
    /// Stable machine-readable code (e.g. `function_removed`, `setting_required`).
    pub code: String,
    /// Affected symbol, setting key, capability, or destination.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    /// Human-readable description shown before confirming the update.
    pub message: String,
}

/// Full compatibility diff between an installed version and a candidate update.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompatibilityReport {
    pub from_version: String,
    pub to_version: String,
    pub has_breaking: bool,
    pub changes: Vec<CompatibilityChange>,
}

/// Snapshot of the current installation compared against a candidate update.
#[derive(Debug, Clone, Copy)]
pub struct InstalledSnapshot<'a> {
    pub manifest: &'a Manifest,
    pub functions: &'a [PluginFunction],
    pub triggers: &'a [PluginTrigger],
    pub settings: &'a Map<String, Value>,
    pub secret_keys: &'a BTreeSet<String>,
    pub grants: &'a [Grant],
    pub limits: Limits,
}

/// Snapshot of the candidate plugin version.
#[derive(Debug, Clone, Copy)]
pub struct CandidateSnapshot<'a> {
    pub manifest: &'a Manifest,
    pub functions: &'a [PluginFunction],
    pub triggers: &'a [PluginTrigger],
}

/// Compares an existing installation against a candidate version's manifest
/// and exported API, classifying breaking changes, warnings, and additive
/// changes (`FR-PLUGIN-083`, `FR-PLUGIN-085`, `FR-PLUGIN-093`).
#[must_use]
pub fn diff_installation(
    current: InstalledSnapshot<'_>,
    next: CandidateSnapshot<'_>,
) -> CompatibilityReport {
    let mut changes = Vec::new();
    let from_version = current.manifest.plugin.version.clone();
    let to_version = next.manifest.plugin.version.clone();

    check_version(&from_version, &to_version, &mut changes);
    check_host(current.manifest, next.manifest, &mut changes);
    check_capabilities(current, next, &mut changes);
    check_functions(current.functions, next.functions, &mut changes);
    check_triggers(current.triggers, next.triggers, &mut changes);
    check_config(current, next.manifest, &mut changes);
    check_sandbox(current, next.manifest, &mut changes);

    // Order most severe first, keeping deterministic insertion order within severity.
    changes.sort_by_key(|change| change.severity);
    let has_breaking = changes
        .iter()
        .any(|change| change.severity == ChangeSeverity::Breaking);

    CompatibilityReport {
        from_version,
        to_version,
        has_breaking,
        changes,
    }
}

fn push(
    out: &mut Vec<CompatibilityChange>,
    severity: ChangeSeverity,
    category: ChangeCategory,
    code: &str,
    subject: Option<String>,
    message: String,
) {
    out.push(CompatibilityChange {
        severity,
        category,
        code: code.to_owned(),
        subject,
        message,
    });
}

fn check_version(from: &str, to: &str, out: &mut Vec<CompatibilityChange>) {
    if is_downgrade(from, to) {
        push(
            out,
            ChangeSeverity::Warning,
            ChangeCategory::Version,
            "version_downgrade",
            Some(format!("{from} -> {to}")),
            format!("Downgrading from {from} to {to} may not match stored plugin data."),
        );
    } else if is_major_bump(from, to) {
        push(
            out,
            ChangeSeverity::Breaking,
            ChangeCategory::Version,
            "major_version_bump",
            Some(format!("{from} -> {to}")),
            format!(
                "Major version upgrade ({from} to {to}) may introduce breaking behavioral changes."
            ),
        );
    } else if is_pre_one_minor_bump(from, to) {
        push(
            out,
            ChangeSeverity::Warning,
            ChangeCategory::Version,
            "pre_one_minor_bump",
            Some(format!("{from} -> {to}")),
            format!(
                "Pre-1.0 minor version upgrade ({from} to {to}) may include behavioral changes."
            ),
        );
    }
}

fn check_host(current: &Manifest, next: &Manifest, out: &mut Vec<CompatibilityChange>) {
    if current.plugin.host != next.plugin.host {
        push(
            out,
            ChangeSeverity::Breaking,
            ChangeCategory::Host,
            "host_changed",
            Some(next.plugin.host.clone()),
            format!(
                "Host API requirement changed from `{}` to `{}`.",
                current.plugin.host, next.plugin.host
            ),
        );
    }
}

fn check_capabilities(
    current: InstalledSnapshot<'_>,
    next: CandidateSnapshot<'_>,
    out: &mut Vec<CompatibilityChange>,
) {
    let cur_caps: BTreeSet<String> = current
        .manifest
        .effective_capabilities_for(!current.functions.is_empty(), !current.triggers.is_empty())
        .into_iter()
        .collect();
    let next_caps: BTreeSet<String> = next
        .manifest
        .effective_capabilities_for(!next.functions.is_empty(), !next.triggers.is_empty())
        .into_iter()
        .collect();
    for removed in cur_caps.difference(&next_caps) {
        push(
            out,
            ChangeSeverity::Breaking,
            ChangeCategory::Capability,
            "capability_removed",
            Some(removed.clone()),
            format!("Removed integration capability `{removed}`."),
        );
    }
    for added in next_caps.difference(&cur_caps) {
        push(
            out,
            ChangeSeverity::Warning,
            ChangeCategory::Capability,
            "capability_added",
            Some(added.clone()),
            format!("Adds new integration capability `{added}`."),
        );
    }
}

fn check_functions(
    current: &[PluginFunction],
    next: &[PluginFunction],
    out: &mut Vec<CompatibilityChange>,
) {
    let next_by_name: BTreeMap<&str, &PluginFunction> = next
        .iter()
        .map(|function| (function.name.as_str(), function))
        .collect();
    let cur_by_name: BTreeMap<&str, &PluginFunction> = current
        .iter()
        .map(|function| (function.name.as_str(), function))
        .collect();

    for cur_fn in current {
        let Some(next_fn) = next_by_name.get(cur_fn.name.as_str()).copied() else {
            push(
                out,
                ChangeSeverity::Breaking,
                ChangeCategory::Api,
                "function_removed",
                Some(cur_fn.name.clone()),
                format!(
                    "Removed function `{}`. Automations calling it will fail.",
                    cur_fn.name
                ),
            );
            continue;
        };
        if cur_fn.kind != next_fn.kind {
            let kind_label = |kind: PluginFunctionKind| match kind {
                PluginFunctionKind::Query => "query (read-only)",
                PluginFunctionKind::Command => "command (acts)",
            };
            push(
                out,
                ChangeSeverity::Breaking,
                ChangeCategory::Api,
                "function_kind_changed",
                Some(cur_fn.name.clone()),
                format!(
                    "Function `{}` changed from {} to {}.",
                    cur_fn.name,
                    kind_label(cur_fn.kind),
                    kind_label(next_fn.kind)
                ),
            );
        }
        if cur_fn.params.len() == next_fn.params.len() {
            for (index, (cur_param, next_param)) in
                cur_fn.params.iter().zip(&next_fn.params).enumerate()
            {
                if !param_type_compatible(&cur_param.ty, &next_param.ty) {
                    push(
                        out,
                        ChangeSeverity::Breaking,
                        ChangeCategory::Api,
                        "param_type_changed",
                        Some(format!("{}.{}", cur_fn.name, next_param.name)),
                        format!(
                            "Parameter #{} (`{}`) of `{}` changed from {} to {}.",
                            index + 1,
                            next_param.name,
                            cur_fn.name,
                            cur_param.ty.name(),
                            next_param.ty.name()
                        ),
                    );
                }
            }
        } else {
            push(
                out,
                ChangeSeverity::Breaking,
                ChangeCategory::Api,
                "param_count_changed",
                Some(cur_fn.name.clone()),
                format!(
                    "Function `{}` now takes {} parameter(s) instead of {}.",
                    cur_fn.name,
                    next_fn.params.len(),
                    cur_fn.params.len()
                ),
            );
        }
        diff_return_type(&cur_fn.name, "", &cur_fn.returns, &next_fn.returns, out);
    }

    for next_fn in next {
        if !cur_by_name.contains_key(next_fn.name.as_str()) {
            push(
                out,
                ChangeSeverity::Info,
                ChangeCategory::Api,
                "function_added",
                Some(next_fn.name.clone()),
                format!("Added function `{}`.", next_fn.name),
            );
        }
    }
}

fn check_triggers(
    current: &[PluginTrigger],
    next: &[PluginTrigger],
    out: &mut Vec<CompatibilityChange>,
) {
    let next_by_name: BTreeMap<&str, &PluginTrigger> = next
        .iter()
        .map(|trigger| (trigger.name.as_str(), trigger))
        .collect();
    let cur_by_name: BTreeMap<&str, &PluginTrigger> = current
        .iter()
        .map(|trigger| (trigger.name.as_str(), trigger))
        .collect();

    for cur_trigger in current {
        let Some(next_trigger) = next_by_name.get(cur_trigger.name.as_str()).copied() else {
            push(
                out,
                ChangeSeverity::Breaking,
                ChangeCategory::Api,
                "trigger_removed",
                Some(cur_trigger.name.clone()),
                format!(
                    "Removed trigger `{}`. Automations listening to it will stop firing.",
                    cur_trigger.name
                ),
            );
            continue;
        };
        // Input parameters of a trigger are part of every subscribed automation
        // header (`FR-PLUGIN-093`, `FR-PLUGIN-099`), so changing arity or
        // narrowing/replacing a parameter type breaks existing automations.
        let cur_len = cur_trigger.params.len();
        let next_len = next_trigger.params.len();
        if next_len > cur_len {
            for added in &next_trigger.params[cur_len..] {
                push(
                    out,
                    ChangeSeverity::Breaking,
                    ChangeCategory::Api,
                    "trigger_param_added",
                    Some(format!("{}.{}", cur_trigger.name, added.name)),
                    format!(
                        "Trigger `{}` added required input parameter `{}` ({}).",
                        cur_trigger.name,
                        added.name,
                        added.ty.name()
                    ),
                );
            }
        } else if next_len < cur_len {
            for removed in &cur_trigger.params[next_len..] {
                push(
                    out,
                    ChangeSeverity::Breaking,
                    ChangeCategory::Api,
                    "trigger_param_removed",
                    Some(format!("{}.{}", cur_trigger.name, removed.name)),
                    format!(
                        "Trigger `{}` removed input parameter `{}`.",
                        cur_trigger.name, removed.name
                    ),
                );
            }
        }
        for (old_param, new_param) in cur_trigger.params.iter().zip(&next_trigger.params) {
            if !param_type_compatible(&old_param.ty, &new_param.ty) {
                push(
                    out,
                    ChangeSeverity::Breaking,
                    ChangeCategory::Api,
                    "trigger_param_type_changed",
                    Some(format!("{}.{}", cur_trigger.name, old_param.name)),
                    format!(
                        "Input parameter `{}` of trigger `{}` changed from {} to {}.",
                        old_param.name,
                        cur_trigger.name,
                        old_param.ty.name(),
                        new_param.ty.name()
                    ),
                );
            }
        }
        diff_trigger_payload(
            &cur_trigger.name,
            "",
            &cur_trigger.payload,
            &next_trigger.payload,
            out,
        );
    }

    for next_trigger in next {
        if !cur_by_name.contains_key(next_trigger.name.as_str()) {
            push(
                out,
                ChangeSeverity::Info,
                ChangeCategory::Api,
                "trigger_added",
                Some(next_trigger.name.clone()),
                format!("Added trigger `{}`.", next_trigger.name),
            );
        }
    }
}

/// Compares a trigger payload type covariantly (`FR-PLUGIN-093`): removing or
/// incompatibly changing a field breaks automations reading `trigger.<field>`.
fn diff_trigger_payload(
    trigger: &str,
    path: &str,
    old: &Type,
    new: &Type,
    out: &mut Vec<CompatibilityChange>,
) {
    if old == new {
        return;
    }
    match (old, new) {
        (Type::Record { fields: old_fields }, Type::Record { fields: new_fields }) => {
            for (field, old_ty) in old_fields {
                let field_path = if path.is_empty() {
                    field.clone()
                } else {
                    format!("{path}.{field}")
                };
                match new_fields.get(field) {
                    None => push(
                        out,
                        ChangeSeverity::Breaking,
                        ChangeCategory::Api,
                        "trigger_field_removed",
                        Some(format!("{trigger}.{field_path}")),
                        format!("Trigger `{trigger}` removed payload field `{field_path}`."),
                    ),
                    Some(new_ty) => {
                        diff_trigger_payload(trigger, &field_path, old_ty, new_ty, out);
                    }
                }
            }
            for (field, new_ty) in new_fields {
                if !old_fields.contains_key(field) {
                    let field_path = if path.is_empty() {
                        field.clone()
                    } else {
                        format!("{path}.{field}")
                    };
                    push(
                        out,
                        ChangeSeverity::Info,
                        ChangeCategory::Api,
                        "trigger_field_added",
                        Some(format!("{trigger}.{field_path}")),
                        format!(
                            "Trigger `{trigger}` added payload field `{field_path}` ({}).",
                            new_ty.name()
                        ),
                    );
                }
            }
        }
        (
            Type::List {
                item: Some(old_item),
            },
            Type::List {
                item: Some(new_item),
            },
        ) => {
            diff_trigger_payload(trigger, path, old_item, new_item, out);
        }
        _ => {
            let subject = if path.is_empty() {
                trigger.to_owned()
            } else {
                format!("{trigger}.{path}")
            };
            let target = if path.is_empty() {
                format!("Payload of trigger `{trigger}`")
            } else {
                format!("Payload field `{path}` of trigger `{trigger}`")
            };
            push(
                out,
                ChangeSeverity::Breaking,
                ChangeCategory::Api,
                "trigger_type_changed",
                Some(subject),
                format!("{target} changed from {} to {}.", old.name(), new.name()),
            );
        }
    }
}

/// Whether callers passing a value of `old` can still call a parameter expecting `new`
/// (contravariant: accepting a wider type is safe; narrowing or requiring new fields breaks).
fn param_type_compatible(old: &Type, new: &Type) -> bool {
    if old == new {
        return true;
    }
    match (old, new) {
        (_, Type::Any) | (Type::Integer, Type::Float) => true,
        (Type::List { item: old_item }, Type::List { item: new_item }) => {
            match (old_item, new_item) {
                (_, None) => true,
                (Some(a), Some(b)) => param_type_compatible(a, b),
                (None, Some(_)) => false,
            }
        }
        (Type::Record { fields: old_fields }, Type::Record { fields: new_fields }) => {
            new_fields.iter().all(|(name, new_ty)| {
                old_fields
                    .get(name)
                    .is_some_and(|old_ty| param_type_compatible(old_ty, new_ty))
            })
        }
        _ => false,
    }
}

/// Compares a function's return type covariantly: removing or incompatibly
/// changing a record field is breaking; adding a new field is additive.
fn diff_return_type(
    function: &str,
    path: &str,
    old: &Type,
    new: &Type,
    out: &mut Vec<CompatibilityChange>,
) {
    if old == new {
        return;
    }
    match (old, new) {
        (Type::Record { fields: old_fields }, Type::Record { fields: new_fields }) => {
            for (field, old_ty) in old_fields {
                let field_path = if path.is_empty() {
                    field.clone()
                } else {
                    format!("{path}.{field}")
                };
                match new_fields.get(field) {
                    None => push(
                        out,
                        ChangeSeverity::Breaking,
                        ChangeCategory::Api,
                        "return_field_removed",
                        Some(format!("{function}.{field_path}")),
                        format!("Return value of `{function}` removed field `{field_path}`."),
                    ),
                    Some(new_ty) => diff_return_type(function, &field_path, old_ty, new_ty, out),
                }
            }
            for (field, new_ty) in new_fields {
                if !old_fields.contains_key(field) {
                    let field_path = if path.is_empty() {
                        field.clone()
                    } else {
                        format!("{path}.{field}")
                    };
                    push(
                        out,
                        ChangeSeverity::Info,
                        ChangeCategory::Api,
                        "return_field_added",
                        Some(format!("{function}.{field_path}")),
                        format!(
                            "Return value of `{function}` added field `{field_path}` ({}).",
                            new_ty.name()
                        ),
                    );
                }
            }
        }
        (
            Type::List {
                item: Some(old_item),
            },
            Type::List {
                item: Some(new_item),
            },
        ) => {
            diff_return_type(function, path, old_item, new_item, out);
        }
        _ => {
            let subject = if path.is_empty() {
                function.to_owned()
            } else {
                format!("{function}.{path}")
            };
            let target = if path.is_empty() {
                format!("Return type of `{function}`")
            } else {
                format!("Return field `{path}` of `{function}`")
            };
            push(
                out,
                ChangeSeverity::Breaking,
                ChangeCategory::Api,
                "return_type_changed",
                Some(subject),
                format!("{target} changed from {} to {}.", old.name(), new.name()),
            );
        }
    }
}

fn setting_kind_label(kind: SettingKind) -> &'static str {
    match kind {
        SettingKind::Text => "text",
        SettingKind::Secret => "secret",
        SettingKind::Link => "link",
        SettingKind::Integer => "integer",
        SettingKind::Number => "number",
        SettingKind::Boolean => "boolean",
        SettingKind::Choice => "choice",
        SettingKind::Texts => "texts",
    }
}

fn check_config(
    current: InstalledSnapshot<'_>,
    next: &Manifest,
    out: &mut Vec<CompatibilityChange>,
) {
    let cur_by_key: BTreeMap<&str, _> = current
        .manifest
        .config
        .iter()
        .map(|setting| (setting.key.as_str(), setting))
        .collect();
    let next_by_key: BTreeMap<&str, _> = next
        .config
        .iter()
        .map(|setting| (setting.key.as_str(), setting))
        .collect();

    for cur_setting in &current.manifest.config {
        let key = cur_setting.key.as_str();
        let has_saved_value = if cur_setting.kind == SettingKind::Secret {
            current.secret_keys.contains(key)
        } else {
            current
                .settings
                .get(key)
                .is_some_and(|value| !value.is_null())
        };
        let Some(next_setting) = next_by_key.get(key).copied() else {
            if has_saved_value {
                push(
                    out,
                    ChangeSeverity::Breaking,
                    ChangeCategory::Config,
                    "setting_removed",
                    Some(cur_setting.key.clone()),
                    format!(
                        "Removed setting `{}` (`{key}`), which is currently configured.",
                        cur_setting.label
                    ),
                );
            } else {
                push(
                    out,
                    ChangeSeverity::Info,
                    ChangeCategory::Config,
                    "setting_removed_unused",
                    Some(cur_setting.key.clone()),
                    format!("Removed unused setting `{}` (`{key}`).", cur_setting.label),
                );
            }
            continue;
        };

        if cur_setting.kind != next_setting.kind {
            push(
                out,
                ChangeSeverity::Breaking,
                ChangeCategory::Config,
                "setting_kind_changed",
                Some(cur_setting.key.clone()),
                format!(
                    "Setting `{}` (`{key}`) changed type from {} to {}.",
                    next_setting.label,
                    setting_kind_label(cur_setting.kind),
                    setting_kind_label(next_setting.kind)
                ),
            );
            continue;
        }

        if next_setting.kind != SettingKind::Secret
            && let Some(saved) = current.settings.get(key).filter(|value| !value.is_null())
            && let Err(why) = next_setting.check_value(saved)
        {
            push(
                out,
                ChangeSeverity::Breaking,
                ChangeCategory::Config,
                "setting_value_incompatible",
                Some(cur_setting.key.clone()),
                format!(
                    "Current value for `{}` (`{key}`) is no longer valid: {why}",
                    next_setting.label
                ),
            );
        }

        if next_setting.required && next_setting.default.is_none() && !has_saved_value {
            push(
                out,
                ChangeSeverity::Breaking,
                ChangeCategory::Config,
                "setting_now_required",
                Some(cur_setting.key.clone()),
                format!(
                    "Setting `{}` (`{key}`) is now required and must be set before updating.",
                    next_setting.label
                ),
            );
        }
    }

    for next_setting in &next.config {
        if cur_by_key.contains_key(next_setting.key.as_str()) {
            continue;
        }
        if next_setting.required && next_setting.default.is_none() {
            push(
                out,
                ChangeSeverity::Breaking,
                ChangeCategory::Config,
                "setting_added_required",
                Some(next_setting.key.clone()),
                format!(
                    "New required setting `{}` (`{}`) must be configured before updating.",
                    next_setting.label, next_setting.key
                ),
            );
        } else {
            push(
                out,
                ChangeSeverity::Info,
                ChangeCategory::Config,
                "setting_added",
                Some(next_setting.key.clone()),
                format!(
                    "Added optional setting `{}` (`{}`).",
                    next_setting.label, next_setting.key
                ),
            );
        }
    }
}

fn same_destination(left: &Grant, right: &Grant) -> bool {
    left.scheme.eq_ignore_ascii_case(&right.scheme)
        && left.host.eq_ignore_ascii_case(&right.host)
        && left.port == right.port
}

fn check_sandbox(
    current: InstalledSnapshot<'_>,
    next: &Manifest,
    out: &mut Vec<CompatibilityChange>,
) {
    let filled = settings_with_defaults(next, current.settings);
    let asked = requested_grants(&next.sandbox, &filled);
    for grant in asked {
        if !current
            .grants
            .iter()
            .any(|existing| same_destination(existing, &grant))
        {
            let origin = match grant.port {
                Some(port) => format!("{}://{}:{port}", grant.scheme, grant.host),
                None => format!("{}://{}", grant.scheme, grant.host),
            };
            push(
                out,
                ChangeSeverity::Warning,
                ChangeCategory::Sandbox,
                "network_grant_requested",
                Some(origin.clone()),
                format!("Requests network access to new destination `{origin}`."),
            );
        }
    }

    let next_limits = Limits::from_request(&next.sandbox);
    if next_limits.memory_mib > current.limits.memory_mib {
        push(
            out,
            ChangeSeverity::Warning,
            ChangeCategory::Sandbox,
            "limit_increase_requested",
            Some("memory_mib".to_owned()),
            format!(
                "Requests higher memory limit ({} MiB vs current {} MiB).",
                next_limits.memory_mib, current.limits.memory_mib
            ),
        );
    }
    if next_limits.call_timeout_ms > current.limits.call_timeout_ms {
        push(
            out,
            ChangeSeverity::Warning,
            ChangeCategory::Sandbox,
            "limit_increase_requested",
            Some("call_timeout_ms".to_owned()),
            format!(
                "Requests higher call timeout ({} ms vs current {} ms).",
                next_limits.call_timeout_ms, current.limits.call_timeout_ms
            ),
        );
    }
    if next_limits.request_timeout_ms > current.limits.request_timeout_ms {
        push(
            out,
            ChangeSeverity::Warning,
            ChangeCategory::Sandbox,
            "limit_increase_requested",
            Some("request_timeout_ms".to_owned()),
            format!(
                "Requests higher HTTP request timeout ({} ms vs current {} ms).",
                next_limits.request_timeout_ms, current.limits.request_timeout_ms
            ),
        );
    }
    if next_limits.requests_per_call > current.limits.requests_per_call {
        push(
            out,
            ChangeSeverity::Warning,
            ChangeCategory::Sandbox,
            "limit_increase_requested",
            Some("requests_per_call".to_owned()),
            format!(
                "Requests more web requests per call ({} vs current {}).",
                next_limits.requests_per_call, current.limits.requests_per_call
            ),
        );
    }
    if next_limits.storage_bytes > current.limits.storage_bytes {
        push(
            out,
            ChangeSeverity::Warning,
            ChangeCategory::Sandbox,
            "limit_increase_requested",
            Some("storage_bytes".to_owned()),
            format!(
                "Requests larger storage quota ({} bytes vs current {} bytes).",
                next_limits.storage_bytes, current.limits.storage_bytes
            ),
        );
    }
    match (
        &current.manifest.sandbox.background,
        &next.sandbox.background,
    ) {
        (None, Some(bg)) => push(
            out,
            ChangeSeverity::Breaking,
            ChangeCategory::Sandbox,
            "background_added",
            Some("background".to_owned()),
            format!(
                "Adds a persistent server-side background activity: {}",
                bg.summary.trim()
            ),
        ),
        (Some(_), None) => push(
            out,
            ChangeSeverity::Breaking,
            ChangeCategory::Sandbox,
            "background_removed",
            Some("background".to_owned()),
            "Removes its persistent background activity.".to_owned(),
        ),
        (Some(_), Some(_)) => {
            if next_limits.background_requests_per_minute
                > current.limits.background_requests_per_minute
            {
                push(
                    out,
                    ChangeSeverity::Warning,
                    ChangeCategory::Sandbox,
                    "limit_increase_requested",
                    Some("background_requests_per_minute".to_owned()),
                    format!(
                        "Requests more background web requests per minute ({} vs current {}).",
                        next_limits.background_requests_per_minute,
                        current.limits.background_requests_per_minute
                    ),
                );
            }
            if next_limits.background_events_per_minute
                > current.limits.background_events_per_minute
            {
                push(
                    out,
                    ChangeSeverity::Warning,
                    ChangeCategory::Sandbox,
                    "limit_increase_requested",
                    Some("background_events_per_minute".to_owned()),
                    format!(
                        "Requests more background trigger events per minute ({} vs current {}).",
                        next_limits.background_events_per_minute,
                        current.limits.background_events_per_minute
                    ),
                );
            }
        }
        (None, None) => {}
    }
}
