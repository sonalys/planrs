import init, {
  derivedPropertyId,
  localCredentialVerifier,
  pagesById,
  resolveInheritedRelations as resolveInheritedRelationsWasm,
  trimPropertyName,
  updateId,
  verifyLocalCredential,
  WasmAccessControl,
  WasmCrdtDocument,
  WorkspaceCore,
} from '@/wasm/planrs.js'
import type {
  AccessRelation,
  CoreBlock,
  PagePropertyById,
  Snapshot,
} from '@/lib/models/types'
import {
  type AutomationTrace,
  type AutomationTraceSummary,
  parseAutomationTraces,
} from '@/lib/models/automations/automations'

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

/**
 * Stateless `planrs_auth::resolve_inherited_relations` binding for offline
 * sharing dialogs (`FR-REL-017`, DR-0103).
 */
export async function resolveInheritedRelations(
  chain: readonly string[],
  folderRelations: readonly AccessRelation[],
  systemRelations: readonly AccessRelation[],
): Promise<AccessRelation[]> {
  await initWasm()
  return JSON.parse(
    resolveInheritedRelationsWasm(
      JSON.stringify(chain),
      JSON.stringify(folderRelations),
      JSON.stringify(systemRelations),
    ),
  ) as AccessRelation[]
}

export {
  conformRichText,
  isCanonicalV1,
  parseRichText,
  richTextFromPm,
  richTextNames,
  richTextPlain,
  richTextToPm,
  serializeRichText,
  type RichTextLimits,
  type RichTextNode,
  type RichTextScope,
} from './wasmRichText'

export {
  analyzeAutomation,
  automationColumnName,
  automationFunctions,
  automationNextRun,
  automationOtherPages,
  checkExpression,
  checkExpressionDoc,
  completeExpression,
  completeExpressionDoc,
  expressionPmFromXml,
  expressionRhaiOf,
  expressionXmlFromPm,
  importExpressionText,
  resolveAutomation,
  runAutomation,
  type AutomationWrite,
  type RunAutomationReport,
  scheduleNextRuns,
  setPluginCatalog,
  type ExpressionCaretPlace,
  type ExpressionContext,
  type ExpressionDocumentCheck,
  type ExpressionDocumentCompletions,
  type ExpressionImport,
  type ExpressionLabels,
  type ExpressionPmError,
  type ExpressionPmNode,
  type ExpressionRule,
  type ExpressionValueRead,
} from './wasmExpressions'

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
 * DR-0096 (`FR-AUTO-284`, `FR-AUTO-287`): reads the projected automation trace
 * summaries (`{ [automationId]: AutomationTraceSummary }`) from
 * `map:automation-traces`.
 */
export function readAutomationTraces(
  document: WasmCrdtDocument,
): Record<string, AutomationTraceSummary> {
  return parseAutomationTraces(document.automationTraces())
}

/**
 * DR-0096 (`FR-AUTO-284`, `FR-AUTO-286`): records one bounded execution trace
 * into `map:automation-traces` and prunes older entries beyond 10 without
 * triggering automations.
 */
export function recordAutomationTrace(
  document: WasmCrdtDocument,
  automationId: string,
  trace: AutomationTrace,
): Uint8Array {
  return document.recordAutomationTrace(automationId, JSON.stringify(trace))
}

/**
 * DR-0096 (`FR-AUTO-286`): applies `writes` and records `trace` for
 * `automationId` atomically in a single CRDT update without triggering
 * automations. Throws without recording a trace if any write fails.
 */
export function applyAutomationWritesWithTrace(
  document: WasmCrdtDocument,
  writes: readonly unknown[],
  automationId: string,
  trace: AutomationTrace,
): Uint8Array {
  return document.applyAutomationWritesWithTrace(
    JSON.stringify(writes),
    automationId,
    JSON.stringify(trace),
  )
}

/**
 * DR-0096 (`NFR-AUTO-004`): whether `map:automation-traces` changed since the
 * last check (clearing the flag).
 */
export function takeAutomationTracesChanged(
  document: WasmCrdtDocument,
): boolean {
  return document.takeAutomationTracesChanged()
}

/**
 * DR-0096 (`FR-AUTO-285`): removes every entry in `map:automation-traces`
 * (for cloned pages), returning an empty update when already empty.
 */
export function clearAutomationTraces(document: WasmCrdtDocument): Uint8Array {
  return document.clearAutomationTraces()
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
