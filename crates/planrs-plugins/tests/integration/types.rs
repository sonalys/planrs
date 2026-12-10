//! A plugin's functions in the automation language's types, and the files
//! refused for a type that does not map or an import the host does not
//! provide (FR-PLUGIN-013, FR-PLUGIN-071).

use std::collections::BTreeMap;

use planrs_automation::dsl::Type;
use planrs_automation::plugins::{PluginFunction, PluginFunctionKind};
use planrs_plugins::inspect;

use super::common::{FIXTURE, MANIFEST, WEATHER, component, with_manifest};

fn record(fields: &[(&str, Type)]) -> Type {
    Type::Record {
        fields: fields
            .iter()
            .map(|(name, ty)| ((*name).to_owned(), ty.clone()))
            .collect::<BTreeMap<_, _>>(),
    }
}

fn list(item: Type) -> Type {
    Type::List {
        item: Some(Box::new(item)),
    }
}

fn function<'f>(functions: &'f [PluginFunction], name: &str) -> &'f PluginFunction {
    functions
        .iter()
        .find(|function| function.name == name)
        .unwrap_or_else(|| panic!("no function {name}"))
}

fn signature(function: &PluginFunction) -> (Vec<(&str, &Type)>, &Type) {
    (
        function
            .params
            .iter()
            .map(|param| (param.name.as_str(), &param.ty))
            .collect(),
        &function.returns,
    )
}

/// The problems of a plugin built from `world` (its world named `plugin`).
fn problems(world: &str, deps: &[(&str, &str)]) -> Vec<String> {
    inspect(&with_manifest(component(world, deps), MANIFEST)).unwrap_err()
}

/// A plugin whose `queries` holds `body`.
fn queries(body: &str) -> String {
    format!(
        "package planrs-test:bad@0.1.0;
         interface queries {{ {body} }}
         world plugin {{ include planrs:plugin/imports@0.1.0; export queries; }}"
    )
}

// FR-PLUGIN-071, FR-PLUGIN-088
#[test]
fn the_weather_plugins_functions_are_typed() {
    let inspected = inspect(WEATHER).unwrap();
    let names = inspected
        .functions
        .iter()
        .map(|function| (function.name.as_str(), function.kind))
        .collect::<Vec<_>>();
    assert_eq!(
        names,
        [
            ("current", PluginFunctionKind::Query),
            ("forecast", PluginFunctionKind::Query),
            ("location", PluginFunctionKind::Query),
        ]
    );

    let current = function(&inspected.functions, "current");
    let conditions = record(&[
        ("temperature", Type::Float),
        ("feels_like", Type::Float),
        ("humidity", Type::Integer),
        ("precipitation", Type::Float),
        ("wind_speed", Type::Float),
        ("code", Type::Integer),
        ("summary", Type::String),
        ("icon", Type::String),
        ("is_day", Type::Boolean),
        ("observed_at", Type::Time),
    ]);
    assert_eq!(
        signature(current),
        (vec![("at", &Type::Coordinates)], &conditions)
    );
    assert_eq!(current.about, "The weather at `at` now.");
    assert_eq!(current.fields["observed_at"], "When it was measured.");

    let forecast = function(&inspected.functions, "forecast");
    let day = record(&[
        ("date", Type::Time),
        ("high", Type::Float),
        ("low", Type::Float),
        ("rain_chance", Type::Integer),
        ("code", Type::Integer),
        ("summary", Type::String),
        ("icon", Type::String),
        ("sunrise", Type::Time),
        ("sunset", Type::Time),
    ]);
    assert_eq!(
        signature(forecast),
        (
            vec![("at", &Type::Coordinates), ("days", &Type::Integer)],
            &list(day)
        )
    );
    assert_eq!(
        forecast.fields["high"],
        "The highest temperature of the day."
    );

    let location = function(&inspected.functions, "location");
    assert_eq!(
        signature(location),
        (vec![("name", &Type::String)], &Type::Coordinates)
    );
    assert_eq!(
        location.about,
        "Finds coordinates for a place name, such as \"Berlin\" or \"Tokyo\"."
    );
}

