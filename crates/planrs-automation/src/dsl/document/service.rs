//! Checking, completing, and running expression documents (DR-0074
//! decisions 7 and 9).

use std::collections::HashSet;
use std::ops::Range;

use planrs_richtext::expression::{Expression, Part, Piece, ValueNode};

use super::super::check::{Plugins, Rewrite, check_with, read_rule, rewrite};
use super::super::complete::{complete_rule_with_labels, complete_with_labels};
use super::super::header::placed;
use super::super::places::rhai_index;
use super::super::scan::{Place, column_chip, place, plugin_chip, value_chip};
use super::super::scope::{Parts, Rule, called, unread};
use super::super::tokens::Chars;
use super::{
    Generated, Labels, generate, labelled, labelled_diagnostics, with_catalog_labels, within_limits,
};
use crate::dsl::{Completion, CompletionKind, Diagnostic, Env, Severity, Type};
use crate::engine::{self, Bindings, Placed};
use crate::plugins::PluginCatalog;

/// The values a document reads (DR-0074 decision 9, `FR-AUTO-218`): its
/// `value` nodes, each once, in the order they first appear, a value read
/// as the change's (`of`) counted as the value it is of.
#[must_use]
pub fn values(document: &Expression) -> Vec<ValueNode> {
    let mut seen = HashSet::new();
    let mut values = Vec::new();
    let mut note = |value: &ValueNode| {
        let value = ValueNode {
            of: None,
            ..value.clone()
        };
        if seen.insert(value.clone()) {
            values.push(value);
        }
    };
    let mut pieces = |pieces: &[Piece]| {
        for piece in pieces {
            if let Piece::Value(value) = piece {
                note(value);
            }
        }
    };
    match document {
        Expression::Code(code) => pieces(code),
        Expression::Template(parts) => {
            for part in parts {
                match part {
                    Part::Value(value) => pieces(&[Piece::Value(value.clone())]),
                    Part::Code(code) => pieces(code),
                    Part::Text(_) | Part::Item(_) => {}
                }
            }
        }
    }
    values
}

/// What checking a document found (DR-0074 decision 9), every place a
/// range of its positions (decision 3).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocumentCheck {
    /// The type the document gives; anything when not known.
    pub ty: Type,
    /// Whether the checker read all of its Rhai.
    pub understood: bool,
    /// The limits', the two-way check's, and the checker's problems, in
    /// positions, in order.
    pub diagnostics: Vec<Diagnostic>,
    /// The values it reads ([`values`]).
    pub values: Vec<ValueNode>,
}

/// Whether two ranges of positions share a position, or are one place.
fn overlaps(a: &Range<usize>, b: &Range<usize>) -> bool {
    a.start < b.end && b.start < a.end || a == b
}

/// Checks a document (DR-0074 decision 9): its limits first, counted on
/// it, then its Rhai, generated in the For each whose item is named
/// `item` or outside one, by the two-way check of its nodes and by the
/// checker against `env` (each value by its generated name, as DR-0070
/// names it) and the type it must give, with the plugins of `catalog`.
/// Each problem is told in positions; a missing value at its node
/// (`FR-AUTO-123`). Where the two-way check finds a problem, what the
/// checker says of the same place is left out: it would tell the same
/// fault twice.
#[must_use]
pub fn check_document(
    document: &Expression,
    item: Option<&str>,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
) -> DocumentCheck {
    let plugins = Plugins {
        catalog,
        lenient: false,
    };
    check_in(document, item, env, expected, plugins, false, None)
}

/// [`check_document`] for an expression of a rule (DR-0071 decision 4,
/// package T1), its body read in `rule` ([`Rule`], from its header,
/// [`crate::dsl::header::Header::rule`], or [`crate::dsl::scope::FORMULA`]): the
/// change's functions by its scope (`FR-AUTO-162`–`FR-AUTO-168`), on the
/// checker's tree and, where the checker does not read the Rhai, on the
/// document's nodes; a schedule refused (`FR-AUTO-157`); the time
/// warnings (`FR-AUTO-200`, `FR-AUTO-201`). Every problem in positions.
#[must_use]
pub fn check_rule_document(
    document: &Expression,
    item: Option<&str>,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
    rule: &Rule,
) -> DocumentCheck {
    let plugins = Plugins {
        catalog,
        lenient: false,
    };
    check_in(document, item, env, expected, plugins, false, Some(rule))
}

