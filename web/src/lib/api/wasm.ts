import init, {
  analyzeAutomation,
  automationColumnName,
  automationOtherPages,
  automationTableValues,
  automationFunctions,
  automationNextRun,
  checkExpression,
  checkExpressionDocument,
  checkRuleExpressionDocument,
  completeExpression,
  completeExpressionDocument,
  completeRuleExpressionDocument,
  derivedPropertyId,
  expressionFromPm,
  expressionRhai,
  expressionToPm,
  importExpression,
  labelsInRoot as wasmLabelsInRoot,
  pagesById,
  richTextConform,
  richTextFromPmJson,
  richTextIsCanonicalV1,
  richTextNames as wasmRichTextNames,
  richTextParse,
  richTextPlain as wasmRichTextPlain,
  richTextSerialize,
  richTextToPmJson,
  resolveAutomation,
  runAutomation,
  scheduleNextRuns,
  setLabelsInRootForTests as wasmSetLabelsInRootForTests,
  setPluginCatalog,
  trimPropertyName,
  updateId,
  WasmAccessControl,
  WasmCrdtDocument,
  WorkspaceCore,
  localCredentialVerifier,
  verifyLocalCredential,
} from '@/wasm/planrs.js'
import type {
  CoreBlock,
  PagePropertyById,
  Snapshot,
} from '@/lib/models/types'
import type {
  Checked,
  Completion,
  DslType,
} from '@/lib/models/automations'

let ready: Promise<void> | null = null
let loaded = false

/** Loads the wasm-bindgen module once; safe to call from every consumer. */
export function initWasm(): Promise<void> {
  if (!ready) {
    ready = init().then(() => {
      loaded = true
    })
  }
  return ready
}

/** Whether the module is loaded, so its classes can be used synchronously. */
export function isWasmLoaded(): boolean {
  return loaded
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
   * DR-0074 package P2b: the table values an automation's rules name, by
   * their generated names (`[{ value, name }]`), which the device resolves
   * and stores beside the rules; and a row's field's name by its column.
   */
  automationTableValues,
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
   * completion, and analysis reads, as `GET /api/plugins/catalog` gives it.
   */
  setPluginCatalog,
  /**
   * FR-AUTO-070 (DR-0064): the next times a schedule runs after a time, or
   * why it cannot, by the function the server runs it by, offline too.
   */
  scheduleNextRuns,
  /** FR-AUTO-025: when the server runs an automation next, by its function. */
  automationNextRun,
  /**
   * FR-COLLAB-018: the id the server names an update by in its answer,
   * computed from the update's bytes by the same Rust code.
   */
  updateId,
  /**
   * DR-0068 (l): a property name trimmed as the core trims it (White_Space
   * and U+FEFF, never normalized), and the id a create of a name on a page
   * derives.
   */
  trimPropertyName,
  derivedPropertyId,
  /**
   * DR-0068 6a-3b: whether a page's document is declared the page it is,
   * so a page the browser builds is written as the server will read it;
   * the core's `PAGES_BY_ID`, off until 6a-3c.
   */
  pagesById,
  WasmAccessControl,
  WasmCrdtDocument,
  WorkspaceCore,
  localCredentialVerifier,
  verifyLocalCredential,
}


/** A test's override of `labelsInRoot`, or null for the core's switch. */
let labelsInRootOverride: boolean | null = null

/**
 * DR-0068 5d-1: whether entries' labels live in `text:labels`: the core's
 * `LABELS_IN_ROOT`, off until 5d-2, or a test's override. While it holds, a
 * label editor binds its label's `doc`, saves nothing on blur, and the
 * page's history holds the labels root; while it does not, labels are
 * edited as before. False until the module is loaded.
 */
export function labelsInRoot(): boolean {
  if (labelsInRootOverride !== null) return labelsInRootOverride
  return loaded && wasmLabelsInRoot()
}

/**
 * Tests only: turn the switch on, in the core too (its writers of labels),
 * or back to the core's value with `null`. Call it once the module is
 * loaded.
 */
