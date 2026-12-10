//! NFR-AUTO-002: nothing a member writes into an automation stops what
//! reads or runs it. Every entry point a definition, an expression, or a
//! schedule reaches is fed hostile and mutated input from a seeded
//! generator, and must end with a result or a stated error, never a panic:
//! the server must keep running, and in the browser a panic would abort the
//! WASM core. `PLANRS_FUZZ_ITERATIONS` raises the rounds; a failure prints
//! the input, so it reproduces with the same seed.

use std::collections::{BTreeMap, BTreeSet};
use std::panic::{AssertUnwindSafe, catch_unwind};

use planrs_automation::{
    Automation, Fired, Location, Members, Schedule, Slot, Trigger, analyze, conflicts, dsl, fired,
    fired_in, fired_with, listing, parse, run, run_in, run_with, schedule,
};
use serde_json::{Value, json};

/// A small, seeded xorshift: the same rounds every run.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn below(&mut self, n: usize) -> usize {
        usize::try_from(self.next() % (n.max(1) as u64)).unwrap_or(0)
    }

    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len())]
    }

    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }
}

fn rounds(default: usize) -> usize {
    std::env::var("PLANRS_FUZZ_ITERATIONS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
}

const TOKENS: &[&str] = &[
    // names the context and the language give
    "status",
    "count",
    "task",
    "task.checked",
    "task.label",
    "tags",
    "meta",
    "old",
    "old.status",
    "old.task.checked",
    "now",
    "today",
    "time",
    "time.hour",
    "time.day",
    "x",
    "it",
    // literals
    "0",
    "1",
    "-1",
    "42",
    "9223372036854775807",
    "-9223372036854775808",
    "1.5",
    "1e308",
    "-0.0",
    "\"\"",
    "\"a\"",
    "\"ü😀\"",
    "\"2006-01-02\"",
    "\"1h30m\"",
    "true",
    "false",
    "()",
    // operators
    "+",
    "-",
    "*",
    "/",
    "%",
    "**",
    "==",
    "!=",
    "<",
    ">",
    "<=",
    ">=",
    "&&",
    "||",
    "!",
    "??",
    "..",
    "..=",
    "&",
    "|",
    "^",
    "<<",
    ">>",
    ".",
    "?.",
    "=",
    "+=",
    // punctuation
    "(",
    ")",
    "[",
    "]",
    "{",
    "}",
    "#{",
    ",",
    ":",
    ";",
    "|x|",
    "|a, b|",
    "\\",
    "`",
    "${",
    "'",
    // keywords, allowed and not
    "if",
    "else",
    "in",
    "switch",
    "fn",
    "let",
    "const",
    "loop",
    "while",
    "for",
    "return",
    "throw",
    "try",
    "catch",
    "call",
    "Fn",
    "curry",
    "this",
    "import",
    "eval",
    "global",
    "private",
    // functions and methods
    "len",
    "contains",
    "to_upper",
    "sub_string",
    "split",
    "format",
    "add",
    "sub",
    "parse_int",
    "choose",
    "time.since",
    "time.till",
    "time.parse",
    "time.duration",
    "time.date",
    "now.add",
    "now.format",
    "today.add_date",
    "abs",
    "min",
    "max",
    "floor",
    "to_string",
    "range",
    "push",
    "filter",
    "map",
    "reduce",
    "all",
    "any",
    "truncate",
    "before",
    "after",
    "hours",
    // FR-AUTO-101–FR-AUTO-106: the list and number functions.
    "sum",
    "avg",
    "median",
    "percentile",
    "sort",
    "sort_by",
    "reverse",
    "unique",
    "take",
    "skip",
    "ceil",
    "clamp",
    "mod",
    // FR-AUTO-139–FR-AUTO-141: new lists and text of a list's items.
    "append",
    "append(",
    "append_all",
    "join",
    "join(\", \")",
    // FR-AUTO-107, FR-AUTO-108: users by their id.
    "user",
    "user(",
    "user(\"0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b\")",
    "\"0B7E3F4A-9C2D-4E1F-8A6B-5C4D3E2F1A0B\"",
    "has",
    // DR-0070: values written in place, and templates.
    "v_",
    "v_0190a000_0000_7000_8000_00000000d0c1_prop_0190a000_0000_7000_8000_00000000a001",
    "v_0190a000_0000_7000_8000_00000000d0c1_blk_0190a000_0000_7000_8000_0000000b10c1",
    "_f_checked",
    ".v_col_0190a000_0000_7000_8000_00000000c011",
    "old(",
    "`a ${",
    "}`",
    "\\${",
    "``",
    "#\"",
    "\"#",
    "/*",
    "*/",
    "//",
    "##",
    "\r",
    "\r\n",
    // spaces and odd characters
    " ",
    " ",
    " ",
    "\n",
    "\t",
    "\u{0}",
    "\u{feff}",
    "\u{202e}",
    "🙂",
    "é",
    "\u{10ffff}",
];

/// Expressions that make sense, to mutate.
const VALID: &[&str] = &[
    "status != \"Done\"",
    "count + 1",
    "(count ?? 0) * 2 - 3",
    "task.checked && task.label != \"\"",
    "if task.checked { \"on\" } else { \"off\" }",
    "today.add(2 * time.day).format(\"Jan 2\")",
    "time.since(now).hours() > 3",
    "#{ checked: true, label: task.label + \"!\" }",
    "tags.contains(\"x\") || tags.len() > 2",
    "old.task.checked != task.checked",
    "choose(count > 3, \"many\", \"few\")",
    "time.parse(\"2027-01-15\").before(now)",
    "status.sub_string(1, 3).to_upper()",
    // DR-0065: lambdas, and what must not be written with them.
    "tags.filter(|x| x != status).count() > 0",
    "tags.map(|x| x + \"!\").count()",
    "tags.reduce(|n, x| n + x.len(), 0)",
    "tags.all(|x| x.len() > 0) && tags.any(|x| x == \"a\")",
    "tags.find(|x| x.starts_with(\"a\")) ?? \"none\"",
    "[|g| [g].filter(g).count() > 0].filter(|g| [g].filter(g).count() > 0).count() > 0",
    "tags.filter(|x| tags.count() > 1)",
    "tags.map(|x| |y| y)",
    "tasks.filter(|t| !t.checked).map(|t| t.label).count() > 0",
    "tasks.reduce(|n, t| n + if t.checked { 1 } else { 0 }, 0)",
    // DR-0066: the page's entries and checklists, and what they got and lost.
    "page_tasks.count(|t| t.checked) > 0",
    "old.page_tasks.len() != page_tasks.len()",
    "entry.checked && old.entry.label != entry.label",
    "trigger.added.len() > 0 && trigger.removed.len() == 0",
    "(trigger.added + trigger.removed)[0].label",
    // FR-AUTO-101–FR-AUTO-106: aggregates, shaping, and number helpers.
    "tasks.sum(|t| if t.checked { 1 } else { 0 }) > 0",
    "tags.sort().reverse().take(2).count() + count.clamp(0, 3)",
    "[count, 2.5, ()].max() ?? 0 > round(1.25, 1)",
    "tasks.sort_by(|t| t.label).skip(1).map(|t| t.label).unique().count()",
    "[now, today].min().before(now) && mod(count, 7) == floor(count / 7.0)",
    "tasks.percentile(90, |t| t.label.len()) ?? 0.0 > tasks.median(|t| t.label.len()) ?? 0.0",
    // FR-AUTO-139–FR-AUTO-141: appending and joining.
    "tags.append(\"blocked\", status).append_all(tasks.map(|t| t.label)).join(\", \")",
    "().append(1, 2, 3, 4).append_all(()).map(|x| text(x)).join(())",
    // FR-AUTO-107, FR-AUTO-108: users by their id, and a list's contains.
    "status == user(\"0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b\") || \
     !tags.contains(user(\"5c4d3e2f-1a0b-4e1f-8a6b-0b7e3f4a9c2d\")) && ().contains(status)",
    // DR-0070: values written in place, and templates.
    "v_0190a000_0000_7000_8000_00000000d0c1_prop_0190a000_0000_7000_8000_00000000a001 \
     != old(v_0190a000_0000_7000_8000_00000000d0c1_prop_0190a000_0000_7000_8000_00000000a001)",
    "v_0190a000_0000_7000_8000_00000000d0c1_blk_0190a000_0000_7000_8000_0000000b10c1\
     .count(|t| t.checked && t.v_col_0190a000_0000_7000_8000_00000000c011 > 0) > 0",
    "`done at ${count}% by ${status}, ${tags.count()} tags`",
    "`${ `${task.label}!` } ``${count}`` \\${count} ${if task.checked { \"yes\" } else { \"no\" }}`",
    "tasks.map(|t| `${t.label}: ${t.checked}`).count() > 0",
];

fn random_expression(rng: &mut Rng) -> String {
    if rng.chance(50) {
        let mut text: Vec<char> = rng.pick(VALID).chars().collect();
        for _ in 0..=rng.below(4) {
            match rng.below(4) {
                0 if !text.is_empty() => {
                    let at = rng.below(text.len());
                    text.remove(at);
                }
                1 => {
                    let at = rng.below(text.len() + 1);
                    for (offset, c) in rng.pick(TOKENS).chars().enumerate() {
                        text.insert(at + offset, c);
                    }
                }
                2 if !text.is_empty() => {
                    let at = rng.below(text.len());
                    text.truncate(at);
                }
                _ => {
                    let copy = text.clone();
                    text.extend(copy);
                }
            }
        }
        return text.into_iter().collect();
    }
    let length = rng.below(40);
    let mut text = String::new();
    for _ in 0..length {
        text.push_str(rng.pick(TOKENS));
        if rng.chance(60) {
            text.push(' ');
        }
    }
    if rng.chance(2) {
        // Long, deep, and wide.
        text = "(".repeat(rng.below(400)) + &text + &")".repeat(rng.below(400));
    }
    if rng.chance(2) {
        text = "\"".to_owned() + &"a".repeat(rng.below(5000)) + "\"";
    }
    text
}

const TIMES: &[i64] = &[
    i64::MIN,
    i64::MIN + 1,
    -62_135_596_800_001, // before year 1
    -1,
    0,
    1,
    1_796_299_200_000,   // 2026-12-03
    253_402_300_799_999, // the end of 9999
    253_402_300_800_000,
    i64::MAX - 1,
    i64::MAX,
];

fn random_time(rng: &mut Rng) -> i64 {
    if rng.chance(50) {
        *rng.pick(TIMES)
    } else {
        i64::try_from(rng.next() >> rng.below(64)).unwrap_or(0)
            * if rng.chance(20) { -1 } else { 1 }
    }
}

const CRON_FIELDS: &[&str] = &[
    "*",
    "*/0",
    "*/1",
    "*/7",
    "0",
    "1",
    "5",
    "23",
    "59",
    "60",
    "-1",
    "1-5",
    "5-1",
    "0-59/15",
    "L",
    "LW",
    "15W",
    "1#2",
    "7#9",
    "5L",
    "MON",
    "mon-fri",
    "JAN",
    "DEC-JAN",
    "?",
    "a",
    "0,",
    ",",
    "+",
    "1,2,3",
    "99999999999999999999",
    "",
];

fn random_schedule(rng: &mut Rng) -> Value {
    let zone = rng
        .pick(&[
            "UTC",
            "Europe/Berlin",
            "America/Sao_Paulo",
            "Pacific/Apia",
            "Etc/GMT+14",
            "",
            " ",
            "Mars/Olympus",
            "../../etc/passwd",
            "Europe/Berlin\u{0}",
            "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz",
        ])
        .to_string();
    match rng.below(5) {
        0 => {
            let minutes: Value = match rng.below(4) {
                0 => json!(rng.below(600_000)),
                1 => json!(-1),
                2 => json!(u64::MAX),
                _ => json!(1.5),
            };
            json!({ "kind": "schedule", "every_minutes": minutes })
        }
        1 => {
            let fields: Vec<&str> = (0..rng.below(8)).map(|_| *rng.pick(CRON_FIELDS)).collect();
            json!({ "kind": "schedule", "cron": fields.join(" "), "time_zone": zone })
        }
        2 => {
            let at = rng
                .pick(&[
                    "2027-01-15T10:00",
                    "2027-03-28T02:30",
                    "2027-10-31T02:30",
                    "9999-12-31T23:59",
                    "0001-01-01T00:00",
                    "+10000-01-01T00:00",
                    "-0001-01-01T00:00",
                    "2027-02-30T10:00",
                    "2027-13-01T10:00",
                    "2027-01-15T24:00",
                    "2027-1-5T9:05",
                    "",
                    "T",
                    "2027-01-15T10:00:00Z",
                ])
                .to_string();
            json!({ "kind": "schedule", "at": at, "time_zone": zone })
        }
        3 => {
            json!({ "kind": "schedule", "cron": "0 9 * * *", "at": "2027-01-15T10:00", "time_zone": zone })
        }
        _ => json!({ "kind": "schedule" }),
    }
}

fn random_json(rng: &mut Rng, depth: usize) -> Value {
    match rng.below(if depth > 4 { 6 } else { 8 }) {
        0 => Value::Null,
        1 => json!(rng.chance(50)),
        2 => json!(random_time(rng)),
        3 => {
            let number = f64::from_bits(rng.next());
            json!(if number.is_finite() { number } else { 0.5 })
        }
        4 => json!(random_expression(rng)),
        5 => json!(rng.pick(TOKENS)),
        6 => Value::Array(
            (0..rng.below(5))
                .map(|_| random_json(rng, depth + 1))
                .collect(),
        ),
        _ => Value::Object(
            (0..rng.below(5))
                .map(|_| {
                    (
                        rng.pick(&[
                            "kind", "name", "type", "value", "handle", "when", "then", "if",
                            "context", "fields", "x",
                        ])
                        .to_string(),
                        random_json(rng, depth + 1),
                    )
                })
                .collect(),
        ),
    }
}

/// A definition that reads well, the base the rounds mutate.
fn base(expression: &str, when: &Value) -> Value {
    json!({
        "name": "Fuzz",
        "context": {
            "status": { "kind": "property", "name": "Status", "type": "string" },
            "count": { "kind": "property", "name": "Count", "type": "integer" },
            "tags": { "kind": "property", "name": "Tags", "type": "list", "item_type": "string" },
            "meta": { "kind": "property", "name": "Meta", "type": "dict" },
            // DR-0065: values inside a dictionary, at two depths.
            "stage": { "kind": "property", "name": "Meta", "path": ["stage"], "type": "string" },
            "email": { "kind": "property", "name": "Meta", "path": ["owner", "email"] },
            "task": {
                "kind": "object",
                "fields": {
                    "checked": { "name": "done", "document": "e1", "type": "boolean" },
                    "label": { "name": "title", "document": "e1", "type": "string" }
                }
            },
            // DR-0065: a whole checklist.
            "tasks": {
                "kind": "list",
                "block": "b1",
                "fields": {
                    "checked": { "name": "done", "type": "boolean" },
                    "label": { "name": "title", "type": "string" }
                }
            },
            // DR-0066: an entry of the page, and a checklist of the page.
            "entry": {
                "kind": "object",
                "fields": {
                    "checked": { "name": "checked", "block": "e1", "type": "boolean" },
                    "label": { "name": "label", "block": "e1" }
                }
            },
            "page_tasks": {
                "kind": "list",
                "block": "c1",
                "in_page": true,
                "fields": {
                    "checked": { "name": "checked", "type": "boolean" },
                    "label": { "name": "label", "type": "string" }
                }
            }
        },
        "when": [when],
        "if": [expression],
        "then": [
            { "kind": "set", "handle": "status", "value": expression },
            { "kind": "set", "handle": "email", "value": expression },
            // DR-0065: a write in each item the expression's filter keeps.
            {
                "kind": "for_each",
                "list": "tasks.filter(|t| !t.checked)",
                "item": "task_item",
                "then": [
                    { "kind": "set", "handle": "task_item.label", "value": expression },
                    { "kind": "append", "handle": "tags", "value": "task_item.label" }
                ]
            },
            // DR-0066: fields of the page's blocks, one and in each item.
            { "kind": "set", "handle": "entry.label", "value": expression },
            {
                "kind": "for_each",
                "list": "page_tasks",
                "item": "page_item",
                "then": [{ "kind": "set", "handle": "page_item.label", "value": expression }]
            }
        ]
    })
}

/// A definition with [`base`]'s values that writes only fields of the
/// page's blocks (DR-0066), untyped so any expression may be written: an
/// entry's, and, in each item, the page's checklist's; no condition.
fn page_base(expression: &str, when: &Value) -> Value {
    let mut definition = base(expression, when);
    definition["context"]["entry"]["fields"]["checked"] =
        json!({ "name": "checked", "block": "e1" });
    definition["context"]["page_tasks"]["fields"] =
        json!({ "checked": { "name": "checked" }, "label": { "name": "label" } });
    definition["if"] = json!([]);
    definition["then"] = json!([
        { "kind": "set", "handle": "entry.label", "value": expression },
        { "kind": "set", "handle": "entry.checked", "value": expression },
        {
            "kind": "for_each",
            "list": "page_tasks",
            "item": "page_item",
            "then": [{ "kind": "set", "handle": "page_item.checked", "value": expression }]
        }
    ]);
    definition
}

/// Replaces one value somewhere in `value` with something random.
fn mutate(rng: &mut Rng, value: &mut Value, depth: usize) {
    let replace = depth > 6 || rng.chance(25);
    match value {
        Value::Object(map) if !replace && !map.is_empty() => {
            let key = map
                .keys()
                .nth(rng.below(map.len()))
                .cloned()
                .unwrap_or_default();
            if rng.chance(10) {
                map.remove(&key);
            } else if let Some(inner) = map.get_mut(&key) {
                mutate(rng, inner, depth + 1);
            }
        }
        Value::Array(items) if !replace && !items.is_empty() => {
            let at = rng.below(items.len());
            mutate(rng, &mut items[at], depth + 1);
        }
        _ => *value = random_json(rng, depth),
    }
}

fn stored(rng: &mut Rng) -> BTreeMap<Location, Value> {
    let mut stored = BTreeMap::new();
    let place = |document: Option<&str>, property: &str| {
        Location::property(document.map(str::to_owned), property.to_owned())
    };
    for (document, property) in [
        (None, "Status"),
        (None, "Count"),
        (None, "Tags"),
        (None, "Meta"),
        (Some("e1"), "done"),
        (Some("e1"), "title"),
        // DR-0067: another document a member names, anything in it (no
        // entry of the page names one any more, FR-CHECK-092).
        (Some("p1"), "done"),
        (Some("p1"), "label"),
    ] {
        if rng.chance(80) {
            let value = match rng.below(5) {
                0 => json!({ "type": "string", "value": random_expression(rng) }),
                1 => json!({ "type": "integer", "value": random_time(rng) }),
                2 => {
                    json!({ "type": "list", "item_type": "string", "value": [random_json(rng, 3)] })
                }
                3 => json!({
                    "type": "dict",
                    "value": { "stage": random_json(rng, 2), "owner": random_json(rng, 3) }
                }),
                _ => random_json(rng, 2),
            };
            stored.insert(place(document, property), value);
        }
    }
    // DR-0066, DR-0067 (FR-AUTO-091): the fields of the page's entries,
    // members of its lists, plain values or arbitrary JSON of any kind, a
    // typed value among them, which a block's field reads bare.
    for block in ["e1", "e2", "e3"] {
        for field in ["checked", "label", "indent"] {
            if rng.chance(70) {
                let value = match rng.below(5) {
                    0 => json!(rng.chance(50)),
                    1 => json!(random_expression(rng)),
                    2 => json!(random_time(rng)),
                    3 => json!({
                        "type": *rng.pick(&["boolean", "string", "integer", "list", "dict"]),
                        "value": random_json(rng, 2)
                    }),
                    _ => random_json(rng, 3),
                };
                stored.insert(Location::field(block.to_owned(), field.to_owned()), value);
            }
        }
    }
    stored
}

thread_local! {
    /// Whether a panic now is a finding of [`contained`], kept quiet.
    static GUARDED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Panics inside [`contained`] are findings, said once at the end; any
/// other is said as usual.
fn quiet_findings() {
    static HOOK: std::sync::Once = std::sync::Once::new();
    HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if !GUARDED.with(std::cell::Cell::get) {
                previous(info);
            }
        }));
    });
}

