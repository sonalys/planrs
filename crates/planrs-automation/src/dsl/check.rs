//! Types an expression against the names it may use, and says what is
//! wrong with it, by position.
//!
//! The DSL's own reader ([`super::parser`]) reads a subset of Rhai; the
//! expression is also compiled with the crate's engine, so what Rhai itself
//! refuses is reported too, and Rhai the reader does not read is still
//! accepted, untyped.

use super::parser::parse;
use super::scan::{column_chip, plugin_chip, value_chip};
use super::scope::{CHANGES, Rule, time_warnings};
use super::tokens::Chars;
use crate::dsl::{Checked, Diagnostic, Env, Severity, Type};
use crate::engine::{self, Bindings};
use crate::plugins::{PluginCatalog, PluginFunctionKind};

mod checker;
mod rewrite;
#[cfg(test)]
mod tests;
mod typing;

use checker::Checker;
use rewrite::rhai_error;

pub(super) use checker::{DURATION_ZERO, LIST_FUNCTIONS, NUMBER_ZERO};
pub(crate) use rewrite::{Rewrite, rewrite, rewrite_in};
pub use rewrite::{to_run, to_run_with};
pub(super) use typing::{Of, Typed, builtin, fits, fits_param, members, result};

const NOT_CHECKED: &str = "Not type-checked: this uses Rhai beyond what the checker reads";

/// Whether `name` is a chip, of a value, a column, or a plugin (DR-0070, DR-0095).
pub(super) fn is_chip(name: &str) -> bool {
    value_chip(name).is_some() || column_chip(name).is_some() || plugin_chip(name).is_some()
}

/// What a chip whose value the documents no longer hold is told
/// (FR-AUTO-112, DR-0070).
const MISSING: &str = "This value is missing: it is no longer there, or not loaded here; \
                       pick it again with #";

/// The name of Go's `time` package, always in scope.
pub(super) const TIME: &str = "time";

/// What the checker knows of plugins (DR-0073): the catalog, and whether an
/// alias or a function it lacks is no problem (`lenient`: a stored
/// automation read while its plugin is off; the run then fails at the
/// call, FR-AUTO-137), the call giving a value not known.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Plugins<'a> {
    pub(crate) catalog: &'a PluginCatalog,
    pub(crate) lenient: bool,
}

/// One plugin call an expression makes, `<plugin id="<uuid>"/>.function(…)` (DR-0073, DR-0095).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PluginUse {
    pub(crate) installation_id: String,
    pub(crate) function: String,
    /// What the catalog holds it as; none when it lacks it.
    pub(crate) kind: Option<PluginFunctionKind>,
    /// Where it is, in UTF-16 code units: from its plugin node, past its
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

/// What no expression may name: the language's own names, `__plugin`
/// among them (DR-0073).
pub(super) const OWN_NAME: &str = "Names starting with __ are the language's own";

/// What a Call action's value must be (FR-AUTO-131).
const ONE_COMMAND: &str = "A Call action's value is one call of a plugin's command";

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

/// [`read_rule`], returning plugin calls alongside diagnostics.
pub(crate) fn read_rule_with_calls(
    expression: &str,
    env: &Env,
    expected: Option<&Type>,
    plugins: Plugins<'_>,
    action: bool,
    rule: &Rule,
    item: Option<&str>,
) -> Read {
    read_in(expression, env, expected, plugins, action, Some(rule), item)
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
    // Generated plugin chip names (`v_plugin_<uuid>`) remain bound in case a
    // partial expression was not rewritten.
    let plugin_names: Vec<String> = checker
        .calls
        .iter()
        .map(|call| super::document::plugin_name(&call.installation_id))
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
                .chain(plugin_names.iter().map(String::as_str))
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
