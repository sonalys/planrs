use std::collections::BTreeMap;

use planrs_richtext::expression::NotUnderstood;
use serde_json::{Value, json};

use crate::*;

const DOC: &str = "0190a000-0000-7000-8000-00000000d0c1";
const STATUS: &str = "0190a000-0000-7000-8000-00000000a001";
const COMPLETED: &str = "0190a000-0000-7000-8000-00000000a002";
const TASKS: &str = "0190a000-0000-7000-8000-0000000b10c1";

fn property(id: &str) -> String {
    format!("<value doc=\"{DOC}\" property=\"{id}\"/>")
}

fn block(id: &str) -> String {
    format!("<value block=\"{id}\" doc=\"{DOC}\"/>")
}

fn document(inner: &str) -> String {
    format!("<expression v=\"1\">{inner}</expression>")
}
fn close_when_done() -> Value {
    json!({
        "name": "Close when done",
        "rules": [{
            "on": document(&format!("{}.changed", block(TASKS))),
            "if": [document(&format!(
                "{} != &quot;Done&quot; &amp;&amp; {}.all(|t| t.checked)",
                property(STATUS),
                block(TASKS)
            ))],
            "then": [
                {
                    "kind": "set",
                    "target": { "value": { "doc": DOC, "property": STATUS } },
                    "value": document("<template>Done</template>")
                },
                {
                    "kind": "set",
                    "target": { "value": { "doc": DOC, "property": COMPLETED } },
                    "value": document("today")
                },
                {
                    "kind": "for_each",
                    "list": document(&block(TASKS)),
                    "item": "t",
                    "then": [{
                        "kind": "set",
                        "target": { "item": { "field": "checked" } },
                        "value": document("true")
                    }]
                }
            ]
        }]
    })
}

fn labels() -> BTreeMap<String, String> {
    let name = |inner: &str| {
        let Ok(planrs_richtext::expression::Expression::Code(pieces)) =
            planrs_richtext::expression::read(&document(inner))
        else {
            unreachable!()
        };
        let [planrs_richtext::expression::Piece::Value(value)] = pieces.as_slice() else {
            unreachable!()
        };
        dsl::document::value_name(value)
    };
    BTreeMap::from([
        (name(&property(STATUS)), "Status".to_owned()),
        (name(&property(COMPLETED)), "Completed".to_owned()),
        (name(&block(TASKS)), "Tasks".to_owned()),
    ])
}
#[test]
fn rules_are_read_as_documents_and_listed_as_written() {
    let automation = parse(&close_when_done()).unwrap();
    assert_eq!(automation.rules.len(), 1);
    let rule = &automation.rules[0];
    assert!(rule.on.is_some());
    assert_eq!(rule.conditions.len(), 1);
    assert!(matches!(
        &rule.then[0],
        RuleAction::Set { target: Target::Value(value), .. } if value.doc == DOC
    ));
    assert!(matches!(
        &rule.then[2],
        RuleAction::ForEach { then, .. }
            if matches!(&then[0], RuleAction::Set { target: Target::Item(_), .. })
    ));
    assert!(automation.context.is_empty() && automation.when.len() == 1);
    assert_eq!(unread(&close_when_done()), None);
    assert_eq!(
        listing_with(&automation, &labels()),
        "// Close when done\n\
         on #Tasks.changed {\n  \
         if #Status != \"Done\" && #Tasks.all(|t| t.checked) {\n    \
         #Status = `Done`;\n    \
         #Completed = today;\n    \
         for t in #Tasks {\n      \
         t.checked = true;\n    \
         }\n  \
         }\n\
         }\n"
    );
}

const PROGRESS: &str = "0190a000-0000-7000-8000-00000000a004";
const TABLE: &str = "0190a000-0000-7000-8000-0000000b10c2";
const ROW: &str = "0190a000-0000-7000-8000-000000000a01";
const COLUMN: &str = "0190a000-0000-7000-8000-00000000c011";
const META: &str = "0190a000-0000-7000-8000-00000000a005";
fn lookup(value: &planrs_richtext::expression::ValueNode) -> Lookup {
    use planrs_richtext::expression::ValueAt;
    let named = |name: &str, stored: Value| Lookup::Found(property_handle(name, None, &stored));
    match &value.at {
        ValueAt::Property { property } if property == STATUS => {
            named("Status", json!({ "type": "string", "value": "Open" }))
        }
        ValueAt::Property { property } if property == COMPLETED => {
            named("Completed", json!({ "type": "date", "value": null }))
        }
        ValueAt::Property { property } if property == PROGRESS => named("Progress", json!(3)),
        ValueAt::Property { property } if property == META => named(
            "Meta",
            json!({ "type": "dict", "value": { "owner": "Ada" } }),
        ),
        ValueAt::Block { block } if block == TASKS => Lookup::Found(checklist_handle(TASKS)),
        ValueAt::Block { block } if block == TABLE => Lookup::Found(table_handle(
            TABLE,
            &[TableColumn {
                id: COLUMN.to_owned(),
                name: "Points".to_owned(),
                value_type: ValueType::Integer,
                item_type: None,
            }],
        )),
        ValueAt::Row { block, row } if block == TABLE && row == ROW => {
            Lookup::Found(table_row_handle(
                ROW,
                &[TableColumn {
                    id: COLUMN.to_owned(),
                    name: "Points".to_owned(),
                    value_type: ValueType::Integer,
                    item_type: None,
                }],
            ))
        }
        ValueAt::Cell { block, row, column }
            if block == TABLE && row == ROW && column == COLUMN =>
        {
            Lookup::Found(table_cell_handle(
                ROW,
                &TableColumn {
                    id: COLUMN.to_owned(),
                    name: "Points".to_owned(),
                    value_type: ValueType::Integer,
                    item_type: None,
                },
            ))
        }
        _ => Lookup::Gone,
    }
}

