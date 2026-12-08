//! Types an expression against the names it may use, and says what is
//! wrong with it, by position.
//!
//! The DSL's own reader ([`super::parser`]) reads a subset of Rhai; the
//! expression is also compiled with the crate's engine, so what Rhai itself
//! refuses is reported too, and Rhai the reader does not read is still
//! accepted, untyped.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use super::catalog::{
    Class, Form, Function, OLD_AT, Returns, USER, aggregated, functions, param_at, takes_count,
    takes_function, value_index,
};
use super::functions::is_user_id;
use super::parser::{Expr, Ident, Kind, parse};
use super::places::{rhai_index, rhai_line_column};
use super::rhai_own::is_rhai_function;
use super::scan::{What, column_chip, value_chip};
use super::scope::{CHANGES, Origin, Parts, Rule, lacks, origin, time_warnings};
use super::times::parse_time;
use super::tokens::{Chars, is_name_char};
use crate::dsl::{Checked, Diagnostic, Env, Severity, Type};
use crate::engine::{self, Bindings};
use crate::plugins::{CatalogPlugin, PluginCatalog, PluginFunctionKind};

const NOT_CHECKED: &str = "Not type-checked: this uses Rhai beyond what the checker reads";

/// What a chip written where a name is is told (DR-0070); never its ids.
const AS_NAME: &str = "A value picked with # is no name";

/// Whether `name` is a chip, of a value or of a column (DR-0070).
pub(super) fn is_chip(name: &str) -> bool {
    value_chip(name).is_some() || column_chip(name).is_some()
}

/// What a chip whose value the documents no longer hold is told
/// (FR-AUTO-112, DR-0070).
const MISSING: &str = "This value is missing: it is no longer there, or not loaded here; \
                       pick it again with #";

/// The name of Go's `time` package, always in scope.
pub(super) const TIME: &str = "time";

/// A type, and what else the checker knows of the value: whether it is a
/// string literal (which a time may be compared with), one that reads as a
/// time (which fits where a time is taken), or the `time` package.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Typed {
    pub(super) ty: Type,
    pub(super) literal: bool,
    pub(super) time: bool,
    pub(super) of: Of,
}

/// What a typed expression is besides its type.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Of {
    /// A value.
    Value,
    /// The `time` package, whose members are read after it.
    Package,
    /// A lambda written as an argument, typed once the call is known
    /// (DR-0065).
    Function,
}

impl Typed {
    pub(super) const fn plain(ty: Type) -> Self {
        Self {
            ty,
            literal: false,
            time: false,
            of: Of::Value,
        }
    }

    const fn package() -> Self {
        Self {
            ty: Type::Any,
            literal: false,
            time: false,
            of: Of::Package,
        }
    }

    const fn function() -> Self {
        Self {
            ty: Type::Any,
            literal: false,
            time: false,
            of: Of::Function,
        }
    }
}

/// What the checker knows of plugins (DR-0073): the catalog, and whether an
/// alias or a function it lacks is no problem (`lenient`: a stored
/// automation read while its plugin is off; the run then fails at the
/// call, FR-AUTO-137), the call giving a value not known.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Plugins<'a> {
    pub(crate) catalog: &'a PluginCatalog,
    pub(crate) lenient: bool,
}

/// One plugin call an expression makes, `alias.function(…)` (DR-0073).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PluginUse {
    pub(crate) alias: String,
    pub(crate) function: String,
    /// What the catalog holds it as; none when it lacks it.
    pub(crate) kind: Option<PluginFunctionKind>,
    /// Where it is, in UTF-16 code units: from its alias, past its
    /// function's name, and past its `)`.
    from: usize,
    name_to: usize,
    to: usize,
}

/// What [`read`] found: what [`check`] tells, and the plugin calls.
#[derive(Debug, Clone)]
pub(crate) struct Read {
    pub(crate) checked: Checked,
    pub(crate) calls: Vec<PluginUse>,
}

/// What a change's part written after a `.` is told (FR-AUTO-162): after a
/// chip, member access is a dictionary's key (DR-0070).
fn member_change(name: &str, value: Option<&str>) -> String {
    let write = format!(
        "The change's parts are functions, about the change and not the value: write \
         {name}(…) around the value picked with #"
    );
    // The header that allows it (FR-AUTO-162).
    let Some(value) = value else {
        return write;
    };
    let event = if matches!(name, "added" | "removed") {
        name
    } else {
        "changed"
    };
    format!("{write}, in a rule that starts only on {value}: on {value}.{event}")
}

/// The chip `expr` is, when it is one.
fn chip_of(expr: &Expr) -> Option<String> {
    match &expr.kind {
        Kind::Name(name) if value_chip(&name.text).is_some() => Some(name.text.clone()),
        _ => None,
    }
}

/// What no expression may name: the language's own names, `__plugin`
/// among them (DR-0073).
pub(super) const OWN_NAME: &str = "Names starting with __ are the language's own";

/// What a Call action's value must be (FR-AUTO-131).
const ONE_COMMAND: &str =
    "A Call action's value is one call of a plugin's command: alias.function(…)";

/// Checks `expression` against `env`, with the catalog set last
/// ([`crate::plugins::catalog`]); `expected` is the type it must give.
#[must_use]
pub fn check(expression: &str, env: &Env, expected: Option<&Type>) -> Checked {
    check_with(expression, env, expected, &crate::plugins::catalog())
}

/// [`check`] with the plugins of `catalog` (FR-AUTO-130).
#[must_use]
pub fn check_with(
    expression: &str,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
) -> Checked {
    let plugins = Plugins {
        catalog,
        lenient: false,
    };
    read(expression, env, expected, plugins, false).checked
}

/// [`check`] for a Call action's value, with the catalog set last: one
/// call of a plugin's command; a query, or anything else, is a problem
/// (FR-AUTO-131).
#[must_use]
pub fn check_call(expression: &str, env: &Env) -> Checked {
    check_call_with(expression, env, &crate::plugins::catalog())
}

/// [`check_call`] with the plugins of `catalog`.
#[must_use]
pub fn check_call_with(expression: &str, env: &Env, catalog: &PluginCatalog) -> Checked {
    let plugins = Plugins {
        catalog,
        lenient: false,
    };
    read(expression, env, None, plugins, true).checked
}

/// [`check`], with the plugin calls it makes; `action` when it is a Call
/// action's value, which is one call of a command (FR-AUTO-131).
pub(crate) fn read(
    expression: &str,
    env: &Env,
    expected: Option<&Type>,
    plugins: Plugins<'_>,
    action: bool,
) -> Read {
    read_in(expression, env, expected, plugins, action, None, None)
}

/// [`read`] in `rule` (DR-0071 decision 4), in the For each whose item is
/// named `item`: the change's functions by its scope, and its time
/// warnings (FR-AUTO-200, FR-AUTO-201). With `action`, it is a Call action's
/// value: one call of a plugin's command (FR-AUTO-131).
pub(crate) fn read_rule(
    expression: &str,
    env: &Env,
    expected: Option<&Type>,
    plugins: Plugins<'_>,
    action: bool,
    rule: &Rule,
    item: Option<&str>,
) -> Checked {
    read_in(expression, env, expected, plugins, action, Some(rule), item).checked
}

/// [`read`], in `rule` when given.
fn read_in(
    expression: &str,
    env: &Env,
    expected: Option<&Type>,
    plugins: Plugins<'_>,
    action: bool,
    rule: Option<&Rule>,
    item: Option<&str>,
) -> Read {
    let length = Chars::new(expression).offset(usize::MAX);
    let only = |diagnostic: Diagnostic, understood: bool| Read {
        checked: Checked {
            ty: Type::Any,
            understood,
            diagnostics: vec![diagnostic],
        },
        calls: Vec::new(),
    };
    if expression.trim().is_empty() {
        return only(
            diagnostic(0, 0, Severity::Error, "Write an expression"),
            true,
        );
    }
    // DR-0073: what a run calls a plugin by, and every name like it, is
    // the language's own, in Rhai the checker does not read too.
    if let Some((from, to)) = own_name(expression) {
        return only(diagnostic(from, to, Severity::Error, OWN_NAME), true);
    }
    // `time` is always in scope, as `now` and `today` are.
    let names: Vec<&str> = env.keys().map(String::as_str).chain([TIME]).collect();
    let Some(tree) = parse(expression) else {
        if action {
            return only(diagnostic(0, length, Severity::Error, ONE_COMMAND), false);
        }
        let compiled = engine::compile(&Bindings::names(names), expression);
        // FR-AUTO-073: a lambda the checker cannot follow is refused: it
        // could read what its list function goes through.
        let diagnostic = match &compiled {
            Ok(ast) if ast.has_functions() => diagnostic(
                0,
                length,
                Severity::Error,
                "A function is written only in an expression this checker reads: \
                 as what filter, map, reduce, all, any, count, find, sum, avg, min, max, \
                 median, percentile, or sort_by is given",
            ),
            Ok(_) => diagnostic(0, length, Severity::Warning, NOT_CHECKED),
            Err(message) => rhai_error(expression, message),
        };
        return only(diagnostic, false);
    };
    let mut checker = Checker::new(env, plugins, true);
    checker.rule = rule;
    if let (Some(rule), Some(item)) = (rule, item) {
        checker.items.insert(item.to_owned(), rule.item.clone());
    }
    if action {
        checker.command_at = Some((tree.from, tree.to));
    }
    let typed = checker.expr(&tree);
    if let Some(rule) = rule {
        checker.diagnostics.extend(time_warnings(&tree, rule));
    }
    if action {
        checker.call_action(&tree);
    }
    // A plugin's alias is a name Rhai reads `alias.function(…)` after.
    let aliases: Vec<String> = checker
        .calls
        .iter()
        .map(|call| call.alias.clone())
        .collect();
    // What runs is compiled, its refusal placed on the written text: Rhai
    // refuses a literal that is no boolean where it needs one (`if 0`),
    // which runs as `truthy(0)` (FR-AUTO-189).
    let run = rewrite_in(expression, env, plugins.catalog, rule, item);
    // In a rule, a change's call around a value runs as its hidden name
    // (DR-0071 decision 4); out of its scope the checker refused it above.
    let hidden: Vec<String> = if rule.is_some() {
        env.keys()
            .flat_map(|name| {
                CHANGES
                    .iter()
                    .map(move |call| engine::change_name(call, name))
            })
            .collect()
    } else {
        Vec::new()
    };
    let refused = engine::compile(
        &Bindings::names(
            names
                .into_iter()
                .chain(aliases.iter().map(String::as_str))
                .chain(hidden.iter().map(String::as_str)),
        ),
        &run.text,
    )
    .err()
    .map(|message| run.written_message(expression, &message));
    let failed = checker
        .diagnostics
        .iter()
        .any(|diagnostic| diagnostic.severity == Severity::Error);
    if let Some(message) = refused {
        // What the checker found explains Rhai's refusal by position (a
        // name that is not there); otherwise Rhai says.
        if !failed {
            checker.diagnostics = vec![rhai_error(expression, &message)];
        }
        return Read {
            checked: Checked {
                ty: Type::Any,
                understood: true,
                diagnostics: checker.diagnostics,
            },
            calls: checker.calls,
        };
    }
    if let Some(expected) = expected {
        checker.expect(&tree, &typed, expected, (0, length));
    }
    Read {
        checked: Checked {
            ty: typed.ty,
            understood: true,
            diagnostics: checker.diagnostics,
        },
        calls: checker.calls,
    }
}

/// Where the first name of `expression`'s code starting with `__` is.
fn own_name(expression: &str) -> Option<(usize, usize)> {
    let chars = Chars::new(expression);
    let mut found = None;
    super::scan::names(&chars, |start, end| {
        if found.is_none()
            && chars
                .chars
                .get(start..end)
                .is_some_and(|name| name.starts_with(&['_', '_']))
        {
            found = Some((chars.offset(start), chars.offset(end)));
        }
    });
    found
}

/// What the checker reads `expression` as, nothing reported; anything when
/// it does not read it.
pub(super) fn type_of(expression: &str, env: &Env, catalog: &PluginCatalog) -> Typed {
    type_of_in(expression, env, catalog, None)
}

/// [`type_of`], in `rule` when given (so change functions like `added(#Table)`
/// keep their list type for dot-completions).
pub(super) fn type_of_in(
    expression: &str,
    env: &Env,
    catalog: &PluginCatalog,
    rule: Option<&Rule>,
) -> Typed {
    let plugins = Plugins {
        catalog,
        lenient: true,
    };
    parse(expression).map_or(Typed::plain(Type::Any), |tree| {
        let mut checker = Checker::new(env, plugins, false);
        checker.rule = rule;
        checker.expr(&tree)
    })
}

/// The type `expression` gives, as far as the checker reads it, with the
/// plugins of `catalog`.
pub(crate) fn typed_with(expression: &str, env: &Env, catalog: &PluginCatalog) -> Type {
    type_of(expression, env, catalog).ty
}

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
    let unchanged = || Rewrite {
        text: expression.to_owned(),
        pieces: vec![(0, length, 0, true)],
    };
    let Some(tree) = parse(expression) else {
        return unchanged();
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
    let _ = checker.expr(&tree);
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
                call.alias,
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
        let found = super::scan::scan(expression);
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
            format!(".{}({:?})", super::lists::COLUMN, projection.field),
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
        return unchanged();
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
    Rewrite { text, pieces }
}

/// Whether an argument of type `arg` fits a plugin's parameter of type
/// `ty`: as a value fits where it is written (FR-AUTO-130), a value held as
/// text where text is taken, and an object of `lat` and `lng` numbers
/// where a place is.
fn fits_plugin(arg: &Typed, ty: &Type) -> bool {
    if arg.of != Of::Value {
        return false;
    }
    match ty {
        Type::String => matches!(arg.ty, Type::Any | Type::Nothing) || is_text(&arg.ty),
        Type::Coordinates => match &arg.ty {
            Type::Record { fields } => fields.iter().all(|(name, ty)| {
                matches!(name.as_str(), "lat" | "lng")
                    && matches!(ty, Type::Integer | Type::Float | Type::Any)
            }),
            other => matches!(
                other,
                Type::Coordinates | Type::Dict | Type::Any | Type::Nothing
            ),
        },
        _ => fits(arg, ty),
    }
}

/// "The plugin ‘weather’ has no ‘x’; it has current, forecast".
fn no_function(plugin: &CatalogPlugin, name: &str) -> String {
    let names: Vec<&str> = plugin
        .functions
        .iter()
        .map(|function| function.name.as_str())
        .collect();
    if names.is_empty() {
        format!(
            "The plugin ‘{}’ has no ‘{name}’; it has no functions",
            plugin.alias
        )
    } else {
        format!(
            "The plugin ‘{}’ has no ‘{name}’; it has {}",
            plugin.alias,
            names.join(", ")
        )
    }
}

/// Whether a value of `actual` fits where `expected` is needed. An object
/// fits an object type when every field it has is one of the type's and
/// fits it (it need not have them all), and fits a dictionary.
pub(super) fn fits(actual: &Typed, expected: &Type) -> bool {
    match (&actual.ty, expected) {
        (Type::Any | Type::Nothing, _)
        | (_, Type::Any)
        | (Type::Integer, Type::Float)
        | (Type::Record { .. }, Type::Dict) => true,
        (Type::String, Type::Time) => actual.time,
        (Type::List { item: a }, Type::List { item: b }) => match (a, b) {
            (Some(a), Some(b)) => fits(&Typed::plain((**a).clone()), b),
            _ => true,
        },
        (Type::Record { fields: have }, Type::Record { fields: want }) => {
            have.iter().all(|(name, ty)| {
                want.get(name)
                    .is_some_and(|want| fits(&Typed::plain(ty.clone()), want))
            })
        }
        (actual, expected) => actual == expected,
    }
}

/// Whether a value of `ty` is held as text: text, a link, a colour, a
/// page, a user (an expression reads the last three as their text).
const fn is_text(ty: &Type) -> bool {
    matches!(
        ty,
        Type::String | Type::Url | Type::Color | Type::Reference | Type::User
    )
}

/// Whether `arg` fits a parameter of `class`, `first` and `previous` being
/// the first argument of the call and the one before `arg`.
pub(super) fn fits_param(class: Class, arg: &Typed, first: &Typed, previous: &Typed) -> bool {
    // A lambda is what a lambda parameter takes, and only that (DR-0065).
    let wants_function = class.is_function();
    let function = arg.of == Of::Function;
    if function || wants_function {
        return function && wants_function;
    }
    if matches!(arg.ty, Type::Any | Type::Nothing) {
        return true;
    }
    match class {
        // FR-AUTO-189 (DR-0071): a condition is any value, read as true or
        // false.
        Class::Any | Class::Condition => true,
        Class::Text => is_text(&arg.ty),
        Class::Number => matches!(arg.ty, Type::Integer | Type::Float),
        Class::Integer => arg.ty == Type::Integer,
        Class::Time => arg.ty == Type::Time || arg.time,
        Class::Duration => arg.ty == Type::Duration,
        Class::List => matches!(arg.ty, Type::List { .. }),
        Class::Object => matches!(arg.ty, Type::Record { .. } | Type::Dict),
        Class::Item => match &first.ty {
            Type::List { item: Some(item) } => alike(&Typed::plain((**item).clone()), arg),
            _ => true,
        },
        // FR-AUTO-139, FR-AUTO-140: what the list can hold with it, as the
        // call is typed (`appended`).
        Class::Items => match &first.ty {
            Type::List { item: Some(item) } => appended_item(item, arg).is_some(),
            _ => true,
        },
        Class::Like => match (&first.ty, &arg.ty) {
            (Type::List { item: Some(item) }, Type::List { item: Some(added) }) => {
                appended_item(item, &Typed::plain((**added).clone())).is_some()
            }
            (_, ty) => matches!(ty, Type::List { .. }),
        },
        Class::Same => alike(previous, arg),
        Class::Scalar => {
            is_text(&arg.ty)
                || matches!(
                    arg.ty,
                    Type::Integer | Type::Float | Type::Boolean | Type::Time | Type::Duration
                )
        }
        // FR-AUTO-101: a list of what an aggregate reads, or of items not
        // known.
        Class::Amounts => list_of(&arg.ty, |item| {
            matches!(item, Type::Integer | Type::Float | Type::Duration)
        }),
        Class::Ordered => list_of(&arg.ty, |item| {
            matches!(
                item,
                Type::Integer | Type::Float | Type::Time | Type::Duration
            )
        }),
        // FR-AUTO-141: what `join` reads.
        Class::Texts => list_of(&arg.ty, is_text),
        Class::Test | Class::Each | Class::Fold | Class::AmountEach | Class::OrderedEach => false,
    }
}

/// The type of the items of a list of `item` once `added` is added to it
/// (FR-AUTO-139, FR-AUTO-140): as the branches of an `if` give one (a
/// whole number and a number are numbers, two values held as text are
/// text), the list's own for an item not known or not there, the added
/// one's for a list whose items are not known yet; `None` when they do not
/// fit, text next to a time included, even text that reads as one.
fn appended_item(item: &Type, added: &Typed) -> Option<Type> {
    match (item, &added.ty) {
        (_, Type::Any | Type::Nothing) | (Type::Any, _) => Some(item.clone()),
        (Type::Nothing, ty) => Some(ty.clone()),
        (Type::Time, Type::String) | (Type::String, Type::Time) => None,
        _ => branches(&Typed::plain(item.clone()), added).map(|typed| typed.ty),
    }
}

/// FR-AUTO-139, FR-AUTO-140: the list `append` (each argument after the
/// first an item) or `append_all` (a list of items) gives: of the list's
/// items' type with each added one's ([`appended_item`]); a list whose
/// type is not known gives one not known.
fn appended(function: &Function, args: &[Typed]) -> Type {
    let Some((first, added)) = args.split_first() else {
        return Type::Any;
    };
    let mut item = match &first.ty {
        Type::List { item: Some(item) } => (**item).clone(),
        Type::List { item: None } | Type::Nothing => Type::Nothing,
        _ => return Type::Any,
    };
    let lists = param_at(function, 1).is_some_and(|param| param.class == Class::Like);
    for arg in added {
        let added = match (&arg.ty, lists) {
            (Type::List { item: Some(each) }, true) => Typed::plain((**each).clone()),
            (_, true) => continue,
            (_, false) => arg.clone(),
        };
        match appended_item(&item, &added) {
            Some(next) => item = next,
            // Refused (`fits_param`).
            None => return Type::List { item: None },
        }
    }
    Type::List {
        item: (!matches!(item, Type::Any | Type::Nothing)).then(|| Box::new(item)),
    }
}

/// What a refused call of `name` with `args` is told to write instead, if
/// anything: a list that is not of text is joined once each item is text
/// (FR-AUTO-141); a time is added to a list of times as a time, not as
/// text (FR-AUTO-139, FR-AUTO-140).
fn hint(name: &str, args: &[Typed]) -> &'static str {
    let text = |arg: &Typed| match &arg.ty {
        Type::List { item: Some(item) } => **item == Type::String,
        ty => *ty == Type::String,
    };
    match args.split_first() {
        Some((
            Typed {
                ty: list @ Type::List { .. },
                ..
            },
            _,
        )) if name == "join" && !list_of(list, is_text) => {
            ": write each item as text first, .map(|x| text(x)).join(…)"
        }
        Some((
            Typed {
                ty: Type::List { item: Some(item) },
                ..
            },
            added,
        )) if matches!(name, "append" | "append_all")
            && **item == Type::Time
            && added.iter().any(text) =>
        {
            ": add a time as a time, read from text with time.parse(…)"
        }
        _ => "",
    }
}

/// Whether `ty` is a list whose items `holds` takes, or whose items' type
/// is not known.
fn list_of(ty: &Type, holds: impl Fn(&Type) -> bool) -> bool {
    match ty {
        Type::List { item: None } => true,
        Type::List { item: Some(item) } => {
            matches!(**item, Type::Any | Type::Nothing) || holds(item)
        }
        _ => false,
    }
}

