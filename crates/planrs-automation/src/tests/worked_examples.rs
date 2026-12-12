//! DR-0071's worked examples, rewritten against the real model from the
//! proof of concept's table test (branch `planrs-poc-scopes`,
//! `2e50b104`, `poc/tests.rs`): each stored as rules, each step a change
//! of the page and what the run came to, rule by rule.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::*;

const DOC: &str = "0190a000-0000-7000-8000-00000000d0c1";
const TASKS: &str = "0190a000-0000-7000-8000-0000000b10c1";
const RELEASES: &str = "0190a000-0000-7000-8000-0000000b10c2";
const COL_STATUS: &str = "0190a000-0000-7000-8000-00000000c001";
const COL_TAGS: &str = "0190a000-0000-7000-8000-00000000c002";
const OTHER_PAGE: &str = "0190a000-0000-7000-8000-00000000d0c2";
/// 2026-12-03 12:00 UTC.
const NOON: i64 = 1_796_299_200_000;

fn release_columns() -> Vec<TableColumn> {
    vec![
        TableColumn {
            id: COL_STATUS.to_owned(),
            name: "Status".to_owned(),
            value_type: ValueType::String,
            item_type: None,
        },
        TableColumn {
            id: COL_TAGS.to_owned(),
            name: "Tags".to_owned(),
            value_type: ValueType::List,
            item_type: Some(ValueType::String),
        },
    ]
}

/// The page's properties: name, id, type.
const PROPERTIES: [(&str, &str, &str); 8] = [
    ("Status", "0190a000-0000-7000-8000-00000000a001", "string"),
    ("Completed", "0190a000-0000-7000-8000-00000000a002", "date"),
    (
        "Progress",
        "0190a000-0000-7000-8000-00000000a003",
        "integer",
    ),
    ("Activity", "0190a000-0000-7000-8000-00000000a004", "string"),
    ("Due", "0190a000-0000-7000-8000-00000000a005", "date"),
    ("Log", "0190a000-0000-7000-8000-00000000a006", "list"),
    ("Newly", "0190a000-0000-7000-8000-00000000a007", "integer"),
    ("Flag", "0190a000-0000-7000-8000-00000000a008", "string"),
];

fn node(name: &str, of: Option<&str>) -> String {
    let of = of.map_or_else(String::new, |of| format!(" of=\"{of}\""));
    if name == "Tasks" {
        return format!("<value block=\"{TASKS}\" doc=\"{DOC}\"{of}/>");
    }
    if name == "Releases" {
        return format!("<value block=\"{RELEASES}\" doc=\"{DOC}\"{of}/>");
    }
    let (_, id, _) = PROPERTIES
        .iter()
        .find(|(named, ..)| *named == name)
        .unwrap();
    format!("<value doc=\"{DOC}\"{of} property=\"{id}\"/>")
}

/// A document of `text`, each `#Name` a value's node, `old(#Name)` (and
/// `added`, `removed`, `edited`) its change's, and `.#ColStatus` /
/// `.#ColTags` column chips.
fn doc(text: &str) -> String {
    let mut xml = text
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;");
    // Another page's value, read and never watched (FR-AUTO-155).
    xml = xml.replace(
        "#Other",
        &format!(
            "<value doc=\"{OTHER_PAGE}\" property=\"{}\"/>",
            PROPERTIES[0].1
        ),
    );
    xml = xml
        .replace(".#ColStatus", &format!(".<column id=\"{COL_STATUS}\"/>"))
        .replace(".#ColTags", &format!(".<column id=\"{COL_TAGS}\"/>"));
    for name in ["Tasks", "Releases"]
        .into_iter()
        .chain(PROPERTIES.iter().map(|(name, ..)| *name))
    {
        for of in ["old", "added", "removed", "edited"] {
            xml = xml.replace(&format!("{of}(#{name})"), &node(name, Some(of)));
        }
        xml = xml.replace(&format!("#{name}"), &node(name, None));
    }
    format!("<expression v=\"1\">{xml}</expression>")
}

fn target(name: &str) -> Value {
    let (_, id, _) = PROPERTIES
        .iter()
        .find(|(named, ..)| *named == name)
        .unwrap();
    json!({ "value": { "doc": DOC, "property": id } })
}

/// `#Name = value` or `#Name += value` (an addition to a list).
fn write(line: &str) -> Value {
    let (append, (name, value)) = match line.split_once(" += ") {
        Some(split) => (true, split),
        None => (false, line.split_once(" = ").unwrap()),
    };
    json!({
        "kind": if append { "append" } else { "set" },
        "target": target(name.trim_start_matches('#')),
        "value": doc(value)
    })
}

/// A rule: its header (none for a formula), its conditions, its writes.
fn rule(on: Option<&str>, conditions: &[&str], then: &[Value]) -> Value {
    let mut rule = json!({
        "if": conditions.iter().map(|condition| doc(condition)).collect::<Vec<_>>(),
        "then": then
    });
    if let Some(on) = on {
        rule["on"] = json!(doc(on));
    }
    rule
}

fn lookup(value: &planrs_richtext::expression::ValueNode) -> Lookup {
    use planrs_richtext::expression::ValueAt;
    match &value.at {
        ValueAt::Block { block } if block == TASKS => Lookup::Found(checklist_handle(TASKS)),
        ValueAt::Block { block } if block == RELEASES => {
            Lookup::Found(table_handle(RELEASES, &release_columns()))
        }
        ValueAt::Property { property } => PROPERTIES
            .iter()
            .find(|(_, id, _)| id == property)
            .map_or(Lookup::Gone, |(name, _, ty)| {
                Lookup::Found(property_handle(name, None, &json!({ "type": ty })))
            }),
        _ => Lookup::Gone,
    }
}

/// The page at one moment: its properties' values, its checklist entries
/// (`id`, ticked, label), and its Releases table rows (`id`, status, tags).
#[derive(Clone, Default)]
struct Page {
    properties: BTreeMap<&'static str, Value>,
    entries: Vec<(&'static str, bool, &'static str)>,
    rows: Vec<(&'static str, &'static str, Vec<&'static str>)>,
}

impl Page {
    fn with(&self, name: &'static str, value: Value) -> Self {
        let mut page = self.clone();
        page.properties.insert(name, value);
        page
    }

    fn entries(&self, entries: &[(&'static str, bool, &'static str)]) -> Self {
        Self {
            entries: entries.to_vec(),
            ..self.clone()
        }
    }