export function setLabelsInRootForTests(on: boolean | null): void {
  labelsInRootOverride = on
  wasmSetLabelsInRootForTests(on === true)
}

/**
 * DR-0068 5d-1: the entry `id`'s label in `text:labels` as its XML text form
 * (`<rich-text v="1">…`), what an add hands back to put the label back with
 * its formatting (`NewPageBlock.label`); undefined when the root holds no
 * label naming it.
 */
export function readLabelRichText(
  document: WasmCrdtDocument,
  id: string,
): string | undefined {
  return document.labelRichText(id)
}

/**
 * FR-CHECK-081 (DR-0068 5d-1): writes the shown entry `id`'s label into
 * `text:labels` (made when it has none) and removes its `label` field, in
 * one update: `label` is the XML text form when `rich`, plain text
 * otherwise, and only what differs is written. The update is empty when the
 * entry is not shown; throws while `labelsInRoot()` does not hold, or when
 * the label holds what the format does not list (nothing written).
 */
export function writeEntryLabel(
  document: WasmCrdtDocument,
  id: string,
  label: string,
  rich: boolean,
): Uint8Array {
  return document.writeEntryLabel(id, label, rich)
}

/**
 * A property's value as the JSON text the core takes; `undefined`, a
 * function, or a symbol, which JSON cannot spell, is refused here rather
 * than handed to the core as no text.
 */
function propertyValueJson(value: unknown): string {
  const json: string | undefined = JSON.stringify(value)
  if (json === undefined) {
    throw new TypeError('A property value must be a JSON value')
  }
  return json
}

/**
 * DR-0068 (l): declares the document the page `pageId`. While it holds no
 * `source`, the core reads its properties through the projection by name
 * and writes its user properties by id; `setProperty` then refuses any
 * name but `title`, `source`, and `path`. Writes nothing.
 */
export function declarePage(document: WasmCrdtDocument, pageId: string): void {
  document.declarePage(pageId)
}

/**
 * DR-0068 (l): whether the document's user properties are written by id:
 * it was declared a page and holds no `source` (a table row keeps its
 * properties by name, FR-PROP-101).
 */
export function readsPropertiesById(document: WasmCrdtDocument): boolean {
  return document.readsPropertiesById()
}

/**
 * DR-0068 (l), FR-PROP-100: creates the property `name` on the page
 * `pageId` holding `value`, created at `now` (`Date.now()`): its id and the
 * update that writes it. Throws for an empty, a reserved, or a shown name.
 */
export function createProperty(
  document: WasmCrdtDocument,
  pageId: string,
  name: string,
  value: unknown,
  now: number,
): { id: string; update: Uint8Array } {
  const created = document.createProperty(
    pageId,
    name,
    propertyValueJson(value),
    now,
  )
  try {
    return { id: created.id, update: created.update }
  } finally {
    created.free()
  }
}

/** DR-0068 (l), FR-PROP-088: renames the property `id`; its update. */
export function renameProperty(
  document: WasmCrdtDocument,
  id: string,
  name: string,
): Uint8Array {
  return document.renameProperty(id, name)
}

/** DR-0068 (l): writes the value of the property `id`; its update. */
export function setPropertyValue(
  document: WasmCrdtDocument,
  id: string,
  value: unknown,
): Uint8Array {
  return document.setPropertyValue(id, propertyValueJson(value))
}

/**
 * DR-0068 (l), FR-PROP-098: removes the property `id`, leaving a
 * tombstone that keeps its id taken; its update.
 */
export function removePropertyById(
  document: WasmCrdtDocument,
  id: string,
): Uint8Array {
  return document.removePropertyById(id)
}

/** DR-0068 (l): the page's properties by id, oldest first, in one call. */
export function propertiesById(
  document: WasmCrdtDocument,
): PagePropertyById[] {
  return JSON.parse(document.propertiesById()) as PagePropertyById[]
}

/**
 * DR-0068 (l), FR-PROP-094, FR-PROP-099: the page's properties by name:
 * the system keys, and each name mapped to the oldest property carrying it.
 */
