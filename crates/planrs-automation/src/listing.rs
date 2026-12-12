//! An automation written out as one Rhai listing (FR-AUTO-008): what the
//! visual editor built, readable by anyone reviewing which changes run which
//! automation and what it writes. It is a view of the stored automation; the
//! stored automation, not the listing, is what runs.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use planrs_richtext::expression::{Expression, ItemField, ItemNode, Part, Piece, ValueNode};

use crate::dsl::document::{column_name, plugin_name, value_name};
use crate::model::{
    Action, Automation, ConditionExpr, Rule, RuleAction, RuleFunction, Target, Trigger,
};

/// A plugin installation's current display name (DR-0095), falling back to the
/// global catalog or `(a missing plugin)`.
fn plugin_label(id: &str, labels: &BTreeMap<String, String>) -> String {
    if let Some(label) = labels.get(&plugin_name(id)) {
        return label.clone();
    }
    if let Some(plugin) = crate::plugins::catalog().plugin(id).cloned() {
        return plugin.name;
    }
    "(a missing plugin)".to_owned()
}

/// A value's or a column's current name, `#` before it.
fn chip(name: &str, labels: &BTreeMap<String, String>) -> String {
    labels.get(name).map_or_else(
        || "#(a missing value)".to_owned(),
        |label| format!("#{label}"),
    )
}

fn value_text(value: &ValueNode, labels: &BTreeMap<String, String>) -> String {
    let named = chip(&value_name(value), labels);
    value
        .of
        .map_or_else(|| named.clone(), |of| format!("{}({named})", of.name()))
}

fn item_text(item: &str, node: &ItemNode, labels: &BTreeMap<String, String>) -> String {
    let field = match &node.field {
        ItemField::Field(field) => field.clone(),
        ItemField::Column(column) => chip(&column_name(column), labels),
    };
    if node.old {
        format!("old({item}.{field})")
    } else {
        format!("{item}.{field}")
    }
}

fn pieces_text(pieces: &[Piece], item: &str, labels: &BTreeMap<String, String>) -> String {
    pieces
        .iter()
        .map(|piece| match piece {
            Piece::Text(text) => text.clone(),
            Piece::Value(value) => value_text(value, labels),
            Piece::Column(column) => chip(&column_name(column), labels),
            Piece::User(id) => format!("@{}", labels.get(id).map_or("(a user)", String::as_str)),
            Piece::Plugin(id) => plugin_label(id, labels),
            Piece::Item(node) => item_text(item, node, labels),
        })
        .collect()
}

/// A document as its writer reads it: code as written, a template as a
/// Rhai template, each node by its current name. `item` names the For
/// each's item.
pub(crate) fn document_text(
    document: &Expression,
    item: &str,
    labels: &BTreeMap<String, String>,
) -> String {
    match document {
        Expression::Code(pieces) => pieces_text(pieces, item, labels).trim().to_owned(),
        Expression::Template(parts) => {
            let mut text = String::from("`");
            for part in parts {
                match part {
                    Part::Text(literal) => {
                        text.push_str(&literal.replace('`', "``").replace("${", "\\${"));
                    }
                    Part::Value(value) => {
                        let _ = write!(text, "${{{}}}", value_text(value, labels));
                    }
                    Part::Item(node) => {
                        let _ = write!(text, "${{{}}}", item_text(item, node, labels));
                    }
                    Part::Code(pieces) => {
                        let _ = write!(text, "${{{}}}", pieces_text(pieces, item, labels));
                    }
                }
            }
            text.push('`');
            text
        }
    }
}

/// Maximum byte length of a rendered synthetic `Let` expression that may be
/// inlined into downstream listing expressions (`NFR-AUTO-002`). Larger
/// expressions are kept as explicit `let <name> = ...;` bindings to prevent
/// exponential blowup on diamond DAGs.
const MAX_INLINED_EXPR_BYTES: usize = 2_048;

/// Maximum additional bytes [`substitute_inlined_bounded`] may add beyond the
/// input text length for a single rendered expression (`NFR-AUTO-002`).
const MAX_SUBSTITUTED_GROWTH_BYTES: usize = 8_192;