    fn rows(&self, rows: &[(&'static str, &'static str, &[&'static str])]) -> Self {
        Self {
            rows: rows
                .iter()
                .map(|(id, status, tags)| (*id, *status, tags.to_vec()))
                .collect(),
            ..self.clone()
        }
    }

    fn stored(&self) -> BTreeMap<Location, Value> {
        let mut stored: BTreeMap<Location, Value> = self
            .properties
            .iter()
            .map(|(name, value)| {
                let (_, _, ty) = PROPERTIES.iter().find(|(named, ..)| named == name).unwrap();
                (
                    Location::property(None, (*name).to_owned()),
                    json!({ "type": ty, "value": value }),
                )
            })
            .collect();
        for (id, checked, label) in &self.entries {
            stored.insert(
                Location::field(entry(id), "checked".to_owned()),
                json!(checked),
            );
            stored.insert(Location::field(entry(id), "label".to_owned()), json!(label));
        }
        for (id, status, tags) in &self.rows {
            stored.insert(
                Location::field(row_id(id), COL_STATUS.to_owned()),
                json!({ "type": "string", "value": status }),
            );
            stored.insert(
                Location::field(row_id(id), COL_TAGS.to_owned()),
                json!({ "type": "list", "item_type": "string", "value": tags }),
            );
        }
        stored
    }

    fn members(&self) -> Vec<BTreeMap<String, Slot>> {
        self.entries
            .iter()
            .map(|(id, ..)| {
                let Handle::Object { fields, .. } = entry_handle(&entry(id)) else {
                    unreachable!()
                };
                fields
            })
            .collect()
    }

    fn row_members(&self) -> Vec<BTreeMap<String, Slot>> {
        let columns = release_columns();
        self.rows
            .iter()
            .map(|(id, ..)| {
                let Handle::Object { fields, .. } = table_row_handle(&row_id(id), &columns) else {
                    unreachable!()
                };
                fields
            })
            .collect()
    }
}

fn entry(id: &str) -> String {
    format!("0190a000-0000-7000-8000-0000000e00{id}")
}

fn row_id(id: &str) -> String {
    format!("0190a000-0000-7000-8000-0000000f00{id}")
}

/// One step: the page before and after a change, or a schedule due.
enum Step {
    Change(Page, Page),
    Due(Page),
}

/// What a step came to, as the proof of concept's report prints it.
fn outcome(automation: &Automation, step: &Step) -> String {
    let lists = |page: &Page| -> Members {
        automation
            .context
            .iter()
            .filter_map(|(name, handle)| match handle {
                Handle::List { block, .. } if block == TASKS => {
                    Some((name.clone(), page.members()))
                }
                Handle::List { block, .. } if block == RELEASES => {
                    Some((name.clone(), page.row_members()))
                }
                _ => None,
            })
            .collect()
    };
    let (after, previous, before, fired) = match step {
        Step::Change(was, is) => {
            let stored = is.stored();
            let old = was.stored();
            let previous: BTreeMap<Location, Option<Value>> = stored
                .keys()
                .chain(old.keys())
                .filter(|location| stored.get(*location) != old.get(*location))
                .map(|location| (location.clone(), old.get(location).cloned()))
                .collect();
            let fired = fired_in(automation, &stored, &previous, &lists(is), &lists(was));
            (is, previous, lists(was), fired)
        }
        Step::Due(page) => (page, BTreeMap::new(), lists(page), Some(Fired::Schedule)),
    };
    let Some(fired) = fired else {
        return "—".to_owned();
    };
    match run_in(
        automation,
        &after.stored(),
        &previous,
        &lists(after),
        &before,
        &fired,
        NOON,
    ) {
        Err(failure) => {
            let problem = &failure.problems[0];
            let message = problem.message.lines().next().unwrap_or_default();
            format!("failed: rule {}: {message}", problem.rule.unwrap_or(0) + 1)
        }
        Ok(Outcome::Rules { rules, .. }) => rules
            .iter()
            .map(|run| match run.skipped {
                Some(condition) => {
                    format!(
                        "rule {} skipped (if {} is false)",
                        run.rule + 1,
                        condition + 1
                    )
                }
                None if run.writes.is_empty() => {
                    format!("rule {} ran, wrote nothing", run.rule + 1)
                }
                None => format!(
                    "rule {} ran: {}",
                    run.rule + 1,
                    run.writes
                        .iter()
                        .map(|write| {
                            let value = write.value.as_ref().map_or(Value::Null, |value| {
                                value.get("value").cloned().unwrap_or_else(|| value.clone())
                            });
                            let place = write.block.as_deref().map_or_else(String::new, |block| {
                                let kind = if block.contains("000f00") {
                                    "row"
                                } else {
                                    "entry"
                                };
                                format!("{kind} {}.", &block[block.len() - 2..])
                            });
                            let property = match write.property.as_str() {
                                COL_STATUS => "Status",
                                COL_TAGS => "Tags",
                                other => other,
                            };
                            format!("{place}{property} = {value}")
                        })
                        .collect::<Vec<_>>()
                        .join("; ")
                ),
            })
            .collect::<Vec<_>>()
            .join(" | "),
        Ok(other) => format!("{other:?}"),
    }
}

struct Case {
    id: &'static str,
    rules: Value,
    steps: Vec<(Step, &'static str)>,
}

fn cases() -> Vec<Case> {
    let open = Page::default()
        .with("Status", json!("Open"))
        .with("Activity", json!("Log"))
        .with("Log", json!([]))
        .entries(&[("01", false, "Write docs"), ("02", false, "Ship")]);
    let one = open.entries(&[("01", true, "Write docs"), ("02", false, "Ship")]);
    let both = open.entries(&[("01", true, "Write docs"), ("02", true, "Ship")]);
    let done = both.with("Status", json!("Done"));
    let added = done.entries(&[
        ("01", true, "Write docs"),
        ("02", true, "Ship"),
        ("03", false, "Hotfix"),
    ]);
    vec![
        // 1. Close when done.
        Case {
            id: "1",
            rules: json!([rule(
                Some("#Tasks.changed"),
                &["#Status != \"Done\" && #Tasks.all(|t| t.checked)"],
                &[write("#Status = `Done`"), write("#Completed = today")]
            )]),
            steps: vec![
                (
                    Step::Change(open.clone(), one.clone()),
                    "rule 1 skipped (if 1 is false)",
                ),
                (
                    Step::Change(one.clone(), both.clone()),
                    "rule 1 ran: Status = \"Done\"; Completed = \"2026-12-03\"",
                ),
                (
                    Step::Change(done.clone(), done.with("Progress", json!(1))),
                    "—",
                ),
            ],
        },
        // 2. Reopen when something new comes in.
        Case {
            id: "2",
            rules: json!([rule(
                Some("#Tasks.changed"),
                &["#Status == \"Done\" && (added(#Tasks) || !#Tasks.all(|t| t.checked))"],
                &[write("#Status = \"In progress\"")]
            )]),
            steps: vec![
                (
                    Step::Change(done.clone(), added.clone()),
                    "rule 1 ran: Status = \"In progress\"",
                ),
                (
                    Step::Change(open.clone(), one.clone()),
                    "rule 1 skipped (if 1 is false)",
                ),
            ],
        },
        // 3. Progress, a formula: it watches the ticks and the entries.
        Case {
            id: "3",
            rules: json!([rule(
                None,
                &[],
                &[write(
                    "#Progress = if #Tasks { #Tasks.count(|t| t.checked) * 100 / #Tasks.count() } else { 0 }"
                )]
            )]),
            steps: vec![
                (
                    Step::Change(open.clone(), one.clone()),
                    "rule 1 ran: Progress = 50",
                ),
                // `if #Tasks` reads only which entries there are, so a
                // label's change runs nothing (DR-0071 decision 7).
                (
                    Step::Change(
                        one.clone(),
                        one.entries(&[("01", true, "Docs v2"), ("02", false, "Ship")]),
                    ),
                    "—",
                ),
                (
                    Step::Change(both, open.entries(&[])),
                    "rule 1 ran: Progress = 0",
                ),
            ],
        },
        // 4. A log of what was added and removed.
        Case {
            id: "4",
            rules: json!([rule(
                Some("#Tasks.added, #Tasks.removed"),
                &[],
                &[write(
                    "#Activity = #Activity + \"\\nAdded: \" + added(#Tasks).map(|t| t.label).join(\", \") + \"\\nRemoved: \" + removed(#Tasks).map(|t| t.label).join(\", \")"
                )]
            )]),
            steps: vec![
                (
                    Step::Change(done.clone(), added.clone()),
                    "rule 1 ran: Activity = \"Log\\nAdded: Hotfix\\nRemoved: \"",
                ),
                (Step::Change(open.clone(), one.clone()), "—"),
            ],
        },
        // 5. Overdue: on its date, and every day at midnight.
        Case {
            id: "5",
            rules: json!([rule(
                Some("#Due.changed, schedule(\"0 0 * * *\")"),
                &["#Due < today && #Status != \"Done\""],
                &[write("#Status = \"Overdue\"")]
            )]),
            steps: vec![
                (
                    Step::Change(open.clone(), open.with("Due", json!("2026-12-24"))),
                    "rule 1 skipped (if 1 is false)",
                ),
                (
                    Step::Due(open.with("Due", json!("2026-12-01"))),
                    "rule 1 ran: Status = \"Overdue\"",
                ),
            ],
        },
        // 8b. Newly ticked, through an item read as it was: an entry the
        // change added was not ticked before (the T1 review, item 3).
        Case {
            id: "8b",
            rules: json!([rule(
                Some("#Tasks.checked.changed"),
                &[],
                &[write(
                    "#Newly = #Tasks.count(|t| t.checked && !old(t.checked))"
                )]
            )]),
            steps: vec![
                (
                    Step::Change(open.clone(), one.clone()),
                    "rule 1 ran: Newly = 1",
                ),
                (
                    Step::Change(
                        one.clone(),
                        one.entries(&[
                            ("01", true, "Write docs"),
                            ("02", false, "Ship"),
                            ("03", true, "Hotfix"),
                        ]),
                    ),
                    "rule 1 ran: Newly = 1",
                ),
            ],
        },
        // 8c. An item that carries what it was is compared, found, made
        // unique, and written as text as it is now (FR-AUTO-221).
        Case {
            id: "8c",
            rules: json!([rule(
                Some("#Tasks.checked.changed"),
                &[],
                &[write(
                    "#Flag = text(#Tasks.unique().count()) \
                     + \" \" + text(#Tasks.has(#{ checked: false, label: \"Same\" })) \
                     + \" \" + text(#Tasks.find(|t| t.label == \"Ship\") == #{ checked: true, label: \"Ship\" }) \
                     + \" \" + text(#Tasks.count(|t| old(t.checked))) \
                     + \" \" + text(#Tasks.find(|t| t.label == \"Ship\"))"
                )]
            )]),
            steps: vec![(
                Step::Change(
                    open.entries(&[
                        ("01", true, "Same"),
                        ("02", false, "Same"),
                        ("03", false, "Ship"),
                    ]),
                    open.entries(&[
                        ("01", false, "Same"),
                        ("02", false, "Same"),
                        ("03", true, "Ship"),
                    ]),
                ),
                r#"rule 1 ran: Flag = "2 true true 1 #{\"checked\": true, \"label\": \"Ship\"}""#,
            )],
        },
        // 8d. A For each's item likewise (FR-AUTO-221), and as it was
        // (FR-AUTO-167).
        Case {
            id: "8d",
            rules: json!([{
                "on": doc("#Tasks.checked.changed"),
                "if": [],
                "then": [{
                    "kind": "for_each",
                    "list": doc("#Tasks"),
                    "item": "t",
                    "then": [{
                        "kind": "set",
                        "target": { "item": { "field": "label" } },
                        "value": "<expression v=\"1\">text(<item field=\"checked\" of=\"old\"/>) \
                                  + &quot; &quot; + text(t == #{ checked: <item field=\"checked\"/>, \
                                  label: <item field=\"label\"/> }) + &quot; &quot; + text(t)</expression>"
                    }]
                }]
            }]),
            steps: vec![(
                Step::Change(open.clone(), one.clone()),
                "rule 1 ran: \
                 entry 01.label = \"false true #{\\\"checked\\\": true, \\\"label\\\": \\\"Write docs\\\"}\"; \
                 entry 02.label = \"false true #{\\\"checked\\\": false, \\\"label\\\": \\\"Ship\\\"}\"",
            )],
        },
        // A For each writes each entry's field.
        Case {
            id: "for each",
            rules: json!([{
                "on": doc("#Status.changed"),
                "if": [doc("#Status == \"Done\"")],
                "then": [{
                    "kind": "for_each",
                    "list": doc("#Tasks"),
                    "item": "t",
                    "then": [{
                        "kind": "set",
                        "target": { "item": { "field": "checked" } },
                        "value": doc("true")
                    }]
                }]
            }]),
            steps: vec![(
                Step::Change(open.clone(), open.with("Status", json!("Done"))),
                "rule 1 ran: entry 01.checked = true; entry 02.checked = true",
            )],
        },
        // 11. Two rules adding to one list both add (FR-AUTO-197), each
        // reading the one snapshot (FR-AUTO-172).
        Case {
            id: "11",
            rules: json!([
                rule(Some("#Tasks.added"), &[], &[write("#Log += `added`")]),
                rule(
                    Some("#Tasks.changed"),
                    &["#Log.count() == 0"],
                    &[write("#Log += `changed`")]
                )
            ]),
            steps: vec![(
                Step::Change(done, added),
                "rule 1 ran: Log = [\"added\"] | rule 2 ran: Log = [\"added\",\"changed\"]",
            )],
        },
        // 7. A morning flag on weekdays, on the server's schedule.
        Case {
            id: "7",
            rules: json!([rule(
                Some("schedule(\"0 9 * * 1-5\")"),
                &[],
                &[write(
                    "#Flag = text(#Tasks.count(|t| !t.checked)) + \" open tasks\""
                )]
            )]),
            steps: vec![(
                Step::Due(one.clone()),
                "rule 1 ran: Flag = \"1 open tasks\"",
            )],
        },
        // 8. Tag rows that become blocked, through edited(#Releases): a row
        // added already Blocked is missed (DR-0071 question 2, FR-AUTO-225).
        Case {
            id: "8",
            rules: json!([{
                "on": doc("#Releases.#ColStatus.changed"),
                "if": [],
                "then": [{
                    "kind": "for_each",
                    "list": doc("edited(#Releases).filter(|r| r.#ColStatus == \"Blocked\" && old(r.#ColStatus) != \"Blocked\")"),
                    "item": "row",
                    "then": [{
                        "kind": "set",
                        "target": { "item": { "column": COL_TAGS } },
                        "value": format!(
                            "<expression v=\"1\"><item column=\"{COL_TAGS}\"/>.append(&quot;blocked&quot;)</expression>"
                        )
                    }]
                }]
            }]),
            steps: vec![
                (
                    Step::Change(
                        open.rows(&[("01", "Open", &[])]),
                        open.rows(&[("01", "Blocked", &[])]),
                    ),
                    "rule 1 ran: row 01.Tags = [\"blocked\"]",
                ),
                (
                    Step::Change(
                        open.rows(&[("01", "Blocked", &["blocked"])]),
                        open.rows(&[("01", "Blocked", &["blocked"]), ("02", "Blocked", &[])]),
                    ),
                    "rule 1 ran, wrote nothing",
                ),
            ],
        },
        // 8 (whole list): through #Releases with old(r.#ColStatus), catches
        // both edited and newly added Blocked rows, using Append on a list
        // column (DR-0071 question 2, FR-AUTO-224, FR-AUTO-225).
        Case {
            id: "8-all",
            rules: json!([{
                "on": doc("#Releases.#ColStatus.changed"),
                "if": [],
                "then": [{
                    "kind": "for_each",
                    "list": doc("#Releases.filter(|r| r.#ColStatus == \"Blocked\" && old(r.#ColStatus) != \"Blocked\")"),
                    "item": "row",
                    "then": [{
                        "kind": "append",
                        "target": { "item": { "column": COL_TAGS } },
                        "value": doc("\"blocked\"")
                    }]
                }]
            }]),
            steps: vec![
                (
                    Step::Change(
                        open.rows(&[("01", "Open", &[])]),
                        open.rows(&[("01", "Blocked", &[])]),
                    ),
                    "rule 1 ran: row 01.Tags = [\"blocked\"]",
                ),
                (
                    Step::Change(
                        open.rows(&[("01", "Blocked", &["blocked"])]),
                        open.rows(&[("01", "Blocked", &["blocked"]), ("02", "Blocked", &[])]),
                    ),
                    "rule 1 ran: row 02.Tags = [\"blocked\"]",
                ),
            ],
        },
        // R11 (settled by DR-0071 Q1 as ALLOWED, FR-AUTO-225): a table's
        // `.added` and `added(#Releases)` trigger and run natively.
        Case {
            id: "R11-allowed",
            rules: json!([rule(
                Some("#Releases.added"),
                &[],
                &[write("#Flag = added(#Releases).#ColStatus.join(\", \")")]
            )]),
            steps: vec![
                (
                    Step::Change(
                        open.rows(&[("01", "Open", &[])]),
                        open.rows(&[("01", "Open", &[]), ("02", "Blocked", &[])]),
                    ),
                    "rule 1 ran: Flag = \"Blocked\"",
                ),
                (
                    Step::Change(
                        open.rows(&[("01", "Open", &[])]),
                        open.rows(&[("01", "Done", &[])]),
                    ),
                    "—",
                ),
            ],
        },
        // Example 6 (a wake-up when a time is reached) waits for DR-0071's
        // package T3b.
        // All or nothing (FR-AUTO-173): the second rule fails, so the
        // run writes nothing, and says which rule and why.
        Case {
            id: "all or nothing",
            rules: json!([
                rule(Some("#Tasks.changed"), &[], &[write("#Status = `Doing`")]),
                rule(
                    Some("#Tasks.checked.changed"),
                    &[],
                    &[write("#Progress = [1].reduce(|a, b| a / 0, 1)")]
                )
            ]),
            steps: vec![(
                Step::Change(open, one),
                "failed: rule 2: Division by zero: 1 / 0",
            )],
        },
    ]
}

/// The proof of concept's refusals the model holds now, each with what
/// its problem says; R11 is allowed since DR-0071 Q1 + DR-0060 stage 3
/// (tested in `cases()` as `R11-allowed`).
fn refusals() -> Vec<(&'static str, Value, &'static str)> {
    let nine: Vec<String> = (0..9)
        .map(|minute| format!("schedule(\"{minute} * * * *\")"))
        .collect();
    vec![
        (
            "R1 old out of scope: the header names two values",
            json!([rule(
                Some("#Status.changed, #Due.changed"),
                &["old(#Status) != #Status"],
                &[write("#Flag = `x`")]
            )]),
            "needs a rule that starts only on",
        ),
        (
            "R2 a header on another page's value",
            json!([rule(
                Some("#Tasks.changed, #Other.changed"),
                &[],
                &[write("#Flag = `x`")]
            )]),
            "only on values of its own page",
        ),
        (
            "R3 mixed modes",
            json!([
                rule(Some("#Tasks.changed"), &[], &[write("#Flag = `x`")]),
                rule(None, &[], &[write("#Progress = 1")])
            ]),
            "no header beside",
        ),
        (
            "R4 a schedule outside a header",
            json!([rule(
                None,
                &[],
                &[write(
                    "#Flag = if schedule(\"0 9 * * *\") { `a` } else { `b` }"
                )]
            )]),
            "",
        ),
        (
            "R5 a schedule in the header puts the change's parts out of scope",
            json!([rule(
                Some("#Tasks.changed, every(time.hour)"),
                &["added(#Tasks)"],
                &[write("#Flag = `x`")]
            )]),
            "needs a rule that starts only on",
        ),
        (
            "R6 old of an added entry",
            json!([rule(
                Some("#Tasks.added"),
                &[],
                &[write(
                    "#Flag = added(#Tasks).map(|e| old(e.label)).join(\", \")"
                )]
            )]),
            "",
        ),
        (
            "R7 a formula with old",
            json!([rule(
                None,
                &[],
                &[write(
                    "#Flag = if #Status != old(#Status) { `moved` } else { #Flag }"
                )]
            )]),
            "",
        ),
        (
            "R8 writing a removed table row's cell",
            json!([{
                "on": doc("#Releases.removed"),
                "if": [],
                "then": [{
                    "kind": "for_each",
                    "list": doc("removed(#Releases)"),
                    "item": "row",
                    "then": [{
                        "kind": "set",
                        "target": { "item": { "column": COL_STATUS } },
                        "value": doc("\"Archived\"")
                    }]
                }]
            }]),
            "are gone: their fields are read, never written",
        ),
        (
            "R9 a header's event written as a list's member",
            json!([rule(
                Some("#Tasks.changed"),
                &["#Tasks.added"],
                &[write("#Flag = `x`")]
            )]),
            "",
        ),
        (
            "R10 nine events in one header",
            json!([rule(Some(&nine.join(", ")), &[], &[write("#Flag = `x`")])]),
            "at most 8 events",
        ),
        (
            "R12 an empty header",
            json!([rule(Some(" "), &[], &[write("#Flag = `x`")])]),
            "at least one event",
        ),
        (
            "R13 a formula with an IF list",
            json!([rule(
                None,
                &["#Tasks"],
                &[write("#Progress = #Tasks.count()")]
            )]),
            "inside the value",
        ),
        (
            "R14 a formula that adds to a list",
            json!([rule(None, &[], &[write("#Log += `again`")])]),
            "adding to a list is a rule's",
        ),
    ]
}

// FR-AUTO-151–FR-AUTO-157, FR-AUTO-162, FR-AUTO-168, FR-AUTO-182: the
// proof of concept's refusals, each refused saying why.
#[test]
fn the_proof_of_concepts_refusals_are_refused() {
    let mut failures = Vec::new();
    for (id, rules, says) in refusals() {
        let stored = json!({ "name": id, "rules": rules });
        let problems = parse_with(&stored, DOC, &lookup).map_or_else(
            |error| vec![error],
            |automation| {
                analyze(&automation)
                    .err()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|problem| problem.message)
                    .collect()
            },
        );
        if problems.is_empty() || !problems.iter().any(|message| message.contains(says)) {
            failures.push(format!("{id}: {problems:?}"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

// FR-AUTO-158, FR-AUTO-163–FR-AUTO-165, FR-AUTO-167, FR-AUTO-171–
// FR-AUTO-173, FR-AUTO-183, FR-AUTO-197, FR-AUTO-202, FR-AUTO-221
#[test]
fn the_worked_examples_come_to_what_the_design_says() {
    let mut failures = Vec::new();
    for case in cases() {
        let stored = json!({ "name": case.id, "rules": case.rules });
        let automation = match parse_with(&stored, DOC, &lookup) {
            Ok(automation) => automation,
            Err(error) => {
                failures.push(format!("{}: not read: {error}", case.id));
                continue;
            }
        };
        if let Err(problems) = analyze(&automation) {
            failures.push(format!("{}: refused: {problems:?}", case.id));
            continue;
        }
        for (number, (step, expected)) in case.steps.iter().enumerate() {
            let got = outcome(&automation, step);
            if got != *expected {
                failures.push(format!(
                    "{} step {}: expected {expected:?}, got {got:?}",
                    case.id,
                    number + 1
                ));
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

// FR-AUTO-222, FR-AUTO-042, FR-AUTO-122, FR-AUTO-123, FR-AUTO-198
// (DR-0074 package P2d): unloaded properties of another page are typed
// as any for reads and writes, count toward MAX_HANDLES and documents,
// keep raw ids out of analysis.writes, enforce FR-AUTO-198 and
// FR-AUTO-042, never admit blocks/fields of another page, and report
// missing once the lookup says Lookup::Gone.
#[test]
fn other_page_properties_are_unloaded_reads_and_writes_and_checked_when_gone() {
    use planrs_richtext::expression::ValueAt;

    let other = "0190a000-0000-7000-8000-00000000f001";
    let ready = "0190a000-0000-7000-8000-00000000f0a1";
    let log = "0190a000-0000-7000-8000-00000000f0a2";
    let their_ready = format!("<value doc=\"{other}\" property=\"{ready}\"/>");
    let unloaded_lookup = |value: &planrs_richtext::expression::ValueNode| {
        if value.doc == DOC {
            lookup(value)
        } else {
            Lookup::Unloaded
        }
    };

    // Read + Set + Append targeting another page's unloaded properties.
    let stored = json!({
        "name": "Sync other",
        "rules": [{
            "on": doc("#Status.changed"),
            "if": [format!("<expression v=\"1\">{their_ready} == true</expression>")],
            "then": [
                {
                    "kind": "set",
                    "target": { "value": { "doc": other, "property": ready } },
                    "value": doc("false"),
                },
                {
                    "kind": "append",
                    "target": { "value": { "doc": other, "property": log } },
                    "value": doc("#Status"),
                },
            ],
        }],
    });
    let automation = parse_with(&stored, DOC, &unloaded_lookup).unwrap();
    assert!(automation.uses_other_documents());
    let analysis = analyze(&automation).unwrap();
    assert!(analysis.documents.contains(other));
    assert!(analysis.writes.is_empty(), "{:?}", analysis.writes);

    // Once the other page was read and lacks the property (Lookup::Gone),
    // both read and write target are refused as missing (FR-AUTO-123).
    let gone = parse_with(&stored, DOC, &|value| {
        if value.doc == DOC {
            lookup(value)
        } else {
            Lookup::Gone
        }
    })
    .unwrap();
    assert!(!gone.uses_other_documents());
    let problems = analyze(&gone).unwrap_err();
    assert!(
        problems
            .iter()
            .any(|problem| problem.part == Part::Condition(0)),
        "{problems:?}"
    );
    assert!(
        problems
            .iter()
            .any(|problem| problem.part == Part::Action(0)
                && problem.message.contains("a missing value")),
        "{problems:?}"
    );

    // FR-AUTO-198: two rules setting the same unloaded other-page property.
    let duplicate = json!({
        "name": "Two writes",
        "rules": [
            {
                "on": doc("#Status.changed"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": other, "property": ready } },
                    "value": doc("true"),
                }],
            },
            {
                "on": doc("#Status.changed"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": other, "property": ready } },
                    "value": doc("false"),
                }],
            },
        ],
    });
    let dup_auto = parse_with(&duplicate, DOC, &unloaded_lookup).unwrap();
    let dup_problems = analyze(&dup_auto).unwrap_err();
    assert!(
        dup_problems
            .iter()
            .any(|problem| problem.rule == Some(1) && problem.message.contains("rule 1 writes")),
        "{dup_problems:?}"
    );

    // Blocks and entry fields on another page are never unloaded properties.
    let other_block =
        format!("<value block=\"0190a000-0000-7000-8000-00000000b001\" doc=\"{other}\"/>");
    let block_rule = json!({
        "name": "Other block",
        "rules": [{
            "on": doc("#Status.changed"),
            "if": [format!("<expression v=\"1\">{other_block}.count() > 0</expression>")],
            "then": [write("#Progress = 1")],
        }],
    });
    let block_auto = parse_with(&block_rule, DOC, &unloaded_lookup).unwrap();
    assert!(block_auto.other_page_values.is_empty());
    assert!(analyze(&block_auto).is_err());

    // FR-AUTO-042: scheduled rule naming another page's property is refused
    // whether unloaded or already known missing.
    let scheduled = json!({
        "name": "Morning sync",
        "rules": [{
            "on": doc("schedule(\"0 9 * * *\")"),
            "if": [],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": other, "property": ready } },
                "value": doc("true"),
            }],
        }],
    });
    for missing in [false, true] {
        let sched_auto = parse_with(&scheduled, DOC, &|value| {
            if value.doc == DOC {
                lookup(value)
            } else if missing {
                Lookup::Gone
            } else {
                Lookup::Unloaded
            }
        })
        .unwrap();
        let errs = analyze(&sched_auto).unwrap_err();
        assert!(
            errs.iter()
                .any(|problem| problem.message.contains("a schedule can use only")),
            "missing={missing}: {errs:?}"
        );
    }

    // FR-AUTO-122: MAX_HANDLES counts own + unloaded other-page values together.
    let conditions: Vec<String> = (0..=MAX_HANDLES)
        .map(|i| {
            format!(
                "<expression v=\"1\"><value doc=\"{other}\" property=\"0190a000-0000-7000-8000-00000000{:04x}\"/> == 1</expression>",
                i + 1
            )
        })
        .collect();
    let too_many = json!({
        "name": "Too many",
        "rules": [{
            "on": doc("#Status.changed"),
            "if": conditions,
            "then": [write("#Progress = 1")],
        }],
    });
    let capped = parse_with(&too_many, DOC, &|value| {
        if value.doc != DOC && matches!(value.at, ValueAt::Property { .. }) {
            Lookup::Unloaded
        } else {
            lookup(value)
        }
    })
    .unwrap();
    let cap_errs = analyze(&capped).unwrap_err();
    assert!(
        cap_errs
            .iter()
            .any(|problem| problem.message.contains("holds at most 32 values")),
        "{cap_errs:?}"
    );
}

// FR-AUTO-043, FR-AUTO-231: optional bounded `ui` layout metadata on stored shape-2 rules
// is parsed, validated, preserved across page duplication (`rewrite_ids`), and strictly
// ignored by check, analysis, listing, and run.
#[test]
fn rules_ui_layout_is_bounded_and_ignored_by_check_and_run() {
    const DOC: &str = "0190a000-0000-7000-8000-000000000001";
    const COPY: &str = "0190a000-0000-7000-8000-000000000002";
    const STATUS: &str = "0190a000-0000-7000-8000-000000000010";
    const PROGRESS: &str = "0190a000-0000-7000-8000-000000000011";

    let lookup = |value: &planrs_richtext::expression::ValueNode| {
        use planrs_richtext::expression::ValueAt;
        if value.doc != DOC {
            return Lookup::Gone;
        }
        match &value.at {
            ValueAt::Property { property } if property == STATUS => Lookup::Found(property_handle(
                "Status",
                None,
                &json!({ "type": "string", "value": "Open" }),
            )),
            ValueAt::Property { property } if property == PROGRESS => Lookup::Found(
                property_handle("Progress", None, &json!({ "type": "integer", "value": 0 })),
            ),
            _ => Lookup::Gone,
        }
    };

    let base = json!({
        "name": "Mark done",
        "rules": [{
            "on": format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/>.changed</expression>"),
            "if": [format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/> == \"Done\"</expression>")],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": DOC, "property": PROGRESS } },
                "value": "<expression v=\"1\">100</expression>",
            }],
        }],
    });

    let mut with_ui = base.clone();
    with_ui["ui"] = json!({
        "nodes": {
            "r0:trigger": { "x": 48.0, "y": 48.0 },
            "r0:cond:0": { "x": 400.5, "y": 64.0 },
            "r0:act:0": { "x": 760, "y": -0.0 },
        }
    });

    let plain = parse_with(&base, DOC, &lookup).unwrap();
    let laid_out = parse_with(&with_ui, DOC, &lookup).unwrap();
    assert_eq!(plain.ui, None);
    let parsed_ui = laid_out.ui.as_ref().expect("ui parsed");
    assert_eq!(parsed_ui.nodes.len(), 3);
    assert_eq!(
        parsed_ui.nodes.get("r0:act:0"),
        Some(&NodePosition { x: 760.0, y: 0.0 })
    );

    // Analysis, listing, and run result are identical with or without `ui` (FR-AUTO-043).
    assert_eq!(analyze(&plain).unwrap(), analyze(&laid_out).unwrap());
    assert_eq!(listing(&plain), listing(&laid_out));
    let now = BTreeMap::from([
        (Location::property(None, "Status".to_owned()), json!("Done")),
        (Location::property(None, "Progress".to_owned()), json!(0)),
    ]);
    let before = BTreeMap::from([(
        Location::property(None, "Status".to_owned()),
        Some(json!("Open")),
    )]);
    let trigger = Fired::Rules { rules: vec![0] };
    let out_plain = run(&plain, &now, &before, &trigger, 0);
    let out_ui = run(&laid_out, &now, &before, &trigger, 0);
    assert_eq!(out_plain, out_ui);
    assert!(matches!(out_ui, Ok(Outcome::Rules { .. })), "{out_ui:?}");

    // FR-AUTO-129: page duplication preserves `ui` intact while rewriting doc ids in rules.
    let ids = BTreeMap::from([(DOC.to_owned(), COPY.to_owned())]);
    let duplicated = rewrite_ids(&with_ui, &ids);
    assert_eq!(duplicated["ui"], with_ui["ui"]);
    assert!(
        duplicated["rules"][0]["on"]
            .as_str()
            .unwrap()
            .contains(COPY)
    );

    // Bounds & strictness: unknown fields in `ui` => Newer; out-of-range / too many / empty key => Damaged.
    let mut unknown_ui = base.clone();
    unknown_ui["ui"] = json!({ "nodes": {}, "zoom": 1.5 });
    let err = unread(&unknown_ui).expect("unknown ui field rejected");
    assert_eq!(err.why, planrs_richtext::expression::NotUnderstood::Newer);

    let mut bad_coord = base.clone();
    bad_coord["ui"] = json!({ "nodes": { "r0:trigger": { "x": 200_000.0, "y": 0.0 } } });
    let err = unread(&bad_coord).expect("out-of-range coord rejected");
    assert_eq!(err.why, planrs_richtext::expression::NotUnderstood::Damaged);

    let mut empty_key = base.clone();
    empty_key["ui"] = json!({ "nodes": { "   ": { "x": 0.0, "y": 0.0 } } });
    let err = unread(&empty_key).expect("empty node key rejected");
    assert_eq!(err.why, planrs_richtext::expression::NotUnderstood::Damaged);

    let mut long_key = base.clone();
    long_key["ui"] =
        json!({ "nodes": { "x".repeat(MAX_UI_NODE_KEY_BYTES + 1): { "x": 0.0, "y": 0.0 } } });
    let err = unread(&long_key).expect("overlong node key rejected");
    assert_eq!(err.why, planrs_richtext::expression::NotUnderstood::Damaged);

    let mut nul_key = base.clone();
    nul_key["ui"] = json!({ "nodes": { "r0:trigger\0bad": { "x": 0.0, "y": 0.0 } } });
    let err = unread(&nul_key).expect("NUL node key rejected");
    assert_eq!(err.why, planrs_richtext::expression::NotUnderstood::Damaged);

    let mut too_many_nodes = base;
    let nodes: serde_json::Map<String, Value> = (0..=MAX_UI_NODES)
        .map(|i| (format!("n{i}"), json!({ "x": i, "y": 0.0 })))
        .collect();
    too_many_nodes["ui"] = json!({ "nodes": nodes });
    let err = unread(&too_many_nodes).expect("too many ui nodes rejected");
    assert_eq!(err.why, planrs_richtext::expression::NotUnderstood::Damaged);
}

// FR-AUTO-043, FR-AUTO-129, FR-AUTO-237: bounded `flow` graph document on stored shape-2 rules
// is parsed, validated, rewritten across page duplication (`rewrite_ids`), and strictly ignored
// by check, analysis, listing, and run.
#[test]
fn rules_flow_graph_is_bounded_rewritten_and_ignored_by_check_and_run() {
    const DOC: &str = "0190a000-0000-7000-8000-000000000001";
    const COPY: &str = "0190a000-0000-7000-8000-000000000002";
    const STATUS: &str = "0190a000-0000-7000-8000-000000000010";
    const PROGRESS: &str = "0190a000-0000-7000-8000-000000000011";

    let lookup = |value: &planrs_richtext::expression::ValueNode| {
        use planrs_richtext::expression::ValueAt;
        if value.doc != DOC {
            return Lookup::Gone;
        }
        match &value.at {
            ValueAt::Property { property } if property == STATUS => Lookup::Found(property_handle(
                "Status",
                None,
                &json!({ "type": "string", "value": "Open" }),
            )),
            ValueAt::Property { property } if property == PROGRESS => Lookup::Found(
                property_handle("Progress", None, &json!({ "type": "integer", "value": 0 })),
            ),
            _ => Lookup::Gone,
        }
    };

    let base = json!({
        "name": "Mark done",
        "rules": [{
            "on": format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/>.changed</expression>"),
            "if": [format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/> == \"Done\"</expression>")],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": DOC, "property": PROGRESS } },
                "value": "<expression v=\"1\">100</expression>",
            }],
        }],
    });

    let mut with_flow = base.clone();
    with_flow["flow"] = json!({
        "v": 1,
        "mode": "rules",
        "nodes": [
            {
                "id": "n1",
                "kind": "trigger",
                "pos": { "x": 40, "y": 40 },
                "data": { "events": [{ "kind": "value", "attrs": { "doc": DOC, "property": STATUS }, "event": "changed" }] }
            },
            {
                "id": "n2",
                "kind": "value_source",
                "pos": { "x": 40, "y": 160 },
                "data": { "ref": { "kind": "page_value", "attrs": { "doc": DOC, "property": STATUS } } }
            },
            {
                "id": "n3",
                "kind": "condition",
                "pos": { "x": 340, "y": 160 },
                "data": { "mode": "compare", "operator": "eq", "right": { "kind": "literal", "valueType": "string", "value": "Done" }, "exprXml": format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/> == \"Done\"</expression>") }
            },
            {
                "id": "n4",
                "kind": "set",
                "pos": { "x": 680, "y": -0.0 },
                "data": { "target": { "doc": DOC, "property": PROGRESS }, "value": { "kind": "literal", "valueType": "integer", "value": 100 } }
            },
            {
                "id": "n5",
                "kind": "value_source",
                "pos": { "x": 40, "y": 300 },
                "data": { "ref": { "kind": "clock", "which": "today" } }
            }
        ],
        "edges": [
            { "id": "e1", "kind": "exec", "fromNodeId": "n1", "fromPortId": "exec", "toNodeId": "n4", "toPortId": "exec" },
            { "id": "e2", "kind": "data", "fromNodeId": "n2", "fromPortId": "out", "toNodeId": "n3", "toPortId": "left" },
            { "id": "e3", "kind": "bool", "fromNodeId": "n3", "fromPortId": "out", "toNodeId": "n4", "toPortId": "gate" }
        ]
    });

    let plain = parse_with(&base, DOC, &lookup).unwrap();
    let graphed = parse_with(&with_flow, DOC, &lookup).unwrap();
    assert_eq!(plain.flow, None);
    let parsed_flow = graphed.flow.as_ref().expect("flow parsed");
    assert_eq!(parsed_flow.v, 1);
    assert_eq!(parsed_flow.nodes.len(), 5);
    assert_eq!(parsed_flow.edges.len(), 3);
    assert_eq!(parsed_flow.nodes[3].pos, NodePosition { x: 680.0, y: 0.0 });

    // Analysis, listing, and run result are identical with or without `flow` (FR-AUTO-043).
    assert_eq!(analyze(&plain).unwrap(), analyze(&graphed).unwrap());
    assert_eq!(listing(&plain), listing(&graphed));
    let now = BTreeMap::from([
        (Location::property(None, "Status".to_owned()), json!("Done")),
        (Location::property(None, "Progress".to_owned()), json!(0)),
    ]);
    let before = BTreeMap::from([(
        Location::property(None, "Status".to_owned()),
        Some(json!("Open")),
    )]);
    let trigger = Fired::Rules { rules: vec![0] };
    assert_eq!(
        run(&plain, &now, &before, &trigger, 0),
        run(&graphed, &now, &before, &trigger, 0)
    );

    // FR-AUTO-129: page duplication rewrites `doc` and `row` UUIDs inside `flow` nodes AND XML strings!
    let row = "0190a000-0000-7000-8000-000000000088";
    let row_copy = "0190a000-0000-7000-8000-000000000089";
    let mut with_row_flow = with_flow.clone();
    with_row_flow["flow"]["nodes"][1]["data"]["ref"]["attrs"]["row"] = json!(row);
    let ids = BTreeMap::from([
        (DOC.to_owned(), COPY.to_owned()),
        (row.to_owned(), row_copy.to_owned()),
    ]);
    let duplicated = rewrite_ids(&with_row_flow, &ids);
    let dup_flow = &duplicated["flow"];
    assert_eq!(
        dup_flow["nodes"][0]["data"]["events"][0]["attrs"]["doc"],
        COPY
    );
    assert_eq!(dup_flow["nodes"][1]["data"]["ref"]["attrs"]["doc"], COPY);
    assert_eq!(
        dup_flow["nodes"][1]["data"]["ref"]["attrs"]["row"],
        row_copy
    );
    assert!(
        dup_flow["nodes"][2]["data"]["exprXml"]
            .as_str()
            .unwrap()
            .contains(COPY)
    );
    assert_eq!(dup_flow["nodes"][3]["data"]["target"]["doc"], COPY);

    // Strictness: unknown version / unknown field (root, node, edge) / unknown edge kind => Newer.
    let mut newer_v = with_flow.clone();
    newer_v["flow"]["v"] = json!(2);
    assert_eq!(
        unread(&newer_v).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Newer
    );

    let mut unknown_field = with_flow.clone();
    unknown_field["flow"]["extra"] = json!(true);
    assert_eq!(
        unread(&unknown_field).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Newer
    );

    let mut unknown_node_field = with_flow.clone();
    unknown_node_field["flow"]["nodes"][0]["future"] = json!(1);
    assert_eq!(
        unread(&unknown_node_field).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Newer
    );

    let mut unknown_edge_field = with_flow.clone();
    unknown_edge_field["flow"]["edges"][0]["future"] = json!(1);
    assert_eq!(
        unread(&unknown_edge_field).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Newer
    );

    let mut unknown_edge_kind = with_flow.clone();
    unknown_edge_kind["flow"]["edges"][0]["kind"] = json!("stream");
    assert_eq!(
        unread(&unknown_edge_kind).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Newer
    );

    // Bounds & integrity: dangling edge / self-loop / bad parentLoopId / duplicate ids / NUL key /
    // out-of-range coord / too many nodes / too many edges / > 256 KiB payload => Damaged.
    let mut dangling = with_flow.clone();
    dangling["flow"]["edges"][0]["toNodeId"] = json!("missing");
    assert_eq!(
        unread(&dangling).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );

    let mut self_loop = with_flow.clone();
    self_loop["flow"]["edges"][0]["toNodeId"] = json!("n1");
    assert_eq!(
        unread(&self_loop).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );

    let mut non_loop_parent = with_flow.clone();
    non_loop_parent["flow"]["nodes"][3]["parentLoopId"] = json!("n1");
    assert_eq!(
        unread(&non_loop_parent).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );

    let mut dup_node = with_flow.clone();
    dup_node["flow"]["nodes"][1]["id"] = json!("n1");
    assert_eq!(
        unread(&dup_node).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );

    let mut dup_edge = with_flow.clone();
    dup_edge["flow"]["edges"][1]["id"] = json!("e1");
    assert_eq!(
        unread(&dup_edge).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );

    let mut nul_key = with_flow.clone();
    nul_key["flow"]["nodes"][0]["id"] = json!("n1\0bad");
    assert_eq!(
        unread(&nul_key).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );

    let mut bad_coord = with_flow.clone();
    bad_coord["flow"]["nodes"][0]["pos"]["x"] = json!(200_000.0);
    assert_eq!(
        unread(&bad_coord).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );

    let mut too_many = base.clone();
    let nodes: Vec<_> = (0..=MAX_FLOW_NODES)
        .map(|i| json!({ "id": format!("n{i}"), "kind": "trigger", "pos": { "x": 0, "y": 0 }, "data": {} }))
        .collect();
    too_many["flow"] = json!({ "v": 1, "mode": "rules", "nodes": nodes, "edges": [] });
    assert_eq!(
        unread(&too_many).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );

    let mut too_many_edges = base.clone();
    let edges: Vec<_> = (0..=MAX_FLOW_EDGES)
        .map(|i| {
            json!({
                "id": format!("e{i}"),
                "kind": "exec",
                "fromNodeId": "n1",
                "fromPortId": "exec",
                "toNodeId": "n2",
                "toPortId": "exec"
            })
        })
        .collect();
    too_many_edges["flow"] = json!({
        "v": 1,
        "mode": "rules",
        "nodes": [
            { "id": "n1", "kind": "trigger", "pos": { "x": 0, "y": 0 }, "data": {} },
            { "id": "n2", "kind": "set", "pos": { "x": 200, "y": 0 }, "data": {} }
        ],
        "edges": edges
    });
    assert_eq!(
        unread(&too_many_edges).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );

    let mut oversized = base;
    let big_str = "x".repeat(MAX_FLOW_JSON_BYTES + 128);
    oversized["flow"] = json!({
        "v": 1,
        "mode": "rules",
        "nodes": [
            { "id": "n1", "kind": "trigger", "pos": { "x": 0, "y": 0 }, "data": { "pad": big_str } }
        ],
        "edges": []
    });
    assert_eq!(
        unread(&oversized).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );
}

// FR-AUTO-254, FR-AUTO-261, FR-AUTO-262, FR-AUTO-265: StoredFlowGraph accepts
// recursive `map_list` blocks up to MAX_FLOW_NESTING_DEPTH with `loop_start`,
// `map_input`, transform, and `loop_end` children referencing `parentLoopId`,
// round-trips cleanly through JSON, and rejects retired `for_each` nodes,
// cyclic `parentLoopId` chains, nesting depth > 6, orphan start/end/input
// nodes, and children pointing `parentLoopId` at a non-map node.
#[test]
fn rules_flow_graph_accepts_nested_map_list_and_rejects_retired_or_invalid_nesting() {
    const DOC: &str = "0190a000-0000-7000-8000-000000000001";
    const TAGS: &str = "0190a000-0000-7000-8000-000000000010";
    const UPPER_TAGS: &str = "0190a000-0000-7000-8000-000000000011";

    let lookup = |value: &planrs_richtext::expression::ValueNode| {
        use planrs_richtext::expression::ValueAt;
        if value.doc != DOC {
            return Lookup::Gone;
        }
        match &value.at {
            ValueAt::Property { property } if property == TAGS => Lookup::Found(property_handle(
                "Tags",
                None,
                &json!({ "type": "list", "item_type": "string", "value": ["alpha", "beta"] }),
            )),
            ValueAt::Property { property } if property == UPPER_TAGS => {
                Lookup::Found(property_handle(
                    "UpperTags",
                    None,
                    &json!({ "type": "list", "item_type": "string", "value": [] }),
                ))
            }
            _ => Lookup::Gone,
        }
    };

    let valid = json!({
        "name": "Uppercase tags",
        "rules": [{
            "on": format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{TAGS}\"/>.changed</expression>"),
            "if": [],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": DOC, "property": UPPER_TAGS } },
                "value": format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{TAGS}\"/>.map(|item| item.upper())</expression>"),
            }],
        }],
        "flow": {
            "v": 1,
            "mode": "rules",
            "nodes": [
                {
                    "id": "n1",
                    "kind": "trigger",
                    "pos": { "x": 40, "y": 40 },
                    "data": { "events": [{ "kind": "value", "attrs": { "doc": DOC, "property": TAGS }, "event": "changed" }] }
                },
                {
                    "id": "n2",
                    "kind": "value_source",
                    "pos": { "x": 40, "y": 160 },
                    "data": { "ref": { "kind": "page_value", "attrs": { "doc": DOC, "property": TAGS } } }
                },
                {
                    "id": "m1",
                    "kind": "map_list",
                    "pos": { "x": 300, "y": 140 },
                    "data": {
                        "itemName": "item",
                        "bodyNodeIds": ["m1_tx"],
                        "passInputs": [{ "id": "p1", "key": "prefix" }]
                    }
                },
                {
                    "id": "m1_start",
                    "kind": "loop_start",
                    "pos": { "x": 40, "y": 80 },
                    "parentLoopId": "m1",
                    "data": {}
                },
                {
                    "id": "m1_in1",
                    "kind": "map_input",
                    "pos": { "x": 40, "y": 240 },
                    "parentLoopId": "m1",
                    "data": { "inputId": "p1" }
                },
                {
                    "id": "m1_tx",
                    "kind": "transform",
                    "pos": { "x": 320, "y": 80 },
                    "parentLoopId": "m1",
                    "data": { "config": { "kind": "string_op", "op": "upper" } }
                },
                {
                    "id": "m1_end",
                    "kind": "loop_end",
                    "pos": { "x": 600, "y": 80 },
                    "parentLoopId": "m1",
                    "data": {}
                },
                {
                    "id": "n_set",
                    "kind": "set",
                    "pos": { "x": 620, "y": 140 },
                    "data": { "target": { "doc": DOC, "property": UPPER_TAGS } }
                }
            ],
            "edges": [
                { "id": "e1", "kind": "exec", "fromNodeId": "n1", "fromPortId": "exec", "toNodeId": "n_set", "toPortId": "exec" },
                { "id": "e2", "kind": "data", "fromNodeId": "n2", "fromPortId": "out", "toNodeId": "m1", "toPortId": "list" },
                { "id": "e3", "kind": "data", "fromNodeId": "m1_start", "fromPortId": "item", "toNodeId": "m1_tx", "toPortId": "input" },
                { "id": "e4", "kind": "data", "fromNodeId": "m1_tx", "fromPortId": "out", "toNodeId": "m1_end", "toPortId": "result" },
                { "id": "e5", "kind": "data", "fromNodeId": "m1", "fromPortId": "out", "toNodeId": "n_set", "toPortId": "value" }
            ]
        }
    });

    let parsed = parse_with(&valid, DOC, &lookup).unwrap();
    let parsed_flow = parsed.flow.as_ref().expect("map_list flow parsed");
    assert_eq!(parsed_flow.nodes.len(), 8);
    assert_eq!(parsed_flow.nodes[2].kind, "map_list");
    assert_eq!(parsed_flow.nodes[4].kind, "map_input");
    assert_eq!(parsed_flow.nodes[4].parent_loop_id.as_deref(), Some("m1"));
    analyze(&parsed).unwrap();

    // JSON round-trip preserves map_list, map_input, and parentLoopId links identically.
    let mut roundtrip = valid.clone();
    roundtrip["flow"] = serde_json::to_value(parsed_flow).unwrap();
    let reparsed = parse_with(&roundtrip, DOC, &lookup).unwrap();
    assert_eq!(reparsed.flow.as_ref(), Some(parsed_flow));

    // FR-AUTO-261: Recursive map_list inside map_list up to depth 6 succeeds.
    let mut deep = valid.clone();
    let nodes = deep["flow"]["nodes"].as_array_mut().unwrap();
    for depth in 2..=6 {
        let id = format!("m{depth}");
        let parent = format!("m{}", depth - 1);
        nodes.push(json!({
            "id": id,
            "kind": "map_list",
            "pos": { "x": 320, "y": 240 },
            "parentLoopId": parent,
            "data": { "itemName": format!("item{depth}"), "bodyNodeIds": [] }
        }));
    }
    assert!(parse_with(&deep, DOC, &lookup).is_ok());

    // Depth 7 exceeds MAX_FLOW_NESTING_DEPTH and fails validation.
    let mut too_deep = deep;
    too_deep["flow"]["nodes"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "id": "m7",
            "kind": "map_list",
            "pos": { "x": 320, "y": 240 },
            "parentLoopId": "m6",
            "data": {}
        }));
    assert_eq!(
        unread(&too_deep).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );

    // Cyclic parentLoopId chain (m1 -> m2 -> m1) fails validation.
    let mut cyclic = valid.clone();
    cyclic["flow"]["nodes"][2]["parentLoopId"] = json!("m2");
    cyclic["flow"]["nodes"].as_array_mut().unwrap().push(json!({
        "id": "m2",
        "kind": "map_list",
        "pos": { "x": 320, "y": 240 },
        "parentLoopId": "m1",
        "data": {}
    }));
    assert_eq!(
        unread(&cyclic).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );

    // FR-AUTO-265: Retired `for_each` flow node fails validation.
    let mut with_for_each = valid.clone();
    with_for_each["flow"]["nodes"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "id": "l1",
            "kind": "for_each",
            "pos": { "x": 300, "y": 420 },
            "data": {}
        }));
    assert_eq!(
        unread(&with_for_each).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );

    // Orphan map_input without parentLoopId fails validation.
    let mut orphan_input = valid.clone();
    orphan_input["flow"]["nodes"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "id": "orphan_in",
            "kind": "map_input",
            "pos": { "x": 40, "y": 40 },
            "data": { "inputId": "p1" }
        }));
    assert_eq!(
        unread(&orphan_input).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );

    // Child node pointing parentLoopId at a non-map node fails validation.
    let mut non_map_parent = valid;
    non_map_parent["flow"]["nodes"][5]["parentLoopId"] = json!("n2");
    assert_eq!(
        unread(&non_map_parent).unwrap().why,
        planrs_richtext::expression::NotUnderstood::Damaged
    );
}

