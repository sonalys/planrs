/* tslint:disable */
/* eslint-disable */

export class CreatedProperty {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    readonly id: string;
    readonly update: Uint8Array;
}

export class WasmAccessControl {
    free(): void;
    [Symbol.dispose](): void;
    canCreateFolder(key: string): boolean;
    canManageFolders(): boolean;
    canManageUsers(): boolean;
    canReadDocumentById(id: string): boolean;
    canReadDocument(document_json: string): boolean;
    canReadFolder(key: string): boolean;
    canShare(): boolean;
    canWriteDocumentById(id: string): boolean;
    canWriteDocument(document_json: string): boolean;
    canWriteFolder(key: string): boolean;
    hasDocument(id: string): boolean;
    isAdmin(): boolean;
    isDocumentOwnerById(id: string): boolean;
    isDocumentOwner(document_json: string): boolean;
    isFolderOwner(key: string): boolean;
    constructor(groups_json: string, relations_json: string, documents_json: string);
}

export class WasmCrdtDocument {
    free(): void;
    [Symbol.dispose](): void;
    addBlock(value_json: string, before?: string | null, parent?: string | null): Uint8Array;
    addBlocks(blocks_json: string): Uint8Array;
    applyAutomationWritesWithTrace(writes_json: string, automation_id: string, trace_json: string): Uint8Array;
    applyAutomationWrites(writes_json: string): Uint8Array;
    applyEditorBlockOps(ops_json: string, as_editor_origin: boolean): Uint8Array;
    applyUpdate(update: Uint8Array | number[]): void;
    automationConflicts(id: string, value_json: string): string;
    automationHandles(value_json: string, _this: string, page: string): string;
    automationTraces(): string;
    automations(): string;
    block(id: string): string;
    blocksInside(parent: string): string;
    bodySectionContent(section_id: string): string;
    claimSeedToken(section_key: string, token: string): Uint8Array;
    commenters(): string;
    commitLocalBridgeEdit(): Uint8Array;
    createEditorBridge(root_name: string, include_page_blocks?: boolean | null): WasmEditorBridge;
    createLabelBridge(label_id: string): WasmEditorBridge;
    createLabelsWatcher(): WasmLabelsWatcher;
    createProperty(page_id: string, name: string, value_json: string, now: number): CreatedProperty;
    declarePage(page_id: string): void;
    decodeLabelRelativePosition(label_id: string, encoded: Uint8Array | number[]): string;
    defineShape(name: string, sections_json: string): Uint8Array;
    deriveTriggersJson(ctx_json: string): string;
    encodeLabelRelativePosition(label_id: string, path: Uint32Array | number[], offset_utf16: number, assoc: number): Uint8Array;
    encodeState(): Uint8Array;
    ensureLabel(label_id: string): Uint8Array;
    evaluateDueTriggerJson(trigger_key_json: string, now_ms: number, ctx_json: string): string;
    extractSearchChunksJson(): string;
    extractSearchText(): string;
    getSection(section: string): string;
    hasBodyContent(): boolean;
    hasLabel(label_id: string): boolean;
    hasSectionSeedEntry(section_key: string): boolean;
    insertPageBlock(index: number, value_json: string): Uint8Array;
    isSectionSeeded(section_key: string): boolean;
    labelPmDocJson(label_id: string): string;
    labelRawXmlTreeJson(label_id: string): string;
    labelRichText(id: string): string | undefined;
    listIds(name: string): string;
    loadSnapshot(snapshot: Uint8Array | number[]): void;
    mentions(): string;
    mergeLocalUpdate(update: Uint8Array | number[]): Uint8Array;
    mergeTrustedUpdate(update: Uint8Array | number[]): boolean;
    moveBlock(id: string, before?: string | null): Uint8Array;
    moveBlocks(ids_json: string, parent?: string | null, before?: string | null): Uint8Array;
    moveInList(name: string, id: string, before?: string | null): Uint8Array;
    constructor();
    patchBlock(id: string, patch_json: string): Uint8Array;
    placeInList(name: string, ids_json: string, before?: string | null): Uint8Array;
    projectPropertiesByName(): string;
    propertiesById(): string;
    propertySchemaVersionFor(folder_key: string): number;
    propertySchemaVersions(): string;
    readsPropertiesById(): boolean;
    reconcileCommenters(): Uint8Array;
    reconcileMentions(): Uint8Array;
    reconcilePropertiesWithSchema(page_id: string, folder_key: string, schema_version: number, entries_json: string, now: number): Uint8Array;
    recordAutomationTrace(automation_id: string, trace_json: string): Uint8Array;
    references(): string;
    removeAutomation(id: string): Uint8Array;
    removeBlockTrees(ids_json: string): Uint8Array;
    removeBlock(id: string): Uint8Array;
    removeBlocks(ids_json: string): Uint8Array;
    removeFromList(name: string, id: string): Uint8Array;
    removePageBlock(index: number): Uint8Array;
    removePropertyById(id: string): Uint8Array;
    removeProperty(name: string): Uint8Array;
    renameProperty(id: string, name: string): Uint8Array;
    rootHasContent(root_name: string): boolean;
    rootHasText(root_name: string): boolean;
    rootPmDocJson(root_name: string): string;
    rootRawXmlTreeJson(root_name: string): string;
    seedRootIfEmpty(root_name: string, section_key: string, doc_json: string, flow: boolean): Uint8Array;
    seedTokenMatches(section_key: string, token: string): boolean;
    setActorId(actor_id?: string | null): void;
    setAutomationGroups(groups_json: string): void;
    setAutomationLabels(labels_json: string): void;
    setAutomationUsers(users_json: string): void;
    setAutomation(id: string, value_json: string): Uint8Array;
    setBlockFields(id: string, fields_json: string): Uint8Array;
    setBlockParent(id: string, parent?: string | null): Uint8Array;
    setBlock(value_json: string, before?: string | null): Uint8Array;
    setBlocksFields(updates_json: string): Uint8Array;
    setCommenter(id: string, commented: boolean): Uint8Array;
    setDocumentWriters(writers_json?: string | null): void;
    setMention(id: string, tagged: boolean): Uint8Array;
    setPageBlock(index: number, value_json: string): Uint8Array;
    setPageBlocks(blocks_json: string): Uint8Array;
    setPageId(id: string): void;
    setPropertySchemaContext(folder_key: string | null | undefined, version: number): void;
    setPropertyValue(id: string, value_json: string): Uint8Array;
    setProperty(name: string, value_json: string): Uint8Array;
    setReference(id: string, need?: string | null): Uint8Array;
    setSectionSeeded(section_key: string, value: boolean): Uint8Array;
    setSection(section: string, value_json: string): Uint8Array;
    snapshot(): string;
    takeAutomationRuns(): string;
    takeAutomationTracesChanged(): boolean;
    takeCommentersChanged(): boolean;
    takeLocalChanges(): string;
    takeMentionsChanged(): boolean;
    takeStructureChanged(): boolean;
    triggerCapableBlocksJson(): string;
    validateIncomingUpdateWithSchema(update: Uint8Array | number[], entries_json: string): void;
    validatePropertiesAgainstSchema(entries_json: string): void;
    writeLabelContent(label_id: string, rich_text?: string | null, plain?: string | null): Uint8Array;
    writeLabelPmDocJson(label_id: string, doc_json: string): Uint8Array;
    writeRootPmDocJson(root_name: string, doc_json: string): Uint8Array;
    readonly clientID: number;
}

