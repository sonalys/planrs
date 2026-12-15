import type {
  AutomationProblem,
  ConcurrencyPolicy,
  DslType,
  PluginCatalog,
  ScheduleBlock,
  ValueType,
} from './automations'
import type { NodePosition, RuleTarget } from './rulesDraft'

export type ChangeOf = 'old' | 'added' | 'removed' | 'edited'

export type ValueParts = 'single' | 'items' | 'entries' | 'keys'

export type ValueRef =
  | {
      kind: 'page_value'

      attrs: Readonly<Record<string, string>>

      of?: ChangeOf

      path?: readonly string[]

      column?: string

      field?: string
    }
  | {
      kind: 'item_field'

      item: string

      field?: string

      column?: string

      old?: boolean

      loopId?: string
    }
  | {
      kind: 'call_result'

      alias: string

      field?: string
    }
  | {
      kind: 'transform_output'

      nodeId: string

      field?: string

      column?: string
    }
  | {
      kind: 'map_input'

      mapNodeId: string

      inputId: string

      field?: string

      column?: string
    }
  | {
      kind: 'trigger_payload'

      nodeId: string

      field?: string
    }
  | {
      kind: 'clock'
      which: 'today' | 'now'
    }

export interface MapPassInput {
  id: string

  key: string
}

export interface TemplateInput {
  id: string

  key: string
}

export type TemplateSegment =
  | { kind: 'text'; text: string }
  | { kind: 'input'; inputId: string }
  | { kind: 'ref'; ref: ValueRef }
  | { kind: 'expr'; xml: string }

export type LiteralValueType =
  | 'string'
  | 'url'
  | 'integer'
  | 'float'
  | 'boolean'
  | 'date'
  | 'user'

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

export function recordShapeOf(
  t: DslType | null | undefined,
): Extract<DslType, { type: 'record' }> | null {
  if (!t) return null
  if (t.type === 'record') return t
  if (t.type === 'coordinates') return COORDINATES_RECORD_SHAPE
  return null
}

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
  | 'task_completed'
  | 'task_due'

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

export const RECURRING_TRIGGER_EVENTS: readonly BlockTriggerEventName[] = [
  'task_completed',
  'task_due',
]

const BLOCK_TRIGGER_EVENT_SET = new Set<string>([
  ...COMMENTS_TRIGGER_EVENTS,
  ...POLL_TRIGGER_EVENTS,
  ...RECURRING_TRIGGER_EVENTS,
])

export function isBlockTriggerEvent(
  event: string,
): event is BlockTriggerEventName {
  return BLOCK_TRIGGER_EVENT_SET.has(event)
}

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

export const COMMENT_APPEND_RECORD_TYPE: Extract<DslType, { type: 'record' }> =
  {
    type: 'record',
    fields: {
      body: { type: 'string' },
      reply_to: { type: 'string' },
    },
  }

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

export const RECURRING_TASK_RECORD_TYPE: Extract<
  DslType,
  { type: 'record' }
> = {
  type: 'record',
  fields: {
    id: { type: 'string' },
    block_id: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'string' },
    assignee: { type: 'user' },
    next_assignee: { type: 'user' },
    due_at: { type: 'string' },
    completed_count: { type: 'integer' },
    last_completed_by: { type: 'user' },
    last_completed_at: { type: 'string' },
    schedule: { type: 'dict' },
    schedule_mode: { type: 'string' },
    rotation_mode: { type: 'string' },
    pool_mode: { type: 'string' },
    assignees: { type: 'list', item: { type: 'user' } },
    rotate_after: { type: 'integer' },
    history: { type: 'list', item: { type: 'dict' } },
  },
}

export const RECURRING_TASK_SCHEDULE_RECORD_TYPE: Extract<
  DslType,
  { type: 'record' }
> = {
  type: 'record',
  fields: {
    every_minutes: { type: 'integer' },
    cron: { type: 'string' },
    time_zone: { type: 'string' },
  },
}

export const RECURRING_TASK_APPEND_RECORD_TYPE: Extract<
  DslType,
  { type: 'record' }
> = {
  type: 'record',
  fields: {
    title: { type: 'string' },
    schedule: { type: 'dict' },
    schedule_mode: { type: 'string' },
    rotation_mode: { type: 'string' },
    pool_mode: { type: 'string' },
    assignees: { type: 'list', item: { type: 'user' } },
    rotate_after: { type: 'integer' },
  },
}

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
  about:
    'Final poll state and vote tallies when closed or when the deadline arrives.',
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

