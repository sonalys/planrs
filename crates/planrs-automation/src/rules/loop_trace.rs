use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use planrs_richtext::expression::Expression;
use rhai::Dynamic;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::dsl::document::{RunError, generate, value_name, within_limits};
use crate::dsl::scope::{Rule as ScopeRule, origin_of};
use crate::dsl::{
    Env, Expr, Kind, Type, expr_has_free_var, expr_structurally_equal, parse, substitute_expr,
    synthetic_expr, synthetic_ident,
};
use crate::engine::{Bindings, change_name, dynamic_preview};
use crate::model::{MAX_FLOW_NESTING_DEPTH, MAX_FLOW_NODES, StoredFlowGraph};
use crate::plugins::{PluginCatalog, RecordedPluginCall};
use crate::trace::{
    MAX_TRACE_ARRAY_ITEMS, StepRecord, StepStart, TraceBranch, TraceCollector, TraceStepKind,
    TraceStepStatus,
};

use super::exec::{FlowReadIndex, FlowReadNode, RunDoc, collect_value_nodes, extract_doc_inputs};
const MAX_VERIFY_AST_BUDGET: usize = 16_384;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LoopTraceMode {
    MapList,
    FilterList,
}

impl LoopTraceMode {
    const fn method_name(self) -> &'static str {
        match self {
            Self::MapList => "map",
            Self::FilterList => "filter",
        }
    }

    pub(crate) const fn step_kind(self) -> TraceStepKind {
        match self {
            Self::MapList => TraceStepKind::MapList,
            Self::FilterList => TraceStepKind::FilterList,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct LoopAnchorPlan {
    pub(crate) node_id: String,
    #[serde(default)]
    pub(crate) label: Option<String>,
}
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct LoopInputPlan {
    pub(crate) node_id: String,
    #[serde(default)]
    pub(crate) label: Option<String>,
    pub(crate) binding: String,
    pub(crate) expr: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub(crate) enum LoopConditionPlan {
    Leaf {
        node_id: String,
        #[serde(default)]
        label: Option<String>,
        expr: String,
        #[serde(default)]
        negated: bool,
        #[serde(default)]
        steps: Vec<LoopStepPlan>,
    },
    And {
        node_id: String,
        #[serde(default)]
        label: Option<String>,
        items: Vec<Self>,
        #[serde(default)]
        negated: bool,
    },
    Or {
        node_id: String,
        #[serde(default)]
        label: Option<String>,
        items: Vec<Self>,
        #[serde(default)]
        negated: bool,
    },
    Not {
        node_id: String,
        #[serde(default)]
        label: Option<String>,
        item: Box<Self>,
        #[serde(default)]
        double_negated: bool,
        #[serde(default)]
        negated: bool,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub(crate) enum LoopStepPlan {
    Let {
        node_id: String,
        #[serde(default)]
        kind: Option<String>,
        #[serde(default)]
        label: Option<String>,
        binding: String,
        expr: String,
    },
    Branch {
        node_id: String,
        #[serde(default)]
        label: Option<String>,
        binding: String,
        #[serde(default)]
        condition: Option<LoopConditionPlan>,
        #[serde(default)]
        condition_expr: Option<String>,
        #[serde(default)]
        then_steps: Vec<Self>,
        then_expr: String,
        #[serde(default)]
        else_steps: Vec<Self>,
        else_expr: String,
    },
    Loop {
        node_id: String,
        #[serde(default)]
        label: Option<String>,
        binding: String,
        plan: Box<LoopTracePlan>,
    },
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct LoopTracePlan {
    pub(crate) mode: LoopTraceMode,
    pub(crate) item: String,
    pub(crate) list: String,
    pub(crate) start: LoopAnchorPlan,
    pub(crate) end: LoopAnchorPlan,
    #[serde(default)]
    pub(crate) inputs: Vec<LoopInputPlan>,
    #[serde(default)]
    pub(crate) steps: Vec<LoopStepPlan>,
    #[serde(default)]
    pub(crate) result: Option<String>,
    #[serde(default)]
    pub(crate) predicate: Option<LoopConditionPlan>,
    #[serde(default)]
    pub(crate) negate: bool,
    #[serde(default)]
    pub(crate) always: Option<bool>,
}
#[derive(Debug, Default)]
pub(crate) struct LoopTraceIndex {
    plans: BTreeMap<String, LoopTracePlan>,
}

impl LoopTraceIndex {
    pub(crate) fn from_flow(flow: Option<&StoredFlowGraph>) -> Self {
        let Some(flow) = flow else {
            return Self::default();
        };
        let mut plans = BTreeMap::new();
        for node in &flow.nodes {
            if node.kind != "map_list" && node.kind != "filter_list" {
                continue;
            }
            let Some(raw_plan) = node.data.0.get("trace_plan") else {
                continue;
            };
            if let Ok(plan) = serde_json::from_value::<LoopTracePlan>(raw_plan.clone()) {
                let expected_mode = if node.kind == "filter_list" {
                    LoopTraceMode::FilterList
                } else {
                    LoopTraceMode::MapList
                };
                if plan.mode == expected_mode {
                    plans.insert(node.id.clone(), plan);
                }
            }
        }
        Self { plans }
    }

    pub(crate) fn get(&self, node_id: &str) -> Option<&LoopTracePlan> {
        self.plans.get(node_id)
    }
}

fn valid_synthetic_binding(name: &str) -> bool {
    !name.is_empty()
        && name.starts_with('_')
        && !name.starts_with("__")
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn valid_item_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with("__")
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !name.as_bytes()[0].is_ascii_digit()
}

type SubsMap = BTreeMap<String, Rc<Expr>>;

struct VerifyBudgets {
    step_budget: usize,
    ast_budget: usize,
}

fn parse_xml_expr(
    xml: &str,
    subs: &SubsMap,
    blocked: &BTreeSet<String>,
    used: &mut BTreeSet<String>,
    budgets: &mut VerifyBudgets,
) -> Option<Expr> {
    let doc = planrs_richtext::expression::read(xml).ok()?;
    if within_limits(&doc).is_err() {
        return None;
    }
    let generated = generate(&doc, None);
    if !generated.problems_in(true).is_empty() {
        return None;
    }
    let parsed = parse(&generated.rhai)?;
    if blocked.iter().any(|name| expr_has_free_var(&parsed, name)) {
        return None;
    }
    substitute_expr(&parsed, subs, used, &mut budgets.ast_budget)
}

fn wrap_not(expr: Expr) -> Option<Expr> {
    synthetic_expr(Kind::Unary {
        op: "!",
        operand: Box::new(expr),
    })
}
fn verify_scope_liveness(
    declared: &[String],
    deps: &BTreeMap<String, BTreeSet<String>>,
    roots: &BTreeSet<String>,
    outer_used: &mut BTreeSet<String>,
) -> bool {
    let declared_set: BTreeSet<&str> = declared.iter().map(String::as_str).collect();
    let mut reachable: BTreeSet<String> = BTreeSet::new();
    let mut stack: Vec<String> = Vec::new();
    for r in roots {
        if declared_set.contains(r.as_str()) {
            if reachable.insert(r.clone()) {
                stack.push(r.clone());
            }
        } else {
            outer_used.insert(r.clone());
        }
    }
    while let Some(cur) = stack.pop() {
        if let Some(children) = deps.get(&cur) {
            for child in children {
                if declared_set.contains(child.as_str()) {
                    if reachable.insert(child.clone()) {
                        stack.push(child.clone());
                    }
                } else {
                    outer_used.insert(child.clone());
                }
            }
        }
    }
    declared.iter().all(|name| reachable.contains(name))
}

#[expect(
    clippy::too_many_arguments,
    reason = "verifies nested condition plans with lexical scoping, liveness, and canonical defs"
)]
fn reconstruct_condition_ast(
    cond: &LoopConditionPlan,
    subs: &SubsMap,
    blocked: &BTreeSet<String>,
    active_params: &BTreeSet<String>,
    loop_defs: &mut SubsMap,
    used: &mut BTreeSet<String>,
    depth: usize,
    budgets: &mut VerifyBudgets,
) -> Option<Expr> {
    if budgets.step_budget == 0 {
        return None;
    }
    budgets.step_budget -= 1;
    match cond {
        LoopConditionPlan::Leaf {
            expr,
            negated,
            steps,
            ..
        } => {
            let mut local_subs = subs.clone();
            let mut declared = Vec::new();
            let mut deps = BTreeMap::new();
            apply_steps_to_subs(
                steps,
                &mut local_subs,
                blocked,
                active_params,
                loop_defs,
                &mut declared,
                &mut deps,
                depth,
                budgets,
            )?;
            let mut leaf_roots = BTreeSet::new();
            let parsed = parse_xml_expr(expr, &local_subs, blocked, &mut leaf_roots, budgets)?;
            if !verify_scope_liveness(&declared, &deps, &leaf_roots, used) {
                return None;
            }
            if *negated {
                wrap_not(parsed)
            } else {
                Some(parsed)
            }
        }
        LoopConditionPlan::And { items, negated, .. }
        | LoopConditionPlan::Or { items, negated, .. } => {
            let op = if matches!(cond, LoopConditionPlan::And { .. }) {
                "&&"
            } else {
                "||"
            };
            let (first, rest) = items.split_first()?;
            let mut acc = reconstruct_condition_ast(
                first,
                subs,
                blocked,
                active_params,
                loop_defs,
                used,
                depth,
                budgets,
            )?;
            for item in rest {
                let rhs = reconstruct_condition_ast(
                    item,
                    subs,
                    blocked,
                    active_params,
                    loop_defs,
                    used,
                    depth,
                    budgets,
                )?;
                acc = synthetic_expr(Kind::Binary {
                    op,
                    left: Box::new(acc),
                    right: Box::new(rhs),
                })?;
            }
            if *negated { wrap_not(acc) } else { Some(acc) }
        }
        LoopConditionPlan::Not {
            item,
            double_negated,
            negated,
            ..
        } => {
            let inner = reconstruct_condition_ast(
                item,
                subs,
                blocked,
                active_params,
                loop_defs,
                used,
                depth,
                budgets,
            )?;
            if *double_negated == *negated {
                wrap_not(inner)
            } else {
                Some(inner)
            }
        }
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "verifies step sequences with lexical uniqueness, canonical defs, and liveness"
)]
fn apply_steps_to_subs(
    steps: &[LoopStepPlan],
    subs: &mut SubsMap,
    blocked: &BTreeSet<String>,
    active_params: &BTreeSet<String>,
    loop_defs: &mut SubsMap,
    declared: &mut Vec<String>,
    deps: &mut BTreeMap<String, BTreeSet<String>>,
    depth: usize,
    budgets: &mut VerifyBudgets,
) -> Option<()> {
    let record_binding = |binding: &str,
                          ast: Expr,
                          step_refs: BTreeSet<String>,
                          subs: &mut SubsMap,
                          loop_defs: &mut SubsMap,
                          declared: &mut Vec<String>,
                          deps: &mut BTreeMap<String, BTreeSet<String>>|
     -> Option<()> {
        if !valid_synthetic_binding(binding)
            || active_params.contains(binding)
            || subs.contains_key(binding)
        {
            return None;
        }
        let rc_ast = Rc::new(ast);
        if let Some(existing) = loop_defs.get(binding) {
            if !expr_structurally_equal(existing, &rc_ast) {
                return None;
            }
        } else {
            loop_defs.insert(binding.to_owned(), Rc::clone(&rc_ast));
        }
        subs.insert(binding.to_owned(), rc_ast);
        declared.push(binding.to_owned());
        deps.insert(binding.to_owned(), step_refs);
        Some(())
    };

    for step in steps {
        if budgets.step_budget == 0 {
            return None;
        }
        budgets.step_budget -= 1;
        match step {
            LoopStepPlan::Let { binding, expr, .. } => {
                let mut step_refs = BTreeSet::new();
                let parsed = parse_xml_expr(expr, subs, blocked, &mut step_refs, budgets)?;
                record_binding(binding, parsed, step_refs, subs, loop_defs, declared, deps)?;
            }
            LoopStepPlan::Branch {
                binding,
                condition,
                condition_expr,
                then_steps,
                then_expr,
                else_steps,
                else_expr,
                ..
            } => {
                let mut step_refs = BTreeSet::new();
                let cond_ast = match (condition, condition_expr) {
                    (Some(plan), None) => reconstruct_condition_ast(
                        plan,
                        subs,
                        blocked,
                        active_params,
                        loop_defs,
                        &mut step_refs,
                        depth,
                        budgets,
                    )?,
                    (None, Some(xml)) => {
                        parse_xml_expr(xml, subs, blocked, &mut step_refs, budgets)?
                    }
                    _ => return None,
                };

                let mut then_subs = subs.clone();
                let mut then_declared = Vec::new();
                let mut then_deps = BTreeMap::new();
                apply_steps_to_subs(
                    then_steps,
                    &mut then_subs,
                    blocked,
                    active_params,
                    loop_defs,
                    &mut then_declared,
                    &mut then_deps,
                    depth,
                    budgets,
                )?;
                let mut then_roots = BTreeSet::new();
                let then_ast =
                    parse_xml_expr(then_expr, &then_subs, blocked, &mut then_roots, budgets)?;
                if !verify_scope_liveness(&then_declared, &then_deps, &then_roots, &mut step_refs) {
                    return None;
                }

                let mut else_subs = subs.clone();
                let mut else_declared = Vec::new();
                let mut else_deps = BTreeMap::new();
                apply_steps_to_subs(
                    else_steps,
                    &mut else_subs,
                    blocked,
                    active_params,
                    loop_defs,
                    &mut else_declared,
                    &mut else_deps,
                    depth,
                    budgets,
                )?;
                let mut else_roots = BTreeSet::new();
                let else_ast =
                    parse_xml_expr(else_expr, &else_subs, blocked, &mut else_roots, budgets)?;
                if !verify_scope_liveness(&else_declared, &else_deps, &else_roots, &mut step_refs) {
                    return None;
                }

                let if_ast = synthetic_expr(Kind::If {
                    condition: Box::new(cond_ast),
                    then: Box::new(then_ast),
                    otherwise: Some(Box::new(else_ast)),
                })?;
                record_binding(binding, if_ast, step_refs, subs, loop_defs, declared, deps)?;
            }
            LoopStepPlan::Loop { binding, plan, .. } => {
                let mut step_refs = BTreeSet::new();
                let loop_ast = reconstruct_plan_ast(
                    plan,
                    subs,
                    blocked,
                    active_params,
                    &mut step_refs,
                    depth + 1,
                    budgets,
                )?;
                record_binding(
                    binding, loop_ast, step_refs, subs, loop_defs, declared, deps,
                )?;
            }
        }
    }
    Some(())
}

fn reconstruct_plan_ast(
    plan: &LoopTracePlan,
    outer_subs: &SubsMap,
    outer_blocked: &BTreeSet<String>,
    outer_active_params: &BTreeSet<String>,
    outer_used: &mut BTreeSet<String>,
    depth: usize,
    budgets: &mut VerifyBudgets,
) -> Option<Expr> {
    if depth > MAX_FLOW_NESTING_DEPTH || !valid_item_name(&plan.item) {
        return None;
    }
    let list_ast = parse_xml_expr(&plan.list, outer_subs, outer_blocked, outer_used, budgets)?;

    let mut inner_subs = outer_subs.clone();
    inner_subs.remove(&plan.item);
    let mut inner_blocked = outer_blocked.clone();
    inner_blocked.remove(&plan.item);
    let captured_outer: Vec<String> = inner_subs
        .iter()
        .filter(|(_, rep)| expr_has_free_var(rep, &plan.item))
        .map(|(k, _)| k.clone())
        .collect();
    for key in captured_outer {
        inner_subs.remove(&key);
        inner_blocked.insert(key);
    }

    let mut inner_active_params = outer_active_params.clone();
    inner_active_params.insert(plan.item.clone());
    let mut loop_defs: SubsMap = BTreeMap::new();
    let mut declared: Vec<String> = Vec::new();
    let mut deps: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

    for input in &plan.inputs {
        if budgets.step_budget == 0
            || !valid_synthetic_binding(&input.binding)
            || inner_active_params.contains(&input.binding)
            || inner_subs.contains_key(&input.binding)
            || loop_defs.contains_key(&input.binding)
        {
            return None;
        }
        budgets.step_budget -= 1;
        let mut input_outer_refs = BTreeSet::new();
        let parsed = parse_xml_expr(
            &input.expr,
            outer_subs,
            outer_blocked,
            &mut input_outer_refs,
            budgets,
        )?;
        if expr_has_free_var(&parsed, &plan.item) {
            return None;
        }
        let rc_parsed = Rc::new(parsed);
        inner_subs.insert(input.binding.clone(), Rc::clone(&rc_parsed));
        loop_defs.insert(input.binding.clone(), rc_parsed);
        declared.push(input.binding.clone());
        deps.insert(input.binding.clone(), input_outer_refs);
    }

    apply_steps_to_subs(
        &plan.steps,
        &mut inner_subs,
        &inner_blocked,
        &inner_active_params,
        &mut loop_defs,
        &mut declared,
        &mut deps,
        depth,
        budgets,
    )?;

    let mut body_roots = BTreeSet::new();
    let body_ast = match plan.mode {
        LoopTraceMode::MapList => {
            let result_xml = plan.result.as_deref()?;
            parse_xml_expr(
                result_xml,
                &inner_subs,
                &inner_blocked,
                &mut body_roots,
                budgets,
            )?
        }
        LoopTraceMode::FilterList => {
            if let Some(always_keep) = plan.always {
                let lit = synthetic_expr(Kind::Bool(always_keep))?;
                if plan.negate { wrap_not(lit)? } else { lit }
            } else {
                let pred = plan.predicate.as_ref()?;
                let pred_ast = reconstruct_condition_ast(
                    pred,
                    &inner_subs,
                    &inner_blocked,
                    &inner_active_params,
                    &mut loop_defs,
                    &mut body_roots,
                    depth,
                    budgets,
                )?;
                if plan.negate {
                    wrap_not(pred_ast)?
                } else {
                    pred_ast
                }
            }
        }
    };

    if !verify_scope_liveness(&declared, &deps, &body_roots, outer_used) {
        return None;
    }

    let lambda_ast = synthetic_expr(Kind::Lambda {
        params: vec![synthetic_ident(&plan.item)],
        body: Box::new(body_ast),
    })?;
    synthetic_expr(Kind::Call {
        function: synthetic_ident(plan.mode.method_name()),
        args: vec![list_ast, lambda_ast],
        method: true,
    })
}
pub(crate) fn verify_loop_plan(plan: &LoopTracePlan, generated_rhai: &str) -> bool {
    let Some(expected) = parse(generated_rhai) else {
        return false;
    };
    let mut budgets = VerifyBudgets {
        step_budget: MAX_FLOW_NODES.saturating_mul(2),
        ast_budget: MAX_VERIFY_AST_BUDGET,
    };
    let mut used = BTreeSet::new();
    let Some(reconstructed) = reconstruct_plan_ast(
        plan,
        &BTreeMap::new(),
        &BTreeSet::new(),
        &BTreeSet::new(),
        &mut used,
        1,
        &mut budgets,
    ) else {
        return false;
    };
    expr_structurally_equal(&reconstructed, &expected)
}

struct CompiledInput {
    node_id: String,
    label: String,
    binding: String,
    expr_doc: Expression,
    doc: RunDoc,
    compile_us: u64,
    compile_counted: bool,
}

struct CompiledLeaf {
    label: String,
    expr_doc: Expression,
    doc: RunDoc,
    steps: Vec<CompiledStep>,
}

struct CompiledLeafSpec {
    node_id: String,
    label: Option<String>,
    expr_xml: String,
    item_name: String,
    env: Env,
    scope: ScopeRule,
    negated: bool,
    plan_steps: Vec<LoopStepPlan>,
    compiled: Option<CompiledLeaf>,
}

enum CompiledCondition {
    Leaf(Box<CompiledLeafSpec>),
    And {
        node_id: String,
        label: String,
        items: Vec<Self>,
        negated: bool,
    },
    Or {
        node_id: String,
        label: String,
        items: Vec<Self>,
        negated: bool,
    },
    Not {
        node_id: String,
        label: String,
        item: Box<Self>,
        double_negated: bool,
        negated: bool,
    },
}

struct CompiledBranchStep {
    node_id: String,
    label: String,
    binding: String,
    condition: Option<CompiledCondition>,
    condition_doc: Option<(Expression, RunDoc)>,
    then_steps: Vec<CompiledStep>,
    then_doc: (Expression, RunDoc),
    else_steps: Vec<CompiledStep>,
    else_doc: (Expression, RunDoc),
    compile_us: u64,
    compile_counted: bool,
}

enum CompiledStep {
    Let {
        node_id: String,
        kind: TraceStepKind,
        label: String,
        binding: String,
        expr_doc: Expression,
        doc: Box<RunDoc>,
        compile_us: u64,
        compile_counted: bool,
    },
    Branch(Box<CompiledBranchStep>),
    Loop {
        node_id: String,
        label: String,
        binding: String,
        compiled: Box<CompiledLoop>,
    },
}

struct CompiledLoop {
    node_id: String,
    mode: LoopTraceMode,
    item: String,
    list_expr_doc: Expression,
    list_doc: RunDoc,
    list_compile_us: u64,
    start_node_id: String,
    start_label: String,
    end_node_id: String,
    end_label: String,
    inputs: Vec<CompiledInput>,
    steps: Vec<CompiledStep>,
    result_doc: Option<(Expression, RunDoc)>,
    result_compile_us: u64,
    predicate: Option<CompiledCondition>,
    negate: bool,
    always: Option<bool>,
}

fn charge_elapsed(collector: &TraceCollector<'_>, phase_t: &mut u64) -> u64 {
    let now = collector.now_offset_us();
    let delta = now.saturating_sub(*phase_t);
    *phase_t = now;
    delta
}

fn loop_result_type(mode: LoopTraceMode, list_ty: &Type, result_ty: Option<&Type>) -> Type {
    match mode {
        LoopTraceMode::FilterList => match list_ty {
            Type::Nothing => Type::list(None),
            ty => ty.clone(),
        },
        LoopTraceMode::MapList => Type::List {
            item: result_ty
                .filter(|ty| !matches!(ty, Type::Any | Type::Nothing))
                .cloned()
                .map(Box::new),
            unordered: list_ty.is_unordered_list(),
        },
    }
}

fn compile_doc_xml(
    xml: &str,
    (item, env, scope): (Option<&str>, &Env, &ScopeRule),
    catalog: &PluginCatalog,
    bindings: &Bindings,
) -> Result<(Expression, RunDoc), RunError> {
    let expr_doc = planrs_richtext::expression::read(xml).map_err(|_| RunError {
        message: "invalid loop expression".to_owned(),
        positions: None,
    })?;
    let doc = RunDoc::new(&expr_doc, (item, env, scope), catalog, bindings)?;
    Ok((expr_doc, doc))
}

fn compile_condition_plan(
    cond: &LoopConditionPlan,
    item_name: &str,
    env: &Env,
    scope: &ScopeRule,
) -> CompiledCondition {
    match cond {
        LoopConditionPlan::Leaf {
            node_id,
            label,
            expr,
            negated,
            steps,
        } => CompiledCondition::Leaf(Box::new(CompiledLeafSpec {
            node_id: node_id.clone(),
            label: label.clone(),
            expr_xml: expr.clone(),
            item_name: item_name.to_owned(),
            env: env.clone(),
            scope: scope.clone(),
            negated: *negated,
            plan_steps: steps.clone(),
            compiled: None,
        })),
        LoopConditionPlan::And {
            node_id,
            label,
            items,
            negated,
        } => CompiledCondition::And {
            node_id: node_id.clone(),
            label: label
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "AND".to_owned()),
            items: items
                .iter()
                .map(|child| compile_condition_plan(child, item_name, env, scope))
                .collect(),
            negated: *negated,
        },
        LoopConditionPlan::Or {
            node_id,
            label,
            items,
            negated,
        } => CompiledCondition::Or {
            node_id: node_id.clone(),
            label: label
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "OR".to_owned()),
            items: items
                .iter()
                .map(|child| compile_condition_plan(child, item_name, env, scope))
                .collect(),
            negated: *negated,
        },
        LoopConditionPlan::Not {
            node_id,
            label,
            item,
            double_negated,
            negated,
        } => CompiledCondition::Not {
            node_id: node_id.clone(),
            label: label
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "NOT".to_owned()),
            item: Box::new(compile_condition_plan(item, item_name, env, scope)),
            double_negated: *double_negated,
            negated: *negated,
        },
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "pre-compiles inner loop steps once before item iteration"
)]
fn compile_step_plans(
    steps: &[LoopStepPlan],
    item_name: &str,
    env: &mut Env,
    scope: &ScopeRule,
    catalog: &PluginCatalog,
    bindings: &mut Bindings,
    collector: &TraceCollector<'_>,
    phase_t: &mut u64,
    _loop_node_id: &str,
) -> Result<Vec<CompiledStep>, RunError> {
    let mut out = Vec::with_capacity(steps.len());
    for step in steps {
        match step {
            LoopStepPlan::Let {
                node_id,
                kind,
                label,
                binding,
                expr,
            } => {
                let (expr_doc, doc) =
                    compile_doc_xml(expr, (Some(item_name), env, scope), catalog, bindings)?;
                let step_kind = kind
                    .as_deref()
                    .and_then(TraceStepKind::from_hint)
                    .unwrap_or(TraceStepKind::Transform);
                let resolved_label =
                    label
                        .clone()
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| match step_kind {
                            TraceStepKind::PluginQuery => "Plugin query".to_owned(),
                            _ => "Transform".to_owned(),
                        });
                env.insert(binding.clone(), doc.ran.ty.clone());
                bindings.bind(binding, Dynamic::UNIT);
                let compile_us = charge_elapsed(collector, phase_t);
                out.push(CompiledStep::Let {
                    node_id: node_id.clone(),
                    kind: step_kind,
                    label: resolved_label,
                    binding: binding.clone(),
                    expr_doc,
                    doc: Box::new(doc),
                    compile_us,
                    compile_counted: false,
                });
            }
            LoopStepPlan::Branch {
                node_id,
                label,
                binding,
                condition,
                condition_expr,
                then_steps,
                then_expr,
                else_steps,
                else_expr,
            } => {
                let compiled_cond = condition
                    .as_ref()
                    .map(|c| compile_condition_plan(c, item_name, env, scope));
                let compiled_cond_doc = match condition_expr {
                    Some(xml) => Some(compile_doc_xml(
                        xml,
                        (Some(item_name), env, scope),
                        catalog,
                        bindings,
                    )?),
                    None => None,
                };
                let mut compile_us = charge_elapsed(collector, phase_t);

                let mut then_env = env.clone();
                let then_mark = bindings.mark();
                let compiled_then_steps = compile_step_plans(
                    then_steps,
                    item_name,
                    &mut then_env,
                    scope,
                    catalog,
                    bindings,
                    collector,
                    phase_t,
                    node_id,
                );
                let compiled_then_res = compiled_then_steps.and_then(|ts| {
                    compile_doc_xml(
                        then_expr,
                        (Some(item_name), &then_env, scope),
                        catalog,
                        bindings,
                    )
                    .map(|d| (ts, d))
                });
                bindings.rewind(then_mark);
                let (compiled_then_steps, then_doc) = compiled_then_res?;
                compile_us = compile_us.saturating_add(charge_elapsed(collector, phase_t));

                let mut else_env = env.clone();
                let else_mark = bindings.mark();
                let compiled_else_steps = compile_step_plans(
                    else_steps,
                    item_name,
                    &mut else_env,
                    scope,
                    catalog,
                    bindings,
                    collector,
                    phase_t,
                    node_id,
                );
                let compiled_else_res = compiled_else_steps.and_then(|es| {
                    compile_doc_xml(
                        else_expr,
                        (Some(item_name), &else_env, scope),
                        catalog,
                        bindings,
                    )
                    .map(|d| (es, d))
                });
                bindings.rewind(else_mark);
                let (compiled_else_steps, else_doc) = compiled_else_res?;

                let ty = if then_doc.1.ran.ty == else_doc.1.ran.ty {
                    then_doc.1.ran.ty.clone()
                } else {
                    Type::Any
                };
                env.insert(binding.clone(), ty);
                bindings.bind(binding, Dynamic::UNIT);
                compile_us = compile_us.saturating_add(charge_elapsed(collector, phase_t));
                out.push(CompiledStep::Branch(Box::new(CompiledBranchStep {
                    node_id: node_id.clone(),
                    label: label
                        .clone()
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "If / Else".to_owned()),
                    binding: binding.clone(),
                    condition: compiled_cond,
                    condition_doc: compiled_cond_doc,
                    then_steps: compiled_then_steps,
                    then_doc,
                    else_steps: compiled_else_steps,
                    else_doc,
                    compile_us,
                    compile_counted: false,
                })));
            }
            LoopStepPlan::Loop {
                node_id,
                label,
                binding,
                plan,
            } => {
                let mut compiled = compile_loop_plan(
                    node_id,
                    plan,
                    (Some(item_name), env, scope),
                    catalog,
                    bindings,
                    collector,
                    phase_t,
                )?;
                let list_ty = loop_result_type(
                    plan.mode,
                    &compiled.list_doc.ran.ty,
                    compiled.result_doc.as_ref().map(|(_, d)| &d.ran.ty),
                );
                env.insert(binding.clone(), list_ty);
                bindings.bind(binding, Dynamic::UNIT);
                compiled.list_compile_us = compiled
                    .list_compile_us
                    .saturating_add(charge_elapsed(collector, phase_t));
                let resolved_label =
                    label
                        .clone()
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| match plan.mode {
                            LoopTraceMode::MapList => "Map list".to_owned(),
                            LoopTraceMode::FilterList => "Filter list".to_owned(),
                        });
                out.push(CompiledStep::Loop {
                    node_id: node_id.clone(),
                    label: resolved_label,
                    binding: binding.clone(),
                    compiled: Box::new(compiled),
                });
            }
        }
    }
    Ok(out)
}

