use std::collections::BTreeMap;

use super::catalog::{
    Form, Function, GROUP, OLD_AT, USER, functions, requires_ordered_list, returns_name, signature,
};
use super::check::{
    LIST_FUNCTIONS, Of, TIME, Typed, builtin, fits, fits_param, members as time_members, result,
    type_of_in,
};
use super::parser::{Expr, Kind, parse};
use super::scan::{Place, column_chip, place, value_chip};
use super::scope::{CHANGES, Parts, Rule};
use super::tokens::{Chars, is_name_char};
use crate::dsl::{Completion, CompletionKind, Env, Type};
use crate::engine;
use crate::plugins::{CatalogPlugin, PluginCatalog};
const MAX_COMPLETIONS: usize = 50;
struct Offer {
    label: String,
    kind: CompletionKind,
    detail: String,
    info: String,
    insert: String,
    from_dot: bool,
    gives: Type,
}
const MAX_TEMPLATE_DEPTH: usize = 32;
const OFFER_OLD_CALL: bool = false;
#[must_use]
pub fn complete(
    expression: &str,
    cursor: usize,
    env: &Env,
    expected: Option<&Type>,
) -> Vec<Completion> {
    complete_with(
        expression,
        cursor,
        env,
        expected,
        &crate::plugins::catalog(),
    )
}
#[must_use]
pub fn complete_with(
    expression: &str,
    cursor: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
) -> Vec<Completion> {
    let changes: &[&str] = if OFFER_OLD_CALL { &[OLD_AT] } else { &[] };
    complete_in(
        expression,
        cursor,
        env,
        expected,
        catalog,
        changes,
        None,
        &BTreeMap::new(),
        0,
    )
}
pub(super) fn complete_with_labels(
    expression: &str,
    cursor: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
    labels: &BTreeMap<String, String>,
) -> Vec<Completion> {
    let changes: &[&str] = if OFFER_OLD_CALL { &[OLD_AT] } else { &[] };
    complete_in(
        expression, cursor, env, expected, catalog, changes, None, labels, 0,
    )
}
pub(super) fn complete_rule_with_labels(
    expression: &str,
    cursor: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
    rule: &Rule,
    labels: &BTreeMap<String, String>,
) -> Vec<Completion> {
    let changes: Vec<&str> = rule
        .scope
        .as_ref()
        .and_then(|scope| env.get(scope))
        .map_or_else(Vec::new, |ty| {
            CHANGES
                .into_iter()
                .filter(|call| Parts::of(ty).has(call))
                .collect()
        });
    complete_in(
        expression,
        cursor,
        env,
        expected,
        catalog,
        &changes,
        Some(rule),
        labels,
        0,
    )
}
#[expect(
    clippy::too_many_arguments,
    reason = "recursive template completion passes context through unchanged"
)]
fn complete_in(
    expression: &str,
    cursor: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
    changes: &[&str],
    rule: Option<&Rule>,
    labels: &BTreeMap<String, String>,
    depth: usize,
) -> Vec<Completion> {
    let chars = Chars::new(expression);
    let end = chars.index(cursor);
    let before = chars.chars.get(..end).unwrap_or_default();
    match place(&Chars::new(&before.iter().collect::<String>())) {
        Place::Text => return Vec::new(),
        Place::Interpolation { template, code } => {
            if depth >= MAX_TEMPLATE_DEPTH {
                return Vec::new();
            }
            let scope = lambda_scope(
                before.get(..template).unwrap_or_default(),
                env,
                catalog,
                rule,
            );
            let inner: String = chars.chars.get(code..).unwrap_or_default().iter().collect();
            let shift = chars.offset(code);
            return complete_in(
                &inner,
                cursor.saturating_sub(shift),
                &scope,
                None,
                catalog,
                changes,
                rule,
                labels,
                depth + 1,
            )
            .into_iter()
            .map(|completion| Completion {
                from: completion.from + shift,
                to: completion.to + shift,
                ..completion
            })
            .collect();
        }
        Place::Code => {}
    }
    let mut start = end;
    while start > 0 && chars.get(start - 1).is_some_and(is_name_char) {
        start -= 1;
    }
    let fragment: String = chars
        .chars
        .get(start..end)
        .unwrap_or_default()
        .iter()
        .collect();
    if fragment.starts_with(|c: char| c.is_ascii_digit()) {
        return Vec::new();
    }
    let (from, to) = (chars.offset(start), chars.offset(end));
    let dot = dot_before(before, start);
    let dot_from = dot.map_or(from, |dot| chars.offset(dot));
    let place = |offers: Vec<Offer>| -> Vec<Completion> {
        ranked(offers, &fragment, expected)
            .into_iter()
            .map(|offer| Completion {
                label: offer.label,
                kind: offer.kind,
                detail: offer.detail,
                info: offer.info,
                insert: offer.insert,
                from: if offer.from_dot { dot_from } else { from },
                to,
            })
            .collect()
    };
    if let Some(offers) = field_names(&chars.chars, start, expected) {
        return place(offers);
    }
    let scoped = lambda_scope(before, env, catalog, rule);
    let env = &scoped;
    let offers = match dot {
        Some(dot) => {
            let receiver_start = receiver_start(before, dot);
            let receiver: String = before
                .get(receiver_start..dot)
                .unwrap_or_default()
                .iter()
                .collect();
            match plugin_receiver(receiver.trim(), catalog) {
                Some(plugin) => plugin_members(plugin),
                None => members(
                    &type_of_in(&receiver, env, catalog, rule),
                    &field_docs(&receiver, catalog, rule),
                    labels,
                ),
            }
        }
        None => names(env, expected, changes, catalog, rule),
    };
    place(offers)
}
fn skip_comment(chars: &[char], index: usize) -> Option<usize> {
    match (char_at(chars, index), char_at(chars, index + 1)) {
        (Some('/'), Some('/')) => {
            let mut at = index + 2;
            while let Some(c) = char_at(chars, at) {
                if c == '\n' || c == '\r' {
                    break;
                }
                at += 1;
            }
            Some(at)
        }
        (Some('/'), Some('*')) => {
            let mut at = index;
            let mut depth = 0_usize;
            while let Some(c) = char_at(chars, at) {
                match (c, char_at(chars, at + 1)) {
                    ('/', Some('*')) => {
                        depth += 1;
                        at += 2;
                    }
                    ('*', Some('/')) => {
                        depth -= 1;
                        at += 2;
                        if depth == 0 {
                            return Some(at);
                        }
                    }
                    _ => at += 1,
                }
            }
            Some(at)
        }
        _ => None,
    }
}
fn skip_raw_string(chars: &[char], index: usize) -> Option<usize> {
    let mut quote = index;
    while char_at(chars, quote) == Some('#') {
        quote += 1;
    }
    let hashes = quote - index;
    if hashes == 0 || char_at(chars, quote) != Some('"') {
        return None;
    }
    let mut seen: Option<usize> = None;
    let mut at = quote + 1;
    while let Some(c) = char_at(chars, at) {
        at += 1;
        seen = match (c, seen) {
            ('"', _) => Some(0),
            ('#', Some(count)) if count + 1 == hashes => return Some(at),
            ('#', Some(count)) => Some(count + 1),
            _ => None,
        };
    }
    Some(at)
}
fn field_names(chars: &[char], start: usize, expected: Option<&Type>) -> Option<Vec<Offer>> {
    let mut open: Vec<usize> = Vec::new();
    let mut index = 0;
    while index < start {
        if let Some(end) = skip_comment(chars, index) {
            index = end;
            continue;
        }
        if char_at(chars, index) == Some('#')
            && let Some(end) = skip_raw_string(chars, index)
        {
            index = end;
            continue;
        }
        match char_at(chars, index) {
            Some(quote @ ('"' | '\'' | '`')) => {
                index += 1;
                while index < start && char_at(chars, index) != Some(quote) {
                    if char_at(chars, index) == Some('\\') && quote != '`' {
                        index += 1;
                    }
                    index += 1;
                }
            }
            Some('(' | '[' | '{') => open.push(index),
            Some(')' | ']' | '}') => {
                open.pop();
            }
            _ => {}
        }
        index += 1;
    }
    let is_map = |brace: usize| {
        char_at(chars, brace) == Some('{') && brace > 0 && char_at(chars, brace - 1) == Some('#')
    };
    let innermost = *open.last()?;
    if !is_map(innermost) {
        return None;
    }
    let mut before = start;
    while before > 0 && char_at(chars, before - 1).is_some_and(char::is_whitespace) {
        before -= 1;
    }
    if before != innermost + 1 && char_at(chars, before.checked_sub(1)?) != Some(',') {
        return None;
    }
    let opening = chars.iter().position(|c| !c.is_whitespace())?;
    let mut ty = expected.filter(|_| open.first() == Some(&(opening + 1)));
    for brace in open.iter().skip(1) {
        let key = key_before(chars, brace.checked_sub(1)?);
        ty = match (ty, key) {
            (Some(Type::Record { fields }), Some(key)) if is_map(*brace) => fields.get(&key),
            _ => None,
        };
    }
    let Some(Type::Record { fields }) = ty else {
        return Some(Vec::new());
    };
    let written = written_keys(chars, innermost);
    Some(
        fields
            .iter()
            .filter(|(name, _)| !written.contains(*name) && column_chip(name).is_none())
            .map(|(name, ty)| Offer {
                label: name.clone(),
                kind: CompletionKind::Field,
                detail: ty.name(),
                info: format!("The object's ‘{name}’."),
                insert: if name.chars().all(is_name_char)
                    && !name.starts_with(|c: char| c.is_ascii_digit())
                {
                    format!("{name}: ")
                } else {
                    format!("{name:?}: ")
                },
                from_dot: false,
                gives: ty.clone(),
            })
            .collect(),
    )
}
fn key_before(chars: &[char], hash: usize) -> Option<String> {
    let mut index = hash;
    while index > 0 && char_at(chars, index - 1).is_some_and(char::is_whitespace) {
        index -= 1;
    }
    if char_at(chars, index.checked_sub(1)?) != Some(':') {
        return None;
    }
    index -= 1;
    while index > 0 && char_at(chars, index - 1).is_some_and(char::is_whitespace) {
        index -= 1;
    }
    let end = index;
    if char_at(chars, end.checked_sub(1)?) == Some('"') {
        let mut start = end - 1;
        while start > 0 && char_at(chars, start - 1) != Some('"') {
            start -= 1;
        }
        return Some(chars.get(start..end - 1)?.iter().collect());
    }
    let mut start = end;
    while start > 0 && char_at(chars, start - 1).is_some_and(is_name_char) {
        start -= 1;
    }
    (start < end).then(|| chars.get(start..end).unwrap_or_default().iter().collect())
}
fn written_keys(chars: &[char], brace: usize) -> Vec<String> {
    let mut keys = Vec::new();
    let mut depth = 0_usize;
    let mut segment = String::new();
    let mut index = brace + 1;
    while let Some(c) = char_at(chars, index) {
        if let Some(end) = skip_comment(chars, index) {
            index = end;
            continue;
        }
        if c == '#'
            && let Some(end) = skip_raw_string(chars, index)
        {
            if depth == 0 {
                let mut quote = index;
                while char_at(chars, quote) == Some('#') {
                    quote += 1;
                }
                let inner_end = end.saturating_sub(quote - index + 1);
                if inner_end > quote {
                    segment.extend(chars.get(quote + 1..inner_end).unwrap_or_default());
                }
            }
            index = end;
            continue;
        }
        match c {
            '"' | '\'' | '`' if depth == 0 => {
                index += 1;
                while let Some(inner) = char_at(chars, index) {
                    if inner == '\\' && c != '`' {
                        index += 1;
                        if let Some(escaped) = char_at(chars, index) {
                            segment.push(escaped);
                            index += 1;
                        }
                        continue;
                    }
                    if inner == c {
                        break;
                    }
                    segment.push(inner);
                    index += 1;
                }
            }
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' if depth == 0 => break,
            ')' | ']' | '}' => depth -= 1,
            ':' if depth == 0 => {
                keys.push(segment.trim().to_owned());
                segment.clear();
            }
            ',' if depth == 0 => segment.clear(),
            c if depth == 0 => segment.push(c),
            _ => {}
        }
        index += 1;
    }
    keys
}
fn last_code_char(chars: &[char], start: usize) -> Option<usize> {
    let mut last = None;
    let mut index = 0;
    while index < start {
        if let Some(end) = skip_comment(chars, index) {
            index = end;
            continue;
        }
        if char_at(chars, index) == Some('#')
            && let Some(end) = skip_raw_string(chars, index)
        {
            last = end.checked_sub(1).filter(|&pos| pos < start);
            index = end;
            continue;
        }
        let Some(c) = char_at(chars, index) else {
            break;
        };
        if matches!(c, '"' | '\'' | '`') {
            index += 1;
            while index < start {
                let Some(inner) = char_at(chars, index) else {
                    break;
                };
                if inner == '\\' && c != '`' {
                    index += 2;
                    continue;
                }
                if inner == c {
                    last = Some(index);
                    index += 1;
                    break;
                }
                index += 1;
            }
            continue;
        }
        if !c.is_whitespace() {
            last = Some(index);
        }
        index += 1;
    }
    last
}
fn dot_before(chars: &[char], start: usize) -> Option<usize> {
    let dot = last_code_char(chars, start)?;
    let range = dot > 0 && char_at(chars, dot - 1) == Some('.');
    (char_at(chars, dot) == Some('.') && !range).then_some(dot)
}
fn lambda_scope(before: &[char], env: &Env, catalog: &PluginCatalog, rule: Option<&Rule>) -> Env {
    let mut scope = env.clone();
    let mut open: Vec<usize> = Vec::new();
    let mut index = 0;
    while let Some(c) = char_at(before, index) {
        if let Some(end) = skip_comment(before, index) {
            index = end;
            continue;
        }
        if c == '#'
            && let Some(end) = skip_raw_string(before, index)
        {
            index = end;
            continue;
        }
        match c {
            '"' | '\'' | '`' => {
                index += 1;
                while let Some(inner) = char_at(before, index) {
                    if inner == c {
                        break;
                    }
                    if inner == '\\' && c != '`' {
                        index += 1;
                    }
                    index += 1;
                }
            }
            '(' | '[' | '{' => open.push(index),
            ')' | ']' | '}' => {
                open.pop();
            }
            _ => {}
        }
        index += 1;
    }
    for paren in open {
        if char_at(before, paren) != Some('(') {
            continue;
        }
        let mut name_start = paren;
        while name_start > 0 && char_at(before, name_start - 1).is_some_and(is_name_char) {
            name_start -= 1;
        }
        let name: String = before
            .get(name_start..paren)
            .unwrap_or_default()
            .iter()
            .collect();
        if !LIST_FUNCTIONS.contains(&name.as_str()) {
            continue;
        }
        let Some(dot) = name_start
            .checked_sub(1)
            .filter(|dot| char_at(before, *dot) == Some('.'))
        else {
            continue;
        };
        let receiver: String = before
            .get(receiver_start(before, dot)..dot)
            .unwrap_or_default()
            .iter()
            .collect();
        let mut depth = 0usize;
        let mut argument = paren + 1;
        let mut at = paren + 1;
        let mut starts = true;
        while let Some(c) = char_at(before, at) {
            if starts && c == '|' && char_at(before, at + 1) != Some('|') {
                at += 1;
                while char_at(before, at).is_some_and(|inner| inner != '|') {
                    at += 1;
                }
                starts = false;
                at += 1;
                continue;
            }
            match c {
                '(' | '[' | '{' => depth += 1,
                ')' | ']' | '}' => depth = depth.saturating_sub(1),
                ',' if depth == 0 => {
                    argument = at + 1;
                    starts = true;
                    at += 1;
                    continue;
                }
                _ => {}
            }
            if !c.is_whitespace() {
                starts = false;
            }
            at += 1;
        }
        let text: String = before.get(argument..).unwrap_or_default().iter().collect();
        let Some(header) = text.trim_start().strip_prefix('|') else {
            continue;
        };
        let Some(close) = header.find('|') else {
            continue;
        };
        let params: Vec<&str> = header[..close]
            .split(',')
            .map(str::trim)
            .filter(|param| !param.is_empty())
            .collect();
        let item = match type_of_in(&receiver, &scope, catalog, rule).ty {
            Type::List {
                item: Some(item), ..
            } => *item,
            _ => Type::Any,
        };
        let types = if name == "reduce" {
            vec![Type::Any, item]
        } else {
            vec![item]
        };
        for (param, ty) in params.into_iter().zip(types) {
            scope.insert(param.to_owned(), ty);
        }
    }
    scope
}
fn openings(chars: &[char]) -> Vec<Option<usize>> {
    let mut opening = vec![None; chars.len()];
    let mut open = Vec::new();
    let mut index = 0;
    while let Some(c) = char_at(chars, index) {
        if let Some(end) = skip_comment(chars, index) {
            index = end;
            continue;
        }
        if c == '#'
            && let Some(end) = skip_raw_string(chars, index)
        {
            if let Some(slot) = end.checked_sub(1).and_then(|pos| opening.get_mut(pos)) {
                *slot = Some(index);
            }
            index = end;
            continue;
        }
        match c {
            '"' | '\'' | '`' => {
                let start = index;
                index += 1;
                while let Some(inner) = char_at(chars, index) {
                    if inner == c {
                        break;
                    }
                    if inner == '\\' && c != '`' {
                        index += 1;
                    }
                    index += 1;
                }
                if let Some(slot) = opening.get_mut(index) {
                    *slot = Some(start);
                }
            }
            '(' | '[' | '{' => open.push(index),
            ')' | ']' | '}' => {
                if let (Some(start), Some(slot)) = (open.pop(), opening.get_mut(index)) {
                    *slot = Some(start);
                }
            }
            _ => {}
        }
        index += 1;
    }
    opening
}
fn receiver_start(chars: &[char], dot: usize) -> usize {
    let opening = openings(chars);
    let opening_of = |index: usize| opening.get(index).copied().flatten();
    let mut end = dot;
    loop {
        while end > 0 && char_at(chars, end - 1).is_some_and(char::is_whitespace) {
            end -= 1;
        }
        let Some(last) = end.checked_sub(1) else {
            return end;
        };
        let mut start = match char_at(chars, last) {
            Some(')' | ']' | '"' | '`' | '\'' | '#') => match opening_of(last) {
                Some(start) => start,
                None => return end,
            },
            Some(c) if is_name_char(c) => {
                let mut start = last;
                while start > 0 && char_at(chars, start - 1).is_some_and(is_name_char) {
                    start -= 1;
                }
                start
            }
            _ => return end,
        };
        if matches!(char_at(chars, last), Some(')' | ']'))
            && start > 0
            && char_at(chars, start - 1).is_some_and(|c| is_name_char(c) || matches!(c, ')' | ']'))
        {
            if char_at(chars, last) == Some(')') {
                while start > 0 && char_at(chars, start - 1).is_some_and(is_name_char) {
                    start -= 1;
                }
            } else {
                end = start;
                continue;
            }
        }
        match dot_before(chars, start) {
            Some(dot) => end = dot,
            None => return start,
        }
    }
}
fn members(
    receiver: &Typed,
    docs: &BTreeMap<String, String>,
    labels: &BTreeMap<String, String>,
) -> Vec<Offer> {
    if receiver.of == Of::Package {
        return package_members();
    }
    let mut offers = Vec::new();
    match &receiver.ty {
        Type::Record { fields } => {
            for (name, ty) in fields {
                if column_chip(name).is_some() {
                    if let Some(display) = labels.get(name).filter(|label| !label.is_empty()) {
                        offers.push(Offer {
                            label: display.clone(),
                            kind: CompletionKind::Field,
                            detail: ty.name(),
                            info: format!("This row's ‘{display}’."),
                            insert: format!(".{name}"),
                            from_dot: true,
                            gives: ty.clone(),
                        });
                    }
                } else {
                    offers.push(Offer {
                        label: name.clone(),
                        kind: CompletionKind::Field,
                        detail: ty.name(),
                        info: docs
                            .get(name)
                            .cloned()
                            .unwrap_or_else(|| format!("The object's ‘{name}’.")),
                        insert: name.clone(),
                        from_dot: false,
                        gives: ty.clone(),
                    });
                }
            }
        }
        Type::List {
            item: Some(item),
            unordered,
        } if matches!(item.as_ref(), Type::Record { .. }) => {
            if let Type::Record { fields } = item.as_ref() {
                for (name, ty) in fields {
                    if column_chip(name).is_some()
                        && let Some(display) = labels.get(name).filter(|label| !label.is_empty())
                    {
                        let list_ty = Type::List {
                            item: Some(Box::new(ty.clone())),
                            unordered: *unordered,
                        };
                        offers.push(Offer {
                            label: display.clone(),
                            kind: CompletionKind::Field,
                            detail: list_ty.name(),
                            info: format!("Every row's ‘{display}’, as a list."),
                            insert: format!(".{name}"),
                            from_dot: true,
                            gives: list_ty,
                        });
                    }
                }
            }
        }
        _ => {}
    }
    for function in calls().filter(|function| {
        function.id != USER && function.id != GROUP && !CHANGES.contains(&function.id)
    }) {
        let Some(first) = function.params.first() else {
            continue;
        };
        if !fits_param(first.class, receiver, receiver, receiver) {
            continue;
        }
        if requires_ordered_list(function) && receiver.ty.is_unordered_list() {
            continue;
        }
        let rest = signature(function, Some(&receiver.ty), 1);
        let gives = returns_name(function, Some(&receiver.ty));
        let mut args = vec![receiver.clone()];
        args.resize(function.params.len(), Typed::plain(Type::Any));
        offers.push(Offer {
            label: function.name.to_owned(),
            kind: CompletionKind::Function,
            detail: if rest.is_empty() {
                format!("→ {gives}")
            } else {
                format!("{rest} → {gives}")
            },
            info: function.about.to_owned(),
            insert: if function.params.len() > 1 {
                format!("{}(", function.name)
            } else {
                format!("{}()", function.name)
            },
            from_dot: false,
            gives: result(function, &args),
        });
    }
    offers
}
fn package_members() -> Vec<Offer> {
    time_members()
        .map(|function| {
            let label = function.name.strip_prefix("time.").unwrap_or(function.name);
            let params = signature(function, None, 0);
            let gives = returns_name(function, None);
            Offer {
                label: label.to_owned(),
                kind: CompletionKind::Function,
                detail: if params.is_empty() {
                    format!("→ {gives}")
                } else {
                    format!("{params} → {gives}")
                },
                info: function.about.to_owned(),
                insert: if function.is_getter() {
                    label.to_owned()
                } else if function.params.is_empty() {
                    format!("{label}()")
                } else {
                    format!("{label}(")
                },
                from_dot: false,
                gives: result(function, &[]),
            }
        })
        .collect()
}
fn names(
    env: &Env,
    expected: Option<&Type>,
    changes: &[&str],
    catalog: &PluginCatalog,
    rule: Option<&Rule>,
) -> Vec<Offer> {
    let mut offers: Vec<Offer> = env
        .iter()
        .filter(|(name, _)| {
            builtin(name).is_none()
                && name.as_str() != TIME
                && name.as_str() != engine::OLD
                && value_chip(name).is_none()
        })
        .map(|(name, ty)| Offer {
            label: name.clone(),
            kind: CompletionKind::Value,
            detail: ty.name(),
            info: "A value of this automation.".to_owned(),
            insert: name.clone(),
            from_dot: false,
            gives: ty.clone(),
        })
        .collect();
    for (name, info) in [
        (engine::TODAY, "Midnight UTC of the day this run started."),
        (engine::NOW, "The time this run started."),
    ] {
        let ty = builtin(name).unwrap_or(Type::Any);
        offers.push(Offer {
            label: name.to_owned(),
            kind: CompletionKind::Value,
            detail: ty.name(),
            info: info.to_owned(),
            insert: name.to_owned(),
            from_dot: false,
            gives: ty,
        });
    }
    let (trigger_ty, trigger_info) = match rule.and_then(|rule| rule.trigger_payload.as_ref()) {
        Some(ty) => (
            ty.clone(),
            "The typed payload emitted by the trigger that started this rule.",
        ),
        None => (
            builtin(engine::TRIGGER).unwrap_or(Type::Any),
            "What started this run: its kind, and the handle that changed.",
        ),
    };
    offers.push(Offer {
        label: engine::TRIGGER.to_owned(),
        kind: CompletionKind::Value,
        detail: trigger_ty.name(),
        info: trigger_info.to_owned(),
        insert: engine::TRIGGER.to_owned(),
        from_dot: false,
        gives: trigger_ty,
    });
    for (word, info) in [("true", "Yes."), ("false", "No.")] {
        offers.push(Offer {
            label: word.to_owned(),
            kind: CompletionKind::Keyword,
            detail: Type::Boolean.name(),
            info: info.to_owned(),
            insert: word.to_owned(),
            from_dot: false,
            gives: Type::Boolean,
        });
    }
    offers.push(Offer {
        label: "if".to_owned(),
        kind: CompletionKind::Keyword,
        detail: "if condition { value } else { other }".to_owned(),
        info: "A value that depends on a condition: the first when it holds, the other when it does not.".to_owned(),
        insert: "if ".to_owned(),
        from_dot: false,
        gives: Type::Any,
    });
    offers.push(Offer {
        label: TIME.to_owned(),
        kind: CompletionKind::Keyword,
        detail: "the time package: time.hour, time.since(…)".to_owned(),
        info: "Go's time package: units of time, and times from dates, text, and now.".to_owned(),
        insert: TIME.to_owned(),
        from_dot: false,
        gives: Type::Any,
    });
    for plugin in &catalog.plugins {
        let members_summary: Vec<&str> = plugin
            .functions
            .iter()
            .map(|function| function.name.as_str())
            .chain(plugin.triggers.iter().map(|trigger| trigger.name.as_str()))
            .collect();
        offers.push(Offer {
            label: plugin.name.clone(),
            kind: CompletionKind::Keyword,
            detail: if members_summary.is_empty() {
                "plugin".to_owned()
            } else {
                members_summary.join(", ")
            },
            info: if plugin.summary.is_empty() {
                format!("The plugin {}.", plugin.name)
            } else {
                plugin.summary.clone()
            },
            insert: super::document::plugin_name(&plugin.id),
            from_dot: false,
            gives: Type::Any,
        });
    }
    for function in
        calls().filter(|function| !CHANGES.contains(&function.id) || changes.contains(&function.id))
    {
        let params = function
            .params
            .iter()
            .map(|param| param.class.name())
            .collect::<Vec<_>>()
            .join(", ");
        let args = vec![Typed::plain(Type::Any); function.params.len()];
        let offer = Offer {
            label: function.name.to_owned(),
            kind: CompletionKind::Function,
            detail: format!("({params}) → {}", returns_name(function, None)),
            info: function.about.to_owned(),
            insert: format!("{}(", function.name),
            from_dot: false,
            gives: result(function, &args),
        };
        if (function.id == USER && expected == Some(&Type::User))
            || (function.id == GROUP
                && matches!(expected, Some(Type::List { item: Some(item), .. }) if **item == Type::User))
        {
            offers.insert(0, offer);
        } else {
            offers.push(offer);
        }
    }
    offers
}
fn plugin_receiver<'a>(receiver: &str, catalog: &'a PluginCatalog) -> Option<&'a CatalogPlugin> {
    let installation_id = super::scan::plugin_chip(receiver)?;
    catalog.plugin(&installation_id)
}
fn plugin_members(plugin: &CatalogPlugin) -> Vec<Offer> {
    plugin
        .functions
        .iter()
        .map(|function| {
            let params: Vec<String> = function
                .params
                .iter()
                .map(|param| brief(&param.ty))
                .collect();
            let gives = brief(&function.returns);
            Offer {
                label: function.name.clone(),
                kind: CompletionKind::Function,
                detail: if params.is_empty() {
                    format!("→ {gives}")
                } else {
                    format!("{} → {gives}", params.join(", "))
                },
                info: if function.about.is_empty() {
                    format!("A function of the plugin {}.", plugin.name)
                } else {
                    function.about.clone()
                },
                insert: if function.params.is_empty() {
                    format!("{}()", function.name)
                } else {
                    format!("{}(", function.name)
                },
                from_dot: false,
                gives: function.returns.clone(),
            }
        })
        .collect()
}
fn brief(ty: &Type) -> String {
    const SHOWN: usize = 3;
    match ty {
        Type::Record { fields } if !fields.is_empty() => {
            let mut parts: Vec<String> = fields
                .iter()
                .take(SHOWN)
                .map(|(name, ty)| format!("{name}: {}", ty.label()))
                .collect();
            if fields.len() > SHOWN {
                parts.push("…".to_owned());
            }
            format!("{{ {} }}", parts.join(", "))
        }
        Type::List {
            item: Some(item), ..
        } => format!("[]{}", brief(item)),
        other => other.label(),
    }
}
fn field_docs(
    receiver: &str,
    catalog: &PluginCatalog,
    rule: Option<&Rule>,
) -> BTreeMap<String, String> {
    fn trigger_path(expr: &Expr) -> Option<String> {
        match &expr.kind {
            Kind::Name(name) if name.text == engine::TRIGGER => Some(String::new()),
            Kind::Field { receiver, field } => {
                let prefix = trigger_path(receiver)?;
                Some(format!("{prefix}{}.", field.text))
            }
            _ => None,
        }
    }
    fn path(expr: &Expr, catalog: &PluginCatalog) -> Option<(String, String, String)> {
        match &expr.kind {
            Kind::Field { receiver, field } => {
                let (installation_id, function, prefix) = path(receiver, catalog)?;
                Some((
                    installation_id,
                    function,
                    format!("{prefix}{}.", field.text),
                ))
            }
            Kind::Call {
                function,
                args,
                method: true,
            } => match args.first().map(|first| &first.kind) {
                Some(Kind::Name(ident)) => {
                    let installation_id = super::scan::plugin_chip(&ident.text)?;
                    catalog.plugin(&installation_id)?;
                    Some((installation_id, function.text.clone(), String::new()))
                }
                _ => None,
            },
            _ => None,
        }
    }
    let Some(tree) = parse(receiver) else {
        return BTreeMap::new();
    };
    if let Some(prefix) = trigger_path(&tree)
        && let Some(rule) = rule
    {
        let mut docs = BTreeMap::new();
        for (installation_id, trigger) in &rule.plugin_triggers {
            if let Some(found) = catalog.trigger(installation_id, trigger) {
                for (field_path, doc) in &found.fields {
                    if let Some(field) = field_path.strip_prefix(&prefix)
                        && !field.contains('.')
                    {
                        docs.entry(field.to_owned()).or_insert_with(|| doc.clone());
                    }
                }
            }
        }
        return docs;
    }
    let Some((installation_id, function, prefix)) = path(&tree, catalog) else {
        return BTreeMap::new();
    };
    catalog
        .function(&installation_id, &function)
        .map_or_default(|function| {
            function
                .fields
                .iter()
                .filter_map(|(path, doc)| {
                    let field = path.strip_prefix(&prefix)?;
                    (!field.contains('.')).then(|| (field.to_owned(), doc.clone()))
                })
                .collect()
        })
}