/// Runs `body`; a panic is a finding, kept with what caused it.
fn contained(findings: &mut Vec<String>, what: impl Fn() -> String, body: impl FnOnce()) {
    GUARDED.with(|guarded| guarded.set(true));
    let result = catch_unwind(AssertUnwindSafe(body));
    GUARDED.with(|guarded| guarded.set(false));
    if let Err(panic) = result {
        let message = panic
            .downcast_ref::<String>()
            .cloned()
            .or_else(|| panic.downcast_ref::<&str>().map(|text| (*text).to_owned()))
            .unwrap_or_default();
        findings.push(format!("{}\n  panicked: {message}", what()));
    }
}

fn report(findings: &[String]) {
    assert!(
        findings.is_empty(),
        "{} inputs panicked; the first:\n{}",
        findings.len(),
        findings
            .iter()
            .take(5)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n---\n")
    );
}

fn env() -> dsl::Env {
    let mut env = dsl::Env::new();
    env.insert("status".into(), dsl::Type::String);
    env.insert("count".into(), dsl::Type::Integer);
    env.insert("tags".into(), dsl::Type::List { item: None });
    env.insert("meta".into(), dsl::Type::Dict);
    let entry = dsl::Type::Record {
        fields: [
            ("checked".to_owned(), dsl::Type::Boolean),
            ("label".to_owned(), dsl::Type::String),
        ]
        .into(),
    };
    env.insert("task".into(), entry.clone());
    env.insert(
        "tasks".into(),
        dsl::Type::List {
            item: Some(Box::new(entry)),
        },
    );
    env
}

