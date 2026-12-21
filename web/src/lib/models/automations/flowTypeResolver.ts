import {
  type AutomationHandle,
  type DslType,
  handleType,
  type PageVariable,
  type PluginCatalog,
  type PluginTrigger,
} from './automations'
import type { ExpressionValue, ExpressionValues } from './expressionValues'
import { EMPTY_FLOW_EDGES, getFlowEdgeIndex } from './flowEdgeIndex'
import {
  aggregateOpSpec,
  dateOpSpec,
  mathOpSpec,
  operatorSpec,
  stringOpSpec,
} from './flowOperators'
import {
  defaultDslEventForBlockType,
  isServerOnlyBlockDslEvent,
  isTriggerCapableBlockType,
} from './triggerCatalog'
import {
  type AppendNode,
  type BlockEventPayloadSchema,
  blockEventPayloadSchema,
  type BlockTriggerEventName,
  type CallNode,
  CHECKLIST_ENTRY_TYPE,
  type ChangeOf,
  COMMENT_APPEND_RECORD_TYPE,
  COMMENT_ENTRY_TYPE,
  compareNodeIds,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  isBlockTriggerEvent,
  isCausalOperationNode,
  isLoopContainerNode,
  isPageReferenceValueNode,
  type LoopContainerNode,
  type LoopEndNode,
  type LoopStartNode,
  loopContainerItemName,
  type MapInputNode,
  pluginDisplayName,
  POLL_RECORD_TYPE,
  RECURRING_TASK_APPEND_RECORD_TYPE,
  RECURRING_TASK_RECORD_TYPE,
  RECURRING_TASK_SCHEDULE_RECORD_TYPE,
  recordShapeOf,
  type SetNode,
  type SlotValue,
  type TransformConfig,
  type TransformNode,
  type TriggerNode,
  type TriggerScope,
  type ValueParts,
  type ValueRef,
  type ValueSourceNode,
  type ValueTriggerEventName,
} from './flowTypes'
import type { RuleTarget } from './rulesDraft'

export function valuePartsOf(type: DslType): ValueParts {
  if (type.type === 'list') {
    return type.item?.type === 'record' ? 'entries' : 'items'
  }
  if (type.type === 'dict') return 'keys'
  if (type.type === 'any') return 'entries'
  return 'single'
}

export function triggerEventsForParts(
  parts: ValueParts,
): ReadonlyArray<'changed' | 'added' | 'removed'> {
  return parts === 'single' ? ['changed'] : ['changed', 'added', 'removed']
}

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

export function isTriggerSpecificRef(ref: ValueRef): boolean {
  if (ref.kind === 'page_value') return ref.of !== undefined
  if (ref.kind === 'item_field') return ref.old === true
  return false
}

function isCommentAppendRecordType(t: DslType | null | undefined): boolean {
  if (t?.type !== 'record') return false
  const keys = Object.keys(t.fields)
  return (
    keys.length === 2 &&
    t.fields.body?.type === 'string' &&
    t.fields.reply_to?.type === 'string'
  )
}

function isRecurringTaskScheduleRecordType(
  t: DslType | null | undefined,
): boolean {
  if (t?.type !== 'record') return false
  const keys = Object.keys(t.fields)
  return (
    keys.length === 3 &&
    t.fields.every_minutes?.type === 'integer' &&
    t.fields.cron?.type === 'string' &&
    t.fields.time_zone?.type === 'string'
  )
}

function isRecurringTaskAppendRecordType(
  t: DslType | null | undefined,
): boolean {
  if (t?.type !== 'record') return false
  const keys = Object.keys(t.fields)
  return (
    keys.length === 7 &&
    t.fields.title?.type === 'string' &&
    t.fields.schedule?.type === 'dict' &&
    t.fields.schedule_mode?.type === 'string' &&
    t.fields.rotation_mode?.type === 'string' &&
    t.fields.pool_mode?.type === 'string' &&
    t.fields.assignees?.type === 'list' &&
    t.fields.rotate_after?.type === 'integer'
  )
}

export function isTypeCompatible(
  source: DslType,
  expected: DslType | null,
): boolean {
  if (!expected || expected.type === 'any' || source.type === 'any') return true
  if (expected.type === 'record' && isCommentAppendRecordType(expected)) {
    if (source.type === 'string' || source.type === 'dict') {
      return true
    }
    if (source.type === 'record') {
      const srcKeys = Object.keys(source.fields)
      if (srcKeys.length === 0) return true
      if (!('body' in source.fields)) return false
      return srcKeys.every(
        (k) =>
          k in expected.fields &&
          isTypeCompatible(source.fields[k], expected.fields[k]),
      )
    }
    return false
  }
  if (
    expected.type === 'record' &&
    isRecurringTaskScheduleRecordType(expected)
  ) {
    if (source.type === 'string' || source.type === 'dict') {
      return true
    }
    if (source.type === 'record') {
      const srcKeys = Object.keys(source.fields)
      if (srcKeys.length === 0) return true
      return srcKeys.every(
        (k) =>
          k in expected.fields &&
          isTypeCompatible(source.fields[k], expected.fields[k]),
      )
    }
    return false
  }
  if (expected.type === 'record' && isRecurringTaskAppendRecordType(expected)) {
    if (source.type === 'string' || source.type === 'dict') {
      return true
    }
    if (source.type === 'record') {
      const srcKeys = Object.keys(source.fields)
      if (srcKeys.length === 0) return true
      if (!('title' in source.fields)) return false
      return srcKeys.every((k) => {
        if (!(k in expected.fields)) return false
        if (k === 'schedule') {
          return isTypeCompatible(
            source.fields[k],
            RECURRING_TASK_SCHEDULE_RECORD_TYPE,
          )
        }
        return isTypeCompatible(source.fields[k], expected.fields[k])
      })
    }
    return false
  }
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
  if (source.type === 'integer' && expected.type === 'float') return true
  if (source.type === 'record' && expected.type === 'dict') return true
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
  if (
    expected.type === 'list' &&
    source.type !== 'list' &&
    expected.item &&
    expected.item.type !== 'any' &&
    isTypeCompatible(source, expected.item)
  ) {
    return true
  }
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
      return { type: 'list', item: { type: 'record', fields: {} }, unordered: true }
    case 'checklist':
      return { type: 'list', item: CHECKLIST_ENTRY_TYPE }
    case 'comments':
      return { type: 'list', item: COMMENT_ENTRY_TYPE }
    case 'poll':
      return POLL_RECORD_TYPE
    case 'recurring':
      return { type: 'list', item: RECURRING_TASK_RECORD_TYPE }
    case 'recurring_task':
      return RECURRING_TASK_RECORD_TYPE
    case 'row':
      return { type: 'record', fields: {} }
    case 'entry':
      return CHECKLIST_ENTRY_TYPE
    default:
      return { type: 'any' }
  }
}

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
  if (
    field === 'checked' ||
    field === 'resolved' ||
    field === 'closed' ||
    field === 'multiple'
  ) {
    return { type: 'boolean' }
  }
  if (
    field === 'label' ||
    field === 'body' ||
    field === 'question' ||
    field === 'deadline'
  ) {
    return { type: 'string' }
  }
  return { type: 'any' }
}

export function isItemTarget(
  target: RuleTarget,
): target is { item: { field: string } } | { item: { column: string } } {
  return (
    'item' in target && typeof target.item === 'object' && target.item !== null
  )
}

function isCommentsHandle(
  handle: AutomationHandle | undefined,
): boolean {
  return (
    handle?.kind === 'list' &&
    Boolean(handle.in_page) &&
    handle.source?.kind === 'comments'
  )
}

function isPollHandle(handle: AutomationHandle | undefined): boolean {
  return handle?.kind === 'object' && handle.source?.kind === 'poll'
}

function isRecurringListHandle(
  handle: AutomationHandle | undefined,
): boolean {
  return (
    handle?.kind === 'list' &&
    Boolean(handle.in_page) &&
    handle.source?.kind === 'recurring'
  )
}

function isRecurringTaskHandle(
  handle: AutomationHandle | undefined,
): boolean {
  return handle?.kind === 'object' && handle.source?.kind === 'recurring_task'
}

function isRecurringTaskFieldHandle(
  handle: AutomationHandle | undefined,
): boolean {
  return (
    handle?.kind === 'property' &&
    handle.source?.kind === 'recurring_task_field'
  )
}

const WRITABLE_RECURRING_TASK_FIELDS = new Set([
  'title',
  'schedule',
  'schedule_mode',
  'rotation_mode',
  'pool_mode',
  'assignees',
  'rotate_after',
])

