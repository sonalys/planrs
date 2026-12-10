/**
 * An automation stored with rules (DR-0071, DR-0074 stored shape 2) as the
 * rules editor holds it (DR-0074 package P3): each rule's header, its
 * conditions, and its actions, every expression the stored XML of its
 * document. The core reads, checks, and runs what this writes; nothing
 * here derives a value, a trigger, or a type.
 */
import {
  type Automation,
  type ConcurrencyPolicy,
  type ConditionExpr,
  type ConditionExprNode,
  isConditionExprNode,
  MAX_CONDITION_EXPR_DEPTH,
  MAX_CONDITION_EXPR_ITEMS,
  normalizeConcurrencyPolicy,
  sanitizeTraceMeta,
  type TraceMeta,
} from './automations'

/** The stored XML of an empty expression. */
const EMPTY_EXPRESSION = '<expression v="1"/>'

/** How many rules an automation holds at most (FR-AUTO-151's limit). */
export const MAX_RULES = 16

/** How many helper functions an automation holds at most (FR-AUTO-241's limit). */
export const MAX_FUNCTIONS = 16

/** How many events one rule's header holds at most (FR-AUTO-152's limit). */
export const MAX_EVENTS = 8

/** Persisted visual flow canvas bounds (DR-0076, DR-0077, FR-AUTO-043). */
const MAX_UI_NODES = 256
const MAX_UI_NODE_KEY_BYTES = 128
export const MIN_UI_COORD = -100_000
export const MAX_UI_COORD = 100_000
export const FLOW_SCHEMA_VERSION = 1
export const MAX_FLOW_NODES = 256
const MAX_FLOW_EDGES = 512
const MAX_FLOW_JSON_BYTES = 256 * 1024

/** A node's manual position on the visual flow canvas (DR-0076, DR-0077). */
export interface NodePosition {
  x: number
  y: number
}

/**
 * Optional visual layout metadata kept beside shape-2 rules (`FR-AUTO-043`,
 * DR-0076): nothing that checks, analyzes, or runs the automation depends on it.
 */
export interface FlowUi {
  nodes: Record<string, NodePosition>
}

/** One persisted node in a Graph-First visual flow (`DR-0077`, `FR-AUTO-237`). */
export interface StoredFlowNode {
  id: string
  kind: string
  pos: NodePosition
  parentLoopId?: string
  data: Record<string, unknown>
}

/** One persisted explicit port-to-port wire in a Graph-First flow (`DR-0077`, `FR-AUTO-237`). */
export interface StoredFlowEdge {
  id: string
  kind: 'exec' | 'bool' | 'data'
  fromNodeId: string
  fromPortId: string
  toNodeId: string
  toPortId: string
}

/**
 * Persisted Graph-First visual flow document (`DR-0077`, `FR-AUTO-237`):
 * explicit nodes with immutable stable IDs and coordinates plus explicit
 * port-to-port edges, stored alongside the compiled `rules` that check,
 * analyze, schedule, and run the automation (`FR-AUTO-043`).
 */
export interface StoredFlowGraph {
  v: 1
  mode: 'rules' | 'formula'
  nodes: StoredFlowNode[]
  edges: StoredFlowEdge[]
}

/**
 * What an action writes to: a value by its node's attributes (ids only), or
 * a field of the For each's item, a checklist entry's by its name or a
 * table row's by its column's id (FR-AUTO-217).
 */
export type RuleTarget =
  | Readonly<Record<string, string>>
  | { item: { field: string } }
  | { item: { column: string } }

/**
 * One action of a rule or helper function: a pure intermediate binding (`let`,
 * DR-0096), a write, a For each holding actions of its own, a plugin Call
 * (DR-0073), a conditional branch (`if`/`else`, DR-0078), or a non-recursive
 * helper function call (`invoke`, DR-0078).
 */
