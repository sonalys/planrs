//! NFR-AUTO-002: nothing a member writes into an automation stops what
//! reads or runs it. Every entry point a definition, an expression, or a
//! schedule reaches is fed hostile and mutated input from a seeded
//! generator, and must end with a result or a stated error, never a panic:
//! the server must keep running, and in the browser a panic would abort the
//! WASM core. `PLANRS_FUZZ_ITERATIONS` raises the rounds; a failure prints
//! the input, so it reproduces with the same seed.

use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind};

use planrs_automation::{
    Automation, Fired, Location, Members, Schedule, Slot, Trigger, analyze, conflicts, dsl, fired,
    fired_with, listing, parse, run, run_with, schedule,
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
            }
        ]
    })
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
    stored
}

thread_local! {
    /// Whether a panic now is a finding of [`contained`], kept quiet.
    static GUARDED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Panics inside [`contained`] are findings, said once at the end; any
/// other is said as usual.
fn quiet_findings() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if !GUARDED.with(std::cell::Cell::get) {
            previous(info);
        }
    }));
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
    Members::from([("tasks".to_owned(), list)])
}

// NFR-AUTO-002: an expression, however it is written, is checked, completed
// at any place, and run without stopping what reads it.
#[test]
fn no_expression_stops_the_language_service_or_a_run() {
    quiet_findings();
    let mut rng = Rng(0x5eed_1234_abcd_0001);
    let env = env();
    let mut findings = Vec::new();
    for _ in 0..rounds(3_000) {
        let expression = random_expression(&mut rng);
        let expected = [
            None,
            Some(dsl::Type::Boolean),
            Some(dsl::Type::String),
            Some(dsl::Type::Time),
        ];
        let expected = rng.pick(&expected).clone();
        contained(
            &mut findings,
            || format!("check {expression:?}"),
            || {
                let _ = dsl::check(&expression, &env, expected.as_ref());
            },
        );
        let length = expression.encode_utf16().count();
        for cursor in [0, length / 2, length, length + 7, usize::MAX] {
            contained(
                &mut findings,
                || format!("complete {expression:?} at {cursor}"),
                || {
                    let _ = dsl::complete(&expression, cursor, &env, expected.as_ref());
                },
            );
        }
        let when = if rng.chance(50) {
            json!({ "kind": "changed", "handle": "task.checked" })
        } else {
            json!({ "kind": "schedule", "every_minutes": 5 })
        };
        let definition = base(&expression, &when);
        let values = stored(&mut rng);
        let members = members(&mut rng);
        let now = random_time(&mut rng);
        contained(
            &mut findings,
            || format!("run {expression:?} at {now}"),
            || {
                if let Ok(automation) = parse(&definition) {
                    let _ = analyze(&automation);
                    let _ = listing(&automation);
                    let previous: BTreeMap<Location, Option<Value>> = values
                        .iter()
                        .map(|(place, value)| (place.clone(), Some(value.clone())))
                        .collect();
                    let _ = fired(&automation, &values, &previous);
                    let _ = fired_with(&automation, &values, &previous, &members);
                    for fire in [
                        Fired::Schedule,
                        Fired::Changed {
                            handle: "task.checked".into(),
                        },
                        Fired::Added {
                            handle: "tags".into(),
                            items: vec![json!("x")],
                        },
                    ] {
                        let _ = run(&automation, &values, &previous, &fire, now);
                        let _ = run_with(&automation, &values, &previous, &members, &fire, now);
                    }
                }
            },
        );
    }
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
