//! The Rhai engine every automation expression runs on (DR-0062).
//!
//! Only expressions are compiled: no statements, no assignments, no loops,
//! no named functions, no modules, and no clock; a lambda only as what a
//! list function is given (DR-0065), which the checker holds to. Every run is bounded in operations, nesting, and
//! the size of what it builds, so an expression always ends, the same way in
//! the browser and on the server.

use rhai::{AST, Dynamic, Engine, Scope};
use serde_json::Value;
use std::cell::Cell;

use crate::dsl::Type;

/// How many operations one expression may take.
pub const MAX_OPERATIONS: u64 = 100_000;
/// The most operations one run takes over all its expressions (DR-0065): a
/// For each evaluates its writes for every item, up to 1,000 of them.
pub const MAX_RUN_OPERATIONS: u64 = 1_000_000;
/// How deeply one expression may nest.
pub(crate) const MAX_EXPRESSION_DEPTH: usize = 32;
/// The longest string an expression may build, in bytes.
pub(crate) const MAX_STRING_BYTES: usize = 16 * 1024;
/// The longest array an expression may build.
pub(crate) const MAX_ARRAY_LENGTH: usize = 1_000;
/// The most keys an object an expression builds may hold.
pub(crate) const MAX_MAP_KEYS: usize = 256;
/// How deeply calls of lambdas may nest (DR-0065): a backstop, as the
/// checker lets no lambda call another of itself.
pub(crate) const MAX_CALL_LEVELS: usize = 16;

/// Names every expression may read besides the automation's handles.
pub(crate) const NOW: &str = "now";
pub(crate) const TODAY: &str = "today";
pub(crate) const TRIGGER: &str = "trigger";
/// The values as they were before the change that runs the automation.
pub(crate) const OLD: &str = "old";
/// The hidden field an item of a rule's change carries, holding its
/// fields as they were (DR-0071 decision 4): `old(item.field)` runs as
/// `item.__old.field`. Written by hand, it is refused as the language's own
/// name (`__`), so it is neither forged nor read (the T1 review).
pub(crate) const OLD_FIELD: &str = "__old";

/// The hidden name a run binds the change's value `call` (`old`, `added`,
/// `removed`, `edited`) of the value named `value` to, in a rule scoped to
/// it (DR-0071 decision 4): `old(#X)` runs as `__old_<X>`. The language's
/// own (`__`), so it is never written by hand.
pub(crate) fn change_name(call: &str, value: &str) -> String {
    format!("__{call}_{value}")
}
/// The time package, as Go's: `time.hour`, `time.since(t)`.
pub(crate) const TIME: &str = "time";

/// Keywords and functions no expression may name: they evaluate code, print,
/// or reach functions by name.
const DISABLED_SYMBOLS: [&str; 9] = [
    "eval",
    "print",
    "debug",
    "Fn",
    "call",
    "curry",
    "import",
    "export",
    "is_def_fn",
];

thread_local! {
    /// One engine a thread: Rhai is built without `sync` (DR-0065), so a
    /// shared value in use is an error at once, never a wait.
    static ENGINE: Engine = build_engine();
    /// The operations the run on this thread may still take; none counted
    /// outside a run.
    static BUDGET: Cell<u64> = const { Cell::new(u64::MAX) };
    /// The operations the expression being evaluated may still take.
    static LEFT: Cell<u64> = const { Cell::new(MAX_OPERATIONS) };
}

/// What stops an expression once the run's budget is spent.
const OVER_BUDGET: &str = "the run takes too many operations";
/// What stops an expression past its own operations.
const OVER_LIMIT: &str = "the expression takes too many operations";

/// Starts counting an expression's operations afresh, as [`evaluate`]
/// does.
pub(crate) fn start_expression() {
    LEFT.set(MAX_OPERATIONS);
}

/// Draws `operations` from what the expression and the run may still take,
/// as every step Rhai counts does: a native list function charges the
/// length of the list it goes through (`FR-AUTO-074`), so a stored list
/// longer than the engine's own cap is charged as long as it is. Past
/// either, the evaluation stops as the count stops it.
pub(crate) fn charge(operations: usize) -> Result<(), Box<rhai::EvalAltResult>> {
    let operations = u64::try_from(operations).unwrap_or(u64::MAX);
    let (left, budget) = (LEFT.get(), BUDGET.get());
    let why = if left < operations {
        LEFT.set(0);
        OVER_LIMIT
    } else if budget < operations {
        BUDGET.set(0);
        OVER_BUDGET
    } else {
        LEFT.set(left - operations);
        BUDGET.set(budget - operations);
        return Ok(());
    };
    Err(Box::new(rhai::EvalAltResult::ErrorTerminated(
        Dynamic::from(why),
        rhai::Position::NONE,
    )))
}

