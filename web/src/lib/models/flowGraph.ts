/**
 * Visual Automation Flow Canvas IR, type-safe operator/aggregation catalogs,
 * pure graph mutations, data-pill scope resolution, and diagnostic mapping
 * (DR-0076, FR-AUTO-229–FR-AUTO-234).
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

/** Change wrapper allowed only when the enclosing rule is scoped to that value (FR-AUTO-162). */
export type ChangeOf = 'old' | 'added' | 'removed' | 'edited'

/** What parts a value has for trigger events and change functions (`scope.rs:Parts`). */
export type ValueParts = 'single' | 'items' | 'entries' | 'keys'

/** A typed reference to upstream data, a page value, a loop item field, a call result, or the clock. */
export type ValueRef =
  | {
      kind: 'page_value'
      /** Attributes of `<value .../>` (`doc`, `property` | `block`, `field?`, `row?`, `column?`). */
      attrs: Readonly<Record<string, string>>
      /** Optional change wrapper (`old`, `added`, `removed`, `edited`), valid only in rule scope. */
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
      /** `as` binding name of an earlier Plugin Call node in the same lane. */
      alias: string
      /** Optional record field on the command's return type. */
      field?: string
    }
  | {
      kind: 'transform_output'
      /** Upstream TransformNode ID in the same lane (compiled inline into `<expression v="1">`). */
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
// Triggers, conditions, and transforms
// ---------------------------------------------------------------------------

/** One structured event on a Trigger node (compiles to a rule header, FR-AUTO-152–156, FR-AUTO-226). */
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

export interface ConditionGroup {
  combinator: 'and' | 'or'
  rows: ConditionRow[]
}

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

export type DateOp =
  | 'add_days'
  | 'sub_days'
  | 'add_hours'
  | 'since_now'
  | 'format'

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
    }
  | {
      kind: 'date_calc'
      op: DateOp
      base: SlotValue
      amount?: SlotValue
      format?: string
    }
  | {
      kind: 'expr'
      xml: string
    }

// ---------------------------------------------------------------------------
// Canvas nodes, lanes, edges, and graph
// ---------------------------------------------------------------------------

type FlowNodeCategory =
  | 'trigger'
  | 'formula'
  | 'condition'
  | 'transform'
  | 'for_each'
  | 'action'
  | 'plugin'

export type AddableNodeKind =
  | 'condition'
  | 'filter_rows'
  | 'column_aggregate'
  | 'math'
  | 'date_calc'
  | 'for_each'
  | 'set'
  | 'append'
  | 'call'