// FR-AUTO-264 (DR-0087): `Set` targeting an own-page table typechecks against the
// table's row record list type, allows same-rule in-place replacement (including
// conditional `if` inside `.map(...)`), records all column + membership writes,
// emits `Write::replace_table`, accepts `[]`/`()`, and refuses incompatible shapes.
#[test]
fn whole_table_set_checks_and_emits_replace_table_writes() {
    const PAGE: &str = "0190a000-0000-7000-8000-000000000001";
    const TABLE: &str = "0190a000-0000-7000-8000-000000000020";
    const COL_TITLE: &str = "0190a000-0000-7000-8000-000000000021";
    const COL_SCORE: &str = "0190a000-0000-7000-8000-000000000022";
    const PROP_TRIGGER: &str = "0190a000-0000-7000-8000-000000000023";

    let col_title_key = format!("v_col_{}", COL_TITLE.replace('-', "_"));
    let col_score_key = format!("v_col_{}", COL_SCORE.replace('-', "_"));
    let table_handle = Handle::List {
        block: TABLE.to_owned(),
        in_page: true,
        fields: BTreeMap::from([
            (
                col_title_key.clone(),
                Slot {
                    name: COL_TITLE.to_owned(),
                    document: None,
                    block: None,
                    path: Vec::new(),
                    value_type: Some(ValueType::String),
                    item_type: None,
                    typed: true,
                },
            ),
            (
                col_score_key.clone(),
                Slot {
                    name: COL_SCORE.to_owned(),
                    document: None,
                    block: None,
                    path: Vec::new(),
                    value_type: Some(ValueType::Integer),
                    item_type: None,
                    typed: true,
                },
            ),
        ]),
        source: Some(json!({
            "kind": "table",
            "label": "Scores",
            "fields": {
                col_title_key.clone(): "Title",
                col_score_key.clone(): "Score"
            }
        })),
    };
    let lookup = |value: &planrs_richtext::expression::ValueNode| {
        use planrs_richtext::expression::ValueAt;
        if value.doc != PAGE {
            return Lookup::Gone;
        }
        match &value.at {
            ValueAt::Block { block } if block == TABLE => Lookup::Found(table_handle.clone()),
            ValueAt::Property { property } if property == PROP_TRIGGER => Lookup::Found(
                property_handle("Boost", None, &json!({ "type": "boolean", "value": true })),
            ),
            _ => Lookup::Gone,
        }
    };

    let mut auto = model::read_rules(&json!({
        "name": "Double low scores",
        "rules": [{
            "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{TABLE}\"/>.changed</expression>"),
            "if": [],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE, "block": TABLE } },
                "value": format!(
                    "<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{TABLE}\"/>.map(|row| if row.<column id=\"{COL_SCORE}\"/> &lt; 50 {{ row + #{{ <column id=\"{COL_SCORE}\"/>: row.<column id=\"{COL_SCORE}\"/> * 2 }} }} else {{ row }})</expression>"
                )
            }]
        }]
    }))
    .unwrap();
    resolve(&mut auto, PAGE, &lookup);
    let analysis = analyze(&auto).unwrap();
    let members_loc = Location {
        list: Some(TABLE.to_owned()),
        ..Location::property(None, String::new())
    };
    assert!(analysis.writes.contains(&members_loc));
    assert!(conflicts("boost-scores", &auto, &[]).is_empty());

    let table_name = auto
        .context
        .iter()
        .find_map(|(k, h)| (h.table_block() == Some(TABLE)).then(|| k.clone()))
        .unwrap();
    let row_slot = |row_id: &str, col: &str, vt: ValueType| Slot {
        name: col.to_owned(),
        document: None,
        block: Some(row_id.to_owned()),
        path: Vec::new(),
        value_type: Some(vt),
        item_type: None,
        typed: true,
    };
    let members = Members::from([(
        table_name,
        vec![
            BTreeMap::from([
                (
                    col_title_key.clone(),
                    row_slot("r1", COL_TITLE, ValueType::String),
                ),
                (
                    col_score_key.clone(),
                    row_slot("r1", COL_SCORE, ValueType::Integer),
                ),
            ]),
            BTreeMap::from([
                (col_title_key, row_slot("r2", COL_TITLE, ValueType::String)),
                (col_score_key, row_slot("r2", COL_SCORE, ValueType::Integer)),
            ]),
        ],
    )]);
    let stored = BTreeMap::from([
        (
            row_slot("r1", COL_TITLE, ValueType::String).location(),
            json!({ "type": "string", "value": "Alpha" }),
        ),
        (
            row_slot("r1", COL_SCORE, ValueType::Integer).location(),
            json!({ "type": "integer", "value": 20 }),
        ),
        (
            row_slot("r2", COL_TITLE, ValueType::String).location(),
            json!({ "type": "string", "value": "Beta" }),
        ),
        (
            row_slot("r2", COL_SCORE, ValueType::Integer).location(),
            json!({ "type": "integer", "value": 80 }),
        ),
    ]);
    let Outcome::Rules { writes, .. } = run_in(
        &auto,
        &stored,
        &BTreeMap::new(),
        &members,
        &members,
        &Fired::Rules { rules: vec![0] },
        0,
    )
    .unwrap() else {
        panic!("expected Outcome::Rules");
    };
    assert_eq!(
        writes,
        vec![Write {
            document: None,
            block: Some(TABLE.into()),
            property: String::new(),
            value: Some(json!([
                {
                    COL_TITLE: { "type": "string", "value": "Alpha" },
                    COL_SCORE: { "type": "integer", "value": 40 }
                },
                {
                    COL_TITLE: { "type": "string", "value": "Beta" },
                    COL_SCORE: { "type": "integer", "value": 80 }
                }
            ])),
            append_entry: false,
            replace_checklist: false,
            replace_table: true,
            append_comment: false,
            set_poll_closed: false,
        }]
    );

    // Wrong list element type is refused when setting a table.
    let mut bad_set = model::read_rules(&json!({
        "name": "Bad table set",
        "rules": [{
            "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" property=\"{PROP_TRIGGER}\"/>.changed</expression>"),
            "if": [],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE, "block": TABLE } },
                "value": "<expression v=\"1\">[&quot;plain&quot;]</expression>"
            }]
        }]
    }))
    .unwrap();
    resolve(&mut bad_set, PAGE, &lookup);
    assert!(analyze(&bad_set).is_err());
}

