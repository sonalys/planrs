/**
 * Visual Automation Flow Canvas v2 IR, Postman Flows-style named ports,
 * catalog-backed bidirectional type-constrained insertion, shared-vs-exclusive
 * multi-trigger branch gating, pure graph mutations, data-pill scope
 * resolution, and diagnostic mapping (DR-0076, FR-AUTO-229–FR-AUTO-236).
 *
 * Pure TypeScript with zero DOM/Svelte dependencies so both the Svelte 5 canvas
 * and headless Vitest round-trip suites share one source of truth.
 */
import type { PluginCatalog } from '@/lib/api/plugins'
import type {
  ExpressionValue,
  ExpressionValues,
} from '@/lib/components/automations/expressionValues'
import {
  type AutomationProblem,
  type DslType,
  handleType,
  type PageVariable,
  type ScheduleBlock,
  scheduleDescription,
  typeLabel,
} from './automations'
import {
  type FlowUi,
  MAX_EVENTS,
  MAX_RULES,
  MAX_UI_COORD,
  MIN_UI_COORD,
  type NodePosition,
  type RuleTarget,
  sanitizeFlowUi,
} from './rulesDraft'

export { MAX_EVENTS, MAX_RULES, type NodePosition, type RuleTarget }

// ---------------------------------------------------------------------------
// Value references, typed slots, and templates
// ---------------------------------------------------------------------------

/** Change wrapper allowed only when the branch has an exclusive single trigger watching that value (FR-AUTO-162). */
export type ChangeOf = 'old' | 'added' | 'removed' | 'edited'

/** What parts a value has for trigger events and change functions (`scope.rs:Parts`). */
export type ValueParts = 'single' | 'items' | 'entries' | 'keys'

/** A typed reference to upstream data, a page value, a loop item field, a call result, or the clock. */
export type ValueRef =
  | {
      kind: 'page_value'
      /** Attributes of `<value .../>` (`doc`, `property` | `block`, `field?`, `row?`, `column?`). */
      attrs: Readonly<Record<string, string>>
      /** Optional change wrapper (`old`, `added`, `removed`, `edited`), valid only on an exclusive single-trigger branch. */
      of?: ChangeOf
      /** Optional dictionary key path (`#Meta.owner.email`). */
      path?: readonly string[]
      /** Optional table column UUID for column projection (`#Table.#Col`, FR-AUTO-227). */
      column?: string
      /** Optional checklist field projection (`#Tasks.checked` / `#Tasks.label`). */
      field?: string
    }
  | {
      kind: 'item_field'
      /** Enclosing For-Each item name (`item`, `row`, etc.). */
      item: string
      /** Checklist entry field (`checked` | `label`). */
      field?: string
      /** Table row column UUID. */
      column?: string
      /** Whether to read the pre-change value `old(item.field)` (FR-AUTO-167). */
      old?: boolean
    }
  | {
      kind: 'call_result'
      /** `as` binding name of an earlier Plugin Call node in the same branch. */
      alias: string
      /** Optional record field on the command's return type. */
      field?: string
    }
  | {
      kind: 'transform_output'
      /** Upstream TransformNode ID in the same branch (compiled inline into `<expression v="1">`). */
      nodeId: string
    }
  | {
      kind: 'clock'
      which: 'today' | 'now'
    }

/** One piece of a visual text template (`<template>…</template>`, FR-AUTO-216). */
export type TemplateSegment =
  | { kind: 'text'; text: string }
  | { kind: 'ref'; ref: ValueRef }
  | { kind: 'expr'; xml: string }

/** Literal types supported directly by structured visual inputs. */
export type LiteralValueType =
  | 'string'
  | 'integer'
  | 'float'
  | 'boolean'
  | 'date'
  | 'user'

/** Any typed input slot on a condition, transform, action, or plugin call. */
export type SlotValue =
  | { kind: 'empty' }
  | {
      kind: 'literal'
      valueType: LiteralValueType
      value: string | number | boolean
    }
  | { kind: 'ref'; ref: ValueRef }
  | { kind: 'template'; segments: TemplateSegment[] }
  | { kind: 'clear' }
  | {
      kind: 'conditional'
      condition: ConditionGroup
      whenTrue: SlotValue
      whenFalse: SlotValue
    }
  | { kind: 'expr'; xml: string }

// ---------------------------------------------------------------------------
// Triggers, conditions, logic gates, and transforms
// ---------------------------------------------------------------------------

/** One structured event on a Trigger block (compiles to a shape-2 header, FR-AUTO-152–156, FR-AUTO-226). */
export type TriggerEvent =
  | {
      kind: 'value_change'
      attrs: Readonly<Record<string, string>>
      event: 'changed' | 'added' | 'removed'
      /** Checklist entry field (`checked` | `label`) for `#Tasks.checked.changed`. */
      field?: string
      /** Table column UUID for `#Table.#Col.changed` (Stage 3 FR-AUTO-226). */
      column?: string
      /** Dictionary property key path (`#Meta.owner.changed`). */
      keys?: string[]
    }
  | {
      kind: 'schedule'
      schedule: ScheduleBlock
    }
  | {
      kind: 'expr'
      xml: string
    }

/** Type-filtered comparison & predicate operators aligned with `catalog.rs`. */
export type ConditionOperator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'starts_with'
  | 'ends_with'
  | 'is_empty'
  | 'is_set'
  | 'is_true'
  | 'is_false'
  | 'list_contains'

export interface OperatorSpec {
  id: ConditionOperator
  label: string
  /** Rhai operator or method name (`==`, `contains`, `is_empty`, …). */
  symbol: string
  /** Whether a right-hand operand input is required. */
  takesRight: boolean
  /** Expected right-hand type relative to the left operand. */
  rightKind?: 'same' | 'item' | 'text'
}

export type ConditionRow =
  | {
      kind: 'compare'
      id: string
      left: SlotValue
      operator: ConditionOperator
      right: SlotValue
    }
  | {
      kind: 'expr'
      id: string
      xml: string
    }

/** Used internally by `filter_rows` predicates and `If / Else` conditional value slots. */
export interface ConditionGroup {
  combinator: 'and' | 'or'
  rows: ConditionRow[]
}

/** Explicit boolean combinator operator on a `LogicGateNode`. */
export type LogicGateOp = 'and' | 'or' | 'not'

/** Column & list aggregation/transform operations aligned with `catalog.rs` and FR-AUTO-227. */
export type AggregateOp =
  | 'sum'
  | 'avg'
  | 'min'
  | 'max'
  | 'median'
  | 'percentile'
  | 'count'
  | 'unique'
  | 'join'
  | 'first'
  | 'last'
  | 'sort'
  | 'reverse'
  | 'take'
  | 'all'
  | 'any'

export interface AggregateOpSpec {
  id: AggregateOp
  label: string
  about: string
  param?: {
    name: string
    kind: 'number' | 'string'
    defaultValue: number | string
    placeholder?: string
  }
  resultType: (itemType: DslType) => DslType
}

export type MathOp =
  | 'add'
  | 'sub'
  | 'mul'
  | 'div'
  | 'round'
  | 'floor'
  | 'ceil'
  | 'abs'
  | 'clamp'

export interface MathOpSpec {
  id: MathOp
  label: string
  symbol: string
  about: string
  arity: 'unary' | 'binary' | 'ternary'
  resultType: (inputType: DslType) => DslType
}

export type DateOp =
  | 'add_days'
  | 'sub_days'
  | 'add_hours'
  | 'since_now'
  | 'format'

export interface DateOpSpec {
  id: DateOp
  label: string
  about: string
  takesAmount: boolean
  resultType: DslType
}

/** Text transformation operations aligned with `catalog.rs` (`trim`, `lower`, `upper`, `length`). */
export type StringOp = 'trim' | 'lower' | 'upper' | 'length'

export interface StringOpSpec {
  id: StringOp
  label: string
  about: string
  resultType: DslType
}

export type TransformConfig =
  | {
      kind: 'filter_rows'
      source: ValueRef | null
      itemName: string
      predicate: ConditionGroup
    }
  | {
      kind: 'column_aggregate'
      source: ValueRef | null
      /** Table column UUID for `#Table.#Col.<op>()`. */
      column?: string
      /** Checklist field (`checked` | `label`) for `#Tasks.<field>.<op>()`. */
      field?: string
      op: AggregateOp
      /** Optional op argument (percentile 0–100, join separator, take N). */
      param?: string | number
    }
  | {
      kind: 'math'
      op: MathOp
      left: SlotValue
      right?: SlotValue
      /** Lower bound for `clamp(left, min, max)`. */
      min?: SlotValue
      /** Upper bound for `clamp(left, min, max)`. */
      max?: SlotValue
    }
  | {
      kind: 'date_calc'
      op: DateOp
      base: SlotValue
      amount?: SlotValue
      format?: string
    }
  | {
      kind: 'string_op'
      op: StringOp
      input: SlotValue
    }
  | {
      kind: 'expr'
      xml: string
    }

// ---------------------------------------------------------------------------
// Postman Flows-style named ports, canvas nodes, branches (lanes), and edges
// ---------------------------------------------------------------------------

type PortSide = 'in' | 'out'
export type PortKind = 'exec' | 'bool' | 'data'

/** One explicit named magnetic port on a canvas block (Postman Flows geometry). */
export interface NodePort {
  id: string
  side: PortSide
  kind: PortKind
  label: string
  valueType?: DslType | null
  /** Exact vertical center offset (px) from the top of the node card. */
  offsetY: number
}

type FlowNodeCategory =
  | 'trigger'
  | 'formula'
  | 'value_source'
  | 'condition'
  | 'logic_gate'
  | 'transform'
  | 'for_each'
  | 'action'
  | 'plugin'

export type AddableNodeKind =
  | 'value_source'
  | 'condition'
  | 'logic_gate'
  | 'filter_rows'
  | 'column_aggregate'
  | 'math'
  | 'date_calc'
  | 'string_op'
  | 'for_each'
  | 'set'
  | 'append'
  | 'call'

interface FlowNodeBase {
  id: string
  laneIndex: number
  category: FlowNodeCategory
  /** Enclosing For-Each node ID when this node lives inside a loop container. */
  parentLoopId?: string
  /** Order index inside its section (trigger, value_source, condition, logic_gate, transform, action, or loop body). */
  orderIndex: number
  /** Optional custom label (used for Transform nodes). */
  label?: string
}

export type TriggerNode = FlowNodeBase & {
  kind: 'trigger'
  events: TriggerEvent[]
}

type FormulaSourceNode = FlowNodeBase & {
  kind: 'formula_source'
  watches: string[]
}

/**
 * Far-left data input block (`#Status`, `#Confidence`, `old(#Status)`, `today`,
 * `item.#Amount`, etc.) feeding typed data wires rightward into consumers.
 */
export type ValueSourceNode = FlowNodeBase & {
  kind: 'value_source'
  ref: ValueRef
  /**
   * True when explicitly created or kept after disconnecting a wire so
   * `finalizeGraph` preserves it even while unwired.
   */
  pinned?: boolean
}

/** Atomic single-predicate condition block with left data port(s) and right `boolean` output port. */
export type ConditionNode = FlowNodeBase & {
  kind: 'condition'
  row: ConditionRow
}

/** Explicit boolean combinator (`Match All / AND`, `Match Any / OR`, `NOT`) wiring condition/gate outputs. */
export type LogicGateNode = FlowNodeBase & {
  kind: 'logic_gate'
  op: LogicGateOp
  /** Ordered IDs of upstream `condition` or nested `logic_gate` nodes in the same branch. */
  inputs: string[]
}

export type TransformNode = FlowNodeBase & {
  kind: 'transform'
  config: TransformConfig
  outputType: DslType
}

export type ForEachNode = FlowNodeBase & {
  kind: 'for_each'
  list: SlotValue
  item: string
  bodyNodeIds: string[]
}

export type SetNode = FlowNodeBase & {
  kind: 'set'
  target: RuleTarget | null
  value: SlotValue
}

export type AppendNode = FlowNodeBase & {
  kind: 'append'
  target: RuleTarget | null
  value: SlotValue
}

export type CallNode = FlowNodeBase & {
  kind: 'call'
  pluginAlias: string
  functionName: string
  args: SlotValue[]
  as: string
  /** Raw `<expression v="1">` fallback when the call does not match a catalog entry. */
  rawXml?: string
}

export type FlowNode =
  | TriggerNode
  | FormulaSourceNode
  | ValueSourceNode
  | ConditionNode
  | LogicGateNode
  | TransformNode
  | ForEachNode
  | SetNode
  | AppendNode
  | CallNode

export interface FlowEdge {
  id: string
  kind: 'exec' | 'bool' | 'data'
  fromNodeId: string
  fromPortId: string
  toNodeId: string
  toPortId: string
  label?: string
  dataType?: string
  valueType?: DslType
  /** Whether the user can interactively detach this wire via `disconnectEdge`. */
  disconnectable?: boolean
  /** Insertion anchor when clicking the inline `+` button on an execution wire. */
  insertAt?: {
    laneIndex: number
    parentLoopId?: string
    afterNodeId: string
  }
}

interface LaneScope {
  attrs: Readonly<Record<string, string>>
  label: string
  parts: ValueParts
  type: DslType
}

/**
 * One execution branch in the unified Flow canvas (maps 1:1 to a shape-2 rule
 * under the hood without exposing "Rule 1 / Rule 2" terminology to the user).
 */
export interface FlowLane {
  index: number
  isFormula: boolean
  /** Primary trigger node ID (always `triggerNodeIds[0]`). */
  triggerNodeId: string
  /**
   * One or more Trigger (or FormulaSource) blocks converging onto this branch.
   * When `triggerNodeIds.length === 1`, this is an exclusive single-trigger
   * branch with full access to trigger-specific outputs (`old`/`added`/`removed`/`edited`);
   * when `triggerNodeIds.length > 1`, it is a shared branch and trigger-specific
   * methods are gated off (`FR-AUTO-236`).
   */
  triggerNodeIds: string[]
  valueSourceNodeIds: string[]
  conditionNodeIds: string[]
  logicGateNodeIds: string[]
  transformNodeIds: string[]
  actionNodeIds: string[]
  /** Single watched value ONLY when `triggerNodeIds.length === 1` and every event watches it (`Header::scope`). */
  scope: LaneScope | null
  hasSchedule: boolean
  hasPluginCall: boolean
}

export interface FlowGraph {
  id: string
  name: string
  enabled: boolean
  mode: 'rules' | 'formula'
  lanes: FlowLane[]
  nodes: Record<string, FlowNode>
  edges: FlowEdge[]
  /** Persisted manual node positions (`FR-AUTO-043`, DR-0076); empty uses auto-layout. */
  ui: FlowUi
}

/** One selectable/draggable data pill in the Node Inspector's Available Data drawer. */
export interface DataPill {
  id: string
  label: string
  group: 'trigger' | 'upstream' | 'loop' | 'page' | 'time'
  detail: string
  type: DslType
  typeLabel: string
  ref: ValueRef
  variableKey?: string
  sourceNodeId?: string
}

type InsertableStepKind =
  | 'condition'
  | 'logic_gate'
  | 'filter_rows'
  | 'column_aggregate'
  | 'math'
  | 'date_calc'
  | 'string_op'
  | 'set'
  | 'append'
  | 'for_each'
  | 'call'

/** One type-checked step that can be spliced cleanly onto a wire (`FR-AUTO-236`). */
export interface InsertableStep {
  id: string
  category: FlowNodeCategory
  kind: InsertableStepKind
  label: string
  detail: string
  inputType: DslType | null
  outputType: DslType | null
  preset?: {
    operator?: ConditionOperator
    gateOp?: LogicGateOp
    aggregateOp?: AggregateOp
    column?: string
    field?: string
    mathOp?: MathOp
    dateOp?: DateOp
    stringOp?: StringOp
  }
}

export type PortConnectionCheck = { ok: true } | { ok: false; reason: string }

/**
 * Client or WASM problem enriched with `incomplete` so the canvas can keep
 * brand-new automations calm until Save is attempted (`FR-AUTO-234`, DR-0076)
 * while still surfacing real semantic errors immediately.
 */
export type FlowProblem = AutomationProblem & {
  /**
   * True for "still configuring / incomplete" onboarding issues (empty
   * condition, empty logic gate, missing operand/source, missing name/action).
   * False for real semantic errors (shared-trigger scope violations,
   * `FR-AUTO-133` conflicts, type mismatches, cycles, invalid Rhai).
   */
  incomplete?: boolean
}

// ---------------------------------------------------------------------------
// Type-filtered operator, math, date, string & aggregation catalogs
// (strictly aligned with `crates/planrs-automation/src/dsl/service/catalog.rs`)
// ---------------------------------------------------------------------------

const ALL_OPERATORS: Record<ConditionOperator, OperatorSpec> = {
  eq: {
    id: 'eq',
    label: 'is',
    symbol: '==',
    takesRight: true,
    rightKind: 'same',
  },
  neq: {
    id: 'neq',
    label: 'is not',
    symbol: '!=',
    takesRight: true,
    rightKind: 'same',
  },
  gt: {
    id: 'gt',
    label: 'is greater than',
    symbol: '>',
    takesRight: true,
    rightKind: 'same',
  },
  gte: {
    id: 'gte',
    label: 'is at least',
    symbol: '>=',
    takesRight: true,
    rightKind: 'same',
  },
  lt: {
    id: 'lt',
    label: 'is less than',
    symbol: '<',
    takesRight: true,
    rightKind: 'same',
  },
  lte: {
    id: 'lte',
    label: 'is at most',
    symbol: '<=',
    takesRight: true,
    rightKind: 'same',
  },
  contains: {
    id: 'contains',
    label: 'contains',
    symbol: 'contains',
    takesRight: true,
    rightKind: 'text',
  },
  starts_with: {
    id: 'starts_with',
    label: 'starts with',
    symbol: 'starts_with',
    takesRight: true,
    rightKind: 'text',
  },
  ends_with: {
    id: 'ends_with',
    label: 'ends with',
    symbol: 'ends_with',
    takesRight: true,
    rightKind: 'text',
  },
  is_empty: {
    id: 'is_empty',
    label: 'is empty',
    symbol: 'is_empty',
    takesRight: false,
  },
  is_set: {
    id: 'is_set',
    label: 'is not empty',
    symbol: 'is_set',
    takesRight: false,
  },
  is_true: {
    id: 'is_true',
    label: 'is true',
    symbol: '== true',
    takesRight: false,
  },
  is_false: {
    id: 'is_false',
    label: 'is false',
    symbol: '== false',
    takesRight: false,
  },
  list_contains: {
    id: 'list_contains',
    label: 'contains item',
    symbol: 'contains',
    takesRight: true,
    rightKind: 'item',
  },
}

const DATE_OPERATORS: readonly OperatorSpec[] = [
  { id: 'eq', label: 'is', symbol: '==', takesRight: true, rightKind: 'same' },
  {
    id: 'neq',
    label: 'is not',
    symbol: '!=',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'gt',
    label: 'is after',
    symbol: '>',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'gte',
    label: 'is on or after',
    symbol: '>=',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'lt',
    label: 'is before',
    symbol: '<',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'lte',
    label: 'is on or before',
    symbol: '<=',
    takesRight: true,
    rightKind: 'same',
  },
]

/**
 * Returns only operators valid for `type`, making type-mismatched conditions
 * impossible (`FR-AUTO-230`, `FR-AUTO-236`). `is_empty` / `is_set` are offered
 * only on emptyable container/text types (`string`, `url`, `color`, `list`,
 * `dict`, `any`), never on `integer`, `float`, `duration`, `boolean`, `time`,
 * `user`, `reference`, `coordinates`, or `record`.
 */
export function operatorsForType(type: DslType): readonly OperatorSpec[] {
  switch (type.type) {
    case 'boolean':
      return [ALL_OPERATORS.is_true, ALL_OPERATORS.is_false]
    case 'integer':
    case 'float':
    case 'duration':
      return [
        ALL_OPERATORS.eq,
        ALL_OPERATORS.neq,
        ALL_OPERATORS.gt,
        ALL_OPERATORS.gte,
        ALL_OPERATORS.lt,
        ALL_OPERATORS.lte,
      ]
    case 'time':
      return DATE_OPERATORS
    case 'string':
    case 'url':
    case 'color':
      return [
        ALL_OPERATORS.eq,
        ALL_OPERATORS.neq,
        ALL_OPERATORS.contains,
        ALL_OPERATORS.starts_with,
        ALL_OPERATORS.ends_with,
        ALL_OPERATORS.is_empty,
        ALL_OPERATORS.is_set,
      ]
    case 'list':
      return [
        ALL_OPERATORS.is_empty,
        ALL_OPERATORS.is_set,
        ...(type.item?.type === 'record' ? [] : [ALL_OPERATORS.list_contains]),
      ]
    case 'dict':
      return [
        ALL_OPERATORS.eq,
        ALL_OPERATORS.neq,
        ALL_OPERATORS.is_empty,
        ALL_OPERATORS.is_set,
      ]
    case 'user':
    case 'reference':
    case 'coordinates':
    case 'record':
      return [ALL_OPERATORS.eq, ALL_OPERATORS.neq]
    case 'nothing':
      return []
    default:
      return [
        ALL_OPERATORS.eq,
        ALL_OPERATORS.neq,
        ALL_OPERATORS.gt,
        ALL_OPERATORS.gte,
        ALL_OPERATORS.lt,
        ALL_OPERATORS.lte,
        ALL_OPERATORS.contains,
        ALL_OPERATORS.is_empty,
        ALL_OPERATORS.is_set,
      ]
  }
}

export function operatorSpec(
  op: ConditionOperator,
  leftType: DslType = { type: 'any' },
): OperatorSpec {
  return (
    operatorsForType(leftType).find((spec) => spec.id === op) ??
    ALL_OPERATORS[op]
  )
}

const AGGREGATE_SPECS: Record<AggregateOp, AggregateOpSpec> = {
  sum: {
    id: 'sum',
    label: 'Sum',
    about: 'Add all values in the column',
    resultType: (item) =>
      item.type === 'integer'
        ? { type: 'integer' }
        : item.type === 'duration'
          ? { type: 'duration' }
          : { type: 'float' },
  },
  avg: {
    id: 'avg',
    label: 'Average',
    about: 'Arithmetic mean of non-empty values',
    resultType: (item) =>
      item.type === 'duration' ? { type: 'duration' } : { type: 'float' },
  },
  min: {
    id: 'min',
    label: 'Minimum',
    about: 'Smallest (or earliest) value',
    resultType: (item) => item,
  },
  max: {
    id: 'max',
    label: 'Maximum',
    about: 'Largest (or latest) value',
    resultType: (item) => item,
  },
  median: {
    id: 'median',
    label: 'Median',
    about: 'Middle value of the column',
    resultType: (item) =>
      item.type === 'duration' ? { type: 'duration' } : { type: 'float' },
  },
  percentile: {
    id: 'percentile',
    label: 'Percentile',
    about: 'Value at the given percentile (0–100)',
    param: {
      name: 'Percentile',
      kind: 'number',
      defaultValue: 90,
      placeholder: '90',
    },
    resultType: (item) =>
      item.type === 'duration' ? { type: 'duration' } : { type: 'float' },
  },
  count: {
    id: 'count',
    label: 'Count',
    about: 'Number of items',
    resultType: () => ({ type: 'integer' }),
  },
  unique: {
    id: 'unique',
    label: 'Unique values',
    about: 'Remove duplicate values',
    resultType: (item) => ({ type: 'list', item }),
  },
  join: {
    id: 'join',
    label: 'Join as text',
    about: 'Combine text values with a separator',
    param: {
      name: 'Separator',
      kind: 'string',
      defaultValue: ', ',
      placeholder: ', ',
    },
    resultType: () => ({ type: 'string' }),
  },
  first: {
    id: 'first',
    label: 'First item',
    about: 'First value in the list',
    resultType: (item) => item,
  },
  last: {
    id: 'last',
    label: 'Last item',
    about: 'Last value in the list',
    resultType: (item) => item,
  },
  sort: {
    id: 'sort',
    label: 'Sorted',
    about: 'Sort values ascending',
    resultType: (item) => ({ type: 'list', item }),
  },
  reverse: {
    id: 'reverse',
    label: 'Reversed',
    about: 'Reverse list order',
    resultType: (item) => ({ type: 'list', item }),
  },
  take: {
    id: 'take',
    label: 'First N items',
    about: 'Keep the first N values',
    param: {
      name: 'Count',
      kind: 'number',
      defaultValue: 5,
      placeholder: '5',
    },
    resultType: (item) => ({ type: 'list', item }),
  },
  all: {
    id: 'all',
    label: 'All true',
    about: 'True when every item is checked / truthy',
    resultType: () => ({ type: 'boolean' }),
  },
  any: {
    id: 'any',
    label: 'Any true',
    about: 'True when at least one item is checked / truthy',
    resultType: () => ({ type: 'boolean' }),
  },
}

/** Returns only aggregation/list operations valid for a column or list item type (FR-AUTO-227). */
export function aggregateOpsForType(
  itemType: DslType,
): readonly AggregateOpSpec[] {
  switch (itemType.type) {
    case 'integer':
    case 'float':
    case 'duration':
      return [
        AGGREGATE_SPECS.sum,
        AGGREGATE_SPECS.avg,
        AGGREGATE_SPECS.min,
        AGGREGATE_SPECS.max,
        AGGREGATE_SPECS.median,
        AGGREGATE_SPECS.percentile,
        AGGREGATE_SPECS.count,
        AGGREGATE_SPECS.unique,
        AGGREGATE_SPECS.sort,
        AGGREGATE_SPECS.first,
        AGGREGATE_SPECS.last,
      ]
    case 'time':
      return [
        { ...AGGREGATE_SPECS.min, label: 'Earliest (Min)' },
        { ...AGGREGATE_SPECS.max, label: 'Latest (Max)' },
        AGGREGATE_SPECS.count,
        AGGREGATE_SPECS.sort,
        AGGREGATE_SPECS.first,
        AGGREGATE_SPECS.last,
      ]
    case 'boolean':
      return [AGGREGATE_SPECS.all, AGGREGATE_SPECS.any, AGGREGATE_SPECS.count]
    case 'string':
    case 'url':
    case 'color':
      return [
        AGGREGATE_SPECS.join,
        AGGREGATE_SPECS.unique,
        AGGREGATE_SPECS.count,
        AGGREGATE_SPECS.first,
        AGGREGATE_SPECS.last,
        AGGREGATE_SPECS.sort,
        AGGREGATE_SPECS.reverse,
        AGGREGATE_SPECS.take,
      ]
    case 'record':
      return [
        AGGREGATE_SPECS.count,
        AGGREGATE_SPECS.first,
        AGGREGATE_SPECS.last,
        AGGREGATE_SPECS.reverse,
        AGGREGATE_SPECS.take,
      ]
    default:
      return [
        AGGREGATE_SPECS.count,
        AGGREGATE_SPECS.sum,
        AGGREGATE_SPECS.avg,
        AGGREGATE_SPECS.min,
        AGGREGATE_SPECS.max,
        AGGREGATE_SPECS.unique,
        AGGREGATE_SPECS.join,
        AGGREGATE_SPECS.first,
        AGGREGATE_SPECS.last,
      ]
  }
}