const RECURRING_TASK_COMPLETED_PAYLOAD_SCHEMA: BlockEventPayloadSchema = {
  about:
    'Details about a recurring task completion, including who completed it and who is assigned next.',
  payload: {
    type: 'record',
    fields: {
      kind: { type: 'string' },
      block_id: { type: 'string' },
      task_id: { type: 'string' },
      task_title: { type: 'string' },
      count: { type: 'integer' },
      completed_by: { type: 'user' },
      completed_at: { type: 'string' },
      was_assigned_to: { type: 'user' },
      assignee: { type: 'user' },
      next_assignee: { type: 'user' },
      due_at: { type: 'string' },
      status: { type: 'string' },
      history: { type: 'list', item: { type: 'dict' } },
    },
  },
  fields: {
    kind: '"task_completed"',
    block_id: 'Recurring tasks block ID',
    task_id: 'Completed task block ID',
    task_title: 'Task title',
    count: 'Completion number (1-based)',
    completed_by: 'Member who completed the task',
    completed_at: 'Completion timestamp (UTC ISO)',
    was_assigned_to: 'Member assigned when completed',
    assignee: 'Current assignee after completion',
    next_assignee: 'Assignee after the next completion',
    due_at: 'Next due timestamp (UTC ISO)',
    status: 'Task status after completion',
    history: 'Task completion history entries',
  },
}