export class WasmEditorBridge {
    free(): void;
    [Symbol.dispose](): void;
    applyLocalBatchNoHistory(ops_json: string): Uint8Array;
    applyLocalBatch(ops_json: string): Uint8Array;
    applyRemoteUpdate(update: Uint8Array | number[]): string;
    canRedo(): boolean;
    canUndo(): boolean;
    clearRedo(): boolean;
    decodeRelativePosition(encoded: Uint8Array | number[]): string;
    editText(path: Uint32Array | number[], offset_utf16: number, delete_utf16: number, insert: string, marks_json: string, clear_marks_json: string): Uint8Array;
    encodeRelativePosition(path: Uint32Array | number[], offset_utf16: number, assoc: number): Uint8Array;
    encodeState(): Uint8Array;
    formatText(path: Uint32Array | number[], offset_utf16: number, len_utf16: number, mark: string, attrs_json: string): Uint8Array;
    static fromState(state: Uint8Array | number[], root_name: string): WasmEditorBridge;
    hasContent(): boolean;
    isRemoved(): boolean;
    joinBlocks(parent_path: Uint32Array | number[], first_child_idx: number): Uint8Array;
    constructor(root_name: string);
    rawXmlTreeJson(): string;
    redoDepth(): number;
    redo(): WasmEditorUndoResult;
    replaceChildren(parent_path: Uint32Array | number[], start_idx: number, delete_count: number, nodes_json: string): Uint8Array;
    setElementAttr(path: Uint32Array | number[], key: string, value_json: string): Uint8Array;
    setPmDocJson(doc_json: string): Uint8Array;
    splitBlock(parent_path: Uint32Array | number[], child_idx: number, xml_child_idx: number, offset_utf16: number, new_tag: string, new_attrs_json: string): Uint8Array;
    stopCapturing(): void;
    takeRemotePatch(): string;
    toPmDocJson(): string;
    undoDepth(): number;
    undo(): WasmEditorUndoResult;
    readonly clientId: number;
}

export class WasmEditorUndoResult {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    readonly changed: boolean;
    readonly patchJson: string;
    readonly update: Uint8Array;
}

export class WasmLabelsWatcher {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    takeChangedJson(): string;
}