export function projectPropertiesByName(
  document: WasmCrdtDocument,
): Record<string, unknown> {
  return JSON.parse(document.projectPropertiesByName()) as Record<
    string,
    unknown
  >
}

export function parseSnapshot(document: WasmCrdtDocument): Snapshot {
  return normalizeSnapshot(JSON.parse(document.snapshot()) as Partial<Snapshot>)
}

/**
 * Normalizes a raw snapshot so callers always get the current shape and can
 * ignore caches written by older builds.
 */
export function normalizeSnapshot(
  raw: Partial<Snapshot> & { properties_by_id?: PagePropertyById[] },
): Snapshot {
  return {
    shape: raw.shape ?? null,
    sections: raw.sections ?? {},
    properties: raw.properties ?? {},
    // DR-0068 (l): the core lists a page's properties by id only when it
    // reads them so, and has some.
    ...(raw.properties_by_id ? { propertiesById: raw.properties_by_id } : {}),
    blocks: raw.blocks ?? null,
    parents: raw.parents ?? {},
    inside: raw.inside ?? {},
  }
}

/**
 * FR-COLLAB-034: the block `id` read whole by the core (its fields, and
 * `parent` when it lies inside another block), or null when the document
 * does not show it.
 */
export function readBlock(
  document: WasmCrdtDocument,
  id: string,
): CoreBlock | null {
  return JSON.parse(document.block(id)) as CoreBlock | null
}

/**
 * FR-COLLAB-035: the blocks the document shows inside the block `parent`
 * (a checklist's entries), in display order, each read whole.
 */
export function readBlocksInside(
  document: WasmCrdtDocument,
  parent: string,
): CoreBlock[] {
  return JSON.parse(document.blocksInside(parent)) as CoreBlock[]
}

/**
 * FR-COLLAB-033: sets fields of the block `id` one by one (`null` removes
 * one), so a change someone else makes to another field, or to the block,
 * stays. Returns the update the core made, which is empty when the document
 * does not show the block or already holds these values; throws when a name
 * is no field of the block's type or a value is not of the field's kind.
 */
export function setBlockFields(
  document: WasmCrdtDocument,
  id: string,
  fields: Readonly<Record<string, unknown>>,
): Uint8Array {
  return document.setBlockFields(id, JSON.stringify(fields))
}

/** One block's field updates for {@link setBlocksFields} (FR-COLLAB-084). */
export interface BlockFieldsUpdate {
  id: string
  fields: Readonly<Record<string, unknown>>
}

/**
 * FR-COLLAB-084: sets fields across several shown blocks in one update
 * (`null` removes a field). Every field write is validated before anything is
 * written; unshown blocks are skipped.
 */
export function setBlocksFields(
  document: WasmCrdtDocument,
  updates: readonly BlockFieldsUpdate[],
): Uint8Array {
  return document.setBlocksFields(JSON.stringify(updates))
}

/**
 * DR-0068: a rich-text value's tree as stored, as its JSON spells it: an
 * element with its attributes and children, or a Yjs text, its runs each
 * with its marks.
 */
export type RichTextNode =
  | {
      element: string
      attrs?: Record<string, unknown>
      children?: RichTextNode[]
    }
  | { text: { insert: string; attributes?: Record<string, unknown> }[] }

/**
 * DR-0068 (b): what holds a value, and so how deep it may nest: nothing (a
 * root's own tree), a body's `section`, or a label's `doc` (the keys of
 * `names.json`'s `depth`).
 */
export type RichTextLimits = 'root' | 'body' | 'label'

/** DR-0068 (b): where a tree lies: a value, a body root, or a labels root. */
export type RichTextScope = 'value' | 'body' | 'labels'

/** Why a tree's JSON text is not read: not a tree, or nested too deep. */
type RichTextTreeError = { error: 'malformed' | 'tooDeep' }

/** A node of the editor's ProseMirror JSON, with the format's names. */
type RichTextPmNode = {
  type: string
  attrs?: Record<string, unknown>
  content?: RichTextPmNode[]
  text?: string
  marks?: { type: string; attrs?: Record<string, unknown> }[]
}

