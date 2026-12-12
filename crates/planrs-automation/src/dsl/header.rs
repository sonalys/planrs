//! A rule's header (DR-0071 decision 2, package T1): its events, read from
//! the Rhai its document generates (DR-0074), on the checker's own reader.
//!
//! ```text
//! header   := event ("," event)*                     at most 8, counted once each
//! event    := CHIP ".changed"                         any change of the value
//!           | CHIP "." FIELD ".changed"               that field of any entry or row
//!           | CHIP ("." KEY)+ ".changed"              a value inside a dictionary
//!           | CHIP ".added" | CHIP ".removed"         entries, rows, items, or keys
//!           | "schedule(" STRING ("," ZONE)? ")"      a cron pattern (DR-0064)
//!           | "every(" DURATION ("," ZONE)? ")"       an interval on the clock
//!           | "at(" STRING ("," ZONE)? ")"            "2026-12-24 10:00", once
//! FIELD    := "checked" | "label" | COLUMN            a checklist's field, a table's column chip
//! KEY      := NAME                                    a dictionary property's key
//! DURATION := (INT "*")? "time." ("minute" | "hour" | "day" | "week")
//!           | "time.duration(" STRING ")"             whole minutes, 1 to 525,600
//! ZONE     := STRING                                  an IANA name; UTC when left out
//! ```
//!
//! A chip is DR-0070's name of ids, which a `value` node generates. An
//! event names a value of the automation's own page only
//! (`FR-AUTO-155`); what a value's kind has decides its events
//! (`FR-AUTO-156`): a checklist or a table (a list of objects) has its
//! entries' or rows' fields and `.added` and `.removed`, a list or a
//! dictionary property `.added` and `.removed` (a dictionary also its
//! keys), and a single value only `.changed`. The value's type is the one
//! the checker is given for its chip ([`Env`]); a chip it lacks is a
//! missing value (`FR-AUTO-123`).
//!
//! [`read_header`] reads generated Rhai, its problems in its UTF-16 units;
//! [`check_header`] reads a document, its problems in the document's
//! positions (DR-0074 decision 3), through the span map, after the limits
//! and the two-way check.

use std::collections::BTreeMap;
use std::ops::Range;

use planrs_richtext::expression::{Expression, Piece};

use super::check::{Plugins, is_chip};
use super::document::{Generated, generate, within_limits};
use super::parser::{Expr, Kind, parse};
use super::scan::{column_chip, plugin_chip, value_chip};
use super::scope::{Parts, Rule};
use super::times::parse_duration;
use crate::analysis::is_identifier;
use crate::dsl::{Diagnostic, Env, Severity, Type};
use crate::model::{BlockEventKind, poll_deadline_payload_type};
use crate::plugins::PluginCatalog;
use crate::schedule::{AT_FORMAT, MAX_SCHEDULE_MINUTES, MIN_SCHEDULE_MINUTES, Schedule};

/// How many events a header holds at most, each counted once
/// (`FR-AUTO-152`).
pub const MAX_EVENTS: usize = 8;

/// The minutes of a day, which an interval shorter than one must divide
/// and one longer must be a whole number of (`FR-AUTO-178`).
const DAY_MINUTES: u32 = 1_440;

/// One event of a header.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// The value reads otherwise: all of it, one field of its entries or
    /// rows (`checked`, `label`, or a column chip), or the value inside a
    /// dictionary at its keys.
    Changed {
        value: String,
        field: Option<String>,
        keys: Vec<String>,
    },
    /// The value gained entries, rows, items, or keys.
    Added { value: String },
    /// The value lost entries, rows, items, or keys.
    Removed { value: String },
    /// A schedule.
    Schedule(Timing),
    /// A trigger emitted by a plugin's persistent background activity
    /// (`DR-0093`, `DR-0095`, `FR-AUTO-275`, `FR-AUTO-280`).
    Plugin {
        installation_id: String,
        trigger: String,
        /// Generated Rhai expressions for each declared trigger input
        /// parameter, in parameter order (`FR-AUTO-280`).
        args: Vec<String>,
    },
    /// A domain event on an own-page `comments` or `poll` block (`DR-0102`).
    BlockEvent {
        value: String,
        event: BlockEventKind,
    },
    /// A poll block's deadline arriving on the server (`DR-0102`, `FR-AUTO-306`).
    PollDeadline { value: String },
}

impl Event {
    /// The value (its generated name) an event of a value is on; none for
    /// a schedule, plugin trigger, or server poll deadline.
    #[must_use]
    pub fn value(&self) -> Option<&str> {
        match self {
            Self::Changed { value, .. }
            | Self::Added { value }
            | Self::Removed { value }
            | Self::BlockEvent { value, .. } => Some(value),
            Self::Schedule(_) | Self::Plugin { .. } | Self::PollDeadline { .. } => None,
        }
    }

    /// Typed `trigger` payload schema emitted by this event, when it carries
    /// one (`DR-0093`, `DR-0102`).
    fn payload_type(&self, plugins: Plugins<'_>) -> Option<Type> {
        match self {
            Self::Plugin {
                installation_id,
                trigger,
                ..
            } => Some(
                plugins
                    .catalog
                    .trigger(installation_id, trigger)
                    .map_or(Type::Dict, |found| found.payload.clone()),
            ),
            Self::BlockEvent { event, .. } => Some(event.payload_type()),
            Self::PollDeadline { .. } => Some(poll_deadline_payload_type()),
            Self::Changed { .. }
            | Self::Added { .. }
            | Self::Removed { .. }
            | Self::Schedule(_) => None,
        }
    }
}

/// Whether `ty` is the resolved `Type` of an own-page `comments` block
/// (`DR-0102`, `FR-AUTO-300`).
#[must_use]
pub(crate) fn is_comments_type(ty: &Type) -> bool {
    matches!(
        ty,
        Type::List { item: Some(item) }
            if matches!(
                item.as_ref(),
                Type::Record { fields }
                    if fields.contains_key("reply_to")
                        && fields.contains_key("reactions")
                        && fields.contains_key("likes")
                        && fields.contains_key("dislikes")
            )
    )
}

/// Whether `ty` is the resolved `Type` of an own-page `poll` block
/// (`DR-0102`, `FR-AUTO-303`).
#[must_use]
pub(crate) fn is_poll_type(ty: &Type) -> bool {
    matches!(
        ty,
        Type::Record { fields }
            if fields.contains_key("question")
                && fields.contains_key("closed")
                && fields.contains_key("options")
                && fields.contains_key("total_votes")
    )
}

/// When a schedule of a header is due, and the zone it is read in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Timing {
    pub when: When,
    /// The IANA zone it names; none for UTC, left out (`FR-AUTO-176`).
    pub zone: Option<String>,
}