// FR-PLUGIN-071
#[test]
fn every_wit_type_a_plugin_may_use_maps_to_its_automation_type() {
    let inspected = inspect(FIXTURE).unwrap();
    assert_eq!(inspected.sha256, planrs_plugins::sha256_hex(FIXTURE));
    let echo = function(&inspected.functions, "echo");
    let everything = record(&[
        ("yes", Type::Boolean),
        ("tiny", Type::Integer),
        ("small", Type::Integer),
        ("medium", Type::Integer),
        ("large", Type::Integer),
        ("utiny", Type::Integer),
        ("usmall", Type::Integer),
        ("umedium", Type::Integer),
        ("ularge", Type::Integer),
        ("ratio", Type::Float),
        ("number", Type::Float),
        ("letter", Type::String),
        ("text", Type::String),
        ("numbers", list(Type::Integer)),
        (
            "nested",
            record(&[("label", Type::String), ("tags", list(Type::String))]),
        ),
        // An option is its type, or nothing.
        ("maybe", Type::String),
        // An enum is text.
        ("feeling", Type::String),
        ("data", Type::Any),
        ("when", Type::Time),
        ("spot", Type::Coordinates),
        // kebab-case read as snake_case.
        ("kebab_case_field", Type::String),
    ]);
    assert_eq!(signature(echo), (vec![("value", &everything)], &everything));
    assert_eq!(echo.params[0].about, "The value to give back.");

    let returns = |name: &str| function(&inspected.functions, name).returns.clone();
    // A result is its value; its error fails the run.
    assert_eq!(returns("fetch"), Type::Integer);
    assert_eq!(returns("fetch_many"), list(Type::String));
    assert_eq!(returns("parse"), Type::Any);

    // `planrs:plugin/types.url` maps directly to `Type::Url`.
    let url_world = "package planrs-test:links@0.1.0;
        interface queries {
            use planrs:plugin/types@0.1.0.{url};
            normalize: func(endpoint: url) -> url;
        }
        world plugin { include planrs:plugin/imports@0.1.0; export queries; }";
    let url_plugin = inspect(&with_manifest(component(url_world, &[]), MANIFEST)).unwrap();
    let normalize = function(&url_plugin.functions, "normalize");
    assert_eq!(
        signature(normalize),
        (vec![("endpoint", &Type::Url)], &Type::Url)
    );
    assert_eq!(returns("maybe"), Type::Integer);
    assert_eq!(returns("put"), Type::Nothing);
    assert_eq!(returns("shout"), Type::Nothing);

    let fetch_many = function(&inspected.functions, "fetch_many");
    assert_eq!(fetch_many.wit_name, "fetch-many");

    // Queries first, then commands, each in the WIT's order.
    let kinds = inspected
        .functions
        .iter()
        .map(|function| (function.name.as_str(), function.kind))
        .collect::<Vec<_>>();
    let first_command = kinds
        .iter()
        .position(|(_, kind)| *kind == PluginFunctionKind::Command)
        .unwrap();
    assert_eq!(
        &kinds[first_command..],
        [
            ("put", PluginFunctionKind::Command),
            ("count", PluginFunctionKind::Command),
            ("shout", PluginFunctionKind::Command),
            ("fail", PluginFunctionKind::Command),
        ]
    );
    assert!(
        kinds[..first_command]
            .iter()
            .all(|(_, kind)| *kind == PluginFunctionKind::Query)
    );
}

// FR-PLUGIN-013, FR-PLUGIN-071
#[test]
fn a_type_that_does_not_map_is_refused_naming_the_function_and_the_type() {
    for (body, expected) in [
        (
            "variant choice { one, two(string) } pick: func() -> choice;",
            "The function `pick` uses the variant `choice`",
        ),
        (
            "pair: func() -> tuple<s64, s64>;",
            "The function `pair` uses a tuple",
        ),
        (
            "flags perms { read, write } rights: func() -> perms;",
            "The function `rights` uses the flags `perms`",
        ),
        (
            "bytes: func(data: list<u8>) -> s64;",
            "The function `bytes` uses a `list<u8>` (bytes)",
        ),
        (
            "record wrapped { inner: result<s64, string> } wrap: func() -> wrapped;",
            "The function `wrap` uses a `result` inside another type",
        ),
        (
            "resource thing { } make: func() -> thing;",
            "The function `make` uses the resource `thing`",
        ),
        (
            "variant problem { bad(string) } risky: func() -> result<s64, problem>;",
            "The function `risky` uses the variant `problem`",
        ),
    ] {
        let problems = problems(&queries(body), &[]);
        assert!(
            problems.iter().any(|problem| problem.starts_with(expected)),
            "{expected:?} not in {problems:?}"
        );
    }
}

