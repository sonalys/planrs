import init, {
  accentTokensForHue as accentTokensForHueWasm,
  auditThemeContrast as auditThemeContrastWasm,
  compileThemeCss as compileThemeCssWasm,
  contrastRatio as contrastRatioWasm,
  createStarterCustomTheme as createStarterCustomThemeWasm,
  defaultSchemaValue as defaultSchemaValueWasm,
  defaultThemeManifest as defaultThemeManifestWasm,
  defaultThemeTokens as defaultThemeTokensWasm,
  derivedPropertyId,
  documentNameGroup as documentNameGroupWasm,
  effectivePollDeadline as effectivePollDeadlineWasm,
  effectiveSchemaVersionFor as effectiveSchemaVersionForWasm,
  extractThemePreview as extractThemePreviewWasm,
  filterCollectionIndices as filterCollectionIndicesWasm,
  flowCycleNodeIds as flowCycleNodeIdsWasm,
  folderAncestorsChain as folderAncestorsChainWasm,
  fuzzyScoreCandidate as fuzzyScoreCandidateWasm,
  hasCustomDefaultOptions as hasCustomDefaultOptionsWasm,
  highlightQuerySegments as highlightQuerySegmentsWasm,
  initSync,
  isPollClosed as isPollClosedWasm,
  localCredentialVerifier,
  matchesCollectionFilter as matchesCollectionFilterWasm,
  matchesFilterRules as matchesFilterRulesWasm,
  matchesRawFilterRule as matchesRawFilterRuleWasm,
  mergeTwoUpdates,
  mergeUpdatesPacked,
  normalizePollOption as normalizePollOptionWasm,
  normalizeSortName as normalizeSortNameWasm,
  pagesById,
  parseCollectionFilterGroup as parseCollectionFilterGroupWasm,
  parseHueOptionValue as parseHueOptionValueWasm,
  parsePollConfig as parsePollConfigWasm,
  parsePollDeadline as parsePollDeadlineWasm,
  parsePollDeadlineReference as parsePollDeadlineReferenceWasm,
  parseRgba as parseRgbaWasm,
  parseThemeManifestJson as parseThemeManifestJsonWasm,
  pickReadableForeground as pickReadableForegroundWasm,
  pollOptionsFromBlocks as pollOptionsFromBlocksWasm,
  pollTotals as pollTotalsWasm,
  projectPropertyValue as projectPropertyValueWasm,
  propertyValueMatchesSchemaEntry as propertyValueMatchesSchemaEntryWasm,
  resolveDefaultPreview as resolveDefaultPreviewWasm,
  resolveEffectiveScheme as resolveEffectiveSchemeWasm,
  resolveFolderPropertySchema as resolveFolderPropertySchemaWasm,
  resolveInheritedRelations as resolveInheritedRelationsWasm,
  resolveSearchHighlightTerms as resolveSearchHighlightTermsWasm,
  resolveThemeColor as resolveThemeColorWasm,
  resolveWidgetThemeColors as resolveWidgetThemeColorsWasm,
  sanitizeFlowGraph as sanitizeFlowGraphWasm,
  sanitizeFlowUi as sanitizeFlowUiWasm,
  scheduleDstShiftNotice as scheduleDstShiftNoticeWasm,
  scheduleProblem as scheduleProblemWasm,
  skimPropertySchemaVersions as skimPropertySchemaVersionsWasm,
  trimPropertyName,
  updateId,
  validateEnumOptionDraft as validateEnumOptionDraftWasm,
  validateFolderMoveCompatibility as validateFolderMoveCompatibilityWasm,
  validateNewSchemaEntry as validateNewSchemaEntryWasm,
  validateThemeColor as validateThemeColorWasm,
  validateThemeManifest as validateThemeManifestWasm,
  validateThemeTokenValue as validateThemeTokenValueWasm,
  verifyLocalCredential,
  WasmAccessControl,
  WasmCrdtDocument,
  WasmEditorBridge,
  WasmLabelsWatcher,
  WasmYrsDoc,
  WorkspaceCore,
} from '@/wasm/planrs.js'
import { registerWasmBridge } from '@/lib/models/wasmBridge'
import type {
  AccessRelation,
  CoreBlock,
  PagePropertyById,
  PropertySchemaEntry,
  Snapshot,
} from '@/lib/models/types'
import {
  type AutomationTrace,
  type AutomationTraceSummary,
  parseAutomationTraces,
} from '@/lib/models/automations/automations'
import { refreshTriggerCatalog } from './wasmExpressions'

let ready: Promise<void> | null = null
let loaded = false

