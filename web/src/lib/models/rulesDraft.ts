/**
 * An automation stored with rules (DR-0071, DR-0074 stored shape 2) as the
 * rules editor holds it (DR-0074 package P3): each rule's header, its
 * conditions, and its actions, every expression the stored XML of its
 * document. The core reads, checks, and runs what this writes; nothing
 * here derives a value, a trigger, or a type.
 */
import type { Automation } from './automations'

/** The stored XML of an empty expression. */
const EMPTY_EXPRESSION = '<expression v="1"/>'

/** How many rules an automation holds at most (FR-AUTO-151's limit). */
export const MAX_RULES = 16

/**
 * What an action writes to: a value by its node's attributes (ids only), or
 * a field of the For each's item, a checklist entry's by its name or a
 * table row's by its column's id (FR-AUTO-217).
 */
export type RuleTarget =
  | Readonly<Record<string, string>>
  | { item: { field: string } }
  | { item: { column: string } }

/** One action of a rule: a write, or a For each holding actions of its own. */
export type RuleActionDraft =
  | { kind: 'set' | 'append'; target: RuleTarget | null; value: string }
  | { kind: 'for_each'; list: string; item: string; actions: RuleActionDraft[] }

/** One rule: when its header names a change or a time, if every condition holds, its actions run. */
export interface RuleDraft {
  /** The header's stored XML; empty while none is written. */
  on: string
  /** Each condition's stored XML. */
  if: string[]
  /** What it does, stored as `then`. */
  actions: RuleActionDraft[]
}

export interface RulesDraft {
  id: string
  name: string
  enabled: boolean
  rules: RuleDraft[]
}

export function newRule(): RuleDraft {
  return { on: '', if: [], actions: [] }
}

export function newRulesDraft(id: string): RulesDraft {
  return { id, name: '', enabled: true, rules: [newRule()] }
}

export function newAction(kind: RuleActionDraft['kind']): RuleActionDraft {
  return kind === 'for_each'
    ? { kind, list: '', item: 'item', actions: [] }
    : { kind, target: null, value: '' }
}

/** A stored expression as the field holds it: empty for the empty document. */
function fieldXml(stored: unknown): string {
  return typeof stored === 'string' && stored !== EMPTY_EXPRESSION ? stored : ''
}

/** An expression as it is stored: the empty document for an empty field. */
function storedXml(xml: string): string {
  return xml === '' ? EMPTY_EXPRESSION : xml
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
  if (stored.kind === 'set' || stored.kind === 'append') {
    return {
      kind: stored.kind,
      target: targetOf(stored.target),
      value: fieldXml(stored.value),
    }
  }
  if (stored.kind === 'for_each') {
    return {
      kind: 'for_each',
      list: fieldXml(stored.list),
      item: typeof stored.item === 'string' ? stored.item : 'item',
      actions: actionsOf(stored.then),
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

/**
 * A stored automation with rules as the editor holds it. A plugin's Call
 * action is not edited here yet: none is written by any editor until it is.
 */
export function rulesDraftFromAutomation(
  id: string,
  automation: Automation,
): RulesDraft {
  const rules = Array.isArray(automation.rules) ? automation.rules : []
  return {
    id,
    name: automation.name ?? '',
    enabled: automation.enabled !== false,
    rules: rules.filter(isRecord).map((rule) => ({
      on: fieldXml(rule.on),
      if: Array.isArray(rule.if) ? rule.if.map(fieldXml) : [],
      actions: actionsOf(rule.then),
    })),
  }
}

function storedAction(action: RuleActionDraft): Record<string, unknown> {
  if (action.kind === 'for_each') {
    return {
      kind: 'for_each',
      list: storedXml(action.list),
      item: action.item,
      // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0071); a stored rule is no thenable.
      then: action.actions.map(storedAction),
    }
  }
  return {
    kind: action.kind,
    target: storedTarget(action.target),
    value: storedXml(action.value),
  }
}

/**
 * The draft as it is stored (DR-0074 decision 8): only shape 2's own keys,
 * as the core refuses any other. A rule with no header is stored with none;
 * an empty condition is left out. A target not yet picked is stored as
 * `null`, which the core refuses with why, by rule.
 */
export function automationFromRulesDraft(draft: RulesDraft): Automation {
  const stored = {
    name: draft.name,
    enabled: draft.enabled,
    rules: draft.rules.map((rule) => ({
      ...(rule.on === '' ? {} : { on: rule.on }),
      if: rule.if.filter((condition) => condition !== '').map(storedXml),
      // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0071); a stored rule is no thenable.
      then: rule.actions.map(storedAction),
    })),
  }
  // Shape 2 holds none of shape 1's keys (`context`, `when`, `if`, `then`).
  return stored as unknown as Automation
}

function targeted(actions: readonly RuleActionDraft[]): RuleActionDraft[] {
  return actions.flatMap((action): RuleActionDraft[] => {
    if (action.kind === 'for_each')
      return [{ ...action, actions: targeted(action.actions) }]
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
  return {
    ...draft,
    rules: draft.rules.map((rule) => ({
      ...rule,
      actions: targeted(rule.actions),
    })),
  }
}

/** Each rule's top-level actions holding a write whose target is not picked yet, by rule. */
export function untargeted(
  draft: RulesDraft,
): Array<{ rule: number; index: number }> {
  const missing = (action: RuleActionDraft): boolean =>
    action.kind === 'for_each'
      ? action.actions.some(missing)
      : action.target === null
  return draft.rules.flatMap((rule, ruleIndex) =>
    rule.actions.flatMap((action, index) =>
      missing(action) ? [{ rule: ruleIndex, index }] : [],
    ),
  )
}