export type RuleActionDraft =
  | { kind: 'let'; as: string; value: string; trace?: TraceMeta }
  | {
      kind: 'set' | 'append'
      target: RuleTarget | null
      value: string
      trace?: TraceMeta
    }
  | {
      kind: 'for_each'
      list: string
      item: string
      actions: RuleActionDraft[]
      trace?: TraceMeta
    }
  | { kind: 'call'; value: string; as: string; trace?: TraceMeta }
  | {
      kind: 'if'
      condition: ConditionExpr
      actions: RuleActionDraft[]
      elseActions?: RuleActionDraft[]
      trace?: TraceMeta
    }
  | { kind: 'invoke'; function: string; trace?: TraceMeta }

/** One named acyclic helper function in a shape-2 automation (DR-0078, FR-AUTO-241). */
export interface RuleFunctionDraft {
  name: string
  actions: RuleActionDraft[]
}

/** One rule: when its header names a change or a time, if every condition holds, its actions run. */
export interface RuleDraft {
  /** The header's stored XML; empty while none is written. */
  on: string
  /** Each condition's stored XML or structured {@link ConditionExprNode} (DR-0096). */
  if: ConditionExpr[]
  /** What it does, stored as `then`. */
  actions: RuleActionDraft[]
  /** Optional 1:1 trigger-event trace metadata aligned with `on` events (DR-0096). */
  triggerNodes?: TraceMeta[]
  /** Optional 1:1 condition trace metadata aligned with `if` entries (DR-0096). */
  conditionNodes?: Array<TraceMeta | null>
}

export interface RulesDraft {
  id: string
  name: string
  enabled: boolean
  /** Execution parallelism policy (`single` default; `FR-AUTO-274`, DR-0091). */
  concurrency?: ConcurrencyPolicy
  rules: RuleDraft[]
  /** Optional named acyclic helper functions shared across branches (DR-0078, FR-AUTO-241). */
  functions?: RuleFunctionDraft[]
  /** Optional persisted visual flow canvas node positions (`FR-AUTO-043`, DR-0076). */
  ui?: FlowUi
  /** Optional persisted Graph-First visual flow document (`FR-AUTO-237`, DR-0077). */
  flow?: StoredFlowGraph
}

function newRule(): RuleDraft {
  return { on: '', if: [], actions: [] }
}

export function newRulesDraft(id: string): RulesDraft {
  return { id, name: '', enabled: true, rules: [newRule()] }
}

export function newAction(kind: RuleActionDraft['kind']): RuleActionDraft {
  if (kind === 'let') return { kind, as: '', value: '' }
  if (kind === 'for_each') return { kind, list: '', item: 'item', actions: [] }
  if (kind === 'call') return { kind, value: '', as: '' }
  if (kind === 'if') return { kind, condition: '', actions: [] }
  if (kind === 'invoke') return { kind, function: '' }
  return { kind, target: null, value: '' }
}

/** A stored expression as the field holds it: empty for the empty document. */
function fieldXml(stored: unknown): string {
  return typeof stored === 'string' && stored !== EMPTY_EXPRESSION ? stored : ''
}

/** An expression as it is stored: the empty document for an empty field. */
function storedXml(xml: string): string {
  return xml === '' ? EMPTY_EXPRESSION : xml
}

function fieldConditionExpr(stored: unknown, depth = 0): ConditionExpr {
  if (typeof stored === 'string') return fieldXml(stored)
  if (depth >= MAX_CONDITION_EXPR_DEPTH || !isConditionExprNode(stored)) {
    return ''
  }
  const meta = sanitizeTraceMeta({
    node_id: stored.node_id,
    label: stored.label,
  })
  if (!meta) return ''
  if (stored.op === 'leaf') {
    return {
      op: 'leaf',
      node_id: meta.node_id,
      expr: fieldXml(stored.expr),
      ...(meta.label ? { label: meta.label } : {}),
    }
  }
  if (stored.op === 'not') {
    return {
      op: 'not',
      node_id: meta.node_id,
      item: fieldConditionExpr(stored.item, depth + 1),
      ...(meta.label ? { label: meta.label } : {}),
    }
  }
  return {
    op: stored.op,
    node_id: meta.node_id,
    items: stored.items
      .slice(0, MAX_CONDITION_EXPR_ITEMS)
      .map((item) => fieldConditionExpr(item, depth + 1)),
    ...(meta.label ? { label: meta.label } : {}),
  }
}

