/**
 * Graph-First Automation Flow IR types, display labels, record shapes,
 * condition constructors, and stable ID/canonical-key primitives
 * (`DR-0077`, `FR-AUTO-237`).
 */

import type {
  AutomationProblem,
  ConcurrencyPolicy,
  DslType,
  PluginCatalog,
  ScheduleBlock,
  ValueType,
} from './automations'
import type { NodePosition, RuleTarget } from './rulesDraft'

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
      kind: 'map_input'
      /** Enclosing MapListNode ID owning this pass-through input (`FR-AUTO-262`). */
      mapNodeId: string
      /** Stable `MapPassInput.id` on `mapNode.passInputs`. */
      inputId: string
      /** Optional record field projected from a record-typed pass-through input. */
      field?: string
      /** Optional table column UUID projected from a row-typed pass-through input. */
      column?: string
    }
  | {
      kind: 'trigger_payload'
      /** TriggerNode ID owning this payload (or '' when unbound). */
      nodeId: string
      /** Optional record field on the trigger payload (`trigger.<field>`). */
      field?: string
    }
  | {
      kind: 'clock'
      which: 'today' | 'now'
    }

/** One dynamically attached pass-through input port on a `Map List` block (`FR-AUTO-262`). */
export interface MapPassInput {
  id: string
  /** User-editable identifier shown on both the parent port and inner `Input` block. */
  key: string
}

/** One dynamically attached input port on a Text template block (`FR-AUTO-258`). */
export interface TemplateInput {
  id: string
  /** User-editable identifier referenced as `#key` in the template editor. */
  key: string
}

/** One piece of a visual text template (`<template>…</template>`, FR-AUTO-216, FR-AUTO-258). */
export type TemplateSegment =
  | { kind: 'text'; text: string }
  | { kind: 'input'; inputId: string }
  | { kind: 'ref'; ref: ValueRef }
  | { kind: 'expr'; xml: string }

/** Literal types supported directly by structured visual inputs. */
export type LiteralValueType =
  | 'string'
  | 'url'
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

/** Domain-specific trigger event names on `comments` and `poll` blocks (`DR-0102`, `FR-AUTO-301`–`306`). */
export type BlockTriggerEventName =
  | 'comment_added'
  | 'reply_added'
  | 'reaction_added'
  | 'reaction_removed'
  | 'like_added'
  | 'like_removed'
  | 'dislike_added'
  | 'dislike_removed'
  | 'vote_added'
  | 'vote_removed'
  | 'closed'
  | 'deadline'

/** All valid `event` values on a `value_change` trigger. */
export type ValueTriggerEventName =
  | 'changed'
  | 'added'
  | 'removed'
  | BlockTriggerEventName

export const COMMENTS_TRIGGER_EVENTS: readonly BlockTriggerEventName[] = [
  'comment_added',
  'reply_added',
  'reaction_added',
  'reaction_removed',
  'like_added',
  'like_removed',
  'dislike_added',
  'dislike_removed',
]

export const POLL_TRIGGER_EVENTS: readonly BlockTriggerEventName[] = [
  'vote_added',
  'vote_removed',
  'closed',
  'deadline',
]

const BLOCK_TRIGGER_EVENT_SET = new Set<string>([
  ...COMMENTS_TRIGGER_EVENTS,
  ...POLL_TRIGGER_EVENTS,
])

export function isBlockTriggerEvent(
  event: string,
): event is BlockTriggerEventName {
  return BLOCK_TRIGGER_EVENT_SET.has(event)
}

/** Record type of a comment inside an own-page `comments` block (`DR-0102`, `FR-AUTO-300`). */
export const COMMENT_ENTRY_TYPE: Extract<DslType, { type: 'record' }> = {
  type: 'record',
  fields: {
    id: { type: 'string' },
    author: { type: 'user' },
    body: { type: 'string' },
    created_at: { type: 'string' },
    edited_at: { type: 'string' },
    resolved: { type: 'boolean' },
    reply_to: { type: 'string' },
    likes: { type: 'list', item: { type: 'user' } },
    dislikes: { type: 'list', item: { type: 'user' } },
    like_count: { type: 'integer' },
    dislike_count: { type: 'integer' },
    reactions: { type: 'dict' },
    reaction_count: { type: 'integer' },
  },
}