function isWritableRecurringTaskFieldHandle(
  handle: AutomationHandle | undefined,
): boolean {
  return (
    handle?.kind === 'property' &&
    handle.source?.kind === 'recurring_task_field' &&
    WRITABLE_RECURRING_TASK_FIELDS.has(handle.name)
  )
}

function isPollFieldHandle(handle: AutomationHandle | undefined): boolean {
  return handle?.kind === 'property' && handle.source?.kind === 'poll_field'
}

function isPollClosedFieldHandle(
  handle: AutomationHandle | undefined,
): boolean {
  return (
    handle?.kind === 'property' &&
    handle.source?.kind === 'poll_field' &&
    handle.name === 'closed'
  )
}

const READ_ONLY_ITEM_FIELDS = new Set([
  'id',
  '_comment_id',
  '_task_id',
  '_recurring_block_id',
  'block_id',
  'author',
  'body',
  'created_at',
  'edited_at',
  'reply_to',
  'likes',
  'dislikes',
  'like_count',
  'dislike_count',
  'reactions',
  'reaction_count',
  'status',
  'assignee',
  'next_assignee',
  'due_at',
  'completed_count',
  'last_completed_by',
  'last_completed_at',
  'history',
])

export function triggerBlockTypeOf(
  handle?: AutomationHandle,
  exprValueType?: string | null,
): string | null {
  const sourceKind = handle?.source?.kind
  if (sourceKind && isTriggerCapableBlockType(sourceKind)) {
    return sourceKind
  }
  if (exprValueType && isTriggerCapableBlockType(exprValueType)) {
    return exprValueType
  }
  if (isCommentsHandle(handle)) return 'comments'
  if (isPollHandle(handle)) return 'poll'
  if (isRecurringTaskHandle(handle)) return 'recurring_task'
  if (isRecurringListHandle(handle)) return 'recurring'
  return null
}

export function defaultTriggerEventForAttrs(
  attrs: Readonly<Record<string, string>>,
  values?: ExpressionValues,
): ValueTriggerEventName {
  const hit = values ? findVariableByAttrs(attrs, values) : null
  const blockType = triggerBlockTypeOf(hit?.variable?.handle, hit?.exprValue.type)
  return defaultDslEventForBlockType(blockType) ?? 'changed'
}

function isChecklistHandle(handle: AutomationHandle | undefined): boolean {
  if (handle?.kind !== 'list' || !handle.in_page) return false
  if (handle.source?.kind === 'checklist') return true
  if (
    handle.source?.kind === 'table' ||
    handle.source?.kind === 'comments' ||
    handle.source?.kind === 'recurring'
  ) {
    return false
  }
  const keys = Object.keys(handle.fields)
  return keys.includes('label') && keys.includes('checked')
}

function isTableHandle(handle: AutomationHandle | undefined): boolean {
  if (handle?.kind !== 'list' || !handle.in_page) return false
  if (
    isChecklistHandle(handle) ||
    isCommentsHandle(handle) ||
    isRecurringListHandle(handle)
  ) {
    return false
  }
  return (
    handle.source?.kind === 'table' ||
    Object.values(handle.fields).some((slot) => slot.typed)
  )
}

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
      if (kind === 'append') {
        return ref.field === 'assignees' ? { item: { field: ref.field } } : null
      }
      if (READ_ONLY_ITEM_FIELDS.has(ref.field)) return null
      return { item: { field: ref.field } }
    }
    return null
  }
  if (ref.kind === 'page_value') {
    if (ref.of !== undefined || ref.path?.length || ref.column || ref.field) {
      return null
    }
    if (Object.keys(ref.attrs).length === 0) return null
    if (!values) return { ...ref.attrs }
    const hit = findVariableByAttrs(ref.attrs, values)
    if (!hit) {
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
        if (isPollFieldHandle(handle)) {
          return isPollClosedFieldHandle(handle) ? { ...ref.attrs } : null
        }
        if (isRecurringTaskFieldHandle(handle)) {
          return isWritableRecurringTaskFieldHandle(handle)
            ? { ...ref.attrs }
            : null
        }
        if (
          isPollHandle(handle) ||
          isCommentsHandle(handle) ||
          isRecurringListHandle(handle) ||
          isRecurringTaskHandle(handle)
        ) {
          return null
        }
        if (
          handle.kind === 'property' ||
          isChecklistHandle(handle) ||
          isTableHandle(handle)
        ) {
          return { ...ref.attrs }
        }
        return null
      }
      if (
        hit.exprValue.type === 'row' ||
        hit.exprValue.type === 'entry' ||
        hit.exprValue.type === 'comments' ||
        hit.exprValue.type === 'poll' ||
        hit.exprValue.type === 'recurring' ||
        hit.exprValue.type === 'recurring_task'
      ) {
        return null
      }
      return { ...ref.attrs }
    }
    if (handle) {
      if (isRecurringTaskFieldHandle(handle)) {
        return handle.kind === 'property' && handle.name === 'assignees'
          ? { ...ref.attrs }
          : null
      }
      if (handle.kind === 'property' && handle.type === 'list') {
        return { ...ref.attrs }
      }
      if (
        isChecklistHandle(handle) ||
        isCommentsHandle(handle) ||
        isRecurringListHandle(handle)
      ) {
        return { ...ref.attrs }
      }
      return null
    }
    if (
      hit.exprValue.type === 'list' ||
      hit.exprValue.type === 'checklist' ||
      hit.exprValue.type === 'comments' ||
      hit.exprValue.type === 'recurring'
    ) {
      return { ...ref.attrs }
    }
    return null
  }
  return null
}

export function isSettableReferenceNode(
  node: FlowNode | undefined,
  values?: ExpressionValues,
): node is ValueSourceNode {
  if (!isPageReferenceValueNode(node)) return false
  if (valueRefToRuleTarget(node.ref, 'set', values) !== null) return true
  return (
    node.writeOp === 'set' &&
    node.ref.kind === 'page_value' &&
    Object.keys(node.ref.attrs).length === 0
  )
}

export function isAppendableReferenceNode(
  node: FlowNode | undefined,
  mode: FlowGraph['mode'],
  values?: ExpressionValues,
  graph?: FlowGraph,
): node is ValueSourceNode {
  if (mode !== 'rules' || !isPageReferenceValueNode(node)) return false
  if (values) {
    return valueRefToRuleTarget(node.ref, 'append', values) !== null
  }
  return (
    node.writeOp === 'append' ||
    Boolean(graph && incomingDataEdge(graph, node.id, 'append'))
  )
}

export function isWritableReferenceNode(
  node: FlowNode | undefined,
  values?: ExpressionValues,
  mode: FlowGraph['mode'] = 'rules',
): node is ValueSourceNode {
  return (
    isSettableReferenceNode(node, values) ||
    isAppendableReferenceNode(node, mode, values)
  )
}

export function referenceWriteActionKind(
  graph: FlowGraph,
  node: FlowNode | undefined,
): 'set' | 'append' | null {
  if (node?.kind !== 'value_source' || node.parentLoopId) return null
  if (incomingDataEdge(graph, node.id, 'append')) return 'append'
  if (incomingDataEdge(graph, node.id, 'set')) return 'set'
  if (node.writeValue && node.writeValue.kind !== 'empty') {
    return node.writeOp ?? 'set'
  }
  return null
}

export function effectiveReferenceWriteSlot(
  graph: FlowGraph,
  node: ValueSourceNode,
): SlotValue {
  const kind = referenceWriteActionKind(graph, node)
  if (kind === 'append') {
    return effectivePortSlot(
      graph,
      node.id,
      'append',
      node.writeValue ?? { kind: 'empty' },
    )
  }
  if (kind === 'set') {
    return effectivePortSlot(
      graph,
      node.id,
      'set',
      node.writeValue ?? { kind: 'empty' },
    )
  }
  return { kind: 'empty' }
}

export function isUnwiredReadValueTriggerSource(
  graph: FlowGraph,
  node: FlowNode | undefined,
  values?: ExpressionValues,
): node is ValueSourceNode & {
  ref: Extract<ValueRef, { kind: 'page_value' }>
} {
  if (graph.mode !== 'rules') return false
  if (!isWritableReferenceNode(node, values)) return false
  if (node.ref.kind !== 'page_value' || node.ref.of !== undefined) return false
  if (Object.keys(node.ref.attrs).length === 0) return false
  if (referenceWriteActionKind(graph, node) !== null) return false
  const idx = getFlowEdgeIndex(graph.edges)
  const incoming = idx.inBoolByNode.get(node.id)
  if (!incoming) return true
  return !incoming.some(
    (e) => isControlFlowEdge(graph, e) && e.toPortId === 'gate',
  )
}