function installWasmBridge(): void {
  registerWasmBridge({
    folderAncestorsChain: (folderKey) => folderAncestorsChainWasm(folderKey),
    resolveFolderPropertySchema: (folderKey, recordsJson) =>
      resolveFolderPropertySchemaWasm(folderKey, recordsJson),
    effectiveSchemaVersionFor: (folderKey, recordsJson) =>
      Number(effectiveSchemaVersionForWasm(folderKey, recordsJson)),
    defaultSchemaValue: (entryJson) => defaultSchemaValueWasm(entryJson),
    propertyValueMatchesSchemaEntry: (valueJson, entryJson) =>
      propertyValueMatchesSchemaEntryWasm(valueJson, entryJson),
    validateEnumOptionDraft: (raw, existingJson) =>
      validateEnumOptionDraftWasm(raw, existingJson),
    validateNewSchemaEntry: (inputJson) =>
      validateNewSchemaEntryWasm(inputJson),
    validateFolderMoveCompatibility: (inputJson) =>
      validateFolderMoveCompatibilityWasm(inputJson),
    normalizeSortName: (title) => normalizeSortNameWasm(title),
    documentNameGroup: (title) => documentNameGroupWasm(title),
    parseCollectionFilterGroup: (rawJson) =>
      parseCollectionFilterGroupWasm(rawJson),
    matchesCollectionFilter: (docJson, groupJson) =>
      matchesCollectionFilterWasm(docJson, groupJson),
    filterCollectionIndices: (docsJson, groupJson) =>
      filterCollectionIndicesWasm(docsJson, groupJson),
    matchesFilterRules: (docJson, rulesJson, titleOverride) =>
      matchesFilterRulesWasm(docJson, rulesJson, titleOverride),
    matchesRawFilterRule: (rawValueJson, ruleJson) =>
      matchesRawFilterRuleWasm(rawValueJson, ruleJson),
    projectPropertyValue: (rawJson) => projectPropertyValueWasm(rawJson),
    fuzzyScoreCandidate: (query, title, extra) =>
      fuzzyScoreCandidateWasm(query, title, extra),
    resolveSearchHighlightTerms: (inputJson) =>
      resolveSearchHighlightTermsWasm(inputJson),
    highlightQuerySegments: (text, query, extraTermsJson) =>
      highlightQuerySegmentsWasm(text, query, extraTermsJson),
    scheduleProblem: (blockJson, nowMs) =>
      scheduleProblemWasm(blockJson, nowMs),
    scheduleDstShiftNotice: (blockJson, resolvedIso) =>
      scheduleDstShiftNoticeWasm(blockJson, resolvedIso),
    sanitizeFlowGraph: (rawJson) => sanitizeFlowGraphWasm(rawJson),
    sanitizeFlowUi: (rawJson) => sanitizeFlowUiWasm(rawJson),
    flowCycleNodeIds: (nodeIdsJson, edgesJson) =>
      flowCycleNodeIdsWasm(nodeIdsJson, edgesJson),
    parsePollDeadlineReference: (rawJson) =>
      parsePollDeadlineReferenceWasm(rawJson),
    parsePollDeadline: (raw) => parsePollDeadlineWasm(raw),
    parsePollConfig: (rawJson) => parsePollConfigWasm(rawJson),
    normalizePollOption: (blockJson) => normalizePollOptionWasm(blockJson),
    pollOptionsFromBlocks: (blocksJson) =>
      pollOptionsFromBlocksWasm(blocksJson),
    effectivePollDeadline: (pollJson, resolvedDeadline) =>
      effectivePollDeadlineWasm(pollJson, resolvedDeadline),
    isPollClosed: (pollJson, nowMs, resolvedDeadline) =>
      isPollClosedWasm(pollJson, nowMs, resolvedDeadline),
    pollTotals: (optionsJson) => pollTotalsWasm(optionsJson),
    defaultThemeManifest: () => defaultThemeManifestWasm(),
    defaultThemeTokens: (scheme) => defaultThemeTokensWasm(scheme),
    validateThemeTokenValue: (name, value) =>
      validateThemeTokenValueWasm(name, value),
    validateThemeColor: (value) => validateThemeColorWasm(value),
    parseHueOptionValue: (raw) => parseHueOptionValueWasm(raw),
    validateThemeManifest: (manifestJson) =>
      validateThemeManifestWasm(manifestJson),
    extractThemePreview: (manifestJson) =>
      extractThemePreviewWasm(manifestJson),
    parseThemeManifestJson: (raw) => parseThemeManifestJsonWasm(raw),
    parseRgba: (raw) => parseRgbaWasm(raw),
    contrastRatio: (aJson, bJson) => contrastRatioWasm(aJson, bJson),
    pickReadableForeground: (backgroundColor) =>
      pickReadableForegroundWasm(backgroundColor),
    resolveThemeColor: (tokensJson, scheme, name) =>
      resolveThemeColorWasm(tokensJson, scheme, name),
    auditThemeContrast: (manifestJson) => auditThemeContrastWasm(manifestJson),
    accentTokensForHue: (hueDeg, scheme) =>
      accentTokensForHueWasm(hueDeg, scheme),
    resolveEffectiveScheme: (manifestJson, userScheme) =>
      resolveEffectiveSchemeWasm(manifestJson, userScheme),
    compileThemeCss: (manifestJson, userScheme, optionsJson, optionsOnly) =>
      compileThemeCssWasm(manifestJson, userScheme, optionsJson, optionsOnly),
    resolveWidgetThemeColors: (manifestJson, scheme, optionsJson) =>
      resolveWidgetThemeColorsWasm(manifestJson, scheme, optionsJson),
    hasCustomDefaultOptions: (optionsJson) =>
      hasCustomDefaultOptionsWasm(optionsJson),
    resolveDefaultPreview: (optionsJson) =>
      resolveDefaultPreviewWasm(optionsJson),
    createStarterCustomTheme: (baseJson, defaultOptionsJson) =>
      createStarterCustomThemeWasm(baseJson, defaultOptionsJson),
  })
}

