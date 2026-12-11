//! The Rhai engine every automation expression runs on (DR-0062).
//!
//! Only expressions are compiled: no statements, no assignments, no loops,
//! no named functions, no modules, and no clock; a lambda only as what a
//! list function is given (DR-0065), which the checker holds to. Every run is bounded in operations, nesting, and
//! the size of what it builds, so an expression always ends, the same way in
//! the browser and on the server.

use rhai::{AST, Dynamic, Engine, Scope};
use serde_json::Value;
use std::cell::{Cell, RefCell};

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
/// The hidden function that gives what an item of a rule's change was
/// (DR-0071 decision 4): `old(item.field)` runs as `__old_of(item).field`.
/// What the item was is kept beside the run, never in the item, so `==`,
/// `unique`, `has`, and `text` read the item as it is (`FR-AUTO-221`); the
/// item names it by its tag, which no expression reads or sets. Written by
/// hand, the name is refused as the language's own (`__`).
pub(crate) const OLD_OF: &str = "__old_of";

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
    /// What the items of the evaluation running were, each at its tag less
    /// one ([`Bindings::item`]): lent by its bindings while it runs.
    static OLDS: RefCell<Vec<Dynamic>> = const { RefCell::new(Vec::new()) };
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

/// Ensures the thread-local Rhai engine is initialized before trace timing starts
/// so the first expression step does not absorb one-time engine construction cost
/// (`FR-AUTO-289`, `FR-AUTO-296`).
pub(crate) fn warm_engine() {
    ENGINE.with(|_| {});
}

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
    engine.register_fn(OLD_OF, |item: Dynamic| was(&item));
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

/// What an item of a rule's change was, from its tag ([`OLD_OF`]): an
/// empty object for an item that carries none.
fn was(item: &Dynamic) -> Dynamic {
    usize::try_from(item.tag())
        .ok()
        .and_then(|tag| tag.checked_sub(1))
        .and_then(|at| OLDS.with_borrow(|olds| olds.get(at).cloned()))
        .unwrap_or_else(|| Dynamic::from_map(rhai::Map::new()))
}

/// The most items bound at once that carry what they were: the most a
/// Rhai tag counts to in the browser (16 bits; 32 on the server), so both
/// read an item past it the same way.
pub(crate) const MOST_OLDS: usize = 32_767;

/// An item a rule reads (DR-0071 decision 4): its fields now, and what they
/// were for one of `#X` in a rule scoped to X or of `edited(#X)`; none for
/// an entry the change added, or an item of any other list.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Item {
    pub(crate) now: Value,
    pub(crate) was: Option<Value>,
}

/// How much was bound, for [`Bindings::rewind`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct Mark {
    names: usize,
    olds: usize,
}

/// The scope an automation's expressions compile and run against: every
/// handle, `now`, `today`, and `trigger`, each a constant.
pub(crate) struct Bindings {
    scope: Scope<'static>,
    /// What the items bound were, each at its item's tag less one: kept
    /// beside the items, never in them (`FR-AUTO-221`).
    olds: Vec<Dynamic>,
}

