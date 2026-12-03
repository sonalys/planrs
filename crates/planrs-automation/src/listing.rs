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
            Trigger::Schedule { every_minutes: 1 } => {
                writeln!(out, "// WHEN every minute (on the server)")
            }
            Trigger::Schedule { every_minutes } => {
                writeln!(out, "// WHEN every {every_minutes} minutes (on the server)")
            }
        };
    }
    for (name, handle) in &automation.context {
        let _ = writeln!(out, "let {name} = property({:?});", handle.property());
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
        let _ = match action {
            Action::Set { handle, value } => writeln!(out, "{indent}{handle} = {};", value.trim()),
            Action::Append { handle, value } => {
                writeln!(out, "{indent}{handle}.push({});", value.trim())
            }
        };
    }
    if !conditions.is_empty() {
        out.push_str("}\n");
    }
    out
}
