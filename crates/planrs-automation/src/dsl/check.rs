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
pub(super) fn is_chip(name: &str) -> bool {
    value_chip(name).is_some() || column_chip(name).is_some() || plugin_chip(name).is_some()
}
const MISSING: &str = "This value is missing: it is no longer there, or not loaded here; \
                       pick it again with #";
pub(super) const TIME: &str = "time";
#[derive(Debug, Clone, Copy)]
pub(crate) struct Plugins<'a> {
    pub(crate) catalog: &'a PluginCatalog,
    pub(crate) lenient: bool,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PluginUse {
    pub(crate) installation_id: String,
    pub(crate) function: String,
    pub(crate) kind: Option<PluginFunctionKind>,
    from: usize,
    name_to: usize,
    to: usize,
}
#[derive(Debug, Clone)]
pub(crate) struct Read {
    pub(crate) checked: Checked,
    pub(crate) calls: Vec<PluginUse>,
}
pub(super) const OWN_NAME: &str = "Names starting with __ are the language's own";
const ONE_COMMAND: &str = "A Call action's value is one call of a plugin's command";
#[must_use]
pub fn check(expression: &str, env: &Env, expected: Option<&Type>) -> Checked {
    check_with(expression, env, expected, &crate::plugins::catalog())
}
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
#[must_use]
pub fn check_call(expression: &str, env: &Env) -> Checked {
    check_call_with(expression, env, &crate::plugins::catalog())
}
#[must_use]
pub fn check_call_with(expression: &str, env: &Env, catalog: &PluginCatalog) -> Checked {
    let plugins = Plugins {
        catalog,
        lenient: false,
    };
    read(expression, env, None, plugins, true).checked
}
pub(crate) fn read(
    expression: &str,
    env: &Env,
    expected: Option<&Type>,
    plugins: Plugins<'_>,
    action: bool,
) -> Read {
    read_in(expression, env, expected, plugins, action, None, None)
}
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
    if let Some((from, to)) = own_name(expression) {
        return only(diagnostic(from, to, Severity::Error, OWN_NAME), true);
    }
    let names: Vec<&str> = env.keys().map(String::as_str).chain([TIME]).collect();
    let Some(tree) = parse(expression) else {
        if action {
            return only(diagnostic(0, length, Severity::Error, ONE_COMMAND), false);
        }
        let compiled = engine::compile(&Bindings::names(names), expression);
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
    let plugin_names: Vec<String> = checker
        .calls
        .iter()
        .map(|call| super::document::plugin_name(&call.installation_id))
        .collect();
    let run = rewrite_in(expression, env, plugins.catalog, rule, item);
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
pub(super) fn type_of(expression: &str, env: &Env, catalog: &PluginCatalog) -> Typed {
    type_of_in(expression, env, catalog, None)
}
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