/// What a schedule names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum When {
    /// A five-field cron pattern (DR-0064).
    Cron(String),
    /// Every so many minutes on the clock of the zone (`FR-AUTO-177`).
    Every(u32),
    /// Once, at a local date and time ([`AT_FORMAT`]).
    At(String),
}

impl Timing {
    /// Whether it is read in a zone other than UTC (`FR-AUTO-201`).
    #[must_use]
    pub fn zoned(&self) -> bool {
        self.zone.as_deref().is_some_and(|zone| zone != "UTC")
    }
}

/// A header, read: its distinct events, in the order written.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Header {
    pub events: Vec<Event>,
}

impl Header {
    /// The value every event is on, when there is one: its scope
    /// (DR-0071 decision 4); none when it names two values or a schedule.
    #[must_use]
    pub fn scope(&self) -> Option<&str> {
        let mut values = self.events.iter().map(Event::value);
        let first = values.next()??;
        values.all(|value| value == Some(first)).then_some(first)
    }

    /// Whether a schedule is among its events.
    #[must_use]
    pub fn has_schedule(&self) -> bool {
        self.events
            .iter()
            .any(|event| matches!(event, Event::Schedule(_)))
    }

    /// Whether a plugin trigger is among its events (`FR-AUTO-275`).
    #[must_use]
    pub fn has_plugin_trigger(&self) -> bool {
        self.events
            .iter()
            .any(|event| matches!(event, Event::Plugin { .. }))
    }

    /// Whether a server poll-deadline trigger is among its events (`FR-AUTO-306`).
    #[must_use]
    pub fn has_poll_deadline(&self) -> bool {
        self.events
            .iter()
            .any(|event| matches!(event, Event::PollDeadline { .. }))
    }

    /// Whether a server-only event (schedule, plugin trigger, or poll deadline)
    /// is among its events (`FR-AUTO-275`, `FR-AUTO-306`).
    #[must_use]
    pub fn has_server_trigger(&self) -> bool {
        self.has_schedule() || self.has_plugin_trigger() || self.has_poll_deadline()
    }

    /// Common payload type across all events in this header when every event
    /// emits a typed `trigger` payload (plugin triggers, comments/poll block
    /// events, and poll deadlines; `FR-AUTO-276`, `FR-AUTO-308`).
    fn common_payload(&self, plugins: Plugins<'_>) -> Option<Type> {
        if self.events.is_empty() {
            return None;
        }
        let mut common: Option<BTreeMap<String, Type>> = None;
        for event in &self.events {
            let payload = event.payload_type(plugins)?;
            let Type::Record { fields } = payload else {
                return Some(Type::Dict);
            };
            match &mut common {
                None => common = Some(fields),
                Some(shared) => {
                    shared.retain(|key, ty| fields.get(key) == Some(ty));
                }
            }
        }
        Some(common.map_or(Type::Dict, |fields| Type::Record { fields }))
    }

    /// The rule its body is checked in (DR-0071 decision 4, DR-0093, DR-0102):
    /// its scope, whether it holds a schedule/plugin/poll-deadline trigger,
    /// whether one is in a zone other than UTC, and its typed `trigger`
    /// payload when every event emits one.
    #[must_use]
    pub(crate) fn rule_with(&self, plugins: Plugins<'_>) -> Rule {
        let plugin_triggers: Vec<(String, String)> = self
            .events
            .iter()
            .filter_map(|event| match event {
                Event::Plugin {
                    installation_id,
                    trigger,
                    ..
                } => Some((installation_id.clone(), trigger.clone())),
                _ => None,
            })
            .collect();
        Rule {
            scope: self.scope().map(str::to_owned),
            schedule: self.has_schedule(),
            server: self.has_server_trigger(),
            zoned: self
                .events
                .iter()
                .any(|event| matches!(event, Event::Schedule(timing) if timing.zoned())),
            item: None,
            formula: false,
            trigger_payload: self.common_payload(plugins),
            plugin_triggers,
        }
    }

    /// The rule its body is checked in, resolving plugin trigger payload types
    /// against `catalog`.
    #[must_use]
    pub fn rule_in(&self, catalog: &PluginCatalog) -> Rule {
        self.rule_with(Plugins {
            catalog,
            lenient: false,
        })
    }

    /// The rule its body is checked in (DR-0071 decision 4), using the global
    /// plugin catalog (`crate::plugins::catalog()`).
    #[must_use]
    pub fn rule(&self) -> Rule {
        let catalog = crate::plugins::catalog();
        self.rule_with(Plugins {
            catalog: &catalog,
            lenient: true,
        })
    }
}

/// What a header is read with: the values' types by their generated
/// names, the automation's page, the clock (ms since the epoch) an
/// `at` is compared with (`FR-AUTO-180`), and the plugin catalog for plugin
/// triggers (`FR-AUTO-275`).
#[derive(Clone, Copy, Debug)]
pub struct HeaderContext<'a> {
    pub env: &'a Env,
    /// The id of the automation's page, with its hyphens.
    pub page: &'a str,
    pub now: i64,
    pub plugins: Option<&'a PluginCatalog>,
    /// When true, `<alias>.<trigger>` is accepted even if the plugin is not
    /// currently in `plugins` (for stored automations while a plugin is off).
    pub lenient_plugins: bool,
}

impl<'a> HeaderContext<'a> {
    fn plugin_lookup(self) -> Option<(&'a PluginCatalog, bool)> {
        self.plugins.map(|catalog| (catalog, self.lenient_plugins))
    }
}

/// What [`read_header`] and [`check_header`] find: the header when it is
/// sound, and the problems and warnings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HeaderCheck {
    pub header: Option<Header>,
    pub diagnostics: Vec<Diagnostic>,
}

/// The forms an event takes, for a refusal (`FR-AUTO-153`, `FR-AUTO-275`).
const FORMS: &str = "an event is a value's .changed, .added, or .removed, a field's \
                     .changed (#Tasks.checked.changed), a dictionary's value by its keys \
                     (#Meta.owner.changed), schedule(\"<pattern>\"), every(<interval>), \
                     at(\"<date> <time>\"), or a plugin trigger (<plugin>.<trigger>)";

