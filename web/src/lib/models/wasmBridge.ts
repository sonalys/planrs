export interface WasmBridge {
  folderAncestorsChain(folderKey: string): string
  resolveFolderPropertySchema(folderKey: string, recordsJson: string): string
  effectiveSchemaVersionFor(folderKey: string, recordsJson: string): number
  defaultSchemaValue(entryJson: string): string
  propertyValueMatchesSchemaEntry(valueJson: string, entryJson: string): boolean
  validateEnumOptionDraft(raw: string, existingJson: string): string
  validateNewSchemaEntry(inputJson: string): string
  validateFolderMoveCompatibility(inputJson: string): string
  normalizeSortName(title: string): string
  documentNameGroup(title: string): string
  parseCollectionFilterGroup(rawJson: string): string
  matchesCollectionFilter(docJson: string, groupJson: string): boolean
  filterCollectionIndices(docsJson: string, groupJson: string): string
  matchesFilterRules(
    docJson: string,
    rulesJson: string,
    titleOverride?: string,
  ): boolean
  matchesRawFilterRule(rawValueJson: string, ruleJson: string): boolean
  projectPropertyValue(rawJson: string): string
  fuzzyScoreCandidate(query: string, title: string, extra: string): number
  resolveSearchHighlightTerms(inputJson: string): string
  highlightQuerySegments(
    text: string,
    query: string,
    extraTermsJson: string,
  ): string
  scheduleProblem(blockJson: string, nowMs?: number): string | undefined
  scheduleDstShiftNotice(
    blockJson: string,
    resolvedIso?: string,
  ): string | undefined
  sanitizeFlowGraph(rawJson: string): string
  sanitizeFlowUi(rawJson: string): string
  flowCycleNodeIds(nodeIdsJson: string, edgesJson: string): string
  parsePollDeadlineReference(rawJson: string): string
  parsePollDeadline(raw: string): string
  parsePollConfig(rawJson: string): string
  normalizePollOption(blockJson: string): string
  pollOptionsFromBlocks(blocksJson: string): string
  effectivePollDeadline(
    pollJson: string,
    resolvedDeadline?: string,
  ): string | undefined
  isPollClosed(
    pollJson: string,
    nowMs: number,
    resolvedDeadline?: string,
  ): boolean
  pollTotals(optionsJson: string): string
}

let activeBridge: WasmBridge | null = null

export function registerWasmBridge(bridge: WasmBridge): void {
  activeBridge = bridge
}

export function requireWasmBridge(op: string): WasmBridge {
  if (!activeBridge) {
    throw new Error(`WASM bridge is not initialized for ${op}`)
  }
  return activeBridge
}