// FR-PLUGIN-013
#[test]
fn an_import_the_host_does_not_provide_is_refused() {
    let evil = "package evil:net@0.1.0;
        interface sockets { open: func(host: string) -> s64; }";
    let problems = problems(
        "package planrs-test:bad@0.1.0;
         interface queries { one: func() -> s64; }
         world plugin {
             include planrs:plugin/imports@0.1.0;
             import evil:net/sockets@0.1.0;
             import shout: func(text: string);
             export queries;
         }",
        &[("evil", evil)],
    );
    assert!(
        problems.contains(
            &"The plugin imports `evil:net/sockets@0.1.0`, which planrs does not provide."
                .to_owned()
        ),
        "{problems:?}"
    );
    assert!(
        problems.contains(
            &"The plugin imports the function `shout`, which planrs does not provide.".to_owned()
        ),
        "{problems:?}"
    );
}

// FR-PLUGIN-013
#[test]
fn exports_other_than_queries_and_commands_and_other_hosts_are_refused() {
    let problems = problems(
        "package planrs-test:bad@0.1.0;
         interface helpers { one: func() -> s64; }
         interface queries { get-one: func() -> s64; }
         interface commands { get-one: func() -> s64; }
         world plugin {
             include planrs:plugin/imports@0.1.0;
             export helpers;
             export queries;
             export commands;
             export loose: func();
         }",
        &[],
    );
    let all = problems.join("\n");
    for expected in [
        "The plugin exports `planrs-test:bad/helpers@0.1.0`; a plugin exports only `queries`, `commands`, and at most one `background`.",
        "The plugin exports the function `loose` outside `queries`, `commands`, and `background`.",
        "Two functions are named `get_one` in automations",
    ] {
        assert!(all.contains(expected), "{expected:?} not in:\n{all}");
    }

    let plugin = with_manifest(
        component(&queries("one: func() -> s64;"), &[]),
        &MANIFEST.replace("planrs:plugin@0.1.0", "planrs:plugin@9.0.0"),
    );
    assert_eq!(
        inspect(&plugin).unwrap_err(),
        [
            "The plugin needs the host `planrs:plugin@9.0.0`; this server provides planrs:plugin@0.1.0."
        ]
    );
}

// T-M2: the vendored host WIT files in the example and fixture plugins must
// stay byte-identical to the canonical `wit/planrs-plugin/host.wit`.
#[test]
fn vendored_host_wit_files_match_canonical_wit() {
    let canonical: &[u8] = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../wit/planrs-plugin/host.wit"
    ));
    let copies: [(&str, &[u8]); 4] = [
        (
            "plugins/weather/wit/deps/planrs-plugin/host.wit",
            include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../plugins/weather/wit/deps/planrs-plugin/host.wit"
            )),
        ),
        (
            "plugins/fixture/wit/deps/planrs-plugin/host.wit",
            include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../plugins/fixture/wit/deps/planrs-plugin/host.wit"
            )),
        ),
        (
            "plugins/healthcheck/wit/deps/planrs-plugin/host.wit",
            include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../plugins/healthcheck/wit/deps/planrs-plugin/host.wit"
            )),
        ),
        (
            "plugins/fixture-background/wit/deps/planrs-plugin/host.wit",
            include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../plugins/fixture-background/wit/deps/planrs-plugin/host.wit"
            )),
        ),
    ];
    for (path, bytes) in copies {
        assert!(
            bytes == canonical,
            "{path} drifted from wit/planrs-plugin/host.wit"
        );
    }
}