function storedConditionExpr(
  expr: ConditionExpr,
  depth = 0,
): string | ConditionExprNode {
  if (typeof expr === 'string') return storedXml(expr)
  if (depth >= MAX_CONDITION_EXPR_DEPTH) return EMPTY_EXPRESSION
  const meta = sanitizeTraceMeta({ node_id: expr.node_id, label: expr.label })
  if (!meta) return EMPTY_EXPRESSION
  if (expr.op === 'leaf') {
    return {
      op: 'leaf',
      node_id: meta.node_id,
      expr: storedXml(expr.expr),
      ...(meta.label ? { label: meta.label } : {}),
    }
  }
  if (expr.op === 'not') {
    return {
      op: 'not',
      node_id: meta.node_id,
      item: storedConditionExpr(expr.item, depth + 1),
      ...(meta.label ? { label: meta.label } : {}),
    }
  }
  return {
    op: expr.op,
    node_id: meta.node_id,
    items: expr.items
      .slice(0, MAX_CONDITION_EXPR_ITEMS)
      .map((item) => storedConditionExpr(item, depth + 1)),
    ...(meta.label ? { label: meta.label } : {}),
  }
}

function isEmptyConditionExpr(expr: ConditionExpr): boolean {
  return typeof expr === 'string' && expr === ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** A stored target, `{ value: { <ids> } }` or `{ item: { field | column } }` (DR-0074 decision 8). */
function targetOf(stored: unknown): RuleTarget | null {
  if (!isRecord(stored)) return null
  const item = stored.item
  if (isRecord(item)) {
    if (typeof item.field === 'string') return { item: { field: item.field } }
    if (typeof item.column === 'string')
      return { item: { column: item.column } }
    return null
  }
  if (!isRecord(stored.value)) return null
  const attrs: Record<string, string> = {}
  for (const [name, value] of Object.entries(stored.value)) {
    if (typeof value === 'string') attrs[name] = value
  }
  return Object.keys(attrs).length > 0 ? attrs : null
}

/** A target as it is stored: a value's ids under `value`, an item's field as it is. */
function storedTarget(target: RuleTarget | null): unknown {
  if (target === null) return null
  return 'item' in target ? target : { value: target }
}

function actionOf(stored: unknown): RuleActionDraft | null {
  if (!isRecord(stored)) return null
  const trace = sanitizeTraceMeta(stored.trace)
  const traceField = trace ? { trace } : {}
  if (stored.kind === 'let' && typeof stored.as === 'string') {
    return {
      kind: 'let',
      as: stored.as,
      value: fieldXml(stored.value),
      ...traceField,
    }
  }
  if (stored.kind === 'set' || stored.kind === 'append') {
    return {
      kind: stored.kind,
      target: targetOf(stored.target),
      value: fieldXml(stored.value),
      ...traceField,
    }
  }
  if (stored.kind === 'for_each') {
    return {
      kind: 'for_each',
      list: fieldXml(stored.list),
      item: typeof stored.item === 'string' ? stored.item : 'item',
      actions: actionsOf(stored.then),
      ...traceField,
    }
  }
  if (stored.kind === 'call') {
    return {
      kind: 'call',
      value: fieldXml(stored.value),
      as: typeof stored.as === 'string' ? stored.as : '',
      ...traceField,
    }
  }
  if (stored.kind === 'if') {
    const elseActions = actionsOf(stored.else)
    return {
      kind: 'if',
      condition: fieldConditionExpr(stored.condition),
      actions: actionsOf(stored.then),
      ...(elseActions.length > 0 ? { elseActions } : {}),
      ...traceField,
    }
  }
  if (stored.kind === 'invoke' && typeof stored.function === 'string') {
    return {
      kind: 'invoke',
      function: stored.function,
      ...traceField,
    }
  }
  return null
}

function actionsOf(stored: unknown): RuleActionDraft[] {
  return Array.isArray(stored)
    ? stored
        .map(actionOf)
        .filter((action): action is RuleActionDraft => action !== null)
    : []
}

function normalizedCoord(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < MIN_UI_COORD || value > MAX_UI_COORD) return null
  const rounded = Math.round(value * 10) / 10
  return Object.is(rounded, -0) ? 0 : rounded
}