/// Advances past a backslash escape starting at `backslash_idx` without
/// splitting a multi-byte UTF-8 character.
fn advance_escaped(text: &str, backslash_idx: usize) -> usize {
    text[backslash_idx + 1..]
        .chars()
        .next()
        .map_or(text.len(), |ch| backslash_idx + 1 + ch.len_utf8())
}

/// Whether `expr` needs wrapping parentheses when substituted into an
/// arbitrary expression position.
fn needs_parens(expr: &str) -> bool {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with('(') && trimmed.ends_with(')') {
        let mut depth = 0_i32;
        let mut wraps_whole = true;
        for (idx, ch) in trimmed.char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 && idx + ch.len_utf8() < trimmed.len() {
                        wraps_whole = false;
                        break;
                    }
                }
                _ => {}
            }
        }
        if wraps_whole && depth == 0 {
            return false;
        }
    }
    let bytes = trimmed.as_bytes();
    let mut depth = 0_i32;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == b'\\' {
                        i = advance_escaped(trimmed, i);
                    } else if bytes[i] == b'"' {
                        i += 1;
                        break;
                    } else {
                        i += 1;
                    }
                }
                continue;
            }
            b'`' => {
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == b'`' {
                        i += 1;
                        if i < bytes.len() && bytes[i] == b'`' {
                            i += 1;
                        } else {
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                continue;
            }
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => depth -= 1,
            b if depth == 0 && b.is_ascii_whitespace() => return true,
            b'+' | b'-' | b'*' | b'/' | b'%' | b'=' | b'<' | b'>' | b'&' | b'|' | b'?'
                if depth == 0 =>
            {
                return true;
            }
            _ => {}
        }
        i += 1;
    }
    false
}

/// Replaces compiler synthetic `Let` bindings (`_nX`) in rendered listing code
/// with their inlined expressions (`DR-0096`, `FR-AUTO-289`), keeping Rhai
/// listings free of internal compiler plumbing while bounding total expansion
/// (`NFR-AUTO-002`).
fn substitute_inlined_bounded(text: &str, inlined: &BTreeMap<String, String>) -> (String, bool) {
    if inlined.is_empty() {
        return (text.to_owned(), false);
    }
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    let mut in_template = false;
    let mut interp_depth: usize = 0;
    let mut growth: usize = 0;
    let mut capped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_template && interp_depth == 0 {
            if b == b'`' {
                out.push('`');
                i += 1;
                if i < bytes.len() && bytes[i] == b'`' {
                    out.push('`');
                    i += 1;
                } else {
                    in_template = false;
                }
                continue;
            }
            if b == b'\\' && i + 1 < bytes.len() {
                let next = advance_escaped(text, i);
                out.push_str(&text[i..next]);
                i = next;
                continue;
            }
            if b == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
                out.push_str("${");
                i += 2;
                interp_depth = 1;
                continue;
            }
            let ch = text[i..].chars().next().unwrap_or('\0');
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        if b == b'`' {
            in_template = true;
            out.push('`');
            i += 1;
            continue;
        }
        if b == b'"' {
            let start = i;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i = advance_escaped(text, i);
                } else if bytes[i] == b'"' {
                    i += 1;
                    break;
                } else {
                    i += 1;
                }
            }
            out.push_str(&text[start..i.min(bytes.len())]);
            continue;
        }
        if interp_depth > 0 {
            if b == b'{' {
                interp_depth += 1;
                out.push('{');
                i += 1;
                continue;
            }
            if b == b'}' {
                interp_depth -= 1;
                out.push('}');
                i += 1;
                continue;
            }
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            let preceded_by_dot = start > 0 && bytes[start - 1] == b'.';
            let preceded_by_hash = start > 0 && bytes[start - 1] == b'#';
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let ident = &text[start..i];
            if !preceded_by_dot
                && !preceded_by_hash
                && let Some(replacement) = inlined.get(ident)
            {
                let wrap = needs_parens(replacement);
                let expanded_len = replacement.len() + if wrap { 2 } else { 0 };
                let delta = expanded_len.saturating_sub(ident.len());
                if growth.saturating_add(delta) <= MAX_SUBSTITUTED_GROWTH_BYTES {
                    growth = growth.saturating_add(delta);
                    if wrap {
                        let _ = write!(out, "({replacement})");
                    } else {
                        out.push_str(replacement);
                    }
                } else {
                    capped = true;
                    out.push_str(ident);
                }
            } else {
                out.push_str(ident);
            }
            continue;
        }
        let ch = text[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8();
    }
    (out, capped)
}