fn name_of(inner: &str) -> String {
    let Ok(planrs_richtext::expression::Expression::Code(pieces)) =
        planrs_richtext::expression::read(&document(inner))
    else {
        unreachable!()
    };
    let [planrs_richtext::expression::Piece::Value(value)] = pieces.as_slice() else {
        unreachable!()
    };
    dsl::document::value_name(value)
}
#[test]
fn values_and_when_are_derived_from_the_nodes_each_once() {
    let automation = parse_with(&close_when_done(), DOC, &lookup).unwrap();
    let tasks = name_of(&block(TASKS));
    assert_eq!(
        automation.context.keys().cloned().collect::<Vec<_>>(),
        [
            name_of(&property(STATUS)),
            name_of(&property(COMPLETED)),
            tasks.clone()
        ]
        .into_iter()
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>()
    );
    assert_eq!(automation.context[&tasks], checklist_handle(TASKS));
    assert_eq!(automation.when, [Trigger::Changed { handle: tasks }]);
    assert_eq!(automation.rules[0].triggers, [0]);
}
#[test]
fn a_tables_values_resolve_natively_and_legacy_tables_field_is_tolerated() {
    let cell =
        format!("<value block=\"{TABLE}\" column=\"{COLUMN}\" doc=\"{DOC}\" row=\"{ROW}\"/>");
    let mut stored = close_when_done();
    stored["rules"][0]["if"] = json!([document(&format!("{cell} == 1"))]);
    let cell_name = name_of(&cell);
    let expected_handle = table_cell_handle(
        ROW,
        &TableColumn {
            id: COLUMN.to_owned(),
            name: "Points".to_owned(),
            value_type: ValueType::Integer,
            item_type: None,
        },
    );
    let native = parse_with(&stored, DOC, &lookup).unwrap();
    assert_eq!(native.context[&cell_name], expected_handle);
    stored["tables"] = json!({
        cell_name.clone(): property_handle("Stale", Some(ROW), &json!({ "type": "string" }))
    });
    let with_legacy = parse_with(&stored, DOC, &lookup).unwrap();
    assert_eq!(with_legacy.context[&cell_name], expected_handle);
}
#[test]
fn a_formula_watches_what_it_reads_and_a_key_is_watched_inside_its_value() {
    let formula = json!({
        "name": "Progress",
        "rules": [{
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": DOC, "property": PROGRESS } },
                "value": document(&format!(
                    "{}.count(|t| t.checked) + {}",
                    block(TASKS),
                    property(PROGRESS)
                ))
            }]
        }]
    });
    let automation = parse_with(&formula, DOC, &lookup).unwrap();
    let tasks = name_of(&block(TASKS));
    assert!(automation.when.contains(&Trigger::Changed {
        handle: format!("{tasks}.checked")
    }));
    assert!(automation.when.iter().all(|trigger| !matches!(
        trigger,
        Trigger::Changed { handle } if handle.contains("_prop_")
    )));
    let mut keyed = close_when_done();
    keyed["rules"][0]["on"] = json!(document(&format!("{}.owner.changed", property(META))));
    let automation = parse_with(&keyed, DOC, &lookup).unwrap();
    let status = name_of(&property(META));
    assert_eq!(
        automation.when,
        [Trigger::Changed {
            handle: format!("{status}.owner")
        }]
    );
    assert_eq!(
        automation.locations_at(&format!("{status}.owner")).unwrap()[0].path,
        ["owner"]
    );
}
fn rule(on: Option<&str>, then: &Value) -> Value {
    let mut rule = json!({ "then": then });
    if let Some(on) = on {
        rule["on"] = json!(document(on));
    }
    rule
}

fn set(id: &str, value: &str) -> Value {
    json!({
        "kind": "set",
        "target": { "value": { "doc": DOC, "property": id } },
        "value": document(value)
    })
}