/// Members for the list `tasks`: entries of documents the values may hold,
/// now and then one that lacks a field.
fn members(rng: &mut Rng) -> Members {
    let slot = |document: &str, property: &str| Slot {
        name: property.to_owned(),
        document: Some(document.to_owned()),
        block: None,
        value_type: None,
        item_type: None,
        path: Vec::new(),
        typed: false,
    };
    let list = (0..rng.below(4))
        .map(|_| {
            let document = if rng.chance(50) { "e1" } else { "e2" };
            let mut member = BTreeMap::from([
                ("checked".to_owned(), slot(document, "done")),
                ("label".to_owned(), slot(document, "title")),
            ]);
            if rng.chance(10) {
                member.remove("label");
            }
            member
        })
        .collect();
    let page_list = (0..rng.below(4)).map(|_| page_member(rng)).collect();
    Members::from([
        ("tasks".to_owned(), list),
        ("page_tasks".to_owned(), page_list),
    ])
}

/// A member of the page's checklist (DR-0066): fields of one of the page's
/// entries, now and then one naming another document's properties (which
/// the core no longer makes, FR-CHECK-092), or lacking a field.
fn page_member(rng: &mut Rng) -> BTreeMap<String, Slot> {
    let block = *rng.pick(&["e1", "e2", "e3"]);
    let field = |name: &str| Slot {
        name: name.to_owned(),
        document: None,
        block: Some(block.to_owned()),
        value_type: None,
        item_type: None,
        path: Vec::new(),
        typed: false,
    };
    let mut member = BTreeMap::from([
        ("checked".to_owned(), field("checked")),
        ("label".to_owned(), field("label")),
    ]);
    if rng.chance(15) {
        // Another document's properties, as an entry pointing at a page
        // once read them: a run stays robust to such a member.
        for (name, property) in [("checked", "done"), ("label", "title")] {
            member.insert(
                name.to_owned(),
                Slot {
                    name: property.to_owned(),
                    document: Some("p1".to_owned()),
                    block: None,
                    ..field(name)
                },
            );
        }
    }
    if rng.chance(10) {
        member.remove("label");
    }
    member
}

