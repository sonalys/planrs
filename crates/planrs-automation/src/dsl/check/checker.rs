use std::collections::BTreeMap;

use super::super::catalog::{
    Class, Form, Function, GROUP, OLD_AT, Returns, USER, aggregated, functions, param_at,
    requires_ordered_list, takes_count,
};
use super::super::functions::{is_group_name, is_user_id};
use super::super::parser::{Expr, Ident, Kind};
use super::super::rhai_own::is_rhai_function;
use super::super::scan::{column_chip, plugin_chip, value_chip};
use super::super::scope::{CHANGES, Origin, Parts, Rule, lacks, origin};
use super::super::times::parse_time;
use super::typing::{
    Of, Typed, branches, builtin, capitalized, common, fits, fits_param, fits_plugin, fixed, hint,
    list_result, members, misfit, no_field, no_function, result,
};
use super::{MISSING, ONE_COMMAND, PluginUse, Plugins, TIME, diagnostic, is_chip};
use crate::dsl::{Diagnostic, Env, Severity, Type};
use crate::engine;
use crate::plugins::PluginFunctionKind;
const AS_NAME: &str = "A value picked with # is no name";
fn member_change(name: &str, value: Option<&str>) -> String {
    let write = format!(
        "The change's parts are functions, about the change and not the value: write \
         {name}(…) around the value picked with #"
    );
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
fn chip_of(expr: &Expr) -> Option<String> {
    match &expr.kind {
        Kind::Name(name) if value_chip(&name.text).is_some() => Some(name.text.clone()),
        _ => None,
    }
}

pub(super) struct Checker<'a> {
    env: &'a Env,
    plugins: Plugins<'a>,
    ask_engine: bool,
    pub(super) diagnostics: Vec<Diagnostic>,
    pub(super) zeros: Vec<Zero>,
    pub(super) truths: Vec<(usize, usize)>,
    pub(super) calls: Vec<PluginUse>,
    pub(super) command_at: Option<(usize, usize)>,
    pub(super) rule: Option<&'a Rule>,
    pub(super) items: BTreeMap<String, Option<Origin>>,
    pub(super) item_olds: Vec<(usize, usize, usize)>,
    pub(super) projections: Vec<Projection>,
    pub(super) user_interpolations: Vec<(usize, usize)>,
    pub(super) rich_templates: Vec<(usize, usize)>,
    template_depth: usize,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Projection {
    pub(super) after: usize,
    pub(super) to: usize,
    pub(super) field: String,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Zero {
    pub(super) at: usize,
    pub(super) bare: bool,
    pub(super) kind: &'static str,
}
pub(in crate::dsl) const DURATION_ZERO: &str = "duration";
pub(in crate::dsl) const NUMBER_ZERO: &str = "number";

impl<'a> Checker<'a> {
    pub(super) const fn new(env: &'a Env, plugins: Plugins<'a>, ask_engine: bool) -> Self {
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
            user_interpolations: Vec::new(),
            rich_templates: Vec::new(),
            template_depth: 0,
        }
    }
    fn inner<'b>(&self, env: &'b Env, ask_engine: bool) -> Checker<'b>
    where
        'a: 'b,
    {
        let mut inner = Checker::new(env, self.plugins, ask_engine);
        inner.rule = self.rule;
        inner.items.clone_from(&self.items);
        inner
    }
    fn plugin_call(
        &mut self,
        expr: &Expr,
        receiver: &Ident,
        installation_id: String,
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
        let catalog = self.plugins.catalog;
        let lenient = self.plugins.lenient;
        let (kind, returns) = match catalog.plugin(&installation_id) {
            None => {
                if !lenient {
                    self.report(
                        receiver.from,
                        receiver.to,
                        Severity::Error,
                        "This plugin is not installed or is turned off".to_owned(),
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
                    let named = format!("{}.{}", plugin.name, function.text);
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
            installation_id,
            function: function.text.clone(),
            kind,
            from: receiver.from,
            name_to: function.to,
            to: expr.to,
        });
        Typed::plain(returns)
    }
    pub(super) fn call_action(&mut self, tree: &Expr) {
        let catalog = self.plugins.catalog;
        let top = self
            .calls
            .iter()
            .find(|call| call.from == tree.from && call.to == tree.to)
            .map(|call| {
                let plugin_label = catalog
                    .plugin(&call.installation_id)
                    .map_or("a missing plugin", |plugin| plugin.name.as_str());
                (call.kind, format!("{plugin_label}.{}", call.function))
            });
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
    fn truth(&mut self, expr: &Expr, ty: &Type) {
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
    fn quietly(&self, expr: &Expr) -> Typed {
        self.inner(self.env, false).expr(expr)
    }
    pub(super) fn expect(
        &mut self,
        expr: &Expr,
        typed: &Typed,
        expected: &Type,
        span: (usize, usize),
    ) {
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

    pub(super) fn expr(&mut self, expr: &Expr) -> Typed {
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
                    url: crate::values::is_link(text),
                    of: Of::Value,
                };
            }
            Kind::Lambda { .. } => {
                self.report(expr.from, expr.to, Severity::Error, AS_VALUE.to_owned());
                return Typed::plain(Type::Any);
            }
            Kind::Name(name) => return self.name(name),
            Kind::Template { items, .. } => {
                let before = self.user_interpolations.len();
                self.template_depth += 1;
                for item in items {
                    self.interpolation(item);
                }
                self.template_depth -= 1;
                if self.template_depth == 0 && self.user_interpolations.len() > before {
                    self.rich_templates.push((expr.from, expr.to));
                }
                Type::String
            }
            Kind::List(items) => {
                let types: Vec<Type> = items.iter().map(|item| self.expr(item).ty).collect();
                Type::list(common(&types))
            }
            Kind::Map(entries) => {
                let mut fields = BTreeMap::new();
                for (key, value) in entries {
                    let ty = self.expr(value).ty;
                    if value_chip(&key.text).is_some() {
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
            Kind::Field { receiver, field }
                if matches!(
                    &receiver.kind,
                    Kind::Name(ident) if plugin_chip(&ident.text).is_some()
                ) =>
            {
                let Kind::Name(ident) = &receiver.kind else {
                    return Typed::plain(Type::Any);
                };
                let Some(installation_id) = plugin_chip(&ident.text) else {
                    return Typed::plain(Type::Any);
                };
                let catalog = self.plugins.catalog;
                match catalog.plugin(&installation_id) {
                    None => {
                        if !self.plugins.lenient {
                            self.report(
                                ident.from,
                                ident.to,
                                Severity::Error,
                                "This plugin is not installed or is turned off".to_owned(),
                            );
                        }
                    }
                    Some(plugin) if catalog.function(&installation_id, &field.text).is_none() => {
                        self.report(
                            expr.from,
                            expr.to,
                            Severity::Error,
                            no_function(plugin, &field.text),
                        );
                    }
                    Some(plugin) => {
                        self.report(
                            expr.from,
                            expr.to,
                            Severity::Error,
                            format!(
                                "‘{0}.{1}’ is a plugin's function: call it, as {0}.{1}(…)",
                                plugin.name, field.text
                            ),
                        );
                    }
                }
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
            Kind::Call {
                function,
                args: arg_exprs,
                method: true,
            } if matches!(
                arg_exprs.first(),
                Some(Expr { kind: Kind::Name(ident), .. }) if plugin_chip(&ident.text).is_some()
            ) =>
            {
                let Some((
                    Expr {
                        kind: Kind::Name(ident),
                        ..
                    },
                    rest,
                )) = arg_exprs.split_first()
                else {
                    return Typed::plain(Type::Any);
                };
                let Some(installation_id) = plugin_chip(&ident.text) else {
                    return Typed::plain(Type::Any);
                };
                return self.plugin_call(expr, ident, installation_id, function, rest);
            }
            Kind::Call {
                function,
                args: arg_exprs,
                method,
            } => {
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
                            if chosen.id == GROUP {
                                self.group_name(arg_exprs);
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
    fn interpolation(&mut self, item: &Expr) {
        let typed = self.expr(item);
        let (severity, message) = match &typed.ty {
            Type::User => {
                self.user_interpolations.push((item.from, item.to));
                return;
            }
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
    fn group_name(&mut self, args: &[Expr]) {
        let Some(name) = args.first() else {
            return;
        };
        let message = match &name.kind {
            Kind::Str(text) if is_group_name(text) => return,
            Kind::Str(text) => {
                format!(
                    "‘{text}’ is no group name: use lowercase letters, numbers, hyphens, and underscores"
                )
            }
            _ => "A group is written by its name, as text: group(\"…\")".to_owned(),
        };
        self.report(name.from, name.to, Severity::Error, message);
    }

    fn name(&mut self, name: &Ident) -> Typed {
        if name.text == TIME {
            return Typed::package();
        }
        if name.text == engine::TRIGGER
            && let Some(payload_ty) = self.rule.and_then(|rule| rule.trigger_payload.as_ref())
        {
            return Typed::plain(payload_ty.clone());
        }
        if let Some(ty) = builtin(&name.text).or_else(|| self.env.get(&name.text).cloned()) {
            return Typed::plain(ty);
        }
        let message = if value_chip(&name.text).is_some() {
            MISSING.to_owned()
        } else if let Some(installation_id) = plugin_chip(&name.text) {
            match self.plugins.catalog.plugin(&installation_id) {
                Some(plugin) => format!(
                    "‘{}’ is a plugin: call one of its functions after a ‘.’",
                    plugin.name
                ),
                None => "This plugin is not installed or is turned off".to_owned(),
            }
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
            Type::List {
                item: Some(item),
                unordered,
            } if matches!(item.as_ref(), Type::Record { .. }) => {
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
                        unordered: *unordered,
                    };
                }
                let message = if column_chip(&field.text).is_some() {
                    MISSING.to_owned()
                } else {
                    no_field(&field.text, fields)
                };
                self.report(field.from, field.to, Severity::Error, message);
            }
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
    fn unknown(
        &mut self,
        name: &str,
        form: Form,
        args: &[Typed],
        name_span: (usize, usize),
        span: (usize, usize),
    ) {
        let (report_span, severity, message) = if form == Form::Member {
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
                name_span,
                Severity::Error,
                format!(
                    "The time package has no ‘{member}’; it has {}",
                    names.join(", ")
                ),
            )
        } else if is_chip(name) {
            (
                name_span,
                Severity::Error,
                format!("{AS_NAME}: it is called as no function"),
            )
        } else if !self.ask_engine {
            return;
        } else if form == Form::Call
            && let Some(error) = rhai_builtin_receiver_error(name, args)
        {
            (span, Severity::Error, error)
        } else if is_rhai_function(name) {
            (
                name_span,
                Severity::Warning,
                format!("‘{name}’ is Rhai's own: it is not type-checked"),
            )
        } else {
            (
                name_span,
                Severity::Error,
                format!("‘{name}’ is not a function of this language"),
            )
        };
        self.report(report_span.0, report_span.1, severity, message);
    }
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
            self.unknown(name, form, args, name_span, span);
            return (Type::Any, None);
        }
        let anything = Typed::plain(Type::Any);
        let first = args.first().unwrap_or(&anything);
        let texts = form == Form::Infix && args.iter().all(|arg| arg.literal);
        let fits_shape = |function: &Function| {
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
        let fits_args = |function: &Function| {
            !(requires_ordered_list(function) && first.ty.is_unordered_list())
                && fits_shape(function)
        };
        let mut fitting = candidates
            .iter()
            .copied()
            .filter(|function| fits_args(function));
        if let Some(function) = fitting.next() {
            let ty = result(function, args);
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
        if first.ty.is_unordered_list()
            && let Some(function) = candidates
                .iter()
                .copied()
                .find(|function| requires_ordered_list(function) && fits_shape(function))
        {
            let message = match &first.ty {
                Type::List { item: None, .. } => format!(
                    "Table rows have no fixed order: sort them with .sort_by(…) before using ‘{name}’"
                ),
                Type::List {
                    item: Some(item), ..
                } if matches!(item.as_ref(), Type::Record { .. } | Type::Dict | Type::Any) => {
                    format!(
                        "Table rows have no fixed order: sort them with .sort_by(…) before using ‘{name}’"
                    )
                }
                _ => format!(
                    "Values from a table have no fixed order: sort them with .sort() before using ‘{name}’"
                ),
            };
            self.report(span.0, span.1, Severity::Error, message);
            return (result(function, args), Some(function));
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
            format!(
                "‘{name}’ takes {}; got {got}{}",
                takes.join("; or "),
                hint(name, args)
            ),
        );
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
    fn lambdas(
        &mut self,
        function: &Function,
        name: &str,
        exprs: &[Expr],
        args: &[Typed],
        given: Type,
    ) -> Type {
        let item = match args.first().map(|first| &first.ty) {
            Some(Type::List {
                item: Some(item), ..
            }) => (**item).clone(),
            _ => Type::Any,
        };
        let iterated = exprs.first().and_then(root);
        let from = exprs.first().and_then(origin);
        let mut body_type = None;
        for ((param, expr), arg) in function.params.iter().zip(exprs).zip(args) {
            let Kind::Lambda { params, body } = &expr.kind else {
                continue;
            };
            let (types, wanted, origins) = match param.class {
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
            Returns::List => list_result(function, args.first().map(|first| &first.ty)),
            Returns::Sum | Returns::Mean | Returns::Extreme => {
                body_type.map_or(given, |ty| aggregated(function.returns, &ty))
            }
            Returns::Mapped => Type::List {
                item: body_type
                    .filter(|ty| !matches!(ty, Type::Any | Type::Nothing))
                    .map(Box::new),
                unordered: args
                    .first()
                    .is_some_and(|first| first.ty.is_unordered_list()),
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
        self.user_interpolations
            .append(&mut inner.user_interpolations);
        self.rich_templates.append(&mut inner.rich_templates);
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
pub(in crate::dsl) const LIST_FUNCTIONS: [&str; 14] = [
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
const AS_VALUE: &str = "A function is written only as what filter, map, reduce, all, any, \
                        count, find, sum, avg, min, max, median, percentile, or sort_by is given";
fn root(expr: &Expr) -> Option<String> {
    match &expr.kind {
        Kind::Name(name) => Some(name.text.clone()),
        Kind::Field { receiver, .. } => root(receiver),
        Kind::Call { args, .. } => args.first().and_then(root),
        _ => None,
    }
}
fn reads(expr: &Expr, list: &str) -> Option<(usize, usize)> {
    match &expr.kind {
        Kind::Name(name) if name.text == list => Some((name.from, name.to)),
        Kind::Name(_)
        | Kind::Int(_)
        | Kind::Float(_)
        | Kind::Str(_)
        | Kind::Bool(_)
        | Kind::Unit => None,
        Kind::List(items) | Kind::Call { args: items, .. } | Kind::Template { items, .. } => {
            items.iter().find_map(|item| reads(item, list))
        }
        Kind::Map(entries) => entries.iter().find_map(|(_, value)| reads(value, list)),
        Kind::Field { receiver, .. } => reads(receiver, list),
        Kind::Binary { left, right, .. } => reads(left, list).or_else(|| reads(right, list)),
        Kind::Unary { operand, .. } => reads(operand, list),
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

fn rhai_builtin_receiver_error(name: &str, args: &[Typed]) -> Option<String> {
    let expected = match name {
        "len" => "text, []anything, or an object",
        "chars" => "text",
        _ => return None,
    };
    let valid = match args {
        [arg] if arg.of == Of::Value => match name {
            "len" => matches!(
                arg.ty,
                Type::Any
                    | Type::String
                    | Type::Url
                    | Type::Color
                    | Type::Reference
                    | Type::User
                    | Type::List { .. }
                    | Type::Dict
                    | Type::Coordinates
                    | Type::Record { .. }
            ),
            "chars" => matches!(
                arg.ty,
                Type::Any | Type::String | Type::Url | Type::Color | Type::Reference | Type::User
            ),
            _ => unreachable!(),
        },
        _ => false,
    };
    if valid {
        return None;
    }
    let got = if args.is_empty() {
        "nothing".to_owned()
    } else {
        args.iter()
            .map(|arg| arg.ty.name())
            .collect::<Vec<_>>()
            .join(", ")
    };
    Some(format!("‘{name}’ takes {expected}; got {got}"))
}