fn compile_loop_plan(
    loop_node_id: &str,
    plan: &LoopTracePlan,
    (outer_item, env, scope): (Option<&str>, &Env, &ScopeRule),
    catalog: &PluginCatalog,
    bindings: &mut Bindings,
    collector: &TraceCollector<'_>,
    phase_t: &mut u64,
) -> Result<CompiledLoop, RunError> {
    let (list_expr_doc, list_doc) =
        compile_doc_xml(&plan.list, (outer_item, env, scope), catalog, bindings)?;
    let item_ty = match &list_doc.ran.ty {
        Type::List {
            item: Some(inner), ..
        } => (**inner).clone(),
        _ => Type::Any,
    };
    let inner_scope = ScopeRule {
        item: origin_of(&list_doc.generated.rhai),
        ..scope.clone()
    };

    let mut compiled_inputs = Vec::with_capacity(plan.inputs.len());
    let mut inner_env = env.clone();
    let compile_mark = bindings.mark();
    let mut list_compile_us = charge_elapsed(collector, phase_t);

    for input in &plan.inputs {
        let (expr_doc, doc) =
            compile_doc_xml(&input.expr, (outer_item, env, scope), catalog, bindings)?;
        inner_env.insert(input.binding.clone(), doc.ran.ty.clone());
        bindings.bind(&input.binding, Dynamic::UNIT);
        let compile_us = charge_elapsed(collector, phase_t);
        compiled_inputs.push(CompiledInput {
            node_id: input.node_id.clone(),
            label: input
                .label
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Input".to_owned()),
            binding: input.binding.clone(),
            expr_doc,
            doc,
            compile_us,
            compile_counted: false,
        });
    }
    inner_env.insert(plan.item.clone(), item_ty);
    bindings.bind(&plan.item, Dynamic::UNIT);
    list_compile_us = list_compile_us.saturating_add(charge_elapsed(collector, phase_t));

    let body_res = (|| -> Result<_, RunError> {
        let steps = compile_step_plans(
            &plan.steps,
            &plan.item,
            &mut inner_env,
            &inner_scope,
            catalog,
            bindings,
            collector,
            phase_t,
            loop_node_id,
        )?;
        let (result_doc, result_compile_us) = match plan.mode {
            LoopTraceMode::MapList => {
                let xml = plan.result.as_deref().ok_or_else(|| RunError {
                    message: "missing map result expression".to_owned(),
                    positions: None,
                })?;
                let pair = compile_doc_xml(
                    xml,
                    (Some(&plan.item), &inner_env, &inner_scope),
                    catalog,
                    bindings,
                )?;
                (Some(pair), charge_elapsed(collector, phase_t))
            }
            LoopTraceMode::FilterList => (None, 0),
        };
        let predicate = match (plan.mode, plan.always, plan.predicate.as_ref()) {
            (LoopTraceMode::FilterList, None, Some(pred)) => Some(compile_condition_plan(
                pred,
                &plan.item,
                &inner_env,
                &inner_scope,
            )),
            _ => None,
        };
        Ok((steps, result_doc, result_compile_us, predicate))
    })();
    bindings.rewind(compile_mark);
    let (steps, result_doc, mut result_compile_us, predicate) = body_res?;
    let rewind_us = charge_elapsed(collector, phase_t);
    if plan.mode == LoopTraceMode::MapList {
        result_compile_us = result_compile_us.saturating_add(rewind_us);
    } else {
        list_compile_us = list_compile_us.saturating_add(rewind_us);
    }

    Ok(CompiledLoop {
        node_id: loop_node_id.to_owned(),
        mode: plan.mode,
        item: plan.item.clone(),
        list_expr_doc,
        list_doc,
        list_compile_us,
        start_node_id: plan.start.node_id.clone(),
        start_label: plan
            .start
            .label
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Each item".to_owned()),
        end_node_id: plan.end.node_id.clone(),
        end_label: plan
            .end
            .label
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| match plan.mode {
                LoopTraceMode::MapList => "Mapped item".to_owned(),
                LoopTraceMode::FilterList => "Keep or Discard".to_owned(),
            }),
        inputs: compiled_inputs,
        steps,
        result_doc,
        result_compile_us,
        predicate,
        negate: plan.negate,
        always: plan.always,
    })
}