/// What the lists held before a change: each now and then the same, or
/// reordered, or with members added or taken out (DR-0066).
fn members_before(rng: &mut Rng, now: &Members) -> Members {
    now.iter()
        .map(|(name, list)| {
            let mut before = list.clone();
            match rng.below(4) {
                0 => {}
                1 => before.reverse(),
                2 => {
                    if !before.is_empty() {
                        before.remove(rng.below(before.len()));
                    }
                }
                _ if name == "page_tasks" => before.push(page_member(rng)),
                _ => before.clear(),
            }
            (name.clone(), before)
        })
        .collect()
}

// NFR-AUTO-002: an expression, however it is written, is checked, completed
// at any place, and run without stopping what reads it.
#[test]
fn no_expression_stops_the_language_service_or_a_run() {
    quiet_findings();
    let mut rng = Rng(0x5eed_1234_abcd_0001);
    let env = env();
    let expected_choices = [
        None,
        Some(dsl::Type::Boolean),
        Some(dsl::Type::String),
        Some(dsl::Type::Time),
    ];
    let when_choices = [
        json!({ "kind": "changed", "handle": "task.checked" }),
        json!({ "kind": "schedule", "every_minutes": 5 }),
        // DR-0066: the page's entries and checklists.
        json!({ "kind": "changed", "handle": "entry" }),
        json!({ "kind": "changed", "handle": "page_tasks" }),
        json!({ "kind": "changed", "handle": "page_tasks.checked" }),
        json!({ "kind": "added", "handle": "page_tasks" }),
        json!({ "kind": "removed", "handle": "page_tasks" }),
    ];
    // Generate every seeded round deterministically up front, then evaluate
    // chunks concurrently across cores (identical inputs and assertions).
    let cases: Vec<_> = (0..rounds(3_000))
        .map(|_| {
            let expression = random_expression(&mut rng);
            let expected = rng.pick(&expected_choices).clone();
            let when = rng.pick(&when_choices).clone();
            let values = stored(&mut rng);
            let members = members(&mut rng);
            let before = members_before(&mut rng, &members);
            let now = random_time(&mut rng);
            (expression, expected, when, values, members, before, now)
        })
        .collect();
    let workers = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .clamp(1, 8);
    let chunk_size = cases.len().div_ceil(workers).max(1);
    let env_ref = &env;
    let findings: Vec<String> = std::thread::scope(|scope| {
        let handles: Vec<_> = cases
            .chunks(chunk_size)
            .map(|chunk| {
                scope.spawn(move || {
                    let mut local_findings = Vec::new();
                    for (expression, expected, when, values, members, before, now) in chunk {
                        contained(
                            &mut local_findings,
                            || format!("check {expression:?}"),
                            || {
                                let _ = dsl::check(expression, env_ref, expected.as_ref());
                            },
                        );
                        // DR-0070: the chips of any text, and what it counts.
                        contained(
                            &mut local_findings,
                            || format!("scan {expression:?}"),
                            || {
                                let length = expression.encode_utf16().count();
                                let calls = dsl::scan(expression);
                                for call in &calls {
                                    assert!(call.from < call.to && call.to <= length);
                                    assert!(expression.get(call.bytes.clone()).is_some());
                                }
                            },
                        );
                        let length = expression.encode_utf16().count();
                        for cursor in [0, length / 2, length, length + 7, usize::MAX] {
                            contained(
                                &mut local_findings,
                                || format!("complete {expression:?} at {cursor}"),
                                || {
                                    let _ = dsl::complete(
                                        expression,
                                        cursor,
                                        env_ref,
                                        expected.as_ref(),
                                    );
                                },
                            );
                        }
                        for definition in [base(expression, when), page_base(expression, when)] {
                            contained(
                                &mut local_findings,
                                || format!("run {expression:?} at {now}"),
                                || {
                                    if let Ok(automation) = parse(&definition) {
                                        let _ = analyze(&automation);
                                        let _ = listing(&automation);
                                        let previous: BTreeMap<Location, Option<Value>> = values
                                            .iter()
                                            .map(|(place, value)| {
                                                (place.clone(), Some(value.clone()))
                                            })
                                            .collect();
                                        let _ = fired(&automation, values, &previous);
                                        let _ = fired_with(&automation, values, &previous, members);
                                        let in_page = fired_in(
                                            &automation,
                                            values,
                                            &previous,
                                            members,
                                            before,
                                        );
                                        for fire in in_page.into_iter().chain([
                                            Fired::Schedule,
                                            Fired::Changed {
                                                handle: "task.checked".into(),
                                            },
                                            Fired::Added {
                                                handle: "tags".into(),
                                                items: vec![json!("x")],
                                            },
                                            Fired::Removed {
                                                handle: "page_tasks".into(),
                                                items: vec![json!({ "checked": true, "label": 1 })],
                                            },
                                        ]) {
                                            let _ =
                                                run(&automation, values, &previous, &fire, *now);
                                            let _ = run_with(
                                                &automation,
                                                values,
                                                &previous,
                                                members,
                                                &fire,
                                                *now,
                                            );
                                            let _ = run_in(
                                                &automation,
                                                values,
                                                &previous,
                                                members,
                                                before,
                                                &fire,
                                                *now,
                                            );
                                        }
                                    }
                                },
                            );
                        }
                    }
                    local_findings
                })
            })
            .collect();
        let mut all = Vec::new();
        for handle in handles {
            all.extend(handle.join().unwrap_or_default());
        }
        all
    });
    report(&findings);
}