fn substitute_inlined(text: &str, inlined: &BTreeMap<String, String>) -> String {
    substitute_inlined_bounded(text, inlined).0
}

/// Renders a [`ConditionExpr`] as standard Rhai boolean syntax (`A && B`,
/// `A || B`, `!(A)`) with synthetic `Let` bindings substituted inline.
fn condition_text(
    condition: &ConditionExpr,
    item: &str,
    labels: &BTreeMap<String, String>,
    inlined: &BTreeMap<String, String>,
) -> String {
    match condition {
        ConditionExpr::Expr { expr, .. } => {
            substitute_inlined(&document_text(expr, item, labels), inlined)
        }
        ConditionExpr::And { items, .. } => {
            let rendered: Vec<String> = items
                .iter()
                .map(|child| {
                    let text = condition_text(child, item, labels, inlined);
                    if items.len() > 1 && needs_parens(&text) {
                        format!("({text})")
                    } else {
                        text
                    }
                })
                .collect();
            rendered.join(" && ")
        }
        ConditionExpr::Or { items, .. } => {
            let rendered: Vec<String> = items
                .iter()
                .map(|child| {
                    let text = condition_text(child, item, labels, inlined);
                    if items.len() > 1 && needs_parens(&text) {
                        format!("({text})")
                    } else {
                        text
                    }
                })
                .collect();
            rendered.join(" || ")
        }
        ConditionExpr::Not { item: inner, .. } => {
            let text = condition_text(inner, item, labels, inlined);
            if needs_parens(&text) {
                format!("!({text})")
            } else {
                format!("!{text}")
            }
        }
    }
}

/// Body of one rule (`if` conditions + actions) at `indent`.
fn write_rule_body(out: &mut String, indent: &str, rule: &Rule, labels: &BTreeMap<String, String>) {
    let mut inlined = BTreeMap::new();
    let conditions: Vec<String> = rule
        .conditions
        .iter()
        .map(|condition| {
            let text = condition_text(condition, "", labels, &inlined);
            if rule.conditions.len() > 1 {
                format!("({text})")
            } else {
                text
            }
        })
        .collect();
    if !conditions.is_empty() {
        let _ = writeln!(out, "{indent}if {} {{", conditions.join(" && "));
    }
    let inner = if conditions.is_empty() {
        indent.to_owned()
    } else {
        format!("{indent}  ")
    };
    for action in &rule.then {
        write_rule_action(out, &inner, action, "", labels, &mut inlined);
    }
    if !conditions.is_empty() {
        let _ = writeln!(out, "{indent}}}");
    }
}

/// Writes an `if` / `else if` / `else` chain at `indent`.
fn write_if_action(
    out: &mut String,
    (indent, prefix): (&str, &str),
    (condition, then, else_then): (&ConditionExpr, &[RuleAction], &[RuleAction]),
    item: &str,
    labels: &BTreeMap<String, String>,
    inlined: &BTreeMap<String, String>,
) {
    let _ = writeln!(
        out,
        "{indent}{prefix} {} {{",
        condition_text(condition, item, labels, inlined)
    );
    let inner = format!("{indent}  ");
    let mut then_inlined = inlined.clone();
    for action in then {
        write_rule_action(out, &inner, action, item, labels, &mut then_inlined);
    }
    match else_then {
        [] => {
            let _ = writeln!(out, "{indent}}}");
        }
        [
            RuleAction::If {
                condition: next_cond,
                then: next_then,
                else_then: next_else,
                ..
            },
        ] => {
            write_if_action(
                out,
                (indent, "} else if"),
                (next_cond, next_then, next_else),
                item,
                labels,
                inlined,
            );
        }
        _ => {
            let _ = writeln!(out, "{indent}}} else {{");
            let mut else_inlined = inlined.clone();
            for action in else_then {
                write_rule_action(out, &inner, action, item, labels, &mut else_inlined);
            }
            let _ = writeln!(out, "{indent}}}");
        }
    }
}