// FR-AUTO-131, FR-AUTO-132, FR-AUTO-133, FR-AUTO-021: shape-2 RuleAction::Call checks
// plugin commands with call-action scope, binds its `as` answer only within the same rule,
// refuses commands in non-Call actions / change-triggered rules / formulas, and tolerates
// missing plugins leniently under `analyze_stored`.
#[test]
fn rules_call_action_checks_plugin_command_and_binds_answer() {
    const DOC: &str = "0190a000-0000-7000-8000-000000000001";
    const STATUS: &str = "0190a000-0000-7000-8000-000000000010";
    const REPORT: &str = "0190a000-0000-7000-8000-000000000011";

    let lookup = |value: &planrs_richtext::expression::ValueNode| {
        use planrs_richtext::expression::ValueAt;
        if value.doc != DOC {
            return Lookup::Gone;
        }
        match &value.at {
            ValueAt::Property { property } if property == STATUS => Lookup::Found(property_handle(
                "Status",
                None,
                &json!({ "type": "string", "value": "Open" }),
            )),
            ValueAt::Property { property } if property == REPORT => Lookup::Found(property_handle(
                "NoteId",
                None,
                &json!({ "type": "integer", "value": 0 }),
            )),
            _ => Lookup::Gone,
        }
    };

    let catalog = plugins::fixture();

    let notes_id = plugins::NOTES_ID;
    let notes_node = format!("<plugin id=\"{notes_id}\"/>");

    // 1. Valid scheduled shape-2 rule with Call + `as` answer read by subsequent Set.
    let scheduled = parse_with(
        &json!({
            "name": "Morning note",
            "rules": [{
                "on": "<expression v=\"1\">every(time.day)</expression>",
                "if": [],
                "then": [
                    {
                        "kind": "call",
                        "value": format!("<expression v=\"1\">{notes_node}.add(&quot;Daily check&quot;)</expression>"),
                        "as": "note",
                    },
                    {
                        "kind": "set",
                        "target": { "value": { "doc": DOC, "property": REPORT } },
                        "value": "<expression v=\"1\">note.id</expression>",
                    },
                ],
            }],
        }),
        DOC,
        &lookup,
    )
    .unwrap();

    let analysis = analyze_with(&scheduled, &catalog).expect("scheduled Call passes");
    assert!(analysis.needs_server);
    assert!(!analysis.runs_offline);
    assert!(
        analysis
            .plugins
            .contains(&(notes_id.to_owned(), "add".to_owned()))
    );

    // 2. Stored-mode analysis stays lenient when catalog is empty (FR-AUTO-021).
    let stored_analysis =
        analyze_stored(&scheduled).expect("analyze_stored accepts stored Call leniently");
    assert!(stored_analysis.needs_server);

    // 3. Same Call on a value-change trigger is refused (FR-AUTO-133).
    let on_change = parse_with(
        &json!({
            "name": "Bad value plugin",
            "rules": [{
                "on": format!("<expression v=\"1\"><value doc=\"{DOC}\" property=\"{STATUS}\"/>.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "call",
                    "value": format!("<expression v=\"1\">{notes_node}.add(&quot;Nope&quot;)</expression>"),
                }],
            }],
        }),
        DOC,
        &lookup,
    )
    .unwrap();
    let errs = analyze_with(&on_change, &catalog).unwrap_err();
    assert!(
        errs.iter()
            .any(|p| p.message.contains("only be used on a schedule")),
        "{errs:?}"
    );

    // 4. Using a command inside a Set action is still refused (FR-AUTO-131).
    let command_in_set = parse_with(
        &json!({
            "name": "Bad command in set",
            "rules": [{
                "on": "<expression v=\"1\">every(time.day)</expression>",
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": DOC, "property": REPORT } },
                    "value": format!("<expression v=\"1\">{notes_node}.add(&quot;Nope&quot;).id</expression>"),
                }],
            }],
        }),
        DOC,
        &lookup,
    )
    .unwrap();
    let errs = analyze_with(&command_in_set, &catalog).unwrap_err();
    assert!(
        errs.iter()
            .any(|p| p.message.contains("use it as a Call action")),
        "{errs:?}"
    );

    // 5. Rule 0's Call `as` binding does not leak into Rule 1.
    let leaky = parse_with(
        &json!({
            "name": "Isolated rule env",
            "rules": [
                {
                    "on": "<expression v=\"1\">every(time.day)</expression>",
                    "if": [],
                    "then": [{
                        "kind": "call",
                        "value": format!("<expression v=\"1\">{notes_node}.add(&quot;Hi&quot;)</expression>"),
                        "as": "note",
                    }],
                },
                {
                    "on": "<expression v=\"1\">every(time.day)</expression>",
                    "if": [],
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": DOC, "property": REPORT } },
                        "value": "<expression v=\"1\">note.id</expression>",
                    }],
                },
            ],
        }),
        DOC,
        &lookup,
    )
    .unwrap();
    let errs = analyze_with(&leaky, &catalog).unwrap_err();
    assert!(
        errs.iter().any(|p| p.rule == Some(1)),
        "expected rule 1 to reject rule 0's Call binding: {errs:?}"
    );
}

