use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::dsl::document::plugin_name;
use crate::plugins::{NOTES_ID, PluginAnswers, PluginCall, PluginCatalog, WEATHER_ID, fixture};
use crate::*;
const NOON: i64 = 1_796_299_200_000;
const HEALTHCHECK_ID: &str = "0190a000-0000-7000-8000-00000000f003";

fn automation(value: Value) -> Automation {
    serde_json::from_value(value).unwrap()
}
fn warm() -> Automation {
    let weather = plugin_name(WEATHER_ID);
    let notes = plugin_name(NOTES_ID);
    automation(json!({
        "name": "Warm",
        "context": {
            "home": { "kind": "property", "name": "Home", "type": "coordinates" },
            "report": { "kind": "property", "name": "Report", "type": "string" }
        },
        "when": [{ "kind": "schedule", "every_minutes": 60 }],
        "if": [format!("{weather}.current(home).temperature > 20")],
        "then": [
            { "kind": "call", "value": format!("{notes}.add({weather}.current(home).summary)"), "as": "note" },
            {
                "kind": "set",
                "handle": "report",
                "value": format!("`${{note.id}} ${{{weather}.current(home).summary}} ${{{weather}.current(home).observed_at}}`")
            }
        ]
    }))
}

fn round(
    automation: &Automation,
    catalog: &PluginCatalog,
    answers: &PluginAnswers,
) -> Result<Round, Failure> {
    let stored = BTreeMap::from([(
        Location::property(None, "Home".to_owned()),
        json!({ "type": "coordinates", "value": { "lat": 1.5, "lng": 2.5, "name": "Home" } }),
    )]);
    run_answered(
        automation,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &Fired::Schedule,
        NOON,
        Answers { catalog, answers },
    )
}

fn call(installation_id: &str, function: &str, args: Vec<Value>) -> PluginCall {
    PluginCall {
        installation_id: installation_id.to_owned(),
        function: function.to_owned(),
        args,
    }
}

fn current() -> PluginCall {
    call(
        WEATHER_ID,
        "current",
        vec![json!({ "lat": 1.5, "lng": 2.5 })],
    )
}

fn add() -> PluginCall {
    call(NOTES_ID, "add", vec![json!("Sunny")])
}

fn weather(temperature: f64) -> Value {
    json!({ "temperature": temperature, "summary": "Sunny", "observed_at": NOON })
}