/// Orders helper functions callee-first for readable top-down Rhai listings
/// (DR-0078, `FR-AUTO-243`); cycles fall back cleanly to declaration order.
fn ordered_functions(functions: &[RuleFunction]) -> Vec<&RuleFunction> {
    fn collect_calls<'a>(actions: &'a [RuleAction], out: &mut Vec<&'a str>) {
        for action in actions {
            match action {
                RuleAction::Invoke { function, .. } => out.push(function.as_str()),
                RuleAction::ForEach { then, .. } => collect_calls(then, out),
                RuleAction::If {
                    then, else_then, ..
                } => {
                    collect_calls(then, out);
                    collect_calls(else_then, out);
                }
                RuleAction::Set { .. }
                | RuleAction::Append { .. }
                | RuleAction::Call { .. }
                | RuleAction::Let { .. } => {}
            }
        }
    }
    fn visit<'a>(
        name: &'a str,
        by_name: &BTreeMap<&'a str, &'a RuleFunction>,
        visited: &mut BTreeSet<&'a str>,
        out: &mut Vec<&'a RuleFunction>,
    ) {
        if !visited.insert(name) {
            return;
        }
        if let Some(func) = by_name.get(name) {
            let mut calls = Vec::new();
            collect_calls(&func.then, &mut calls);
            for callee in calls {
                visit(callee, by_name, visited, out);
            }
            out.push(func);
        }
    }
    let mut by_name: BTreeMap<&str, &RuleFunction> = BTreeMap::new();
    for func in functions {
        by_name.entry(func.name.as_str()).or_insert(func);
    }
    let mut visited = BTreeSet::new();
    let mut out = Vec::with_capacity(functions.len());
    for func in functions {
        visit(func.name.as_str(), &by_name, &mut visited, &mut out);
    }
    out
}

/// One action of a rule, at `indent`, in the For each whose item is
/// `item` (empty outside one).
fn write_rule_action(
    out: &mut String,
    indent: &str,
    action: &RuleAction,
    item: &str,
    labels: &BTreeMap<String, String>,
    inlined: &mut BTreeMap<String, String>,
) {
    let target = |target: &Target| match target {
        Target::Value(value) => value_text(value, labels),
        Target::Item(field) => item_text(
            item,
            &ItemNode {
                field: field.clone(),
                old: false,
            },
            labels,
        ),
    };
    let render = |expr: &Expression, current_item: &str, map: &BTreeMap<String, String>| {
        substitute_inlined(&document_text(expr, current_item, labels), map)
    };
    let _ = match action {
        RuleAction::Set {
            target: to, value, ..
        } => writeln!(
            out,
            "{indent}{} = {};",
            target(to),
            render(value, item, inlined)
        ),
        RuleAction::Append {
            target: to, value, ..
        } => writeln!(
            out,
            "{indent}{}.push({});",
            target(to),
            render(value, item, inlined)
        ),
        RuleAction::ForEach {
            list,
            item: name,
            then,
            ..
        } => {
            let _ = writeln!(
                out,
                "{indent}for {} in {} {{",
                name.trim(),
                render(list, "", inlined)
            );
            let inner = format!("{indent}  ");
            let mut loop_inlined = inlined.clone();
            for action in then {
                write_rule_action(out, &inner, action, name.trim(), labels, &mut loop_inlined);
            }
            writeln!(out, "{indent}}}")
        }
        RuleAction::Call { value, name, .. } => match name {
            Some(name) => writeln!(
                out,
                "{indent}let {} = {};",
                name.trim(),
                render(value, item, inlined)
            ),
            None => writeln!(out, "{indent}{};", render(value, item, inlined)),
        },
        RuleAction::Let { name, value, .. } => {
            let (rendered, capped) =
                substitute_inlined_bounded(&document_text(value, item, labels), inlined);
            if name.starts_with('_') && !capped && rendered.len() <= MAX_INLINED_EXPR_BYTES {
                inlined.insert(name.clone(), rendered);
                Ok(())
            } else {
                inlined.remove(name);
                writeln!(out, "{indent}let {} = {rendered};", name.trim())
            }
        }
        RuleAction::If {
            condition,
            then,
            else_then,
            ..
        } => {
            write_if_action(
                out,
                (indent, "if"),
                (condition, then, else_then),
                item,
                labels,
                inlined,
            );
            Ok(())
        }
        RuleAction::Invoke { function, .. } => writeln!(out, "{indent}{}();", function.trim()),
    };
}