/// What a lambda given as a parameter of `class` must give when its body
/// gives `ty` and that does not fit: how people read it (FR-AUTO-101).
fn misfit(class: Class, ty: &Type) -> Option<&'static str> {
    let (fitting, needed) = match class {
        Class::AmountEach => (
            matches!(ty, Type::Integer | Type::Float | Type::Duration),
            "a number or a duration",
        ),
        Class::OrderedEach => (
            matches!(
                ty,
                Type::Integer | Type::Float | Type::Time | Type::Duration
            ),
            "a number, a time, or a duration",
        ),
        _ => return None,
    };
    (!fitting && !matches!(ty, Type::Any | Type::Nothing)).then_some(needed)
}

/// Whether two values can be the same: equal types, two numbers, two
/// values held as text, a time and a string literal (`due == ""`), or a
/// value that is not known or not there.
fn alike(a: &Typed, b: &Typed) -> bool {
    match (&a.ty, &b.ty) {
        (Type::Any | Type::Nothing, _)
        | (_, Type::Any | Type::Nothing)
        | (Type::Integer | Type::Float, Type::Integer | Type::Float) => true,
        (Type::Time, Type::String) => b.literal,
        (Type::String, Type::Time) => a.literal,
        (Type::List { item: x }, Type::List { item: y }) => match (x, y) {
            (Some(x), Some(y)) => alike(&Typed::plain((**x).clone()), &Typed::plain((**y).clone())),
            _ => true,
        },
        (x, y) => x == y || (is_text(x) && is_text(y)),
    }
}

/// The type `function` gives for `args`.
pub(super) fn result(function: &Function, args: &[Typed]) -> Type {
    if let Some(ty) = fixed(function.returns) {
        return ty;
    }
    match function.returns {
        Returns::Number => {
            if args.iter().any(|arg| arg.ty == Type::Float) {
                Type::Float
            } else if args.iter().any(|arg| arg.ty == Type::Any) {
                Type::Any
            } else {
                Type::Integer
            }
        }
        Returns::Item => match args.first().map(|arg| &arg.ty) {
            Some(Type::List { item: Some(item) }) => (**item).clone(),
            _ => Type::Any,
        },
        Returns::Old => args.first().map_or(Type::Any, |arg| arg.ty.clone()),
        Returns::Same => {
            let index = value_index(function).unwrap_or_default();
            let value = args.get(index).map_or(&Type::Any, |arg| &arg.ty);
            if matches!(value, Type::Any | Type::Nothing) {
                args.get(index + 1).map_or(Type::Any, |arg| arg.ty.clone())
            } else {
                value.clone()
            }
        }
        Returns::Merged => match (
            args.first().map(|arg| &arg.ty),
            args.get(1).map(|arg| &arg.ty),
        ) {
            (Some(Type::Record { fields: left }), Some(Type::Record { fields: right })) => {
                let mut fields = left.clone();
                fields.extend(right.clone());
                Type::Record { fields }
            }
            (Some(Type::Nothing), Some(other)) | (Some(other), Some(Type::Nothing)) => {
                other.clone()
            }
            (Some(Type::Dict), _) | (_, Some(Type::Dict)) => Type::Dict,
            _ => Type::Any,
        },
        Returns::Appended => appended(function, args),
        // A list function's list, as it is; one that is not there gives an
        // empty one.
        Returns::List => match args.first().map(|arg| &arg.ty) {
            Some(Type::Nothing) => Type::List { item: None },
            Some(ty) => ty.clone(),
            None => Type::Any,
        },
        // By the list's items; by a lambda, once it is typed (`lambdas`).
        Returns::Sum | Returns::Mean | Returns::Extreme if !takes_function(function) => {
            match args.first().map(|arg| &arg.ty) {
                Some(Type::List { item: Some(item) }) => aggregated(function.returns, item),
                Some(Type::Nothing) => aggregated(function.returns, &Type::Nothing),
                _ => Type::Any,
            }
        }
        _ => Type::Any,
    }
}

/// What a function gives whatever its arguments, if that is known.
const fn fixed(returns: Returns) -> Option<Type> {
    match returns {
        Returns::Boolean => Some(Type::Boolean),
        Returns::Text => Some(Type::String),
        Returns::Integer => Some(Type::Integer),
        Returns::Float => Some(Type::Float),
        Returns::Time => Some(Type::Time),
        Returns::Duration => Some(Type::Duration),
        Returns::User => Some(Type::User),
        Returns::Old
        | Returns::Number
        | Returns::Item
        | Returns::Same
        | Returns::Merged
        | Returns::List
        | Returns::Appended
        | Returns::Mapped
        | Returns::Total
        | Returns::Sum
        | Returns::Mean
        | Returns::Extreme => None,
    }
}

/// The names every expression may use besides the automation's own and
/// `time`.
pub(super) fn builtin(name: &str) -> Option<Type> {
    match name {
        engine::NOW | engine::TODAY => Some(Type::Time),
        // What started the run, and for a list or a dictionary what it got
        // and lost (empty for other kinds).
        engine::TRIGGER => Some(Type::Record {
            fields: BTreeMap::from([
                ("kind".to_owned(), Type::String),
                ("handle".to_owned(), Type::String),
                ("added".to_owned(), Type::List { item: None }),
                ("removed".to_owned(), Type::List { item: None }),
            ]),
        }),
        _ => None,
    }
}

/// The members of the `time` package, in catalog order.
pub(super) fn members() -> impl Iterator<Item = &'static Function> {
    functions()
        .iter()
        .filter(|function| function.form == Form::Member)
}

/// "This object has no ‘x’; its fields are a, b".
fn no_field(name: &str, fields: &BTreeMap<String, Type>) -> String {
    if fields.is_empty() {
        format!("This object has no ‘{name}’; it has no fields")
    } else {
        format!(
            "This object has no ‘{name}’; its fields are {}",
            fields.keys().cloned().collect::<Vec<_>>().join(", ")
        )
    }
}

struct Checker<'a> {
    env: &'a Env,
    plugins: Plugins<'a>,
    /// Whether to ask the engine about a function the catalog lacks; only
    /// what is reported depends on it.
    ask_engine: bool,
    diagnostics: Vec<Diagnostic>,
    /// Each `sum` typed as a duration or a number (FR-AUTO-102).
    zeros: Vec<Zero>,
    /// Where a value not known to be a boolean is read as true or false
    /// (FR-AUTO-189): its place, in UTF-16 code units, each inside the
    /// ones after it.
    truths: Vec<(usize, usize)>,
    /// Each plugin call, in the order read (DR-0073).
    calls: Vec<PluginUse>,
    /// Where a command may be called: a Call action's whole value
    /// (FR-AUTO-131).
    command_at: Option<(usize, usize)>,
    /// The rule the expression is read in (DR-0071 decision 4): the change's
    /// functions are read by its scope. None for an expression of an
    /// automation stored before rules, read as it always was.
    rule: Option<&'a Rule>,
    /// Each item in scope, a lambda's parameter or the For each's item, with
    /// where its list's items come from (FR-AUTO-167).
    items: BTreeMap<String, Option<Origin>>,
    /// Each `old(<item>.<field>)` read, which runs as
    /// `__old_of(<item>).<field>`: where `old(` starts, where the item's
    /// name ends, and where its `)` is (UTF-16 offsets).
    item_olds: Vec<(usize, usize, usize)>,
    /// Each field/column projection on a list of records (`#Table.#Amount`),
    /// which runs as `.__column("v_col_...")` (`FR-AUTO-227`).
    projections: Vec<Projection>,
}

/// A field/column projection on a list of records: where the receiver ends,
/// where the field name ends (UTF-16 offsets), and the projected field key.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Projection {
    after: usize,
    to: usize,
    field: String,
}

/// A `sum` call the checker types as a duration or a number: where its
/// closing bracket is (a UTF-16 offset), whether it is written with no
/// argument in its brackets, and the zero of its type, as the run's
/// engine reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Zero {
    at: usize,
    bare: bool,
    kind: &'static str,
}

/// What a run's `sum` is given last, by [`to_run`], for the zero of its
/// type (FR-AUTO-102).
pub(super) const DURATION_ZERO: &str = "duration";
pub(super) const NUMBER_ZERO: &str = "number";

impl<'a> Checker<'a> {
    const fn new(env: &'a Env, plugins: Plugins<'a>, ask_engine: bool) -> Self {
        Self {
            env,
            plugins,
            ask_engine,
            diagnostics: Vec::new(),
            zeros: Vec::new(),
            truths: Vec::new(),
            calls: Vec::new(),
            command_at: None,
            rule: None,
            items: BTreeMap::new(),
            item_olds: Vec::new(),
            projections: Vec::new(),
        }
    }