struct NodeStats {
    node_id: String,
    kind: TraceStepKind,
    label: String,
    executions: usize,
    duration_us: u64,
    plugin_us: u64,
    input: Option<Value>,
    outputs: Vec<Value>,
    is_bool: bool,
    true_count: usize,
    false_count: usize,
    error: Option<String>,
    nested: Option<Box<LoopStats>>,
}

impl NodeStats {
    fn new(node_id: String, kind: TraceStepKind, label: String, is_bool: bool) -> Self {
        Self {
            node_id,
            kind,
            label,
            executions: 0,
            duration_us: 0,
            plugin_us: 0,
            input: None,
            outputs: Vec::new(),
            is_bool,
            true_count: 0,
            false_count: 0,
            error: None,
            nested: None,
        }
    }

    fn push_output(&mut self, val: Value) {
        if self.outputs.len() < MAX_TRACE_ARRAY_ITEMS {
            self.outputs.push(val);
        }
    }

    fn to_record(&self) -> StepRecord {
        let status = if self.error.is_some() {
            TraceStepStatus::Error
        } else if self.executions == 0 {
            TraceStepStatus::Skipped
        } else {
            TraceStepStatus::Ok
        };
        let (branch, output) = if self.error.is_some() {
            (None, None)
        } else if self.is_bool {
            let branch = match (self.true_count, self.false_count) {
                (t, 0) if t > 0 => Some(TraceBranch::True),
                (0, f) if f > 0 => Some(TraceBranch::False),
                _ => None,
            };
            let out = if self.executions == 1 {
                Some(Value::Bool(self.true_count == 1))
            } else {
                Some(json!({
                    "results": self.outputs,
                    "true_count": self.true_count,
                    "false_count": self.false_count,
                }))
            };
            (branch, out)
        } else if self.kind == TraceStepKind::Read && self.executions == 1 {
            (None, self.outputs.first().cloned())
        } else {
            (None, Some(Value::Array(self.outputs.clone())))
        };
        StepRecord {
            node_id: Some(self.node_id.clone()),
            kind: self.kind,
            label: self.label.clone(),
            status,
            branch,
            input: self.input.clone(),
            output,
            error: self.error.clone(),
            extra_plugin_us: 0,
        }
    }
}

