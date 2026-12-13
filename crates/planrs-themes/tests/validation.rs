//! Integration tests for `planrs-themes` (`FR-THEME-003`, `FR-THEME-004`,
//! `FR-THEME-011`, `FR-THEME-013`, `FR-THEME-015`, `NFR-THEME-001`).

use std::collections::BTreeMap;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use planrs_themes::tokens::{find_token_spec, validate_color};
use planrs_themes::version::SemVer;
use planrs_themes::{
    ChangeSeverity, ContrastLevel, IndexTheme, IndexVersion, THEME_SCHEMA, ThemeIndex,
    ThemeManifest, ThemeOption, ThemeOptionChoice, ThemeOptionKind, ThemeScheme, ThemeSchemes,
    ThemeVariant, ThemeVariants, audit_theme_contrast, diff_theme_installation, generate_keypair,
    key_fingerprint, parse_and_validate_theme, resolve_artifact_url, resolve_color_token,
    sha256_hex, sign_artifact, validate_icon_data_uri, validate_manifest, validate_option_values,
    validate_token_value, verify_artifact,
};
use serde_json::json;

fn sample_manifest(public_key: &str) -> ThemeManifest {
    let mut light = BTreeMap::new();
    light.insert("--bg".to_owned(), "#eef4ff".to_owned());
    light.insert(
        "--shell-bg".to_owned(),
        "radial-gradient(circle at 18% 15%, #dce9ff 0%, transparent 55%), linear-gradient(135deg, #eef4ff, #f6f0ff)"
            .to_owned(),
    );
    light.insert("--page".to_owned(), "#ffffff".to_owned());
    light.insert(
        "--main-bg".to_owned(),
        "rgba(255, 255, 255, 0.8)".to_owned(),
    );
    light.insert("--main-bg-opaque".to_owned(), "#ffffff".to_owned());
    light.insert(
        "--sidebar-backdrop".to_owned(),
        "blur(24px) saturate(180%)".to_owned(),
    );
    light.insert(
        "--sidebar-shadow".to_owned(),
        "inset 0 1px 0 rgba(255, 255, 255, 0.85), 0 12px 32px rgba(15, 23, 42, 0.1)".to_owned(),
    );
    light.insert("--text".to_owned(), "#1d2433".to_owned());
    light.insert("--muted".to_owned(), "#515c70".to_owned());
    light.insert("--accent".to_owned(), "#0066cc".to_owned());
    light.insert("--on-accent".to_owned(), "#ffffff".to_owned());
    light.insert("--shell-padding".to_owned(), "10px".to_owned());
    light.insert("--shell-gap".to_owned(), "10px".to_owned());
    light.insert("--shell-pane-radius".to_owned(), "18px".to_owned());

    let mut dark = BTreeMap::new();
    dark.insert("--bg".to_owned(), "#0d111d".to_owned());
    dark.insert("--page".to_owned(), "#181d2b".to_owned());
    dark.insert("--main-bg".to_owned(), "rgba(24, 29, 43, 0.78)".to_owned());
    dark.insert("--main-bg-opaque".to_owned(), "#181d2b".to_owned());
    dark.insert("--text".to_owned(), "#f0f4ff".to_owned());
    dark.insert("--muted".to_owned(), "#a6b1c8".to_owned());
    dark.insert("--accent".to_owned(), "#62a8ff".to_owned());
    dark.insert("--on-accent".to_owned(), "#061933".to_owned());

    ThemeManifest {
        schema: THEME_SCHEMA.to_owned(),
        id: "planrs-test.glass".to_owned(),
        name: "Test Glass".to_owned(),
        version: "1.0.0".to_owned(),
        summary: "Test glassmorphic theme.".to_owned(),
        publisher: "planrs".to_owned(),
        homepage: "https://example.com".to_owned(),
        license: "MIT".to_owned(),
        public_key: public_key.to_owned(),
        icon: Some(safe_svg_icon()),
        tags: vec!["glass".to_owned(), "translucent".to_owned()],
        schemes: ThemeSchemes::Both,
        variants: ThemeVariants {
            light: Some(ThemeVariant { tokens: light }),
            dark: Some(ThemeVariant { tokens: dark }),
        },
        options: vec![
            ThemeOption {
                key: "layout".to_owned(),
                label: "Shell layout".to_owned(),
                help: "Floating or edge-to-edge panes.".to_owned(),
                kind: ThemeOptionKind::Choice,
                default: json!("floating"),
                choices: vec![
                    ThemeOptionChoice {
                        value: "floating".to_owned(),
                        label: "Floating".to_owned(),
                        swatch: None,
                        tokens: BTreeMap::from([("--shell-padding".to_owned(), "10px".to_owned())]),
                        light_tokens: BTreeMap::new(),
                        dark_tokens: BTreeMap::new(),
                    },
                    ThemeOptionChoice {
                        value: "docked".to_owned(),
                        label: "Edge-to-edge".to_owned(),
                        swatch: None,
                        tokens: BTreeMap::from([("--shell-padding".to_owned(), "0px".to_owned())]),
                        light_tokens: BTreeMap::new(),
                        dark_tokens: BTreeMap::new(),
                    },
                ],
                target_tokens: Vec::new(),
                true_tokens: BTreeMap::new(),
                false_tokens: BTreeMap::new(),
            },
            ThemeOption {
                key: "accent".to_owned(),
                label: "Accent color".to_owned(),
                help: String::new(),
                kind: ThemeOptionKind::Color,
                default: json!("#0066cc"),
                choices: Vec::new(),
                target_tokens: vec!["--accent".to_owned()],
                true_tokens: BTreeMap::new(),
                false_tokens: BTreeMap::new(),
            },
        ],
    }
}