/// [`check_rule_document`] with explicit `plugins` leniency and Call-action
/// flag (`FR-AUTO-131`, `FR-AUTO-021`).
pub(crate) fn check_rule_document_in(
    document: &Expression,
    item: Option<&str>,
    env: &Env,
    expected: Option<&Type>,
    plugins: Plugins<'_>,
    call: bool,
    rule: &Rule,
) -> DocumentCheck {
    check_in(document, item, env, expected, plugins, call, Some(rule))
}

/// [`check_rule_document`], each message of its final problems naming
/// values and columns as the writer knows them (`labels`, DR-0074
/// decision 9, decision 7 of its delivery plan).
#[must_use]
pub fn check_rule_document_with(
    document: &Expression,
    (item, env, expected): (Option<&str>, &Env, Option<&Type>),
    catalog: &PluginCatalog,
    rule: &Rule,
    labels: &Labels,
) -> DocumentCheck {
    let checked = check_rule_document(document, item, env, expected, catalog, rule);
    let labels = with_catalog_labels(labels, catalog);
    DocumentCheck {
        diagnostics: labelled_diagnostics(checked.diagnostics, &labels),
        ..checked
    }
}

/// [`check_rule_document_with`] for a Call action's value (`FR-AUTO-131`):
/// one call of a plugin's command, in `rule`'s scope.
#[must_use]
pub fn check_rule_call_document_with(
    document: &Expression,
    (item, env): (Option<&str>, &Env),
    catalog: &PluginCatalog,
    rule: &Rule,
    labels: &Labels,
) -> DocumentCheck {
    let plugins = Plugins {
        catalog,
        lenient: false,
    };
    let checked = check_in(document, item, env, None, plugins, true, Some(rule));
    let labels = with_catalog_labels(labels, catalog);
    DocumentCheck {
        diagnostics: labelled_diagnostics(checked.diagnostics, &labels),
        ..checked
    }
}

/// [`check_document`], in `rule` when given.
fn check_in(
    document: &Expression,
    item: Option<&str>,
    env: &Env,
    expected: Option<&Type>,
    plugins: Plugins<'_>,
    call: bool,
    rule: Option<&Rule>,
) -> DocumentCheck {
    if let Err(limit) = within_limits(document) {
        // Nothing past the limits is read, its values included.
        return DocumentCheck {
            ty: Type::Any,
            understood: false,
            diagnostics: vec![Diagnostic {
                from: 0,
                to: 0,
                severity: Severity::Error,
                message: limit.message(),
            }],
            values: Vec::new(),
        };
    }
    let values = values(document);
    let generated = generate(document, item);
    let mut diagnostics: Vec<Diagnostic> = generated
        .problems_in(rule.is_some())
        .into_iter()
        .map(|problem| Diagnostic {
            from: problem.from,
            to: problem.to,
            severity: Severity::Error,
            message: problem.kind.message(),
        })
        .collect();
    let checked = match rule {
        None => check_with(&generated.rhai, env, expected, plugins.catalog),
        Some(rule) => {
            let checked = read_rule(&generated.rhai, env, expected, plugins, call, rule, item);
            // What the scope rule says where the checker does not read the
            // Rhai, and a schedule wherever it is called.
            let mut found = called(&generated.rhai);
            if !checked.understood {
                found.extend(unread(&generated, env, rule));
            }
            let known = diagnostics.clone();
            diagnostics.extend(placed(&generated, found, &known));
            checked
        }
    };
    let faulty: Vec<Range<usize>> = diagnostics
        .iter()
        .map(|diagnostic| diagnostic.from..diagnostic.to)
        .collect();
    for diagnostic in checked.diagnostics {
        let at = generated.positions(diagnostic.from..diagnostic.to);
        if faulty.iter().any(|fault| overlaps(fault, &at)) {
            continue;
        }
        diagnostics.push(Diagnostic {
            from: at.start,
            to: at.end,
            ..diagnostic
        });
    }
    diagnostics.sort_by_key(|diagnostic| (diagnostic.from, diagnostic.to));
    DocumentCheck {
        ty: checked.ty,
        understood: checked.understood,
        diagnostics,
        values,
    }
}

