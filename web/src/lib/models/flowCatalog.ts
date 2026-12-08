/**
 * Graph-First Automation Flow IR types, type-filtered operator/transform
 * catalogs (aligned 1:1 with `crates/planrs-automation/src/dsl/service/catalog.rs`),
 * pure port/slot type resolution, graph reachability (`FR-AUTO-236`), and
 * lossless `StoredFlowGraph` serialization (`DR-0077`, `FR-AUTO-237`).
 *
 * Pure TypeScript with zero DOM/Svelte dependencies and zero circular imports
 * across the `flow*` model layer.
 */
import type { PluginCatalog } from '@/lib/api/plugins'
import type {
  ExpressionValue,
  ExpressionValues,
} from '@/lib/components/automations/expressionValues'
import {
  type AutomationHandle,
  type AutomationProblem,
  type DslType,
  handleType,
  type PageVariable,
  type ScheduleBlock,
  type ValueType,
} from './automations'
import {
  FLOW_SCHEMA_VERSION,
  MAX_EVENTS,
  MAX_FLOW_NODES,
  MAX_RULES,
  MAX_UI_COORD,
  MIN_UI_COORD,
  type NodePosition,
  type RuleTarget,
  type StoredFlowEdge,
  type StoredFlowGraph,
  type StoredFlowNode,
  sanitizeFlowGraph,
} from './rulesDraft'

export {
  MAX_EVENTS,
  MAX_FLOW_NODES,
  MAX_RULES,
  MAX_UI_COORD,
  MIN_UI_COORD,
  type NodePosition,
  type RuleTarget,
  type StoredFlowGraph,
}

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
      /** Enclosing For-Each or Map-List item name (`item`, `row`, etc.). */
      item: string
      /** Checklist entry or record field (`checked`, `label`, custom key). */
      field?: string
      /** Table row column UUID. */
      column?: string
      /** Whether to read the pre-change value `old(item.field)` (FR-AUTO-167). */
      old?: boolean
      /** Optional enclosing loop/map container ID for disambiguating sibling loops sharing an item name. */
      loopId?: string
    }
  | {
      kind: 'call_result'
      /** `as` binding name of an earlier Plugin Call node in the same execution chain. */
      alias: string
      /** Optional record field on the command's return type. */
      field?: string
    }
  | {
      kind: 'transform_output'
      /** Upstream TransformNode ID (compiled inline into `<expression v="1">`). */
      nodeId: string
      /** Optional field projected from a record or list-of-records transform output (`field_out:<field>`). */
      field?: string
      /** Optional table column UUID projected from a row or table transform output (`col_out:<colId>`). */
      column?: string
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

/** Exact DSL record shape of an own-page checklist entry (`FR-AUTO-238`). */
export const CHECKLIST_ENTRY_TYPE: DslType = {
  type: 'record',
  fields: {
    checked: { type: 'boolean' },
    label: { type: 'string' },
  },
}

const COORDINATES_RECORD_SHAPE: Extract<DslType, { type: 'record' }> = {
  type: 'record',
  fields: {
    lat: { type: 'float' },
    lng: { type: 'float' },
  },
}

/**
 * Returns the structural record shape for any record `DslType` or built-in
 * structured type with known fields (such as `coordinates` -> `{ lat, lng }`),
 * enabling dynamic schema-driven object creation, compatibility checks, and
 * field editors without hardcoding per-shape branches (`FR-AUTO-251`).
 */
export function recordShapeOf(
  t: DslType | null | undefined,
): Extract<DslType, { type: 'record' }> | null {
  if (!t) return null
  if (t.type === 'record') return t
  if (t.type === 'coordinates') return COORDINATES_RECORD_SHAPE
  return null
}

function isChecklistEntryType(t: DslType | null | undefined): boolean {
  if (t?.type !== 'record') return false
  const keys = Object.keys(t.fields)
  return (
    keys.length === 2 &&
    t.fields.checked?.type === 'boolean' &&
    t.fields.label?.type === 'string'
  )
}

function isCoordinatesRecordShape(t: DslType | null | undefined): boolean {
  if (t?.type !== 'record') return false
  const keys = Object.keys(t.fields)
  if (keys.length !== 2 || !('lat' in t.fields) || !('lng' in t.fields)) {
    return false
  }
  const isNum = (f: DslType) =>
    f.type === 'float' || f.type === 'integer' || f.type === 'any'
  return isNum(t.fields.lat) && isNum(t.fields.lng)
}

const FLOW_VALUE_TYPE_LABELS: Record<ValueType, string> = {
  string: 'string',
  url: 'url',
  reference: 'page',
  user: 'user',
  integer: 'int',
  float: 'float',
  boolean: 'bool',
  date: 'date',
  list: 'list',
  dict: 'dict',
  coordinates: 'place',
  color: 'color',
}

/**
 * Concise technical type label used across the visual flow editor (tooltips,
 * full schemas, accessible names, wire labels, and mismatch reasons;
 * `FR-AUTO-252`).
 */
export function flowTypeLabel(t: DslType): string {
  switch (t.type) {
    case 'any':
      return 'any'
    case 'nothing':
      return 'null'
    case 'record':
      return `{ ${Object.entries(t.fields)
        .map(([name, field]) => `${name}: ${flowTypeLabel(field)}`)
        .join(', ')} }`
    case 'list':
      return `[]${t.item ? flowTypeLabel(t.item) : 'any'}`
    case 'time':
      return 'date'
    case 'duration':
      return 'duration'
    default:
      return FLOW_VALUE_TYPE_LABELS[t.type]
  }
}

/**
 * Compact display label for card headers, port rows, palettes, and inspector
 * badges (`FR-AUTO-250`, `FR-AUTO-252`); full `flowTypeLabel(t)` stays in
 * tooltips and accessible names.
 */
export function compactTypeLabel(t: DslType): string {
  if (isChecklistEntryType(t)) return 'entry'
  if (isCoordinatesRecordShape(t)) return 'place'
  if (t.type === 'record') return 'object'
  if (t.type === 'list') {
    if (isChecklistEntryType(t.item)) return 'checklist'
    return `[]${t.item ? compactTypeLabel(t.item) : 'any'}`
  }
  return flowTypeLabel(t)
}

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
      kind: 'record'
      fields: Record<string, SlotValue>
    }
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
  | 'list_any'
  | 'list_all'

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
      /** Item predicate for `list_any` (`list.any(|entry| …)`) and `list_all` (`list.all(|entry| …)`). */
      itemPredicate?: ConditionGroup
      /** Lambda item variable name for `list_any` / `list_all` (defaults to `'entry'`). */
      itemName?: string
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

/** One output field mapping on an `Object Transform` block (`FR-AUTO-239`). */
export interface ObjectTransformField {
  id: string
  /** Output key name (`label`, `checked`, …). */
  key: string
  /**
   * Copy a field from the input object / current list item (`'$self'` copies
   * the whole scalar or object item directly).
   */
  fromField?: string
  /** Copy a table column UUID from the input row / current list item. */
  fromColumn?: string
  /** Inline fallback value when not copying a field or wired via `field:<id>`. */
  value: SlotValue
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
      kind: 'list_item'
      source: ValueRef | null
      mode: 'first' | 'last' | 'index'
      index: SlotValue
    }
  | {
      kind: 'object_transform'
      source: ValueRef | null
      itemName: string
      mode: 'object' | 'merge' | 'list' | 'extract'
      fields: ObjectTransformField[]
      extractField?: string
      extractColumn?: string
      /** Cached list-mode hint when compiling without live `ExpressionValues`. */
      sourceIsList?: boolean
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
      kind: 'plugin_query'
      pluginAlias: string
      functionName: string
      args: SlotValue[]
      /** Optional field extracted from a record-typed plugin query result (e.g. `weather.current(place).temperature`). */
      field?: string
    }
  | {
      kind: 'expr'
      xml: string
    }

// ---------------------------------------------------------------------------
// Graph-First Nodes, Ports, Explicit Edges, and FlowGraph (DR-0077, FR-AUTO-237)
// ---------------------------------------------------------------------------

type PortSide = 'in' | 'out'
export type PortKind = 'bool' | 'data'

/** One explicit named magnetic port on a canvas block (Postman Flows geometry). */
export interface NodePort {
  id: string
  side: PortSide
  kind: PortKind
  label: string
  valueType?: DslType | null
  /** Exact vertical center offset (px) from the top of the node card. */
  offsetY: number
  /** When true, the port label can be edited inline directly on the canvas card (e.g. Compose field keys). */
  editable?: boolean
}

export type FlowNodeCategory =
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
  | 'trigger'
  | 'value_source'
  | 'condition'
  | 'logic_gate'
  | 'filter_rows'
  | 'column_aggregate'
  | 'list_item'
  | 'object_transform'
  | 'compose'
  | 'math'
  | 'date_calc'
  | 'string_op'
  | 'plugin_query'
  | 'map_list'
  | 'for_each'
  | 'set'
  | 'append'
  | 'call'

interface FlowNodeBase {
  /** Immutable stable node ID (`n1`, `n2`, …). Never reindexed. */
  id: string
  category: FlowNodeCategory
  /** Explicit canvas coordinate (20px grid by default). */
  pos: NodePosition
  /** Enclosing For-Each node ID when this node lives inside a loop container. */
  parentLoopId?: string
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
 * First-class Value block (`#Status`, `#Confidence`, `old(#Status)`, `today`,
 * `item.#Amount`, `msg.ts`, or a structured constant / text template / record /
 * Clear `()` value) feeding explicit `data` wires rightward.
 * Persists on canvas until explicitly deleted.
 */
export type ValueSourceNode = FlowNodeBase & {
  kind: 'value_source'
  ref: ValueRef
  /**
   * When present, outputs a constant, text template, object/checklist entry
   * (`record`), Clear (`()`), or custom expression instead of `ref`.
   */
  value?: SlotValue
  /** Optional expected record schema (e.g. checklist entry) guiding field ports/forms. */
  recordType?: DslType
}

/**
 * Atomic single-predicate condition block with `left` (and optional `right`)
 * data input ports and `out` boolean output port.
 */
export type ConditionNode = FlowNodeBase & {
  kind: 'condition'
  row: ConditionRow
}

/**
 * Explicit boolean combinator (`Match All / AND`, `Match Any / OR`, `NOT`).
 * Inputs come strictly from explicit `bool` edges into `'in:0'`, `'in:1'`, …
 */
export type LogicGateNode = FlowNodeBase & {
  kind: 'logic_gate'
  op: LogicGateOp
  /** Number of visible boolean input slots (`>= 2` for `and`/`or`, `1` for `not`). */
  inputCount: number
}

export type TransformNode = FlowNodeBase & {
  kind: 'transform'
  config: TransformConfig
  outputType?: DslType
}

export type ForEachNode = FlowNodeBase & {
  kind: 'for_each'
  list: SlotValue
  item: string
  /** Ordered user-authored inner action node IDs (excludes anchored `loop_start` and `loop_end`). */
  bodyNodeIds: string[]
}

/**
 * First-class `Map List` transform container (`FR-AUTO-254`): takes an outer
 * `List` (`[]any`), maps each item between anchored `loop_start` (`Map Start`)
 * and `loop_end` (`Map End`) via pure values/transforms, and outputs a
 * dynamically typed `Result` (`[]T`), compiling to `<list>.map(|<item>| <body>)`.
 */
export type MapListNode = FlowNodeBase & {
  kind: 'map_list'
  list: SlotValue
  itemName: string
  /** Ordered user-authored inner node IDs (excludes anchored `loop_start` and `loop_end`). */
  bodyNodeIds: string[]
  outputType?: DslType
}

/**
 * Anchored, non-deletable left entry node inside a `for_each` (`Loop Start`)
 * or `map_list` (`Map Start`) container (`FR-AUTO-253`, `FR-AUTO-254`).
 */
export type LoopStartNode = FlowNodeBase & {
  kind: 'loop_start'
  parentLoopId: string
}

/**
 * Anchored, non-deletable right exit node inside a `for_each` (`Loop End`)
 * or `map_list` (`Map End`) container (`FR-AUTO-253`, `FR-AUTO-254`).
 */
export type LoopEndNode = FlowNodeBase & {
  kind: 'loop_end'
  parentLoopId: string
  /** Optional inline fallback mapped result when `map_list`'s `result` port is unwired. */
  result?: SlotValue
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
  | MapListNode
  | LoopStartNode
  | LoopEndNode
  | SetNode
  | AppendNode
  | CallNode

/** Explicit port-to-port wire (1:1 with `StoredFlowEdge`; legacy `'exec'` migrates to `'bool'` on load). */
export interface FlowEdge {
  id: string
  kind: 'bool' | 'data'
  fromNodeId: string
  fromPortId: string
  toNodeId: string
  toPortId: string
}

/**
 * Graph-First visual automation document (`DR-0077`, `FR-AUTO-237`):
 * explicit nodes with immutable stable IDs + coordinates and explicit
 * port-to-port edges. Zero `lanes[]`, zero edge synthesis.
 */
export interface FlowGraph {
  id: string
  name: string
  enabled: boolean
  mode: 'rules' | 'formula'
  /** Next monotonic numeric suffix for immutable node IDs (`n1`, `n2`, …). */
  nextId: number
  nodes: Record<string, FlowNode>
  edges: FlowEdge[]
}

/** Single-trigger watched value scope derived purely from graph reachability (`FR-AUTO-236`). */
export interface TriggerScope {
  triggerNodeId: string
  attrs: Readonly<Record<string, string>>
  label: string
  parts: ValueParts
  type: DslType
}

/** One selectable/draggable data pill (Connect-a-Value popover & slot pickers). */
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
  | 'list_item'
  | 'object_transform'
  | 'compose'
  | 'map_list'
  | 'math'
  | 'date_calc'
  | 'string_op'
  | 'plugin_query'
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
    listItemMode?: 'first' | 'last' | 'index'
    objectTransformMode?: 'object' | 'merge' | 'list' | 'extract'
    column?: string
    field?: string
    mathOp?: MathOp
    dateOp?: DateOp
    stringOp?: StringOp
    pluginAlias?: string
    functionName?: string
  }
}