export class WasmYrsDoc {
    free(): void;
    [Symbol.dispose](): void;
    applyUpdate(update: Uint8Array | number[]): void;
    encodeStateVector(): Uint8Array;
    encodeState(): Uint8Array;
    static fromState(state: Uint8Array | number[]): WasmYrsDoc;
    hasMissingUpdates(): boolean;
    constructor();
    setMapJson(root_name: string, key: string, value_json: string): Uint8Array;
}

export class WorkspaceCore {
    free(): void;
    [Symbol.dispose](): void;
    applyUpdate(document_id: string, update: Uint8Array | number[]): boolean;
    canCreateFolder(key: string): boolean;
    canReadFolder(key: string): boolean;
    canRead(document_id: string): boolean;
    canWriteFolder(key: string): boolean;
    canWrite(document_id: string): boolean;
    documentActivityFast(id: string): string | undefined;
    documentAutomationsFast(id: string): string;
    documentFast(id: string): string | undefined;
    documentState(document_id: string): Uint8Array;
    documentsFast(filter_json: string, before: string | null | undefined, limit: number, trashed: boolean): string;
    execute(query: string, variables_json: string): string;
    folderPropertySchemasFast(): string;
    importWorkspace(documents_json: string, relations_json: string, groups_json: string, offline_set_json: string): void;
    indexDocumentState(document_id: string, state: Uint8Array | number[], offline_available: boolean): boolean;
    myAppearanceFast(): string;
    constructor();
    pluginCatalogFast(): string;
    queryDocumentsFast(folder: string | null | undefined, filter_rules_json: string | null | undefined, search: string | null | undefined, offline_only: boolean, sort_by: string | null | undefined, sort_dir: string | null | undefined, group_by: string | null | undefined, cursor: string | null | undefined, limit: number | null | undefined, include_snippets: boolean, include_subfolders: boolean, snippet_limit?: number | null): string;
    replaceDocumentSearchChunksFast(document_id: string, title_text: string, chunks_json: string, offline_available: boolean): void;
    resetDocumentState(document_id: string, state: Uint8Array | number[], offline_available: boolean): boolean;
    restoreSearchDoc(doc_id: string, bytes: Uint8Array | number[]): boolean;
    restore(snapshot: Uint8Array | number[]): boolean;
    searchDocumentsFast(query: string, folder: string | null | undefined, include_subfolders: boolean, offline_only: boolean, limit?: number | null): string;
    setMyFavoritesFast(items_json: string): string;
    setMyViewPreferenceFast(scope_key: string, view_mode: string, sort_by: string, sort_dir: string, group_by: string): string;
    snapshotCore(): Uint8Array;
    snapshot(): Uint8Array;
    syncOfflineAvailableDocumentsFast(ids_json: string): string;
    takeCoreDirty(): boolean;
    takeDirtySearchChangesPacked(): Uint8Array;
    themeCatalogFast(): string;
    updateDocumentPropertiesFast(id: string, properties_json: string): string;
}

export function accentTokensForHue(hue_deg: number, scheme: string): string;

export function analyzeAutomation(value_json: string, page: string, handles_json: string, labels_json: string, checked_json?: string | null): string;

export function auditThemeContrast(manifest_json: string): string;

export function authModel(): string;

export function automationColumnName(id: string): string;

export function automationFunctions(): string;

export function automationNextRun(automation_json: string, anchor: number | null | undefined, due: number | null | undefined, now: number): string;

export function automationOtherPages(definition_json: string, page: string): string;

export function checkExpression(expression: string, env_json: string, expected_json: string, call?: boolean | null): string;

export function checkExpressionDocument(pm_json: string, env_json: string, expected_json: string, item: string, labels_json: string): string;

export function checkRuleExpressionDocument(pm_json: string, env_json: string, expected_json: string, item: string, labels_json: string, rule_json: string): string;

export function compileThemeCss(manifest_json: string, user_resolved_scheme: string, options_json: string, options_only?: boolean | null): string;

export function completeExpression(expression: string, cursor: number, env_json: string, expected_json: string): string;

export function completeExpressionDocument(pm_json: string, position: number, env_json: string, expected_json: string, item: string, labels_json: string): string;

export function completeRuleExpressionDocument(pm_json: string, position: number, env_json: string, expected_json: string, item: string, labels_json: string, rule_json: string): string;

export function contrastRatio(a_json: string, b_json: string): number;

export function createStarterCustomTheme(base_json?: string | null, default_options_json?: string | null): string;

export function defaultSchemaValue(entry_json: string): string;

export function defaultThemeManifest(): string;

export function defaultThemeTokens(scheme: string): string;

export function derivedPropertyId(page_id: string, name: string): string;

export function deterministicRecurringHash(input: string): number;

export function documentNameGroup(title: string): string;

export function effectivePollDeadline(poll_json: string, resolved_deadline?: string | null): string | undefined;

export function effectiveSchemaVersionFor(folder_key: string, records_json: string): bigint;

export function evaluateRecurringTask(input_json: string): string;

export function expressionFromPm(pm_json: string): string;

export function expressionRhai(pm_json: string, item: string): string;