struct LoopStats {
    start_node_id: String,
    start_label: String,
    start_items: Vec<Value>,
    start_count: usize,
    start_duration_us: u64,
    start_error: Option<String>,
    compile_charged: bool,
    end_node_id: String,
    end_label: String,
    mode: LoopTraceMode,
    end_outputs: Vec<Value>,
    end_kept: usize,
    end_discarded: usize,
    end_duration_us: u64,
    end_compile_charged: bool,
    end_completed: usize,
    end_error: Option<String>,
    order: Vec<String>,
    nodes: BTreeMap<String, NodeStats>,
    total_extra_us: u64,
}

impl LoopStats {
    fn from_compiled(compiled: &CompiledLoop) -> Self {
        Self {
            start_node_id: compiled.start_node_id.clone(),
            start_label: compiled.start_label.clone(),
            start_items: Vec::new(),
            start_count: 0,
            start_duration_us: 0,
            start_error: None,
            compile_charged: false,
            end_node_id: compiled.end_node_id.clone(),
            end_label: compiled.end_label.clone(),
            mode: compiled.mode,
            end_outputs: Vec::new(),
            end_kept: 0,
            end_discarded: 0,
            end_duration_us: 0,
            end_compile_charged: false,
            end_completed: 0,
            end_error: None,
            order: Vec::new(),
            nodes: BTreeMap::new(),
            total_extra_us: 0,
        }
    }

    fn is_empty_run(&self) -> bool {
        self.start_count == 0
            && self.start_error.is_none()
            && self.order.is_empty()
            && self.end_error.is_none()
    }

    fn ensure_node(
        &mut self,
        node_id: &str,
        kind: TraceStepKind,
        label: &str,
        is_bool: bool,
    ) -> &mut NodeStats {
        let order = &mut self.order;
        self.nodes.entry(node_id.to_owned()).or_insert_with(|| {
            order.push(node_id.to_owned());
            NodeStats::new(node_id.to_owned(), kind, label.to_owned(), is_bool)
        })
    }

    fn total_measured_us(&self) -> u64 {
        let mut total = self.start_duration_us.saturating_add(self.end_duration_us);
        for node_id in &self.order {
            if let Some(node) = self.nodes.get(node_id)
                && (node.executions > 0 || node.error.is_some())
            {
                total = total.saturating_add(node.duration_us);
            }
        }
        total
    }

    fn credit_tail(&mut self, tail_us: u64) {
        if tail_us == 0 {
            return;
        }
        if self.end_completed > 0 || self.end_error.is_some() {
            self.end_duration_us = self.end_duration_us.saturating_add(tail_us);
        } else if self.start_count > 0 || self.start_error.is_some() {
            self.start_duration_us = self.start_duration_us.saturating_add(tail_us);
        } else if let Some(first_id) = self.order.first()
            && let Some(entry) = self.nodes.get_mut(first_id)
        {
            entry.duration_us = entry.duration_us.saturating_add(tail_us);
        } else {
            self.start_duration_us = self.start_duration_us.saturating_add(tail_us);
        }
    }
}

struct ExecEnv<'a> {
    catalog: &'a PluginCatalog,
    flow_reads: &'a FlowReadIndex,
    read_durations: &'a BTreeMap<String, u64>,
}

trait LazyInputResolver {
    fn ensure_for_rhai(
        &mut self,
        rhai: &str,
        bindings: &mut Bindings,
        collector: &mut TraceCollector<'_>,
        phase_t: &mut u64,
    ) -> Result<(), RunError>;

    fn record_enclosing_reads(
        &mut self,
        step_node_id: &str,
        doc: &Expression,
        bindings: &Bindings,
        collector: &mut TraceCollector<'_>,
    );
}

struct ParentLazyResolver<'a, 'b, 'p> {
    exec_env: &'a ExecEnv<'a>,
    loop_node_id: &'a str,
    parent: Option<&'a mut (dyn LazyInputResolver + 'p)>,
    inputs: &'a mut LazyInputs<'b>,
    stats: &'a mut LoopStats,
}

impl LazyInputResolver for ParentLazyResolver<'_, '_, '_> {
    fn ensure_for_rhai(
        &mut self,
        rhai: &str,
        bindings: &mut Bindings,
        collector: &mut TraceCollector<'_>,
        phase_t: &mut u64,
    ) -> Result<(), RunError> {
        self.inputs.ensure_for_rhai_inner(
            rhai,
            true,
            self.loop_node_id,
            self.parent.as_deref_mut(),
            bindings,
            collector,
            phase_t,
            self.stats,
        )
    }

    fn record_enclosing_reads(
        &mut self,
        step_node_id: &str,
        doc: &Expression,
        bindings: &Bindings,
        collector: &mut TraceCollector<'_>,
    ) {
        record_inner_doc_reads(
            self.exec_env,
            self.loop_node_id,
            step_node_id,
            doc,
            bindings,
            collector,
            self.stats,
        );
    }
}

struct LazyInputs<'a> {
    inputs: &'a mut [CompiledInput],
    cached: Vec<Option<Dynamic>>,
    bound_in_item: Vec<bool>,
}

impl<'a> LazyInputs<'a> {
    fn new(inputs: &'a mut [CompiledInput]) -> Self {
        let len = inputs.len();
        Self {
            inputs,
            cached: vec![None; len],
            bound_in_item: vec![false; len],
        }
    }