const utf8Length = (value: string): number =>
  new TextEncoder().encode(value).length

function validFlowKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    !value.includes('\0') &&
    utf8Length(value) <= MAX_UI_NODE_KEY_BYTES
  )
}

/**
 * Sanitizes a persisted Graph-First flow document to the core's exact bounded
 * contract (`DR-0077`, `FR-AUTO-237`). Returns `undefined` if empty or invalid.
 */
export function sanitizeFlowGraph(raw: unknown): StoredFlowGraph | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.v !== FLOW_SCHEMA_VERSION) return undefined
  if (raw.mode !== 'rules' && raw.mode !== 'formula') return undefined
  if (!Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) return undefined

  const nodes: StoredFlowNode[] = []
  const nodeIds = new Set<string>()
  for (const entry of raw.nodes) {
    if (nodes.length >= MAX_FLOW_NODES) break
    if (!isRecord(entry)) continue
    if (!validFlowKey(entry.id) || !validFlowKey(entry.kind)) continue
    if (nodeIds.has(entry.id)) continue
    if (!isRecord(entry.pos)) continue
    const x = normalizedCoord(entry.pos.x)
    const y = normalizedCoord(entry.pos.y)
    if (x === null || y === null) continue
    const parentLoopId =
      entry.parentLoopId === undefined
        ? undefined
        : validFlowKey(entry.parentLoopId) && entry.parentLoopId !== entry.id
          ? entry.parentLoopId
          : null
    if (parentLoopId === null) continue
    const data = isRecord(entry.data) ? entry.data : {}
    nodeIds.add(entry.id)
    nodes.push({
      id: entry.id,
      kind: entry.kind,
      pos: { x, y },
      ...(parentLoopId ? { parentLoopId } : {}),
      data,
    })
  }
  const MAX_NESTING_DEPTH = 6
  const validNodes = nodes.filter((n) => n.kind !== 'for_each')
  const isSubCanvasContainer = (kind: string): boolean =>
    kind === 'map_list' || kind === 'filter_list'
  const mapIds = new Set(
    validNodes.filter((n) => isSubCanvasContainer(n.kind)).map((n) => n.id),
  )
  const parentById = new Map<string, string>()
  for (const n of validNodes) {
    if (n.parentLoopId && mapIds.has(n.parentLoopId)) {
      parentById.set(n.id, n.parentLoopId)
    }
  }
  const hasValidParentChain = (n: StoredFlowNode): boolean => {
    if (!n.parentLoopId) {
      return (
        n.kind !== 'loop_start' &&
        n.kind !== 'loop_end' &&
        n.kind !== 'map_input'
      )
    }
    if (!mapIds.has(n.parentLoopId)) return false
    const seen = new Set<string>([n.id])
    let cur: string | undefined = n.parentLoopId
    let ancestors = 0
    while (cur) {
      if (seen.has(cur) || !mapIds.has(cur)) return false
      seen.add(cur)
      ancestors += 1
      if (isSubCanvasContainer(n.kind) && ancestors >= MAX_NESTING_DEPTH)
        return false
      cur = parentById.get(cur)
    }
    return true
  }
  const cleanNodes = validNodes.filter(hasValidParentChain)
  const cleanNodeIds = new Set(cleanNodes.map((n) => n.id))

  const edges: StoredFlowEdge[] = []
  const edgeIds = new Set<string>()
  for (const entry of raw.edges) {
    if (edges.length >= MAX_FLOW_EDGES) break
    if (!isRecord(entry)) continue
    if (
      !validFlowKey(entry.id) ||
      !validFlowKey(entry.fromNodeId) ||
      !validFlowKey(entry.fromPortId) ||
      !validFlowKey(entry.toNodeId) ||
      !validFlowKey(entry.toPortId)
    ) {
      continue
    }
    if (
      entry.kind !== 'exec' &&
      entry.kind !== 'bool' &&
      entry.kind !== 'data'
    ) {
      continue
    }
    if (edgeIds.has(entry.id)) continue
    if (entry.fromNodeId === entry.toNodeId) continue
    if (!cleanNodeIds.has(entry.fromNodeId) || !cleanNodeIds.has(entry.toNodeId)) continue
    edgeIds.add(entry.id)
    edges.push({
      id: entry.id,
      kind: entry.kind,
      fromNodeId: entry.fromNodeId,
      fromPortId: entry.fromPortId,
      toNodeId: entry.toNodeId,
      toPortId: entry.toPortId,
    })
  }

  const result: StoredFlowGraph = {
    v: FLOW_SCHEMA_VERSION,
    mode: raw.mode,
    nodes: cleanNodes,
    edges,
  }
  if (
    utf8Length(JSON.stringify(result)) + cleanNodes.length * 4 >
    MAX_FLOW_JSON_BYTES
  ) {
    return undefined
  }
  return result
}

