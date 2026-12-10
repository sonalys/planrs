//! Type representation, compatibility, parameter matching, and catalog result
//! typing for the automation DSL checker.

use std::collections::BTreeMap;

use super::super::catalog::{
    Class, Form, Function, Returns, aggregated, functions, param_at, takes_function, value_index,
};
use crate::dsl::Type;
use crate::engine;
use crate::plugins::CatalogPlugin;

/// A type, and what else the checker knows of the value: whether it is a
/// string literal (which a time may be compared with), one that reads as a
/// time (which fits where a time is taken), or the `time` package.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::dsl) struct Typed {
    pub(in crate::dsl) ty: Type,
    pub(in crate::dsl) literal: bool,
    pub(in crate::dsl) time: bool,
    pub(in crate::dsl) url: bool,
    pub(in crate::dsl) of: Of,
}

/// What a typed expression is besides its type.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::dsl) enum Of {
    /// A value.
    Value,
    /// The `time` package, whose members are read after it.
    Package,
    /// A lambda written as an argument, typed once the call is known
    /// (DR-0065).
    Function,
}

impl Typed {
    pub(in crate::dsl) const fn plain(ty: Type) -> Self {
        Self {
            ty,
            literal: false,
            time: false,
            url: false,
            of: Of::Value,
        }
    }

    pub(super) const fn package() -> Self {
        Self {
            ty: Type::Any,
            literal: false,
            time: false,
            url: false,
            of: Of::Package,
        }
    }

    pub(super) const fn function() -> Self {
        Self {
            ty: Type::Any,
            literal: false,
            time: false,
            url: false,
            of: Of::Function,
        }
    }
}

/// Whether an argument of type `arg` fits a plugin's parameter of type
/// `ty`: as a value fits where it is written (FR-AUTO-130), a value held as
/// text where text is taken, and an object of `lat` and `lng` numbers
/// where a place is.
pub(super) fn fits_plugin(arg: &Typed, ty: &Type) -> bool {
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
pub(super) fn no_function(plugin: &CatalogPlugin, name: &str) -> String {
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
pub(in crate::dsl) fn fits(actual: &Typed, expected: &Type) -> bool {
    match (&actual.ty, expected) {
        (Type::Any | Type::Nothing, _)
        | (_, Type::Any)
        | (Type::Integer, Type::Float)
        | (Type::Record { .. }, Type::Dict) => true,
        (Type::String, Type::Time) => actual.time,
        (Type::String, Type::Url) => actual.url,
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
pub(in crate::dsl) fn fits_param(
    class: Class,
    arg: &Typed,
    first: &Typed,
    previous: &Typed,
) -> bool {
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
pub(super) fn hint(name: &str, args: &[Typed]) -> &'static str {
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
pub(super) fn misfit(class: Class, ty: &Type) -> Option<&'static str> {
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
pub(in crate::dsl) fn result(function: &Function, args: &[Typed]) -> Type {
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
pub(super) const fn fixed(returns: Returns) -> Option<Type> {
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
pub(in crate::dsl) fn builtin(name: &str) -> Option<Type> {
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
pub(in crate::dsl) fn members() -> impl Iterator<Item = &'static Function> {
    functions()
        .iter()
        .filter(|function| function.form == Form::Member)
}

/// "This object has no ‘x’; its fields are a, b".
pub(super) fn no_field(name: &str, fields: &BTreeMap<String, Type>) -> String {
    if fields.is_empty() {
        format!("This object has no ‘{name}’; it has no fields")
    } else {
        format!(
            "This object has no ‘{name}’; its fields are {}",
            fields.keys().cloned().collect::<Vec<_>>().join(", ")
        )
    }
}

/// The one type two branches give: the same type, a number for a whole
/// number and a number, text for two values held as text, a time for a
/// time and text that reads as one, the other's for one that is not there;
/// `None` when they do not fit each other.
pub(super) fn branches(a: &Typed, b: &Typed) -> Option<Typed> {
    Some(match (&a.ty, &b.ty) {
        (Type::Any, _) | (_, Type::Any) => Typed::plain(Type::Any),
        (Type::Nothing, _) => b.clone(),
        (_, Type::Nothing) => a.clone(),
        (x, y) if x == y => Typed {
            ty: x.clone(),
            literal: a.literal && b.literal,
            time: a.time && b.time,
            url: a.url && b.url,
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
pub(super) fn common(types: &[Type]) -> Option<Type> {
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

pub(super) fn capitalized(text: &str) -> String {
    let mut chars = text.chars();
    chars.next().map_or_else(String::new, |first| {
        first.to_uppercase().chain(chars).collect()
    })
}
