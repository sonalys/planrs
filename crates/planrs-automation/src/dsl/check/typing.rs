use std::collections::BTreeMap;

use super::super::catalog::{
    Class, Form, Function, Returns, aggregated, functions, param_at, produces_ordered_list,
    takes_function, value_index,
};
use crate::dsl::Type;
use crate::engine;
use crate::plugins::CatalogPlugin;
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::dsl) struct Typed {
    pub(in crate::dsl) ty: Type,
    pub(in crate::dsl) literal: bool,
    pub(in crate::dsl) time: bool,
    pub(in crate::dsl) url: bool,
    pub(in crate::dsl) of: Of,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::dsl) enum Of {
    Value,
    Package,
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
pub(super) fn no_function(plugin: &CatalogPlugin, name: &str) -> String {
    let names: Vec<&str> = plugin
        .functions
        .iter()
        .map(|function| function.name.as_str())
        .collect();
    if names.is_empty() {
        format!(
            "The plugin ‘{}’ has no ‘{name}’; it has no functions",
            plugin.name
        )
    } else {
        format!(
            "The plugin ‘{}’ has no ‘{name}’; it has {}",
            plugin.name,
            names.join(", ")
        )
    }
}
pub(in crate::dsl) fn fits(actual: &Typed, expected: &Type) -> bool {
    match (&actual.ty, expected) {
        (Type::Any | Type::Nothing, _)
        | (_, Type::Any)
        | (Type::Integer, Type::Float)
        | (Type::Record { .. }, Type::Dict) => true,
        (Type::String, Type::Time) => actual.time,
        (Type::String, Type::Url) => actual.url,
        (Type::List { item: a, .. }, Type::List { item: b, .. }) => match (a, b) {
            (Some(a), Some(b)) => fits(&Typed::plain((**a).clone()), b),
            _ => true,
        },
        (_, Type::List { item: Some(b), .. }) if !matches!(b.as_ref(), Type::Any) => {
            fits(actual, b)
        }
        (Type::Record { fields: have }, Type::Record { fields: want }) => {
            have.iter().all(|(name, ty)| {
                want.get(name)
                    .is_some_and(|want| fits(&Typed::plain(ty.clone()), want))
            })
        }
        (actual, expected) => actual == expected,
    }
}
const fn is_text(ty: &Type) -> bool {
    matches!(
        ty,
        Type::String | Type::Url | Type::Color | Type::Reference | Type::User
    )
}
pub(in crate::dsl) fn fits_param(
    class: Class,
    arg: &Typed,
    first: &Typed,
    previous: &Typed,
) -> bool {
    let wants_function = class.is_function();
    let function = arg.of == Of::Function;
    if function || wants_function {
        return function && wants_function;
    }
    if matches!(arg.ty, Type::Any | Type::Nothing) {
        return true;
    }
    match class {
        Class::Any | Class::Condition => true,
        Class::Text => is_text(&arg.ty),
        Class::Number => matches!(arg.ty, Type::Integer | Type::Float),
        Class::Integer => arg.ty == Type::Integer,
        Class::Time => arg.ty == Type::Time || arg.time,
        Class::Duration => arg.ty == Type::Duration,
        Class::List => matches!(arg.ty, Type::List { .. }),
        Class::Object => matches!(arg.ty, Type::Record { .. } | Type::Dict),
        Class::Item => match &first.ty {
            Type::List {
                item: Some(item), ..
            } => alike(&Typed::plain((**item).clone()), arg),
            _ => true,
        },
        Class::Items => match &first.ty {
            Type::List {
                item: Some(item), ..
            } => appended_item(item, arg).is_some(),
            _ => true,
        },
        Class::Like => match (&first.ty, &arg.ty) {
            (
                Type::List {
                    item: Some(item), ..
                },
                Type::List {
                    item: Some(added), ..
                },
            ) => appended_item(item, &Typed::plain((**added).clone())).is_some(),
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
        Class::Amounts => list_of(&arg.ty, |item| {
            matches!(item, Type::Integer | Type::Float | Type::Duration)
        }),
        Class::Ordered => list_of(&arg.ty, |item| {
            matches!(
                item,
                Type::Integer | Type::Float | Type::Time | Type::Duration
            )
        }),
        Class::Texts => list_of(&arg.ty, is_text),
        Class::Test | Class::Each | Class::Fold | Class::AmountEach | Class::OrderedEach => false,
    }
}
fn appended_item(item: &Type, added: &Typed) -> Option<Type> {
    match (item, &added.ty) {
        (_, Type::Any | Type::Nothing) | (Type::Any, _) => Some(item.clone()),
        (Type::Nothing, ty) => Some(ty.clone()),
        (Type::Time, Type::String) | (Type::String, Type::Time) => None,
        _ => branches(&Typed::plain(item.clone()), added).map(|typed| typed.ty),
    }
}
fn appended(function: &Function, args: &[Typed]) -> Type {
    let Some((first, added)) = args.split_first() else {
        return Type::Any;
    };
    let mut unordered = first.ty.is_unordered_list();
    let mut item = match &first.ty {
        Type::List {
            item: Some(item), ..
        } => (**item).clone(),
        Type::List { item: None, .. } | Type::Nothing => Type::Nothing,
        _ => return Type::Any,
    };
    let lists = param_at(function, 1).is_some_and(|param| param.class == Class::Like);
    for arg in added {
        if lists && arg.ty.is_unordered_list() {
            unordered = true;
        }
        let added = match (&arg.ty, lists) {
            (
                Type::List {
                    item: Some(each), ..
                },
                true,
            ) => Typed::plain((**each).clone()),
            (_, true) => continue,
            (_, false) => arg.clone(),
        };
        match appended_item(&item, &added) {
            Some(next) => item = next,
            None => {
                return Type::List {
                    item: None,
                    unordered,
                };
            }
        }
    }
    Type::List {
        item: (!matches!(item, Type::Any | Type::Nothing)).then(|| Box::new(item)),
        unordered,
    }
}
pub(super) fn hint(name: &str, args: &[Typed]) -> &'static str {
    let text = |arg: &Typed| match &arg.ty {
        Type::List {
            item: Some(item), ..
        } => **item == Type::String,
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
                ty: Type::List {
                    item: Some(item), ..
                },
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
fn list_of(ty: &Type, holds: impl Fn(&Type) -> bool) -> bool {
    match ty {
        Type::List { item: None, .. } => true,
        Type::List {
            item: Some(item), ..
        } => matches!(**item, Type::Any | Type::Nothing) || holds(item),
        _ => false,
    }
}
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
fn alike(a: &Typed, b: &Typed) -> bool {
    match (&a.ty, &b.ty) {
        (Type::Any | Type::Nothing, _)
        | (_, Type::Any | Type::Nothing)
        | (Type::Integer | Type::Float, Type::Integer | Type::Float) => true,
        (Type::Time, Type::String) => b.literal,
        (Type::String, Type::Time) => a.literal,
        (Type::List { item: x, .. }, Type::List { item: y, .. }) => match (x, y) {
            (Some(x), Some(y)) => alike(&Typed::plain((**x).clone()), &Typed::plain((**y).clone())),
            _ => true,
        },
        (x, y) => x == y || (is_text(x) && is_text(y)),
    }
}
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
            Some(Type::List {
                item: Some(item), ..
            }) => (**item).clone(),
            _ => Type::Any,
        },
        Returns::Old => args.first().map_or(Type::Any, |arg| arg.ty.clone()),
        Returns::Same => {
            let index = value_index(function).unwrap_or_default();
            let value = args.get(index).map_or(&Type::Any, |arg| &arg.ty);
            let other = args.get(index + 1).map_or(&Type::Any, |arg| &arg.ty);
            if matches!(value, Type::Any | Type::Nothing) {
                other.clone()
            } else if let (
                Type::List {
                    item: a,
                    unordered: ua,
                },
                Type::List {
                    item: b,
                    unordered: ub,
                },
            ) = (value, other)
            {
                Type::List {
                    item: a.clone().or_else(|| b.clone()),
                    unordered: *ua || *ub,
                }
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
        Returns::List => list_result(function, args.first().map(|arg| &arg.ty)),
        Returns::Sum | Returns::Mean | Returns::Extreme if !takes_function(function) => {
            match args.first().map(|arg| &arg.ty) {
                Some(Type::List {
                    item: Some(item), ..
                }) => aggregated(function.returns, item),
                Some(Type::Nothing) => aggregated(function.returns, &Type::Nothing),
                _ => Type::Any,
            }
        }
        _ => Type::Any,
    }
}
pub(super) fn list_result(function: &Function, first: Option<&Type>) -> Type {
    match first {
        Some(Type::Nothing) => Type::list(None),
        Some(Type::List { item, unordered }) if produces_ordered_list(function) => {
            let still_unordered = *unordered
                && function.id == "sort"
                && matches!(
                    item.as_deref(),
                    None | Some(Type::Record { .. } | Type::Dict | Type::Any)
                );
            Type::List {
                item: item.clone(),
                unordered: still_unordered,
            }
        }
        Some(ty) => ty.clone(),
        None => Type::Any,
    }
}
pub(super) fn fixed(returns: Returns) -> Option<Type> {
    match returns {
        Returns::Boolean => Some(Type::Boolean),
        Returns::Text => Some(Type::String),
        Returns::Integer => Some(Type::Integer),
        Returns::Float => Some(Type::Float),
        Returns::Time => Some(Type::Time),
        Returns::Duration => Some(Type::Duration),
        Returns::User => Some(Type::User),
        Returns::Users => Some(Type::list(Some(Type::User))),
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
pub(in crate::dsl) fn builtin(name: &str) -> Option<Type> {
    match name {
        engine::NOW | engine::TODAY => Some(Type::Time),
        engine::TRIGGER => Some(Type::Record {
            fields: BTreeMap::from([
                ("kind".to_owned(), Type::String),
                ("handle".to_owned(), Type::String),
                ("added".to_owned(), Type::list(None)),
                ("removed".to_owned(), Type::list(None)),
            ]),
        }),
        _ => None,
    }
}
pub(in crate::dsl) fn members() -> impl Iterator<Item = &'static Function> {
    functions()
        .iter()
        .filter(|function| function.form == Form::Member)
}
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
        (
            Type::List {
                item: x,
                unordered: ux,
            },
            Type::List {
                item: y,
                unordered: uy,
            },
        ) => {
            let unordered = *ux || *uy;
            let item = match (x, y) {
                (Some(x), Some(y)) => Some(Box::new(
                    branches(&Typed::plain((**x).clone()), &Typed::plain((**y).clone()))?.ty,
                )),
                (Some(x), None) => Some(x.clone()),
                (None, Some(y)) => Some(y.clone()),
                (None, None) => None,
            };
            Typed::plain(Type::List { item, unordered })
        }
        _ => return None,
    })
}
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