/** Record input accepted when appending a comment/reply (`{ body, reply_to? }`; string is also accepted, `FR-AUTO-304`). */
export const COMMENT_APPEND_RECORD_TYPE: Extract<DslType, { type: 'record' }> = {
  type: 'record',
  fields: {
    body: { type: 'string' },
    reply_to: { type: 'string' },
  },
}

/** Record type of an own-page `poll` block (`DR-0102`, `FR-AUTO-303`). */
export const POLL_RECORD_TYPE: Extract<DslType, { type: 'record' }> = {
  type: 'record',
  fields: {
    question: { type: 'string' },
    multiple: { type: 'boolean' },
    deadline: { type: 'string' },
    closed: { type: 'boolean' },
    total_votes: { type: 'integer' },
    voter_count: { type: 'integer' },
    voters: { type: 'list', item: { type: 'user' } },
    options: { type: 'list', item: { type: 'dict' } },
  },
}

/** Typed `trigger` payload schemas emitted by Comments and Poll block triggers (`DR-0102`, `FR-AUTO-308`). */
export interface BlockEventPayloadSchema {
  payload: Extract<DslType, { type: 'record' }>
  fields: Readonly<Record<string, string>>
  about: string
}

const COMMENT_EVENT_PAYLOAD_SCHEMA: BlockEventPayloadSchema = {
  about: 'Details of the comment or reply that was posted.',
  payload: {
    type: 'record',
    fields: {
      kind: { type: 'string' },
      block_id: { type: 'string' },
      comment_id: { type: 'string' },
      thread_id: { type: 'string' },
      reply_to: { type: 'string' },
      author: { type: 'user' },
      body: { type: 'string' },
      created_at: { type: 'string' },
      resolved: { type: 'boolean' },
    },
  },
  fields: {
    kind: '"comment_added" or "reply_added"',
    block_id: 'Comments block ID',
    comment_id: 'Posted comment ID',
    thread_id: 'Root thread ID (for reply_to)',
    reply_to: 'Parent ID (empty if top-level)',
    author: 'Comment author',
    body: 'Plain-text comment body',
    created_at: 'ISO-8601 timestamp',
    resolved: 'Resolved status',
  },
}

const REACTION_EVENT_PAYLOAD_SCHEMA: BlockEventPayloadSchema = {
  about: 'Details of the like, dislike, or emoji reaction change on a comment.',
  payload: {
    type: 'record',
    fields: {
      kind: { type: 'string' },
      action: { type: 'string' },
      emoji: { type: 'string' },
      user: { type: 'user' },
      block_id: { type: 'string' },
      comment_id: { type: 'string' },
      thread_id: { type: 'string' },
      reply_to: { type: 'string' },
      comment_author: { type: 'user' },
      comment_body: { type: 'string' },
      like_count: { type: 'integer' },
      dislike_count: { type: 'integer' },
      reaction_count: { type: 'integer' },
    },
  },
  fields: {
    kind: '"like", "dislike", or "emoji"',
    action: '"added" or "removed"',
    emoji: 'Emoji (empty for like/dislike)',
    user: 'Member who reacted',
    block_id: 'Comments block ID',
    comment_id: 'Target comment ID',
    thread_id: 'Root thread ID',
    reply_to: 'Parent ID if a reply',
    comment_author: 'Comment author',
    comment_body: 'Plain-text comment body',
    like_count: 'Updated like count',
    dislike_count: 'Updated dislike count',
    reaction_count: 'Updated emoji reaction count',
  },
}