interface FlowNodeBase {
  id: string
  laneIndex: number
  category: FlowNodeCategory
  /** Enclosing For-Each node ID when this action runs inside a loop body. */
  parentLoopId?: string
  /** Order index inside its section (condition, transform, action, or loop body). */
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

export type ConditionNode = FlowNodeBase & {
  kind: 'condition'
  group: ConditionGroup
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
  | ConditionNode
  | TransformNode
  | ForEachNode
  | SetNode
  | AppendNode
  | CallNode

export interface FlowEdge {
  id: string
  kind: 'exec' | 'data'
  fromNodeId: string
  toNodeId: string
  label?: string
  dataType?: string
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

export interface FlowLane {
  index: number
  isFormula: boolean
  triggerNodeId: string
  conditionNodeIds: string[]
  transformNodeIds: string[]
  actionNodeIds: string[]
  /** Single watched value if every event in the lane watches it (`Header::scope`). */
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

// ---------------------------------------------------------------------------
// Type-filtered operator & aggregation catalogs (aligned with catalog.rs)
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
  ALL_OPERATORS.is_empty,
  ALL_OPERATORS.is_set,
]

/** Returns only operators valid for `type`, making type-mismatched conditions impossible. */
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
        ALL_OPERATORS.is_empty,
        ALL_OPERATORS.is_set,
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
    case 'user':
    case 'reference':
    case 'coordinates':
    case 'dict':
    case 'record':
      return [
        ALL_OPERATORS.eq,
        ALL_OPERATORS.neq,
        ALL_OPERATORS.is_empty,
        ALL_OPERATORS.is_set,
      ]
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
        if (base.type === 'dict')
          return { type: 'list', item: { type: 'string' } }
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
      if (config.op === 'div') return { type: 'float' }
      const l = resolveSlotValueType(config.left, graph, values, catalog)
      const r = config.right
        ? resolveSlotValueType(config.right, graph, values, catalog)
        : l
      if (l.type === 'integer' && r.type === 'integer')
        return { type: 'integer' }
      return { type: 'float' }
    }
    case 'date_calc':
      if (config.op === 'since_now') return { type: 'duration' }
      if (config.op === 'format') return { type: 'string' }
      return { type: 'time' }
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
// Structural node IDs & graph construction/mutation helpers
// ---------------------------------------------------------------------------

export const triggerNodeId = (laneIndex: number): string =>
  `r${laneIndex}:trigger`
export const conditionNodeId = (laneIndex: number, index: number): string =>
  `r${laneIndex}:cond:${index}`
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

/** Creates a fresh empty automation flow graph in `rules` or `formula` mode (FR-AUTO-192). */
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
        conditionNodeIds: [],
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

/** Collects all `transform_output` node IDs directly referenced inside `node`. */
function referencedTransformIds(node: FlowNode): string[] {
  const ids = new Set<string>()
  const walkRef = (ref: ValueRef | null | undefined): void => {
    if (ref?.kind === 'transform_output') ids.add(ref.nodeId)
  }
  const walkSlot = (slot: SlotValue | undefined): void => {
    if (!slot) return
    if (slot.kind === 'ref') walkRef(slot.ref)
    else if (slot.kind === 'template') {
      for (const seg of slot.segments) {
        if (seg.kind === 'ref') walkRef(seg.ref)
      }
    } else if (slot.kind === 'conditional') {
      walkGroup(slot.condition)
      walkSlot(slot.whenTrue)
      walkSlot(slot.whenFalse)
    }
  }
  const walkGroup = (group: ConditionGroup): void => {
    for (const row of group.rows) {
      if (row.kind === 'compare') {
        walkSlot(row.left)
        walkSlot(row.right)
      }
    }
  }
  switch (node.kind) {
    case 'condition':
      walkGroup(node.group)
      break
    case 'transform':
      if (node.config.kind === 'filter_rows') {
        walkRef(node.config.source)
        walkGroup(node.config.predicate)
      } else if (node.config.kind === 'column_aggregate') {
        walkRef(node.config.source)
      } else if (node.config.kind === 'math') {
        walkSlot(node.config.left)
        walkSlot(node.config.right)
      } else if (node.config.kind === 'date_calc') {
        walkSlot(node.config.base)
        walkSlot(node.config.amount)
      }
      break
    case 'for_each':
      walkSlot(node.list)
      break
    case 'set':
    case 'append':
      walkSlot(node.value)
      break
    case 'call':
      for (const arg of node.args) walkSlot(arg)
      break
    default:
      break
  }
  return [...ids]
}

/** Collects all `call_result` aliases directly referenced inside `node`. */
function referencedCallAliases(node: FlowNode): string[] {
  const aliases = new Set<string>()
  const walkRef = (ref: ValueRef | null | undefined): void => {
    if (ref?.kind === 'call_result' && ref.alias.trim() !== '') {
      aliases.add(ref.alias.trim())
    }
  }
  const walkSlot = (slot: SlotValue | undefined): void => {
    if (!slot) return
    if (slot.kind === 'ref') walkRef(slot.ref)
    else if (slot.kind === 'template') {
      for (const seg of slot.segments) {
        if (seg.kind === 'ref') walkRef(seg.ref)
      }
    } else if (slot.kind === 'conditional') {
      walkGroup(slot.condition)
      walkSlot(slot.whenTrue)
      walkSlot(slot.whenFalse)
    }
  }
  const walkGroup = (group: ConditionGroup): void => {
    for (const row of group.rows) {
      if (row.kind === 'compare') {
        walkSlot(row.left)
        walkSlot(row.right)
      }
    }
  }
  switch (node.kind) {
    case 'condition':
      walkGroup(node.group)
      break
    case 'transform':
      if (node.config.kind === 'filter_rows') {
        walkRef(node.config.source)
        walkGroup(node.config.predicate)
      } else if (node.config.kind === 'column_aggregate') {
        walkRef(node.config.source)
      } else if (node.config.kind === 'math') {
        walkSlot(node.config.left)
        walkSlot(node.config.right)
      } else if (node.config.kind === 'date_calc') {
        walkSlot(node.config.base)
        walkSlot(node.config.amount)
      }
      break
    case 'for_each':
      walkSlot(node.list)
      break
    case 'set':
    case 'append':
      walkSlot(node.value)
      break
    case 'call':
      for (const arg of node.args) walkSlot(arg)
      break
    default:
      break
  }
  return [...aliases]
}

/** Computes a lane's lexical scope (if all events in the trigger watch the same single value). */
function computeLaneScope(
  triggerNode: FlowNode | undefined,
  values?: ExpressionValues,
): { scope: LaneScope | null; hasSchedule: boolean } {
  if (triggerNode?.kind !== 'trigger') {
    return { scope: null, hasSchedule: false }
  }
  const hasSchedule = triggerNode.events.some((e) => e.kind === 'schedule')
  if (hasSchedule || triggerNode.events.length === 0) {
    return { scope: null, hasSchedule }
  }
  const first = triggerNode.events[0]
  if (first.kind !== 'value_change') return { scope: null, hasSchedule }
  const allSame = triggerNode.events.every(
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

/** Rebuilds all execution (`exec`) and data-flow (`data`) edges and lane metadata. */
export function finalizeGraph(
  graph: FlowGraph,
  values?: ExpressionValues,
): FlowGraph {
  const edges: FlowEdge[] = []
  const lanes: FlowLane[] = graph.lanes.map((lane) => {
    const triggerNode = graph.nodes[lane.triggerNodeId]
    const { scope, hasSchedule } = computeLaneScope(triggerNode, values)
    const laneNodes = [
      ...lane.actionNodeIds,
      ...lane.actionNodeIds.flatMap((aid) => {
        const node = graph.nodes[aid]
        return node?.kind === 'for_each' ? node.bodyNodeIds : []
      }),
    ]
    const hasPluginCall = laneNodes.some(
      (nid) => graph.nodes[nid]?.kind === 'call',
    )

    // Execution pipeline: Trigger -> Conditions (chained) -> Actions (chained)
    const chain = [
      lane.triggerNodeId,
      ...lane.conditionNodeIds,
      ...lane.actionNodeIds,
    ].filter((nid) => Boolean(graph.nodes[nid]))
    for (let i = 0; i < chain.length - 1; i += 1) {
      const fromNodeId = chain[i]
      const toNodeId = chain[i + 1]
      const fromNode = graph.nodes[fromNodeId]
      edges.push({
        id: `exec:${fromNodeId}->${toNodeId}`,
        kind: 'exec',
        fromNodeId,
        toNodeId,
        label: fromNode?.kind === 'condition' ? 'Pass' : undefined,
        insertAt: { laneIndex: lane.index, afterNodeId: fromNodeId },
      })
    }

    // For-Each internal body chain
    for (const aid of lane.actionNodeIds) {
      const node = graph.nodes[aid]
      if (node?.kind !== 'for_each') continue
      for (let i = 0; i < node.bodyNodeIds.length - 1; i += 1) {
        const fromNodeId = node.bodyNodeIds[i]
        const toNodeId = node.bodyNodeIds[i + 1]
        edges.push({
          id: `exec:${fromNodeId}->${toNodeId}`,
          kind: 'exec',
          fromNodeId,
          toNodeId,
          insertAt: {
            laneIndex: lane.index,
            parentLoopId: aid,
            afterNodeId: fromNodeId,
          },
        })
      }
    }

    // Data-flow wires: Trigger/Source -> Transform, Transform -> consumer, Call -> consumer
    const callByAlias = new Map<string, string>()
    for (const nid of laneNodes) {
      const n = graph.nodes[nid]
      if (n?.kind === 'call' && n.as.trim() !== '') {
        callByAlias.set(n.as.trim(), nid)
      }
    }

    const allConsumers = [
      ...lane.transformNodeIds,
      ...lane.conditionNodeIds,
      ...lane.actionNodeIds,
      ...lane.actionNodeIds.flatMap((aid) => {
        const node = graph.nodes[aid]
        return node?.kind === 'for_each' ? node.bodyNodeIds : []
      }),
    ]
    for (const targetId of allConsumers) {
      const consumer = graph.nodes[targetId]
      if (!consumer) continue
      const txRefs = referencedTransformIds(consumer)
      for (const txId of txRefs) {
        const tx = graph.nodes[txId]
        if (tx?.kind !== 'transform' || txId === targetId) continue
        edges.push({
          id: `data:${txId}->${targetId}`,
          kind: 'data',
          fromNodeId: txId,
          toNodeId: targetId,
          label: tx.label || transformDefaultLabel(tx, values),
          dataType: typeLabel(tx.outputType),
        })
      }
      // If a transform reads the lane's trigger/scoped value directly (no upstream transform), connect from trigger
      if (consumer.kind === 'transform' && txRefs.length === 0) {
        edges.push({
          id: `data:${lane.triggerNodeId}->${targetId}`,
          kind: 'data',
          fromNodeId: lane.triggerNodeId,
          toNodeId: targetId,
        })
      }
      for (const alias of referencedCallAliases(consumer)) {
        const callId = callByAlias.get(alias)
        if (callId && callId !== targetId) {
          edges.push({
            id: `data:${callId}->${targetId}`,
            kind: 'data',
            fromNodeId: callId,
            toNodeId: targetId,
            label: alias,
          })
        }
      }
    }

    return { ...lane, scope, hasSchedule, hasPluginCall }
  })

  return { ...graph, lanes, edges }
}

/** Checks whether adding `kind` at the target position obeys every core rule by construction. */
export function canAddNodeKind(
  graph: FlowGraph,
  laneIndex: number,
  kind: AddableNodeKind,
  parentLoopId?: string,
  catalog?: PluginCatalog | null,
): { allowed: true } | { allowed: false; reason: string } {
  const lane = graph.lanes[laneIndex]
  if (!lane) return { allowed: false, reason: 'No rule lane selected' }
  if (lane.isFormula) {
    if (
      kind === 'condition' ||
      kind === 'for_each' ||
      kind === 'append' ||
      kind === 'call'
    ) {
      return {
        allowed: false,
        reason:
          'Formulas hold value assignments and transforms only; convert to a triggered flow for conditions, loops, or plugin calls',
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
      kind === 'filter_rows' ||
      kind === 'column_aggregate' ||
      kind === 'math' ||
      kind === 'date_calc'
    ) {
      return {
        allowed: false,
        reason: 'Add conditions and transforms on the lane before the loop',
      }
    }
  }
  if (kind === 'call') {
    const triggerNode = graph.nodes[lane.triggerNodeId]
    const hasValueTrigger =
      triggerNode?.kind === 'trigger' &&
      triggerNode.events.some((e) => e.kind === 'value_change')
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

/** Adds a new rule lane to a rules-mode graph (capped at `MAX_RULES = 16`). */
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
        conditionNodeIds: [],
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

/** Converts a Formula graph into a Rules graph with an empty Trigger node (`FR-AUTO-196`). */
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
      lanes: [{ ...lane, isFormula: false }],
      nodes: { ...graph.nodes, [tId]: triggerNode },
    },
    values,
  )
}

/** Re-indexes all lanes and node IDs cleanly after lane removal or reorder, remapping `ui.nodes` & `transform_output` refs. */
function reindexGraph(
  graph: FlowGraph,
  laneOrder: readonly FlowLane[],
  values?: ExpressionValues,
): FlowGraph {
  const idMap = new Map<string, string>()
  const nextNodes: Record<string, FlowNode> = {}
  const nextLanes: FlowLane[] = []

  laneOrder.forEach((lane, newLaneIndex) => {
    const newTriggerId = triggerNodeId(newLaneIndex)
    idMap.set(lane.triggerNodeId, newTriggerId)

    const newCondIds = lane.conditionNodeIds.map((oldId, i) => {
      const nextId = conditionNodeId(newLaneIndex, i)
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

    nextLanes.push({
      ...lane,
      index: newLaneIndex,
      triggerNodeId: newTriggerId,
      conditionNodeIds: newCondIds,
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

  const remapGroup = (group: ConditionGroup): ConditionGroup => ({
    ...group,
    rows: group.rows.map((row) =>
      row.kind === 'compare'
        ? { ...row, left: remapSlot(row.left), right: remapSlot(row.right) }
        : row,
    ),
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
      case 'condition':
        return { ...base, kind: 'condition', group: remapGroup(oldNode.group) }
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
          }
        } else if (cfg.kind === 'date_calc') {
          nextCfg = {
            ...cfg,
            base: remapSlot(cfg.base),
            amount: cfg.amount ? remapSlot(cfg.amount) : undefined,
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
    const tOld = graph.nodes[lane.triggerNodeId]
    const triggerNewId = idMap.get(lane.triggerNodeId)
    if (tOld && triggerNewId) {
      nextNodes[triggerNewId] = remapNode(tOld, triggerNewId, newLaneIndex, 0)
    }
    lane.conditionNodeIds.forEach((oldId, i) => {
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
  )
}

/** Removes a rule lane by index and re-indexes remaining lanes & `ui.nodes`. */
export function removeLane(
  graph: FlowGraph,
  laneIndex: number,
  values?: ExpressionValues,
): FlowGraph {
  const remaining = graph.lanes.filter((_, i) => i !== laneIndex)
  return reindexGraph(graph, remaining, values)
}

/** Moves a rule lane up or down (`FR-AUTO-194`), preserving dragged positions with it. */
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

/** Adds a new typed node to a lane (or inside a For-Each loop body). */
export function addNodeToLane(
  graph: FlowGraph,
  laneIndex: number,
  kind: AddableNodeKind,
  options?: {
    parentLoopId?: string
    afterNodeId?: string
    values?: ExpressionValues
    catalog?: PluginCatalog | null
  },
): { graph: FlowGraph; nodeId: string } | null {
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
    conditionNodeIds: [...l.conditionNodeIds],
    transformNodeIds: [...l.transformNodeIds],
    actionNodeIds: [...l.actionNodeIds],
  }))
  const targetLane = lanes[laneIndex]
  const tempId = `__new_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

  let created: FlowNode
  if (kind === 'condition') {
    created = {
      id: tempId,
      laneIndex,
      category: 'condition',
      orderIndex: targetLane.conditionNodeIds.length,
      kind: 'condition',
      group: createEmptyConditionGroup(),
    }
    const idx = options?.afterNodeId
      ? targetLane.conditionNodeIds.indexOf(options.afterNodeId)
      : -1
    if (idx >= 0) targetLane.conditionNodeIds.splice(idx + 1, 0, tempId)
    else targetLane.conditionNodeIds.push(tempId)
  } else if (
    kind === 'filter_rows' ||
    kind === 'column_aggregate' ||
    kind === 'math' ||
    kind === 'date_calc'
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
            : {
                kind: 'date_calc',
                op: 'add_days',
                base: { kind: 'ref', ref: { kind: 'clock', which: 'today' } },
                amount: { kind: 'literal', valueType: 'integer', value: 1 },
              }
    created = {
      id: tempId,
      laneIndex,
      category: 'transform',
      orderIndex: targetLane.transformNodeIds.length,
      kind: 'transform',
      config,
      outputType: { type: 'any' },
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
      const idx = options?.afterNodeId
        ? targetLane.actionNodeIds.indexOf(options.afterNodeId)
        : -1
      if (idx >= 0) targetLane.actionNodeIds.splice(idx + 1, 0, tempId)
      else targetLane.actionNodeIds.push(tempId)
    }
  }

  nodes[tempId] = created
  const draftGraph: FlowGraph = { ...graph, lanes, nodes }
  // Capture final structural ID of `tempId` by inspecting where it lands after reindex.
  const reindexed = reindexGraph(draftGraph, lanes, options?.values)
  const finalLane = reindexed.lanes[laneIndex]
  let finalId = tempId
  if (kind === 'condition') {
    const pos = targetLane.conditionNodeIds.indexOf(tempId)
    finalId = finalLane.conditionNodeIds[pos] ?? finalId
  } else if (
    kind === 'filter_rows' ||
    kind === 'column_aggregate' ||
    kind === 'math' ||
    kind === 'date_calc'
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
  // Recompute downstream transforms in the same lane if any transform changed.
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
  return finalizeGraph({ ...graph, nodes: nextNodes }, values)
}

/** Removes a non-trigger node (and clears dangling references to a removed transform). */
export function removeNode(
  graph: FlowGraph,
  nodeId: string,
  values?: ExpressionValues,
): FlowGraph {
  const node = graph.nodes[nodeId]
  if (!node || node.kind === 'trigger' || node.kind === 'formula_source') {
    return graph
  }
  const scrubSlot = (slot: SlotValue): SlotValue => {
    if (
      slot.kind === 'ref' &&
      slot.ref.kind === 'transform_output' &&
      slot.ref.nodeId === nodeId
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
              seg.ref.kind === 'transform_output' &&
              seg.ref.nodeId === nodeId
            ),
        ),
      }
    }
    if (slot.kind === 'conditional') {
      return {
        kind: 'conditional',
        condition: scrubGroup(slot.condition),
        whenTrue: scrubSlot(slot.whenTrue),
        whenFalse: scrubSlot(slot.whenFalse),
      }
    }
    return slot
  }
  const scrubGroup = (group: ConditionGroup): ConditionGroup => ({
    ...group,
    rows: group.rows.map((row) =>
      row.kind === 'compare'
        ? { ...row, left: scrubSlot(row.left), right: scrubSlot(row.right) }
        : row,
    ),
  })

  const nodes: Record<string, FlowNode> = {}
  const removedIds = new Set<string>([nodeId])
  if (node.kind === 'for_each') {
    for (const bid of node.bodyNodeIds) removedIds.add(bid)
  }

  for (const [id, entry] of Object.entries(graph.nodes)) {
    if (removedIds.has(id)) continue
    if (entry.kind === 'condition') {
      nodes[id] = { ...entry, group: scrubGroup(entry.group) }
    } else if (entry.kind === 'transform') {
      const cfg = entry.config
      let nextCfg = cfg
      if (cfg.kind === 'filter_rows') {
        nextCfg = {
          ...cfg,
          source:
            cfg.source?.kind === 'transform_output' &&
            cfg.source.nodeId === nodeId
              ? null
              : cfg.source,
          predicate: scrubGroup(cfg.predicate),
        }
      } else if (cfg.kind === 'column_aggregate') {
        nextCfg = {
          ...cfg,
          source:
            cfg.source?.kind === 'transform_output' &&
            cfg.source.nodeId === nodeId
              ? null
              : cfg.source,
        }
      } else if (cfg.kind === 'math') {
        nextCfg = {
          ...cfg,
          left: scrubSlot(cfg.left),
          right: cfg.right ? scrubSlot(cfg.right) : undefined,
        }
      } else if (cfg.kind === 'date_calc') {
        nextCfg = {
          ...cfg,
          base: scrubSlot(cfg.base),
          amount: cfg.amount ? scrubSlot(cfg.amount) : undefined,
        }
      }
      nodes[id] = { ...entry, config: nextCfg }
    } else if (entry.kind === 'for_each') {
      nodes[id] = {
        ...entry,
        list: scrubSlot(entry.list),
        bodyNodeIds: entry.bodyNodeIds.filter((bid) => !removedIds.has(bid)),
      }
    } else if (entry.kind === 'set' || entry.kind === 'append') {
      nodes[id] = { ...entry, value: scrubSlot(entry.value) }
    } else if (entry.kind === 'call') {
      nodes[id] = { ...entry, args: entry.args.map(scrubSlot) }
    } else {
      nodes[id] = entry
    }
  }

  const lanes = graph.lanes.map((lane) => ({
    ...lane,
    conditionNodeIds: lane.conditionNodeIds.filter((id) => !removedIds.has(id)),
    transformNodeIds: lane.transformNodeIds.filter((id) => !removedIds.has(id)),
    actionNodeIds: lane.actionNodeIds.filter((id) => !removedIds.has(id)),
  }))

  return reindexGraph({ ...graph, lanes, nodes }, lanes, values)
}

/** Moves an action up/down within its lane or loop body. */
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
// Available Data Pills (strictly respecting DR-0071 lexical scope & loops)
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

  // 1. Trigger outputs (scoped change outputs ONLY when lane.scope holds, FR-AUTO-162!)
  if (lane.scope) {
    const { attrs, label, parts, type } = lane.scope
    pills.push({
      id: `trigger:current`,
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

  // 4. Upstream Plugin Call outputs (earlier Call nodes in the same lane with `as`)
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
    // Offer direct Stage 3 column projections `#Table.#Col` for every table column.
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
  if (!lane.scope || !ref) return false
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
  for (let i = 0; i < group.rows.length; i++) {
    const row = group.rows[i]
    const label = `${prefix} ${i + 1}`
    if (row.kind === 'expr') {
      if (isXmlEmpty(row.xml)) {
        issues.push(`${label}: write an expression`)
      }
      continue
    }
    const leftOk = isSlotComplete(row.left, graph, visited)
    const takesRight = operatorSpec(row.operator).takesRight
    const rightOk = !takesRight || isSlotComplete(row.right, graph, visited)
    if (!leftOk && !rightOk) {
      issues.push(`${label}: pick a left value and comparison value`)
    } else if (!leftOk) {
      issues.push(`${label}: pick a left value`)
    } else if (!rightOk) {
      issues.push(`${label}: enter or pick a comparison value`)
    }
  }
  return issues
}

function collectConditionalSlotProblems(
  slot: SlotValue,
  graph: FlowGraph,
  ruleIndex: number,
  actionIndex: number,
  nodeId: string,
  out: AutomationProblem[],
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
      message:
        issues[0] ??
        'If / Else value: complete the condition and both branches',
    })
  }
}

/**
 * Client-side completeness checks on the visual `FlowGraph` (DR-0076, FR-AUTO-230, FR-AUTO-231):
 * flags empty/incomplete Condition nodes or rows, incomplete Transform nodes (`filter_rows`
 * predicates, missing sources, missing binary `math`/`date_calc` operands), and incomplete
 * `If / Else` slots so they are never silently dropped on Save.
 */
export function graphProblems(graph: FlowGraph): AutomationProblem[] {
  const problems: AutomationProblem[] = []

  for (const lane of graph.lanes) {
    // 1. Condition nodes & individual rows
    for (let condIdx = 0; condIdx < lane.conditionNodeIds.length; condIdx++) {
      const cid = lane.conditionNodeIds[condIdx]
      const node = graph.nodes[cid]
      if (node?.kind !== 'condition') continue
      for (const message of conditionGroupMessages(
        node.group,
        graph,
        'Condition',
      )) {
        problems.push({
          part: 'condition',
          index: condIdx,
          rule: lane.index,
          nodeId: node.id,
          message,
        })
      }
    }

    // 2. Transform nodes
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
              message: 'Filter Rows: pick a table, checklist, or list',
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
              message: 'Aggregate: pick a table, checklist, or list',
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
              message: 'Math: pick or enter the left value',
            })
          }
          const isBinary =
            cfg.op === 'add' ||
            cfg.op === 'sub' ||
            cfg.op === 'mul' ||
            cfg.op === 'div'
          if (isBinary && (!cfg.right || !isSlotComplete(cfg.right, graph))) {
            problems.push({
              part: 'definition',
              rule: lane.index,
              nodeId: node.id,
              message: 'Math: pick or enter the right value',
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
              message: 'Date calculation: pick a date value',
            })
          }
          const takesAmount =
            cfg.op === 'add_days' ||
            cfg.op === 'sub_days' ||
            cfg.op === 'add_hours'
          if (
            takesAmount &&
            (!cfg.amount || !isSlotComplete(cfg.amount, graph))
          ) {
            problems.push({
              part: 'definition',
              rule: lane.index,
              nodeId: node.id,
              message: 'Date calculation: enter an amount',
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
              message: 'Transform: write an expression',
            })
          }
          break
        }
      }
    }

    // 3. Incomplete If / Else value slots inside actions
    for (let actIdx = 0; actIdx < lane.actionNodeIds.length; actIdx++) {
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
  }

  return problems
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
      const targetId =
        lane.conditionNodeIds[problem.index] ??
        lane.conditionNodeIds[0] ??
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
        ? tx.label?.trim() || transformDefaultLabel(tx, values)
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
    case 'condition': {
      if (node.group.rows.length === 0) return 'Add a condition…'
      const first = node.group.rows[0]
      const head =
        first.kind === 'expr'
          ? 'Custom expression'
          : `${slotShortSummary(first.left, values, graph)} ${operatorSpec(first.operator).label}${operatorSpec(first.operator).takesRight ? ` ${slotShortSummary(first.right, values, graph)}` : ''}`
      return node.group.rows.length > 1
        ? `${head} (${node.group.combinator.toUpperCase()} +${node.group.rows.length - 1})`
        : head
    }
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
      if (!node.pluginAlias || !node.functionName)
        return 'Pick a plugin command…'
      return `${node.pluginAlias}.${node.functionName}(…)${node.as ? ` → ${node.as}` : ''}`
  }
}
