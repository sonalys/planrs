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
  resolveAutomation,
  runAutomation,
  scheduleNextRuns,
  setPluginCatalog,
} from '@/wasm/planrs.js'
import type {
  AutomationTrace,
  Checked,
  Completion,
  DslType,
  RuleRun,
} from '@/lib/models/automations/automations'

/** One property, field, checklist, comment, or poll write returned by `runAutomation(...)`. */
export interface AutomationWrite {
  document?: string
  /** A block of the page whose field `property` is (DR-0066), or target block for append/poll writes. */
  block?: string
  property: string
  value: unknown
  /** When true, appends a new entry object (`{ label, checked }`) to the checklist `block` (`FR-AUTO-238`). */
  append_entry?: boolean
  /** When true, replaces every entry in the checklist `block` (`FR-AUTO-264`). */
  replace_checklist?: boolean
  /** When true, replaces every row in the table `block` (`FR-AUTO-265`). */
  replace_table?: boolean
  /** When true, appends a new comment (`string` or `{ body, reply_to? }`) to the comments `block` (`FR-AUTO-300`). */
  append_comment?: boolean
  /** When true, sets `poll.closed` on the poll `block` (`FR-AUTO-303`). */
  set_poll_closed?: boolean
}

/**
 * Decoded JSON answer returned by `runAutomation(...)` (`DR-0066`, `DR-0096`):
 * includes a bounded {@link AutomationTrace} on every non-`idle` outcome.
 */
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
      trace?: AutomationTrace
    }

export {
  /**
   * FR-AUTO-004–FR-AUTO-008: what an automation watches, reads, and writes,
   * whether it runs offline, its problems, and its listing, as JSON.
   */
  analyzeAutomation,
  /**
   * DR-0063: the automation DSL's language service. `automationFunctions`
   * is its catalog; `checkExpression` types an expression and says what is
   * wrong with it, by position; `completeExpression` says what can be
   * written at a cursor; `runAutomation` runs one against values gathered
   * from several documents, a page's block's field named by `block` (an
   * entry's label read as plain text), with the members its lists hold
   * now and held before the change (DR-0066). All take and return JSON.
   */
  automationFunctions,
  checkExpression,
  completeExpression,
  runAutomation,
  /**
   * DR-0074 package E4a: an automation stored with rules as a device's run
   * gathers its values, its values and WHEN derived from its rules and the
   * handles the device found (`automationHandles` of each document it
   * holds), in the shape of one stored with WHEN, IF, and THEN.
   */
  resolveAutomation,
  /**
   * DR-0074 package P2b: a table row's field name by its column id (`v_col_<id>`).
   */
  automationColumnName,
  /**
   * DR-0074 package P2d (FR-AUTO-222): the pages other than the given one
   * an automation's rules name properties of, each with those properties'
   * generated names (`{ <page>: [<name>, …] }`), which the device resolves
   * from each page's own document.
   */
  automationOtherPages,
  /**
   * FR-AUTO-130, FR-AUTO-134 (DR-0073): the plugins' catalog every check,
   * completion, and analysis reads, as GraphQL `Query.pluginCatalog` gives it.
   */
  setPluginCatalog,
  /**
   * FR-AUTO-070 (DR-0064): the next times a schedule runs after a time, or
   * why it cannot, by the function the server runs it by, offline too.
   */
  scheduleNextRuns,
  /** FR-AUTO-025: when the server runs an automation next, by its function. */
  automationNextRun,
}

// ---------------------------------------------------------------------------
// Expression documents (DR-0074): the field's ProseMirror JSON, the stored
// XML, and the language service in positions, one call per change.
// ---------------------------------------------------------------------------

/** A node of an expression field's ProseMirror JSON (DR-0074 decision 7). */
export interface ExpressionPmNode {
  type: string
  attrs?: Record<string, unknown>
  content?: ExpressionPmNode[]
  text?: string
}

/** Why the field's JSON is not read. */
export interface ExpressionPmError {
  error: 'tooLarge' | 'malformed'
}

/** Each generated name (`v_…`) to the name the writer knows it by. */
export type ExpressionLabels = Record<string, string>

/** Where a caret stands: what `#` and `@` typed there can pick. */
export type ExpressionCaretPlace = 'code' | 'template' | 'text'

/** A value a document reads: its node's attributes and its generated name. */
export interface ExpressionValueRead {
  value: Record<string, string>
  name: string
}

/** What checking a field's document found, every range in positions. */
export interface ExpressionDocumentCheck extends Checked {
  xml: string
  /** The canonical document when it differs from the field's. */
  canonical: ExpressionPmNode | null
  values: ExpressionValueRead[]
}

/** What can be written at a caret, every range in positions. */
export interface ExpressionDocumentCompletions {
  place: ExpressionCaretPlace
  completions: Completion[]
  canonical: ExpressionPmNode | null
}

/** Pasted text read into a document, or why it is not. */
export type ExpressionImport =
  | { xml: string; doc: ExpressionPmNode }
  | { template: null }
  | { error: 'tooLarge' | 'itemName' }
  | { error: 'forbidden'; character: string; at: number; message: string }

/**
 * How a rule reads a field (DR-0074 package P3): as the rule's header, as a
 * formula's body, or as a part of a rule read in the scope its header gives
 * (`on`, the header's stored XML; empty for a rule with no header yet).
 */
export type ExpressionRule =
  | { header: true; page: string; now: number }
  | { formula: true; page: string; now: number }
  | { on: string; page: string; now: number; call?: boolean }

/** The language service's context for one field. */
export interface ExpressionContext {
  /** Each value's generated name to its type. */
  env: Record<string, DslType>
  expected: DslType | null
  /** The For each's item name; empty outside one. */
  item: string
  labels: ExpressionLabels
  /** The rule the field is of; none for a field of no rule. */
  rule?: ExpressionRule | null
}

/** The field's JSON as the stored XML, and the canonical JSON if it differs. */
export function expressionXmlFromPm(
  doc: ExpressionPmNode,
): { xml: string; canonical: ExpressionPmNode | null } | ExpressionPmError {
  return JSON.parse(expressionFromPm(JSON.stringify(doc))) as
    | { xml: string; canonical: ExpressionPmNode | null }
    | ExpressionPmError
}

/** Stored XML as the field's JSON, or why it is not read (FR-AUTO-208). */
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

/** DR-0074 decision 9: the field's document checked; messages use `labels`. */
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

/** DR-0074 decision 7: what can be written at `position`, and where it is. */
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

/**
 * DR-0074 decisions 4 and 7: the Rhai the field's document generates, what
 * copying writes as plain text; null when the core read no document.
 */
export function expressionRhaiOf(
  doc: ExpressionPmNode,
  item: string,
): string | null {
  const answer = JSON.parse(expressionRhai(JSON.stringify(doc), item)) as
    | { rhai: string }
    | { error: string }
  return 'rhai' in answer ? answer.rhai : null
}

/** DR-0074 decision 6: pasted Rhai read into a document (FR-AUTO-209, 220). */
export function importExpressionText(
  text: string,
  item: string,
  template: boolean,
): ExpressionImport {
  return JSON.parse(importExpression(text, item, template)) as ExpressionImport
}