export type PortConnectionCheck = { ok: true } | { ok: false; reason: string }

/**
 * Client or WASM problem enriched with `incomplete` so the canvas can keep
 * brand-new automations calm until Save is attempted (`FR-AUTO-234`, DR-0077)
 * while still surfacing real semantic errors immediately.
 */
export type FlowProblem = AutomationProblem & {
  incomplete?: boolean
}

/** One write site executed by a rule or helper function (DR-0078, FR-AUTO-198). */
export interface CompiledWriteSite {
  nodeId: string
  actionIndex: number
  /** Helper function name owning this write site when invoked via `Invoke`. */
  originFn?: string
}

/** One plugin Call site executed by a rule or helper function (FR-AUTO-133). */
export interface CompiledCallSite {
  nodeId: string
  actionIndex: number
}

/** Maps a compiled helper function back to its originating canvas nodes (DR-0078). */
export interface CompiledFunctionNodeMap {
  name: string
  entryNodeId: string
  actionIds: string[]
  extraActiveIds: string[]
  writeSites: CompiledWriteSite[]
  callSites: CompiledCallSite[]
}

/** Maps a compiled shape-2 rule index back to its originating canvas nodes. */
export interface CompiledRuleNodeMap {
  triggerIds: string[]
  conditionIds: string[]
  actionIds: string[]
  /** Additional canvas nodes (e.g. nested `If`/`else` & invoked function nodes) active in this rule. */
  extraActiveIds?: string[]
  /** All write sites executed by this rule (direct, inside `If`/`else`, or via `Invoke`). */
  writeSites?: CompiledWriteSite[]
  /** All plugin Call sites executed by this rule (direct, inside `If`/`else`, or via `Invoke`). */
  callSites?: CompiledCallSite[]
}

// ---------------------------------------------------------------------------
// Type-filtered operator, math, date, string & aggregation catalogs
// (strictly aligned with `crates/planrs-automation/src/dsl/service/catalog.rs`)
// ---------------------------------------------------------------------------

const ALL_OPERATORS: Record<ConditionOperator, OperatorSpec> = {
  eq: {
    id: 'eq',
    label: 'equals',
    symbol: '==',
    takesRight: true,
    rightKind: 'same',
  },
  neq: {
    id: 'neq',
    label: 'does not equal',
    symbol: '!=',
    takesRight: true,
    rightKind: 'same',
  },
  gt: {
    id: 'gt',
    label: 'greater than',
    symbol: '>',
    takesRight: true,
    rightKind: 'same',
  },
  gte: {
    id: 'gte',
    label: 'greater or equal',
    symbol: '>=',
    takesRight: true,
    rightKind: 'same',
  },
  lt: {
    id: 'lt',
    label: 'less than',
    symbol: '<',
    takesRight: true,
    rightKind: 'same',
  },
  lte: {
    id: 'lte',
    label: 'less or equal',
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
    label: 'equals true',
    symbol: '== true',
    takesRight: false,
  },
  is_false: {
    id: 'is_false',
    label: 'equals false',
    symbol: '== false',
    takesRight: false,
  },
  list_contains: {
    id: 'list_contains',
    label: 'contains',
    symbol: 'contains',
    takesRight: true,
    rightKind: 'item',
  },
  list_any: {
    id: 'list_any',
    label: 'any item matches',
    symbol: 'any',
    takesRight: false,
  },
  list_all: {
    id: 'list_all',
    label: 'all items match',
    symbol: 'all',
    takesRight: false,
  },
}