fn safe_svg_icon() -> String {
    let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0066cc"/></svg>"##;
    format!("data:image/svg+xml;base64,{}", BASE64.encode(svg))
}

// FR-THEME-003, NFR-THEME-001
#[test]
fn rejects_unknown_tokens_and_css_injection_vectors() {
    assert!(validate_token_value("--unknown-prop", "#ffffff").is_err());
    assert!(validate_token_value("--bg", "#fff; body { display: none }").is_err());
    assert!(validate_token_value("--shell-bg", "url(https://evil.example/leak)").is_err());
    assert!(validate_token_value("--bg", "expression(alert(1))").is_err());
    assert!(validate_token_value("--sidebar-backdrop", "blur(120px)").is_err());
    assert!(validate_token_value("--shell-padding", "48px").is_err());
    assert!(validate_token_value("--sans", "Inter, @import url(x)").is_err());

    let bad_svg = format!(
        "data:image/svg+xml;base64,{}",
        BASE64.encode("<svg><script>alert(1)</script></svg>")
    );
    assert!(validate_icon_data_uri(&bad_svg).is_err());
    assert!(validate_icon_data_uri("https://evil.example/icon.png").is_err());

    // Direct validate_color / swatch / option-value CSS injection vectors
    for bad_color in [
        "rgb(0, 0, 0); body { display: none }",
        "rgb(0, 0, 0) foo(bar)",
        "var(--bg, red); } body { color: blue",
        "var(--shell-padding)",
        "rgb(NaN, 0, 0)",
        "hsl(infinity, 50%, 50%)",
        "image(url(https://evil.example/x.png))",
    ] {
        assert!(
            validate_color(bad_color).is_err(),
            "expected validate_color to reject `{bad_color}`"
        );
    }

    // --shell-bg-image data-URI validation (bare data URI, safe SVG, no whitespace/control chars)
    let safe_wallpaper = format!(
        "data:image/svg+xml;base64,{}",
        BASE64.encode(
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#0066cc"/></svg>"##
        )
    );
    assert!(validate_token_value("--shell-bg-image", &safe_wallpaper).is_ok());
    assert!(validate_token_value("--shell-bg-image", "none").is_ok());
    assert!(
        validate_token_value("--shell-bg-image", &format!("url(\"{safe_wallpaper}\")")).is_err()
    );
    assert!(validate_token_value("--shell-bg-image", &format!("{safe_wallpaper}\n")).is_err());

    // SVG sanitizer bypasses: namespace-prefixed script, spaced event handler, entities, xml-stylesheet, external href
    for hostile_svg in [
        r#"<svg xmlns:svg="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script></svg>"#,
        r#"<svg onload = "alert(1)"></svg>"#,
        r#"<svg><animate onbegin="alert(1)"/></svg>"#,
        r#"<?xml-stylesheet type="text/css" href="https://evil.example/x.css"?><svg/>"#,
        r#"<svg><a href="&#104;ttps://evil.example">x</a></svg>"#,
        r#"<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg/>"#,
        r#"<svg><image href="https://evil.example/t.png"/></svg>"#,
    ] {
        let uri = format!("data:image/svg+xml;base64,{}", BASE64.encode(hostile_svg));
        assert!(
            validate_icon_data_uri(&uri).is_err(),
            "expected icon validator to reject `{hostile_svg}`"
        );
        assert!(
            validate_token_value("--shell-bg-image", &uri).is_err(),
            "expected wallpaper validator to reject `{hostile_svg}`"
        );
    }

    // Strict SemVer 2.0.0 parsing
    assert!(SemVer::parse("1.0.0").is_some());
    assert!(SemVer::parse("1.2.3-beta.1+build.4").is_some());
    for bad_ver in ["v1.0.0", "01.0.0", "1.02.0", "1.0.0-", "1.0.0+bad$meta"] {
        assert!(
            SemVer::parse(bad_ver).is_none(),
            "expected SemVer::parse to reject `{bad_ver}`"
        );
    }

    // Unauditable explicit color token emits a contrast warning (not silent pass), and NaN fails cleanly
    let (_sec, pubk) = generate_keypair();
    let mut oklch_manifest = sample_manifest(&pubk);
    oklch_manifest
        .variants
        .light
        .as_mut()
        .unwrap()
        .tokens
        .insert("--text".to_owned(), "oklch(30% 0.05 240)".to_owned());
    let oklch_report = audit_theme_contrast(&oklch_manifest);
    assert!(
        oklch_report
            .issues
            .iter()
            .any(|i| i.level == ContrastLevel::Warning && i.foreground_token == "--text"),
        "expected Warning for unauditable oklch color, got {:?}",
        oklch_report.issues
    );

    // Index rejects javascript: homepage, invalid id, duplicate theme ids, and duplicate versions
    let good_theme = IndexTheme {
        id: "planrs-test.glass".to_owned(),
        name: "Glass".to_owned(),
        summary: String::new(),
        publisher: "planrs".to_owned(),
        homepage: "javascript:alert(1)".to_owned(),
        license: "MIT".to_owned(),
        public_key: pubk,
        icon: None,
        schemes: ThemeSchemes::Both,
        tags: Vec::new(),
        preview: None,
        versions: vec![IndexVersion {
            version: "1.0.0".to_owned(),
            url: "glass.json".to_owned(),
            sha256: "a".repeat(64),
            size: 10,
            schema: THEME_SCHEMA.to_owned(),
            signature: "sig".to_owned(),
        }],
    };
    let bad_hp = ThemeIndex {
        version: 1,
        name: "Store".to_owned(),
        description: String::new(),
        themes: vec![good_theme.clone()],
    };
    assert!(ThemeIndex::from_json(&bad_hp.to_json()).is_err());

    let mut dup_ver_theme = good_theme;
    dup_ver_theme.homepage = "https://example.com".to_owned();
    dup_ver_theme
        .versions
        .push(dup_ver_theme.versions[0].clone());
    let dup_ver_idx = ThemeIndex {
        version: 1,
        name: "Store".to_owned(),
        description: String::new(),
        themes: vec![dup_ver_theme],
    };
    assert!(ThemeIndex::from_json(&dup_ver_idx.to_json()).is_err());
}

