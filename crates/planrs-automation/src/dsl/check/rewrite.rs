use std::collections::BTreeSet;
use std::fmt::Write as _;

use super::super::parser::parse;
use super::super::places::{rhai_index, rhai_line_column};
use super::super::scan::What;
use super::super::scope::Rule;
use super::super::tokens::{Chars, is_name_char};
use super::checker::Checker;
use super::{Plugins, diagnostic};
use crate::dsl::{Diagnostic, Env, Severity, Type};
use crate::engine;
use crate::plugins::PluginCatalog;
#[must_use]
pub fn to_run(expression: &str, env: &Env) -> String {
    to_run_with(expression, env, &crate::plugins::catalog())
}
#[must_use]
pub fn to_run_with(expression: &str, env: &Env, catalog: &PluginCatalog) -> String {
    rewrite(expression, env, catalog).text
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Rewrite {
    pub(crate) text: String,
    pub(crate) ty: Type,
    pieces: Vec<(usize, usize, usize, bool)>,
}

impl Rewrite {
    pub(crate) fn written_at(&self, index: usize) -> usize {
        let at = self.pieces.partition_point(|(from, ..)| *from <= index);
        at.checked_sub(1)
            .and_then(|at| self.pieces.get(at))
            .filter(|(_, to, ..)| index < *to)
            .or_else(|| self.pieces.last())
            .map_or(index, |(from, to, written, copied)| {
                if *copied {
                    written + index.min(*to) - from
                } else {
                    *written
                }
            })
    }
    pub(crate) fn written_message(&self, written: &str, message: &str) -> String {
        const OPEN: &str = "(line ";
        let mut moved = String::new();
        let mut rest = message;
        while let Some(at) = rest.find(OPEN) {
            let (before, place) = rest.split_at(at);
            moved.push_str(before);
            let Some((line, column, length)) = rhai_place(place) else {
                moved.push_str(OPEN);
                rest = &place[OPEN.len()..];
                continue;
            };
            let index = rhai_index(&self.text, line, column);
            let (line, column) = rhai_line_column(written, self.written_at(index));
            let _ = write!(moved, "(line {line}, position {column})");
            rest = &place[length..];
        }
        moved.push_str(rest);
        moved
    }
}
pub(crate) fn rewrite(expression: &str, env: &Env, catalog: &PluginCatalog) -> Rewrite {
    rewrite_in(expression, env, catalog, None, None)
}
pub(crate) fn rewrite_in(
    expression: &str,
    env: &Env,
    catalog: &PluginCatalog,
    rule: Option<&Rule>,
    item: Option<&str>,
) -> Rewrite {
    let length = expression.chars().count();
    let unchanged = |ty: Type| Rewrite {
        text: expression.to_owned(),
        ty,
        pieces: vec![(0, length, 0, true)],
    };
    let Some(tree) = parse(expression) else {
        return unchanged(Type::Any);
    };
    let plugins = Plugins {
        catalog,
        lenient: true,
    };
    let mut checker = Checker::new(env, plugins, false);
    checker.rule = rule;
    if let (Some(rule), Some(item)) = (rule, item) {
        checker.items.insert(item.to_owned(), rule.item.clone());
    }
    let ty = checker.expr(&tree).ty;
    let mut zeros = checker.zeros;
    zeros.sort_by_key(|zero| std::cmp::Reverse(zero.at));
    zeros.dedup_by_key(|zero| zero.at);
    let chars = Chars::new(expression);
    let mut edits: Vec<(usize, (u8, usize), String, usize)> = Vec::new();
    for zero in zeros {
        let index = chars.index(zero.at);
        if chars.get(index) != Some(')') {
            continue;
        }
        let marker = if zero.bare {
            format!("\"{}\"", zero.kind)
        } else {
            format!(", \"{}\"", zero.kind)
        };
        edits.push((index, (1, 0), marker, index));
    }
    for call in &checker.calls {
        let start = chars.index(call.from);
        let mut paren = chars.index(call.name_to);
        while chars.get(paren).is_some_and(char::is_whitespace) {
            paren += 1;
        }
        let close = chars.index(call.to.saturating_sub(1));
        if chars.get(paren) != Some('(') || chars.get(close) != Some(')') || close < paren {
            continue;
        }
        edits.push((
            start,
            (3, 0),
            format!(
                "{}({:?}, {:?}, [",
                crate::plugins::CALL,
                call.installation_id,
                call.function
            ),
            paren + 1,
        ));
        edits.push((close, (1, 0), "]".to_owned(), close));
    }
    for (call, name_to, close) in &checker.item_olds {
        let (call, name_to, close) = (
            chars.index(*call),
            chars.index(*name_to),
            chars.index(*close),
        );
        if chars.get(close) != Some(')') {
            continue;
        }
        edits.push((call, (3, 0), format!("{}(", engine::OLD_OF), call + 4));
        edits.push((name_to, (3, 0), ")".to_owned(), name_to));
        edits.push((close, (1, 0), String::new(), close + 1));
    }
    if rule.is_some() {
        let found = super::super::scan::scan(expression);
        for pair in found.windows(2) {
            let [call, chip] = pair else {
                continue;
            };
            let (
                What::Old { chip: true }
                | What::Added { chip: true }
                | What::Removed { chip: true }
                | What::Edited { chip: true },
                What::Value(_),
            ) = (&call.what, &chip.what)
            else {
                continue;
            };
            let Some(name) = call.what.call() else {
                continue;
            };
            let start = chars.index(call.from);
            let value: String = chars
                .chars
                .get(chars.index(chip.from)..chars.index(chip.to))
                .unwrap_or_default()
                .iter()
                .collect();
            let mut close = chars.index(chip.to);
            while chars.get(close).is_some_and(char::is_whitespace) {
                close += 1;
            }
            if chars.get(close) != Some(')') {
                continue;
            }
            edits.push((
                start,
                (3, 0),
                engine::change_name(name, &value),
                chars.index(chip.to),
            ));
            edits.push((close, (1, 0), String::new(), close + 1));
        }
    }
    for projection in &checker.projections {
        let mut dot = chars.index(projection.after);
        let end = chars.index(projection.to);
        while dot < end && chars.get(dot).is_some_and(char::is_whitespace) {
            dot += 1;
        }
        if chars.get(dot) != Some('.') || end <= dot {
            continue;
        }
        edits.push((
            dot,
            (3, 0),
            format!(".{}({:?})", super::super::lists::COLUMN, projection.field),
            end,
        ));
    }
    let mut seen = BTreeSet::new();
    let truths: Vec<(usize, usize)> = checker
        .truths
        .into_iter()
        .filter(|truth| seen.insert(*truth))
        .collect();
    let count = truths.len();
    for (seq, (from, to)) in truths.into_iter().enumerate() {
        let (from, to) = (chars.index(from), chars.index(to));
        edits.push((from, (2, count - seq), "truthy(".to_owned(), from));
        edits.push((to, (0, 1 + seq), ")".to_owned(), to));
    }
    let mut seen_templates = BTreeSet::new();
    for (from, to) in checker.rich_templates {
        if !seen_templates.insert((from, to)) {
            continue;
        }
        let (from, to) = (chars.index(from), chars.index(to));
        edits.push((
            from,
            (2, count + 1),
            format!("{}(", engine::TEMPLATE_RICH),
            from,
        ));
        edits.push((to, (0, 0), ")".to_owned(), to));
    }
    let mut seen_users = BTreeSet::new();
    for (from, to) in checker.user_interpolations {
        if !seen_users.insert((from, to)) {
            continue;
        }
        let (from, to) = (chars.index(from), chars.index(to));
        edits.push((from, (1, 1), format!("{}(", engine::TEMPLATE_USER), from));
        edits.push((to, (0, usize::MAX), ")".to_owned(), to));
    }
    if edits.is_empty() {
        return unchanged(ty);
    }
    edits.sort_by_key(|(from, order, ..)| (*from, *order));
    let mut text = String::new();
    let mut written = 0;
    let mut pieces = Vec::new();
    let mut length = 0;
    let mut piece = |text: &mut String, with: &str, from: usize, copied: bool| {
        let start = length;
        text.push_str(with);
        length += with.chars().count();
        if length > start {
            pieces.push((start, length, from, copied));
        }
    };
    for (from, _, with, to) in edits {
        if from < written || to > chars.chars.len() {
            continue;
        }
        let copied: String = chars
            .chars
            .get(written..from)
            .unwrap_or_default()
            .iter()
            .collect();
        piece(&mut text, &copied, written, true);
        piece(&mut text, &with, from, false);
        written = to;
    }
    let rest: String = chars
        .chars
        .get(written..)
        .unwrap_or_default()
        .iter()
        .collect();
    piece(&mut text, &rest, written, true);
    Rewrite { text, ty, pieces }
}
pub(super) fn rhai_error(expression: &str, message: &str) -> Diagnostic {
    let chars = Chars::new(expression);
    let Some((text, line, column)) = rhai_position(message) else {
        return diagnostic(0, chars.offset(usize::MAX), Severity::Error, message);
    };
    let index = rhai_index(expression, line, column);
    let mut end = index;
    if chars.get(end).is_some_and(is_name_char) {
        while chars.get(end).is_some_and(is_name_char) {
            end += 1;
        }
    } else if end < chars.chars.len() {
        end += 1;
    }
    diagnostic(
        chars.offset(index),
        chars.offset(end),
        Severity::Error,
        text,
    )
}
pub(super) fn rhai_place(text: &str) -> Option<(usize, usize, usize)> {
    let rest = text.strip_prefix("(line ")?;
    let close = rest.find(')')?;
    let (line, column) = rest.get(..close)?.split_once(", position ")?;
    Some((
        line.parse().ok()?,
        column.parse().ok()?,
        "(line ".len() + close + 1,
    ))
}
pub(super) fn rhai_position(message: &str) -> Option<(&str, usize, usize)> {
    let open = message.rfind(" (line ")?;
    let rest = message.get(open + " (line ".len()..)?.strip_suffix(')')?;
    let (line, column) = rest.split_once(", position ")?;
    Some((
        message.get(..open)?,
        line.parse().ok()?,
        column.parse().ok()?,
    ))
}