export function aggregateOpSpec(op: AggregateOp): AggregateOpSpec {
  return AGGREGATE_SPECS[op]
}

const MATH_OP_SPECS: Record<MathOp, MathOpSpec> = {
  add: {
    id: 'add',
    label: 'Add (+)',
    symbol: '+',
    about: 'Add two numbers',
    arity: 'binary',
    resultType: (t) =>
      t.type === 'integer' ? { type: 'integer' } : { type: 'float' },
  },
  sub: {
    id: 'sub',
    label: 'Subtract (−)',
    symbol: '-',
    about: 'Subtract one number from another',
    arity: 'binary',
    resultType: (t) =>
      t.type === 'integer' ? { type: 'integer' } : { type: 'float' },
  },
  mul: {
    id: 'mul',
    label: 'Multiply (×)',
    symbol: '*',
    about: 'Multiply two numbers',
    arity: 'binary',
    resultType: (t) =>
      t.type === 'integer' ? { type: 'integer' } : { type: 'float' },
  },
  div: {
    id: 'div',
    label: 'Divide (÷)',
    symbol: '/',
    about: 'Divide two numbers',
    arity: 'binary',
    resultType: (t) =>
      t.type === 'integer' ? { type: 'integer' } : { type: 'float' },
  },
  round: {
    id: 'round',
    label: 'Round',
    symbol: 'round',
    about: 'Round to the nearest whole number',
    arity: 'unary',
    resultType: () => ({ type: 'integer' }),
  },
  floor: {
    id: 'floor',
    label: 'Round down (Floor)',
    symbol: 'floor',
    about: 'Largest whole number at most the value',
    arity: 'unary',
    resultType: () => ({ type: 'integer' }),
  },
  ceil: {
    id: 'ceil',
    label: 'Round up (Ceil)',
    symbol: 'ceil',
    about: 'Smallest whole number at least the value',
    arity: 'unary',
    resultType: () => ({ type: 'integer' }),
  },
  abs: {
    id: 'abs',
    label: 'Absolute value',
    symbol: 'abs',
    about: 'Number without its sign',
    arity: 'unary',
    resultType: (t) =>
      t.type === 'integer'
        ? { type: 'integer' }
        : t.type === 'duration'
          ? { type: 'duration' }
          : { type: 'float' },
  },
  clamp: {
    id: 'clamp',
    label: 'Clamp (min–max)',
    symbol: 'clamp',
    about: 'Keep the number between two bounds',
    arity: 'ternary',
    resultType: (t) =>
      t.type === 'integer' ? { type: 'integer' } : { type: 'float' },
  },
}

export function mathOpsForType(type: DslType): readonly MathOpSpec[] {
  if (type.type === 'integer' || type.type === 'float' || type.type === 'any') {
    return [
      MATH_OP_SPECS.add,
      MATH_OP_SPECS.sub,
      MATH_OP_SPECS.mul,
      MATH_OP_SPECS.div,
      MATH_OP_SPECS.round,
      MATH_OP_SPECS.floor,
      MATH_OP_SPECS.ceil,
      MATH_OP_SPECS.abs,
      MATH_OP_SPECS.clamp,
    ]
  }
  if (type.type === 'duration') {
    return [MATH_OP_SPECS.abs]
  }
  return []
}

export function mathOpSpec(op: MathOp): MathOpSpec {
  return MATH_OP_SPECS[op]
}

const DATE_OP_SPECS: Record<DateOp, DateOpSpec> = {
  add_days: {
    id: 'add_days',
    label: 'Add days',
    about: 'Move a date forward by whole days',
    takesAmount: true,
    resultType: { type: 'time' },
  },
  sub_days: {
    id: 'sub_days',
    label: 'Subtract days',
    about: 'Move a date back by whole days',
    takesAmount: true,
    resultType: { type: 'time' },
  },
  add_hours: {
    id: 'add_hours',
    label: 'Add hours',
    about: 'Move a date/time forward by hours',
    takesAmount: true,
    resultType: { type: 'time' },
  },
  since_now: {
    id: 'since_now',
    label: 'Time since',
    about: 'Duration elapsed since this date/time',
    takesAmount: false,
    resultType: { type: 'duration' },
  },
  format: {
    id: 'format',
    label: 'Format date as text',
    about: 'Format the date using a layout string',
    takesAmount: false,
    resultType: { type: 'string' },
  },
}

export function dateOpsForType(type: DslType): readonly DateOpSpec[] {
  if (type.type === 'time' || type.type === 'any') {
    return [
      DATE_OP_SPECS.add_days,
      DATE_OP_SPECS.sub_days,
      DATE_OP_SPECS.add_hours,
      DATE_OP_SPECS.since_now,
      DATE_OP_SPECS.format,
    ]
  }
  return []
}

export function dateOpSpec(op: DateOp): DateOpSpec {
  return DATE_OP_SPECS[op]
}

const STRING_OP_SPECS: Record<StringOp, StringOpSpec> = {
  trim: {
    id: 'trim',
    label: 'Trim spaces',
    about: 'Remove leading and trailing spaces',
    resultType: { type: 'string' },
  },
  lower: {
    id: 'lower',
    label: 'Lowercase',
    about: 'Convert text to lowercase',
    resultType: { type: 'string' },
  },
  upper: {
    id: 'upper',
    label: 'Uppercase',
    about: 'Convert text to uppercase',
    resultType: { type: 'string' },
  },
  length: {
    id: 'length',
    label: 'Character length',
    about: 'Count the number of characters in the text',
    resultType: { type: 'integer' },
  },
}

export function stringOpsForType(type: DslType): readonly StringOpSpec[] {
  if (
    type.type === 'string' ||
    type.type === 'url' ||
    type.type === 'color' ||
    type.type === 'any'
  ) {
    return [
      STRING_OP_SPECS.trim,
      STRING_OP_SPECS.lower,
      STRING_OP_SPECS.upper,
      STRING_OP_SPECS.length,
    ]
  }
  return []
}

function stringOpSpec(op: StringOp): StringOpSpec {
  return STRING_OP_SPECS[op]
}

// ---------------------------------------------------------------------------
// Parts, type resolution, and type compatibility
// ---------------------------------------------------------------------------

/** Mirrors `scope.rs:Parts::of` so triggers and change outputs match core rules 1:1. */
export function valuePartsOf(type: DslType): ValueParts {
  if (type.type === 'list') {
    return type.item?.type === 'record' ? 'entries' : 'items'
  }
  if (type.type === 'dict') return 'keys'
  if (type.type === 'any') return 'entries'
  return 'single'
}

/** Valid trigger event kinds for a value's `Parts` (`FR-AUTO-156`). */
export function triggerEventsForParts(
  parts: ValueParts,
): ReadonlyArray<'changed' | 'added' | 'removed'> {
  return parts === 'single' ? ['changed'] : ['changed', 'added', 'removed']
}

/** Valid change functions (`old`/`added`/`removed`/`edited`) for a value's `Parts` (`FR-AUTO-166`). */
export function changeOfsForParts(parts: ValueParts): readonly ChangeOf[] {
  switch (parts) {
    case 'single':
      return ['old']
    case 'items':
    case 'keys':
      return ['old', 'added', 'removed']
    case 'entries':
      return ['old', 'added', 'removed', 'edited']
  }
}

/** Returns true when `ref` uses a trigger-specific change function (`old`, `added`, `removed`, `edited`, or `old(item.*)`). */
function isTriggerSpecificRef(ref: ValueRef): boolean {
  if (ref.kind === 'page_value') return ref.of !== undefined
  if (ref.kind === 'item_field') return ref.old === true
  return false
}

/** Checks whether a source `DslType` can plug into a slot expecting `expected` (`null` = any). */
export function isTypeCompatible(
  source: DslType,
  expected: DslType | null,
): boolean {
  if (!expected || expected.type === 'any' || source.type === 'any') return true
  if (source.type === expected.type) {
    if (source.type === 'list' && expected.type === 'list') {
      return (
        !expected.item ||
        !source.item ||
        isTypeCompatible(source.item, expected.item)
      )
    }
    return true
  }
  // Whole numbers widen cleanly to float numbers in the DSL.
  if (source.type === 'integer' && expected.type === 'float') return true
  // Text-backed types interoperate with string slots (`Class::Text`).
  if (
    expected.type === 'string' &&
    (source.type === 'url' ||
      source.type === 'color' ||
      source.type === 'reference' ||
      source.type === 'user')
  ) {
    return true
  }
  return false
}

function sameValueAttrs(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const keysA = Object.keys(a).filter((k) => k !== 'of' && a[k] !== '')
  const keysB = Object.keys(b).filter((k) => k !== 'of' && b[k] !== '')
  return (
    keysA.length === keysB.length && keysA.every((key) => a[key] === b[key])
  )
}

/** Finds the `PageVariable` matching `<value>` attributes (ignoring `of`). */
export function findVariableByAttrs(
  attrs: Readonly<Record<string, string>>,
  values: ExpressionValues,
): { exprValue: ExpressionValue; variable: PageVariable | undefined } | null {
  const found = values.values.find(
    (entry) => entry.node === 'value' && sameValueAttrs(entry.attrs, attrs),
  )
  if (!found) return null
  const variable = found.key
    ? values.variables.find((v) => v.key === found.key)
    : undefined
  return { exprValue: found, variable }
}

/** Resolves the `DslType` of a `PageVariable` or `ExpressionValue`. */
function dslTypeOfExpressionValue(
  exprValue: ExpressionValue,
  values: ExpressionValues,
): DslType {
  if (exprValue.key) {
    const variable = values.variables.find((v) => v.key === exprValue.key)
    if (variable) return handleType(variable.handle)
  }
  switch (exprValue.type) {
    case 'string':
    case 'url':
    case 'reference':
    case 'user':
    case 'integer':
    case 'float':
    case 'boolean':
    case 'dict':
    case 'coordinates':
    case 'color':
      return { type: exprValue.type }
    case 'date':
      return { type: 'time' }
    case 'list':
      return { type: 'list' }
    case 'table':
    case 'checklist':
      return { type: 'list', item: { type: 'record', fields: {} } }
    case 'row':
    case 'entry':
      return { type: 'record', fields: {} }
    default:
      return { type: 'any' }
  }
}

/** Resolves the `DslType` of a table column UUID or checklist field name on a list/record type. */
export function fieldTypeOnListOrRecord(
  containerType: DslType,
  values: ExpressionValues,
  column?: string,
  field?: string,
): DslType {
  const record =
    containerType.type === 'list' ? containerType.item : containerType
  if (record?.type === 'record') {
    if (field && record.fields[field]) return record.fields[field]
    if (column) {
      const colKey = `v_col_${column.replaceAll('-', '_')}`
      if (record.fields[colKey]) return record.fields[colKey]
    }
  }
  if (column) {
    const col = values.columns.find((c) => c.attrs.id === column)
    if (col) return dslTypeOfExpressionValue(col, values)
  }
  if (field === 'checked') return { type: 'boolean' }
  if (field === 'label') return { type: 'string' }
  return { type: 'any' }
}

/** Computes the exact `DslType` produced by any `ValueRef`. */
export function resolveValueRefType(
  ref: ValueRef,
  graph: FlowGraph,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: Set<string> = new Set(),
): DslType {
  switch (ref.kind) {
    case 'clock':
      return { type: 'time' }
    case 'page_value': {
      const hit = findVariableByAttrs(ref.attrs, values)
      let base: DslType = hit?.variable
        ? handleType(hit.variable.handle)
        : hit
          ? dslTypeOfExpressionValue(hit.exprValue, values)
          : { type: 'any' }
      if (ref.path && ref.path.length > 0) {
        return { type: 'any' }
      }
      if (ref.column || ref.field) {
        const inner = fieldTypeOnListOrRecord(
          base,
          values,
          ref.column,
          ref.field,
        )
        base = base.type === 'list' ? { type: 'list', item: inner } : inner
      }
      if (ref.of === 'added' || ref.of === 'removed') {
        if (base.type === 'dict') {
          return { type: 'list', item: { type: 'string' } }
        }
      }
      return base
    }
    case 'item_field': {
      if (ref.column) {
        const col = values.columns.find((c) => c.attrs.id === ref.column)
        return col ? dslTypeOfExpressionValue(col, values) : { type: 'any' }
      }
      if (ref.field === 'checked') return { type: 'boolean' }
      if (ref.field === 'label') return { type: 'string' }
      return { type: 'any' }
    }
    case 'call_result': {
      if (!catalog) return { type: 'any' }
      const callNode = Object.values(graph.nodes).find(
        (n): n is CallNode => n.kind === 'call' && n.as.trim() === ref.alias,
      )
      if (!callNode) return { type: 'any' }
      const plugin = catalog.plugins.find(
        (p) => p.alias === callNode.pluginAlias,
      )
      const fn = plugin?.functions.find((f) => f.name === callNode.functionName)
      if (!fn) return { type: 'any' }
      if (ref.field && fn.returns.type === 'record') {
        return fn.returns.fields[ref.field] ?? { type: 'any' }
      }
      return fn.returns
    }
    case 'transform_output': {
      if (visited.has(ref.nodeId)) return { type: 'any' }
      const tx = graph.nodes[ref.nodeId]
      if (tx?.kind !== 'transform') return { type: 'any' }
      visited.add(ref.nodeId)
      return computeTransformOutputType(
        tx.config,
        graph,
        values,
        catalog,
        visited,
      )
    }
  }
}

/** Resolves the `DslType` of any `SlotValue`. */
export function resolveSlotValueType(
  slot: SlotValue,
  graph: FlowGraph,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
): DslType {
  switch (slot.kind) {
    case 'empty':
      return { type: 'any' }
    case 'clear':
      return { type: 'nothing' }
    case 'template':
      return { type: 'string' }
    case 'literal':
      return slot.valueType === 'date'
        ? { type: 'time' }
        : { type: slot.valueType }
    case 'ref':
      return resolveValueRefType(slot.ref, graph, values, catalog)
    case 'conditional': {
      const t = resolveSlotValueType(slot.whenTrue, graph, values, catalog)
      return t.type !== 'any'
        ? t
        : resolveSlotValueType(slot.whenFalse, graph, values, catalog)
    }
    case 'expr':
      return { type: 'any' }
  }
}

/** Computes the output `DslType` of a Transform node from its config and upstream source. */
export function computeTransformOutputType(
  config: TransformConfig,
  graph: FlowGraph,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: Set<string> = new Set(),
): DslType {
  switch (config.kind) {
    case 'filter_rows':
      return config.source
        ? resolveValueRefType(config.source, graph, values, catalog, visited)
        : { type: 'list', item: { type: 'record', fields: {} } }
    case 'column_aggregate': {
      const sourceType = config.source
        ? resolveValueRefType(config.source, graph, values, catalog, visited)
        : ({ type: 'list', item: { type: 'any' } } as DslType)
      const itemType =
        config.column || config.field
          ? fieldTypeOnListOrRecord(
              sourceType,
              values,
              config.column,
              config.field,
            )
          : sourceType.type === 'list' && sourceType.item
            ? sourceType.item
            : { type: 'any' as const }
      return aggregateOpSpec(config.op).resultType(itemType)
    }
    case 'math': {
      if (
        config.op === 'round' ||
        config.op === 'floor' ||
        config.op === 'ceil'
      ) {
        return { type: 'integer' }
      }
      const l = resolveSlotValueType(config.left, graph, values, catalog)
      if (config.op === 'abs') {
        if (l.type === 'integer') return { type: 'integer' }
        if (l.type === 'duration') return { type: 'duration' }
        return { type: 'float' }
      }
      if (config.op === 'clamp') {
        const minT = config.min
          ? resolveSlotValueType(config.min, graph, values, catalog)
          : { type: 'integer' as const }
        const maxT = config.max
          ? resolveSlotValueType(config.max, graph, values, catalog)
          : { type: 'integer' as const }
        if (
          l.type === 'integer' &&
          minT.type === 'integer' &&
          maxT.type === 'integer'
        ) {
          return { type: 'integer' }
        }
        return { type: 'float' }
      }
      const r = config.right
        ? resolveSlotValueType(config.right, graph, values, catalog)
        : l
      if (l.type === 'integer' && r.type === 'integer') {
        return { type: 'integer' }
      }
      return { type: 'float' }
    }
    case 'date_calc':
      if (config.op === 'since_now') return { type: 'duration' }
      if (config.op === 'format') return { type: 'string' }
      return { type: 'time' }
    case 'string_op':
      return stringOpSpec(config.op).resultType
    case 'expr':
      return { type: 'any' }
  }
}

function isItemTarget(
  target: RuleTarget,
): target is { item: { field: string } } | { item: { column: string } } {
  return (
    'item' in target && typeof target.item === 'object' && target.item !== null
  )
}

/** Resolves the expected `DslType` of a Set/Append action target. */
export function targetExpectedType(
  target: RuleTarget | null,
  kind: 'set' | 'append',
  values: ExpressionValues,
): DslType | null {
  if (!target) return null
  let base: DslType = { type: 'any' }
  if (isItemTarget(target)) {
    const itemTarget = target.item
    if ('column' in itemTarget) {
      const col = values.columns.find((c) => c.attrs.id === itemTarget.column)
      base = col ? dslTypeOfExpressionValue(col, values) : { type: 'any' }
    } else if (itemTarget.field === 'checked') {
      base = { type: 'boolean' }
    } else if (itemTarget.field === 'label') {
      base = { type: 'string' }
    }
  } else {
    const hit = findVariableByAttrs(target, values)
    if (hit?.variable) base = handleType(hit.variable.handle)
    else if (hit) base = dslTypeOfExpressionValue(hit.exprValue, values)
  }
  if (kind === 'append') {
    return base.type === 'list'
      ? (base.item ?? { type: 'any' })
      : { type: 'any' }
  }
  return base
}

// ---------------------------------------------------------------------------
// Deterministic structural node IDs & canonical ValueRef keying
// ---------------------------------------------------------------------------

/** Dual 32-bit FNV-1a hash serialized to 12 lowercase hex chars for compact, stable node IDs (<= 128 bytes). */
function fnv1aHex12(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x050c5d1f
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c ^ (i & 0xff)
    h2 = Math.imul(h2, 0x01000193)
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, '0')
  const p2 = (h2 >>> 0).toString(16).padStart(8, '0').slice(0, 4)
  return `${p1}${p2}`
}