fn rules(rules: &Value) -> Automation {
    parse_with(&json!({ "name": "Rules", "rules": rules }), DOC, &lookup).unwrap()
}
fn problems_of(automation: &Automation) -> Vec<(Option<usize>, Part, String)> {
    analyze(automation)
        .err()
        .unwrap_or_default()
        .into_iter()
        .map(|problem| (problem.rule, problem.part, problem.message))
        .collect()
}
#[test]
fn rules_are_refused_by_rule_and_part() {
    let tasks_changed = format!("{}.changed", block(TASKS));
    let analysis = analyze(&parse_with(&close_when_done(), DOC, &lookup).unwrap()).unwrap();
    assert!(analysis.runs_offline && !analysis.needs_server);
    assert_eq!(analysis.writes.len(), 3);
    assert!(
        problems_of(&rules(&json!([])))
            .iter()
            .any(|(rule, part, _)| rule.is_none() && *part == Part::Definition)
    );
    let mixed = rules(&json!([
        rule(
            Some(&tasks_changed),
            &json!([set(STATUS, "<template>a</template>")])
        ),
        rule(None, &json!([set(PROGRESS, "1")]))
    ]));
    assert!(
        problems_of(&mixed)
            .iter()
            .any(|(rule, _, message)| *rule == Some(1) && message.contains("no header"))
    );
    let two = rules(&json!([
        rule(None, &json!([set(PROGRESS, "1")])),
        rule(None, &json!([set(STATUS, "<template>a</template>")]))
    ]));
    assert!(
        problems_of(&two)
            .iter()
            .any(|(rule, _, message)| *rule == Some(1) && message.contains("one rule"))
    );
    let schedules = rules(&json!([
        rule(
            Some("every(time.hour)"),
            &json!([set(STATUS, "<template>a</template>")])
        ),
        rule(
            Some("schedule(&quot;0 9 * * *&quot;)"),
            &json!([set(PROGRESS, "1")])
        )
    ]));
    assert!(
        problems_of(&schedules)
            .iter()
            .any(|(rule, part, _)| *rule == Some(1) && *part == Part::Header)
    );
    let zoned = rules(&json!([rule(
        Some("every(time.hour, &quot;Europe/Paris&quot;)"),
        &json!([set(STATUS, "<template>a</template>")])
    )]));
    assert!(
        problems_of(&zoned)
            .iter()
            .any(|(_, part, message)| *part == Part::Header && message.contains("zone"))
    );
    let twice = rules(&json!([
        rule(
            Some(&tasks_changed),
            &json!([set(STATUS, "<template>a</template>")])
        ),
        rule(
            Some(&format!("{}.changed", property(PROGRESS))),
            &json!([set(STATUS, "<template>b</template>")])
        )
    ]));
    assert_eq!(
        problems_of(&twice),
        [(
            Some(1),
            Part::Action(0),
            format!(
                "writes {}, which rule 1 writes too: rules read one snapshot, so the later \
                 would replace the earlier; write it in one rule",
                name_of(&property(STATUS))
            )
        )]
    );
    let formula = rules(&json!([{
        "if": [document("true")],
        "then": [
            set(PROGRESS, &format!("{}.count()", block(TASKS))),
            set(STATUS, &format!("text({})", property(PROGRESS)))
        ]
    }]));
    let found = problems_of(&formula);
    assert!(
        found
            .iter()
            .any(|(_, part, message)| *part == Part::Condition(0)
                && message.contains("inside the value"))
    );
    assert!(
        found
            .iter()
            .any(|(_, part, message)| *part == Part::Action(1)
                && message.contains(&format!("write ({}.count())", name_of(&block(TASKS)))))
    );
}
#[test]
fn missing_values_loops_and_other_pages_are_refused() {
    let gone = "0190a000-0000-7000-8000-00000000dead";
    let missing = rules(&json!([rule(
        Some(&format!("{}.changed", block(TASKS))),
        &json!([set(gone, "1")])
    )]));
    assert!(
        problems_of(&missing)
            .iter()
            .any(|(rule, _, message)| *rule == Some(0) && message.contains("a missing value"))
    );
    let same_rule = rules(&json!([rule(
        Some(&format!("{}.changed", property(STATUS))),
        &json!([set(STATUS, "<template>a</template>")])
    )]));
    assert!(conflicts("a", &same_rule, &[]).is_empty());
    let cross_rule_cycle = rules(&json!([
        rule(
            Some(&format!("{}.changed", property(STATUS))),
            &json!([set(PROGRESS, "1")])
        ),
        rule(
            Some(&format!("{}.changed", property(PROGRESS))),
            &json!([set(STATUS, "<template>Done</template>")])
        )
    ]));
    let cross_conflicts = conflicts("a", &cross_rule_cycle, &[]);
    assert_eq!(cross_conflicts.len(), 2, "{cross_conflicts:?}");
    assert_eq!(
        (cross_conflicts[0].rule, cross_conflicts[0].part),
        (Some(0), Part::Header)
    );
    assert!(cross_conflicts[0].message.contains("rule 2 writes"));
    assert_eq!(
        (cross_conflicts[1].rule, cross_conflicts[1].part),
        (Some(1), Part::Header)
    );
    assert!(cross_conflicts[1].message.contains("rule 1 writes"));
    let other = "0190a000-0000-7000-8000-00000000d0c2";
    let elsewhere = rules(&json!([rule(
        Some(&format!(
            "<value doc=\"{other}\" property=\"{STATUS}\"/>.changed"
        )),
        &json!([set(PROGRESS, "1")])
    )]));
    assert!(
        problems_of(&elsewhere)
            .iter()
            .any(|(rule, part, _)| *rule == Some(0) && *part == Part::Header)
    );
    let old = rules(&json!([rule(
        Some(&format!(
            "<value doc=\"{DOC}\" of=\"old\" property=\"{STATUS}\"/>.changed"
        )),
        &json!([set(PROGRESS, "1")])
    )]));
    assert!(
        problems_of(&old)
            .iter()
            .any(|(rule, part, message)| *rule == Some(0)
                && *part == Part::Header
                && message.starts_with("A header names a value, never old(…)"))
    );
}
#[test]
fn untyped_values_take_paths_and_list_functions_keep_items_either_way() {
    use dsl::header::{Event, HeaderContext, read_header};
    use dsl::scope::{Part as Of, origin_of};
    let tasks = name_of(&block(TASKS));
    for ty in [dsl::Type::Any, dsl::Type::list(None)] {
        let env = dsl::Env::from([(tasks.clone(), ty)]);
        let context = HeaderContext {
            env: &env,
            page: DOC,
            now: 0,
            plugins: None,
            lenient_plugins: false,
        };
        let read = read_header(
            &format!("{tasks}.checked.changed, {tasks}.a.b.changed"),
            context,
        );
        assert_eq!(
            read.header.map(|header| header.events),
            Some(vec![
                Event::Changed {
                    value: tasks.clone(),
                    field: Some("checked".to_owned()),
                    keys: Vec::new()
                },
                Event::Changed {
                    value: tasks.clone(),
                    field: None,
                    keys: vec!["a".to_owned(), "b".to_owned()]
                }
            ]),
            "{:?}",
            read.diagnostics
        );
    }
    let origin = origin_of(&format!("filter(edited({tasks}), |t| t.checked)")).unwrap();
    assert_eq!((origin.value, origin.part), (tasks, Of::Edited));
}
#[test]
fn a_copy_names_the_copy_and_its_rows() {
    const COPY: &str = "0190a000-0000-7000-8000-00000000c0b1";
    const ROW_COPY: &str = "0190a000-0000-7000-8000-000000000b01";
    const OTHER: &str = "0190a000-0000-7000-8000-00000000d0c2";
    let cell =
        format!("<value block=\"{TABLE}\" column=\"{COLUMN}\" doc=\"{DOC}\" row=\"{ROW}\"/>");
    let mut stored = close_when_done();
    stored["rules"][0]["if"] = json!([document(&format!(
        "{cell} == 1 &amp;&amp; <value doc=\"{OTHER}\" property=\"{STATUS}\"/> != 2"
    ))]);
    let ids = BTreeMap::from([
        (DOC.to_owned(), COPY.to_owned()),
        (ROW.to_owned(), ROW_COPY.to_owned()),
    ]);
    let copied = rewrite_ids(&stored, &ids);
    let automation = parse(&copied).unwrap();
    let values = rule_values(&automation);
    let pages: std::collections::BTreeSet<String> =
        values.iter().map(|value| value.doc.clone()).collect();
    assert_eq!(pages, [COPY.to_owned(), OTHER.to_owned()].into());
    assert!(values.iter().any(|value| {
        value.doc == COPY
            && matches!(
                &value.at,
                planrs_richtext::expression::ValueAt::Cell { block, row, column }
                    if block == TABLE && row == ROW_COPY && column == COLUMN
            )
    }));
    assert_eq!(
        copied["rules"][0]["then"][0]["target"]["value"]["doc"],
        json!(COPY)
    );
    let legacy =
        json!({ "name": "x", "when": [], "context": { "a": { "kind": "property", "name": DOC } } });
    assert_eq!(rewrite_ids(&legacy, &ids), legacy);
}
#[test]
fn t1_review_cases() {
    use dsl::document::{check_rule_document, import};
    use dsl::header::{Event, HeaderContext, When, read_header};
    use dsl::scope::{FORMULA, Rule as Scope};
    let tasks = name_of(&block(TASKS));
    let status = name_of(&property(STATUS));
    let env = dsl::Env::from([
        (tasks.clone(), checklist_handle(TASKS).ty()),
        (status.clone(), dsl::Type::String),
    ]);
    let context = HeaderContext {
        env: &env,
        page: DOC,
        now: 0,
        plugins: None,
        lenient_plugins: false,
    };
    let read = |header: &str| read_header(header, context);
    assert_eq!(
        read("at(\"2027-01-01T09:00\")")
            .header
            .map(|header| header.events),
        Some(vec![Event::Schedule(dsl::header::Timing {
            when: When::At("2027-01-01T09:00".to_owned()),
            zone: None,
        })])
    );
    for refused in [
        "schedule(\"0 9 * * *\", zone)",
        "schedule(\"0 9 * * *\", \"\")",
        "schedule(\"0 9 * * *\", \"UTC\", \"x\")",
        "every(600000 * time.minute)",
    ] {
        assert!(read(refused).header.is_none(), "{refused}");
    }
    let catalog = plugins::PluginCatalog::default();
    let refused = |rhai: &str, rule: &Scope| {
        let document = import(rhai, None).unwrap();
        check_rule_document(&document, None, &env, None, &catalog, rule)
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.severity == dsl::Severity::Error)
    };
    let scheduled = Scope {
        schedule: true,
        ..Scope::default()
    };
    for call in ["added", "removed", "edited", "old"] {
        let rhai = format!("{call}({tasks})");
        for rule in [&scheduled, &Scope::default(), &FORMULA] {
            assert!(refused(&rhai, rule), "{rhai} in {rule:?}");
        }
    }
    let scoped = Scope {
        scope: Some(tasks.clone()),
        ..Scope::default()
    };
    let document = import(
        &format!("added({tasks}).any(|t| {status} != \"\" && [1].any(|t| old(t.checked)))"),
        None,
    )
    .unwrap();
    let found = check_rule_document(&document, None, &env, None, &catalog, &scoped);
    assert!(
        found
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message.contains("call the item something else")),
        "{found:?}"
    );
}
#[test]
fn a_rules_problems_name_values_by_their_labels() {
    use dsl::document::{check_rule_document_with, import};
    use dsl::header::{HeaderContext, check_header_with};
    let status = name_of(&property(STATUS));
    let labels = BTreeMap::from([(status.clone(), "Status".to_owned())]);
    let env = dsl::Env::from([(status.clone(), dsl::Type::String)]);
    let catalog = plugins::PluginCatalog::default();
    let document = import(&format!("old({status}) != {status}"), None).unwrap();
    let found = check_rule_document_with(
        &document,
        (None, &env, None),
        &catalog,
        &dsl::scope::Rule::default(),
        &labels,
    );
    assert!(!found.diagnostics.is_empty());
    assert!(
        found
            .diagnostics
            .iter()
            .all(|diagnostic| !diagnostic.message.contains("v_"))
    );
    assert!(
        found
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message.contains("Status"))
    );
    let header = import(&format!("{status}.added"), None).unwrap();
    let context = HeaderContext {
        env: &env,
        page: DOC,
        now: 0,
        plugins: None,
        lenient_plugins: false,
    };
    let read = check_header_with(&header, context, &labels);
    assert!(read.header.is_none());
    assert!(
        read.diagnostics
            .iter()
            .all(|diagnostic| !diagnostic.message.contains("v_"))
    );
}
#[test]
fn a_rule_not_understood_is_newer_or_damaged_and_never_read() {
    let with = |path: &str, value: Value| {
        let mut stored = close_when_done();
        *stored.pointer_mut(path).unwrap() = value;
        stored
    };
    let newer = with("/rules/0/if/0", json!("<expression v=\"2\">x</expression>"));
    let unread_newer = unread(&newer).unwrap();
    assert_eq!(unread_newer.why, NotUnderstood::Newer);
    assert_eq!(
        unread_newer.message,
        "rule 1's condition 1 is written by a newer version of the app"
    );
    assert!(parse(&newer).is_err());
    let damaged = with("/rules/0/then/1/value", json!("today"));
    assert_eq!(unread(&damaged).unwrap().why, NotUnderstood::Damaged);
    let target = with("/rules/0/then/0/target", json!({ "value": { "doc": DOC } }));
    assert_eq!(
        unread(&target).unwrap().message,
        "rule 1's action 1's target is damaged"
    );
    let mut field = close_when_done();
    field["rules"][0]["unless"] = json!([]);
    assert_eq!(unread(&field).unwrap().why, NotUnderstood::Newer);
    let kind = with("/rules/0/then/1/kind", json!("toggle"));
    assert_eq!(unread(&kind).unwrap().why, NotUnderstood::Newer);
    assert_eq!(unread(&json!({ "name": "x", "when": [] })), None);
}
#[test]
fn filter_list_flow_containers_validate_and_enforce_nesting_depth() {
    let mut stored = close_when_done();
    stored["flow"] = json!({
        "v": 1,
        "mode": "rules",
        "nodes": [
            { "id": "f1", "kind": "filter_list", "pos": { "x": 100.0, "y": 100.0 }, "data": {} },
            { "id": "fs1", "kind": "loop_start", "pos": { "x": 40.0, "y": 80.0 }, "parentLoopId": "f1", "data": {} },
            { "id": "fe1", "kind": "loop_end", "pos": { "x": 420.0, "y": 80.0 }, "parentLoopId": "f1", "data": {} },
            { "id": "m2", "kind": "map_list", "pos": { "x": 200.0, "y": 80.0 }, "parentLoopId": "f1", "data": {} },
            { "id": "ms2", "kind": "loop_start", "pos": { "x": 40.0, "y": 80.0 }, "parentLoopId": "m2", "data": {} },
            { "id": "me2", "kind": "loop_end", "pos": { "x": 420.0, "y": 80.0 }, "parentLoopId": "m2", "data": {} }
        ],
        "edges": []
    });
    let parsed = parse(&stored).expect("valid nested filter_list + map_list flow");
    assert_eq!(parsed.flow.as_ref().unwrap().nodes.len(), 6);
    let mut deep_nodes = Vec::new();
    for depth in 0..=MAX_FLOW_NESTING_DEPTH {
        let kind = if depth % 2 == 0 {
            "filter_list"
        } else {
            "map_list"
        };
        let mut node = json!({
            "id": format!("c{depth}"),
            "kind": kind,
            "pos": { "x": 100.0, "y": 100.0 },
            "data": {}
        });
        if depth > 0 {
            node["parentLoopId"] = json!(format!("c{}", depth - 1));
        }
        deep_nodes.push(node);
    }
    stored["flow"]["nodes"] = Value::Array(deep_nodes);
    let err = parse(&stored).unwrap_err();
    assert!(err.contains("exceeds maximum nesting depth"), "{err}");

    let mut cyclic = close_when_done();
    cyclic["flow"] = json!({
        "v": 1,
        "mode": "rules",
        "nodes": [
            { "id": "a", "kind": "trigger", "pos": { "x": 0.0, "y": 0.0 }, "data": {} },
            { "id": "b", "kind": "set", "pos": { "x": 100.0, "y": 0.0 }, "data": {} }
        ],
        "edges": [
            { "id": "e1", "kind": "exec", "fromNodeId": "a", "fromPortId": "out", "toNodeId": "b", "toPortId": "in" },
            { "id": "e2", "kind": "exec", "fromNodeId": "b", "fromPortId": "out", "toNodeId": "a", "toPortId": "in" }
        ]
    });
    let cycle_err = parse(&cyclic).unwrap_err();
    assert!(cycle_err.contains("cycle"), "{cycle_err}");

    let mut control_port = close_when_done();
    control_port["flow"] = json!({
        "v": 1,
        "mode": "rules",
        "nodes": [
            { "id": "a", "kind": "trigger", "pos": { "x": 0.0, "y": 0.0 }, "data": {} },
            { "id": "b", "kind": "set", "pos": { "x": 100.0, "y": 0.0 }, "data": {} }
        ],
        "edges": [
            { "id": "e1", "kind": "exec", "fromNodeId": "a", "fromPortId": "out\n", "toNodeId": "b", "toPortId": "in" }
        ]
    });
    assert!(parse(&control_port).is_err());
}

