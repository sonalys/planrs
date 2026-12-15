import {
  analyzeAutomation,
  automationColumnName,
  automationFunctions,
  automationNextRun,
  automationOtherPages,
  checkExpression,
  checkExpressionDocument,
  checkRuleExpressionDocument,
  completeExpression,
  completeExpressionDocument,
  completeRuleExpressionDocument,
  expressionFromPm,
  expressionRhai,
  expressionToPm,
  importExpression,
  reconcileTriggersJson,
  resolveAutomation,
  resolvePollDeadlineJson,
  runAutomation,
  scheduleNextOccurrence,
  scheduleNextRuns,
  setPluginCatalog as setPluginCatalogWasm,
  triggerCatalog as triggerCatalogWasm,
} from '@/wasm/planrs.js'
import type {
  AutomationTrace,
  Checked,
  Completion,
  DslType,
  EmittedNotification,
  RuleRun,
} from '@/lib/models/automations/automations'
import {
  type TriggerCatalog,
  setTriggerCatalog,
} from '@/lib/models/automations/triggerCatalog'

export interface AutomationWrite {
  document?: string

  block?: string
  property: string
  value: unknown

  append_entry?: boolean

  replace_checklist?: boolean

  replace_table?: boolean

  append_comment?: boolean

  set_poll_closed?: boolean

  append_recurring_task?: boolean
}

export type RunAutomationReport =
  | { outcome: 'idle' }
  | { outcome: 'ran'; writes: AutomationWrite[]; trace?: AutomationTrace }
  | { outcome: 'skipped'; condition: number; trace?: AutomationTrace }
  | {
      outcome: 'failed'
      problems: Array<{ message: string }>
      trace?: AutomationTrace
    }
  | {
      outcome: 'rules'
      rules: RuleRun[]
      writes: AutomationWrite[]
      notifications?: EmittedNotification[]
      trace?: AutomationTrace
    }

export function refreshTriggerCatalog(): TriggerCatalog {
  const parsed = JSON.parse(triggerCatalogWasm()) as TriggerCatalog
  setTriggerCatalog(parsed)
  return parsed
}

export function setPluginCatalog(catalogJson: string): void {
  setPluginCatalogWasm(catalogJson)
  refreshTriggerCatalog()
}

export function triggerCatalog(): TriggerCatalog {
  return refreshTriggerCatalog()
}

export {
  analyzeAutomation,
  automationFunctions,
  checkExpression,
  completeExpression,
  runAutomation,
  resolveAutomation,
  automationColumnName,
  automationOtherPages,
  scheduleNextOccurrence,
  scheduleNextRuns,
  automationNextRun,
  reconcileTriggersJson,
  resolvePollDeadlineJson,
}

export interface ExpressionPmNode {
  type: string
  attrs?: Record<string, unknown>
  content?: ExpressionPmNode[]
  text?: string
}

export interface ExpressionPmError {
  error: 'tooLarge' | 'malformed'
}

export type ExpressionLabels = Record<string, string>

export type ExpressionCaretPlace = 'code' | 'template' | 'text'

export interface ExpressionValueRead {
  value: Record<string, string>
  name: string
}

export interface ExpressionDocumentCheck extends Checked {
  xml: string

  canonical: ExpressionPmNode | null
  values: ExpressionValueRead[]
}

export interface ExpressionDocumentCompletions {
  place: ExpressionCaretPlace
  completions: Completion[]
  canonical: ExpressionPmNode | null
}

export type ExpressionImport =
  | { xml: string; doc: ExpressionPmNode }
  | { template: null }
  | { error: 'tooLarge' | 'itemName' }
  | { error: 'forbidden'; character: string; at: number; message: string }

export type ExpressionRule =
  | { header: true; page: string; now: number }
  | { formula: true; page: string; now: number }
  | { on: string; page: string; now: number; call?: boolean }

export interface ExpressionContext {
  env: Record<string, DslType>
  expected: DslType | null

  item: string
  labels: ExpressionLabels

  rule?: ExpressionRule | null
}

export function expressionXmlFromPm(
  doc: ExpressionPmNode,
): { xml: string; canonical: ExpressionPmNode | null } | ExpressionPmError {
  return JSON.parse(expressionFromPm(JSON.stringify(doc))) as
    | { xml: string; canonical: ExpressionPmNode | null }
    | ExpressionPmError
}

export function expressionPmFromXml(
  xml: string,
):
  | { doc: ExpressionPmNode }
  | { error: 'tooLarge' }
  | { error: 'newer' | 'damaged'; wording: string } {
  return JSON.parse(expressionToPm(xml)) as
    | { doc: ExpressionPmNode }
    | { error: 'tooLarge' }
    | { error: 'newer' | 'damaged'; wording: string }
}

export function checkExpressionDoc(
  doc: ExpressionPmNode,
  context: ExpressionContext,
): ExpressionDocumentCheck | ExpressionPmError | { error: 'itemName' } {
  const args = [
    JSON.stringify(doc),
    JSON.stringify(context.env),
    JSON.stringify(context.expected),
    context.item,
    JSON.stringify(context.labels),
  ] as const
  return JSON.parse(
    context.rule
      ? checkRuleExpressionDocument(...args, JSON.stringify(context.rule))
      : checkExpressionDocument(...args),
  ) as ExpressionDocumentCheck | ExpressionPmError | { error: 'itemName' }
}

export function completeExpressionDoc(
  doc: ExpressionPmNode,
  position: number,
  context: ExpressionContext,
): ExpressionDocumentCompletions | ExpressionPmError | { error: 'itemName' } {
  const args = [
    JSON.stringify(doc),
    position,
    JSON.stringify(context.env),
    JSON.stringify(context.expected),
    context.item,
    JSON.stringify(context.labels),
  ] as const
  return JSON.parse(
    context.rule
      ? completeRuleExpressionDocument(...args, JSON.stringify(context.rule))
      : completeExpressionDocument(...args),
  ) as ExpressionDocumentCompletions | ExpressionPmError | { error: 'itemName' }
}

export function expressionRhaiOf(
  doc: ExpressionPmNode,
  item: string,
): string | null {
  const answer = JSON.parse(expressionRhai(JSON.stringify(doc), item)) as
    | { rhai: string }
    | { error: string }
  return 'rhai' in answer ? answer.rhai : null
}

export function importExpressionText(
  text: string,
  item: string,
  template: boolean,
): ExpressionImport {
  return JSON.parse(importExpression(text, item, template)) as ExpressionImport
}