/**
 * Sanitizes persisted canvas node coordinates to the core's bounded contract
 * (DR-0076): finite coordinates within `[-100_000, 100_000]`, non-empty keys
 * up to 128 UTF-8 bytes, at most 256 nodes. Returns `undefined` when empty.
 */
export function sanitizeFlowUi(raw: unknown): FlowUi | undefined {
  if (!isRecord(raw) || !isRecord(raw.nodes)) return undefined
  const nodes: Record<string, NodePosition> = {}
  let count = 0
  for (const [key, entry] of Object.entries(raw.nodes)) {
    if (count >= MAX_UI_NODES) break
    if (
      key.trim() === '' ||
      key.includes('\0') ||
      utf8Length(key) > MAX_UI_NODE_KEY_BYTES
    )
      continue
    if (!isRecord(entry)) continue
    const x = normalizedCoord(entry.x)
    const y = normalizedCoord(entry.y)
    if (x === null || y === null) continue
    nodes[key] = { x, y }
    count += 1
  }
  return count > 0 ? { nodes } : undefined
}

/**
 * A stored automation with rules as the editor holds it, including plugin Call
 * actions (DR-0073) and optional visual canvas layout coordinates (DR-0076).
 */
export function rulesDraftFromAutomation(
  id: string,
  automation: Automation,
): RulesDraft {
  const rules = Array.isArray(automation.rules) ? automation.rules : []
  const rawFunctions = Array.isArray(automation.functions)
    ? automation.functions
    : []
  const functions: RuleFunctionDraft[] = rawFunctions
    .filter(isRecord)
    .filter(
      (fn): fn is Record<string, unknown> & { name: string } =>
        typeof fn.name === 'string',
    )
    .map((fn) => ({
      name: fn.name,
      actions: actionsOf(fn.then),
    }))
  const ui = sanitizeFlowUi((automation as { ui?: unknown }).ui)
  const flow = sanitizeFlowGraph((automation as { flow?: unknown }).flow)
  const concurrency = normalizeConcurrencyPolicy(
    (automation as { concurrency?: unknown }).concurrency,
  )
  return {
    id,
    name: automation.name ?? '',
    enabled: automation.enabled !== false,
    ...(concurrency !== 'single' ? { concurrency } : {}),
    rules: rules.filter(isRecord).map((rule) => {
      const triggerNodes = Array.isArray(rule.trigger_nodes)
        ? rule.trigger_nodes
            .map(sanitizeTraceMeta)
            .filter((meta): meta is TraceMeta => meta !== undefined)
        : []
      const conditionNodes = Array.isArray(rule.condition_nodes)
        ? rule.condition_nodes.map((entry) =>
            entry === null ? null : (sanitizeTraceMeta(entry) ?? null),
          )
        : []
      return {
        on: fieldXml(rule.on),
        if: Array.isArray(rule.if)
          ? rule.if.map((cond) => fieldConditionExpr(cond))
          : [],
        actions: actionsOf(rule.then),
        ...(triggerNodes.length > 0 ? { triggerNodes } : {}),
        ...(conditionNodes.length > 0 ? { conditionNodes } : {}),
      }
    }),
    ...(functions.length > 0 ? { functions } : {}),
    ...(ui ? { ui } : {}),
    ...(flow ? { flow } : {}),
  }
}