fn problem(part: Part, message: &str) -> Problem {
    Problem {
        part,
        message: message.to_owned(),
        rule: None,
        function: None,
        positions: None,
    }
}
#[test]
fn an_automation_that_calls_a_plugin_runs_on_the_server_on_a_schedule() {
    let analysis = analyze_with(&warm(), &fixture()).unwrap();
    assert!(analysis.needs_server);
    assert!(!analysis.runs_offline);
    assert_eq!(
        analysis.plugins,
        [
            (WEATHER_ID.to_owned(), "current".to_owned()),
            (NOTES_ID.to_owned(), "add".to_owned()),
        ]
        .into()
    );
    let mut changed = warm();
    changed.when.push(Trigger::Changed {
        handle: "home".into(),
    });
    let problems = analyze_with(&changed, &fixture()).unwrap_err();
    assert_eq!(
        problems,
        [problem(
            Part::Trigger(1),
            "calls Weather.current: a plugin can only be used on a schedule or plugin trigger"
        )]
    );
    let stored_problems = analyze_stored(&changed).unwrap_err();
    assert_eq!(
        stored_problems,
        [problem(
            Part::Trigger(1),
            "calls a missing plugin.current: a plugin can only be used on a schedule or plugin trigger"
        )]
    );
}
#[test]
fn a_plugin_not_installed_is_a_problem_to_the_writer_and_fails_the_run_at_the_call() {
    let problems = analyze_with(&warm(), &PluginCatalog::default()).unwrap_err();
    assert!(
        problems
            .iter()
            .any(|found| found.message.contains("not installed or is turned off")),
        "{problems:?}"
    );
    assert!(analyze_stored(&warm()).unwrap().needs_server);
    let failure = round(&warm(), &PluginCatalog::default(), &PluginAnswers::new()).unwrap_err();
    assert_eq!(
        failure.problems,
        [problem(
            Part::Condition(0),
            "a missing plugin.current: this plugin is not installed or is off"
        )]
    );
}
#[test]
fn a_command_is_made_by_a_call_action_whose_answer_the_next_actions_read() {
    let weather = plugin_name(WEATHER_ID);
    let notes = plugin_name(NOTES_ID);
    let refused = |automation: &Automation, part: Part, message: &str| {
        let problems = analyze_with(automation, &fixture()).unwrap_err();
        assert!(
            problems
                .iter()
                .any(|found| found.part == part && found.message == message),
            "{message}: {problems:?}"
        );
    };
    let mut acting = warm();
    acting.conditions = vec![format!("{notes}.add(\"x\").id > 0")];
    refused(
        &acting,
        Part::Condition(0),
        "‘Notes.add’ acts: use it as a Call action",
    );
    let mut reading = warm();
    reading.then[0] = Action::Call {
        value: format!("{weather}.current(home)"),
        name: Some("note".into()),
    };
    refused(
        &reading,
        Part::Action(0),
        "‘Weather.current’ only reads: a Call action makes a command; read it in a value instead",
    );
    for (name, message) in [
        (
            "home",
            "'home' is a name this automation has; call the answer something else",
        ),
        (
            "1x",
            "'1x' is no name for the answer: letters, digits, and _, not first a digit",
        ),
        ("time", "'time' is a reserved word"),
    ] {
        let mut named = warm();
        named.then[0] = Action::Call {
            value: format!("{notes}.add(\"x\")"),
            name: Some(name.into()),
        };
        refused(&named, Part::Action(0), message);
    }
    let mut typed = warm();
    typed.then[1] = Action::Set {
        handle: "report".into(),
        value: "note.title".into(),
    };
    refused(
        &typed,
        Part::Action(1),
        "This object has no ‘title’; its fields are id",
    );
    assert_eq!(
        serde_json::to_value(&warm().then[0]).unwrap(),
        json!({ "kind": "call", "value": format!("{notes}.add({weather}.current(home).summary)"), "as": "note" })
    );
    assert!(listing(&warm()).contains(&format!(
        "    let note = {notes}.add({weather}.current(home).summary);\n"
    )));
}
#[test]
fn a_run_stops_at_each_call_it_has_no_answer_for_then_runs_with_the_answers() {
    let catalog = fixture();
    let mut answers = PluginAnswers::new();
    assert_eq!(
        round(&warm(), &catalog, &answers).unwrap(),
        Round::Needs {
            call: current(),
            part: Part::Condition(0)
        }
    );
    answers.insert(current(), Ok(weather(25.0)));
    assert_eq!(
        round(&warm(), &catalog, &answers).unwrap(),
        Round::Needs {
            call: add(),
            part: Part::Action(0)
        }
    );
    answers.insert(add(), Ok(json!({ "id": 7 })));
    assert_eq!(
        round(&warm(), &catalog, &answers).unwrap(),
        Round::Done {
            outcome: Outcome::Ran {
                writes: vec![Write {
                    document: None,
                    block: None,
                    property: "Report".into(),
                    value: Some(json!({
                        "type": "string",
                        "value": "7 Sunny 2026-12-03T12:00:00Z"
                    })),
                    append_entry: false,
                    replace_checklist: false,
                    replace_table: false,
                    append_comment: false,
                    set_poll_closed: false,
                    append_recurring_task: false,
                }]
            },
            made: vec![add()],
        }
    );
}
#[test]
fn a_run_skipped_after_a_command_was_made_names_it() {
    let mut answers = PluginAnswers::new();
    answers.insert(current(), Ok(weather(10.0)));
    answers.insert(add(), Ok(json!({ "id": 7 })));
    assert_eq!(
        round(&warm(), &fixture(), &answers).unwrap(),
        Round::Done {
            outcome: Outcome::Skipped { condition: 0 },
            made: vec![add()],
        }
    );
}
#[test]
fn a_failed_call_fails_the_run_naming_the_function() {
    let mut answers = PluginAnswers::new();
    answers.insert(current(), Err("the service is down".into()));
    let failure = round(&warm(), &fixture(), &answers).unwrap_err();
    assert_eq!(
        failure.problems,
        [problem(
            Part::Condition(0),
            "Weather.current: the service is down"
        )]
    );
    let mut renamed = fixture();
    renamed.plugins[0].name = "Office Weather".to_owned();
    let failure = round(&warm(), &renamed, &answers).unwrap_err();
    assert_eq!(
        failure.problems,
        [problem(
            Part::Condition(0),
            "Office Weather.current: the service is down"
        )]
    );
}
#[test]
fn a_run_makes_at_most_eight_distinct_calls() {
    let weather = plugin_name(WEATHER_ID);
    let mut many = warm();
    let sum = (1..=9)
        .map(|days| format!("{weather}.forecast(home, {days}).len()"))
        .collect::<Vec<_>>()
        .join(" + ");
    many.conditions = vec![format!("{sum} >= 0")];
    let mut answers = PluginAnswers::new();
    for days in 1..=8 {
        answers.insert(
            call(
                WEATHER_ID,
                "forecast",
                vec![json!({ "lat": 1.5, "lng": 2.5 }), json!(days)],
            ),
            Ok(json!([])),
        );
    }
    let failure = round(&many, &fixture(), &answers).unwrap_err();
    assert_eq!(
        failure.problems,
        [problem(
            Part::Condition(0),
            "a run makes at most 8 plugin calls"
        )]
    );
}
#[test]
fn a_call_is_given_its_arguments_as_json() {
    let weather = plugin_name(WEATHER_ID);
    let mut since = warm();
    since.conditions = vec![format!("{weather}.since(home, today) > 0")];
    let Round::Needs { call, .. } = round(&since, &fixture(), &PluginAnswers::new()).unwrap()
    else {
        panic!("needs a call");
    };
    assert_eq!(
        call.args,
        [
            json!({ "lat": 1.5, "lng": 2.5 }),
            json!(NOON - 12 * 3_600_000)
        ]
    );
}

