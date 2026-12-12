//! Rewriting DSL expressions into runnable Rhai (`to_run`, `rewrite`) and
//! mapping Rhai positions and error messages back to written expressions.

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

/// [`to_run_with`] with the catalog set last ([`crate::plugins::catalog`]).
#[must_use]
pub fn to_run(expression: &str, env: &Env) -> String {
    to_run_with(expression, env, &crate::plugins::catalog())
}

/// What a run compiles for `expression`, whose names have the types of
/// `env`, with the plugins of `catalog`: each `sum` the checker types as a
/// duration or a number is given the zero of that type last (`"duration"`,
/// `"number"`, FR-AUTO-102), so an empty list sums to a zero duration or
/// 0.0, not the whole number 0; each plugin call `alias.function(a, b)` is
/// written `__plugin("alias", "function", [a, b])` (DR-0073), the call the
/// run answers; and each value read where a boolean is needed that is not
/// known to be one is written `truthy(value)` (FR-AUTO-189, FR-AUTO-190).
/// The expression as it is when the checker does not read it. The marker
/// is text, which no `sum` the checker accepts is given.
#[must_use]
pub fn to_run_with(expression: &str, env: &Env, catalog: &PluginCatalog) -> String {
    rewrite(expression, env, catalog).text
}

/// What [`rewrite`] gives: the text a run compiles, and where each piece
/// of it comes from in the written expression.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Rewrite {
    pub(crate) text: String,
    /// Expression type inferred by the checker during rewriting (`FR-AUTO-298`).
    pub(crate) ty: Type,
    /// Each piece of `text`, in order: where it starts and ends in `text`,
    /// where it starts in the written expression, and whether it is copied
    /// from there (rather than inserted), all in characters.
    pieces: Vec<(usize, usize, usize, bool)>,
}

impl Rewrite {
    /// The character of the written expression the character `index` of
    /// [`Self::text`] comes from: an inserted piece, `truthy(` among them,
    /// comes from where it is inserted, the start of what it wraps.
    pub(crate) fn written_at(&self, index: usize) -> usize {
        // The pieces follow each other from 0: the last starting at or
        // before `index` holds it, unless `index` is past the end.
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

    /// A run's error `message` with each of Rhai's places in
    /// [`Self::text`] (`(line L, position P)`: a lambda's error has its own
    /// and then its call's) moved to where it comes from in `written`, the
    /// expression as written: an error inside an inserted `truthy(…)` lands
    /// on the value it wraps.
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

/// [`to_run_with`], with where each piece of the text comes from.
pub(crate) fn rewrite(expression: &str, env: &Env, catalog: &PluginCatalog) -> Rewrite {
    rewrite_in(expression, env, catalog, None, None)
}

/// [`rewrite`] in `rule` when given (DR-0071 decision 4), in the For each
/// whose item is named `item`: each `old(<item>.<field>)` it reads runs as
/// what the item was, `__old_of(<item>).<field>`
/// ([`crate::engine::OLD_OF`]).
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
    // Each edit replaces the characters `from..to` with its text; none
    // overlaps another. Of those at one place, the text holds first the
    // closing brackets of `truthy(…)` (each inside the ones after it), then
    // what comes before a call's `)`, then the openings, then what replaces
    // characters there: `(from, order, with, to)`.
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
    // DR-0071 decision 4: `old(t.f)` runs as `__old_of(t).f`.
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
    // DR-0071 decision 4 (DR-0074 package E4a): a change's call around a
    // value, `old(#X)`, runs as the hidden name the run binds it to.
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
    // FR-AUTO-227: list-record field/column projection (`#Table.#Amount`) runs
    // as `#Table.__column("v_col_...")` (suffix-only edit, never overlapping
    // `old(...)`, `truthy(...)`, or `sum("integer")`).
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
    // FR-AUTO-189: noted inner ones first; one noted twice is wrapped once.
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
        edits.push((to, (0, seq), ")".to_owned(), to));
    }
    if edits.is_empty() {
        return unchanged(ty);
    }
    edits.sort_by_key(|(from, order, ..)| (*from, *order));
    let mut text = String::new();
    let mut written = 0;
    let mut pieces = Vec::new();
    // The characters of `text` so far, counted as it grows.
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

/// Rhai's refusal as an error at the position it names (`line L, position
/// P`, counted in characters from 1), over the name or the character
/// there; over the whole expression when it names none.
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

/// The line and position of `(line L, position P)` at the start of
/// `text`, and how many bytes it takes.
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

/// Splits `message (line L, position P)` into its parts.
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
