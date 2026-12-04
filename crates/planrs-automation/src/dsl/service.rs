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
//! - `scan`: the chips of an expression, `value("<address>")` and
//!   `old("<address>")`, found by their characters alone (DR-0070).
//! - `check`: types an expression and says what is wrong with it.
//! - `complete`: what can be written at a cursor.

mod catalog;
mod check;
mod complete;
mod functions;
mod lists;
mod numbers;
mod parser;
mod rhai_own;
mod scan;
#[cfg(test)]
mod testing;
mod times;
mod tokens;

pub use catalog::{Function, functions};
pub use check::{check, to_run};
pub use complete::complete;
pub use functions::register;
pub use parser::filtered_list;
pub use scan::{
    CHIP_BYTES, Call, CallKind, MAX_ADDRESS_BYTES, counted_bytes, holds_a_long_address, scan,
};
pub use times::{from_script, time_package, time_value, to_script};