    fn reset_item(&mut self) {
        self.bound_in_item.fill(false);
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "lazily resolves referenced outer and nested pass-through inputs in exact execution order"
    )]
    fn ensure_for_rhai(
        &mut self,
        rhai: &str,
        loop_node_id: &str,
        parent: Option<&mut (dyn LazyInputResolver + '_)>,
        bindings: &mut Bindings,
        collector: &mut TraceCollector<'_>,
        phase_t: &mut u64,
        stats: &mut LoopStats,
    ) -> Result<(), RunError> {
        self.ensure_for_rhai_inner(
            rhai,
            false,
            loop_node_id,
            parent,
            bindings,
            collector,
            phase_t,
            stats,
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "evaluates pass-through inputs lazily with exact AST free-variable checks and nested parent propagation"
    )]
    fn ensure_for_rhai_inner(
        &mut self,
        rhai: &str,
        from_nested: bool,
        loop_node_id: &str,
        parent: Option<&mut (dyn LazyInputResolver + '_)>,
        bindings: &mut Bindings,
        collector: &mut TraceCollector<'_>,
        phase_t: &mut u64,
        stats: &mut LoopStats,
    ) -> Result<(), RunError> {
        self.ensure_up_to(
            self.inputs.len(),
            rhai,
            from_nested,
            loop_node_id,
            parent,
            bindings,
            collector,
            phase_t,
            stats,
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "bounded prefix recursion resolves chained pass-through inputs without cycles"
    )]
    fn ensure_up_to(
        &mut self,
        limit: usize,
        rhai: &str,
        from_nested: bool,
        loop_node_id: &str,
        mut parent: Option<&mut (dyn LazyInputResolver + '_)>,
        bindings: &mut Bindings,
        collector: &mut TraceCollector<'_>,
        phase_t: &mut u64,
        stats: &mut LoopStats,
    ) -> Result<(), RunError> {
        if let Some(p) = parent.as_deref_mut() {
            p.ensure_for_rhai(rhai, bindings, collector, phase_t)?;
        }
        if limit == 0 || self.inputs.is_empty() {
            return Ok(());
        }
        for idx in 0..limit.min(self.inputs.len()) {
            if !from_nested && self.bound_in_item[idx] {
                continue;
            }
            if !ident_in_rhai(rhai, &self.inputs[idx].binding) {
                continue;
            }
            let used = collector.exclude_overhead(|_| {
                parse(rhai).is_some_and(|expr| expr_has_free_var(&expr, &self.inputs[idx].binding))
            });
            if !used {
                continue;
            }
            if let Some(val) = self.cached[idx].clone() {
                bindings.bind(&self.inputs[idx].binding, val);
                if !from_nested {
                    self.bound_in_item[idx] = true;
                }
                continue;
            }
            let dep_rhai = self.inputs[idx].doc.generated.rhai.clone();
            self.ensure_up_to(
                idx,
                &dep_rhai,
                from_nested,
                loop_node_id,
                parent.as_deref_mut(),
                bindings,
                collector,
                phase_t,
                stats,
            )?;
            if let Some(p) = parent.as_deref_mut() {
                p.record_enclosing_reads(
                    loop_node_id,
                    &self.inputs[idx].expr_doc,
                    bindings,
                    collector,
                );
            }
            let input = &mut self.inputs[idx];
            crate::plugins::clear_step_calls();
            let evaluated = input.doc.value(bindings);
            let calls = crate::plugins::take_step_calls();
            let p_us = plugin_call_us(&calls);
            stats.total_extra_us = stats.total_extra_us.saturating_add(p_us);
            match evaluated {
                Ok(val) => {
                    let preview = collector.exclude_overhead(|_| dynamic_preview(&val));
                    bindings.bind(&input.binding, val.clone());
                    let eval_us = charge_elapsed(collector, phase_t);
                    collector.exclude_overhead(|_| {
                        let entry = stats.ensure_node(
                            &input.node_id,
                            TraceStepKind::Read,
                            &input.label,
                            false,
                        );
                        if !input.compile_counted {
                            entry.duration_us = entry.duration_us.saturating_add(input.compile_us);
                            input.compile_counted = true;
                        }
                        entry.executions = entry.executions.saturating_add(1);
                        entry.duration_us = entry
                            .duration_us
                            .saturating_add(eval_us)
                            .saturating_add(p_us);
                        entry.plugin_us = entry.plugin_us.saturating_add(p_us);
                        entry.push_output(preview);
                    });
                    self.cached[idx] = Some(val);
                    if !from_nested {
                        self.bound_in_item[idx] = true;
                    }
                }
                Err(err) => {
                    let eval_us = charge_elapsed(collector, phase_t);
                    collector.exclude_overhead(|_| {
                        let entry = stats.ensure_node(
                            &input.node_id,
                            TraceStepKind::Read,
                            &input.label,
                            false,
                        );
                        if !input.compile_counted {
                            entry.duration_us = entry.duration_us.saturating_add(input.compile_us);
                            input.compile_counted = true;
                        }
                        entry.executions = entry.executions.saturating_add(1);
                        entry.duration_us = entry
                            .duration_us
                            .saturating_add(eval_us)
                            .saturating_add(p_us);
                        entry.plugin_us = entry.plugin_us.saturating_add(p_us);
                        entry.error = Some(err.message.clone());
                    });
                    return Err(err);
                }
            }
        }
        Ok(())
    }
}

fn ident_in_rhai(haystack: &str, ident: &str) -> bool {
    if ident.is_empty() {
        return false;
    }
    let bytes = haystack.as_bytes();
    let is_word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let mut start = 0;
    while let Some(rel) = haystack[start..].find(ident) {
        let pos = start + rel;
        let end = pos + ident.len();
        let before_ok = pos == 0 || !is_word(bytes[pos - 1]);
        let after_ok = end == bytes.len() || !is_word(bytes[end]);
        if before_ok && after_ok {
            return true;
        }
        start = pos + 1;
    }
    false
}

fn plugin_call_us(calls: &[RecordedPluginCall]) -> u64 {
    calls
        .iter()
        .map(|c| c.duration_us)
        .fold(0_u64, u64::saturating_add)
}

fn take_uncounted_loop_compile_us(compiled: &mut CompiledLoop) -> u64 {
    let mut total = compiled
        .list_compile_us
        .saturating_add(compiled.result_compile_us);
    compiled.list_compile_us = 0;
    compiled.result_compile_us = 0;
    for input in &mut compiled.inputs {
        if !input.compile_counted {
            total = total.saturating_add(input.compile_us);
            input.compile_counted = true;
        }
    }
    total = total.saturating_add(take_uncounted_steps_compile_us(&mut compiled.steps));
    if let Some(pred) = compiled.predicate.as_mut() {
        total = total.saturating_add(take_uncounted_condition_compile_us(pred));
    }
    total
}

fn take_uncounted_condition_compile_us(cond: &mut CompiledCondition) -> u64 {
    match cond {
        CompiledCondition::Leaf(spec) => {
            if let Some(leaf) = spec.compiled.as_mut() {
                take_uncounted_steps_compile_us(&mut leaf.steps)
            } else {
                0
            }
        }
        CompiledCondition::And { items, .. } | CompiledCondition::Or { items, .. } => items
            .iter_mut()
            .map(take_uncounted_condition_compile_us)
            .fold(0_u64, u64::saturating_add),
        CompiledCondition::Not { item, .. } => take_uncounted_condition_compile_us(item),
    }
}

fn take_uncounted_steps_compile_us(steps: &mut [CompiledStep]) -> u64 {
    let mut total = 0_u64;
    for step in steps {
        match step {
            CompiledStep::Let {
                compile_us,
                compile_counted,
                ..
            } => {
                if !*compile_counted {
                    total = total.saturating_add(*compile_us);
                    *compile_counted = true;
                }
            }
            CompiledStep::Branch(branch) => {
                if !branch.compile_counted {
                    total = total.saturating_add(branch.compile_us);
                    branch.compile_counted = true;
                }
                if let Some(cond) = branch.condition.as_mut() {
                    total = total.saturating_add(take_uncounted_condition_compile_us(cond));
                }
                total = total
                    .saturating_add(take_uncounted_steps_compile_us(&mut branch.then_steps))
                    .saturating_add(take_uncounted_steps_compile_us(&mut branch.else_steps));
            }
            CompiledStep::Loop { compiled, .. } => {
                total = total.saturating_add(take_uncounted_loop_compile_us(compiled));
            }
        }
    }
    total
}

fn reconcile_condition_compile_us(cond: &mut CompiledCondition, stats: &mut LoopStats) -> u64 {
    match cond {
        CompiledCondition::Leaf(spec) => {
            let Some(leaf) = spec.compiled.as_mut() else {
                return 0;
            };
            reconcile_branch_arms_compile_us(&mut leaf.steps, stats);
            let uncounted = take_uncounted_steps_compile_us(&mut leaf.steps);
            if uncounted > 0
                && let Some(entry) = stats.nodes.get_mut(&spec.node_id)
                && (entry.executions > 0 || entry.error.is_some())
            {
                entry.duration_us = entry.duration_us.saturating_add(uncounted);
                0
            } else {
                uncounted
            }
        }
        CompiledCondition::And { items, .. } | CompiledCondition::Or { items, .. } => items
            .iter_mut()
            .map(|c| reconcile_condition_compile_us(c, stats))
            .fold(0_u64, u64::saturating_add),
        CompiledCondition::Not { item, .. } => reconcile_condition_compile_us(item, stats),
    }
}

fn reconcile_branch_arms_compile_us(steps: &mut [CompiledStep], stats: &mut LoopStats) {
    for step in steps {
        match step {
            CompiledStep::Branch(branch) => {
                let mut cond_uncounted = 0_u64;
                if let Some(cond) = branch.condition.as_mut() {
                    cond_uncounted = reconcile_condition_compile_us(cond, stats);
                }
                reconcile_branch_arms_compile_us(&mut branch.then_steps, stats);
                reconcile_branch_arms_compile_us(&mut branch.else_steps, stats);
                if stats
                    .nodes
                    .get(&branch.node_id)
                    .is_some_and(|n| n.executions > 0 || n.error.is_some())
                {
                    let uncounted = cond_uncounted
                        .saturating_add(take_uncounted_steps_compile_us(&mut branch.then_steps))
                        .saturating_add(take_uncounted_steps_compile_us(&mut branch.else_steps));
                    if uncounted > 0
                        && let Some(entry) = stats.nodes.get_mut(&branch.node_id)
                    {
                        entry.duration_us = entry.duration_us.saturating_add(uncounted);
                    }
                }
            }
            CompiledStep::Loop {
                node_id, compiled, ..
            } => {
                if let Some(entry) = stats.nodes.get_mut(node_id)
                    && let Some(nested_stats) = entry.nested.as_deref_mut()
                {
                    reconcile_unexecuted_compile_us(compiled, nested_stats, true);
                    entry.duration_us = nested_stats.total_measured_us();
                }
            }
            CompiledStep::Let { .. } => {}
        }
    }
}

fn reconcile_unexecuted_compile_us(
    compiled: &mut CompiledLoop,
    stats: &mut LoopStats,
    include_empty: bool,
) {
    if !include_empty && stats.is_empty_run() {
        return;
    }
    reconcile_branch_arms_compile_us(&mut compiled.steps, stats);
    let mut uncounted = 0_u64;
    if let Some(pred) = compiled.predicate.as_mut() {
        uncounted = uncounted.saturating_add(reconcile_condition_compile_us(pred, stats));
    }
    if stats.compile_charged {
        compiled.list_compile_us = 0;
    } else {
        uncounted = uncounted.saturating_add(compiled.list_compile_us);
        compiled.list_compile_us = 0;
        stats.compile_charged = true;
    }
    if stats.end_compile_charged {
        compiled.result_compile_us = 0;
    } else {
        uncounted = uncounted.saturating_add(compiled.result_compile_us);
        compiled.result_compile_us = 0;
        stats.end_compile_charged = true;
    }
    for input in &mut compiled.inputs {
        if !input.compile_counted {
            uncounted = uncounted.saturating_add(input.compile_us);
            input.compile_counted = true;
        }
    }
    uncounted = uncounted.saturating_add(take_uncounted_steps_compile_us(&mut compiled.steps));
    if uncounted > 0 {
        if stats.start_count > 0 || stats.start_error.is_some() || stats.is_empty_run() {
            stats.start_duration_us = stats.start_duration_us.saturating_add(uncounted);
        } else if let Some(first_id) = stats.order.first()
            && let Some(entry) = stats.nodes.get_mut(first_id)
        {
            entry.duration_us = entry.duration_us.saturating_add(uncounted);
        }
    }
    if stats.start_count == 0
        && stats.start_error.is_none()
        && stats.start_duration_us > 0
        && let Some(first_id) = stats.order.first()
        && let Some(entry) = stats.nodes.get_mut(first_id)
    {
        entry.duration_us = entry.duration_us.saturating_add(stats.start_duration_us);
        stats.start_duration_us = 0;
    }
}

fn record_inner_doc_reads(
    exec_env: &ExecEnv<'_>,
    loop_node_id: &str,
    step_node_id: &str,
    doc: &Expression,
    bindings: &Bindings,
    collector: &mut TraceCollector<'_>,
    stats: &mut LoopStats,
) {
    if exec_env.flow_reads.is_empty() {
        return;
    }
    collector.exclude_overhead(|collector| {
        let mut nodes = Vec::new();
        collect_value_nodes(doc, &mut nodes);
        for vn in nodes {
            let base = value_name(vn);
            let of = vn.of.map(planrs_richtext::expression::Of::name);
            let var_name = match of {
                Some(part) => change_name(part, &base),
                None => base.clone(),
            };
            let matching: Vec<&FlowReadNode> = exec_env
                .flow_reads
                .matching_nodes(Some(step_node_id), &base, of, false)
                .into_iter()
                .filter(|n| n.parent_loop_id.as_deref() == Some(loop_node_id))
                .collect();
            for read_node in matching {
                if !collector.mark_read_node(&read_node.node_id) {
                    continue;
                }
                let read_us = exec_env
                    .read_durations
                    .get(&var_name)
                    .or_else(|| exec_env.read_durations.get(&base))
                    .copied()
                    .unwrap_or(0);
                let label = match of {
                    Some(part) => format!("{part}({})", collector.label_for(&base)),
                    None => collector.label_for(&base).to_owned(),
                };
                let output = bindings
                    .preview(&var_name)
                    .map(|preview| read_node.project_preview(preview));
                let entry =
                    stats.ensure_node(&read_node.node_id, TraceStepKind::Read, &label, false);
                entry.executions = entry.executions.saturating_add(1);
                entry.duration_us = entry.duration_us.saturating_add(read_us);
                if let Some(val) = output {
                    entry.push_output(val);
                }
                stats.total_extra_us = stats.total_extra_us.saturating_add(read_us);
            }
        }
    });
}

#[expect(
    clippy::too_many_arguments,
    clippy::too_many_lines,
    reason = "evaluates short-circuiting inner condition trees with lazy compilation and exact per-block timing"
)]
fn eval_compiled_condition(
    cond: &mut CompiledCondition,
    loop_node_id: &str,
    exec_env: &ExecEnv<'_>,
    lazy_inputs: &mut LazyInputs<'_>,
    mut parent_lazy: Option<&mut (dyn LazyInputResolver + '_)>,
    bindings: &mut Bindings,
    computed: &mut BTreeSet<String>,
    collector: &mut TraceCollector<'_>,
    phase_t: &mut u64,
    stats: &mut LoopStats,
) -> Result<bool, RunError> {
    let is_and_variant = matches!(cond, CompiledCondition::And { .. });
    match cond {
        CompiledCondition::Leaf(leaf_spec) => {
            let CompiledLeafSpec {
                node_id,
                label,
                expr_xml,
                item_name,
                env,
                scope,
                negated,
                plan_steps,
                compiled,
            } = leaf_spec.as_mut();
            let mut leaf_compile_us = 0_u64;
            if compiled.is_none() {
                let mut local_env = env.clone();
                let mark = bindings.mark();
                let compiled_steps = compile_step_plans(
                    plan_steps,
                    item_name,
                    &mut local_env,
                    scope,
                    exec_env.catalog,
                    bindings,
                    collector,
                    phase_t,
                    loop_node_id,
                );
                let compiled_steps = match compiled_steps {
                    Ok(s) => s,
                    Err(err) => {
                        bindings.rewind(mark);
                        return Err(err);
                    }
                };
                let expr_res = compile_doc_xml(
                    expr_xml,
                    (Some(item_name.as_str()), &local_env, scope),
                    exec_env.catalog,
                    bindings,
                );
                bindings.rewind(mark);
                let (expr_doc, doc) = expr_res?;
                leaf_compile_us = charge_elapsed(collector, phase_t);
                let resolved_label = collector.exclude_overhead(|collector| {
                    label.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| {
                        let rendered =
                            crate::listing::document_text(&expr_doc, "", collector.labels());
                        if rendered.is_empty() {
                            "Condition".to_owned()
                        } else {
                            rendered
                        }
                    })
                });
                *compiled = Some(CompiledLeaf {
                    label: resolved_label,
                    expr_doc,
                    doc,
                    steps: compiled_steps,
                });
            }
            let Some(leaf) = compiled.as_mut() else {
                return Err(RunError {
                    message: "missing compiled condition".to_owned(),
                    positions: None,
                });
            };
            if let Err(err) = exec_compiled_steps(
                &mut leaf.steps,
                loop_node_id,
                exec_env,
                lazy_inputs,
                parent_lazy.as_deref_mut(),
                bindings,
                computed,
                collector,
                phase_t,
                stats,
            ) {
                if leaf_compile_us > 0 {
                    stats.credit_tail(leaf_compile_us);
                }
                return Err(err);
            }
            if let Err(err) = lazy_inputs.ensure_for_rhai(
                &leaf.doc.generated.rhai,
                loop_node_id,
                parent_lazy,
                bindings,
                collector,
                phase_t,
                stats,
            ) {
                if leaf_compile_us > 0 {
                    stats.credit_tail(leaf_compile_us);
                }
                return Err(err);
            }
            record_inner_doc_reads(
                exec_env,
                loop_node_id,
                node_id,
                &leaf.expr_doc,
                bindings,
                collector,
                stats,
            );
            crate::plugins::clear_step_calls();
            let evaluated = leaf.doc.value(bindings);
            let calls = crate::plugins::take_step_calls();
            let eval_us = charge_elapsed(collector, phase_t).saturating_add(leaf_compile_us);
            let p_us = plugin_call_us(&calls);
            stats.total_extra_us = stats.total_extra_us.saturating_add(p_us);
            match evaluated {
                Err(err) => {
                    collector.exclude_overhead(|_| {
                        let entry =
                            stats.ensure_node(node_id, TraceStepKind::Condition, &leaf.label, true);
                        entry.executions = entry.executions.saturating_add(1);
                        entry.duration_us = entry
                            .duration_us
                            .saturating_add(eval_us)
                            .saturating_add(p_us);
                        entry.plugin_us = entry.plugin_us.saturating_add(p_us);
                        entry.error = Some(err.message.clone());
                    });
                    Err(err)
                }
                Ok(val) => {
                    if val.as_float().is_ok_and(|n| !n.is_finite()) {
                        let msg = "is not a finite number".to_owned();
                        collector.exclude_overhead(|_| {
                            let entry = stats.ensure_node(
                                node_id,
                                TraceStepKind::Condition,
                                &leaf.label,
                                true,
                            );
                            entry.executions = entry.executions.saturating_add(1);
                            entry.duration_us = entry
                                .duration_us
                                .saturating_add(eval_us)
                                .saturating_add(p_us);
                            entry.plugin_us = entry.plugin_us.saturating_add(p_us);
                            entry.error = Some(msg.clone());
                        });
                        return Err(RunError {
                            message: msg,
                            positions: None,
                        });
                    }
                    let raw_held = crate::dsl::truthy(&val);
                    let extra_us = charge_elapsed(collector, phase_t);
                    collector.exclude_overhead(|_| {
                        let entry =
                            stats.ensure_node(node_id, TraceStepKind::Condition, &leaf.label, true);
                        entry.executions = entry.executions.saturating_add(1);
                        entry.duration_us = entry
                            .duration_us
                            .saturating_add(eval_us)
                            .saturating_add(extra_us)
                            .saturating_add(p_us);
                        entry.plugin_us = entry.plugin_us.saturating_add(p_us);
                        if raw_held {
                            entry.true_count = entry.true_count.saturating_add(1);
                        } else {
                            entry.false_count = entry.false_count.saturating_add(1);
                        }
                        entry.push_output(Value::Bool(raw_held));
                    });
                    Ok(if *negated { !raw_held } else { raw_held })
                }
            }
        }
        CompiledCondition::And {
            node_id,
            label,
            items,
            negated,
        }
        | CompiledCondition::Or {
            node_id,
            label,
            items,
            negated,
        } => {
            let is_and = is_and_variant;
            let mut result = is_and;
            for child in items {
                let held = eval_compiled_condition(
                    child,
                    loop_node_id,
                    exec_env,
                    lazy_inputs,
                    parent_lazy.as_deref_mut(),
                    bindings,
                    computed,
                    collector,
                    phase_t,
                    stats,
                )?;
                if is_and && !held {
                    result = false;
                    break;
                }
                if !is_and && held {
                    result = true;
                    break;
                }
            }
            let gate_us = charge_elapsed(collector, phase_t);
            collector.exclude_overhead(|_| {
                let entry = stats.ensure_node(node_id, TraceStepKind::LogicGate, label, true);
                entry.executions = entry.executions.saturating_add(1);
                entry.duration_us = entry.duration_us.saturating_add(gate_us);
                if result {
                    entry.true_count = entry.true_count.saturating_add(1);
                } else {
                    entry.false_count = entry.false_count.saturating_add(1);
                }
                entry.push_output(Value::Bool(result));
            });
            Ok(if *negated { !result } else { result })
        }
        CompiledCondition::Not {
            node_id,
            label,
            item,
            double_negated,
            negated,
        } => {
            let child_held = eval_compiled_condition(
                item,
                loop_node_id,
                exec_env,
                lazy_inputs,
                parent_lazy,
                bindings,
                computed,
                collector,
                phase_t,
                stats,
            )?;
            let gate_val = if *double_negated {
                child_held
            } else {
                !child_held
            };
            let gate_us = charge_elapsed(collector, phase_t);
            collector.exclude_overhead(|_| {
                let entry = stats.ensure_node(node_id, TraceStepKind::LogicGate, label, true);
                entry.executions = entry.executions.saturating_add(1);
                entry.duration_us = entry.duration_us.saturating_add(gate_us);
                if gate_val {
                    entry.true_count = entry.true_count.saturating_add(1);
                } else {
                    entry.false_count = entry.false_count.saturating_add(1);
                }
                entry.push_output(Value::Bool(gate_val));
            });
            Ok(if *negated { !gate_val } else { gate_val })
        }
    }
}