fn healthcheck_catalog() -> PluginCatalog {
    use crate::dsl::Type;
    use crate::plugins::{CatalogPlugin, PluginTrigger};

    let mut catalog = fixture();
    let payload = Type::Record {
        fields: BTreeMap::from([
            ("target".to_owned(), Type::String),
            ("healthy".to_owned(), Type::Boolean),
            ("status_code".to_owned(), Type::Integer),
            ("checked_at".to_owned(), Type::Time),
        ]),
    };
    let fields = BTreeMap::from([
        ("target".to_owned(), "Monitored endpoint URL.".to_owned()),
        (
            "healthy".to_owned(),
            "Whether the endpoint is healthy now.".to_owned(),
        ),
    ]);
    catalog.plugins.push(CatalogPlugin {
        id: HEALTHCHECK_ID.to_owned(),
        name: "Healthcheck Monitor".to_owned(),
        summary: "Monitors HTTP endpoints.".to_owned(),
        functions: Vec::new(),
        triggers: vec![
            PluginTrigger {
                name: "health_changed".to_owned(),
                wit_name: "health-changed".to_owned(),
                about: "Fires when target health changes.".to_owned(),
                params: Vec::new(),
                payload: payload.clone(),
                fields: fields.clone(),
            },
            PluginTrigger {
                name: "became_unhealthy".to_owned(),
                wit_name: "became-unhealthy".to_owned(),
                about: "Fires when a target becomes unhealthy.".to_owned(),
                params: Vec::new(),
                payload,
                fields,
            },
        ],
    });
    catalog
}
#[test]
fn plugin_trigger_rule_typechecks_payload_allows_plugin_calls_and_executes() {
    use planrs_richtext::expression::{Expression, Piece, ValueAt, ValueNode, write as write_expr};

    const PAGE: &str = "0190a000-0000-7000-8000-00000000aaaa";
    const STATUS_PROP: &str = "0190a000-0000-7000-8000-00000000bbbb";

    let catalog = healthcheck_catalog();
    let healthcheck = plugin_name(HEALTHCHECK_ID);
    let notes = plugin_name(NOTES_ID);
    let status_node = ValueNode {
        doc: PAGE.to_owned(),
        at: ValueAt::Property {
            property: STATUS_PROP.to_owned(),
        },
        of: None,
    };
    let xml = |rhai: &str| write_expr(&dsl::document::import(rhai, None).unwrap());

    let def = json!({
        "name": "Alert on outage",
        "rules": [
            {
                "on": xml(&format!("{healthcheck}.health_changed")),
                "if": [xml("!trigger.healthy && trigger.status_code >= 500")],
                "then": [
                    {
                        "kind": "call",
                        "value": xml(&format!("{notes}.add(trigger.target)")),
                        "as": "note"
                    },
                    {
                        "kind": "set",
                        "target": {
                            "value": { "doc": PAGE, "property": STATUS_PROP }
                        },
                        "value": xml("`down:${note.id}:${trigger.target}:${trigger.checked_at}`")
                    }
                ]
            }
        ]
    });

    let mut auto = parse(&def).unwrap();
    resolve(&mut auto, PAGE, &|node| {
        if node == &status_node {
            Lookup::Found(Handle::Property {
                name: "Status".to_owned(),
                document: None,
                block: None,
                value_type: Some(ValueType::String),
                item_type: None,
                path: Vec::new(),
                typed: false,
                source: None,
            })
        } else {
            Lookup::Gone
        }
    });

    let analysis = analyze_with(&auto, &catalog).unwrap();
    assert!(analysis.needs_server);
    assert!(!analysis.runs_offline);
    assert_eq!(
        analysis.plugin_triggers,
        [(HEALTHCHECK_ID.to_owned(), "health_changed".to_owned())].into()
    );
    assert_eq!(
        analysis.plugins,
        [(NOTES_ID.to_owned(), "add".to_owned())].into()
    );
    let mut bad_field = auto.clone();
    bad_field.rules[0].conditions = vec![ConditionExpr::plain(
        dsl::document::import("trigger.nonexistent == true", None).unwrap(),
    )];
    let errs = analyze_with(&bad_field, &catalog).unwrap_err();
    assert!(
        errs.iter().any(|p| p.message.contains("nonexistent")),
        "{errs:?}"
    );
    let header_doc = Expression::Code(vec![
        Piece::Plugin(HEALTHCHECK_ID.to_owned()),
        Piece::Text(".".to_owned()),
    ]);
    let header_comp = dsl::document::complete_header_document(
        &header_doc,
        3,
        &dsl::Env::new(),
        &catalog,
        &BTreeMap::new(),
    );
    assert!(
        header_comp
            .completions
            .iter()
            .any(|c| c.label == "health_changed"),
        "{header_comp:?}"
    );
    let parsed_header = dsl::header::check_header(
        auto.rules[0].on.as_ref().unwrap(),
        dsl::header::HeaderContext {
            env: &dsl::Env::new(),
            page: PAGE,
            now: NOON,
            plugins: Some(&catalog),
            lenient_plugins: false,
        },
    )
    .header
    .unwrap();
    let scope_rule = parsed_header.rule_in(&catalog);
    let body_doc = Expression::Code(vec![Piece::Text("trigger.".to_owned())]);
    let body_comp = dsl::document::complete_rule_document(
        &body_doc,
        None,
        "trigger.".len() + 1,
        &dsl::Env::new(),
        None,
        &catalog,
        &scope_rule,
    );
    let target_offer = body_comp
        .completions
        .iter()
        .find(|c| c.label == "target")
        .expect("missing trigger.target completion");
    assert_eq!(target_offer.info, "Monitored endpoint URL.");
    let mut renamed_catalog = catalog;
    renamed_catalog
        .plugins
        .iter_mut()
        .find(|p| p.id == HEALTHCHECK_ID)
        .unwrap()
        .name = "Prod Uptime".to_owned();
    let renamed_labels = dsl::document::catalog_labels(&renamed_catalog);
    let rendered_listing = listing_with(&auto, &renamed_labels);
    assert!(
        rendered_listing.contains("on Prod Uptime.health_changed {"),
        "{rendered_listing}"
    );
    assert!(analyze_with(&auto, &renamed_catalog).is_ok());
    let fired = Fired::Plugin {
        installation_id: HEALTHCHECK_ID.to_owned(),
        trigger: "health_changed".to_owned(),
        inputs_json: "{}".to_owned(),
        payload: json!({
            "target": "https://api.example.com/health",
            "healthy": false,
            "status_code": 503,
            "checked_at": NOON
        }),
    };
    let stored = BTreeMap::new();
    let mut answers = PluginAnswers::new();
    let round1 = run_answered(
        &auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &fired,
        NOON,
        Answers {
            catalog: &renamed_catalog,
            answers: &answers,
        },
    )
    .unwrap();
    let expected_call = call(
        NOTES_ID,
        "add",
        vec![json!("https://api.example.com/health")],
    );
    assert_eq!(
        round1,
        Round::Needs {
            call: expected_call.clone(),
            part: Part::Action(0),
        }
    );
    answers.insert(expected_call.clone(), Ok(json!({ "id": 42 })));
    let round2 = run_answered(
        &auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &fired,
        NOON,
        Answers {
            catalog: &renamed_catalog,
            answers: &answers,
        },
    )
    .unwrap();
    let Round::Done {
        outcome: Outcome::Rules { writes, .. },
        made,
    } = round2
    else {
        panic!("expected rules outcome, got {round2:?}");
    };
    assert_eq!(made, vec![expected_call]);
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].property, "Status");
    assert_eq!(
        writes[0].value,
        Some(json!({
            "type": "string",
            "value": "down:42:https://api.example.com/health:2026-12-03T12:00:00Z"
        }))
    );
    let healthy_fired = Fired::Plugin {
        installation_id: HEALTHCHECK_ID.to_owned(),
        trigger: "health_changed".to_owned(),
        inputs_json: "{}".to_owned(),
        payload: json!({
            "target": "https://api.example.com/health",
            "healthy": true,
            "status_code": 200,
            "checked_at": NOON
        }),
    };
    let skipped = run_answered(
        &auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &healthy_fired,
        NOON,
        Answers {
            catalog: &renamed_catalog,
            answers: &PluginAnswers::new(),
        },
    )
    .unwrap();
    assert!(matches!(
        skipped,
        Round::Done {
            outcome: Outcome::Rules { rules, writes, .. },
            ..
        } if writes.is_empty() && rules[0].skipped == Some(0)
    ));
}
#[test]
fn parameterized_plugin_trigger_validates_inputs_projects_subscriptions_and_routes_per_target() {
    use planrs_richtext::expression::{Expression, Piece, ValueAt, ValueNode, write as write_expr};

    const PAGE: &str = "0190a000-0000-7000-8000-00000000aaaa";
    const OTHER_PAGE: &str = "0190a000-0000-7000-8000-00000000ffff";
    const URL_PROP: &str = "0190a000-0000-7000-8000-000000001111";
    const STATUS_PROP: &str = "0190a000-0000-7000-8000-000000002222";
    const BACKUP_STATUS_PROP: &str = "0190a000-0000-7000-8000-000000003333";

    let healthcheck = plugin_name(HEALTHCHECK_ID);
    let weather = plugin_name(WEATHER_ID);
    let mut catalog = healthcheck_catalog();
    let hc = catalog
        .plugins
        .iter_mut()
        .find(|p| p.id == HEALTHCHECK_ID)
        .unwrap();
    for trig in &mut hc.triggers {
        trig.params = vec![plugins::PluginParam {
            name: "target".to_owned(),
            ty: dsl::Type::Url,
            about: "HTTP or HTTPS URL to monitor.".to_owned(),
        }];
    }

    let url_node = ValueNode {
        doc: PAGE.to_owned(),
        at: ValueAt::Property {
            property: URL_PROP.to_owned(),
        },
        of: None,
    };
    let status_node = ValueNode {
        doc: PAGE.to_owned(),
        at: ValueAt::Property {
            property: STATUS_PROP.to_owned(),
        },
        of: None,
    };
    let backup_node = ValueNode {
        doc: PAGE.to_owned(),
        at: ValueAt::Property {
            property: BACKUP_STATUS_PROP.to_owned(),
        },
        of: None,
    };
    let xml = |rhai: &str| write_expr(&dsl::document::import(rhai, None).unwrap());
    let prop_header = write_expr(&Expression::Code(vec![
        Piece::Plugin(HEALTHCHECK_ID.to_owned()),
        Piece::Text(".health_changed(".to_owned()),
        Piece::Value(url_node.clone()),
        Piece::Text(")".to_owned()),
    ]));

    let def = json!({
        "name": "Monitor primary and backup",
        "rules": [
            {
                "on": prop_header,
                "if": [xml("!trigger.healthy")],
                "then": [
                    {
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "property": STATUS_PROP } },
                        "value": xml("`primary-down:${trigger.status_code}`")
                    }
                ]
            },
            {
                "on": xml(&format!("{healthcheck}.health_changed(\"https://backup.example.com/health\")")),
                "if": [xml("!trigger.healthy")],
                "then": [
                    {
                        "kind": "set",
                        "target": { "value": { "doc": PAGE, "property": BACKUP_STATUS_PROP } },
                        "value": xml("`backup-down:${trigger.status_code}`")
                    }
                ]
            }
        ]
    });

    let lookup = |node: &ValueNode| -> Lookup {
        if node == &url_node {
            Lookup::Found(Handle::Property {
                name: "Service URL".to_owned(),
                document: None,
                block: None,
                value_type: Some(ValueType::Url),
                item_type: None,
                path: Vec::new(),
                typed: false,
                source: None,
            })
        } else if node == &status_node {
            Lookup::Found(Handle::Property {
                name: "Status".to_owned(),
                document: None,
                block: None,
                value_type: Some(ValueType::String),
                item_type: None,
                path: Vec::new(),
                typed: false,
                source: None,
            })
        } else if node == &backup_node {
            Lookup::Found(Handle::Property {
                name: "Backup Status".to_owned(),
                document: None,
                block: None,
                value_type: Some(ValueType::String),
                item_type: None,
                path: Vec::new(),
                typed: false,
                source: None,
            })
        } else {
            Lookup::Gone
        }
    };

    let mut auto = parse(&def).unwrap();
    resolve(&mut auto, PAGE, &lookup);
    let analysis = analyze_with(&auto, &catalog).unwrap();
    assert!(analysis.needs_server);
    assert_eq!(
        analysis.plugin_triggers,
        [(HEALTHCHECK_ID.to_owned(), "health_changed".to_owned())].into()
    );
    let mut missing_arg = auto.clone();
    missing_arg.rules[0].on =
        Some(dsl::document::import(&format!("{healthcheck}.health_changed"), None).unwrap());
    let errs = analyze_with(&missing_arg, &catalog).unwrap_err();
    assert!(
        errs.iter()
            .any(|p| p.message.contains("expects 1 argument")),
        "{errs:?}"
    );

    let mut wrong_type = auto.clone();
    wrong_type.rules[0].on =
        Some(dsl::document::import(&format!("{healthcheck}.health_changed(42)"), None).unwrap());
    let errs = analyze_with(&wrong_type, &catalog).unwrap_err();
    assert!(!errs.is_empty());

    let mut non_url_literal = auto.clone();
    non_url_literal.rules[0].on = Some(
        dsl::document::import(
            &format!("{healthcheck}.health_changed(\"not-a-url\")"),
            None,
        )
        .unwrap(),
    );
    let errs = analyze_with(&non_url_literal, &catalog).unwrap_err();
    assert!(
        !errs.is_empty(),
        "non-URL string literal must not fit Type::Url"
    );

    let mut plugin_in_arg = auto.clone();
    plugin_in_arg.rules[0].on = Some(
        dsl::document::import(
            &format!("{healthcheck}.health_changed({weather}.current(\"Paris\"))"),
            None,
        )
        .unwrap(),
    );
    let errs = analyze_with(&plugin_in_arg, &catalog).unwrap_err();
    assert!(
        errs.iter()
            .any(|p| p.message.contains("cannot call a plugin")),
        "{errs:?}"
    );

    let other_page_header = Expression::Code(vec![
        Piece::Plugin(HEALTHCHECK_ID.to_owned()),
        Piece::Text(".health_changed(".to_owned()),
        Piece::Value(ValueNode {
            doc: OTHER_PAGE.to_owned(),
            at: ValueAt::Property {
                property: URL_PROP.to_owned(),
            },
            of: None,
        }),
        Piece::Text(")".to_owned()),
    ]);
    let mut other_page = auto.clone();
    other_page.rules[0].on = Some(other_page_header);
    let errs = analyze_with(&other_page, &catalog).unwrap_err();
    assert!(
        errs.iter().any(|p| p.message.contains("another page")),
        "{errs:?}"
    );
    let stored = BTreeMap::from([(
        Location::property(None, "Service URL".to_owned()),
        json!({ "type": "string", "value": "https://api.example.com/health" }),
    )]);
    let subs = plugin_trigger_subscriptions(&auto, &stored, &Members::new(), &catalog);
    assert_eq!(subs.len(), 2);
    assert!(subs.iter().any(|s| {
        s.installation_id == HEALTHCHECK_ID
            && s.trigger == "health_changed"
            && s.inputs_json == r#"{"target":"https://api.example.com/health"}"#
    }));
    assert!(subs.iter().any(|s| {
        s.installation_id == HEALTHCHECK_ID
            && s.trigger == "health_changed"
            && s.inputs_json == r#"{"target":"https://backup.example.com/health"}"#
    }));
    let fired_primary = Fired::Plugin {
        installation_id: HEALTHCHECK_ID.to_owned(),
        trigger: "health_changed".to_owned(),
        inputs_json: r#"{"target":"https://api.example.com/health"}"#.to_owned(),
        payload: json!({
            "target": "https://api.example.com/health",
            "healthy": false,
            "status_code": 502,
            "checked_at": NOON
        }),
    };
    let round = run_answered(
        &auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &fired_primary,
        NOON,
        Answers {
            catalog: &catalog,
            answers: &PluginAnswers::new(),
        },
    )
    .unwrap();
    let Round::Done {
        outcome: Outcome::Rules { rules, writes, .. },
        ..
    } = round
    else {
        panic!("expected rules outcome, got {round:?}");
    };
    assert_eq!(rules.len(), 1);
    assert_eq!(rules[0].rule, 0);
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].property, "Status");
    assert_eq!(
        writes[0].value,
        Some(json!({ "type": "string", "value": "primary-down:502" }))
    );
    let fired_other = Fired::Plugin {
        installation_id: HEALTHCHECK_ID.to_owned(),
        trigger: "health_changed".to_owned(),
        inputs_json: r#"{"target":"https://unrelated.example.com/health"}"#.to_owned(),
        payload: json!({
            "target": "https://unrelated.example.com/health",
            "healthy": false,
            "status_code": 500,
            "checked_at": NOON
        }),
    };
    let round_other = run_answered(
        &auto,
        &stored,
        &BTreeMap::new(),
        &Members::new(),
        &Members::new(),
        &fired_other,
        NOON,
        Answers {
            catalog: &catalog,
            answers: &PluginAnswers::new(),
        },
    )
    .unwrap();
    assert!(matches!(
        round_other,
        Round::Done {
            outcome: Outcome::Rules { rules, writes, .. },
            ..
        } if rules.is_empty() && writes.is_empty()
    ));
}