function storedAction(action: RuleActionDraft): Record<string, unknown> {
  const trace = sanitizeTraceMeta(action.trace)
  const traceField = trace ? { trace } : {}
  if (action.kind === 'let') {
    return {
      kind: 'let',
      as: action.as.trim(),
      value: storedXml(action.value),
      ...traceField,
    }
  }
  if (action.kind === 'for_each') {
    return {
      kind: 'for_each',
      list: storedXml(action.list),
      item: action.item,
      // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0071); a stored rule is no thenable.
      then: action.actions.map(storedAction),
      ...traceField,
    }
  }
  if (action.kind === 'call') {
    const as = action.as.trim()
    return {
      kind: 'call',
      value: storedXml(action.value),
      ...(as === '' ? {} : { as }),
      ...traceField,
    }
  }
  if (action.kind === 'if') {
    const elseStored =
      action.elseActions && action.elseActions.length > 0
        ? action.elseActions.map(storedAction)
        : undefined
    return {
      kind: 'if',
      condition: storedConditionExpr(action.condition),
      // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0078); a stored action is no thenable.
      then: action.actions.map(storedAction),
      ...(elseStored ? { else: elseStored } : {}),
      ...traceField,
    }
  }
  if (action.kind === 'invoke') {
    return {
      kind: 'invoke',
      function: action.function,
      ...traceField,
    }
  }
  return {
    kind: action.kind,
    target: storedTarget(action.target),
    value: storedXml(action.value),
    ...traceField,
  }
}

/**
 * The draft as it is stored (DR-0074 decision 8, DR-0076, DR-0078): only shape
 * 2's own keys (`name`, `enabled`, `rules`, optional `functions`, `ui`, `flow`),
 * as the core refuses any other. A rule with no header is stored with none; an
 * empty condition is left out. A target not yet picked is stored as `null`,
 * which the core refuses with why, by rule.
 */
export function automationFromRulesDraft(draft: RulesDraft): Automation {
  const ui = sanitizeFlowUi(draft.ui)
  const flow = sanitizeFlowGraph(draft.flow)
  const functions =
    draft.functions && draft.functions.length > 0
      ? draft.functions.map((fn) => ({
          name: fn.name,
          // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0078); a stored function is no thenable.
          then: fn.actions.map(storedAction),
        }))
      : undefined
  const concurrency = normalizeConcurrencyPolicy(draft.concurrency)
  const stored = {
    name: draft.name,
    enabled: draft.enabled,
    ...(concurrency !== 'single' ? { concurrency } : {}),
    rules: draft.rules.map((rule) => {
      const triggerNodes = rule.triggerNodes
        ?.map(sanitizeTraceMeta)
        .filter((meta): meta is TraceMeta => meta !== undefined)
      const keptConditions: ConditionExpr[] = []
      const keptConditionNodes: Array<TraceMeta | null> = []
      const hasConditionNodes = Boolean(
        rule.conditionNodes && rule.conditionNodes.length > 0,
      )
      for (let i = 0; i < rule.if.length; i += 1) {
        const condition = rule.if[i]
        if (isEmptyConditionExpr(condition)) continue
        keptConditions.push(storedConditionExpr(condition))
        if (hasConditionNodes) {
          const entry = rule.conditionNodes?.[i] ?? null
          keptConditionNodes.push(
            entry === null ? null : (sanitizeTraceMeta(entry) ?? null),
          )
        }
      }
      const emitConditionNodes =
        hasConditionNodes && keptConditionNodes.some((entry) => entry !== null)
      return {
        ...(rule.on === '' ? {} : { on: rule.on }),
        if: keptConditions,
        // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0071); a stored rule is no thenable.
        then: rule.actions.map(storedAction),
        ...(triggerNodes && triggerNodes.length > 0
          ? { trigger_nodes: triggerNodes }
          : {}),
        ...(emitConditionNodes ? { condition_nodes: keptConditionNodes } : {}),
      }
    }),
    ...(functions ? { functions } : {}),
    ...(ui ? { ui } : {}),
    ...(flow ? { flow } : {}),
  }
  // Shape 2 holds none of shape 1's keys (`context`, `when`, `if`, `then`).
  return stored as unknown as Automation
}