    /// A checker of the same rule and items, for a part of the expression.
    fn inner<'b>(&self, env: &'b Env, ask_engine: bool) -> Checker<'b>
    where
        'a: 'b,
    {
        let mut inner = Checker::new(env, self.plugins, ask_engine);
        inner.rule = self.rule;
        inner.items.clone_from(&self.items);
        inner
    }

    /// Whether `name` written before `.function(…)` is a plugin's alias
    /// (DR-0073): no value of the automation, no name every expression has,
    /// no chip, and none of the language's own.
    fn is_plugin_name(&self, name: &str) -> bool {
        !name.starts_with("__")
            && name != TIME
            && name != engine::OLD
            && builtin(name).is_none()
            && !self.env.contains_key(name)
            && !is_chip(name)
    }

    /// `alias.function(args)`: a call of a plugin's function, checked and
    /// typed by the catalog (FR-AUTO-130); a command only where
    /// [`Self::command_at`] is (FR-AUTO-131).
    fn plugin_call(
        &mut self,
        expr: &Expr,
        alias: &Ident,
        function: &Ident,
        rest: &[Expr],
    ) -> Typed {
        let args: Vec<Typed> = rest
            .iter()
            .map(|arg| {
                if matches!(arg.kind, Kind::Lambda { .. }) {
                    self.report(arg.from, arg.to, Severity::Error, AS_VALUE.to_owned());
                    Typed::function()
                } else {
                    self.expr(arg)
                }
            })
            .collect();
        let named = format!("{}.{}", alias.text, function.text);
        let catalog = self.plugins.catalog;
        let lenient = self.plugins.lenient;
        let (kind, returns) = match catalog.plugin(&alias.text) {
            None => {
                if !lenient {
                    self.report(
                        alias.from,
                        alias.to,
                        Severity::Error,
                        format!(
                            "‘{0}’ is not a value of this automation, and no plugin is installed as ‘{0}’",
                            alias.text
                        ),
                    );
                }
                (None, Type::Any)
            }
            Some(plugin) => match plugin
                .functions
                .iter()
                .find(|found| found.name == function.text)
            {
                None => {
                    if !lenient {
                        self.report(
                            function.from,
                            function.to,
                            Severity::Error,
                            no_function(plugin, &function.text),
                        );
                    }
                    (None, Type::Any)
                }
                Some(found) => {
                    if found.kind == PluginFunctionKind::Command
                        && self.command_at != Some((expr.from, expr.to))
                    {
                        self.report(
                            expr.from,
                            expr.to,
                            Severity::Error,
                            format!("‘{named}’ acts: use it as a Call action"),
                        );
                    }
                    let fitting = args.len() == found.params.len()
                        && args
                            .iter()
                            .zip(&found.params)
                            .all(|(arg, param)| fits_plugin(arg, &param.ty));
                    if !fitting {
                        let takes = if found.params.is_empty() {
                            "nothing".to_owned()
                        } else {
                            found
                                .params
                                .iter()
                                .map(|param| param.ty.name())
                                .collect::<Vec<_>>()
                                .join(", ")
                        };
                        let got = if args.is_empty() {
                            "nothing".to_owned()
                        } else {
                            args.iter()
                                .map(|arg| match arg.of {
                                    Of::Value => arg.ty.name(),
                                    Of::Package => "the time package".to_owned(),
                                    Of::Function => "a function".to_owned(),
                                })
                                .collect::<Vec<_>>()
                                .join(", ")
                        };
                        self.report(
                            expr.from,
                            expr.to,
                            Severity::Error,
                            format!("‘{named}’ takes {takes}; got {got}"),
                        );
                    }
                    (Some(found.kind), found.returns.clone())
                }
            },
        };
        self.calls.push(PluginUse {
            alias: alias.text.clone(),
            function: function.text.clone(),
            kind,
            from: alias.from,
            name_to: function.to,
            to: expr.to,
        });
        Typed::plain(returns)
    }

    /// FR-AUTO-131: a Call action's value, `tree`, is one call of a
    /// command.
    fn call_action(&mut self, tree: &Expr) {
        let top = self
            .calls
            .iter()
            .find(|call| call.from == tree.from && call.to == tree.to)
            .map(|call| (call.kind, format!("{}.{}", call.alias, call.function)));
        match top {
            None => self.report(tree.from, tree.to, Severity::Error, ONE_COMMAND.to_owned()),
            Some((Some(PluginFunctionKind::Query), named)) => self.report(
                tree.from,
                tree.to,
                Severity::Error,
                format!(
                    "‘{named}’ only reads: a Call action makes a command; read it in a value instead"
                ),
            ),
            Some(_) => {}
        }
    }

    /// Notes a call of `function`, typed `ty`, that gives the zero of a
    /// duration or a number for an empty list (FR-AUTO-102).
    fn zero(&mut self, function: &Function, ty: &Type, call: &Expr, method: bool, args: usize) {
        let kind = match (function.returns, ty) {
            (Returns::Sum, Type::Duration) => DURATION_ZERO,
            (Returns::Sum, Type::Float) => NUMBER_ZERO,
            _ => return,
        };
        let written = if method { args.saturating_sub(1) } else { args };
        if let Some(at) = call.to.checked_sub(1) {
            self.zeros.push(Zero {
                at,
                bare: written == 0,
                kind,
            });
        }
    }

    /// Notes `expr`, giving `ty` where a boolean is needed, to be read
    /// through `truthy` unless it is a boolean however it runs
    /// (FR-AUTO-189, FR-AUTO-190): typed a boolean and made one
    /// ([`boolean_made`]), and no plugin's call, whose answer may be
    /// nothing.
    fn truth(&mut self, expr: &Expr, ty: &Type) {
        // A plugin's call is looked for only where it could be left.
        if *ty != Type::Boolean
            || !boolean_made(expr)
            || self
                .calls
                .iter()
                .any(|call| call.from == expr.from && call.to == expr.to)
        {
            self.truths.push((expr.from, expr.to));
        }
    }

    fn report(&mut self, from: usize, to: usize, severity: Severity, message: String) {
        self.diagnostics
            .push(diagnostic(from, to, severity, message));
    }

    /// What `expr` gives, nothing reported.
    fn quietly(&self, expr: &Expr) -> Typed {
        self.inner(self.env, false).expr(expr)
    }

    /// Reports what of `expr`, giving `typed`, does not fit `expected`: in
    /// an object literal for an object type, each field it has that the
    /// type lacks (on its name) or that does not fit (on its value).
    fn expect(&mut self, expr: &Expr, typed: &Typed, expected: &Type, span: (usize, usize)) {
        if let (Kind::Map(entries), Type::Record { fields }) = (&expr.kind, expected) {
            for (key, value) in entries {
                let Some(want) = fields.get(&key.text) else {
                    self.report(
                        key.from,
                        key.to,
                        Severity::Error,
                        no_field(&key.text, fields),
                    );
                    continue;
                };
                let given = self.quietly(value);
                if matches!(value.kind, Kind::Map(_)) {
                    self.expect(value, &given, want, (value.from, value.to));
                } else if !fits(&given, want) {
                    self.report(
                        value.from,
                        value.to,
                        Severity::Error,
                        format!(
                            "‘{}’ is {}; this gives {}",
                            key.text,
                            want.name(),
                            given.ty.name()
                        ),
                    );
                }
            }
            return;
        }
        if fits(typed, expected) {
            return;
        }
        let mut message = format!(
            "This gives {}; {} is needed",
            typed.ty.name(),
            expected.name()
        );
        if typed.ty == Type::Duration && matches!(expected, Type::Integer | Type::Float) {
            message.push_str(": write its .hours(), .minutes(), or .seconds()");
        }
        if let (Type::Record { fields: have }, Type::Record { fields: want }) =
            (&typed.ty, expected)
            && let Some(extra) = have.keys().find(|name| !want.contains_key(*name))
        {
            message = no_field(extra, want);
        }
        self.report(span.0, span.1, Severity::Error, message);
    }

    fn expr(&mut self, expr: &Expr) -> Typed {
        let ty = match &expr.kind {
            Kind::Int(_) => Type::Integer,
            Kind::Float(_) => Type::Float,
            Kind::Bool(_) => Type::Boolean,
            Kind::Unit => Type::Nothing,
            Kind::Str(text) => {
                return Typed {
                    ty: Type::String,
                    literal: true,
                    time: parse_time(text).is_some(),
                    of: Of::Value,
                };
            }
            // FR-AUTO-073: a lambda only as what a list function is given.
            Kind::Lambda { .. } => {
                self.report(expr.from, expr.to, Severity::Error, AS_VALUE.to_owned());
                return Typed::plain(Type::Any);
            }
            Kind::Name(name) => return self.name(name),
            Kind::Template(items) => {
                for item in items {
                    self.interpolation(item);
                }
                Type::String
            }
            Kind::List(items) => {
                let types: Vec<Type> = items.iter().map(|item| self.expr(item).ty).collect();
                Type::List {
                    item: common(&types).map(Box::new),
                }
            }
            Kind::Map(entries) => {
                let mut fields = BTreeMap::new();
                for (key, value) in entries {
                    let ty = self.expr(value).ty;
                    if is_chip(&key.text) {
                        self.report(
                            key.from,
                            key.to,
                            Severity::Error,
                            format!("{AS_NAME}: write a name for the key"),
                        );
                    } else if fields.insert(key.text.clone(), ty).is_some() {
                        self.report(
                            key.from,
                            key.to,
                            Severity::Error,
                            format!("‘{}’ is written twice", key.text),
                        );
                    }
                }
                Type::Record { fields }
            }
            // `alias.function` with no brackets: a plugin's function is
            // called (DR-0073).
            Kind::Field { receiver, field }
                if matches!(
                    &receiver.kind,
                    Kind::Name(alias) if self.is_plugin_name(&alias.text)
                        && self.plugins.catalog.is_alias(&alias.text)
                ) =>
            {
                let Kind::Name(alias) = &receiver.kind else {
                    return Typed::plain(Type::Any);
                };
                let catalog = self.plugins.catalog;
                let message = match catalog.plugin(&alias.text) {
                    Some(plugin) if catalog.function(&alias.text, &field.text).is_none() => {
                        no_function(plugin, &field.text)
                    }
                    _ => format!(
                        "‘{0}.{1}’ is a plugin's function: call it, as {0}.{1}(…)",
                        alias.text, field.text
                    ),
                };
                self.report(expr.from, expr.to, Severity::Error, message);
                Type::Any
            }
            Kind::Field { receiver, field } => {
                let chip = chip_of(receiver);
                let receiver_to = receiver.to;
                let receiver = self.expr(receiver);
                if receiver.of == Of::Package {
                    self.call(
                        &format!("{TIME}.{}", field.text),
                        Form::Member,
                        &[],
                        (field.from, field.to),
                        (expr.from, expr.to),
                    )
                } else {
                    // FR-AUTO-162: after a list's chip, the change's parts
                    // are functions; after a dictionary's, a key.
                    if self.rule.is_some()
                        && matches!(receiver.ty, Type::List { .. })
                        && CHANGES.contains(&field.text.as_str())
                    {
                        self.report(
                            expr.from,
                            expr.to,
                            Severity::Error,
                            member_change(&field.text, chip.as_deref()),
                        );
                        return Typed::plain(Type::Any);
                    }
                    self.field(&receiver.ty, receiver_to, field)
                }
            }
            // DR-0073: `alias.function(args)`, a plugin's function.
            Kind::Call {
                function,
                args: arg_exprs,
                method: true,
            } if matches!(
                arg_exprs.first(),
                Some(Expr { kind: Kind::Name(alias), .. }) if self.is_plugin_name(&alias.text)
            ) =>
            {
                let Some((
                    Expr {
                        kind: Kind::Name(alias),
                        ..
                    },
                    rest,
                )) = arg_exprs.split_first()
                else {
                    return Typed::plain(Type::Any);
                };
                return self.plugin_call(expr, alias, function, rest);
            }
            Kind::Call {
                function,
                args: arg_exprs,
                method,
            } => {
                // A lambda is typed once the call is known (DR-0065).
                let args: Vec<Typed> = arg_exprs
                    .iter()
                    .map(|arg| {
                        if matches!(arg.kind, Kind::Lambda { .. }) {
                            Typed::function()
                        } else {
                            self.expr(arg)
                        }
                    })
                    .collect();
                match args.split_first() {
                    Some((receiver, rest)) if *method && receiver.of == Of::Package => self.call(
                        &format!("{TIME}.{}", function.text),
                        Form::Member,
                        rest,
                        (function.from, function.to),
                        (expr.from, expr.to),
                    ),
                    _ => {
                        let (ty, chosen) = self.call_with(
                            &function.text,
                            Form::Call,
                            &args,
                            (function.from, function.to),
                            (expr.from, expr.to),
                        );
                        if let Some(chosen) = chosen {
                            if chosen.id == USER {
                                self.user_id(arg_exprs);
                            }
                            if chosen.id == OLD_AT && self.rule.is_none() {
                                return Typed::plain(self.old_value(
                                    function,
                                    arg_exprs,
                                    &args,
                                    *method,
                                    (expr.from, expr.to),
                                ));
                            }
                            if CHANGES.contains(&chosen.id) {
                                return Typed::plain(self.change(
                                    function,
                                    arg_exprs,
                                    &args,
                                    *method,
                                    (expr.from, expr.to),
                                ));
                            }
                            let ty = self.lambdas(chosen, &function.text, arg_exprs, &args, ty);
                            self.zero(chosen, &ty, expr, *method, args.len());
                            ty
                        } else {
                            // Lambdas of a call that fits nothing are still
                            // read, for what is wrong in them; one given to
                            // a function that is no list function is
                            // refused (FR-AUTO-073).
                            let list_function = LIST_FUNCTIONS.contains(&function.text.as_str());
                            for arg in arg_exprs {
                                if !list_function && matches!(arg.kind, Kind::Lambda { .. }) {
                                    self.report(
                                        arg.from,
                                        arg.to,
                                        Severity::Error,
                                        AS_VALUE.to_owned(),
                                    );
                                }
                                if let Kind::Lambda { body, params } = &arg.kind {
                                    let params: Vec<(Ident, Type)> = params
                                        .iter()
                                        .map(|param| (param.clone(), Type::Any))
                                        .collect();
                                    self.lambda_body(&params, &[], body, None);
                                }
                            }
                            ty
                        }
                    }
                }
            }
            Kind::Binary { op, left, right } => {
                let args = [self.expr(left), self.expr(right)];
                // FR-AUTO-189: the operands of `&&` and `||` are any values.
                if matches!(*op, "&&" | "||") {
                    self.truth(left, &args[0].ty);
                    self.truth(right, &args[1].ty);
                }
                self.call(
                    op,
                    Form::Infix,
                    &args,
                    (expr.from, expr.to),
                    (expr.from, expr.to),
                )
            }
            Kind::Unary { op, operand } => {
                let args = [self.expr(operand)];
                if *op == "!" {
                    self.truth(operand, &args[0].ty);
                }
                self.call(
                    op,
                    Form::Prefix,
                    &args,
                    (expr.from, expr.to),
                    (expr.from, expr.to),
                )
            }
            Kind::If {
                condition,
                then,
                otherwise,
            } => return self.if_else(expr, condition, then, otherwise.as_deref()),
        };
        Typed::plain(ty)
    }

    /// `if condition { then } else { otherwise }`: the condition is any
    /// value, read as true or false (FR-AUTO-189), and the branches give one
    /// type, which the expression gives.
    fn if_else(
        &mut self,
        expr: &Expr,
        condition: &Expr,
        then: &Expr,
        otherwise: Option<&Expr>,
    ) -> Typed {
        let tested = self.expr(condition);
        self.truth(condition, &tested.ty);
        let then = self.expr(then);
        // Without `else`, nothing when the condition does not hold: the
        // branch's type, as for any value that may not be there.
        let Some(otherwise) = otherwise.map(|otherwise| self.expr(otherwise)) else {
            return then;
        };
        branches(&then, &otherwise).unwrap_or_else(|| {
            self.report(
                expr.from,
                expr.to,
                Severity::Error,
                format!(
                    "The branches of ‘if’ give different types: {} and {}",
                    then.ty.name(),
                    otherwise.ty.name()
                ),
            );
            Typed::plain(Type::Any)
        })
    }

    /// FR-AUTO-119 (DR-0070): a template writes what each `${…}` gives as
    /// `text()` writes it: one value (a number, a boolean, a time, a
    /// duration, text, nothing as no text); a user or a page as its id,
    /// with a warning; anything that holds more is refused there.
    fn interpolation(&mut self, item: &Expr) {
        let typed = self.expr(item);
        let (severity, message) = match &typed.ty {
            Type::User => (
                Severity::Warning,
                "This writes the user's id, not their name".to_owned(),
            ),
            Type::Reference => (
                Severity::Warning,
                "This writes the page's id, not its title".to_owned(),
            ),
            Type::List { .. } | Type::Dict | Type::Record { .. } | Type::Coordinates => (
                Severity::Error,
                format!(
                    "A template writes one value in each ${{…}}: text, a number, a boolean, \
                     a time, or a duration; this gives {}",
                    typed.ty.name()
                ),
            ),
            _ => return,
        };
        self.report(item.from, item.to, severity, message);
    }

    /// FR-AUTO-113 (DR-0070): `old(<chip>)` is the value a chip names as
    /// it was before the change that runs the automation, of the chip's
    /// type, written right inside its brackets as the scanner reads it;
    /// anything else in its brackets is refused there, and a call after a
    /// `.` at the call.
    fn old_value(
        &mut self,
        function: &Ident,
        args: &[Expr],
        typed: &[Typed],
        method: bool,
        call: (usize, usize),
    ) -> Type {
        const PICK: &str = "old( takes a value picked with #";
        if method {
            self.report(
                call.0,
                call.1,
                Severity::Error,
                format!("{PICK}, written by itself, not after a ‘.’"),
            );
            return Type::Any;
        }
        match (args.first(), typed.first()) {
            (
                Some(Expr {
                    kind: Kind::Name(name),
                    ..
                }),
                Some(typed),
            ) if value_chip(&name.text).is_some()
                && function.to + 1 == name.from
                && name.to + 1 == call.1 =>
            {
                typed.ty.clone()
            }
            (Some(arg), _) => {
                self.report(arg.from, arg.to, Severity::Error, PICK.to_owned());
                Type::Any
            }
            (None, _) => Type::Any,
        }
    }

    /// DR-0071 decision 4 (FR-AUTO-162–FR-AUTO-168): a change's function,
    /// `old`, `added`, `removed`, or `edited`, read in a rule. Of a chip
    /// written right inside its brackets, it is that value's part of the
    /// change, of the value's type, only in a rule scoped to the value and
    /// only of a value that has that part; `old(<item>.<field>)` is the
    /// field as it was, only of an item of the scope's value or of its
    /// `edited(…)`. Anything else in its brackets is refused there, and a
    /// call after a `.` at the call. Outside a rule, an expression stored
    /// before rules has only `old`, as [`Self::old_value`] reads it.
    fn change(
        &mut self,
        function: &Ident,
        args: &[Expr],
        typed: &[Typed],
        method: bool,
        call: (usize, usize),
    ) -> Type {
        let name = function.text.as_str();
        let Some(rule) = self.rule else {
            if self.ask_engine {
                self.report(
                    function.from,
                    function.to,
                    Severity::Error,
                    format!("‘{name}’ is not a function of this language"),
                );
            }
            return Type::Any;
        };
        if method {
            let chip = args.first().and_then(chip_of);
            self.report(
                call.0,
                call.1,
                Severity::Error,
                member_change(name, chip.as_deref()),
            );
            return Type::Any;
        }
        let pick = if name == OLD_AT {
            "old( takes a value picked with #, or a field of an item".to_owned()
        } else {
            format!("{name}( takes a value picked with #")
        };
        let (Some(arg), Some(ty)) = (args.first(), typed.first()) else {
            return Type::Any;
        };
        let exact = function.to + 1 == arg.from && arg.to + 1 == call.1;
        match &arg.kind {
            Kind::Name(chip) if exact && value_chip(&chip.text).is_some() => {
                if !self.env.contains_key(&chip.text) {
                    // A missing value, told at its chip.
                } else if rule.scope.as_deref() != Some(chip.text.as_str()) {
                    self.report(
                        call.0,
                        call.1,
                        Severity::Error,
                        rule.out_of_scope(name, &chip.text),
                    );
                } else if !Parts::of(&ty.ty).has(name) {
                    self.report(call.0, call.1, Severity::Error, lacks(name));
                }
                ty.ty.clone()
            }
            Kind::Field { receiver, .. } if exact && name == OLD_AT => match &receiver.kind {
                Kind::Name(item) if self.items.contains_key(&item.text) => {
                    let from = self.items.get(&item.text).cloned().flatten();
                    if let Some(message) = rule.old_item(from.as_ref()) {
                        self.report(call.0, call.1, Severity::Error, message);
                    } else {
                        self.item_olds
                            .push((call.0, item.to, call.1.saturating_sub(1)));
                    }
                    ty.ty.clone()
                }
                _ => {
                    self.report(arg.from, arg.to, Severity::Error, pick);
                    Type::Any
                }
            },
            _ => {
                self.report(arg.from, arg.to, Severity::Error, pick);
                Type::Any
            }
        }
    }

    /// FR-AUTO-107: a user is written by their id, as text in the form of
    /// one, which the field shows as a mention; anything else is refused
    /// at the argument.
    fn user_id(&mut self, args: &[Expr]) {
        let Some(id) = args.first() else {
            return;
        };
        let message = match &id.kind {
            Kind::Str(text) if is_user_id(text) => return,
            Kind::Str(text) => format!("‘{text}’ is no user's id: type @ and pick a user"),
            _ => "A user is written by their id, as text: type @ and pick a user".to_owned(),
        };
        self.report(id.from, id.to, Severity::Error, message);
    }

    fn name(&mut self, name: &Ident) -> Typed {
        if name.text == TIME {
            return Typed::package();
        }
        // The engine's own names come last in its scope, so they win.
        if let Some(ty) = builtin(&name.text).or_else(|| self.env.get(&name.text).cloned()) {
            // DR-0073: a plugin's alias is no value's name.
            if !self.plugins.lenient
                && self.env.contains_key(&name.text)
                && self.plugins.catalog.is_alias(&name.text)
            {
                self.report(
                    name.from,
                    name.to,
                    Severity::Error,
                    format!(
                        "‘{}’ is the name of a plugin: call this value something else",
                        name.text
                    ),
                );
            }
            return Typed::plain(ty);
        }
        // FR-AUTO-112 (DR-0070): a chip names a value by its ids; one the
        // documents no longer hold is a missing value.
        let message = if value_chip(&name.text).is_some() {
            MISSING.to_owned()
        } else if self.plugins.catalog.is_alias(&name.text) {
            format!(
                "‘{0}’ is a plugin: call one of its functions, as {0}.function(…)",
                name.text
            )
        } else {
            format!("‘{}’ is not a value of this automation", name.text)
        };
        self.report(name.from, name.to, Severity::Error, message);
        Typed::plain(Type::Any)
    }

    fn field(&mut self, receiver: &Type, receiver_to: usize, field: &Ident) -> Type {
        match receiver {
            Type::Record { fields } => {
                if let Some(ty) = fields.get(&field.text) {
                    return ty.clone();
                }
                let message = if column_chip(&field.text).is_some() {
                    MISSING.to_owned()
                } else {
                    no_field(&field.text, fields)
                };
                self.report(field.from, field.to, Severity::Error, message);
            }
            // FR-AUTO-227: reading a field or column on a list of records
            // projects it across every row/entry as `[]<field_type>`.
            Type::List { item: Some(item) } if matches!(item.as_ref(), Type::Record { .. }) => {
                let Type::Record { fields } = item.as_ref() else {
                    unreachable!()
                };
                if let Some(ty) = fields.get(&field.text) {
                    self.projections.push(Projection {
                        after: receiver_to,
                        to: field.to,
                        field: field.text.clone(),
                    });
                    return Type::List {
                        item: Some(Box::new(ty.clone())),
                    };
                }
                let message = if column_chip(&field.text).is_some() {
                    MISSING.to_owned()
                } else {
                    no_field(&field.text, fields)
                };
                self.report(field.from, field.to, Severity::Error, message);
            }
            // A dictionary's keys and a place's parts are not known here.
            Type::Any | Type::Dict | Type::Coordinates => {}
            other => {
                let message = if column_chip(&field.text).is_some() {
                    MISSING.to_owned()
                } else {
                    format!(
                        "{} has no field ‘{}’",
                        capitalized(&other.name()),
                        field.text
                    )
                };
                self.report(field.from, field.to, Severity::Error, message);
            }
        }
        Type::Any
    }

    /// Reports a function the catalog lacks: Rhai's own is not checked, a
    /// name the engine lacks too is no function, and the `time` package
    /// has only its members.
    fn unknown(&mut self, name: &str, form: Form, name_span: (usize, usize)) {
        let (severity, message) = if form == Form::Member {
            let member = name.strip_prefix("time.").unwrap_or(name);
            let names: Vec<&str> = members()
                .map(|function| function.name.strip_prefix("time.").unwrap_or(function.name))
                .fold(Vec::new(), |mut names, name| {
                    if !names.contains(&name) {
                        names.push(name);
                    }
                    names
                });
            (
                Severity::Error,
                format!(
                    "The time package has no ‘{member}’; it has {}",
                    names.join(", ")
                ),
            )
        } else if is_chip(name) {
            (
                Severity::Error,
                format!("{AS_NAME}: it is called as no function"),
            )
        } else if !self.ask_engine {
            return;
        } else if is_rhai_function(name) {
            (
                Severity::Warning,
                format!("‘{name}’ is Rhai's own: it is not type-checked"),
            )
        } else {
            (
                Severity::Error,
                format!("‘{name}’ is not a function of this language"),
            )
        };
        self.report(name_span.0, name_span.1, severity, message);
    }

    /// A call of the catalog's `name` written as `form`: the first entry
    /// whose parameters fit `args`.
    fn call(
        &mut self,
        name: &str,
        form: Form,
        args: &[Typed],
        name_span: (usize, usize),
        span: (usize, usize),
    ) -> Type {
        self.call_with(name, form, args, name_span, span).0
    }

    /// [`Self::call`], with the entry that fits, if one does.
    fn call_with(
        &mut self,
        name: &str,
        form: Form,
        args: &[Typed],
        name_span: (usize, usize),
        span: (usize, usize),
    ) -> (Type, Option<&'static Function>) {
        let candidates: Vec<&'static Function> = functions()
            .iter()
            .filter(|function| function.name == name && function.form == form)
            .collect();
        if candidates.is_empty() {
            self.unknown(name, form, name_span);
            return (Type::Any, None);
        }
        let anything = Typed::plain(Type::Any);
        let first = args.first().unwrap_or(&anything);
        // Rhai's own operators on two pieces of text run before any other:
        // two text literals are not read as times there.
        let texts = form == Form::Infix && args.iter().all(|arg| arg.literal);
        let fits_args = |function: &Function| {
            takes_count(function, args.len())
                && !(texts
                    && function
                        .params
                        .iter()
                        .all(|param| param.class == Class::Time))
                && args.iter().enumerate().all(|(index, arg)| {
                    let previous = index
                        .checked_sub(1)
                        .and_then(|index| args.get(index))
                        .unwrap_or(&anything);
                    param_at(function, index)
                        .is_some_and(|param| fits_param(param.class, arg, first, previous))
                })
        };
        let mut fitting = candidates
            .iter()
            .copied()
            .filter(|function| fits_args(function));
        if let Some(function) = fitting.next() {
            let ty = result(function, args);
            // FR-AUTO-047: a value not known fits every overload; when
            // those that fit give different types, the call's is not known
            // either (`abs` of a dictionary's value is a number or a
            // duration). The first still decides the rest. Nothing is
            // resolved by the catalog's order, which the engine's own
            // registrations for nothing follow (`-()` is 0).
            let unknown = args
                .iter()
                .any(|arg| arg.of == Of::Value && arg.ty == Type::Any);
            let ty = if unknown && fitting.any(|other| result(other, args) != ty) {
                Type::Any
            } else {
                ty
            };
            return (ty, Some(function));
        }
        let mut takes: Vec<String> = Vec::new();
        for function in &candidates {
            let signature = if function.params.is_empty() {
                "nothing".to_owned()
            } else {
                function
                    .params
                    .iter()
                    .map(|param| param.class.name())
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            if !takes.contains(&signature) {
                takes.push(signature);
            }
        }
        let got = if args.is_empty() {
            "nothing".to_owned()
        } else {
            args.iter()
                .map(|arg| arg.ty.name())
                .collect::<Vec<_>>()
                .join(", ")
        };
        self.report(
            span.0,
            span.1,
            Severity::Error,
            // "; or " between overloads, as a signature may hold "or".
            format!(
                "‘{name}’ takes {}; got {got}{}",
                takes.join("; or "),
                hint(name, args)
            ),
        );
        // What every candidate gives, when they agree whatever the
        // arguments.
        let given: Vec<Option<Type>> = candidates
            .iter()
            .map(|function| fixed(function.returns))
            .collect();
        let ty = match given.split_first() {
            Some((Some(ty), rest)) if rest.iter().all(|other| other.as_ref() == Some(ty)) => {
                ty.clone()
            }
            _ => Type::Any,
        };
        (ty, None)
    }

    /// Checks the lambdas of a call of `function` (DR-0065,
    /// `FR-AUTO-072`, `FR-AUTO-073`): each parameter typed from the list's
    /// items (and `reduce`'s initial value), its body as its parameter
    /// needs; gives what the call gives knowing what they give.
    fn lambdas(
        &mut self,
        function: &Function,
        name: &str,
        exprs: &[Expr],
        args: &[Typed],
        given: Type,
    ) -> Type {
        let item = match args.first().map(|first| &first.ty) {
            Some(Type::List { item: Some(item) }) => (**item).clone(),
            _ => Type::Any,
        };
        // What the list is read from: a lambda that reads it is refused, as
        // Rhai holds it while the call runs (`old.tags` holds `old`).
        let iterated = exprs.first().and_then(root);
        // FR-AUTO-167: where its items come from, for `old(item.field)`.
        let from = exprs.first().and_then(origin);
        let mut body_type = None;
        for ((param, expr), arg) in function.params.iter().zip(exprs).zip(args) {
            let Kind::Lambda { params, body } = &expr.kind else {
                continue;
            };
            let (types, wanted, origins) = match param.class {
                // FR-AUTO-189: a test's body is any value, read as true or
                // false (`truth`, after it is typed).
                Class::Test | Class::Each | Class::AmountEach | Class::OrderedEach => {
                    (vec![item.clone()], None, vec![from.clone()])
                }
                Class::Fold => {
                    let total = args
                        .get(2)
                        .map(|initial| initial.ty.clone())
                        .filter(|ty| !matches!(ty, Type::Any | Type::Nothing))
                        .unwrap_or_else(|| item.clone());
                    (
                        vec![total.clone(), item.clone()],
                        Some(total),
                        vec![None, from.clone()],
                    )
                }
                _ => continue,
            };
            let _ = arg;
            if params.len() != types.len() {
                self.report(
                    expr.from,
                    expr.to,
                    Severity::Error,
                    if types.len() == 1 {
                        format!("The function given to ‘{name}’ takes one item: |item| …")
                    } else {
                        format!("The function given to ‘{name}’ takes the total and an item: |total, item| …")
                    },
                );
                continue;
            }
            if let Some(list) = &iterated
                && let Some(read) = reads(body, list)
            {
                self.report(
                    read.0,
                    read.1,
                    Severity::Error,
                    format!(
                        "The function given to ‘{name}’ cannot read ‘{list}’, which it goes through"
                    ),
                );
            }
            let params: Vec<(Ident, Type)> = params.iter().cloned().zip(types).collect();
            let ty = self.lambda_body(&params, &origins, body, wanted.as_ref());
            if param.class == Class::Test {
                self.truth(body, &ty);
            }
            // FR-AUTO-101: an aggregate's lambda gives what it reads.
            if let Some(needed) = misfit(param.class, &ty) {
                self.report(
                    body.from,
                    body.to,
                    Severity::Error,
                    format!("This gives {}; {needed} is needed", ty.name()),
                );
            }
            body_type = Some(ty);
        }
        match function.returns {
            // A list that is not there filters to an empty one.
            Returns::List => match args.first().map(|first| &first.ty) {
                Some(Type::Nothing) => Type::List { item: None },
                Some(ty) => ty.clone(),
                None => Type::Any,
            },
            // FR-AUTO-101: by what the lambda gives.
            Returns::Sum | Returns::Mean | Returns::Extreme => {
                body_type.map_or(given, |ty| aggregated(function.returns, &ty))
            }
            Returns::Mapped => Type::List {
                item: body_type
                    .filter(|ty| !matches!(ty, Type::Any | Type::Nothing))
                    .map(Box::new),
            },
            Returns::Total => args
                .get(2)
                .map(|initial| initial.ty.clone())
                .filter(|ty| !matches!(ty, Type::Any | Type::Nothing))
                .or(body_type)
                .unwrap_or(Type::Any),
            _ => given,
        }
    }

    /// The type a lambda's body gives with `params` in scope, its problems
    /// reported; `wanted` is what it must give.
    fn lambda_body(
        &mut self,
        params: &[(Ident, Type)],
        origins: &[Option<Origin>],
        body: &Expr,
        wanted: Option<&Type>,
    ) -> Type {
        let mut env = self.env.clone();
        for (param, ty) in params {
            if is_chip(&param.text) {
                self.report(
                    param.from,
                    param.to,
                    Severity::Error,
                    format!("{AS_NAME}: call the item something else"),
                );
            } else if param.text == TIME
                || param.text == engine::OLD
                || builtin(&param.text).is_some()
                || self.env.contains_key(&param.text)
            {
                self.report(
                    param.from,
                    param.to,
                    Severity::Error,
                    format!(
                        "‘{}’ is a name this automation has; call the item something else",
                        param.text
                    ),
                );
            }
            env.insert(param.text.clone(), ty.clone());
        }
        let mut inner = self.inner(&env, self.ask_engine);
        for (index, (param, _)) in params.iter().enumerate() {
            inner
                .items
                .insert(param.text.clone(), origins.get(index).cloned().flatten());
        }
        let typed = inner.expr(body);
        self.diagnostics.append(&mut inner.diagnostics);
        self.zeros.append(&mut inner.zeros);
        self.truths.append(&mut inner.truths);
        self.calls.append(&mut inner.calls);
        self.item_olds.append(&mut inner.item_olds);
        self.projections.append(&mut inner.projections);
        if let Some(wanted) = wanted
            && !fits(&typed, wanted)
        {
            self.report(
                body.from,
                body.to,
                Severity::Error,
                format!(
                    "This gives {}; {} is needed",
                    typed.ty.name(),
                    wanted.name()
                ),
            );
        }
        typed.ty
    }
}

/// Whether `expr`, typed a boolean, gives one however it runs: a literal,
/// a comparison, `!`, `&&`, `||`, a call whose every form in the catalog
/// gives a boolean, or a value's name or field, which reads a boolean that
/// is not there as false (FR-AUTO-046). Anything else typed a boolean may
/// still give nothing (`if c { done }`, `choose(c, true, ())`).
fn boolean_made(expr: &Expr) -> bool {
    match &expr.kind {
        Kind::Bool(_) | Kind::Name(_) | Kind::Field { .. } => true,
        Kind::Binary { op, .. } => {
            matches!(*op, "==" | "!=" | "<" | "<=" | ">" | ">=" | "&&" | "||")
        }
        Kind::Unary { op, .. } => *op == "!",
        Kind::Call { function, .. } => {
            let mut forms = functions()
                .iter()
                .filter(|form| form.name == function.text && form.form == Form::Call)
                .peekable();
            forms.peek().is_some() && forms.all(|form| form.returns == Returns::Boolean)
        }
        _ => false,
    }
}