// FR-AUTO-228: a formula using `#Table.#Col.sum()` and chained `.filter()`
// auto-watches `Added`, `Removed`, and each referenced column, ignoring
// edits to unrelated columns.
#[test]
fn formula_watching_column_projections_and_aggregations() {
    const COL_AMOUNT: &str = "0190a000-0000-7000-8000-00000000c003";
    const COL_NOTES: &str = "0190a000-0000-7000-8000-00000000c004";
    let cols = vec![
        TableColumn {
            id: COL_STATUS.to_owned(),
            name: "Status".to_owned(),
            value_type: ValueType::String,
            item_type: None,
        },
        TableColumn {
            id: COL_AMOUNT.to_owned(),
            name: "Amount".to_owned(),
            value_type: ValueType::Integer,
            item_type: None,
        },
        TableColumn {
            id: COL_NOTES.to_owned(),
            name: "Notes".to_owned(),
            value_type: ValueType::String,
            item_type: None,
        },
    ];
    let table_lookup = |value: &planrs_richtext::expression::ValueNode| {
        if let planrs_richtext::expression::ValueAt::Block { block } = &value.at
            && block == RELEASES
        {
            return Lookup::Found(table_handle(RELEASES, &cols));
        }
        lookup(value)
    };
    let formula = json!({
        "name": "Total",
        "rules": [{
            "then": [{
                "kind": "set",
                "target": target("Progress"),
                "value": format!(
                    "<expression v=\"1\"><value block=\"{RELEASES}\" doc=\"{DOC}\"/>.filter(|r| r.<column id=\"{COL_STATUS}\"/> == &quot;Open&quot;).<column id=\"{COL_AMOUNT}\"/>.sum()</expression>"
                )
            }]
        }]
    });
    let automation = parse_with(&formula, DOC, &table_lookup).unwrap();
    assert!(analyze(&automation).is_ok());
    let releases = format!(
        "v_{}_blk_{}",
        DOC.replace('-', "_"),
        RELEASES.replace('-', "_")
    );
    let status_key = dsl::document::column_name(COL_STATUS);
    let amount_key = dsl::document::column_name(COL_AMOUNT);
    let notes_key = dsl::document::column_name(COL_NOTES);
    assert!(automation.when.contains(&Trigger::Added {
        handle: releases.clone()
    }));
    assert!(automation.when.contains(&Trigger::Removed {
        handle: releases.clone()
    }));
    assert!(automation.when.contains(&Trigger::Changed {
        handle: format!("{releases}.{status_key}")
    }));
    assert!(automation.when.contains(&Trigger::Changed {
        handle: format!("{releases}.{amount_key}")
    }));
    assert!(!automation.when.contains(&Trigger::Changed {
        handle: format!("{releases}.{notes_key}")
    }));
}

