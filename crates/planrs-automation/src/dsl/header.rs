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
use crate::plugins::PluginCatalog;
use crate::schedule::{AT_FORMAT, MAX_SCHEDULE_MINUTES, MIN_SCHEDULE_MINUTES, Schedule};
use crate::triggers::{TriggerMode, TriggerRegistry};
pub const MAX_EVENTS: usize = 8;
const DAY_MINUTES: u32 = 1_440;
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    Changed {
        value: String,
        field: Option<String>,
        keys: Vec<String>,
    },
    Added {
        value: String,
    },
    Removed {
        value: String,
    },
    Schedule(Timing),
    Plugin {
        installation_id: String,
        trigger: String,
        args: Vec<String>,
    },
    BlockTrigger {
        value: String,
        trigger_kind: String,
        dsl_event: String,
        args: Vec<String>,
    },
}

impl Event {
    #[must_use]
    pub fn value(&self) -> Option<&str> {
        match self {
            Self::Changed { value, .. } | Self::Added { value } | Self::Removed { value } => {
                Some(value)
            }
            Self::BlockTrigger {
                value,
                trigger_kind,
                ..
            } => TriggerRegistry::global()
                .find_by_trigger_kind(trigger_kind)
                .is_some_and(|(_, desc)| desc.mode == TriggerMode::Event)
                .then_some(value.as_str()),
            Self::Schedule(_) | Self::Plugin { .. } => None,
        }
    }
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
            Self::BlockTrigger { trigger_kind, .. } => TriggerRegistry::global()
                .find_by_trigger_kind(trigger_kind)
                .map(|(_, desc)| desc.payload.clone()),
            Self::Changed { .. }
            | Self::Added { .. }
            | Self::Removed { .. }
            | Self::Schedule(_) => None,
        }
    }
}
#[must_use]
pub(crate) fn is_comments_type(ty: &Type) -> bool {
    matches!(
        ty,
        Type::List {
            item: Some(item), ..
        } if matches!(
            item.as_ref(),
            Type::Record { fields }
                if fields.contains_key("reply_to")
                    && fields.contains_key("reactions")
                    && fields.contains_key("likes")
                    && fields.contains_key("dislikes")
        )
    )
}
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
fn is_recurring_task_fields(fields: &BTreeMap<String, Type>) -> bool {
    fields.contains_key("due_at")
        && fields.contains_key("completed_count")
        && fields.contains_key("last_completed_by")
        && fields.contains_key("rotation_mode")
}
#[must_use]
pub(crate) fn is_recurring_type(ty: &Type) -> bool {
    match ty {
        Type::Record { fields } => is_recurring_task_fields(fields),
        Type::List {
            item: Some(item), ..
        } => {
            matches!(item.as_ref(), Type::Record { fields } if is_recurring_task_fields(fields))
        }
        _ => false,
    }
}
fn infer_block_type_from_dsl_type(ty: &Type) -> Option<&'static str> {
    if is_comments_type(ty) {
        return Some("comments");
    }
    if is_poll_type(ty) {
        return Some("poll");
    }
    match ty {
        Type::Record { fields } if is_recurring_task_fields(fields) => Some("recurring_task"),
        Type::List {
            item: Some(item), ..
        } if matches!(item.as_ref(), Type::Record { fields } if is_recurring_task_fields(fields)) => {
            Some("recurring")
        }
        _ => None,
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Timing {
    pub when: When,
    pub zone: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum When {
    Cron(String),
    Every(u32),
    At(String),
}

impl Timing {
    #[must_use]
    pub fn zoned(&self) -> bool {
        self.zone.as_deref().is_some_and(|zone| zone != "UTC")
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Header {
    pub events: Vec<Event>,
}

impl Header {
    #[must_use]
    pub fn scope(&self) -> Option<&str> {
        let mut values = self.events.iter().map(Event::value);
        let first = values.next()??;
        values.all(|value| value == Some(first)).then_some(first)
    }
    #[must_use]
    pub fn has_schedule(&self) -> bool {
        self.events
            .iter()
            .any(|event| matches!(event, Event::Schedule(_)))
    }
    #[must_use]
    pub fn has_plugin_trigger(&self) -> bool {
        self.events
            .iter()
            .any(|event| matches!(event, Event::Plugin { .. }))
    }
    #[must_use]
    pub fn has_scheduled_block_trigger(&self) -> bool {
        self.events.iter().any(|event| {
            matches!(
                event,
                Event::BlockTrigger { trigger_kind, .. }
                    if TriggerRegistry::global()
                        .find_by_trigger_kind(trigger_kind)
                        .is_some_and(|(_, desc)| !desc.locality.runs_on_device())
            )
        })
    }
    #[must_use]
    pub fn has_server_trigger(&self) -> bool {
        self.has_schedule() || self.has_plugin_trigger() || self.has_scheduled_block_trigger()
    }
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
    #[must_use]
    pub fn rule_in(&self, catalog: &PluginCatalog) -> Rule {
        self.rule_with(Plugins {
            catalog,
            lenient: false,
        })
    }
    #[must_use]
    pub fn rule(&self) -> Rule {
        let catalog = crate::plugins::catalog();
        self.rule_with(Plugins {
            catalog: &catalog,
            lenient: true,
        })
    }
}
#[derive(Clone, Copy, Debug)]
pub struct HeaderContext<'a> {
    pub env: &'a Env,
    pub page: &'a str,
    pub now: i64,
    pub plugins: Option<&'a PluginCatalog>,
    pub lenient_plugins: bool,
}

impl<'a> HeaderContext<'a> {
    fn plugin_lookup(self) -> Option<(&'a PluginCatalog, bool)> {
        self.plugins.map(|catalog| (catalog, self.lenient_plugins))
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HeaderCheck {
    pub header: Option<Header>,
    pub diagnostics: Vec<Diagnostic>,
}
const FORMS: &str = "an event is a value's .changed, .added, or .removed, a field's \
                     .changed (#Tasks.checked.changed), a dictionary's value by its keys \
                     (#Meta.owner.changed), schedule(\"<pattern>\"), every(<interval>), \
                     at(\"<date> <time>\"), or a plugin trigger (<plugin>.<trigger>)";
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
type Refusal = (Option<Range<usize>>, String);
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
fn expr_may_be_time_package(expr: &Expr) -> bool {
    match &expr.kind {
        Kind::Name(ident) => ident.text == "time",
        Kind::If {
            then, otherwise, ..
        } => {
            expr_may_be_time_package(then)
                || otherwise.as_deref().is_some_and(expr_may_be_time_package)
        }
        Kind::Binary {
            op: "??",
            left,
            right,
        } => expr_may_be_time_package(left) || expr_may_be_time_package(right),
        _ => false,
    }
}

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
        Kind::Field { receiver, field } => {
            if expr_may_be_time_package(receiver) && matches!(field.text.as_str(), "now" | "today")
            {
                return Err((
                    Some(receiver.from..field.to),
                    format!("A trigger input cannot depend on ‘time.{}’", field.text),
                ));
            }
            check_trigger_arg_expr(receiver, page)
        }
        Kind::Call {
            function,
            args,
            method,
        } => {
            if *method
                && args.first().is_some_and(expr_may_be_time_package)
                && matches!(function.text.as_str(), "now" | "today" | "since" | "till")
            {
                return Err((
                    Some(expr.from..expr.to),
                    format!("A trigger input cannot depend on ‘time.{}’", function.text),
                ));
            }
            for arg in args {
                check_trigger_arg_expr(arg, page)?;
            }
            Ok(())
        }
        Kind::List(args) | Kind::Template { items: args, .. } => {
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
fn event(
    item: &Expr,
    wrapped: &str,
    context: HeaderContext<'_>,
) -> Result<(Event, Option<String>), Refusal> {
    let whole = || (None, format!("This is no event: {FORMS}"));
    match &item.kind {
        Kind::Field { receiver, field } => {
            if let Kind::Name(alias) = &receiver.kind
                && let Some(resolved) =
                    plugin_trigger_event(wrapped, alias, field, &[], false, context)
            {
                return resolved;
            }
            let kind = field.text.as_str();
            let registry = TriggerRegistry::global();
            let candidates = registry.find_by_dsl_event_any(kind);
            if let Kind::Name(chip) = &receiver.kind
                && !candidates.is_empty()
            {
                let Some(address) = value_chip(&chip.text) else {
                    return Err(whole());
                };
                let allowed_names = || {
                    candidates
                        .iter()
                        .map(|(block, _)| block.display_name.to_ascii_lowercase())
                        .collect::<Vec<_>>()
                        .join(" or ")
                };
                if !matches!(address.at, crate::dsl::At::Block { .. }) {
                    return Err((
                        Some(field.from..field.to),
                        format!("Only a {} block has the .{kind} event", allowed_names()),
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
                let matched_desc = if matches!(ty, Type::Any) {
                    candidates.first().map(|(_, desc)| *desc)
                } else {
                    infer_block_type_from_dsl_type(ty)
                        .and_then(|block_type| registry.find_by_dsl_event(block_type, kind))
                };
                if let Some(desc) = matched_desc {
                    return Ok((
                        Event::BlockTrigger {
                            value: chip.text.clone(),
                            trigger_kind: desc.id.clone(),
                            dsl_event: desc.dsl_event.clone(),
                            args: Vec::new(),
                        },
                        None,
                    ));
                }
                return Err((
                    Some(field.from..field.to),
                    format!("Only a {} block has the .{kind} event", allowed_names()),
                ));
            }
            if !matches!(kind, "changed" | "added" | "removed") {
                return Err(whole());
            }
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
                (
                    Parts::Entries,
                    Type::List {
                        item: Some(item), ..
                    },
                ) => {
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
                (_, Type::Any | Type::List { item: None, .. }) => {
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
fn literal(arg: &Expr) -> Option<&str> {
    match &arg.kind {
        Kind::Str(text) => Some(text),
        _ => None,
    }
}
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
            crate::schedule::parse_cron(pattern.trim()).map_err(|error| (at(), error))?;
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
        let nine: Vec<String> = [1, 2, 3, 4, 5, 6, 8, 10, 12]
            .iter()
            .map(|n| format!("every({n} * time.minute)"))
            .collect();
        assert!(refused(&nine.join(", "), &p).0.contains("at most 8 events"));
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
    #[test]
    fn an_at_already_past_is_warned() {
        let p = page();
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
    #[test]
    fn trigger_args_reject_clock_reads() {
        let p = page();
        let mut with_trigger = crate::plugins::fixture();
        let hc_id = "0190a000-0000-7000-8000-00000000f003";
        let hc_chip = super::super::document::plugin_name(hc_id);
        with_trigger.plugins.push(crate::plugins::CatalogPlugin {
            id: hc_id.to_owned(),
            name: "HC".to_owned(),
            summary: String::new(),
            functions: Vec::new(),
            triggers: vec![crate::plugins::PluginTrigger {
                name: "ping".to_owned(),
                wit_name: "ping".to_owned(),
                about: String::new(),
                params: vec![crate::plugins::PluginParam {
                    name: "target".to_owned(),
                    ty: Type::Any,
                    about: String::new(),
                }],
                payload: Type::Dict,
                fields: BTreeMap::new(),
            }],
        });
        let base = context(&p);
        for expr in [
            "time.now",
            "time.now()",
            "time.today",
            "time.today()",
            "time.since(time.date(2026, 1, 1))",
            "time.till(time.date(2026, 1, 1))",
            "(if true { time }).now",
            "(if true { time }).now()",
            "(if false { 1 } else { time }).today",
            "(() ?? time).since(time.date(2026, 1, 1))",
        ] {
            let doc = import(&format!("{hc_chip}.ping({expr})"), None).unwrap();
            let checked = check_header(
                &doc,
                HeaderContext {
                    plugins: Some(&with_trigger),
                    lenient_plugins: false,
                    ..base
                },
            );
            assert!(
                checked.diagnostics.iter().any(
                    |d| d.severity == Severity::Error && d.message.contains("cannot depend on")
                ),
                "{expr}: {:?}",
                checked.diagnostics
            );
        }
    }
    #[test]
    fn cron_errors_have_no_double_prefix_and_reject_impossible_dates() {
        let p = page();
        let long_cron = format!("{}0 * * * *", "0,".repeat(60));
        let (msg, _) = refused(&format!("schedule(\"{long_cron}\")"), &p);
        assert!(msg.contains("holds at most 120 bytes"), "{msg}");
        assert!(
            !msg.contains("The pattern a pattern"),
            "double prefix in error message: {msg}"
        );
        let (feb30, _) = refused("schedule(\"0 0 30 2 *\")", &p);
        assert!(feb30.contains("never matches a calendar date"), "{feb30}");
    }
}