/// Where a caret is in a document (DR-0074 decision 7): what a `#` or an
/// `@` typed there can pick.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaretPlace {
    /// In code: a value, a column, a user, or an item's field can be
    /// picked, and names are completed.
    Code,
    /// In a text value's text: a value or an item's field can be picked.
    Template,
    /// In a string, a template's text, or a comment of code: nothing is
    /// read there (`FR-AUTO-212`), so nothing is picked.
    Text,
}

impl CaretPlace {
    /// Its name in the field's JSON.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Code => "code",
            Self::Template => "template",
            Self::Text => "text",
        }
    }
}

/// What can be written at a caret of a document.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocumentCompletions {
    pub place: CaretPlace,
    /// Each replacing its `from..to`, in positions.
    pub completions: Vec<Completion>,
}

/// What can be written at `position` of a document (DR-0074 decision 7),
/// read in the For each whose item is named `item` or outside one: where
/// the caret is, and, in code, the completer's offers for the Rhai there
/// against `env` and the type expected, each range in positions. Its
/// limits are counted first: past them nothing is read, and nothing is
/// offered or picked (the place is [`CaretPlace::Text`]).
#[must_use]
pub fn complete_document(
    document: &Expression,
    item: Option<&str>,
    position: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
) -> DocumentCompletions {
    complete_in(
        document,
        item,
        position,
        env,
        expected,
        catalog,
        None,
        &Labels::new(),
    )
}

/// [`complete_document`] with display labels (`FR-AUTO-228`), so dot-completion
/// after `#Table.` offers labelled table columns.
#[must_use]
pub fn complete_document_with(
    document: &Expression,
    item: Option<&str>,
    position: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
    labels: &Labels,
) -> DocumentCompletions {
    complete_in(
        document, item, position, env, expected, catalog, None, labels,
    )
}

