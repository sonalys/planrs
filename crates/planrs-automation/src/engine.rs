use rhai::{AST, Dynamic, Engine, Scope};
use serde_json::Value;
use std::cell::{Cell, RefCell};

use crate::dsl::Type;
pub const MAX_OPERATIONS: u64 = 100_000;
pub const MAX_RUN_OPERATIONS: u64 = 1_000_000;
pub(crate) const MAX_EXPRESSION_DEPTH: usize = 32;
pub(crate) const MAX_STRING_BYTES: usize = 16 * 1024;
pub(crate) const MAX_ARRAY_LENGTH: usize = 1_000;
pub(crate) const MAX_MAP_KEYS: usize = 256;
pub(crate) const MAX_CALL_LEVELS: usize = 16;
pub(crate) const NOW: &str = "now";
pub(crate) const TODAY: &str = "today";
pub(crate) const TRIGGER: &str = "trigger";
pub(crate) const OLD: &str = "old";
pub(crate) const OLD_OF: &str = "__old_of";
pub(crate) fn change_name(call: &str, value: &str) -> String {
    format!("__{call}_{value}")
}
pub(crate) const TIME: &str = "time";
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
    static OLDS: RefCell<Vec<Dynamic>> = const { RefCell::new(Vec::new()) };
    static ENGINE: Engine = build_engine();
    static BUDGET: Cell<u64> = const { Cell::new(u64::MAX) };
    static LEFT: Cell<u64> = const { Cell::new(MAX_OPERATIONS) };
}
const OVER_BUDGET: &str = "the run takes too many operations";
const OVER_LIMIT: &str = "the expression takes too many operations";
pub(crate) fn warm_engine() {
    ENGINE.with(|_| {});
}
pub(crate) fn start_expression() {
    LEFT.set(MAX_OPERATIONS);
}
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
#[cfg(test)]
pub(crate) fn operations_left() -> u64 {
    LEFT.get()
}
pub(crate) fn run_budget<T>(body: impl FnOnce() -> T) -> T {
    struct Restore(u64);
    impl Drop for Restore {
        fn drop(&mut self) {
            BUDGET.set(self.0);
        }
    }
    let _restore = Restore(BUDGET.replace(MAX_RUN_OPERATIONS));
    body()
}
fn build_engine() -> Engine {
    use rhai::packages::{
        ArithmeticPackage, BasicArrayPackage, BasicIteratorPackage, BasicMapPackage,
        BasicMathPackage, BasicStringPackage, BitFieldPackage, LogicPackage, MoreStringPackage,
        Package as _,
    };
    let mut engine = Engine::new_raw();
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
    crate::dsl::register(&mut engine);
    crate::plugins::register(&mut engine);
    engine.register_fn(OLD_OF, |item: Dynamic| was(&item));
    engine.set_allow_looping(false);
    engine.set_allow_loop_expressions(false);
    engine.set_allow_statement_expression(false);
    engine.set_allow_shadowing(false);
    engine.set_strict_variables(true);
    engine.set_fail_on_invalid_map_property(false);
    engine.set_max_operations(MAX_OPERATIONS);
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
fn was(item: &Dynamic) -> Dynamic {
    usize::try_from(item.tag())
        .ok()
        .and_then(|tag| tag.checked_sub(1))
        .and_then(|at| OLDS.with_borrow(|olds| olds.get(at).cloned()))
        .unwrap_or_else(|| Dynamic::from_map(rhai::Map::new()))
}
pub(crate) const MOST_OLDS: usize = 32_767;
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Item {
    pub(crate) now: Value,
    pub(crate) was: Option<Value>,
}
#[derive(Debug, Clone, Copy)]
pub(crate) struct Mark {
    names: usize,
    olds: usize,
}
pub(crate) struct Bindings {
    scope: Scope<'static>,
    olds: Vec<Dynamic>,
}

impl Bindings {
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
    pub(crate) fn values(
        handles: impl IntoIterator<Item = (String, Value, Type)>,
        now: i64,
        trigger: &Value,
        old: (Value, Type),
    ) -> Result<Self, String> {
        Self::values_with_trigger(handles, now, to_dynamic(trigger)?, old)
    }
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
    pub(crate) fn with<T>(
        &mut self,
        name: &str,
        value: &Value,
        ty: &Type,
        body: impl FnOnce(&mut Self) -> Result<T, String>,
    ) -> Result<T, String> {
        self.with_bound(name, |_| crate::dsl::to_script(value, ty), body)
    }
    pub(crate) fn bind(&mut self, name: &str, value: Dynamic) {
        self.scope.push_constant_dynamic(name.to_owned(), value);
    }
    pub(crate) fn mark(&self) -> Mark {
        Mark {
            names: self.scope.len(),
            olds: self.olds.len(),
        }
    }
    pub(crate) fn rewind(&mut self, mark: Mark) {
        self.scope.rewind(mark.names);
        self.olds.truncate(mark.olds);
    }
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
    pub(crate) fn with_name<T>(&mut self, name: &str, body: impl FnOnce(&Self) -> T) -> T {
        let size = self.scope.len();
        self.scope
            .push_constant_dynamic(name.to_owned(), Dynamic::UNIT);
        let result = body(self);
        self.scope.rewind(size);
        result
    }
    pub(crate) fn preview(&self, name: &str) -> Option<Value> {
        let dynamic = self.scope.get_value::<Dynamic>(name)?;
        Some(dynamic_preview(&dynamic))
    }
}
pub(crate) fn dynamic_preview(dynamic: &Dynamic) -> Value {
    if let Ok(val) = crate::dsl::from_script(dynamic) {
        return val;
    }
    if let Ok(val) = rhai::serde::from_dynamic::<Value>(dynamic) {
        return val;
    }
    Value::String(dynamic.to_string())
}
pub(crate) fn compile(bindings: &Bindings, expression: &str) -> Result<AST, String> {
    ENGINE
        .with(|engine| engine.compile_expression_with_scope(&bindings.scope, expression))
        .map_err(|error| error.to_string())
}
pub(crate) fn evaluate(bindings: &mut Bindings, ast: &AST) -> Result<Value, String> {
    crate::dsl::from_script(&evaluate_value(bindings, ast)?)
}
pub(crate) fn evaluate_value(bindings: &mut Bindings, ast: &AST) -> Result<Dynamic, String> {
    start_expression();
    lent(bindings, |scope| {
        ENGINE.with(|engine| engine.eval_ast_with_scope::<Dynamic>(scope, ast))
    })
    .map_err(|error| stopped(&error).unwrap_or_else(|| error.to_string()))
}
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
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Placed {
    pub(crate) message: String,
    pub(crate) at: Option<(usize, usize)>,
}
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
fn place_of(position: rhai::Position) -> Option<(usize, usize)> {
    Some((position.line()?, position.position()?))
}
pub(crate) fn compile_placed(bindings: &Bindings, expression: &str) -> Result<AST, Placed> {
    ENGINE
        .with(|engine| engine.compile_expression_with_scope(&bindings.scope, expression))
        .map_err(|error| Placed {
            message: without_places(&error.err_type().to_string()),
            at: place_of(error.position()),
        })
}
pub(crate) fn evaluate_placed(bindings: &mut Bindings, ast: &AST) -> Result<Value, Placed> {
    let value = evaluate_value_placed(bindings, ast)?;
    crate::dsl::from_script(&value).map_err(|message| Placed { message, at: None })
}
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
fn stopped(error: &rhai::EvalAltResult) -> Option<String> {
    match error {
        rhai::EvalAltResult::ErrorTerminated(why, ..) => Some(why.to_string()),
        rhai::EvalAltResult::ErrorTooManyOperations(..) => Some(OVER_LIMIT.to_owned()),
        rhai::EvalAltResult::ErrorInFunctionCall(_, _, inner, ..) => stopped(inner),
        _ => None,
    }
}
pub(crate) fn usable_name(name: &str) -> bool {
    compile(&Bindings::names([name]), name).is_ok()
}

fn to_dynamic(value: &Value) -> Result<Dynamic, String> {
    rhai::serde::to_dynamic(value).map_err(|error| error.to_string())
}