const DATE_OPERATORS: readonly OperatorSpec[] = [
  {
    id: 'eq',
    label: 'equals',
    symbol: '==',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'neq',
    label: 'does not equal',
    symbol: '!=',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'gt',
    label: 'after',
    symbol: '>',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'gte',
    label: 'on or after',
    symbol: '>=',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'lt',
    label: 'before',
    symbol: '<',
    takesRight: true,
    rightKind: 'same',
  },
  {
    id: 'lte',
    label: 'on or before',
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
        ALL_OPERATORS.list_contains,
        ALL_OPERATORS.list_any,
        ALL_OPERATORS.list_all,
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
    about: 'Round to the nearest int',
    arity: 'unary',
    resultType: () => ({ type: 'integer' }),
  },
  floor: {
    id: 'floor',
    label: 'Round down (Floor)',
    symbol: 'floor',
    about: 'Largest int at most the value',
    arity: 'unary',
    resultType: () => ({ type: 'integer' }),
  },
  ceil: {
    id: 'ceil',
    label: 'Round up (Ceil)',
    symbol: 'ceil',
    about: 'Smallest int at least the value',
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
// Parts, type compatibility, and variable/target helpers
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
export function isTriggerSpecificRef(ref: ValueRef): boolean {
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
    if (source.type === 'record' && expected.type === 'record') {
      const expKeys = Object.keys(expected.fields)
      const srcKeys = Object.keys(source.fields)
      if (expKeys.length === 0 || srcKeys.length === 0) return true
      return srcKeys.every(
        (k) =>
          k in expected.fields &&
          isTypeCompatible(source.fields[k], expected.fields[k]),
      )
    }
    return true
  }
  // Whole numbers widen cleanly to float numbers in the DSL.
  if (source.type === 'integer' && expected.type === 'float') return true
  // Structured records fit dictionary properties/slots (matches Rust `check.rs:fits`).
  if (source.type === 'record' && expected.type === 'dict') return true
  // Built-in structured shapes (e.g. `coordinates` = `{ lat, lng }`) match structurally
  // against records of compatible field shape, and `coordinates` also accepts `dict`
  // (matches Rust `check.rs:fits_plugin`, `FR-AUTO-251`).
  if (expected.type === 'coordinates' && source.type === 'dict') return true
  const srcShape = recordShapeOf(source)
  const expShape = recordShapeOf(expected)
  if (srcShape && expShape) {
    const expKeys = Object.keys(expShape.fields)
    const srcKeys = Object.keys(srcShape.fields)
    if (expKeys.length === 0) return true
    if (srcKeys.length === 0) return expected.type === 'record'
    return srcKeys.every(
      (k) =>
        k in expShape.fields &&
        isTypeCompatible(srcShape.fields[k], expShape.fields[k]),
    )
  }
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

export function sameValueAttrs(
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
export function dslTypeOfExpressionValue(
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
      return { type: 'list', item: { type: 'record', fields: {} } }
    case 'checklist':
      return { type: 'list', item: CHECKLIST_ENTRY_TYPE }
    case 'row':
      return { type: 'record', fields: {} }
    case 'entry':
      return CHECKLIST_ENTRY_TYPE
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
  const shape = recordShapeOf(record)
  if (shape) {
    if (field && shape.fields[field]) return shape.fields[field]
    if (column) {
      const colKey = `v_col_${column.replaceAll('-', '_')}`
      if (shape.fields[colKey]) return shape.fields[colKey]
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

export function isItemTarget(
  target: RuleTarget,
): target is { item: { field: string } } | { item: { column: string } } {
  return (
    'item' in target && typeof target.item === 'object' && target.item !== null
  )
}

/** True when `handle` is an own-page checklist (`FR-AUTO-238`). */
function isChecklistHandle(handle: AutomationHandle | undefined): boolean {
  if (handle?.kind !== 'list' || !handle.in_page) return false
  if (handle.source?.kind === 'checklist') return true
  if (handle.source?.kind === 'table') return false
  const keys = Object.keys(handle.fields)
  return keys.includes('label') && keys.includes('checked')
}

/**
 * Converts a `ValueRef` into a writable `RuleTarget` for `Set Value` or
 * `Add to List`, returning `null` if the reference is read-only or not a valid
 * target for `kind` (`FR-AUTO-238`).
 */
export function valueRefToRuleTarget(
  ref: ValueRef,
  kind: 'set' | 'append',
  values?: ExpressionValues,
  opts?: { parentLoopId?: string; loopReadOnly?: boolean },
): RuleTarget | null {
  if (ref.kind === 'item_field') {
    if (!opts?.parentLoopId || opts.loopReadOnly || ref.old) return null
    if (ref.column) {
      if (kind === 'append' && values) {
        const col = values.columns.find((c) => c.attrs.id === ref.column)
        if (!col || dslTypeOfExpressionValue(col, values).type !== 'list') {
          return null
        }
      }
      return { item: { column: ref.column } }
    }
    if (ref.field) {
      // Checklist entry fields (`checked`, `label`) are scalar, never appendable lists.
      if (kind === 'append') return null
      return { item: { field: ref.field } }
    }
    return null
  }
  if (ref.kind === 'page_value') {
    if (ref.of !== undefined || ref.path?.length || ref.column || ref.field) {
      return null
    }
    if (!values) return { ...ref.attrs }
    const hit = findVariableByAttrs(ref.attrs, values)
    if (!hit) {
      // Preserve cross-page or external property/cell targets so Rust analysis
      // can surface the exact semantic error (e.g. FR-AUTO-042 on schedules)
      // rather than silently dropping the target to `null`.
      if (
        ref.attrs.property ||
        (ref.attrs.block && ref.attrs.row && ref.attrs.column) ||
        (kind === 'set' && ref.attrs.block && ref.attrs.field)
      ) {
        return { ...ref.attrs }
      }
      return null
    }
    const handle = hit.variable?.handle
    if (kind === 'set') {
      if (handle) {
        if (handle.kind === 'property' || isChecklistHandle(handle)) {
          return { ...ref.attrs }
        }
        return null
      }
      if (
        hit.exprValue.type === 'table' ||
        hit.exprValue.type === 'row' ||
        hit.exprValue.type === 'entry'
      ) {
        return null
      }
      return { ...ref.attrs }
    }
    // kind === 'append': list properties, list table cells, and own-page checklists (`FR-AUTO-238`).
    if (handle) {
      if (handle.kind === 'property' && handle.type === 'list') {
        return { ...ref.attrs }
      }
      if (isChecklistHandle(handle)) {
        return { ...ref.attrs }
      }
      return null
    }
    if (hit.exprValue.type === 'list' || hit.exprValue.type === 'checklist') {
      return { ...ref.attrs }
    }
    return null
  }
  return null
}

/** Resolves the effective `RuleTarget` of a `SetNode` or `AppendNode`: wired `target` port wins over legacy inline `node.target`. */
export function effectiveActionTarget(
  graph: FlowGraph,
  node: SetNode | AppendNode,
  values?: ExpressionValues,
): RuleTarget | null {
  const edge = incomingDataEdge(graph, node.id, 'target')
  if (edge) {
    const ref = edgeSourceValueRef(graph, edge)
    if (!ref) return null
    return valueRefToRuleTarget(ref, node.kind, values, {
      parentLoopId: node.parentLoopId,
      loopReadOnly: node.parentLoopId
        ? isLoopReadOnly(graph, node.parentLoopId)
        : false,
    })
  }
  return node.target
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
    if (base.type === 'list') {
      return base.item ?? { type: 'any' }
    }
    return { type: 'any' }
  }
  return base
}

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

// ---------------------------------------------------------------------------
// Stable IDs, canonical keys, and explicit edge/port readers
// ---------------------------------------------------------------------------

/** Extracts numeric suffix from `n12` -> `12` (or `Infinity` for non-standard IDs). */
function nodeNumericId(id: string): number {
  const m = /^n(\d+)$/.exec(id)
  return m ? Number.parseInt(m[1], 10) : Number.POSITIVE_INFINITY
}

export function compareNodeIds(a: string, b: string): number {
  const na = nodeNumericId(a)
  const nb = nodeNumericId(b)
  if (na !== nb) return na - nb
  return a < b ? -1 : a > b ? 1 : 0
}

/** Deterministic, unique edge ID matching Rust `StoredFlowEdge` bounds (`<= 128` UTF-8 bytes). */
export function makeEdgeId(
  kind: FlowEdge['kind'],
  fromNodeId: string,
  fromPortId: string,
  toNodeId: string,
  toPortId: string,
  existingEdges?: readonly FlowEdge[],
): string {
  const base = `${kind}:${fromNodeId}:${fromPortId}->${toNodeId}:${toPortId}`
  const taken = new Set(existingEdges?.map((e) => e.id) ?? [])
  if (base.length <= 120 && !taken.has(base)) return base
  let n = 1
  while (taken.has(`e${n}`)) n += 1
  return `e${n}`
}

/** Stable canonical key for any `ValueRef` (for deduplication during legacy import and checks). */
export function valueRefCanonicalKey(ref: ValueRef): string {
  switch (ref.kind) {
    case 'clock':
      return `clock:${ref.which}`
    case 'page_value': {
      const attrs = Object.entries(ref.attrs)
        .filter(([k, v]) => k !== 'of' && v !== '')
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}=${v}`)
        .join('&')
      const parts = [
        `pv:${attrs}`,
        ref.of ? `of=${ref.of}` : '',
        ref.column ? `col=${ref.column}` : '',
        ref.field ? `fld=${ref.field}` : '',
        ref.path?.length ? `path=${ref.path.join('.')}` : '',
      ].filter(Boolean)
      return parts.join('|')
    }
    case 'item_field':
      return [
        `item:${ref.item || 'item'}`,
        ref.column ? `col=${ref.column}` : '',
        ref.field ? `fld=${ref.field}` : '',
        ref.old ? 'old=1' : '',
      ]
        .filter(Boolean)
        .join('|')
    case 'call_result':
      return `call:${ref.alias.trim()}${ref.field ? `.${ref.field}` : ''}`
    case 'transform_output':
      return [
        `tx:${ref.nodeId}`,
        ref.column ? `col=${ref.column}` : '',
        ref.field ? `fld=${ref.field}` : '',
      ]
        .filter(Boolean)
        .join('|')
  }
}

export function incomingDataEdge(
  graph: FlowGraph,
  nodeId: string,
  portId: string,
): FlowEdge | undefined {
  return graph.edges.find(
    (e) => e.kind === 'data' && e.toNodeId === nodeId && e.toPortId === portId,
  )
}

export function incomingBoolEdges(
  graph: FlowGraph,
  nodeId: string,
): FlowEdge[] {
  return graph.edges.filter((e) => e.kind === 'bool' && e.toNodeId === nodeId)
}

/** One boolean guard edge reference, carrying whether it comes from a Condition's `else` (`Not match`) port. */
export interface GuardInputRef {
  nodeId: string
  negated: boolean
}

/** Ordered upstream guard entries connected into a `LogicGateNode`'s `'in:0'`, `'in:1'`, … ports. */
export function logicGateInputEntries(
  graph: FlowGraph,
  gateId: string,
): GuardInputRef[] {
  const entries: Array<{ idx: number; nodeId: string; negated: boolean }> = []
  for (const edge of graph.edges) {
    if (edge.kind !== 'bool' || edge.toNodeId !== gateId) continue
    const m = /^in:(\d+)$/.exec(edge.toPortId)
    if (!m) continue
    const src = graph.nodes[edge.fromNodeId]
    if (src?.kind !== 'condition' && src?.kind !== 'logic_gate') continue
    entries.push({
      idx: Number.parseInt(m[1], 10),
      nodeId: edge.fromNodeId,
      negated: src.kind === 'condition' && edge.fromPortId === 'else',
    })
  }
  entries.sort((a, b) => a.idx - b.idx)
  return entries.map(({ nodeId, negated }) => ({ nodeId, negated }))
}

/** Ordered upstream node IDs connected into a `LogicGateNode`'s `'in:0'`, `'in:1'`, … ports. */
export function logicGateInputIds(graph: FlowGraph, gateId: string): string[] {
  return logicGateInputEntries(graph, gateId).map((e) => e.nodeId)
}

/** True when `nodeId` is a `TriggerNode` or reaches at least one `TriggerNode` backward along `bool` (`When`) edges. */
export function nodeHasUpstreamTrigger(
  graph: FlowGraph,
  nodeId: string,
): boolean {
  const start = graph.nodes[nodeId]
  if (!start || graph.mode === 'formula') return false
  const rootId = start.parentLoopId ?? start.id
  const visited = new Set<string>([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined) break
    const cn = graph.nodes[cur]
    if (cn?.kind === 'trigger') return true
    for (const edge of graph.edges) {
      if (edge.kind !== 'bool' || edge.toNodeId !== cur) continue
      if (!visited.has(edge.fromNodeId)) {
        visited.add(edge.fromNodeId)
        queue.push(edge.fromNodeId)
      }
    }
  }
  return false
}

/** Direct boolean guard entries wired into a node's `'gate'` (`When`) port (including `else` negation). */
function directGateEntries(
  graph: FlowGraph,
  actionNodeId: string,
): GuardInputRef[] {
  const seen = new Set<string>()
  const out: GuardInputRef[] = []
  for (const edge of graph.edges) {
    if (
      edge.kind !== 'bool' ||
      edge.toNodeId !== actionNodeId ||
      edge.toPortId !== 'gate'
    ) {
      continue
    }
    const src = graph.nodes[edge.fromNodeId]
    if (src?.kind !== 'condition' && src?.kind !== 'logic_gate') continue
    const negated = src.kind === 'condition' && edge.fromPortId === 'else'
    const key = negated ? `!${edge.fromNodeId}` : edge.fromNodeId
    if (!seen.has(key)) {
      seen.add(key)
      out.push({ nodeId: edge.fromNodeId, negated })
    }
  }
  return out
}

/** Direct pure (non-trigger-bearing) boolean guard entries wired into a node's `'gate'` (`When`) port. */
export function directPureGuardEntries(
  graph: FlowGraph,
  nodeId: string,
): GuardInputRef[] {
  return directGateEntries(graph, nodeId).filter(
    (entry) => !nodeHasUpstreamTrigger(graph, entry.nodeId),
  )
}

/** Field keys exposed as left data ports on a record-mode `ValueSourceNode`. */
export function valueSourceFieldKeys(
  graph: FlowGraph,
  node: ValueSourceNode,
): string[] {
  if (node.value?.kind !== 'record') return []
  const keys: string[] = []
  const seen = new Set<string>()
  const pushKey = (k: string) => {
    if (k && !seen.has(k)) {
      seen.add(k)
      keys.push(k)
    }
  }
  if (node.recordType?.type === 'record') {
    for (const k of Object.keys(node.recordType.fields)) pushKey(k)
  }
  for (const k of Object.keys(node.value.fields)) pushKey(k)
  for (const edge of graph.edges) {
    if (
      edge.kind === 'data' &&
      edge.toNodeId === node.id &&
      edge.toPortId.startsWith('field:')
    ) {
      pushKey(edge.toPortId.slice('field:'.length))
    }
  }
  return keys
}

/**
 * Resolves the effective `SlotValue` produced by a `ValueSourceNode`, merging
 * any wired `field:<key>` data edges into a `record`-mode Value block.
 */
export function effectiveValueSourceSlot(
  graph: FlowGraph,
  node: ValueSourceNode,
  visited: Set<string> = new Set(),
): SlotValue {
  if (!node.value) return { kind: 'ref', ref: node.ref }
  if (node.value.kind !== 'record') return node.value
  if (visited.has(node.id)) return node.value
  const nextVisited = new Set(visited)
  nextVisited.add(node.id)
  const fields: Record<string, SlotValue> = {}
  for (const key of valueSourceFieldKeys(graph, node)) {
    const edge = incomingDataEdge(graph, node.id, `field:${key}`)
    const fallback = node.value.fields[key]
    if (edge) {
      const srcSlot = edgeSourceSlot(graph, edge, nextVisited)
      if (srcSlot) {
        fields[key] = srcSlot
        continue
      }
    }
    if (fallback !== undefined) {
      fields[key] = fallback
    }
  }
  return { kind: 'record', fields }
}

/** True when `node` is a loop or map container (`for_each` or `map_list`). */
export function isLoopContainerNode(
  node: FlowNode | undefined,
): node is ForEachNode | MapListNode {
  return Boolean(node && (node.kind === 'for_each' || node.kind === 'map_list'))
}

/** Returns the active item variable name of a `ForEachNode` or `MapListNode`. */
export function loopContainerItemName(
  container: ForEachNode | MapListNode,
): string {
  const raw =
    container.kind === 'map_list' ? container.itemName : container.item
  return raw.trim() || 'item'
}

/** Finds the anchored `loop_start` child node inside `loopId`. */
export function findLoopStartNode(
  graph: Pick<FlowGraph, 'nodes'>,
  loopId: string,
): LoopStartNode | undefined {
  let found: LoopStartNode | undefined
  for (const node of Object.values(graph.nodes)) {
    if (node.kind === 'loop_start' && node.parentLoopId === loopId) {
      if (!found || compareNodeIds(node.id, found.id) < 0) found = node
    }
  }
  return found
}

/** Finds the anchored `loop_end` child node inside `loopId`. */
export function findLoopEndNode(
  graph: Pick<FlowGraph, 'nodes'>,
  loopId: string,
): LoopEndNode | undefined {
  let found: LoopEndNode | undefined
  for (const node of Object.values(graph.nodes)) {
    if (node.kind === 'loop_end' && node.parentLoopId === loopId) {
      if (!found || compareNodeIds(node.id, found.id) < 0) found = node
    }
  }
  return found
}

const EMPTY_EXPRESSION_VALUES: ExpressionValues = {
  variables: [],
  values: [],
  columns: [],
}

/**
 * Dynamically resolves the item `DslType` for a `ForEachNode` or `MapListNode`
 * from its wired (or inline) `List` input — supporting primitives, records,
 * checklists, tables, coordinates, and upstream transforms/maps without
 * hardcoding any shape (`FR-AUTO-253`, `FR-AUTO-254`).
 */
export function resolveLoopItemType(
  container: ForEachNode | MapListNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: Set<string> = new Set(),
): DslType | undefined {
  const visitKey = `loop_list:${container.id}`
  if (visited.has(visitKey)) return undefined
  const listSlot = effectivePortSlot(
    graph,
    container.id,
    'list',
    container.list,
  )
  if (listSlot.kind === 'empty') return undefined
  const nextVisited = new Set(visited)
  nextVisited.add(visitKey)
  const safeValues = values ?? EMPTY_EXPRESSION_VALUES
  const listType = resolveSlotValueType(
    listSlot,
    graph,
    safeValues,
    catalog,
    nextVisited,
  )
  if (listType.type === 'list') {
    if (listType.item) {
      if (
        listType.item.type === 'record' &&
        Object.keys(listType.item.fields).length === 0
      ) {
        const blockId = loopBlockId(container, graph)
        if (blockId && safeValues.columns.length > 0) {
          const cols = safeValues.columns.filter((c) => c.table === blockId)
          if (cols.length > 0) {
            const fields: Record<string, DslType> = {}
            for (const col of cols) {
              const colKey = `v_col_${col.attrs.id.replaceAll('-', '_')}`
              fields[colKey] = dslTypeOfExpressionValue(col, safeValues)
            }
            return { type: 'record', fields }
          }
        }
      }
      return listType.item
    }
    return { type: 'any' }
  }
  return undefined
}

export interface LoopItemFieldOutput {
  portId: string
  label: string
  type: DslType
  field?: string
  column?: string
}

/**
 * Dynamically derives per-field (`field_out:<key>`) and per-column
 * (`col_out:<colId>`) outputs for an anchored `loop_start` node from the
 * container's wired list item schema and `values.columns` — never hardcoding
 * checklist shapes and never leaking raw table column UUIDs (`FR-AUTO-253`,
 * `FR-AUTO-254`).
 */
export function loopItemFieldOutputs(
  container: ForEachNode | MapListNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: Set<string> = new Set(),
): LoopItemFieldOutput[] {
  const safeValues = values ?? EMPTY_EXPRESSION_VALUES
  const itemType = resolveLoopItemType(
    container,
    graph,
    safeValues,
    catalog,
    visited,
  )
  const tableBlockId = loopBlockId(container, graph)
  const out: LoopItemFieldOutput[] = []
  const seen = new Set<string>()
  const MAX_FIELD_PORTS = 16

  if (tableBlockId && safeValues.columns.length > 0) {
    const cols = safeValues.columns.filter((c) => c.table === tableBlockId)
    for (const col of cols) {
      if (out.length >= MAX_FIELD_PORTS) break
      const portId = `col_out:${col.attrs.id}`
      if (seen.has(portId)) continue
      seen.add(portId)
      const colType = fieldTypeOnListOrRecord(
        itemType ? { type: 'list', item: itemType } : { type: 'any' },
        safeValues,
        col.attrs.id,
        undefined,
      )
      out.push({
        portId,
        label: `#${col.name}`,
        type: colType,
        column: col.attrs.id,
      })
    }
    if (out.length > 0) return out
  }

  const shape = recordShapeOf(itemType)
  if (shape) {
    for (const [key, fieldType] of Object.entries(shape.fields)) {
      if (out.length >= MAX_FIELD_PORTS) break
      if (key.startsWith('v_col_')) {
        const colId = key.slice('v_col_'.length).replaceAll('_', '-')
        const col = safeValues.columns.find((c) => c.attrs.id === colId)
        let colName = col?.name
        if (!colName) {
          for (const v of safeValues.variables) {
            if (
              v.handle.kind === 'list' &&
              v.handle.source?.columns?.[key] === colId
            ) {
              colName = v.handle.source.fields?.[key]
              if (colName) break
            }
          }
        }
        if (!colName) continue
        const portId = `col_out:${colId}`
        if (seen.has(portId)) continue
        seen.add(portId)
        out.push({
          portId,
          label: `#${colName}`,
          type: fieldType,
          column: colId,
        })
        continue
      }
      const portId = `field_out:${key}`
      if (seen.has(portId)) continue
      seen.add(portId)
      out.push({
        portId,
        label: key,
        type: fieldType,
        field: key,
      })
    }
  }

  return out
}

/**
 * Dynamically resolves the output `DslType` (`[]<mappedItemType>`) of a
 * `MapListNode` from its anchored `loop_end.result` input with cycle guard (`FR-AUTO-254`).
 */
export function resolveMapListOutputType(
  node: MapListNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: Set<string> = new Set(),
): DslType {
  if (visited.has(node.id)) {
    return node.outputType ?? { type: 'list', item: { type: 'any' } }
  }
  const endNode = findLoopEndNode(graph, node.id)
  if (!endNode) {
    return node.outputType ?? { type: 'list', item: { type: 'any' } }
  }
  const resultSlot = effectivePortSlot(
    graph,
    endNode.id,
    'result',
    endNode.result,
  )
  if (resultSlot.kind === 'empty') {
    if (!values && !catalog) {
      return node.outputType ?? { type: 'list', item: { type: 'any' } }
    }
    return { type: 'list', item: { type: 'any' } }
  }
  const nextVisited = new Set(visited)
  nextVisited.add(node.id)
  const mappedItemType = resolveSlotValueType(
    resultSlot,
    graph,
    values ?? EMPTY_EXPRESSION_VALUES,
    catalog,
    nextVisited,
  )
  if (
    !values &&
    mappedItemType.type === 'any' &&
    node.outputType?.type === 'list'
  ) {
    return node.outputType
  }
  return { type: 'list', item: mappedItemType }
}

/** Resolves the `ValueRef` carried by an explicit `data` edge from its source node & port (`null` for constant/record `ValueSourceNode`). */
export function edgeSourceValueRef(
  graph: FlowGraph,
  edge: Pick<FlowEdge, 'fromNodeId' | 'fromPortId'>,
): ValueRef | null {
  const fromNode = graph.nodes[edge.fromNodeId]
  if (!fromNode) return null
  if (fromNode.kind === 'value_source') {
    return fromNode.value ? null : fromNode.ref
  }
  if (fromNode.kind === 'transform') {
    if (edge.fromPortId.startsWith('field_out:')) {
      return {
        kind: 'transform_output',
        nodeId: fromNode.id,
        field: edge.fromPortId.slice('field_out:'.length),
      }
    }
    if (edge.fromPortId.startsWith('col_out:')) {
      return {
        kind: 'transform_output',
        nodeId: fromNode.id,
        column: edge.fromPortId.slice('col_out:'.length),
      }
    }
    return { kind: 'transform_output', nodeId: fromNode.id }
  }
  if (fromNode.kind === 'map_list') {
    if (edge.fromPortId === 'out') {
      return { kind: 'transform_output', nodeId: fromNode.id }
    }
    return null
  }
  if (fromNode.kind === 'loop_start') {
    const parent = graph.nodes[fromNode.parentLoopId]
    const item = isLoopContainerNode(parent)
      ? loopContainerItemName(parent)
      : 'item'
    if (edge.fromPortId === 'item') {
      return { kind: 'item_field', item, loopId: fromNode.parentLoopId }
    }
    if (edge.fromPortId.startsWith('field_out:')) {
      return {
        kind: 'item_field',
        item,
        field: edge.fromPortId.slice('field_out:'.length),
        loopId: fromNode.parentLoopId,
      }
    }
    if (edge.fromPortId.startsWith('col_out:')) {
      return {
        kind: 'item_field',
        item,
        column: edge.fromPortId.slice('col_out:'.length),
        loopId: fromNode.parentLoopId,
      }
    }
    return null
  }
  if (
    fromNode.kind === 'call' &&
    edge.fromPortId === 'result' &&
    fromNode.as.trim() !== ''
  ) {
    return { kind: 'call_result', alias: fromNode.as.trim() }
  }
  return null
}

/** Resolves the `SlotValue` carried by any explicit `data` edge (including constant/template/record/clear `ValueSourceNode`). */
export function edgeSourceSlot(
  graph: FlowGraph,
  edge: Pick<FlowEdge, 'fromNodeId' | 'fromPortId'>,
  visited: Set<string> = new Set(),
): SlotValue | null {
  const fromNode = graph.nodes[edge.fromNodeId]
  if (!fromNode) return null
  if (fromNode.kind === 'value_source') {
    return effectiveValueSourceSlot(graph, fromNode, visited)
  }
  const ref = edgeSourceValueRef(graph, edge)
  return ref ? { kind: 'ref', ref } : null
}

/**
 * Resolves the effective `SlotValue` of a single-arity data input port:
 * explicit incoming `data` edge wins over the node's inline fallback slot.
 */
export function effectivePortSlot(
  graph: FlowGraph,
  nodeId: string,
  portId: string,
  fallback: SlotValue | undefined,
): SlotValue {
  const edge = incomingDataEdge(graph, nodeId, portId)
  if (edge) {
    const slot = edgeSourceSlot(graph, edge)
    if (slot) return slot
  }
  return fallback ?? { kind: 'empty' }
}

/** Resolves the effective `ValueRef | null` source of `filter_rows`, `column_aggregate`, `list_item`, or `object_transform`. */
export function effectiveTransformSource(
  graph: FlowGraph,
  node: TransformNode,
): ValueRef | null {
  if (
    node.config.kind !== 'filter_rows' &&
    node.config.kind !== 'column_aggregate' &&
    node.config.kind !== 'list_item' &&
    node.config.kind !== 'object_transform'
  ) {
    return null
  }
  const edge = incomingDataEdge(graph, node.id, 'source')
  if (edge) {
    const ref = edgeSourceValueRef(graph, edge)
    if (ref) return ref
  }
  return node.config.source
}

// ---------------------------------------------------------------------------
// Type resolution (graph-aware, follows explicit `data` edges)
// ---------------------------------------------------------------------------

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
      const itemName = ref.item || 'item'
      const byId = ref.loopId ? graph.nodes[ref.loopId] : undefined
      const loop: ForEachNode | MapListNode | undefined = isLoopContainerNode(
        byId,
      )
        ? byId
        : Object.values(graph.nodes).find(
            (n): n is ForEachNode | MapListNode =>
              isLoopContainerNode(n) && loopContainerItemName(n) === itemName,
          )
      const itemType = loop
        ? resolveLoopItemType(loop, graph, values, catalog, visited)
        : undefined
      if (!ref.column && !ref.field) {
        return itemType ?? { type: 'any' }
      }
      return fieldTypeOnListOrRecord(
        itemType ?? { type: 'any' },
        values,
        ref.column,
        ref.field,
      )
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
      if (tx?.kind === 'map_list') {
        const base = resolveMapListOutputType(
          tx,
          graph,
          values,
          catalog,
          visited,
        )
        if (ref.column || ref.field) {
          const inner = fieldTypeOnListOrRecord(
            base,
            values,
            ref.column,
            ref.field,
          )
          return base.type === 'list' ? { type: 'list', item: inner } : inner
        }
        return base
      }
      if (tx?.kind !== 'transform') return { type: 'any' }
      const nextVisited = new Set(visited)
      nextVisited.add(ref.nodeId)
      let base: DslType
      if (
        (ref.column || ref.field) &&
        tx.config.kind === 'object_transform' &&
        tx.config.mode === 'extract'
      ) {
        const srcSlot = effectiveObjectSourceSlot(graph, tx)
        base =
          srcSlot.kind !== 'empty'
            ? resolveSlotValueType(srcSlot, graph, values, catalog, nextVisited)
            : { type: 'any' }
      } else {
        base = resolveTransformOutputType(
          tx,
          graph,
          values,
          catalog,
          nextVisited,
        )
      }
      if (ref.column || ref.field) {
        const inner = fieldTypeOnListOrRecord(
          base,
          values,
          ref.column,
          ref.field,
        )
        return base.type === 'list' ? { type: 'list', item: inner } : inner
      }
      return base
    }
  }
}