// FR-AUTO-224: table cell writes wrap typed values (including empty cells
// of user/reference/url/date/list columns), clear on `()`, append to list
// columns, and reject mismatched types.
#[test]
fn table_cell_value_wrapping_clearing_and_list_appending() {
    use crate::values::{cell_appended_value, cell_value};

    assert_eq!(
        cell_value(Some(ValueType::Integer), None, None, json!(42)),
        Ok(Some(json!({ "type": "integer", "value": 42 })))
    );
    assert_eq!(
        cell_value(Some(ValueType::Integer), None, None, Value::Null),
        Ok(None)
    );
    assert_eq!(
        cell_value(Some(ValueType::User), None, None, json!("u1")),
        Ok(Some(json!({ "type": "user", "value": { "$user": "u1" } })))
    );
    assert_eq!(
        cell_value(Some(ValueType::Reference), None, None, json!("p1")),
        Ok(Some(
            json!({ "type": "reference", "value": { "$ref": "p1" } })
        ))
    );
    assert_eq!(
        cell_value(
            Some(ValueType::Url),
            None,
            None,
            json!("https://planrs.dev")
        ),
        Ok(Some(
            json!({ "type": "url", "value": { "href": "https://planrs.dev" } })
        ))
    );
    assert_eq!(
        cell_value(
            Some(ValueType::Date),
            None,
            None,
            json!("2026-12-03T12:00:00Z")
        ),
        Ok(Some(json!({ "type": "date", "value": "2026-12-03" })))
    );
    assert!(cell_value(Some(ValueType::Integer), None, None, json!("bad")).is_err());
    assert!(cell_value(Some(ValueType::Url), None, None, json!("not-a-url")).is_err());

    assert_eq!(
        cell_appended_value(
            Some(ValueType::List),
            Some(ValueType::String),
            None,
            json!("a")
        ),
        Ok(json!({ "type": "list", "item_type": "string", "value": ["a"] }))
    );
    let existing = json!({ "type": "list", "item_type": "string", "value": ["a"] });
    assert_eq!(
        cell_appended_value(
            Some(ValueType::List),
            Some(ValueType::String),
            Some(&existing),
            json!("b"),
        ),
        Ok(json!({ "type": "list", "item_type": "string", "value": ["a", "b"] }))
    );
    assert!(cell_appended_value(Some(ValueType::String), None, None, json!("a")).is_err());

    // 1st + 2nd append on user, reference, date, and url lists (including
    // when the stored list lacks `item_type`), rejecting invalid URLs on
    // both 1st and 2nd appends.
    let users_1 = cell_appended_value(
        Some(ValueType::List),
        Some(ValueType::User),
        None,
        json!("u1"),
    )
    .unwrap();
    assert_eq!(
        users_1,
        json!({ "type": "list", "item_type": "user", "value": [{ "$user": "u1" }] })
    );
    assert_eq!(
        cell_appended_value(
            Some(ValueType::List),
            Some(ValueType::User),
            Some(&users_1),
            json!("u2"),
        ),
        Ok(json!({
            "type": "list",
            "item_type": "user",
            "value": [{ "$user": "u1" }, { "$user": "u2" }]
        }))
    );
    let users_untyped = json!({ "type": "list", "value": [{ "$user": "u1" }] });
    assert_eq!(
        cell_appended_value(
            Some(ValueType::List),
            Some(ValueType::User),
            Some(&users_untyped),
            json!("u2"),
        ),
        Ok(json!({
            "type": "list",
            "item_type": "user",
            "value": [{ "$user": "u1" }, { "$user": "u2" }]
        }))
    );
    let refs_1 = cell_appended_value(
        Some(ValueType::List),
        Some(ValueType::Reference),
        None,
        json!("p1"),
    )
    .unwrap();
    assert_eq!(
        cell_appended_value(
            Some(ValueType::List),
            Some(ValueType::Reference),
            Some(&refs_1),
            json!("p2"),
        ),
        Ok(json!({
            "type": "list",
            "item_type": "reference",
            "value": [{ "$ref": "p1" }, { "$ref": "p2" }]
        }))
    );
    let dates_1 = cell_appended_value(
        Some(ValueType::List),
        Some(ValueType::Date),
        None,
        json!("2026-12-03T12:00:00Z"),
    )
    .unwrap();
    assert_eq!(
        cell_appended_value(
            Some(ValueType::List),
            Some(ValueType::Date),
            Some(&dates_1),
            json!("2026-12-04T09:30:00Z"),
        ),
        Ok(json!({
            "type": "list",
            "item_type": "date",
            "value": ["2026-12-03", "2026-12-04"]
        }))
    );
    assert!(
        cell_appended_value(
            Some(ValueType::List),
            Some(ValueType::Url),
            None,
            json!("not-a-url"),
        )
        .is_err()
    );
    let urls_1 = cell_appended_value(
        Some(ValueType::List),
        Some(ValueType::Url),
        None,
        json!("https://planrs.dev"),
    )
    .unwrap();
    assert_eq!(
        urls_1,
        json!({
            "type": "list",
            "item_type": "url",
            "value": [{ "href": "https://planrs.dev" }]
        })
    );
    assert!(
        cell_appended_value(
            Some(ValueType::List),
            Some(ValueType::Url),
            Some(&urls_1),
            json!("not-a-url"),
        )
        .is_err()
    );

    // Nested dict-path writes (`Set` + `Append`) on a table row dict cell,
    // including when the column id collides with `ENTRY_FIELDS` (`"checked"`
    // and `"label"`) under DR-0067.
    let dict_col = TableColumn {
        id: "checked".into(),
        name: "Meta".into(),
        value_type: ValueType::Dict,
        item_type: None,
    };
    let list_col = TableColumn {
        id: "label".into(),
        name: "Tags".into(),
        value_type: ValueType::List,
        item_type: Some(ValueType::String),
    };
    let mut dict_owner = table_cell_handle("r1", &dict_col);
    if let Handle::Property {
        value_type, path, ..
    } = &mut dict_owner
    {
        *value_type = Some(ValueType::String);
        *path = vec!["owner".into()];
    }
    let mut dict_tags = table_cell_handle("r1", &dict_col);
    if let Handle::Property {
        value_type,
        item_type,
        path,
        ..
    } = &mut dict_tags
    {
        *value_type = Some(ValueType::List);
        *item_type = Some(ValueType::String);
        *path = vec!["tags".into()];
    }
    let list_cell = table_cell_handle("r1", &list_col);
    assert!(list_cell.slot(None).unwrap().is_typed_cell());
    assert!(!list_cell.slot(None).unwrap().is_entry_field());
    let trigger_prop = Handle::Property {
        name: "Flag".into(),
        document: None,
        block: None,
        value_type: Some(ValueType::Boolean),
        item_type: None,
        path: Vec::new(),
        typed: false,
        source: None,
    };
    let automation = Automation {
        name: "Dict path & DR-0067 collision".into(),
        enabled: true,
        concurrency: ConcurrencyPolicy::Single,
        context: BTreeMap::from([
            ("flag".into(), trigger_prop),
            ("owner".into(), dict_owner),
            ("dict_tags".into(), dict_tags),
            ("tags".into(), list_cell),
        ]),
        when: vec![Trigger::Changed {
            handle: "flag".into(),
        }],
        conditions: Vec::new(),
        then: vec![
            Action::Set {
                handle: "owner".into(),
                value: "\"Ada\"".into(),
            },
            Action::Append {
                handle: "dict_tags".into(),
                value: "\"urgent\"".into(),
            },
            Action::Append {
                handle: "tags".into(),
                value: "\"p0\"".into(),
            },
        ],
        page: String::new(),
        rules: Vec::new(),
        functions: Vec::new(),
        other_page_values: BTreeMap::new(),
        ui: None,
        flow: None,
    };
    assert!(analyze(&automation).is_ok(), "{:?}", analyze(&automation));
    let stored = BTreeMap::from([
        (
            Location::property(None, "Flag".into()),
            json!({ "type": "boolean", "value": true }),
        ),
        (
            Location::field("r1".into(), "checked".into()),
            json!({
                "type": "dict",
                "value": {
                    "owner": { "type": "string", "value": "Old" },
                    "tags": { "type": "list", "item_type": "string", "value": ["base"] }
                }
            }),
        ),
    ]);
    let previous = BTreeMap::from([(
        Location::property(None, "Flag".into()),
        Some(json!({ "type": "boolean", "value": false })),
    )]);
    let outcome = run_in(
        &automation,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &Fired::Changed {
            handle: "flag".into(),
        },
        0,
    )
    .unwrap();
    let Outcome::Ran { writes } = outcome else {
        panic!("expected Ran, got {outcome:?}");
    };
    assert_eq!(writes.len(), 2, "{writes:?}");
    assert_eq!(writes[0].block.as_deref(), Some("r1"));
    assert_eq!(writes[0].property, "checked");
    assert_eq!(
        writes[0].value,
        Some(json!({
            "type": "dict",
            "value": {
                "owner": { "type": "string", "value": "Ada" },
                "tags": { "type": "list", "item_type": "string", "value": ["base", "urgent"] }
            }
        }))
    );
    assert_eq!(writes[1].block.as_deref(), Some("r1"));
    assert_eq!(writes[1].property, "label");
    assert_eq!(
        writes[1].value,
        Some(json!({ "type": "list", "item_type": "string", "value": ["p0"] }))
    );
}