// FR-THEME-003, FR-THEME-004
#[test]
fn validates_glass_manifest_options_and_wcag_contrast() {
    let (_secret, public) = generate_keypair();
    let manifest = sample_manifest(&public);
    assert_eq!(validate_manifest(&manifest, true), Vec::new());

    let report = audit_theme_contrast(&manifest);
    assert!(report.passed, "expected pass, got {:?}", report.issues);

    let mut bad_contrast = manifest.clone();
    bad_contrast
        .variants
        .light
        .as_mut()
        .unwrap()
        .tokens
        .insert("--text".to_owned(), "#dddddd".to_owned());
    let bad_report = audit_theme_contrast(&bad_contrast);
    assert!(!bad_report.passed);
    assert!(
        bad_report
            .issues
            .iter()
            .any(|i| i.foreground_token == "--text" && i.background_token == "--page")
    );

    let ok_opts = BTreeMap::from([
        ("layout".to_owned(), json!("docked")),
        ("accent".to_owned(), json!("#3355ff")),
    ]);
    assert_eq!(validate_option_values(&manifest, &ok_opts), Vec::new());

    let bad_opts = BTreeMap::from([("layout".to_owned(), json!("unknown"))]);
    assert!(!validate_option_values(&manifest, &bad_opts).is_empty());
}

// FR-THEME-011, FR-THEME-013, FR-THEME-015
#[test]
fn signs_verifies_indexes_and_detects_breaking_upgrades() {
    let (secret, public) = generate_keypair();
    let manifest = sample_manifest(&public);
    let bytes = serde_json::to_vec_pretty(&manifest).unwrap();
    assert!(parse_and_validate_theme(&bytes, true).is_ok());

    let sig = sign_artifact(&bytes, &secret).unwrap();
    assert!(verify_artifact(&bytes, &sig, &public).is_ok());
    assert!(verify_artifact(b"tampered", &sig, &public).is_err());
    assert_eq!(key_fingerprint(&public).unwrap().len(), 19);

    let index = ThemeIndex {
        version: 1,
        name: "Test Store".to_owned(),
        description: String::new(),
        themes: vec![IndexTheme {
            id: manifest.id.clone(),
            name: manifest.name.clone(),
            summary: manifest.summary.clone(),
            publisher: manifest.publisher.clone(),
            homepage: manifest.homepage.clone(),
            license: manifest.license.clone(),
            public_key: public,
            icon: manifest.icon.clone(),
            schemes: manifest.schemes,
            tags: manifest.tags.clone(),
            preview: Some(manifest.preview()),
            versions: vec![IndexVersion {
                version: manifest.version.clone(),
                url: "glass-1.0.0.json".to_owned(),
                sha256: sha256_hex(&bytes),
                size: bytes.len() as u64,
                schema: manifest.schema.clone(),
                signature: sig,
            }],
        }],
    };
    let roundtrip = ThemeIndex::from_json(&index.to_json()).unwrap();
    assert_eq!(roundtrip, index);
    assert!(
        resolve_artifact_url("https://themes.example/index.json", "file:///etc/passwd").is_err()
    );
    assert_eq!(
        resolve_artifact_url("file:///tmp/index.json", "glass-1.0.0.json")
            .unwrap()
            .scheme(),
        "file"
    );

    // Breaking upgrade: drops dark scheme and removes `layout` option.
    let mut candidate = manifest.clone();
    candidate.version = "2.0.0".to_owned();
    candidate.schemes = ThemeSchemes::Light;
    candidate.variants.dark = None;
    candidate.options.retain(|o| o.key != "layout");
    let diff = diff_theme_installation(&manifest, &candidate);
    assert!(diff.has_breaking);
    assert!(
        diff.changes
            .iter()
            .any(|c| c.severity == ChangeSeverity::Breaking && c.code == "scheme_removed")
    );
    assert!(
        diff.changes
            .iter()
            .any(|c| c.severity == ChangeSeverity::Breaking && c.code == "option_removed")
    );
}