/// The operations the expression being evaluated may still take, for tests
/// of what native work charges.
#[cfg(test)]
pub(crate) fn operations_left() -> u64 {
    LEFT.get()
}

/// Runs `body` as one run: every expression it evaluates draws on one
/// budget of [`MAX_RUN_OPERATIONS`] (DR-0065).
pub(crate) fn run_budget<T>(body: impl FnOnce() -> T) -> T {
    /// Puts the budget back however the run ends, a caught panic too, so
    /// what the thread evaluates next is not left without one.
    struct Restore(u64);
    impl Drop for Restore {
        fn drop(&mut self) {
            BUDGET.set(self.0);
        }
    }
    let _restore = Restore(BUDGET.replace(MAX_RUN_OPERATIONS));
    body()
}

/// The engine expressions run on. Built raw, with only the packages an
/// expression needs: arithmetic, logic, strings, maths, arrays, maps, bit
/// fields, and ranges. Rhai's language core is left out on purpose: it holds
/// `sleep`, `exit`, `parse_json`, and the tag functions, which `no_time`
/// does not remove and `disable_symbol` cannot reach (they are functions,
/// not keywords); `sleep` blocks a server thread and panics in WASM.
fn build_engine() -> Engine {
    use rhai::packages::{
        ArithmeticPackage, BasicArrayPackage, BasicIteratorPackage, BasicMapPackage,
        BasicMathPackage, BasicStringPackage, BitFieldPackage, LogicPackage, MoreStringPackage,
        Package as _,
    };
    let mut engine = Engine::new_raw();
    // Values are constants of the scope; the optimizer would fold an
    // operator on them with Rhai's built-in rule before the language's own
    // (a time compared with text) is asked.
    engine.set_optimization_level(rhai::OptimizationLevel::None);
    ArithmeticPackage::new().register_into_engine(&mut engine);
    LogicPackage::new().register_into_engine(&mut engine);
    BasicStringPackage::new().register_into_engine(&mut engine);
    MoreStringPackage::new().register_into_engine(&mut engine);
    BasicMathPackage::new().register_into_engine(&mut engine);
    BasicArrayPackage::new().register_into_engine(&mut engine);
    BasicMapPackage::new().register_into_engine(&mut engine);
    BasicIteratorPackage::new().register_into_engine(&mut engine);
    BitFieldPackage::new().register_into_engine(&mut engine);
    // The DSL's own functions, each safe for a value that is not there.
    crate::dsl::register(&mut engine);
    // What a run calls a plugin by (DR-0073).
    crate::plugins::register(&mut engine);
    engine.set_allow_looping(false);
    engine.set_allow_loop_expressions(false);
    engine.set_allow_statement_expression(false);
    engine.set_allow_shadowing(false);
    engine.set_strict_variables(true);
    engine.set_fail_on_invalid_map_property(false);
    engine.set_max_operations(MAX_OPERATIONS);
    // Every operation counts against the expression's limit and the run's
    // budget (`run_budget`), those of a lambda's calls too: Rhai counts a
    // call of a function value from zero, so its own limit does not see
    // them, but it reports each operation here (DR-0065).
    engine.on_progress(|_| {
        let (left, budget) = (LEFT.get(), BUDGET.get());
        if left == 0 {
            return Some(Dynamic::from(OVER_LIMIT));
        }
        if budget == 0 {
            return Some(Dynamic::from(OVER_BUDGET));
        }
        LEFT.set(left - 1);
        BUDGET.set(budget - 1);
        None
    });
    engine.set_max_expr_depths(MAX_EXPRESSION_DEPTH, MAX_EXPRESSION_DEPTH);
    engine.set_max_call_levels(MAX_CALL_LEVELS);
    engine.set_max_string_size(MAX_STRING_BYTES);
    engine.set_max_array_size(MAX_ARRAY_LENGTH);
    engine.set_max_map_size(MAX_MAP_KEYS);
    for symbol in DISABLED_SYMBOLS {
        engine.disable_symbol(symbol);
    }
    engine.on_print(|_| {});
    engine.on_debug(|_, _, _| {});
    engine
}

/// The scope an automation's expressions compile and run against: every
/// handle, `now`, `today`, and `trigger`, each a constant.
pub(crate) struct Bindings {
    scope: Scope<'static>,
}