// FR-AUTO-238: appending to an own-page checklist typechecks against the
// checklist entry record shape `{ checked: boolean, label: string }`,
// emits `append_entry` writes in order (including inside For each), and
// records membership writes so self-watching cycles are detected.
#[test]
fn rules_append_to_checklist_checks_entry_shape_and_runs() {
    const PAGE: &str = "0190a000-0000-7000-8000-000000000001";
    const LIST: &str = "0190a000-0000-7000-8000-0000000000c1";
    const OTHER_LIST: &str = "0190a000-0000-7000-8000-0000000000c2";
    const PROP_STATUS: &str = "0190a000-0000-7000-8000-000000000010";

    use planrs_richtext::expression::{ValueAt, ValueNode};

    let lookup = |value: &ValueNode| match &value.at {
        ValueAt::Property { property } if property == PROP_STATUS => {
            Lookup::Found(Handle::Property {
                name: "Status".into(),
                document: None,
                block: None,
                value_type: Some(ValueType::String),
                item_type: None,
                path: Vec::new(),
                typed: false,
                source: None,
            })
        }
        ValueAt::Block { block } if block == LIST => Lookup::Found(checklist_handle(LIST)),
        ValueAt::Block { block } if block == OTHER_LIST => {
            Lookup::Found(checklist_handle(OTHER_LIST))
        }
        _ => Lookup::Gone,
    };

    let make = |value_xml: &str| {
        let mut auto = model::read_rules(&json!({
            "name": "Checklist append",
            "rules": [{
                "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" property=\"{PROP_STATUS}\"/>.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "append",
                    "target": { "value": { "doc": PAGE, "block": LIST } },
                    "value": value_xml,
                }]
            }]
        }))
        .unwrap();
        resolve(&mut auto, PAGE, &lookup);
        auto
    };

    // 1. Valid object matching `{ label, checked }` passes analysis & produces append_entry write.
    let valid =
        make("<expression v=\"1\">#{ label: &quot;Follow up&quot;, checked: false }</expression>");
    let analysis = analyze(&valid).unwrap();
    let members_loc = valid
        .context
        .values()
        .find_map(Handle::members_location)
        .unwrap();
    assert!(analysis.writes.contains(&members_loc));
    let stored = BTreeMap::from([(
        Location::property(None, "Status".into()),
        json!({ "type": "string", "value": "Done" }),
    )]);
    let previous = BTreeMap::from([(
        Location::property(None, "Status".into()),
        Some(json!({ "type": "string", "value": "Open" })),
    )]);
    let outcome = run_in(
        &valid,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &Fired::Rules { rules: vec![0] },
        0,
    )
    .unwrap();
    let Outcome::Rules { writes, .. } = outcome else {
        panic!("expected Outcome::Rules, got {outcome:?}");
    };
    assert_eq!(
        writes,
        vec![Write {
            document: None,
            block: Some(LIST.into()),
            property: String::new(),
            value: Some(json!({ "label": "Follow up", "checked": false })),
            append_entry: true,
            replace_checklist: false,
            replace_table: false,
            append_comment: false,
            set_poll_closed: false,
        }]
    );

    // 2. Partial entry `#{ label: "Only label" }` fits & defaults `checked: false`.
    let partial = make("<expression v=\"1\">#{ label: &quot;Only label&quot; }</expression>");
    assert!(analyze(&partial).is_ok());
    let Outcome::Rules { writes, .. } = run_in(
        &partial,
        &stored,
        &previous,
        &Members::new(),
        &Members::new(),
        &Fired::Rules { rules: vec![0] },
        0,
    )
    .unwrap() else {
        panic!("expected Outcome::Rules");
    };
    assert_eq!(
        writes[0].value,
        Some(json!({ "label": "Only label", "checked": false }))
    );

    // 3. Plain string, wrong field type, or unknown field are all refused by typechecker.
    assert!(
        analyze(&make(
            "<expression v=\"1\">&quot;Plain text&quot;</expression>"
        ))
        .is_err()
    );
    assert!(
        analyze(&make(
            "<expression v=\"1\">#{ label: &quot;Bad&quot;, checked: &quot;yes&quot; }</expression>"
        ))
        .is_err()
    );
    assert!(
        analyze(&make(
            "<expression v=\"1\">#{ title: &quot;Wrong field&quot; }</expression>"
        ))
        .is_err()
    );

    // 4. Appending an entry from another checklist via For each works end-to-end.
    let mut copy_auto = model::read_rules(&json!({
        "name": "Copy entries",
        "rules": [{
            "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{OTHER_LIST}\"/>.added</expression>"),
            "if": [],
            "then": [{
                "kind": "for_each",
                "list": format!("<expression v=\"1\"><value doc=\"{PAGE}\" of=\"added\" block=\"{OTHER_LIST}\"/></expression>"),
                "item": "entry",
                "then": [{
                    "kind": "append",
                    "target": { "value": { "doc": PAGE, "block": LIST } },
                    "value": "<expression v=\"1\">entry</expression>"
                }]
            }]
        }]
    }))
    .unwrap();
    resolve(&mut copy_auto, PAGE, &lookup);
    assert!(analyze(&copy_auto).is_ok(), "{:?}", analyze(&copy_auto));

    // 5. FR-AUTO-248: `Set` targeting an own-page checklist accepts a list of
    // `{ label, checked }` records (e.g., `#Checklist.map(|e| (e + #{ checked: true }))`),
    // allows same-rule self-modification without conflict, emits `replace_checklist`,
    // accepts `[]` / `()`, and refuses wrong shapes & foreign checklists.
    let mut check_all = model::read_rules(&json!({
        "name": "Check all entries",
        "rules": [{
            "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{LIST}\"/>.changed</expression>"),
            "if": [],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE, "block": LIST } },
                "value": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{LIST}\"/>.map(|entry| (entry + #{{ checked: true }}))</expression>")
            }]
        }]
    }))
    .unwrap();
    resolve(&mut check_all, PAGE, &lookup);
    let set_analysis = analyze(&check_all).unwrap();
    assert!(set_analysis.writes.contains(&members_loc));
    assert!(conflicts("check-all", &check_all, &[]).is_empty());

    let list_name = check_all
        .context
        .iter()
        .find_map(|(k, h)| (h.checklist_block() == Some(LIST)).then(|| k.clone()))
        .unwrap();
    let entry_slot = |entry_id: &str, field: &str| Slot {
        name: field.to_owned(),
        document: None,
        block: Some(entry_id.to_owned()),
        path: Vec::new(),
        value_type: if field == "checked" {
            Some(ValueType::Boolean)
        } else {
            Some(ValueType::String)
        },
        item_type: None,
        typed: false,
    };
    let members = Members::from([(
        list_name,
        vec![
            BTreeMap::from([
                ("checked".into(), entry_slot("e1", "checked")),
                ("label".into(), entry_slot("e1", "label")),
            ]),
            BTreeMap::from([
                ("checked".into(), entry_slot("e2", "checked")),
                ("label".into(), entry_slot("e2", "label")),
            ]),
        ],
    )]);
    let checklist_stored = BTreeMap::from([
        (entry_slot("e1", "checked").location(), json!(false)),
        (entry_slot("e1", "label").location(), json!("First")),
        (entry_slot("e2", "checked").location(), json!(true)),
        (entry_slot("e2", "label").location(), json!("Second")),
    ]);
    let Outcome::Rules { writes, .. } = run_in(
        &check_all,
        &checklist_stored,
        &BTreeMap::new(),
        &members,
        &members,
        &Fired::Rules { rules: vec![0] },
        0,
    )
    .unwrap() else {
        panic!("expected Outcome::Rules");
    };
    assert_eq!(
        writes,
        vec![Write {
            document: None,
            block: Some(LIST.into()),
            property: String::new(),
            value: Some(json!([
                { "label": "First", "checked": true },
                { "label": "Second", "checked": true },
            ])),
            append_entry: false,
            replace_checklist: true,
            replace_table: false,
            append_comment: false,
            set_poll_closed: false,
        }]
    );

    // Wrong element shape or non-list value is refused when setting a checklist.
    let mut bad_set = model::read_rules(&json!({
        "name": "Bad checklist set",
        "rules": [{
            "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" property=\"{PROP_STATUS}\"/>.changed</expression>"),
            "if": [],
            "then": [{
                "kind": "set",
                "target": { "value": { "doc": PAGE, "block": LIST } },
                "value": "<expression v=\"1\">[&quot;plain text&quot;]</expression>"
            }]
        }]
    }))
    .unwrap();
    resolve(&mut bad_set, PAGE, &lookup);
    assert!(analyze(&bad_set).is_err());

    // Cross-rule conflict: Rule 1 sets `#Checklist`, Rule 2 watches `#Checklist.changed`.
    let mut cross_checklist = model::read_rules(&json!({
        "name": "Cross-rule checklist conflict",
        "rules": [
            {
                "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" property=\"{PROP_STATUS}\"/>.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "block": LIST } },
                    "value": "<expression v=\"1\">[]</expression>"
                }]
            },
            {
                "on": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{LIST}\"/>.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": PAGE, "property": PROP_STATUS } },
                    "value": "<expression v=\"1\">&quot;Done&quot;</expression>"
                }]
            }
        ]
    }))
    .unwrap();
    resolve(&mut cross_checklist, PAGE, &lookup);
    let cross_problems = conflicts("cross", &cross_checklist, &[]);
    assert_eq!(cross_problems.len(), 2, "{cross_problems:?}");
}

#[test]
fn listing_groups_rules_sharing_one_schedule_header() {
    const PROP_A: &str = "0190a000-0000-7000-8000-00000000a001";
    const PROP_B: &str = "0190a000-0000-7000-8000-00000000a002";
    let auto = model::read_rules(&json!({
        "name": "Forked schedule",
        "rules": [
            {
                "on": "<expression v=\"1\">schedule(&quot;0 9 * * *&quot;, &quot;Europe/Berlin&quot;)</expression>",
                "if": ["<expression v=\"1\">today == today</expression>"],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": DOC, "property": PROP_A } },
                    "value": "<expression v=\"1\">&quot;A&quot;</expression>"
                }]
            },
            {
                "on": "<expression v=\"1\">schedule(&quot;0 9 * * *&quot;, &quot;Europe/Berlin&quot;)</expression>",
                "if": ["<expression v=\"1\">true</expression>"],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": DOC, "property": PROP_B } },
                    "value": "<expression v=\"1\">today</expression>"
                }]
            }
        ]
    }))
    .unwrap();
    let label_for = |prop: &str| {
        let Ok(planrs_richtext::expression::Expression::Code(pieces)) =
            planrs_richtext::expression::read(&format!(
                "<expression v=\"1\"><value doc=\"{DOC}\" property=\"{prop}\"/></expression>"
            ))
        else {
            unreachable!()
        };
        let [planrs_richtext::expression::Piece::Value(value)] = pieces.as_slice() else {
            unreachable!()
        };
        dsl::document::value_name(value)
    };
    let labels = BTreeMap::from([
        (label_for(PROP_A), "Status".to_owned()),
        (label_for(PROP_B), "Completed".to_owned()),
    ]);
    let text = listing_with(&auto, &labels);
    assert_eq!(
        text.matches("on schedule(\"0 9 * * *\", \"Europe/Berlin\") {")
            .count(),
        1,
        "expected forked rules sharing a schedule to list under one schedule block:\n{text}"
    );
    assert!(text.contains("  if today == today {\n    #Status = \"A\";\n  }\n"));
    assert!(text.contains("  if true {\n    #Completed = today;\n  }\n"));
}

// FR-AUTO-240, FR-AUTO-243: structured If/else inside rules and ForEach, formula refusal, depth cap.
#[test]
fn structured_if_else_checks_runs_lists_and_enforces_bounds() {
    const PAGE: &str = "0190a000-0000-7000-8000-00000000b000";
    const PROP_SCORE: &str = "0190a000-0000-7000-8000-00000000b001";
    const PROP_GRADE: &str = "0190a000-0000-7000-8000-00000000b002";
    const CHECKLIST: &str = "0190a000-0000-7000-8000-00000000b003";

    let lookup = |value: &planrs_richtext::expression::ValueNode| match &value.at {
        planrs_richtext::expression::ValueAt::Property { property } if property == PROP_SCORE => {
            Lookup::Found(property_handle(
                "Score",
                None,
                &json!({ "type": "integer", "value": 0 }),
            ))
        }
        planrs_richtext::expression::ValueAt::Property { property } if property == PROP_GRADE => {
            Lookup::Found(property_handle(
                "Grade",
                None,
                &json!({ "type": "string", "value": "" }),
            ))
        }
        planrs_richtext::expression::ValueAt::Block { block } if block == CHECKLIST => {
            Lookup::Found(checklist_handle(CHECKLIST))
        }
        _ => Lookup::Gone,
    };

    let score_chip = format!("<value doc=\"{PAGE}\" property=\"{PROP_SCORE}\"/>");
    let grade_target = json!({ "value": { "doc": PAGE, "property": PROP_GRADE } });
    let stored = json!({
        "name": "Grade bands",
        "rules": [{
            "on": format!("<expression v=\"1\">{score_chip}.changed</expression>"),
            "if": [],
            "then": [{
                "kind": "if",
                "condition": format!("<expression v=\"1\">{score_chip} &gt;= 90</expression>"),
                "then": [{
                    "kind": "set",
                    "target": grade_target,
                    "value": "<expression v=\"1\">&quot;A&quot;</expression>"
                }],
                "else": [{
                    "kind": "if",
                    "condition": format!("<expression v=\"1\">{score_chip} &gt;= 70</expression>"),
                    "then": [{
                        "kind": "set",
                        "target": grade_target,
                        "value": "<expression v=\"1\">&quot;B&quot;</expression>"
                    }],
                    "else": [{
                        "kind": "set",
                        "target": grade_target,
                        "value": "<expression v=\"1\">&quot;C&quot;</expression>"
                    }]
                }]
            }]
        }]
    });
    let auto = parse_with(&stored, PAGE, &lookup).unwrap();
    assert!(analyze(&auto).is_ok(), "{:?}", analyze(&auto));

    // Listing prints clean `if ... else if ... else ...` under one `on` block.
    let listed = listing_with(&auto, &labels_of(&auto));
    assert!(
        listed.contains(
            "on #Score.changed {\n  if #Score >= 90 {\n    #Grade = \"A\";\n  } else if #Score >= 70 {\n    #Grade = \"B\";\n  } else {\n    #Grade = \"C\";\n  }\n}\n"
        ),
        "unexpected listing:\n{listed}"
    );

    // Runs `then`, `else if`, and `else` accurately.
    for (score, expected) in [(95, "A"), (75, "B"), (40, "C")] {
        let stored_vals = BTreeMap::from([
            (
                Location::property(None, "Score".into()),
                json!({ "type": "integer", "value": score }),
            ),
            (
                Location::property(None, "Grade".into()),
                json!({ "type": "string", "value": "" }),
            ),
        ]);
        let Outcome::Rules { writes, .. } = run_in(
            &auto,
            &stored_vals,
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeMap::new(),
            &Fired::Rules { rules: vec![0] },
            0,
        )
        .unwrap() else {
            panic!("expected Outcome::Rules");
        };
        assert_eq!(writes.len(), 1);
        assert_eq!(
            writes[0].value,
            Some(json!({ "type": "string", "value": expected }))
        );
    }

    // If inside ForEach runs selectively per checklist item.
    let loop_stored = json!({
        "name": "Conditional loop",
        "rules": [{
            "on": format!("<expression v=\"1\">{score_chip}.changed</expression>"),
            "if": [],
            "then": [{
                "kind": "for_each",
                "list": format!("<expression v=\"1\"><value doc=\"{PAGE}\" block=\"{CHECKLIST}\"/></expression>"),
                "item": "entry",
                "then": [{
                    "kind": "if",
                    "condition": "<expression v=\"1\"><item field=\"label\"/> == &quot;Ship&quot;</expression>",
                    "then": [{
                        "kind": "set",
                        "target": { "item": { "field": "checked" } },
                        "value": "<expression v=\"1\">true</expression>"
                    }]
                }]
            }]
        }]
    });
    let loop_auto = parse_with(&loop_stored, PAGE, &lookup).unwrap();
    assert!(analyze(&loop_auto).is_ok(), "{:?}", analyze(&loop_auto));
    let checklist_name = loop_auto
        .context
        .iter()
        .find_map(|(k, h)| matches!(h, Handle::List { .. }).then(|| k.clone()))
        .unwrap();
    let entry_slot = |block: &str, field: &str, value_type: ValueType| Slot {
        name: field.into(),
        document: None,
        block: Some(block.into()),
        value_type: Some(value_type),
        item_type: None,
        path: Vec::new(),
        typed: false,
    };
    let members = BTreeMap::from([(
        checklist_name,
        vec![
            BTreeMap::from([
                ("label".into(), entry_slot("e1", "label", ValueType::String)),
                (
                    "checked".into(),
                    entry_slot("e1", "checked", ValueType::Boolean),
                ),
            ]),
            BTreeMap::from([
                ("label".into(), entry_slot("e2", "label", ValueType::String)),
                (
                    "checked".into(),
                    entry_slot("e2", "checked", ValueType::Boolean),
                ),
            ]),
        ],
    )]);
    let loop_vals = BTreeMap::from([
        (Location::field("e1".into(), "label".into()), json!("Ship")),
        (Location::field("e1".into(), "checked".into()), json!(false)),
        (Location::field("e2".into(), "label".into()), json!("Keep")),
        (Location::field("e2".into(), "checked".into()), json!(false)),
    ]);
    let Outcome::Rules { writes, .. } = run_in(
        &loop_auto,
        &loop_vals,
        &BTreeMap::new(),
        &members,
        &BTreeMap::new(),
        &Fired::Rules { rules: vec![0] },
        0,
    )
    .unwrap() else {
        panic!("expected Outcome::Rules");
    };
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].block.as_deref(), Some("e1"));
    assert_eq!(writes[0].property, "checked");
    assert_eq!(writes[0].value, Some(json!(true)));

    // If inside a formula is refused.
    let formula_if = parse_with(
        &json!({
            "name": "Bad formula",
            "rules": [{
                "if": [],
                "then": [{
                    "kind": "if",
                    "condition": "<expression v=\"1\">true</expression>",
                    "then": [{
                        "kind": "set",
                        "target": grade_target,
                        "value": "<expression v=\"1\">&quot;A&quot;</expression>"
                    }]
                }]
            }]
        }),
        PAGE,
        &lookup,
    )
    .unwrap();
    assert!(analyze(&formula_if).is_err());

    // Nesting beyond MAX_ACTION_DEPTH is refused at parse time (NFR-AUTO-002).
    let mut deep = json!({
        "kind": "set",
        "target": grade_target,
        "value": "<expression v=\"1\">&quot;Deep&quot;</expression>"
    });
    for _ in 0..=MAX_ACTION_DEPTH {
        deep = json!({
            "kind": "if",
            "condition": "<expression v=\"1\">true</expression>",
            "then": [deep]
        });
    }
    let deep_stored = json!({
        "name": "Too deep",
        "rules": [{
            "on": format!("<expression v=\"1\">{score_chip}.changed</expression>"),
            "if": [],
            "then": [deep]
        }]
    });
    assert!(parse(&deep_stored).is_err());
}

