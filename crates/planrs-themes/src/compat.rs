//! Upgrade compatibility diffing for theme installations
//! (DR-0105, `FR-THEME-015`).

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::contrast::{ContrastLevel, audit_theme_contrast};
use crate::manifest::{ThemeManifest, ThemeOptionKind};
use crate::version::{is_downgrade, is_major_bump};

/// Impact severity of a theme upgrade change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeSeverity {
    Breaking,
    Warning,
    Info,
}

/// Area changed between an installed theme and a candidate update.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeCategory {
    Version,
    Schema,
    Schemes,
    Options,
    Contrast,
}

/// One structured upgrade change surfaced during update inspection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeCompatibilityChange {
    pub severity: ChangeSeverity,
    pub category: ChangeCategory,
    pub code: String,
    pub subject: String,
    pub message: String,
}

/// Result of comparing an installed theme manifest against a candidate upgrade.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeCompatibilityReport {
    pub from_version: String,
    pub to_version: String,
    pub has_breaking: bool,
    pub changes: Vec<ThemeCompatibilityChange>,
}

/// Compares `current` and `candidate` theme manifests (`FR-THEME-015`).
#[must_use]
pub fn diff_theme_installation(
    current: &ThemeManifest,
    candidate: &ThemeManifest,
) -> ThemeCompatibilityReport {
    let mut changes = Vec::new();
    let push = |list: &mut Vec<ThemeCompatibilityChange>,
                severity: ChangeSeverity,
                category: ChangeCategory,
                code: &str,
                subject: &str,
                message: String| {
        list.push(ThemeCompatibilityChange {
            severity,
            category,
            code: code.to_owned(),
            subject: subject.to_owned(),
            message,
        });
    };

    if is_downgrade(&current.version, &candidate.version) {
        push(
            &mut changes,
            ChangeSeverity::Breaking,
            ChangeCategory::Version,
            "version_downgrade",
            &candidate.version,
            format!(
                "Version {} is older than installed version {}.",
                candidate.version, current.version
            ),
        );
    } else if is_major_bump(&current.version, &candidate.version) {
        push(
            &mut changes,
            ChangeSeverity::Warning,
            ChangeCategory::Version,
            "major_version_bump",
            &candidate.version,
            format!(
                "Major version bump from {} to {}.",
                current.version, candidate.version
            ),
        );
    }

    if current.schema != candidate.schema {
        push(
            &mut changes,
            ChangeSeverity::Breaking,
            ChangeCategory::Schema,
            "schema_changed",
            &candidate.schema,
            format!(
                "Theme schema changed from `{}` to `{}`.",
                current.schema, candidate.schema
            ),
        );
    }

    let current_schemes: BTreeSet<_> = current.supported_schemes().into_iter().collect();
    let candidate_schemes: BTreeSet<_> = candidate.supported_schemes().into_iter().collect();
    for dropped in current_schemes.difference(&candidate_schemes) {
        push(
            &mut changes,
            ChangeSeverity::Breaking,
            ChangeCategory::Schemes,
            "scheme_removed",
            &format!("{dropped:?}").to_ascii_lowercase(),
            format!("Removes support for {dropped:?} mode."),
        );
    }
    for added in candidate_schemes.difference(&current_schemes) {
        push(
            &mut changes,
            ChangeSeverity::Info,
            ChangeCategory::Schemes,
            "scheme_added",
            &format!("{added:?}").to_ascii_lowercase(),
            format!("Adds support for {added:?} mode."),
        );
    }

    let cur_opts: BTreeMap<_, _> = current
        .options
        .iter()
        .map(|opt| (opt.key.as_str(), opt))
        .collect();
    let cand_opts: BTreeMap<_, _> = candidate
        .options
        .iter()
        .map(|opt| (opt.key.as_str(), opt))
        .collect();

    for (key, cur_opt) in &cur_opts {
        let Some(cand_opt) = cand_opts.get(key) else {
            push(
                &mut changes,
                ChangeSeverity::Breaking,
                ChangeCategory::Options,
                "option_removed",
                key,
                format!("Removes customization option `{key}`."),
            );
            continue;
        };
        if cur_opt.kind != cand_opt.kind {
            push(
                &mut changes,
                ChangeSeverity::Breaking,
                ChangeCategory::Options,
                "option_kind_changed",
                key,
                format!(
                    "Option `{key}` changed type from {:?} to {:?}.",
                    cur_opt.kind, cand_opt.kind
                ),
            );
            continue;
        }
        if matches!(cur_opt.kind, ThemeOptionKind::Choice | ThemeOptionKind::Hue) {
            let cand_choices: BTreeSet<&str> =
                cand_opt.choices.iter().map(|c| c.value.as_str()).collect();
            for old_choice in &cur_opt.choices {
                if !cand_choices.contains(old_choice.value.as_str()) {
                    push(
                        &mut changes,
                        ChangeSeverity::Breaking,
                        ChangeCategory::Options,
                        "option_choice_removed",
                        &format!("{key}.{}", old_choice.value),
                        format!("Removes choice `{}` from option `{key}`.", old_choice.value),
                    );
                }
            }
        }
    }
    for key in cand_opts.keys() {
        if !cur_opts.contains_key(key) {
            push(
                &mut changes,
                ChangeSeverity::Info,
                ChangeCategory::Options,
                "option_added",
                key,
                format!("Adds customization option `{key}`."),
            );
        }
    }

    let cur_contrast = audit_theme_contrast(current);
    let cand_contrast = audit_theme_contrast(candidate);
    let cur_failures: BTreeSet<_> = cur_contrast
        .issues
        .iter()
        .filter(|i| i.level == ContrastLevel::Fail)
        .map(|i| {
            (
                i.scheme,
                i.foreground_token.as_str(),
                i.background_token.as_str(),
            )
        })
        .collect();
    for issue in &cand_contrast.issues {
        if issue.level == ContrastLevel::Fail
            && !cur_failures.contains(&(
                issue.scheme,
                issue.foreground_token.as_str(),
                issue.background_token.as_str(),
            ))
        {
            push(
                &mut changes,
                ChangeSeverity::Breaking,
                ChangeCategory::Contrast,
                "contrast_regression",
                &format!("{}/{}", issue.foreground_token, issue.background_token),
                issue.message.clone(),
            );
        }
    }

    let has_breaking = changes
        .iter()
        .any(|change| change.severity == ChangeSeverity::Breaking);

    ThemeCompatibilityReport {
        from_version: current.version.clone(),
        to_version: candidate.version.clone(),
        has_breaking,
        changes,
    }
}