#[expect(
    clippy::too_many_arguments,
    clippy::too_many_lines,
    reason = "executes pre-compiled Let/Branch/nested-Loop inner steps with exact per-block timing"
)]
fn exec_compiled_steps(
    steps: &mut [CompiledStep],
    loop_node_id: &str,
    exec_env: &ExecEnv<'_>,
    lazy_inputs: &mut LazyInputs<'_>,
    mut parent_lazy: Option<&mut (dyn LazyInputResolver + '_)>,
    bindings: &mut Bindings,
    computed: &mut BTreeSet<String>,
    collector: &mut TraceCollector<'_>,
    phase_t: &mut u64,
    stats: &mut LoopStats,
) -> Result<(), RunError> {
    for step in steps {
        match step {
            CompiledStep::Let {
                node_id,
                kind,
                label,
                binding,
                expr_doc,
                doc,
                compile_us,
                compile_counted,
            } => {
                if computed.contains(binding) {
                    continue;
                }
                lazy_inputs.ensure_for_rhai(
                    &doc.generated.rhai,
                    loop_node_id,
                    parent_lazy.as_deref_mut(),
                    bindings,
                    collector,
                    phase_t,
                    stats,
                )?;
                record_inner_doc_reads(
                    exec_env,
                    loop_node_id,
                    node_id,
                    expr_doc,
                    bindings,
                    collector,
                    stats,
                );
                crate::plugins::clear_step_calls();
                let evaluated = doc.value(bindings);
                let calls = crate::plugins::take_step_calls();
                let p_us = plugin_call_us(&calls);
                stats.total_extra_us = stats.total_extra_us.saturating_add(p_us);
                match evaluated {
                    Err(err) => {
                        let eval_us = charge_elapsed(collector, phase_t);
                        collector.exclude_overhead(|_| {
                            let entry = stats.ensure_node(node_id, *kind, label, false);
                            if !*compile_counted {
                                entry.duration_us = entry.duration_us.saturating_add(*compile_us);
                                *compile_counted = true;
                            }
                            entry.executions = entry.executions.saturating_add(1);
                            entry.duration_us = entry
                                .duration_us
                                .saturating_add(eval_us)
                                .saturating_add(p_us);
                            entry.plugin_us = entry.plugin_us.saturating_add(p_us);
                            entry.error = Some(err.message.clone());
                        });
                        return Err(err);
                    }
                    Ok(val) => {
                        let preview = collector.exclude_overhead(|_| {
                            calls
                                .first()
                                .and_then(|c| c.output.clone())
                                .unwrap_or_else(|| dynamic_preview(&val))
                        });
                        bindings.bind(binding, val);
                        computed.insert(binding.clone());
                        let eval_us = charge_elapsed(collector, phase_t);
                        collector.exclude_overhead(|_| {
                            let first_input = if *kind == TraceStepKind::PluginQuery {
                                calls
                                    .first()
                                    .filter(|c| !c.params.is_empty())
                                    .map(|c| Value::Object(c.params.clone().into_iter().collect()))
                            } else {
                                None
                            };
                            let entry = stats.ensure_node(node_id, *kind, label, false);
                            if !*compile_counted {
                                entry.duration_us = entry.duration_us.saturating_add(*compile_us);
                                *compile_counted = true;
                            }
                            if entry.executions == 0 && first_input.is_some() {
                                entry.input = first_input;
                            }
                            entry.executions = entry.executions.saturating_add(1);
                            entry.duration_us = entry
                                .duration_us
                                .saturating_add(eval_us)
                                .saturating_add(p_us);
                            entry.plugin_us = entry.plugin_us.saturating_add(p_us);
                            entry.push_output(preview);
                        });
                    }
                }
            }
            CompiledStep::Branch(branch) => {
                let CompiledBranchStep {
                    node_id,
                    label,
                    binding,
                    condition,
                    condition_doc,
                    then_steps,
                    then_doc,
                    else_steps,
                    else_doc,
                    compile_us,
                    compile_counted,
                } = branch.as_mut();
                if computed.contains(binding) {
                    continue;
                }
                let mut cond_eval_us = 0_u64;
                let mut cond_p_us = 0_u64;
                let held = if let Some(cond_plan) = condition.as_mut() {
                    eval_compiled_condition(
                        cond_plan,
                        loop_node_id,
                        exec_env,
                        lazy_inputs,
                        parent_lazy.as_deref_mut(),
                        bindings,
                        computed,
                        collector,
                        phase_t,
                        stats,
                    )?
                } else if let Some((expr_doc, doc)) = condition_doc {
                    lazy_inputs.ensure_for_rhai(
                        &doc.generated.rhai,
                        loop_node_id,
                        parent_lazy.as_deref_mut(),
                        bindings,
                        collector,
                        phase_t,
                        stats,
                    )?;
                    record_inner_doc_reads(
                        exec_env,
                        loop_node_id,
                        node_id,
                        expr_doc,
                        bindings,
                        collector,
                        stats,
                    );
                    crate::plugins::clear_step_calls();
                    let evaluated = doc.value(bindings);
                    let calls = crate::plugins::take_step_calls();
                    let p_us = plugin_call_us(&calls);
                    stats.total_extra_us = stats.total_extra_us.saturating_add(p_us);
                    match evaluated {
                        Ok(val) => {
                            if val.as_float().is_ok_and(|n| !n.is_finite()) {
                                let msg = "is not a finite number".to_owned();
                                let eval_us = charge_elapsed(collector, phase_t);
                                collector.exclude_overhead(|_| {
                                    let entry = stats.ensure_node(
                                        node_id,
                                        TraceStepKind::Transform,
                                        label,
                                        false,
                                    );
                                    if !*compile_counted {
                                        entry.duration_us =
                                            entry.duration_us.saturating_add(*compile_us);
                                        *compile_counted = true;
                                    }
                                    entry.executions = entry.executions.saturating_add(1);
                                    entry.duration_us = entry
                                        .duration_us
                                        .saturating_add(eval_us)
                                        .saturating_add(p_us);
                                    entry.plugin_us = entry.plugin_us.saturating_add(p_us);
                                    entry.error = Some(msg.clone());
                                });
                                return Err(RunError {
                                    message: msg,
                                    positions: None,
                                });
                            }
                            let truth = crate::dsl::truthy(&val);
                            cond_eval_us = charge_elapsed(collector, phase_t);
                            cond_p_us = p_us;
                            truth
                        }
                        Err(err) => {
                            let eval_us = charge_elapsed(collector, phase_t);
                            collector.exclude_overhead(|_| {
                                let entry = stats.ensure_node(
                                    node_id,
                                    TraceStepKind::Transform,
                                    label,
                                    false,
                                );
                                if !*compile_counted {
                                    entry.duration_us =
                                        entry.duration_us.saturating_add(*compile_us);
                                    *compile_counted = true;
                                }
                                entry.executions = entry.executions.saturating_add(1);
                                entry.duration_us = entry
                                    .duration_us
                                    .saturating_add(eval_us)
                                    .saturating_add(p_us);
                                entry.plugin_us = entry.plugin_us.saturating_add(p_us);
                                entry.error = Some(err.message.clone());
                            });
                            return Err(err);
                        }
                    }
                } else {
                    false
                };
                let (branch_steps, (branch_expr_doc, branch_doc)) = if held {
                    (then_steps.as_mut_slice(), (&then_doc.0, &then_doc.1))
                } else {
                    (else_steps.as_mut_slice(), (&else_doc.0, &else_doc.1))
                };
                if let Err(err) = exec_compiled_steps(
                    branch_steps,
                    loop_node_id,
                    exec_env,
                    lazy_inputs,
                    parent_lazy.as_deref_mut(),
                    bindings,
                    computed,
                    collector,
                    phase_t,
                    stats,
                ) {
                    if cond_eval_us > 0 || cond_p_us > 0 {
                        collector.exclude_overhead(|_| {
                            let entry =
                                stats.ensure_node(node_id, TraceStepKind::Transform, label, false);
                            if !*compile_counted {
                                entry.duration_us = entry.duration_us.saturating_add(*compile_us);
                                *compile_counted = true;
                            }
                            entry.executions = entry.executions.saturating_add(1);
                            entry.duration_us = entry
                                .duration_us
                                .saturating_add(cond_eval_us)
                                .saturating_add(cond_p_us);
                            entry.plugin_us = entry.plugin_us.saturating_add(cond_p_us);
                            entry.error = Some(err.message.clone());
                        });
                    }
                    return Err(err);
                }
                if let Err(err) = lazy_inputs.ensure_for_rhai(
                    &branch_doc.generated.rhai,
                    loop_node_id,
                    parent_lazy.as_deref_mut(),
                    bindings,
                    collector,
                    phase_t,
                    stats,
                ) {
                    if cond_eval_us > 0 || cond_p_us > 0 {
                        stats.credit_tail(cond_eval_us.saturating_add(cond_p_us));
                    }
                    return Err(err);
                }
                record_inner_doc_reads(
                    exec_env,
                    loop_node_id,
                    node_id,
                    branch_expr_doc,
                    bindings,
                    collector,
                    stats,
                );
                crate::plugins::clear_step_calls();
                let evaluated = branch_doc.value(bindings);
                let calls = crate::plugins::take_step_calls();
                let p_us = plugin_call_us(&calls);
                stats.total_extra_us = stats.total_extra_us.saturating_add(p_us);
                match evaluated {
                    Err(err) => {
                        let eval_us = charge_elapsed(collector, phase_t);
                        collector.exclude_overhead(|_| {
                            let entry =
                                stats.ensure_node(node_id, TraceStepKind::Transform, label, false);
                            if !*compile_counted {
                                entry.duration_us = entry.duration_us.saturating_add(*compile_us);
                                *compile_counted = true;
                            }
                            entry.executions = entry.executions.saturating_add(1);
                            entry.duration_us = entry
                                .duration_us
                                .saturating_add(cond_eval_us)
                                .saturating_add(cond_p_us)
                                .saturating_add(eval_us)
                                .saturating_add(p_us);
                            entry.plugin_us = entry
                                .plugin_us
                                .saturating_add(cond_p_us)
                                .saturating_add(p_us);
                            entry.error = Some(err.message.clone());
                        });
                        return Err(err);
                    }
                    Ok(val) => {
                        let preview = collector.exclude_overhead(|_| dynamic_preview(&val));
                        bindings.bind(binding, val);
                        computed.insert(binding.clone());
                        let eval_us = charge_elapsed(collector, phase_t);
                        collector.exclude_overhead(|_| {
                            let entry =
                                stats.ensure_node(node_id, TraceStepKind::Transform, label, false);
                            if !*compile_counted {
                                entry.duration_us = entry.duration_us.saturating_add(*compile_us);
                                *compile_counted = true;
                            }
                            entry.executions = entry.executions.saturating_add(1);
                            entry.duration_us = entry
                                .duration_us
                                .saturating_add(cond_eval_us)
                                .saturating_add(cond_p_us)
                                .saturating_add(eval_us)
                                .saturating_add(p_us);
                            entry.plugin_us = entry
                                .plugin_us
                                .saturating_add(cond_p_us)
                                .saturating_add(p_us);
                            entry.push_output(preview);
                        });
                    }
                }
            }
            CompiledStep::Loop {
                node_id,
                label,
                binding,
                compiled,
            } => {
                if computed.contains(binding) {
                    continue;
                }
                lazy_inputs.ensure_for_rhai(
                    &compiled.list_doc.generated.rhai,
                    loop_node_id,
                    parent_lazy.as_deref_mut(),
                    bindings,
                    collector,
                    phase_t,
                    stats,
                )?;
                record_inner_doc_reads(
                    exec_env,
                    loop_node_id,
                    node_id,
                    &compiled.list_expr_doc,
                    bindings,
                    collector,
                    stats,
                );
                let mut nested_stats = collector.exclude_overhead(|_| {
                    let entry = stats.ensure_node(node_id, compiled.mode.step_kind(), label, false);
                    entry
                        .nested
                        .take()
                        .unwrap_or_else(|| Box::new(LoopStats::from_compiled(compiled)))
                });
                let prev_nested_extra = nested_stats.total_extra_us;
                let mut scope_resolver = ParentLazyResolver {
                    exec_env,
                    loop_node_id,
                    parent: parent_lazy.as_deref_mut(),
                    inputs: lazy_inputs,
                    stats,
                };
                let res = run_compiled_loop(
                    compiled,
                    exec_env,
                    Some(&mut scope_resolver),
                    bindings,
                    collector,
                    phase_t,
                    &mut nested_stats,
                );
                let delta_extra = nested_stats
                    .total_extra_us
                    .saturating_sub(prev_nested_extra);
                stats.total_extra_us = stats.total_extra_us.saturating_add(delta_extra);
                match res {
                    Ok(arr_val) => {
                        let preview = collector.exclude_overhead(|_| dynamic_preview(&arr_val));
                        bindings.bind(binding, arr_val);
                        computed.insert(binding.clone());
                        let tail_us = charge_elapsed(collector, phase_t);
                        collector.exclude_overhead(|_| {
                            nested_stats.credit_tail(tail_us);
                            reconcile_branch_arms_compile_us(
                                &mut compiled.steps,
                                &mut nested_stats,
                            );
                            let entry =
                                stats.ensure_node(node_id, compiled.mode.step_kind(), label, false);
                            entry.executions = entry.executions.saturating_add(1);
                            entry.duration_us = nested_stats.total_measured_us();
                            entry.plugin_us = entry.plugin_us.saturating_add(delta_extra);
                            entry.push_output(preview);
                            entry.nested = Some(nested_stats);
                        });
                    }
                    Err(err) => {
                        let tail_us = charge_elapsed(collector, phase_t);
                        collector.exclude_overhead(|_| {
                            nested_stats.credit_tail(tail_us);
                            reconcile_unexecuted_compile_us(compiled, &mut nested_stats, true);
                            let entry =
                                stats.ensure_node(node_id, compiled.mode.step_kind(), label, false);
                            entry.executions = entry.executions.saturating_add(1);
                            entry.duration_us = nested_stats.total_measured_us();
                            entry.plugin_us = entry.plugin_us.saturating_add(delta_extra);
                            entry.error = Some(err.message.clone());
                            entry.nested = Some(nested_stats);
                        });
                        return Err(err);
                    }
                }
            }
        }
    }
    Ok(())
}

#[expect(
    clippy::too_many_lines,
    reason = "runs a verified Map/Filter loop over all items with contiguous telescoping timing"
)]
fn run_compiled_loop(
    compiled: &mut CompiledLoop,
    exec_env: &ExecEnv<'_>,
    mut parent_lazy: Option<&mut (dyn LazyInputResolver + '_)>,
    bindings: &mut Bindings,
    collector: &mut TraceCollector<'_>,
    phase_t: &mut u64,
    stats: &mut LoopStats,
) -> Result<Dynamic, RunError> {
    if !stats.compile_charged {
        stats.start_duration_us = stats
            .start_duration_us
            .saturating_add(compiled.list_compile_us);
        compiled.list_compile_us = 0;
        stats.compile_charged = true;
    }
    crate::plugins::clear_step_calls();
    let list_eval = compiled.list_doc.value(bindings);
    let list_calls = crate::plugins::take_step_calls();
    let list_p_us = plugin_call_us(&list_calls);
    stats.total_extra_us = stats.total_extra_us.saturating_add(list_p_us);
    let list_dyn = match list_eval {
        Ok(val) => val,
        Err(err) => {
            let eval_us = charge_elapsed(collector, phase_t);
            stats.start_duration_us = stats
                .start_duration_us
                .saturating_add(eval_us)
                .saturating_add(list_p_us);
            stats.start_error = Some(err.message.clone());
            return Err(err);
        }
    };

    let items: rhai::Array = if list_dyn.is_unit() {
        Vec::new()
    } else if let Some(arr) = list_dyn.clone().try_cast::<rhai::Array>() {
        arr
    } else {
        let msg = format!(
            "Function not found: {} ({})",
            compiled.mode.method_name(),
            list_dyn.type_name()
        );
        let eval_us = charge_elapsed(collector, phase_t);
        stats.start_duration_us = stats
            .start_duration_us
            .saturating_add(eval_us)
            .saturating_add(list_p_us);
        stats.start_error = Some(msg.clone());
        return Err(RunError {
            message: msg,
            positions: None,
        });
    };
    let list_eval_us = charge_elapsed(collector, phase_t);
    stats.start_duration_us = stats
        .start_duration_us
        .saturating_add(list_eval_us)
        .saturating_add(list_p_us);

    if items.is_empty() {
        return Ok(Dynamic::from_array(Vec::new()));
    }

    let outer_mark = bindings.mark();
    let run_res = (|| -> Result<Dynamic, RunError> {
        let mut lazy_inputs = LazyInputs::new(&mut compiled.inputs);
        let mut results: rhai::Array = Vec::with_capacity(items.len());
        for item_val in items {
            lazy_inputs.reset_item();
            let item_mark = bindings.mark();
            bindings.bind(&compiled.item, item_val.clone());
            let bind_us = charge_elapsed(collector, phase_t);
            collector.exclude_overhead(|_| {
                stats.start_count = stats.start_count.saturating_add(1);
                if stats.start_items.len() < MAX_TRACE_ARRAY_ITEMS {
                    stats.start_items.push(dynamic_preview(&item_val));
                }
                stats.start_duration_us = stats.start_duration_us.saturating_add(bind_us);
            });

            let mut computed = BTreeSet::new();
            let item_res = (|| -> Result<(), RunError> {
                exec_compiled_steps(
                    &mut compiled.steps,
                    &compiled.node_id,
                    exec_env,
                    &mut lazy_inputs,
                    parent_lazy.as_deref_mut(),
                    bindings,
                    &mut computed,
                    collector,
                    phase_t,
                    stats,
                )?;
                match compiled.mode {
                    LoopTraceMode::MapList => {
                        let Some((result_expr_doc, result_doc)) = compiled.result_doc.as_ref()
                        else {
                            return Err(RunError {
                                message: "missing map result expression".to_owned(),
                                positions: None,
                            });
                        };
                        lazy_inputs.ensure_for_rhai(
                            &result_doc.generated.rhai,
                            &compiled.node_id,
                            parent_lazy.as_deref_mut(),
                            bindings,
                            collector,
                            phase_t,
                            stats,
                        )?;
                        record_inner_doc_reads(
                            exec_env,
                            &compiled.node_id,
                            &compiled.end_node_id,
                            result_expr_doc,
                            bindings,
                            collector,
                            stats,
                        );
                        crate::plugins::clear_step_calls();
                        let evaluated = result_doc.value(bindings);
                        let calls = crate::plugins::take_step_calls();
                        let p_us = plugin_call_us(&calls);
                        stats.total_extra_us = stats.total_extra_us.saturating_add(p_us);
                        if !stats.end_compile_charged {
                            stats.end_duration_us = stats
                                .end_duration_us
                                .saturating_add(compiled.result_compile_us);
                            compiled.result_compile_us = 0;
                            stats.end_compile_charged = true;
                        }
                        match evaluated {
                            Ok(mapped) => {
                                let preview =
                                    collector.exclude_overhead(|_| dynamic_preview(&mapped));
                                results.push(mapped);
                                let eval_us = charge_elapsed(collector, phase_t);
                                collector.exclude_overhead(|_| {
                                    stats.end_duration_us = stats
                                        .end_duration_us
                                        .saturating_add(eval_us)
                                        .saturating_add(p_us);
                                    stats.end_completed = stats.end_completed.saturating_add(1);
                                    if stats.end_outputs.len() < MAX_TRACE_ARRAY_ITEMS {
                                        stats.end_outputs.push(preview);
                                    }
                                });
                                Ok(())
                            }
                            Err(err) => {
                                let eval_us = charge_elapsed(collector, phase_t);
                                collector.exclude_overhead(|_| {
                                    stats.end_duration_us = stats
                                        .end_duration_us
                                        .saturating_add(eval_us)
                                        .saturating_add(p_us);
                                    stats.end_error = Some(err.message.clone());
                                });
                                Err(err)
                            }
                        }
                    }
                    LoopTraceMode::FilterList => {
                        let kept = if let Some(always_keep) = compiled.always {
                            if compiled.negate {
                                !always_keep
                            } else {
                                always_keep
                            }
                        } else if let Some(pred) = compiled.predicate.as_mut() {
                            let held = eval_compiled_condition(
                                pred,
                                &compiled.node_id,
                                exec_env,
                                &mut lazy_inputs,
                                parent_lazy.as_deref_mut(),
                                bindings,
                                &mut computed,
                                collector,
                                phase_t,
                                stats,
                            )?;
                            if compiled.negate { !held } else { held }
                        } else {
                            false
                        };
                        let preview = if kept {
                            collector.exclude_overhead(|_| {
                                (stats.end_outputs.len() < MAX_TRACE_ARRAY_ITEMS)
                                    .then(|| dynamic_preview(&item_val))
                            })
                        } else {
                            None
                        };
                        if kept {
                            results.push(item_val);
                        }
                        let end_us = charge_elapsed(collector, phase_t);
                        collector.exclude_overhead(|_| {
                            stats.end_duration_us = stats.end_duration_us.saturating_add(end_us);
                            stats.end_completed = stats.end_completed.saturating_add(1);
                            if kept {
                                stats.end_kept = stats.end_kept.saturating_add(1);
                                if let Some(p) = preview {
                                    stats.end_outputs.push(p);
                                }
                            } else {
                                stats.end_discarded = stats.end_discarded.saturating_add(1);
                            }
                        });
                        Ok(())
                    }
                }
            })();
            bindings.rewind(item_mark);
            let rewind_us = charge_elapsed(collector, phase_t);
            stats.credit_tail(rewind_us);
            item_res?;
        }
        Ok(Dynamic::from_array(results))
    })();
    bindings.rewind(outer_mark);
    let rewind_us = charge_elapsed(collector, phase_t);
    stats.credit_tail(rewind_us);
    run_res
}

struct PendingEmission<'a> {
    measured_us: u64,
    record: StepRecord,
    nested: Option<&'a LoopStats>,
}