#[test]
fn for_each_with_take_and_skip_evaluates_against_full_list() {
    let run_list_expr = |list_expr: &str, items: &[(&str, &str, bool)]| -> Vec<String> {
        let def = json!({
            "name": "Slice loop",
            "rules": [{
                "on": document("every(time.hour)"),
                "then": [{
                    "kind": "for_each",
                    "list": document(&format!("{}{list_expr}", block(TASKS))),
                    "item": "t",
                    "then": [{
                        "kind": "set",
                        "target": { "item": { "field": "checked" } },
                        "value": document("true")
                    }]
                }]
            }]
        });
        let lookup = |value: &planrs_richtext::expression::ValueNode| match &value.at {
            planrs_richtext::expression::ValueAt::Block { block } if block == TASKS => {
                Lookup::Found(Handle::List {
                    block: TASKS.to_owned(),
                    in_page: true,
                    fields: BTreeMap::from([
                        (
                            "label".to_owned(),
                            Slot {
                                name: "label".to_owned(),
                                document: None,
                                block: None,
                                value_type: Some(ValueType::String),
                                item_type: None,
                                path: Vec::new(),
                                typed: false,
                            },
                        ),
                        (
                            "checked".to_owned(),
                            Slot {
                                name: "checked".to_owned(),
                                document: None,
                                block: None,
                                value_type: Some(ValueType::Boolean),
                                item_type: None,
                                path: Vec::new(),
                                typed: false,
                            },
                        ),
                    ]),
                    source: None,
                })
            }
            _ => Lookup::Gone,
        };
        let auto = parse_with(&def, DOC, &lookup).unwrap();
        assert!(analyze(&auto).is_ok());
        let mut stored = BTreeMap::new();
        let mut members_list = Vec::new();
        for &(id, label, checked) in items {
            let label_slot = Slot {
                name: "label".to_owned(),
                document: None,
                block: Some(id.to_owned()),
                value_type: Some(ValueType::String),
                item_type: None,
                path: Vec::new(),
                typed: false,
            };
            let checked_slot = Slot {
                name: "checked".to_owned(),
                document: None,
                block: Some(id.to_owned()),
                value_type: Some(ValueType::Boolean),
                item_type: None,
                path: Vec::new(),
                typed: false,
            };
            stored.insert(label_slot.location(), json!(label));
            stored.insert(checked_slot.location(), json!(checked));
            members_list.push(BTreeMap::from([
                ("label".to_owned(), label_slot),
                ("checked".to_owned(), checked_slot),
            ]));
        }
        let list_name = labels()
            .into_iter()
            .find(|(_, label)| label == "Tasks")
            .unwrap()
            .0;
        let members = BTreeMap::from([(list_name, members_list)]);
        let Outcome::Rules { writes, .. } = run_in(
            &auto,
            &stored,
            &BTreeMap::new(),
            &members,
            &members,
            &Fired::Schedule,
            0,
        )
        .unwrap() else {
            panic!("expected Rules outcome");
        };
        writes.into_iter().filter_map(|write| write.block).collect()
    };

    let dup_items = [
        ("e1", "Same", false),
        ("e2", "Same", false),
        ("e3", "Other", false),
    ];
    assert_eq!(run_list_expr(".take(1)", &dup_items), vec!["e1"]);
    assert_eq!(run_list_expr(".skip(1)", &dup_items), vec!["e2", "e3"]);
    assert_eq!(
        run_list_expr(".filter(|t| t.label == \"Same\").take(1)", &dup_items),
        vec!["e1"]
    );
}
#[test]
fn automation_concurrency_policy_round_trips_and_rejects_unknown_values() {
    let default_rules = parse(&close_when_done()).unwrap();
    assert_eq!(default_rules.concurrency, ConcurrencyPolicy::Single);
    assert_eq!(
        read_concurrency(&close_when_done()),
        ConcurrencyPolicy::Single
    );

    let mut parallel_rules = close_when_done();
    parallel_rules["concurrency"] = json!("parallel");
    assert_eq!(
        parse(&parallel_rules).unwrap().concurrency,
        ConcurrencyPolicy::Parallel
    );
    assert_eq!(
        read_concurrency(&parallel_rules),
        ConcurrencyPolicy::Parallel
    );

    let mut abort_rules = close_when_done();
    abort_rules["concurrency"] = json!("abort_previous");
    assert_eq!(
        parse(&abort_rules).unwrap().concurrency,
        ConcurrencyPolicy::AbortPrevious
    );

    let mut bad_rules = close_when_done();
    bad_rules["concurrency"] = json!("drop_newest");
    assert!(parse(&bad_rules).is_err());

    let shape1 = json!({
        "name": "Shape 1",
        "concurrency": "abort_previous",
        "when": []
    });
    assert_eq!(
        parse(&shape1).unwrap().concurrency,
        ConcurrencyPolicy::AbortPrevious
    );
}