const RECURRING_TASK_DUE_PAYLOAD_SCHEMA: BlockEventPayloadSchema = {
  about:
    'Runs on the server when a recurring task becomes due, including who it is assigned to.',
  payload: {
    type: 'record',
    fields: {
      kind: { type: 'string' },
      block_id: { type: 'string' },
      task_id: { type: 'string' },
      task_title: { type: 'string' },
      assignee: { type: 'user' },
      next_assignee: { type: 'user' },
      due_at: { type: 'string' },
      status: { type: 'string' },
      completed_count: { type: 'integer' },
      last_completed_by: { type: 'user' },
      last_completed_at: { type: 'string' },
      history: { type: 'list', item: { type: 'dict' } },
    },
  },
  fields: {
    kind: '"task_due"',
    block_id: 'Recurring tasks block ID',
    task_id: 'Due task block ID',
    task_title: 'Task title',
    assignee: 'Member the task is due to',
    next_assignee: 'Member assigned after completion',
    due_at: 'Due timestamp (UTC ISO)',
    status: 'Current task status',
    completed_count: 'Total completions so far',
    last_completed_by: 'Member who last completed it',
    last_completed_at: 'Last completion timestamp (UTC ISO)',
    history: 'Task completion history entries',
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
    case 'task_completed':
      return RECURRING_TASK_COMPLETED_PAYLOAD_SCHEMA
    case 'task_due':
      return RECURRING_TASK_DUE_PAYLOAD_SCHEMA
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

function isRecurringTaskRecordType(t: DslType | null | undefined): boolean {
  if (t?.type !== 'record') return false
  return (
    t.fields.title?.type === 'string' &&
    t.fields.completed_count?.type === 'integer' &&
    t.fields.assignee?.type === 'user' &&
    t.fields.schedule_mode?.type === 'string' &&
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
  enum: 'enum',
}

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

export function compactTypeLabel(t: DslType): string {
  if (isChecklistEntryType(t)) return 'entry'
  if (isCommentEntryType(t)) return 'comment'
  if (isPollRecordType(t)) return 'poll'
  if (isRecurringTaskRecordType(t)) return 'task'
  if (isCoordinatesRecordShape(t)) return 'place'
  if (t.type === 'record') return 'object'
  if (t.type === 'list') {
    if (isChecklistEntryType(t.item)) return 'checklist'
    if (isCommentEntryType(t.item)) return 'comments'
    if (isRecurringTaskRecordType(t.item)) return 'recurring'
    return `[]${t.item ? compactTypeLabel(t.item) : 'any'}`
  }
  return flowTypeLabel(t)
}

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

      inputs?: TemplateInput[]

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

export type TriggerEvent =
  | {
      kind: 'value_change'
      attrs: Readonly<Record<string, string>>
      event: ValueTriggerEventName

      field?: string

      column?: string

      keys?: string[]
    }
  | {
      kind: 'schedule'
      schedule: ScheduleBlock
    }
  | {
      kind: 'plugin_trigger'

      pluginInstallationId: string
      triggerName: string

      args?: SlotValue[]
    }
  | {
      kind: 'expr'
      xml: string
    }

export function isServerSideTriggerEvent(event: TriggerEvent): boolean {
  return (
    event.kind === 'schedule' ||
    event.kind === 'plugin_trigger' ||
    (event.kind === 'value_change' &&
      (event.event === 'deadline' || event.event === 'task_due'))
  )
}

export function isDeviceSideTriggerEvent(event: TriggerEvent): boolean {
  return (
    event.kind === 'value_change' &&
    event.event !== 'deadline' &&
    event.event !== 'task_due'
  )
}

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

  symbol: string

  takesRight: boolean

  rightKind?: 'same' | 'item' | 'text'
}

export type ConditionRow =
  | {
      kind: 'compare'
      id: string
      left: SlotValue
      operator: ConditionOperator
      right: SlotValue

      itemPredicate?: ConditionGroup

      itemName?: string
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

export type LogicGateOp = 'and' | 'or' | 'not'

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

export type StringOp = 'trim' | 'lower' | 'upper' | 'length'

export interface StringOpSpec {
  id: StringOp
  label: string
  about: string
  resultType: DslType
}

export interface ObjectTransformField {
  id: string

  key: string

  keyColumn?: string

  fromField?: string

  fromColumn?: string

  value: SlotValue
}

export type TransformConfig =
  | {
      kind: 'filter_rows'
      source: ValueRef | null
      itemName: string
      predicate: ConditionGroup

      negated?: boolean
    }
  | {
      kind: 'column_aggregate'
      source: ValueRef | null

      column?: string

      field?: string
      op: AggregateOp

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

      sourceIsList?: boolean
    }
  | {
      kind: 'math'
      op: MathOp
      left: SlotValue
      right?: SlotValue

      min?: SlotValue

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

      pluginInstallationId: string
      functionName: string
      args: SlotValue[]

      field?: string
    }
  | {
      kind: 'conditional'

      condition?: ConditionGroup
      whenTrue: SlotValue
      whenFalse: SlotValue
    }
  | {
      kind: 'expr'
      xml: string
    }

type PortSide = 'in' | 'out'
export type PortKind = 'bool' | 'data'

export interface NodePort {
  id: string
  side: PortSide
  kind: PortKind
  label: string
  valueType?: DslType | null

  offsetY: number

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
  id: string
  category: FlowNodeCategory

  pos: NodePosition

  parentLoopId?: string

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

export type ValueSourceNode = FlowNodeBase & {
  kind: 'value_source'
  ref: ValueRef

  value?: SlotValue

  recordType?: DslType

  writeOp?: 'set' | 'append'

  writeValue?: SlotValue
}

export type ConditionNode = FlowNodeBase & {
  kind: 'condition'
  row: ConditionRow
}

export type LogicGateNode = FlowNodeBase & {
  kind: 'logic_gate'
  op: LogicGateOp

  inputCount: number
}

export type TransformNode = FlowNodeBase & {
  kind: 'transform'
  config: TransformConfig
  outputType?: DslType
}

export const MAX_FLOW_NESTING_DEPTH = 6

export type MapListNode = FlowNodeBase & {
  kind: 'map_list'
  list: SlotValue
  itemName: string

  bodyNodeIds: string[]

  passInputs?: MapPassInput[]
  outputType?: DslType
}

export type FilterListNode = FlowNodeBase & {
  kind: 'filter_list'
  list: SlotValue
  itemName: string

  bodyNodeIds: string[]

  passInputs?: MapPassInput[]
  outputType?: DslType
}

export type LoopContainerNode = MapListNode | FilterListNode

export type LoopStartNode = FlowNodeBase & {
  kind: 'loop_start'
  parentLoopId: string
}

export type MapInputNode = FlowNodeBase & {
  kind: 'map_input'
  parentLoopId: string
  inputId: string
}

export type LoopEndNode = FlowNodeBase & {
  kind: 'loop_end'
  parentLoopId: string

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

  pluginInstallationId: string
  functionName: string
  args: SlotValue[]
  as: string

  rawXml?: string
}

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

export interface FlowEdge {
  id: string
  kind: 'bool' | 'data'
  fromNodeId: string
  fromPortId: string
  toNodeId: string
  toPortId: string
}

export interface FlowGraph {
  id: string
  name: string
  enabled: boolean

  concurrency?: ConcurrencyPolicy
  mode: 'rules' | 'formula'

  nextId: number
  nodes: Record<string, FlowNode>
  edges: FlowEdge[]
}

export interface TriggerScope {
  triggerNodeId: string
  attrs: Readonly<Record<string, string>>
  label: string
  parts: ValueParts
  type: DslType
}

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

export type FlowProblem = AutomationProblem & {
  incomplete?: boolean

  portId?: string
  portIds?: readonly string[]

  portSide?: 'in' | 'out'
}

export interface CompiledWriteSite {
  nodeId: string
  actionIndex: number

  originFn?: string
}

export interface CompiledCallSite {
  nodeId: string
  actionIndex: number
}

export interface CompiledFunctionNodeMap {
  name: string
  entryNodeId: string
  actionIds: string[]
  extraActiveIds: string[]
  writeSites: CompiledWriteSite[]
  callSites: CompiledCallSite[]
}

export interface CompiledRuleNodeMap {
  triggerIds: string[]
  conditionIds: string[]
  actionIds: string[]

  extraActiveIds?: string[]

  writeSites?: CompiledWriteSite[]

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

export function loopContainerItemName(container: LoopContainerNode): string {
  return container.itemName.trim() || 'item'
}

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

export function mapNestingDepth(
  graph: Pick<FlowGraph, 'nodes'>,
  mapNodeId: string,
): number {
  return mapAncestorIds(graph, mapNodeId).length + 1
}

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