// FR-THEME-003, FR-THEME-004, FR-THEME-011, FR-THEME-013, FR-THEME-033
#[test]
fn apple_glass_reference_theme_and_store_indexes_are_valid_and_signed() {
    let repo_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let artifact_path = repo_root.join("themes/index/apple-glass-1.0.0.planrstheme.json");
    let source_path = repo_root.join("themes/apple-glass/theme.json");
    let artifact_bytes = std::fs::read(&artifact_path).unwrap();
    let source_bytes = std::fs::read(&source_path).unwrap();
    assert_eq!(
        artifact_bytes, source_bytes,
        "run `make themes` to sync themes/index with themes/apple-glass/theme.json"
    );

    let manifest = parse_and_validate_theme(&artifact_bytes, true).unwrap();
    assert_eq!(manifest.id, "planrs-examples.apple-glass");
    assert_eq!(manifest.schemes, ThemeSchemes::Both);
    assert_eq!(manifest.options.len(), 4);

    let contrast = audit_theme_contrast(&manifest);
    assert!(
        contrast.passed && contrast.issues.is_empty(),
        "Apple Glass contrast issues: {:?}",
        contrast.issues
    );

    let expected_sha = sha256_hex(&artifact_bytes);
    for rel in ["themes/index/index.json", "themes/published/index.json"] {
        let index_bytes = std::fs::read(repo_root.join(rel)).unwrap();
        let index = ThemeIndex::from_json(&index_bytes).unwrap();
        let theme = index
            .themes
            .iter()
            .find(|t| t.id == "planrs-examples.apple-glass")
            .unwrap_or_else(|| panic!("{rel} missing planrs-examples.apple-glass"));
        assert_eq!(theme.public_key, manifest.public_key);
        let ver = theme
            .versions
            .iter()
            .find(|v| v.version == manifest.version)
            .unwrap();
        assert_eq!(ver.sha256, expected_sha);
        assert_eq!(ver.size, artifact_bytes.len() as u64);
        verify_artifact(&artifact_bytes, &ver.signature, &theme.public_key).unwrap();
    }

    // FR-THEME-034: Apple Glass provides all 7 basemap tokens for Light, Dark, and all wallpapers.
    let all_map_tokens = [
        "--map-style",
        "--map-bg",
        "--map-water",
        "--map-park",
        "--map-building",
        "--map-road",
        "--map-label",
    ];
    let light_tokens = &manifest.variants.light.as_ref().unwrap().tokens;
    let dark_tokens = &manifest.variants.dark.as_ref().unwrap().tokens;
    assert_eq!(
        light_tokens.get("--map-style").map(String::as_str),
        Some("positron")
    );
    assert_eq!(
        dark_tokens.get("--map-style").map(String::as_str),
        Some("fiord")
    );
    for token in all_map_tokens {
        assert!(
            light_tokens.contains_key(token),
            "Apple Glass light missing {token}"
        );
        assert!(
            dark_tokens.contains_key(token),
            "Apple Glass dark missing {token}"
        );
    }
    let wallpaper_opt = manifest
        .options
        .iter()
        .find(|opt| opt.key == "wallpaper")
        .expect("Apple Glass wallpaper option");
    for choice_val in ["mist", "ocean", "sunset", "graphite"] {
        let choice = wallpaper_opt
            .choices
            .iter()
            .find(|c| c.value == choice_val)
            .unwrap_or_else(|| panic!("missing wallpaper choice {choice_val}"));
        for token in all_map_tokens {
            assert!(
                choice.light_tokens.contains_key(token),
                "Apple Glass wallpaper {choice_val} light missing {token}"
            );
            assert!(
                choice.dark_tokens.contains_key(token),
                "Apple Glass wallpaper {choice_val} dark missing {token}"
            );
        }
        // FR-THEME-036: each wallpaper harmonizes hover-menu and island tints.
        for token in ["--popover-bg", "--popover-bg-opaque", "--canvas-island"] {
            assert!(
                choice.light_tokens.contains_key(token),
                "Apple Glass wallpaper {choice_val} light missing {token}"
            );
            assert!(
                choice.dark_tokens.contains_key(token),
                "Apple Glass wallpaper {choice_val} dark missing {token}"
            );
        }
    }

    // FR-THEME-036: all 5 accents harmonize hover menus consistently; frost choices
    // adjust --popover-backdrop blur and --popover-bg translucency monotonically;
    // every (scheme × wallpaper × accent × frost) combination meets >= 4.5:1 WCAG AA.
    let accent_opt = manifest
        .options
        .iter()
        .find(|opt| opt.key == "accent")
        .expect("Apple Glass accent option");
    for choice_val in ["blue", "indigo", "rose", "emerald", "amber"] {
        let choice = accent_opt
            .choices
            .iter()
            .find(|c| c.value == choice_val)
            .unwrap_or_else(|| panic!("missing accent choice {choice_val}"));
        assert!(choice.light_tokens.contains_key("--popover-bg"));
        assert!(choice.dark_tokens.contains_key("--popover-bg"));
        assert!(choice.light_tokens.contains_key("--popover-border"));
        assert!(choice.dark_tokens.contains_key("--popover-border"));
    }
    let frost_opt = manifest
        .options
        .iter()
        .find(|opt| opt.key == "frost")
        .expect("Apple Glass frost option");
    for choice_val in ["subtle", "rich"] {
        let choice = frost_opt
            .choices
            .iter()
            .find(|c| c.value == choice_val)
            .unwrap_or_else(|| panic!("missing frost choice {choice_val}"));
        assert!(choice.tokens.contains_key("--popover-backdrop"));
        assert!(choice.light_tokens.contains_key("--popover-bg"));
        assert!(choice.dark_tokens.contains_key("--popover-bg"));
        assert!(choice.light_tokens.contains_key("--canvas-island"));
        assert!(choice.dark_tokens.contains_key("--canvas-island"));
    }

    let parse_blur_px = |raw: &str| -> f64 {
        let after = raw
            .split("blur(")
            .nth(1)
            .and_then(|s| s.split("px)").next())
            .unwrap_or_else(|| panic!("missing blur(Npx) in {raw}"));
        after.parse::<f64>().expect("numeric blur px")
    };

    for scheme in [ThemeScheme::Light, ThemeScheme::Dark] {
        let base_tokens = &manifest.variant(scheme).expect("scheme variant").tokens;
        for wp in &wallpaper_opt.choices {
            for acc in &accent_opt.choices {
                let mut frost_metrics: Vec<(&str, f64, f64)> = Vec::new();
                for frost in &frost_opt.choices {
                    let mut merged = base_tokens.clone();
                    for choice in [wp, acc, frost] {
                        for (k, v) in &choice.tokens {
                            merged.insert(k.clone(), v.clone());
                        }
                        let scheme_map = match scheme {
                            ThemeScheme::Light => &choice.light_tokens,
                            ThemeScheme::Dark => &choice.dark_tokens,
                        };
                        for (k, v) in scheme_map {
                            merged.insert(k.clone(), v.clone());
                        }
                    }

                    let combo = format!(
                        "{scheme:?} wp={} acc={} frost={}",
                        wp.value, acc.value, frost.value
                    );

                    // Opaque fallbacks for prefers-reduced-transparency must be genuinely opaque.
                    for opaque_tok in [
                        "--sidebar-bg-opaque",
                        "--topbar-bg-opaque",
                        "--main-bg-opaque",
                        "--card-bg-opaque",
                        "--popover-bg-opaque",
                        "--dialog-bg-opaque",
                    ] {
                        let c = resolve_color_token(&merged, scheme, opaque_tok)
                            .unwrap_or_else(|| panic!("{combo}: unresolved {opaque_tok}"));
                        assert!(
                            (c.a - 1.0).abs() < 1e-6,
                            "{combo}: {opaque_tok} must be opaque, got alpha={}",
                            c.a
                        );
                    }

                    let shell_bg = resolve_color_token(&merged, scheme, "--bg")
                        .unwrap_or_else(|| panic!("{combo}: unresolved --bg"));
                    let popover_raw = resolve_color_token(&merged, scheme, "--popover-bg")
                        .unwrap_or_else(|| panic!("{combo}: unresolved --popover-bg"));
                    let popover_op = resolve_color_token(&merged, scheme, "--popover-bg-opaque")
                        .unwrap_or_else(|| panic!("{combo}: unresolved --popover-bg-opaque"));
                    let popover_over_op = popover_raw.over(popover_op);
                    let popover_over_bg = popover_raw.over(shell_bg);
                    let sidebar_op = resolve_color_token(&merged, scheme, "--sidebar-bg-opaque")
                        .unwrap_or_else(|| panic!("{combo}: unresolved --sidebar-bg-opaque"));
                    let sidebar_raw = resolve_color_token(&merged, scheme, "--sidebar-bg")
                        .unwrap_or_else(|| panic!("{combo}: unresolved --sidebar-bg"));
                    let sidebar_over_bg = sidebar_raw.over(shell_bg);
                    let surface = resolve_color_token(&merged, scheme, "--surface")
                        .unwrap_or_else(|| panic!("{combo}: unresolved --surface"));
                    let page = resolve_color_token(&merged, scheme, "--page")
                        .unwrap_or_else(|| panic!("{combo}: unresolved --page"));
                    let canvas_paper = resolve_color_token(&merged, scheme, "--canvas-paper")
                        .unwrap_or_else(|| panic!("{combo}: unresolved --canvas-paper"));
                    let island_raw = resolve_color_token(&merged, scheme, "--canvas-island")
                        .unwrap_or_else(|| panic!("{combo}: unresolved --canvas-island"));
                    let island_over_paper = island_raw.over(canvas_paper);

                    let text = resolve_color_token(&merged, scheme, "--text").expect("--text");
                    let muted = resolve_color_token(&merged, scheme, "--muted").expect("--muted");
                    let accent =
                        resolve_color_token(&merged, scheme, "--accent").expect("--accent");
                    let on_accent =
                        resolve_color_token(&merged, scheme, "--on-accent").expect("--on-accent");
                    let canvas_ink =
                        resolve_color_token(&merged, scheme, "--canvas-ink").expect("--canvas-ink");
                    let canvas_muted = resolve_color_token(&merged, scheme, "--canvas-muted")
                        .expect("--canvas-muted");

                    let checks = [
                        ("--text on popover(opaque)", text, popover_over_op),
                        ("--text on popover(bg)", text, popover_over_bg),
                        ("--text on popover-opaque", text, popover_op),
                        ("--muted on popover(opaque)", muted, popover_over_op),
                        ("--muted on popover(bg)", muted, popover_over_bg),
                        ("--accent on popover(opaque)", accent, popover_over_op),
                        ("--accent on popover(bg)", accent, popover_over_bg),
                        ("--accent on popover-opaque", accent, popover_op),
                        ("--accent on sidebar(bg)", accent, sidebar_over_bg),
                        ("--accent on sidebar-opaque", accent, sidebar_op),
                        ("--accent on surface", accent, surface),
                        ("--accent on page", accent, page),
                        ("--accent on bg", accent, shell_bg),
                        ("--on-accent on accent", on_accent, accent),
                        ("--canvas-ink on island", canvas_ink, island_over_paper),
                        ("--canvas-muted on island", canvas_muted, island_over_paper),
                    ];
                    for (label, fg, bg) in checks {
                        let ratio = fg.contrast_ratio(bg);
                        assert!(ratio >= 4.5, "{combo}: {label} contrast {ratio:.2} < 4.50");
                    }

                    if scheme == ThemeScheme::Dark {
                        let border = resolve_color_token(&merged, scheme, "--popover-border")
                            .unwrap_or_else(|| panic!("{combo}: unresolved --popover-border"));
                        assert!(
                            border.a <= 0.30,
                            "{combo}: dark --popover-border alpha {} too heavy",
                            border.a
                        );
                    }

                    let blur_px = parse_blur_px(
                        merged
                            .get("--popover-backdrop")
                            .expect("--popover-backdrop"),
                    );
                    frost_metrics.push((frost.value.as_str(), blur_px, popover_raw.a));
                }

                // subtle < balanced < rich blur; subtle > balanced > rich opacity.
                assert_eq!(frost_metrics.len(), 3);
                assert!(
                    frost_metrics[0].1 < frost_metrics[1].1
                        && frost_metrics[1].1 < frost_metrics[2].1,
                    "{scheme:?} {} {}: blur not monotonic: {frost_metrics:?}",
                    wp.value,
                    acc.value
                );
                assert!(
                    frost_metrics[0].2 > frost_metrics[1].2
                        && frost_metrics[1].2 > frost_metrics[2].2,
                    "{scheme:?} {} {}: opacity not monotonic: {frost_metrics:?}",
                    wp.value,
                    acc.value
                );
            }
        }
    }
}