impl Bindings {
    /// Names only, for compiling: every value is `()`.
    pub(crate) fn names<'a>(handles: impl IntoIterator<Item = &'a str>) -> Self {
        let mut scope = Scope::new();
        for name in handles.into_iter().chain([NOW, TODAY, TRIGGER, OLD, TIME]) {
            scope.push_constant_dynamic(name.to_owned(), Dynamic::UNIT);
        }
        Self { scope }
    }

    /// Values for a run: each variable with its type (a date read as a
    /// time), `old` likewise, and `now`, `today`, and `time` as the one
    /// moment `now` (milliseconds since the Unix epoch).
    pub(crate) fn values(
        handles: impl IntoIterator<Item = (String, Value, Type)>,
        now: i64,
        trigger: &Value,
        old: (Value, Type),
    ) -> Result<Self, String> {
        let mut scope = Scope::new();
        for (name, value, ty) in handles.into_iter().chain([(OLD.to_owned(), old.0, old.1)]) {
            scope.push_constant_dynamic(name, crate::dsl::to_script(&value, &ty)?);
        }
        let today = chrono::DateTime::from_timestamp_millis(now).map_or_else(String::new, |time| {
            time.date_naive().format("%Y-%m-%d").to_string()
        });
        scope.push_constant_dynamic(NOW, crate::dsl::time_value(now));
        scope.push_constant_dynamic(
            TODAY,
            crate::dsl::to_script(&Value::String(today), &Type::Time)?,
        );
        scope.push_constant_dynamic(TRIGGER, to_dynamic(trigger)?);
        scope.push_constant_dynamic(TIME, crate::dsl::time_package(now));
        Ok(Self { scope })
    }

    /// Runs `body` with `name` bound to `value` (read as `ty`), hiding a
    /// value of that name, and unbinds it after: a For each's item, or its
    /// list narrowed to one item (DR-0065).
    pub(crate) fn with<T>(
        &mut self,
        name: &str,
        value: &Value,
        ty: &Type,
        body: impl FnOnce(&mut Self) -> Result<T, String>,
    ) -> Result<T, String> {
        let size = self.scope.len();
        self.scope
            .push_constant_dynamic(name.to_owned(), crate::dsl::to_script(value, ty)?);
        let result = body(self);
        self.scope.rewind(size);
        result
    }

    /// Binds `name` to `value` for what is compiled and run after: a Call
    /// action's answer (DR-0073), `()` when compiling.
    pub(crate) fn bind(&mut self, name: &str, value: Dynamic) {
        self.scope.push_constant_dynamic(name.to_owned(), value);
    }

    /// How many names are bound, for [`Self::rewind`].
    pub(crate) fn len(&self) -> usize {
        self.scope.len()
    }

    /// Unbinds every name bound after `size` were ([`Self::len`]).
    pub(crate) fn rewind(&mut self, size: usize) {
        self.scope.rewind(size);
    }

    /// Binds `name` to `value` read as `ty`, hiding a value of that name,
    /// until [`Self::rewind`]: a rule's change's values (DR-0071).
    pub(crate) fn bind_value(
        &mut self,
        name: &str,
        value: &Value,
        ty: &Type,
    ) -> Result<(), String> {
        let value = crate::dsl::to_script(value, ty)?;
        self.scope.push_constant_dynamic(name.to_owned(), value);
        Ok(())
    }

    /// The same as [`Self::with`] for compiling: `name` bound to `()`.
    pub(crate) fn with_name<T>(&mut self, name: &str, body: impl FnOnce(&Self) -> T) -> T {
        let size = self.scope.len();
        self.scope
            .push_constant_dynamic(name.to_owned(), Dynamic::UNIT);
        let result = body(self);
        self.scope.rewind(size);
        result
    }
}

/// Compiles one expression against `bindings`, refusing anything that is not
/// an expression, names a variable the scope lacks, or uses a disabled
/// feature.
pub(crate) fn compile(bindings: &Bindings, expression: &str) -> Result<AST, String> {
    ENGINE
        .with(|engine| engine.compile_expression_with_scope(&bindings.scope, expression))
        .map_err(|error| error.to_string())
}

/// Runs a compiled expression and returns its value as JSON: a time as
/// its date or RFC 3339 text. A duration, and a float that is no number
/// (`0.0 / 0.0`), fail: neither can be stored.
pub(crate) fn evaluate(bindings: &mut Bindings, ast: &AST) -> Result<Value, String> {
    crate::dsl::from_script(&evaluate_value(bindings, ast)?)
}