/** DR-0068 (i): an attribute as `names.json` lists it. */
type RichTextAttribute = {
  type: string
  default: unknown
  required: boolean
  alwaysStored: boolean
  [constraint: string]: unknown
}

/** DR-0068 (i): the vocabulary, as `names.json` freezes it. */
type RichTextNames = {
  elements: Record<
    string,
    {
      kind: string
      holds: string
      attributes: Record<string, RichTextAttribute>
    }
  >
  marks: Record<
    string,
    { keys: Record<string, { type: string; [constraint: string]: unknown }> }
  >
  markOrder: string[]
  excludes: Record<string, string>
  [key: string]: unknown
}

/*
 * DR-0068 (b): the rich-text format, read and written by the core's one
 * implementation (the crate `planrs-richtext`) through WASM; there is no
 * TypeScript parser or serializer. Each wrapper is one call into the core
 * per string, tree, or document, never per node. A tree goes in as its JSON
 * text (`JSON.stringify` of a `RichTextNode[]`), read by the core's bounded
 * reader; what a member hands is answered, never thrown: only a name of no
 * limits or scope throws.
 */

/**
 * What a string a writer hands reads as under `limits`: rich text when it is
 * a `<rich-text v="1">` document, literal text otherwise (its text and the
 * value a writer stores for it), or refused, nothing to be stored, when it
 * is past the size limit or the mark budget.
 */
export function parseRichText(
  input: string,
  limits: RichTextLimits,
):
  | { kind: 'richText'; tree: RichTextNode[] }
  | { kind: 'literal'; text: string; tree: RichTextNode[] }
  | { kind: 'refused' } {
  return JSON.parse(richTextParse(input, limits)) as
    | { kind: 'richText'; tree: RichTextNode[] }
    | { kind: 'literal'; text: string; tree: RichTextNode[] }
    | { kind: 'refused' }
}

/** A tree's XML text form: canonical when the tree is. */
export function serializeRichText(
  tree: string,
): { xml: string } | RichTextTreeError {
  return JSON.parse(richTextSerialize(tree)) as
    | { xml: string }
    | RichTextTreeError
}

/** What a tree reads as in the format, as the core writes it: canonical. */
export function conformRichText(
  tree: string,
): { tree: RichTextNode[] } | RichTextTreeError {
  return JSON.parse(richTextConform(tree)) as
    | { tree: RichTextNode[] }
    | RichTextTreeError
}

/**
 * Whether a tree lying where `scope` says is the format, version 1,
 * exactly; one that is not read, or holds an embed, is not.
 */
export function isCanonicalV1(tree: string, scope: RichTextScope): boolean {
  return richTextIsCanonicalV1(tree, scope)
}

/** A tree's plain text, a line break between blocks and at each `br`. */
export function richTextPlain(
  tree: string,
): { text: string } | RichTextTreeError {
  return JSON.parse(wasmRichTextPlain(tree)) as
    | { text: string }
    | RichTextTreeError
}

/**
 * A tree's ProseMirror JSON: what it reads as, every attribute an element
 * declares present, with the format's names.
 */
export function richTextToPm(
  tree: string,
): { doc: RichTextPmNode } | RichTextTreeError {
  return JSON.parse(richTextToPmJson(tree)) as
    | { doc: RichTextPmNode }
    | RichTextTreeError
}

/**
 * ProseMirror JSON text read as a tree under `limits`, as its XML spelling
 * reads, or why it is not.
 */
export function richTextFromPm(
  json: string,
  limits: RichTextLimits,
): { tree: RichTextNode[] } | { error: 'malformed' | 'tooDeep' | 'tooLarge' } {
  return JSON.parse(richTextFromPmJson(json, limits)) as
    | { tree: RichTextNode[] }
    | { error: 'malformed' | 'tooDeep' | 'tooLarge' }
}

/** DR-0068 (i): the vocabulary, as `names.json` freezes it. */
export function richTextNames(): RichTextNames {
  return JSON.parse(wasmRichTextNames()) as RichTextNames
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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
export function expressionRhaiOf(doc: ExpressionPmNode, item: string): string | null {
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
