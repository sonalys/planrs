//! The manifest: reading it from a plugin file, its own checks, settings
//! against it, and packing (FR-PLUGIN-013, FR-PLUGIN-015).

use std::collections::BTreeSet;

use planrs_plugins::manifest::{Manifest, ManifestError, SettingKind};
use planrs_plugins::{
    PackError, check_settings, inspect, pack, read_manifest, settings_with_defaults,
};
use serde_json::{Map, Value, json};

use super::common::{FIXTURE, MANIFEST, MANIFEST_BG, component, wit_dir, with_manifest};

fn settings(value: &Value) -> Map<String, Value> {
    value.as_object().unwrap().clone()
}

fn keys_with_problems(manifest: &Manifest, values: &Value, secrets: &[&str]) -> Vec<String> {
    let secrets = secrets
        .iter()
        .map(|key| (*key).to_owned())
        .collect::<BTreeSet<_>>();
    check_settings(manifest, &settings(values), &secrets)
        .into_iter()
        .map(|problem| problem.key)
        .collect()
}

// FR-PLUGIN-013
#[test]
fn the_manifest_is_read_from_the_files_section_with_the_docs_of_its_wit() {
    let manifest = read_manifest(FIXTURE).unwrap();
    assert_eq!(manifest.plugin.id, "planrs-test.fixture");
    assert_eq!(manifest.plugin.host, "planrs:plugin@0.1.0");
    let kinds = manifest
        .config
        .iter()
        .map(|setting| (setting.key.as_str(), setting.kind))
        .collect::<Vec<_>>();
    assert_eq!(
        kinds,
        [
            ("greeting", SettingKind::Text),
            ("token", SettingKind::Secret),
            ("base", SettingKind::Link),
            ("level", SettingKind::Integer),
            ("ratio", SettingKind::Number),
            ("loud", SettingKind::Boolean),
            ("mode", SettingKind::Choice),
            ("tags", SettingKind::Texts),
        ]
    );
    assert_eq!(manifest.sandbox.requests_per_call, Some(2));
    assert_eq!(manifest.sandbox.network.len(), 2);

    let echo = &manifest.docs.functions["echo"];
    // From the WIT's doc comments, which compiling drops.
    assert_eq!(echo.about, "Gives back what it was given.");
    assert_eq!(echo.fields["yes"], "A boolean.");
    assert_eq!(echo.fields["nested"], "The nested record.");
    assert_eq!(echo.fields["nested.label"], "A label.");
    // Written in the manifest by its author.
    assert_eq!(echo.params["value"], "The value to give back.");
}

// FR-PLUGIN-013
#[test]
fn a_file_without_a_readable_manifest_is_refused() {
    let bare = component(
        "package planrs-test:bare@0.1.0;
         interface queries { one: func() -> s64; }
         world plugin { export queries; }",
        &[],
    );
    assert_eq!(read_manifest(&bare), Err(ManifestError::Missing));
    let problems = inspect(&bare).unwrap_err();
    assert!(
        problems[0].contains("no `planrs-plugin` section"),
        "{problems:?}"
    );

    // A core module is not a component.
    let module = wat_module();
    assert!(matches!(
        read_manifest(&module),
        Err(ManifestError::NotComponent(_))
    ));
    assert!(matches!(
        read_manifest(b"not wasm"),
        Err(ManifestError::NotComponent(_))
    ));
}

/// The smallest core module: the magic number and version 1.
fn wat_module() -> Vec<u8> {
    b"\0asm\x01\0\0\0".to_vec()
}

// FR-PLUGIN-015
#[test]
fn a_manifest_that_contradicts_itself_is_refused_naming_each_problem() {
    let text = format!(
        r#"{MANIFEST}
[[config]]
key = "units"
kind = "choice"
label = "Units"

[[config]]
key = "units"
kind = "text"
label = "Again"

[[config]]
key = "Bad-Key"
kind = "text"
label = "Bad"

[[config]]
key = "count"
kind = "integer"
label = "Count"
default = 200
min = 0
max = 100

[[config]]
key = "token"
kind = "secret"
label = "Token"
default = "nope"

[[config]]
key = "name"
kind = "text"
label = "Name"
pattern = "("

[sandbox]
network = [{{ url = "https://api.example.com/path" }}, {{ from_config = "name" }}]
"#
    );
    let Err(ManifestError::Invalid(problems)) = Manifest::from_toml(&text) else {
        panic!("the manifest was accepted");
    };
    let all = problems.join("\n");
    for expected in [
        "The choice `units` needs `options`.",
        "The setting `units` is declared twice.",
        "The setting key `Bad-Key` must be a lower-case identifier",
        "The default of `count` does not fit: It must be from 0 to 100.",
        "The secret `token` cannot have a default.",
        "The setting `name` has a `pattern` that is not a regular expression",
        "must be an origin",
        "`from_config = \"name\"` must name a `link` setting.",
    ] {
        assert!(all.contains(expected), "missing {expected:?} in:\n{all}");
    }

    // Unknown fields are refused rather than ignored.
    let unknown = format!("{MANIFEST}\n[sandbox]\nnetwork_typo = []\n");
    assert!(matches!(
        Manifest::from_toml(&unknown),
        Err(ManifestError::Unreadable(_))
    ));
}