/// The functions a lambda is given to (DR-0065, FR-AUTO-101, FR-AUTO-103,
/// FR-AUTO-105).
pub(super) const LIST_FUNCTIONS: [&str; 14] = [
    "filter",
    "map",
    "reduce",
    "all",
    "any",
    "count",
    "find",
    "sum",
    "avg",
    "min",
    "max",
    "median",
    "percentile",
    "sort_by",
];

/// Why a lambda written anywhere else is refused (FR-AUTO-073).
const AS_VALUE: &str = "A function is written only as what filter, map, reduce, all, any, \
                        count, find, sum, avg, min, max, median, percentile, or sort_by is given";

/// The name a value is read from: `old` for `old.tags`, `tags` for
/// `tags.map(…)`; none for a literal.
fn root(expr: &Expr) -> Option<String> {
    match &expr.kind {
        Kind::Name(name) => Some(name.text.clone()),
        Kind::Field { receiver, .. } => root(receiver),
        Kind::Call { args, .. } => args.first().and_then(root),
        _ => None,
    }
}

/// Where `expr` reads the name `list`, if it does.
fn reads(expr: &Expr, list: &str) -> Option<(usize, usize)> {
    match &expr.kind {
        Kind::Name(name) if name.text == list => Some((name.from, name.to)),
        Kind::Name(_)
        | Kind::Int(_)
        | Kind::Float(_)
        | Kind::Str(_)
        | Kind::Bool(_)
        | Kind::Unit => None,
        Kind::List(items) | Kind::Call { args: items, .. } | Kind::Template(items) => {
            items.iter().find_map(|item| reads(item, list))
        }
        Kind::Map(entries) => entries.iter().find_map(|(_, value)| reads(value, list)),
        Kind::Field { receiver, .. } => reads(receiver, list),
        Kind::Binary { left, right, .. } => reads(left, list).or_else(|| reads(right, list)),
        Kind::Unary { operand, .. } => reads(operand, list),
        // A parameter of the same name hides it.
        Kind::Lambda { params, body } => {
            if params.iter().any(|param| param.text == list) {
                None
            } else {
                reads(body, list)
            }
        }
        Kind::If {
            condition,
            then,
            otherwise,
        } => reads(condition, list)
            .or_else(|| reads(then, list))
            .or_else(|| {
                otherwise
                    .as_ref()
                    .and_then(|otherwise| reads(otherwise, list))
            }),
    }
}

/// The one type two branches give: the same type, a number for a whole
/// number and a number, text for two values held as text, a time for a
/// time and text that reads as one, the other's for one that is not there;
/// `None` when they do not fit each other.
fn branches(a: &Typed, b: &Typed) -> Option<Typed> {
    Some(match (&a.ty, &b.ty) {
        (Type::Any, _) | (_, Type::Any) => Typed::plain(Type::Any),
        (Type::Nothing, _) => b.clone(),
        (_, Type::Nothing) => a.clone(),
        (x, y) if x == y => Typed {
            ty: x.clone(),
            literal: a.literal && b.literal,
            time: a.time && b.time,
            of: Of::Value,
        },
        (Type::Integer | Type::Float, Type::Integer | Type::Float) => Typed::plain(Type::Float),
        (Type::Time, Type::String) if b.time => Typed::plain(Type::Time),
        (Type::String, Type::Time) if a.time => Typed::plain(Type::Time),
        (x, y) if is_text(x) && is_text(y) => Typed::plain(Type::String),
        (Type::List { item: x }, Type::List { item: y }) if x.is_none() || y.is_none() => {
            Typed::plain(Type::List { item: None })
        }
        _ => return None,
    })
}

/// The type the items of a list share, if any: a mix of whole numbers and
/// numbers is numbers; a value not known shares nothing.
fn common(types: &[Type]) -> Option<Type> {
    let mut common: Option<Type> = None;
    for ty in types {
        if matches!(ty, Type::Any | Type::Nothing | Type::Duration) {
            return None;
        }
        common = Some(match common {
            None => ty.clone(),
            Some(shared) if &shared == ty => shared,
            Some(Type::Integer | Type::Float) if matches!(ty, Type::Integer | Type::Float) => {
                Type::Float
            }
            Some(_) => return None,
        });
    }
    common
}

fn capitalized(text: &str) -> String {
    let mut chars = text.chars();
    chars.next().map_or_else(String::new, |first| {
        first.to_uppercase().chain(chars).collect()
    })
}

fn diagnostic(
    from: usize,
    to: usize,
    severity: Severity,
    message: impl Into<String>,
) -> Diagnostic {
    Diagnostic {
        from,
        to,
        severity,
        message: message.into(),
    }
}