/** Resolves the `DslType` of any `SlotValue`. */
export function resolveSlotValueType(
  slot: SlotValue,
  graph: FlowGraph,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: Set<string> = new Set(),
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
      return resolveValueRefType(slot.ref, graph, values, catalog, visited)
    case 'record': {
      const fields: Record<string, DslType> = {}
      for (const [k, v] of Object.entries(slot.fields)) {
        if (v.kind === 'empty') continue
        fields[k] = resolveSlotValueType(v, graph, values, catalog, visited)
      }
      return { type: 'record', fields }
    }
    case 'conditional': {
      const t = resolveSlotValueType(
        slot.whenTrue,
        graph,
        values,
        catalog,
        visited,
      )
      return t.type !== 'any'
        ? t
        : resolveSlotValueType(slot.whenFalse, graph, values, catalog, visited)
    }
    case 'expr':
      return { type: 'any' }
  }
}

/** Resolves the live output `DslType` of a `ValueSourceNode` (supporting both `ref` and `value` modes). */
export function resolveValueSourceType(
  node: ValueSourceNode,
  graph: FlowGraph,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: Set<string> = new Set(),
): DslType {
  if (!node.value) {
    return resolveValueRefType(node.ref, graph, values, catalog, visited)
  }
  if (visited.has(node.id)) {
    return node.recordType ?? { type: 'any' }
  }
  const nextVisited = new Set(visited)
  nextVisited.add(node.id)
  const slot = effectiveValueSourceSlot(graph, node, nextVisited)
  if (slot.kind === 'record') {
    const fields: Record<string, DslType> =
      node.recordType?.type === 'record' ? { ...node.recordType.fields } : {}
    for (const [k, v] of Object.entries(slot.fields)) {
      if (v.kind === 'empty') continue
      fields[k] = resolveSlotValueType(v, graph, values, catalog, nextVisited)
    }
    return { type: 'record', fields }
  }
  return resolveSlotValueType(slot, graph, values, catalog, nextVisited)
}

/** Resolves the effective `SlotValue` plugged into an `object_transform` node's `source` port. */
export function effectiveObjectSourceSlot(
  graph: FlowGraph,
  node: TransformNode,
): SlotValue {
  const edge = incomingDataEdge(graph, node.id, 'source')
  if (edge) {
    const slot = edgeSourceSlot(graph, edge)
    if (slot) return slot
  }
  if (node.config.kind === 'object_transform' && node.config.source) {
    return { kind: 'ref', ref: node.config.source }
  }
  return { kind: 'empty' }
}

