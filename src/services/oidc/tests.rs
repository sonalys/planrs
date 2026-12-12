use super::*;
use serde_json::json;
use std::collections::HashMap;

fn config(variables: &[(&str, &str)]) -> Result<Option<OidcConfig>, ConfigError> {
    let variables: HashMap<String, String> = variables
        .iter()
        .map(|(name, value)| ((*name).to_string(), (*value).to_string()))
        .collect();
    OidcConfig::from_lookup(|name| variables.get(name).cloned())
}

const REQUIRED: [(&str, &str); 3] = [
    ("PLANRS_OIDC_ISSUER", "https://id.example.com"),
    ("PLANRS_OIDC_CLIENT_ID", "planrs"),
    (
        "PLANRS_OIDC_REDIRECT_URL",
        "https://planrs.example.com/api/auth/oidc/callback",
    ),
];

fn with(extra: &[(&'static str, &'static str)]) -> Result<Option<OidcConfig>, ConfigError> {
    let mut variables = REQUIRED.to_vec();
    variables.extend_from_slice(extra);
    config(&variables)
}

fn claims(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(claims) => claims,
        other => panic!("not a claims object: {other}"),
    }
}

// FR-OIDC-001
#[test]
fn single_sign_on_is_off_without_an_issuer() {
    assert_eq!(config(&[]).unwrap().map(|_| ()), None);
    assert_eq!(
        config(&[("PLANRS_OIDC_ISSUER", "  "), ("PLANRS_OIDC_CLIENT_ID", "x")])
            .unwrap()
            .map(|_| ()),
        None
    );
}