/// Reads the header `rhai` (generated, or written), each problem in its
/// UTF-16 units.
#[must_use]
pub fn read_header(rhai: &str, context: HeaderContext<'_>) -> HeaderCheck {
    let mut diagnostics = Vec::new();
    let length = super::tokens::Chars::new(rhai).offset(usize::MAX);
    let refuse = |from: usize, to: usize, message: String| Diagnostic {
        from,
        to,
        severity: Severity::Error,
        message,
    };
    if rhai.trim().is_empty() {
        diagnostics.push(refuse(
            0,
            length,
            format!("A header names at least one event: {FORMS}"),
        ));
        return HeaderCheck {
            header: None,
            diagnostics,
        };
    }
    // The events are read as the items of a list, one unit to the right.
    let wrapped = format!("[{rhai}]");
    let Some(Expr {
        kind: Kind::List(items),
        ..
    }) = parse(&wrapped)
    else {
        diagnostics.push(refuse(
            0,
            length,
            format!("This header is not read: write its events separated by commas; {FORMS}"),
        ));
        return HeaderCheck {
            header: None,
            diagnostics,
        };
    };
    let mut events: Vec<Event> = Vec::new();
    let mut sound = true;
    for item in &items {
        let at = item.from.saturating_sub(1)..item.to.saturating_sub(1);
        match event(item, &wrapped, context) {
            Ok((event, warning)) => {
                if let Some(message) = warning {
                    diagnostics.push(Diagnostic {
                        from: at.start,
                        to: at.end,
                        severity: Severity::Warning,
                        message,
                    });
                }
                // FR-AUTO-154: counted once, warned at the second.
                if events.contains(&event) {
                    diagnostics.push(Diagnostic {
                        from: at.start,
                        to: at.end,
                        severity: Severity::Warning,
                        message: "This event is written twice; it is counted once".to_owned(),
                    });
                } else {
                    events.push(event);
                }
            }
            Err((place, message)) => {
                sound = false;
                let place = place.map_or(at, |place| {
                    place.start.saturating_sub(1)..place.end.saturating_sub(1)
                });
                diagnostics.push(refuse(place.start, place.end, message));
            }
        }
    }
    if events.len() > MAX_EVENTS {
        sound = false;
        diagnostics.push(refuse(
            0,
            length,
            format!(
                "A header names at most {MAX_EVENTS} events; this one names {}",
                events.len()
            ),
        ));
    }
    if items.is_empty() {
        sound = false;
        diagnostics.push(refuse(
            0,
            length,
            format!("A header names at least one event: {FORMS}"),
        ));
    }
    diagnostics.sort_by_key(|diagnostic| (diagnostic.from, diagnostic.to));
    HeaderCheck {
        header: sound.then_some(Header { events }),
        diagnostics,
    }
}

/// Checks a header's document (DR-0074): its limits, the two-way check of
/// its nodes, then [`read_header`] on its Rhai, every problem in its
/// positions. A header is code: a template is no header.
#[must_use]
pub fn check_header(document: &Expression, context: HeaderContext<'_>) -> HeaderCheck {
    let refused = |message: String| HeaderCheck {
        header: None,
        diagnostics: vec![Diagnostic {
            from: 0,
            to: 0,
            severity: Severity::Error,
            message,
        }],
    };
    if let Err(limit) = within_limits(document) {
        return refused(limit.message());
    }
    if matches!(document, Expression::Template(_)) {
        return refused(format!("A header is no text: {FORMS}"));
    }
    let generated = generate(document, None);
    let mut diagnostics: Vec<Diagnostic> = generated
        .problems()
        .into_iter()
        .map(|problem| Diagnostic {
            from: problem.from,
            to: problem.to,
            severity: Severity::Error,
            message: problem.kind.message(),
        })
        .collect();
    // DR-0074 decision 8: a header holds code text, values, and columns
    // only; each other node is refused at it.
    if let Expression::Code(pieces) = document {
        let nodes = pieces
            .iter()
            .filter(|piece| !matches!(piece, Piece::Text(_)));
        for (piece, at) in nodes.zip(&generated.nodes) {
            let refused = match piece {
                Piece::Value(value) => value.of.map(|of| {
                    format!(
                        "A header names a value, never {}(…) of one: {FORMS}",
                        of.name()
                    )
                }),
                Piece::User(_) => Some(format!("A header names no user: {FORMS}")),
                Piece::Item(_) => Some(format!("A header names no item's field: {FORMS}")),
                Piece::Text(_) | Piece::Column(_) | Piece::Plugin(_) => None,
            };
            if let Some(message) = refused {
                diagnostics.push(Diagnostic {
                    from: at.position,
                    to: at.position + 1,
                    severity: Severity::Error,
                    message,
                });
            }
        }
    }
    let faulty = !diagnostics.is_empty();
    let read = read_header(&generated.rhai, context);
    diagnostics.extend(placed(&generated, read.diagnostics, &diagnostics.clone()));
    diagnostics.sort_by_key(|diagnostic| (diagnostic.from, diagnostic.to));
    HeaderCheck {
        header: read.header.filter(|_| !faulty),
        diagnostics,
    }
}

/// [`check_header`], each message naming values and columns as the writer
/// knows them (`labels`, DR-0074 decision 9).
#[must_use]
pub fn check_header_with(
    document: &Expression,
    context: HeaderContext<'_>,
    labels: &super::document::Labels,
) -> HeaderCheck {
    let checked = check_header(document, context);
    let global;
    let catalog = if let Some(catalog) = context.plugins {
        catalog
    } else {
        global = crate::plugins::catalog();
        global.as_ref()
    };
    let merged = super::document::with_catalog_labels(labels, catalog);
    HeaderCheck {
        diagnostics: super::document::labelled_diagnostics(checked.diagnostics, &merged),
        ..checked
    }
}

/// `diagnostics` of `generated`'s Rhai in its document's positions, less
/// those at a place one of `known` already tells.
pub(super) fn placed(
    generated: &Generated,
    diagnostics: Vec<Diagnostic>,
    known: &[Diagnostic],
) -> Vec<Diagnostic> {
    diagnostics
        .into_iter()
        .filter_map(|diagnostic| {
            let at = generated.positions(diagnostic.from..diagnostic.to);
            let told = known.iter().any(|known| {
                (known.from..known.to) == at || known.from < at.end && at.start < known.to
            });
            (!told).then_some(Diagnostic {
                from: at.start,
                to: at.end,
                ..diagnostic
            })
        })
        .collect()
}

/// A refusal of an event: where (the whole event when none), and why.
type Refusal = (Option<Range<usize>>, String);

/// Slices `text` by UTF-16 code-unit range `[range.start..range.end)`.
fn slice_utf16(text: &str, range: Range<usize>) -> String {
    let mut out = String::new();
    let mut offset = 0usize;
    for ch in text.chars() {
        let next = offset + ch.len_utf16();
        if offset >= range.start && next <= range.end {
            out.push(ch);
        }
        offset = next;
        if offset >= range.end {
            break;
        }
    }
    out
}