/** Canonical deduplication key for any `ValueRef` (independent of attr key ordering). */
function valueRefCanonicalKey(ref: ValueRef): string {
  switch (ref.kind) {
    case 'clock':
      return `clock:${ref.which}`
    case 'page_value': {
      const attrs = Object.entries(ref.attrs)
        .filter(([k, v]) => k !== 'of' && v !== '')
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}=${v}`)
        .join('&')
      const parts = [`pv:${attrs}`]
      if (ref.of) parts.push(`of=${ref.of}`)
      if (ref.path && ref.path.length > 0)
        parts.push(`path=${ref.path.join('.')}`)
      if (ref.column) parts.push(`col=${ref.column}`)
      if (ref.field) parts.push(`field=${ref.field}`)
      return parts.join('|')
    }
    case 'item_field':
      return `item:${ref.column ? `col=${ref.column}` : `field=${ref.field ?? ''}`}${ref.old ? '|old' : ''}`
    case 'call_result':
      return `call:${ref.alias}${ref.field ? `.${ref.field}` : ''}`
    case 'transform_output':
      return `tx:${ref.nodeId}`
  }
}

export const triggerNodeId = (laneIndex: number, triggerIndex = 0): string =>
  triggerIndex === 0
    ? `r${laneIndex}:trigger`
    : `r${laneIndex}:trigger:${triggerIndex}`

export const valueSourceNodeId = (
  laneIndex: number,
  ref: ValueRef,
  parentLoopId?: string,
): string => {
  const prefix = parentLoopId ? `${parentLoopId}:val` : `r${laneIndex}:val`
  if (ref.kind === 'clock') return `${prefix}:${ref.which}`
  if (ref.kind === 'item_field') {
    const suffix = ref.column
      ? `item_c_${fnv1aHex12(ref.column)}`
      : `item_${(ref.field ?? 'f').replace(/[^A-Za-z0-9_]/g, '_')}`
    return `${prefix}:${suffix}${ref.old ? '_old' : ''}`
  }
  const key = valueRefCanonicalKey(ref)
  const tag = ref.kind === 'page_value' && ref.of ? ref.of : 'v'
  return `${prefix}:${tag}_${fnv1aHex12(key)}`
}

export const conditionNodeId = (laneIndex: number, index: number): string =>
  `r${laneIndex}:cond:${index}`

export const logicGateNodeId = (laneIndex: number, index: number): string =>
  `r${laneIndex}:gate:${index}`

export const transformNodeId = (laneIndex: number, index: number): string =>
  `r${laneIndex}:tx:${index}`

export const actionNodeId = (laneIndex: number, index: number): string =>
  `r${laneIndex}:act:${index}`

export const loopBodyNodeId = (
  laneIndex: number,
  loopIndex: number,
  bodyIndex: number,
): string => `r${laneIndex}:act:${loopIndex}:body:${bodyIndex}`

export function createEmptyConditionRow(index = 0): ConditionRow {
  return {
    kind: 'compare',
    id: `row-${index}`,
    left: { kind: 'empty' },
    operator: 'eq',
    right: { kind: 'empty' },
  }
}

export function createEmptyConditionGroup(): ConditionGroup {
  return { combinator: 'and', rows: [createEmptyConditionRow(0)] }
}

/** Creates a fresh empty automation flow graph in `rules` (Flow) or `formula` mode (FR-AUTO-192). */
export function createEmptyFlowGraph(
  id: string,
  mode: 'rules' | 'formula' = 'rules',
): FlowGraph {
  const tId = triggerNodeId(0)
  const triggerNode: FlowNode =
    mode === 'formula'
      ? {
          id: tId,
          laneIndex: 0,
          category: 'formula',
          orderIndex: 0,
          kind: 'formula_source',
          watches: [],
        }
      : {
          id: tId,
          laneIndex: 0,
          category: 'trigger',
          orderIndex: 0,
          kind: 'trigger',
          events: [],
        }
  const graph: FlowGraph = {
    id,
    name: '',
    enabled: true,
    mode,
    lanes: [
      {
        index: 0,
        isFormula: mode === 'formula',
        triggerNodeId: tId,
        triggerNodeIds: [tId],
        valueSourceNodeIds: [],
        conditionNodeIds: [],
        logicGateNodeIds: [],
        transformNodeIds: [],
        actionNodeIds: [],
        scope: null,
        hasSchedule: false,
        hasPluginCall: false,
      },
    ],
    nodes: { [tId]: triggerNode },
    edges: [],
    ui: { nodes: {} },
  }
  return finalizeGraph(graph)
}

// ---------------------------------------------------------------------------
// Boolean guard roots & compiled condition ordering
// ---------------------------------------------------------------------------

/** Returns all top-level (unconsumed) boolean root node IDs (`condition` / `logic_gate`) in a branch. */
function laneBooleanRoots(graph: FlowGraph, lane: FlowLane): string[] {
  const consumed = new Set<string>()
  for (const gid of lane.logicGateNodeIds) {
    const gate = graph.nodes[gid]
    if (gate?.kind !== 'logic_gate') continue
    for (const inId of gate.inputs) {
      if (inId !== gid && graph.nodes[inId]) consumed.add(inId)
    }
  }
  const roots: string[] = []
  for (const cid of lane.conditionNodeIds) {
    if (graph.nodes[cid] && !consumed.has(cid)) roots.push(cid)
  }
  for (const gid of lane.logicGateNodeIds) {
    if (graph.nodes[gid] && !consumed.has(gid)) roots.push(gid)
  }
  return roots
}

/**
 * Returns the ordered guard node IDs that correspond 1:1 with compiled
 * `rule.if[0], rule.if[1], ...` entries so `flowCompile` and
 * `mapProblemsToNodes` stay strictly aligned.
 */
export function laneConditionEntries(
  graph: FlowGraph,
  lane: FlowLane,
): string[] {
  const out: string[] = []
  const visited = new Set<string>()
  const emitTopLevel = (id: string): void => {
    if (visited.has(id)) return
    visited.add(id)
    const node = graph.nodes[id]
    if (!node) return
    if (node.kind === 'logic_gate' && node.op === 'and') {
      for (const childId of node.inputs) {
        emitTopLevel(childId)
      }
      return
    }
    out.push(id)
  }
  for (const rootId of laneBooleanRoots(graph, lane)) {
    emitTopLevel(rootId)
  }
  return out
}

// ---------------------------------------------------------------------------
// Reaching triggers (shared-vs-exclusive branch analysis, FR-AUTO-236)
// ---------------------------------------------------------------------------

/** Returns all `TriggerNode` blocks reaching `nodeId`'s execution branch. */
export function reachingTriggers(
  graph: FlowGraph,
  nodeId: string,
): TriggerNode[] {
  const node = graph.nodes[nodeId]
  if (!node) return []
  const lane = graph.lanes[node.laneIndex]
  if (!lane || lane.isFormula) return []
  const triggerIds =
    lane.triggerNodeIds.length > 0 ? lane.triggerNodeIds : [lane.triggerNodeId]
  return triggerIds
    .map((tid) => graph.nodes[tid])
    .filter((n): n is TriggerNode => n?.kind === 'trigger')
}

/** True when `nodeId` sits on a shared branch reached by 2+ converging Trigger blocks. */
export function isSharedTriggerBranch(
  graph: FlowGraph,
  nodeId: string,
): boolean {
  return reachingTriggers(graph, nodeId).length > 1
}

// ---------------------------------------------------------------------------
// Port-tagged data reference collection & ValueSource auto-materialization
// ---------------------------------------------------------------------------

interface PortDataRef {
  portId: string
  ref: ValueRef
}

function walkSlotRefs(
  slot: SlotValue | undefined,
  portId: string,
  out: PortDataRef[],
  skipItemField = false,
): void {
  if (!slot) return
  if (slot.kind === 'ref') {
    if (!skipItemField || slot.ref.kind !== 'item_field') {
      out.push({ portId, ref: slot.ref })
    }
  } else if (slot.kind === 'template') {
    for (const seg of slot.segments) {
      if (seg.kind === 'ref') {
        if (!skipItemField || seg.ref.kind !== 'item_field') {
          out.push({ portId, ref: seg.ref })
        }
      }
    }
  } else if (slot.kind === 'conditional') {
    walkGroupRefs(slot.condition, portId, out, skipItemField)
    walkSlotRefs(slot.whenTrue, portId, out, skipItemField)
    walkSlotRefs(slot.whenFalse, portId, out, skipItemField)
  }
}

function walkGroupRefs(
  group: ConditionGroup,
  portId: string,
  out: PortDataRef[],
  skipItemField = false,
): void {
  for (const row of group.rows) {
    if (row.kind === 'compare') {
      walkSlotRefs(row.left, portId, out, skipItemField)
      walkSlotRefs(row.right, portId, out, skipItemField)
    }
  }
}

/** Collects every upstream data `ValueRef` referenced by `node`, tagged with the exact input `portId`. */
function collectNodePortRefs(
  node: FlowNode,
  includeFilterItemFields = false,
): PortDataRef[] {
  const out: PortDataRef[] = []
  switch (node.kind) {
    case 'condition':
      if (node.row.kind === 'compare') {
        walkSlotRefs(node.row.left, 'left', out)
        walkSlotRefs(node.row.right, 'right', out)
      }
      break
    case 'transform': {
      const cfg = node.config
      if (cfg.kind === 'filter_rows') {
        if (cfg.source) out.push({ portId: 'source', ref: cfg.source })
        // Skip internal lambda `item_field` refs when materializing external wires;
        // include them when checking for trigger-specific `old(row.*)` usage.
        walkGroupRefs(cfg.predicate, 'predicate', out, !includeFilterItemFields)
      } else if (cfg.kind === 'column_aggregate') {
        if (cfg.source) out.push({ portId: 'source', ref: cfg.source })
      } else if (cfg.kind === 'math') {
        walkSlotRefs(cfg.left, 'left', out)
        walkSlotRefs(cfg.right, 'right', out)
        walkSlotRefs(cfg.min, 'min', out)
        walkSlotRefs(cfg.max, 'max', out)
      } else if (cfg.kind === 'date_calc') {
        walkSlotRefs(cfg.base, 'base', out)
        walkSlotRefs(cfg.amount, 'amount', out)
      } else if (cfg.kind === 'string_op') {
        walkSlotRefs(cfg.input, 'input', out)
      }
      break
    }
    case 'for_each':
      walkSlotRefs(node.list, 'list', out)
      break
    case 'set':
    case 'append':
      walkSlotRefs(node.value, 'value', out)
      break
    case 'call':
      node.args.forEach((arg, idx) => {
        walkSlotRefs(arg, `arg:${idx}`, out)
      })
      break
    default:
      break
  }
  return out
}

function isValueSourceBackedRef(ref: ValueRef): boolean {
  return (
    ref.kind === 'page_value' ||
    ref.kind === 'clock' ||
    ref.kind === 'item_field'
  )
}

function referencedTransformIds(node: FlowNode): string[] {
  const ids = new Set<string>()
  for (const { ref } of collectNodePortRefs(node)) {
    if (ref.kind === 'transform_output') ids.add(ref.nodeId)
  }
  return [...ids]
}

/** Computes a branch's lexical scope (non-null ONLY when exactly 1 Trigger watches 1 value). */
function computeLaneScope(
  lane: FlowLane,
  nodes: Readonly<Record<string, FlowNode>>,
  values?: ExpressionValues,
): { scope: LaneScope | null; hasSchedule: boolean } {
  const triggerIds =
    lane.triggerNodeIds.length > 0 ? lane.triggerNodeIds : [lane.triggerNodeId]
  const triggers = triggerIds
    .map((tid) => nodes[tid])
    .filter((n): n is TriggerNode => n?.kind === 'trigger')

  if (triggers.length === 0) {
    return { scope: null, hasSchedule: false }
  }
  const hasSchedule = triggers.some((t) =>
    t.events.some((e) => e.kind === 'schedule'),
  )
  // Shared branch (2+ triggers) NEVER exposes trigger-specific change scope (`FR-AUTO-236`).
  if (triggers.length > 1 || hasSchedule) {
    return { scope: null, hasSchedule }
  }
  const events = triggers[0].events
  if (events.length === 0) return { scope: null, hasSchedule: false }
  const first = events[0]
  if (first.kind !== 'value_change') return { scope: null, hasSchedule }
  const allSame = events.every(
    (e) => e.kind === 'value_change' && sameValueAttrs(e.attrs, first.attrs),
  )
  if (!allSame) return { scope: null, hasSchedule }
  const hit = values ? findVariableByAttrs(first.attrs, values) : null
  const type: DslType = hit?.variable
    ? handleType(hit.variable.handle)
    : hit && values
      ? dslTypeOfExpressionValue(hit.exprValue, values)
      : { type: 'any' }
  const label = hit?.exprValue.name ?? 'Value'
  return {
    scope: {
      attrs: first.attrs,
      label,
      parts: valuePartsOf(type),
      type,
    },
    hasSchedule,
  }
}

/**
 * Materializes left-side `value_source` blocks for every referenced value,
 * deduplicates per branch (and per `parentLoopId`), prunes stale unpinned
 * sources, and rebuilds all `exec`, `bool`, and `data` edges with exact port IDs.
 */
export function finalizeGraph(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const nextNodes: Record<string, FlowNode> = { ...graph.nodes }
  const edges: FlowEdge[] = []

  const lanes: FlowLane[] = graph.lanes.map((rawLane) => {
    const triggerNodeIds =
      rawLane.triggerNodeIds && rawLane.triggerNodeIds.length > 0
        ? rawLane.triggerNodeIds.filter((tid) => Boolean(nextNodes[tid]))
        : [rawLane.triggerNodeId].filter((tid) => Boolean(nextNodes[tid]))
    const primaryTriggerId = triggerNodeIds[0] ?? rawLane.triggerNodeId

    const lane: FlowLane = {
      ...rawLane,
      triggerNodeId: primaryTriggerId,
      triggerNodeIds,
      valueSourceNodeIds: [...(rawLane.valueSourceNodeIds ?? [])],
      logicGateNodeIds: [...(rawLane.logicGateNodeIds ?? [])],
    }

    const { scope, hasSchedule } = computeLaneScope(lane, nextNodes, values)

    const loopBodyIds = lane.actionNodeIds.flatMap((aid) => {
      const node = nextNodes[aid]
      return node?.kind === 'for_each' ? node.bodyNodeIds : []
    })
    const actionAndBodyIds = [...lane.actionNodeIds, ...loopBodyIds]
    const hasPluginCall = actionAndBodyIds.some(
      (nid) => nextNodes[nid]?.kind === 'call',
    )

    // 1. Sync & materialize `value_source` blocks (deduplicated per lane + per parentLoopId)
    const existingByScopeKey = new Map<string, string>()
    const existingValIds = lane.valueSourceNodeIds.filter((vid) => {
      const vn = nextNodes[vid]
      return vn?.kind === 'value_source'
    })
    for (const vid of existingValIds) {
      const vn = nextNodes[vid] as ValueSourceNode
      const scopeKey = `${vn.parentLoopId ?? ''}::${valueRefCanonicalKey(vn.ref)}`
      existingByScopeKey.set(scopeKey, vid)
    }

    const usedValueSourceIds = new Set<string>()
    const nextValueSourceIds: string[] = [...existingValIds]

    const ensureValueSource = (
      ref: ValueRef,
      consumerLoopId?: string,
    ): string => {
      const canonical = valueRefCanonicalKey(ref)
      if (ref.kind === 'item_field' && consumerLoopId) {
        const loopScopeKey = `${consumerLoopId}::${canonical}`
        const hit = existingByScopeKey.get(loopScopeKey)
        if (hit) {
          usedValueSourceIds.add(hit)
          return hit
        }
        const id = valueSourceNodeId(lane.index, ref, consumerLoopId)
        const created: ValueSourceNode = {
          id,
          laneIndex: lane.index,
          category: 'value_source',
          parentLoopId: consumerLoopId,
          orderIndex: nextValueSourceIds.length,
          kind: 'value_source',
          ref,
        }
        nextNodes[id] = created
        existingByScopeKey.set(loopScopeKey, id)
        nextValueSourceIds.push(id)
        usedValueSourceIds.add(id)
        return id
      }
      // For page_value / clock: prefer an explicitly pinned loop-local source if present, else lane-level.
      if (consumerLoopId) {
        const localHit = existingByScopeKey.get(
          `${consumerLoopId}::${canonical}`,
        )
        if (localHit) {
          usedValueSourceIds.add(localHit)
          return localHit
        }
      }
      const laneScopeKey = `::${canonical}`
      const hit = existingByScopeKey.get(laneScopeKey)
      if (hit) {
        usedValueSourceIds.add(hit)
        return hit
      }
      const id = valueSourceNodeId(lane.index, ref)
      const created: ValueSourceNode = {
        id,
        laneIndex: lane.index,
        category: 'value_source',
        orderIndex: nextValueSourceIds.length,
        kind: 'value_source',
        ref,
      }
      nextNodes[id] = created
      existingByScopeKey.set(laneScopeKey, id)
      nextValueSourceIds.push(id)
      usedValueSourceIds.add(id)
      return id
    }

    const allConsumers = [
      ...lane.conditionNodeIds,
      ...lane.transformNodeIds,
      ...lane.actionNodeIds,
      ...loopBodyIds,
    ]

    // First pass: materialize all required `value_source` blocks
    for (const targetId of allConsumers) {
      const consumer = nextNodes[targetId]
      if (!consumer) continue
      for (const { ref } of collectNodePortRefs(consumer)) {
        if (isValueSourceBackedRef(ref)) {
          ensureValueSource(ref, consumer.parentLoopId)
        }
      }
    }

    // Prune stale unpinned auto-materialized value sources
    const keptValueSourceIds: string[] = []
    for (const vid of nextValueSourceIds) {
      const vn = nextNodes[vid]
      if (vn?.kind !== 'value_source') continue
      if (usedValueSourceIds.has(vid) || vn.pinned) {
        nextNodes[vid] = { ...vn, orderIndex: keptValueSourceIds.length }
        keptValueSourceIds.push(vid)
      } else {
        delete nextNodes[vid]
      }
    }
    lane.valueSourceNodeIds = keptValueSourceIds

    // 2. Execution edges: Trigger(s) -> Action 0 -> Action 1 -> ...
    const isShared = triggerNodeIds.length > 1
    if (lane.actionNodeIds.length > 0) {
      const firstActionId = lane.actionNodeIds[0]
      if (nextNodes[firstActionId]) {
        for (const tid of triggerNodeIds) {
          edges.push({
            id: `exec:${tid}->${firstActionId}`,
            kind: 'exec',
            fromNodeId: tid,
            fromPortId: 'exec',
            toNodeId: firstActionId,
            toPortId: 'exec',
            disconnectable: isShared,
            insertAt: { laneIndex: lane.index, afterNodeId: tid },
          })
        }
      }
      for (let i = 0; i < lane.actionNodeIds.length - 1; i += 1) {
        const fromNodeId = lane.actionNodeIds[i]
        const toNodeId = lane.actionNodeIds[i + 1]
        if (!nextNodes[fromNodeId] || !nextNodes[toNodeId]) continue
        edges.push({
          id: `exec:${fromNodeId}->${toNodeId}`,
          kind: 'exec',
          fromNodeId,
          fromPortId: 'exec',
          toNodeId,
          toPortId: 'exec',
          disconnectable: false,
          insertAt: { laneIndex: lane.index, afterNodeId: fromNodeId },
        })
      }
    }

    // For-Each internal body execution chain
    for (const aid of lane.actionNodeIds) {
      const node = nextNodes[aid]
      if (node?.kind !== 'for_each') continue
      for (let i = 0; i < node.bodyNodeIds.length - 1; i += 1) {
        const fromNodeId = node.bodyNodeIds[i]
        const toNodeId = node.bodyNodeIds[i + 1]
        if (!nextNodes[fromNodeId] || !nextNodes[toNodeId]) continue
        edges.push({
          id: `exec:${fromNodeId}->${toNodeId}`,
          kind: 'exec',
          fromNodeId,
          fromPortId: 'exec',
          toNodeId,
          toPortId: 'exec',
          disconnectable: false,
          insertAt: {
            laneIndex: lane.index,
            parentLoopId: aid,
            afterNodeId: fromNodeId,
          },
        })
      }
    }

    // 3. Boolean guard edges: Condition / LogicGate -> LogicGate (`in:k`) & roots -> Action 0 (`gate`)
    const tempGraphForRoots: FlowGraph = {
      ...graph,
      nodes: nextNodes,
    }
    for (const gid of lane.logicGateNodeIds) {
      const gate = nextNodes[gid]
      if (gate?.kind !== 'logic_gate') continue
      gate.inputs.forEach((inId, idx) => {
        if (inId === gid || !nextNodes[inId]) return
        edges.push({
          id: `bool:${inId}->${gid}:in:${idx}`,
          kind: 'bool',
          fromNodeId: inId,
          fromPortId: 'out',
          toNodeId: gid,
          toPortId: `in:${idx}`,
          dataType: 'boolean',
          valueType: { type: 'boolean' },
          disconnectable: true,
        })
      })
    }

    const roots = laneBooleanRoots(tempGraphForRoots, lane)
    if (lane.actionNodeIds.length > 0 && nextNodes[lane.actionNodeIds[0]]) {
      const firstActionId = lane.actionNodeIds[0]
      for (const rootId of roots) {
        edges.push({
          id: `bool:${rootId}->${firstActionId}:gate`,
          kind: 'bool',
          fromNodeId: rootId,
          fromPortId: 'out',
          toNodeId: firstActionId,
          toPortId: 'gate',
          label: 'Pass',
          dataType: 'boolean',
          valueType: { type: 'boolean' },
          disconnectable: false,
        })
      }
    }

    // 4. Typed data edges: ValueSource / Transform / Call -> Consumer exact input port
    const callByAlias = new Map<string, string>()
    for (const nid of actionAndBodyIds) {
      const n = nextNodes[nid]
      if (n?.kind === 'call' && n.as.trim() !== '') {
        callByAlias.set(n.as.trim(), nid)
      }
    }

    const seenDataEdges = new Set<string>()
    for (const targetId of allConsumers) {
      const consumer = nextNodes[targetId]
      if (!consumer) continue
      for (const { portId, ref } of collectNodePortRefs(consumer)) {
        let fromNodeId: string | undefined
        let fromPortId = 'out'
        let label: string | undefined
        let valueType: DslType | undefined

        if (ref.kind === 'transform_output') {
          const tx = nextNodes[ref.nodeId]
          if (tx?.kind === 'transform' && ref.nodeId !== targetId) {
            fromNodeId = ref.nodeId
            fromPortId = 'out'
            label =
              tx.label?.trim() ||
              transformDefaultLabel(tx, values, tempGraphForRoots)
            valueType = values
              ? computeTransformOutputType(
                  tx.config,
                  tempGraphForRoots,
                  values,
                  catalog,
                )
              : tx.outputType
          }
        } else if (ref.kind === 'call_result') {
          const alias = ref.alias.trim()
          const callId = callByAlias.get(alias)
          if (callId && callId !== targetId) {
            fromNodeId = callId
            fromPortId = 'result'
            label = ref.field ? `${alias}.${ref.field}` : alias
            if (values) {
              valueType = resolveValueRefType(
                ref,
                tempGraphForRoots,
                values,
                catalog,
              )
            }
          }
        } else if (isValueSourceBackedRef(ref)) {
          const canonical = valueRefCanonicalKey(ref)
          fromNodeId =
            (consumer.parentLoopId
              ? existingByScopeKey.get(`${consumer.parentLoopId}::${canonical}`)
              : undefined) ?? existingByScopeKey.get(`::${canonical}`)
          fromPortId = 'out'
          label = valueRefLabel(ref, values, tempGraphForRoots)
          if (values) {
            valueType = resolveValueRefType(
              ref,
              tempGraphForRoots,
              values,
              catalog,
            )
          }
        }

        if (!fromNodeId || fromNodeId === targetId) continue
        const edgeId = `data:${fromNodeId}:${fromPortId}->${targetId}:${portId}`
        if (seenDataEdges.has(edgeId)) continue
        seenDataEdges.add(edgeId)
        edges.push({
          id: edgeId,
          kind: 'data',
          fromNodeId,
          fromPortId,
          toNodeId: targetId,
          toPortId: portId,
          label,
          dataType: valueType ? typeLabel(valueType) : undefined,
          valueType,
          disconnectable: true,
        })
      }
    }

    return { ...lane, scope, hasSchedule, hasPluginCall }
  })

  return { ...graph, lanes, nodes: nextNodes, edges }
}

// ---------------------------------------------------------------------------
// Construction guards & branch / node mutation helpers
// ---------------------------------------------------------------------------

/** Checks whether adding `kind` at the target position obeys every core rule by construction. */
export function canAddNodeKind(
  graph: FlowGraph,
  laneIndex: number,
  kind: AddableNodeKind,
  parentLoopId?: string,
  catalog?: PluginCatalog | null,
): { allowed: true } | { allowed: false; reason: string } {
  const lane = graph.lanes[laneIndex]
  if (!lane) return { allowed: false, reason: 'No flow branch selected' }
  if (lane.isFormula) {
    if (
      kind === 'condition' ||
      kind === 'logic_gate' ||
      kind === 'for_each' ||
      kind === 'append' ||
      kind === 'call'
    ) {
      return {
        allowed: false,
        reason:
          'Formulas hold value assignments and transforms only; convert to a triggered flow for conditions, logic gates, loops, or plugin calls',
      }
    }
  }
  if (parentLoopId) {
    if (kind === 'for_each') {
      return {
        allowed: false,
        reason: 'A For-Each loop cannot be nested inside another For-Each loop',
      }
    }
    if (kind === 'call') {
      return {
        allowed: false,
        reason: 'Plugin calls cannot run inside a For-Each loop yet',
      }
    }
    if (
      kind === 'condition' ||
      kind === 'logic_gate' ||
      kind === 'filter_rows' ||
      kind === 'column_aggregate' ||
      kind === 'math' ||
      kind === 'date_calc' ||
      kind === 'string_op'
    ) {
      return {
        allowed: false,
        reason:
          'Add conditions, gates, and transforms on the flow before the loop',
      }
    }
  }
  if (kind === 'call') {
    const triggerIds =
      lane.triggerNodeIds.length > 0
        ? lane.triggerNodeIds
        : [lane.triggerNodeId]
    const hasValueTrigger = triggerIds.some((tid) => {
      const triggerNode = graph.nodes[tid]
      return (
        triggerNode?.kind === 'trigger' &&
        triggerNode.events.some((e) => e.kind === 'value_change')
      )
    })
    if (hasValueTrigger) {
      return {
        allowed: false,
        reason: 'Plugin calls can only run on scheduled triggers (FR-AUTO-133)',
      }
    }
    const hasCommands = (catalog?.plugins ?? []).some((p) =>
      p.functions.some((f) => f.kind === 'command'),
    )
    if (catalog && !hasCommands) {
      return {
        allowed: false,
        reason: 'No installed plugins offer commands',
      }
    }
  }
  return { allowed: true }
}

/** Whether a For-Each loop's items come from `removed(…)` and are therefore read-only (`FR-AUTO-169`). */
export function isLoopReadOnly(graph: FlowGraph, loopNodeId: string): boolean {
  const loop = graph.nodes[loopNodeId]
  if (loop?.kind !== 'for_each') return false
  const checkRef = (ref: ValueRef | null | undefined): boolean => {
    if (!ref) return false
    if (ref.kind === 'page_value') return ref.of === 'removed'
    if (ref.kind === 'transform_output') {
      const tx = graph.nodes[ref.nodeId]
      if (tx?.kind === 'transform' && tx.config.kind === 'filter_rows') {
        return checkRef(tx.config.source)
      }
    }
    return false
  }
  if (loop.list.kind === 'ref') return checkRef(loop.list.ref)
  if (loop.list.kind === 'expr') return /\bof="removed"/.test(loop.list.xml)
  return false
}

/** Adds a new independent Trigger branch to a Flow graph (capped at `MAX_RULES = 16`). */
export function addLane(
  graph: FlowGraph,
  values?: ExpressionValues,
): { graph: FlowGraph; triggerNodeId: string } | null {
  if (graph.mode === 'formula' || graph.lanes.length >= MAX_RULES) return null
  const index = graph.lanes.length
  const tId = triggerNodeId(index)
  const triggerNode: TriggerNode = {
    id: tId,
    laneIndex: index,
    category: 'trigger',
    orderIndex: 0,
    kind: 'trigger',
    events: [],
  }
  const next: FlowGraph = {
    ...graph,
    lanes: [
      ...graph.lanes,
      {
        index,
        isFormula: false,
        triggerNodeId: tId,
        triggerNodeIds: [tId],
        valueSourceNodeIds: [],
        conditionNodeIds: [],
        logicGateNodeIds: [],
        transformNodeIds: [],
        actionNodeIds: [],
        scope: null,
        hasSchedule: false,
        hasPluginCall: false,
      },
    ],
    nodes: { ...graph.nodes, [tId]: triggerNode },
  }
  return { graph: finalizeGraph(next, values), triggerNodeId: tId }
}

/** Trigger-centric alias for adding a new independent Trigger branch (`+ Trigger` in bottom bar). */
export function addTriggerBranch(
  graph: FlowGraph,
  values?: ExpressionValues,
): { graph: FlowGraph; triggerNodeId: string; laneIndex: number } | null {
  const res = addLane(graph, values)
  if (!res) return null
  return { ...res, laneIndex: res.graph.lanes.length - 1 }
}

/**
 * Adds a converging Trigger block onto an existing branch, turning it into a
 * shared-trigger branch (capped at `MAX_EVENTS = 8` total events, `FR-AUTO-236`).
 */
export function addTriggerToBranch(
  graph: FlowGraph,
  laneIndex: number,
  options?: {
    event?: TriggerEvent
    values?: ExpressionValues
    catalog?: PluginCatalog | null
  },
): { graph: FlowGraph; triggerNodeId: string } | null {
  if (graph.mode === 'formula') return null
  const lane = graph.lanes[laneIndex]
  if (!lane || lane.isFormula) return null
  const existingTriggers = lane.triggerNodeIds
    .map((tid) => graph.nodes[tid])
    .filter((n): n is TriggerNode => n?.kind === 'trigger')
  const totalEvents = existingTriggers.reduce(
    (sum, t) => sum + Math.max(1, t.events.length),
    0,
  )
  if (totalEvents >= MAX_EVENTS) return null

  const newIdx = lane.triggerNodeIds.length
  const tId = triggerNodeId(laneIndex, newIdx)
  const triggerNode: TriggerNode = {
    id: tId,
    laneIndex,
    category: 'trigger',
    orderIndex: newIdx,
    kind: 'trigger',
    events: options?.event ? [options.event] : [],
  }
  const lanes = graph.lanes.map((l, idx) =>
    idx === laneIndex
      ? { ...l, triggerNodeIds: [...l.triggerNodeIds, tId] }
      : l,
  )
  const nodes = { ...graph.nodes, [tId]: triggerNode }
  return {
    graph: finalizeGraph(
      { ...graph, lanes, nodes },
      options?.values,
      options?.catalog,
    ),
    triggerNodeId: tId,
  }
}

/**
 * Removes a Trigger block: on a shared branch (`triggerNodeIds.length > 1`),
 * removes only that trigger (restoring exclusive scope if 1 remains); on a
 * single-trigger branch, removes that branch if another branch exists.
 */
function removeTriggerNode(
  graph: FlowGraph,
  targetTriggerId: string,
  values?: ExpressionValues,
): FlowGraph {
  const node = graph.nodes[targetTriggerId]
  if (node?.kind !== 'trigger') return graph
  const lane = graph.lanes[node.laneIndex]
  if (!lane) return graph
  if (lane.triggerNodeIds.length > 1) {
    const remainingIds = lane.triggerNodeIds.filter(
      (id) => id !== targetTriggerId,
    )
    const nodes = { ...graph.nodes }
    delete nodes[targetTriggerId]
    const lanes = graph.lanes.map((l, idx) =>
      idx === lane.index
        ? {
            ...l,
            triggerNodeId: remainingIds[0] ?? l.triggerNodeId,
            triggerNodeIds: remainingIds,
          }
        : l,
    )
    return reindexGraph({ ...graph, lanes, nodes }, lanes, values)
  }
  if (graph.lanes.length > 1) {
    return removeLane(graph, lane.index, values)
  }
  return graph
}

/** Converts a Formula graph into a Flow graph with an empty Trigger node (`FR-AUTO-196`). */
export function convertFormulaToRules(
  graph: FlowGraph,
  values?: ExpressionValues,
): FlowGraph {
  if (graph.mode !== 'formula') return graph
  const lane = graph.lanes[0]
  if (!lane) return { ...graph, mode: 'rules' }
  const tId = lane.triggerNodeId
  const triggerNode: TriggerNode = {
    id: tId,
    laneIndex: 0,
    category: 'trigger',
    orderIndex: 0,
    kind: 'trigger',
    events: [],
  }
  return finalizeGraph(
    {
      ...graph,
      mode: 'rules',
      lanes: [{ ...lane, isFormula: false, triggerNodeIds: [tId] }],
      nodes: { ...graph.nodes, [tId]: triggerNode },
    },
    values,
  )
}

/** Re-indexes all lanes and node IDs cleanly after structural mutations, remapping `ui.nodes`, `logic_gate.inputs`, and `transform_output` refs. */
function reindexGraph(
  graph: FlowGraph,
  laneOrder: readonly FlowLane[],
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const idMap = new Map<string, string>()
  const nextNodes: Record<string, FlowNode> = {}
  const nextLanes: FlowLane[] = []

  laneOrder.forEach((lane, newLaneIndex) => {
    const oldTriggerIds =
      lane.triggerNodeIds.length > 0
        ? lane.triggerNodeIds
        : [lane.triggerNodeId]
    const newTriggerIds = oldTriggerIds.map((oldId, j) => {
      const nextId = triggerNodeId(newLaneIndex, j)
      idMap.set(oldId, nextId)
      return nextId
    })

    const newCondIds = lane.conditionNodeIds.map((oldId, i) => {
      const nextId = conditionNodeId(newLaneIndex, i)
      idMap.set(oldId, nextId)
      return nextId
    })
    const newGateIds = (lane.logicGateNodeIds ?? []).map((oldId, i) => {
      const nextId = logicGateNodeId(newLaneIndex, i)
      idMap.set(oldId, nextId)
      return nextId
    })
    const newTxIds = lane.transformNodeIds.map((oldId, i) => {
      const nextId = transformNodeId(newLaneIndex, i)
      idMap.set(oldId, nextId)
      return nextId
    })
    const newActIds = lane.actionNodeIds.map((oldId, i) => {
      const nextId = actionNodeId(newLaneIndex, i)
      idMap.set(oldId, nextId)
      const act = graph.nodes[oldId]
      if (act?.kind === 'for_each') {
        act.bodyNodeIds.forEach((bodyOldId, b) => {
          idMap.set(bodyOldId, loopBodyNodeId(newLaneIndex, i, b))
        })
      }
      return nextId
    })

    const newValIds = (lane.valueSourceNodeIds ?? [])
      .map((oldId) => {
        const vn = graph.nodes[oldId]
        if (vn?.kind !== 'value_source') return null
        const newParentLoopId = vn.parentLoopId
          ? (idMap.get(vn.parentLoopId) ?? vn.parentLoopId)
          : undefined
        const nextId = valueSourceNodeId(newLaneIndex, vn.ref, newParentLoopId)
        idMap.set(oldId, nextId)
        return nextId
      })
      .filter((id): id is string => id !== null)

    nextLanes.push({
      ...lane,
      index: newLaneIndex,
      triggerNodeId: newTriggerIds[0] ?? triggerNodeId(newLaneIndex),
      triggerNodeIds: newTriggerIds,
      valueSourceNodeIds: newValIds,
      conditionNodeIds: newCondIds,
      logicGateNodeIds: newGateIds,
      transformNodeIds: newTxIds,
      actionNodeIds: newActIds,
    })
  })

  const remapRef = (ref: ValueRef): ValueRef =>
    ref.kind === 'transform_output'
      ? {
          kind: 'transform_output',
          nodeId: idMap.get(ref.nodeId) ?? ref.nodeId,
        }
      : ref

  const remapSlot = (slot: SlotValue): SlotValue => {
    if (slot.kind === 'ref') return { kind: 'ref', ref: remapRef(slot.ref) }
    if (slot.kind === 'template') {
      return {
        kind: 'template',
        segments: slot.segments.map((seg) =>
          seg.kind === 'ref' ? { kind: 'ref', ref: remapRef(seg.ref) } : seg,
        ),
      }
    }
    if (slot.kind === 'conditional') {
      return {
        kind: 'conditional',
        condition: remapGroup(slot.condition),
        whenTrue: remapSlot(slot.whenTrue),
        whenFalse: remapSlot(slot.whenFalse),
      }
    }
    return slot
  }

  const remapRow = (row: ConditionRow): ConditionRow =>
    row.kind === 'compare'
      ? { ...row, left: remapSlot(row.left), right: remapSlot(row.right) }
      : row

  const remapGroup = (group: ConditionGroup): ConditionGroup => ({
    ...group,
    rows: group.rows.map(remapRow),
  })

  const remapNode = (
    oldNode: FlowNode,
    newId: string,
    newLaneIndex: number,
    orderIndex: number,
    parentLoopId?: string,
  ): FlowNode => {
    const base = {
      ...oldNode,
      id: newId,
      laneIndex: newLaneIndex,
      orderIndex,
      ...(parentLoopId ? { parentLoopId } : { parentLoopId: undefined }),
    }
    switch (oldNode.kind) {
      case 'value_source':
        return {
          ...base,
          kind: 'value_source',
          ref: remapRef(oldNode.ref),
          ...(oldNode.pinned ? { pinned: true } : {}),
        }
      case 'condition':
        return { ...base, kind: 'condition', row: remapRow(oldNode.row) }
      case 'logic_gate':
        return {
          ...base,
          kind: 'logic_gate',
          op: oldNode.op,
          inputs: oldNode.inputs.map((id) => idMap.get(id) ?? id),
        }
      case 'transform': {
        const cfg = oldNode.config
        let nextCfg: TransformConfig = cfg
        if (cfg.kind === 'filter_rows') {
          nextCfg = {
            ...cfg,
            source: cfg.source ? remapRef(cfg.source) : null,
            predicate: remapGroup(cfg.predicate),
          }
        } else if (cfg.kind === 'column_aggregate') {
          nextCfg = {
            ...cfg,
            source: cfg.source ? remapRef(cfg.source) : null,
          }
        } else if (cfg.kind === 'math') {
          nextCfg = {
            ...cfg,
            left: remapSlot(cfg.left),
            right: cfg.right ? remapSlot(cfg.right) : undefined,
            min: cfg.min ? remapSlot(cfg.min) : undefined,
            max: cfg.max ? remapSlot(cfg.max) : undefined,
          }
        } else if (cfg.kind === 'date_calc') {
          nextCfg = {
            ...cfg,
            base: remapSlot(cfg.base),
            amount: cfg.amount ? remapSlot(cfg.amount) : undefined,
          }
        } else if (cfg.kind === 'string_op') {
          nextCfg = {
            ...cfg,
            input: remapSlot(cfg.input),
          }
        }
        return {
          ...base,
          kind: 'transform',
          config: nextCfg,
          outputType: oldNode.outputType,
        }
      }
      case 'for_each':
        return {
          ...base,
          kind: 'for_each',
          list: remapSlot(oldNode.list),
          item: oldNode.item,
          bodyNodeIds: oldNode.bodyNodeIds.map((bid) => idMap.get(bid) ?? bid),
        }
      case 'set':
        return {
          ...base,
          kind: 'set',
          target: oldNode.target,
          value: remapSlot(oldNode.value),
        }
      case 'append':
        return {
          ...base,
          kind: 'append',
          target: oldNode.target,
          value: remapSlot(oldNode.value),
        }
      case 'call':
        return {
          ...base,
          kind: 'call',
          pluginAlias: oldNode.pluginAlias,
          functionName: oldNode.functionName,
          args: oldNode.args.map(remapSlot),
          as: oldNode.as,
          rawXml: oldNode.rawXml,
        }
      default:
        return base as FlowNode
    }
  }

  laneOrder.forEach((lane, newLaneIndex) => {
    const oldTriggerIds =
      lane.triggerNodeIds.length > 0
        ? lane.triggerNodeIds
        : [lane.triggerNodeId]
    oldTriggerIds.forEach((oldId, j) => {
      const tOld = graph.nodes[oldId]
      const triggerNewId = idMap.get(oldId)
      if (tOld && triggerNewId) {
        nextNodes[triggerNewId] = remapNode(tOld, triggerNewId, newLaneIndex, j)
      }
    })
    ;(lane.valueSourceNodeIds ?? []).forEach((oldId, i) => {
      const vn = graph.nodes[oldId]
      const newId = idMap.get(oldId)
      if (vn?.kind === 'value_source' && newId) {
        const mappedLoop = vn.parentLoopId
          ? (idMap.get(vn.parentLoopId) ?? vn.parentLoopId)
          : undefined
        nextNodes[newId] = remapNode(vn, newId, newLaneIndex, i, mappedLoop)
      }
    })
    lane.conditionNodeIds.forEach((oldId, i) => {
      const n = graph.nodes[oldId]
      const newId = idMap.get(oldId)
      if (n && newId) {
        nextNodes[newId] = remapNode(n, newId, newLaneIndex, i)
      }
    })
    ;(lane.logicGateNodeIds ?? []).forEach((oldId, i) => {
      const n = graph.nodes[oldId]
      const newId = idMap.get(oldId)
      if (n && newId) {
        nextNodes[newId] = remapNode(n, newId, newLaneIndex, i)
      }
    })
    lane.transformNodeIds.forEach((oldId, i) => {
      const n = graph.nodes[oldId]
      const newId = idMap.get(oldId)
      if (n && newId) {
        nextNodes[newId] = remapNode(n, newId, newLaneIndex, i)
      }
    })
    lane.actionNodeIds.forEach((oldId, i) => {
      const n = graph.nodes[oldId]
      const newId = idMap.get(oldId)
      if (!n || !newId) return
      nextNodes[newId] = remapNode(n, newId, newLaneIndex, i)
      if (n.kind === 'for_each') {
        n.bodyNodeIds.forEach((bodyOldId, b) => {
          const bn = graph.nodes[bodyOldId]
          const bodyNewId = idMap.get(bodyOldId)
          if (!bn || !bodyNewId) return
          nextNodes[bodyNewId] = remapNode(
            bn,
            bodyNewId,
            newLaneIndex,
            b,
            newId,
          )
        })
      }
    })
  })

  const remappedUi: Record<string, NodePosition> = {}
  for (const [oldId, pos] of Object.entries(graph.ui.nodes)) {
    const nextId = idMap.get(oldId)
    if (nextId) remappedUi[nextId] = pos
  }

  return finalizeGraph(
    {
      ...graph,
      lanes: nextLanes,
      nodes: nextNodes,
      ui: { nodes: remappedUi },
    },
    values,
    catalog,
  )
}

/** Removes a branch by index and re-indexes remaining branches & `ui.nodes`. */
export function removeLane(
  graph: FlowGraph,
  laneIndex: number,
  values?: ExpressionValues,
): FlowGraph {
  const remaining = graph.lanes.filter((_, i) => i !== laneIndex)
  return reindexGraph(graph, remaining, values)
}

/** Moves a branch up or down, preserving dragged positions with it. */
export function moveLane(
  graph: FlowGraph,
  fromIndex: number,
  toIndex: number,
  values?: ExpressionValues,
): FlowGraph {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= graph.lanes.length ||
    toIndex >= graph.lanes.length ||
    fromIndex === toIndex
  ) {
    return graph
  }
  const ordered = [...graph.lanes]
  const [moved] = ordered.splice(fromIndex, 1)
  ordered.splice(toIndex, 0, moved)
  return reindexGraph(graph, ordered, values)
}

/** Explicitly adds (or pins an existing) `ValueSourceNode` on the left of a branch or For-Each container. */
export function addValueSourceNode(
  graph: FlowGraph,
  laneIndex: number,
  ref: ValueRef,
  parentLoopIdOrOptions?:
    | string
    | {
        parentLoopId?: string
        values?: ExpressionValues
        catalog?: PluginCatalog | null
      },
): { graph: FlowGraph; nodeId: string } | null {
  const lane = graph.lanes[laneIndex]
  if (!lane) return null
  const opts =
    typeof parentLoopIdOrOptions === 'string'
      ? { parentLoopId: parentLoopIdOrOptions }
      : (parentLoopIdOrOptions ?? {})
  const parentLoopId = opts.parentLoopId
  if (parentLoopId && graph.nodes[parentLoopId]?.kind !== 'for_each') {
    return null
  }
  const canonical = valueRefCanonicalKey(ref)
  const existingId = lane.valueSourceNodeIds.find((vid) => {
    const vn = graph.nodes[vid]
    return (
      vn?.kind === 'value_source' &&
      (vn.parentLoopId ?? undefined) === parentLoopId &&
      valueRefCanonicalKey(vn.ref) === canonical
    )
  })
  if (existingId) {
    const existing = graph.nodes[existingId] as ValueSourceNode
    const nodes = {
      ...graph.nodes,
      [existingId]: { ...existing, pinned: true },
    }
    return {
      graph: finalizeGraph({ ...graph, nodes }, opts.values, opts.catalog),
      nodeId: existingId,
    }
  }

  const id = valueSourceNodeId(laneIndex, ref, parentLoopId)
  const created: ValueSourceNode = {
    id,
    laneIndex,
    category: 'value_source',
    ...(parentLoopId ? { parentLoopId } : {}),
    orderIndex: lane.valueSourceNodeIds.length,
    kind: 'value_source',
    ref,
    pinned: true,
  }
  const nodes = { ...graph.nodes, [id]: created }
  const lanes = graph.lanes.map((l, idx) =>
    idx === laneIndex
      ? { ...l, valueSourceNodeIds: [...l.valueSourceNodeIds, id] }
      : l,
  )
  return {
    graph: finalizeGraph({ ...graph, lanes, nodes }, opts.values, opts.catalog),
    nodeId: id,
  }
}

/**
 * Adds a new atomic `ConditionNode` to a branch. When the branch already has a
 * condition/gate, automatically connects it into a `Match All (AND)` (or chosen
 * combinator) `LogicGateNode` unless `autoGate: false`.
 */
export function addConditionToLane(
  graph: FlowGraph,
  laneIndex: number,
  options?: {
    row?: ConditionRow
    combinator?: 'and' | 'or'
    autoGate?: boolean
    values?: ExpressionValues
    catalog?: PluginCatalog | null
  },
): { graph: FlowGraph; nodeId: string; gateNodeId?: string } | null {
  const check = canAddNodeKind(
    graph,
    laneIndex,
    'condition',
    undefined,
    options?.catalog,
  )
  if (!check.allowed) return null
  const lane = graph.lanes[laneIndex]
  if (!lane) return null

  const nodes: Record<string, FlowNode> = { ...graph.nodes }
  const lanes = graph.lanes.map((l) => ({
    ...l,
    triggerNodeIds: [...l.triggerNodeIds],
    valueSourceNodeIds: [...l.valueSourceNodeIds],
    conditionNodeIds: [...l.conditionNodeIds],
    logicGateNodeIds: [...l.logicGateNodeIds],
    transformNodeIds: [...l.transformNodeIds],
    actionNodeIds: [...l.actionNodeIds],
  }))
  const targetLane = lanes[laneIndex]
  const existingRoots = laneBooleanRoots(graph, lane)

  const tempCondId = `__new_cond_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const createdCond: ConditionNode = {
    id: tempCondId,
    laneIndex,
    category: 'condition',
    orderIndex: targetLane.conditionNodeIds.length,
    kind: 'condition',
    row: options?.row ?? createEmptyConditionRow(0),
  }
  nodes[tempCondId] = createdCond
  targetLane.conditionNodeIds.push(tempCondId)

  let trackedGateTempId: string | undefined
  const shouldAutoGate = options?.autoGate !== false
  if (shouldAutoGate && existingRoots.length > 0) {
    const combinator = options?.combinator ?? 'and'
    if (existingRoots.length === 1) {
      const onlyRoot = nodes[existingRoots[0]]
      if (
        onlyRoot?.kind === 'logic_gate' &&
        (onlyRoot.op === 'and' || onlyRoot.op === 'or') &&
        (!options?.combinator || onlyRoot.op === options.combinator)
      ) {
        nodes[onlyRoot.id] = {
          ...onlyRoot,
          inputs: [...onlyRoot.inputs, tempCondId],
        }
        trackedGateTempId = onlyRoot.id
      } else {
        const tempGateId = `__new_gate_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
        nodes[tempGateId] = {
          id: tempGateId,
          laneIndex,
          category: 'logic_gate',
          orderIndex: targetLane.logicGateNodeIds.length,
          kind: 'logic_gate',
          op: combinator,
          inputs: [existingRoots[0], tempCondId],
        }
        targetLane.logicGateNodeIds.push(tempGateId)
        trackedGateTempId = tempGateId
      }
    } else {
      const tempGateId = `__new_gate_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      nodes[tempGateId] = {
        id: tempGateId,
        laneIndex,
        category: 'logic_gate',
        orderIndex: targetLane.logicGateNodeIds.length,
        kind: 'logic_gate',
        op: combinator,
        inputs: [...existingRoots, tempCondId],
      }
      targetLane.logicGateNodeIds.push(tempGateId)
      trackedGateTempId = tempGateId
    }
  }

  const reindexed = reindexGraph(
    { ...graph, lanes, nodes },
    lanes,
    options?.values,
    options?.catalog,
  )
  const finalLane = reindexed.lanes[laneIndex]
  const condPos = targetLane.conditionNodeIds.indexOf(tempCondId)
  const finalCondId = finalLane.conditionNodeIds[condPos] ?? tempCondId
  let finalGateId: string | undefined
  if (trackedGateTempId) {
    const gatePos = targetLane.logicGateNodeIds.indexOf(trackedGateTempId)
    finalGateId = finalLane.logicGateNodeIds[gatePos]
  }
  return { graph: reindexed, nodeId: finalCondId, gateNodeId: finalGateId }
}

/**
 * Combines top-level boolean guard roots (or explicit `inputIds`) under a new
 * `LogicGateNode` (`AND`, `OR`, or `NOT`).
 */
export function combineWithGate(
  graph: FlowGraph,
  laneIndex: number,
  op: LogicGateOp,
  options?: {
    inputIds?: readonly string[]
    values?: ExpressionValues
    catalog?: PluginCatalog | null
  },
): { graph: FlowGraph; nodeId: string } | null {
  const check = canAddNodeKind(
    graph,
    laneIndex,
    'logic_gate',
    undefined,
    options?.catalog,
  )
  if (!check.allowed) return null
  const lane = graph.lanes[laneIndex]
  if (!lane) return null

  const defaultInputs = laneBooleanRoots(graph, lane)
  const chosenInputs = (options?.inputIds ?? defaultInputs).filter((id) => {
    const n = graph.nodes[id]
    return (
      n &&
      n.laneIndex === laneIndex &&
      (n.kind === 'condition' || n.kind === 'logic_gate')
    )
  })
  const inputs = op === 'not' ? chosenInputs.slice(0, 1) : chosenInputs

  const nodes: Record<string, FlowNode> = { ...graph.nodes }
  const lanes = graph.lanes.map((l) => ({
    ...l,
    triggerNodeIds: [...l.triggerNodeIds],
    valueSourceNodeIds: [...l.valueSourceNodeIds],
    conditionNodeIds: [...l.conditionNodeIds],
    logicGateNodeIds: [...l.logicGateNodeIds],
    transformNodeIds: [...l.transformNodeIds],
    actionNodeIds: [...l.actionNodeIds],
  }))
  const targetLane = lanes[laneIndex]
  const tempGateId = `__new_gate_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  nodes[tempGateId] = {
    id: tempGateId,
    laneIndex,
    category: 'logic_gate',
    orderIndex: targetLane.logicGateNodeIds.length,
    kind: 'logic_gate',
    op,
    inputs,
  }
  targetLane.logicGateNodeIds.push(tempGateId)

  const reindexed = reindexGraph(
    { ...graph, lanes, nodes },
    lanes,
    options?.values,
    options?.catalog,
  )
  const finalLane = reindexed.lanes[laneIndex]
  const pos = targetLane.logicGateNodeIds.indexOf(tempGateId)
  return {
    graph: reindexed,
    nodeId: finalLane.logicGateNodeIds[pos] ?? tempGateId,
  }
}

/** 1-click toggle between `Match All (AND)`, `Match Any (OR)`, and `NOT` on a `LogicGateNode`. */
export function setLogicGateOp(
  graph: FlowGraph,
  nodeId: string,
  op: LogicGateOp,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  return updateNode(
    graph,
    nodeId,
    (node) => {
      if (node.kind !== 'logic_gate') return node
      const nextInputs =
        op === 'not' && node.inputs.length > 1 ? [node.inputs[0]] : node.inputs
      return { ...node, op, inputs: nextInputs }
    },
    values,
    catalog,
  )
}

/** Adds a new typed node to a branch (or inside a For-Each loop container). */
export function addNodeToLane(
  graph: FlowGraph,
  laneIndex: number,
  kind: AddableNodeKind,
  options?: {
    parentLoopId?: string
    afterNodeId?: string
    values?: ExpressionValues
    catalog?: PluginCatalog | null
    /** Initial `ValueRef` when `kind === 'value_source'`. */
    ref?: ValueRef
    /** Initial operator when `kind === 'logic_gate'`. */
    gateOp?: LogicGateOp
    /** Whether adding a 2nd condition automatically introduces an `AND` gate (default `true`). */
    autoGate?: boolean
  },
): { graph: FlowGraph; nodeId: string } | null {
  if (kind === 'value_source') {
    const ref: ValueRef = options?.ref ?? { kind: 'clock', which: 'today' }
    return addValueSourceNode(graph, laneIndex, ref, {
      parentLoopId: options?.parentLoopId,
      values: options?.values,
      catalog: options?.catalog,
    })
  }
  if (kind === 'condition') {
    const res = addConditionToLane(graph, laneIndex, {
      autoGate: options?.autoGate,
      values: options?.values,
      catalog: options?.catalog,
    })
    return res ? { graph: res.graph, nodeId: res.nodeId } : null
  }
  if (kind === 'logic_gate') {
    return combineWithGate(graph, laneIndex, options?.gateOp ?? 'and', {
      values: options?.values,
      catalog: options?.catalog,
    })
  }

  const check = canAddNodeKind(
    graph,
    laneIndex,
    kind,
    options?.parentLoopId,
    options?.catalog,
  )
  if (!check.allowed) return null
  const lane = graph.lanes[laneIndex]
  if (!lane) return null

  const nodes = { ...graph.nodes }
  const lanes = graph.lanes.map((l) => ({
    ...l,
    triggerNodeIds: [...l.triggerNodeIds],
    valueSourceNodeIds: [...l.valueSourceNodeIds],
    conditionNodeIds: [...l.conditionNodeIds],
    logicGateNodeIds: [...l.logicGateNodeIds],
    transformNodeIds: [...l.transformNodeIds],
    actionNodeIds: [...l.actionNodeIds],
  }))
  const targetLane = lanes[laneIndex]
  const tempId = `__new_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

  let created: FlowNode
  if (
    kind === 'filter_rows' ||
    kind === 'column_aggregate' ||
    kind === 'math' ||
    kind === 'date_calc' ||
    kind === 'string_op'
  ) {
    const config: TransformConfig =
      kind === 'filter_rows'
        ? {
            kind: 'filter_rows',
            source: null,
            itemName: 'row',
            predicate: createEmptyConditionGroup(),
          }
        : kind === 'column_aggregate'
          ? {
              kind: 'column_aggregate',
              source: null,
              op: 'sum',
            }
          : kind === 'math'
            ? {
                kind: 'math',
                op: 'add',
                left: { kind: 'empty' },
                right: { kind: 'empty' },
              }
            : kind === 'date_calc'
              ? {
                  kind: 'date_calc',
                  op: 'add_days',
                  base: {
                    kind: 'ref',
                    ref: { kind: 'clock', which: 'today' },
                  },
                  amount: { kind: 'literal', valueType: 'integer', value: 1 },
                }
              : {
                  kind: 'string_op',
                  op: 'trim',
                  input: { kind: 'empty' },
                }
    created = {
      id: tempId,
      laneIndex,
      category: 'transform',
      orderIndex: targetLane.transformNodeIds.length,
      kind: 'transform',
      config,
      outputType:
        kind === 'string_op'
          ? { type: 'string' }
          : kind === 'date_calc'
            ? { type: 'time' }
            : { type: 'any' },
    }
    targetLane.transformNodeIds.push(tempId)
  } else {
    const parentLoopId = options?.parentLoopId
    if (kind === 'for_each') {
      created = {
        id: tempId,
        laneIndex,
        category: 'for_each',
        orderIndex: targetLane.actionNodeIds.length,
        kind: 'for_each',
        list: { kind: 'empty' },
        item: 'item',
        bodyNodeIds: [],
      }
    } else if (kind === 'call') {
      const firstPlugin = options?.catalog?.plugins.find((p) =>
        p.functions.some((f) => f.kind === 'command'),
      )
      const firstFn = firstPlugin?.functions.find((f) => f.kind === 'command')
      created = {
        id: tempId,
        laneIndex,
        category: 'plugin',
        parentLoopId,
        orderIndex: 0,
        kind: 'call',
        pluginAlias: firstPlugin?.alias ?? '',
        functionName: firstFn?.name ?? '',
        args: (firstFn?.params ?? []).map(() => ({ kind: 'empty' as const })),
        as: '',
      }
    } else {
      created = {
        id: tempId,
        laneIndex,
        category: 'action',
        parentLoopId,
        orderIndex: 0,
        kind,
        target: null,
        value: { kind: 'empty' },
      }
    }
    if (parentLoopId) {
      const loop = nodes[parentLoopId]
      if (loop?.kind !== 'for_each') return null
      const bodyIds = [...loop.bodyNodeIds]
      const idx = options?.afterNodeId
        ? bodyIds.indexOf(options.afterNodeId)
        : -1
      if (idx >= 0) bodyIds.splice(idx + 1, 0, tempId)
      else bodyIds.push(tempId)
      nodes[parentLoopId] = { ...loop, bodyNodeIds: bodyIds }
    } else {
      const isTriggerAfter =
        options?.afterNodeId !== undefined &&
        targetLane.triggerNodeIds.includes(options.afterNodeId)
      const idx = options?.afterNodeId
        ? targetLane.actionNodeIds.indexOf(options.afterNodeId)
        : -1
      if (isTriggerAfter) targetLane.actionNodeIds.unshift(tempId)
      else if (idx >= 0) targetLane.actionNodeIds.splice(idx + 1, 0, tempId)
      else targetLane.actionNodeIds.push(tempId)
    }
  }

  nodes[tempId] = created
  const draftGraph: FlowGraph = { ...graph, lanes, nodes }
  const reindexed = reindexGraph(
    draftGraph,
    lanes,
    options?.values,
    options?.catalog,
  )
  const finalLane = reindexed.lanes[laneIndex]
  let finalId = tempId
  if (
    kind === 'filter_rows' ||
    kind === 'column_aggregate' ||
    kind === 'math' ||
    kind === 'date_calc' ||
    kind === 'string_op'
  ) {
    const pos = targetLane.transformNodeIds.indexOf(tempId)
    finalId = finalLane.transformNodeIds[pos] ?? finalId
  } else if (options?.parentLoopId) {
    const loopPos = targetLane.actionNodeIds.indexOf(options.parentLoopId)
    const loopNode = reindexed.nodes[finalLane.actionNodeIds[loopPos]]
    const oldLoop = nodes[options.parentLoopId] as ForEachNode
    const bodyPos = oldLoop.bodyNodeIds.indexOf(tempId)
    if (loopNode?.kind === 'for_each') {
      finalId = loopNode.bodyNodeIds[bodyPos] ?? finalId
    }
  } else {
    const pos = targetLane.actionNodeIds.indexOf(tempId)
    finalId = finalLane.actionNodeIds[pos] ?? finalId
  }
  return { graph: reindexed, nodeId: finalId }
}

/** Updates one node immutably, recomputing transform output types and graph edges. */
export function updateNode(
  graph: FlowGraph,
  nodeId: string,
  updater: (node: FlowNode) => FlowNode,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const existing = graph.nodes[nodeId]
  if (!existing) return graph
  let updated = updater(existing)
  const nextNodes = { ...graph.nodes, [nodeId]: updated }
  const interim: FlowGraph = { ...graph, nodes: nextNodes }
  if (updated.kind === 'transform' && values) {
    updated = {
      ...updated,
      outputType: computeTransformOutputType(
        updated.config,
        interim,
        values,
        catalog,
      ),
    }
    nextNodes[nodeId] = updated
  }
  if (values) {
    const lane = graph.lanes[existing.laneIndex]
    if (lane) {
      for (const txId of lane.transformNodeIds) {
        const tx = nextNodes[txId]
        if (tx?.kind === 'transform') {
          nextNodes[txId] = {
            ...tx,
            outputType: computeTransformOutputType(
              tx.config,
              { ...interim, nodes: nextNodes },
              values,
              catalog,
            ),
          }
        }
      }
    }
  }
  return finalizeGraph({ ...graph, nodes: nextNodes }, values, catalog)
}

/**
 * Removes a node cleanly:
 * - Removing a `trigger` removes it from a shared branch or removes its branch (`removeTriggerNode`).
 * - Removing a `value_source` scrubs all slots reading that ref in its branch/loop so it doesn't re-materialize.
 * - Removing a `condition` / `logic_gate` detaches it from downstream `logic_gate.inputs`.
 * - Removing a `transform` scrubs dangling `transform_output` refs.
 * - Removing a `for_each` removes its body actions and loop-local value sources.
 */
export function removeNode(
  graph: FlowGraph,
  nodeId: string,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const node = graph.nodes[nodeId]
  if (!node || node.kind === 'formula_source') {
    return graph
  }
  if (node.kind === 'trigger') {
    return removeTriggerNode(graph, nodeId, values)
  }

  const removedValKey =
    node.kind === 'value_source' ? valueRefCanonicalKey(node.ref) : null
  const removedValLoopId =
    node.kind === 'value_source' ? node.parentLoopId : undefined
  const removedLane = node.laneIndex

  const matchesRemovedRef = (
    ref: ValueRef | null | undefined,
    ownerLane: number,
    ownerLoopId?: string,
  ): boolean => {
    if (!ref) return false
    if (ref.kind === 'transform_output' && ref.nodeId === nodeId) return true
    if (removedValKey !== null && ownerLane === removedLane) {
      if (removedValLoopId && ownerLoopId !== removedValLoopId) return false
      return valueRefCanonicalKey(ref) === removedValKey
    }
    return false
  }

  const scrubSlot = (
    slot: SlotValue,
    ownerLane: number,
    ownerLoopId?: string,
  ): SlotValue => {
    if (
      slot.kind === 'ref' &&
      matchesRemovedRef(slot.ref, ownerLane, ownerLoopId)
    ) {
      return { kind: 'empty' }
    }
    if (slot.kind === 'template') {
      return {
        kind: 'template',
        segments: slot.segments.filter(
          (seg) =>
            !(
              seg.kind === 'ref' &&
              matchesRemovedRef(seg.ref, ownerLane, ownerLoopId)
            ),
        ),
      }
    }
    if (slot.kind === 'conditional') {
      return {
        kind: 'conditional',
        condition: scrubGroup(slot.condition, ownerLane, ownerLoopId),
        whenTrue: scrubSlot(slot.whenTrue, ownerLane, ownerLoopId),
        whenFalse: scrubSlot(slot.whenFalse, ownerLane, ownerLoopId),
      }
    }
    return slot
  }
  const scrubRow = (
    row: ConditionRow,
    ownerLane: number,
    ownerLoopId?: string,
  ): ConditionRow =>
    row.kind === 'compare'
      ? {
          ...row,
          left: scrubSlot(row.left, ownerLane, ownerLoopId),
          right: scrubSlot(row.right, ownerLane, ownerLoopId),
        }
      : row
  const scrubGroup = (
    group: ConditionGroup,
    ownerLane: number,
    ownerLoopId?: string,
  ): ConditionGroup => ({
    ...group,
    rows: group.rows.map((row) => scrubRow(row, ownerLane, ownerLoopId)),
  })

  const nodes: Record<string, FlowNode> = {}
  const removedIds = new Set<string>([nodeId])
  if (node.kind === 'for_each') {
    for (const bid of node.bodyNodeIds) removedIds.add(bid)
    for (const [id, entry] of Object.entries(graph.nodes)) {
      if (entry.kind === 'value_source' && entry.parentLoopId === nodeId) {
        removedIds.add(id)
      }
    }
  }

  for (const [id, entry] of Object.entries(graph.nodes)) {
    if (removedIds.has(id)) continue
    if (entry.kind === 'condition') {
      nodes[id] = {
        ...entry,
        row: scrubRow(entry.row, entry.laneIndex, entry.parentLoopId),
      }
    } else if (entry.kind === 'logic_gate') {
      nodes[id] = {
        ...entry,
        inputs: entry.inputs.filter((inId) => !removedIds.has(inId)),
      }
    } else if (entry.kind === 'transform') {
      const cfg = entry.config
      let nextCfg = cfg
      if (cfg.kind === 'filter_rows') {
        nextCfg = {
          ...cfg,
          source: matchesRemovedRef(
            cfg.source,
            entry.laneIndex,
            entry.parentLoopId,
          )
            ? null
            : cfg.source,
          predicate: scrubGroup(
            cfg.predicate,
            entry.laneIndex,
            entry.parentLoopId,
          ),
        }
      } else if (cfg.kind === 'column_aggregate') {
        nextCfg = {
          ...cfg,
          source: matchesRemovedRef(
            cfg.source,
            entry.laneIndex,
            entry.parentLoopId,
          )
            ? null
            : cfg.source,
        }
      } else if (cfg.kind === 'math') {
        nextCfg = {
          ...cfg,
          left: scrubSlot(cfg.left, entry.laneIndex, entry.parentLoopId),
          right: cfg.right
            ? scrubSlot(cfg.right, entry.laneIndex, entry.parentLoopId)
            : undefined,
          min: cfg.min
            ? scrubSlot(cfg.min, entry.laneIndex, entry.parentLoopId)
            : undefined,
          max: cfg.max
            ? scrubSlot(cfg.max, entry.laneIndex, entry.parentLoopId)
            : undefined,
        }
      } else if (cfg.kind === 'date_calc') {
        nextCfg = {
          ...cfg,
          base: scrubSlot(cfg.base, entry.laneIndex, entry.parentLoopId),
          amount: cfg.amount
            ? scrubSlot(cfg.amount, entry.laneIndex, entry.parentLoopId)
            : undefined,
        }
      } else if (cfg.kind === 'string_op') {
        nextCfg = {
          ...cfg,
          input: scrubSlot(cfg.input, entry.laneIndex, entry.parentLoopId),
        }
      }
      nodes[id] = { ...entry, config: nextCfg }
    } else if (entry.kind === 'for_each') {
      nodes[id] = {
        ...entry,
        list: scrubSlot(entry.list, entry.laneIndex, entry.parentLoopId),
        bodyNodeIds: entry.bodyNodeIds.filter((bid) => !removedIds.has(bid)),
      }
    } else if (entry.kind === 'set' || entry.kind === 'append') {
      nodes[id] = {
        ...entry,
        value: scrubSlot(entry.value, entry.laneIndex, entry.parentLoopId),
      }
    } else if (entry.kind === 'call') {
      nodes[id] = {
        ...entry,
        args: entry.args.map((arg) =>
          scrubSlot(arg, entry.laneIndex, entry.parentLoopId),
        ),
      }
    } else {
      nodes[id] = entry
    }
  }

  const lanes = graph.lanes.map((lane) => ({
    ...lane,
    valueSourceNodeIds: lane.valueSourceNodeIds.filter(
      (id) => !removedIds.has(id),
    ),
    conditionNodeIds: lane.conditionNodeIds.filter((id) => !removedIds.has(id)),
    logicGateNodeIds: lane.logicGateNodeIds.filter((id) => !removedIds.has(id)),
    transformNodeIds: lane.transformNodeIds.filter((id) => !removedIds.has(id)),
    actionNodeIds: lane.actionNodeIds.filter((id) => !removedIds.has(id)),
  }))

  return reindexGraph({ ...graph, lanes, nodes }, lanes, values, catalog)
}

/** Moves an action up/down within its branch or loop body. */
export function moveActionNode(
  graph: FlowGraph,
  nodeId: string,
  direction: -1 | 1,
  values?: ExpressionValues,
): FlowGraph {
  const node = graph.nodes[nodeId]
  if (!node) return graph
  const lane = graph.lanes[node.laneIndex]
  if (!lane) return graph
  if (node.parentLoopId) {
    const loop = graph.nodes[node.parentLoopId]
    if (loop?.kind !== 'for_each') return graph
    const idx = loop.bodyNodeIds.indexOf(nodeId)
    const nextIdx = idx + direction
    if (idx < 0 || nextIdx < 0 || nextIdx >= loop.bodyNodeIds.length) {
      return graph
    }
    const body = [...loop.bodyNodeIds]
    ;[body[idx], body[nextIdx]] = [body[nextIdx], body[idx]]
    const nodes = { ...graph.nodes, [loop.id]: { ...loop, bodyNodeIds: body } }
    return reindexGraph({ ...graph, nodes }, graph.lanes, values)
  }
  const idx = lane.actionNodeIds.indexOf(nodeId)
  const nextIdx = idx + direction
  if (idx < 0 || nextIdx < 0 || nextIdx >= lane.actionNodeIds.length) {
    return graph
  }
  const actionIds = [...lane.actionNodeIds]
  ;[actionIds[idx], actionIds[nextIdx]] = [actionIds[nextIdx], actionIds[idx]]
  const lanes = graph.lanes.map((l, i) =>
    i === lane.index ? { ...l, actionNodeIds: actionIds } : l,
  )
  return reindexGraph({ ...graph, lanes }, lanes, values)
}

/** Persists a manual node position on the graph's CRDT `ui` map (clamped & finite). */
export function setNodePosition(
  graph: FlowGraph,
  nodeId: string,
  pos: NodePosition,
): FlowGraph {
  if (!graph.nodes[nodeId]) return graph
  const clamp = (n: number): number => {
    const bounded = Math.max(MIN_UI_COORD, Math.min(MAX_UI_COORD, n))
    const rounded = Math.round(bounded * 10) / 10
    return Object.is(rounded, -0) ? 0 : rounded
  }
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return graph
  const nextUi = sanitizeFlowUi({
    nodes: {
      ...graph.ui.nodes,
      [nodeId]: { x: clamp(pos.x), y: clamp(pos.y) },
    },
  }) ?? { nodes: {} }
  return { ...graph, ui: nextUi }
}

/** Clears manual node coordinates so deterministic auto-layout snaps everything tidy. */
export function tidyFlowLayout(graph: FlowGraph): FlowGraph {
  return { ...graph, ui: { nodes: {} } }
}

// ---------------------------------------------------------------------------
// Interactive Port Wiring API (`canConnectPorts`, `connectPorts`,
// `connectNodes`, `disconnectEdge`)
// ---------------------------------------------------------------------------

function isNodeUpstreamOf(
  graph: FlowGraph,
  candidateAncestorId: string,
  nodeId: string,
): boolean {
  const seen = new Set<string>()
  const stack = [nodeId]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (!cur || seen.has(cur)) continue
    seen.add(cur)
    if (cur === candidateAncestorId) return true
    const n = graph.nodes[cur]
    if (!n) continue
    if (n.kind === 'logic_gate') {
      for (const inp of n.inputs) stack.push(inp)
    } else {
      for (const txId of referencedTransformIds(n)) stack.push(txId)
    }
  }
  return false
}

function sourceValueRefOfNode(
  node: FlowNode,
  fromPortId: string,
): { ref: ValueRef } | { error: string } {
  if (node.kind === 'value_source') {
    if (fromPortId !== 'out')
      return { error: 'Invalid output port on value block' }
    return { ref: node.ref }
  }
  if (node.kind === 'transform') {
    if (fromPortId !== 'out') {
      return { error: 'Invalid output port on transform block' }
    }
    return { ref: { kind: 'transform_output', nodeId: node.id } }
  }
  if (node.kind === 'call') {
    if (fromPortId !== 'result') {
      return {
        error: 'Connect from the Result port to use a plugin call output',
      }
    }
    const alias = node.as.trim()
    if (!alias) {
      return {
        error:
          'Set a result name on this Plugin Call before connecting its output',
      }
    }
    return { ref: { kind: 'call_result', alias } }
  }
  return { error: 'Source block does not output data' }
}

/** Expected `DslType` on a specific data input port of `toNode` (`null` = any). */
function targetPortExpectedType(
  graph: FlowGraph,
  toNode: FlowNode,
  toPortId: string,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): DslType | null {
  switch (toNode.kind) {
    case 'condition': {
      if (toNode.row.kind !== 'compare') return null
      if (toPortId === 'left') {
        if (
          toNode.row.operator === 'is_true' ||
          toNode.row.operator === 'is_false'
        ) {
          return { type: 'boolean' }
        }
        if (toNode.row.right.kind !== 'empty' && values) {
          const rightType = resolveSlotValueType(
            toNode.row.right,
            graph,
            values,
            catalog,
          )
          if (rightType.type !== 'any') {
            if (toNode.row.operator === 'list_contains') {
              return { type: 'list', item: rightType }
            }
            if (
              toNode.row.operator === 'contains' ||
              toNode.row.operator === 'starts_with' ||
              toNode.row.operator === 'ends_with'
            ) {
              return { type: 'string' }
            }
            return rightType
          }
        }
        return null
      }
      if (toPortId === 'right') {
        const leftType = values
          ? resolveSlotValueType(toNode.row.left, graph, values, catalog)
          : ({ type: 'any' } as DslType)
        const spec = operatorSpec(toNode.row.operator, leftType)
        if (spec.rightKind === 'text') return { type: 'string' }
        if (spec.rightKind === 'item') {
          return leftType.type === 'list'
            ? (leftType.item ?? { type: 'any' })
            : { type: 'any' }
        }
        return leftType.type === 'any' ? null : leftType
      }
      return null
    }
    case 'transform': {
      const cfg = toNode.config
      if (cfg.kind === 'filter_rows' && toPortId === 'source') {
        return { type: 'list', item: { type: 'record', fields: {} } }
      }
      if (cfg.kind === 'column_aggregate' && toPortId === 'source') {
        if (cfg.column || cfg.field) {
          return { type: 'list', item: { type: 'record', fields: {} } }
        }
        return { type: 'list' }
      }
      if (
        cfg.kind === 'math' &&
        (toPortId === 'left' ||
          toPortId === 'right' ||
          toPortId === 'min' ||
          toPortId === 'max')
      ) {
        return { type: 'float' }
      }
      if (cfg.kind === 'date_calc') {
        if (toPortId === 'base') return { type: 'time' }
        if (toPortId === 'amount') return { type: 'integer' }
      }
      if (cfg.kind === 'string_op' && toPortId === 'input') {
        return { type: 'string' }
      }
      return null
    }
    case 'for_each':
      // Rust `rules.rs` / `scope.rs` accepts only row-bearing lists (tables & checklists, plus row-preserving transforms).
      return toPortId === 'list'
        ? { type: 'list', item: { type: 'record', fields: {} } }
        : null
    case 'set':
    case 'append':
      if (toPortId !== 'value') return null
      if (toNode.value.kind === 'template') return null
      return values
        ? targetExpectedType(toNode.target, toNode.kind, values)
        : null
    case 'call': {
      const match = /^arg:(\d+)$/.exec(toPortId)
      if (!match || !catalog) return null
      const idx = Number.parseInt(match[1], 10)
      const plugin = catalog.plugins.find((p) => p.alias === toNode.pluginAlias)
      const fn = plugin?.functions.find((f) => f.name === toNode.functionName)
      return fn?.params[idx]?.type ?? null
    }
    default:
      return null
  }
}

/**
 * Validates whether dragging a wire from `(fromNodeId, fromPortId)` to
 * `(toNodeId, toPortId)` is legal: checks direction, kind/type compatibility,
 * acyclicity, loop scoping, and shared-trigger method gating (`FR-AUTO-236`).
 */
export function canConnectPorts(
  graph: FlowGraph,
  fromNodeId: string,
  fromPortId: string,
  toNodeId: string,
  toPortId: string,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): PortConnectionCheck {
  if (fromNodeId === toNodeId) {
    return { ok: false, reason: 'Cannot connect a block to itself' }
  }
  const fromNode = graph.nodes[fromNodeId]
  const toNode = graph.nodes[toNodeId]
  if (!fromNode || !toNode) {
    return { ok: false, reason: 'Block not found' }
  }

  // Case A: Merging an independent Trigger block onto another branch's first Action (`exec -> exec`)
  if (
    fromNode.kind === 'trigger' &&
    fromPortId === 'exec' &&
    toPortId === 'exec'
  ) {
    if (toNode.parentLoopId) {
      return {
        ok: false,
        reason: 'Connect triggers to the top-level flow, not inside a loop',
      }
    }
    const targetLane = graph.lanes[toNode.laneIndex]
    const sourceLane = graph.lanes[fromNode.laneIndex]
    if (!targetLane || !sourceLane || targetLane.isFormula) {
      return { ok: false, reason: 'Triggers can only connect to a Flow branch' }
    }
    if (targetLane.actionNodeIds[0] !== toNodeId) {
      return {
        ok: false,
        reason: 'Triggers connect to the first action of a branch',
      }
    }
    if (fromNode.laneIndex === toNode.laneIndex) {
      return {
        ok: false,
        reason: 'Trigger is already connected to this branch',
      }
    }
    if (
      sourceLane.conditionNodeIds.length > 0 ||
      sourceLane.logicGateNodeIds.length > 0 ||
      sourceLane.actionNodeIds.length > 0
    ) {
      return {
        ok: false,
        reason:
          'Only a standalone Trigger block can be merged into another branch',
      }
    }
    const existingCount = targetLane.triggerNodeIds.reduce((sum, tid) => {
      const t = graph.nodes[tid]
      return sum + (t?.kind === 'trigger' ? Math.max(1, t.events.length) : 0)
    }, 0)
    const addCount = Math.max(1, fromNode.events.length)
    if (existingCount + addCount > MAX_EVENTS) {
      return {
        ok: false,
        reason: `A shared branch supports at most ${MAX_EVENTS} trigger events`,
      }
    }
    return { ok: true }
  }

  if (fromNode.laneIndex !== toNode.laneIndex) {
    return { ok: false, reason: 'Cannot wire blocks across different branches' }
  }

  // Case B: Boolean wire (`condition` | `logic_gate` `out` -> `logic_gate` `in:*` or `Action 0` `gate`)
  if (fromNode.kind === 'condition' || fromNode.kind === 'logic_gate') {
    if (fromPortId !== 'out') {
      return { ok: false, reason: 'Connect from the boolean output port' }
    }
    if (toNode.kind === 'logic_gate') {
      if (toPortId !== 'in:add' && !/^in:\d+$/.test(toPortId)) {
        return {
          ok: false,
          reason: 'Connect to a boolean input port on the gate',
        }
      }
      if (
        toNode.op === 'not' &&
        toPortId === 'in:add' &&
        toNode.inputs.length >= 1
      ) {
        return { ok: false, reason: 'NOT gate accepts only one input' }
      }
      if (toNode.inputs.includes(fromNodeId)) {
        return { ok: false, reason: 'Already connected to this logic gate' }
      }
      if (isNodeUpstreamOf(graph, toNodeId, fromNodeId)) {
        return { ok: false, reason: 'Connection would create a cycle' }
      }
      return { ok: true }
    }
    const lane = graph.lanes[toNode.laneIndex]
    if (
      lane &&
      !lane.isFormula &&
      lane.actionNodeIds[0] === toNodeId &&
      (toPortId === 'gate' || toPortId === 'exec')
    ) {
      return { ok: true }
    }
    return {
      ok: false,
      reason:
        'Boolean outputs connect to a Logic Gate (AND / OR / NOT) or the branch gate',
    }
  }

  // Case C: Data wire (`value_source` | `transform` | `call` -> data input port)
  if (
    fromNode.kind === 'value_source' ||
    fromNode.kind === 'transform' ||
    fromNode.kind === 'call'
  ) {
    const src = sourceValueRefOfNode(fromNode, fromPortId)
    if ('error' in src) return { ok: false, reason: src.error }

    // Loop scoping: a loop-local value source can only wire inside the same loop
    if (
      fromNode.parentLoopId &&
      toNode.parentLoopId !== fromNode.parentLoopId
    ) {
      return {
        ok: false,
        reason: 'Loop item values can only connect inside their For-Each loop',
      }
    }

    // Shared-trigger branch gating (`FR-AUTO-236`): refuse trigger-specific outputs on shared branches!
    if (
      isSharedTriggerBranch(graph, toNodeId) &&
      isTriggerSpecificRef(src.ref)
    ) {
      return {
        ok: false,
        reason:
          'Trigger-specific outputs (old/added/removed/edited) can only be used on a branch with a single trigger',
      }
    }

    // Plugin Call ordering: a call result can only feed actions that run AFTER the call
    if (fromNode.kind === 'call') {
      const lane = graph.lanes[fromNode.laneIndex]
      if (!lane) return { ok: false, reason: 'Branch not found' }
      const preceding = precedingCallNodes(graph, lane, toNodeId)
      if (!preceding.some((c) => c.id === fromNode.id)) {
        return {
          ok: false,
          reason:
            'Plugin Call results can only connect to steps that run after the call',
        }
      }
    }

    // Cycle check for transforms
    if (
      fromNode.kind === 'transform' &&
      isNodeUpstreamOf(graph, toNodeId, fromNodeId)
    ) {
      return { ok: false, reason: 'Connection would create a cycle' }
    }

    // Validate target accepts data on `toPortId`
    if (toNode.kind === 'logic_gate') {
      return {
        ok: false,
        reason:
          'Logic Gates accept boolean outputs from Conditions or other Logic Gates',
      }
    }
    if (
      toNode.kind === 'trigger' ||
      toNode.kind === 'formula_source' ||
      toNode.kind === 'value_source'
    ) {
      return { ok: false, reason: 'Target block has no data input ports' }
    }
    if (toNode.kind === 'condition') {
      if (toPortId !== 'left' && toPortId !== 'right') {
        return { ok: false, reason: 'Invalid input port on Condition block' }
      }
      if (toNode.row.kind !== 'compare') {
        return {
          ok: false,
          reason: 'Switch Condition from Expression mode to connect data ports',
        }
      }
      if (toPortId === 'right') {
        const leftType = values
          ? resolveSlotValueType(toNode.row.left, graph, values, catalog)
          : ({ type: 'any' } as DslType)
        if (!operatorSpec(toNode.row.operator, leftType).takesRight) {
          return {
            ok: false,
            reason: `Operator "${operatorSpec(toNode.row.operator, leftType).label}" does not take a second input`,
          }
        }
      }
    } else if (toNode.kind === 'transform') {
      const cfg = toNode.config
      const validPort =
        (cfg.kind === 'filter_rows' && toPortId === 'source') ||
        (cfg.kind === 'column_aggregate' && toPortId === 'source') ||
        (cfg.kind === 'math' &&
          (toPortId === 'left' ||
            (toPortId === 'right' && mathOpSpec(cfg.op).arity === 'binary') ||
            ((toPortId === 'min' || toPortId === 'max') &&
              cfg.op === 'clamp'))) ||
        (cfg.kind === 'date_calc' &&
          (toPortId === 'base' ||
            (toPortId === 'amount' && dateOpSpec(cfg.op).takesAmount))) ||
        (cfg.kind === 'string_op' && toPortId === 'input')
      if (!validPort) {
        return {
          ok: false,
          reason: `Port "${toPortId}" is not available on this transform`,
        }
      }
    } else if (toNode.kind === 'for_each') {
      if (toPortId !== 'list') {
        return {
          ok: false,
          reason: 'Connect data to the List port on For-Each',
        }
      }
    } else if (toNode.kind === 'set' || toNode.kind === 'append') {
      if (toPortId !== 'value') {
        return { ok: false, reason: 'Connect data to the Value port' }
      }
    } else if (toNode.kind === 'call') {
      const m = /^arg:(\d+)$/.exec(toPortId)
      if (!m) {
        return {
          ok: false,
          reason: 'Connect data to an argument port on Plugin Call',
        }
      }
    }

    // Type check when `values` is available
    if (values) {
      const sourceType = resolveValueRefType(src.ref, graph, values, catalog)
      if (sourceType.type === 'nothing') {
        return { ok: false, reason: 'Cannot connect an empty (nothing) value' }
      }
      if (toNode.kind === 'condition' && toPortId === 'left') {
        if (operatorsForType(sourceType).length === 0) {
          return {
            ok: false,
            reason: `Values of type ${typeLabel(sourceType)} cannot be compared`,
          }
        }
      } else {
        const expected = targetPortExpectedType(
          graph,
          toNode,
          toPortId,
          values,
          catalog,
        )
        if (expected && !isTypeCompatible(sourceType, expected)) {
          return {
            ok: false,
            reason: `Incompatible types: ${typeLabel(sourceType)} cannot connect to ${typeLabel(expected)}`,
          }
        }
      }
    }

    return { ok: true }
  }

  return {
    ok: false,
    reason: 'Execution order is controlled by the action sequence',
  }
}

/**
 * Connects `(fromNodeId, fromPortId)` -> `(toNodeId, toPortId)` when valid,
 * returning the updated `FlowGraph` (or the unchanged graph if rejected).
 */
export function connectPorts(
  graph: FlowGraph,
  fromNodeId: string,
  fromPortId: string,
  toNodeId: string,
  toPortId: string,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const check = canConnectPorts(
    graph,
    fromNodeId,
    fromPortId,
    toNodeId,
    toPortId,
    values,
    catalog,
  )
  if (!check.ok) return graph

  const fromNode = graph.nodes[fromNodeId]
  const toNode = graph.nodes[toNodeId]
  if (!fromNode || !toNode) return graph

  // Case A: Merge standalone Trigger into target branch's shared triggers
  if (
    fromNode.kind === 'trigger' &&
    fromPortId === 'exec' &&
    toPortId === 'exec'
  ) {
    const sourceLaneIdx = fromNode.laneIndex
    const targetLaneIdx = toNode.laneIndex
    const mergedTrigger: TriggerNode = {
      ...fromNode,
      laneIndex: targetLaneIdx,
    }
    const nextNodes = { ...graph.nodes, [fromNodeId]: mergedTrigger }
    const nextLanes = graph.lanes
      .map((l, idx) =>
        idx === targetLaneIdx
          ? { ...l, triggerNodeIds: [...l.triggerNodeIds, fromNodeId] }
          : l,
      )
      .filter((_, idx) => idx !== sourceLaneIdx)
    return reindexGraph(
      { ...graph, lanes: nextLanes, nodes: nextNodes },
      nextLanes,
      values,
      catalog,
    )
  }

  // Case B: Boolean connection
  if (fromNode.kind === 'condition' || fromNode.kind === 'logic_gate') {
    if (toNode.kind === 'logic_gate') {
      return updateNode(
        graph,
        toNodeId,
        (n) => {
          if (n.kind !== 'logic_gate') return n
          if (n.op === 'not') {
            return { ...n, inputs: [fromNodeId] }
          }
          if (toPortId === 'in:add') {
            return { ...n, inputs: [...n.inputs, fromNodeId] }
          }
          const m = /^in:(\d+)$/.exec(toPortId)
          const idx = m ? Number.parseInt(m[1], 10) : n.inputs.length
          const inputs = [...n.inputs]
          if (idx < inputs.length) inputs[idx] = fromNodeId
          else inputs.push(fromNodeId)
          return { ...n, inputs }
        },
        values,
        catalog,
      )
    }
    // Connecting a boolean guard directly to Action 0 detaches it from any parent gate so it becomes a root guard
    const nextNodes = { ...graph.nodes }
    const lane = graph.lanes[toNode.laneIndex]
    if (lane) {
      for (const gid of lane.logicGateNodeIds) {
        const gNode = nextNodes[gid]
        if (gNode?.kind === 'logic_gate' && gNode.inputs.includes(fromNodeId)) {
          nextNodes[gid] = {
            ...gNode,
            inputs: gNode.inputs.filter((id) => id !== fromNodeId),
          }
        }
      }
    }
    return finalizeGraph({ ...graph, nodes: nextNodes }, values, catalog)
  }

  // Case C: Data connection
  const src = sourceValueRefOfNode(fromNode, fromPortId)
  if ('error' in src) return graph
  const ref = src.ref
  const slot: SlotValue = { kind: 'ref', ref }

  return updateNode(
    graph,
    toNodeId,
    (n) => {
      switch (n.kind) {
        case 'condition': {
          if (n.row.kind !== 'compare') return n
          if (toPortId === 'left') {
            let nextOp = n.row.operator
            let nextRight = n.row.right
            if (values) {
              const newType = resolveValueRefType(ref, graph, values, catalog)
              const validOps = operatorsForType(newType)
              if (
                validOps.length > 0 &&
                !validOps.some((o) => o.id === nextOp)
              ) {
                nextOp = validOps[0].id
                if (!validOps[0].takesRight) nextRight = { kind: 'empty' }
              }
            }
            return {
              ...n,
              row: {
                ...n.row,
                left: slot,
                operator: nextOp,
                right: nextRight,
              },
            }
          }
          if (toPortId === 'right') {
            return { ...n, row: { ...n.row, right: slot } }
          }
          return n
        }
        case 'transform': {
          const cfg = n.config
          if (cfg.kind === 'filter_rows' && toPortId === 'source') {
            return { ...n, config: { ...cfg, source: ref } }
          }
          if (cfg.kind === 'column_aggregate' && toPortId === 'source') {
            return {
              ...n,
              config: {
                ...cfg,
                source: ref,
                column: undefined,
                field: undefined,
              },
            }
          }
          if (cfg.kind === 'math') {
            if (toPortId === 'left') {
              return { ...n, config: { ...cfg, left: slot } }
            }
            if (toPortId === 'right') {
              return { ...n, config: { ...cfg, right: slot } }
            }
            if (toPortId === 'min') {
              return { ...n, config: { ...cfg, min: slot } }
            }
            if (toPortId === 'max') {
              return { ...n, config: { ...cfg, max: slot } }
            }
          }
          if (cfg.kind === 'date_calc') {
            if (toPortId === 'base') {
              return { ...n, config: { ...cfg, base: slot } }
            }
            if (toPortId === 'amount') {
              return { ...n, config: { ...cfg, amount: slot } }
            }
          }
          if (cfg.kind === 'string_op' && toPortId === 'input') {
            return { ...n, config: { ...cfg, input: slot } }
          }
          return n
        }
        case 'for_each':
          return toPortId === 'list' ? { ...n, list: slot } : n
        case 'set':
        case 'append':
          return toPortId === 'value' ? { ...n, value: slot } : n
        case 'call': {
          const m = /^arg:(\d+)$/.exec(toPortId)
          if (!m) return n
          const idx = Number.parseInt(m[1], 10)
          const args = [...n.args]
          while (args.length <= idx) args.push({ kind: 'empty' })
          args[idx] = slot
          return { ...n, args }
        }
        default:
          return n
      }
    },
    values,
    catalog,
  )
}

/**
 * Convenience wiring helper that infers default source/target ports when
 * `targetPort` is omitted and delegates to `connectPorts`.
 */
export function connectNodes(
  graph: FlowGraph,
  fromNodeId: string,
  toNodeId: string,
  targetPort?: string,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const fromNode = graph.nodes[fromNodeId]
  const toNode = graph.nodes[toNodeId]
  if (!fromNode || !toNode) return graph

  const fromPortId =
    fromNode.kind === 'trigger' || fromNode.kind === 'formula_source'
      ? 'exec'
      : fromNode.kind === 'call'
        ? 'result'
        : 'out'

  let toPortId = targetPort
  if (!toPortId) {
    if (fromNode.kind === 'trigger') {
      toPortId = 'exec'
    } else if (
      fromNode.kind === 'condition' ||
      fromNode.kind === 'logic_gate'
    ) {
      toPortId =
        toNode.kind === 'logic_gate'
          ? toNode.op === 'not'
            ? 'in:0'
            : 'in:add'
          : 'gate'
    } else if (toNode.kind === 'condition') {
      toPortId =
        toNode.row.kind === 'compare' &&
        toNode.row.left.kind !== 'empty' &&
        toNode.row.right.kind === 'empty' &&
        operatorSpec(toNode.row.operator).takesRight
          ? 'right'
          : 'left'
    } else if (toNode.kind === 'transform') {
      const cfg = toNode.config
      if (cfg.kind === 'filter_rows' || cfg.kind === 'column_aggregate') {
        toPortId = 'source'
      } else if (cfg.kind === 'math') {
        toPortId =
          cfg.left.kind !== 'empty' &&
          mathOpSpec(cfg.op).arity === 'binary' &&
          (!cfg.right || cfg.right.kind === 'empty')
            ? 'right'
            : 'left'
      } else if (cfg.kind === 'date_calc') {
        toPortId =
          cfg.base.kind !== 'empty' &&
          dateOpSpec(cfg.op).takesAmount &&
          (!cfg.amount || cfg.amount.kind === 'empty')
            ? 'amount'
            : 'base'
      } else if (cfg.kind === 'string_op') {
        toPortId = 'input'
      }
    } else if (toNode.kind === 'for_each') {
      toPortId = 'list'
    } else if (toNode.kind === 'set' || toNode.kind === 'append') {
      toPortId = 'value'
    } else if (toNode.kind === 'call') {
      const emptyIdx = toNode.args.findIndex((a) => a.kind === 'empty')
      toPortId = `arg:${Math.max(emptyIdx, 0)}`
    }
  }
  if (!toPortId) return graph
  return connectPorts(
    graph,
    fromNodeId,
    fromPortId,
    toNodeId,
    toPortId,
    values,
    catalog,
  )
}

function mapConditionGroupSlots(
  group: ConditionGroup,
  fn: (slot: SlotValue) => SlotValue,
): ConditionGroup {
  return {
    ...group,
    rows: group.rows.map((row) =>
      row.kind === 'compare'
        ? { ...row, left: fn(row.left), right: fn(row.right) }
        : row,
    ),
  }
}

/**
 * Cleanly detaches a wire without deleting either node:
 * - Detaching a `data` wire clears the consumer's port slot and pins a `value_source` so it stays on the canvas.
 * - Detaching a `bool` wire into a `logic_gate` removes that input from `gate.inputs`.
 * - Detaching an `exec` wire from a shared branch's trigger splits that trigger into its own independent branch.
 */
export function disconnectEdge(
  graph: FlowGraph,
  edgeId: string,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const edge = graph.edges.find((e) => e.id === edgeId)
  if (!edge?.disconnectable) return graph

  // Shared-trigger exec disconnect -> split trigger into its own standalone branch
  if (edge.kind === 'exec') {
    const trig = graph.nodes[edge.fromNodeId]
    if (trig?.kind !== 'trigger') return graph
    const lane = graph.lanes[trig.laneIndex]
    if (
      !lane ||
      lane.triggerNodeIds.length <= 1 ||
      graph.lanes.length >= MAX_RULES
    ) {
      return graph
    }
    const remainingIds = lane.triggerNodeIds.filter((id) => id !== trig.id)
    const newLaneIdx = graph.lanes.length
    const splitTrigger: TriggerNode = {
      ...trig,
      laneIndex: newLaneIdx,
      orderIndex: 0,
    }
    const nextNodes = { ...graph.nodes, [trig.id]: splitTrigger }
    const nextLanes: FlowLane[] = [
      ...graph.lanes.map((l, idx) =>
        idx === lane.index
          ? {
              ...l,
              triggerNodeId: remainingIds[0] ?? l.triggerNodeId,
              triggerNodeIds: remainingIds,
            }
          : l,
      ),
      {
        index: newLaneIdx,
        isFormula: false,
        triggerNodeId: trig.id,
        triggerNodeIds: [trig.id],
        valueSourceNodeIds: [],
        conditionNodeIds: [],
        logicGateNodeIds: [],
        transformNodeIds: [],
        actionNodeIds: [],
        scope: null,
        hasSchedule: false,
        hasPluginCall: false,
      },
    ]
    return reindexGraph(
      { ...graph, lanes: nextLanes, nodes: nextNodes },
      nextLanes,
      values,
      catalog,
    )
  }

  // Boolean wire into a logic_gate
  if (edge.kind === 'bool') {
    const target = graph.nodes[edge.toNodeId]
    if (target?.kind !== 'logic_gate') return graph
    return updateNode(
      graph,
      edge.toNodeId,
      (n) =>
        n.kind === 'logic_gate'
          ? { ...n, inputs: n.inputs.filter((id) => id !== edge.fromNodeId) }
          : n,
      values,
      catalog,
    )
  }

  // Data wire -> pin `value_source` so it stays on canvas, then clear consumer port slot
  let nextGraph = graph
  const fromNode = graph.nodes[edge.fromNodeId]
  if (fromNode?.kind === 'value_source' && !fromNode.pinned) {
    nextGraph = {
      ...graph,
      nodes: {
        ...graph.nodes,
        [fromNode.id]: { ...fromNode, pinned: true },
      },
    }
  }

  const matchesFrom = (ref: ValueRef): boolean => {
    if (!fromNode) return false
    if (fromNode.kind === 'value_source') {
      return valueRefCanonicalKey(ref) === valueRefCanonicalKey(fromNode.ref)
    }
    if (fromNode.kind === 'transform') {
      return ref.kind === 'transform_output' && ref.nodeId === fromNode.id
    }
    if (fromNode.kind === 'call') {
      return (
        ref.kind === 'call_result' && ref.alias.trim() === fromNode.as.trim()
      )
    }
    return false
  }

  const clearSlot = (slot: SlotValue): SlotValue => {
    if (slot.kind === 'ref' && matchesFrom(slot.ref)) return { kind: 'empty' }
    if (slot.kind === 'template') {
      return {
        kind: 'template',
        segments: slot.segments.filter(
          (seg) => !(seg.kind === 'ref' && matchesFrom(seg.ref)),
        ),
      }
    }
    if (slot.kind === 'conditional') {
      return {
        ...slot,
        condition: mapConditionGroupSlots(slot.condition, clearSlot),
        whenTrue: clearSlot(slot.whenTrue),
        whenFalse: clearSlot(slot.whenFalse),
      }
    }
    return slot
  }

  return updateNode(
    nextGraph,
    edge.toNodeId,
    (n) => {
      switch (n.kind) {
        case 'condition':
          if (n.row.kind !== 'compare') return n
          if (edge.toPortId === 'left') {
            return { ...n, row: { ...n.row, left: clearSlot(n.row.left) } }
          }
          if (edge.toPortId === 'right') {
            return { ...n, row: { ...n.row, right: clearSlot(n.row.right) } }
          }
          return n
        case 'transform': {
          const cfg = n.config
          if (cfg.kind === 'filter_rows') {
            if (edge.toPortId === 'source') {
              return { ...n, config: { ...cfg, source: null } }
            }
            if (edge.toPortId === 'predicate') {
              return {
                ...n,
                config: {
                  ...cfg,
                  predicate: mapConditionGroupSlots(cfg.predicate, clearSlot),
                },
              }
            }
          }
          if (cfg.kind === 'column_aggregate' && edge.toPortId === 'source') {
            return { ...n, config: { ...cfg, source: null } }
          }
          if (cfg.kind === 'math') {
            if (edge.toPortId === 'left') {
              return { ...n, config: { ...cfg, left: clearSlot(cfg.left) } }
            }
            if (edge.toPortId === 'right' && cfg.right) {
              return { ...n, config: { ...cfg, right: clearSlot(cfg.right) } }
            }
            if (edge.toPortId === 'min' && cfg.min) {
              return { ...n, config: { ...cfg, min: clearSlot(cfg.min) } }
            }
            if (edge.toPortId === 'max' && cfg.max) {
              return { ...n, config: { ...cfg, max: clearSlot(cfg.max) } }
            }
          }
          if (cfg.kind === 'date_calc') {
            if (edge.toPortId === 'base') {
              return { ...n, config: { ...cfg, base: clearSlot(cfg.base) } }
            }
            if (edge.toPortId === 'amount' && cfg.amount) {
              return {
                ...n,
                config: { ...cfg, amount: clearSlot(cfg.amount) },
              }
            }
          }
          if (cfg.kind === 'string_op' && edge.toPortId === 'input') {
            return { ...n, config: { ...cfg, input: clearSlot(cfg.input) } }
          }
          return n
        }
        case 'for_each':
          return edge.toPortId === 'list'
            ? { ...n, list: clearSlot(n.list) }
            : n
        case 'set':
        case 'append':
          return edge.toPortId === 'value'
            ? { ...n, value: clearSlot(n.value) }
            : n
        case 'call': {
          const m = /^arg:(\d+)$/.exec(edge.toPortId)
          if (!m) return n
          const idx = Number.parseInt(m[1], 10)
          return {
            ...n,
            args: n.args.map((a, i) => (i === idx ? clearSlot(a) : a)),
          }
        }
        default:
          return n
      }
    },
    values,
    catalog,
  )
}

// ---------------------------------------------------------------------------
// Bidirectional Type-Constrained Insertion (`FR-AUTO-236`)
// ---------------------------------------------------------------------------

/**
 * Pure catalog-backed bidirectional filter: returns ONLY functions, operators,
 * transforms, or gates whose input accepts `sourceType` (per `catalog.rs`) AND
 * whose resulting output satisfies `isTypeCompatible(outputType, targetExpected)`.
 */
export function insertableStepsForTypes(
  sourceType: DslType,
  targetExpected: DslType | null,
  options?: {
    laneIsFormula?: boolean
    inLoop?: boolean
    /** `'data'` restricts to value-producing transforms; `'bool'` allows conditions/logic gates. */
    targetPortKind?: 'data' | 'bool'
    sourcePortKind?: 'data' | 'bool'
    values?: ExpressionValues
    sourceRef?: ValueRef | null
    graph?: FlowGraph
    targetNode?: FlowNode
    targetPortId?: string
  },
): InsertableStep[] {
  const steps: InsertableStep[] = []
  const targetPortKind =
    options?.targetPortKind ??
    (targetExpected?.type === 'boolean' ? 'bool' : 'data')

  const fitsRight = (outType: DslType): boolean => {
    if (!isTypeCompatible(outType, targetExpected)) return false
    // Extra precision when splicing into a Condition's `left` port: keep operator valid!
    if (
      options?.targetNode?.kind === 'condition' &&
      options.targetPortId === 'left' &&
      options.targetNode.row.kind === 'compare'
    ) {
      const op = options.targetNode.row.operator
      if (!operatorsForType(outType).some((spec) => spec.id === op)) {
        return false
      }
    }
    return true
  }

  // 1. Boolean -> Boolean: Logic Gates (AND / OR / NOT) ONLY
  if (options?.sourcePortKind === 'bool' && targetPortKind === 'bool') {
    if (options.laneIsFormula || options.inLoop) return []
    const gateDefs: Array<{ op: LogicGateOp; label: string; detail: string }> =
      [
        {
          op: 'and',
          label: 'Match All (AND)',
          detail: 'Pass only when all connected conditions match',
        },
        {
          op: 'or',
          label: 'Match Any (OR)',
          detail: 'Pass when at least one connected condition matches',
        },
        {
          op: 'not',
          label: 'NOT (Invert)',
          detail: 'Invert the boolean condition result',
        },
      ]
    for (const def of gateDefs) {
      steps.push({
        id: `gate:${def.op}`,
        category: 'logic_gate',
        kind: 'logic_gate',
        label: def.label,
        detail: def.detail,
        inputType: { type: 'boolean' },
        outputType: { type: 'boolean' },
        preset: { gateOp: def.op },
      })
    }
    return steps
  }

  // 2. Data -> Boolean (`bool` port): atomic Condition operators valid for `sourceType`
  if (
    targetPortKind === 'bool' &&
    !options?.laneIsFormula &&
    !options?.inLoop &&
    fitsRight({ type: 'boolean' })
  ) {
    for (const opSpec of operatorsForType(sourceType)) {
      steps.push({
        id: `cond:${opSpec.id}`,
        category: 'condition',
        kind: 'condition',
        label: `Condition: ${opSpec.label}`,
        detail: `Compare ${typeLabel(sourceType)} (${opSpec.symbol}) → boolean`,
        inputType: sourceType,
        outputType: { type: 'boolean' },
        preset: { operator: opSpec.id },
      })
    }
    return steps
  }

  // 3. Data -> Data transforms (disallowed inside For-Each loop bodies)
  if (options?.inLoop) return []

  // 3a. String operations (`trim`, `lower`, `upper`, `length`)
  if (
    sourceType.type === 'string' ||
    sourceType.type === 'url' ||
    sourceType.type === 'color'
  ) {
    for (const spec of stringOpsForType(sourceType)) {
      if (fitsRight(spec.resultType)) {
        steps.push({
          id: `str:${spec.id}`,
          category: 'transform',
          kind: 'string_op',
          label: spec.label,
          detail: spec.about,
          inputType: sourceType,
          outputType: spec.resultType,
          preset: { stringOp: spec.id },
        })
      }
    }
  }

  // 3b. Math operations (`add`, `sub`, `mul`, `div`, `round`, `floor`, `ceil`, `abs`, `clamp`)
  if (
    sourceType.type === 'integer' ||
    sourceType.type === 'float' ||
    sourceType.type === 'duration'
  ) {
    for (const spec of mathOpsForType(sourceType)) {
      const outType = spec.resultType(sourceType)
      if (fitsRight(outType)) {
        steps.push({
          id: `math:${spec.id}`,
          category: 'transform',
          kind: 'math',
          label: `Math: ${spec.label}`,
          detail: spec.about,
          inputType: sourceType,
          outputType: outType,
          preset: { mathOp: spec.id },
        })
      }
    }
  }

  // 3c. Date operations (`add_days`, `sub_days`, `add_hours`, `since_now`, `format`)
  if (sourceType.type === 'time') {
    for (const spec of dateOpsForType(sourceType)) {
      if (fitsRight(spec.resultType)) {
        steps.push({
          id: `date:${spec.id}`,
          category: 'transform',
          kind: 'date_calc',
          label: `Date: ${spec.label}`,
          detail: spec.about,
          inputType: sourceType,
          outputType: spec.resultType,
          preset: { dateOp: spec.id },
        })
      }
    }
  }

  // 3d. List / Table / Checklist operations (`filter_rows` + `column_aggregate`)
  if (sourceType.type === 'list') {
    const itemType = sourceType.item ?? ({ type: 'any' } as DslType)
    if (itemType.type === 'record') {
      // Filter Rows: []record -> []record
      if (fitsRight(sourceType)) {
        steps.push({
          id: 'tx:filter_rows',
          category: 'transform',
          kind: 'filter_rows',
          label: 'Filter Rows',
          detail: 'Keep only rows/entries matching a predicate',
          inputType: sourceType,
          outputType: sourceType,
        })
      }
      // Row-level list ops (`count`, `reverse`, `take`, `first`, `last`)
      for (const opSpec of aggregateOpsForType(itemType)) {
        const outType = opSpec.resultType(itemType)
        if (fitsRight(outType)) {
          steps.push({
            id: `agg:${opSpec.id}`,
            category: 'transform',
            kind: 'column_aggregate',
            label: `${opSpec.label} (rows)`,
            detail: opSpec.about,
            inputType: sourceType,
            outputType: outType,
            preset: { aggregateOp: opSpec.id },
          })
        }
      }
      // Per-column / per-field aggregations when table/checklist schema is known
      const listBlock =
        options?.sourceRef && options.graph
          ? listBlockFromRef(options.sourceRef, options.graph)
          : options?.sourceRef?.kind === 'page_value'
            ? (options.sourceRef.attrs.block ?? null)
            : null
      const listVar =
        listBlock && options?.values
          ? options.values.variables.find(
              (v) => v.handle.kind === 'list' && v.handle.block === listBlock,
            )
          : undefined
      if (listVar?.handle.kind === 'list' && options?.values) {
        const { fields, source } = listVar.handle
        for (const fieldKey of Object.keys(fields)) {
          const colId = source?.columns?.[fieldKey]
          const fieldName = source?.fields?.[fieldKey] ?? fieldKey
          const colType = fieldTypeOnListOrRecord(
            sourceType,
            options.values,
            colId,
            colId ? undefined : fieldKey,
          )
          for (const opSpec of aggregateOpsForType(colType)) {
            if (opSpec.id === 'count') continue // already covered by row-level Count
            const outType = opSpec.resultType(colType)
            if (fitsRight(outType)) {
              const displayField = colId ? `#${fieldName}` : fieldName
              steps.push({
                id: `agg:${opSpec.id}:${colId ?? fieldKey}`,
                category: 'transform',
                kind: 'column_aggregate',
                label: `${opSpec.label} of ${displayField}`,
                detail: `${opSpec.about} (${displayField})`,
                inputType: sourceType,
                outputType: outType,
                preset: {
                  aggregateOp: opSpec.id,
                  ...(colId ? { column: colId } : { field: fieldKey }),
                },
              })
            }
          }
        }
      }
    } else {
      // Scalar list (e.g. `[]float`, `[]string`, `[]time`, `#Table.#Amount`)
      for (const opSpec of aggregateOpsForType(itemType)) {
        const outType = opSpec.resultType(itemType)
        if (fitsRight(outType)) {
          steps.push({
            id: `agg:${opSpec.id}`,
            category: 'transform',
            kind: 'column_aggregate',
            label: opSpec.label,
            detail: opSpec.about,
            inputType: sourceType,
            outputType: outType,
            preset: { aggregateOp: opSpec.id },
          })
        }
      }
    }
  }

  return steps
}

/**
 * Returns every valid step that can be spliced onto `edgeId` (respecting left
 * output type, right expected type, loop scope, formula mode, and `catalog.rs`
 * method availability; `FR-AUTO-236`).
 */
export function insertableStepsBetween(
  graph: FlowGraph,
  edgeId: string,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
): InsertableStep[] {
  const edge = graph.edges.find((e) => e.id === edgeId)
  if (!edge) return []
  const fromNode = graph.nodes[edge.fromNodeId]
  const toNode = graph.nodes[edge.toNodeId]
  if (!fromNode || !toNode) return []
  const lane = graph.lanes[toNode.laneIndex]
  if (!lane) return []

  // Execution edge: valid actions per construction rules
  if (edge.kind === 'exec') {
    const parentLoopId = edge.insertAt?.parentLoopId
    const candidates: Array<{
      kind: 'set' | 'append' | 'for_each' | 'call'
      category: FlowNodeCategory
      label: string
      detail: string
    }> = [
      {
        kind: 'set',
        category: 'action',
        label: 'Set Value',
        detail: 'Assign a property, cell, or item field',
      },
      {
        kind: 'append',
        category: 'action',
        label: 'Add to List',
        detail: 'Append an item to a list property or checklist',
      },
      {
        kind: 'for_each',
        category: 'for_each',
        label: 'For-Each Loop',
        detail: 'Repeat actions for every row or entry',
      },
      {
        kind: 'call',
        category: 'plugin',
        label: 'Plugin Call',
        detail: 'Run a scheduled plugin command',
      },
    ]
    return candidates
      .filter(
        (c) =>
          canAddNodeKind(graph, lane.index, c.kind, parentLoopId, catalog)
            .allowed,
      )
      .map((c) => ({
        id: `action:${c.kind}`,
        category: c.category,
        kind: c.kind,
        label: c.label,
        detail: c.detail,
        inputType: null,
        outputType: null,
      }))
  }

  // Boolean edge: Logic Gates (`AND`, `OR`, `NOT`) ONLY
  if (edge.kind === 'bool') {
    return insertableStepsForTypes(
      { type: 'boolean' },
      { type: 'boolean' },
      {
        laneIsFormula: lane.isFormula,
        inLoop: Boolean(toNode.parentLoopId),
        sourcePortKind: 'bool',
        targetPortKind: 'bool',
      },
    )
  }

  // Data edge: bidirectional type-constrained Transform catalog
  const portRefs = collectNodePortRefs(toNode).filter(
    (entry) => entry.portId === edge.toPortId,
  )
  let sourceRef: ValueRef | null = null
  if (fromNode.kind === 'value_source') {
    sourceRef = fromNode.ref
  } else if (fromNode.kind === 'transform') {
    sourceRef = { kind: 'transform_output', nodeId: fromNode.id }
  } else if (fromNode.kind === 'call') {
    const matchedCallRef = portRefs.find(
      (p) =>
        p.ref.kind === 'call_result' &&
        p.ref.alias.trim() === fromNode.as.trim(),
    )
    sourceRef =
      matchedCallRef?.ref ??
      (fromNode.as.trim()
        ? { kind: 'call_result', alias: fromNode.as.trim() }
        : null)
  }
  if (!sourceRef) return []

  const sourceType = resolveValueRefType(sourceRef, graph, values, catalog)
  let targetExpected = targetPortExpectedType(
    graph,
    toNode,
    edge.toPortId,
    values,
    catalog,
  )
  // When a data edge feeds ONLY the `condition` of a `conditional` (If/Else) slot
  // on Set/Append, do not constrain the splice output to the action target's type.
  if (
    (toNode.kind === 'set' || toNode.kind === 'append') &&
    edge.toPortId === 'value' &&
    toNode.value.kind === 'conditional'
  ) {
    const srcKey = valueRefCanonicalKey(sourceRef)
    const branchRefs: PortDataRef[] = []
    walkSlotRefs(toNode.value.whenTrue, 'value', branchRefs)
    walkSlotRefs(toNode.value.whenFalse, 'value', branchRefs)
    if (!branchRefs.some((r) => valueRefCanonicalKey(r.ref) === srcKey)) {
      targetExpected = null
    }
  }
  return insertableStepsForTypes(sourceType, targetExpected, {
    laneIsFormula: lane.isFormula,
    inLoop: Boolean(toNode.parentLoopId),
    sourcePortKind: 'data',
    targetPortKind: 'data',
    values,
    sourceRef,
    graph,
    targetNode: toNode,
    targetPortId: edge.toPortId,
  })
}

function buildTransformConfigForStep(
  step: InsertableStep,
  sourceRef: ValueRef,
): TransformConfig | null {
  const inputSlot: SlotValue = { kind: 'ref', ref: sourceRef }
  switch (step.kind) {
    case 'filter_rows':
      return {
        kind: 'filter_rows',
        source: sourceRef,
        itemName: 'row',
        predicate: createEmptyConditionGroup(),
      }
    case 'column_aggregate': {
      const op = step.preset?.aggregateOp ?? 'count'
      const spec = aggregateOpSpec(op)
      return {
        kind: 'column_aggregate',
        source: sourceRef,
        ...(step.preset?.column ? { column: step.preset.column } : {}),
        ...(step.preset?.field ? { field: step.preset.field } : {}),
        op,
        ...(spec.param ? { param: spec.param.defaultValue } : {}),
      }
    }
    case 'math': {
      const op = step.preset?.mathOp ?? 'add'
      const spec = mathOpSpec(op)
      if (spec.arity === 'unary') {
        return { kind: 'math', op, left: inputSlot }
      }
      if (spec.arity === 'ternary') {
        return {
          kind: 'math',
          op: 'clamp',
          left: inputSlot,
          min: { kind: 'literal', valueType: 'integer', value: 0 },
          max: { kind: 'literal', valueType: 'integer', value: 100 },
        }
      }
      return {
        kind: 'math',
        op,
        left: inputSlot,
        right: { kind: 'literal', valueType: 'integer', value: 1 },
      }
    }
    case 'date_calc': {
      const op = step.preset?.dateOp ?? 'add_days'
      if (op === 'since_now') {
        return { kind: 'date_calc', op, base: inputSlot }
      }
      if (op === 'format') {
        return { kind: 'date_calc', op, base: inputSlot, format: '2006-01-02' }
      }
      return {
        kind: 'date_calc',
        op,
        base: inputSlot,
        amount: { kind: 'literal', valueType: 'integer', value: 1 },
      }
    }
    case 'string_op':
      return {
        kind: 'string_op',
        op: step.preset?.stringOp ?? 'trim',
        input: inputSlot,
      }
    default:
      return null
  }
}

/**
 * Splices `step` cleanly onto `edgeId`, rewiring `source -> newBlock -> target`
 * with zero broken edges (`FR-AUTO-236`).
 */
export function insertStepOnEdge(
  graph: FlowGraph,
  edgeId: string,
  step: InsertableStep,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): { graph: FlowGraph; nodeId: string } | null {
  const edge = graph.edges.find((e) => e.id === edgeId)
  if (!edge) return null
  const fromNode = graph.nodes[edge.fromNodeId]
  const toNode = graph.nodes[edge.toNodeId]
  if (!fromNode || !toNode) return null
  const lane = graph.lanes[toNode.laneIndex]
  if (!lane) return null

  // 1. Execution edge splice
  if (edge.kind === 'exec') {
    if (
      step.kind !== 'set' &&
      step.kind !== 'append' &&
      step.kind !== 'for_each' &&
      step.kind !== 'call'
    ) {
      return null
    }
    return addNodeToLane(graph, lane.index, step.kind, {
      parentLoopId: edge.insertAt?.parentLoopId,
      afterNodeId: edge.insertAt?.afterNodeId,
      values,
      catalog,
    })
  }

  // 2. Boolean edge splice -> insert LogicGate between `fromNode` and `toNode`
  if (edge.kind === 'bool') {
    if (step.kind !== 'logic_gate') return null
    const op = step.preset?.gateOp ?? 'and'
    const nodes: Record<string, FlowNode> = { ...graph.nodes }
    const lanes = graph.lanes.map((l) => ({
      ...l,
      triggerNodeIds: [...l.triggerNodeIds],
      valueSourceNodeIds: [...l.valueSourceNodeIds],
      conditionNodeIds: [...l.conditionNodeIds],
      logicGateNodeIds: [...l.logicGateNodeIds],
      transformNodeIds: [...l.transformNodeIds],
      actionNodeIds: [...l.actionNodeIds],
    }))
    const targetLane = lanes[lane.index]
    const tempGateId = `__splice_gate_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    nodes[tempGateId] = {
      id: tempGateId,
      laneIndex: lane.index,
      category: 'logic_gate',
      orderIndex: targetLane.logicGateNodeIds.length,
      kind: 'logic_gate',
      op,
      inputs: [edge.fromNodeId],
    }
    targetLane.logicGateNodeIds.push(tempGateId)

    if (toNode.kind === 'logic_gate') {
      const m = /^in:(\d+)$/.exec(edge.toPortId)
      const slotIdx = m ? Number.parseInt(m[1], 10) : -1
      const nextInputs = toNode.inputs.map((inp, idx) =>
        slotIdx >= 0
          ? idx === slotIdx
            ? tempGateId
            : inp
          : inp === edge.fromNodeId
            ? tempGateId
            : inp,
      )
      nodes[toNode.id] = { ...toNode, inputs: nextInputs }
    }

    const reindexed = reindexGraph(
      { ...graph, lanes, nodes },
      lanes,
      values,
      catalog,
    )
    const finalLane = reindexed.lanes[lane.index]
    const pos = targetLane.logicGateNodeIds.indexOf(tempGateId)
    return {
      graph: reindexed,
      nodeId: finalLane.logicGateNodeIds[pos] ?? tempGateId,
    }
  }

  // 3. Data edge splice -> insert Transform between `fromNode` and `toNode`
  let sourceRef: ValueRef | null = null
  if (fromNode.kind === 'value_source') {
    sourceRef = fromNode.ref
  } else if (fromNode.kind === 'transform') {
    sourceRef = { kind: 'transform_output', nodeId: fromNode.id }
  } else if (fromNode.kind === 'call') {
    const matched = collectNodePortRefs(toNode).find(
      (entry) =>
        entry.portId === edge.toPortId &&
        entry.ref.kind === 'call_result' &&
        entry.ref.alias.trim() === fromNode.as.trim(),
    )
    sourceRef =
      matched?.ref ??
      (fromNode.as.trim()
        ? { kind: 'call_result', alias: fromNode.as.trim() }
        : null)
  }
  if (!sourceRef) return null

  const config = buildTransformConfigForStep(step, sourceRef)
  if (!config) return null

  const nodes: Record<string, FlowNode> = { ...graph.nodes }
  const lanes = graph.lanes.map((l) => ({
    ...l,
    triggerNodeIds: [...l.triggerNodeIds],
    valueSourceNodeIds: [...l.valueSourceNodeIds],
    conditionNodeIds: [...l.conditionNodeIds],
    logicGateNodeIds: [...l.logicGateNodeIds],
    transformNodeIds: [...l.transformNodeIds],
    actionNodeIds: [...l.actionNodeIds],
  }))
  const targetLane = lanes[lane.index]
  const tempTxId = `__splice_tx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const outType = values
    ? computeTransformOutputType(config, graph, values, catalog)
    : (step.outputType ?? { type: 'any' })

  nodes[tempTxId] = {
    id: tempTxId,
    laneIndex: lane.index,
    category: 'transform',
    orderIndex: targetLane.transformNodeIds.length,
    kind: 'transform',
    config,
    outputType: outType,
  }
  targetLane.transformNodeIds.push(tempTxId)

  const newRef: ValueRef = { kind: 'transform_output', nodeId: tempTxId }
  const newSlot: SlotValue = { kind: 'ref', ref: newRef }
  const oldKey = valueRefCanonicalKey(sourceRef)
  const replaceSlotRef = (slot: SlotValue): SlotValue => {
    if (slot.kind === 'ref' && valueRefCanonicalKey(slot.ref) === oldKey) {
      return newSlot
    }
    if (slot.kind === 'template') {
      return {
        kind: 'template',
        segments: slot.segments.map((seg) =>
          seg.kind === 'ref' && valueRefCanonicalKey(seg.ref) === oldKey
            ? { kind: 'ref', ref: newRef }
            : seg,
        ),
      }
    }
    if (slot.kind === 'conditional') {
      return {
        ...slot,
        condition: mapConditionGroupSlots(slot.condition, replaceSlotRef),
        whenTrue: replaceSlotRef(slot.whenTrue),
        whenFalse: replaceSlotRef(slot.whenFalse),
      }
    }
    return slot
  }

  // Rewire `toNode`'s exact `edge.toPortId` to consume `tempTxId`
  switch (toNode.kind) {
    case 'condition':
      if (toNode.row.kind === 'compare') {
        nodes[toNode.id] = {
          ...toNode,
          row: {
            ...toNode.row,
            left:
              edge.toPortId === 'left'
                ? replaceSlotRef(toNode.row.left)
                : toNode.row.left,
            right:
              edge.toPortId === 'right'
                ? replaceSlotRef(toNode.row.right)
                : toNode.row.right,
          },
        }
      }
      break
    case 'transform': {
      const cfg = toNode.config
      if (cfg.kind === 'filter_rows') {
        if (edge.toPortId === 'source') {
          nodes[toNode.id] = { ...toNode, config: { ...cfg, source: newRef } }
        } else if (edge.toPortId === 'predicate') {
          nodes[toNode.id] = {
            ...toNode,
            config: {
              ...cfg,
              predicate: mapConditionGroupSlots(cfg.predicate, replaceSlotRef),
            },
          }
        }
      } else if (
        cfg.kind === 'column_aggregate' &&
        edge.toPortId === 'source'
      ) {
        nodes[toNode.id] = { ...toNode, config: { ...cfg, source: newRef } }
      } else if (cfg.kind === 'math') {
        nodes[toNode.id] = {
          ...toNode,
          config: {
            ...cfg,
            left:
              edge.toPortId === 'left' ? replaceSlotRef(cfg.left) : cfg.left,
            right:
              edge.toPortId === 'right' && cfg.right
                ? replaceSlotRef(cfg.right)
                : cfg.right,
            min:
              edge.toPortId === 'min' && cfg.min
                ? replaceSlotRef(cfg.min)
                : cfg.min,
            max:
              edge.toPortId === 'max' && cfg.max
                ? replaceSlotRef(cfg.max)
                : cfg.max,
          },
        }
      } else if (cfg.kind === 'date_calc') {
        nodes[toNode.id] = {
          ...toNode,
          config: {
            ...cfg,
            base:
              edge.toPortId === 'base' ? replaceSlotRef(cfg.base) : cfg.base,
            amount:
              edge.toPortId === 'amount' && cfg.amount
                ? replaceSlotRef(cfg.amount)
                : cfg.amount,
          },
        }
      } else if (cfg.kind === 'string_op' && edge.toPortId === 'input') {
        nodes[toNode.id] = {
          ...toNode,
          config: { ...cfg, input: replaceSlotRef(cfg.input) },
        }
      }
      break
    }
    case 'for_each':
      if (edge.toPortId === 'list') {
        nodes[toNode.id] = { ...toNode, list: replaceSlotRef(toNode.list) }
      }
      break
    case 'set':
    case 'append':
      if (edge.toPortId === 'value') {
        nodes[toNode.id] = { ...toNode, value: replaceSlotRef(toNode.value) }
      }
      break
    case 'call': {
      const m = /^arg:(\d+)$/.exec(edge.toPortId)
      if (m) {
        const idx = Number.parseInt(m[1], 10)
        nodes[toNode.id] = {
          ...toNode,
          args: toNode.args.map((a, i) => (i === idx ? replaceSlotRef(a) : a)),
        }
      }
      break
    }
    default:
      break
  }

  const reindexed = reindexGraph(
    { ...graph, lanes, nodes },
    lanes,
    values,
    catalog,
  )
  const finalLane = reindexed.lanes[lane.index]
  const pos = targetLane.transformNodeIds.indexOf(tempTxId)
  const finalTxId = finalLane.transformNodeIds[pos] ?? tempTxId
  // Hydrate downstream transform output types after splicing
  const hydrated = values
    ? updateNode(reindexed, finalTxId, (n) => n, values, catalog)
    : reindexed
  return { graph: hydrated, nodeId: finalTxId }
}

/**
 * Bridges a data-producing block (`value_source` / `transform`) directly into a
 * boolean target (`logic_gate` or `Action 0`) by inserting a typed atomic
 * `ConditionNode` (e.g. `#Confidence >= 0` between `#Confidence` and `AND`).
 */
export function insertBridgeConditionBetween(
  graph: FlowGraph,
  fromNodeId: string,
  toNodeId: string,
  operator: ConditionOperator,
  options?: {
    right?: SlotValue
    values?: ExpressionValues
    catalog?: PluginCatalog | null
  },
): { graph: FlowGraph; nodeId: string } | null {
  const fromNode = graph.nodes[fromNodeId]
  const toNode = graph.nodes[toNodeId]
  if (!fromNode || !toNode || fromNode.laneIndex !== toNode.laneIndex) {
    return null
  }
  const src = sourceValueRefOfNode(
    fromNode,
    fromNode.kind === 'call' ? 'result' : 'out',
  )
  if ('error' in src) return null
  if (isSharedTriggerBranch(graph, toNodeId) && isTriggerSpecificRef(src.ref)) {
    return null
  }
  if (options?.values) {
    const srcType = resolveValueRefType(
      src.ref,
      graph,
      options.values,
      options.catalog,
    )
    if (!operatorsForType(srcType).some((spec) => spec.id === operator)) {
      return null
    }
  }
  const row: ConditionRow = {
    kind: 'compare',
    id: 'row-0',
    left: { kind: 'ref', ref: src.ref },
    operator,
    right: options?.right ?? { kind: 'empty' },
  }
  const created = addConditionToLane(graph, fromNode.laneIndex, {
    row,
    autoGate: toNode.kind !== 'logic_gate',
    values: options?.values,
    catalog: options?.catalog,
  })
  if (!created) return null
  if (toNode.kind === 'logic_gate') {
    const wired = connectPorts(
      created.graph,
      created.nodeId,
      'out',
      toNodeId,
      toNode.op === 'not' ? 'in:0' : 'in:add',
      options?.values,
      options?.catalog,
    )
    return { graph: wired, nodeId: created.nodeId }
  }
  return { graph: created.graph, nodeId: created.nodeId }
}

// ---------------------------------------------------------------------------
// Available Data Pills (strictly respecting DR-0071 lexical scope, loops,
// and FR-AUTO-236 shared-vs-exclusive trigger branch gating)
// ---------------------------------------------------------------------------

/** Returns all data pills reachable by `nodeId` in exact execution & scope order. */
export function availableDataPills(
  graph: FlowGraph,
  nodeId: string,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
): DataPill[] {
  const node = graph.nodes[nodeId]
  if (!node) return []
  const lane = graph.lanes[node.laneIndex]
  if (!lane) return []
  const pills: DataPill[] = []

  // 1. Trigger outputs (scoped change outputs ONLY when on an exclusive single-trigger branch, FR-AUTO-162, FR-AUTO-236!)
  if (lane.scope && !isSharedTriggerBranch(graph, nodeId)) {
    const { attrs, label, parts, type } = lane.scope
    pills.push({
      id: 'trigger:current',
      label: `#${label}`,
      group: 'trigger',
      detail: 'Triggered value (current)',
      type,
      typeLabel: typeLabel(type),
      ref: { kind: 'page_value', attrs },
      sourceNodeId: lane.triggerNodeId,
    })
    for (const of of changeOfsForParts(parts)) {
      const ofType =
        (of === 'added' || of === 'removed') && type.type === 'dict'
          ? ({ type: 'list', item: { type: 'string' } } as DslType)
          : type
      const desc =
        of === 'old'
          ? 'Value before the change'
          : of === 'added'
            ? 'Items/rows added by the change'
            : of === 'removed'
              ? 'Items/rows removed by the change'
              : 'Items/rows edited by the change'
      pills.push({
        id: `trigger:${of}`,
        label: `${of}(#${label})`,
        group: 'trigger',
        detail: desc,
        type: ofType,
        typeLabel: typeLabel(ofType),
        ref: { kind: 'page_value', attrs, of },
        sourceNodeId: lane.triggerNodeId,
      })
    }
  }

  // 2. Loop item fields (For-Each body OR Filter Rows predicate)
  const emitItemFieldPills = (
    listBlock: string | null,
    itemName: string,
    allowOld: boolean,
    sourceNodeId: string,
    detailSuffix: string,
  ): void => {
    const listVar = listBlock
      ? values.variables.find(
          (v) => v.handle.kind === 'list' && v.handle.block === listBlock,
        )
      : undefined
    if (listVar?.handle.kind !== 'list') return
    const { fields, source } = listVar.handle
    for (const [fieldKey, slot] of Object.entries(fields)) {
      const colId = source?.columns?.[fieldKey]
      const fieldName = source?.fields?.[fieldKey] ?? fieldKey
      const itemType = fieldTypeOnListOrRecord(
        handleType(listVar.handle),
        values,
        colId,
        colId ? undefined : fieldKey,
      )
      const ref: ValueRef = colId
        ? { kind: 'item_field', item: itemName, column: colId }
        : { kind: 'item_field', item: itemName, field: fieldKey }
      pills.push({
        id: `loop:${colId ?? fieldKey}`,
        label: `${itemName}.${colId ? `#${fieldName}` : fieldName}`,
        group: 'loop',
        detail: `${listVar.name} (${detailSuffix})`,
        type: itemType,
        typeLabel: typeLabel(itemType),
        ref,
        sourceNodeId,
      })
      if (allowOld) {
        pills.push({
          id: `loop:old:${colId ?? fieldKey}`,
          label: `old(${itemName}.${colId ? `#${fieldName}` : fieldName})`,
          group: 'loop',
          detail: `Before change (${listVar.name})`,
          type: itemType,
          typeLabel: typeLabel(itemType),
          ref: { ...ref, old: true },
          sourceNodeId,
        })
      }
      void slot
    }
  }

  if (node.parentLoopId) {
    const loop = graph.nodes[node.parentLoopId]
    if (loop?.kind === 'for_each') {
      emitItemFieldPills(
        loopBlockId(loop, graph),
        loop.item || 'item',
        canReadOldLoopItem(loop, lane, graph),
        loop.id,
        'loop item',
      )
    }
  } else if (node.kind === 'transform' && node.config.kind === 'filter_rows') {
    emitItemFieldPills(
      listBlockFromRef(node.config.source, graph),
      node.config.itemName.trim() || 'row',
      canReadOldFromRef(node.config.source, lane, graph),
      node.id,
      'filter row',
    )
  }

  // 3. Upstream Transform outputs (exclude self and descendants to prevent cycles)
  const descendants = transformDescendants(graph, nodeId)
  for (const txId of lane.transformNodeIds) {
    if (txId === nodeId || descendants.has(txId)) continue
    const tx = graph.nodes[txId]
    if (tx?.kind !== 'transform') continue
    const outType = computeTransformOutputType(
      tx.config,
      graph,
      values,
      catalog,
    )
    pills.push({
      id: `tx:${txId}`,
      label: tx.label?.trim() || transformDefaultLabel(tx, values),
      group: 'upstream',
      detail: 'Transform output',
      type: outType,
      typeLabel: typeLabel(outType),
      ref: { kind: 'transform_output', nodeId: txId },
      sourceNodeId: txId,
    })
  }

  // 4. Upstream Plugin Call outputs (earlier Call nodes in the same branch with `as`)
  const precedingCalls = precedingCallNodes(graph, lane, nodeId)
  for (const call of precedingCalls) {
    const alias = call.as.trim()
    if (!alias) continue
    const retType = resolveValueRefType(
      { kind: 'call_result', alias },
      graph,
      values,
      catalog,
    )
    pills.push({
      id: `call:${call.id}`,
      label: alias,
      group: 'upstream',
      detail: `${call.pluginAlias}.${call.functionName}() result`,
      type: retType,
      typeLabel: typeLabel(retType),
      ref: { kind: 'call_result', alias },
      sourceNodeId: call.id,
    })
    if (retType.type === 'record') {
      for (const [field, fieldTy] of Object.entries(retType.fields)) {
        pills.push({
          id: `call:${call.id}:${field}`,
          label: `${alias}.${field}`,
          group: 'upstream',
          detail: `${call.pluginAlias}.${call.functionName}() field`,
          type: fieldTy,
          typeLabel: typeLabel(fieldTy),
          ref: { kind: 'call_result', alias, field },
          sourceNodeId: call.id,
        })
      }
    }
  }

  // 5. Clock built-ins
  pills.push(
    {
      id: 'clock:today',
      label: 'today',
      group: 'time',
      detail: 'Start of today (UTC midnight)',
      type: { type: 'time' },
      typeLabel: 'date',
      ref: { kind: 'clock', which: 'today' },
    },
    {
      id: 'clock:now',
      label: 'now',
      group: 'time',
      detail: 'Current date and time',
      type: { type: 'time' },
      typeLabel: 'date',
      ref: { kind: 'clock', which: 'now' },
    },
  )

  // 6. Page values (and Stage 3 table column projections `#Table.#Col`)
  for (const entry of values.values) {
    if (entry.node !== 'value') continue
    const ty = dslTypeOfExpressionValue(entry, values)
    pills.push({
      id: `page:${entry.key ?? JSON.stringify(entry.attrs)}`,
      label: `#${entry.name}`,
      group: 'page',
      detail: entry.path.join(' › ') || 'This page',
      type: ty,
      typeLabel: typeLabel(ty),
      ref: { kind: 'page_value', attrs: entry.attrs },
      variableKey: entry.key,
    })
    if (entry.type === 'table' && entry.attrs.block) {
      const cols = values.columns.filter((c) => c.table === entry.attrs.block)
      for (const col of cols) {
        const colTy = dslTypeOfExpressionValue(col, values)
        const listTy: DslType = { type: 'list', item: colTy }
        pills.push({
          id: `page:${entry.attrs.block}:col:${col.attrs.id}`,
          label: `#${entry.name}.#${col.name}`,
          group: 'page',
          detail: `Column of ${entry.name}`,
          type: listTy,
          typeLabel: typeLabel(listTy),
          ref: {
            kind: 'page_value',
            attrs: entry.attrs,
            column: col.attrs.id,
          },
        })
      }
    }
  }

  return pills
}

function listBlockFromRef(
  ref: ValueRef | null | undefined,
  graph: FlowGraph,
  visited: Set<string> = new Set(),
): string | null {
  if (!ref) return null
  if (ref.kind === 'page_value') return ref.attrs.block ?? null
  if (ref.kind === 'transform_output' && !visited.has(ref.nodeId)) {
    visited.add(ref.nodeId)
    const tx = graph.nodes[ref.nodeId]
    if (tx?.kind === 'transform' && tx.config.kind === 'filter_rows') {
      return listBlockFromRef(tx.config.source, graph, visited)
    }
  }
  return null
}

function loopBlockId(loop: ForEachNode, graph: FlowGraph): string | null {
  if (loop.list.kind === 'ref') return listBlockFromRef(loop.list.ref, graph)
  if (loop.list.kind === 'expr') {
    return /<value\b[^>]*\bblock="([^"]+)"/.exec(loop.list.xml)?.[1] ?? null
  }
  return null
}