// NFR-AUTO-002: a definition, however it is shaped, is read, checked,
// listed, compared, and scheduled without stopping what reads it.
#[test]
fn no_definition_stops_what_reads_it() {
    quiet_findings();
    let mut rng = Rng(0x5eed_1234_abcd_0002);
    let mut findings = Vec::new();
    let others: Vec<(String, Automation)> = [
        base(
            "status != \"x\"",
            &json!({ "kind": "changed", "handle": "status" }),
        ),
        base(
            "count > 1",
            &json!({ "kind": "schedule", "every_minutes": 60 }),
        ),
    ]
    .iter()
    .enumerate()
    .filter_map(|(index, value)| {
        parse(value)
            .ok()
            .map(|automation| (format!("o{index}"), automation))
    })
    .collect();
    for _ in 0..rounds(3_000) {
        let mut definition = if rng.chance(15) {
            random_json(&mut rng, 0)
        } else {
            base(rng.pick(VALID), &random_schedule(&mut rng))
        };
        for _ in 0..rng.below(4) {
            mutate(&mut rng, &mut definition, 0);
        }
        if rng.chance(30) && definition.is_object() {
            definition["when"] = Value::Array(
                (0..rng.below(4))
                    .map(|_| random_schedule(&mut rng))
                    .collect(),
            );
        }
        let (anchor, due, now) = (
            rng.chance(70).then(|| random_time(&mut rng)),
            rng.chance(70).then(|| random_time(&mut rng)),
            random_time(&mut rng),
        );
        let shown = definition.to_string();
        contained(
            &mut findings,
            || format!("definition {shown} anchor {anchor:?} due {due:?} now {now}"),
            || {
                let Ok(automation) = parse(&definition) else {
                    return;
                };
                let _ = analyze(&automation);
                let _ = listing(&automation);
                let _ = conflicts("fuzz", &automation, &others);
                let _ = schedule::next_run(&automation, anchor, due, now);
                for trigger in &automation.when {
                    if let Trigger::Schedule(rule) = trigger {
                        let _ = rule.rule();
                        let _ = schedule::next_runs(rule, now, 5);
                    }
                }
            },
        );
    }
    // Every rule against every extreme time.
    for when in (0..400).map(|_| random_schedule(&mut rng)) {
        let Ok(rule) = serde_json::from_value::<Schedule>({
            let mut when = when.clone();
            if let Value::Object(map) = &mut when {
                map.remove("kind");
            }
            when
        }) else {
            continue;
        };
        for &now in TIMES {
            let shown = when.to_string();
            contained(
                &mut findings,
                || format!("schedule {shown} at {now}"),
                || {
                    let _ = schedule::next_runs(&rule, now, 3);
                },
            );
        }
    }
    report(&findings);
}

/// A chip or a call by its line, its column (in characters, from 1), and
/// its name (`old(`, `added(`, `removed(`, `edited(`, or `user(` for a
/// call).
type Place = (usize, usize, String);
type Places = BTreeSet<Place>;

/// Where Rhai's own syntax tree holds a chip or a call of `old`, `added`,
/// `removed`, `edited`, or `user` (DR-0070, DR-0074), each as its line, its
/// column (in characters, from 1), and what it is: a value chip's or a
/// column chip's name, or the call's name and `(`; and the parameters of
/// the functions written in it. None when Rhai does not compile it.
fn rhai_chips(text: &str) -> Option<(Places, BTreeSet<String>)> {
    let is_chip = |name: &str| dsl::value_chip(name).is_some() || dsl::column_chip(name).is_some();
    let mut engine = rhai::Engine::new_raw();
    engine.set_optimization_level(rhai::OptimizationLevel::None);
    let ast = engine.compile_expression(text).ok()?;
    let mut found = BTreeSet::new();
    // Chips Rhai holds as no value: a map's key, a function's or a method's
    // name, which the checker refuses (DR-0070).
    let mut elsewhere = BTreeSet::new();
    ast.walk(&mut |path: &[rhai::ASTNode<'_>]| {
        let entry = match path.last() {
            Some(rhai::ASTNode::Expr(rhai::Expr::Variable(variable, _, position)))
                if dsl::value_chip(&variable.1).is_some() =>
            {
                Some((*position, variable.1.to_string()))
            }
            Some(rhai::ASTNode::Expr(rhai::Expr::Property(property, position)))
                if dsl::column_chip(&property.2).is_some() =>
            {
                Some((*position, property.2.to_string()))
            }
            Some(rhai::ASTNode::Expr(
                rhai::Expr::FnCall(call, position) | rhai::Expr::MethodCall(call, position),
            )) if SCANNED_CALLS.contains(&call.name.as_str()) => {
                Some((*position, format!("{}(", call.name)))
            }
            Some(rhai::ASTNode::Expr(
                rhai::Expr::FnCall(call, _) | rhai::Expr::MethodCall(call, _),
            )) if is_chip(&call.name) => {
                elsewhere.insert(call.name.to_string());
                None
            }
            Some(rhai::ASTNode::Expr(rhai::Expr::Map(map, _))) => {
                for (key, _) in &map.0 {
                    if is_chip(&key.name) {
                        elsewhere.insert(key.name.to_string());
                    }
                }
                None
            }
            _ => None,
        };
        if let Some((position, name)) = entry
            && let (Some(line), Some(column)) = (position.line(), position.position())
        {
            found.insert((line, column, name));
        }
        true
    });
    elsewhere.extend(
        ast.iter_functions()
            .flat_map(|function| function.params)
            .map(str::to_owned),
    );
    Some((found, elsewhere))
}

/// The functions whose calls the scanner reports (DR-0070, DR-0074).
const SCANNED_CALLS: [&str; 5] = ["old", "added", "removed", "edited", "user"];

/// Rhai that compiles, built of terms holding chips in code, in text, and
/// in comments, and calls the scanner reports (DR-0070, DR-0074).
fn chip_expression(rng: &mut Rng) -> String {
    const CHIPS: &[&str] = &[
        "v_0190a000_0000_7000_8000_00000000d0c1_prop_0190a000_0000_7000_8000_00000000a001",
        "v_0190a000_0000_7000_8000_00000000d0c1_blk_0190a000_0000_7000_8000_0000000b10c1",
        "v_0190a000_0000_7000_8000_00000000d0c1_blk_0190a000_0000_7000_8000_0000000b10c1_f_checked",
    ];
    const COLUMN: &str = "v_col_0190a000_0000_7000_8000_00000000c011";
    const TERMS: &[&str] = &[
        "@",
        "old(@)",
        "old( @ )",
        "\"a @ b\"",
        "`a ${@} b`",
        "`${ `${@}` } ${ \"}\" }`",
        "`\\${@} ${@}`",
        "`a``@`` ${ @ }`",
        "/* @ */ @",
        "/* /* @ */ */ 1",
        "#\"@\"#",
        "##\"\"# @\"##",
        "'c'",
        "@.len()",
        "[@, 1].len()",
        "#{ a: @ }.a",
        "@.map(|r| r.%)",
        "@.filter(|t| t.checked && t.% > @).len()",
        "if @ { @ } else { \"@\" }",
        "x.%",
        // Chips where Rhai holds no value, which the checker refuses: a
        // key, a function, a method.
        "#{ @: 1 }.len()",
        "@(1)",
        "x.%()",
        "old!(@)",
        "@.old()",
        "r?.%",
        // The change's calls and users (DR-0074): around a chip, around
        // more, as a method, and in text.
        "added(@).len()",
        "removed( @ )",
        "x.edited(@)",
        "user(\"0190a000-0000-7000-8000-0000000000a1\")",
        "user!(\"0190a000-0000-7000-8000-0000000000a1\")",
        "x.user(\"0190a000-0000-7000-8000-0000000000a1\")",
        "user(@)",
        "\"user(\\\"0190a000-0000-7000-8000-0000000000a1\\\")\"",
        "`${user(\"0190a000-0000-7000-8000-0000000000a1\")}`",
        "old(r.checked)",
    ];
    let mut text = String::new();
    for index in 0..=rng.below(5) {
        if index > 0 {
            text.push_str(rng.pick(&[" + ", " == ", " &&\n", " || ", " // @\n+ "]));
        }
        text.push_str(rng.pick(TERMS));
    }
    let mut out = String::new();
    for c in text.chars() {
        match c {
            '@' => out.push_str(rng.pick(CHIPS)),
            '%' => out.push_str(COLUMN),
            c => out.push(c),
        }
    }
    out
}