/** Computes the output `DslType` of a `TransformConfig` (plus optional `nodeId` for wired edge lookup). */
function computeTransformOutputType(
  config: TransformConfig,
  graph: FlowGraph,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: Set<string> = new Set(),
  nodeId?: string,
): DslType {
  const slotFor = (portId: string, fallback: SlotValue | undefined) =>
    nodeId
      ? effectivePortSlot(graph, nodeId, portId, fallback)
      : (fallback ?? { kind: 'empty' as const })
  const sourceRefFor = (fallback: ValueRef | null): ValueRef | null => {
    if (nodeId) {
      const edge = incomingDataEdge(graph, nodeId, 'source')
      if (edge) {
        const ref = edgeSourceValueRef(graph, edge)
        if (ref) return ref
      }
    }
    return fallback
  }

  switch (config.kind) {
    case 'filter_rows': {
      const src = sourceRefFor(config.source)
      return src
        ? resolveValueRefType(src, graph, values, catalog, visited)
        : { type: 'list', item: { type: 'record', fields: {} } }
    }
    case 'column_aggregate': {
      const src = sourceRefFor(config.source)
      const sourceType = src
        ? resolveValueRefType(src, graph, values, catalog, visited)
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
    case 'list_item': {
      const src = sourceRefFor(config.source)
      const sourceType = src
        ? resolveValueRefType(src, graph, values, catalog, visited)
        : ({ type: 'list', item: { type: 'any' } } as DslType)
      return sourceType.type === 'list' && sourceType.item
        ? sourceType.item
        : { type: 'any' }
    }
    case 'object_transform': {
      const srcSlot = nodeId
        ? effectivePortSlot(
            graph,
            nodeId,
            'source',
            config.source ? { kind: 'ref', ref: config.source } : undefined,
          )
        : config.source
          ? ({ kind: 'ref', ref: config.source } as SlotValue)
          : ({ kind: 'empty' } as SlotValue)
      const hasSource = srcSlot.kind !== 'empty'
      const sourceType: DslType = hasSource
        ? resolveSlotValueType(srcSlot, graph, values, catalog, visited)
        : { type: 'any' }
      const isList = hasSource && sourceType.type === 'list'
      const elementType: DslType = isList
        ? (sourceType.item ?? { type: 'any' })
        : sourceType
      const wrap = (inner: DslType): DslType =>
        isList ? { type: 'list', item: inner } : inner

      if (config.mode === 'extract') {
        if (config.extractColumn || config.extractField) {
          return wrap(
            fieldTypeOnListOrRecord(
              sourceType,
              values,
              config.extractColumn,
              config.extractField,
            ),
          )
        }
        return hasSource ? sourceType : { type: 'any' }
      }

      if (config.mode === 'list') {
        const itemTypes: DslType[] = []
        for (const row of config.fields) {
          const wiredEdge = nodeId
            ? incomingDataEdge(graph, nodeId, `field:${row.id}`)
            : undefined
          if (wiredEdge) {
            const slot = edgeSourceSlot(graph, wiredEdge)
            itemTypes.push(
              slot
                ? resolveSlotValueType(slot, graph, values, catalog, visited)
                : { type: 'any' },
            )
          } else if (row.fromColumn) {
            itemTypes.push(
              fieldTypeOnListOrRecord(
                sourceType,
                values,
                row.fromColumn,
                undefined,
              ),
            )
          } else if (row.fromField === '$self') {
            itemTypes.push(elementType)
          } else if (row.fromField) {
            itemTypes.push(
              fieldTypeOnListOrRecord(
                sourceType,
                values,
                undefined,
                row.fromField,
              ),
            )
          } else if (row.value.kind !== 'empty') {
            itemTypes.push(
              resolveSlotValueType(row.value, graph, values, catalog, visited),
            )
          }
        }
        let commonItem: DslType = { type: 'any' }
        if (itemTypes.length > 0) {
          commonItem = itemTypes[0]
          for (let i = 1; i < itemTypes.length; i += 1) {
            const next = itemTypes[i]
            if (commonItem.type === next.type) continue
            if (
              (commonItem.type === 'integer' && next.type === 'float') ||
              (commonItem.type === 'float' && next.type === 'integer')
            ) {
              commonItem = { type: 'float' }
            } else {
              commonItem = { type: 'any' }
              break
            }
          }
        }
        return wrap({ type: 'list', item: commonItem })
      }

      const fields: Record<string, DslType> =
        config.mode === 'merge' && elementType.type === 'record'
          ? { ...elementType.fields }
          : {}
      for (const row of config.fields) {
        const key = row.key.trim()
        if (!key) continue
        const wiredEdge = nodeId
          ? incomingDataEdge(graph, nodeId, `field:${row.id}`)
          : undefined
        if (wiredEdge) {
          const slot = edgeSourceSlot(graph, wiredEdge)
          fields[key] = slot
            ? resolveSlotValueType(slot, graph, values, catalog, visited)
            : { type: 'any' }
        } else if (row.fromColumn) {
          fields[key] = fieldTypeOnListOrRecord(
            sourceType,
            values,
            row.fromColumn,
            undefined,
          )
        } else if (row.fromField === '$self') {
          fields[key] = elementType
        } else if (row.fromField) {
          fields[key] = fieldTypeOnListOrRecord(
            sourceType,
            values,
            undefined,
            row.fromField,
          )
        } else if (row.value.kind !== 'empty') {
          fields[key] = resolveSlotValueType(
            row.value,
            graph,
            values,
            catalog,
            visited,
          )
        } else {
          fields[key] = { type: 'any' }
        }
      }
      return wrap({ type: 'record', fields })
    }
    case 'math': {
      if (
        config.op === 'round' ||
        config.op === 'floor' ||
        config.op === 'ceil'
      ) {
        return { type: 'integer' }
      }
      const l = resolveSlotValueType(
        slotFor('left', config.left),
        graph,
        values,
        catalog,
        visited,
      )
      if (config.op === 'abs') {
        if (l.type === 'integer') return { type: 'integer' }
        if (l.type === 'duration') return { type: 'duration' }
        return { type: 'float' }
      }
      if (config.op === 'clamp') {
        const minSlot = slotFor('min', config.min)
        const maxSlot = slotFor('max', config.max)
        const minT =
          minSlot.kind !== 'empty'
            ? resolveSlotValueType(minSlot, graph, values, catalog, visited)
            : ({ type: 'integer' } as const)
        const maxT =
          maxSlot.kind !== 'empty'
            ? resolveSlotValueType(maxSlot, graph, values, catalog, visited)
            : ({ type: 'integer' } as const)
        if (
          l.type === 'integer' &&
          minT.type === 'integer' &&
          maxT.type === 'integer'
        ) {
          return { type: 'integer' }
        }
        return { type: 'float' }
      }
      const rightSlot = slotFor('right', config.right)
      const r =
        rightSlot.kind !== 'empty'
          ? resolveSlotValueType(rightSlot, graph, values, catalog, visited)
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
    case 'plugin_query': {
      if (!catalog || !config.pluginAlias || !config.functionName) {
        return { type: 'any' }
      }
      const plugin = catalog.plugins.find((p) => p.alias === config.pluginAlias)
      const fn = plugin?.functions.find(
        (f) => f.name === config.functionName && f.kind === 'query',
      )
      if (!fn) return { type: 'any' }
      if (config.field && fn.returns.type === 'record') {
        return fn.returns.fields[config.field] ?? { type: 'any' }
      }
      return fn.returns
    }
    case 'expr':
      return { type: 'any' }
  }
}

export function resolveTransformOutputType(
  node: TransformNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: Set<string> = new Set(),
): DslType {
  if (node.config.kind === 'plugin_query') {
    if (!catalog) return node.outputType ?? { type: 'any' }
    return computeTransformOutputType(
      node.config,
      graph,
      values ?? { variables: [], values: [], columns: [] },
      catalog,
      visited,
      node.id,
    )
  }
  if (!values) return node.outputType ?? { type: 'any' }
  return computeTransformOutputType(
    node.config,
    graph,
    values,
    catalog,
    visited,
    node.id,
  )
}

/** Resolves the live output `DslType` produced by an output port on `node`. */
export function resolvePortOutputType(
  node: FlowNode,
  portId: string,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): DslType | null {
  if (node.kind === 'condition') {
    return portId === 'out' || portId === 'else' ? { type: 'boolean' } : null
  }
  if (node.kind === 'logic_gate') {
    return portId === 'out' ? { type: 'boolean' } : null
  }
  if (node.kind === 'value_source' && portId === 'out') {
    return values
      ? resolveValueSourceType(node, graph, values, catalog)
      : node.value
        ? resolveSlotValueType(
            effectiveValueSourceSlot(graph, node),
            graph,
            { variables: [], values: [], columns: [] },
            catalog,
          )
        : null
  }
  if (node.kind === 'transform') {
    if (portId === 'out') {
      return resolveTransformOutputType(node, graph, values, catalog)
    }
    if (portId.startsWith('field_out:')) {
      const field = portId.slice('field_out:'.length)
      return resolveValueRefType(
        { kind: 'transform_output', nodeId: node.id, field },
        graph,
        values ?? { variables: [], values: [], columns: [] },
        catalog,
      )
    }
    if (portId.startsWith('col_out:')) {
      const column = portId.slice('col_out:'.length)
      return resolveValueRefType(
        { kind: 'transform_output', nodeId: node.id, column },
        graph,
        values ?? { variables: [], values: [], columns: [] },
        catalog,
      )
    }
  }
  if (node.kind === 'map_list' && portId === 'out') {
    return resolveMapListOutputType(node, graph, values, catalog)
  }
  if (node.kind === 'loop_start') {
    if (portId === 'run') return { type: 'boolean' }
    const parent = graph.nodes[node.parentLoopId]
    if (!isLoopContainerNode(parent)) return { type: 'any' }
    const itemType = resolveLoopItemType(parent, graph, values, catalog)
    if (portId === 'item') return itemType ?? { type: 'any' }
    if (portId.startsWith('field_out:')) {
      const field = portId.slice('field_out:'.length)
      return fieldTypeOnListOrRecord(
        itemType ?? { type: 'any' },
        values ?? EMPTY_EXPRESSION_VALUES,
        undefined,
        field,
      )
    }
    if (portId.startsWith('col_out:')) {
      const column = portId.slice('col_out:'.length)
      return fieldTypeOnListOrRecord(
        itemType ?? { type: 'any' },
        values ?? EMPTY_EXPRESSION_VALUES,
        column,
        undefined,
      )
    }
    return null
  }
  if (
    node.kind === 'call' &&
    portId === 'result' &&
    node.as.trim() !== '' &&
    values
  ) {
    return resolveValueRefType(
      { kind: 'call_result', alias: node.as.trim() },
      graph,
      values,
      catalog,
    )
  }
  return null
}

/** Resolves the expected `DslType` for a data input port on `node` (`null` = any). */
export function resolvePortExpectedType(
  node: FlowNode,
  portId: string,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): DslType | null {
  switch (node.kind) {
    case 'value_source': {
      if (portId.startsWith('field:')) {
        const key = portId.slice('field:'.length)
        if (node.recordType?.type === 'record' && node.recordType.fields[key]) {
          return node.recordType.fields[key]
        }
        if (node.value?.kind === 'record') {
          const fieldSlot = node.value.fields[key]
          if (fieldSlot && fieldSlot.kind !== 'empty') {
            const resolved = resolveSlotValueType(
              fieldSlot,
              graph,
              values ?? { variables: [], values: [], columns: [] },
              catalog,
            )
            if (resolved.type !== 'any') return resolved
          }
        }
      }
      return null
    }
    case 'condition': {
      if (portId === 'left') return null
      if (portId === 'right' && node.row.kind === 'compare' && values) {
        const leftSlot = effectivePortSlot(
          graph,
          node.id,
          'left',
          node.row.left,
        )
        if (leftSlot.kind === 'empty') return null
        const leftType = resolveSlotValueType(leftSlot, graph, values, catalog)
        if (leftType.type === 'any') return null
        const spec = operatorSpec(node.row.operator, leftType)
        if (spec.rightKind === 'text') return { type: 'string' }
        if (spec.rightKind === 'item') {
          return leftType.type === 'list' ? (leftType.item ?? null) : null
        }
        return leftType
      }
      return null
    }
    case 'transform': {
      const cfg = node.config
      if (cfg.kind === 'filter_rows') {
        return portId === 'source'
          ? { type: 'list', item: { type: 'record', fields: {} } }
          : null
      }
      if (cfg.kind === 'column_aggregate') {
        if (portId !== 'source') return null
        return cfg.column || cfg.field
          ? { type: 'list', item: { type: 'record', fields: {} } }
          : { type: 'list' }
      }
      if (cfg.kind === 'list_item') {
        if (portId === 'source') return { type: 'list' }
        if (portId === 'index') return { type: 'integer' }
        return null
      }
      if (cfg.kind === 'object_transform') {
        return null
      }
      if (cfg.kind === 'math') return { type: 'float' }
      if (cfg.kind === 'date_calc') {
        return portId === 'amount' ? { type: 'integer' } : { type: 'time' }
      }
      if (cfg.kind === 'string_op') return { type: 'string' }
      if (cfg.kind === 'plugin_query') {
        const m = /^arg:(\d+)$/.exec(portId)
        if (!m || !catalog) return null
        const plugin = catalog.plugins.find((p) => p.alias === cfg.pluginAlias)
        const fn = plugin?.functions.find(
          (f) => f.name === cfg.functionName && f.kind === 'query',
        )
        return fn?.params[Number.parseInt(m[1], 10)]?.type ?? null
      }
      return null
    }
    case 'for_each':
      return portId === 'list'
        ? { type: 'list', item: { type: 'record', fields: {} } }
        : null
    case 'map_list':
      return portId === 'list' ? { type: 'list' } : null
    case 'loop_start':
    case 'loop_end':
      return null
    case 'set':
    case 'append': {
      if (portId === 'target') {
        return node.kind === 'append' ? { type: 'list' } : null
      }
      if (portId === 'value' && values) {
        const effTarget = effectiveActionTarget(graph, node, values)
        if (
          effTarget &&
          isItemTarget(effTarget) &&
          'field' in effTarget.item &&
          node.parentLoopId
        ) {
          const parent = graph.nodes[node.parentLoopId]
          if (isLoopContainerNode(parent)) {
            const itemType = resolveLoopItemType(parent, graph, values, catalog)
            if (itemType) {
              const fieldTy = fieldTypeOnListOrRecord(
                itemType,
                values,
                undefined,
                effTarget.item.field,
              )
              if (fieldTy.type !== 'any') {
                return node.kind === 'append'
                  ? fieldTy.type === 'list'
                    ? (fieldTy.item ?? { type: 'any' })
                    : { type: 'any' }
                  : fieldTy
              }
            }
          }
        }
        return targetExpectedType(effTarget, node.kind, values)
      }
      return null
    }
    case 'call': {
      const m = /^arg:(\d+)$/.exec(portId)
      if (!m || !catalog) return null
      const plugin = catalog.plugins.find((p) => p.alias === node.pluginAlias)
      const fn = plugin?.functions.find((f) => f.name === node.functionName)
      return fn?.params[Number.parseInt(m[1], 10)]?.type ?? null
    }
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// Pure Graph Reachability & Scope (`FR-AUTO-236`)
// ---------------------------------------------------------------------------

/**
 * Returns the sorted, deduplicated IDs of all `TriggerNode` blocks reaching
 * `nodeId` via explicit `bool` (`When`) wires (and for pure guards/data blocks,
 * via downstream guarded/consuming blocks).
 */
export function upstreamTriggerIds(graph: FlowGraph, nodeId: string): string[] {
  const node = graph.nodes[nodeId]
  if (!node || graph.mode === 'formula') return []

  if (node.kind === 'trigger') return [node.id]

  const reverseBoolTriggers = (startId: string): Set<string> => {
    const start = graph.nodes[startId]
    if (!start) return new Set()
    const rootId = start.parentLoopId ?? start.id
    const found = new Set<string>()
    const visited = new Set<string>([rootId])
    const queue = [rootId]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      const cn = graph.nodes[cur]
      if (cn?.kind === 'trigger') {
        found.add(cn.id)
        continue
      }
      for (const edge of graph.edges) {
        if (edge.kind !== 'bool' || edge.toNodeId !== cur) continue
        if (!visited.has(edge.fromNodeId)) {
          visited.add(edge.fromNodeId)
          queue.push(edge.fromNodeId)
        }
      }
    }
    return found
  }

  // Action or loop-body node -> reverse-BFS along `bool` (`When`) edges
  if (
    node.kind === 'set' ||
    node.kind === 'append' ||
    node.kind === 'for_each' ||
    node.kind === 'call'
  ) {
    return [...reverseBoolTriggers(node.id)].sort(compareNodeIds)
  }

  // Loop/map-local child inherits its enclosing container's triggers
  if (node.parentLoopId) {
    const parent = graph.nodes[node.parentLoopId]
    if (parent?.kind === 'map_list') {
      return upstreamTriggerIds(graph, parent.id)
    }
    return [...reverseBoolTriggers(node.parentLoopId)].sort(compareNodeIds)
  }

  // Chained Condition / LogicGate with upstream Triggers on its own `When`/`In` ports
  if (node.kind === 'condition' || node.kind === 'logic_gate') {
    const direct = reverseBoolTriggers(node.id)
    if (direct.size > 0) return [...direct].sort(compareNodeIds)
  }

  // Pure Condition / LogicGate / Transform / MapList / ValueSource -> forward-BFS along `data` & `bool`
  // edges to downstream Trigger-bearing / Action nodes, then union their upstream triggers!
  const found = new Set<string>()
  const visited = new Set<string>([node.id])
  const queue = [node.id]
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined) break
    const cn = graph.nodes[cur]
    if (!cn) continue
    if (
      cn.kind === 'set' ||
      cn.kind === 'append' ||
      cn.kind === 'for_each' ||
      cn.kind === 'call'
    ) {
      for (const tid of reverseBoolTriggers(cn.id)) found.add(tid)
      continue
    }
    if (cn.parentLoopId && !visited.has(cn.parentLoopId)) {
      const parent = graph.nodes[cn.parentLoopId]
      if (parent?.kind === 'for_each') {
        for (const tid of reverseBoolTriggers(parent.id)) found.add(tid)
      } else if (parent?.kind === 'map_list') {
        visited.add(parent.id)
        queue.push(parent.id)
      }
    }
    if (
      cur !== node.id &&
      (cn.kind === 'condition' || cn.kind === 'logic_gate')
    ) {
      const direct = reverseBoolTriggers(cn.id)
      if (direct.size > 0) {
        for (const tid of direct) found.add(tid)
        continue
      }
    }
    for (const edge of graph.edges) {
      if (edge.fromNodeId !== cur) continue
      if (!visited.has(edge.toNodeId)) {
        visited.add(edge.toNodeId)
        queue.push(edge.toNodeId)
      }
    }
  }
  return [...found].sort(compareNodeIds)
}

/** Returns all `TriggerNode` blocks reaching `nodeId`. */
export function reachingTriggers(
  graph: FlowGraph,
  nodeId: string,
): TriggerNode[] {
  return upstreamTriggerIds(graph, nodeId)
    .map((tid) => graph.nodes[tid])
    .filter((n): n is TriggerNode => n?.kind === 'trigger')
}

/** True when `nodeId` is reached by 2+ converging Trigger blocks (`FR-AUTO-236`). */
export function isSharedTriggerBranch(
  graph: FlowGraph,
  nodeId: string,
): boolean {
  return upstreamTriggerIds(graph, nodeId).length > 1
}

/**
 * Computes the single watched value scope for `nodeId` (non-null when 1+
 * reaching Trigger blocks ALL watch the exact same page value with no schedule
 * or empty trigger; mirrors Rust `Header::scope`).
 */
export function triggerScopeOf(
  graph: FlowGraph,
  nodeId: string,
  values?: ExpressionValues,
): TriggerScope | null {
  if (graph.mode === 'formula') return null
  const triggerIds = upstreamTriggerIds(graph, nodeId)
  if (triggerIds.length === 0) return null
  const first = singleTriggerScope(graph.nodes[triggerIds[0]], values)
  if (!first) return null
  for (let i = 1; i < triggerIds.length; i += 1) {
    const other = singleTriggerScope(graph.nodes[triggerIds[i]], values)
    if (!other || !sameValueAttrs(other.attrs, first.attrs)) return null
  }
  return first
}

/** Helper computing the lexical scope of a single `TriggerNode` directly. */
export function singleTriggerScope(
  node: FlowNode | undefined,
  values?: ExpressionValues,
): TriggerScope | null {
  if (node?.kind !== 'trigger') return null
  if (node.events.length === 0) return null
  if (node.events.some((e) => e.kind !== 'value_change')) return null
  const first = node.events[0]
  if (first.kind !== 'value_change') return null
  const allSame = node.events.every(
    (e) => e.kind === 'value_change' && sameValueAttrs(e.attrs, first.attrs),
  )
  if (!allSame) return null
  const hit = values ? findVariableByAttrs(first.attrs, values) : null
  const type: DslType = hit?.variable
    ? handleType(hit.variable.handle)
    : hit && values
      ? dslTypeOfExpressionValue(hit.exprValue, values)
      : { type: 'any' }
  return {
    triggerNodeId: node.id,
    attrs: first.attrs,
    label: hit?.exprValue.name ?? 'Value',
    parts: valuePartsOf(type),
    type,
  }
}

/**
 * Returns all `CallNode`s strictly preceding `nodeId` in execution order
 * (earlier inner actions in the same `ForEach` + reverse `bool` (`When`) ancestors).
 */
export function precedingCallNodes(
  graph: FlowGraph,
  nodeId: string,
): CallNode[] {
  const node = graph.nodes[nodeId]
  if (!node) return []
  const seen = new Set<string>()
  const out: CallNode[] = []

  const addAncestorsOf = (startId: string): void => {
    const visited = new Set<string>([startId])
    const queue = [startId]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      for (const edge of graph.edges) {
        if (edge.kind !== 'bool' || edge.toNodeId !== cur) continue
        const fromId = edge.fromNodeId
        if (visited.has(fromId)) continue
        visited.add(fromId)
        const fn = graph.nodes[fromId]
        if (fn?.kind === 'call' && !seen.has(fn.id)) {
          seen.add(fn.id)
          out.push(fn)
        }
        queue.push(fromId)
      }
    }
  }

  if (node.parentLoopId) {
    const loop = graph.nodes[node.parentLoopId]
    if (loop?.kind === 'for_each') {
      for (const bid of loop.bodyNodeIds) {
        if (bid === nodeId) break
        const bn = graph.nodes[bid]
        if (bn?.kind === 'call' && !seen.has(bn.id)) {
          seen.add(bn.id)
          out.push(bn)
        }
      }
      addAncestorsOf(loop.id)
    }
  } else if (
    node.kind === 'set' ||
    node.kind === 'append' ||
    node.kind === 'for_each' ||
    node.kind === 'call'
  ) {
    addAncestorsOf(node.id)
  } else if (node.kind === 'transform') {
    // If this transform feeds downstream actions, intersect their preceding calls
    const consumerActionIds: string[] = []
    const visited = new Set<string>([node.id])
    const queue = [node.id]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      for (const edge of graph.edges) {
        if (edge.kind !== 'data' || edge.fromNodeId !== cur) continue
        if (visited.has(edge.toNodeId)) continue
        visited.add(edge.toNodeId)
        const tn = graph.nodes[edge.toNodeId]
        if (
          tn?.kind === 'set' ||
          tn?.kind === 'append' ||
          tn?.kind === 'for_each' ||
          tn?.kind === 'call'
        ) {
          consumerActionIds.push(tn.id)
        } else if (tn?.kind === 'transform') {
          queue.push(tn.id)
        }
      }
    }
    if (consumerActionIds.length > 0) {
      const sets = consumerActionIds.map(
        (aid) => new Set(precedingCallNodes(graph, aid).map((c) => c.id)),
      )
      for (const cid of sets[0]) {
        if (sets.every((s) => s.has(cid))) {
          const cn = graph.nodes[cid]
          if (cn?.kind === 'call' && !seen.has(cn.id)) {
            seen.add(cn.id)
            out.push(cn)
          }
        }
      }
    }
  }

  return out.sort((a, b) => compareNodeIds(a.id, b.id))
}