// FR-PLUGIN-048
#[test]
fn manifest_network_accepts_wildcard_domain_and_subdomain_urls() {
    let text = format!(
        r#"{MANIFEST}
[sandbox]
network = [
    {{ url = "https://*" }},
    {{ url = "https://*.example.com" }},
    {{ url = "http://*.internal.example:8080" }},
]
"#
    );
    let manifest = Manifest::from_toml(&text).expect("wildcard network URLs should be accepted");
    let grants = planrs_plugins::requested_grants(&manifest.sandbox, &Map::new());
    assert_eq!(grants.len(), 3);
    assert_eq!(grants[0].scheme, "https");
    assert_eq!(grants[0].host, "*");
    assert_eq!(grants[1].host, "*.example.com");
    assert_eq!(grants[2].host, "*.internal.example");
    assert_eq!(grants[2].port, Some(8080));
}

// FR-PLUGIN-015
#[test]
fn every_setting_is_checked_against_its_kind_and_named_by_its_key() {
    let manifest = read_manifest(FIXTURE).unwrap();
    assert!(keys_with_problems(&manifest, &json!({}), &[]).is_empty());
    let fine = json!({
        "greeting": "good morning",
        "base": "http://10.0.0.5:8080/api",
        "level": 5,
        "ratio": 0.25,
        "loud": true,
        "mode": "careful",
        "tags": ["a", "b"],
    });
    assert!(keys_with_problems(&manifest, &fine, &["token"]).is_empty());

    for (values, key) in [
        (json!({ "greeting": 5 }), "greeting"),
        (json!({ "greeting": "a".repeat(41) }), "greeting"),
        // Not matching its pattern, `[a-z ]+`.
        (json!({ "greeting": "Hello!" }), "greeting"),
        (json!({ "base": "ftp://example.com" }), "base"),
        (json!({ "base": "not a link" }), "base"),
        (json!({ "level": 9 }), "level"),
        (json!({ "level": 0 }), "level"),
        (json!({ "level": 2.5 }), "level"),
        (json!({ "ratio": 2 }), "ratio"),
        (json!({ "ratio": "half" }), "ratio"),
        (json!({ "loud": "yes" }), "loud"),
        (json!({ "mode": "slow" }), "mode"),
        (json!({ "tags": ["a", 3] }), "tags"),
        (json!({ "tags": ["much too long"] }), "tags"),
        (json!({ "nope": 1 }), "nope"),
        // A secret is never a plain setting.
        (json!({ "token": "x" }), "token"),
    ] {
        assert_eq!(
            keys_with_problems(&manifest, &values, &[]),
            [key],
            "{values}"
        );
    }
    // A secret the manifest does not declare.
    assert_eq!(
        keys_with_problems(&manifest, &json!({}), &["nope"]),
        ["nope"]
    );

    let problems = check_settings(
        &manifest,
        &settings(&json!({ "mode": "slow" })),
        &BTreeSet::new(),
    );
    assert_eq!(
        problems[0].message,
        "Mode: It must be one of: fast, careful."
    );
}

// FR-PLUGIN-015
#[test]
fn required_settings_must_be_set_unless_they_have_a_default() {
    let manifest = Manifest::from_toml(&format!(
        r#"{MANIFEST}
[[config]]
key = "account"
kind = "text"
label = "Account"
required = true

[[config]]
key = "region"
kind = "text"
label = "Region"
required = true
default = "eu"

[[config]]
key = "api_key"
kind = "secret"
label = "API key"
required = true
"#
    ))
    .unwrap();
    assert_eq!(
        keys_with_problems(&manifest, &json!({}), &[]),
        ["account", "api_key"]
    );
    assert_eq!(
        keys_with_problems(&manifest, &json!({ "account": null }), &[]),
        ["account", "api_key"]
    );
    assert!(keys_with_problems(&manifest, &json!({ "account": "me" }), &["api_key"]).is_empty());
}