/// What can be written at `position` of a rule's header (DR-0071, DR-0074
/// package P3, `FR-AUTO-226`): after a value and a `.`, the events its kind has
/// (`FR-AUTO-156`): `changed`; `added` and `removed` of a list, a table, or
/// a dictionary; a checklist entry's or a table row's field, to name its
/// `.changed`; after such a field, its `changed`; each matched against
/// what is typed as the writer reads it (`labels`: a column by its name).
/// Anywhere else, what [`complete_document`] offers. Each range in
/// positions.
#[must_use]
pub fn complete_header_document(
    document: &Expression,
    position: usize,
    env: &Env,
    catalog: &PluginCatalog,
    labels: &Labels,
) -> DocumentCompletions {
    let plain = complete_document_with(document, None, position, env, None, catalog, labels);
    if plain.place != CaretPlace::Code {
        return plain;
    }
    let generated = generate(document, None);
    let units: Vec<u16> = generated.rhai.encode_utf16().collect();
    let before = String::from_utf16_lossy(units.get(..generated.rhai_at(position)).unwrap_or(&[]));
    let is_name = |c: char| c.is_ascii_alphanumeric() || c == '_';
    // The word being typed, after a `.`.
    let word_start = before.trim_end_matches(is_name).len();
    let (head, word) = before.split_at(word_start);
    let Some(head) = head.strip_suffix('.') else {
        return plain;
    };
    // What stands before the `.`: a value chip, or a value chip's field/column
    // (FR-AUTO-226: check `value_chip(last)` so `v_col_<id>` is recognized as a
    // column field rather than a top-level value chip).
    let last_start = head.trim_end_matches(is_name).len();
    let (rest, last) = head.split_at(last_start);
    // FR-AUTO-275 (DR-0095): after `<plugin id="..."/>.`, offer that plugin's
    // declared triggers.
    if !rest.ends_with('.')
        && let Some(installation_id) = plugin_chip(last)
        && let Some(plugin) = catalog.plugin(&installation_id)
    {
        let word_units = word.encode_utf16().count();
        let from = position.saturating_sub(word_units);
        let word_lower = word.to_lowercase();
        let completions = plugin
            .triggers
            .iter()
            .filter(|trigger| trigger.name.to_lowercase().starts_with(&word_lower))
            .map(|trigger| Completion {
                label: trigger.name.clone(),
                kind: CompletionKind::Field,
                detail: "plugin trigger".to_owned(),
                info: if trigger.about.is_empty() {
                    format!("A trigger emitted by {}.", plugin.name)
                } else {
                    trigger.about.clone()
                },
                insert: trigger.name.clone(),
                from,
                to: position,
            })
            .collect();
        return DocumentCompletions {
            place: CaretPlace::Code,
            completions,
        };
    }
    let (base, field) = if value_chip(last).is_some() {
        (last, None)
    } else if let Some(rest) = rest.strip_suffix('.') {
        (&rest[rest.trim_end_matches(is_name).len()..], Some(last))
    } else {
        return plain;
    };
    let Some(ty) = value_chip(base).and_then(|_| env.get(base)) else {
        return plain;
    };
    let parts = Parts::of(ty);
    let mut offers: Vec<(String, CompletionKind, &str, &str)> = Vec::new();
    let event = |name: &str, info: &'static str| {
        (name.to_owned(), CompletionKind::Keyword, "an event", info)
    };
    match field {
        Some(field) if parts == Parts::Entries => {
            let valid_field = match ty {
                Type::List { item: Some(item) } => match item.as_ref() {
                    Type::Record { fields } => fields.contains_key(field),
                    _ => false,
                },
                Type::Any => true,
                _ => false,
            };
            if !valid_field {
                return plain;
            }
            offers.push(event(
                "changed",
                "Runs when this field of an entry or row changes.",
            ));
        }
        Some(_) => return plain,
        None => {
            if super::super::header::is_comments_type(ty) {
                for (name, info) in [
                    ("comment_added", "Runs when a top-level comment is added."),
                    ("reply_added", "Runs when a reply is added to a comment."),
                    (
                        "reaction_added",
                        "Runs when a reaction, like, or dislike is added to a comment.",
                    ),
                    (
                        "reaction_removed",
                        "Runs when a reaction, like, or dislike is removed from a comment.",
                    ),
                    ("like_added", "Runs when a like is added to a comment."),
                    (
                        "like_removed",
                        "Runs when a like is removed from a comment.",
                    ),
                    (
                        "dislike_added",
                        "Runs when a dislike is added to a comment.",
                    ),
                    (
                        "dislike_removed",
                        "Runs when a dislike is removed from a comment.",
                    ),
                ] {
                    offers.push(event(name, info));
                }
            } else if super::super::header::is_poll_type(ty) {
                for (name, info) in [
                    ("vote_added", "Runs when a vote is added to a poll option."),
                    (
                        "vote_removed",
                        "Runs when a vote is removed from a poll option.",
                    ),
                    ("closed", "Runs when the poll is manually closed."),
                    (
                        "deadline",
                        "Runs once on the server when the poll's deadline expires.",
                    ),
                ] {
                    offers.push(event(name, info));
                }
            }
            offers.push(event("changed", "Runs when it changes."));
            if parts != Parts::Single {
                offers.push(event("added", "Runs when something is added to it."));
                offers.push(event("removed", "Runs when something is removed from it."));
            }
            if let Type::List { item: Some(item) } = ty
                && let Type::Record { fields } = item.as_ref()
            {
                for name in fields.keys() {
                    if column_chip(name).is_some() && labels.get(name).is_none_or(String::is_empty)
                    {
                        continue;
                    }
                    offers.push((
                        name.clone(),
                        CompletionKind::Field,
                        "a field",
                        "Its .changed runs when this field of an entry or row changes.",
                    ));
                }
            }
        }
    }
    let word_units = word.encode_utf16().count();
    let from = position.saturating_sub(word_units);
    let dot_from = from.saturating_sub(1);
    DocumentCompletions {
        place: CaretPlace::Code,
        completions: offers
            .into_iter()
            // Matched as the writer reads it: a table's column by its name.
            .map(|(name, kind, detail, info)| (labelled(&name, labels), name, kind, detail, info))
            .filter(|(label, ..)| label.to_lowercase().starts_with(&word.to_lowercase()))
            .map(|(label, name, kind, detail, info)| {
                let is_column = column_chip(&name).is_some();
                Completion {
                    label,
                    kind,
                    detail: detail.to_owned(),
                    info: info.to_owned(),
                    insert: if is_column { format!(".{name}") } else { name },
                    from: if is_column { dot_from } else { from },
                    to: position,
                }
            })
            .collect(),
    }
}