/// Validates that a trigger input expression reads only own-page values and
/// does not depend on `now` or `today` (`FR-AUTO-280`).
fn check_trigger_arg_expr(expr: &Expr, page: &str) -> Result<(), Refusal> {
    match &expr.kind {
        Kind::Name(ident) => {
            if let Some(address) = value_chip(&ident.text)
                && !page.is_empty()
                && address.document != page
            {
                return Err((
                    Some(ident.from..ident.to),
                    "A trigger input only reads values of its own page: this value is another page's"
                        .to_owned(),
                ));
            }
            if matches!(ident.text.as_str(), "now" | "today") {
                return Err((
                    Some(ident.from..ident.to),
                    format!("A trigger input cannot depend on ‘{}’", ident.text),
                ));
            }
            Ok(())
        }
        Kind::Field { receiver, .. } => check_trigger_arg_expr(receiver, page),
        Kind::Call { args, .. } | Kind::List(args) | Kind::Template { items: args, .. } => {
            for arg in args {
                check_trigger_arg_expr(arg, page)?;
            }
            Ok(())
        }
        Kind::Map(entries) => {
            for (_, val) in entries {
                check_trigger_arg_expr(val, page)?;
            }
            Ok(())
        }
        Kind::Binary { left, right, .. } => {
            check_trigger_arg_expr(left, page)?;
            check_trigger_arg_expr(right, page)
        }
        Kind::Unary { operand, .. } => check_trigger_arg_expr(operand, page),
        Kind::Lambda { body, .. } => check_trigger_arg_expr(body, page),
        Kind::If {
            condition,
            then,
            otherwise,
        } => {
            check_trigger_arg_expr(condition, page)?;
            check_trigger_arg_expr(then, page)?;
            if let Some(other) = otherwise {
                check_trigger_arg_expr(other, page)?;
            }
            Ok(())
        }
        Kind::Int(_) | Kind::Float(_) | Kind::Str(_) | Kind::Bool(_) | Kind::Unit => Ok(()),
    }
}

/// Resolves `<plugin id="<uuid>"/>.<trigger>` or
/// `<plugin id="<uuid>"/>.<trigger>(<arg>, …)` against the active
/// `PluginCatalog` (`FR-AUTO-275`, `FR-AUTO-280`, `DR-0095`).
fn plugin_trigger_event(
    wrapped: &str,
    plugin_ident: &super::parser::Ident,
    trigger: &super::parser::Ident,
    call_args: &[Expr],
    _has_parens: bool,
    context: HeaderContext<'_>,
) -> Option<Result<(Event, Option<String>), Refusal>> {
    let installation_id = plugin_chip(&plugin_ident.text)?;
    if !is_identifier(&trigger.text) {
        return None;
    }
    let global;
    let (catalog, lenient) = if let Some((catalog, lenient)) = context.plugin_lookup() {
        (catalog, lenient)
    } else {
        global = crate::plugins::catalog();
        (global.as_ref(), context.lenient_plugins)
    };
    let raw_args = || -> Vec<String> {
        call_args
            .iter()
            .map(|arg| slice_utf16(wrapped, arg.from..arg.to).trim().to_owned())
            .collect()
    };
    if let Some(plugin) = catalog.plugin(&installation_id) {
        if let Some(found) = plugin.triggers.iter().find(|t| t.name == trigger.text) {
            if !lenient && call_args.len() != found.params.len() {
                let message = if found.params.is_empty() {
                    format!(
                        "The trigger ‘{}.{}’ takes no arguments",
                        plugin.name, trigger.text
                    )
                } else {
                    let sig = found
                        .params
                        .iter()
                        .map(|p| format!("{}: {}", p.name, p.ty.name()))
                        .collect::<Vec<_>>()
                        .join(", ");
                    format!(
                        "The trigger ‘{}.{}’ expects {} argument(s) ({sig}), got {}",
                        plugin.name,
                        trigger.text,
                        found.params.len(),
                        call_args.len()
                    )
                };
                return Some(Err((Some(trigger.from..trigger.to), message)));
            }
            let mut arg_sources = Vec::with_capacity(call_args.len());
            for (idx, arg_expr) in call_args.iter().enumerate() {
                let arg_rhai = slice_utf16(wrapped, arg_expr.from..arg_expr.to)
                    .trim()
                    .to_owned();
                if !lenient {
                    if let Err(err) = check_trigger_arg_expr(arg_expr, context.page) {
                        return Some(Err(err));
                    }
                    let expected = found.params.get(idx).map(|p| &p.ty);
                    let read = crate::dsl::read_rule_with_calls(
                        &arg_rhai,
                        context.env,
                        expected,
                        Plugins {
                            catalog,
                            lenient: false,
                        },
                        false,
                        &Rule::default(),
                        None,
                    );
                    if !read.calls.is_empty() {
                        return Some(Err((
                            Some(arg_expr.from..arg_expr.to),
                            "A trigger input cannot call a plugin; pass a literal or an own-page value"
                                .to_owned(),
                        )));
                    }
                    if let Some(diag) = read
                        .checked
                        .diagnostics
                        .into_iter()
                        .find(|d| d.severity == Severity::Error)
                    {
                        return Some(Err((
                            Some(
                                arg_expr.from.saturating_add(diag.from)
                                    ..arg_expr.from.saturating_add(diag.to),
                            ),
                            diag.message,
                        )));
                    }
                }
                arg_sources.push(arg_rhai);
            }
            return Some(Ok((
                Event::Plugin {
                    installation_id,
                    trigger: trigger.text.clone(),
                    args: arg_sources,
                },
                None,
            )));
        }
        if !lenient {
            let available: Vec<&str> = plugin.triggers.iter().map(|t| t.name.as_str()).collect();
            let message = if available.is_empty() {
                format!(
                    "The plugin ‘{}’ has no triggers (only plugins with an allowed background activity emit triggers)",
                    plugin.name
                )
            } else {
                format!(
                    "The plugin ‘{}’ has no trigger ‘{}’; it has {}",
                    plugin.name,
                    trigger.text,
                    available.join(", ")
                )
            };
            return Some(Err((Some(trigger.from..trigger.to), message)));
        }
        return Some(Ok((
            Event::Plugin {
                installation_id,
                trigger: trigger.text.clone(),
                args: raw_args(),
            },
            None,
        )));
    }
    if lenient {
        return Some(Ok((
            Event::Plugin {
                installation_id,
                trigger: trigger.text.clone(),
                args: raw_args(),
            },
            None,
        )));
    }
    Some(Err((
        Some(plugin_ident.from..plugin_ident.to),
        "This plugin is not installed or is turned off".to_owned(),
    )))
}