const POLL_VOTE_PAYLOAD_SCHEMA: BlockEventPayloadSchema = {
  about: 'Details of the poll vote that was added or removed.',
  payload: {
    type: 'record',
    fields: {
      kind: { type: 'string' },
      action: { type: 'string' },
      block_id: { type: 'string' },
      question: { type: 'string' },
      option_id: { type: 'string' },
      option_label: { type: 'string' },
      voter: { type: 'user' },
      option_votes: { type: 'integer' },
      total_votes: { type: 'integer' },
      voter_count: { type: 'integer' },
    },
  },
  fields: {
    kind: '"vote_added" or "vote_removed"',
    action: '"added" or "removed"',
    block_id: 'Poll block ID',
    question: 'Poll question',
    option_id: 'Voted option ID',
    option_label: 'Voted option text',
    voter: 'Member who voted',
    option_votes: 'Votes for this option',
    total_votes: 'Total votes across options',
    voter_count: 'Distinct voter count',
  },
}

const POLL_STATUS_PAYLOAD_SCHEMA: BlockEventPayloadSchema = {
  about: 'Final poll state and vote tallies when closed or when the deadline arrives.',
  payload: {
    type: 'record',
    fields: {
      kind: { type: 'string' },
      block_id: { type: 'string' },
      question: { type: 'string' },
      closed: { type: 'boolean' },
      deadline: { type: 'string' },
      total_votes: { type: 'integer' },
      voter_count: { type: 'integer' },
      voters: { type: 'list', item: { type: 'user' } },
      options: { type: 'list', item: { type: 'dict' } },
    },
  },
  fields: {
    kind: '"closed" or "deadline"',
    block_id: 'Poll block ID',
    question: 'Poll question',
    closed: 'Whether poll is closed',
    deadline: 'UTC deadline (if set)',
    total_votes: 'Total votes cast',
    voter_count: 'Distinct voter count',
    voters: 'Distinct voters',
    options: 'Options with vote counts',
  },
}

export function blockEventPayloadSchema(
  event: BlockTriggerEventName,
): BlockEventPayloadSchema {
  switch (event) {
    case 'comment_added':
    case 'reply_added':
      return COMMENT_EVENT_PAYLOAD_SCHEMA
    case 'reaction_added':
    case 'reaction_removed':
    case 'like_added':
    case 'like_removed':
    case 'dislike_added':
    case 'dislike_removed':
      return REACTION_EVENT_PAYLOAD_SCHEMA
    case 'vote_added':
    case 'vote_removed':
      return POLL_VOTE_PAYLOAD_SCHEMA
    case 'closed':
    case 'deadline':
      return POLL_STATUS_PAYLOAD_SCHEMA
  }
}

function isCommentEntryType(t: DslType | null | undefined): boolean {
  if (t?.type !== 'record') return false
  return (
    t.fields.author?.type === 'user' &&
    t.fields.body?.type === 'string' &&
    t.fields.resolved?.type === 'boolean' &&
    t.fields.like_count?.type === 'integer'
  )
}