/// Runs a compiled expression and returns its value as the script holds
/// it: a Call action's answer (DR-0073).
pub(crate) fn evaluate_value(bindings: &mut Bindings, ast: &AST) -> Result<Dynamic, String> {
    start_expression();
    ENGINE
        .with(|engine| engine.eval_ast_with_scope::<Dynamic>(&mut bindings.scope, ast))
        .map_err(|error| stopped(&error).unwrap_or_else(|| error.to_string()))
}

/// Rhai's error and the place it gives, kept as Rhai holds it rather than
/// read back from its text (DR-0074 decision 9): the message without any
/// place, and the line and the column (each from 1) in the text compiled;
/// none when Rhai gives no place.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Placed {
    pub(crate) message: String,
    pub(crate) at: Option<(usize, usize)>,
}

/// A message with every place Rhai wrote into it (`(line L, position P)`,
/// a lambda's inside its call's) left out: its places are in the text Rhai
/// compiled, not in what was written.
fn without_places(message: &str) -> String {
    const OPEN: &str = " (line ";
    let mut out = String::with_capacity(message.len());
    let mut rest = message;
    while let Some(at) = rest.find(OPEN) {
        let (before, place) = rest.split_at(at);
        out.push_str(before);
        let close = place.find(')').filter(|close| {
            place
                .get(OPEN.len()..*close)
                .and_then(|inside| inside.split_once(", position "))
                .is_some_and(|(line, column)| {
                    line.bytes().all(|byte| byte.is_ascii_digit())
                        && column.bytes().all(|byte| byte.is_ascii_digit())
                })
        });
        if let Some(close) = close {
            rest = place.get(close + 1..).unwrap_or_default();
        } else {
            out.push_str(OPEN);
            rest = place.get(OPEN.len()..).unwrap_or_default();
        }
    }
    out.push_str(rest);
    out
}

/// The line and the column of a place of Rhai's, each from 1.
fn place_of(position: rhai::Position) -> Option<(usize, usize)> {
    Some((position.line()?, position.position()?))
}

/// [`compile`], its refusal with its place.
pub(crate) fn compile_placed(bindings: &Bindings, expression: &str) -> Result<AST, Placed> {
    ENGINE
        .with(|engine| engine.compile_expression_with_scope(&bindings.scope, expression))
        .map_err(|error| Placed {
            message: without_places(&error.err_type().to_string()),
            at: place_of(error.position()),
        })
}

/// [`evaluate`], its error with its place: where in the expression the
/// call or the operation that failed is.
pub(crate) fn evaluate_placed(bindings: &mut Bindings, ast: &AST) -> Result<Value, Placed> {
    let value = evaluate_value_placed(bindings, ast)?;
    crate::dsl::from_script(&value).map_err(|message| Placed { message, at: None })
}

/// [`evaluate_placed`], the value as the script holds it: a condition's,
/// read by its truthiness (FR-AUTO-189).
pub(crate) fn evaluate_value_placed(bindings: &mut Bindings, ast: &AST) -> Result<Dynamic, Placed> {
    start_expression();
    ENGINE
        .with(|engine| engine.eval_ast_with_scope::<Dynamic>(&mut bindings.scope, ast))
        .map_err(|mut error| {
            let at = place_of(error.take_position());
            let message = stopped(&error).unwrap_or_else(|| without_places(&error.to_string()));
            Placed { message, at }
        })
}

/// Why the operations' count stopped an evaluation, at any depth of the
/// calls it was in (a lambda's call is in its list function's).
fn stopped(error: &rhai::EvalAltResult) -> Option<String> {
    match error {
        rhai::EvalAltResult::ErrorTerminated(why, ..) => Some(why.to_string()),
        // Rhai's own count of an expression's operations, outside lambdas.
        rhai::EvalAltResult::ErrorTooManyOperations(..) => Some(OVER_LIMIT.to_owned()),
        rhai::EvalAltResult::ErrorInFunctionCall(_, _, inner, ..) => stopped(inner),
        _ => None,
    }
}

/// Whether `name` is a name an expression can use: not a keyword or a word
/// Rhai keeps for itself.
pub(crate) fn usable_name(name: &str) -> bool {
    compile(&Bindings::names([name]), name).is_ok()
}

fn to_dynamic(value: &Value) -> Result<Dynamic, String> {
    rhai::serde::to_dynamic(value).map_err(|error| error.to_string())
}
