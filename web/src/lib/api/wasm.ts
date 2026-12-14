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

export function initWasm(): Promise<void> {
  if (!ready) {
    ready = init().then(() => {
      loaded = true
    })
  }
  return ready
}

export function isWasmLoaded(): boolean {
  return loaded
}

export {
  updateId,
  trimPropertyName,
  derivedPropertyId,
  pagesById,
  WasmAccessControl,
  WasmCrdtDocument,
  WorkspaceCore,
  localCredentialVerifier,
  verifyLocalCredential,
}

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

export function readLabelRichText(
  document: WasmCrdtDocument,
  id: string,
): string | undefined {
  return document.labelRichText(id)
}

function propertyValueJson(value: unknown): string {
  const json: string | undefined = JSON.stringify(value)
  if (json === undefined) {
    throw new TypeError('A property value must be a JSON value')
  }
  return json
}

export function declarePage(document: WasmCrdtDocument, pageId: string): void {
  document.declarePage(pageId)
}

export function readsPropertiesById(document: WasmCrdtDocument): boolean {
  return document.readsPropertiesById()
}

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

export function renameProperty(
  document: WasmCrdtDocument,
  id: string,
  name: string,
): Uint8Array {
  return document.renameProperty(id, name)
}

export function setPropertyValue(
  document: WasmCrdtDocument,
  id: string,
  value: unknown,
): Uint8Array {
  return document.setPropertyValue(id, propertyValueJson(value))
}

export function removePropertyById(
  document: WasmCrdtDocument,
  id: string,
): Uint8Array {
  return document.removePropertyById(id)
}

export function propertiesById(document: WasmCrdtDocument): PagePropertyById[] {
  return JSON.parse(document.propertiesById()) as PagePropertyById[]
}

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

export function normalizeSnapshot(
  raw: Partial<Snapshot> & { properties_by_id?: PagePropertyById[] },
): Snapshot {
  return {
    shape: raw.shape ?? null,
    sections: raw.sections ?? {},
    properties: raw.properties ?? {},
    ...(raw.properties_by_id ? { propertiesById: raw.properties_by_id } : {}),
    blocks: raw.blocks ?? null,
    parents: raw.parents ?? {},
    inside: raw.inside ?? {},
  }
}

export function readBlock(
  document: WasmCrdtDocument,
  id: string,
): CoreBlock | null {
  return JSON.parse(document.block(id)) as CoreBlock | null
}

export function readBlocksInside(
  document: WasmCrdtDocument,
  parent: string,
): CoreBlock[] {
  return JSON.parse(document.blocksInside(parent)) as CoreBlock[]
}

export function setBlockFields(
  document: WasmCrdtDocument,
  id: string,
  fields: Readonly<Record<string, unknown>>,
): Uint8Array {
  return document.setBlockFields(id, JSON.stringify(fields))
}

export interface BlockFieldsUpdate {
  id: string
  fields: Readonly<Record<string, unknown>>
}

export function setBlocksFields(
  document: WasmCrdtDocument,
  updates: readonly BlockFieldsUpdate[],
): Uint8Array {
  return document.setBlocksFields(JSON.stringify(updates))
}

export function readAutomationTraces(
  document: WasmCrdtDocument,
): Record<string, AutomationTraceSummary> {
  return parseAutomationTraces(document.automationTraces())
}

export function recordAutomationTrace(
  document: WasmCrdtDocument,
  automationId: string,
  trace: AutomationTrace,
): Uint8Array {
  return document.recordAutomationTrace(automationId, JSON.stringify(trace))
}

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

export function takeAutomationTracesChanged(
  document: WasmCrdtDocument,
): boolean {
  return document.takeAutomationTracesChanged()
}

export function clearAutomationTraces(document: WasmCrdtDocument): Uint8Array {
  return document.clearAutomationTraces()
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