export function isReferenceWriteGate(
  graph: FlowGraph,
  node: FlowNode | undefined,
  values?: ExpressionValues,
): boolean {
  if (!isWritableReferenceNode(node, values, graph.mode)) return false
  if (referenceWriteActionKind(graph, node) !== null) return true
  const idx = getFlowEdgeIndex(graph.edges)
  const inc = idx.inBoolByNode.get(node.id)
  if (inc?.some((e) => isControlFlowEdge(graph, e))) return true
  const out = idx.outBoolByNode.get(node.id)
  if (out?.some((e) => isControlFlowEdge(graph, e))) return true
  return false
}

export function hasWhenGatePort(
  node: FlowNode | undefined,
  mode: FlowGraph['mode'],
  values?: ExpressionValues,
): boolean {
  if (!node || node.parentLoopId) return false
  if (
    node.kind === 'set' ||
    node.kind === 'append' ||
    node.kind === 'call' ||
    node.kind === 'notify'
  ) {
    return true
  }
  if (node.kind === 'condition') return mode !== 'formula'
  if (isCausalOperationNode(node)) return true
  return isWritableReferenceNode(node, values, mode)
}

export function hasThenPort(
  node: FlowNode | undefined,
  values?: ExpressionValues,
  mode: FlowGraph['mode'] = 'rules',
): boolean {
  if (!node || node.parentLoopId) return false
  if (
    node.kind === 'set' ||
    node.kind === 'append' ||
    node.kind === 'call' ||
    node.kind === 'notify' ||
    isCausalOperationNode(node)
  ) {
    return true
  }
  return isWritableReferenceNode(node, values, mode)
}

export function hasActiveCausalityOut(
  graph: FlowGraph,
  node: FlowNode | undefined,
  values?: ExpressionValues,
): boolean {
  if (!node || node.parentLoopId) return false
  if (
    node.kind === 'set' ||
    node.kind === 'append' ||
    node.kind === 'call' ||
    node.kind === 'notify' ||
    isCausalOperationNode(node)
  ) {
    return true
  }
  return isReferenceWriteGate(graph, node, values)
}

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
    } else if (
      itemTarget.field === 'checked' ||
      itemTarget.field === 'resolved'
    ) {
      base = { type: 'boolean' }
    } else if (
      itemTarget.field === 'label' ||
      itemTarget.field === 'title' ||
      itemTarget.field === 'schedule_mode' ||
      itemTarget.field === 'rotation_mode' ||
      itemTarget.field === 'pool_mode'
    ) {
      base = { type: 'string' }
    } else if (itemTarget.field === 'rotate_after') {
      base = { type: 'integer' }
    } else if (itemTarget.field === 'assignees') {
      base = { type: 'list', item: { type: 'user' } }
    } else if (itemTarget.field === 'schedule') {
      return RECURRING_TASK_SCHEDULE_RECORD_TYPE
    }
  } else {
    const hit = findVariableByAttrs(target, values)
    if (
      kind === 'append' &&
      (isCommentsHandle(hit?.variable?.handle) ||
        hit?.exprValue.type === 'comments')
    ) {
      return COMMENT_APPEND_RECORD_TYPE
    }
    if (
      kind === 'append' &&
      (isRecurringListHandle(hit?.variable?.handle) ||
        hit?.exprValue.type === 'recurring')
    ) {
      return RECURRING_TASK_APPEND_RECORD_TYPE
    }
    if (
      kind === 'set' &&
      hit?.variable?.handle.kind === 'property' &&
      hit.variable.handle.source?.kind === 'recurring_task_field' &&
      hit.variable.handle.name === 'schedule'
    ) {
      return RECURRING_TASK_SCHEDULE_RECORD_TYPE
    }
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

export function incomingDataEdge(
  graph: FlowGraph,
  nodeId: string,
  portId: string,
): FlowEdge | undefined {
  return getFlowEdgeIndex(graph.edges)
    .inDataByNodePort.get(nodeId)
    ?.get(portId)?.[0]
}

export function incomingDataEdges(
  graph: FlowGraph,
  nodeId: string,
  portId: string,
): FlowEdge[] {
  const list = getFlowEdgeIndex(graph.edges)
    .inDataByNodePort.get(nodeId)
    ?.get(portId)
  return list ? list.slice() : []
}

export function isMultiArityListPort(
  node: FlowNode | undefined,
  portId: string,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): boolean {
  if (!node) return false
  if (
    (node.kind === 'transform' &&
      (node.config.kind === 'filter_rows' ||
        node.config.kind === 'column_aggregate' ||
        node.config.kind === 'list_item') &&
      portId === 'source') ||
    (isLoopContainerNode(node) && portId === 'list') ||
    ((node.kind === 'set' || node.kind === 'append') && portId === 'target')
  ) {
    return false
  }
  const expected = resolvePortExpectedType(node, portId, graph, values, catalog)
  return Boolean(
    expected &&
      expected.type === 'list' &&
      expected.item &&
      expected.item.type !== 'any',
  )
}

export function incomingBoolEdges(
  graph: FlowGraph,
  nodeId: string,
): FlowEdge[] {
  const list = getFlowEdgeIndex(graph.edges).inBoolByNode.get(nodeId)
  return list ? list.slice() : []
}

export interface GuardInputRef {
  nodeId: string
  negated: boolean
}

export function logicGateInputEntries(
  graph: FlowGraph,
  gateId: string,
): GuardInputRef[] {
  const entries: Array<{ idx: number; nodeId: string; negated: boolean }> = []
  const incoming =
    getFlowEdgeIndex(graph.edges).inBoolByNode.get(gateId) ?? EMPTY_FLOW_EDGES
  for (const edge of incoming) {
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

export function logicGateInputIds(graph: FlowGraph, gateId: string): string[] {
  return logicGateInputEntries(graph, gateId).map((e) => e.nodeId)
}

export function isControlFlowEdge(
  graph: Pick<FlowGraph, 'nodes'>,
  edge: Pick<FlowEdge, 'kind' | 'toNodeId' | 'toPortId'>,
): boolean {
  if (edge.kind !== 'bool') return false
  const toNode = graph.nodes[edge.toNodeId]
  if (
    toNode?.kind === 'transform' &&
    toNode.config.kind === 'conditional' &&
    edge.toPortId === 'when'
  ) {
    return false
  }
  if (
    toNode?.kind === 'loop_end' &&
    (edge.toPortId === 'keep' || edge.toPortId === 'discard')
  ) {
    return false
  }
  return true
}

export function isConditionBearingBoolNode(
  graph: Pick<FlowGraph, 'nodes' | 'edges'>,
  nodeId: string,
  visited: Set<string> = new Set(),
): boolean {
  if (visited.has(nodeId)) return false
  const node = graph.nodes[nodeId]
  if (!node) return false
  if (node.kind === 'condition') return true
  if (node.kind !== 'logic_gate') return false
  visited.add(nodeId)
  const incoming =
    getFlowEdgeIndex(graph.edges).inBoolByNode.get(nodeId) ?? EMPTY_FLOW_EDGES
  for (const e of incoming) {
    if (!/^in:\d+$/.test(e.toPortId)) continue
    if (isConditionBearingBoolNode(graph, e.fromNodeId, visited)) return true
  }
  return false
}

export function canReachControlFlow(
  graph: Pick<FlowGraph, 'nodes' | 'edges'>,
  fromNodeId: string,
  toNodeId: string,
): boolean {
  if (fromNodeId === toNodeId) return true
  const idx = getFlowEdgeIndex(graph.edges)
  const visited = new Set<string>([fromNodeId])
  const queue = [fromNodeId]
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]
    const outgoing = idx.outBoolByNode.get(cur)
    if (!outgoing) continue
    for (const edge of outgoing) {
      if (!isControlFlowEdge(graph, edge)) continue
      if (edge.toNodeId === toNodeId) return true
      if (!visited.has(edge.toNodeId)) {
        visited.add(edge.toNodeId)
        queue.push(edge.toNodeId)
      }
    }
  }
  return false
}

export function nodeHasUpstreamFlowRoot(
  graph: FlowGraph,
  nodeId: string,
): boolean {
  const start = graph.nodes[nodeId]
  if (!start) return false
  const targetKind = graph.mode === 'formula' ? 'formula_source' : 'trigger'
  const rootId = start.parentLoopId ?? start.id
  const idx = getFlowEdgeIndex(graph.edges)
  const visited = new Set<string>([rootId])
  const queue = [rootId]
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]
    const cn = graph.nodes[cur]
    if (cn?.kind === targetKind) return true
    const incoming = idx.inBoolByNode.get(cur)
    if (!incoming) continue
    for (const edge of incoming) {
      if (!isControlFlowEdge(graph, edge)) continue
      if (!visited.has(edge.fromNodeId)) {
        visited.add(edge.fromNodeId)
        queue.push(edge.fromNodeId)
      }
    }
  }
  return false
}