/// [`complete_document`] for an expression of a rule (DR-0071,
/// `FR-AUTO-170`): `old(`, `added(`, `removed(`, and `edited(` offered only
/// where `rule`'s scope holds them, each only for a value with that part.
#[must_use]
pub fn complete_rule_document(
    document: &Expression,
    item: Option<&str>,
    position: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
    rule: &Rule,
) -> DocumentCompletions {
    complete_in(
        document,
        item,
        position,
        env,
        expected,
        catalog,
        Some(rule),
        &Labels::new(),
    )
}

/// [`complete_rule_document`] with display labels (`FR-AUTO-228`).
#[must_use]
#[expect(
    clippy::too_many_arguments,
    reason = "mirrors complete_rule_document with display labels"
)]
pub fn complete_rule_document_with(
    document: &Expression,
    item: Option<&str>,
    position: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
    rule: &Rule,
    labels: &Labels,
) -> DocumentCompletions {
    complete_in(
        document,
        item,
        position,
        env,
        expected,
        catalog,
        Some(rule),
        labels,
    )
}

/// [`complete_document`], in `rule` when given.
#[expect(
    clippy::too_many_arguments,
    reason = "shared document completion core taking rule and labels"
)]
fn complete_in(
    document: &Expression,
    item: Option<&str>,
    position: usize,
    env: &Env,
    expected: Option<&Type>,
    catalog: &PluginCatalog,
    rule: Option<&Rule>,
    labels: &Labels,
) -> DocumentCompletions {
    if within_limits(document).is_err() {
        return DocumentCompletions {
            place: CaretPlace::Text,
            completions: Vec::new(),
        };
    }
    let generated = generate(document, item);
    let at = generated.rhai_at(position);
    let template = matches!(document, Expression::Template(_));
    let place = if template && !generated.in_code(at) {
        CaretPlace::Template
    } else {
        let chars = Chars::new(&generated.rhai);
        let before: String = chars
            .chars
            .get(..chars.index(at).min(chars.chars.len()))
            .unwrap_or_default()
            .iter()
            .collect();
        match place(&Chars::new(&before)) {
            Place::Text => CaretPlace::Text,
            Place::Code | Place::Interpolation { .. } => CaretPlace::Code,
        }
    };
    let completions = if place == CaretPlace::Code {
        match rule {
            None => complete_with_labels(&generated.rhai, at, env, expected, catalog, labels),
            Some(rule) => {
                complete_rule_with_labels(&generated.rhai, at, env, expected, catalog, rule, labels)
            }
        }
        .into_iter()
        .map(|completion| {
            let at = generated.positions(completion.from..completion.to);
            Completion {
                from: at.start,
                to: at.end,
                ..completion
            }
        })
        .collect()
    } else {
        Vec::new()
    };
    DocumentCompletions { place, completions }
}