// FR-AUTO-241, FR-AUTO-242, FR-AUTO-243: acyclic shared functions, run-once memoization,
// refined FR-AUTO-198, transitive scopes, recursion/cycle refusal, and rewrite_ids.
#[test]
fn shared_functions_run_once_enforce_acyclic_bounds_and_transitive_scopes() {
    const PAGE: &str = "0190a000-0000-7000-8000-00000000c000";
    const COPIED_PAGE: &str = "0190a000-0000-7000-8000-00000000d000";
    const OTHER_PAGE: &str = "0190a000-0000-7000-8000-00000000c999";
    const PROP_A: &str = "0190a000-0000-7000-8000-00000000c001";
    const PROP_B: &str = "0190a000-0000-7000-8000-00000000c002";
    const PROP_OUT: &str = "0190a000-0000-7000-8000-00000000c003";
    const PROP_LOG: &str = "0190a000-0000-7000-8000-00000000c004";
    const PROP_EXT: &str = "0190a000-0000-7000-8000-00000000c005";

    let lookup = |value: &planrs_richtext::expression::ValueNode| match &value.at {
        planrs_richtext::expression::ValueAt::Property { property } if property == PROP_A => {
            Lookup::Found(property_handle(
                "Alpha",
                None,
                &json!({ "type": "integer", "value": 0 }),
            ))
        }
        planrs_richtext::expression::ValueAt::Property { property } if property == PROP_B => {
            Lookup::Found(property_handle(
                "Beta",
                None,
                &json!({ "type": "integer", "value": 0 }),
            ))
        }
        planrs_richtext::expression::ValueAt::Property { property } if property == PROP_OUT => {
            Lookup::Found(property_handle(
                "Out",
                None,
                &json!({ "type": "string", "value": "" }),
            ))
        }
        planrs_richtext::expression::ValueAt::Property { property } if property == PROP_LOG => {
            Lookup::Found(property_handle(
                "Log",
                None,
                &json!({ "type": "list", "item_type": "string", "value": [] }),
            ))
        }
        planrs_richtext::expression::ValueAt::Property { property }
            if property == PROP_EXT && value.doc == OTHER_PAGE =>
        {
            Lookup::Found(property_handle(
                "Remote",
                Some(OTHER_PAGE),
                &json!({ "type": "string", "value": "" }),
            ))
        }
        _ => Lookup::Gone,
    };

    let a_chip = format!("<value doc=\"{PAGE}\" property=\"{PROP_A}\"/>");
    let b_chip = format!("<value doc=\"{PAGE}\" property=\"{PROP_B}\"/>");
    let out_target = json!({ "value": { "doc": PAGE, "property": PROP_OUT } });
    let log_target = json!({ "value": { "doc": PAGE, "property": PROP_LOG } });

    // 1. Two triggers sharing `branch_1` pass FR-AUTO-198 and execute `branch_1` ONCE per snapshot!
    let shared_stored = json!({
        "name": "Shared branch",
        "functions": [
            {
                "name": "branch_outer",
                "then": [{ "kind": "invoke", "function": "branch_1" }]
            },
            {
                "name": "branch_1",
                "then": [
                    {
                        "kind": "set",
                        "target": out_target,
                        "value": "<expression v=\"1\">&quot;Shared&quot;</expression>"
                    },
                    {
                        "kind": "append",
                        "target": log_target,
                        "value": "<expression v=\"1\">&quot;hit&quot;</expression>"
                    }
                ]
            }
        ],
        "rules": [
            {
                "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "if",
                    "condition": format!("<expression v=\"1\">{a_chip} &gt; 0</expression>"),
                    "then": [{ "kind": "invoke", "function": "branch_outer" }]
                }]
            },
            {
                "on": format!("<expression v=\"1\">{b_chip}.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "if",
                    "condition": format!("<expression v=\"1\">{b_chip} &gt; 0</expression>"),
                    "then": [{ "kind": "invoke", "function": "branch_1" }]
                }]
            }
        ]
    });
    let shared = parse_with(&shared_stored, PAGE, &lookup).unwrap();
    let analysis = analyze(&shared).unwrap();
    assert!(
        analysis
            .writes
            .contains(&Location::property(None, "Out".into()))
    );
    assert!(
        analysis
            .writes
            .contains(&Location::property(None, "Log".into()))
    );

    // Callee-first topological ordering in listing: `branch_1` appears BEFORE `branch_outer`.
    let listed = listing_with(&shared, &labels_of(&shared));
    let pos_inner = listed.find("fn branch_1() {").expect("fn branch_1");
    let pos_outer = listed.find("fn branch_outer() {").expect("fn branch_outer");
    let pos_on = listed
        .find("on #Alpha.changed {")
        .expect("on #Alpha.changed");
    assert!(
        pos_inner < pos_outer && pos_outer < pos_on,
        "listing:\n{listed}"
    );
    assert!(listed.contains("branch_outer();"), "listing:\n{listed}");
    assert!(listed.contains("branch_1();"), "listing:\n{listed}");

    // Both rules fire in one update -> `branch_1` runs ONCE, so Log gets only one `"hit"`.
    let vals = BTreeMap::from([
        (
            Location::property(None, "Alpha".into()),
            json!({ "type": "integer", "value": 5 }),
        ),
        (
            Location::property(None, "Beta".into()),
            json!({ "type": "integer", "value": 9 }),
        ),
        (
            Location::property(None, "Out".into()),
            json!({ "type": "string", "value": "" }),
        ),
        (
            Location::property(None, "Log".into()),
            json!({ "type": "list", "item_type": "string", "value": [] }),
        ),
    ]);
    let Outcome::Rules { writes, .. } = run_in(
        &shared,
        &vals,
        &BTreeMap::new(),
        &BTreeMap::new(),
        &BTreeMap::new(),
        &Fired::Rules { rules: vec![0, 1] },
        0,
    )
    .unwrap() else {
        panic!("expected Outcome::Rules");
    };
    let log_write = writes.iter().find(|w| w.property == "Log").unwrap();
    assert_eq!(
        log_write.value,
        Some(json!({ "type": "list", "item_type": "string", "value": ["hit"] }))
    );

    // 2. Distinct writers across rules STILL collide under FR-AUTO-198.
    let conflict_stored = json!({
        "name": "Conflicting writers",
        "functions": [{
            "name": "branch_1",
            "then": [{
                "kind": "set",
                "target": out_target,
                "value": "<expression v=\"1\">&quot;One&quot;</expression>"
            }]
        }],
        "rules": [
            {
                "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                "if": [],
                "then": [{ "kind": "invoke", "function": "branch_1" }]
            },
            {
                "on": format!("<expression v=\"1\">{b_chip}.changed</expression>"),
                "if": [],
                "then": [{
                    "kind": "set",
                    "target": out_target,
                    "value": "<expression v=\"1\">&quot;Two&quot;</expression>"
                }]
            }
        ]
    });
    let conflict = parse_with(&conflict_stored, PAGE, &lookup).unwrap();
    let problems = analyze(&conflict).unwrap_err();
    assert!(
        problems
            .iter()
            .any(|p| p.rule == Some(1) && p.message.contains("which rule 1 writes too")),
        "expected FR-AUTO-198 refusal: {problems:?}"
    );

    // 3. Direct self-recursion & mutual recursion are refused (FR-AUTO-241).
    let self_rec = parse_with(
        &json!({
            "name": "Self rec",
            "functions": [{
                "name": "loop_me",
                "then": [{ "kind": "invoke", "function": "loop_me" }]
            }],
            "rules": [{
                "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                "if": [],
                "then": [{ "kind": "invoke", "function": "loop_me" }]
            }]
        }),
        PAGE,
        &lookup,
    )
    .unwrap();
    assert!(
        analyze(&self_rec)
            .unwrap_err()
            .iter()
            .any(|p| p.message.contains("recursive")),
        "expected direct recursion refusal"
    );

    let mutual_rec = parse_with(
        &json!({
            "name": "Mutual rec",
            "functions": [
                { "name": "f1", "then": [{ "kind": "invoke", "function": "f2" }] },
                { "name": "f2", "then": [{ "kind": "invoke", "function": "f1" }] }
            ],
            "rules": [{
                "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                "if": [],
                "then": [{ "kind": "invoke", "function": "f1" }]
            }]
        }),
        PAGE,
        &lookup,
    )
    .unwrap();
    assert!(
        analyze(&mutual_rec)
            .unwrap_err()
            .iter()
            .any(|p| p.message.contains("recursive")),
        "expected mutual recursion refusal"
    );

    // 4. Unknown function & exponential DAG expansion > MAX_EXPANDED_ACTIONS are refused.
    let unknown_fn = parse_with(
        &json!({
            "name": "Unknown callee",
            "rules": [{
                "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                "if": [],
                "then": [{ "kind": "invoke", "function": "missing_fn" }]
            }]
        }),
        PAGE,
        &lookup,
    )
    .unwrap();
    assert!(
        analyze(&unknown_fn)
            .unwrap_err()
            .iter()
            .any(|p| p.message.contains("unknown function")),
        "expected unknown function refusal"
    );

    let mut exp_fns = Vec::new();
    for i in 0..9 {
        exp_fns.push(json!({
            "name": format!("f{i}"),
            "then": [
                { "kind": "invoke", "function": format!("f{}", i + 1) },
                { "kind": "invoke", "function": format!("f{}", i + 1) }
            ]
        }));
    }
    exp_fns.push(json!({
        "name": "f9",
        "then": [{
            "kind": "set",
            "target": out_target,
            "value": "<expression v=\"1\">&quot;x&quot;</expression>"
        }]
    }));
    let exp_dag = parse_with(
        &json!({
            "name": "Exponential DAG",
            "functions": exp_fns,
            "rules": [{
                "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                "if": [],
                "then": [{ "kind": "invoke", "function": "f0" }]
            }]
        }),
        PAGE,
        &lookup,
    )
    .unwrap();
    assert!(
        analyze(&exp_dag)
            .unwrap_err()
            .iter()
            .any(|p| p.message.contains("expanded actions")),
        "expected MAX_EXPANDED_ACTIONS refusal"
    );

    // 5. Transitive single-value scope (old(#Alpha)) & transitive FR-AUTO-042 (schedule own-page).
    let old_chip = format!("<value doc=\"{PAGE}\" of=\"old\" property=\"{PROP_A}\"/>");
    let single_caller_old = parse_with(
        &json!({
            "name": "Single caller old",
            "functions": [{
                "name": "branch_old",
                "then": [{
                    "kind": "set",
                    "target": out_target,
                    "value": format!("<expression v=\"1\">`was ${{{old_chip}}}`</expression>")
                }]
            }],
            "rules": [{
                "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                "if": [],
                "then": [{ "kind": "invoke", "function": "branch_old" }]
            }]
        }),
        PAGE,
        &lookup,
    )
    .unwrap();
    assert!(
        analyze(&single_caller_old).is_ok(),
        "{:?}",
        analyze(&single_caller_old)
    );

    let multi_caller_old = parse_with(
        &json!({
            "name": "Multi caller old",
            "functions": [{
                "name": "branch_old",
                "then": [{
                    "kind": "set",
                    "target": out_target,
                    "value": format!("<expression v=\"1\">`was ${{{old_chip}}}`</expression>")
                }]
            }],
            "rules": [
                {
                    "on": format!("<expression v=\"1\">{a_chip}.changed</expression>"),
                    "if": [],
                    "then": [{ "kind": "invoke", "function": "branch_old" }]
                },
                {
                    "on": format!("<expression v=\"1\">{b_chip}.changed</expression>"),
                    "if": [],
                    "then": [{ "kind": "invoke", "function": "branch_old" }]
                }
            ]
        }),
        PAGE,
        &lookup,
    )
    .unwrap();
    assert!(
        analyze(&multi_caller_old).is_err(),
        "old(#Alpha) in function called by both #Alpha and #Beta must be refused"
    );

    let schedule_remote = parse_with(
        &json!({
            "name": "Schedule remote fn",
            "functions": [{
                "name": "branch_remote",
                "then": [{
                    "kind": "set",
                    "target": out_target,
                    "value": format!("<expression v=\"1\"><value doc=\"{OTHER_PAGE}\" property=\"{PROP_EXT}\"/></expression>")
                }]
            }],
            "rules": [{
                "on": "<expression v=\"1\">schedule(&quot;0 9 * * *&quot;, &quot;UTC&quot;)</expression>",
                "if": [],
                "then": [{ "kind": "invoke", "function": "branch_remote" }]
            }]
        }),
        PAGE,
        &lookup,
    )
    .unwrap();
    assert!(
        analyze(&schedule_remote)
            .unwrap_err()
            .iter()
            .any(|p| p.message.contains("own values")),
        "scheduled rule invoking function reading another page must be refused (FR-AUTO-042)"
    );

    // 6. rewrite_ids rewrites doc IDs inside functions[] and If condition/then/else (FR-AUTO-129).
    let rewritten = rewrite_ids(
        &shared_stored,
        &BTreeMap::from([(PAGE.to_owned(), COPIED_PAGE.to_owned())]),
    );
    let rewritten_text = rewritten.to_string();
    assert!(
        !rewritten_text.contains(PAGE),
        "old page ID leaked after rewrite_ids:\n{rewritten_text}"
    );
    assert!(
        rewritten_text.contains(COPIED_PAGE),
        "copied page ID missing after rewrite_ids"
    );
}