export function nodeHasUpstreamTrigger(
  graph: FlowGraph,
  nodeId: string,
): boolean {
  if (graph.mode === 'formula') return false
  return nodeHasUpstreamFlowRoot(graph, nodeId)
}

function directGateEntries(
  graph: FlowGraph,
  actionNodeId: string,
): GuardInputRef[] {
  const seen = new Set<string>()
  const out: GuardInputRef[] = []
  const incoming =
    getFlowEdgeIndex(graph.edges).inBoolByNode.get(actionNodeId) ??
    EMPTY_FLOW_EDGES
  for (const edge of incoming) {
    if (edge.toPortId !== 'gate') {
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

export function directPureGuardEntries(
  graph: FlowGraph,
  nodeId: string,
): GuardInputRef[] {
  return directGateEntries(graph, nodeId).filter(
    (entry) => !nodeHasUpstreamTrigger(graph, entry.nodeId),
  )
}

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
  const incomingData =
    getFlowEdgeIndex(graph.edges).inDataByNode.get(node.id) ?? EMPTY_FLOW_EDGES
  for (const edge of incomingData) {
    if (edge.toPortId.startsWith('field:')) {
      pushKey(edge.toPortId.slice('field:'.length))
    }
  }
  return keys
}

export function effectiveValueSourceSlot(
  graph: FlowGraph,
  node: ValueSourceNode,
  visited: Set<string> = new Set(),
): SlotValue {
  if (!node.value) return { kind: 'ref', ref: node.ref }
  if (node.value.kind === 'template') {
    if (visited.has(node.id)) return node.value
    const inputs = node.value.inputs ?? []
    if (inputs.length === 0) return node.value
    const nextVisited = new Set(visited)
    nextVisited.add(node.id)
    const resolvedInputs: Record<string, SlotValue> = {}
    for (const inp of inputs) {
      const edge = incomingDataEdge(graph, node.id, `input:${inp.id}`)
      if (edge) {
        const srcSlot = edgeSourceSlot(graph, edge, nextVisited)
        if (srcSlot) resolvedInputs[inp.id] = srcSlot
      }
    }
    return {
      kind: 'template',
      segments: node.value.segments,
      inputs,
      resolvedInputs,
    }
  }
  if (node.value.kind !== 'record') return node.value
  if (visited.has(node.id)) return node.value
  const nextVisited = new Set(visited)
  nextVisited.add(node.id)
  const fields: Record<string, SlotValue> = {}
  for (const key of valueSourceFieldKeys(graph, node)) {
    const edges = incomingDataEdges(graph, node.id, `field:${key}`)
    const fallback = node.value.fields[key]
    if (edges.length === 1) {
      const srcSlot = edgeSourceSlot(graph, edges[0], nextVisited)
      if (srcSlot) {
        fields[key] = srcSlot
        continue
      }
    } else if (edges.length > 1) {
      const items: SlotValue[] = []
      for (const edge of edges) {
        const srcSlot = edgeSourceSlot(graph, edge, nextVisited)
        if (srcSlot) items.push(srcSlot)
      }
      if (items.length === 1) {
        fields[key] = items[0]
        continue
      }
      if (items.length > 1) {
        fields[key] = { kind: 'list', items, syntheticMerge: true }
        continue
      }
    }
    if (fallback !== undefined) {
      fields[key] = fallback
    }
  }
  return { kind: 'record', fields }
}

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

export function findMapInputNodes(
  graph: Pick<FlowGraph, 'nodes'>,
  mapId: string,
): MapInputNode[] {
  const mapNode = graph.nodes[mapId]
  const order = new Map<string, number>()
  if (isLoopContainerNode(mapNode)) {
    for (const [idx, inp] of (mapNode.passInputs ?? []).entries()) {
      order.set(inp.id, idx)
    }
  }
  return Object.values(graph.nodes)
    .filter(
      (n): n is MapInputNode =>
        n.kind === 'map_input' && n.parentLoopId === mapId,
    )
    .sort(
      (a, b) =>
        (order.get(a.inputId) ?? Number.POSITIVE_INFINITY) -
          (order.get(b.inputId) ?? Number.POSITIVE_INFINITY) ||
        compareNodeIds(a.id, b.id),
    )
}

export function findMapInputNode(
  graph: Pick<FlowGraph, 'nodes'>,
  mapId: string,
  inputId: string,
): MapInputNode | undefined {
  for (const node of Object.values(graph.nodes)) {
    if (
      node.kind === 'map_input' &&
      node.parentLoopId === mapId &&
      node.inputId === inputId
    ) {
      return node
    }
  }
  return undefined
}

export function resolveMapInputType(
  mapNodeId: string,
  inputId: string,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: Set<string> = new Set(),
): DslType {
  const visitKey = `map_in:${mapNodeId}:${inputId}`
  if (visited.has(visitKey)) return { type: 'any' }
  const slot = effectivePortSlot(graph, mapNodeId, `pass:${inputId}`, {
    kind: 'empty',
  })
  if (slot.kind === 'empty') return { type: 'any' }
  const nextVisited = new Set(visited)
  nextVisited.add(visitKey)
  return resolveSlotValueType(
    slot,
    graph,
    values ?? EMPTY_EXPRESSION_VALUES,
    catalog,
    nextVisited,
  )
}

function findColumnByFieldKey(
  columns: ExpressionValues['columns'],
  key: string,
): ExpressionValues['columns'][number] | undefined {
  const rawSuffix = key.slice('v_col_'.length)
  const dashedSuffix = rawSuffix.replaceAll('_', '-')
  return (
    columns.find((c) => c.attrs.id === rawSuffix) ??
    columns.find((c) => c.attrs.id === dashedSuffix) ??
    columns.find((c) => c.attrs.id.replaceAll('-', '_') === rawSuffix)
  )
}

export function mapInputFieldOutputs(
  node: MapInputNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: Set<string> = new Set(),
): LoopItemFieldOutput[] {
  const safeValues = values ?? EMPTY_EXPRESSION_VALUES
  const inputType = resolveMapInputType(
    node.parentLoopId,
    node.inputId,
    graph,
    safeValues,
    catalog,
    visited,
  )
  const shape = recordShapeOf(inputType)
  if (!shape) return []
  const out: LoopItemFieldOutput[] = []
  const seen = new Set<string>()
  const MAX_FIELD_PORTS = 12
  for (const [key, fieldType] of Object.entries(shape.fields)) {
    if (out.length >= MAX_FIELD_PORTS) break
    if (key.startsWith('v_col_')) {
      const col = findColumnByFieldKey(safeValues.columns, key)
      if (!col) continue
      const colId = col.attrs.id
      const portId = `col_out:${colId}`
      if (seen.has(portId)) continue
      seen.add(portId)
      out.push({
        portId,
        label: `#${col.name}`,
        type: fieldType,
        column: colId,
      })
      continue
    }
    const portId = `field_out:${key}`
    if (seen.has(portId)) continue
    seen.add(portId)
    out.push({ portId, label: key, type: fieldType, field: key })
  }
  return out
}

function isMapListItemShapeKnown(
  node: LoopContainerNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): boolean {
  const listSlot = effectivePortSlot(graph, node.id, 'list', node.list)
  if (listSlot.kind === 'empty') return false
  const itemType = resolveLoopItemType(node, graph, values, catalog)
  if (!itemType || itemType.type === 'any') return false
  return true
}

export function canOpenMapList(
  node: LoopContainerNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): boolean {
  if (isMapListItemShapeKnown(node, graph, values, catalog)) return true
  return (
    node.bodyNodeIds.length > 0 ||
    Object.values(graph.nodes).some(
      (n) =>
        n.parentLoopId === node.id &&
        n.kind !== 'loop_start' &&
        n.kind !== 'loop_end' &&
        n.kind !== 'map_input',
    )
  )
}

export function resolveLoopItemType(
  container: LoopContainerNode,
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

interface LoopItemFieldOutput {
  portId: string
  label: string
  type: DslType
  field?: string
  column?: string
}

export function loopItemFieldOutputs(
  container: LoopContainerNode,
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
        const col = findColumnByFieldKey(safeValues.columns, key)
        let colId = col?.attrs.id
        let colName = col?.name
        if (!colName) {
          for (const v of safeValues.variables) {
            if (v.handle.kind !== 'list') continue
            const mappedId = v.handle.source?.columns?.[key]
            if (mappedId) {
              colId = mappedId
              colName = v.handle.source?.fields?.[key]
              if (colName) break
            }
          }
        }
        if (!colName || !colId) continue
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

function listType(item?: DslType, unordered?: boolean): DslType {
  if (unordered) {
    return item ? { type: 'list', item, unordered: true } : { type: 'list', unordered: true }
  }
  return item ? { type: 'list', item } : { type: 'list' }
}

function mergeBranchTypes(a: DslType, b: DslType): DslType {
  if (a.type === 'any') return b
  if (b.type === 'any') return a
  if (a.type === 'list' && b.type === 'list') {
    const unordered = a.unordered === true || b.unordered === true
    const item = a.item && a.item.type !== 'any' ? a.item : b.item
    return listType(item, unordered)
  }
  return a
}

export function resolveMapListOutputType(
  node: LoopContainerNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: Set<string> = new Set(),
): DslType {
  if (visited.has(node.id)) {
    return node.outputType ?? { type: 'list', item: { type: 'any' } }
  }
  const listSlot = effectivePortSlot(graph, node.id, 'list', node.list)
  const nextVisited = new Set(visited)
  nextVisited.add(node.id)
  const listSlotType =
    listSlot.kind !== 'empty'
      ? resolveSlotValueType(
          listSlot,
          graph,
          values ?? EMPTY_EXPRESSION_VALUES,
          catalog,
          nextVisited,
        )
      : null
  const inputUnordered =
    listSlotType?.type === 'list' && listSlotType.unordered === true
  if (node.kind === 'filter_list') {
    if (listSlot.kind === 'empty') {
      return node.outputType ?? { type: 'list', item: { type: 'any' } }
    }
    const itemType = resolveLoopItemType(
      node,
      graph,
      values ?? EMPTY_EXPRESSION_VALUES,
      catalog,
      nextVisited,
    )
    if (itemType) {
      if (
        !values &&
        itemType.type === 'any' &&
        node.outputType?.type === 'list'
      ) {
        return node.outputType
      }
      return listType(itemType, inputUnordered)
    }
    return node.outputType ?? { type: 'list', item: { type: 'any' } }
  }
  const endNode = findLoopEndNode(graph, node.id)
  if (!endNode) {
    return node.outputType ?? listType({ type: 'any' }, inputUnordered)
  }
  const resultSlot = effectivePortSlot(
    graph,
    endNode.id,
    'result',
    endNode.result,
  )
  if (resultSlot.kind === 'empty') {
    if (!values && !catalog) {
      return node.outputType ?? listType({ type: 'any' }, inputUnordered)
    }
    return listType({ type: 'any' }, inputUnordered)
  }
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
  return listType(mappedItemType, inputUnordered)
}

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
  if (isLoopContainerNode(fromNode)) {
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
  if (fromNode.kind === 'map_input') {
    if (edge.fromPortId === 'out') {
      return {
        kind: 'map_input',
        mapNodeId: fromNode.parentLoopId,
        inputId: fromNode.inputId,
      }
    }
    if (edge.fromPortId.startsWith('field_out:')) {
      return {
        kind: 'map_input',
        mapNodeId: fromNode.parentLoopId,
        inputId: fromNode.inputId,
        field: edge.fromPortId.slice('field_out:'.length),
      }
    }
    if (edge.fromPortId.startsWith('col_out:')) {
      return {
        kind: 'map_input',
        mapNodeId: fromNode.parentLoopId,
        inputId: fromNode.inputId,
        column: edge.fromPortId.slice('col_out:'.length),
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
  if (fromNode.kind === 'trigger') {
    if (edge.fromPortId === 'payload') {
      return { kind: 'trigger_payload', nodeId: fromNode.id }
    }
    if (edge.fromPortId.startsWith('field_out:')) {
      return {
        kind: 'trigger_payload',
        nodeId: fromNode.id,
        field: edge.fromPortId.slice('field_out:'.length),
      }
    }
  }
  return null
}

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

export function effectivePortSlot(
  graph: FlowGraph,
  nodeId: string,
  portId: string,
  fallback: SlotValue | undefined,
): SlotValue {
  const edges = incomingDataEdges(graph, nodeId, portId)
  if (edges.length === 1) {
    const slot = edgeSourceSlot(graph, edges[0])
    if (slot) return slot
  } else if (edges.length > 1) {
    const items: SlotValue[] = []
    for (const edge of edges) {
      const slot = edgeSourceSlot(graph, edge)
      if (slot) items.push(slot)
    }
    if (items.length === 1) return items[0]
    if (items.length > 1) return { kind: 'list', items, syntheticMerge: true }
  }
  return fallback ?? { kind: 'empty' }
}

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
        base = base.type === 'list' ? listType(inner, base.unordered) : inner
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
      const loop: LoopContainerNode | undefined = isLoopContainerNode(byId)
        ? byId
        : Object.values(graph.nodes).find(
            (n): n is LoopContainerNode =>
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
    case 'map_input': {
      const base = resolveMapInputType(
        ref.mapNodeId,
        ref.inputId,
        graph,
        values,
        catalog,
        visited,
      )
      if (!ref.column && !ref.field) return base
      const inner = fieldTypeOnListOrRecord(base, values, ref.column, ref.field)
      return base.type === 'list' ? listType(inner, base.unordered) : inner
    }
    case 'call_result': {
      if (!catalog) return { type: 'any' }
      const callNode = Object.values(graph.nodes).find(
        (n): n is CallNode => n.kind === 'call' && n.as.trim() === ref.alias,
      )
      if (!callNode) return { type: 'any' }
      const plugin = catalog.plugins.find(
        (p) => p.id === callNode.pluginInstallationId,
      )
      const fn = plugin?.functions.find((f) => f.name === callNode.functionName)
      if (!fn) return { type: 'any' }
      if (ref.field && fn.returns.type === 'record') {
        return fn.returns.fields[ref.field] ?? { type: 'any' }
      }
      return fn.returns
    }
    case 'trigger_payload': {
      const trigNode = ref.nodeId ? graph.nodes[ref.nodeId] : undefined
      const payload =
        trigNode?.kind === 'trigger'
          ? resolveTriggerPayload(trigNode, catalog)?.payload
          : null
      if (!payload) return { type: 'any' }
      if (ref.field) {
        return fieldTypeOnListOrRecord(payload, values, undefined, ref.field)
      }
      return payload
    }
    case 'transform_output': {
      if (visited.has(ref.nodeId)) return { type: 'any' }
      const tx = graph.nodes[ref.nodeId]
      if (isLoopContainerNode(tx)) {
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
          return base.type === 'list' ? listType(inner, base.unordered) : inner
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
        return base.type === 'list' ? listType(inner, base.unordered) : inner
      }
      return base
    }
  }
}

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
        : slot.valueType === 'group'
          ? { type: 'list', item: { type: 'user' } }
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
    case 'list': {
      const mergeListItemTypes = (a: DslType, b: DslType): DslType => {
        if (a.type === 'any' || b.type === 'any') return { type: 'any' }
        if (
          (a.type === 'integer' && b.type === 'float') ||
          (a.type === 'float' && b.type === 'integer')
        ) {
          return { type: 'float' }
        }
        if (a.type === 'list' && b.type === 'list') {
          const item = mergeListItemTypes(
            a.item ?? { type: 'any' },
            b.item ?? { type: 'any' },
          )
          return a.unordered === true || b.unordered === true
            ? { type: 'list', item, unordered: true }
            : { type: 'list', item }
        }
        if (a.type === 'record' && b.type === 'record') {
          const aKeys = Object.keys(a.fields)
          const bKeys = Object.keys(b.fields)
          if (aKeys.length !== bKeys.length) return { type: 'any' }
          const mergedFields: Record<string, DslType> = {}
          for (const k of aKeys) {
            if (!(k in b.fields)) return { type: 'any' }
            mergedFields[k] = mergeListItemTypes(a.fields[k], b.fields[k])
          }
          return { type: 'record', fields: mergedFields }
        }
        if (a.type !== b.type) return { type: 'any' }
        return a
      }
      let common: DslType | null = null
      for (const item of slot.items) {
        if (item.kind === 'empty') continue
        const raw = resolveSlotValueType(item, graph, values, catalog, visited)
        const elem =
          (slot.syntheticMerge === true || item.kind !== 'list') &&
          raw.type === 'list'
            ? (raw.item ?? { type: 'any' as const })
            : raw
        if (!common) {
          common = elem
        } else {
          common = mergeListItemTypes(common, elem)
        }
      }
      return { type: 'list', item: common ?? { type: 'any' } }
    }
    case 'conditional': {
      const t = resolveSlotValueType(
        slot.whenTrue,
        graph,
        values,
        catalog,
        visited,
      )
      const f = resolveSlotValueType(
        slot.whenFalse,
        graph,
        values,
        catalog,
        visited,
      )
      return mergeBranchTypes(t, f)
    }
    case 'expr':
      return { type: 'any' }
  }
}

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
      const out = aggregateOpSpec(config.op).resultType(itemType)
      if (
        out.type === 'list' &&
        sourceType.type === 'list' &&
        sourceType.unordered === true
      ) {
        const sorted =
          config.op === 'sort' &&
          itemType.type !== 'record' &&
          itemType.type !== 'dict' &&
          itemType.type !== 'any'
        return sorted ? out : { ...out, unordered: true }
      }
      return out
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
        isList ? listType(inner, sourceType.unordered) : inner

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
        let key = row.key.trim()
        if (row.keyColumn) {
          key = `v_col_${row.keyColumn.replaceAll('-', '_')}`
        }
        if (!key) continue
        const wiredEdges = nodeId
          ? incomingDataEdges(graph, nodeId, `field:${row.id}`)
          : []
        if (wiredEdges.length > 0 && nodeId) {
          const slot = effectivePortSlot(
            graph,
            nodeId,
            `field:${row.id}`,
            undefined,
          )
          fields[key] =
            slot.kind !== 'empty'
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
        if (l.type === 'any') return { type: 'any' }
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
          l.type === 'float' ||
          minT.type === 'float' ||
          maxT.type === 'float'
        ) {
          return { type: 'float' }
        }
        if (l.type === 'any' || minT.type === 'any' || maxT.type === 'any') {
          return { type: 'any' }
        }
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
      if (l.type === 'float' || r.type === 'float') return { type: 'float' }
      if (l.type === 'any' || r.type === 'any') return { type: 'any' }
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
      if (!catalog || !config.pluginInstallationId || !config.functionName) {
        return { type: 'any' }
      }
      const plugin = catalog.plugins.find(
        (p) => p.id === config.pluginInstallationId,
      )
      const fn = plugin?.functions.find(
        (f) => f.name === config.functionName && f.kind === 'query',
      )
      if (!fn) return { type: 'any' }
      if (config.field && fn.returns.type === 'record') {
        return fn.returns.fields[config.field] ?? { type: 'any' }
      }
      return fn.returns
    }
    case 'conditional': {
      const thenSlot = slotFor('then', config.whenTrue)
      const elseSlot = slotFor('else', config.whenFalse)
      const t =
        thenSlot.kind !== 'empty'
          ? resolveSlotValueType(thenSlot, graph, values, catalog, visited)
          : ({ type: 'any' } as DslType)
      const f =
        elseSlot.kind !== 'empty'
          ? resolveSlotValueType(elseSlot, graph, values, catalog, visited)
          : ({ type: 'any' } as DslType)
      return mergeBranchTypes(t, f)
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

export function resolvePortOutputType(
  node: FlowNode,
  portId: string,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): DslType | null {
  if (node.kind === 'formula_source') {
    return portId === 'out' ? { type: 'boolean' } : null
  }
  if (node.kind === 'trigger') {
    if (portId === 'out') return { type: 'boolean' }
    if (portId === 'payload') {
      return (
        resolveTriggerPayload(node, catalog)?.payload ?? {
          type: 'any',
        }
      )
    }
    if (portId.startsWith('field_out:')) {
      const field = portId.slice('field_out:'.length)
      const payload = resolveTriggerPayload(node, catalog)?.payload
      if (!payload) return { type: 'any' }
      return fieldTypeOnListOrRecord(
        payload,
        values ?? EMPTY_EXPRESSION_VALUES,
        undefined,
        field,
      )
    }
    return null
  }
  if (portId === 'then' && hasThenPort(node, values, graph.mode)) {
    return { type: 'boolean' }
  }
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
  if (isLoopContainerNode(node) && portId === 'out') {
    return resolveMapListOutputType(node, graph, values, catalog)
  }
  if (node.kind === 'map_input') {
    const base = resolveMapInputType(
      node.parentLoopId,
      node.inputId,
      graph,
      values,
      catalog,
    )
    if (portId === 'out') return base
    if (portId.startsWith('field_out:')) {
      return fieldTypeOnListOrRecord(
        base,
        values ?? EMPTY_EXPRESSION_VALUES,
        undefined,
        portId.slice('field_out:'.length),
      )
    }
    if (portId.startsWith('col_out:')) {
      return fieldTypeOnListOrRecord(
        base,
        values ?? EMPTY_EXPRESSION_VALUES,
        portId.slice('col_out:'.length),
        undefined,
      )
    }
    return null
  }
  if (node.kind === 'loop_start') {
    const parent = graph.nodes[node.parentLoopId]
    if (!isLoopContainerNode(parent)) return { type: 'any' }
    if (portId === 'always' && parent.kind === 'filter_list') {
      return { type: 'boolean' }
    }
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

export function resolvePortExpectedType(
  node: FlowNode,
  portId: string,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): DslType | null {
  switch (node.kind) {
    case 'trigger': {
      const m = /^arg:(\d+)$/.exec(portId)
      if (!m || !catalog) return null
      const info = resolvePluginTriggerPayload(node, catalog)
      return info?.trigger.params[Number.parseInt(m[1], 10)]?.type ?? null
    }
    case 'value_source': {
      if (portId === 'set' || portId === 'append') {
        if (!values) return null
        const target = valueRefToRuleTarget(node.ref, portId, values)
        return targetExpectedType(target, portId, values)
      }
      if (portId === 'input:__add__' || portId.startsWith('input:')) {
        return null
      }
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
        if (
          cfg.mode === 'merge' &&
          values &&
          portId.startsWith('field:') &&
          portId !== 'field:__add__'
        ) {
          const fieldId = portId.slice('field:'.length)
          const row = cfg.fields.find((f) => f.id === fieldId)
          if (row) {
            const srcSlot = effectiveObjectSourceSlot(graph, node)
            if (srcSlot.kind !== 'empty') {
              const srcTy = resolveSlotValueType(
                srcSlot,
                graph,
                values,
                catalog,
              )
              const rec =
                srcTy.type === 'record'
                  ? srcTy
                  : srcTy.type === 'list' && srcTy.item?.type === 'record'
                    ? srcTy.item
                    : null
              if (rec) {
                const key = row.keyColumn ?? row.key.trim()
                if (key && Object.hasOwn(rec.fields, key)) {
                  return rec.fields[key]
                }
              }
            }
          }
        }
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
        const plugin = catalog.plugins.find(
          (p) => p.id === cfg.pluginInstallationId,
        )
        const fn = plugin?.functions.find(
          (f) => f.name === cfg.functionName && f.kind === 'query',
        )
        return fn?.params[Number.parseInt(m[1], 10)]?.type ?? null
      }
      if (cfg.kind === 'conditional') {
        if (portId === 'when') return { type: 'boolean' }
        if (portId === 'else' && values) {
          const thenSlot = effectivePortSlot(
            graph,
            node.id,
            'then',
            cfg.whenTrue,
          )
          if (thenSlot.kind !== 'empty') {
            const thenTy = resolveSlotValueType(
              thenSlot,
              graph,
              values,
              catalog,
            )
            if (thenTy.type !== 'any') return thenTy
          }
        }
        return null
      }
      return null
    }
    case 'map_list':
    case 'filter_list':
      return portId === 'list' ? { type: 'list' } : null
    case 'loop_start':
    case 'map_input':
      return null
    case 'loop_end':
      return portId === 'keep' || portId === 'discard'
        ? { type: 'boolean' }
        : null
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
      const plugin = catalog.plugins.find(
        (p) => p.id === node.pluginInstallationId,
      )
      const fn = plugin?.functions.find((f) => f.name === node.functionName)
      return fn?.params[Number.parseInt(m[1], 10)]?.type ?? null
    }
    case 'notify':
      if (
        portId === 'title' ||
        portId === 'body' ||
        portId === 'action_label'
      ) {
        return { type: 'string' }
      }
      if (portId === 'recipient') return { type: 'list', item: { type: 'user' } }
      if (portId === 'link') return { type: 'reference' }
      return null
    default:
      return null
  }
}

export function upstreamTriggerIds(graph: FlowGraph, nodeId: string): string[] {
  const node = graph.nodes[nodeId]
  if (!node || graph.mode === 'formula') return []

  if (node.kind === 'trigger') return [node.id]

  const idx = getFlowEdgeIndex(graph.edges)
  const reverseBoolTriggers = (startId: string): Set<string> => {
    const start = graph.nodes[startId]
    if (!start) return new Set()
    const rootId = start.parentLoopId ?? start.id
    const found = new Set<string>()
    const visited = new Set<string>([rootId])
    const queue = [rootId]
    for (let head = 0; head < queue.length; head += 1) {
      const cur = queue[head]
      const cn = graph.nodes[cur]
      if (cn?.kind === 'trigger') {
        found.add(cn.id)
        continue
      }
      const incoming = idx.inBoolByNode.get(cur)
      if (!incoming) continue
      for (const edge of incoming) {
        if (!isControlFlowEdge(graph, edge)) continue
        if (!visited.has(edge.fromNodeId)) {
          visited.add(edge.fromNodeId)
          queue.push(edge.fromNodeId)
        }
      }
    }
    return found
  }
  if (
    node.kind === 'set' ||
    node.kind === 'append' ||
    node.kind === 'call' ||
    node.kind === 'notify' ||
    isReferenceWriteGate(graph, node)
  ) {
    return [...reverseBoolTriggers(node.id)].sort(compareNodeIds)
  }
  if (node.parentLoopId) {
    const parent = graph.nodes[node.parentLoopId]
    if (isLoopContainerNode(parent)) {
      return upstreamTriggerIds(graph, parent.id)
    }
    return []
  }
  if (
    node.kind === 'condition' ||
    node.kind === 'logic_gate' ||
    isCausalOperationNode(node)
  ) {
    const direct = reverseBoolTriggers(node.id)
    if (direct.size > 0) return [...direct].sort(compareNodeIds)
  }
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
      cn.kind === 'call' ||
      cn.kind === 'notify' ||
      isReferenceWriteGate(graph, cn)
    ) {
      for (const tid of reverseBoolTriggers(cn.id)) found.add(tid)
      continue
    }
    if (cn.parentLoopId && !visited.has(cn.parentLoopId)) {
      const parent = graph.nodes[cn.parentLoopId]
      if (isLoopContainerNode(parent)) {
        visited.add(parent.id)
        queue.push(parent.id)
      }
    }
    if (
      cur !== node.id &&
      (cn.kind === 'condition' ||
        cn.kind === 'logic_gate' ||
        isCausalOperationNode(cn))
    ) {
      const direct = reverseBoolTriggers(cn.id)
      if (direct.size > 0) {
        for (const tid of direct) found.add(tid)
        if (!isCausalOperationNode(cn)) continue
      }
    }
    const outgoing = idx.outByNode.get(cur)
    if (!outgoing) continue
    for (const edge of outgoing) {
      if (!visited.has(edge.toNodeId)) {
        visited.add(edge.toNodeId)
        queue.push(edge.toNodeId)
      }
    }
  }
  return [...found].sort(compareNodeIds)
}

export function resolvePluginTriggerPayload(
  node: TriggerNode,
  catalog?: PluginCatalog | null,
): {
  pluginInstallationId: string
  pluginName: string
  trigger: PluginTrigger
} | null {
  if (node.events.length !== 1) return null
  const ev = node.events[0]
  if (ev.kind !== 'plugin_trigger') return null
  const id = ev.pluginInstallationId.trim()
  const name = ev.triggerName.trim()
  if (!id || !name || !catalog) return null
  const plugin = catalog.plugins.find((p) => p.id === id)
  const trigger = plugin?.triggers.find((t) => t.name === name)
  return plugin && trigger
    ? { pluginInstallationId: id, pluginName: plugin.name, trigger }
    : null
}

export function resolveBlockTriggerPayload(
  node: TriggerNode,
): { event: BlockTriggerEventName; schema: BlockEventPayloadSchema } | null {
  if (node.events.length === 0) return null
  let shared: BlockEventPayloadSchema | null = null
  let sharedPayloadKey: string | null = null
  let firstEvent: BlockTriggerEventName | null = null
  for (const ev of node.events) {
    if (ev.kind !== 'value_change' || !isBlockTriggerEvent(ev.event)) {
      return null
    }
    const schema = blockEventPayloadSchema(ev.event)
    const key = JSON.stringify(schema.payload)
    if (shared === null) {
      shared = schema
      sharedPayloadKey = key
      firstEvent = ev.event
    } else if (sharedPayloadKey !== key) {
      return null
    }
  }
  return shared && firstEvent ? { event: firstEvent, schema: shared } : null
}

interface ResolvedTriggerPayload {
  kind: 'plugin' | 'block_event'
  label: string
  payload: DslType
  fields: Readonly<Record<string, string>>
  about?: string
}

function resolveTriggerPayload(
  node: TriggerNode,
  catalog?: PluginCatalog | null,
): ResolvedTriggerPayload | null {
  const pluginInfo = resolvePluginTriggerPayload(node, catalog)
  if (pluginInfo) {
    return {
      kind: 'plugin',
      label: `${pluginInfo.pluginName}.${pluginInfo.trigger.name}`,
      payload: pluginInfo.trigger.payload,
      fields: pluginInfo.trigger.fields ?? {},
      about: pluginInfo.trigger.about,
    }
  }
  const blockInfo = resolveBlockTriggerPayload(node)
  if (blockInfo) {
    return {
      kind: 'block_event',
      label: blockInfo.event,
      payload: blockInfo.schema.payload,
      fields: blockInfo.schema.fields,
      about: blockInfo.schema.about,
    }
  }
  return null
}

export function resolveBranchTriggerPayload(
  graph: FlowGraph,
  nodeId: string,
  catalog?: PluginCatalog | null,
): (ResolvedTriggerPayload & { nodeId: string }) | null {
  if (graph.mode !== 'rules') return null
  const reached = upstreamTriggerIds(graph, nodeId)
  const candidates: TriggerNode[] = []
  if (reached.length > 0) {
    for (const tid of reached) {
      const tn = graph.nodes[tid]
      if (tn?.kind === 'trigger') candidates.push(tn)
    }
  } else {
    const allTriggers = Object.values(graph.nodes).filter(
      (n): n is TriggerNode => n.kind === 'trigger' && !n.parentLoopId,
    )
    if (allTriggers.length === 1) candidates.push(allTriggers[0])
  }
  if (candidates.length === 0) return null
  const firstNode = candidates[0]
  const firstResolved = resolveTriggerPayload(firstNode, catalog)
  if (!firstResolved) {
    if (
      candidates.length === 1 &&
      firstNode.events.length === 1 &&
      firstNode.events[0].kind === 'plugin_trigger'
    ) {
      return {
        nodeId: firstNode.id,
        kind: 'plugin',
        label: `Missing plugin.${firstNode.events[0].triggerName}`,
        payload: { type: 'any' },
        fields: {},
      }
    }
    return null
  }
  const firstSig = JSON.stringify(firstResolved.payload)
  for (let i = 1; i < candidates.length; i += 1) {
    const other = resolveTriggerPayload(candidates[i], catalog)
    if (!other || JSON.stringify(other.payload) !== firstSig) return null
  }
  return { nodeId: firstNode.id, ...firstResolved }
}

export function reachingTriggers(
  graph: FlowGraph,
  nodeId: string,
): TriggerNode[] {
  return upstreamTriggerIds(graph, nodeId)
    .map((tid) => graph.nodes[tid])
    .filter((n): n is TriggerNode => n?.kind === 'trigger')
}

export function isSharedTriggerBranch(
  graph: FlowGraph,
  nodeId: string,
): boolean {
  return upstreamTriggerIds(graph, nodeId).length > 1
}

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

export function singleTriggerScope(
  node: FlowNode | undefined,
  values?: ExpressionValues,
): TriggerScope | null {
  if (node?.kind !== 'trigger') return null
  if (node.events.length === 0) return null
  if (
    node.events.some(
      (e) =>
        e.kind !== 'value_change' || isServerOnlyBlockDslEvent(e.event),
    )
  ) {
    return null
  }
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

export function precedingCallNodes(
  graph: FlowGraph,
  nodeId: string,
): CallNode[] {
  const node = graph.nodes[nodeId]
  if (!node) return []
  const seen = new Set<string>()
  const out: CallNode[] = []

  const idx = getFlowEdgeIndex(graph.edges)
  const addAncestorsOf = (startId: string): void => {
    const visited = new Set<string>([startId])
    const queue = [startId]
    for (let head = 0; head < queue.length; head += 1) {
      const cur = queue[head]
      const incoming = idx.inBoolByNode.get(cur)
      if (!incoming) continue
      for (const edge of incoming) {
        if (!isControlFlowEdge(graph, edge)) continue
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
    const parent = graph.nodes[node.parentLoopId]
    if (isLoopContainerNode(parent)) {
      return precedingCallNodes(graph, parent.id)
    }
  } else if (
    node.kind === 'set' ||
    node.kind === 'append' ||
    node.kind === 'call' ||
    node.kind === 'notify' ||
    isReferenceWriteGate(graph, node)
  ) {
    addAncestorsOf(node.id)
  } else if (node.kind === 'transform' || isLoopContainerNode(node)) {
    addAncestorsOf(node.id)
    const consumerActionIds: string[] = []
    const visited = new Set<string>([node.id])
    const queue = [node.id]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
    const outgoingData = idx.outDataByNode.get(cur)
    if (!outgoingData) continue
    for (const edge of outgoingData) {
      if (visited.has(edge.toNodeId)) continue
      visited.add(edge.toNodeId)
      const tn = graph.nodes[edge.toNodeId]
      if (
        tn?.kind === 'set' ||
        tn?.kind === 'append' ||
        tn?.kind === 'call' ||
        tn?.kind === 'notify' ||
        (tn && isReferenceWriteGate(graph, tn))
      ) {
        consumerActionIds.push(tn.id)
      } else if (tn?.kind === 'transform' || isLoopContainerNode(tn)) {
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
    if (tx?.kind === 'filter_list') {
      const listSlot = effectivePortSlot(graph, tx.id, 'list', tx.list)
      if (listSlot.kind === 'ref') {
        return listBlockFromRef(listSlot.ref, graph, visited)
      }
      return null
    }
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

interface TransformFieldOutput {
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
        const col = findColumnByFieldKey(safeValues.columns, key)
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

function loopBlockId(loop: LoopContainerNode, graph: FlowGraph): string | null {
  const listSlot = effectivePortSlot(graph, loop.id, 'list', loop.list)
  if (listSlot.kind === 'ref') return listBlockFromRef(listSlot.ref, graph)
  if (listSlot.kind === 'expr') {
    return /<value\b[^>]*\bblock="([^"]+)"/.exec(listSlot.xml)?.[1] ?? null
  }
  return null
}

export function isLoopReadOnly(
  _graph: FlowGraph,
  _loopNodeId: string,
): boolean {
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
      if (tx?.kind === 'filter_list') {
        const listSlot = effectivePortSlot(graph, tx.id, 'list', tx.list)
        return listSlot.kind === 'ref' ? originRef(listSlot.ref) : null
      }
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
  loop: LoopContainerNode,
  scope: TriggerScope | null,
  graph: FlowGraph,
): boolean {
  const listSlot = effectivePortSlot(graph, loop.id, 'list', loop.list)
  if (listSlot.kind !== 'ref') return false
  return canReadOldFromRef(listSlot.ref, scope, graph)
}

export function exprValueDisplayName(ev: {
  name: string
  path: readonly string[]
  attrs: Readonly<Record<string, string>>
}): string {
  if (ev.attrs.field && ev.path.length > 0) {
    return `${ev.path[ev.path.length - 1]} › ${ev.name}`
  }
  return ev.name
}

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
      if (Object.keys(ref.attrs).length === 0) return 'Page value'
      const hit = values ? findVariableByAttrs(ref.attrs, values) : undefined
      const base = values
        ? hit
          ? exprValueDisplayName(hit.exprValue)
          : 'Missing value'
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
    case 'trigger_payload':
      return ref.field ? `trigger.${ref.field}` : 'trigger'
    case 'map_input': {
      const mapNode = graph?.nodes[ref.mapNodeId]
      const pass = isLoopContainerNode(mapNode)
        ? mapNode.passInputs?.find((p) => p.id === ref.inputId)
        : undefined
      const base = pass?.key.trim() || ref.inputId
      if (ref.column) {
        const col =
          values?.columns.find((c) => c.attrs.id === ref.column)?.name ??
          'column'
        return `${base}.#${col}`
      }
      if (ref.field) return `${base}.${ref.field}`
      return base
    }
    case 'transform_output': {
      if (visited.has(ref.nodeId)) return 'Transform'
      const tx = graph?.nodes[ref.nodeId]
      if (isLoopContainerNode(tx)) {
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
  const hit = findVariableByAttrs(target, values)
  return `#${hit ? exprValueDisplayName(hit.exprValue) : 'Missing value'}`
}

export function valueSourceDisplayLabel(
  node: ValueSourceNode,
  values?: ExpressionValues,
  graph?: FlowGraph,
): string {
  if (!node.value) return valueRefLabel(node.ref, values, graph)
  const slot = graph ? effectiveValueSourceSlot(graph, node) : node.value
  return slotShortSummary(slot, values, graph)
}

export function listContainerTargetLabel(
  node: LoopContainerNode,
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
  if (listSlot.kind === 'empty') return 'Pick a list'
  if (listSlot.kind === 'ref') {
    return valueRefLabel(listSlot.ref, values, graph, nextVisited)
  }
  return slotShortSummary(listSlot, values, graph)
}

export function mapListDefaultLabel(
  node: LoopContainerNode,
  values?: ExpressionValues,
  graph?: FlowGraph,
  visited: ReadonlySet<string> = new Set(),
): string {
  const verb = node.kind === 'filter_list' ? 'Filter' : 'Map'
  const listSlot = graph
    ? effectivePortSlot(graph, node.id, 'list', node.list)
    : node.list
  if (listSlot.kind === 'empty') return `${verb} List`
  return `${verb} ${listContainerTargetLabel(node, values, graph, visited)}`
}

export function transformDefaultLabel(
  node: TransformNode,
  values?: ExpressionValues,
  graph?: FlowGraph,
  visited: ReadonlySet<string> = new Set(),
  catalog?: PluginCatalog | null,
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
  if (cfg.kind === 'math') return mathOpSpec(cfg.op).shortLabel
  if (cfg.kind === 'date_calc') {
    const spec = dateOpSpec(cfg.op)
    return spec.shortLabel ?? spec.label
  }
  if (cfg.kind === 'string_op') return stringOpSpec(cfg.op).label
  if (cfg.kind === 'conditional') return 'If / Else'
  if (cfg.kind === 'plugin_query') {
    if (!cfg.pluginInstallationId || !cfg.functionName) return 'Plugin query'
    const label = pluginDisplayName(cfg.pluginInstallationId, catalog)
    return `${label}.${cfg.functionName}(…)${cfg.field ? `.${cfg.field}` : ''}`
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
      if (slot.valueType === 'group') {
        const name = String(slot.value).trim()
        return name ? `@${name}` : '@group'
      }
      return slot.valueType === 'string' || slot.valueType === 'url'
        ? `"${String(slot.value)}"`
        : String(slot.value)
    case 'ref':
      return valueRefLabel(slot.ref, values, graph)
    case 'template':
      return (
        slot.segments
          .map((s) => {
            if (s.kind === 'text') return s.text
            if (s.kind === 'input') {
              const inp = slot.inputs?.find((item) => item.id === s.inputId)
              return `#${inp?.key.trim() || s.inputId}`
            }
            if (s.kind === 'ref') return valueRefLabel(s.ref, values, graph)
            return '{expr}'
          })
          .join('') || '""'
      )
    case 'record': {
      const entries = Object.entries(slot.fields)
        .filter(([, v]) => v.kind !== 'empty')
        .map(([k, v]) => `${k}: ${slotShortSummary(v, values, graph)}`)
      return entries.length > 0 ? `{ ${entries.join(', ')} }` : '{ … }'
    }
    case 'list': {
      const items = slot.items
        .filter((v) => v.kind !== 'empty')
        .map((v) => slotShortSummary(v, values, graph))
      return items.length > 0 ? `[${items.join(', ')}]` : '[ … ]'
    }
    case 'conditional':
      return 'If / Else value'
    case 'expr':
      return 'Custom expression'
  }
}