// FR-OIDC-002, FR-OIDC-004, FR-OIDC-010, FR-OIDC-021, FR-OIDC-030, FR-OIDC-033
#[test]
fn defaults_fill_every_optional_variable() {
    let config = with(&[]).unwrap().unwrap();
    assert_eq!(config.issuer, "https://id.example.com");
    assert_eq!(config.client_secret, None);
    assert_eq!(config.scopes, ["profile", "email"]);
    assert_eq!(config.name, "SSO");
    assert_eq!(config.username_claim, "preferred_username");
    assert_eq!(config.groups_claim, "groups");
    assert!(!config.allow_new_users);
    assert!(!config.link_existing_users);
    assert!(!config.auto_redirect);
    assert!(!config.group_sync);
    assert_eq!(config.default_group, "member");
    assert!(config.group_map.is_empty());
    assert!(!config.disable_password_login);
    assert!(
        with(&[("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "true")])
            .unwrap()
            .unwrap()
            .disable_password_login
    );
}

// FR-OIDC-002, FR-OIDC-060
#[test]
fn password_login_cannot_be_disabled_without_a_provider() {
    assert_eq!(
        config(&[("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "true")])
            .unwrap_err()
            .variable,
        "PLANRS_OIDC_DISABLE_PASSWORD_LOGIN"
    );
    assert_eq!(
        config(&[("PLANRS_OIDC_DISABLE_PASSWORD_LOGIN", "false")])
            .unwrap()
            .map(|_| ()),
        None
    );
}

// FR-OIDC-002, FR-OIDC-010
#[test]
fn every_variable_is_read() {
    let config = with(&[
        ("PLANRS_OIDC_CLIENT_SECRET", " s3cret "),
        ("PLANRS_OIDC_SCOPES", "openid profile, email groups groups"),
        ("PLANRS_OIDC_NAME", "Pocket ID"),
        ("PLANRS_OIDC_USERNAME_CLAIM", "email"),
        ("PLANRS_OIDC_GROUPS_CLAIM", "realm_access.roles"),
        ("PLANRS_OIDC_ALLOW_NEW_USERS", "yes"),
        ("PLANRS_OIDC_LINK_EXISTING_USERS", "1"),
        ("PLANRS_OIDC_AUTO_REDIRECT", "ON"),
        ("PLANRS_OIDC_GROUP_SYNC", "true"),
        ("PLANRS_OIDC_DEFAULT_GROUP", "guest"),
        (
            "PLANRS_OIDC_GROUP_MAP",
            "Admin=admin, Staff = member; Everyone=\nteam=eng=engineering",
        ),
    ])
    .unwrap()
    .unwrap();
    assert_eq!(config.client_secret.as_deref(), Some("s3cret"));
    assert_eq!(config.scopes, ["profile", "email", "groups"]);
    assert_eq!(config.name, "Pocket ID");
    assert_eq!(config.username_claim, "email");
    assert_eq!(config.groups_claim, "realm_access.roles");
    assert!(config.allow_new_users);
    assert!(config.link_existing_users);
    assert!(config.auto_redirect);
    assert!(config.group_sync);
    assert_eq!(config.default_group, "guest");
    let mapping = |provider_group: &str, workspace_group: Option<&str>| GroupMapping {
        provider_group: provider_group.to_string(),
        workspace_group: workspace_group.map(str::to_string),
    };
    assert_eq!(
        config.group_map,
        [
            mapping("Admin", Some("admin")),
            mapping("Staff", Some("member")),
            mapping("Everyone", None),
            // The workspace group follows the last `=`.
            mapping("team=eng", Some("engineering")),
        ]
    );
}

// NFR-OIDC-002
#[test]
fn the_client_secret_never_reaches_a_log() {
    let config = with(&[("PLANRS_OIDC_CLIENT_SECRET", "s3cret")])
        .unwrap()
        .unwrap();
    let printed = format!("{config:?}");
    assert!(!printed.contains("s3cret"));
    assert!(printed.contains("<redacted>"));
}

// FR-OIDC-002
#[test]
fn unusable_values_stop_startup_naming_the_variable() {
    let refused = |extra: &[(&'static str, &'static str)]| with(extra).unwrap_err().variable;
    assert_eq!(
        config(&[("PLANRS_OIDC_ISSUER", "https://id.example.com")])
            .unwrap_err()
            .variable,
        "PLANRS_OIDC_CLIENT_ID"
    );
    assert_eq!(
        config(&[
            ("PLANRS_OIDC_ISSUER", "https://id.example.com"),
            ("PLANRS_OIDC_CLIENT_ID", "planrs"),
        ])
        .unwrap_err()
        .variable,
        "PLANRS_OIDC_REDIRECT_URL"
    );
    assert_eq!(
        refused(&[("PLANRS_OIDC_ISSUER", "id.example.com")]),
        "PLANRS_OIDC_ISSUER"
    );
    assert_eq!(
        refused(&[("PLANRS_OIDC_ISSUER", "ftp://id.example.com")]),
        "PLANRS_OIDC_ISSUER"
    );
    assert_eq!(
        refused(&[("PLANRS_OIDC_REDIRECT_URL", "/api/auth/oidc/callback")]),
        "PLANRS_OIDC_REDIRECT_URL"
    );
    assert_eq!(
        refused(&[("PLANRS_OIDC_ALLOW_NEW_USERS", "maybe")]),
        "PLANRS_OIDC_ALLOW_NEW_USERS"
    );
    assert_eq!(
        refused(&[("PLANRS_OIDC_AUTO_REDIRECT", "2")]),
        "PLANRS_OIDC_AUTO_REDIRECT"
    );
    assert_eq!(
        refused(&[("PLANRS_OIDC_DEFAULT_GROUP", "Member")]),
        "PLANRS_OIDC_DEFAULT_GROUP"
    );
    assert_eq!(
        refused(&[("PLANRS_OIDC_DEFAULT_GROUP", "public")]),
        "PLANRS_OIDC_DEFAULT_GROUP"
    );
    assert_eq!(
        refused(&[("PLANRS_OIDC_GROUP_MAP", "Admin")]),
        "PLANRS_OIDC_GROUP_MAP"
    );
    assert_eq!(
        refused(&[("PLANRS_OIDC_GROUP_MAP", "=admin")]),
        "PLANRS_OIDC_GROUP_MAP"
    );
    assert_eq!(
        refused(&[("PLANRS_OIDC_GROUP_MAP", "Admin=Admin")]),
        "PLANRS_OIDC_GROUP_MAP"
    );
    assert_eq!(
        refused(&[("PLANRS_OIDC_GROUP_MAP", "Everyone=public")]),
        "PLANRS_OIDC_GROUP_MAP"
    );
}

// FR-OIDC-005
#[test]
fn removed_role_variables_stop_startup_naming_the_group_replacement() {
    let role_map = with(&[("PLANRS_OIDC_ROLE_MAP", "Admins=admin")]).unwrap_err();
    assert_eq!(role_map.variable, "PLANRS_OIDC_ROLE_MAP");
    assert!(
        role_map.problem.contains("PLANRS_OIDC_GROUP_MAP"),
        "{role_map}"
    );

    let default_role = with(&[("PLANRS_OIDC_DEFAULT_ROLE", "guest")]).unwrap_err();
    assert_eq!(default_role.variable, "PLANRS_OIDC_DEFAULT_ROLE");
    assert!(
        default_role.problem.contains("PLANRS_OIDC_DEFAULT_GROUP"),
        "{default_role}"
    );

    // Blank placeholders or disabled OIDC stay accepted.
    assert!(
        with(&[
            ("PLANRS_OIDC_ROLE_MAP", "  "),
            ("PLANRS_OIDC_DEFAULT_ROLE", ""),
        ])
        .unwrap()
        .is_some()
    );
    assert!(
        config(&[("PLANRS_OIDC_ROLE_MAP", "Admins=admin")])
            .unwrap()
            .is_none()
    );
}

// FR-OIDC-031, FR-OIDC-032, FR-OIDC-033
#[test]
fn groups_translate_through_the_map_or_keep_valid_non_admin_names() {
    let config = with(&[(
        "PLANRS_OIDC_GROUP_MAP",
        "Admin=admin,Everyone=,staff=member",
    )])
    .unwrap()
    .unwrap();
    let resolve = |names: &[&str]| {
        let claim_groups: Vec<String> = names.iter().map(|name| (*name).to_string()).collect();
        config.resolve_groups(&claim_groups)
    };
    assert_eq!(resolve(&["Admin"]), ["admin"]);
    // Ignored or invalid names fall back to the default group (`member`).
    let long = "a".repeat(MAX_GROUP_NAME_CHARS + 1);
    assert_eq!(
        resolve(&[
            "Everyone", "Ops Team", "/eng", "public", "Public", "Ärzte", "", &long
        ]),
        ["member"]
    );
    // The map wins over the provider group's own name.
    assert_eq!(resolve(&["staff"]), ["member"]);
    // All valid groups are kept, sorted and deduplicated.
    assert_eq!(
        resolve(&["engineering", "design-team", "engineering"]),
        ["design-team", "engineering"]
    );
}

// FR-OIDC-031, FR-OIDC-032
#[test]
fn an_unmapped_group_matches_ignoring_case_and_all_resolved_groups_are_kept() {
    let config = with(&[("PLANRS_OIDC_GROUP_MAP", "Staff=member,Admins=admin")])
        .unwrap()
        .unwrap();
    let claim_groups: Vec<String> = [
        "Engineering",
        "engineering",
        "Design-Team",
        "STAFF",
        "Staff",
        "Admins",
    ]
    .iter()
    .map(|name| (*name).to_string())
    .collect();
    // The map matches `Staff` and `Admins` exactly; `STAFF` is unmapped so it
    // becomes `staff`, and all resolved groups are returned sorted.
    assert_eq!(
        config.resolve_groups(&claim_groups),
        ["admin", "design-team", "engineering", "member", "staff"]
    );
}

// FR-OIDC-031
#[test]
fn an_unmapped_group_never_grants_admin() {
    let config = with(&[]).unwrap().unwrap();
    let claim_groups: Vec<String> = ["admin", "Admin", "ADMIN", "engineering"]
        .iter()
        .map(|name| (*name).to_string())
        .collect();
    assert_eq!(config.resolve_groups(&claim_groups), ["engineering"]);

    let admin_only: Vec<String> = ["admin", "Admin"]
        .iter()
        .map(|name| (*name).to_string())
        .collect();
    assert_eq!(config.resolve_groups(&admin_only), ["member"]);
    assert!(config.resolve_claim_groups(&admin_only).is_empty());
}

// FR-OIDC-031, FR-OIDC-032
#[test]
fn one_provider_group_can_map_to_multiple_workspace_groups() {
    let config = with(&[(
        "PLANRS_OIDC_GROUP_MAP",
        "Leads=admin,Leads=engineering,Everyone=",
    )])
    .unwrap()
    .unwrap();
    let claim_groups: Vec<String> = ["Leads", "Everyone"]
        .iter()
        .map(|name| (*name).to_string())
        .collect();
    assert_eq!(
        config.resolve_groups(&claim_groups),
        ["admin", "engineering"]
    );
    assert_eq!(
        config.resolve_claim_groups(&["Everyone".to_string()]),
        Vec::<String>::new()
    );
}

// FR-OIDC-030
#[test]
fn groups_come_from_a_list_a_string_or_a_nested_claim() {
    let claims = claims(json!({
        "groups": ["a", 7, "b"],
        "role": "solo",
        "realm_access": { "roles": ["x", "y"] },
        "https://example.com/groups": ["namespaced"],
    }));
    assert_eq!(groups(&claims, "groups"), ["a", "b"]);
    assert_eq!(groups(&claims, "role"), ["solo"]);
    assert_eq!(groups(&claims, "realm_access.roles"), ["x", "y"]);
    assert_eq!(
        groups(&claims, "https://example.com/groups"),
        ["namespaced"]
    );
    assert!(groups(&claims, "missing").is_empty());
}

// FR-OIDC-021
#[test]
fn usernames_fall_back_and_fit_the_username_rule() {
    let full = claims(json!({
        "sub": "1234",
        "email": "ada.lovelace@example.com",
        "preferred_username": "ada",
    }));
    assert_eq!(
        username(&full, "preferred_username").as_deref(),
        Some("ada")
    );
    assert_eq!(
        username(&full, "email").as_deref(),
        Some("ada_lovelace_example_com")
    );
    let no_username =
        claims(json!({ "sub": "1234", "email": "ada@example.com", "preferred_username": " " }));
    assert_eq!(
        username(&no_username, "preferred_username").as_deref(),
        Some("ada_example_com")
    );
    let only_sub = claims(json!({ "sub": "a1b2/c3" }));
    assert_eq!(
        username(&only_sub, "preferred_username").as_deref(),
        Some("a1b2_c3")
    );
    assert_eq!(username(&claims(json!({})), "preferred_username"), None);
    // A name that would mostly become `_` gives way to the next claim.
    let script =
        claims(json!({ "sub": "s-1", "email": "lei@example.com", "preferred_username": "李雷" }));
    assert_eq!(
        username(&script, "preferred_username").as_deref(),
        Some("lei_example_com")
    );
    let only_script = claims(json!({ "sub": "李雷" }));
    assert_eq!(
        username(&only_script, "preferred_username").as_deref(),
        Some("__")
    );
    assert_eq!(
        username(
            &claims(json!({ "preferred_username": "Zoë K" })),
            "preferred_username"
        )
        .as_deref(),
        Some("Zo__K")
    );
}

// FR-OIDC-023
#[test]
fn only_an_unchanged_username_claim_is_exact() {
    let claims = claims(json!({
        "sub": "1",
        "email": "ada@example.com",
        "preferred_username": "ada.l",
        "nickname": "ada_l",
    }));
    assert_eq!(exact_username(&claims, "preferred_username"), None);
    assert_eq!(
        exact_username(&claims, "nickname").as_deref(),
        Some("ada_l")
    );
    // The fallbacks never count.
    assert_eq!(exact_username(&claims, "missing"), None);
}

// FR-OIDC-050, FR-OIDC-051
#[test]
fn names_are_bounded_and_pictures_must_be_web_urls() {
    let long = "x".repeat(MAX_NAME_CHARS + 20);
    let profile = profile(&claims(json!({
        "given_name": "  Ada\u{0007} ",
        "family_name": long,
        "picture": "https://id.example.com/api/users/1/profile-picture.png",
    })));
    assert_eq!(profile.first_name.as_deref(), Some("Ada"));
    assert_eq!(
        profile.last_name.map(|name| name.chars().count()),
        Some(MAX_NAME_CHARS)
    );
    assert_eq!(
        profile.avatar_url.as_deref(),
        Some("https://id.example.com/api/users/1/profile-picture.png")
    );

    for picture in [
        json!("javascript:alert(1)"),
        json!("data:image/png;base64,AAAA"),
        json!("/relative.png"),
        json!(format!(
            "https://example.com/{}",
            "a".repeat(MAX_PICTURE_URL_BYTES)
        )),
        json!(42),
    ] {
        let profile = super::profile(&claims(json!({ "picture": picture })));
        assert_eq!(profile.avatar_url, None, "{picture}");
    }
    assert_eq!(
        super::profile(&claims(json!({ "given_name": "   " }))),
        UserProfile::default()
    );
}

#[test]
fn a_verified_payload_reads_back_as_claims() {
    let payload = URL_SAFE_NO_PAD.encode(br#"{"sub":"1","groups":["a"]}"#);
    let claims = jwt_payload(&format!("header.{payload}.signature")).unwrap();
    assert_eq!(claims.get("sub"), Some(&json!("1")));
    assert_eq!(jwt_payload("not-a-token"), None);
}