impl Bindings {
    /// Names only, for compiling: every value is `()`.
    pub(crate) fn names<'a>(handles: impl IntoIterator<Item = &'a str>) -> Self {
        let mut scope = Scope::new();
        for name in handles.into_iter().chain([NOW, TODAY, TRIGGER, OLD, TIME]) {
            scope.push_constant_dynamic(name.to_owned(), Dynamic::UNIT);
        }
        Self {
            scope,
            olds: Vec::new(),
        }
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
        Self::values_with_trigger(handles, now, to_dynamic(trigger)?, old)
    }

    /// [`Self::values`], with a pre-typed `trigger` dynamic (e.g. a plugin
    /// trigger payload converted through `from_plugin`; `FR-AUTO-276`).
    pub(crate) fn values_with_trigger(
        handles: impl IntoIterator<Item = (String, Value, Type)>,
        now: i64,
        trigger: Dynamic,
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
        scope.push_constant_dynamic(TRIGGER, trigger);
        scope.push_constant_dynamic(TIME, crate::dsl::time_package(now));
        Ok(Self {
            scope,
            olds: Vec::new(),
        })
    }

    /// `item` read as `ty`, carrying what it was, if it was anything: kept
    /// beside it, at its tag less one. Past [`MOST_OLDS`] bound at once, an
    /// item carries nothing, and reads as it was as nothing.
    pub(crate) fn item(&mut self, item: &Item, ty: &Type) -> Result<Dynamic, String> {
        let mut value = crate::dsl::to_script(&item.now, ty)?;
        if let Some(was) = &item.was
            && self.olds.len() < MOST_OLDS
            && let Ok(tag) = (self.olds.len() + 1).try_into()
        {
            self.olds.push(crate::dsl::to_script(was, ty)?);
            value.set_tag(tag);
        }
        Ok(value)
    }

    /// `items` as a list of type `ty`, each carrying what it was
    /// ([`Self::item`]).
    pub(crate) fn items(&mut self, items: &[Item], ty: &Type) -> Result<Dynamic, String> {
        let of = match ty {
            Type::List { item: Some(item) } => item.as_ref(),
            _ => &Type::Any,
        };
        items
            .iter()
            .map(|item| self.item(item, of))
            .collect::<Result<rhai::Array, _>>()
            .map(Dynamic::from_array)
    }

    /// Runs `body` with `name` bound to what `value` gives, hiding a value
    /// of that name, and unbinds it after: a For each's item, or its list
    /// narrowed to one item, each carrying what it was (DR-0065, DR-0071).
    pub(crate) fn with_bound<T>(
        &mut self,
        name: &str,
        value: impl FnOnce(&mut Self) -> Result<Dynamic, String>,
        body: impl FnOnce(&mut Self) -> Result<T, String>,
    ) -> Result<T, String> {
        let mark = self.mark();
        let result = value(self).and_then(|value| {
            self.scope.push_constant_dynamic(name.to_owned(), value);
            body(self)
        });
        self.rewind(mark);
        result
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
        self.with_bound(name, |_| crate::dsl::to_script(value, ty), body)
    }

    /// Binds `name` to `value` for what is compiled and run after: a Call
    /// action's answer (DR-0073), `()` when compiling.
    pub(crate) fn bind(&mut self, name: &str, value: Dynamic) {
        self.scope.push_constant_dynamic(name.to_owned(), value);
    }

    /// How much is bound, for [`Self::rewind`].
    pub(crate) fn mark(&self) -> Mark {
        Mark {
            names: self.scope.len(),
            olds: self.olds.len(),
        }
    }

    /// Unbinds every name bound after `mark`, and what their items were.
    pub(crate) fn rewind(&mut self, mark: Mark) {
        self.scope.rewind(mark.names);
        self.olds.truncate(mark.olds);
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

    /// Reads the current value of `name` as a JSON preview for execution
    /// tracing (`DR-0096`), returning `None` if `name` is not bound.
    pub(crate) fn preview(&self, name: &str) -> Option<Value> {
        let dynamic = self.scope.get_value::<Dynamic>(name)?;
        Some(dynamic_preview(&dynamic))
    }
}

/// Converts a runtime Rhai [`Dynamic`] to a JSON preview for trace steps,
/// never failing even on non-storable types such as durations or non-finite floats.
pub(crate) fn dynamic_preview(dynamic: &Dynamic) -> Value {
    if let Ok(val) = crate::dsl::from_script(dynamic) {
        return val;
    }
    if let Ok(val) = rhai::serde::from_dynamic::<Value>(dynamic) {
        return val;
    }
    Value::String(dynamic.to_string())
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
    lent(bindings, |scope| {
        ENGINE.with(|engine| engine.eval_ast_with_scope::<Dynamic>(scope, ast))
    })
    .map_err(|error| stopped(&error).unwrap_or_else(|| error.to_string()))
}

/// Runs `body` on the scope of `bindings`, what their items were lent to
/// [`OLDS`] while it runs and given back however it ends (an evaluation
/// inside another's too).
fn lent<T>(bindings: &mut Bindings, body: impl FnOnce(&mut Scope<'static>) -> T) -> T {
    struct Lend<'a> {
        olds: &'a mut Vec<Dynamic>,
        before: Vec<Dynamic>,
    }
    impl Drop for Lend<'_> {
        fn drop(&mut self) {
            *self.olds = OLDS.replace(std::mem::take(&mut self.before));
        }
    }
    let before = OLDS.replace(std::mem::take(&mut bindings.olds));
    let _lend = Lend {
        olds: &mut bindings.olds,
        before,
    };
    body(&mut bindings.scope)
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
    lent(bindings, |scope| {
        ENGINE.with(|engine| engine.eval_ast_with_scope::<Dynamic>(scope, ast))
    })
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