function canReadOldFromRef(
  ref: ValueRef | null | undefined,
  lane: FlowLane,
  graph: FlowGraph,
  visited: Set<string> = new Set(),
): boolean {
  if (!lane.scope || lane.triggerNodeIds.length > 1 || !ref) return false
  const originRef = (
    cur: ValueRef | null | undefined,
  ): { attrs: Readonly<Record<string, string>>; of?: ChangeOf } | null => {
    if (!cur) return null
    if (cur.kind === 'page_value') return { attrs: cur.attrs, of: cur.of }
    if (cur.kind === 'transform_output' && !visited.has(cur.nodeId)) {
      visited.add(cur.nodeId)
      const tx = graph.nodes[cur.nodeId]
      if (tx?.kind === 'transform' && tx.config.kind === 'filter_rows') {
        return originRef(tx.config.source)
      }
    }
    return null
  }
  const origin = originRef(ref)
  if (!origin || !sameValueAttrs(origin.attrs, lane.scope.attrs)) return false
  return origin.of === undefined || origin.of === 'edited'
}

function canReadOldLoopItem(
  loop: ForEachNode,
  lane: FlowLane,
  graph: FlowGraph,
): boolean {
  if (loop.list.kind !== 'ref') return false
  return canReadOldFromRef(loop.list.ref, lane, graph)
}