export function listBlockFromRef(
  ref: ValueRef | null | undefined,
  graph: FlowGraph,
  visited: Set<string> = new Set(),
): string | null {
  if (!ref) return null
  if (ref.kind === 'page_value') return ref.attrs.block ?? null
  if (ref.kind === 'transform_output' && !visited.has(ref.nodeId)) {
    visited.add(ref.nodeId)
    const tx = graph.nodes[ref.nodeId]
    if (
      tx?.kind === 'transform' &&
      (tx.config.kind === 'filter_rows' ||
        tx.config.kind === 'list_item' ||
        (tx.config.kind === 'object_transform' &&
          (tx.config.mode === 'extract' || tx.config.mode === 'merge')))
    ) {
      return listBlockFromRef(
        effectiveTransformSource(graph, tx),
        graph,
        visited,
      )
    }
  }
  return null
}

/**
 * Per-field/column right-hand output ports exposed on structured Transform blocks
 * (`Unpack` / `extract`, `merge`, `list_item`, `filter_rows`, and record-returning
 * `plugin_query`) (`FR-AUTO-246`).
 */
export interface TransformFieldOutput {
  portId: string
  label: string
  valueType: DslType
}

export function transformFieldOutputs(
  node: TransformNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): TransformFieldOutput[] {
  const cfg = node.config
  const eligible =
    cfg.kind === 'filter_rows' ||
    cfg.kind === 'list_item' ||
    (cfg.kind === 'plugin_query' && !cfg.field) ||
    (cfg.kind === 'object_transform' &&
      (cfg.mode === 'extract' || cfg.mode === 'merge'))
  if (!eligible) return []

  const safeValues: ExpressionValues = values ?? {
    variables: [],
    values: [],
    columns: [],
  }

  let containerType: DslType
  let tableBlockId: string | null = null

  if (cfg.kind === 'object_transform' && cfg.mode === 'extract') {
    const srcSlot = effectiveObjectSourceSlot(graph, node)
    if (srcSlot.kind === 'empty') return []
    containerType = resolveSlotValueType(srcSlot, graph, safeValues, catalog)
    if (srcSlot.kind === 'ref') {
      tableBlockId = listBlockFromRef(srcSlot.ref, graph)
    }
  } else {
    containerType = resolveTransformOutputType(node, graph, safeValues, catalog)
    const srcRef = effectiveTransformSource(graph, node)
    if (srcRef) tableBlockId = listBlockFromRef(srcRef, graph)
  }

  const isList = containerType.type === 'list'
  const recordType =
    containerType.type === 'list' ? containerType.item : containerType
  const wrap = (inner: DslType): DslType =>
    isList ? { type: 'list', item: inner } : inner

  const out: TransformFieldOutput[] = []
  const seen = new Set<string>()
  const MAX_FIELD_PORTS = 16

  if (tableBlockId && safeValues.columns.length > 0) {
    const cols = safeValues.columns.filter((c) => c.table === tableBlockId)
    for (const col of cols) {
      if (out.length >= MAX_FIELD_PORTS) break
      const portId = `col_out:${col.attrs.id}`
      if (seen.has(portId)) continue
      seen.add(portId)
      const colType = fieldTypeOnListOrRecord(
        containerType,
        safeValues,
        col.attrs.id,
        undefined,
      )
      out.push({
        portId,
        label: `#${col.name}`,
        valueType: wrap(colType),
      })
    }
    if (out.length > 0) return out
  }

  const recordShape = recordShapeOf(recordType)
  if (recordShape) {
    for (const [key, fieldType] of Object.entries(recordShape.fields)) {
      if (out.length >= MAX_FIELD_PORTS) break
      if (key.startsWith('v_col_')) {
        const colId = key.slice('v_col_'.length).replaceAll('_', '-')
        const col = safeValues.columns.find((c) => c.attrs.id === colId)
        if (col) {
          const portId = `col_out:${col.attrs.id}`
          if (!seen.has(portId)) {
            seen.add(portId)
            out.push({
              portId,
              label: `#${col.name}`,
              valueType: wrap(fieldType),
            })
          }
          continue
        }
      }
      const portId = `field_out:${key}`
      if (seen.has(portId)) continue
      seen.add(portId)
      out.push({
        portId,
        label: key,
        valueType: wrap(fieldType),
      })
    }
  }

  return out
}

function loopBlockId(
  loop: ForEachNode | MapListNode,
  graph: FlowGraph,
): string | null {
  const listSlot = effectivePortSlot(graph, loop.id, 'list', loop.list)
  if (listSlot.kind === 'ref') return listBlockFromRef(listSlot.ref, graph)
  if (listSlot.kind === 'expr') {
    return /<value\b[^>]*\bblock="([^"]+)"/.exec(listSlot.xml)?.[1] ?? null
  }
  return null
}

/** Whether a For-Each loop's items come from `removed(…)` and are therefore read-only (`FR-AUTO-169`). */
export function isLoopReadOnly(graph: FlowGraph, loopNodeId: string): boolean {
  const loop = graph.nodes[loopNodeId]
  if (loop?.kind !== 'for_each') return false
  const visited = new Set<string>()
  const checkRef = (ref: ValueRef | null | undefined): boolean => {
    if (!ref) return false
    if (ref.kind === 'page_value') return ref.of === 'removed'
    if (ref.kind === 'transform_output' && !visited.has(ref.nodeId)) {
      visited.add(ref.nodeId)
      const tx = graph.nodes[ref.nodeId]
      if (tx?.kind === 'transform' && tx.config.kind === 'filter_rows') {
        return checkRef(effectiveTransformSource(graph, tx))
      }
    }
    return false
  }
  const listSlot = effectivePortSlot(graph, loop.id, 'list', loop.list)
  if (listSlot.kind === 'ref') return checkRef(listSlot.ref)
  if (listSlot.kind === 'expr') return /\bof="removed"/.test(listSlot.xml)
  return false
}