fn char_at(chars: &[char], index: usize) -> Option<char> {
    chars.get(index).copied()
}

fn calls() -> impl Iterator<Item = &'static Function> {
    functions()
        .iter()
        .filter(|function| function.form == Form::Call)
}
fn ranked(offers: Vec<Offer>, fragment: &str, expected: Option<&Type>) -> Vec<Offer> {
    let fragment = fragment.to_lowercase();
    let mut ranked: Vec<(bool, bool, Offer)> = offers
        .into_iter()
        .filter_map(|offer| {
            let label = offer.label.to_lowercase();
            let prefix = label.starts_with(&fragment);
            if !prefix && !label.contains(&fragment) {
                return None;
            }
            let fitting = expected.is_some_and(|expected| {
                offer.gives != Type::Any && fits(&Typed::plain(offer.gives.clone()), expected)
            });
            Some((!prefix, !fitting, offer))
        })
        .collect();
    ranked.sort_by_key(|(substring, misfit, _)| (*substring, *misfit));
    ranked
        .into_iter()
        .take(MAX_COMPLETIONS)
        .map(|(_, _, offer)| offer)
        .collect()
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;

    fn checklist() -> Type {
        Type::Record {
            fields: BTreeMap::from([
                ("checked".to_owned(), Type::Boolean),
                ("label".to_owned(), Type::String),
            ]),
        }
    }

    fn env() -> Env {
        BTreeMap::from([
            ("progress".to_owned(), Type::Integer),
            ("status".to_owned(), Type::String),
            ("due".to_owned(), Type::Time),
            ("tags".to_owned(), Type::list(Some(Type::String))),
            ("task".to_owned(), checklist()),
            ("tasks".to_owned(), Type::list(Some(checklist()))),
        ])
    }

    fn at_end(expression: &str, expected: Option<&Type>) -> Vec<Completion> {
        complete(
            expression,
            expression.encode_utf16().count(),
            &env(),
            expected,
        )
    }

    fn labels(completions: &[Completion]) -> Vec<&str> {
        completions
            .iter()
            .map(|completion| completion.label.as_str())
            .collect()
    }

    fn find<'a>(completions: &'a [Completion], label: &str) -> &'a Completion {
        completions
            .iter()
            .find(|completion| completion.label == label)
            .unwrap_or_else(|| panic!("no {label} in {:?}", labels(completions)))
    }
    #[test]
    fn inside_a_lambda_its_parameters_and_their_fields() {
        let offered = at_end("tasks.filter(|t| t.", None);
        assert_eq!(labels(&offered)[..2], ["checked", "label"]);
        let offered = at_end("tasks.filter(|t| ", None);
        assert_eq!(find(&offered, "t").detail, "an object");
        let offered = at_end("tasks.reduce(|n, t| n + t.", None);
        assert_eq!(labels(&offered)[..2], ["checked", "label"]);
        let offered = at_end("tasks.any(|t| tags.any(|tag| t.label == tag && t.", None);
        assert_eq!(labels(&offered)[..2], ["checked", "label"]);
        let offered = at_end("tasks.any(|t| tags.any(|tag| tag.", None);
        assert!(labels(&offered).contains(&"contains"));
        let offered = at_end("tasks.filter(|t| t.checked).count() + ", None);
        assert!(!labels(&offered).contains(&"t"));
    }

    #[test]
    fn after_a_record_its_fields_then_the_functions_that_take_it() {
        let offered = at_end("task.", None);
        assert_eq!(
            labels(&offered),
            [
                "checked",
                "label",
                "is_empty",
                "is_set",
                "text",
                "to_string",
                "choose",
                "truthy"
            ]
        );
        assert_eq!(offered[0].kind, CompletionKind::Field);
        assert_eq!(offered[0].detail, "a boolean");
        assert_eq!((offered[0].from, offered[0].to), (5, 5));
        let is_empty = find(&offered, "is_empty");
        assert_eq!(is_empty.kind, CompletionKind::Function);
        assert_eq!(is_empty.insert, "is_empty()");
        assert_eq!(is_empty.detail, "→ a boolean");
    }

    #[test]
    fn after_text_the_functions_that_take_text() {
        let offered = at_end("status.", None);
        let labels = labels(&offered);
        for label in [
            "contains",
            "lower",
            "length",
            "is_empty",
            "text",
            "starts_with",
        ] {
            assert!(labels.contains(&label), "{label}: {labels:?}");
        }
        for label in ["count", "has", "first", "add", "year", "hours", "round"] {
            assert!(!labels.contains(&label), "{label}: {labels:?}");
        }
        let contains = find(&offered, "contains");
        assert_eq!(contains.insert, "contains(");
        assert_eq!(contains.detail, "text → a boolean");
        assert_eq!(find(&offered, "length").detail, "→ a whole number");
        assert_eq!(find(&offered, "lower").insert, "lower()");
    }

    #[test]
    fn after_a_time_its_methods() {
        for receiver in ["today.", "now.", "due.", "\"2026-12-03\"."] {
            let offered = at_end(receiver, None);
            let labels = labels(&offered);
            for label in [
                "add", "sub", "before", "year", "weekday", "format", "add_date", "truncate",
            ] {
                assert!(labels.contains(&label), "{receiver} {label}: {labels:?}");
            }
            for label in ["hours", "contains", "count"] {
                assert!(
                    receiver.starts_with('"') || !labels.contains(&label),
                    "{receiver} {label}: {labels:?}"
                );
            }
        }
        let offered = at_end("today.", None);
        assert_eq!(find(&offered, "add").detail, "a duration → a time");
        assert_eq!(
            find(&offered, "add_date").detail,
            "a whole number, a whole number, a whole number → a time"
        );
        assert_eq!(find(&offered, "year").insert, "year()");
        assert!(!labels(&offered).contains(&"hours"));
    }

    #[test]
    fn after_a_duration_its_methods() {
        let offered = at_end("(now.sub(today)).", None);
        let labels = labels(&offered);
        for label in [
            "hours",
            "minutes",
            "seconds",
            "milliseconds",
            "abs",
            "truncate",
            "round",
        ] {
            assert!(labels.contains(&label), "{label}: {labels:?}");
        }
        for label in ["year", "add", "contains"] {
            assert!(!labels.contains(&label), "{label}: {labels:?}");
        }
        assert_eq!(find(&offered, "hours").detail, "→ a number");
        assert_eq!(find(&offered, "round").detail, "a duration → a duration");
    }

    #[test]
    fn after_time_the_packages_members() {
        let offered = at_end("time.", None);
        assert_eq!(
            labels(&offered)[..8],
            [
                "millisecond",
                "second",
                "minute",
                "hour",
                "day",
                "week",
                "now",
                "today"
            ]
        );
        let hour = find(&offered, "hour");
        assert_eq!(
            (hour.insert.as_str(), hour.detail.as_str()),
            ("hour", "→ a duration")
        );
        assert_eq!(find(&offered, "now").insert, "now()");
        let since = find(&offered, "since");
        assert_eq!(
            (since.insert.as_str(), since.detail.as_str()),
            ("since(", "a time → a duration")
        );
        assert!(labels(&offered).contains(&"duration"));
        assert!(labels(&offered).contains(&"parse"));
        assert_eq!(labels(&at_end("time.d", None))[..2], ["day", "date"]);
    }

    #[test]
    fn after_a_chain_its_type() {
        let offered = at_end("!task.label.lower().st", None);
        assert_eq!(labels(&offered), ["starts_with", "to_string"]);
        let from = "!task.label.lower().".encode_utf16().count();
        assert_eq!((offered[0].from, offered[0].to), (from, from + 2));
        let offered = at_end("tags.", None);
        assert_eq!(find(&offered, "has").detail, "text → a boolean");
        assert_eq!(find(&offered, "first").detail, "→ text");
        assert_eq!(find(&offered, "contains").detail, "text → a boolean");
        assert!(labels(&at_end("(progress + 1).", None)).contains(&"round"));
        assert!(labels(&at_end("trigger.kind.", None)).contains(&"contains"));
        let anything = at_end("tags[0].", None);
        assert!(labels(&anything).contains(&"count"));
        assert!(labels(&anything).contains(&"contains"));
    }
    #[test]
    fn a_lists_type_reads_brackets_and_its_item() {
        let all = at_end("", None);
        assert_eq!(find(&all, "tags").detail, "[]text");
        assert_eq!(find(&all, "tasks").detail, "[]object");
        let offered = at_end("tags.", None);
        assert_eq!(
            find(&offered, "filter").detail,
            "a function |item| … giving true or false → []text"
        );
        assert_eq!(
            find(&offered, "map").detail,
            "a function |item| … → []anything"
        );
        assert_eq!(
            find(&at_end("cou", None), "count").detail,
            "([]anything) → a whole number"
        );
    }
    #[test]
    fn list_aggregates_are_offered_with_their_types() {
        let offered = at_end("[1, 2].", None);
        assert_eq!(find(&offered, "sum").detail, "→ a whole number");
        assert_eq!(find(&offered, "sum").insert, "sum()");
        assert_eq!(find(&offered, "avg").detail, "→ a number");
        assert_eq!(find(&offered, "min").detail, "→ a whole number");
        assert_eq!(find(&at_end("[1.5].", None), "max").detail, "→ a number");
        let offered = at_end("tasks.", None);
        let sum = find(&offered, "sum");
        assert_eq!(
            sum.detail,
            "a function |item| … giving a number or a duration → a number or a duration"
        );
        assert_eq!(sum.insert, "sum(");
        assert_eq!(
            find(&offered, "max").detail,
            "a function |item| … giving a number, a time, or a duration → a number, a time, \
             or a duration"
        );
        assert!(!labels(&at_end("status.", None)).contains(&"sum"));
        assert_eq!(
            labels(&at_end("tasks.sum(|t| t.", None))[..2],
            ["checked", "label"]
        );
        assert_eq!(
            labels(&at_end("tasks.max(|t| t.", None))[..2],
            ["checked", "label"]
        );
    }
    #[test]
    fn medians_and_percentiles_are_offered_with_their_types() {
        let offered = at_end("[1, 2].", None);
        assert_eq!(find(&offered, "median").detail, "→ a number");
        let percentile = find(&offered, "percentile");
        assert_eq!(percentile.detail, "a number → a number");
        assert_eq!(percentile.insert, "percentile(");
        assert_eq!(
            find(&at_end("tasks.", None), "percentile").detail,
            "a number, a function |item| … giving a number or a duration → a number or a \
             duration"
        );
        assert_eq!(
            labels(&at_end("tasks.percentile(90, |t| t.", None))[..2],
            ["checked", "label"]
        );
        assert_eq!(
            labels(&at_end("tasks.median(|t| t.", None))[..2],
            ["checked", "label"]
        );
    }
    #[test]
    fn number_helpers_are_offered_after_a_number() {
        let offered = at_end("(progress + 1).", None);
        let labels = labels(&offered);
        for label in ["floor", "ceil", "abs", "clamp", "mod", "round"] {
            assert!(labels.contains(&label), "{label}: {labels:?}");
        }
        assert_eq!(find(&offered, "floor").detail, "→ a whole number");
        assert_eq!(
            find(&offered, "clamp").detail,
            "a number, a number → a number"
        );
        assert_eq!(find(&offered, "clamp").insert, "clamp(");
        let text = at_end("status.", None);
        for label in ["floor", "ceil", "abs", "clamp", "mod"] {
            assert!(!text.iter().any(|offer| offer.label == label), "{label}");
        }
    }
    #[test]
    fn list_shaping_is_offered_after_a_list() {
        let offered = at_end("tags.", None);
        assert_eq!(find(&offered, "sort").detail, "→ []text");
        assert_eq!(find(&offered, "sort").insert, "sort()");
        assert_eq!(find(&offered, "take").detail, "a whole number → []text");
        assert_eq!(find(&offered, "skip").insert, "skip(");
        for label in ["reverse", "unique", "sort_by"] {
            assert!(offered.iter().any(|offer| offer.label == label), "{label}");
        }
        assert_eq!(
            labels(&at_end("tasks.sort_by(|t| t.", None))[..2],
            ["checked", "label"]
        );
        assert!(
            !at_end("status.", None)
                .iter()
                .any(|offer| offer.label == "sort")
        );
    }
    #[test]
    fn appending_and_joining_are_offered_after_a_list() {
        let offered = at_end("tags.", None);
        assert_eq!(find(&offered, "append").detail, "text, … → []text");
        assert_eq!(find(&offered, "append").insert, "append(");
        assert_eq!(find(&offered, "append_all").detail, "[]text → []text");
        assert_eq!(find(&offered, "join").detail, "text → text");
        assert_eq!(find(&offered, "join").insert, "join(");
        let entries = at_end("tasks.", None);
        assert!(entries.iter().any(|offer| offer.label == "append"));
        assert!(!entries.iter().any(|offer| offer.label == "join"));
        assert!(
            !at_end("status.", None)
                .iter()
                .any(|offer| offer.label == "append")
        );
        assert_eq!(
            find(&at_end("appe", None), "append").detail,
            "([]anything, one to four items of the list) → the list"
        );
    }

    #[test]
    fn at_the_top_names_then_functions_matching_the_fragment() {
        let offered = at_end("1 + pro", None);
        assert_eq!(labels(&offered), ["progress"]);
        assert_eq!(offered[0].kind, CompletionKind::Value);
        assert_eq!(offered[0].detail, "a whole number");
        assert_eq!((offered[0].from, offered[0].to), (4, 7));
        assert_eq!(
            labels(&at_end("ST", None)),
            ["status", "starts_with", "to_string", "first", "last"]
        );
        let all = at_end("", None);
        assert_eq!(
            labels(&all)[..13],
            [
                "due", "progress", "status", "tags", "task", "tasks", "today", "now", "trigger",
                "true", "false", "if", "time"
            ]
        );
        assert_eq!(find(&all, "today").detail, "a time");
        assert_eq!(find(&all, "true").kind, CompletionKind::Keyword);
        let time = find(&all, "time");
        assert_eq!(time.kind, CompletionKind::Keyword);
        assert_eq!(time.detail, "the time package: time.hour, time.since(…)");
        let if_else = find(&all, "if");
        assert_eq!(if_else.insert, "if ");
        assert_eq!(if_else.detail, "if condition { value } else { other }");
        let contains = find(&all, "contains");
        assert_eq!(contains.insert, "contains(");
        assert_eq!(contains.detail, "(text, text) → a boolean");
        assert!(!labels(&all).iter().any(|label| label.starts_with("time.")));
        assert!(
            all.iter()
                .all(|completion| (completion.from, completion.to) == (0, 0))
        );
        let middle = complete("1 +  + 2", 4, &env(), None);
        assert!(
            middle
                .iter()
                .all(|completion| (completion.from, completion.to) == (4, 4))
        );
    }
    #[test]
    fn a_user_is_offered_by_their_id_first_where_one_is_expected() {
        let offered = at_end("", Some(&Type::User));
        assert_eq!(offered[0].label, "user");
        assert_eq!(offered[0].kind, CompletionKind::Function);
        assert_eq!(offered[0].insert, "user(");
        assert_eq!(offered[0].detail, "(text) → a user");
        let offered = at_end("us", Some(&Type::User));
        assert_eq!(offered[0].label, "user");
        let anywhere = at_end("", None);
        let position = anywhere
            .iter()
            .position(|completion| completion.label == "user")
            .unwrap();
        assert!(position > 13, "{:?}", labels(&anywhere));
        for receiver in ["status.", "\"a\".", "tags[0].", "task.label."] {
            assert!(
                !labels(&at_end(receiver, None)).contains(&"user"),
                "{receiver}"
            );
        }
        for receiver in ["tags.", "tasks.", "[1, 2]."] {
            let offered = at_end(receiver, None);
            let contains = find(&offered, "contains");
            assert_eq!(contains.insert, "contains(", "{receiver}");
            assert!(contains.detail.ends_with("→ a boolean"), "{receiver}");
        }
    }
    #[test]
    fn old_is_offered_and_value_never() {
        let mut env = env();
        env.insert(
            engine::OLD.to_owned(),
            Type::Record {
                fields: BTreeMap::from([("status".to_owned(), Type::String)]),
            },
        );
        let olds = |offers: &[Offer]| -> Vec<(CompletionKind, String)> {
            offers
                .iter()
                .filter(|offer| offer.label == "old")
                .map(|offer| (offer.kind, offer.insert.clone()))
                .collect()
        };
        let on = names(&env, None, &[OLD_AT], &PluginCatalog::default(), None);
        assert_eq!(olds(&on), [(CompletionKind::Function, "old(".to_owned())]);
        let off = names(&env, None, &[], &PluginCatalog::default(), None);
        assert_eq!(olds(&off), []);
        for offers in [&on, &off] {
            assert!(!offers.iter().any(|offer| offer.label == "value"));
        }
        let offered = complete("ol", 2, &env, None);
        assert_eq!(labels(&offered).contains(&"old"), OFFER_OLD_CALL);
        const { assert!(!OFFER_OLD_CALL) };
        assert!(!labels(&complete("val", 3, &env, None)).contains(&"value"));
        for receiver in ["status.", "tags.", "\"a\"."] {
            let offered = complete(receiver, receiver.len(), &env, None);
            for label in ["value", "old", "user"] {
                assert!(!labels(&offered).contains(&label), "{receiver} {label}");
            }
        }
        assert_eq!(labels(&complete("old.", 4, &env, None))[0], "status");
    }
    #[test]
    fn after_a_chip_its_type() {
        let doc = "v_0190a000_0000_7000_8000_00000000d0c1";
        let list = format!("{doc}_blk_0190a000_0000_7000_8000_0000000b10c1");
        let entry = format!("{list}_f_checked");
        let rows = format!("{doc}_blk_0190a000_0000_7000_8000_0000000b10c2");
        let status = format!("{doc}_prop_0190a000_0000_7000_8000_00000000a001");
        let column = "v_col_0190a000_0000_7000_8000_00000000c011";
        let mut env = env();
        env.insert(list.clone(), Type::list(Some(checklist())));
        env.insert(entry.clone(), Type::Boolean);
        env.insert(status.clone(), Type::String);
        env.insert(
            rows.clone(),
            Type::unordered_list(Some(Type::Record {
                fields: BTreeMap::from([(column.to_owned(), Type::Integer)]),
            })),
        );
        let at =
            |expression: &str| complete(expression, expression.encode_utf16().count(), &env, None);
        for expression in [format!("{list}."), format!("`${{ {list}.")] {
            let offered = at(&expression);
            for label in ["filter", "count", "sort_by"] {
                find(&offered, label);
            }
            assert!(!labels(&offered).contains(&"checked"), "{expression}");
        }
        assert_eq!(
            labels(&at(&format!("{list}.filter(|t| t.")))[..2],
            ["checked", "label"]
        );
        assert_eq!(
            labels(&at(&format!("old({list}).filter(|t| t.")))[..2],
            ["checked", "label"]
        );
        assert!(labels(&at(&format!("{entry}."))).contains(&"is_set"));
        let typing = format!("old({status}).st");
        let offered = at(&typing);
        let starts = find(&offered, "starts_with");
        let end = typing.encode_utf16().count();
        assert_eq!((starts.from, starts.to), (end - 2, end));
        let offered = at(&format!("{rows}."));
        for forbidden in ["first", "last", "nth", "take", "skip", "reverse"] {
            assert!(
                !labels(&offered).contains(&forbidden),
                "unordered table rows should not offer {forbidden}: {:?}",
                labels(&offered)
            );
        }
        for allowed in ["filter", "count", "sort_by", "map", "any", "all"] {
            find(&offered, allowed);
        }
        let projected = at(&format!("{rows}.{column}."));
        for forbidden in ["first", "last", "nth", "take", "skip", "reverse"] {
            assert!(
                !labels(&projected).contains(&forbidden),
                "projected table column should not offer {forbidden}: {:?}",
                labels(&projected)
            );
        }
        for allowed in ["sum", "avg", "min", "max", "sort", "count"] {
            find(&projected, allowed);
        }
        let sorted_rows = at(&format!("{rows}.sort_by(|r| r.{column})."));
        for allowed in ["first", "last", "nth", "take", "skip", "reverse"] {
            find(&sorted_rows, allowed);
        }
        let sorted_col = at(&format!("{rows}.{column}.sort()."));
        for allowed in ["first", "last", "nth", "take", "skip", "reverse"] {
            find(&sorted_col, allowed);
        }
        let checklist_offered = at(&format!("{list}."));
        for allowed in ["first", "last", "nth", "take", "skip", "reverse"] {
            find(&checklist_offered, allowed);
        }
        let offered = at(&format!("{rows}.map(|r| r."));
        assert!(
            !labels(&offered).contains(&column),
            "{:?}",
            labels(&offered)
        );
        find(&offered, "is_set");
        let mut keyed = env.clone();
        let row = Type::Record {
            fields: BTreeMap::from([(column.to_owned(), Type::Integer)]),
        };
        keyed.insert("r".to_owned(), row.clone());
        let literal = "#{ ";
        let keys = complete(literal, literal.len(), &keyed, Some(&row));
        assert!(!labels(&keys).contains(&column), "{:?}", labels(&keys));
        assert!(
            !labels(&at("v_"))
                .iter()
                .any(|label| label.starts_with("v_"))
        );
    }

    #[test]
    fn inside_a_string_nothing() {
        assert_eq!(at_end("status == \"ab", None), []);
        assert_eq!(at_end("status == \"a\\\"b", None), []);
        assert_eq!(at_end("x(\"a\") + \"b", None), []);
        assert!(!at_end("status == \"a\" && ta", None).is_empty());
        assert_eq!(at_end("12", None), []);
        assert_eq!(at_end("`done st", None), []);
        assert_eq!(at_end("`${status}` + `a", None), []);
        assert_eq!(at_end("`\\${st", None), []);
        assert_eq!(at_end("'s", None), []);
        assert_eq!(at_end("status // st", None), []);
        assert_eq!(at_end("status /* st", None), []);
        assert!(!at_end("/* a */ st", None).is_empty());
    }
    #[test]
    fn inside_an_interpolation_code_is_completed() {
        let expression = "`😀 ${st";
        let offered = at_end(expression, Some(&Type::Boolean));
        let status = find(&offered, "status");
        assert_eq!((status.from, status.to), (6, 8));
        assert_eq!(status.insert, "status");
        let offered = at_end("`a ${b} ${task.", None);
        assert_eq!(labels(&offered)[..2], ["checked", "label"]);
        let checked = find(&offered, "checked");
        assert_eq!((checked.from, checked.to), (15, 15));
        let offered = at_end("tasks.map(|t| `${t.", None);
        assert_eq!(labels(&offered)[..2], ["checked", "label"]);
        let offered = at_end(
            "tags.map(|g| `${ tasks.filter(|t| t.label == g).count() } ${t",
            None,
        );
        assert!(!labels(&offered).contains(&"t"), "{:?}", labels(&offered));
        let offered = at_end("tags.map(|g| `${ tasks.filter(|t| g", None);
        assert_eq!(find(&offered, "g").detail, "text");
        let offered = at_end("`${ `${ta", None);
        let tags = find(&offered, "tags");
        assert_eq!((tags.from, tags.to), (7, 9));
        let expression = "`${prog} done`";
        let offered = complete(expression, 7, &env(), None);
        let progress = find(&offered, "progress");
        assert_eq!((progress.from, progress.to), (3, 7));
        let deep = format!("{}st", "`${".repeat(40));
        assert_eq!(at_end(&deep, None), []);
    }

    #[test]
    fn what_gives_the_expected_type_comes_first() {
        let offered = at_end("", Some(&Type::Boolean));
        assert_eq!(
            labels(&offered)[..4],
            ["true", "false", "is_empty", "is_set"]
        );
        let first_other = offered
            .iter()
            .position(|completion| completion.label == "due")
            .unwrap();
        assert!(
            offered[..first_other]
                .iter()
                .all(|completion| completion.detail.ends_with("a boolean"))
        );
        let offered = at_end("task.", Some(&Type::String));
        assert_eq!(labels(&offered)[..3], ["label", "text", "to_string"]);
    }

    #[test]
    fn an_object_literal_offers_the_fields_it_lacks() {
        let task = checklist();
        let offered = at_end("#{ ", Some(&task));
        assert_eq!(labels(&offered), ["checked", "label"]);
        assert_eq!(offered[0].kind, CompletionKind::Field);
        assert_eq!(offered[0].insert, "checked: ");
        assert_eq!(offered[0].detail, "a boolean");
        assert_eq!(
            labels(&at_end("#{ checked: true, ", Some(&task))),
            ["label"]
        );
        assert_eq!(
            labels(&at_end("#{ checked: true, la", Some(&task))),
            ["label"]
        );
        assert_eq!(
            labels(&at_end("#{ \"label\": \"x\",", Some(&task))),
            ["checked"]
        );
        let nested = Type::Record {
            fields: BTreeMap::from([("task".to_owned(), checklist())]),
        };
        assert_eq!(
            labels(&at_end("#{ task: #{ label: \"x\", ", Some(&nested))),
            ["checked"]
        );
        let spaced = Type::Record {
            fields: BTreeMap::from([("due date".to_owned(), Type::Time)]),
        };
        assert_eq!(at_end("#{ ", Some(&spaced))[0].insert, "\"due date\": ");
        assert_eq!(at_end("#{ ", None), []);
        assert!(labels(&at_end("#{ checked: ", Some(&task))).contains(&"true"));
    }

    #[test]
    fn the_cursor_is_counted_in_utf16() {
        let expression = "\"😀\" == st";
        let offered = complete(expression, 10, &env(), None);
        assert_eq!(
            labels(&offered),
            ["status", "starts_with", "to_string", "first", "last"]
        );
        assert_eq!((offered[0].from, offered[0].to), (8, 10));
    }
}