// FR-THEME-004, FR-THEME-036
#[test]
fn contrast_resolver_evaluates_nested_srgb_color_mix_and_transparent() {
    let mut tokens = BTreeMap::new();
    tokens.insert("--popover-bg-opaque".to_owned(), "#2c1628".to_owned());
    tokens.insert("--accent".to_owned(), "#fb7185".to_owned());
    tokens.insert(
        "--popover-bg".to_owned(),
        "color-mix(in srgb, color-mix(in srgb, var(--popover-bg-opaque) 90%, var(--accent)) 58%, transparent)"
            .to_owned(),
    );
    let resolved = resolve_color_token(&tokens, ThemeScheme::Dark, "--popover-bg")
        .expect("nested color-mix must resolve");
    assert!((resolved.a - 0.58).abs() < 1e-6);
    assert!(
        (resolved.r - (0.9 * (f64::from(0x2c) / 255.0) + 0.1 * (f64::from(0xfb) / 255.0))).abs()
            < 1e-4
    );
}

// FR-THEME-034, NFR-THEME-001
#[test]
fn validates_allowlisted_map_basemap_and_palette_tokens() {
    for token in [
        "--map-style",
        "--map-bg",
        "--map-water",
        "--map-park",
        "--map-building",
        "--map-road",
        "--map-label",
    ] {
        let spec = find_token_spec(token).unwrap_or_else(|| panic!("missing spec for {token}"));
        assert!(spec.canvas_scope, "{token} must be canvas_scope");
    }

    for style in ["bright", "liberty", "positron", "dark", "fiord"] {
        assert!(
            validate_token_value("--map-style", style).is_ok(),
            "expected {style} to be valid"
        );
    }
    for bad_style in [
        "https://evil.example/style.json",
        "streets",
        "var(--bg)",
        "DARK",
        "positron; body{}",
        "positron\n",
    ] {
        assert!(
            validate_token_value("--map-style", bad_style).is_err(),
            "expected {bad_style:?} to be rejected"
        );
    }
    assert!(validate_token_value("--bg", "var(--map-style)").is_err());
    assert!(validate_token_value("--map-bg", "#edf3fc").is_ok());
    assert!(validate_token_value("--map-water", "rgba(184, 215, 251, 0.9)").is_ok());
    assert!(validate_token_value("--map-road", "url(https://evil.example/x)").is_err());

    let (_sk, pk) = generate_keypair();
    let mut bad_opt_manifest = sample_manifest(&pk);
    bad_opt_manifest.options.push(ThemeOption {
        key: "bad_map_color".to_owned(),
        label: "Bad map color".to_owned(),
        help: String::new(),
        kind: ThemeOptionKind::Color,
        default: json!("#123456"),
        choices: vec![],
        target_tokens: vec!["--map-style".to_owned()],
        true_tokens: BTreeMap::new(),
        false_tokens: BTreeMap::new(),
    });
    assert!(
        !validate_manifest(&bad_opt_manifest, false).is_empty(),
        "color option targeting --map-style must be rejected"
    );
}

