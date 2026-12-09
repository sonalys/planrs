//! Compatibility and breaking-change detection between an installed plugin
//! and a candidate update (DR-0084, `FR-PLUGIN-083`, `FR-PLUGIN-085`).

use std::collections::{BTreeMap, BTreeSet};

use planrs_automation::dsl::Type;
use planrs_automation::plugins::{PluginFunction, PluginFunctionKind, PluginParam};
use planrs_plugins::{
    CandidateSnapshot, ChangeCategory, ChangeSeverity, Grant, InstalledSnapshot, Limits, Manifest,
    diff_installation,
};
use serde_json::{Map, json};

fn base_manifest(extra: &str) -> Manifest {
    Manifest::from_toml(&format!(
        r#"
[plugin]
id = "acme.demo"
name = "Demo"
version = "1.0.0"
host = "planrs:plugin@0.1.0"
capabilities = ["automations"]
{extra}
"#
    ))
    .unwrap()
}

fn current_fn() -> PluginFunction {
    PluginFunction {
        name: "current".to_owned(),
        wit_name: "current".to_owned(),
        kind: PluginFunctionKind::Query,
        about: String::new(),
        params: vec![PluginParam {
            name: "place".to_owned(),
            ty: Type::Coordinates,
            about: String::new(),
        }],
        returns: Type::Record {
            fields: BTreeMap::from([
                ("temperature".to_owned(), Type::Float),
                ("summary".to_owned(), Type::String),
            ]),
        },
        fields: BTreeMap::new(),
    }
}

// FR-PLUGIN-083
#[test]
fn additive_minor_update_has_no_breaking_changes() {
    let cur = base_manifest("");
    let mut next = base_manifest("");
    next.plugin.version = "1.1.0".to_owned();

    let old_fns = vec![current_fn()];
    let mut next_current = current_fn();
    if let Type::Record { ref mut fields } = next_current.returns {
        fields.insert("uv_index".to_owned(), Type::Float);
    }
    let added = PluginFunction {
        name: "alerts".to_owned(),
        wit_name: "alerts".to_owned(),
        kind: PluginFunctionKind::Query,
        about: String::new(),
        params: Vec::new(),
        returns: Type::List {
            item: Some(Box::new(Type::String)),
        },
        fields: BTreeMap::new(),
    };
    let next_fns = vec![next_current, added];
    let settings = Map::new();
    let secrets = BTreeSet::new();

    let report = diff_installation(
        InstalledSnapshot {
            manifest: &cur,
            functions: &old_fns,
            settings: &settings,
            secret_keys: &secrets,
            grants: &[],
            limits: Limits::default(),
        },
        CandidateSnapshot {
            manifest: &next,
            functions: &next_fns,
        },
    );
    assert!(!report.has_breaking, "{report:?}");
    assert!(
        report
            .changes
            .iter()
            .any(|c| c.code == "return_field_added" && c.severity == ChangeSeverity::Info)
    );
    assert!(
        report
            .changes
            .iter()
            .any(|c| c.code == "function_added" && c.severity == ChangeSeverity::Info)
    );
}

// FR-PLUGIN-083, FR-PLUGIN-085
#[test]
fn detects_api_setting_capability_host_and_sandbox_breaking_changes() {
    let cur = base_manifest(
        r#"
[[config]]
key = "units"
kind = "choice"
label = "Units"
options = [
  { value = "metric", label = "Metric" },
  { value = "imperial", label = "Imperial" },
]

[[config]]
key = "legacy_flag"
kind = "boolean"
label = "Legacy"
"#,
    );
    let next = Manifest::from_toml(
        r#"
[plugin]
id = "acme.demo"
name = "Demo"
version = "2.0.0"
host = "planrs:plugin@0.2.0"
capabilities = ["assistant"]

[[config]]
key = "units"
kind = "choice"
label = "Units"
options = [
  { value = "metric", label = "Metric" },
]

[[config]]
key = "api_token"
kind = "secret"
label = "API token"
required = true

[sandbox]
network = [{ url = "https://new-api.example.com" }]
memory_mib = 48
"#,
    )
    .unwrap();

    let old_fns = vec![current_fn()];
    // Removed `summary` field, changed kind to Command, changed param type!
    let mut broken_fn = current_fn();
    broken_fn.kind = PluginFunctionKind::Command;
    broken_fn.params[0].ty = Type::String;
    broken_fn.returns = Type::Record {
        fields: BTreeMap::from([("temperature".to_owned(), Type::Integer)]),
    };
    let next_fns = vec![broken_fn];

    let settings: Map<String, serde_json::Value> = json!({
        "units": "imperial",
        "legacy_flag": true
    })
    .as_object()
    .unwrap()
    .clone();
    let secrets = BTreeSet::new();
    let grants: Vec<Grant> = Vec::new();

    let report = diff_installation(
        InstalledSnapshot {
            manifest: &cur,
            functions: &old_fns,
            settings: &settings,
            secret_keys: &secrets,
            grants: &grants,
            limits: Limits::default(),
        },
        CandidateSnapshot {
            manifest: &next,
            functions: &next_fns,
        },
    );
    assert!(report.has_breaking);
    let codes: BTreeSet<&str> = report.changes.iter().map(|c| c.code.as_str()).collect();
    for expected in [
        "major_version_bump",
        "host_changed",
        "capability_removed",
        "capability_added",
        "function_kind_changed",
        "param_type_changed",
        "return_field_removed",
        "return_type_changed",
        "setting_removed",
        "setting_value_incompatible",
        "setting_added_required",
        "network_grant_requested",
        "limit_increase_requested",
    ] {
        assert!(
            codes.contains(expected),
            "missing `{expected}` in {codes:?}"
        );
    }
    assert!(report.changes.iter().any(|c| {
        c.category == ChangeCategory::Sandbox
            && c.severity == ChangeSeverity::Warning
            && c.code == "network_grant_requested"
    }));
}