#[test]
fn device_trigger_rule_coexists_with_scheduled_plugin_rule() {
    const PAGE: &str = "0190a000-0000-7000-8000-00000000d0b1";
    const STATUS: &str = "0190a000-0000-7000-8000-00000000a0b1";
    const HOME: &str = "0190a000-0000-7000-8000-00000000a0b2";
    const REPORT: &str = "0190a000-0000-7000-8000-00000000a0b3";
    const NOTE: &str = "0190a000-0000-7000-8000-00000000a0b4";
    let lookup = |value: &planrs_richtext::expression::ValueNode| match &value.at {
        planrs_richtext::expression::ValueAt::Property { property } => match property.as_str() {
            STATUS => Lookup::Found(Handle::Property {
                name: "Status".to_owned(),
                document: None,
                block: None,
                value_type: Some(ValueType::String),
                item_type: None,
                path: Vec::new(),
                typed: false,
                source: None,
            }),
            HOME => Lookup::Found(Handle::Property {
                name: "Home".to_owned(),
                document: None,
                block: None,
                value_type: Some(ValueType::Coordinates),
                item_type: None,
                path: Vec::new(),
                typed: false,
                source: None,
            }),
            REPORT => Lookup::Found(Handle::Property {
                name: "Report".to_owned(),
                document: None,
                block: None,
                value_type: Some(ValueType::String),
                item_type: None,
                path: Vec::new(),
                typed: false,
                source: None,
            }),
            NOTE => Lookup::Found(Handle::Property {
                name: "Note".to_owned(),
                document: None,
                block: None,
                value_type: Some(ValueType::String),
                item_type: None,
                path: Vec::new(),
                typed: false,
                source: None,
            }),
            _ => Lookup::Gone,
        },
        _ => Lookup::Gone,
    };
    let weather = plugin_name(WEATHER_ID);
    let def = json!({
        "name": "Mixed triggers",
        "rules": [
            {
                "on": format!(r#"<expression v="1"><value doc="{PAGE}" property="{STATUS}"/>.changed</expression>"#),
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": NOTE } },
                    "value": r#"<expression v="1">"changed"</expression>"#
                }]
            },
            {
                "on": r#"<expression v="1">every(time.hour)</expression>"#,
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": REPORT } },
                    "value": format!(r#"<expression v="1"><plugin id="{WEATHER_ID}"/>.current(<value doc="{PAGE}" property="{HOME}"/>).summary</expression>"#)
                }]
            }
        ]
    });
    let auto = parse_with(&def, PAGE, &lookup).unwrap();
    let catalog = fixture();
    let analysis = analyze_with(&auto, &catalog).unwrap();
    assert!(analysis.needs_server);
    assert!(!analysis.runs_offline);
    assert_eq!(
        analysis.plugins,
        [(WEATHER_ID.to_owned(), "current".to_owned())].into()
    );

    let mut bad = auto;
    bad.rules[0].then.push(RuleAction::Set {
        target: Target::Value(planrs_richtext::expression::ValueNode {
            doc: PAGE.to_owned(),
            at: planrs_richtext::expression::ValueAt::Property {
                property: NOTE.to_owned(),
            },
            of: None,
        }),
        value: dsl::document::import(&format!("{weather}.current(\"Paris\").summary"), None)
            .unwrap(),
        trace: None,
    });
    let errs = analyze_with(&bad, &catalog).unwrap_err();
    assert!(
        errs.iter().any(|p| p.rule == Some(0)
            && p.message
                .contains("a plugin can only be used on a schedule or plugin trigger")),
        "{errs:?}"
    );

    let via_fn = json!({
        "name": "Device trigger invoking plugin fn",
        "functions": [{
            "name": "fetch_weather",
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE, "property": REPORT } },
                "value": format!(r#"<expression v="1"><plugin id="{WEATHER_ID}"/>.current(<value doc="{PAGE}" property="{HOME}"/>).summary</expression>"#)
            }]
        }],
        "rules": [{
            "on": format!(r#"<expression v="1"><value doc="{PAGE}" property="{STATUS}"/>.changed</expression>"#),
            "then": [{ "kind": "invoke", "function": "fetch_weather" }]
        }]
    });
    let fn_auto = parse_with(&via_fn, PAGE, &lookup).unwrap();
    let fn_errs = analyze_with(&fn_auto, &catalog).unwrap_err();
    assert!(
        fn_errs.iter().any(|p| p.rule == Some(0)
            && p.message
                .contains("a plugin can only be used on a schedule or plugin trigger")),
        "{fn_errs:?}"
    );

    let formula_no_reads = json!({
        "name": "Formula without page reads calling plugin",
        "rules": [{
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE, "property": REPORT } },
                "value": format!(r#"<expression v="1"><plugin id="{WEATHER_ID}"/>.current(#{{ lat: 48.85, lng: 2.35 }}).summary</expression>"#)
            }]
        }]
    });
    let formula_auto = parse_with(&formula_no_reads, PAGE, &lookup).unwrap();
    assert!(formula_auto.rules[0].triggers.is_empty());
    let formula_errs = analyze_with(&formula_auto, &catalog).unwrap_err();
    let formula_locality: Vec<_> = formula_errs
        .iter()
        .filter(|p| {
            p.rule == Some(0)
                && p.message
                    .contains("a plugin can only be used on a schedule or plugin trigger")
        })
        .collect();
    assert_eq!(formula_locality.len(), 1, "{formula_errs:?}");

    let multi_trigger = json!({
        "name": "Multi device triggers calling plugin",
        "rules": [{
            "on": format!(r#"<expression v="1"><value doc="{PAGE}" property="{STATUS}"/>.changed, <value doc="{PAGE}" property="{NOTE}"/>.changed</expression>"#),
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE, "property": REPORT } },
                "value": format!(r#"<expression v="1"><plugin id="{WEATHER_ID}"/>.current(<value doc="{PAGE}" property="{HOME}"/>).summary</expression>"#)
            }]
        }]
    });
    let multi_auto = parse_with(&multi_trigger, PAGE, &lookup).unwrap();
    assert_eq!(multi_auto.rules[0].triggers.len(), 2);
    let multi_errs = analyze_with(&multi_auto, &catalog).unwrap_err();
    let multi_locality: Vec<_> = multi_errs
        .iter()
        .filter(|p| {
            p.rule == Some(0)
                && p.message
                    .contains("a plugin can only be used on a schedule or plugin trigger")
        })
        .collect();
    assert_eq!(multi_locality.len(), 1, "{multi_errs:?}");
}