// DR-0108, FR-THEME-035, FR-THEME-021
#[test]
fn validates_default_theme_manifest_and_hue_option_values() {
    let manifest = planrs_themes::default_theme_manifest();
    assert_eq!(manifest.id, planrs_themes::DEFAULT_THEME_ID);
    assert_eq!(validate_manifest(&manifest, false), Vec::new());

    let contrast = audit_theme_contrast(&manifest);
    assert!(
        contrast.passed && contrast.issues.is_empty(),
        "Default theme contrast issues: {:?}",
        contrast.issues
    );

    // Valid preset and continuous hue angles 0..=360 pass validation.
    let valid_preset = BTreeMap::from([
        ("accent".to_owned(), json!("emerald")),
        ("surface_tint".to_owned(), json!("subtle")),
        ("corners".to_owned(), json!("rounded")),
        ("layout".to_owned(), json!("floating")),
    ]);
    assert_eq!(validate_option_values(&manifest, &valid_preset), Vec::new());

    for deg in [0u16, 42, 180, 275, 360] {
        let valid_hue = BTreeMap::from([("accent".to_owned(), json!(format!("hue:{deg}")))]);
        assert_eq!(
            validate_option_values(&manifest, &valid_hue),
            Vec::new(),
            "hue:{deg} should be accepted"
        );
    }

    // Invalid hue syntax, out-of-range angles, non-string values, and unknown keys fail.
    for bad in [
        json!("hue:"),
        json!("hue:-1"),
        json!("hue:361"),
        json!("hue:042"),
        json!("hue:abc"),
        json!("magenta"),
        json!(180),
        json!(true),
    ] {
        let opts = BTreeMap::from([("accent".to_owned(), bad.clone())]);
        assert!(
            !validate_option_values(&manifest, &opts).is_empty(),
            "expected `{bad}` to fail validation"
        );
    }
    let unknown = BTreeMap::from([("nonexistent".to_owned(), json!("x"))]);
    assert!(!validate_option_values(&manifest, &unknown).is_empty());

    // Base token parity: both light and dark variants declare all 49 Default tokens.
    let light_tokens = &manifest.variants.light.as_ref().unwrap().tokens;
    let dark_tokens = &manifest.variants.dark.as_ref().unwrap().tokens;
    assert_eq!(light_tokens.len(), 49);
    assert_eq!(dark_tokens.len(), 49);
    for key in [
        "--sidebar-backdrop",
        "--sidebar-shadow",
        "--topbar-backdrop",
        "--topbar-shadow",
        "--main-backdrop",
        "--main-shadow",
        "--card-backdrop",
        "--card-shadow",
        "--popover-backdrop",
        "--dialog-backdrop",
        "--radius-control",
        "--radius-card",
        "--radius-dialog",
    ] {
        assert!(light_tokens.contains_key(key), "missing light token {key}");
        assert!(dark_tokens.contains_key(key), "missing dark token {key}");
    }

    // Hue manifest edge cases: 0 choices with hue default passes; >16 choices,
    // duplicate values, reserved `hue:` preset prefix, and non-empty
    // `target_tokens` are all rejected.
    let (_sk, pk) = generate_keypair();
    let mut hue_zero = sample_manifest(&pk);
    hue_zero.options = vec![ThemeOption {
        key: "tint".to_owned(),
        label: "Tint".to_owned(),
        help: String::new(),
        kind: ThemeOptionKind::Hue,
        default: json!("hue:211"),
        choices: vec![],
        target_tokens: vec![],
        true_tokens: BTreeMap::new(),
        false_tokens: BTreeMap::new(),
    }];
    assert_eq!(validate_manifest(&hue_zero, false), Vec::new());

    let mut too_many = hue_zero.clone();
    too_many.options[0].choices = (0..17)
        .map(|i| ThemeOptionChoice {
            value: format!("p{i}"),
            label: format!("Preset {i}"),
            swatch: None,
            tokens: BTreeMap::new(),
            light_tokens: BTreeMap::new(),
            dark_tokens: BTreeMap::new(),
        })
        .collect();
    assert!(
        validate_manifest(&too_many, false)
            .iter()
            .any(|p| p.field == "options[0].choices")
    );

    let mut dup_choice = hue_zero.clone();
    dup_choice.options[0].choices = vec![
        ThemeOptionChoice {
            value: "ocean".to_owned(),
            label: "Ocean".to_owned(),
            swatch: None,
            tokens: BTreeMap::new(),
            light_tokens: BTreeMap::new(),
            dark_tokens: BTreeMap::new(),
        },
        ThemeOptionChoice {
            value: "ocean".to_owned(),
            label: "Ocean 2".to_owned(),
            swatch: None,
            tokens: BTreeMap::new(),
            light_tokens: BTreeMap::new(),
            dark_tokens: BTreeMap::new(),
        },
    ];
    assert!(
        validate_manifest(&dup_choice, false)
            .iter()
            .any(|p| p.field == "options[0].choices[1].value")
    );

    let mut reserved_prefix = hue_zero.clone();
    reserved_prefix.options[0].choices = vec![ThemeOptionChoice {
        value: "HUE:120".to_owned(),
        label: "Reserved".to_owned(),
        swatch: None,
        tokens: BTreeMap::new(),
        light_tokens: BTreeMap::new(),
        dark_tokens: BTreeMap::new(),
    }];
    assert!(
        validate_manifest(&reserved_prefix, false)
            .iter()
            .any(|p| p.field == "options[0].choices[0].value")
    );

    let mut with_targets = hue_zero.clone();
    with_targets.options[0].target_tokens = vec!["--accent".to_owned()];
    assert!(
        validate_manifest(&with_targets, false)
            .iter()
            .any(|p| p.field == "options[0].target_tokens")
    );

    // Compatibility diffing (`compat.rs`): removing a Hue preset or changing
    // Hue <-> Choice kind is flagged as a breaking change.
    let mut hue_v1 = hue_zero;
    hue_v1.options[0].choices = vec![
        ThemeOptionChoice {
            value: "blue".to_owned(),
            label: "Blue".to_owned(),
            swatch: None,
            tokens: BTreeMap::new(),
            light_tokens: BTreeMap::new(),
            dark_tokens: BTreeMap::new(),
        },
        ThemeOptionChoice {
            value: "rose".to_owned(),
            label: "Rose".to_owned(),
            swatch: None,
            tokens: BTreeMap::new(),
            light_tokens: BTreeMap::new(),
            dark_tokens: BTreeMap::new(),
        },
    ];
    hue_v1.options[0].default = json!("blue");

    let mut hue_v2_removed_preset = hue_v1.clone();
    hue_v2_removed_preset.version = "2.0.0".to_owned();
    hue_v2_removed_preset.options[0].choices.pop();
    let diff_removed = diff_theme_installation(&hue_v1, &hue_v2_removed_preset);
    assert!(
        diff_removed.has_breaking,
        "removing a Hue preset should report a breaking change"
    );

    let mut hue_v2_kind_change = hue_v1.clone();
    hue_v2_kind_change.version = "2.0.0".to_owned();
    hue_v2_kind_change.options[0].kind = ThemeOptionKind::Choice;
    let diff_kind = diff_theme_installation(&hue_v1, &hue_v2_kind_change);
    assert!(
        diff_kind.has_breaking,
        "changing Hue -> Choice kind should report a breaking change"
    );
}