function hasRealEffect(actions: readonly RuleActionDraft[]): boolean {
  return actions.some((action) => action.kind !== 'let')
}

function targeted(
  actions: readonly RuleActionDraft[],
  keptFunctions?: ReadonlySet<string>,
): RuleActionDraft[] {
  return actions.flatMap((action): RuleActionDraft[] => {
    if (action.kind === 'let') return [action]
    if (action.kind === 'for_each')
      return [{ ...action, actions: targeted(action.actions, keptFunctions) }]
    if (action.kind === 'call') return [action]
    if (action.kind === 'invoke') {
      return !keptFunctions || keptFunctions.has(action.function)
        ? [action]
        : []
    }
    if (action.kind === 'if') {
      const nextThen = targeted(action.actions, keptFunctions)
      const nextElse = action.elseActions
        ? targeted(action.elseActions, keptFunctions)
        : []
      const thenKept = hasRealEffect(nextThen) ? nextThen : []
      const elseKept = hasRealEffect(nextElse) ? nextElse : []
      if (thenKept.length === 0 && elseKept.length === 0) return []
      return [
        {
          kind: 'if',
          condition: action.condition,
          actions: thenKept,
          ...(elseKept.length > 0 ? { elseActions: elseKept } : {}),
          ...(action.trace ? { trace: action.trace } : {}),
        },
      ]
    }
    return action.target ? [action] : []
  })
}

/**
 * The draft with every write whose target is not picked yet left out: the
 * core reads no automation holding one, so its values and problems are
 * read from this while the writer is still picking (`untargeted` says
 * where the left-out ones are).
 */
export function withTargetsOnly(draft: RulesDraft): RulesDraft {
  let functions = draft.functions ? [...draft.functions] : []
  const kept = new Set(functions.map((f) => f.name))
  // Iterate to fixpoint so dropping a function whose writes were all untargeted
  // also drops calls to it and any caller that consequently becomes empty.
  let changed = true
  while (changed && functions.length > 0) {
    changed = false
    const nextFns: RuleFunctionDraft[] = []
    for (const fn of functions) {
      const nextActions = targeted(fn.actions, kept)
      if (!hasRealEffect(nextActions)) {
        kept.delete(fn.name)
        changed = true
      } else {
        nextFns.push({ ...fn, actions: nextActions })
      }
    }
    functions = nextFns
  }
  return {
    ...draft,
    rules: draft.rules.map((rule) => ({
      ...rule,
      actions: targeted(rule.actions, kept),
    })),
    ...(functions.length > 0 ? { functions } : { functions: undefined }),
  }
}

/** Each rule's top-level actions holding a write whose target is not picked yet, by rule. */
export function untargeted(
  draft: RulesDraft,
): Array<{ rule: number; index: number }> {
  const fnByName = new Map(
    (draft.functions ?? []).map((fn) => [fn.name, fn] as const),
  )
  const missing = (
    action: RuleActionDraft,
    visitedFns: ReadonlySet<string> = new Set(),
  ): boolean => {
    if (action.kind === 'let') return false
    if (action.kind === 'for_each')
      return action.actions.some((a) => missing(a, visitedFns))
    if (action.kind === 'call') return false
    if (action.kind === 'if') {
      return (
        action.actions.some((a) => missing(a, visitedFns)) ||
        (action.elseActions?.some((a) => missing(a, visitedFns)) ?? false)
      )
    }
    if (action.kind === 'invoke') {
      if (visitedFns.has(action.function)) return false
      const fn = fnByName.get(action.function)
      if (!fn) return false
      const next = new Set(visitedFns)
      next.add(action.function)
      return fn.actions.some((a) => missing(a, next))
    }
    return action.target === null
  }
  return draft.rules.flatMap((rule, ruleIndex) =>
    rule.actions.flatMap((action, index) =>
      missing(action) ? [{ rule: ruleIndex, index }] : [],
    ),
  )
}