// FR-PLUGIN-015
#[test]
fn defaults_fill_the_settings_that_are_not_set() {
    let manifest = read_manifest(FIXTURE).unwrap();
    let filled =
        settings_with_defaults(&manifest, &settings(&json!({ "level": 5, "ratio": null })));
    assert_eq!(
        Value::Object(filled),
        json!({ "greeting": "hello", "level": 5, "loud": false, "mode": "fast" })
    );
}

// FR-PLUGIN-013
#[test]
fn packing_stores_the_manifest_and_the_wit_docs_and_refuses_what_would_not_install() {
    let world = "package planrs-test:packed@0.1.0;

        interface queries {
            use planrs:plugin/types@0.1.0.{time};

            /// A thing.
            record thing {
                /// Its name.
                name: string,
                /// When it was made.
                made-at: time,
                /// Its parts.
                parts: list<part>,
            }

            /// A part of a thing.
            record part {
                /// How heavy it is.
                weight: f64,
            }

            /// The thing   named `name`,
            /// read again.
            find: func(name: string) -> result<thing, string>;
        }

        interface commands {
            /// Makes a thing.
            make: func(name: string);
        }

        world plugin {
            include planrs:plugin/imports@0.1.0;
            export queries;
            export commands;
        }";
    let component = component(world, &[]);
    let dir = wit_dir(world, &[]);
    let packed = pack(&component, MANIFEST, &dir).unwrap();
    assert!(packed.starts_with(&component));

    let manifest = read_manifest(&packed).unwrap();
    let thing = &manifest.docs.functions["find"];
    assert_eq!(thing.about, "The thing named `name`, read again.");
    assert_eq!(thing.fields["name"], "Its name.");
    assert_eq!(thing.fields["made_at"], "When it was made.");
    assert_eq!(thing.fields["parts"], "Its parts.");
    assert_eq!(thing.fields["parts.weight"], "How heavy it is.");
    assert_eq!(manifest.docs.functions["make"].about, "Makes a thing.");

    // The packed file is still a component that decodes the same.
    let inspected = inspect(&packed).unwrap();
    assert_eq!(inspected.functions.len(), 2);
    assert_eq!(
        inspected.functions[0].about,
        "The thing named `name`, read again."
    );
    assert_eq!(
        inspected.functions[0].fields["parts.weight"],
        "How heavy it is."
    );

    // Packing twice is refused; so is a component that would be refused.
    assert!(matches!(
        pack(&packed, MANIFEST, &dir),
        Err(PackError::AlreadyPacked)
    ));
    let other_host = MANIFEST.replace("planrs:plugin@0.1.0", "planrs:plugin@9.0.0");
    assert!(matches!(
        pack(&component, &other_host, &dir),
        Err(PackError::Refused(_))
    ));
    assert!(matches!(
        pack(&component, "[plugin]\nid = 3", &dir),
        Err(PackError::Manifest(ManifestError::Unreadable(_)))
    ));
}

// FR-PLUGIN-081, FR-PLUGIN-085
#[test]
fn manifest_validates_bundled_icons_and_capabilities() {
    use base64::Engine as _;
    use planrs_plugins::{validate_capability, validate_icon_data_uri};

    let svg = base64::engine::general_purpose::STANDARD
        .encode(b"<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><circle cx='8' cy='8' r='6'/></svg>");
    validate_icon_data_uri(&format!("data:image/svg+xml;base64,{svg}")).unwrap();

    // External URLs and active SVG scripts are refused (FR-PLUGIN-081).
    assert!(validate_icon_data_uri("https://cdn.example.com/icon.png").is_err());
    let evil_svg =
        base64::engine::general_purpose::STANDARD.encode(b"<svg><script>alert(1)</script></svg>");
    assert!(validate_icon_data_uri(&format!("data:image/svg+xml;base64,{evil_svg}")).is_err());

    // Future capabilities like grammar/image-generation/assistant are accepted (FR-PLUGIN-085).
    validate_capability("automations").unwrap();
    validate_capability("grammar").unwrap();
    validate_capability("image-generation").unwrap();
    validate_capability("assistant").unwrap();
    assert!(validate_capability("Bad_Cap").is_err());
    assert!(validate_capability("").is_err());

    let with_caps = format!(
        "{MANIFEST}\ncapabilities = [\"automations\", \"assistant\"]\nicon = \"data:image/svg+xml;base64,{svg}\"\n"
    );
    let parsed = Manifest::from_toml(&with_caps).unwrap();
    assert_eq!(
        parsed.effective_capabilities(true),
        vec!["automations", "assistant"]
    );
    assert!(parsed.plugin.icon.is_some());
}

