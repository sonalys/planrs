use rhai::packages::{
    ArithmeticPackage, BasicArrayPackage, BasicIteratorPackage, BasicMapPackage, BasicMathPackage,
    BasicStringPackage, BitFieldPackage, LogicPackage, MoreStringPackage, Package as _,
};
use rhai::{Dynamic, Engine, Scope};
use serde_json::Value;

use super::{from_script, register, time_package, time_value};
use crate::engine;
pub(super) const NOON: i64 = 1_796_299_200_000;
pub(super) const MIDNIGHT: i64 = NOON - 12 * 3_600_000;

pub(super) fn engine() -> Engine {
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
    register(&mut engine);
    engine.set_allow_looping(false);
    engine.set_allow_loop_expressions(false);
    engine.set_allow_statement_expression(false);
    engine.set_allow_shadowing(false);
    engine.set_strict_variables(true);
    engine.set_fail_on_invalid_map_property(false);
    engine.set_max_operations(engine::MAX_OPERATIONS);
    engine.set_max_expr_depths(engine::MAX_EXPRESSION_DEPTH, engine::MAX_EXPRESSION_DEPTH);
    engine.set_max_string_size(engine::MAX_STRING_BYTES);
    engine.set_max_array_size(engine::MAX_ARRAY_LENGTH);
    engine.set_max_map_size(engine::MAX_MAP_KEYS);
    engine.set_optimization_level(rhai::OptimizationLevel::None);
    engine
}
pub(super) fn run(expression: &str, values: &[(&str, Dynamic)]) -> Result<Dynamic, String> {
    let mut scope = Scope::new();
    for (name, value) in values {
        scope.push_constant_dynamic(*name, value.clone());
    }
    scope.push_constant_dynamic("now", time_value(NOON));
    scope.push_constant_dynamic("today", time_value(MIDNIGHT));
    scope.push_constant_dynamic("time", time_package(NOON));
    let mut trigger = rhai::Map::new();
    trigger.insert("kind".into(), "schedule".into());
    trigger.insert("handle".into(), "".into());
    scope.push_constant_dynamic("trigger", Dynamic::from_map(trigger));
    let engine = engine();
    engine::start_expression();
    let ast = engine
        .compile_expression_with_scope(&scope, expression)
        .map_err(|error| error.to_string())?;
    engine
        .eval_ast_with_scope::<Dynamic>(&mut scope, &ast)
        .map_err(|error| error.to_string())
}
pub(super) fn value(expression: &str) -> Value {
    let given = run(expression, &[]).unwrap_or_else(|error| panic!("{expression}: {error}"));
    from_script(&given).unwrap_or_else(|error| panic!("{expression}: {error}"))
}

pub(super) fn fails(expression: &str) -> bool {
    run(expression, &[]).is_err()
}
pub(super) const PAGE: &str = "0190a000-0000-7000-8000-00000000d0c1";
pub(super) const OTHER_PAGE: &str = "0190a000-0000-7000-8000-00000000d0c2";
pub(super) fn property(page: &str, id: &str) -> String {
    format!("v_{}_prop_{}", page.replace('-', "_"), id.replace('-', "_"))
}
pub(super) fn block(page: &str, id: &str) -> String {
    format!("v_{}_blk_{}", page.replace('-', "_"), id.replace('-', "_"))
}
pub(super) struct Page {
    pub(super) status: String,
    pub(super) due: String,
    pub(super) tasks: String,
    pub(super) releases: String,
    pub(super) column: String,
    pub(super) tags: String,
    pub(super) meta: String,
    pub(super) elsewhere: String,
    pub(super) env: crate::dsl::Env,
}
pub(super) fn page() -> Page {
    use crate::dsl::Type;
    let record = |fields: &[(&str, Type)]| Type::Record {
        fields: fields
            .iter()
            .map(|(name, ty)| ((*name).to_owned(), ty.clone()))
            .collect(),
    };
    let list = |item: Type| Type::list(Some(item));
    let table = |item: Type| Type::unordered_list(Some(item));
    let column = "v_col_0190a000_0000_7000_8000_00000000c011".to_owned();
    let page = Page {
        status: property(PAGE, "0190a000-0000-7000-8000-00000000a001"),
        due: property(PAGE, "0190a000-0000-7000-8000-00000000a002"),
        tasks: block(PAGE, "0190a000-0000-7000-8000-0000000b10c1"),
        releases: block(PAGE, "0190a000-0000-7000-8000-0000000b10c2"),
        tags: property(PAGE, "0190a000-0000-7000-8000-00000000a003"),
        meta: property(PAGE, "0190a000-0000-7000-8000-00000000a004"),
        elsewhere: property(OTHER_PAGE, "0190a000-0000-7000-8000-00000000a001"),
        env: crate::dsl::Env::new(),
        column,
    };
    let env = [
        (page.status.clone(), Type::String),
        (page.due.clone(), Type::Time),
        (
            page.tasks.clone(),
            list(record(&[
                ("checked", Type::Boolean),
                ("label", Type::String),
            ])),
        ),
        (
            page.releases.clone(),
            table(record(&[(page.column.as_str(), Type::String)])),
        ),
        (page.tags.clone(), list(Type::String)),
        (page.meta.clone(), Type::Dict),
        (page.elsewhere.clone(), Type::String),
    ]
    .into_iter()
    .collect();
    Page { env, ..page }
}