/// One event of a header, with a warning when it has one.
fn event(
    item: &Expr,
    wrapped: &str,
    context: HeaderContext<'_>,
) -> Result<(Event, Option<String>), Refusal> {
    let whole = || (None, format!("This is no event: {FORMS}"));
    match &item.kind {
        Kind::Field { receiver, field } => {
            // FR-AUTO-275: `<alias>.<trigger>` for a plugin's background trigger.
            if let Kind::Name(alias) = &receiver.kind
                && let Some(resolved) =
                    plugin_trigger_event(wrapped, alias, field, &[], false, context)
            {
                return resolved;
            }
            let kind = field.text.as_str();
            // DR-0102 (`FR-AUTO-301`, `FR-AUTO-302`, `FR-AUTO-304`–`306`):
            // domain events on own-page `comments` and `poll` block chips.
            if let Kind::Name(chip) = &receiver.kind
                && (kind == "deadline" || BlockEventKind::parse(kind).is_some())
            {
                let Some(address) = value_chip(&chip.text) else {
                    return Err(whole());
                };
                if !matches!(address.at, crate::dsl::At::Block { .. }) {
                    return Err((
                        Some(field.from..field.to),
                        if kind == "deadline" {
                            "Only a poll block has a .deadline event".to_owned()
                        } else {
                            format!("This value does not support the .{kind} event")
                        },
                    ));
                }
                let chip_at = Some(chip.from..chip.to);
                if !context.page.is_empty() && address.document != context.page {
                    return Err((
                        chip_at,
                        "A rule starts only on values of its own page: this value is another \
                         page's. Read it inside the rule instead: there it is read, never watched"
                            .to_owned(),
                    ));
                }
                let Some(ty) = context.env.get(&chip.text) else {
                    return Err((
                        chip_at,
                        "This value is missing: it is no longer there; pick it again with #"
                            .to_owned(),
                    ));
                };
                if kind == "deadline" {
                    if matches!(ty, Type::Any) || is_poll_type(ty) {
                        return Ok((
                            Event::PollDeadline {
                                value: chip.text.clone(),
                            },
                            None,
                        ));
                    }
                    return Err((
                        Some(field.from..field.to),
                        "Only a poll block has a .deadline event".to_owned(),
                    ));
                }
                if let Some(block_event) = BlockEventKind::parse(kind) {
                    if block_event.is_comments_event() {
                        if matches!(ty, Type::Any) || is_comments_type(ty) {
                            return Ok((
                                Event::BlockEvent {
                                    value: chip.text.clone(),
                                    event: block_event,
                                },
                                None,
                            ));
                        }
                        return Err((
                            Some(field.from..field.to),
                            format!("Only a comments block has the .{kind} event"),
                        ));
                    }
                    if block_event.is_poll_event() {
                        if matches!(ty, Type::Any) || is_poll_type(ty) {
                            return Ok((
                                Event::BlockEvent {
                                    value: chip.text.clone(),
                                    event: block_event,
                                },
                                None,
                            ));
                        }
                        return Err((
                            Some(field.from..field.to),
                            format!("Only a poll block has the .{kind} event"),
                        ));
                    }
                }
            }
            if !matches!(kind, "changed" | "added" | "removed") {
                return Err(whole());
            }
            // The chip, and the names after it, in order.
            let mut path = Vec::new();
            let mut at = receiver.as_ref();
            while let Kind::Field { receiver, field } = &at.kind {
                path.push(field);
                at = receiver;
            }
            path.reverse();
            let Kind::Name(chip) = &at.kind else {
                return Err(whole());
            };
            let Some(address) = value_chip(&chip.text) else {
                return Err(whole());
            };
            let chip_at = Some(chip.from..chip.to);
            // A page not known (empty) refuses no value for its page: a
            // header is then read for its events alone, never run.
            if !context.page.is_empty() && address.document != context.page {
                return Err((
                    chip_at,
                    "A rule starts only on values of its own page: this value is another \
                     page's. Read it inside the rule instead: there it is read, never watched"
                        .to_owned(),
                ));
            }
            let Some(ty) = context.env.get(&chip.text) else {
                return Err((
                    chip_at,
                    "This value is missing: it is no longer there; pick it again with #".to_owned(),
                ));
            };
            let parts = Parts::of(ty);
            let value = chip.text.clone();
            let has = parts.events();
            let Some((first, rest)) = path.split_first() else {
                return Ok((
                    match kind {
                        "changed" => Event::Changed {
                            value,
                            field: None,
                            keys: Vec::new(),
                        },
                        _ if parts == Parts::Single => {
                            return Err((
                                Some(field.from..field.to),
                                format!(
                                    "A single value gains and loses nothing: its event is {has}"
                                ),
                            ));
                        }
                        "added" => Event::Added { value },
                        _ => Event::Removed { value },
                    },
                    None,
                ));
            };
            let names = first.from..path.last().map_or(first.to, |last| last.to);
            match (parts, ty) {
                (Parts::Entries, Type::List { item: Some(item) }) => {
                    let Type::Record { fields } = item.as_ref() else {
                        return Err(whole());
                    };
                    if !rest.is_empty() {
                        return Err((
                            Some(names),
                            format!(
                                "An entry's or a row's field is named once: its events are {has}"
                            ),
                        ));
                    }
                    if !fields.contains_key(&first.text) {
                        let message = if column_chip(&first.text).is_some() {
                            "This column is missing: it is no longer there; pick it again with #"
                                .to_owned()
                        } else {
                            format!(
                                "Its entries have no field ‘{}’: its events are {has}",
                                first.text
                            )
                        };
                        return Err((Some(first.from..first.to), message));
                    }
                    if kind != "changed" {
                        return Err((
                            Some(field.from..field.to),
                            "A field of the entries or rows only changes: write .changed after it"
                                .to_owned(),
                        ));
                    }
                    Ok((
                        Event::Changed {
                            value,
                            field: Some(first.text.clone()),
                            keys: Vec::new(),
                        },
                        None,
                    ))
                }
                (Parts::Keys, _) => {
                    if let Some(chip) = path.iter().find(|key| is_chip(&key.text)) {
                        return Err((
                            Some(chip.from..chip.to),
                            "A dictionary's key is a name, not a value picked with #".to_owned(),
                        ));
                    }
                    if kind != "changed" {
                        return Err((
                            Some(field.from..field.to),
                            "A value inside a dictionary gains and loses nothing: write .changed \
                             after its keys"
                                .to_owned(),
                        ));
                    }
                    Ok((
                        Event::Changed {
                            value,
                            field: None,
                            keys: path.iter().map(|key| key.text.clone()).collect(),
                        },
                        None,
                    ))
                }
                // A value whose type is not known, or a list whose items' is
                // not, has every part: a field of its entries, or a value at
                // its keys, is refused of it no more (the T1 review).
                (_, Type::Any | Type::List { item: None }) => {
                    if kind != "changed" {
                        return Err((
                            Some(field.from..field.to),
                            "A field or a key only changes: write .changed after it".to_owned(),
                        ));
                    }
                    let event = if rest.is_empty() {
                        Event::Changed {
                            value,
                            field: Some(first.text.clone()),
                            keys: Vec::new(),
                        }
                    } else {
                        Event::Changed {
                            value,
                            field: None,
                            keys: path.iter().map(|key| key.text.clone()).collect(),
                        }
                    };
                    Ok((event, None))
                }
                _ => Err((
                    Some(names),
                    format!(
                        "Only a checklist or a table has fields to name here: its events are {has}"
                    ),
                )),
            }
        }
        Kind::Call {
            function,
            args,
            method: true,
        } => {
            // FR-AUTO-280: `<alias>.<trigger>(<arg>, …)` for parameterized plugin triggers.
            if let Some((receiver, call_args)) = args.split_first()
                && let Kind::Name(alias) = &receiver.kind
                && let Some(resolved) =
                    plugin_trigger_event(wrapped, alias, function, call_args, true, context)
            {
                return resolved;
            }
            Err(whole())
        }
        Kind::Call {
            function,
            args,
            method: false,
        } if matches!(function.text.as_str(), "schedule" | "every" | "at") => {
            schedule(&function.text, args, context)
                .map(|(timing, warning)| (Event::Schedule(timing), warning))
        }
        _ => Err(whole()),
    }
}