/// Rhai's refusal as an error at the position it names (`line L, position
/// P`, counted in characters from 1), over the name or the character
/// there; over the whole expression when it names none.
fn rhai_error(expression: &str, message: &str) -> Diagnostic {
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
fn rhai_place(text: &str) -> Option<(usize, usize, usize)> {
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
fn rhai_position(message: &str) -> Option<(&str, usize, usize)> {
    let open = message.rfind(" (line ")?;
    let rest = message.get(open + " (line ".len()..)?.strip_suffix(')')?;
    let (line, column) = rest.split_once(", position ")?;
    Some((
        message.get(..open)?,
        line.parse().ok()?,
        column.parse().ok()?,
    ))
}

#[cfg(test)]
mod tests {
    use rhai::Dynamic;
    use serde_json::{Value, json};

    use super::super::catalog::Function;
    use super::super::testing::run;
    use super::super::times::{from_script, to_script};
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
            ("score".to_owned(), Type::Float),
            ("status".to_owned(), Type::String),
            ("due".to_owned(), Type::Time),
            ("link".to_owned(), Type::Url),
            ("page".to_owned(), Type::Reference),
            ("user".to_owned(), Type::User),
            ("done".to_owned(), Type::Boolean),
            (
                "tags".to_owned(),
                Type::List {
                    item: Some(Box::new(Type::String)),
                },
            ),
            (
                "dates".to_owned(),
                Type::List {
                    item: Some(Box::new(Type::Time)),
                },
            ),
            ("task".to_owned(), checklist()),
            (
                "tasks".to_owned(),
                Type::List {
                    item: Some(Box::new(checklist())),
                },
            ),
            (STATUS_CHIP.to_owned(), Type::String),
        ])
    }

    /// The automation's values as a run binds them, through `to_script`.
    fn values() -> Vec<(&'static str, Dynamic)> {
        let env = env();
        [
            ("progress", json!(40)),
            ("score", json!(2.5)),
            ("status", json!("Doing")),
            ("due", json!("2026-12-01")),
            ("link", json!("https://example.com")),
            ("page", json!("p1")),
            ("user", json!("u1")),
            ("done", json!(false)),
            ("tags", json!(["a"])),
            ("dates", json!(["2026-12-01", "2026-12-24"])),
            ("task", json!({ "checked": false, "label": "x" })),
            (
                "tasks",
                json!([
                    { "checked": true, "label": "Ship" },
                    { "checked": false, "label": "Plan" },
                    { "checked": false, "label": "Test" },
                ]),
            ),
            (STATUS_CHIP, json!("Doing")),
        ]
        .into_iter()
        .map(|(name, value)| (name, to_script(&value, &env[name]).unwrap()))
        .collect()
    }

    /// What `expression` gives with the automation's values, as stored.
    fn stored(expression: &str) -> Value {
        let given =
            run(expression, &values()).unwrap_or_else(|error| panic!("{expression}: {error}"));
        from_script(&given).unwrap_or_else(|error| panic!("{expression}: {error}"))
    }

    fn checked(expression: &str) -> Checked {
        check(expression, &env(), None)
    }

    /// The type of an expression the checker finds nothing wrong with.
    fn clean(expression: &str) -> Type {
        let found = checked(expression);
        assert_eq!(found.diagnostics, [], "{expression}");
        assert!(found.understood, "{expression}");
        found.ty
    }

    /// The one diagnostic of an expression.
    fn only(expression: &str, expected: Option<&Type>) -> Diagnostic {
        let found = check(expression, &env(), expected);
        assert_eq!(found.diagnostics.len(), 1, "{expression}: {found:?}");
        found.diagnostics[0].clone()
    }

    fn error(from: usize, to: usize, message: &str) -> Diagnostic {
        diagnostic(from, to, Severity::Error, message)
    }

    fn span(expression: &str, part: &str) -> (usize, usize) {
        let start = expression.find(part).unwrap();
        let from = expression[..start].encode_utf16().count();
        (from, from + part.encode_utf16().count())
    }

    #[test]
    fn literals_have_their_types() {
        assert_eq!(clean("1"), Type::Integer);
        assert_eq!(clean("-1.5"), Type::Float);
        assert_eq!(clean("\"a\""), Type::String);
        assert_eq!(clean("true"), Type::Boolean);
        assert_eq!(clean("()"), Type::Nothing);
        assert_eq!(
            clean("[1, 2]"),
            Type::List {
                item: Some(Box::new(Type::Integer)),
            }
        );
        assert_eq!(
            clean("[1, 2.5]"),
            Type::List {
                item: Some(Box::new(Type::Float)),
            }
        );
        assert_eq!(
            clean("[today, due]"),
            Type::List {
                item: Some(Box::new(Type::Time)),
            }
        );
        assert_eq!(clean("[1, \"a\"]"), Type::List { item: None });
        assert_eq!(clean("[]"), Type::List { item: None });
    }

    #[test]
    fn names_and_fields_have_their_types() {
        assert_eq!(clean("progress"), Type::Integer);
        assert_eq!(clean("today"), Type::Time);
        assert_eq!(clean("now"), Type::Time);
        assert_eq!(clean("trigger.kind"), Type::String);
        assert_eq!(clean("task.checked"), Type::Boolean);
        assert_eq!(clean("task.label.upper()"), Type::String);
        assert_eq!(clean("tags.first()"), Type::String);
        assert_eq!(clean("dates.first()"), Type::Time);
        assert_eq!(clean("progress + 1"), Type::Integer);
        assert_eq!(clean("progress + score"), Type::Float);
        // Rhai divides whole numbers as whole numbers.
        assert_eq!(clean("progress / 2"), Type::Integer);
        assert_eq!(clean("score / 2"), Type::Float);
        assert_eq!(clean("-progress"), Type::Integer);
        assert_eq!(clean("status + \"!\""), Type::String);
    }

    #[test]
    fn conditions_nest() {
        for expression in [
            "!task.checked && (progress >= 100 || status == \"Done\") && due < today",
            "due > \"2026-01-01\"",
            "due == \"2026-01-01\"",
            "due < \"2026-12-31\"",
            "link == \"https://example.com\"",
            "status == ()",
            "score > progress",
            "tags.has(\"a\") || is_empty(tags)",
            "dates.has(\"2026-12-24\")",
        ] {
            assert_eq!(clean(expression), Type::Boolean, "{expression}");
        }
    }

    #[test]
    fn a_method_call_is_a_call_with_the_receiver_first() {
        assert_eq!(clean("status.contains(\"x\")"), Type::Boolean);
        assert_eq!(clean("contains(status, \"x\")"), Type::Boolean);
        assert_eq!(clean("today.add(time.hour)"), Type::Time);
        assert_eq!(clean("add(today, time.hour)"), Type::Time);
        assert_eq!(
            only("progress.contains(\"x\")", None).message,
            only("contains(progress, \"x\")", None).message
        );
    }

    #[test]
    fn a_name_that_is_not_there_is_an_error_on_the_name() {
        assert_eq!(
            only("nope > 1", None),
            error(0, 4, "‘nope’ is not a value of this automation")
        );
    }

    #[test]
    fn a_field_that_is_not_there_is_an_error_on_the_field() {
        assert_eq!(
            only("task.nope", None),
            error(
                5,
                9,
                "This object has no ‘nope’; its fields are checked, label"
            )
        );
        assert_eq!(
            only("status.size == 1", None),
            error(7, 11, "Text has no field ‘size’")
        );
    }

    #[test]
    fn a_call_nothing_fits_is_an_error_on_the_call() {
        assert_eq!(
            only("contains(progress, \"x\")", None),
            error(
                0,
                23,
                "‘contains’ takes text, text; or []anything, an item of the list; got a whole \
                 number, text"
            )
        );
        assert_eq!(
            only("1 + task.checked", None),
            error(
                0,
                16,
                "‘+’ takes a number, a number; or a time, a duration; or a duration, a time; \
                 or a duration, a duration; or text, text; or text, a value; or a value, \
                 text; or an object, an object; got a whole number, a boolean"
            )
        );
        assert_eq!(
            only("(status > 3)", None),
            error(
                0,
                12,
                "‘>’ takes a number, a number; or a time, a time; or a duration, a duration; \
                 or text, text; got text, a whole number"
            )
        );
        assert_eq!(
            only("count(tags, 1)", None).message,
            "‘count’ takes []anything; or []anything, a function |item| … giving true or \
             false; got []text, a whole number"
        );
        assert_eq!(
            only("count()", None).message,
            "‘count’ takes []anything; or []anything, a function |item| … giving true or \
             false; got nothing"
        );
        assert_eq!(
            only("tags.has(1)", None).message,
            "‘has’ takes []anything, an item of the list; got []text, a whole number"
        );
        assert_eq!(
            only("due == status", None).message,
            "‘==’ takes anything, the same type; got a time, text"
        );
        // The checker still knows what the call gives.
        let found = checked("contains(1, \"a\") && true");
        assert_eq!(found.ty, Type::Boolean);
        assert_eq!(found.diagnostics.len(), 1);
    }

    #[test]
    fn what_is_expected_must_fit() {
        assert_eq!(
            only("progress + 1", Some(&Type::Boolean)),
            error(0, 12, "This gives a whole number; a boolean is needed")
        );
        assert_eq!(
            only("\"x\"", Some(&Type::Integer)),
            error(0, 3, "This gives text; a whole number is needed")
        );
        assert_eq!(
            only("now.sub(due)", Some(&Type::Integer)),
            error(
                0,
                12,
                "This gives a duration; a whole number is needed: write its .hours(), \
                 .minutes(), or .seconds()"
            )
        );
        for (expression, expected) in [
            ("\"2026-12-03\"", Type::Time),
            ("\"2026-12-03T09:30:00Z\"", Type::Time),
            ("today.add(time.day)", Type::Time),
            ("1", Type::Float),
            ("()", Type::Integer),
            ("len(\"a\")", Type::Boolean),
            ("[\"a\"]", Type::List { item: None }),
            (
                "tags",
                Type::List {
                    item: Some(Box::new(Type::String)),
                },
            ),
            ("now.sub(due).hours()", Type::Float),
        ] {
            let found = check(expression, &env(), Some(&expected));
            assert!(
                found
                    .diagnostics
                    .iter()
                    .all(|diagnostic| diagnostic.severity == Severity::Warning),
                "{expression}: {found:?}"
            );
        }
    }

    #[test]
    fn a_function_the_catalog_lacks_is_rhais_own_or_none() {
        let found = checked("foo(progress) == 2");
        assert!(found.understood);
        assert_eq!(found.ty, Type::Boolean);
        assert_eq!(
            found.diagnostics,
            [error(0, 3, "‘foo’ is not a function of this language")]
        );
        let found = checked("status.len() > 3");
        assert_eq!(found.ty, Type::Boolean);
        assert_eq!(
            found.diagnostics,
            [diagnostic(
                7,
                10,
                Severity::Warning,
                "‘len’ is Rhai's own: it is not type-checked"
            )]
        );
        // A catalog function with the wrong number of arguments.
        assert_eq!(
            only("\"Ticket at \" + time.date()", None),
            error(
                15,
                26,
                "‘time.date’ takes a whole number, a whole number, a whole number; or a whole \
                 number, a whole number, a whole number, a whole number, a whole number; got \
                 nothing"
            )
        );
    }

    /// A chip of a text property, as the documents give it (DR-0070).
    const STATUS_CHIP: &str = "v_0190a000_0000_7000_8000_00000000d0c1_prop_\
                               0190a000_0000_7000_8000_00000000a001";

    /// A chip of the same document with its ids in `property`'s place.
    fn chip(at: &str) -> String {
        format!("v_0190a000_0000_7000_8000_00000000d0c1_{at}")
    }

    // FR-AUTO-112, FR-AUTO-113 (DR-0070): a chip has the type the documents
    // give its ids; one they no longer hold is a missing value; `old(…)`
    // takes a chip and gives its type; a column chip is a row's field.
    #[test]
    fn values_are_typed_from_the_document() {
        let column = "v_col_0190a000_0000_7000_8000_00000000c011";
        let entry = chip("blk_0190a000_0000_7000_8000_0000000b10c1");
        let rows = chip("blk_0190a000_0000_7000_8000_0000000b10c2");
        let mut env = env();
        env.insert(entry.clone(), checklist());
        env.insert(
            rows.clone(),
            Type::List {
                item: Some(Box::new(Type::Record {
                    fields: BTreeMap::from([(column.to_owned(), Type::Integer)]),
                })),
            },
        );
        let typed = |expression: &str| {
            let found = check(expression, &env, None);
            assert_eq!(found.diagnostics, [], "{expression}");
            found.ty
        };
        assert_eq!(typed(STATUS_CHIP), Type::String);
        assert_eq!(typed(&format!("old({STATUS_CHIP})")), Type::String);
        assert_eq!(
            typed(&format!("{entry}.checked && !old({entry}).checked")),
            Type::Boolean
        );
        assert_eq!(
            typed(&format!("{rows}.map(|r| r.{column})")),
            Type::List {
                item: Some(Box::new(Type::Integer))
            }
        );
        assert_eq!(typed(&format!("`by ${{{STATUS_CHIP}}}`")), Type::String);
        assert_eq!(
            typed(&format!(
                "old({STATUS_CHIP}) != {STATUS_CHIP} && status == \"a\""
            )),
            Type::Boolean
        );
        assert_eq!(
            check(STATUS_CHIP, &env, Some(&Type::Integer)).diagnostics[0].message,
            "This gives text; a whole number is needed"
        );
        // Missing: a chip the documents do not hold, and a column a row
        // does not have.
        let gone = chip("prop_0190a000_0000_7000_8000_00000000ffff");
        let found = check(&format!("{gone} == \"a\""), &env, None);
        assert_eq!(found.diagnostics, [error(0, gone.len(), MISSING)]);
        let other = "v_col_0190a000_0000_7000_8000_00000000ffff";
        let expression = format!("{rows}.map(|r| r.{other})");
        let (from, to) = span(&expression, other);
        assert_eq!(
            check(&expression, &env, None).diagnostics,
            [error(from, to, MISSING)]
        );
        // A name of the prefix that is no chip is no value.
        assert_eq!(
            check("v_status", &env, None).diagnostics[0].message,
            "‘v_status’ is not a value of this automation"
        );
        // `old(…)` takes a chip, by itself.
        let pick = "old( takes a value picked with #";
        for (expression, part) in [
            ("old(status)".to_owned(), "status"),
            (
                format!("old({STATUS_CHIP} + \"a\")"),
                &*format!("{STATUS_CHIP} + \"a\""),
            ),
            ("old(())".to_owned(), "()"),
        ] {
            let (from, to) = span(&expression, part);
            assert_eq!(
                check(&expression, &env, None).diagnostics,
                [error(from, to, pick)],
                "{expression}"
            );
        }
        let method = format!("{STATUS_CHIP}.old()");
        assert_eq!(
            check(&method, &env, None).diagnostics,
            [error(
                0,
                method.len(),
                "old( takes a value picked with #, written by itself, not after a ‘.’"
            )]
        );
        // A function's parameter is never named as a chip, told without
        // its ids.
        let shadow = format!("tags.map(|{STATUS_CHIP}| 1)");
        assert_eq!(
            check(&shadow, &env, None).diagnostics[0].message,
            "A value picked with # is no name: call the item something else"
        );
        // `old` given a chip with anything around it, as the scanner reads
        // no chip there; given nothing, or more; given a missing chip.
        for expression in [
            format!("old( {STATUS_CHIP} )"),
            format!("old ({STATUS_CHIP})"),
        ] {
            let (from, to) = span(&expression, STATUS_CHIP);
            assert_eq!(
                check(&expression, &env, None).diagnostics,
                [error(from, to, pick)],
                "{expression}"
            );
        }
        let commented = format!("old/* c */({STATUS_CHIP})");
        assert!(!check(&commented, &env, None).diagnostics.is_empty());
        for expression in ["old()".to_owned(), format!("old({STATUS_CHIP}, 1)")] {
            let found = check(&expression, &env, None);
            assert_eq!(found.diagnostics.len(), 1, "{expression}");
            assert_eq!(found.diagnostics[0].severity, Severity::Error);
        }
        let expression = format!("old({gone})");
        assert_eq!(
            check(&expression, &env, None).diagnostics,
            [error(4, 4 + gone.len(), MISSING)]
        );
        // A chip of another document, typed as the documents give it.
        let elsewhere = "v_0190a000_0000_7000_8000_0000000d0c22_blk_\
                         0190a000_0000_7000_8000_0000000b10c9_f_checked";
        let mut other = env.clone();
        other.insert(elsewhere.to_owned(), Type::Boolean);
        let found = check(&format!("{elsewhere} && !old({elsewhere})"), &other, None);
        assert_eq!((found.ty, found.diagnostics), (Type::Boolean, Vec::new()));
        // A chip where a name is: a key, a function, a field of no row; told
        // without its ids.
        for (expression, part, message) in [
            (
                format!("#{{ {STATUS_CHIP}: 1 }}"),
                STATUS_CHIP,
                "A value picked with # is no name: write a name for the key",
            ),
            (
                format!("{STATUS_CHIP}(1)"),
                STATUS_CHIP,
                "A value picked with # is no name: it is called as no function",
            ),
            (format!("status.{column}"), column, MISSING),
        ] {
            let found = check(&expression, &env, None);
            let (from, to) = span(&expression, part);
            assert!(
                found.diagnostics.contains(&error(from, to, message)),
                "{expression}: {found:?}"
            );
            for diagnostic in &found.diagnostics {
                assert!(
                    !diagnostic.message.contains("0190a000"),
                    "{expression}: {diagnostic:?}"
                );
            }
        }
        // Run as written, `old` gives nothing.
        assert_eq!(stored(&format!("old({STATUS_CHIP})")), Value::Null);
    }

    // FR-AUTO-119 (DR-0070): a template is text; each `${…}` is an
    // expression, checked where it is.
    #[test]
    fn templates_are_text_and_their_parts_are_checked() {
        for expression in [
            "`at ${progress}% (${score}) by ${status}: ${done}, ${due}, ${now}, ${link}`",
            "`${time.hour * 2} ${()} ${task.label} ${tasks.count()} ${progress ?? 0}`",
            "`${if done { \"yes\" } else { \"no\" }}`",
            "`a``b \\${nope} $ {nope}`",
            "`${ `${status}!` }`",
        ] {
            assert_eq!(clean(expression), Type::String, "{expression}");
        }
        // Text where text is needed, and not where a number is.
        let template = "`${progress}`";
        assert_eq!(check(template, &env(), Some(&Type::String)).diagnostics, []);
        assert_eq!(
            only(template, Some(&Type::Integer)),
            error(0, 13, "This gives text; a whole number is needed")
        );
        assert_eq!(
            clean("tasks.map(|t| `${t.label}: ${t.checked}`)"),
            Type::List {
                item: Some(Box::new(Type::String))
            }
        );
        // In a string literal, `${` is text.
        assert_eq!(clean("\"a ${nope}\""), Type::String);
        assert!(checked("\"a ${nope}\" == status").diagnostics.is_empty());
        // A user or a page is written as its id.
        for (expression, part, message) in [
            (
                "`by ${user}`",
                "user",
                "This writes the user's id, not their name",
            ),
            (
                "`see ${page}`",
                "page",
                "This writes the page's id, not its title",
            ),
        ] {
            let found = checked(expression);
            assert_eq!(found.ty, Type::String);
            let (from, to) = span(expression, part);
            assert_eq!(
                found.diagnostics,
                [diagnostic(from, to, Severity::Warning, message)],
                "{expression}"
            );
        }
        // What holds more is refused at its `${…}`.
        for (expression, part, ty) in [
            ("`😀 ${tags}`", "tags", "[]text"),
            ("`${task} and ${status}`", "task", "an object"),
            ("`${#{ a: 1 }}`", "#{ a: 1 }", "an object"),
            ("`${tasks}`", "tasks", "[]object"),
        ] {
            let (from, to) = span(expression, part);
            assert_eq!(
                only(expression, None),
                error(
                    from,
                    to,
                    &format!(
                        "A template writes one value in each ${{…}}: text, a number, a \
                         boolean, a time, or a duration; this gives {ty}"
                    )
                ),
                "{expression}"
            );
        }
        let mut more = env();
        more.insert("meta".to_owned(), Type::Dict);
        more.insert("spot".to_owned(), Type::Coordinates);
        for (expression, ty) in [("`${meta}`", "a dictionary"), ("`${spot}`", "a place")] {
            assert_eq!(
                check(expression, &more, None).diagnostics,
                [error(
                    3,
                    7,
                    &format!(
                        "A template writes one value in each ${{…}}: text, a number, a \
                         boolean, a time, or a duration; this gives {ty}"
                    )
                )],
                "{expression}"
            );
        }
        // A problem inside is where it is, past emoji and earlier parts.
        let expression = "`😀 ${status} é ${ nope + 1 }`";
        let (from, to) = span(expression, "nope");
        assert_eq!(
            only(expression, None),
            error(from, to, "‘nope’ is not a value of this automation")
        );
    }

    // FR-AUTO-119: `${x}` writes what `text(x)` gives, for every one value,
    // nothing as no text.
    #[test]
    fn an_interpolation_writes_what_text_writes() {
        for value in [
            "progress",
            "-12",
            "score",
            "1.0",
            "0.1 + 0.2",
            "1.0 / 3.0",
            "-0.0",
            "true",
            "done",
            "status",
            "\"\"",
            "due",
            "today",
            "now",
            "time.parse(\"2026-12-03T09:30:00.123Z\")",
            "time.hour * 36",
            "90 * time.second",
            "time.duration(\"1h30m\")",
            "-time.minute",
            "link",
            "page",
            "user",
            "()",
        ] {
            let interpolated = run(&format!("`${{{value}}}`"), &values())
                .unwrap_or_else(|error| panic!("{value}: {error}"));
            let text = run(&format!("text({value})"), &values())
                .unwrap_or_else(|error| panic!("{value}: {error}"));
            assert_eq!(
                interpolated.into_string().unwrap(),
                text.into_string().unwrap(),
                "{value}"
            );
        }
        assert_eq!(stored("`a${()}b`"), json!("ab"));
        assert_eq!(stored("`${progress}%`"), json!("40%"));
    }

    #[test]
    fn rhai_beyond_the_reader_is_accepted_untyped() {
        for expression in [
            "`at ${progress % 2}`",
            "\"a\" in status",
            "progress % 2 == 0",
        ] {
            let found = checked(expression);
            assert!(!found.understood, "{expression}");
            assert_eq!(found.ty, Type::Any);
            assert_eq!(
                found.diagnostics,
                [diagnostic(
                    0,
                    expression.encode_utf16().count(),
                    Severity::Warning,
                    NOT_CHECKED
                )],
                "{expression}"
            );
        }
    }

    #[test]
    fn what_rhai_refuses_is_an_error_where_rhai_says() {
        let found = checked("progress + ");
        assert!(!found.understood);
        assert_eq!(found.diagnostics.len(), 1);
        let error = &found.diagnostics[0];
        assert_eq!(error.severity, Severity::Error);
        assert!(!error.message.contains("(line"), "{error:?}");

        for expression in ["progress = 1", "print(1)", "#{ a: 1, a: 2 }"] {
            let found = checked(expression);
            assert!(!found.diagnostics.is_empty(), "{expression}");
            assert!(
                found
                    .diagnostics
                    .iter()
                    .all(|diagnostic| diagnostic.severity == Severity::Error)
            );
        }

        // Nesting the reader reads but the engine refuses.
        let deep = format!("{}1{}", "(".repeat(40), ")".repeat(40));
        let found = checked(&deep);
        assert!(found.understood);
        assert_eq!(found.ty, Type::Any);
        assert_eq!(found.diagnostics.len(), 1);
        assert_eq!(found.diagnostics[0].severity, Severity::Error);
    }

    #[test]
    fn a_blank_expression_is_an_error() {
        assert_eq!(
            check("  ", &env(), Some(&Type::Boolean)).diagnostics,
            [error(0, 0, "Write an expression")]
        );
    }

    #[test]
    fn positions_count_utf16_code_units() {
        // The emoji is two code units: `"😀" == ` is eight.
        assert_eq!(
            only("\"😀\" == nope", None),
            error(8, 12, "‘nope’ is not a value of this automation")
        );
        // Rhai's position (characters) maps to the same units.
        let found = checked("\"😀\" == $x");
        assert_eq!(found.diagnostics.len(), 1);
        assert_eq!(found.diagnostics[0].from, 8, "{found:?}");
    }

    #[test]
    fn rhai_positions_are_read() {
        assert_eq!(
            rhai_position("Variable not found: x (line 1, position 5)"),
            Some(("Variable not found: x", 1, 5))
        );
        assert_eq!(rhai_position("Something"), None);
        assert_eq!(
            rhai_error("a + xyz", "Variable not found: xyz (line 1, position 5)"),
            error(4, 7, "Variable not found: xyz")
        );
    }

    #[test]
    fn what_the_engine_runs_is_not_refused() {
        for (expression, ty, value) in [
            (
                "\"Done on \" + today",
                Type::String,
                json!("Done on 2026-12-03"),
            ),
            ("\"a\" + 1", Type::String, json!("a1")),
            ("\"a\" + 2.5", Type::String, json!("a2.5")),
            ("\"a\" + true", Type::String, json!("atrue")),
            ("2 + \" items\"", Type::String, json!("2 items")),
            ("false + \"!\"", Type::String, json!("false!")),
            ("progress + \" items\"", Type::String, json!("40 items")),
            ("\"in \" + time.hour", Type::String, json!("in 1h0m0s")),
            (
                "link + \"/a\"",
                Type::String,
                json!("https://example.com/a"),
            ),
            ("status > \"A\"", Type::Boolean, json!(true)),
            ("\"b\" <= \"a\"", Type::Boolean, json!(false)),
            ("due == \"\"", Type::Boolean, json!(false)),
            ("\"\" != due", Type::Boolean, json!(true)),
            ("7 / 2", Type::Integer, json!(3)),
            ("7.0 / 2", Type::Float, json!(3.5)),
            ("!done", Type::Boolean, json!(true)),
            ("!()", Type::Boolean, json!(true)),
            ("-()", Type::Integer, json!(0)),
        ] {
            assert_eq!(clean(expression), ty, "{expression}");
            assert_eq!(stored(expression), value, "{expression}");
        }
    }

    #[test]
    fn links_pages_and_users_are_text() {
        for expression in [
            "link.contains(\"example\")",
            "starts_with(link, \"https\")",
            "lower(page).ends_with(\"x\")",
            "length(user) > 3",
            "user == \"u1\"",
            "page + \"!\" == \"\"",
        ] {
            clean(expression);
        }
    }

    const ANA: &str = "0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b";
    const BEN: &str = "5c4d3e2f-1a0b-4e1f-8a6b-0b7e3f4a9c2d";
    const CAL: &str = "9c2d4e1f-0b7e-4a6b-8a6b-3f4a5c4d3e2f";

    /// `env` with an `owner` (Ana) and `assignees` (Ana and Ben), and
    /// their values as a run binds them.
    fn with_users() -> (Env, Vec<(&'static str, Dynamic)>) {
        let mut env = env();
        let users = Type::List {
            item: Some(Box::new(Type::User)),
        };
        env.insert("owner".to_owned(), Type::User);
        env.insert("assignees".to_owned(), users.clone());
        let mut values = values();
        values.push(("owner", to_script(&json!(ANA), &Type::User).unwrap()));
        values.push(("assignees", to_script(&json!([ANA, BEN]), &users).unwrap()));
        (env, values)
    }

    // FR-AUTO-107: `user("<id>")` gives a user, written only by an id in
    // lower case; anything else is refused at the argument, and a run given
    // it gives nothing. A value named `user` is still a name.
    #[test]
    fn users_are_written_by_their_id() {
        let written = format!("user(\"{ANA}\")");
        assert_eq!(clean(&written), Type::User);
        assert_eq!(stored(&written), json!(ANA));
        assert_eq!(check(&written, &env(), Some(&Type::User)).diagnostics, []);
        let users = Type::List {
            item: Some(Box::new(Type::User)),
        };
        assert_eq!(
            check(&format!("[{written}]"), &env(), Some(&users)).diagnostics,
            []
        );
        // The automation's `user` (u1) and the function side by side.
        let both = format!("user != user(\"{ANA}\")");
        assert_eq!(clean(&both), Type::Boolean);
        assert_eq!(stored(&both), json!(true));
        assert_eq!(clean("length(user)"), Type::Integer);

        let upper = ANA.to_uppercase();
        for (expression, part, message) in [
            (
                "user(\"abc\")".to_owned(),
                "\"abc\"",
                "‘abc’ is no user's id: type @ and pick a user".to_owned(),
            ),
            (
                format!("user(\"{upper}\")"),
                "\"",
                format!("‘{upper}’ is no user's id: type @ and pick a user"),
            ),
            (
                "owner == user(status)".to_owned(),
                "status",
                "A user is written by their id, as text: type @ and pick a user".to_owned(),
            ),
            (
                "user(())".to_owned(),
                "()",
                "A user is written by their id, as text: type @ and pick a user".to_owned(),
            ),
            (
                format!("user(\"{ANA}\" + \"\")"),
                "\"",
                "A user is written by their id, as text: type @ and pick a user".to_owned(),
            ),
        ] {
            let (env, _) = with_users();
            let found = check(&expression, &env, None);
            assert_eq!(found.diagnostics.len(), 1, "{expression}: {found:?}");
            let (from, _) = span(&expression, part);
            let to = expression.encode_utf16().count() - 1;
            assert_eq!(
                found.diagnostics[0],
                error(from, to, &message),
                "{expression}"
            );
        }
        assert_eq!(
            only("user(1)", None).message,
            "‘user’ takes text; got a whole number"
        );
        assert_eq!(
            only("user()", None).message,
            "‘user’ takes text; got nothing"
        );
        // A run never fails on an id: anything that is no user's gives
        // nothing.
        for expression in [
            "user(\"abc\")".to_owned(),
            format!("user(\"{upper}\")"),
            format!("user(\" {ANA}\")"),
            "user(())".to_owned(),
            "user(1)".to_owned(),
            "user(status)".to_owned(),
        ] {
            assert_eq!(stored(&expression), Value::Null, "{expression}");
        }
    }

    // FR-AUTO-108: users compare by their id, and `contains` on any list
    // is `has`; nothing contains nothing.
    #[test]
    fn users_compare_by_id_and_lists_contain_them() {
        let (env, values) = with_users();
        for (expression, expected) in [
            (format!("owner == user(\"{ANA}\")"), true),
            (format!("owner != user(\"{BEN}\")"), true),
            (format!("user(\"{ANA}\") == user(\"{ANA}\")"), true),
            (format!("owner == \"{ANA}\""), true),
            (format!("assignees.has(user(\"{BEN}\"))"), true),
            (format!("assignees.contains(user(\"{ANA}\"))"), true),
            (format!("contains(assignees, user(\"{BEN}\"))"), true),
            (format!("assignees.contains(user(\"{CAL}\"))"), false),
            (format!("!assignees.contains(user(\"{CAL}\"))"), true),
            (
                format!("assignees.contains(owner) && owner == user(\"{ANA}\")"),
                true,
            ),
            ("tags.contains(\"a\")".to_owned(), true),
            ("!tags.contains(\"x\")".to_owned(), true),
            ("dates.contains(today)".to_owned(), false),
            // A time compares as a time, and a whole number as a number.
            ("dates.contains(dates.last())".to_owned(), true),
            (
                "dates.contains(time.parse(\"2026-12-24\"))".to_owned(),
                true,
            ),
            ("[1, 2].contains(2)".to_owned(), true),
            ("[1.0, 2.5].contains(1)".to_owned(), true),
            ("[1, 2].contains(1.0)".to_owned(), true),
            ("tasks.map(|t| t.label).contains(\"Plan\")".to_owned(), true),
            (format!("().contains(user(\"{ANA}\"))"), false),
            ("().contains(\"a\")".to_owned(), false),
            ("status.contains(\"oi\")".to_owned(), true),
        ] {
            let found = check(&expression, &env, Some(&Type::Boolean));
            assert_eq!(found.diagnostics, [], "{expression}");
            assert_eq!(found.ty, Type::Boolean, "{expression}");
            let given =
                run(&expression, &values).unwrap_or_else(|error| panic!("{expression}: {error}"));
            assert_eq!(given.as_bool(), Ok(expected), "{expression}");
        }
        let found = check("assignees.contains(1)", &env, None);
        assert_eq!(
            found.diagnostics[0].message,
            "‘contains’ takes text, text; or []anything, an item of the list; got []user, a \
             whole number"
        );
        assert_eq!(
            check("owner.contains(1)", &env, None).diagnostics[0].severity,
            Severity::Error
        );
    }

    #[test]
    fn conditional_values() {
        for (expression, ty, value) in [
            ("status ?? \"none\"", Type::String, json!("Doing")),
            ("() ?? \"none\"", Type::String, json!("none")),
            ("() ?? 1 == 1", Type::Boolean, json!(true)),
            ("() ?? 1 + 2", Type::Integer, json!(3)),
            (
                "if progress > 3 { \"many\" } else { \"few\" }",
                Type::String,
                json!("many"),
            ),
            (
                "if progress > 50 { 1 } else if done { 2 } else { 3.5 }",
                Type::Float,
                json!(3.5),
            ),
            ("if done { 1 }", Type::Integer, Value::Null),
            ("if done { () } else { \"x\" }", Type::String, json!("x")),
            (
                "if done { due } else { \"2026-12-24\" }",
                Type::Time,
                json!("2026-12-24"),
            ),
            ("choose(done, 1, 2)", Type::Integer, json!(2)),
            ("choose(done, (), \"x\")", Type::String, json!("x")),
            ("choose((), 1, 2)", Type::Integer, json!(2)),
        ] {
            assert_eq!(clean(expression), ty, "{expression}");
            assert_eq!(stored(expression), value, "{expression}");
        }
        assert_eq!(
            only("if done { 1 } else { \"x\" }", None),
            error(
                0,
                26,
                "The branches of ‘if’ give different types: a whole number and text"
            )
        );
        assert_eq!(
            only("if done { \"a\" } else { \"b\" }", Some(&Type::Integer)),
            error(0, 28, "This gives text; a whole number is needed")
        );
        assert_eq!(
            only("status ?? 1", None).message,
            "‘??’ takes anything, the same type; got text, a whole number"
        );
    }

    // FR-AUTO-189, FR-AUTO-190 (DR-0071): where a boolean is needed, any
    // value is true unless it is its zero value. The checker takes each;
    // `to_run` reads each one not known to be a boolean through `truthy`
    // and leaves a boolean as written; the run gives what truthiness says.
    #[test]
    fn every_value_is_true_but_its_zero() {
        use super::super::functions::truthy;
        use super::super::times::Duration;
        let mut keyed = rhai::Map::new();
        keyed.insert("a".into(), Dynamic::UNIT);
        for (value, holds) in [
            (Dynamic::UNIT, false),
            (Dynamic::FALSE, false),
            (Dynamic::from_int(0), false),
            (Dynamic::from_float(0.0), false),
            (Dynamic::from(""), false),
            (Dynamic::from_array(Vec::new()), false),
            (Dynamic::from_map(rhai::Map::new()), false),
            (Dynamic::from(Duration::from_millis(0)), false),
            (Dynamic::TRUE, true),
            (Dynamic::from_int(-1), true),
            (Dynamic::from_float(0.5), true),
            (Dynamic::from(" "), true),
            (Dynamic::from_array(vec![Dynamic::from_int(0)]), true),
            (Dynamic::from_map(keyed), true),
            (Dynamic::from(Duration::from_millis(1)), true),
        ] {
            assert_eq!(truthy(&value), holds, "{value:?}");
        }
        let ran = |expression: &str| {
            let given = run(&to_run(expression, &env()), &values())
                .unwrap_or_else(|error| panic!("{expression}: {error}"));
            from_script(&given).unwrap_or_else(|error| panic!("{expression}: {error}"))
        };
        for (value, holds) in [
            ("false", false),
            ("0", false),
            ("0.0", false),
            ("\"\"", false),
            ("[]", false),
            ("#{}", false),
            ("()", false),
            ("time.duration(\"0s\")", false),
            ("tasks.filter(|t| t.label == \"none\")", false),
            ("true", true),
            ("progress", true),
            ("score", true),
            ("status", true),
            ("tags", true),
            ("tasks", true),
            ("task", true),
            ("due", true),
            ("today", true),
            ("link", true),
            ("page", true),
            ("user", true),
            ("time.hour", true),
            ("#{ a: () }", true),
            ("[0]", true),
        ] {
            let condition = format!("if {value} {{ 1 }} else {{ 2 }}");
            assert_eq!(clean(&condition), Type::Integer, "{condition}");
            let wrapped = if matches!(value, "true" | "false") {
                value.to_owned()
            } else {
                format!("truthy({value})")
            };
            assert_eq!(
                to_run(&condition, &env()),
                format!("if {wrapped} {{ 1 }} else {{ 2 }}")
            );
            assert_eq!(
                ran(&condition),
                json!(if holds { 1 } else { 2 }),
                "{condition}"
            );
            for (expression, gives) in [
                (format!("!{value}"), json!(!holds)),
                (format!("{value} && true"), json!(holds)),
                (format!("false || {value}"), json!(holds)),
                (format!("truthy({value})"), json!(holds)),
                (
                    format!("choose({value}, \"a\", \"b\")"),
                    json!(if holds { "a" } else { "b" }),
                ),
            ] {
                let ty = clean(&expression);
                assert_ne!(ty, Type::Any, "{expression}");
                assert_eq!(ran(&expression), gives, "{expression}");
            }
        }
        // FR-AUTO-072: a test's body is any value.
        for (expression, rewritten, ty, gives) in [
            (
                "tasks.count(|t| t.label)",
                "tasks.count(|t| truthy(t.label))",
                Type::Integer,
                json!(3),
            ),
            (
                "tasks.any(|t| ())",
                "tasks.any(|t| truthy(()))",
                Type::Boolean,
                json!(false),
            ),
            (
                "tasks.find(|t| t.label).label",
                "tasks.find(|t| truthy(t.label)).label",
                Type::String,
                json!("Ship"),
            ),
            (
                "tasks.filter(|t| !t.checked && t.label).count()",
                "tasks.filter(|t| !t.checked && truthy(t.label)).count()",
                Type::Integer,
                json!(2),
            ),
        ] {
            assert_eq!(clean(expression), ty, "{expression}");
            assert_eq!(to_run(expression, &env()), rewritten);
            assert_eq!(ran(expression), gives, "{expression}");
        }
        // A boolean is left as written.
        for expression in [
            "done || progress > 3 && !done",
            "tasks.all(|t| t.checked)",
            "if done { 1 } else { 2 }",
        ] {
            assert_eq!(to_run(expression, &env()), expression);
        }
        // Inside a template's `${…}` too.
        let template = "`${if tags { \"some\" } else { \"none\" }} ${!status}`";
        assert_eq!(clean(template), Type::String);
        assert_eq!(
            to_run(template, &env()),
            "`${if truthy(tags) { \"some\" } else { \"none\" }} ${!truthy(status)}`"
        );
        assert_eq!(ran(template), json!("some false"));
        // A value typed a boolean that may give nothing is read through
        // `truthy`; one that is a boolean however it runs is left as
        // written.
        for (expression, rewritten, gives) in [
            (
                "choose(done, true, ()) || false",
                "truthy(choose(done, true, ())) || false",
                json!(false),
            ),
            (
                "if (if done { true }) { 1 } else { 2 }",
                "if truthy((if done { true })) { 1 } else { 2 }",
                json!(2),
            ),
            ("!first([done])", "!truthy(first([done]))", json!(true)),
        ] {
            assert_eq!(to_run(expression, &env()), rewritten, "{expression}");
            assert_eq!(ran(expression), gives, "{expression}");
        }
        let made = "done && task.checked && tasks.any(|t| t.checked) && \
                    status.contains(\"D\") && due.before(today) && !done";
        assert_eq!(to_run(made, &env()), made);
        // Inside a `sum` given its zero and around a plugin call, each edit
        // keeps its place: what wraps closes after what it holds.
        assert_eq!(
            to_run("!tasks.map(|t| time.hour).sum() || status", &env()),
            "!truthy(tasks.map(|t| time.hour).sum(\"duration\")) || truthy(status)"
        );
        // Places are read in UTF-16 units, past wide characters.
        assert_eq!(
            to_run("if \"😀\" != status && tags { 1 } else { 2 }", &env()),
            "if \"😀\" != status && truthy(tags) { 1 } else { 2 }"
        );
    }

    // DR-0071 decision 11: a run's error names its place in the expression
    // as written: a character copied keeps its place, one inserted is at
    // the start of what `truthy(…)` wraps, or past its end for its `)`.
    #[test]
    fn a_run_error_lands_on_the_written_text() {
        let rewrite = rewrite_of("!status || progress / 0 > 1");
        assert_eq!(rewrite.text, "!truthy(status) || progress / 0 > 1");
        assert_eq!(rewrite.written_at(1), 1);
        assert_eq!(rewrite.written_at(8), 1);
        assert_eq!(rewrite.written_at(14), 7);
        for written in [
            "!status || progress / 0 > 1",
            "\"😀\" == status || !status || progress / 0 > 1",
        ] {
            let rewrite = rewrite_of(written);
            let error = run(&rewrite.text, &values()).unwrap_err();
            let (text, line, column) = rhai_position(&error).unwrap();
            let mapped = rewrite.written_message(written, &error);
            let (_, written_line, written_column) = rhai_position(&mapped).unwrap();
            assert_eq!((line, written_line), (1, 1));
            assert_eq!(
                column - written_column,
                "truthy()".len(),
                "{error} / {mapped}"
            );
            assert_eq!(
                written.chars().nth(written_column - 1),
                rewrite.text.chars().nth(column - 1)
            );
            assert!(mapped.starts_with(text));
        }
        // A test's body failing: Rhai names the place in the body, then the
        // call's; each is moved (`t.label` runs as `truthy(t.label)`).
        let written = "tasks.any(|t| t.label && 1 / 0 > 1)";
        let rewrite = rewrite_of(written);
        assert_eq!(rewrite.text, "tasks.any(|t| truthy(t.label) && 1 / 0 > 1)");
        let error = run(&rewrite.text, &values()).unwrap_err();
        let mapped = rewrite.written_message(written, &error);
        let places = |message: &str| -> Vec<(usize, usize)> {
            message
                .match_indices("(line ")
                .filter_map(|(at, _)| rhai_place(&message[at..]))
                .map(|(line, column, _)| (line, column))
                .collect()
        };
        let (ran, told) = (places(&error), places(&mapped));
        assert_eq!(ran.len(), 2, "{error}");
        assert_eq!(told.len(), 2, "{mapped}");
        for ((_, column), (_, written_column)) in ran.into_iter().zip(told) {
            assert_eq!(
                written.chars().nth(written_column - 1),
                rewrite.text.chars().nth(column - 1),
                "{error} / {mapped}"
            );
        }
        // The `/` past `truthy(`, its place moved back by its 8 characters.
        let slash = written.find('/').unwrap() + 1;
        assert!(
            mapped.contains(&format!("(line 1, position {slash})")),
            "{mapped}"
        );
        // An expression nothing rewrites keeps Rhai's place.
        let same = rewrite_of("progress / 0 > 1");
        let error = run(&same.text, &values()).unwrap_err();
        assert_eq!(same.written_message("progress / 0 > 1", &error), error);
    }

    // The rewrite takes time in proportion to the expression: thousands of
    // values read for truth, each wrapped once and placed back.
    #[test]
    fn many_edits_are_written_in_one_pass() {
        const COUNT: usize = 5_000;
        let item = "if status { 1 } else { tasks.map(|t| time.hour).sum().hours() }";
        let written = format!("[{}]", vec![item; COUNT].join(", "));
        let rewrite = rewrite_of(&written);
        assert_eq!(rewrite.text.matches("truthy(status)").count(), COUNT);
        assert_eq!(rewrite.text.matches(".sum(\"duration\")").count(), COUNT);
        let last = rewrite.text.rfind("truthy(status)").unwrap();
        let status = rewrite.text[..last].chars().count() + "truthy(".len();
        let written_status = written[..written.rfind("status").unwrap()].chars().count();
        assert_eq!(rewrite.written_at(status), written_status);
    }

    // Each `truthy(…)` nests what runs one level deeper against the
    // engine's depth (`MAX_EXPRESSION_DEPTH`). The checker compiles what
    // runs, so an expression the wrapping takes past it is refused when it
    // is written, at its place as written, never at a run.
    #[test]
    fn wrapping_counts_against_the_engines_depth() {
        let nots = |count: usize, value: &str| format!("{}{value}", "!".repeat(count));
        // The most `!` before a boolean, which nothing wraps, the engine takes.
        let deepest = (1..engine::MAX_EXPRESSION_DEPTH * 2)
            .take_while(|count| checked(&nots(*count, "done")).diagnostics.is_empty())
            .last()
            .unwrap();
        assert!(deepest < engine::MAX_EXPRESSION_DEPTH * 2);
        // Before text, which runs as `truthy(status)`, fewer: the wrapping
        // takes depth. The most it takes is run.
        let wrapped = (1..deepest)
            .take_while(|count| checked(&nots(*count, "status")).diagnostics.is_empty())
            .last()
            .unwrap();
        assert!(wrapped < deepest, "{wrapped} {deepest}");
        let fits = nots(wrapped, "status");
        assert_eq!(clean(&fits), Type::Boolean);
        assert_eq!(
            run(&to_run(&fits, &env()), &values()).map(|value| value.as_bool()),
            Ok(Ok(wrapped % 2 == 0))
        );
        // One more is refused, on the value wrapped as written.
        assert_eq!(
            only(&nots(wrapped + 1, "status"), None),
            error(
                wrapped + 1,
                wrapped + 1 + "status".len(),
                "Expression exceeds maximum complexity"
            )
        );
    }

    fn rewrite_of(expression: &str) -> Rewrite {
        rewrite(expression, &env(), &crate::plugins::catalog())
    }

    #[test]
    fn times_and_durations() {
        for (expression, ty, value) in [
            (
                "today.add(2 * time.day).format(\"2006-01-02\")",
                Type::String,
                json!("2026-12-05"),
            ),
            (
                "now.sub(time.date(2026, 12, 1)).hours()",
                Type::Float,
                json!(60.0),
            ),
            ("due.before(today)", Type::Boolean, json!(true)),
            ("due < \"2026-12-31\"", Type::Boolean, json!(true)),
            ("\"2026-11-01\" < due", Type::Boolean, json!(true)),
            (
                "time.since(due) > 36 * time.hour",
                Type::Boolean,
                json!(true),
            ),
            (
                "time.duration(\"1h30m\").minutes() == 90.0",
                Type::Boolean,
                json!(true),
            ),
            ("now - time.hour", Type::Time, json!("2026-12-03T11:00:00Z")),
            (
                "time.hour + today",
                Type::Time,
                json!("2026-12-03T01:00:00Z"),
            ),
            ("(now - today).hours()", Type::Float, json!(12.0)),
            ("time.week / time.day", Type::Float, json!(7.0)),
            ("(time.hour * 1.5).minutes()", Type::Float, json!(90.0)),
            ("time.today() == today", Type::Boolean, json!(true)),
            ("time.now", Type::Time, json!("2026-12-03T12:00:00Z")),
            ("now.weekday()", Type::Integer, json!(4)),
            ("today.add_date(0, 1, 0)", Type::Time, json!("2027-01-03")),
            (
                "time.parse(\"2026-12-04 09:30\")",
                Type::Time,
                json!("2026-12-04T09:30:00Z"),
            ),
            ("time.unix(0).year()", Type::Integer, json!(1970)),
            ("text(time.hour * 36)", Type::String, json!("36h0m0s")),
            ("dates.last().day()", Type::Integer, json!(24)),
        ] {
            assert_eq!(clean(expression), ty, "{expression}");
            assert_eq!(stored(expression), value, "{expression}");
        }
        assert_eq!(clean("time.hour"), Type::Duration);
        assert_eq!(clean("now.sub(today)"), Type::Duration);
        assert_eq!(
            only("today + 3", None).message,
            "‘+’ takes a number, a number; or a time, a duration; or a duration, a time; or \
             a duration, a duration; or text, text; or text, a value; or a value, text; or \
             an object, an object; got a time, a whole number"
        );
        assert_eq!(
            only("today.add(3)", None),
            error(
                0,
                12,
                "‘add’ takes a time, a duration; got a time, a whole number"
            )
        );
        assert_eq!(
            only("time.since()", None).message,
            "‘time.since’ takes a time; got nothing"
        );
        let expression = "time.fortnight";
        assert_eq!(only(expression, None).from, 5);
        assert!(
            only(expression, None)
                .message
                .starts_with("The time package has no ‘fortnight’; it has millisecond, second")
        );
        assert_eq!(
            only("year(status)", None).message,
            "‘year’ takes a time; got text"
        );
        // Two text literals are Rhai's own text operators.
        assert_eq!(
            checked("\"2026-12-03\" - \"2026-12-01\"").diagnostics[0].severity,
            Severity::Error
        );
    }

    #[test]
    fn objects_are_written_typed_and_merged() {
        assert_eq!(
            clean("#{ a: 1, \"b c\": \"x\", d: #{ e: today }, }"),
            Type::Record {
                fields: BTreeMap::from([
                    ("a".to_owned(), Type::Integer),
                    ("b c".to_owned(), Type::String),
                    (
                        "d".to_owned(),
                        Type::Record {
                            fields: BTreeMap::from([("e".to_owned(), Type::Time)]),
                        },
                    ),
                ]),
            }
        );
        assert_eq!(
            clean("#{}"),
            Type::Record {
                fields: BTreeMap::new()
            }
        );
        assert_eq!(clean("#{ a: 1 }.a"), Type::Integer);
        assert_eq!(clean("task + #{ checked: true }"), checklist());
        assert_eq!(
            stored("task + #{ checked: true }"),
            json!({ "checked": true, "label": "x" })
        );
        assert_eq!(
            clean("#{ a: 1 } + #{ a: \"x\" }"),
            Type::Record {
                fields: BTreeMap::from([("a".to_owned(), Type::String)]),
            }
        );
        assert_eq!(
            stored("#{ at: today, list: [now] }"),
            json!({ "at": "2026-12-03", "list": ["2026-12-03T12:00:00Z"] })
        );
        let expression = "#{ a: 1, b: 2, a: 3 }";
        let found = checked(expression);
        let second = expression.rfind('a').unwrap();
        assert!(
            found
                .diagnostics
                .contains(&error(second, second + 1, "‘a’ is written twice")),
            "{found:?}"
        );
    }

    #[test]
    fn an_object_fits_an_object_type_it_is_part_of() {
        let partial = checklist();
        assert_eq!(
            check("#{ checked: true }", &env(), Some(&partial)).diagnostics,
            []
        );
        let expression = "#{ checked: \"yes\" }";
        let (from, to) = span(expression, "\"yes\"");
        assert_eq!(
            only(expression, Some(&partial)),
            error(from, to, "‘checked’ is a boolean; this gives text")
        );
        let expression = "#{ checked: true, nope: 1 }";
        let (from, to) = span(expression, "nope");
        assert_eq!(
            only(expression, Some(&partial)),
            error(
                from,
                to,
                "This object has no ‘nope’; its fields are checked, label"
            )
        );
        let nested = Type::Record {
            fields: BTreeMap::from([("task".to_owned(), checklist())]),
        };
        let expression = "#{ task: #{ label: 1 } }";
        let (from, to) = span(expression, "1");
        assert_eq!(
            only(expression, Some(&nested)),
            error(from, to, "‘label’ is text; this gives a whole number")
        );
        assert_eq!(check("task", &env(), Some(&partial)).diagnostics, []);
        let only_checked = Type::Record {
            fields: BTreeMap::from([("checked".to_owned(), Type::Boolean)]),
        };
        assert_eq!(
            only("task", Some(&only_checked)),
            error(0, 4, "This object has no ‘label’; its fields are checked")
        );
        for expression in ["#{ a: 1 }", "task"] {
            assert_eq!(
                check(expression, &env(), Some(&Type::Dict)).diagnostics,
                [],
                "{expression}"
            );
        }
    }

    /// Sample arguments for a parameter of `class`, as expressions; an item
    /// and the same type follow the arguments before.
    fn samples(function: &Function, index: usize, args: &[String]) -> Vec<String> {
        let Some(param) = function.params.get(index) else {
            return Vec::new();
        };
        let literals: &[&str] = match (function.id, param.class) {
            ("time_parse", _) => &["\"2026-12-03\"", "\"2026-12-03T09:30:00Z\""],
            ("time_duration", _) => &["\"1h30m\""],
            ("format", Class::Text) => &["\"Jan 2, 2006 15:04\""],
            ("nth", Class::Integer) => &["0"],
            // FR-AUTO-107: only an id written there.
            (USER, _) => &["\"0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b\""],
            // FR-AUTO-113: only a chip written there.
            (OLD_AT, _) => &[STATUS_CHIP],
            (_, Class::Any) => &["1", "\"a\"", "[1]", "true", "today"],
            (_, Class::Text) => &["\"abc\"", "status"],
            (_, Class::Number) => &["2", "2.5"],
            (_, Class::Integer) => &["3"],
            // FR-AUTO-189: any value, each zero value among them.
            (_, Class::Condition) => &["true", "false", "0", "2.5", "\"a\"", "[]", "today"],
            (_, Class::Time) => &["today", "now", "\"2026-12-03\""],
            (_, Class::Duration) => &["time.hour", "time.duration(\"90m\")"],
            (_, Class::List) => &["[1, 2]", "[\"a\", \"b\"]", "[1.5]", "[today]"],
            (_, Class::Object) => &["#{ a: 1 }", "#{ a: \"x\", b: true }"],
            (_, Class::Scalar) => &["1", "2.5", "\"a\"", "true", "today", "time.hour"],
            (_, Class::Item | Class::Items) => match args.first().map(String::as_str) {
                // FR-AUTO-142: a number added to whole numbers too.
                Some("[1, 2]") => &["2", "2.5"],
                Some("[1.5]") => &["1.5"],
                Some("[today]") => &["now"],
                _ => &["\"b\""],
            },
            (_, Class::Same) => return args.last().cloned().into_iter().collect(),
            // Lambdas that hold for any item (DR-0065).
            (_, Class::Test) => &["|x| x == x"],
            (_, Class::Each) => &["|x| x"],
            (_, Class::Fold) => &["|total, x| total"],
            // FR-AUTO-101: lists of what an aggregate reads, and lambdas
            // giving it; durations only come typed from a lambda.
            (_, Class::Amounts) => &["[3, 1, 2]", "[1.5, 2]", "[2, 1].map(|x| x * time.hour)"],
            (_, Class::Ordered) => &[
                "[3, 1, 2]",
                "[1.5, 2]",
                "[today, now]",
                "[2, 1].map(|x| x * time.hour)",
            ],
            (_, Class::AmountEach) => &["|x| 2", "|x| 0.5", "|x| time.hour"],
            (_, Class::OrderedEach) => &["|x| 2", "|x| 0.5", "|x| today", "|x| time.hour"],
            // FR-AUTO-140: a list of the first's items.
            // FR-AUTO-142: numbers added to whole numbers too.
            (_, Class::Like) if args.first().is_some_and(|first| first == "[1, 2]") => {
                &["[1, 2]", "[1.5]"]
            }
            (_, Class::Like) => return args.first().cloned().into_iter().collect(),
            // FR-AUTO-141: lists of text.
            (_, Class::Texts) => &["[\"a\", \"b\"]", "tags", "[link, page, user]"],
        };
        literals
            .iter()
            .map(|literal| (*literal).to_owned())
            .collect()
    }

    /// Every way to call `function` with the samples of its parameters.
    fn combinations(function: &Function) -> Vec<Vec<String>> {
        let mut combinations = vec![Vec::new()];
        for index in 0..function.params.len() {
            combinations = combinations
                .into_iter()
                .flat_map(|args: Vec<String>| {
                    samples(function, index, &args)
                        .into_iter()
                        .map(move |sample| {
                            let mut args = args.clone();
                            args.push(sample);
                            args
                        })
                })
                .collect();
        }
        // Two text literals are Rhai's own text operators.
        combinations.retain(|args| {
            function.form != Form::Infix || !args.iter().all(|arg| arg.starts_with('"'))
        });
        combinations
    }

    fn written(function: &Function, args: &[String]) -> String {
        match (function.form, args) {
            (Form::Infix, [left, right]) => format!("{left} {} {right}", function.name),
            (Form::Prefix, [operand]) => format!("{}{operand}", function.name),
            (Form::Member, []) if function.is_getter() => function.name.to_owned(),
            _ => format!("{}({})", function.name, args.join(", ")),
        }
    }

    /// Whether a value the engine gave is of `ty`.
    fn holds(value: &Dynamic, ty: &Type) -> bool {
        match ty {
            Type::Any => true,
            Type::Nothing => value.is_unit(),
            Type::Boolean => value.is_bool(),
            Type::Integer => value.is_int(),
            Type::Float => value.is_float(),
            Type::String | Type::Url | Type::Color | Type::Reference | Type::User => {
                value.is_string()
            }
            Type::Time => value.type_name().ends_with("Time"),
            Type::Duration => value.type_name().ends_with("Duration"),
            Type::List { .. } => value.is_array(),
            Type::Dict | Type::Coordinates | Type::Record { .. } => value.is_map(),
        }
    }

    /// The change's parts read only in a rule (DR-0071 decision 4).
    const PARTS: [&str; 3] = ["added", "removed", "edited"];

    // The catalog says what the engine gives: every entry, on arguments of
    // the types it takes, gives a value of the type the checker reads.
    #[test]
    fn every_entry_gives_what_the_catalog_says() {
        let mut ran = 0;
        // DR-0071: the change's parts besides `old` are read only in a rule
        // (`rules_read_the_change_by_their_scope`).
        for function in functions()
            .iter()
            .filter(|function| !PARTS.contains(&function.id))
        {
            let combinations = combinations(function);
            assert!(!combinations.is_empty(), "{}", function.id);
            for args in combinations {
                let expression = written(function, &args);
                let found = check(&expression, &env(), None);
                assert!(
                    found.understood && found.diagnostics.is_empty(),
                    "{expression}: {found:?}"
                );
                assert_ne!(found.ty, Type::Any, "{expression}");
                // What runs: a condition not known to be a boolean read
                // through `truthy` (FR-AUTO-189, FR-AUTO-190).
                let value = run(&to_run(&expression, &env()), &values())
                    .unwrap_or_else(|error| panic!("{expression}: {error}"));
                // FR-AUTO-113: `old(<chip>)` runs as the value before the
                // change the automation's values give it; as written,
                // nothing.
                if function.id == OLD_AT {
                    assert!(value.is_unit(), "{expression} gave {value:?}");
                    ran += 1;
                    continue;
                }
                assert!(
                    holds(&value, &found.ty),
                    "{} ({expression}) gave {value:?}, not {}",
                    function.id,
                    found.ty.name()
                );
                ran += 1;
            }
        }
        assert!(ran > functions().len());
    }

    // A value that is not there fails no call; it gives the type the
    // catalog says, or nothing. `&&` and `||` read it as false
    // (FR-AUTO-189); a number divided by nothing is divided by zero.
    #[test]
    fn every_entry_takes_a_value_that_is_not_there() {
        for function in functions()
            .iter()
            .filter(|function| !PARTS.contains(&function.id))
        {
            let Some(args) = combinations(function).into_iter().next() else {
                continue;
            };
            for index in 0..args.len() {
                if (function.name == "/" && index == 1)
                    // A lambda is written, never missing (DR-0065).
                    || function
                        .params
                        .get(index)
                        .is_some_and(|param| param.class.is_function())
                {
                    continue;
                }
                let mut args = args.clone();
                args[index] = "()".to_owned();
                let expression = written(function, &args);
                let found = check(&expression, &env(), None);
                let value = run(&to_run(&expression, &env()), &values())
                    .unwrap_or_else(|error| panic!("{expression}: {error}"));
                // FR-AUTO-107, FR-AUTO-113: a user is written by their id
                // and an old value by its chip, which the checker asks for;
                // a run given nothing gives nothing.
                if matches!(function.id, USER | OLD_AT) {
                    assert_eq!(found.diagnostics.len(), 1, "{expression}: {found:?}");
                    assert!(value.is_unit(), "{expression} gave {value:?}");
                    continue;
                }
                assert!(
                    found.understood && found.diagnostics.is_empty(),
                    "{expression}: {found:?}"
                );
                assert!(
                    value.is_unit() || holds(&value, &found.ty),
                    "{} ({expression}) gave {value:?}, not {}",
                    function.id,
                    found.ty.name()
                );
            }
        }
    }

    // FR-AUTO-072 (DR-0065): a lambda given to a list function is typed
    // from the list's items, its body as the function needs, and the call
    // gives what it says; and they run.
    #[test]
    fn list_functions_take_typed_lambdas() {
        let entries = Type::List {
            item: Some(Box::new(checklist())),
        };
        assert_eq!(clean("tasks.filter(|t| !t.checked)"), entries);
        assert_eq!(
            clean("tasks.map(|t| t.label)"),
            Type::List {
                item: Some(Box::new(Type::String))
            }
        );
        assert_eq!(clean("tasks.reduce(|n, t| n + 1, 0)"), Type::Integer);
        assert_eq!(clean("tasks.all(|t| t.checked)"), Type::Boolean);
        assert_eq!(clean("tasks.any(|t| t.label == status)"), Type::Boolean);
        assert_eq!(clean("tasks.count(|t| !t.checked)"), Type::Integer);
        assert_eq!(clean("tasks.find(|t| t.checked)"), checklist());
        assert_eq!(
            clean("tasks.filter(|t| !t.checked).map(|t| t.label).count()"),
            Type::Integer
        );
        assert_eq!(
            clean("tags.filter(|tag| tag.contains(\"a\"))").name(),
            "[]text"
        );

        assert_eq!(stored("tasks.filter(|t| !t.checked).count()"), json!(2));
        assert_eq!(
            stored("tasks.map(|t| t.label)"),
            json!(["Ship", "Plan", "Test"])
        );
        assert_eq!(
            stored("tasks.reduce(|n, t| n + t.label.len(), 0)"),
            json!(12)
        );
        assert_eq!(stored("tasks.any(|t| t.label == \"Plan\")"), json!(true));
        assert_eq!(stored("tasks.all(|t| t.checked)"), json!(false));
        assert_eq!(stored("tasks.count(|t| t.checked)"), json!(1));
        assert_eq!(stored("tasks.find(|t| !t.checked).label"), json!("Plan"));
        assert_eq!(
            stored("tasks.filter(|t| t.label != status).count()"),
            json!(3)
        );
    }

    // FR-AUTO-101: sum, avg, min, and max read a list's numbers, times, or
    // durations, directly or by a lambda typed from its items; they give
    // the type of what they read (a whole number only when every item is
    // one), and refuse a list or a lambda of another kind; min and max of
    // two numbers are as they were.
    #[test]
    fn list_aggregates_are_typed_from_the_items_or_the_lambda() {
        for (expression, ty) in [
            ("[1, 2].sum()", Type::Integer),
            ("[1, 2.5].sum()", Type::Float),
            ("sum(())", Type::Integer),
            ("tasks.sum(|t| t.label.length())", Type::Integer),
            ("tasks.sum(|t| due - today)", Type::Duration),
            ("[1, 2].avg()", Type::Float),
            ("tasks.avg(|t| now - due)", Type::Duration),
            ("dates.min()", Type::Time),
            ("[3, 1].max()", Type::Integer),
            ("[3, 1.5].min()", Type::Float),
            ("tasks.max(|t| due)", Type::Time),
            ("tasks.min(|t| progress * 1.5)", Type::Float),
            ("min(1, 2)", Type::Integer),
            ("max(1, 2.5)", Type::Float),
        ] {
            assert_eq!(clean(expression), ty, "{expression}");
        }
        for (expression, value) in [
            ("tasks.sum(|t| t.label.length())", json!(12)),
            ("tasks.sum(|t| if t.checked { 1 } else { 0 })", json!(1)),
            ("tasks.avg(|t| t.label.length())", json!(4.0)),
            ("dates.min()", json!("2026-12-01")),
            ("dates.max()", json!("2026-12-24")),
            ("tasks.max(|t| due)", json!("2026-12-01")),
        ] {
            assert_eq!(stored(expression), value, "{expression}");
        }
        assert_eq!(
            only("tags.sum()", None).message,
            "‘sum’ takes []number or []duration; or []anything, a function |item| … giving \
             a number or a duration; got []text"
        );
        assert_eq!(
            only("tags.min()", None).message,
            "‘min’ takes a number, a number; or []number, []time, or []duration; or \
             []anything, a function |item| … giving a number, a time, or a duration; got \
             []text"
        );
        let expression = "tasks.sum(|t| t.label)";
        let (from, to) = span(expression, "t.label");
        assert_eq!(
            only(expression, None),
            error(
                from,
                to,
                "This gives text; a number or a duration is needed"
            )
        );
        assert_eq!(
            only("tasks.max(|t| t.checked)", None).message,
            "This gives a boolean; a number, a time, or a duration is needed"
        );
        assert_eq!(
            only("tasks.avg(|a, b| 1)", None).message,
            "The function given to ‘avg’ takes one item: |item| …"
        );
    }

    // FR-AUTO-102: what a run compiles gives each sum the checker types as
    // a duration or a number the zero of that type last, directly and by a
    // lambda, nested too, at the right place after text of any width; so
    // an empty list sums to no time (its hours 0) or 0.0, and a list with
    // items to what it did; a sum typed a whole number or not known, and
    // what the checker does not read, run as written.
    #[test]
    fn a_typed_sum_of_nothing_is_the_zero_of_its_type() {
        for (expression, run_as) in [
            (
                "[1, 2].map(|x| x * time.hour).sum()",
                "[1, 2].map(|x| x * time.hour).sum(\"duration\")",
            ),
            (
                "tasks.sum(|t| now - due).hours()",
                "tasks.sum(|t| now - due, \"duration\").hours()",
            ),
            (
                "sum(tasks.map(|t| now - due))",
                "sum(tasks.map(|t| now - due), \"duration\")",
            ),
            ("[1.5].sum( )", "[1.5].sum( \"number\")"),
            (
                "tasks.map(|t| [score].sum()).sum()",
                "tasks.map(|t| [score].sum(\"number\")).sum(\"number\")",
            ),
            (
                "\"😀\" + text(tasks.sum(|t| now - due))",
                "\"😀\" + text(tasks.sum(|t| now - due, \"duration\"))",
            ),
            ("[1, 2].sum()", "[1, 2].sum()"),
            ("tags.sum(|t| t.length())", "tags.sum(|t| t.length())"),
            ("sum(())", "sum(())"),
            ("tags.count()", "tags.count()"),
            ("`at ${progress}`", "`at ${progress}`"),
            // Inside a template's `${…}` too (DR-0070).
            (
                "`😀 ${tasks.sum(|t| now - due).hours()} h`",
                "`😀 ${tasks.sum(|t| now - due, \"duration\").hours()} h`",
            ),
        ] {
            assert_eq!(to_run(expression, &env()), run_as, "{expression}");
        }
        for (expression, empty) in [
            ("[].map(|x| x * time.hour).sum().hours()", json!(0.0)),
            ("[].sum(|x| x * time.hour).hours()", json!(0.0)),
            ("sum([].map(|x| x * time.hour)).minutes()", json!(0.0)),
            ("[].sum(|x| x * time.hour) < time.minute", json!(true)),
            ("[1.5].filter(|x| x > 2).sum()", json!(0.0)),
            ("[1].filter(|x| x > 2).sum()", json!(0)),
            ("[1, 2].sum(|x| x * time.hour).hours()", json!(3.0)),
            ("[1, 2].map(|x| x * time.hour).sum().hours()", json!(3.0)),
            ("[1.5, 2].sum()", json!(3.5)),
        ] {
            clean(expression);
            let run_as = to_run(expression, &env());
            let given = run(&run_as, &values()).unwrap_or_else(|error| panic!("{run_as}: {error}"));
            assert_eq!(from_script(&given).unwrap(), empty, "{run_as}");
        }
        // As written, the empty sum is the whole number 0, which has no
        // hours: the translation is what keeps the run.
        assert!(run("[].sum(|x| x * time.hour).hours()", &values()).is_err());
        // Text where a sum takes none is refused when written.
        assert!(!checked("[1.5].sum(\"number\")").diagnostics.is_empty());
    }

    // FR-AUTO-047, FR-AUTO-104: a value not known fits every overload; when
    // those that fit give different types the call's type is not known, so
    // `abs` of a dictionary's value is no duration and compares with a
    // number; one overload, known arguments, and nothing keep the type the
    // catalog gives, as the engine does.
    #[test]
    fn overloads_of_a_value_not_known_give_a_type_not_known() {
        let mut env = env();
        env.insert("data".to_owned(), Type::Dict);
        let typed = |expression: &str| {
            let found = check(expression, &env, None);
            assert_eq!(found.diagnostics, [], "{expression}");
            found.ty
        };
        for (expression, ty) in [
            ("abs(data.delta)", Type::Any),
            ("clamp(data.delta, 0, 1)", Type::Any),
            ("mod(data.delta, 7)", Type::Any),
            ("round(data.delta, data.digits)", Type::Any),
            ("abs(data.delta) > 3", Type::Boolean),
            ("round(data.delta, 2)", Type::Float),
            ("round(data.delta)", Type::Integer),
            ("abs(score)", Type::Float),
            ("abs(now - due)", Type::Duration),
            ("abs(())", Type::Duration),
            ("-()", Type::Integer),
            ("\"2026-12-03\" + time.hour", Type::Time),
        ] {
            assert_eq!(typed(expression), ty, "{expression}");
        }
        let data = to_script(&json!({ "delta": -5, "digits": 1 }), &Type::Dict).unwrap();
        for (expression, value) in [
            ("abs(data.delta) > 3", json!(true)),
            ("abs(data.delta)", json!(5)),
            ("clamp(data.delta, 0, 1)", json!(0)),
            ("mod(data.delta, 7)", json!(2)),
        ] {
            let given = run(expression, &[("data", data.clone())]).unwrap();
            assert_eq!(from_script(&given).unwrap(), value, "{expression}");
        }
    }

    // FR-AUTO-102, FR-AUTO-103: over an empty list, and one whose items
    // are all skipped, avg, min, max, median, and percentile give nothing,
    // which fits the type the checker gives them.
    #[test]
    fn aggregates_of_nothing_agree_with_their_types() {
        for (expression, ty) in [
            ("[1].filter(|x| x > 5).avg()", Type::Float),
            ("[1].filter(|x| x > 5).min()", Type::Integer),
            ("[1.5].filter(|x| x > 5).max()", Type::Float),
            ("dates.filter(|d| d.year() > 3000).min()", Type::Time),
            ("[1].filter(|x| x > 5).median()", Type::Float),
            ("[1].filter(|x| x > 5).percentile(90)", Type::Float),
            (
                "[1].map(|x| x * time.hour).filter(|d| d > time.day).avg()",
                Type::Duration,
            ),
            (
                "tasks.filter(|t| t.label == \"none\").max(|t| due)",
                Type::Time,
            ),
            (
                "tasks.filter(|t| t.label == \"none\").median(|t| now - due)",
                Type::Duration,
            ),
            ("[(), ()].avg()", Type::Any),
            ("[(), \"a\"].max()", Type::Any),
            ("[\"a\", true].percentile(50)", Type::Any),
            ("[].min()", Type::Any),
        ] {
            assert_eq!(clean(expression), ty, "{expression}");
            let given = run(expression, &values()).unwrap();
            assert!(given.is_unit(), "{expression}: {given:?}");
            assert!(holds(&given, &ty) || given.is_unit(), "{expression}");
        }
    }

    // FR-AUTO-103: median and percentile give a number for numbers and a
    // duration for durations, directly or by a lambda with p second, and
    // refuse a list, a p, or a body of another kind.
    #[test]
    fn medians_and_percentiles_are_typed() {
        for (expression, ty) in [
            ("[1, 2].median()", Type::Float),
            ("[1.5, 2].median()", Type::Float),
            ("tasks.median(|t| now - due)", Type::Duration),
            ("[1, 2].percentile(90)", Type::Float),
            ("[1, 2].percentile(progress * 0.5)", Type::Float),
            ("tasks.percentile(90, |t| t.label.length())", Type::Float),
            ("tasks.percentile(50, |t| due - today)", Type::Duration),
        ] {
            assert_eq!(clean(expression), ty, "{expression}");
        }
        assert_eq!(stored("tasks.median(|t| t.label.length())"), json!(4.0));
        assert_eq!(
            stored("tasks.percentile(100, |t| if t.checked { 1 } else { 0 })"),
            json!(1.0)
        );
        assert_eq!(
            only("tags.median()", None).message,
            "‘median’ takes []number or []duration; or []anything, a function |item| … \
             giving a number or a duration; got []text"
        );
        assert_eq!(
            only("[1, 2].percentile(\"a\")", None).message,
            "‘percentile’ takes []number or []duration, a number; or []anything, a number, \
             a function |item| … giving a number or a duration; got []whole number, text"
        );
        assert_eq!(
            only("tasks.percentile(90, |t| t.label)", None).message,
            "This gives text; a number or a duration is needed"
        );
    }

    // FR-AUTO-104: the number helpers keep a whole number whole where they
    // may, and refuse what is no number; `abs` of a duration and the
    // one-number `round` are as they were.
    #[test]
    fn number_helpers_are_typed() {
        for (expression, ty) in [
            ("floor(2.5)", Type::Integer),
            ("ceil(progress)", Type::Integer),
            ("abs(-3)", Type::Integer),
            ("abs(score)", Type::Float),
            ("abs(now - due)", Type::Duration),
            ("clamp(progress, 0, 100)", Type::Integer),
            ("clamp(score, 0, 1)", Type::Float),
            ("round(score, 2)", Type::Float),
            ("progress.round(-1)", Type::Float),
            ("round(score)", Type::Integer),
            ("mod(progress, 7)", Type::Integer),
            ("mod(score, 2)", Type::Float),
        ] {
            assert_eq!(clean(expression), ty, "{expression}");
        }
        assert_eq!(stored("clamp(progress, 0, 30)"), json!(30));
        assert_eq!(stored("mod(-progress, 7)"), json!(2));
        assert_eq!(stored("round(score * 1.01, 1)"), json!(2.5));
        assert_eq!(
            only("floor(status)", None).message,
            "‘floor’ takes a number; got text"
        );
        assert_eq!(
            only("abs(status)", None).message,
            "‘abs’ takes a duration; or a number; got text"
        );
        assert_eq!(
            only("round(score, 1.5)", None).message,
            "‘round’ takes a number; or a time, a duration; or a duration, a duration; or a \
             number, a whole number; got a number, a number"
        );
        assert_eq!(
            only("clamp(progress, 0)", None).message,
            "‘clamp’ takes a number, a number, a number; got a whole number, a whole number"
        );
    }

    // FR-AUTO-105: sort, sort_by, reverse, unique, take, and skip give the
    // list's own type; sort_by's key is typed from the items; a count that
    // is no whole number and a receiver that is no list are refused.
    #[test]
    fn list_shaping_keeps_the_lists_type() {
        let texts = Type::List {
            item: Some(Box::new(Type::String)),
        };
        let entries = Type::List {
            item: Some(Box::new(checklist())),
        };
        for (expression, ty) in [
            ("tags.sort()", texts.clone()),
            ("tags.reverse()", texts.clone()),
            ("tags.unique()", texts.clone()),
            ("tags.take(2)", texts.clone()),
            ("tags.skip(progress)", texts),
            ("tasks.sort_by(|t| t.label)", entries.clone()),
            ("tasks.sort_by(|t| t.checked).take(1)", entries),
            ("tags.skip(1).first()", Type::String),
            ("sort(())", Type::List { item: None }),
        ] {
            assert_eq!(clean(expression), ty, "{expression}");
        }
        assert_eq!(
            stored("tasks.sort_by(|t| t.label).map(|t| t.label)"),
            json!(["Plan", "Ship", "Test"])
        );
        assert_eq!(
            stored("tasks.sort_by(|t| !t.checked).take(1).map(|t| t.label)"),
            json!(["Ship"])
        );
        assert_eq!(
            only("tags.take(\"a\")", None).message,
            "‘take’ takes []anything, a whole number; got []text, text"
        );
        assert_eq!(
            only("status.sort()", None).message,
            "‘sort’ takes []anything; got text"
        );
        assert!(
            only("tasks.sort_by(|t| t.nope)", None)
                .message
                .contains("no ‘nope’")
        );
        // Rhai's own comparer form is no function of the language.
        let found = check("tags.sort(|a, b| a)", &env(), None);
        assert!(
            found
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.message.starts_with("A function is written only")),
            "{found:?}"
        );
    }

    // FR-AUTO-139–FR-AUTO-141: append and append_all give a list of the
    // list's item type with each added one's, as an `if`'s branches give
    // one (whole numbers and numbers are numbers, values held as text are
    // text), and refuse what does not fit, text added to times included;
    // join of a list of text gives text, and of a list of other items is
    // refused with how to write them as text first.
    #[test]
    fn appending_and_joining_are_typed() {
        let list = |item: Type| Type::List {
            item: Some(Box::new(item)),
        };
        let texts = list(Type::String);
        let numbers = list(Type::Float);
        for (expression, ty) in [
            ("tags.append(\"blocked\")", texts.clone()),
            ("tags.append(status, link, page, user)", texts.clone()),
            ("tags.append(\"a\", \"b\", \"c\", \"d\")", texts.clone()),
            ("tags.append_all([\"a\"])", texts.clone()),
            ("tags.append_all(tags)", texts.clone()),
            ("tags.append_all(())", texts.clone()),
            ("tags.append_all([])", texts.clone()),
            ("tags.append(\"a\").append_all(tags).first()", Type::String),
            ("dates.append(today, due).last()", Type::Time),
            ("[1, 2].append(3)", list(Type::Integer)),
            ("[1, 2].append(2.5)", numbers.clone()),
            ("[1, 2].append_all([2.5])", numbers.clone()),
            ("[2.5].append(1)", numbers.clone()),
            ("[2.5].append_all([progress])", numbers),
            ("[user].append(user)", list(Type::User)),
            ("[user].append(\"x\")", texts.clone()),
            ("[link].append_all([page])", texts.clone()),
            ("tasks.append(task)", list(checklist())),
            ("append((), \"a\")", texts.clone()),
            ("[].append(\"a\", ())", texts.clone()),
            ("[].append_all(tags)", texts.clone()),
            ("().append_all(tags)", texts),
            ("[].append(())", Type::List { item: None }),
            ("tags.join(\", \")", Type::String),
            ("tags.join(())", Type::String),
            ("join((), \", \")", Type::String),
            ("[link, page, user].join(\"\")", Type::String),
            ("tasks.map(|t| t.label).join(\", \")", Type::String),
            ("[1, 2].map(|x| text(x)).join(\"+\")", Type::String),
        ] {
            assert_eq!(clean(expression), ty, "{expression}");
        }
        assert_eq!(
            stored("tags.append(\"b\", status).append_all(tasks.map(|t| t.label)).join(\", \")"),
            json!("a, b, Doing, Ship, Plan, Test")
        );
        assert_eq!(
            only("tags.append(1)", None).message,
            "‘append’ takes []anything, one to four items of the list; got []text, a whole number"
        );
        assert!(
            only("tags.append(\"a\", \"b\", \"c\", \"d\", \"e\")", None)
                .message
                .starts_with("‘append’ takes []anything, one to four items of the list; got")
        );
        assert!(
            only("tags.append()", None)
                .message
                .starts_with("‘append’ takes")
        );
        assert_eq!(
            only("tags.append_all([1])", None).message,
            "‘append_all’ takes []anything, a list of the same items; got []text, []whole number"
        );
        assert!(
            only("tags.append_all(\"a\")", None)
                .message
                .starts_with("‘append_all’ takes")
        );
        let hint = ": write each item as text first, .map(|x| text(x)).join(…)";
        for expression in [
            "[1, 2].join(\", \")",
            "tasks.join(\", \")",
            "dates.join(\"\")",
        ] {
            let message = only(expression, None).message;
            assert!(
                message.starts_with("‘join’ takes []text, text; got") && message.ends_with(hint),
                "{expression}: {message}"
            );
        }
        let message = only("tags.join(1)", None).message;
        assert_eq!(
            message,
            "‘join’ takes []text, text; got []text, a whole number"
        );
        // A list whose type is not known gives one not known.
        let mut unknown = env();
        unknown.insert("data".to_owned(), Type::Dict);
        let found = check("data.items.append(1)", &unknown, None);
        assert_eq!(found.diagnostics, []);
        assert_eq!(found.ty, Type::Any);
        // What is given is written only where it fits: numbers not to
        // whole numbers, text not to users.
        for (expression, expected) in [
            ("[progress].append(2.5)", list(Type::Integer)),
            ("[progress].append_all([score])", list(Type::Integer)),
            ("[user].append(\"x\")", list(Type::User)),
        ] {
            assert_eq!(
                only(expression, Some(&expected)).severity,
                Severity::Error,
                "{expression}"
            );
        }
        assert_eq!(
            check("[user].append(user)", &env(), Some(&list(Type::User))).diagnostics,
            []
        );
        // Text is never added to times, even text that reads as one.
        let hint = ": add a time as a time, read from text with time.parse(…)";
        for expression in [
            "dates.append(\"soon\")",
            "dates.append(\"2026-12-24\")",
            "dates.append(today, status)",
            "dates.append_all([\"2026-12-24\"])",
            "dates.append_all(tags)",
        ] {
            let message = only(expression, None).message;
            assert!(message.ends_with(hint), "{expression}: {message}");
        }
        assert_eq!(
            only("dates.append(1)", None).message,
            "‘append’ takes []anything, one to four items of the list; got []time, a whole number"
        );
        assert!(!only("tags.append(today)", None).message.ends_with(hint));
        // FR-AUTO-073: a lambda that appends to the list it goes through
        // reads it, and is refused.
        assert_eq!(
            only("tags.map(|t| tags.append(t).count())", None).message,
            "The function given to ‘map’ cannot read ‘tags’, which it goes through"
        );
    }

    // FR-AUTO-073: a lambda anywhere but as what a list function is given,
    // one that reads the list it goes through, one whose body gives the
    // wrong type, or one with the wrong parameters is refused, at the
    // lambda. Self-application cannot be written.
    // FR-AUTO-100: a list's type reads `[]` and its item's, with no
    // article, nested lists and lists of objects too, `[]anything` when
    // its items' is not known; every other type keeps its article.
    #[test]
    fn a_lists_type_reads_brackets_and_its_item() {
        let list = |item: Option<Type>| Type::List {
            item: item.map(Box::new),
        };
        assert_eq!(list(Some(Type::String)).name(), "[]text");
        assert_eq!(list(Some(Type::Integer)).name(), "[]whole number");
        assert_eq!(list(Some(Type::Reference)).name(), "[]page");
        assert_eq!(list(Some(checklist())).name(), "[]object");
        assert_eq!(list(Some(list(Some(Type::String)))).name(), "[][]text");
        assert_eq!(list(None).name(), "[]anything");
        assert_eq!(list(Some(list(None))).name(), "[][]anything");
        assert_eq!(list(None).plural(), "lists");
        assert_eq!(Type::Integer.name(), "a whole number");
        assert_eq!(Type::Integer.plural(), "whole numbers");
        assert_eq!(checklist().name(), "an object");
        assert_eq!(
            only("tags", Some(&Type::Integer)).message,
            "This gives []text; a whole number is needed"
        );
        assert_eq!(
            only("[tags]", Some(&Type::Integer)).message,
            "This gives [][]text; a whole number is needed"
        );
        assert_eq!(
            only("progress", Some(&list(Some(Type::String)))).message,
            "This gives a whole number; []text is needed"
        );
        assert_eq!(
            only("tasks", Some(&Type::Boolean)).message,
            "This gives []object; a boolean is needed"
        );
    }

    #[test]
    fn a_lambda_is_only_what_a_list_function_is_given() {
        let as_value = "A function is written only as what filter, map, reduce, all, any, count, \
                        find, sum, avg, min, max, median, percentile, or sort_by is given";
        assert_eq!(only("[|x| x]", None).message, as_value);
        assert_eq!(only("#{ f: |x| x }", None).message, as_value);
        assert_eq!(only("tasks.map(|t| |u| u)", None).message, as_value);
        // A name is no lambda: a function cannot be handed on.
        assert!(
            only("tasks.filter(|g| [g].filter(g).count() > 0)", None)
                .message
                .starts_with("‘filter’ takes []anything, a function |item|")
        );
        assert_eq!(
            only("tasks.filter(|t| tasks.count() > 1)", None),
            error(
                span("tasks.filter(|t| tasks.count() > 1)", "tasks.count").0,
                span("tasks.filter(|t| tasks.count() > 1)", "tasks.count").0 + 5,
                "The function given to ‘filter’ cannot read ‘tasks’, which it goes through"
            )
        );
        assert_eq!(
            only("tasks.filter(|a, b| a)", None).message,
            "The function given to ‘filter’ takes one item: |item| …"
        );
        assert_eq!(
            only("tasks.filter(|status| status.checked)", None).message,
            "‘status’ is a name this automation has; call the item something else"
        );
        assert!(
            only("tasks.filter(|t| t.nope)", None)
                .message
                .contains("no ‘nope’")
        );

        // What the list is read from, through fields and earlier calls.
        for expression in [
            "tasks.map(|t| t.label).filter(|l| tasks.count() > 1)",
            "task.label.split(\",\").filter(|l| l != task.label)",
        ] {
            let found = check(expression, &env(), None);
            assert!(
                found
                    .diagnostics
                    .iter()
                    .any(|diagnostic| diagnostic.severity == Severity::Error
                        && diagnostic.message.ends_with("which it goes through")),
                "{expression}: {found:?}"
            );
        }
        // A lambda given to a function that is no list function, or in an
        // expression the checker cannot follow, is refused.
        for expression in [
            "tags.index_of(|t| t == status)",
            "tags.some(|t| t == \"a\")",
            "tags.filter(|t| tags[0] != t).count()",
            "[|g| [g].filter(g).count() > 0].filter(|g| [g].filter(g).count() > 0).count() > 0 || 1 % 2 == 1",
        ] {
            let found = check(expression, &env(), None);
            assert!(
                found
                    .diagnostics
                    .iter()
                    .any(|diagnostic| diagnostic.severity == Severity::Error
                        && diagnostic.message.starts_with("A function is written only")),
                "{expression}: {found:?}"
            );
        }
    }

    // FR-AUTO-227, FR-AUTO-074: column/field projection on `List<Record>`
    // (`#Table.#Amount`, `.filter(...).#Amount`, `old(#Table).#Amount`,
    // `added(#Table).#Amount`, `#Tasks.checked`) types as `[]<field_type>`,
    // rewrites suffix-only to `.__column("<field>")` without overlap, evaluates
    // every aggregation (skipping missing cells, empty sum zero, charging
    // `list.len()`), and preserves exact span mapping.
    #[test]
    fn column_projection_rewrites_evaluates_all_aggregations_and_maps_spans() {
        use super::super::scope::Rule;
        let doc = "0190a000_0000_7000_8000_00000000d0c1";
        let table = format!("v_{doc}_blk_0190a000_0000_7000_8000_0000000b10c2");
        let tasks = format!("v_{doc}_blk_0190a000_0000_7000_8000_0000000b10c1");
        let col_amount = "v_col_0190a000_0000_7000_8000_00000000c001";
        let col_price = "v_col_0190a000_0000_7000_8000_00000000c002";
        let col_status = "v_col_0190a000_0000_7000_8000_00000000c003";
        let col_active = "v_col_0190a000_0000_7000_8000_00000000c004";
        let col_missing = "v_col_0190a000_0000_7000_8000_00000000c099";

        let row_ty = Type::Record {
            fields: BTreeMap::from([
                (col_amount.to_owned(), Type::Integer),
                (col_price.to_owned(), Type::Float),
                (col_status.to_owned(), Type::String),
                (col_active.to_owned(), Type::Boolean),
            ]),
        };
        let table_ty = Type::List {
            item: Some(Box::new(row_ty)),
        };
        let tasks_ty = Type::List {
            item: Some(Box::new(Type::Record {
                fields: BTreeMap::from([
                    ("checked".to_owned(), Type::Boolean),
                    ("label".to_owned(), Type::String),
                ]),
            })),
        };
        let env = Env::from([
            (table.clone(), table_ty.clone()),
            (tasks.clone(), tasks_ty.clone()),
        ]);

        // Type checking + suffix-only rewrite checks.
        let sum_expr = format!("{table}.{col_amount}.sum()");
        let checked_sum = check(&sum_expr, &env, None);
        assert_eq!(checked_sum.diagnostics, []);
        assert_eq!(checked_sum.ty, Type::Integer);
        assert_eq!(
            to_run(&sum_expr, &env),
            format!("{table}.__column(\"{col_amount}\").sum()")
        );

        let float_sum_expr = format!("{table}.{col_price}.sum()");
        assert_eq!(check(&float_sum_expr, &env, None).ty, Type::Float);
        assert_eq!(
            to_run(&float_sum_expr, &env),
            format!("{table}.__column(\"{col_price}\").sum(\"number\")")
        );

        let tasks_checked = format!("{tasks}.checked");
        assert_eq!(
            check(&tasks_checked, &env, None).ty,
            Type::List {
                item: Some(Box::new(Type::Boolean))
            }
        );

        // Missing column and `#Table.added` refusal in a rule.
        let missing_checked = check(&format!("{table}.{col_missing}"), &env, None);
        assert!(
            missing_checked
                .diagnostics
                .iter()
                .any(|d| d.severity == Severity::Error),
            "{missing_checked:?}"
        );
        let rule = Rule {
            scope: Some(table.clone()),
            ..Rule::default()
        };
        let catalog = PluginCatalog::default();
        let member_added = read_rule(
            &format!("{table}.added"),
            &env,
            None,
            Plugins {
                catalog: &catalog,
                lenient: false,
            },
            false,
            &rule,
            None,
        );
        assert!(
            member_added
                .diagnostics
                .iter()
                .any(|d| d.severity == Severity::Error),
            "{member_added:?}"
        );

        // Non-overlap with `old(#Table)`, `added(#Table)`, and `truthy(...)`.
        let old_sum = format!("if old({table}).{col_amount}.sum() > 0 {{ 1 }} else {{ 0 }}");
        let old_rewritten = rewrite_in(&old_sum, &env, &catalog, Some(&rule), None);
        assert_eq!(
            old_rewritten.text,
            format!("if __old_{table}.__column(\"{col_amount}\").sum() > 0 {{ 1 }} else {{ 0 }}")
        );
        let added_sum = format!("added({table}).{col_amount}.sum()");
        let added_rewritten = rewrite_in(&added_sum, &env, &catalog, Some(&rule), None);
        assert_eq!(
            added_rewritten.text,
            format!("__added_{table}.__column(\"{col_amount}\").sum()")
        );
        let truthy_proj = format!("if {table}.{col_amount} {{ 1 }} else {{ 0 }}");
        assert_eq!(
            to_run(&truthy_proj, &env),
            format!("if truthy({table}.__column(\"{col_amount}\")) {{ 1 }} else {{ 0 }}")
        );

        // Runtime evaluation over mixed rows including missing/empty cells.
        let rows = serde_json::json!([
            { col_amount: 10, col_price: 1.5, col_status: "Open", col_active: true },
            { col_status: "Done", col_active: false },
            { col_amount: 20, col_price: 2.5, col_status: "Open", col_active: true },
            { col_amount: 30, col_price: 3.5, col_status: "Blocked", col_active: false },
        ]);
        let old_rows = serde_json::json!([
            { col_amount: 5, col_price: 1.0, col_status: "Open", col_active: true },
        ]);
        let added_rows = serde_json::json!([
            { col_amount: 40, col_price: 4.0, col_status: "New", col_active: true },
        ]);
        let task_rows = serde_json::json!([
            { "checked": true, "label": "One" },
            { "checked": false, "label": "Two" },
            { "checked": true, "label": "Three" },
        ]);
        let eval = |expr: &str, rows_val: &Value, scoped: bool| -> Value {
            let ran = if scoped {
                rewrite_in(expr, &env, &catalog, Some(&rule), None)
            } else {
                rewrite(expr, &env, &catalog)
            };
            let mut bindings = Bindings::values(
                [
                    (table.clone(), rows_val.clone(), table_ty.clone()),
                    (tasks.clone(), task_rows.clone(), tasks_ty.clone()),
                ],
                0,
                &Value::Null,
                (serde_json::json!({}), Type::Dict),
            )
            .unwrap();
            if scoped {
                bindings
                    .bind_value(&engine::change_name("old", &table), &old_rows, &table_ty)
                    .unwrap();
                bindings
                    .bind_value(
                        &engine::change_name("added", &table),
                        &added_rows,
                        &table_ty,
                    )
                    .unwrap();
            }
            let ast = engine::compile(&bindings, &ran.text).unwrap();
            engine::evaluate(&mut bindings, &ast).unwrap()
        };

        assert_eq!(
            eval(&format!("{table}.{col_amount}.sum()"), &rows, false),
            serde_json::json!(60)
        );
        assert_eq!(
            eval(&format!("{table}.{col_amount}.avg()"), &rows, false),
            serde_json::json!(20.0)
        );
        assert_eq!(
            eval(&format!("{table}.{col_amount}.min()"), &rows, false),
            serde_json::json!(10)
        );
        assert_eq!(
            eval(&format!("{table}.{col_amount}.max()"), &rows, false),
            serde_json::json!(30)
        );
        assert_eq!(
            eval(&format!("{table}.{col_amount}.median()"), &rows, false),
            serde_json::json!(20.0)
        );
        assert_eq!(
            eval(
                &format!("{table}.{col_amount}.percentile(90)"),
                &rows,
                false
            ),
            serde_json::json!(28.0)
        );
        assert_eq!(
            eval(&format!("{table}.{col_amount}.count()"), &rows, false),
            serde_json::json!(4)
        );
        assert_eq!(
            eval(
                &format!("{table}.{col_status}.unique().join(\", \")"),
                &rows,
                false
            ),
            serde_json::json!("Open, Done, Blocked")
        );
        assert_eq!(
            eval(
                &format!("{table}.filter(|r| r.{col_active}).{col_amount}.sum()"),
                &rows,
                false
            ),
            serde_json::json!(30)
        );
        assert_eq!(
            eval(&format!("old({table}).{col_amount}.sum()"), &rows, true),
            serde_json::json!(5)
        );
        assert_eq!(
            eval(&format!("added({table}).{col_amount}.sum()"), &rows, true),
            serde_json::json!(40)
        );
        assert_eq!(
            eval(&format!("{tasks}.checked.count(|c| c)"), &rows, false),
            serde_json::json!(2)
        );

        // Empty table sum returns exact zero of its type (`0` for int, `0.0` for float).
        let empty = serde_json::json!([]);
        assert_eq!(
            eval(&format!("{table}.{col_amount}.sum()"), &empty, false),
            serde_json::json!(0)
        );
        assert_eq!(
            eval(&format!("{table}.{col_price}.sum()"), &empty, false),
            serde_json::json!(0.0)
        );

        // FR-AUTO-074: `__column` charges `list.len()` against the expression limit.
        let many: Vec<Value> = (0..200)
            .map(|n| serde_json::json!({ col_amount: n }))
            .collect();
        let mut bindings = Bindings::values(
            [(table.clone(), Value::Array(many), table_ty.clone())],
            0,
            &Value::Null,
            (serde_json::json!({}), Type::Dict),
        )
        .unwrap();
        let ran = rewrite(&format!("{table}.{col_amount}"), &env, &catalog);
        let ast = engine::compile(&bindings, &ran.text).unwrap();
        engine::evaluate(&mut bindings, &ast).unwrap();
        assert!(
            engine::MAX_OPERATIONS - engine::operations_left() >= 200,
            "__column must charge list.len() operations"
        );

        // Span-map accuracy: a runtime error after a projection maps back to
        // the exact written position (`/` in `...sum() / 0`).
        let div_zero = format!("{table}.{col_amount}.sum() / 0");
        let ran = rewrite(&div_zero, &env, &catalog);
        let mut bindings = Bindings::values(
            [(table.clone(), rows, table_ty)],
            0,
            &Value::Null,
            (serde_json::json!({}), Type::Dict),
        )
        .unwrap();
        let ast = engine::compile_placed(&bindings, &ran.text).unwrap();
        let err = engine::evaluate_placed(&mut bindings, &ast).unwrap_err();
        let (line, col) = err.at.expect("runtime error has place");
        let rewritten_idx = rhai_index(&ran.text, line, col);
        let written_idx = ran.written_at(rewritten_idx);
        let slash = div_zero.chars().position(|c| c == '/').unwrap();
        assert_eq!(
            written_idx, slash,
            "error mapped to {written_idx}, expected {slash}"
        );
    }
}

