//! The automation DSL's language service (DR-0063): Rhai expressions read
//! as typed calls, `[types in] -> function -> [type out]`.
//!
//! - [`functions`] is the catalog: every function and operator the DSL
//!   knows, with the types it takes and the type it gives.
//! - [`register`] adds the catalog's functions to the Rhai engine, each
//!   safe for a value that is not there (`()`).
//! - [`check`] reads an expression against the types of the names it may
//!   use and says what type it gives and what is wrong with it, by position.
//! - [`complete`] offers what can be written at a cursor: names, the fields
//!   of a record, and the functions that take the type before a `.`.
//!
//! The same code runs in the browser (WASM) and on the server.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::model::ValueType;

/// The type of an expression, as far as it is known before it runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Type {
    /// Not known: anything fits, and it fits anything.
    Any,
    /// `()`: a value that is not there.
    Nothing,
    String,
    Url,
    Reference,
    User,
    Integer,
    Float,
    Boolean,
    /// A moment, as Go's `time.Time`: a date property is one at midnight
    /// UTC, `now` is one.
    Time,
    /// A length of time, as Go's `time.Duration`: `2 * time.hour`.
    Duration,
    /// A list, with the type of its items when known: a value, or an
    /// object (a checklist's entries, a table's rows; DR-0065).
    List {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        item: Option<Box<Self>>,
    },
    Dict,
    Coordinates,
    Color,
    /// An object with named, typed fields: a checklist entry
    /// (`{ checked, label }`), a table row (a field a column).
    Record {
        fields: BTreeMap<String, Self>,
    },
}

impl Type {
    /// The type of a stored value of `value_type` (a list's items of
    /// `item`).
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
            },
            ValueType::Dict => Self::Dict,
            ValueType::Coordinates => Self::Coordinates,
            ValueType::Color => Self::Color,
        }
    }

    /// How people read many of the type: "text", "whole numbers",
    /// "objects".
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

    /// How people read the type: "text", "a whole number", "a boolean"; a
    /// list as `[]` and its item's type, with no article: "[]text",
    /// "[][]whole number", "[]anything" when its items' is not known
    /// (FR-AUTO-100).
    #[must_use]
    pub fn name(&self) -> String {
        let label = self.label();
        match self {
            Self::Any | Self::Nothing | Self::String | Self::List { .. } => label,
            Self::Record { .. } => format!("an {label}"),
            _ => format!("a {label}"),
        }
    }

    /// The type as a label, with no article: "text", "whole number",
    /// "[]text" (FR-AUTO-100).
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
            Self::List { item: Some(item) } => format!("[]{}", item.label()),
            Self::List { item: None } => "[]anything".into(),
            Self::Dict => "dictionary".into(),
            Self::Coordinates => "place".into(),
            Self::Color => "colour".into(),
            Self::Record { .. } => "object".into(),
        }
    }
}

/// The names an expression may use, with their types. `now`, `today`, and
/// `trigger` are always there and need no entry.
pub type Env = BTreeMap<String, Type>;

/// How bad a [`Diagnostic`] is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    /// The expression cannot run, or does not give what is asked of it.
    Error,
    /// It runs, but something could not be checked.
    Warning,
}

/// Something to tell the writer about a part of an expression. `from` and
/// `to` are offsets in UTF-16 code units, as a browser counts them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Diagnostic {
    pub from: usize,
    pub to: usize,
    pub severity: Severity,
    pub message: String,
}

/// What [`check`] found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Checked {
    /// The type the expression gives; [`Type::Any`] when not known.
    #[serde(rename = "type")]
    pub ty: Type,
    /// Whether the DSL's own reader understood the whole expression. When
    /// it did not, the expression may still be Rhai that runs: it is then
    /// not type-checked.
    pub understood: bool,
    pub diagnostics: Vec<Diagnostic>,
}

/// What a [`Completion`] offers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompletionKind {
    Value,
    Field,
    Function,
    Keyword,
}

/// One thing that can be written at the cursor: replace `from..to` (UTF-16
/// offsets) with `insert`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Completion {
    pub label: String,
    pub kind: CompletionKind,
    /// Its types in a line: `text → a boolean`, `a whole number`.
    pub detail: String,
    /// One sentence on what it does.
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