/// The text of a string literal.
fn literal(arg: &Expr) -> Option<&str> {
    match &arg.kind {
        Kind::Str(text) => Some(text),
        _ => None,
    }
}

/// A schedule's event, with a warning for an `at` already past
/// (`FR-AUTO-180`).
fn schedule(
    function: &str,
    args: &[Expr],
    context: HeaderContext<'_>,
) -> Result<(Timing, Option<String>), Refusal> {
    let (first, zone) = match args {
        [first] => (first, None),
        [first, zone] => (first, Some(zone)),
        _ => {
            return Err((
                None,
                format!("{function}( takes what it names and, after a comma, a time zone"),
            ));
        }
    };
    let zone = match zone {
        None => None,
        Some(arg) => {
            let Some(name) = literal(arg) else {
                return Err((
                    Some(arg.from..arg.to),
                    "A time zone is written as text: \"Europe/Lisbon\"".to_owned(),
                ));
            };
            // The zone is read as a pattern's is, trimmed; UTC is the one
            // left out (`FR-AUTO-176`), so it is stored as none (the T1
            // review).
            let name = name.trim();
            Schedule {
                cron: Some("* * * * *".to_owned()),
                time_zone: Some(name.to_owned()),
                ..Schedule::default()
            }
            .rule()
            .map_err(|error| (Some(arg.from..arg.to), format!("The time zone {error}")))?;
            (name != "UTC").then(|| name.to_owned())
        }
    };
    let at = || Some(first.from..first.to);
    let when = match function {
        "schedule" => {
            let pattern = literal(first).ok_or_else(|| {
                (
                    at(),
                    "schedule( takes a cron pattern as text: schedule(\"0 9 * * 1-5\")".to_owned(),
                )
            })?;
            crate::schedule::parse_cron(pattern.trim())
                .map_err(|error| (at(), format!("The pattern {error}")))?;
            When::Cron(pattern.trim().to_owned())
        }
        "at" => {
            let text = literal(first).ok_or_else(|| {
                (
                    at(),
                    "at( takes a date and a time as text: at(\"2026-12-24 10:00\")".to_owned(),
                )
            })?;
            let local = chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M")
                .or_else(|_| chrono::NaiveDateTime::parse_from_str(text, AT_FORMAT))
                .ok()
                .filter(|local| (1..=9999).contains(&chrono::Datelike::year(local)))
                .ok_or_else(|| {
                    (
                        at(),
                        format!("‘{text}’ is no date and time like 2026-12-24 10:00"),
                    )
                })?;
            When::At(local.format(AT_FORMAT).to_string())
        }
        _ => {
            let minutes = minutes(first).ok_or_else(|| {
                (
                    at(),
                    "every( takes a whole number of minutes, hours, days, or weeks: \
                     every(time.day), every(30 * time.minute), or every(time.duration(\"90m\"))"
                        .to_owned(),
                )
            })?;
            if !(MIN_SCHEDULE_MINUTES..=MAX_SCHEDULE_MINUTES).contains(&minutes) {
                return Err((
                    at(),
                    format!(
                        "every( runs every {MIN_SCHEDULE_MINUTES} to {MAX_SCHEDULE_MINUTES} minutes"
                    ),
                ));
            }
            // FR-AUTO-178: on the clock, so within a day it divides a day,
            // and past one it is whole days.
            let fits = if minutes < DAY_MINUTES {
                DAY_MINUTES.is_multiple_of(minutes)
            } else {
                minutes.is_multiple_of(DAY_MINUTES)
            };
            if !fits {
                return Err((
                    at(),
                    "every( runs on the clock: an interval shorter than a day must divide a \
                     day, and a longer one must be whole days. Write a cron pattern instead: \
                     schedule(\"<pattern>\")"
                        .to_owned(),
                ));
            }
            When::Every(minutes)
        }
    };
    let warning = match &when {
        // FR-AUTO-180: an `at` already past never runs.
        When::At(local) => {
            let once = Schedule {
                at: Some(local.clone()),
                time_zone: Some(zone.clone().unwrap_or_else(|| "UTC".to_owned())),
                ..Schedule::default()
            };
            crate::schedule::next_runs(&once, context.now, 1)
                .is_ok_and(|runs| runs.is_empty())
                .then(|| "This date and time is already past: this event will not run".to_owned())
        }
        _ => None,
    };
    Ok((Timing { when, zone }, warning))
}

/// The minutes of `[n *] time.<unit>`, `time.<unit> * n`, or
/// `time.duration("…")` of whole minutes.
fn minutes(expr: &Expr) -> Option<u32> {
    let unit = |expr: &Expr| -> Option<i64> {
        let Kind::Field { receiver, field } = &expr.kind else {
            return None;
        };
        if !matches!(&receiver.kind, Kind::Name(name) if name.text == "time") {
            return None;
        }
        Some(match field.text.as_str() {
            "minute" => 1,
            "hour" => 60,
            "day" => 1_440,
            "week" => 10_080,
            _ => return None,
        })
    };
    let total = match &expr.kind {
        Kind::Binary {
            op: "*",
            left,
            right,
        } => match (&left.kind, &right.kind) {
            (Kind::Int(count), _) => count.checked_mul(unit(right)?)?,
            (_, Kind::Int(count)) => count.checked_mul(unit(left)?)?,
            _ => return None,
        },
        Kind::Call {
            function,
            args,
            method: true,
        } if function.text == "duration" => match args.as_slice() {
            [package, text] if matches!(&package.kind, Kind::Name(name) if name.text == "time") => {
                let millis = parse_duration(literal(text)?)?.millis();
                (millis % 60_000 == 0).then_some(millis / 60_000)?
            }
            _ => return None,
        },
        _ => unit(expr)?,
    };
    u32::try_from(total).ok()
}