export function initWasmBridgeSync(module: BufferSource): void {
  initSync({ module })
  installWasmBridge()
}

export function initWasm(): Promise<void> {
  if (!ready) {
    ready = init().then(() => {
      loaded = true
      installWasmBridge()
      refreshTriggerCatalog()
    })
  }
  return ready
}

export function initWasmSync(module: BufferSource): void {
  if (loaded) return
  initSync({ module })
  loaded = true
  ready = Promise.resolve()
  installWasmBridge()
  refreshTriggerCatalog()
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
  WasmEditorBridge,
  WasmLabelsWatcher,
  WasmYrsDoc,
  WorkspaceCore,
  localCredentialVerifier,
  verifyLocalCredential,
}

export function mergeUpdatesWasm(updates: readonly Uint8Array[]): Uint8Array {
  if (updates.length === 0) return new Uint8Array([0, 0])
  if (updates.length === 1) return updates[0] as Uint8Array
  if (updates.length === 2) {
    return mergeTwoUpdates(updates[0] as Uint8Array, updates[1] as Uint8Array)
  }
  let total = 4 + updates.length * 4
  for (const update of updates) total += update.byteLength
  const packed = new Uint8Array(total)
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength)
  view.setUint32(0, updates.length, true)
  let offset = 4
  for (const update of updates) {
    view.setUint32(offset, update.byteLength, true)
    offset += 4
    packed.set(update, offset)
    offset += update.byteLength
  }
  return mergeUpdatesPacked(packed)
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
  reconcileTriggersJson,
  refreshTriggerCatalog,
  resolveAutomation,
  resolvePollDeadlineJson,
  runAutomation,
  type AutomationWrite,
  type RunAutomationReport,
  scheduleNextOccurrence,
  scheduleNextRuns,
  setPluginCatalog,
  triggerCatalog,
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

export function setPropertySchemaContext(
  document: WasmCrdtDocument,
  folderKey: string | null,
  version: number,
): void {
  if (typeof document.setPropertySchemaContext !== 'function') return
  document.setPropertySchemaContext(folderKey, version)
}

export function propertySchemaVersions(
  document: WasmCrdtDocument,
): Record<string, number> {
  if (typeof document.propertySchemaVersions !== 'function') return {}
  return JSON.parse(document.propertySchemaVersions()) as Record<string, number>
}

export function skimPropertySchemaVersions(
  update: Uint8Array,
): Array<[string, number]> {
  if (!loaded || update.length === 0) return []
  return JSON.parse(skimPropertySchemaVersionsWasm(update)) as Array<
    [string, number]
  >
}

export function validateIncomingUpdateWithSchema(
  document: WasmCrdtDocument,
  update: Uint8Array,
  entries: readonly PropertySchemaEntry[],
): void {
  if (typeof document.validateIncomingUpdateWithSchema !== 'function') return
  document.validateIncomingUpdateWithSchema(update, JSON.stringify(entries))
}

export function reconcilePropertiesWithSchema(
  document: WasmCrdtDocument,
  pageId: string,
  folderKey: string,
  schemaVersion: number,
  entries: readonly PropertySchemaEntry[],
  now: number,
): Uint8Array {
  if (typeof document.reconcilePropertiesWithSchema !== 'function') {
    return new Uint8Array()
  }
  return document.reconcilePropertiesWithSchema(
    pageId,
    folderKey,
    schemaVersion,
    JSON.stringify(entries),
    now,
  )
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