function transformDescendants(graph: FlowGraph, startId: string): Set<string> {
  const seen = new Set<string>()
  const queue = [startId]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) break
    for (const node of Object.values(graph.nodes)) {
      if (node.kind !== 'transform' || seen.has(node.id)) continue
      if (referencedTransformIds(node).includes(current)) {
        seen.add(node.id)
        queue.push(node.id)
      }
    }
  }
  return seen
}

function precedingCallNodes(
  graph: FlowGraph,
  lane: FlowLane,
  nodeId: string,
): CallNode[] {
  const out: CallNode[] = []
  for (const aid of lane.actionNodeIds) {
    if (aid === nodeId) break
    const node = graph.nodes[aid]
    if (!node) continue
    if (node.kind === 'call') {
      out.push(node)
    } else if (node.kind === 'for_each' && node.bodyNodeIds.includes(nodeId)) {
      for (const bid of node.bodyNodeIds) {
        if (bid === nodeId) break
        const bn = graph.nodes[bid]
        if (bn?.kind === 'call') out.push(bn)
      }
      break
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Diagnostic mapping, graph completeness validation & card summaries
// ---------------------------------------------------------------------------

function isXmlEmpty(xml: string): boolean {
  const trimmed = xml.trim()
  if (
    trimmed === '' ||
    trimmed === '<expression v="1"/>' ||
    trimmed === '<expression v="1"></expression>'
  ) {
    return true
  }
  const m = /^<expression\b[^>]*>([\s\S]*)<\/expression>$/.exec(trimmed)
  return m ? m[1].trim() === '' : false
}

function isSlotComplete(
  slot: SlotValue,
  graph: FlowGraph,
  visited: Set<string> = new Set(),
): boolean {
  switch (slot.kind) {
    case 'empty':
      return false
    case 'clear':
      return true
    case 'literal':
      switch (slot.valueType) {
        case 'boolean':
        case 'string':
          return true
        case 'integer':
        case 'float':
          return typeof slot.value === 'number'
            ? Number.isFinite(slot.value)
            : String(slot.value).trim() !== ''
        case 'date':
        case 'user':
          return String(slot.value).trim() !== ''
      }
      return false
    case 'ref':
      if (slot.ref.kind === 'transform_output') {
        if (visited.has(slot.ref.nodeId)) return false
        return Boolean(graph.nodes[slot.ref.nodeId])
      }
      return true
    case 'template':
      return true
    case 'expr':
      return !isXmlEmpty(slot.xml)
    case 'conditional':
      return (
        conditionGroupMessages(slot.condition, graph, 'Condition', visited)
          .length === 0 &&
        isSlotComplete(slot.whenTrue, graph, visited) &&
        isSlotComplete(slot.whenFalse, graph, visited)
      )
  }
}

function conditionRowMessages(
  row: ConditionRow,
  graph: FlowGraph,
  label: string,
  visited: Set<string> = new Set(),
): string[] {
  if (row.kind === 'expr') {
    return isXmlEmpty(row.xml) ? [`${label}: write an expression`] : []
  }
  const leftOk = isSlotComplete(row.left, graph, visited)
  const takesRight = operatorSpec(row.operator).takesRight
  const rightOk = !takesRight || isSlotComplete(row.right, graph, visited)
  if (!leftOk && !rightOk) {
    return [
      `${label}: connect an input value and enter or connect a comparison value`,
    ]
  }
  if (!leftOk) return [`${label}: connect or pick an input value`]
  if (!rightOk) return [`${label}: enter or connect a comparison value`]
  return []
}

function conditionGroupMessages(
  group: ConditionGroup,
  graph: FlowGraph,
  prefix: string,
  visited: Set<string> = new Set(),
): string[] {
  if (group.rows.length === 0) {
    return [`${prefix}: add at least one condition row or remove this step`]
  }
  const issues: string[] = []
  for (let i = 0; i < group.rows.length; i += 1) {
    const row = group.rows[i]
    const label = `${prefix} ${i + 1}`
    issues.push(...conditionRowMessages(row, graph, label, visited))
  }
  return issues
}

function collectConditionalSlotProblems(
  slot: SlotValue,
  graph: FlowGraph,
  ruleIndex: number,
  actionIndex: number,
  nodeId: string,
  out: FlowProblem[],
): void {
  if (slot.kind !== 'conditional') return
  const issues = conditionGroupMessages(
    slot.condition,
    graph,
    'If / Else condition',
  )
  if (
    issues.length > 0 ||
    !isSlotComplete(slot.whenTrue, graph) ||
    !isSlotComplete(slot.whenFalse, graph)
  ) {
    out.push({
      part: 'action',
      index: actionIndex,
      rule: ruleIndex,
      nodeId,
      incomplete: true,
      message:
        issues[0] ??
        'If / Else value: complete the condition and both branches',
    })
  }
}

/**
 * Client-side completeness and branch-invariant checks on the visual `FlowGraph`
 * (DR-0076, FR-AUTO-230, FR-AUTO-231, FR-AUTO-236):
 * - Flags incomplete atomic `ConditionNode`s (missing left input or comparison value).
 * - Flags empty `LogicGateNode`s (0 inputs) and `NOT` gates with != 1 input.
 * - Flags incomplete `TransformNode`s (`filter_rows`, `column_aggregate`, `math`, `date_calc`, `string_op`, `expr`).
 * - Flags incomplete `If / Else` slots.
 * - Flags trigger-specific outputs (`old`/`added`/`removed`/`edited`, `old(item.*)`) used on a shared-trigger branch (`triggerNodeIds.length > 1`), plus `FR-AUTO-133` Plugin Call + value-change trigger conflicts and `MAX_EVENTS` overflow.
 * - Unused/disconnected `value_source` blocks never block Save!
 */
export function graphProblems(graph: FlowGraph): FlowProblem[] {
  const problems: FlowProblem[] = []

  for (const lane of graph.lanes) {
    const triggerIds =
      lane.triggerNodeIds.length > 0
        ? lane.triggerNodeIds
        : [lane.triggerNodeId]
    const isSharedBranch = triggerIds.length > 1

    // 0. Trigger completeness, shared-branch trigger event limit & FR-AUTO-133 check
    let totalEvents = 0
    let hasValueTrigger = false
    for (const tid of triggerIds) {
      const tn = graph.nodes[tid]
      if (tn?.kind !== 'trigger') continue
      if (!lane.isFormula && tn.events.length === 0) {
        problems.push({
          part: 'header',
          rule: lane.index,
          nodeId: tid,
          incomplete: true,
          message: 'Pick a trigger event or schedule',
        })
      }
      totalEvents += tn.events.length
      if (tn.events.some((e) => e.kind === 'value_change')) {
        hasValueTrigger = true
      }
      if (totalEvents > MAX_EVENTS) {
        problems.push({
          part: 'header',
          rule: lane.index,
          nodeId: tid,
          live: true,
          incomplete: false,
          message: `A branch accepts at most ${MAX_EVENTS} trigger events`,
        })
      }
    }

    // 1. Atomic Condition nodes
    for (
      let condIdx = 0;
      condIdx < lane.conditionNodeIds.length;
      condIdx += 1
    ) {
      const cid = lane.conditionNodeIds[condIdx]
      const node = graph.nodes[cid]
      if (node?.kind !== 'condition') continue
      for (const message of conditionRowMessages(
        node.row,
        graph,
        'Condition',
      )) {
        problems.push({
          part: 'condition',
          index: condIdx,
          rule: lane.index,
          nodeId: node.id,
          incomplete: true,
          message,
        })
      }
    }

    // 2. Logic Gate nodes (`AND` / `OR` / `NOT`)
    for (const gid of lane.logicGateNodeIds) {
      const gate = graph.nodes[gid]
      if (gate?.kind !== 'logic_gate') continue
      const validInputs = gate.inputs.filter((inId) => {
        const inp = graph.nodes[inId]
        return inp?.kind === 'condition' || inp?.kind === 'logic_gate'
      })
      if (gate.op === 'not') {
        if (validInputs.length !== 1) {
          problems.push({
            part: 'condition',
            index: 0,
            rule: lane.index,
            nodeId: gate.id,
            incomplete: validInputs.length === 0,
            live: validInputs.length > 1,
            message: 'NOT gate requires exactly 1 connected condition input',
          })
        }
      } else if (validInputs.length === 0) {
        const label = gate.op === 'and' ? 'Match All (AND)' : 'Match Any (OR)'
        problems.push({
          part: 'condition',
          index: 0,
          rule: lane.index,
          nodeId: gate.id,
          incomplete: true,
          message: `${label} gate: connect at least one condition or remove this gate`,
        })
      }
    }

    // 3. Transform nodes
    for (const tid of lane.transformNodeIds) {
      const node = graph.nodes[tid]
      if (node?.kind !== 'transform') continue
      const cfg = node.config
      switch (cfg.kind) {
        case 'filter_rows': {
          if (!cfg.source) {
            problems.push({
              part: 'definition',
              rule: lane.index,
              nodeId: node.id,
              incomplete: true,
              message:
                'Filter Rows: connect or pick a table, checklist, or list',
            })
          }
          for (const message of conditionGroupMessages(
            cfg.predicate,
            graph,
            'Filter Rows condition',
          )) {
            problems.push({
              part: 'definition',
              rule: lane.index,
              nodeId: node.id,
              incomplete: true,
              message,
            })
          }
          break
        }
        case 'column_aggregate': {
          if (!cfg.source) {
            problems.push({
              part: 'definition',
              rule: lane.index,
              nodeId: node.id,
              incomplete: true,
              message: 'Aggregate: connect or pick a table, checklist, or list',
            })
          }
          break
        }
        case 'math': {
          if (!isSlotComplete(cfg.left, graph)) {
            problems.push({
              part: 'definition',
              rule: lane.index,
              nodeId: node.id,
              incomplete: true,
              message: 'Math: connect or enter the left value',
            })
          }
          const arity = mathOpSpec(cfg.op).arity
          if (
            arity === 'binary' &&
            (!cfg.right || !isSlotComplete(cfg.right, graph))
          ) {
            problems.push({
              part: 'definition',
              rule: lane.index,
              nodeId: node.id,
              incomplete: true,
              message: 'Math: connect or enter the right value',
            })
          }
          if (
            arity === 'ternary' &&
            (!cfg.min ||
              !isSlotComplete(cfg.min, graph) ||
              !cfg.max ||
              !isSlotComplete(cfg.max, graph))
          ) {
            problems.push({
              part: 'definition',
              rule: lane.index,
              nodeId: node.id,
              incomplete: true,
              message: 'Math (clamp): enter both minimum and maximum bounds',
            })
          }
          break
        }
        case 'date_calc': {
          if (!isSlotComplete(cfg.base, graph)) {
            problems.push({
              part: 'definition',
              rule: lane.index,
              nodeId: node.id,
              incomplete: true,
              message: 'Date calculation: connect or pick a date value',
            })
          }
          if (
            dateOpSpec(cfg.op).takesAmount &&
            (!cfg.amount || !isSlotComplete(cfg.amount, graph))
          ) {
            problems.push({
              part: 'definition',
              rule: lane.index,
              nodeId: node.id,
              incomplete: true,
              message: 'Date calculation: enter an amount',
            })
          }
          break
        }
        case 'string_op': {
          if (!isSlotComplete(cfg.input, graph)) {
            problems.push({
              part: 'definition',
              rule: lane.index,
              nodeId: node.id,
              incomplete: true,
              message: 'Text transform: connect or enter a text value',
            })
          }
          break
        }
        case 'expr': {
          if (isXmlEmpty(cfg.xml)) {
            problems.push({
              part: 'definition',
              rule: lane.index,
              nodeId: node.id,
              incomplete: true,
              message: 'Transform: write an expression',
            })
          }
          break
        }
      }
    }

    // 4. Actions (incomplete If / Else slots & FR-AUTO-133)
    for (let actIdx = 0; actIdx < lane.actionNodeIds.length; actIdx += 1) {
      const aid = lane.actionNodeIds[actIdx]
      const node = graph.nodes[aid]
      if (!node) continue
      if (node.kind === 'set' || node.kind === 'append') {
        collectConditionalSlotProblems(
          node.value,
          graph,
          lane.index,
          actIdx,
          node.id,
          problems,
        )
      } else if (node.kind === 'call') {
        if (hasValueTrigger) {
          problems.push({
            part: 'action',
            index: actIdx,
            rule: lane.index,
            nodeId: node.id,
            live: true,
            incomplete: false,
            message:
              'Plugin calls can only run on scheduled triggers (FR-AUTO-133)',
          })
        }
        for (const arg of node.args) {
          collectConditionalSlotProblems(
            arg,
            graph,
            lane.index,
            actIdx,
            node.id,
            problems,
          )
        }
      } else if (node.kind === 'for_each') {
        for (const bid of node.bodyNodeIds) {
          const bn = graph.nodes[bid]
          if (bn?.kind === 'set' || bn?.kind === 'append') {
            collectConditionalSlotProblems(
              bn.value,
              graph,
              lane.index,
              actIdx,
              bn.id,
              problems,
            )
          }
        }
      }
    }

    // 5. Shared-trigger branch gating (`FR-AUTO-236`): flag any node consuming
    //    trigger-specific outputs (`old`/`added`/`removed`/`edited`/`old(item.*)`)
    if (isSharedBranch) {
      const loopBodies = lane.actionNodeIds.flatMap((aid) => {
        const n = graph.nodes[aid]
        return n?.kind === 'for_each' ? n.bodyNodeIds : []
      })
      const activeNodes = [
        ...lane.conditionNodeIds,
        ...lane.transformNodeIds,
        ...lane.actionNodeIds,
        ...loopBodies,
      ]
      for (const nid of activeNodes) {
        const n = graph.nodes[nid]
        if (!n) continue
        const usesTriggerSpecific = collectNodePortRefs(n, true).some(
          ({ ref }) => isTriggerSpecificRef(ref),
        )
        if (usesTriggerSpecific) {
          problems.push({
            part:
              n.kind === 'condition'
                ? 'condition'
                : n.kind === 'transform'
                  ? 'definition'
                  : 'action',
            index: n.orderIndex,
            rule: lane.index,
            nodeId: n.id,
            live: true,
            incomplete: false,
            message:
              'Trigger-specific outputs (old/added/removed/edited) can only be used on a branch with a single trigger',
          })
        }
      }
    }
  }

  return problems
}

const ONBOARDING_INCOMPLETE_RE =
  /^(needs a name|needs an action|needs a trigger|needs a value|needs a list|needs an event|pick a |pick what |write an? |connect |enter )/i

/** Returns true when `problem` is an "incomplete / not configured yet" onboarding notice rather than a live semantic error. */
function isIncompleteProblem(problem: FlowProblem): boolean {
  if (problem.incomplete === true) return true
  if (problem.incomplete === false || problem.live === true) return false
  if (problem.positions !== undefined) return false
  return ONBOARDING_INCOMPLETE_RE.test(problem.message.trim())
}

/**
 * Filters combined WASM + client `FlowProblem`s for calm new-flow onboarding
 * (DR-0076): on a brand-new flow before Save is attempted, suppresses
 * incomplete/unconfigured notices while still surfacing real semantic errors
 * (type mismatches, invalid Rhai, shared-trigger scope violations, `FR-AUTO-133`,
 * self-loops). Once `saveAttempted` is true (or on an existing flow), every
 * problem is returned.
 */
export function visibleFlowProblems(
  problems: readonly FlowProblem[],
  options: { isNew: boolean; saveAttempted: boolean },
): FlowProblem[] {
  if (!options.isNew || options.saveAttempted) return [...problems]
  return problems.filter((p) => !isIncompleteProblem(p))
}

/** Maps Rust `AutomationProblem[]` (by `nodeId`, or `rule`, `part`, `index`) to canvas `nodeId`s. */
export function mapProblemsToNodes(
  graph: FlowGraph,
  problems: readonly AutomationProblem[],
): {
  byNode: Record<string, AutomationProblem[]>
  global: AutomationProblem[]
} {
  const byNode: Record<string, AutomationProblem[]> = {}
  const global: AutomationProblem[] = []
  const push = (id: string, problem: AutomationProblem): void => {
    const list = byNode[id]
    if (list) list.push(problem)
    else byNode[id] = [problem]
  }

  for (const problem of problems) {
    if (problem.nodeId && graph.nodes[problem.nodeId]) {
      push(problem.nodeId, problem)
      continue
    }
    const lane =
      problem.rule !== undefined ? graph.lanes[problem.rule] : undefined
    if (!lane) {
      global.push(problem)
      continue
    }
    if (problem.part === 'header' || problem.part === 'definition') {
      push(lane.triggerNodeId, problem)
      continue
    }
    if (problem.part === 'condition') {
      const entries = laneConditionEntries(graph, lane)
      const targetId =
        entries[problem.index] ??
        lane.conditionNodeIds[problem.index] ??
        lane.conditionNodeIds[0] ??
        lane.logicGateNodeIds[0] ??
        lane.triggerNodeId
      push(targetId, problem)
      continue
    }
    if (problem.part === 'action') {
      const targetId = lane.actionNodeIds[problem.index] ?? lane.triggerNodeId
      push(targetId, problem)
      continue
    }
    global.push(problem)
  }
  return { byNode, global }
}

/** Concise label for a `ValueRef` (for card previews and data wire labels). */
export function valueRefLabel(
  ref: ValueRef | null | undefined,
  values?: ExpressionValues,
  graph?: FlowGraph,
): string {
  if (!ref) return 'Pick data…'
  switch (ref.kind) {
    case 'clock':
      return ref.which
    case 'page_value': {
      const base = values
        ? (findVariableByAttrs(ref.attrs, values)?.exprValue.name ??
          'Missing value')
        : 'Value'
      const wrapped = ref.of ? `${ref.of}(#${base})` : `#${base}`
      if (ref.column) {
        const col =
          values?.columns.find((c) => c.attrs.id === ref.column)?.name ??
          'column'
        return `${wrapped}.#${col}`
      }
      if (ref.field) return `${wrapped}.${ref.field}`
      if (ref.path?.length) return `${wrapped}.${ref.path.join('.')}`
      return wrapped
    }
    case 'item_field': {
      const colName = ref.column
        ? `#${values?.columns.find((c) => c.attrs.id === ref.column)?.name ?? 'column'}`
        : (ref.field ?? 'field')
      const base = `${ref.item || 'item'}.${colName}`
      return ref.old ? `old(${base})` : base
    }
    case 'call_result':
      return ref.field ? `${ref.alias}.${ref.field}` : ref.alias
    case 'transform_output': {
      const tx = graph?.nodes[ref.nodeId]
      return tx?.kind === 'transform'
        ? tx.label?.trim() || transformDefaultLabel(tx, values, graph)
        : 'Transform'
    }
  }
}

export function targetDisplayName(
  target: RuleTarget | null,
  values?: ExpressionValues,
  item = 'item',
): string {
  if (!target) return 'Pick target…'
  if (isItemTarget(target)) {
    const itemTarget = target.item
    if ('column' in itemTarget) {
      const col =
        values?.columns.find((c) => c.attrs.id === itemTarget.column)?.name ??
        'column'
      return `${item}.#${col}`
    }
    return `${item}.${itemTarget.field}`
  }
  if (!values) return 'Value'
  return `#${findVariableByAttrs(target, values)?.exprValue.name ?? 'Missing value'}`
}

export function transformDefaultLabel(
  node: TransformNode,
  values?: ExpressionValues,
  graph?: FlowGraph,
): string {
  const cfg = node.config
  if (cfg.kind === 'filter_rows') {
    return `Filter ${valueRefLabel(cfg.source, values, graph)}`
  }
  if (cfg.kind === 'column_aggregate') {
    const op = aggregateOpSpec(cfg.op).label
    const src = valueRefLabel(cfg.source, values, graph)
    if (cfg.column) {
      const col =
        values?.columns.find((c) => c.attrs.id === cfg.column)?.name ?? 'column'
      return `${op} of ${src}.#${col}`
    }
    if (cfg.field) return `${op} of ${src}.${cfg.field}`
    return `${op} of ${src}`
  }
  if (cfg.kind === 'math') return `Math (${cfg.op})`
  if (cfg.kind === 'date_calc') return `Date (${cfg.op.replaceAll('_', ' ')})`
  if (cfg.kind === 'string_op') return stringOpSpec(cfg.op).label
  return 'Expression'
}

function slotShortSummary(
  slot: SlotValue,
  values?: ExpressionValues,
  graph?: FlowGraph,
): string {
  switch (slot.kind) {
    case 'empty':
      return '…'
    case 'clear':
      return 'empty (clear)'
    case 'literal':
      return slot.valueType === 'string'
        ? `"${String(slot.value)}"`
        : String(slot.value)
    case 'ref':
      return valueRefLabel(slot.ref, values, graph)
    case 'template':
      return (
        slot.segments
          .map((s) =>
            s.kind === 'text'
              ? s.text
              : s.kind === 'ref'
                ? valueRefLabel(s.ref, values, graph)
                : '{expr}',
          )
          .join('')
          .slice(0, 36) || '""'
      )
    case 'conditional':
      return 'If / Else value'
    case 'expr':
      return 'Custom expression'
  }
}

function compactConditionOp(op: ConditionOperator, leftType?: DslType): string {
  switch (op) {
    case 'gt':
      return leftType?.type === 'time' ? 'is after' : '>'
    case 'gte':
      return leftType?.type === 'time' ? 'is on or after' : '≥'
    case 'lt':
      return leftType?.type === 'time' ? 'is before' : '<'
    case 'lte':
      return leftType?.type === 'time' ? 'is on or before' : '≤'
    default:
      return operatorSpec(op, leftType).label
  }
}

/** Concise 1-line preview shown directly on a canvas node card. */
export function nodeSummary(
  node: FlowNode,
  values?: ExpressionValues,
  graph?: FlowGraph,
): string {
  switch (node.kind) {
    case 'trigger': {
      if (node.events.length === 0) return 'Pick an event or schedule…'
      return node.events
        .map((e) => {
          if (e.kind === 'schedule') return scheduleDescription(e.schedule)
          if (e.kind === 'expr') return 'Custom trigger'
          const base = values
            ? `#${findVariableByAttrs(e.attrs, values)?.exprValue.name ?? 'Missing value'}`
            : 'Value'
          if (e.column) {
            const col =
              values?.columns.find((c) => c.attrs.id === e.column)?.name ??
              'column'
            return `${base}.#${col} ${e.event}`
          }
          if (e.field) return `${base}.${e.field} ${e.event}`
          if (e.keys?.length) return `${base}.${e.keys.join('.')} ${e.event}`
          return `${base} ${e.event}`
        })
        .join(' or ')
    }
    case 'formula_source':
      return node.watches.length > 0
        ? `Watches ${node.watches.join(', ')}`
        : 'Updates automatically when inputs change'
    case 'value_source':
      return valueRefLabel(node.ref, values, graph)
    case 'condition': {
      const row = node.row
      if (row.kind === 'expr') {
        return isXmlEmpty(row.xml)
          ? 'Write condition expression…'
          : 'Custom expression'
      }
      if (row.left.kind === 'empty') return 'Pick input & condition…'
      const leftType =
        graph && values
          ? resolveSlotValueType(row.left, graph, values)
          : undefined
      const opText = compactConditionOp(row.operator, leftType)
      const takesRight = operatorSpec(row.operator, leftType).takesRight
      const predicate = takesRight
        ? `${opText} ${slotShortSummary(row.right, values, graph)}`
        : opText
      const leftWired = Boolean(
        graph?.edges.some(
          (e) =>
            e.kind === 'data' &&
            e.toNodeId === node.id &&
            e.toPortId === 'left',
        ),
      )
      return leftWired
        ? predicate
        : `${slotShortSummary(row.left, values, graph)} ${predicate}`
    }
    case 'logic_gate':
      if (node.op === 'and') return 'Match All (AND)'
      if (node.op === 'or') return 'Match Any (OR)'
      return 'NOT'
    case 'transform':
      return node.label?.trim() || transformDefaultLabel(node, values, graph)
    case 'for_each':
      return `For each ${node.item || 'item'} in ${slotShortSummary(node.list, values, graph)}`
    case 'set': {
      const parentLoop = node.parentLoopId
        ? graph?.nodes[node.parentLoopId]
        : undefined
      const itemName =
        parentLoop?.kind === 'for_each' ? parentLoop.item : 'item'
      return `Set ${targetDisplayName(node.target, values, itemName)} = ${slotShortSummary(node.value, values, graph)}`
    }
    case 'append': {
      const parentLoop = node.parentLoopId
        ? graph?.nodes[node.parentLoopId]
        : undefined
      const itemName =
        parentLoop?.kind === 'for_each' ? parentLoop.item : 'item'
      return `Add ${slotShortSummary(node.value, values, graph)} to ${targetDisplayName(node.target, values, itemName)}`
    }
    case 'call':
      if (!node.pluginAlias || !node.functionName) {
        return 'Pick a plugin command…'
      }
      return `${node.pluginAlias}.${node.functionName}(…)${node.as ? ` → ${node.as}` : ''}`
  }
}