#[cfg(test)]
mod tests {
    use super::super::document::import;
    use super::super::testing::{NOON, PAGE, Page, page};
    use super::*;

    fn context(page: &Page) -> HeaderContext<'_> {
        HeaderContext {
            env: &page.env,
            page: PAGE,
            now: NOON,
            plugins: None,
            lenient_plugins: false,
        }
    }

    /// The header written as Rhai, read as a document: its chips lifted
    /// into `value` and `column` nodes.
    fn checked(rhai: &str, page: &Page) -> HeaderCheck {
        let document = import(rhai, None).unwrap_or_else(|error| panic!("{rhai}: {error:?}"));
        check_header(&document, context(page))
    }

    fn events(rhai: &str, page: &Page) -> Vec<Event> {
        let found = checked(rhai, page);
        assert!(
            found
                .diagnostics
                .iter()
                .all(|diagnostic| diagnostic.severity == Severity::Warning),
            "{rhai}: {found:?}"
        );
        found.header.map_or_else(Vec::new, |header| header.events)
    }

    /// The one error of a header, by its message and its positions.
    fn refused(rhai: &str, page: &Page) -> (String, Range<usize>) {
        let found = checked(rhai, page);
        assert_eq!(found.header, None, "{rhai}");
        let errors: Vec<&Diagnostic> = found
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.severity == Severity::Error)
            .collect();
        assert_eq!(errors.len(), 1, "{rhai}: {found:?}");
        let error = errors[0];
        (error.message.clone(), error.from..error.to)
    }

    fn changed(value: &str) -> Event {
        Event::Changed {
            value: value.to_owned(),
            field: None,
            keys: Vec::new(),
        }
    }

    fn every(minutes: u32, zone: Option<&str>) -> Event {
        Event::Schedule(Timing {
            when: When::Every(minutes),
            zone: zone.map(str::to_owned),
        })
    }

    // FR-AUTO-153: a header's events, each form, a value's by its chip, a
    // field by its name or a column's chip, a dictionary's value by its
    // keys, and schedules with their zones; a table's `.added` and
    // `.removed` (DR-0071 question 1).
    #[test]
    fn headers_read_their_events() {
        let p = page();
        let (status, tasks, releases, column, tags, meta) = (
            &p.status,
            &p.tasks,
            &p.releases,
            &p.column,
            &p.tags,
            &p.meta,
        );
        assert_eq!(
            events(
                &format!(
                    "{status}.changed, {tasks}.checked.changed, {releases}.{column}.changed, \
                     {meta}.owner.email.changed, {tasks}.added, {tags}.removed, \
                     {releases}.added, {meta}.removed"
                ),
                &p
            ),
            [
                changed(status),
                Event::Changed {
                    value: tasks.clone(),
                    field: Some("checked".to_owned()),
                    keys: Vec::new(),
                },
                Event::Changed {
                    value: releases.clone(),
                    field: Some(column.clone()),
                    keys: Vec::new(),
                },
                Event::Changed {
                    value: meta.clone(),
                    field: None,
                    keys: vec!["owner".to_owned(), "email".to_owned()],
                },
                Event::Added {
                    value: tasks.clone()
                },
                Event::Removed {
                    value: tags.clone()
                },
                Event::Added {
                    value: releases.clone()
                },
                Event::Removed {
                    value: meta.clone()
                },
            ]
        );
        assert_eq!(
            events(
                "schedule(\"0 9 * * 1-5\", \"Europe/Lisbon\"), schedule(\"*/5 * * * *\"), \
                 every(30 * time.minute), every(time.hour * 2, \"Asia/Tokyo\"), \
                 every(time.duration(\"1h30m\")), every(2 * time.week), \
                 at(\"2027-01-01 09:00\", \"Europe/Lisbon\")",
                &p
            ),
            [
                Event::Schedule(Timing {
                    when: When::Cron("0 9 * * 1-5".to_owned()),
                    zone: Some("Europe/Lisbon".to_owned()),
                }),
                Event::Schedule(Timing {
                    when: When::Cron("*/5 * * * *".to_owned()),
                    zone: None,
                }),
                every(30, None),
                every(120, Some("Asia/Tokyo")),
                every(90, None),
                every(20_160, None),
                Event::Schedule(Timing {
                    when: When::At("2027-01-01T09:00".to_owned()),
                    zone: Some("Europe/Lisbon".to_owned()),
                }),
            ]
        );
        // A zone is trimmed, and UTC, the one left out, is stored as none
        // (the T1 review).
        assert_eq!(
            events(
                "every(time.hour, \" Asia/Tokyo \"), schedule(\"0 9 * * *\", \"UTC\")",
                &p
            ),
            [
                every(60, Some("Asia/Tokyo")),
                Event::Schedule(Timing {
                    when: When::Cron("0 9 * * *".to_owned()),
                    zone: None,
                }),
            ]
        );
        // Anything else, at the event, with the forms an event takes; a
        // header with no event at the header. A code document starts at
        // position 1, and a node is one position.
        for (rhai, at) in [
            (status.clone(), 1..2),
            (format!("{status}.changed, {status} + 1"), 12..17),
            (format!("{status}.changed, len({tags})"), 12..18),
            ("old.changed".to_owned(), 1..12),
            ("1".to_owned(), 1..2),
        ] {
            let (message, place) = refused(&rhai, &p);
            assert!(message.contains(FORMS), "{rhai}: {message}");
            assert_eq!(place, at, "{rhai}");
        }
        for rhai in ["", " "] {
            let (message, _) = refused(rhai, &p);
            assert!(
                message.starts_with("A header names at least one event"),
                "{message}"
            );
        }
        assert!(
            refused(&format!("{status}.changed, , {tags}.added"), &p)
                .0
                .contains("not read")
        );
        // At most 8 events, each counted once (FR-AUTO-152).
        let nine: Vec<String> = [1, 2, 3, 4, 5, 6, 8, 10, 12]
            .iter()
            .map(|n| format!("every({n} * time.minute)"))
            .collect();
        assert!(refused(&nine.join(", "), &p).0.contains("at most 8 events"));
        // A header's scope: every event on one value, no schedule.
        let scope = |rhai: &str| {
            checked(rhai, &p)
                .header
                .and_then(|header| header.scope().map(str::to_owned))
        };
        assert_eq!(
            scope(&format!("{tasks}.added, {tasks}.checked.changed")),
            Some(tasks.clone())
        );
        assert_eq!(scope(&format!("{tasks}.added, {status}.changed")), None);
        assert_eq!(scope(&format!("{tasks}.added, every(time.day)")), None);
        let rule = |rhai: &str| checked(rhai, &p).header.map(|header| header.rule());
        assert_eq!(
            rule("schedule(\"0 9 * * *\", \"Europe/Lisbon\")")
                .map(|rule| (rule.schedule, rule.zoned)),
            Some((true, true))
        );
        assert_eq!(
            rule("every(time.day, \"UTC\")").map(|rule| (rule.schedule, rule.zoned)),
            Some((true, false))
        );
    }

    // FR-AUTO-154: an event written twice is counted once, warned at the
    // second.
    #[test]
    fn an_event_written_twice_counts_once() {
        let p = page();
        let found = checked(&format!("{0}.added, {0}.added", p.tasks), &p);
        assert_eq!(
            found.header.map(|header| header.events),
            Some(vec![Event::Added { value: p.tasks }])
        );
        assert_eq!(
            found.diagnostics,
            [Diagnostic {
                from: 10,
                to: 17,
                severity: Severity::Warning,
                message: "This event is written twice; it is counted once".to_owned(),
            }]
        );
    }

    // FR-AUTO-155: a value of another page is refused at its chip: read in
    // the rule, never watched. A chip the documents no longer hold is a
    // missing value (FR-AUTO-123).
    #[test]
    fn a_header_names_its_own_pages_values_only() {
        let p = page();
        let (message, at) = refused(
            &format!("{}.changed, {}.changed", p.status, p.elsewhere),
            &p,
        );
        assert!(message.contains("never watched"), "{message}");
        assert_eq!(at, 12..13);
        let gone = super::super::testing::property(PAGE, "0190a000-0000-7000-8000-00000000a0ff");
        let (message, at) = refused(&format!("{gone}.changed"), &p);
        assert!(message.contains("missing"), "{message}");
        assert_eq!(at, 1..2);
    }

    // FR-AUTO-156: `.added` and `.removed` of what gains and loses nothing,
    // a field of what has no entries or rows, and one its entries lack, are
    // refused at the event's part, saying which events the value has.
    #[test]
    fn an_event_the_value_lacks_is_refused() {
        let p = page();
        let (status, tasks, releases, tags, meta) =
            (&p.status, &p.tasks, &p.releases, &p.tags, &p.meta);
        for (rhai, at, says) in [
            (format!("{status}.added"), 3..8, ".changed only"),
            (format!("{status}.removed"), 3..10, ".changed only"),
            (format!("{tasks}.checked.added"), 11..16, "only changes"),
            (format!("{tasks}.done.changed"), 3..7, "no field ‘done’"),
            (
                format!("{tasks}.checked.label.changed"),
                3..16,
                "named once",
            ),
            (
                format!("{releases}.status.changed"),
                3..9,
                "no field ‘status’",
            ),
            (
                format!("{tags}.first.changed"),
                3..8,
                "Only a checklist or a table",
            ),
            (
                format!("{status}.length.changed"),
                3..9,
                "Only a checklist or a table",
            ),
            (
                format!("{meta}.owner.added"),
                9..14,
                "gains and loses nothing",
            ),
            (
                format!("{releases}.v_col_0190a000_0000_7000_8000_00000000c0ff.changed"),
                3..4,
                "column is missing",
            ),
        ] {
            let (message, place) = refused(&rhai, &p);
            assert!(message.contains(says), "{rhai}: {message}");
            assert_eq!(place, at, "{rhai}: {message}");
        }
    }

    // FR-AUTO-178: `every` on the clock: within a day an interval that
    // divides a day, past one whole days; others refused at the interval
    // with a cron pattern offered instead.
    #[test]
    fn every_takes_intervals_on_the_clock() {
        let p = page();
        for (written, minutes) in [
            ("time.minute", 1),
            ("45 * time.minute", 45),
            ("time.duration(\"2h\")", 120),
            ("8 * time.hour", 480),
            ("time.day", 1_440),
            ("3 * time.day", 4_320),
            ("time.week", 10_080),
        ] {
            assert_eq!(
                events(&format!("every({written})"), &p),
                [every(minutes, None)],
                "{written}"
            );
        }
        for written in [
            "7 * time.minute",
            "time.duration(\"50m\")",
            "25 * time.hour",
            "36 * time.hour",
        ] {
            let (message, at) = refused(&format!("every({written})"), &p);
            assert!(
                message.contains("schedule(\"<pattern>\")"),
                "{written}: {message}"
            );
            assert_eq!(at, 7..7 + written.chars().count(), "{written}");
        }
        for written in [
            "0 * time.minute",
            "time.duration(\"90s\")",
            "time.month",
            "status",
        ] {
            let (message, _) = refused(&format!("every({written})"), &p);
            assert!(message.starts_with("every("), "{written}: {message}");
        }
        let (message, at) = refused("every(time.day, \"Mars/Olympus\")", &p);
        assert!(message.starts_with("The time zone"), "{message}");
        assert_eq!(at, 17..31);
    }

    // FR-AUTO-180: an `at` already past is warned at the event, read in
    // its zone against the clock the checker is handed.
    #[test]
    fn an_at_already_past_is_warned() {
        let p = page();
        // NOON is 2026-12-03 12:00 UTC; 12:30 in Tokyo is 03:30 UTC.
        for (rhai, past) in [
            ("at(\"2026-12-03 12:30\")", false),
            ("at(\"2026-12-03 11:59\")", true),
            ("at(\"2026-12-03 12:30\", \"Asia/Tokyo\")", true),
            ("at(\"2026-12-03 12:30\", \"America/New_York\")", false),
        ] {
            let found = checked(rhai, &p);
            assert!(found.header.is_some(), "{rhai}");
            let warned: Vec<&str> = found
                .diagnostics
                .iter()
                .map(|diagnostic| diagnostic.message.as_str())
                .collect();
            if past {
                assert_eq!(
                    warned,
                    ["This date and time is already past: this event will not run"],
                    "{rhai}"
                );
                assert_eq!(
                    (found.diagnostics[0].from, found.diagnostics[0].to),
                    (1, 1 + rhai.chars().count())
                );
            } else {
                assert!(warned.is_empty(), "{rhai}: {warned:?}");
            }
        }
        let (message, _) = refused("at(\"tomorrow\")", &p);
        assert!(message.contains("no date and time"), "{message}");
    }

    // FR-AUTO-153: a header is code; a template is none, and a document
    // past its limits is refused before anything is read.
    #[test]
    fn a_header_is_code() {
        let p = page();
        let template = super::super::document::import_template("`a`", None)
            .ok()
            .flatten()
            .unwrap_or_default();
        let found = check_header(&template, context(&p));
        assert_eq!(found.header, None);
        assert!(
            found.diagnostics[0]
                .message
                .starts_with("A header is no text")
        );
    }
}
