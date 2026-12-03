//! The Rhai engine every automation expression runs on (DR-0062).
//!
//! Only expressions are compiled: no statements, no assignments, no loops,
//! no functions of the script's own (the crate is built without them), no
//! modules, and no clock. Every run is bounded in operations, nesting, and
//! the size of what it builds, so an expression always ends, the same way in
//! the browser and on the server.

use std::sync::LazyLock;

use rhai::{AST, Dynamic, Engine, Scope};
use serde_json::Value;

/// How many operations one expression may take.
pub const MAX_OPERATIONS: u64 = 10_000;
/// How deeply one expression may nest.
pub(crate) const MAX_EXPRESSION_DEPTH: usize = 32;
/// The longest string an expression may build, in bytes.
pub(crate) const MAX_STRING_BYTES: usize = 16 * 1024;
/// The longest array an expression may build.
pub(crate) const MAX_ARRAY_LENGTH: usize = 1_000;
/// The most keys an object an expression builds may hold.
pub(crate) const MAX_MAP_KEYS: usize = 256;

/// Names every expression may read besides the automation's handles.
pub(crate) const NOW: &str = "now";
pub(crate) const TODAY: &str = "today";
pub(crate) const TRIGGER: &str = "trigger";

/// Keywords and functions no expression may name: they evaluate code, print,
/// or reach functions by name.
const DISABLED_SYMBOLS: [&str; 8] = [
    "eval", "print", "debug", "Fn", "call", "curry", "import", "export",
];

static ENGINE: LazyLock<Engine> = LazyLock::new(build_engine);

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
    ArithmeticPackage::new().register_into_engine(&mut engine);
    LogicPackage::new().register_into_engine(&mut engine);
    BasicStringPackage::new().register_into_engine(&mut engine);
    MoreStringPackage::new().register_into_engine(&mut engine);
    BasicMathPackage::new().register_into_engine(&mut engine);
    BasicArrayPackage::new().register_into_engine(&mut engine);
    BasicMapPackage::new().register_into_engine(&mut engine);
    BasicIteratorPackage::new().register_into_engine(&mut engine);
    BitFieldPackage::new().register_into_engine(&mut engine);
    engine.set_allow_looping(false);
    engine.set_allow_loop_expressions(false);
    engine.set_allow_statement_expression(false);
    engine.set_allow_shadowing(false);
    engine.set_strict_variables(true);
    engine.set_fail_on_invalid_map_property(false);
    engine.set_max_operations(MAX_OPERATIONS);
    engine.set_max_expr_depths(MAX_EXPRESSION_DEPTH);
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
        for name in handles.into_iter().chain([NOW, TODAY, TRIGGER]) {
            scope.push_constant_dynamic(name.to_owned(), Dynamic::UNIT);
        }
        Self { scope }
    }

    /// Values for a run.
    pub(crate) fn values(
        handles: impl IntoIterator<Item = (String, Value)>,
        now: Value,
        today: Value,
        trigger: Value,
    ) -> Result<Self, String> {
        let mut scope = Scope::new();
        for (name, value) in handles.into_iter().chain([
            (NOW.into(), now),
            (TODAY.into(), today),
            (TRIGGER.into(), trigger),
        ]) {
            scope.push_constant_dynamic(name, to_dynamic(&value)?);
        }
        Ok(Self { scope })
    }
}

/// Compiles one expression against `bindings`, refusing anything that is not
/// an expression, names a variable the scope lacks, or uses a disabled
/// feature.
pub(crate) fn compile(bindings: &Bindings, expression: &str) -> Result<AST, String> {
    ENGINE
        .compile_expression_with_scope(&bindings.scope, expression)
        .map_err(|error| error.to_string())
}

/// Runs a compiled expression and returns its value as JSON. A value that
/// is or holds a float that is no number (`0.0 / 0.0`, `1.0 / 0.0`) fails:
/// JSON has no such number, and it would be stored as nothing.
pub(crate) fn evaluate(bindings: &mut Bindings, ast: &AST) -> Result<Value, String> {
    let value: Dynamic = ENGINE
        .eval_ast_with_scope(&mut bindings.scope, ast)
        .map_err(|error| error.to_string())?;
    if !finite(&value) {
        return Err("is not a finite number".into());
    }
    from_dynamic(&value)
}

/// Whether `name` is a name an expression can use: not a keyword or a word
/// Rhai keeps for itself.
pub(crate) fn usable_name(name: &str) -> bool {
    compile(&Bindings::names([name]), name).is_ok()
}

fn finite(value: &Dynamic) -> bool {
    if let Ok(float) = value.as_float() {
        return float.is_finite();
    }
    if let Ok(items) = value.as_array_ref() {
        return items.iter().all(finite);
    }
    if let Ok(entries) = value.as_map_ref() {
        return entries.values().all(finite);
    }
    true
}

fn to_dynamic(value: &Value) -> Result<Dynamic, String> {
    rhai::serde::to_dynamic(value).map_err(|error| error.to_string())
}

fn from_dynamic(value: &Dynamic) -> Result<Value, String> {
    if value.is_unit() {
        return Ok(Value::Null);
    }
    rhai::serde::from_dynamic::<Value>(value).map_err(|error| error.to_string())
}