#[cfg(test)]
mod plugin_tests {
    use super::*;
    use crate::dsl::document::plugin_name;
    use crate::plugins::{WEATHER_ID, fixture};

    fn at_end(expression: &str) -> Vec<Completion> {
        let env = BTreeMap::from([("home".to_owned(), Type::Coordinates)]);
        complete_with(
            expression,
            expression.encode_utf16().count(),
            &env,
            None,
            &fixture(),
        )
    }
    #[test]
    fn plugins_are_offered_by_display_name_then_their_functions_then_their_results_fields() {
        let weather_chip = plugin_name(WEATHER_ID);
        let offered = at_end("wea");
        let weather = offered
            .iter()
            .find(|offer| offer.label == "Weather")
            .unwrap();
        assert_eq!(weather.detail, "current, forecast, since");
        assert_eq!(weather.info, "The weather where a place is.");
        assert_eq!(weather.insert, weather_chip);

        let offered = at_end(&format!("{weather_chip}."));
        let labels: Vec<&str> = offered.iter().map(|offer| offer.label.as_str()).collect();
        assert_eq!(labels, ["current", "forecast", "since"]);
        assert_eq!(
            offered[0].detail,
            "place → { observed_at: time, summary: text, temperature: number }"
        );
        assert_eq!(offered[0].info, "The weather there now.");
        assert_eq!(offered[0].insert, "current(");
        assert_eq!(
            offered[1].detail,
            "place, whole number → []{ high: number, low: number }"
        );

        let offered = at_end(&format!("{weather_chip}.current(home)."));
        let temperature = offered
            .iter()
            .find(|offer| offer.label == "temperature")
            .unwrap();
        assert_eq!(temperature.detail, "a number");
        assert_eq!(temperature.info, "Degrees Celsius.");
        assert!(
            offered
                .iter()
                .any(|offer| offer.label == "observed_at" && offer.detail == "a time")
        );
    }
    #[test]
    fn comments_escaped_keys_and_single_arg_reduce_are_handled() {
        let mut fields = BTreeMap::new();
        fields.insert("a\"b".to_owned(), Type::Integer);
        fields.insert("other".to_owned(), Type::Integer);
        let expected = Type::Record { fields };
        let task_fields = BTreeMap::from([("checked".to_owned(), Type::Boolean)]);
        let env = BTreeMap::from([(
            "tasks".to_owned(),
            Type::list(Some(Type::Record {
                fields: task_fields,
            })),
        )]);
        let complete_at = |expr: &str, want: Option<&Type>| {
            complete_with(expr, expr.encode_utf16().count(), &env, want, &fixture())
        };
        let after_comment = complete_at("// tasks.\n", None);
        assert!(
            after_comment.iter().any(|offer| offer.label == "tasks"),
            "{after_comment:?}"
        );
        assert!(
            !after_comment.iter().any(|offer| offer.label == "checked"),
            "{after_comment:?}"
        );
        let after_block_comment = complete_at("/* tasks. */ ", None);
        assert!(
            after_block_comment
                .iter()
                .any(|offer| offer.label == "tasks"),
            "{after_block_comment:?}"
        );
        assert!(
            !after_block_comment
                .iter()
                .any(|offer| offer.label == "checked"),
            "{after_block_comment:?}"
        );
        let after_escaped_key = complete_at("#{ \"a\\\"b\": 1, ", Some(&expected));
        let labels: Vec<&str> = after_escaped_key
            .iter()
            .map(|offer| offer.label.as_str())
            .collect();
        assert_eq!(labels, ["other"]);
        let reduce_one_arg = complete_at("tasks.reduce(|acc| acc.", None);
        assert!(
            !reduce_one_arg.iter().any(|offer| offer.label == "checked"),
            "{reduce_one_arg:?}"
        );
        let raw_str = complete_at("#\"hello\"#.", None);
        assert!(
            raw_str.iter().any(|offer| offer.label == "starts_with"),
            "{raw_str:?}"
        );
        let multi_hash_raw_str = complete_at("##\"a \\\"# b\"##.", None);
        assert!(
            multi_hash_raw_str
                .iter()
                .any(|offer| offer.label == "starts_with"),
            "{multi_hash_raw_str:?}"
        );
    }
}
