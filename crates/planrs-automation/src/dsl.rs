use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::model::ValueType;
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Type {
    Any,
    Nothing,
    String,
    Url,
    Reference,
    User,
    Integer,
    Float,
    Boolean,
    Time,
    Duration,
    List {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        item: Option<Box<Self>>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        unordered: bool,
    },
    Dict,
    Coordinates,
    Color,
    Record {
        fields: BTreeMap<String, Self>,
    },
}

impl Type {
    #[must_use]
    pub fn of(value_type: ValueType, item: Option<ValueType>) -> Self {
        match value_type {
            ValueType::String => Self::String,
            ValueType::Url => Self::Url,
            ValueType::Reference => Self::Reference,
            ValueType::User => Self::User,
            ValueType::Integer => Self::Integer,
            ValueType::Float => Self::Float,
            ValueType::Boolean => Self::Boolean,
            ValueType::Date => Self::Time,
            ValueType::List => Self::List {
                item: item.map(|item| Box::new(Self::of(item, None))),
                unordered: false,
            },
            ValueType::Dict => Self::Dict,
            ValueType::Coordinates => Self::Coordinates,
            ValueType::Color => Self::Color,
        }
    }
    #[must_use]
    pub fn list(item: Option<Self>) -> Self {
        Self::List {
            item: item.map(Box::new),
            unordered: false,
        }
    }
    #[must_use]
    pub fn unordered_list(item: Option<Self>) -> Self {
        Self::List {
            item: item.map(Box::new),
            unordered: true,
        }
    }
    #[must_use]
    pub const fn is_unordered_list(&self) -> bool {
        matches!(
            self,
            Self::List {
                unordered: true,
                ..
            }
        )
    }
    #[must_use]
    pub fn plural(&self) -> String {
        match self {
            Self::String => "text".into(),
            Self::Boolean => "booleans".into(),
            Self::Record { .. } => "objects".into(),
            Self::Dict => "dictionaries".into(),
            Self::List { .. } => "lists".into(),
            other => format!("{}s", other.label()),
        }
    }
    #[must_use]
    pub fn name(&self) -> String {
        let label = self.label();
        match self {
            Self::Any | Self::Nothing | Self::String | Self::List { .. } => label,
            Self::Record { .. } => format!("an {label}"),
            _ => format!("a {label}"),
        }
    }
    fn label(&self) -> String {
        match self {
            Self::Any => "anything".into(),
            Self::Nothing => "nothing".into(),
            Self::String => "text".into(),
            Self::Url => "link".into(),
            Self::Reference => "page".into(),
            Self::User => "user".into(),
            Self::Integer => "whole number".into(),
            Self::Float => "number".into(),
            Self::Boolean => "boolean".into(),
            Self::Time => "time".into(),
            Self::Duration => "duration".into(),
            Self::List {
                item: Some(item), ..
            } => format!("[]{}", item.label()),
            Self::List { item: None, .. } => "[]anything".into(),
            Self::Dict => "dictionary".into(),
            Self::Coordinates => "place".into(),
            Self::Color => "colour".into(),
            Self::Record { .. } => "object".into(),
        }
    }
}
pub type Env = BTreeMap<String, Type>;
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Error,
    Warning,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Diagnostic {
    pub from: usize,
    pub to: usize,
    pub severity: Severity,
    pub message: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Checked {
    #[serde(rename = "type")]
    pub ty: Type,
    pub understood: bool,
    pub diagnostics: Vec<Diagnostic>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompletionKind {
    Value,
    Field,
    Function,
    Keyword,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Completion {
    pub label: String,
    pub kind: CompletionKind,
    pub detail: String,
    pub info: String,
    pub insert: String,
    pub from: usize,
    pub to: usize,
}

mod catalog;
mod check;
mod complete;
pub mod document;
mod functions;
pub mod header;
mod lists;
mod numbers;
mod parser;
mod places;
pub mod reads;
mod rhai_own;
mod scan;
pub mod scope;
#[cfg(test)]
mod testing;
mod times;
mod tokens;

pub use catalog::{Function, functions};
pub(crate) use check::{
    PluginUse, Plugins, Rewrite, read, read_rule_with_calls, rewrite, rewrite_in, typed_with,
};
pub use check::{check, check_call, check_call_with, check_with, to_run, to_run_with};
pub use complete::{complete, complete_with};
pub use functions::register;
pub(crate) use functions::truthy;
pub use parser::filtered_list;
pub(crate) use parser::{
    Expr, Kind, expr_has_free_var, expr_structurally_equal, parse, substitute_expr, synthetic_expr,
    synthetic_ident,
};
pub use scan::{Address, At, Found, What, column_chip, plugin_chip, scan, value_chip};
pub(crate) use times::{from_plugin, to_plugin};
pub use times::{from_script, time_package, time_value, to_script};