function isPollRecordType(t: DslType | null | undefined): boolean {
  if (t?.type !== 'record') return false
  return (
    t.fields.question?.type === 'string' &&
    t.fields.closed?.type === 'boolean' &&
    t.fields.multiple?.type === 'boolean' &&
    t.fields.total_votes?.type === 'integer' &&
    t.fields.options?.type === 'list' &&
    !('kind' in t.fields)
  )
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
  if (isCommentEntryType(t)) return 'comment'
  if (isPollRecordType(t)) return 'poll'
  if (isCoordinatesRecordShape(t)) return 'place'
  if (t.type === 'record') return 'object'
  if (t.type === 'list') {
    if (isChecklistEntryType(t.item)) return 'checklist'
    if (isCommentEntryType(t.item)) return 'comments'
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
  | {
      kind: 'template'
      segments: TemplateSegment[]
      /** Dynamically attached input ports on a Text template block (`FR-AUTO-258`). */
      inputs?: TemplateInput[]
      /** Ephemeral wired input slots populated by `effectiveValueSourceSlot` (never persisted). */
      resolvedInputs?: Readonly<Record<string, SlotValue>>
    }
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

/** One structured event on a Trigger block (compiles to a shape-2 header, FR-AUTO-152–156, FR-AUTO-226, DR-0102). */
export type TriggerEvent =
  | {
      kind: 'value_change'
      attrs: Readonly<Record<string, string>>
      event: ValueTriggerEventName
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
      kind: 'plugin_trigger'
      /** Immutable plugin installation UUID (DR-0095). */
      pluginInstallationId: string
      triggerName: string
      /** Optional inline fallback values for declared trigger input parameters (`arg:0..N`, FR-AUTO-280). */
      args?: SlotValue[]
    }
  | {
      kind: 'expr'
      xml: string
    }

/** True when `event` runs on the server (`schedule`, `plugin_trigger`, or `#Poll.deadline`; `FR-AUTO-306`). */
export function isServerSideTriggerEvent(event: TriggerEvent): boolean {
  return (
    event.kind === 'schedule' ||
    event.kind === 'plugin_trigger' ||
    (event.kind === 'value_change' && event.event === 'deadline')
  )
}

/** True when `event` runs on the writer's device rather than the server. */
export function isDeviceSideTriggerEvent(event: TriggerEvent): boolean {
  return event.kind === 'value_change' && event.event !== 'deadline'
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
  shortLabel: string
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
  shortLabel?: string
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
  /** Optional table column UUID when setting/merging a table column key (`#{ <column id="…"/>: value }`). */
  keyColumn?: string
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
      /** Internal decoder hint when `.filter(|item| !(pred))` negates the top-level predicate (`FR-AUTO-273`). */
      negated?: boolean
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
      /** Immutable plugin installation UUID (DR-0095). */
      pluginInstallationId: string
      functionName: string
      args: SlotValue[]
      /** Optional field extracted from a record-typed plugin query result (e.g. `Weather.current(place).temperature`). */
      field?: string
    }
  | {
      kind: 'conditional'
      /** Optional inline fallback condition when the `when` boolean port is unwired (`FR-AUTO-263`). */
      condition?: ConditionGroup
      whenTrue: SlotValue
      whenFalse: SlotValue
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
  | 'conditional'
  | 'math'
  | 'date_calc'
  | 'string_op'
  | 'plugin_query'
  | 'map_list'
  | 'filter_list'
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
  /**
   * Optional write operation when this writable page reference block acts as a
   * causal write/append gate (`FR-AUTO-268`, DR-0090).
   */
  writeOp?: 'set' | 'append'
  /** Optional inline write value fallback when `set`/`append` input port is unwired (`FR-AUTO-268`). */
  writeValue?: SlotValue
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

/** Maximum recursive `map_list` nesting depth matching Rust `MAX_FLOW_NESTING_DEPTH` (`FR-AUTO-261`). */
export const MAX_FLOW_NESTING_DEPTH = 6

/**
 * First-class `Map List` transform block (`FR-AUTO-254`, `FR-AUTO-261`, `FR-AUTO-262`):
 * renders as a compact single-width card on its parent canvas with a `List` (`[]any`)
 * input, optional `+ Drop input` pass-through inputs (`passInputs`), and a dynamically
 * typed `Result` (`[]T`) output, expanding via Hero transition into its own full canvas
 * containing anchored `loop_start` (`Each item`), separate `map_input` blocks, pure
 * transforms (including nested `Map List` up to depth 6), and `loop_end` (`Mapped item`).
 */
export type MapListNode = FlowNodeBase & {
  kind: 'map_list'
  list: SlotValue
  itemName: string
  /** Ordered user-authored inner node IDs (excludes anchored `loop_start`, `loop_end`, and `map_input`). */
  bodyNodeIds: string[]
  /** Dynamically attached pass-through outer inputs (`FR-AUTO-262`). */
  passInputs?: MapPassInput[]
  outputType?: DslType
}

/**
 * First-class `Filter List` sub-canvas block (`FR-AUTO-273`, DR-0091):
 * renders as a compact single-width card on its parent canvas with a `List` (`[]T`)
 * input, optional `+ Drop input` pass-through inputs (`passInputs`), and a `Result` (`[]T`)
 * output preserving the input list shape, expanding via Hero transition into its own full
 * canvas containing anchored `loop_start` (`Each item`), separate `map_input` blocks, pure
 * conditions/transforms/logic gates, and anchored `loop_end` (`Keep or Discard` with
 * mutually-exclusive `keep` / `discard` bool input ports).
 */
export type FilterListNode = FlowNodeBase & {
  kind: 'filter_list'
  list: SlotValue
  itemName: string
  /** Ordered user-authored inner node IDs (excludes anchored `loop_start`, `loop_end`, and `map_input`). */
  bodyNodeIds: string[]
  /** Dynamically attached pass-through outer inputs (`FR-AUTO-262`, `FR-AUTO-273`). */
  passInputs?: MapPassInput[]
  outputType?: DslType
}

/** Shared sub-canvas list container node union (`Map List` and `Filter List`). */
export type LoopContainerNode = MapListNode | FilterListNode

/**
 * Anchored, non-deletable Trigger-like entry node (`Each item`) inside a
 * `map_list` canvas (`FR-AUTO-254`, `FR-AUTO-262`).
 */
export type LoopStartNode = FlowNodeBase & {
  kind: 'loop_start'
  parentLoopId: string
}

/**
 * Separate, non-deletable pass-through Input block inside a `map_list` canvas
 * owned 1:1 by a `MapPassInput` entry on the parent `MapListNode` (`FR-AUTO-262`).
 */
export type MapInputNode = FlowNodeBase & {
  kind: 'map_input'
  parentLoopId: string
  inputId: string
}

/**
 * Anchored, non-deletable exit node (`Mapped item`) inside a `map_list`
 * canvas (`FR-AUTO-254`, `FR-AUTO-262`).
 */
export type LoopEndNode = FlowNodeBase & {
  kind: 'loop_end'
  parentLoopId: string
  /** Optional inline fallback mapped result when `loop_end`'s `result` port is unwired. */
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
  /** Immutable plugin installation UUID (DR-0095). */
  pluginInstallationId: string
  functionName: string
  args: SlotValue[]
  as: string
  /** Raw `<expression v="1">` fallback when the call does not match a catalog entry. */
  rawXml?: string
}

/**
 * Resolves a plugin installation UUID to its live display name from `catalog`,
 * falling back to `'Missing plugin'` when uninstalled or turned off
 * (`FR-AUTO-282`, `FR-AUTO-283`, `DR-0095`).
 */
export function pluginDisplayName(
  installationId: string,
  catalog?: PluginCatalog | null,
): string {
  const id = installationId.trim()
  if (!id) return 'Missing plugin'
  return catalog?.plugins.find((p) => p.id === id)?.name ?? 'Missing plugin'
}

export type FlowNode =
  | TriggerNode
  | FormulaSourceNode
  | ValueSourceNode
  | ConditionNode
  | LogicGateNode
  | TransformNode
  | MapListNode
  | FilterListNode
  | LoopStartNode
  | MapInputNode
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
  /** Execution parallelism policy (`single` default; `FR-AUTO-274`, DR-0091). */
  concurrency?: ConcurrencyPolicy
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
  | 'value_source'
  | 'condition'
  | 'logic_gate'
  | 'filter_rows'
  | 'column_aggregate'
  | 'list_item'
  | 'object_transform'
  | 'compose'
  | 'conditional'
  | 'map_list'
  | 'filter_list'
  | 'math'
  | 'date_calc'
  | 'string_op'
  | 'plugin_query'
  | 'set'
  | 'append'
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
    pluginInstallationId?: string
    functionName?: string
    ref?: ValueRef
    writeOp?: 'set' | 'append'
  }
}

export type PortConnectionCheck =
  | { ok: true; noop?: true }
  | { ok: false; reason: string }

/**
 * Client or WASM problem enriched with `incomplete` so the canvas can keep
 * brand-new automations calm until Save is attempted (`FR-AUTO-234`, DR-0077)
 * while still surfacing real semantic errors immediately.
 */
export type FlowProblem = AutomationProblem & {
  incomplete?: boolean
  /** Optional port ID(s) on `nodeId` directly responsible for this diagnostic (`FR-AUTO-295`). */
  portId?: string
  portIds?: readonly string[]
  /** Port side (`'in'` by default) when `portId`/`portIds` is set (`FR-AUTO-295`). */
  portSide?: 'in' | 'out'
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

export function nodeNumericId(id: string): number {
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
    case 'trigger_payload':
      return `trig:${ref.nodeId}${ref.field ? `.${ref.field}` : ''}`
    case 'transform_output':
      return [
        `tx:${ref.nodeId}`,
        ref.column ? `col=${ref.column}` : '',
        ref.field ? `fld=${ref.field}` : '',
      ]
        .filter(Boolean)
        .join('|')
    case 'map_input':
      return [
        `min:${ref.mapNodeId}:${ref.inputId}`,
        ref.column ? `col=${ref.column}` : '',
        ref.field ? `fld=${ref.field}` : '',
      ]
        .filter(Boolean)
        .join('|')
  }
}

export function isLoopContainerNode(
  node: FlowNode | null | undefined,
): node is LoopContainerNode {
  return Boolean(
    node && (node.kind === 'map_list' || node.kind === 'filter_list'),
  )
}

/**
 * True when `node` is a root-canvas operation block (`transform`, `map_list`,
 * or `filter_list`) that passes explicit `When` (`gate`) → `Then` (`then`)
 * causality through (`FR-AUTO-267`, `FR-AUTO-273`, DR-0089, DR-0091).
 * Sub-canvas interiors stay pure data-flow, and unwired `Value` (`value_source`)
 * references/inlined values are exempt.
 */
export function isCausalOperationNode(
  node: FlowNode | undefined,
): node is TransformNode | LoopContainerNode {
  if (!node || node.parentLoopId) return false
  return (
    node.kind === 'transform' ||
    node.kind === 'map_list' ||
    node.kind === 'filter_list'
  )
}

/**
 * Pure structural predicate for a root-canvas page reference `ValueSourceNode`
 * that can potentially act as a write/append gate (`FR-AUTO-268`, DR-0090).
 * Use `isWritableReferenceNode(node, values)` when `ExpressionValues` are
 * available to exclude read-only views/rows/entries.
 */
export function isPageReferenceValueNode(
  node: FlowNode | undefined,
): node is ValueSourceNode {
  if (!node || node.parentLoopId || node.kind !== 'value_source') return false
  if (node.value !== undefined) return false
  if (node.ref.kind !== 'page_value') return false
  if (
    node.ref.of !== undefined ||
    (node.ref.path && node.ref.path.length > 0) ||
    node.ref.column !== undefined ||
    node.ref.field !== undefined
  ) {
    return false
  }
  return Object.keys(node.ref.attrs).length > 0 || node.writeOp === 'set'
}

/** Returns the active item variable name of a `MapListNode` or `FilterListNode`. */
export function loopContainerItemName(container: LoopContainerNode): string {
  return container.itemName.trim() || 'item'
}

/**
 * Returns the ancestor sub-canvas (`map_list` / `filter_list`) IDs enclosing
 * `nodeId`, ordered from outermost to innermost (`[]` for root-level nodes),
 * with a cycle guard (`FR-AUTO-261`, `FR-AUTO-273`).
 */
export function mapAncestorIds(
  graph: Pick<FlowGraph, 'nodes'>,
  nodeId: string,
): string[] {
  const out: string[] = []
  const seen = new Set<string>([nodeId])
  let cur = graph.nodes[nodeId]?.parentLoopId
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const parent = graph.nodes[cur]
    if (!isLoopContainerNode(parent)) break
    out.push(cur)
    cur = parent.parentLoopId
  }
  out.reverse()
  return out
}

/**
 * Returns the 1-based nesting depth of a `map_list` node (1 = top-level,
 * 2 = nested inside one `map_list`, etc.; `FR-AUTO-261`).
 */
export function mapNestingDepth(
  graph: Pick<FlowGraph, 'nodes'>,
  mapNodeId: string,
): number {
  return mapAncestorIds(graph, mapNodeId).length + 1
}

/** True when `node` belongs directly to `scopeId` (`null` = root canvas). */
export function isNodeInScope(
  node: Pick<FlowNode, 'parentLoopId'>,
  scopeId: string | null,
): boolean {
  return (node.parentLoopId ?? null) === scopeId
}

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