#[test]
fn notify_action_analyzes_and_emits_notification() {
    let raw = json!({
        "name": "Notify on status change",
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [],
            "then": [{
                "kind": "notify",
                "title": document("&quot;Status updated&quot;"),
                "body": document(&format!("&quot;Now: &quot; + {}", property(STATUS))),
                "recipient": document("<user id=\"01900000-0000-7000-8000-000000000001\"/>")
            }, {
                "kind": "notify",
                "title": document("&quot;Team update&quot;"),
                "recipient": document("[<user id=\"01900000-0000-7000-8000-000000000001\"/>, <user id=\"01900000-0000-7000-8000-000000000002\"/>]")
            }]
        }]
    });
    let auto = parse_with(&raw, DOC, &|node| match &node.at {
        planrs_richtext::expression::ValueAt::Property { property } if property == STATUS => {
            Lookup::Found(property_handle(
                "Status",
                None,
                &json!({ "type": "string", "value": "Open" }),
            ))
        }
        _ => Lookup::Gone,
    })
    .unwrap();
    let analysis = analyze(&auto).expect("notify rule should analyze cleanly");
    assert!(!analysis.needs_server);
    let mut stored = BTreeMap::new();
    stored.insert(
        Location::property(None, "Status".to_owned()),
        json!({ "type": "string", "value": "Done" }),
    );
    let mut previous = BTreeMap::new();
    previous.insert(
        Location::property(None, "Status".to_owned()),
        Some(json!({ "type": "string", "value": "Open" })),
    );
    let fired = fired_in(&auto, &stored, &previous, &Members::new(), &Members::new())
        .expect("status change should fire");
    let traced = run_in_traced(
        &auto,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &fired,
        1_700_000_000_000,
        None,
        None,
    )
    .expect("notify rule should run");
    let Outcome::Rules {
        writes,
        notifications,
        ..
    } = traced.outcome
    else {
        panic!("expected rules outcome");
    };
    assert!(writes.is_empty());
    assert_eq!(notifications.len(), 2);
    assert_eq!(notifications[0].title, "Status updated");
    assert_eq!(notifications[0].body, "Now: Done");
    assert_eq!(
        notifications[0].recipients,
        vec!["01900000-0000-7000-8000-000000000001"]
    );
    assert_eq!(notifications[0].document_id.as_deref(), Some(DOC));
    assert_eq!(notifications[1].title, "Team update");
    assert_eq!(
        notifications[1].recipients,
        vec![
            "01900000-0000-7000-8000-000000000001",
            "01900000-0000-7000-8000-000000000002"
        ]
    );
    assert!(
        traced
            .steps
            .iter()
            .any(|step| step.kind == TraceStepKind::Notify && step.status == TraceStepStatus::Ok)
    );

    let invalid = json!({
        "name": "Bad recipient",
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [],
            "then": [{
                "kind": "notify",
                "title": document("&quot;Oops&quot;"),
                "recipient": document("42")
            }]
        }]
    });
    let invalid_auto = parse_with(&invalid, DOC, &|node| match &node.at {
        planrs_richtext::expression::ValueAt::Property { property } if property == STATUS => {
            Lookup::Found(property_handle(
                "Status",
                None,
                &json!({ "type": "string", "value": "Open" }),
            ))
        }
        _ => Lookup::Gone,
    })
    .unwrap();
    assert!(analyze(&invalid_auto).is_err());
}

#[test]
fn notify_action_supports_call_to_action_and_reference_links() {
    let target_doc = "01900000-0000-7000-8000-0000000000aa";
    let dynamic_doc = "01900000-0000-7000-8000-0000000000bb";
    let related_prop = "01900000-0000-7000-8000-0000000000cc";
    let raw = json!({
        "name": "Notify with CTA and links",
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [],
            "then": [{
                "kind": "notify",
                "title": document("&quot;Static target&quot;"),
                "action_label": document("&quot;Open section&quot;"),
                "link": {
                    "$ref": target_doc,
                    "section": "blk-42",
                    "property": "Budget"
                }
            }, {
                "kind": "notify",
                "title": document("&quot;Dynamic target&quot;"),
                "action_label": document("&quot;Jump to related&quot;"),
                "link": document(&property(related_prop))
            }]
        }]
    });
    let auto = parse_with(&raw, DOC, &|node| match &node.at {
        planrs_richtext::expression::ValueAt::Property { property } if property == STATUS => {
            Lookup::Found(property_handle(
                "Status",
                None,
                &json!({ "type": "string", "value": "Open" }),
            ))
        }
        planrs_richtext::expression::ValueAt::Property { property } if property == related_prop => {
            Lookup::Found(property_handle(
                "Related",
                None,
                &json!({ "type": "reference", "value": { "$ref": dynamic_doc } }),
            ))
        }
        _ => Lookup::Gone,
    })
    .unwrap();
    analyze(&auto).expect("notify with CTA and links should analyze cleanly");

    let mut stored = BTreeMap::new();
    stored.insert(
        Location::property(None, "Status".to_owned()),
        json!({ "type": "string", "value": "Done" }),
    );
    stored.insert(
        Location::property(None, "Related".to_owned()),
        json!({ "type": "reference", "value": { "$ref": dynamic_doc } }),
    );
    let mut previous = BTreeMap::new();
    previous.insert(
        Location::property(None, "Status".to_owned()),
        Some(json!({ "type": "string", "value": "Open" })),
    );
    let fired = fired_in(&auto, &stored, &previous, &Members::new(), &Members::new())
        .expect("status change should fire");
    let traced = run_in_traced(
        &auto,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &fired,
        1_700_000_000_000,
        None,
        None,
    )
    .expect("notify rule should run");
    let Outcome::Rules { notifications, .. } = traced.outcome else {
        panic!("expected rules outcome");
    };
    assert_eq!(notifications.len(), 2);
    assert_eq!(
        notifications[0].action_label.as_deref(),
        Some("Open section")
    );
    assert_eq!(notifications[0].document_id.as_deref(), Some(target_doc));
    assert_eq!(notifications[0].block_id.as_deref(), Some("blk-42"));
    assert_eq!(notifications[0].property.as_deref(), Some("Budget"));
    assert_eq!(
        notifications[1].action_label.as_deref(),
        Some("Jump to related")
    );
    assert_eq!(notifications[1].document_id.as_deref(), Some(dynamic_doc));
    assert_eq!(notifications[1].block_id, None);
    assert_eq!(notifications[1].property, None);

    let invalid_link = json!({
        "name": "Bad link type",
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [],
            "then": [{
                "kind": "notify",
                "title": document("&quot;Oops&quot;"),
                "link": document("42")
            }]
        }]
    });
    let invalid_auto = parse_with(&invalid_link, DOC, &|node| match &node.at {
        planrs_richtext::expression::ValueAt::Property { property } if property == STATUS => {
            Lookup::Found(property_handle(
                "Status",
                None,
                &json!({ "type": "string", "value": "Open" }),
            ))
        }
        _ => Lookup::Gone,
    })
    .unwrap();
    assert!(analyze(&invalid_auto).is_err());
}

