//! An automation written out as one Rhai listing (FR-AUTO-008): what the
//! visual editor built, readable by anyone reviewing which changes run which
//! automation and what it writes. It is a view of the stored automation; the
//! stored automation, not the listing, is what runs.

use std::fmt::Write as _;

use crate::model::{Action, Automation, Trigger};

/// The listing of `automation`.
#[must_use]
pub fn listing(automation: &Automation) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "// {}", automation.name.trim());
    if !automation.enabled {
        out.push_str("// disabled: never runs\n");
    }
    for trigger in &automation.when {
        let _ = match trigger {
            Trigger::Changed { handle } => writeln!(
                out,
                "// WHEN {handle} changes (on the device that changes it, offline too)"
            ),
            Trigger::Added { handle } => writeln!(
                out,
                "// WHEN {handle} gets an item or a key (on the device that changes it, offline too)"
            ),
            Trigger::Removed { handle } => writeln!(
                out,
                "// WHEN {handle} loses an item or a key (on the device that changes it, offline too)"
            ),
            Trigger::Schedule(schedule) => match schedule.rule() {
                Ok(crate::schedule::Rule::Every(1)) => {
                    writeln!(out, "// WHEN every minute (on the server)")
                }
                Ok(crate::schedule::Rule::Every(minutes)) => {
                    writeln!(out, "// WHEN every {minutes} minutes (on the server)")
                }
                Ok(crate::schedule::Rule::Cron { pattern, zone }) => {
                    writeln!(out, "// WHEN cron \"{pattern}\" in {zone} (on the server)")
                }
                Ok(crate::schedule::Rule::At { local, zone }) => writeln!(
                    out,
                    "// WHEN once at {} in {zone} (on the server)",
                    local.format(crate::schedule::AT_FORMAT)
                ),
                Err(problem) => writeln!(out, "// WHEN a schedule that {problem}"),
            },
        };
    }
    for (name, handle) in &automation.context {
        let place = |slot: &crate::model::Slot| {
            let location = slot.location();
            match (location.block, location.document) {
                // A field of a block of the page (DR-0066).
                (Some(block), _) => format!("field({block:?}, {:?})", location.property),
                (None, Some(document)) => {
                    format!("property({document:?}, {:?})", location.property)
                }
                (None, None) => format!("property({:?})", location.property),
            }
        };
        let _ = match (handle.label(), handle) {
            (Some(label), _) => writeln!(out, "let {name} = value({label:?});"),
            (None, crate::Handle::Object { fields, .. }) => {
                let fields: Vec<String> = fields
                    .iter()
                    .map(|(field, slot)| format!("{field}: {}", place(slot)))
                    .collect();
                writeln!(out, "let {name} = #{{ {} }};", fields.join(", "))
            }
            (None, crate::Handle::List { block, .. }) => {
                writeln!(out, "let {name} = list({block:?});")
            }
            (None, crate::Handle::Property { .. }) => {
                let value = handle
                    .slot(None)
                    .map_or_else(String::new, |slot| place(&slot));
                writeln!(out, "let {name} = {value};")
            }
        };
    }
    let conditions: Vec<String> = automation
        .conditions
        .iter()
        .map(|condition| {
            if automation.conditions.len() > 1 {
                format!("({})", condition.trim())
            } else {
                condition.trim().to_owned()
            }
        })
        .collect();
    let indent = if conditions.is_empty() {
        ""
    } else {
        let _ = writeln!(out, "if {} {{", conditions.join(" && "));
        "    "
    };
    for action in &automation.then {
        write_action(&mut out, indent, action);
    }
    if !conditions.is_empty() {
        out.push_str("}\n");
    }
    out
}

/// One action, at `indent`; a For each as a loop over its list (DR-0065).
fn write_action(out: &mut String, indent: &str, action: &Action) {
    let _ = match action {
        Action::Set { handle, value } => writeln!(out, "{indent}{handle} = {};", value.trim()),
        Action::Append { handle, value } => {
            writeln!(out, "{indent}{handle}.push({});", value.trim())
        }
        Action::ForEach { list, item, then } => {
            let _ = writeln!(out, "{indent}for {} in {} {{", item.trim(), list.trim());
            let inner = format!("{indent}    ");
            for action in then {
                write_action(out, &inner, action);
            }
            writeln!(out, "{indent}}}")
        }
        // A plugin's command, its answer named (DR-0073).
        Action::Call { value, name } => match name {
            Some(name) => writeln!(out, "{indent}let {} = {};", name.trim(), value.trim()),
            None => writeln!(out, "{indent}{};", value.trim()),
        },
    };
}