export function canReadOldFromRef(
  ref: ValueRef | null | undefined,
  scope: TriggerScope | null,
  graph: FlowGraph,
  visited: Set<string> = new Set(),
): boolean {
  if (!scope || !ref) return false
  const originRef = (
    cur: ValueRef | null | undefined,
  ): { attrs: Readonly<Record<string, string>>; of?: ChangeOf } | null => {
    if (!cur) return null
    if (cur.kind === 'page_value') return { attrs: cur.attrs, of: cur.of }
    if (cur.kind === 'transform_output' && !visited.has(cur.nodeId)) {
      visited.add(cur.nodeId)
      const tx = graph.nodes[cur.nodeId]
      if (tx?.kind === 'transform' && tx.config.kind === 'filter_rows') {
        return originRef(effectiveTransformSource(graph, tx))
      }
    }
    return null
  }
  const origin = originRef(ref)
  if (!origin || !sameValueAttrs(origin.attrs, scope.attrs)) return false
  return origin.of === undefined || origin.of === 'edited'
}

export function canReadOldLoopItem(
  loop: ForEachNode,
  scope: TriggerScope | null,
  graph: FlowGraph,
): boolean {
  const listSlot = effectivePortSlot(graph, loop.id, 'list', loop.list)
  if (listSlot.kind !== 'ref') return false
  return canReadOldFromRef(listSlot.ref, scope, graph)
}

// ---------------------------------------------------------------------------
// Formatting & label helpers
// ---------------------------------------------------------------------------

export function isXmlEmpty(xml: string): boolean {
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

/** Concise label for a `ValueRef` (for card previews and data wire labels). */
export function valueRefLabel(
  ref: ValueRef | null | undefined,
  values?: ExpressionValues,
  graph?: FlowGraph,
  visited: ReadonlySet<string> = new Set(),
): string {
  if (!ref) return 'Pick data'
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
      const itemName = ref.item || 'item'
      if (!ref.column && !ref.field) {
        return ref.old ? `old(${itemName})` : itemName
      }
      const colName = ref.column
        ? `#${values?.columns.find((c) => c.attrs.id === ref.column)?.name ?? 'column'}`
        : (ref.field ?? 'field')
      const base = `${itemName}.${colName}`
      return ref.old ? `old(${base})` : base
    }
    case 'call_result':
      return ref.field ? `${ref.alias}.${ref.field}` : ref.alias
    case 'transform_output': {
      if (visited.has(ref.nodeId)) return 'Transform'
      const tx = graph?.nodes[ref.nodeId]
      if (tx?.kind === 'map_list') {
        const nextVisited = new Set(visited)
        nextVisited.add(ref.nodeId)
        const base =
          tx.label?.trim() ||
          mapListDefaultLabel(tx, values, graph, nextVisited)
        if (ref.column) {
          const col =
            values?.columns.find((c) => c.attrs.id === ref.column)?.name ??
            'column'
          return `${base}.#${col}`
        }
        if (ref.field) return `${base}.${ref.field}`
        return base
      }
      if (tx?.kind !== 'transform') return 'Transform'
      const nextVisited = new Set(visited)
      nextVisited.add(ref.nodeId)
      const base =
        tx.label?.trim() ||
        transformDefaultLabel(tx, values, graph, nextVisited)
      if (ref.column) {
        const col =
          values?.columns.find((c) => c.attrs.id === ref.column)?.name ??
          'column'
        return `${base}.#${col}`
      }
      if (ref.field) return `${base}.${ref.field}`
      return base
    }
  }
}

export function targetDisplayName(
  target: RuleTarget | null,
  values?: ExpressionValues,
  item = 'item',
): string {
  if (!target) return 'Pick target'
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

/** Concise display label for any `ValueSourceNode` (page ref, constant, template, record, clear, or expression). */
export function valueSourceDisplayLabel(
  node: ValueSourceNode,
  values?: ExpressionValues,
  graph?: FlowGraph,
): string {
  if (!node.value) return valueRefLabel(node.ref, values, graph)
  const slot = graph ? effectiveValueSourceSlot(graph, node) : node.value
  return slotShortSummary(slot, values, graph)
}

export function mapListDefaultLabel(
  node: MapListNode,
  values?: ExpressionValues,
  graph?: FlowGraph,
  visited: ReadonlySet<string> = new Set(),
): string {
  const nextVisited = visited.has(node.id)
    ? visited
    : new Set([...visited, node.id])
  const listSlot = graph
    ? effectivePortSlot(graph, node.id, 'list', node.list)
    : node.list
  if (listSlot.kind === 'empty') return 'Map List'
  if (listSlot.kind === 'ref') {
    return `Map ${valueRefLabel(listSlot.ref, values, graph, nextVisited)}`
  }
  return `Map ${slotShortSummary(listSlot, values, graph)}`
}

export function transformDefaultLabel(
  node: TransformNode,
  values?: ExpressionValues,
  graph?: FlowGraph,
  visited: ReadonlySet<string> = new Set(),
): string {
  const cfg = node.config
  const nextVisited = visited.has(node.id)
    ? visited
    : new Set([...visited, node.id])
  if (cfg.kind === 'filter_rows') {
    const src = graph ? effectiveTransformSource(graph, node) : cfg.source
    return `Filter ${valueRefLabel(src, values, graph, nextVisited)}`
  }
  if (cfg.kind === 'column_aggregate') {
    const op = aggregateOpSpec(cfg.op).label
    const src = graph ? effectiveTransformSource(graph, node) : cfg.source
    const srcText = valueRefLabel(src, values, graph, nextVisited)
    if (cfg.column) {
      const col =
        values?.columns.find((c) => c.attrs.id === cfg.column)?.name ?? 'column'
      return `${op} of ${srcText}.#${col}`
    }
    if (cfg.field) return `${op} of ${srcText}.${cfg.field}`
    return `${op} of ${srcText}`
  }
  if (cfg.kind === 'list_item') {
    const src = graph ? effectiveTransformSource(graph, node) : cfg.source
    const srcText = valueRefLabel(src, values, graph, nextVisited)
    if (cfg.mode === 'first') return `First of ${srcText}`
    if (cfg.mode === 'last') return `Last of ${srcText}`
    const idxSlot = graph
      ? effectivePortSlot(graph, node.id, 'index', cfg.index)
      : cfg.index
    return `${srcText}[${slotShortSummary(idxSlot, values, graph)}]`
  }
  if (cfg.kind === 'object_transform') {
    const srcSlot = graph
      ? effectiveObjectSourceSlot(graph, node)
      : cfg.source
        ? ({ kind: 'ref', ref: cfg.source } as SlotValue)
        : ({ kind: 'empty' } as SlotValue)
    const isList =
      srcSlot.kind !== 'empty' && graph && values
        ? resolveSlotValueType(srcSlot, graph, values).type === 'list'
        : Boolean(cfg.sourceIsList)
    if (cfg.mode === 'extract') {
      if (cfg.extractColumn || cfg.extractField) {
        const target = cfg.extractColumn
          ? `#${values?.columns.find((c) => c.attrs.id === cfg.extractColumn)?.name ?? 'column'}`
          : cfg.extractField || 'field'
        return isList ? `Map .${target}` : `Pick .${target}`
      }
      return srcSlot.kind !== 'empty'
        ? `Unpack ${slotShortSummary(srcSlot, values, graph)}`
        : 'Unpack fields'
    }
    if (cfg.mode === 'list') {
      const count = cfg.fields.length
      if (count === 0) return 'List [ … ]'
      return isList
        ? `Map → [${count} ${count === 1 ? 'item' : 'items'}]`
        : `List [${count} ${count === 1 ? 'item' : 'items'}]`
    }
    const keys = cfg.fields
      .map((f) => f.key.trim())
      .filter(Boolean)
      .slice(0, 3)
    const keysText = keys.length > 0 ? `{ ${keys.join(', ')} }` : '{ … }'
    if (cfg.mode === 'merge') {
      return isList ? `Map + ${keysText}` : `Update ${keysText}`
    }
    return isList ? `Map → ${keysText}` : `Object ${keysText}`
  }
  if (cfg.kind === 'math') return `Math (${cfg.op})`
  if (cfg.kind === 'date_calc') return `Date (${cfg.op.replaceAll('_', ' ')})`
  if (cfg.kind === 'string_op') return stringOpSpec(cfg.op).label
  if (cfg.kind === 'plugin_query') {
    if (!cfg.pluginAlias || !cfg.functionName) return 'Plugin query'
    return `${cfg.pluginAlias}.${cfg.functionName}(…)${cfg.field ? `.${cfg.field}` : ''}`
  }
  return 'Expression'
}

export function slotShortSummary(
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
          .join('') || '""'
      )
    case 'record': {
      const entries = Object.entries(slot.fields)
        .filter(([, v]) => v.kind !== 'empty')
        .map(([k, v]) => `${k}: ${slotShortSummary(v, values, graph)}`)
      return entries.length > 0 ? `{ ${entries.join(', ')} }` : '{ … }'
    }
    case 'conditional':
      return 'If / Else value'
    case 'expr':
      return 'Custom expression'
  }
}

// ---------------------------------------------------------------------------
// Lossless `StoredFlowGraph` Serialization & Deserialization (DR-0077)
// ---------------------------------------------------------------------------

function normalizePos(pos: NodePosition): NodePosition {
  const clamp = (n: number): number => {
    if (!Number.isFinite(n)) return 0
    const clamped = Math.max(MIN_UI_COORD, Math.min(MAX_UI_COORD, n))
    const rounded = Math.round(clamped * 10) / 10
    return Object.is(rounded, -0) ? 0 : rounded
  }
  return { x: clamp(pos.x), y: clamp(pos.y) }
}

function serializeNodeData(node: FlowNode): Record<string, unknown> {
  switch (node.kind) {
    case 'trigger':
      return { events: node.events }
    case 'formula_source':
      return { watches: node.watches }
    case 'value_source':
      return {
        ref: node.ref,
        ...(node.value !== undefined ? { value: node.value } : {}),
        ...(node.recordType !== undefined
          ? { recordType: node.recordType }
          : {}),
      }
    case 'condition':
      return { row: node.row }
    case 'logic_gate':
      return { op: node.op, inputCount: node.inputCount }
    case 'transform':
      return {
        config: node.config,
        ...(node.label ? { label: node.label } : {}),
        ...(node.outputType ? { outputType: node.outputType } : {}),
      }
    case 'for_each':
      return {
        list: node.list,
        item: node.item,
        bodyNodeIds: node.bodyNodeIds,
      }
    case 'map_list':
      return {
        list: node.list,
        itemName: node.itemName,
        bodyNodeIds: node.bodyNodeIds,
        ...(node.label ? { label: node.label } : {}),
        ...(node.outputType ? { outputType: node.outputType } : {}),
      }
    case 'loop_start':
      return {}
    case 'loop_end':
      return {
        ...(node.result !== undefined ? { result: node.result } : {}),
      }
    case 'set':
    case 'append':
      return {
        target: node.target,
        value: node.value,
      }
    case 'call':
      return {
        pluginAlias: node.pluginAlias,
        functionName: node.functionName,
        args: node.args,
        as: node.as,
        ...(node.rawXml !== undefined ? { rawXml: node.rawXml } : {}),
      }
  }
}

/**
 * Serializes a `FlowGraph` into the bounded `StoredFlowGraph` persistence
 * contract (`DR-0077`, `FR-AUTO-237`), preserving exact node IDs, positions,
 * payloads, and explicit port-to-port edges.
 */
export function serializeFlowGraph(
  graph: FlowGraph,
): StoredFlowGraph | undefined {
  const sortedNodes = Object.values(graph.nodes).sort((a, b) =>
    compareNodeIds(a.id, b.id),
  )
  const nodes: StoredFlowNode[] = sortedNodes.map((node) => ({
    id: node.id,
    kind: node.kind,
    pos: normalizePos(node.pos),
    ...(node.parentLoopId ? { parentLoopId: node.parentLoopId } : {}),
    data: serializeNodeData(node),
  }))
  const edges: StoredFlowEdge[] = graph.edges.map((e) => ({
    id: e.id,
    kind: e.kind,
    fromNodeId: e.fromNodeId,
    fromPortId: e.fromPortId,
    toNodeId: e.toNodeId,
    toPortId: e.toPortId,
  }))
  return sanitizeFlowGraph({
    v: FLOW_SCHEMA_VERSION,
    mode: graph.mode,
    nodes,
    edges,
  })
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return !!val && typeof val === 'object' && !Array.isArray(val)
}