// FR-PLUGIN-090, FR-PLUGIN-091
#[test]
fn background_manifest_and_wit_transparency_are_enforced_and_docs_preserved() {
    let world = "package planrs-test:monitor@0.1.0;

        interface triggers {
            use planrs:plugin/types@0.1.0.{time};

            /// Health state transition.
            record health-change {
                /// Target URL.
                target: string,
                /// Whether healthy now.
                healthy: bool,
                /// When the check ran.
                checked-at: time,
            }

            /// Fires whenever health changes.
            health-changed: func(event: health-change);
        }

        interface background {
            run: func() -> result<_, string>;
        }

        world plugin {
            include planrs:plugin/background-imports@0.1.0;
            import triggers;
            export background;
        }";
    let comp = component(world, &[]);
    let dir = wit_dir(world, &[]);
    let packed = pack(&comp, MANIFEST_BG, &dir).unwrap();
    let inspected = inspect(&packed).unwrap();
    assert!(inspected.has_background);
    assert_eq!(inspected.triggers.len(), 1);
    let trigger = &inspected.triggers[0];
    assert_eq!(trigger.name, "health_changed");
    assert_eq!(trigger.about, "Fires whenever health changes.");
    assert_eq!(trigger.fields["target"], "Target URL.");
    assert_eq!(trigger.fields["healthy"], "Whether healthy now.");
    assert_eq!(trigger.fields["checked_at"], "When the check ran.");
    let caps = inspected.manifest.effective_capabilities_for(
        !inspected.functions.is_empty(),
        !inspected.triggers.is_empty(),
    );
    assert!(caps.contains(&"background".to_owned()), "{caps:?}");
    assert!(caps.contains(&"triggers".to_owned()), "{caps:?}");

    // Manifest omitting [sandbox.background] is refused when WIT exports background.
    let no_bg_manifest = r#"
[plugin]
id = "planrs-test.no-bg"
name = "No BG"
version = "0.1.0"
host = "planrs:plugin@0.1.0"
"#;
    let hidden_bg = with_manifest(comp, no_bg_manifest);
    let errs = inspect(&hidden_bg).unwrap_err();
    assert!(
        errs.iter().any(|e| e.contains("[sandbox.background]")),
        "{errs:?}"
    );

    // Manifest declaring [sandbox.background] without exporting background is refused.
    let no_bg_world = "package planrs-test:plain@0.1.0;
        interface queries { ping: func() -> bool; }
        world plugin {
            include planrs:plugin/imports@0.1.0;
            export queries;
        }";
    let plain_comp = component(no_bg_world, &[]);
    let unused_bg = with_manifest(plain_comp, MANIFEST_BG);
    let errs = inspect(&unused_bg).unwrap_err();
    assert!(
        errs.iter()
            .any(|e| e.contains("exports no `background` interface")),
        "{errs:?}"
    );

    // More than one background function is refused (only one background activity allowed).
    let two_bg_world = "package planrs-test:twobg@0.1.0;
        interface background {
            run: func() -> result<_, string>;
            run-two: func() -> result<_, string>;
        }
        world plugin {
            include planrs:plugin/background-imports@0.1.0;
            export background;
        }";
    let two_bg_comp = with_manifest(component(two_bg_world, &[]), MANIFEST_BG);
    let errs = inspect(&two_bg_comp).unwrap_err();
    assert!(
        errs.iter()
            .any(|e| e.contains("at most one background activity is allowed")),
        "{errs:?}"
    );

    // Blank summary or excessive rate limits are refused.
    let bad_bg = r#"
[plugin]
id = "planrs-test.bad-bg"
name = "Bad BG"
version = "0.1.0"
host = "planrs:plugin@0.1.0"

[sandbox.background]
summary = "   "
requests_per_minute = 999
events_per_minute = 0
"#;
    let Err(ManifestError::Invalid(bg_errs)) = Manifest::from_toml(bad_bg) else {
        panic!("expected invalid background manifest");
    };
    let joined = bg_errs.join("\n");
    assert!(joined.contains("non-empty `summary`"), "{joined}");
    assert!(joined.contains("requests_per_minute"), "{joined}");
    assert!(joined.contains("events_per_minute"), "{joined}");
}