fn emit_loop_substeps(
    stats: &LoopStats,
    span_start: u64,
    span_end: u64,
    collector: &mut TraceCollector<'_>,
) {
    let mut pending: Vec<PendingEmission<'_>> = Vec::new();

    if stats.is_empty_run() {
        pending.push(PendingEmission {
            measured_us: 0,
            record: StepRecord {
                node_id: Some(stats.start_node_id.clone()),
                kind: TraceStepKind::Read,
                label: stats.start_label.clone(),
                status: TraceStepStatus::Skipped,
                branch: None,
                input: None,
                output: Some(Value::Array(Vec::new())),
                error: None,
                extra_plugin_us: 0,
            },
            nested: None,
        });
        pending.push(PendingEmission {
            measured_us: 0,
            record: StepRecord {
                node_id: Some(stats.end_node_id.clone()),
                kind: TraceStepKind::Transform,
                label: stats.end_label.clone(),
                status: TraceStepStatus::Skipped,
                branch: None,
                input: None,
                output: Some(Value::Array(Vec::new())),
                error: None,
                extra_plugin_us: 0,
            },
            nested: None,
        });
    } else {
        if stats.start_count > 0 || stats.start_error.is_some() {
            let (start_status, start_output) = if stats.start_error.is_some() {
                (TraceStepStatus::Error, None)
            } else {
                (
                    TraceStepStatus::Ok,
                    Some(Value::Array(stats.start_items.clone())),
                )
            };
            pending.push(PendingEmission {
                measured_us: stats.start_duration_us,
                record: StepRecord {
                    node_id: Some(stats.start_node_id.clone()),
                    kind: TraceStepKind::Read,
                    label: stats.start_label.clone(),
                    status: start_status,
                    branch: None,
                    input: None,
                    output: start_output,
                    error: stats.start_error.clone(),
                    extra_plugin_us: 0,
                },
                nested: None,
            });
        }
        for node_id in &stats.order {
            if let Some(node) = stats.nodes.get(node_id)
                && (node.executions > 0 || node.error.is_some())
            {
                pending.push(PendingEmission {
                    measured_us: node.duration_us,
                    record: node.to_record(),
                    nested: node.nested.as_deref(),
                });
            }
        }
        if stats.end_completed > 0 || stats.end_error.is_some() {
            let (end_input, end_output, end_status) = if stats.end_error.is_some() {
                (None, None, TraceStepStatus::Error)
            } else {
                let inp = match stats.mode {
                    LoopTraceMode::MapList => None,
                    LoopTraceMode::FilterList => Some(json!({
                        "kept": stats.end_kept,
                        "discarded": stats.end_discarded,
                    })),
                };
                (
                    inp,
                    Some(Value::Array(stats.end_outputs.clone())),
                    TraceStepStatus::Ok,
                )
            };
            pending.push(PendingEmission {
                measured_us: stats.end_duration_us,
                record: StepRecord {
                    node_id: Some(stats.end_node_id.clone()),
                    kind: TraceStepKind::Transform,
                    label: stats.end_label.clone(),
                    status: end_status,
                    branch: None,
                    input: end_input,
                    output: end_output,
                    error: stats.end_error.clone(),
                    extra_plugin_us: 0,
                },
                nested: None,
            });
        }
    }

    let span = span_end.saturating_sub(span_start);
    let total_measured: u64 = pending
        .iter()
        .map(|p| p.measured_us)
        .fold(0_u64, u64::saturating_add);
    let last_nonzero_idx = pending.iter().rposition(|p| p.measured_us > 0);
    let mut cursor = span_start;

    for (idx, item) in pending.into_iter().enumerate() {
        let remaining = span_end.saturating_sub(cursor);
        let dur = if remaining == 0 || item.measured_us == 0 {
            0
        } else if total_measured <= span {
            item.measured_us.min(remaining)
        } else if last_nonzero_idx == Some(idx) {
            remaining
        } else {
            let scaled = u64::try_from(
                u128::from(item.measured_us).saturating_mul(u128::from(span))
                    / u128::from(total_measured),
            )
            .unwrap_or(0);
            scaled.min(remaining)
        };
        let child_start = cursor;
        let child_end = child_start.saturating_add(dur).min(span_end);
        collector.record_substep(
            child_start,
            child_end.saturating_sub(child_start),
            item.record,
        );
        if let Some(nested) = item.nested {
            emit_loop_substeps(nested, child_start, child_end, collector);
        }
        cursor = child_end;
    }
}
#[expect(
    clippy::too_many_arguments,
    reason = "bridges verified loop trace execution with rule bindings, flow reads, and collector"
)]
pub(crate) fn exec_root_loop_plan(
    node_id: &str,
    bind_name: &str,
    label: &str,
    value_doc: &Expression,
    generated_rhai: &str,
    plan: &LoopTracePlan,
    (env, scope): (&mut Env, &ScopeRule),
    catalog: &PluginCatalog,
    flow_reads: &FlowReadIndex,
    read_durations: &BTreeMap<String, u64>,
    bindings: &mut Bindings,
    collector: &mut TraceCollector<'_>,
    start: StepStart,
) -> Result<(), RunError> {
    let mut phase_t = start.started_offset_us;
    let parent_idx = collector.exclude_overhead(|collector| {
        let step_input = extract_doc_inputs(value_doc, generated_rhai, env, bindings, collector);
        collector.open_container_step(
            start.started_offset_us,
            StepRecord {
                node_id: Some(node_id.to_owned()),
                kind: plan.mode.step_kind(),
                label: label.to_owned(),
                status: TraceStepStatus::Ok,
                branch: None,
                input: step_input,
                output: None,
                error: None,
                extra_plugin_us: 0,
            },
        )
    });

    let mut compiled = match compile_loop_plan(
        node_id,
        plan,
        (None, env, scope),
        catalog,
        bindings,
        collector,
        &mut phase_t,
    ) {
        Ok(c) => c,
        Err(err) => {
            if let Some(idx) = parent_idx {
                collector.finish_container_step(
                    idx,
                    start.started_offset_us,
                    0,
                    TraceStepStatus::Error,
                    None,
                    Some(err.message.clone()),
                );
            }
            return Err(err);
        }
    };
    let ran_ty = loop_result_type(
        plan.mode,
        &compiled.list_doc.ran.ty,
        compiled.result_doc.as_ref().map(|(_, d)| &d.ran.ty),
    );

    let exec_env = ExecEnv {
        catalog,
        flow_reads,
        read_durations,
    };
    let mut stats = collector.exclude_overhead(|_| LoopStats::from_compiled(&compiled));
    let res = run_compiled_loop(
        &mut compiled,
        &exec_env,
        None,
        bindings,
        collector,
        &mut phase_t,
        &mut stats,
    );

    let res_for_finish = match res {
        Ok(val) => {
            let output_preview = collector.exclude_overhead(|collector| {
                let preview = dynamic_preview(&val);
                if bind_name.starts_with('_') {
                    collector.register_label(bind_name.to_owned(), label.to_owned());
                }
                preview
            });
            bindings.bind(bind_name, val);
            env.insert(bind_name.to_owned(), ran_ty);
            Ok(output_preview)
        }
        Err(err) => Err(err),
    };

    collector.exclude_overhead(|collector| {
        let tail_us = charge_elapsed(collector, &mut phase_t);
        stats.credit_tail(tail_us);
        reconcile_unexecuted_compile_us(&mut compiled, &mut stats, false);
        collector.add_plugin_latency(stats.total_extra_us);
        let parent_end = collector.now_offset_us().max(start.started_offset_us);
        let parent_span = parent_end.saturating_sub(start.started_offset_us);
        emit_loop_substeps(&stats, start.started_offset_us, parent_end, collector);
        drop(stats);
        drop(compiled);

        match &res_for_finish {
            Ok(output_preview) => {
                if let Some(idx) = parent_idx {
                    collector.finish_container_step(
                        idx,
                        start.started_offset_us,
                        parent_span,
                        TraceStepStatus::Ok,
                        Some(output_preview.clone()),
                        None,
                    );
                }
            }
            Err(err) => {
                if let Some(idx) = parent_idx {
                    collector.finish_container_step(
                        idx,
                        start.started_offset_us,
                        parent_span,
                        TraceStepStatus::Error,
                        None,
                        Some(err.message.clone()),
                    );
                }
            }
        }
    });

    res_for_finish.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branch_condition_rejects_non_finite_floats() {
        for expr in ["0.0 / 0.0", "1.0 / 0.0", "-1.0 / 0.0"] {
            let plan = LoopTracePlan {
                mode: LoopTraceMode::MapList,
                item: "item".to_owned(),
                list: r#"<expression v="1">[1.0]</expression>"#.to_owned(),
                start: LoopAnchorPlan {
                    node_id: "start".to_owned(),
                    label: None,
                },
                end: LoopAnchorPlan {
                    node_id: "end".to_owned(),
                    label: None,
                },
                inputs: Vec::new(),
                steps: vec![LoopStepPlan::Branch {
                    node_id: "branch_1".to_owned(),
                    label: Some("Branch".to_owned()),
                    binding: "b".to_owned(),
                    condition: None,
                    condition_expr: Some(format!(r#"<expression v="1">{expr}</expression>"#)),
                    then_steps: Vec::new(),
                    then_expr: r#"<expression v="1">1</expression>"#.to_owned(),
                    else_steps: Vec::new(),
                    else_expr: r#"<expression v="1">0</expression>"#.to_owned(),
                }],
                result: Some(r#"<expression v="1">b</expression>"#.to_owned()),
                predicate: None,
                negate: false,
                always: None,
            };
            let value_doc = Expression::Code(Vec::new());
            let mut env = Env::new();
            let scope = ScopeRule::default();
            let catalog = PluginCatalog::default();
            let flow_reads = FlowReadIndex::default();
            let read_durations = BTreeMap::new();
            let mut bindings = Bindings::values(
                std::iter::empty(),
                0,
                &Value::Null,
                (Value::Null, Type::Any),
            )
            .unwrap();
            let mut collector = TraceCollector::new(None, BTreeMap::new());
            let start = collector.begin_step();

            let err = exec_root_loop_plan(
                "loop_1",
                "_loop",
                "Map",
                &value_doc,
                "",
                &plan,
                (&mut env, &scope),
                &catalog,
                &flow_reads,
                &read_durations,
                &mut bindings,
                &mut collector,
                start,
            )
            .unwrap_err();
            assert_eq!(err.message, "is not a finite number", "{expr}");

            let (steps, _, _) = collector.into_parts();
            assert!(
                steps.iter().any(|step| {
                    step.node_id.as_deref() == Some("branch_1")
                        && step.status == TraceStepStatus::Error
                        && step.error.as_deref() == Some("is not a finite number")
                }),
                "{expr}: {steps:?}"
            );
        }
    }
}
