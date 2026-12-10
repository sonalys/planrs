//! Automations stored with rules (stored shape 2, DR-0071, DR-0074):
//! read, listed, resolved, checked, and run.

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

/// DR-0071's first example, stored as DR-0074 decision 8 stores it.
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

// FR-AUTO-150, FR-AUTO-206, FR-AUTO-217, FR-AUTO-008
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
    // Its WHEN is derived as read; its values are found by resolve.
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

/// What the documents hold: the page's properties, Tasks a checklist
/// of it, and Table a table.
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

// FR-AUTO-218, FR-AUTO-158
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

// FR-AUTO-218, FR-AUTO-223: a table's values resolve natively through
// `lookup`, and any legacy stored `tables` sidecar is tolerated and ignored.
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
    // Legacy stored `tables` sidecar is tolerated without error and ignored
    // in favor of native resolution.
    stored["tables"] = json!({
        cell_name.clone(): property_handle("Stale", Some(ROW), &json!({ "type": "string" }))
    });
    let with_legacy = parse_with(&stored, DOC, &lookup).unwrap();
    assert_eq!(with_legacy.context[&cell_name], expected_handle);
}

// FR-AUTO-183, FR-AUTO-205: a formula watches what it reads, less what
// it writes; a header on a value inside a dictionary watches it there.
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

/// A rule of `on` (a header's inner XML), no condition, and `then`.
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

/// Each problem as `(rule, part, message)`.
fn problems_of(automation: &Automation) -> Vec<(Option<usize>, Part, String)> {
    analyze(automation)
        .err()
        .unwrap_or_default()
        .into_iter()
        .map(|problem| (problem.rule, problem.part, problem.message))
        .collect()
}

// FR-AUTO-151, FR-AUTO-152, FR-AUTO-198, FR-AUTO-182
#[test]
fn rules_are_refused_by_rule_and_part() {
    let tasks_changed = format!("{}.changed", block(TASKS));
    let analysis = analyze(&parse_with(&close_when_done(), DOC, &lookup).unwrap()).unwrap();
    assert!(analysis.runs_offline && !analysis.needs_server);
    assert_eq!(analysis.writes.len(), 3);

    // FR-AUTO-151: no rule; a header beside none; two formulas.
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

    // Question 12: one schedule, and no zone on every, until T3.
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

    // Question 3: two rules setting one value.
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

    // FR-AUTO-182: a formula is assignments only, none reading another's target.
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

// FR-AUTO-123, FR-AUTO-175, FR-AUTO-155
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
    // FR-AUTO-248 (DR-0079): same-rule in-place update is allowed (runs once
    // under FR-AUTO-013), while a cross-rule watch/write cycle between two
    // rules in the same automation is refused at each conflicting header.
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
    // A header on another page's value is refused at the event.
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
    // DR-0074 decision 8: a header holds no change's value, user, or item.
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

// The T1 review's low items: a path on a value whose type is not
// known, and a list function called as a function keeps its items.
#[test]
fn untyped_values_take_paths_and_list_functions_keep_items_either_way() {
    use dsl::header::{Event, HeaderContext, read_header};
    use dsl::scope::{Part as Of, origin_of};
    let tasks = name_of(&block(TASKS));
    for ty in [dsl::Type::Any, dsl::Type::List { item: None }] {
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

// FR-AUTO-129: a copy's automations name the copy and its copied rows;
// another page's values, and the text, stay as they are.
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
    // Shape 1 is given back as it is.
    let legacy =
        json!({ "name": "x", "when": [], "context": { "a": { "kind": "property", "name": DOC } } });
    assert_eq!(rewrite_ids(&legacy, &ids), legacy);
}

// The T1 review's test cases: a header's edge cases, the change's
// functions out of scope in each kind of rule, and a lambda's item
// shadowing another.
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
    // The stored form of an `at` is read.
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
    // The change's functions out of scope: a header with a schedule, a
    // header on two values, a formula.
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
    // A lambda's item never shadows another, so `old(t.checked)` names
    // one item only: the inner `t` is refused.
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

// DR-0074 decision 9 (decision 7 of its delivery plan): a rule's
// document's and a header's problems name values as the writer knows
// them, never by their ids.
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

// FR-AUTO-208, FR-AUTO-215, FR-AUTO-002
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
    // Shape 1 is never told so: it has no rules.
    assert_eq!(unread(&json!({ "name": "x", "when": [] })), None);
}

// FR-AUTO-273: `filter_list` sub-canvas containers validate identically to `map_list`
// including recursive nesting up to `MAX_FLOW_NESTING_DEPTH`.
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

    // Nesting beyond MAX_FLOW_NESTING_DEPTH (6) is refused.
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
}

// FR-AUTO-274: `concurrency` defaults to `single`, parses `parallel` and
// `abort_previous` in both shapes, and rejects unknown policy values.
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
