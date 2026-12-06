//! The language service behind [`super`]'s contract, in parts:
//!
//! - `catalog`: the functions and operators, with the types they take and
//!   give.
//! - `functions`, `lists`, and `times`: their implementations for the Rhai
//!   engine; `lists` reads and shapes lists, `numbers` compares numbers
//!   exactly; `times` also has Go's `time` package and the conversions of
//!   stored values to and from what a script holds.
//! - `rhai_own`: whether the engine has a function the catalog lacks.
//! - `tokens` and `parser`: the checker's own reader of the Rhai subset the
//!   DSL types.
//! - `scan`: the chips of an expression, names of ids only (`v_…`), and its
//!   calls of `old`, found by their characters alone (DR-0070).
//! - `document`: expressions as documents (DR-0074): the Rhai a document
//!   generates with its span map, the limits, the two-way check of its
//!   nodes, the import of pasted Rhai, and checking, completing, and
//!   running a document, everything told in its positions.
//! - `places`: where Rhai places a character, line and column, as its
//!   tokenizer counts them (DR-0074 decision 9, step 1).
//! - `header` and `scope`: a rule's header read from the Rhai its document
//!   generates, and the lexical scope rule its body is read by (DR-0071
//!   decision 4, package T1).
//! - `reads`: what an expression reads of each value, at the grain of a
//!   list's entries and fields (DR-0071 decision 7).
//! - `check`: types an expression and says what is wrong with it.
//! - `complete`: what can be written at a cursor.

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
pub(crate) use check::{PluginUse, Plugins, Rewrite, read, rewrite, rewrite_in, typed_with};
pub use check::{check, check_call, check_call_with, check_with, to_run, to_run_with};
pub use complete::{complete, complete_with};
pub use functions::register;
pub(crate) use functions::truthy;
pub use parser::filtered_list;
pub use scan::{Address, At, Found, What, column_chip, scan, value_chip};
pub(crate) use times::{from_plugin, to_plugin};
pub use times::{from_script, time_package, time_value, to_script};