/// The same of what the scanner finds in `text`.
fn scanned_chips(text: &str) -> Places {
    dsl::scan(text)
        .into_iter()
        .map(|found| {
            let before = &text[..found.bytes.start];
            let line = before.matches('\n').count() + 1;
            let column = before
                .rsplit('\n')
                .next()
                .unwrap_or_default()
                .chars()
                .count()
                + 1;
            let name = match found.what.call() {
                Some(call) => format!("{call}("),
                None => text[found.bytes].to_owned(),
            };
            (line, column, name)
        })
        .collect()
}

// DR-0070: for every expression Rhai compiles (the scanner's shared cases
// and the fuzzed ones), the chips and calls of `old` the scanner finds are
// those Rhai's own syntax tree holds, where it holds them; a chip the tree
// holds as no value (a function's parameter, a map's key, a function's or a
// method's name) is one the checker refuses.
#[test]
fn the_scanner_reads_chips_as_rhai_does() {
    let vectors: Value = serde_json::from_str(include_str!("scan-vectors.json")).unwrap();
    let mut texts: Vec<String> = vectors["cases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| case["text"].as_str().unwrap().to_owned())
        .collect();
    let mut rng = Rng(0x5eed_1234_abcd_0070);
    texts.extend((0..rounds(3_000)).map(|_| random_expression(&mut rng)));
    texts.extend((0..rounds(3_000)).map(|_| chip_expression(&mut rng)));
    let mut compared = 0;
    for text in texts {
        let Some((rhai, elsewhere)) = rhai_chips(&text) else {
            continue;
        };
        let scanned = scanned_chips(&text);
        // Where each is: its line and column; each line's names, counted,
        // after a template's `\${`, past which Rhai counts a column short;
        // and the whole text's names, counted, with a carriage return, which
        // Rhai counts as a line of its own.
        let key: fn(&Place) -> Place = if text.contains('\r') {
            |(_, _, name)| (0, 0, name.clone())
        } else if text.contains("\\${") {
            |(line, _, name)| (*line, 0, name.clone())
        } else {
            |place| place.clone()
        };
        let counted = |found: &Places| {
            let mut counted: BTreeMap<Place, usize> = BTreeMap::new();
            for place in found {
                *counted.entry(key(place)).or_default() += 1;
            }
            counted
        };
        let (rhai, scanned) = (counted(&rhai), counted(&scanned));
        for (place, count) in &rhai {
            assert!(
                scanned.get(place).is_some_and(|found| found >= count),
                "{text:?}: Rhai holds {rhai:?}, the scanner found {scanned:?}"
            );
        }
        for (place, count) in &scanned {
            assert!(
                rhai.get(place) == Some(count) || elsewhere.contains(&place.2),
                "{text:?}: the scanner found {place:?}, which Rhai holds as {rhai:?}"
            );
        }
        compared += 1;
    }
    assert!(compared > rounds(3_000) / 2, "{compared}");
}

// DR-0074 decision 9, step 1 (E2, the E1 review): Rhai's line and column
// of every name and call its syntax tree holds is the character where the
// scanner finds it, carriage returns (a line of their own after a `//`
// comment and after a template's backtick) and a template's `\${` (a
// column short) included, which a split at line feeds misplaces.
#[test]
fn rhai_places_characters_as_its_tokenizer_does() {
    use planrs_automation::dsl::document::rhai_index;
    let vectors: Value = serde_json::from_str(include_str!("scan-vectors.json")).unwrap();
    let chip = "v_0190a000_0000_7000_8000_00000000d0c1_prop_0190a000_0000_7000_8000_00000000a001";
    let mut texts: Vec<String> = vectors["cases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| case["text"].as_str().unwrap().to_owned())
        .collect();
    // The quirks' own cases, each Rhai compiles (E3: the `//`-plus-CR
    // cases joined by a `+`, so Rhai's parser reads them).
    let quirk_cases = [
        format!("1 + // a\r{chip}"),
        format!("1 + // a\r\n{chip} + // b\r\r{chip}"),
        format!("`\r{chip}` + {chip}"),
        format!("`\r\n${{{chip}}}` + {chip}"),
        format!("`\\${{a}} \\${{b}} ${{{chip}}}` + {chip}"),
        format!("`a\r\nb` + /* \r */ {chip} + \"\\\r\nc\" + {chip}"),
        format!("#\"a\r\n\"# + old({chip})"),
    ];
    for text in &quirk_cases {
        assert!(
            rhai_chips(text).is_some_and(|(rhai, _)| !rhai.is_empty()),
            "Rhai does not compile {text:?}"
        );
    }
    texts.extend(quirk_cases);
    let mut rng = Rng(0x5eed_1234_abcd_e2e2);
    texts.extend((0..rounds(3_000)).map(|_| chip_expression(&mut rng)));
    let (mut compared, mut quirky) = (0, 0);
    for text in texts {
        let Some((rhai, _)) = rhai_chips(&text) else {
            continue;
        };
        let scanned: BTreeMap<usize, String> = dsl::scan(&text)
            .into_iter()
            .map(|found| {
                let index = text[..found.bytes.start].chars().count();
                let name = match found.what.call() {
                    Some(call) => format!("{call}("),
                    None => text[found.bytes].to_owned(),
                };
                (index, name)
            })
            .collect();
        for (line, column, name) in &rhai {
            let index = rhai_index(&text, *line, *column);
            assert_eq!(
                scanned.get(&index),
                Some(name),
                "{text:?}: Rhai holds {name} at line {line}, column {column}, placed at {index}; \
                 the scanner found {scanned:?}"
            );
        }
        compared += 1;
        if !rhai.is_empty() && (text.contains('\r') || text.contains("\\${")) {
            quirky += 1;
        }
    }
    assert!(compared > rounds(3_000) / 2, "{compared}");
    assert!(quirky >= 7, "{quirky}");
}

// ------------------------------------------------------------ DR-0074 E1

/// Pieces of Rhai that hold, or come close to, what import lifts: chips,
/// columns, users, the change's calls, an item's fields, and the text
/// around them that hides or joins them.
const PASTE: &[&str] = &[
    "v_0190a000_0000_7000_8000_00000000d0c1_prop_0190a000_0000_7000_8000_00000000a001",
    "v_0190a000_0000_7000_8000_00000000d0c1_blk_0190a000_0000_7000_8000_0000000b10c1",
    "v_0190a000_0000_7000_8000_00000000d0c1_blk_0190a000_0000_7000_8000_0000000b10c1_f_1st",
    ".v_col_0190a000_0000_7000_8000_00000000c011",
    "user(\"0190a000-0000-7000-8000-0000000000a1\")",
    "user(\"0190A000-0000-7000-8000-0000000000a1\")",
    "old(",
    "added(",
    "removed (",
    "edited!(",
    ")",
    "t.checked",
    "t.label",
    "t",
    ".",
    "x",
    "1",
    " ",
    "\n",
    "\r\n",
    "\"",
    "\\",
    "`",
    "${",
    "}",
    "\\${",
    "/*",
    "*/",
    "//",
    "#\"",
    "\"#",
    "'",
    "😀",
    "é",
    "${\"\\\\\"}",
    "${\"\\r\"}",
];

fn paste(rng: &mut Rng) -> String {
    (0..rng.below(16)).map(|_| *rng.pick(PASTE)).collect()
}

/// Code text that is Rhai of its own, closing what it opens, and spells
/// no node: what a document's code holds when it reads back as itself.
const CLEAN: &[&str] = &[
    " + ", " == ", "x", "1", "é", "😀", "\n", " ", "(", ")", ".len()", "[", "]",
];

/// A document of random pieces: code, or a template, its code text
/// [`CLEAN`] when `clean`, and its template text any text.
fn random_document(rng: &mut Rng, clean: bool) -> planrs_richtext::expression::Expression {
    use planrs_richtext::expression::{
        Expression, ItemField, ItemNode, Of, Part, Piece, ValueAt, ValueNode,
    };
    const ID: &str = "0190a000-0000-7000-8000-00000000a001";
    let value = |rng: &mut Rng| ValueNode {
        doc: ID.to_owned(),
        at: match rng.below(3) {
            0 => ValueAt::Property {
                property: ID.to_owned(),
            },
            1 => ValueAt::Field {
                block: ID.to_owned(),
                field: "checked".to_owned(),
            },
            _ => ValueAt::Cell {
                block: ID.to_owned(),
                row: ID.to_owned(),
                column: ID.to_owned(),
            },
        },
        of: rng.chance(30).then(|| *rng.pick(&Of::ALL)),
    };
    let item = |rng: &mut Rng| ItemNode {
        field: if rng.chance(50) {
            ItemField::Field("label".to_owned())
        } else {
            ItemField::Column(ID.to_owned())
        },
        old: rng.chance(30),
    };
    let code = |rng: &mut Rng| -> String {
        if clean {
            (0..=rng.below(6)).map(|_| *rng.pick(CLEAN)).collect()
        } else {
            paste(rng)
        }
    };
    let pieces = |rng: &mut Rng| -> Vec<Piece> {
        (0..rng.below(8))
            .map(|_| match rng.below(6) {
                0 => Piece::Value(value(rng)),
                1 => Piece::Column(ID.to_owned()),
                2 => Piece::User(ID.to_owned()),
                3 => Piece::Item(item(rng)),
                _ => Piece::Text(code(rng)),
            })
            .collect()
    };
    if rng.chance(60) {
        Expression::Code(pieces(rng))
    } else {
        Expression::Template(
            (0..rng.below(8))
                .map(|_| match rng.below(5) {
                    0 => Part::Value(value(rng)),
                    1 => Part::Item(item(rng)),
                    2 => Part::Code(pieces(rng)),
                    _ => Part::Text(paste(rng)),
                })
                .collect(),
        )
    }
}

// NFR-AUTO-002, DR-0074 decisions 4 and 6: any document generates, its
// span map maps any range, its nodes are checked, and any paste imports,
// without a panic. A paste imports as a document that generates it
// unchanged, and so does a code document's Rhai; the Rhai stays within
// decision 4's bound; and a document whose nodes agree with its Rhai and
// whose code is Rhai of its own (a template's text any text) imports back
// as itself.
#[test]
fn documents_and_pastes_round_trip_without_stopping_anything() {
    use planrs_automation::dsl::document::{generate, import, import_template};
    use planrs_richtext::expression::Expression;
    quiet_findings();
    let mut rng = Rng(0x5eed_1234_abcd_0074);
    let mut findings = Vec::new();
    for _ in 0..rounds(3_000) {
        let item = rng.chance(50).then_some("t");
        let text = paste(&mut rng);
        contained(
            &mut findings,
            || format!("import {text:?} in {item:?}"),
            || {
                let imported = import(&text, item).unwrap();
                assert_eq!(generate(&imported, item).rhai, text);
                if let Some(template) = import_template(&text, item).unwrap() {
                    let again = generate(&template, item).rhai;
                    assert_eq!(import_template(&again, item).unwrap(), Some(template));
                }
            },
        );
        let clean = rng.chance(50);
        let document = random_document(&mut rng, clean).canonical();
        contained(
            &mut findings,
            || format!("generate {document:?} in {item:?}"),
            || {
                let generated = generate(&document, item);
                let units = generated.rhai.encode_utf16().count();
                let end = generated.positions(units..units).start;
                for at in [0, units / 3, units / 2, units, units + 5] {
                    let range = generated.positions(at.min(units / 2)..at);
                    assert!(range.start <= range.end && range.end <= end.max(1));
                }
                let bound = 7 * document.text_bytes() + 180 * document.nodes() + 16;
                assert!(generated.rhai.len() <= bound, "{}", generated.rhai);
                let back = match &document {
                    Expression::Template(_) => import_template(&generated.rhai, item).unwrap(),
                    Expression::Code(_) => Some(import(&generated.rhai, item).unwrap()),
                };
                // Code imports as Rhai that generates the same text; a
                // template reads its text as Rhai does.
                if let (Expression::Code(_), Some(back)) = (&document, &back) {
                    assert_eq!(generate(back, item).rhai, generated.rhai);
                }
                if clean && generated.problems().is_empty() {
                    assert_eq!(back.as_ref(), Some(&document), "{}", generated.rhai);
                }
            },
        );
    }
    report(&findings);
}

// DR-0074 decision 4: import and the two-way check walk their text once,
// however many nodes it holds, so their cost is linear in it (the spike
// looked each node's place up with a walk of its own).
#[test]
fn import_and_the_check_walk_their_text_once() {
    use planrs_automation::dsl::document::{generate, import, import_template, walked};
    let chip = "v_0190a000_0000_7000_8000_00000000d0c1_prop_0190a000_0000_7000_8000_00000000a001";
    let user = "user(\"0190a000-0000-7000-8000-0000000000a1\")";
    // 500 fits import's bound (MAX_IMPORT_BYTES).
    for count in [10, 100, 500] {
        let text: String = (0..count)
            .map(|index| match index % 4 {
                0 => format!("{chip} + "),
                1 => format!("old({chip}) + "),
                2 => format!("{user} + "),
                _ => "t.checked + \"x\" + ".to_owned(),
            })
            .collect();
        let chars = text.chars().count();
        let (document, walked_import) = walked(|| import(&text, Some("t")).unwrap());
        assert!(
            walked_import <= chars,
            "{count}: {walked_import} for {chars}"
        );
        let generated = generate(&document, Some("t"));
        let (problems, walked_check) = walked(|| generated.problems());
        assert!(problems.is_empty());
        assert!(walked_check <= generated.rhai.chars().count(), "{count}");
        let template = format!("`{}`", text.replace(" + ", "${1} "));
        let (_, walked_template) = walked(|| import_template(&template, Some("t")));
        assert!(walked_template <= 2 * template.chars().count(), "{count}");
    }
}

// DR-0074 decision 4 (E2, the E1 review): not only the walk but all the
// work of import and of the two-way check is a bounded multiple of their
// text: each character the walk passes, each it looks ahead at (past a
// call's name to its bracket over spaces and comments, a chip inside
// `old(`, a user's id, a raw string), each character of a name read, and
// each entry of the maps import builds, on text built to make lookaheads
// and maps as costly as they can be, as long as the import bound allows.
#[test]
fn import_and_the_check_cost_a_bounded_multiple_of_their_text() {
    use planrs_automation::dsl::document::{
        MAX_IMPORT_BYTES, generate, import, import_template, worked,
    };
    let chip = "v_0190a000_0000_7000_8000_00000000d0c1_prop_0190a000_0000_7000_8000_00000000a001";
    let long_name = "a".repeat(200);
    let shapes: Vec<(&str, String)> = vec![
        ("calls before spaces", format!("old{} ", " ".repeat(64))),
        (
            "calls before comments",
            "old /* a comment */ ! /* more */ ".to_owned(),
        ),
        ("calls before line comments", "user // a\n".to_owned()),
        (
            "change calls around long names",
            format!("old({long_name} "),
        ),
        ("change calls around chips", format!("old({chip}) + ")),
        (
            "users",
            "user(\"0190a000-0000-7000-8000-0000000000a1\") + ".to_owned(),
        ),
        (
            "users not closed",
            "user(\"0190a000-0000-7000-8000-0000000000a".to_owned(),
        ),
        ("calls of calls", "old(user(added(".to_owned()),
        (
            "item fields",
            "t.checked + t.label + old(t.label) + ".to_owned(),
        ),
        ("names after dots", "t.t.t.t.t.".to_owned()),
        ("raw strings", "##\"x\"# \"## + ".to_owned()),
        ("templates", "`a ${old(b)} ``c`` \\${d}` + ".to_owned()),
        ("long names", format!("{long_name} + ")),
        ("chips", format!("{chip} + ")),
    ];
    for (name, piece) in shapes {
        let mut ratios = Vec::new();
        for count in [10, 100, 1_000_000] {
            let text = piece.repeat(count.min(MAX_IMPORT_BYTES / piece.len()));
            let chars = text.chars().count();
            let (document, imported) = worked(|| import(&text, Some("t")).unwrap());
            let generated = generate(&document, Some("t"));
            let (_, checked) = worked(|| generated.problems());
            let template = format!("`{}`", text.replace('`', "``"));
            let (_, templated) = worked(|| import_template(&template, Some("t")));
            let work = imported.max(checked).max(templated);
            assert!(
                work <= 16 * chars,
                "{name}: {work} for {chars} characters ({imported}, {checked}, {templated})"
            );
            ratios.push(work / chars.max(1));
        }
        // As long as fits: no more work a character than when short.
        assert!(ratios[2] <= ratios[0] + 2, "{name}: {ratios:?}");
    }
}

/// Pieces of a header (DR-0071 decision 2), beside [`PASTE`]'s.
const HEADER: &[&str] = &[
    ".changed",
    ".added",
    ".removed",
    ".checked",
    ".owner",
    ", ",
    "schedule(\"0 9 * * *\"",
    "schedule(\"x\"",
    "every(",
    "at(\"2026-12-24 10:00\"",
    "at(\"1999-01-01 00:00\"",
    "time.minute",
    "time.week",
    "30 * ",
    "7 * ",
    "time.duration(\"90m\")",
    ", \"Europe/Lisbon\"",
    ", \"Mars/Olympus\"",
    ")",
    "now < ",
    "today",
];

fn header_text(rng: &mut Rng) -> String {
    (0..rng.below(16))
        .map(|_| {
            if rng.chance(60) {
                *rng.pick(HEADER)
            } else {
                *rng.pick(PASTE)
            }
        })
        .collect()
}

// NFR-AUTO-002, DR-0071 package T1: any header, as Rhai or as a document,
// is read; any document is checked, completed, and read in any rule, the
// For each's items from any list; none of it panics, and every problem
// lies within the document.
#[test]
fn headers_and_rules_never_stop_the_checker() {
    use planrs_automation::dsl::document::{
        check_rule_document, complete_rule_document, generate, import, value_name,
    };
    use planrs_automation::dsl::header::{HeaderContext, check_header, read_header};
    use planrs_automation::dsl::reads::reads_document;
    use planrs_automation::dsl::scope::{FORMULA, Rule, origin_of};
    use planrs_automation::plugins::PluginCatalog;
    use planrs_richtext::expression::{ValueAt, ValueNode};
    const ID: &str = "0190a000-0000-7000-8000-00000000a001";
    let named = |at: ValueAt| {
        value_name(&ValueNode {
            doc: ID.to_owned(),
            at,
            of: None,
        })
    };
    let mut values = env();
    let list = values.get("tasks").cloned().unwrap_or(dsl::Type::Any);
    let property = named(ValueAt::Property {
        property: ID.to_owned(),
    });
    let block = named(ValueAt::Block {
        block: ID.to_owned(),
    });
    values.insert(property.clone(), dsl::Type::String);
    values.insert(block.clone(), list);
    values.insert(
        named(ValueAt::Field {
            block: ID.to_owned(),
            field: "checked".to_owned(),
        }),
        dsl::Type::Boolean,
    );
    values.insert(PASTE[0].to_owned(), dsl::Type::Dict);
    values.insert(PASTE[1].to_owned(), dsl::Type::List { item: None });
    let catalog = PluginCatalog::default();
    quiet_findings();
    let mut rng = Rng(0x5eed_1234_abcd_0071);
    let mut findings = Vec::new();
    for _ in 0..rounds(3_000) {
        let text = header_text(&mut rng);
        let context = HeaderContext {
            env: &values,
            page: if rng.chance(80) { ID } else { "elsewhere" },
            now: *rng.pick(TIMES),
            plugins: None,
            lenient_plugins: false,
        };
        contained(
            &mut findings,
            || format!("header {text:?}"),
            || {
                let length = text.encode_utf16().count();
                let read = read_header(&text, context);
                for diagnostic in &read.diagnostics {
                    assert!(diagnostic.from <= diagnostic.to && diagnostic.to <= length);
                }
                let document = import(&text, None).unwrap();
                let checked = check_header(&document, context);
                if let Some(header) = &checked.header {
                    assert!(!header.events.is_empty() && header.events.len() <= 8);
                    let _ = header.rule();
                }
            },
        );
        let item = rng.chance(50).then_some("t");
        let document = if rng.chance(50) {
            let clean = rng.chance(50);
            random_document(&mut rng, clean)
        } else {
            import(&header_text(&mut rng), item).unwrap_or_default()
        };
        let list = header_text(&mut rng);
        let rule = match rng.below(4) {
            0 => FORMULA,
            1 => Rule {
                scope: Some(block.clone()),
                item: origin_of(&list),
                ..Rule::default()
            },
            2 => Rule {
                scope: Some(property.clone()),
                schedule: rng.chance(50),
                zoned: rng.chance(50),
                ..Rule::default()
            },
            _ => Rule {
                schedule: true,
                zoned: true,
                ..Rule::default()
            },
        };
        let mut env = values.clone();
        env.insert("t".to_owned(), dsl::Type::Any);
        contained(
            &mut findings,
            || format!("rule {rule:?} on {document:?} in {item:?}"),
            || {
                let end = generate(&document, item)
                    .spans
                    .last()
                    .map_or(1, |span| span.positions.end.max(1));
                let found = check_rule_document(&document, item, &env, None, &catalog, &rule);
                for diagnostic in &found.diagnostics {
                    assert!(
                        diagnostic.from <= diagnostic.to && diagnostic.to <= end,
                        "{diagnostic:?}"
                    );
                }
                let _ = complete_rule_document(&document, item, end, &env, None, &catalog, &rule);
                let _ = reads_document(&document, item, Some(&block));
                let _ = rule.item_write();
            },
        );
    }
    report(&findings);
}