function deserializeNode(entry: StoredFlowNode): FlowNode | null {
  const d = isPlainRecord(entry.data) ? entry.data : {}
  const base = {
    id: entry.id,
    pos: normalizePos(entry.pos),
    ...(entry.parentLoopId ? { parentLoopId: entry.parentLoopId } : {}),
  }
  switch (entry.kind) {
    case 'trigger':
      return {
        ...base,
        category: 'trigger',
        kind: 'trigger',
        events: Array.isArray(d.events) ? (d.events as TriggerEvent[]) : [],
      }
    case 'formula_source':
      return {
        ...base,
        category: 'formula',
        kind: 'formula_source',
        watches: Array.isArray(d.watches)
          ? d.watches.filter((w): w is string => typeof w === 'string')
          : [],
      }
    case 'value_source':
      return {
        ...base,
        category: 'value_source',
        kind: 'value_source',
        ref: isPlainRecord(d.ref)
          ? (d.ref as ValueRef)
          : { kind: 'clock', which: 'today' },
        ...(isPlainRecord(d.value) ? { value: d.value as SlotValue } : {}),
        ...(isPlainRecord(d.recordType)
          ? { recordType: d.recordType as DslType }
          : {}),
      }
    case 'condition':
      return {
        ...base,
        category: 'condition',
        kind: 'condition',
        row: isPlainRecord(d.row)
          ? (d.row as ConditionRow)
          : createEmptyConditionRow(0),
      }
    case 'logic_gate': {
      const op: LogicGateOp = d.op === 'or' || d.op === 'not' ? d.op : 'and'
      const rawCount =
        typeof d.inputCount === 'number' && Number.isFinite(d.inputCount)
          ? Math.round(d.inputCount)
          : op === 'not'
            ? 1
            : 2
      return {
        ...base,
        category: 'logic_gate',
        kind: 'logic_gate',
        op,
        inputCount: op === 'not' ? 1 : Math.max(2, rawCount),
      }
    }
    case 'transform': {
      const config = isPlainRecord(d.config)
        ? (d.config as TransformConfig)
        : ({ kind: 'expr', xml: '' } as TransformConfig)
      return {
        ...base,
        category: config.kind === 'plugin_query' ? 'plugin' : 'transform',
        kind: 'transform',
        ...(typeof d.label === 'string' && d.label.trim() !== ''
          ? { label: d.label }
          : {}),
        config,
        ...(isPlainRecord(d.outputType)
          ? { outputType: d.outputType as DslType }
          : {}),
      }
    }
    case 'for_each':
      return {
        ...base,
        category: 'for_each',
        kind: 'for_each',
        list: isPlainRecord(d.list) ? (d.list as SlotValue) : { kind: 'empty' },
        item: typeof d.item === 'string' && d.item !== '' ? d.item : 'item',
        bodyNodeIds: Array.isArray(d.bodyNodeIds)
          ? d.bodyNodeIds.filter((b): b is string => typeof b === 'string')
          : [],
      }
    case 'map_list':
      return {
        ...base,
        category: 'transform',
        kind: 'map_list',
        ...(typeof d.label === 'string' && d.label.trim() !== ''
          ? { label: d.label }
          : {}),
        list: isPlainRecord(d.list) ? (d.list as SlotValue) : { kind: 'empty' },
        itemName:
          typeof d.itemName === 'string' && d.itemName.trim() !== ''
            ? d.itemName
            : 'item',
        bodyNodeIds: Array.isArray(d.bodyNodeIds)
          ? d.bodyNodeIds.filter((b): b is string => typeof b === 'string')
          : [],
        ...(isPlainRecord(d.outputType)
          ? { outputType: d.outputType as DslType }
          : {}),
      }
    case 'loop_start':
      if (!entry.parentLoopId) return null
      return {
        ...base,
        parentLoopId: entry.parentLoopId,
        category: 'for_each',
        kind: 'loop_start',
      }
    case 'loop_end':
      if (!entry.parentLoopId) return null
      return {
        ...base,
        parentLoopId: entry.parentLoopId,
        category: 'for_each',
        kind: 'loop_end',
        ...(isPlainRecord(d.result) ? { result: d.result as SlotValue } : {}),
      }
    case 'set':
    case 'append':
      return {
        ...base,
        category: 'action',
        kind: entry.kind,
        target: isPlainRecord(d.target) ? (d.target as RuleTarget) : null,
        value: isPlainRecord(d.value)
          ? (d.value as SlotValue)
          : { kind: 'empty' },
      }
    case 'call':
      return {
        ...base,
        category: 'plugin',
        kind: 'call',
        pluginAlias: typeof d.pluginAlias === 'string' ? d.pluginAlias : '',
        functionName: typeof d.functionName === 'string' ? d.functionName : '',
        args: Array.isArray(d.args) ? (d.args as SlotValue[]) : [],
        as: typeof d.as === 'string' ? d.as : '',
        ...(typeof d.rawXml === 'string' ? { rawXml: d.rawXml } : {}),
      }
    default:
      return null
  }
}

/**
 * Deserializes a persisted `StoredFlowGraph` directly into an interactive
 * `FlowGraph` with ZERO code-to-graph reconstruction (`DR-0077`, `FR-AUTO-237`).
 */
export function deserializeFlowGraph(
  stored: StoredFlowGraph,
  id: string,
  name: string,
  enabled: boolean,
  watches: readonly string[] = [],
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const nodes: Record<string, FlowNode> = {}
  let maxId = 0

  for (const entry of stored.nodes) {
    const parsed = deserializeNode(entry)
    if (!parsed) continue
    if (parsed.kind === 'formula_source' && watches.length > 0) {
      parsed.watches = [...watches]
    }
    nodes[parsed.id] = parsed
    const num = nodeNumericId(parsed.id)
    if (Number.isFinite(num) && num > maxId) maxId = num
  }

  // Ensure every `parentLoopId` references a top-level loop/map container (`for_each`
  // or `map_list`) and `bodyNodeIds` contains only deduplicated non-container,
  // non-anchor direct children owned by that container (prevents cycles and nesting).
  for (const node of Object.values(nodes)) {
    if (node.parentLoopId) {
      const parent = nodes[node.parentLoopId]
      if (
        isLoopContainerNode(node) ||
        !isLoopContainerNode(parent) ||
        parent.parentLoopId
      ) {
        if (node.kind === 'loop_start' || node.kind === 'loop_end') {
          delete nodes[node.id]
        } else {
          delete node.parentLoopId
        }
      }
    }
  }
  for (const node of Object.values(nodes)) {
    if (isLoopContainerNode(node)) {
      const seen = new Set<string>()
      node.bodyNodeIds = node.bodyNodeIds.filter((bid) => {
        if (bid === node.id || seen.has(bid)) return false
        const child = nodes[bid]
        if (
          !child ||
          isLoopContainerNode(child) ||
          child.kind === 'loop_start' ||
          child.kind === 'loop_end' ||
          child.parentLoopId !== node.id
        ) {
          return false
        }
        seen.add(bid)
        return true
      })
      if (node.kind === 'map_list') {
        const extraChildren = Object.values(nodes)
          .filter(
            (child) =>
              child.parentLoopId === node.id &&
              child.kind !== 'loop_start' &&
              child.kind !== 'loop_end' &&
              !isLoopContainerNode(child) &&
              !seen.has(child.id),
          )
          .sort((a, b) => compareNodeIds(a.id, b.id))
        for (const child of extraChildren) {
          seen.add(child.id)
          node.bodyNodeIds.push(child.id)
        }
      }
    }
  }

  // Guarantee at least one root trigger/formula node if the stored graph was empty
  const hasRoot = Object.values(nodes).some(
    (n) => n.kind === 'trigger' || n.kind === 'formula_source',
  )
  if (!hasRoot) {
    const rootId = `n${maxId + 1}`
    maxId += 1
    nodes[rootId] =
      stored.mode === 'formula'
        ? {
            id: rootId,
            category: 'formula',
            kind: 'formula_source',
            pos: { x: 40, y: 40 },
            watches: [...watches],
          }
        : {
            id: rootId,
            category: 'trigger',
            kind: 'trigger',
            pos: { x: 40, y: 40 },
            events: [],
          }
  }

  const seenEdgeKey = new Set<string>()
  const edges: FlowEdge[] = []
  for (const e of stored.edges) {
    const fromN = nodes[e.fromNodeId]
    const toN = nodes[e.toNodeId]
    if (!fromN || !toN) continue
    // Migrate legacy persisted `'exec'` wires seamlessly to unified `'bool'` (`When`) wires.
    let kind: 'bool' | 'data'
    let fromPortId = e.fromPortId
    let toPortId = e.toPortId
    if (e.kind === 'exec') {
      kind = 'bool'
      fromPortId =
        fromN.kind === 'trigger' || fromN.kind === 'formula_source'
          ? 'out'
          : 'then'
      toPortId = 'gate'
    } else {
      kind = e.kind
    }
    const key = `${kind}:${e.fromNodeId}:${fromPortId}->${e.toNodeId}:${toPortId}`
    if (seenEdgeKey.has(key)) continue
    seenEdgeKey.add(key)
    edges.push({
      id: e.id,
      kind,
      fromNodeId: e.fromNodeId,
      fromPortId,
      toNodeId: e.toNodeId,
      toPortId,
    })
  }

  // Enforce 1 trigger event per Trigger block: if an older persisted `flow` stored >1
  // event on one Trigger node, split extra events into sibling Trigger blocks wired identically.
  for (const node of Object.values(nodes)) {
    if (node.kind !== 'trigger' || node.events.length <= 1) continue
    const extraEvents = node.events.slice(1)
    node.events = [node.events[0]]
    const outgoingWhen = edges.filter(
      (e) => e.kind === 'bool' && e.fromNodeId === node.id,
    )
    extraEvents.forEach((ev, idx) => {
      maxId += 1
      const siblingId = `n${maxId}`
      nodes[siblingId] = {
        id: siblingId,
        category: 'trigger',
        kind: 'trigger',
        pos: { x: node.pos.x, y: node.pos.y + 140 * (idx + 1) },
        events: [ev],
      }
      for (const oe of outgoingWhen) {
        edges.push({
          id: makeEdgeId(
            'bool',
            siblingId,
            oe.fromPortId,
            oe.toNodeId,
            oe.toPortId,
            edges,
          ),
          kind: 'bool',
          fromNodeId: siblingId,
          fromPortId: oe.fromPortId,
          toNodeId: oe.toNodeId,
          toPortId: oe.toPortId,
        })
      }
    })
  }

  // Ensure every `for_each` and `map_list` container has anchored `loop_start` and
  // `loop_end` child nodes; synthesize them for legacy stored flows (`FR-AUTO-253`,
  // `FR-AUTO-254`) and wire the default inner chain when synthesized.
  const pushSynthEdge = (
    kind: 'bool' | 'data',
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
  ): void => {
    const key = `${kind}:${fromNodeId}:${fromPortId}->${toNodeId}:${toPortId}`
    if (seenEdgeKey.has(key)) return
    seenEdgeKey.add(key)
    edges.push({
      id: makeEdgeId(kind, fromNodeId, fromPortId, toNodeId, toPortId, edges),
      kind,
      fromNodeId,
      fromPortId,
      toNodeId,
      toPortId,
    })
  }

  const loopContainers = Object.values(nodes)
    .filter(isLoopContainerNode)
    .sort((a, b) => compareNodeIds(a.id, b.id))

  for (const container of loopContainers) {
    let startNode = findLoopStartNode({ nodes }, container.id)
    let endNode = findLoopEndNode({ nodes }, container.id)
    const missingStart = !startNode
    const missingEnd = !endNode

    if (!startNode) {
      maxId += 1
      const startId = `n${maxId}`
      startNode = {
        id: startId,
        category: 'for_each',
        kind: 'loop_start',
        pos: { x: 0, y: 0 },
        parentLoopId: container.id,
      }
      nodes[startId] = startNode
    }
    if (!endNode) {
      maxId += 1
      const endId = `n${maxId}`
      endNode = {
        id: endId,
        category: 'for_each',
        kind: 'loop_end',
        pos: { x: 0, y: 0 },
        parentLoopId: container.id,
        ...(container.kind === 'map_list' ? { result: { kind: 'empty' } } : {}),
      }
      nodes[endId] = endNode
    }

    if (container.kind === 'for_each' && (missingStart || missingEnd)) {
      const actions = container.bodyNodeIds.filter((bid) => {
        const bn = nodes[bid]
        return (
          bn &&
          bn.parentLoopId === container.id &&
          (bn.kind === 'set' || bn.kind === 'append' || bn.kind === 'call')
        )
      })
      if (actions.length === 0) {
        pushSynthEdge('bool', startNode.id, 'run', endNode.id, 'done')
      } else {
        pushSynthEdge('bool', startNode.id, 'run', actions[0], 'gate')
        for (let i = 0; i < actions.length - 1; i += 1) {
          pushSynthEdge('bool', actions[i], 'then', actions[i + 1], 'gate')
        }
        pushSynthEdge(
          'bool',
          actions[actions.length - 1],
          'then',
          endNode.id,
          'done',
        )
      }
    } else if (
      container.kind === 'map_list' &&
      missingStart &&
      missingEnd &&
      container.bodyNodeIds.length === 0
    ) {
      pushSynthEdge('data', startNode.id, 'item', endNode.id, 'result')
    }
  }

  const graph: FlowGraph = {
    id,
    name,
    enabled,
    mode: stored.mode,
    nextId: Math.max(2, maxId + 1),
    nodes,
    edges,
  }

  // Refresh derived `outputType` on Transform and MapList nodes when live schema or catalog is available
  if (values || catalog) {
    for (const node of Object.values(graph.nodes)) {
      if (node.kind === 'transform') {
        node.outputType = resolveTransformOutputType(
          node,
          graph,
          values,
          catalog,
        )
      } else if (node.kind === 'map_list') {
        node.outputType = resolveMapListOutputType(node, graph, values, catalog)
      }
    }
  }

  return graph
}