export function expressionToPm(xml: string): string;

export function extractThemePreview(manifest_json: string): string;

export function filterCollectionIndices(docs_json: string, group_json: string): string;

export function flowCycleNodeIds(node_ids_json: string, edges_json: string): string;

export function folderAncestorsChain(folder_key: string): string;

export function formatEnumOptions(options_json: string): string;

export function formatRecurringDueBody(task_title: string): string;

export function formatRecurringScheduleSummary(schedule_json: string): string;

export function fuzzyScoreCandidate(query: string, title: string, extra: string): number;

export function hasCustomDefaultOptions(options_json?: string | null): boolean;

export function highlightQuerySegments(text: string, query: string, extra_terms_json: string): string;

export function importExpression(text: string, item: string, template: boolean): string;

export function isPollClosed(poll_json: string, now_ms: number, resolved_deadline?: string | null): boolean;

export function localCredentialVerifier(password: string, salt: string): string;

export function matchesCollectionFilter(doc_json: string, group_json: string): boolean;

export function matchesFilterRules(doc_json: string, rules_json: string, title_override?: string | null): boolean;

export function matchesRawFilterRule(raw_value_json: string, rule_json: string): boolean;

export function mergeTwoUpdates(first: Uint8Array | number[], second: Uint8Array | number[]): Uint8Array;

export function mergeUpdatesPacked(packed: Uint8Array | number[]): Uint8Array;

export function normalizePollOption(block_json: string): string;

export function normalizeSortName(title: string): string;

export function pagesById(): boolean;

export function parseCollectionFilterGroup(raw_json: string): string;

export function parseEnumOptions(raw: string): string;

export function parseHueOptionValue(raw: string): number | undefined;

export function parsePollConfig(raw_json: string): string;

export function parsePollDeadline(raw: string): string;

export function parsePollDeadlineReference(raw_json: string): string;

export function parseRgba(raw: string): string;

export function parseThemeManifestJson(raw: string): string;

export function pickReadableForeground(background_color: string): string;

export function pollOptionsFromBlocks(blocks_json: string): string;

export function pollTotals(options_json: string): string;

export function projectPropertyValue(raw_json: string): string;

export function propertyValueMatchesSchemaEntry(value_json: string, entry_json: string): boolean;

export function reconcileTriggersJson(existing_owners_json: string, existing_triggers_json: string, derived_json: string, now_ms: number, suppress_past: boolean): string;

export function recurringTaskTargetsUser(input_json: string): boolean;

export function resolveAutomation(definition_json: string, page: string, handles_json: string): string;

export function resolveDefaultPreview(options_json?: string | null): string;

export function resolveEffectiveScheme(manifest_json: string | null | undefined, user_resolved_scheme: string): string;

export function resolveFolderPropertySchema(folder_key: string, records_json: string): string;

export function resolveInheritedRelations(chain_json: string, folder_relations_json: string, system_relations_json: string): string;

export function resolveOpaqueThemeColorHex(tokens_json: string, scheme: string, preferred_keys_json: string, backdrop_keys_json: string, fallback_hex: string): string;

export function resolvePollDeadlineJson(poll_config_json: string, properties_by_doc_json: string): string;

export function resolveRecurringCompletions(blocks_json: string): string;

export function resolveRecurringEligibleAssignees(input_json: string): string;

export function resolveRecurringTaskAssignee(input_json: string): string;

export function resolveSearchHighlightTerms(input_json: string): string;

export function resolveStaticColorMixTokens(tokens_json: string, scheme: string): string;

export function resolveThemeColor(tokens_json: string, scheme: string, name: string): string;

export function resolveThemeTokens(manifest_json: string, scheme: string, options_json: string, options_only: boolean): string;

export function resolveWidgetThemeColors(manifest_json: string | null | undefined, scheme: string, options_json: string): string;

export function richTextConform(tree_json: string): string;

export function richTextFromPmJson(json: string, limits: string): string;

export function richTextIsCanonicalV1(tree_json: string, scope: string): boolean;

export function richTextNames(): string;

export function richTextParse(input: string, limits: string): string;

export function richTextPlain(tree_json: string): string;

export function richTextSerialize(tree_json: string): string;

export function richTextToPmJson(tree_json: string): string;

export function runAutomation(definition_json: string, stored_json: string, members_json: string, members_before_json: string, fired_json: string, now: number, page: string, handles_json: string, labels_json: string, users_json?: string | null, groups_json?: string | null): string;

export function sanitizeFlowGraph(raw_json: string): string;

export function sanitizeFlowUi(raw_json: string): string;

export function scheduleDstShiftNotice(block_json: string, resolved_iso?: string | null): string | undefined;

export function scheduleNextOccurrence(schedule_json: string, anchor: number, after: number): string;

export function scheduleNextRuns(trigger_json: string, now: number, count: number): string;

export function scheduleProblem(block_json: string, now_ms?: number | null): string | undefined;

export function setPluginCatalog(catalog_json: string): void;