#[cfg(test)]
mod plugin_tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::plugins::fixture;

    fn env() -> Env {
        BTreeMap::from([
            ("home".to_owned(), Type::Coordinates),
            ("status".to_owned(), Type::String),
        ])
    }

    fn checked(expression: &str) -> Checked {
        check_with(expression, &env(), None, &fixture())
    }

    fn messages(expression: &str) -> Vec<String> {
        checked(expression)
            .diagnostics
            .into_iter()
            .map(|diagnostic| diagnostic.message)
            .collect()
    }

    // FR-AUTO-130
    #[test]
    fn a_plugin_call_is_typed_by_the_catalog() {
        let found = checked("weather.current(home).temperature > 30");
        assert_eq!(found.diagnostics, []);
        assert_eq!(found.ty, Type::Boolean);
        assert_eq!(checked("weather.current(home).observed_at").ty, Type::Time);
        assert_eq!(
            checked("weather.forecast(home, 3).map(|day| day.high)").ty,
            Type::List {
                item: Some(Box::new(Type::Float))
            }
        );
        for clean in [
            "weather.current(#{ lat: 1.5, lng: 2 }).summary",
            "`${weather.current(home).summary}`",
            "weather.since(home, \"2026-12-01\") > 0.5",
        ] {
            assert_eq!(checked(clean).diagnostics, [], "{clean}");
        }
    }

    // FR-AUTO-130
    #[test]
    fn what_the_catalog_does_not_hold_or_take_is_a_problem_where_it_is() {
        for (expression, message) in [
            (
                "weather.current(status)",
                "‘weather.current’ takes a place; got text",
            ),
            (
                "weather.forecast(home)",
                "‘weather.forecast’ takes a place, a whole number; got a place",
            ),
            (
                "weather.current(home).wind",
                "This object has no ‘wind’; its fields are observed_at, summary, temperature",
            ),
            (
                "weather.now()",
                "The plugin ‘weather’ has no ‘now’; it has current, forecast, since",
            ),
            (
                "sky.now()",
                "‘sky’ is not a value of this automation, and no plugin is installed as ‘sky’",
            ),
            (
                "weather",
                "‘weather’ is a plugin: call one of its functions, as weather.function(…)",
            ),
            (
                "weather.current",
                "‘weather.current’ is a plugin's function: call it, as weather.current(…)",
            ),
        ] {
            assert_eq!(messages(expression), [message], "{expression}");
        }
        let found = checked("1 + weather.current(status).temperature");
        assert_eq!(
            (found.diagnostics[0].from, found.diagnostics[0].to),
            (4, 27)
        );
        // With no catalog, the writer is told no such plugin is installed.
        let found = check_with(
            "weather.current(home)",
            &env(),
            None,
            &PluginCatalog::default(),
        );
        assert_eq!(
            found.diagnostics[0].message,
            "‘weather’ is not a value of this automation, and no plugin is installed as ‘weather’"
        );
        // An alias is no value's name.
        let mut named = env();
        named.insert("weather".to_owned(), Type::String);
        let found = check_with("weather", &named, None, &fixture());
        assert_eq!(
            found.diagnostics[0].message,
            "‘weather’ is the name of a plugin: call this value something else"
        );
    }

    // FR-AUTO-131
    #[test]
    fn a_command_is_only_the_whole_value_of_a_call_action() {
        assert_eq!(
            messages("notes.add(status).id > 0"),
            ["‘notes.add’ acts: use it as a Call action"]
        );
        let catalog = fixture();
        let plugins = Plugins {
            catalog: &catalog,
            lenient: false,
        };
        let action = |expression: &str| -> Vec<String> {
            read(expression, &env(), None, plugins, true)
                .checked
                .diagnostics
                .into_iter()
                .map(|diagnostic| diagnostic.message)
                .collect()
        };
        assert_eq!(action("notes.add(status)"), Vec::<String>::new());
        assert_eq!(
            action("notes.add(weather.current(home).summary)"),
            Vec::<String>::new()
        );
        assert_eq!(
            action("weather.current(home)"),
            [
                "‘weather.current’ only reads: a Call action makes a command; read it in a value instead"
            ]
        );
        assert_eq!(action("status"), [ONE_COMMAND]);
        assert_eq!(
            action("notes.add(status).id"),
            ["‘notes.add’ acts: use it as a Call action", ONE_COMMAND]
        );
    }

    // FR-AUTO-021, FR-AUTO-137: read as stored, a plugin the catalog lacks
    // is no problem; the call is still found.
    #[test]
    fn leniently_a_plugin_the_catalog_lacks_is_no_problem() {
        let catalog = PluginCatalog::default();
        let plugins = Plugins {
            catalog: &catalog,
            lenient: true,
        };
        let found = read("sky.now(home).x > 1", &env(), None, plugins, false);
        assert_eq!(found.checked.diagnostics, []);
        let calls: Vec<(&str, &str, Option<PluginFunctionKind>)> = found
            .calls
            .iter()
            .map(|call| (call.alias.as_str(), call.function.as_str(), call.kind))
            .collect();
        assert_eq!(calls, [("sky", "now", None)]);
    }

    // DR-0073: what a run calls a plugin by is no name a writer writes.
    #[test]
    fn no_expression_names_what_a_run_calls_a_plugin_by() {
        for expression in [
            "__plugin(\"notes\", \"add\", [\"x\"])",
            "\"notes\".__plugin(\"add\", [\"x\"])",
            "__plugin(\"notes\", \"add\", [\"x\"]) == () || 1 % 2 == 0",
        ] {
            assert_eq!(messages(expression), [OWN_NAME], "{expression}");
        }
    }

    // FR-AUTO-189, DR-0073: a plugin's call read for truth is wrapped
    // around the call the run answers, whatever it gives: its answer may be
    // nothing.
    #[test]
    fn a_plugin_call_read_for_truth_is_wrapped() {
        let catalog = fixture();
        let run = |expression: &str| to_run_with(expression, &env(), &catalog);
        assert_eq!(checked("!weather.since(home, now)").diagnostics, []);
        assert_eq!(
            run("!weather.since(home, now)"),
            "!truthy(__plugin(\"weather\", \"since\", [home, now]))"
        );
        assert_eq!(
            run("if weather.forecast(home, 3) { 1 } else { 2 }"),
            "if truthy(__plugin(\"weather\", \"forecast\", [home, 3])) { 1 } else { 2 }"
        );
    }

    // FR-AUTO-135
    #[test]
    fn a_run_calls_a_plugin_by_the_call_it_answers() {
        let catalog = fixture();
        let run = |expression: &str| to_run_with(expression, &env(), &catalog);
        assert_eq!(
            run("weather.current(home).temperature > 30"),
            "__plugin(\"weather\", \"current\", [home]).temperature > 30"
        );
        assert_eq!(
            run("weather . forecast ( home, 3 ).len()"),
            "__plugin(\"weather\", \"forecast\", [ home, 3 ]).len()"
        );
        assert_eq!(
            run("notes.add(`${weather.current(home).summary}`)"),
            "__plugin(\"notes\", \"add\", [`${__plugin(\"weather\", \"current\", [home]).summary}`])"
        );
        assert_eq!(run("status.len()"), "status.len()");
        // One the catalog lacks too: the run fails at it.
        assert_eq!(run("sky.now()"), "__plugin(\"sky\", \"now\", [])");
    }
}