/// A run's failure, at its place in the document (DR-0074 decision 9,
/// `FR-AUTO-174`): Rhai's message without its place, and the positions it
/// comes from; none when Rhai gives no place.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunError {
    pub message: String,
    pub positions: Option<Range<usize>>,
}

impl Generated {
    /// The positions a place Rhai gives in `ran` (the text a run compiled
    /// for this Rhai: `to_run`'s rewrite of it) comes from, in decision
    /// 9's four steps, each its own unit: Rhai's line and column to a
    /// character of the text compiled, as Rhai's tokenizer counts them
    /// ([`rhai_index`]); `to_run`'s edits back to a character of the
    /// generated Rhai (`Rewrite::written_at`), which counts characters, so
    /// it comes before the next step; that character to UTF-16 units
    /// (`Chars`); and the span map to positions ([`Self::positions`]).
    pub(crate) fn run_positions(&self, ran: &Rewrite, line: usize, column: usize) -> Range<usize> {
        let index = rhai_index(&ran.text, line, column);
        let written = ran.written_at(index);
        let chars = Chars::new(&self.rhai);
        self.positions(chars.offset(written)..chars.offset(written + 1))
    }
}

/// Runs a document as a run runs an expression (DR-0074 decision 9), in
/// the For each whose item is named `item` or outside one: each of
/// `values` bound by its generated name (DR-0070's, as [`super::value_name`]
/// gives it) to its value read as its type, `now` (milliseconds since the
/// Unix epoch) as `now` and `today`, `trigger` as the change that fired
/// it, with the plugins of `catalog` and the run's budget. A document past
/// its limits, or whose nodes and Rhai disagree, is not run: half of it
/// would be read (`FR-AUTO-002`).
///
/// # Errors
///
/// [`RunError`], with its positions: the first limit or problem of a
/// document not run, Rhai's refusal, or the run's error.
pub fn run_document(
    document: &Expression,
    item: Option<&str>,
    values: &[(String, serde_json::Value, Type)],
    now: i64,
    trigger: &serde_json::Value,
    catalog: &PluginCatalog,
) -> Result<serde_json::Value, RunError> {
    if let Err(limit) = within_limits(document) {
        return Err(RunError {
            message: limit.message(),
            positions: None,
        });
    }
    let generated = generate(document, item);
    if let Some(problem) = generated.problems().first() {
        return Err(RunError {
            message: problem.kind.message(),
            positions: Some(problem.from..problem.to),
        });
    }
    let env: Env = values
        .iter()
        .map(|(name, _, ty)| (name.clone(), ty.clone()))
        .collect();
    let mut bindings = Bindings::values(
        values.iter().cloned(),
        now,
        trigger,
        (
            serde_json::Value::Object(serde_json::Map::new()),
            Type::Dict,
        ),
    )
    .map_err(|message| RunError {
        message,
        positions: None,
    })?;
    engine::run_budget(|| run_generated(&generated, &env, catalog, &mut bindings))
}

/// Runs a document's Rhai as a run does (DR-0074 decision 9): `to_run`'s
/// rewrite of it against `env` and `catalog` compiled and evaluated with
/// `bindings`, a refusal or an error placed on the document.
///
/// # Errors
///
/// [`RunError`]: Rhai's refusal or the run's error, with its positions.
fn run_generated(
    generated: &Generated,
    env: &Env,
    catalog: &PluginCatalog,
    bindings: &mut Bindings,
) -> Result<serde_json::Value, RunError> {
    let ran = rewrite(&generated.rhai, env, catalog);
    let placed = |error: Placed| RunError {
        message: error.message,
        positions: error
            .at
            .map(|(line, column)| generated.run_positions(&ran, line, column)),
    };
    let ast = engine::compile_placed(bindings, &ran.text).map_err(placed)?;
    engine::evaluate_placed(bindings, &ast).map_err(placed)
}
