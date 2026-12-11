//! Compatibility and breaking-change detection between an installed plugin
//! and a candidate update (DR-0084, `FR-PLUGIN-083`, `FR-PLUGIN-085`).

use std::collections::{BTreeMap, BTreeSet};

use planrs_automation::dsl::Type;
use planrs_automation::plugins::{PluginFunction, PluginFunctionKind, PluginParam, PluginTrigger};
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
            triggers: &[],
            settings: &settings,
            secret_keys: &secrets,
            grants: &[],
            limits: Limits::default(),
        },
        CandidateSnapshot {
            manifest: &next,
            functions: &next_fns,
            triggers: &[],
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
            triggers: &[],
            settings: &settings,
            secret_keys: &secrets,
            grants: &grants,
            limits: Limits::default(),
        },
        CandidateSnapshot {
            manifest: &next,
            functions: &next_fns,
            triggers: &[],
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

// FR-PLUGIN-098
#[test]
fn detects_background_activity_and_trigger_compatibility_changes() {
    let cur = base_manifest("");
    let next_with_bg = Manifest::from_toml(
        r#"
[plugin]
id = "acme.demo"
name = "Demo"
version = "1.1.0"
host = "planrs:plugin@0.1.0"

[sandbox.background]
summary = "Polls target health."
requests_per_minute = 60
events_per_minute = 40
"#,
    )
    .unwrap();

    let added_trigger = PluginTrigger {
        name: "health_changed".to_owned(),
        wit_name: "health-changed".to_owned(),
        about: "Fires on state change.".to_owned(),
        params: Vec::new(),
        payload: Type::Record {
            fields: BTreeMap::from([
                ("target".to_owned(), Type::String),
                ("healthy".to_owned(), Type::Boolean),
            ]),
        },
        fields: BTreeMap::new(),
    };
    let settings = Map::new();
    let secrets = BTreeSet::new();

    // Adding background activity is breaking (requires explicit admin approval).
    let report = diff_installation(
        InstalledSnapshot {
            manifest: &cur,
            functions: &[],
            triggers: &[],
            settings: &settings,
            secret_keys: &secrets,
            grants: &[],
            limits: Limits::default(),
        },
        CandidateSnapshot {
            manifest: &next_with_bg,
            functions: &[],
            triggers: std::slice::from_ref(&added_trigger),
        },
    );
    assert!(report.has_breaking, "{report:?}");
    let codes: BTreeSet<&str> = report.changes.iter().map(|c| c.code.as_str()).collect();
    assert!(codes.contains("background_added"), "{codes:?}");
    assert!(codes.contains("trigger_added"), "{codes:?}");

    // Removing a trigger or narrowing a payload field is breaking; raising background limits is a warning.
    let mut narrowed_trigger = added_trigger.clone();
    narrowed_trigger.payload = Type::Record {
        fields: BTreeMap::from([
            ("target".to_owned(), Type::Integer),
            ("status_code".to_owned(), Type::Integer),
        ]),
    };
    let higher_bg = Manifest::from_toml(
        r#"
[plugin]
id = "acme.demo"
name = "Demo"
version = "1.2.0"
host = "planrs:plugin@0.1.0"

[sandbox]
request_timeout_ms = 12000

[sandbox.background]
summary = "Polls target health faster."
requests_per_minute = 90
events_per_minute = 80
"#,
    )
    .unwrap();
    let granted = Limits {
        background_allowed: true,
        background_requests_per_minute: 60,
        background_events_per_minute: 40,
        ..Limits::default()
    };

    let report2 = diff_installation(
        InstalledSnapshot {
            manifest: &next_with_bg,
            functions: &[],
            triggers: std::slice::from_ref(&added_trigger),
            settings: &settings,
            secret_keys: &secrets,
            grants: &[],
            limits: granted,
        },
        CandidateSnapshot {
            manifest: &higher_bg,
            functions: &[],
            triggers: &[narrowed_trigger],
        },
    );
    assert!(report2.has_breaking, "{report2:?}");
    let codes2: BTreeSet<&str> = report2.changes.iter().map(|c| c.code.as_str()).collect();
    for expected in [
        "trigger_field_removed",
        "trigger_type_changed",
        "trigger_field_added",
        "limit_increase_requested",
    ] {
        assert!(
            codes2.contains(expected),
            "missing `{expected}` in {codes2:?}"
        );
    }

    // FR-PLUGIN-103: specifically assert `request_timeout_ms` limit increase warning.
    assert!(
        report2.changes.iter().any(|c| {
            c.code == "limit_increase_requested"
                && c.subject.as_deref() == Some("request_timeout_ms")
        }),
        "expected limit_increase_requested warning for request_timeout_ms in {:?}",
        report2.changes
    );

    // Removing the background activity and trigger altogether is breaking.
    let report3 = diff_installation(
        InstalledSnapshot {
            manifest: &next_with_bg,
            functions: &[],
            triggers: std::slice::from_ref(&added_trigger),
            settings: &settings,
            secret_keys: &secrets,
            grants: &[],
            limits: granted,
        },
        CandidateSnapshot {
            manifest: &cur,
            functions: &[],
            triggers: &[],
        },
    );
    assert!(report3.has_breaking, "{report3:?}");
    let codes3: BTreeSet<&str> = report3.changes.iter().map(|c| c.code.as_str()).collect();
    assert!(codes3.contains("background_removed"), "{codes3:?}");
    assert!(codes3.contains("trigger_removed"), "{codes3:?}");

    // FR-PLUGIN-093, FR-PLUGIN-099: adding, removing, or retyping trigger input params is breaking.
    let mut param_trigger = added_trigger.clone();
    param_trigger.params = vec![PluginParam {
        name: "target".to_owned(),
        ty: Type::String,
        about: String::new(),
    }];
    let report4 = diff_installation(
        InstalledSnapshot {
            manifest: &next_with_bg,
            functions: &[],
            triggers: std::slice::from_ref(&added_trigger),
            settings: &settings,
            secret_keys: &secrets,
            grants: &[],
            limits: granted,
        },
        CandidateSnapshot {
            manifest: &next_with_bg,
            functions: &[],
            triggers: std::slice::from_ref(&param_trigger),
        },
    );
    assert!(report4.has_breaking, "{report4:?}");
    assert!(
        report4
            .changes
            .iter()
            .any(|c| c.code == "trigger_param_added"),
        "{report4:?}"
    );
    let mut retyped_param = param_trigger.clone();
    retyped_param.params[0].ty = Type::Integer;
    let report5 = diff_installation(
        InstalledSnapshot {
            manifest: &next_with_bg,
            functions: &[],
            triggers: std::slice::from_ref(&param_trigger),
            settings: &settings,
            secret_keys: &secrets,
            grants: &[],
            limits: granted,
        },
        CandidateSnapshot {
            manifest: &next_with_bg,
            functions: &[],
            triggers: std::slice::from_ref(&retyped_param),
        },
    );
    assert!(report5.has_breaking, "{report5:?}");
    assert!(
        report5
            .changes
            .iter()
            .any(|c| c.code == "trigger_param_type_changed"),
        "{report5:?}"
    );
}