/// The listing of `automation`; one stored with rules names its values by
/// no name ([`listing_with`]).
#[must_use]
pub fn listing(automation: &Automation) -> String {
    listing_with(automation, &BTreeMap::new())
}

/// The listing of `automation`, an automation stored with rules printed
/// rule by rule as its writer reads it (DR-0071 decision 1, DR-0074
/// decision 8): each document's code text, each value as `#Name` (or
/// `old(#Name)`, …), a row's field as `.#Name`, a user as `@name`, by
/// `labels` (a value's or a column's generated name, or a user's id, to
/// its current name), with no scan.
#[must_use]
pub fn listing_with(automation: &Automation, labels: &BTreeMap<String, String>) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "// {}", automation.name.trim());
    if !automation.enabled {
        out.push_str("// disabled: never runs\n");
    }
    if !automation.rules.is_empty() || !automation.functions.is_empty() {
        let ordered = ordered_functions(&automation.functions);
        for func in &ordered {
            let _ = writeln!(out, "fn {}() {{", func.name.trim());
            let mut fn_inlined = BTreeMap::new();
            for action in &func.then {
                write_rule_action(&mut out, "  ", action, "", labels, &mut fn_inlined);
            }
            out.push_str("}\n");
        }
        if !ordered.is_empty() && !automation.rules.is_empty() {
            out.push('\n');
        }
        let mut groups: Vec<(Option<String>, Vec<&Rule>)> = Vec::new();
        for rule in &automation.rules {
            let header = rule.on.as_ref().map(|on| document_text(on, "", labels));
            if let Some(header_text) = &header
                && let Some((_, rules)) = groups
                    .iter_mut()
                    .find(|(h, _)| h.as_deref() == Some(header_text.as_str()))
            {
                rules.push(rule);
            } else {
                groups.push((header, vec![rule]));
            }
        }
        for (header, rules) in groups {
            let indent = if let Some(header_text) = &header {
                let _ = writeln!(out, "on {header_text} {{");
                "  "
            } else {
                ""
            };
            for rule in rules {
                write_rule_body(&mut out, indent, rule, labels);
            }
            if header.is_some() {
                out.push_str("}\n");
            }
        }
        return out;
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
            Trigger::Plugin {
                installation_id,
                trigger,
                args,
            } => {
                let name = plugin_label(installation_id, labels);
                if args.is_empty() {
                    writeln!(out, "// WHEN plugin event {name}.{trigger} (on the server)")
                } else {
                    writeln!(
                        out,
                        "// WHEN plugin event {name}.{trigger}({}) (on the server)",
                        args.join(", ")
                    )
                }
            }
            Trigger::BlockEvent { handle, event } => writeln!(
                out,
                "// WHEN {handle} {} (on the device that changes it, offline too)",
                event.display_label()
            ),
            Trigger::PollDeadline { handle, .. } => {
                writeln!(out, "// WHEN {handle} deadline is reached (on the server)")
            }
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