export function skimPropertySchemaVersions(update: Uint8Array | number[]): string;

export function triggerCatalog(): string;

export function trimPropertyName(name: string): string;

export function updateId(update: Uint8Array | number[]): string;

export function validateEnumOptionDraft(raw: string, existing_json: string): string;

export function validateFolderMoveCompatibility(input_json: string): string;

export function validateNewSchemaEntry(input_json: string): string;

export function validateThemeColor(value: string): string | undefined;

export function validateThemeManifest(manifest_json: string): string;

export function validateThemeTokenValue(name: string, value: string): string | undefined;

export function verifyLocalCredential(password: string, salt: string, verifier: string): boolean;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_createdproperty_free: (a: number, b: number) => void;
    readonly __wbg_wasmaccesscontrol_free: (a: number, b: number) => void;
    readonly __wbg_wasmcrdtdocument_free: (a: number, b: number) => void;
    readonly __wbg_wasmeditorbridge_free: (a: number, b: number) => void;
    readonly __wbg_wasmeditorundoresult_free: (a: number, b: number) => void;
    readonly __wbg_wasmlabelswatcher_free: (a: number, b: number) => void;
    readonly __wbg_wasmyrsdoc_free: (a: number, b: number) => void;
    readonly __wbg_workspacecore_free: (a: number, b: number) => void;
    readonly accentTokensForHue: (a: number, b: number, c: number) => [number, number, number, number];
    readonly analyzeAutomation: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number, number];
    readonly auditThemeContrast: (a: number, b: number) => [number, number, number, number];
    readonly authModel: () => [number, number];
    readonly automationColumnName: (a: number, b: number) => [number, number];
    readonly automationFunctions: () => [number, number, number, number];
    readonly automationNextRun: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly automationOtherPages: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly checkExpression: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly checkExpressionDocument: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number, number];
    readonly checkRuleExpressionDocument: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number, number, number];
    readonly compileThemeCss: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly completeExpression: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly completeExpressionDocument: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number, number, number];
    readonly completeRuleExpressionDocument: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number) => [number, number, number, number];
    readonly contrastRatio: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly createStarterCustomTheme: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly createdproperty_id: (a: number) => [number, number];
    readonly createdproperty_update: (a: number) => [number, number];
    readonly defaultSchemaValue: (a: number, b: number) => [number, number, number, number];
    readonly defaultThemeManifest: () => [number, number, number, number];
    readonly defaultThemeTokens: (a: number, b: number) => [number, number, number, number];
    readonly derivedPropertyId: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly deterministicRecurringHash: (a: number, b: number) => number;
    readonly documentNameGroup: (a: number, b: number) => [number, number];
    readonly effectivePollDeadline: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly effectiveSchemaVersionFor: (a: number, b: number, c: number, d: number) => [bigint, number, number];
    readonly evaluateRecurringTask: (a: number, b: number) => [number, number, number, number];
    readonly expressionFromPm: (a: number, b: number) => [number, number];
    readonly expressionRhai: (a: number, b: number, c: number, d: number) => [number, number];
    readonly expressionToPm: (a: number, b: number) => [number, number];
    readonly extractThemePreview: (a: number, b: number) => [number, number, number, number];
    readonly filterCollectionIndices: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly flowCycleNodeIds: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly folderAncestorsChain: (a: number, b: number) => [number, number, number, number];
    readonly formatEnumOptions: (a: number, b: number) => [number, number, number, number];
    readonly formatRecurringDueBody: (a: number, b: number) => [number, number];
    readonly formatRecurringScheduleSummary: (a: number, b: number) => [number, number, number, number];
    readonly fuzzyScoreCandidate: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly hasCustomDefaultOptions: (a: number, b: number) => [number, number, number];
    readonly highlightQuerySegments: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly importExpression: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly isPollClosed: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly localCredentialVerifier: (a: number, b: number, c: number, d: number) => [number, number];
    readonly matchesCollectionFilter: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly matchesFilterRules: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly matchesRawFilterRule: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly mergeTwoUpdates: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly mergeUpdatesPacked: (a: number, b: number) => [number, number, number, number];
    readonly normalizePollOption: (a: number, b: number) => [number, number, number, number];
    readonly normalizeSortName: (a: number, b: number) => [number, number];
    readonly pagesById: () => number;
    readonly parseCollectionFilterGroup: (a: number, b: number) => [number, number];
    readonly parseEnumOptions: (a: number, b: number) => [number, number, number, number];
    readonly parseHueOptionValue: (a: number, b: number) => number;
    readonly parsePollConfig: (a: number, b: number) => [number, number, number, number];
    readonly parsePollDeadline: (a: number, b: number) => [number, number, number, number];
    readonly parsePollDeadlineReference: (a: number, b: number) => [number, number, number, number];
    readonly parseRgba: (a: number, b: number) => [number, number, number, number];
    readonly parseThemeManifestJson: (a: number, b: number) => [number, number, number, number];
    readonly pickReadableForeground: (a: number, b: number) => [number, number];
    readonly pollOptionsFromBlocks: (a: number, b: number) => [number, number, number, number];
    readonly pollTotals: (a: number, b: number) => [number, number, number, number];
    readonly projectPropertyValue: (a: number, b: number) => [number, number, number, number];
    readonly propertyValueMatchesSchemaEntry: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly reconcileTriggersJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly recurringTaskTargetsUser: (a: number, b: number) => [number, number, number];
    readonly resolveAutomation: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly resolveDefaultPreview: (a: number, b: number) => [number, number, number, number];
    readonly resolveEffectiveScheme: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly resolveFolderPropertySchema: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly resolveInheritedRelations: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly resolveOpaqueThemeColorHex: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number, number];
    readonly resolvePollDeadlineJson: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly resolveRecurringCompletions: (a: number, b: number) => [number, number, number, number];
    readonly resolveRecurringEligibleAssignees: (a: number, b: number) => [number, number, number, number];
    readonly resolveRecurringTaskAssignee: (a: number, b: number) => [number, number, number, number];
    readonly resolveSearchHighlightTerms: (a: number, b: number) => [number, number, number, number];
    readonly resolveStaticColorMixTokens: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly resolveThemeColor: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly resolveThemeTokens: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly resolveWidgetThemeColors: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly richTextConform: (a: number, b: number) => [number, number];
    readonly richTextFromPmJson: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly richTextIsCanonicalV1: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly richTextNames: () => [number, number];
    readonly richTextParse: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly richTextPlain: (a: number, b: number) => [number, number];
    readonly richTextSerialize: (a: number, b: number) => [number, number];
    readonly richTextToPmJson: (a: number, b: number) => [number, number];
    readonly runAutomation: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number, u: number) => [number, number, number, number];
    readonly sanitizeFlowGraph: (a: number, b: number) => [number, number, number, number];
    readonly sanitizeFlowUi: (a: number, b: number) => [number, number, number, number];
    readonly scheduleDstShiftNotice: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly scheduleNextOccurrence: (a: number, b: number, c: number, d: number) => [number, number];
    readonly scheduleNextRuns: (a: number, b: number, c: number, d: number) => [number, number];
    readonly scheduleProblem: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly setPluginCatalog: (a: number, b: number) => [number, number];
    readonly skimPropertySchemaVersions: (a: number, b: number) => [number, number, number, number];
    readonly triggerCatalog: () => [number, number, number, number];
    readonly trimPropertyName: (a: number, b: number) => [number, number];
    readonly updateId: (a: number, b: number) => [number, number];
    readonly validateEnumOptionDraft: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly validateFolderMoveCompatibility: (a: number, b: number) => [number, number, number, number];
    readonly validateNewSchemaEntry: (a: number, b: number) => [number, number, number, number];
    readonly validateThemeColor: (a: number, b: number) => [number, number];
    readonly validateThemeManifest: (a: number, b: number) => [number, number, number, number];
    readonly validateThemeTokenValue: (a: number, b: number, c: number, d: number) => [number, number];
    readonly verifyLocalCredential: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly wasmaccesscontrol_canCreateFolder: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_canManageFolders: (a: number) => number;
    readonly wasmaccesscontrol_canManageUsers: (a: number) => number;
    readonly wasmaccesscontrol_canReadDocument: (a: number, b: number, c: number) => [number, number, number];
    readonly wasmaccesscontrol_canReadDocumentById: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_canReadFolder: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_canShare: (a: number) => number;
    readonly wasmaccesscontrol_canWriteDocument: (a: number, b: number, c: number) => [number, number, number];
    readonly wasmaccesscontrol_canWriteDocumentById: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_canWriteFolder: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_hasDocument: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_isAdmin: (a: number) => number;
    readonly wasmaccesscontrol_isDocumentOwner: (a: number, b: number, c: number) => [number, number, number];
    readonly wasmaccesscontrol_isDocumentOwnerById: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_isFolderOwner: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_new: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly wasmcrdtdocument_addBlock: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmcrdtdocument_addBlocks: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_applyAutomationWrites: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_applyAutomationWritesWithTrace: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmcrdtdocument_applyEditorBlockOps: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly wasmcrdtdocument_applyUpdate: (a: number, b: number, c: number) => [number, number];
    readonly wasmcrdtdocument_automationConflicts: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_automationHandles: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmcrdtdocument_automationTraces: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_automations: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_block: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_blocksInside: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_bodySectionContent: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_claimSeedToken: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_clientID: (a: number) => number;
    readonly wasmcrdtdocument_commenters: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_commitLocalBridgeEdit: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_createEditorBridge: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly wasmcrdtdocument_createLabelBridge: (a: number, b: number, c: number) => [number, number, number];
    readonly wasmcrdtdocument_createLabelsWatcher: (a: number) => number;
    readonly wasmcrdtdocument_createProperty: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number];
    readonly wasmcrdtdocument_declarePage: (a: number, b: number, c: number) => [number, number];
    readonly wasmcrdtdocument_decodeLabelRelativePosition: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_defineShape: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_deriveTriggersJson: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_encodeLabelRelativePosition: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmcrdtdocument_encodeState: (a: number) => [number, number];
    readonly wasmcrdtdocument_ensureLabel: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_evaluateDueTriggerJson: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly wasmcrdtdocument_extractSearchChunksJson: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_extractSearchText: (a: number) => [number, number];
    readonly wasmcrdtdocument_getSection: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_hasBodyContent: (a: number) => number;
    readonly wasmcrdtdocument_hasLabel: (a: number, b: number, c: number) => number;
    readonly wasmcrdtdocument_hasSectionSeedEntry: (a: number, b: number, c: number) => number;
    readonly wasmcrdtdocument_insertPageBlock: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly wasmcrdtdocument_isSectionSeeded: (a: number, b: number, c: number) => number;
    readonly wasmcrdtdocument_labelPmDocJson: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_labelRawXmlTreeJson: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_labelRichText: (a: number, b: number, c: number) => [number, number];
    readonly wasmcrdtdocument_listIds: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_loadSnapshot: (a: number, b: number, c: number) => [number, number];
    readonly wasmcrdtdocument_mentions: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_mergeLocalUpdate: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_mergeTrustedUpdate: (a: number, b: number, c: number) => [number, number, number];
    readonly wasmcrdtdocument_moveBlock: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_moveBlocks: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmcrdtdocument_moveInList: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmcrdtdocument_new: () => number;
    readonly wasmcrdtdocument_patchBlock: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_placeInList: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmcrdtdocument_projectPropertiesByName: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_propertiesById: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_propertySchemaVersionFor: (a: number, b: number, c: number) => number;
    readonly wasmcrdtdocument_propertySchemaVersions: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_readsPropertiesById: (a: number) => number;
    readonly wasmcrdtdocument_reconcileCommenters: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_reconcileMentions: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_reconcilePropertiesWithSchema: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly wasmcrdtdocument_recordAutomationTrace: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_references: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_removeAutomation: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_removeBlock: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_removeBlockTrees: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_removeBlocks: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_removeFromList: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_removePageBlock: (a: number, b: number) => [number, number, number, number];
    readonly wasmcrdtdocument_removeProperty: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_removePropertyById: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_renameProperty: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_rootHasContent: (a: number, b: number, c: number) => number;
    readonly wasmcrdtdocument_rootHasText: (a: number, b: number, c: number) => number;
    readonly wasmcrdtdocument_rootPmDocJson: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_rootRawXmlTreeJson: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_seedRootIfEmpty: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly wasmcrdtdocument_seedTokenMatches: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly wasmcrdtdocument_setActorId: (a: number, b: number, c: number) => void;
    readonly wasmcrdtdocument_setAutomation: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setAutomationGroups: (a: number, b: number, c: number) => [number, number];
    readonly wasmcrdtdocument_setAutomationLabels: (a: number, b: number, c: number) => [number, number];
    readonly wasmcrdtdocument_setAutomationUsers: (a: number, b: number, c: number) => [number, number];
    readonly wasmcrdtdocument_setBlock: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setBlockFields: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setBlockParent: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setBlocksFields: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setCommenter: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setDocumentWriters: (a: number, b: number, c: number) => [number, number];
    readonly wasmcrdtdocument_setMention: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setPageBlock: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setPageBlocks: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setPageId: (a: number, b: number, c: number) => void;
    readonly wasmcrdtdocument_setProperty: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setPropertySchemaContext: (a: number, b: number, c: number, d: number) => void;
    readonly wasmcrdtdocument_setPropertyValue: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setReference: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setSection: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setSectionSeeded: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly wasmcrdtdocument_snapshot: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_takeAutomationRuns: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_takeAutomationTracesChanged: (a: number) => number;
    readonly wasmcrdtdocument_takeCommentersChanged: (a: number) => number;
    readonly wasmcrdtdocument_takeLocalChanges: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_takeMentionsChanged: (a: number) => number;
    readonly wasmcrdtdocument_takeStructureChanged: (a: number) => number;
    readonly wasmcrdtdocument_triggerCapableBlocksJson: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_validateIncomingUpdateWithSchema: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly wasmcrdtdocument_validatePropertiesAgainstSchema: (a: number, b: number, c: number) => [number, number];
    readonly wasmcrdtdocument_writeLabelContent: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmcrdtdocument_writeLabelPmDocJson: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_writeRootPmDocJson: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmeditorbridge_applyLocalBatch: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmeditorbridge_applyLocalBatchNoHistory: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmeditorbridge_applyRemoteUpdate: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmeditorbridge_canRedo: (a: number) => number;
    readonly wasmeditorbridge_canUndo: (a: number) => number;
    readonly wasmeditorbridge_clearRedo: (a: number) => number;
    readonly wasmeditorbridge_clientId: (a: number) => number;
    readonly wasmeditorbridge_decodeRelativePosition: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmeditorbridge_editText: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number, number, number];
    readonly wasmeditorbridge_encodeRelativePosition: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmeditorbridge_encodeState: (a: number) => [number, number];
    readonly wasmeditorbridge_formatText: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly wasmeditorbridge_fromState: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly wasmeditorbridge_hasContent: (a: number) => number;
    readonly wasmeditorbridge_isRemoved: (a: number) => number;
    readonly wasmeditorbridge_joinBlocks: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly wasmeditorbridge_new: (a: number, b: number) => number;
    readonly wasmeditorbridge_rawXmlTreeJson: (a: number) => [number, number, number, number];
    readonly wasmeditorbridge_redo: (a: number) => [number, number, number];
    readonly wasmeditorbridge_redoDepth: (a: number) => number;
    readonly wasmeditorbridge_replaceChildren: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmeditorbridge_setElementAttr: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmeditorbridge_setPmDocJson: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmeditorbridge_splitBlock: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number, number];
    readonly wasmeditorbridge_stopCapturing: (a: number) => void;
    readonly wasmeditorbridge_takeRemotePatch: (a: number) => [number, number, number, number];
    readonly wasmeditorbridge_toPmDocJson: (a: number) => [number, number, number, number];
    readonly wasmeditorbridge_undo: (a: number) => [number, number, number];
    readonly wasmeditorbridge_undoDepth: (a: number) => number;
    readonly wasmeditorundoresult_changed: (a: number) => number;
    readonly wasmeditorundoresult_patchJson: (a: number) => [number, number];
    readonly wasmeditorundoresult_update: (a: number) => [number, number];
    readonly wasmlabelswatcher_takeChangedJson: (a: number) => [number, number, number, number];
    readonly wasmyrsdoc_applyUpdate: (a: number, b: number, c: number) => [number, number];
    readonly wasmyrsdoc_encodeState: (a: number) => [number, number];
    readonly wasmyrsdoc_encodeStateVector: (a: number) => [number, number];
    readonly wasmyrsdoc_fromState: (a: number, b: number) => [number, number, number];
    readonly wasmyrsdoc_hasMissingUpdates: (a: number) => number;
    readonly wasmyrsdoc_new: () => number;
    readonly wasmyrsdoc_setMapJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly workspacecore_applyUpdate: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly workspacecore_canCreateFolder: (a: number, b: number, c: number) => number;
    readonly workspacecore_canRead: (a: number, b: number, c: number) => number;
    readonly workspacecore_canReadFolder: (a: number, b: number, c: number) => number;
    readonly workspacecore_canWrite: (a: number, b: number, c: number) => number;
    readonly workspacecore_canWriteFolder: (a: number, b: number, c: number) => number;
    readonly workspacecore_documentActivityFast: (a: number, b: number, c: number) => [number, number, number, number];
    readonly workspacecore_documentAutomationsFast: (a: number, b: number, c: number) => [number, number, number, number];
    readonly workspacecore_documentFast: (a: number, b: number, c: number) => [number, number, number, number];
    readonly workspacecore_documentState: (a: number, b: number, c: number) => [number, number];
    readonly workspacecore_documentsFast: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly workspacecore_execute: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly workspacecore_folderPropertySchemasFast: (a: number) => [number, number, number, number];
    readonly workspacecore_importWorkspace: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number];
    readonly workspacecore_indexDocumentState: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly workspacecore_myAppearanceFast: (a: number) => [number, number, number, number];
    readonly workspacecore_new: () => number;
    readonly workspacecore_pluginCatalogFast: (a: number) => [number, number, number, number];
    readonly workspacecore_queryDocumentsFast: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number) => [number, number, number, number];
    readonly workspacecore_replaceDocumentSearchChunksFast: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number];
    readonly workspacecore_resetDocumentState: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly workspacecore_restore: (a: number, b: number, c: number) => number;
    readonly workspacecore_restoreSearchDoc: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly workspacecore_searchDocumentsFast: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly workspacecore_setMyFavoritesFast: (a: number, b: number, c: number) => [number, number, number, number];
    readonly workspacecore_setMyViewPreferenceFast: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number, number, number];
    readonly workspacecore_snapshot: (a: number) => [number, number, number, number];
    readonly workspacecore_snapshotCore: (a: number) => [number, number, number, number];
    readonly workspacecore_syncOfflineAvailableDocumentsFast: (a: number, b: number, c: number) => [number, number, number, number];
    readonly workspacecore_takeCoreDirty: (a: number) => number;
    readonly workspacecore_takeDirtySearchChangesPacked: (a: number) => [number, number, number, number];
    readonly workspacecore_themeCatalogFast: (a: number) => [number, number, number, number];
    readonly workspacecore_updateDocumentPropertiesFast: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