#[test]
fn notify_and_set_actions_expand_group_references_as_user_lists() {
    let alice = "0190a000-0000-7000-8000-00000000c001";
    let bob = "0190a000-0000-7000-8000-00000000c002";
    let carol = "0190a000-0000-7000-8000-00000000c003";
    let reviewers_id = "0190a000-0000-7000-8000-000000000099";
    let owner_id = "0190a000-0000-7000-8000-000000000098";
    let raw = json!({
        "name": "Group recipients",
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [],
            "then": [
                {
                    "kind": "notify",
                    "recipient": document(&format!("group(&quot;engineering&quot;).append(<user id=\"{carol}\"/>)")),
                    "title": document("&quot;Ship ready&quot;")
                },
                {
                    "kind": "set",
                    "target": { "value": { "doc": DOC, "property": reviewers_id } },
                    "value": document("group(&quot;engineering&quot;)")
                }
            ]
        }]
    });
    let lookup = |node: &planrs_richtext::expression::ValueNode| match &node.at {
        planrs_richtext::expression::ValueAt::Property { property } if property == STATUS => {
            Lookup::Found(property_handle(
                "Status",
                None,
                &json!({ "type": "string", "value": "Open" }),
            ))
        }
        planrs_richtext::expression::ValueAt::Property { property } if property == reviewers_id => {
            Lookup::Found(property_handle(
                "Reviewers",
                None,
                &json!({ "type": "list", "item_type": "user", "value": [] }),
            ))
        }
        planrs_richtext::expression::ValueAt::Property { property } if property == owner_id => {
            Lookup::Found(property_handle(
                "Owner",
                None,
                &json!({ "type": "user", "value": null }),
            ))
        }
        _ => Lookup::Gone,
    };
    let auto = parse_with(&raw, DOC, &lookup).unwrap();
    analyze(&auto).expect("group([User]) should typecheck for notify and [User] property");

    let mut stored = BTreeMap::new();
    stored.insert(
        Location::property(None, "Status".to_owned()),
        json!({ "type": "string", "value": "Ready" }),
    );
    stored.insert(
        Location::property(None, "Reviewers".to_owned()),
        json!({ "type": "list", "item_type": "user", "value": [] }),
    );
    let mut previous = BTreeMap::new();
    previous.insert(
        Location::property(None, "Status".to_owned()),
        Some(json!({ "type": "string", "value": "Open" })),
    );
    let fired = fired_in(&auto, &stored, &previous, &Members::new(), &Members::new()).unwrap();
    let groups = BTreeMap::from([
        (
            "engineering".to_owned(),
            vec![alice.to_owned(), bob.to_owned()],
        ),
        (
            "member".to_owned(),
            vec![alice.to_owned(), bob.to_owned(), carol.to_owned()],
        ),
    ]);
    assert_eq!(
        with_group_members(&groups, || engine::group_member_ids("all")),
        vec![alice.to_owned(), bob.to_owned(), carol.to_owned()]
    );
    let traced = with_group_members(&groups, || {
        run_in_traced(
            &auto,
            &stored,
            &previous,
            &Members::new(),
            &Members::new(),
            &fired,
            1_700_000_000_000,
            None,
            None,
        )
    })
    .expect("group rule should run");
    let Outcome::Rules {
        writes,
        notifications,
        ..
    } = traced.outcome
    else {
        panic!("expected rules outcome");
    };
    assert_eq!(notifications.len(), 1);
    assert_eq!(notifications[0].recipients, vec![alice, bob, carol]);
    assert_eq!(writes.len(), 1);
    assert_eq!(
        writes[0].value,
        Some(json!({
            "type": "list",
            "item_type": "user",
            "value": [{ "$user": alice }, { "$user": bob }]
        }))
    );

    let bad_single_user = json!({
        "name": "Group into scalar property",
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": DOC, "property": STATUS } },
                "value": document("group(&quot;engineering&quot;)")
            }]
        }]
    });
    let bad_auto = parse_with(&bad_single_user, DOC, &lookup).unwrap();
    assert!(analyze(&bad_auto).is_err());

    let bad_append_user = json!({
        "name": "Append group into single user",
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [],
            "then": [{
                "kind": "append",
                "target": { "value": { "doc": DOC, "property": owner_id } },
                "value": document("group(&quot;engineering&quot;)")
            }]
        }]
    });
    let bad_append = parse_with(&bad_append_user, DOC, &lookup).unwrap();
    assert!(analyze(&bad_append).is_err());
}
#[test]
fn condition_expr_rejects_bool_diamond_and_deep_nesting_without_stack_overflow() {
    fn build_diamond(depth: usize) -> Value {
        let mut node = json!({
            "op": "leaf",
            "node_id": "leaf",
            "expr": document("true")
        });
        for level in 0..depth {
            node = json!({
                "op": "and",
                "node_id": format!("g{level}"),
                "items": [node.clone(), node]
            });
        }
        node
    }

    fn build_exact_tree(total_nodes: usize) -> Value {
        assert!(total_nodes >= 1);
        if total_nodes == 1 {
            return json!({
                "op": "leaf",
                "node_id": "n0",
                "expr": document("true")
            });
        }
        let mut remaining = total_nodes - 1;
        let mut items = Vec::new();
        let mut next_id = 1usize;
        while remaining > 0 {
            let chunk = remaining.min(MAX_CONDITION_ITEMS);
            if remaining <= MAX_CONDITION_ITEMS && items.is_empty() {
                for _ in 0..chunk {
                    items.push(json!({
                        "op": "leaf",
                        "node_id": format!("n{next_id}"),
                        "expr": document("true")
                    }));
                    next_id += 1;
                }
                remaining = 0;
            } else {
                let leaves = (remaining - 1).min(MAX_CONDITION_ITEMS);
                let mut sub = Vec::with_capacity(leaves);
                for _ in 0..leaves {
                    sub.push(json!({
                        "op": "leaf",
                        "node_id": format!("n{next_id}"),
                        "expr": document("true")
                    }));
                    next_id += 1;
                }
                items.push(json!({
                    "op": "and",
                    "node_id": format!("g{next_id}"),
                    "items": sub
                }));
                next_id += 1;
                remaining -= 1 + leaves;
            }
        }
        json!({
            "op": "and",
            "node_id": "root",
            "items": items
        })
    }

    let wrap_cond = |cond: Value| {
        json!({
            "name": "Cond test",
            "rules": [{
                "on": document(&format!("{}.changed", property(STATUS))),
                "if": [cond],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": DOC, "property": STATUS } },
                    "value": document("&quot;Done&quot;")
                }]
            }]
        })
    };

    let diamond = build_diamond(14);
    let diamond_rule = wrap_cond(diamond.clone());
    let err = unread(&diamond_rule).expect("d=14 bool diamond must be rejected");
    assert_eq!(err.why, NotUnderstood::Damaged);
    assert!(
        err.message.contains(&MAX_CONDITION_NODES.to_string()),
        "{}",
        err.message
    );
    assert!(parse(&diamond_rule).is_err());

    let diamond_in_if = json!({
        "name": "Diamond in if",
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [],
            "then": [{
                "kind": "if",
                "condition": diamond,
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": DOC, "property": STATUS } },
                    "value": document("&quot;Done&quot;")
                }]
            }]
        }]
    });
    assert_eq!(unread(&diamond_in_if).unwrap().why, NotUnderstood::Damaged);

    let diamond_in_fn = json!({
        "name": "Diamond in fn",
        "functions": [{
            "name": "f",
            "then": [{
                "kind": "if",
                "condition": diamond,
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": DOC, "property": STATUS } },
                    "value": document("&quot;Done&quot;")
                }]
            }]
        }],
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [],
            "then": [{ "kind": "invoke", "function": "f" }]
        }]
    });
    assert_eq!(unread(&diamond_in_fn).unwrap().why, NotUnderstood::Damaged);

    let at_cap = wrap_cond(build_exact_tree(MAX_CONDITION_NODES));
    assert_eq!(unread(&at_cap), None);
    let parsed_at_cap = parse(&at_cap).unwrap();
    assert_eq!(
        parsed_at_cap.rules[0].conditions[0].node_count(),
        MAX_CONDITION_NODES
    );

    let over_cap = wrap_cond(build_exact_tree(MAX_CONDITION_NODES + 1));
    assert_eq!(unread(&over_cap).unwrap().why, NotUnderstood::Damaged);

    let per_rule_over = json!({
        "name": "Per rule budget",
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [
                build_exact_tree(100),
                build_exact_tree(100),
                build_exact_tree(60)
            ],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": DOC, "property": STATUS } },
                "value": document("&quot;Done&quot;")
            }]
        }]
    });
    let rule_err = unread(&per_rule_over).unwrap();
    assert_eq!(rule_err.why, NotUnderstood::Damaged);
    assert!(
        rule_err
            .message
            .contains(&MAX_RULE_CONDITION_NODES.to_string()),
        "{}",
        rule_err.message
    );

    let mut many_rules = Vec::new();
    for _ in 0..9 {
        many_rules.push(json!({
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [build_exact_tree(120)],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": DOC, "property": STATUS } },
                "value": document("&quot;Done&quot;")
            }]
        }));
    }
    let auto_over = json!({ "name": "Per auto budget", "rules": many_rules });
    let auto_err = unread(&auto_over).unwrap();
    assert_eq!(auto_err.why, NotUnderstood::Damaged);
    assert!(
        auto_err
            .message
            .contains(&MAX_AUTOMATION_CONDITION_NODES.to_string()),
        "{}",
        auto_err.message
    );

    let mut deep_not = json!({
        "op": "leaf",
        "node_id": "leaf",
        "expr": document("true")
    });
    for i in 0..500 {
        deep_not = json!({
            "op": "not",
            "node_id": format!("n{i}"),
            "item": deep_not
        });
    }
    let deep_not_rule = wrap_cond(deep_not);
    let deep_err = unread(&deep_not_rule).unwrap();
    assert_eq!(deep_err.why, NotUnderstood::Damaged);
    assert!(deep_err.message.contains(&MAX_CONDITION_DEPTH.to_string()));

    let mut deep_if = json!({
        "kind": "set",
        "target": { "value": { "doc": DOC, "property": STATUS } },
        "value": document("&quot;Done&quot;")
    });
    for _ in 0..200 {
        deep_if = json!({
            "kind": "if",
            "condition": document("true"),
            "then": [deep_if]
        });
    }
    let deep_if_rule = json!({
        "name": "Deep if",
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [],
            "then": [deep_if]
        }]
    });
    assert_eq!(unread(&deep_if_rule).unwrap().why, NotUnderstood::Damaged);

    let unknown_op = wrap_cond(json!({
        "op": "xor",
        "node_id": "g1",
        "items": [document("true"), document("false")]
    }));
    assert_eq!(unread(&unknown_op).unwrap().why, NotUnderstood::Newer);

    let mut manual = parse_with(&close_when_done(), DOC, &|value| match &value.at {
        planrs_richtext::expression::ValueAt::Property { property } if property == STATUS => {
            Lookup::Found(property_handle(
                "Status",
                None,
                &json!({ "type": "string", "value": "Open" }),
            ))
        }
        planrs_richtext::expression::ValueAt::Block { block } if block == TASKS => {
            Lookup::Found(checklist_handle(TASKS))
        }
        _ => Lookup::Gone,
    })
    .unwrap();
    let true_expr = planrs_richtext::expression::read(&document("true")).unwrap();
    let mut big_cond = ConditionExpr::plain(true_expr);
    for level in 0..8 {
        big_cond = ConditionExpr::And {
            trace: TraceMeta {
                node_id: format!("m{level}"),
                kind: Some("logic_gate".to_owned()),
                label: None,
            },
            items: vec![big_cond.clone(), big_cond],
        };
    }
    assert_eq!(big_cond.node_count(), 511);
    manual.rules[0].conditions = vec![big_cond];
    let problems = analyze(&manual).unwrap_err();
    assert!(
        problems
            .iter()
            .any(|p| p.message.contains(&MAX_CONDITION_NODES.to_string())),
        "{problems:?}"
    );

    let mut nested = json!(1);
    for _ in 0..500 {
        nested = json!([nested]);
    }
    let deep_tables = json!({
        "name": "Deep tables",
        "tables": nested,
        "rules": []
    });
    let deep_flow_data = json!({
        "name": "Deep flow data",
        "rules": [],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "n1",
                "kind": "trigger",
                "pos": { "x": 0.0, "y": 0.0 },
                "data": { "nest": nested }
            }],
            "edges": []
        }
    });
    let deep_target = json!({
        "name": "Deep target",
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [],
            "then": [{
                "kind": "set",
                "target": nested,
                "value": document("&quot;x&quot;")
            }]
        }]
    });
    let deep_expr = json!({
        "name": "Deep expr",
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [{
                "op": "leaf",
                "node_id": "c1",
                "expr": nested
            }],
            "then": []
        }]
    });
    for (label, case) in [
        ("tables", deep_tables),
        ("flow.nodes[0].data", deep_flow_data),
        ("target", deep_target),
        ("expr", deep_expr),
    ] {
        let err = unread(&case).unwrap_or_else(|| panic!("{label} must be rejected"));
        assert_eq!(err.why, NotUnderstood::Damaged, "{label}: {}", err.message);
        assert!(
            err.message.contains(&MAX_RULES_JSON_DEPTH.to_string()),
            "{label}: {}",
            err.message
        );
    }
}
#[test]
fn rewrite_document_id_rewrites_shape2_flow_links_and_shape1_handles() {
    const COPY: &str = "0190a000-0000-7000-8000-00000000c0f1";
    const OTHER: &str = "0190a000-0000-7000-8000-00000000d0c9";
    let upper_doc = DOC.to_ascii_uppercase();
    let padded_doc = format!("  {DOC}  ");
    let stored = json!({
        "name": "Clone all refs",
        "functions": [{
            "name": "notify_owner",
            "then": [{
                "kind": "notify",
                "title": document(&format!("`Updated ${{{}}}`", property(STATUS))),
                "link": { "$ref": padded_doc, "section": padded_doc, "property": STATUS }
            }]
        }],
        "rules": [{
            "on": document(&format!("{}.changed", property(STATUS))),
            "if": [{
                "op": "and",
                "node_id": "g1",
                "items": [
                    {
                        "op": "leaf",
                        "node_id": "c1",
                        "expr": document(&format!("{} == &quot;Done&quot;", property(STATUS)))
                    },
                    {
                        "op": "leaf",
                        "node_id": "c2",
                        "expr": document(&format!("<value doc=\"{OTHER}\" property=\"{STATUS}\"/> != &quot;X&quot;"))
                    }
                ]
            }],
            "then": [{
                "kind": "if",
                "condition": document(&format!("{} != &quot;&quot;", property(STATUS))),
                "then": [
                    {
                        "kind": "set",
                        "target": { "value": { "doc": DOC, "property": STATUS } },
                        "value": document("&quot;Archived&quot;")
                    },
                    { "kind": "invoke", "function": "notify_owner" }
                ],
                "else": [{
                    "kind": "notify",
                    "title": document("&quot;Other&quot;"),
                    "link": { "$ref": OTHER, "property": STATUS }
                }]
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [
                {
                    "id": "n1",
                    "kind": "trigger",
                    "pos": { "x": 0.0, "y": 0.0 },
                    "data": {
                        "events": [{
                            "kind": "value_change",
                            "attrs": { "doc": DOC, "property": STATUS },
                            "event": "changed"
                        }]
                    }
                },
                {
                    "id": "n2",
                    "kind": "notify",
                    "pos": { "x": 200.0, "y": 0.0 },
                    "data": {
                        "title": { "kind": "expr", "xml": document(&format!("`Hi ${{{}}}`", property(STATUS))) },
                        "linkTarget": { "$ref": padded_doc, "section": padded_doc, "property": STATUS }
                    }
                }
            ],
            "edges": [{
                "id": "e1",
                "kind": "exec",
                "fromNodeId": "n1",
                "fromPortId": "out",
                "toNodeId": "n2",
                "toPortId": "in"
            }]
        }
    });

    assert!(parse(&stored).is_ok(), "{:?}", parse(&stored));
    let rewritten = rewrite_document_id(&stored, &upper_doc, COPY);
    let text = rewritten.to_string();
    assert!(!text.contains(DOC), "lowercase old id leaked:\n{text}");
    assert!(
        !text.contains(&upper_doc),
        "uppercase old id leaked:\n{text}"
    );
    assert!(text.contains(COPY));
    assert!(text.contains(OTHER));
    assert_eq!(
        rewritten["flow"]["nodes"][1]["data"]["linkTarget"]["$ref"],
        json!(COPY)
    );
    assert_eq!(
        rewritten["flow"]["nodes"][1]["data"]["linkTarget"]["section"],
        json!(COPY)
    );
    assert_eq!(
        rewritten["rules"][0]["then"][0]["else"][0]["link"]["$ref"],
        json!(OTHER)
    );
    assert_eq!(
        rewritten["functions"][0]["then"][0]["link"]["$ref"],
        json!(COPY)
    );
    assert_eq!(
        rewritten["functions"][0]["then"][0]["link"]["section"],
        json!(COPY)
    );

    let literal_only = json!({
        "name": format!("Mentions {DOC}"),
        "rules": [{
            "on": document(&format!("<value doc=\"{OTHER}\" property=\"{STATUS}\"/>.changed")),
            "if": [document(&format!("&quot;{DOC}&quot; != &quot;&quot;"))],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": OTHER, "property": STATUS } },
                "value": document(&format!("&quot;id={DOC}&quot;"))
            }]
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [{
                "id": "n1",
                "kind": "value_source",
                "pos": { "x": 0.0, "y": 0.0 },
                "data": {
                    "value": { "kind": "literal", "valueType": "string", "value": DOC },
                    "xml": document(&format!("&quot;{DOC}&quot;"))
                }
            }],
            "edges": []
        }
    });
    assert!(parse(&literal_only).is_ok());
    assert_eq!(rewrite_document_id(&literal_only, DOC, COPY), literal_only);

    let shape1 = json!({
        "name": "Shape 1 refs",
        "context": {
            "self_prop": { "kind": "property", "name": "Status", "document": DOC },
            "other_prop": { "kind": "property", "name": "Status", "document": OTHER },
            "obj": {
                "kind": "object",
                "fields": {
                    "a": { "name": "A", "document": upper_doc },
                    "b": { "name": "B", "document": OTHER }
                }
            }
        },
        "when": [{ "kind": "changed", "handle": "self_prop" }],
        "then": [{ "kind": "set", "handle": "self_prop", "value": "\"Done\"" }]
    });
    let shape1_rewritten = rewrite_document_id(&shape1, DOC, COPY);
    assert_eq!(
        shape1_rewritten["context"]["self_prop"]["document"],
        json!(COPY)
    );
    assert_eq!(
        shape1_rewritten["context"]["other_prop"]["document"],
        json!(OTHER)
    );
    assert_eq!(
        shape1_rewritten["context"]["obj"]["fields"]["a"]["document"],
        json!(COPY)
    );
    assert_eq!(
        shape1_rewritten["context"]["obj"]["fields"]["b"]["document"],
        json!(OTHER)
    );
}
#[test]
fn empty_expression_hints_match_action_and_condition_roles() {
    let on = format!("{}.changed", property(STATUS));
    let if_empty = rules(&json!([rule(
        Some(&on),
        &json!([{
            "kind": "if",
            "condition": document(""),
            "then": [set(PROGRESS, "1")]
        }])
    )]));
    assert!(
        problems_of(&if_empty).iter().any(|(_, part, msg)| {
            *part == Part::Action(0) && msg == "Connect a comparison value"
        }),
        "{:?}",
        problems_of(&if_empty)
    );

    let set_empty = rules(&json!([rule(Some(&on), &json!([set(PROGRESS, "")]))]));
    assert!(
        problems_of(&set_empty).iter().any(|(_, part, msg)| {
            *part == Part::Action(0) && msg == "Connect a value to write"
        }),
        "{:?}",
        problems_of(&set_empty)
    );

    let let_empty = rules(&json!([rule(
        Some(&on),
        &json!([
            { "kind": "let", "as": "_x", "value": document("") },
            set(PROGRESS, "1")
        ])
    )]));
    assert!(
        problems_of(&let_empty)
            .iter()
            .any(|(_, part, msg)| *part == Part::Action(0) && msg == "Write an expression"),
        "{:?}",
        problems_of(&let_empty)
    );

    let foreach_empty = rules(&json!([rule(
        Some(&on),
        &json!([{
            "kind": "for_each",
            "list": document(""),
            "item": "row",
            "then": [set(PROGRESS, "1")]
        }])
    )]));
    assert!(
        problems_of(&foreach_empty)
            .iter()
            .any(|(_, part, msg)| *part == Part::Action(0) && msg == "Write an expression"),
        "{:?}",
        problems_of(&foreach_empty)
    );
}
