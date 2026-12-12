/* tslint:disable */
/* eslint-disable */

/**
 * A property created through `createProperty`: its id, and the update
 * that writes it.
 */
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
    constructor(groups_json: string, relations_json: string, documents_json: string);
}

export class WasmCrdtDocument {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Adds a block inside the block `parent`, or at the top, before
     * the block `before` or last, in one update.
     */
    addBlock(value_json: string, before?: string | null, parent?: string | null): Uint8Array;
    /**
     * Adds the blocks `blocks_json` lists (`{ block, parent?, before? }`
     * each), in one update.
     */
    addBlocks(blocks_json: string): Uint8Array;
    /**
     * Writes `writes_json` and records `trace_json` for `automation_id`
     * atomically in one CRDT update, running no automation (`DR-0096`,
     * `FR-AUTO-286`). On write failure, content writes are rolled back and an
     * error is returned without recording a trace so the caller may record a
     * failed trace via [`Self::record_automation_trace`].
     */
    applyAutomationWritesWithTrace(writes_json: string, automation_id: string, trace_json: string): Uint8Array;
    /**
     * Writes what an automation run returned for this document
     * (`[{ property, value }]`, `null` removing it; `{ block, property,
     * value }` a field of a block of the page, DR-0066), all or
     * nothing, running no automation (FR-AUTO-013, FR-AUTO-041,
     * FR-AUTO-084).
     */
    applyAutomationWrites(writes_json: string): Uint8Array;
    applyUpdate(update: Uint8Array | number[]): void;
    /**
     * FR-AUTO-064: the problems `{ part, index?, message }` that keep
     * an automation from sitting beside the page's others, as JSON;
     * none for a value that is no automation (its own analysis says why).
     */
    automationConflicts(id: string, value_json: string): string;
    /**
     * The handles this document, the page `this`, resolves for the
     * values an automation stored with rules of the page `page`
     * names, as JSON `{ <generated name>: <handle> }` (DR-0074
     * package E4a): what the device hands a run beside the write.
     */
    automationHandles(value_json: string, _this: string, page: string): string;
    /**
     * Projected automation trace ledger per automation, as a JSON object
     * `{ [automationId]: AutomationTraceSummary }` (`DR-0096`, `FR-AUTO-284`,
     * `FR-AUTO-288`).
     */
    automationTraces(): string;
    /**
     * The automations this document holds, as a JSON object from id to
     * definition (DR-0062).
     */
    automations(): string;
    /**
     * The shown block `id` read whole as JSON, or `null` when the
     * document does not show it (FR-COLLAB-034).
     */
    block(id: string): string;
    /**
     * The shown blocks inside the block `parent`, in display order,
     * each read whole, as a JSON array (FR-COLLAB-035).
     */
    blocksInside(parent: string): string;
    /**
     * Clears all entries in `map:automation-traces` (for cloned pages;
     * `FR-AUTO-285`), returning the CRDT update (or empty bytes if already
     * empty).
     */
    clearAutomationTraces(): Uint8Array;
    /**
     * The ids of the members who have commented on this document, as a JSON
     * array (`FR-COLLAB-088`, DR-0100).
     */
    commenters(): string;
    /**
     * Creates the property `name` on the page `page_id` (DR-0068 (l)):
     * its id and the update that writes it.
     */
    createProperty(page_id: string, name: string, value_json: string, now: number): CreatedProperty;
    /**
     * Declares this document the page `page_id` (DR-0068 (l)): while
     * it holds no `source`, its properties are read through the
     * projection and its user properties written by id. Writes
     * nothing.
     */
    declarePage(page_id: string): void;
    defineShape(name: string, sections_json: string): Uint8Array;
    /**
     * Encodes the complete merged CRDT state. The offline cache stores this
     * so a document can be reopened without the server.
     */
    encodeState(): Uint8Array;
    getSection(section: string): string;
    insertPageBlock(index: number, value_json: string): Uint8Array;
    /**
     * The entry `id`'s label in `text:labels` as its XML text form,
     * or `undefined` when the root holds none naming it: see
     * [`planrs_crdt::CrdtDocument::label_rich_text`].
     */
    labelRichText(id: string): string | undefined;
    /**
     * The ids the list root `list:<name>` holds, as a JSON array.
     */
    listIds(name: string): string;
    loadSnapshot(snapshot: Uint8Array | number[]): void;
    /**
     * The ids of the members this document tags, as a JSON array.
     */
    mentions(): string;
    /**
     * Merges an update the page's editor made and already holds, its
     * undo and redo included, as this copy's own change (DR-0066): the
     * automations it fires run, and the update of what they wrote is
     * returned for the caller to send after the editor's (the empty
     * update when they wrote nothing). Their runs and the change are
     * taken with `takeAutomationRuns` and `takeLocalChanges`.
     */
    mergeLocalUpdate(update: Uint8Array | number[]): Uint8Array;
    /**
     * Merges an update the server stored, or one the editor bound to
     * this copy already holds, without the copy of the whole document
     * `applyUpdate` keeps to fall back to. Returns whether anything
     * outside rich text changed.
     */
    mergeTrustedUpdate(update: Uint8Array | number[]): boolean;
    /**
     * Moves a shown block before the block `before`, or last.
     */
    moveBlock(id: string, before?: string | null): Uint8Array;
    /**
     * Moves the shown blocks `ids_json` lists inside the block
     * `parent`, or to the top, before the block `before` or last, in
     * one update. Nothing moves into itself or into what lies in it.
     */
    moveBlocks(ids_json: string, parent?: string | null, before?: string | null): Uint8Array;
    /**
     * Moves an id in the list root `list:<name>` before `before`, or
     * last, adding it when the list does not hold it.
     */
    moveInList(name: string, id: string, before?: string | null): Uint8Array;
    constructor();
    /**
     * Changes fields of a shown block (`null` removes a field); a
     * block that is not shown is left alone.
     */
    patchBlock(id: string, patch_json: string): Uint8Array;
    /**
     * Puts the ids `ids_json` lists, in their order, in the list root
     * `list:<name>` before `before`, or last, in one update.
     */
    placeInList(name: string, ids_json: string, before?: string | null): Uint8Array;
    /**
     * The page's properties by name, as a JSON object: the system keys
     * and, for each name, the oldest property carrying it (DR-0068 (l)).
     */
    projectPropertiesByName(): string;
    /**
     * The page's properties by id, as a JSON array of `{ id, name,
     * created?, value }`, oldest first (DR-0068 (l)).
     */
    propertiesById(): string;
    /**
     * Whether this document's properties are read and written by id
     * (DR-0068 (l)): it was declared a page and holds no `source`.
     */
    readsPropertiesById(): boolean;
    /**
     * Brings the register of the members who commented on this document in
     * line with its active comments (`FR-COLLAB-090`, DR-0100); the update is
     * empty when the register already was.
     */
    reconcileCommenters(): Uint8Array;
    /**
     * Brings the register of the members this document tags in line
     * with the members it mentions (FR-COLLAB-032); the update is empty
     * when the register already was.
     */
    reconcileMentions(): Uint8Array;
    /**
     * Records one execution trace into `map:automation-traces` and prunes
     * older entries beyond 10 for `automation_id`, returning the CRDT update
     * without triggering automations (`DR-0096`, `FR-AUTO-284`, `FR-AUTO-286`,
     * `NFR-AUTO-004`).
     */
    recordAutomationTrace(automation_id: string, trace_json: string): Uint8Array;
    /**
     * The register of the documents this one depends on, as a JSON
     * object from the target's id to `all` or `properties`.
     */
    references(): string;
    /**
     * Removes an automation.
     */
    removeAutomation(id: string): Uint8Array;
    /**
     * Removes the blocks `ids_json` lists and every block inside
     * them, in one update.
     */
    removeBlockTrees(ids_json: string): Uint8Array;
    /**
     * Removes a block, its place, where it lay, and its fields.
     */
    removeBlock(id: string): Uint8Array;
    /**
     * Removes the blocks whose ids `ids_json` lists, in one update.
     */
    removeBlocks(ids_json: string): Uint8Array;
    /**
     * Removes an id from the list root `list:<name>`.
     */
    removeFromList(name: string, id: string): Uint8Array;
    removePageBlock(index: number): Uint8Array;
    /**
     * Removes the property `id`, leaving a tombstone (DR-0068 (l)).
     */
    removePropertyById(id: string): Uint8Array;
    removeProperty(name: string): Uint8Array;
    /**
     * Renames the property `id`, writing only its names entry
     * (DR-0068 (l)).
     */
    renameProperty(id: string, name: string): Uint8Array;
    /**
     * Moves the ids its automations stored with rules name, as a
     * copy of its page holds them (`FR-AUTO-129`): `ids_json` maps
     * each original's id to its copy's. Returns the update.
     */
    rewriteAutomationIds(ids_json: string): Uint8Array;
    /**
     * Tells the document which signed-in user is running local automations,
     * so comment actions attribute posted comments to that user (`DR-0102`,
     * `FR-AUTO-300`). Pass `undefined` or an empty string to clear.
     */
    setActorId(actor_id?: string | null): void;
    /**
     * The names the app knows the values of its automations by, as
     * JSON `{ <generated name>: <current name> }`: every message of a
     * run names values so (DR-0074 decision 9).
     */
    setAutomationLabels(labels_json: string): void;
    /**
     * Writes an automation under its id; one that cannot run is
     * refused (FR-AUTO-007).
     */
    setAutomation(id: string, value_json: string): Uint8Array;
    /**
     * Sets fields of a shown block one by one, in one update
     * (FR-COLLAB-033): `fields_json` is an object from a field's name
     * to its value, `null` removing it. A block the document does not
     * show is left alone, and the update is empty.
     */
    setBlockFields(id: string, fields_json: string): Uint8Array;
    /**
     * Puts a block inside another, or at the top.
     */
    setBlockParent(id: string, parent?: string | null): Uint8Array;
    /**
     * Writes a block under its id; one the document does not show is
     * placed before the block `before`, or last (DR-0060).
     */
    setBlock(value_json: string, before?: string | null): Uint8Array;
    /**
     * Sets fields across several shown blocks in one update
     * (FR-COLLAB-084): `updates_json` is a JSON array of
     * `{ id, fields }` objects (`null` removes a field). Every field
     * write is validated before anything is written; unshown blocks are
     * skipped.
     */
    setBlocksFields(updates_json: string): Uint8Array;
    /**
     * Registers a member as having commented on this document, or with
     * `commented` false takes the member out of the register (`FR-COLLAB-088`).
     */
    setCommenter(id: string, commented: boolean): Uint8Array;
    /**
     * Registers a member this document tags, or with `tagged` false
     * takes the member out of the register.
     */
    setMention(id: string, tagged: boolean): Uint8Array;
    setPageBlock(index: number, value_json: string): Uint8Array;
    setPageBlocks(blocks_json: string): Uint8Array;
    /**
     * Tells the document which page it is, so its automations stored
     * with rules read their own page's values (DR-0074 package E4a).
     */
    setPageId(id: string): void;
    /**
     * Writes the value of the property `id` (DR-0068 (l)).
     */
    setPropertyValue(id: string, value_json: string): Uint8Array;
    setProperty(name: string, value_json: string): Uint8Array;
    /**
     * Registers a document this one depends on, with `all` or
     * `properties`; `null` takes it out of the register.
     */
    setReference(id: string, need?: string | null): Uint8Array;
    setSection(section: string, value_json: string): Uint8Array;
    snapshot(): string;
    /**
     * The automation runs since the last call, as a JSON array of
     * `{ automation, name, result, ... }` (FR-AUTO-015).
     */
    takeAutomationRuns(): string;
    /**
     * Whether `map:automation-traces` changed since the last check (`DR-0096`,
     * `NFR-AUTO-004`).
     */
    takeAutomationTracesChanged(): boolean;
    /**
     * What this copy's own writes changed since the last call, as JSON
     * (FR-AUTO-044, FR-AUTO-053, FR-AUTO-087): `{ properties?: { name:
     * before }, fields?: { block: { field: before } }, inside?: {
     * block: [{ id, page? }] }, automations?: [id] }`, each value before
     * the first change (`null`: none), `inside` the entries a block held
     * before its entries changed, `automations` those of this document
     * the changes may fire that use another document, left to the
     * device; `{}` when nothing changed. A value written back to what it
     * was is not there.
     */
    takeLocalChanges(): string;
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
    documentState(document_id: string): Uint8Array;
    execute(query: string, variables_json: string): string;
    importWorkspace(documents_json: string, relations_json: string, groups_json: string, offline_set_json: string): void;
    constructor();
    restore(snapshot: Uint8Array | number[]): boolean;
    snapshot(): Uint8Array;
}

/**
 * What an automation does and whether it can run, without a document
 * (FR-AUTO-004–FR-AUTO-008): `{ analysis, problems, listing }`, where
 * `analysis` is `null` when there are problems and `listing` is `null`
 * when the value is no automation at all.
 */
export function analyzeAutomation(value_json: string, page: string, handles_json: string, labels_json: string, checked_json?: string | null): string;

export function authModel(): string;

/**
 * DR-0070's name of a table row's field by its column's id
 * (`v_col_<id>`), which a row's stored handle keys its fields by.
 */
export function automationColumnName(id: string): string;

/**
 * The DSL's functions and operators, each `[types in] -> name ->
 * [type out]`, as a JSON array (FR-AUTO-046).
 */
export function automationFunctions(): string;

/**
 * FR-AUTO-025, FR-AUTO-071 (DR-0064): when the server runs an
 * automation next after `now`, its intervals counted from `anchor`,
 * when the server learnt it, after `due`, when it was last due (ms), by
 * the server's own function: `{ next: ms | null }`, or `{ error }`. The
 * list shows it once the time the server last said has passed, until
 * the server says again.
 */
export function automationNextRun(automation_json: string, anchor: number | null | undefined, due: number | null | undefined, now: number): string;

/**
 * DR-0074 package P2d (`FR-AUTO-222`): the pages other than `page` an
 * automation's rules name values of, each with those values' generated
 * names, as JSON `{ <page>: [<name>, …] }`; the device resolves each
 * from that page's own document (`automationHandles`).
 */
export function automationOtherPages(definition_json: string, page: string): string;

/**
 * Checks an expression against the types of the names it may use
 * (`env_json`: name to type) and the type it must give (`expected_json`,
 * `null` for any): `{ type, type_name, understood, diagnostics }`,
 * positions in UTF-16 code units (FR-AUTO-047). With `call` true, it is
 * a Call action's value, one call of a plugin's command, and
 * `expected_json` is not read (FR-AUTO-131).
 */
export function checkExpression(expression: string, env_json: string, expected_json: string, call?: boolean | null): string;

/**
 * DR-0074 decision 9: the field's document checked in the For each
 * whose item is named `item` (empty outside one) against the names'
 * types and the type expected, every problem in positions and each
 * message naming values by the labels handed (each generated name to
 * its current name): see [`crate::expression::check`]. A document
 * past 32 KiB is refused unread; types or labels that are not JSON of
 * the language's types or of names throw.
 */
export function checkExpressionDocument(pm_json: string, env_json: string, expected_json: string, item: string, labels_json: string): string;

/**
 * DR-0074 package P3: a field of a rule checked as its rule reads it
 * (`rule_json`: `{ header: true }` for the rule's header, `{ formula:
 * true }`, or `{ on }`, the header's stored XML, for the rest; each
 * with the automation's `page` and the clock `now`): see
 * [`crate::expression::check_rule`]. The same answer as
 * `checkExpressionDocument`'s.
 */
export function checkRuleExpressionDocument(pm_json: string, env_json: string, expected_json: string, item: string, labels_json: string, rule_json: string): string;

/**
 * What can be written at `cursor` (a UTF-16 offset) of an expression:
 * names, the fields of an object, and the functions that take the type
 * before a `.`, as a JSON array (FR-AUTO-048).
 */
export function completeExpression(expression: string, cursor: number, env_json: string, expected_json: string): string;

/**
 * DR-0074 decision 7: what can be written at `position` of the
 * field's document, read in the For each whose item is named `item`
 * (empty outside one), and where the caret is, each completion's words
 * naming values by the labels handed: see
 * [`crate::expression::complete`].
 */
export function completeExpressionDocument(pm_json: string, position: number, env_json: string, expected_json: string, item: string, labels_json: string): string;

/**
 * DR-0074 package P3 (`FR-AUTO-170`): what can be written at
 * `position` of a rule's field, as `checkRuleExpressionDocument` reads
 * `rule_json`: see [`crate::expression::complete_rule`].
 */
export function completeRuleExpressionDocument(pm_json: string, position: number, env_json: string, expected_json: string, item: string, labels_json: string, rule_json: string): string;

/**
 * The id a create of `name` on the page `page_id` derives (DR-0068
 * (l)): see [`planrs_crdt::derived_property_id`].
 */
export function derivedPropertyId(page_id: string, name: string): string;

/**
 * DR-0074 decision 7: the expression field's `ProseMirror` JSON read
 * as a document, `{ xml, canonical }` (the canonical JSON when it
 * differs from the field's, `null` when not), or `{ error }`: see
 * [`crate::expression::from_pm`]. Input past 32 KiB is refused unread.
 */
export function expressionFromPm(pm_json: string): string;

/**
 * DR-0074 decisions 4 and 7: the Rhai the field's document generates,
 * in the For each whose item is named `item` (empty outside one), what
 * copying writes as plain text: see [`crate::expression::rhai`].
 */
export function expressionRhai(pm_json: string, item: string): string;

/**
 * DR-0074 decision 7: a stored expression's XML as the field's JSON,
 * `{ doc }`, or `{ error }` (`tooLarge`, `newer`, `damaged`): see
 * [`crate::expression::to_pm`]. Input past 32 KiB is refused unread.
 */
export function expressionToPm(xml: string): string;

/**
 * DR-0074 decision 6: pasted Rhai read into a document, as code or,
 * with `template` true, as a text value; or why nothing is pasted:
 * see [`crate::expression::import`]. Text past 32 KiB is refused
 * unread.
 */
export function importExpression(text: string, item: string, template: boolean): string;

/**
 * Device-local credential verifier for cached offline sign-in. This is
 * not the server password hash; the API still verifies the real bcrypt
 * hash when a session is created or refreshed.
 */
export function localCredentialVerifier(password: string, salt: string): string;

/**
 * Whether the loaders declare a page's document the page it is
 * (DR-0068 6a-3b): [`planrs_crdt::PAGES_BY_ID`], so a page the browser
 * builds is declared as the server will read it.
 */
export function pagesById(): boolean;

/**
 * An automation as a device's run gathers its values (DR-0074 package
 * E4a): its values (`context`) and WHEN, derived from its rules and
 * the handles the device found (`handles_json`), as JSON in the shape
 * of one stored with WHEN, IF, and THEN; one stored so as it is.
 */
export function resolveAutomation(definition_json: string, page: string, handles_json: string): string;

/**
 * Stateless wrapper around [`planrs_auth::resolve_inherited_relations`] so
 * offline share dialogs resolve inherited folder grants without seeding
 * multi-user tuples into the single-principal `WorkspaceCore` access model
 * (`FR-REL-017`, DR-0103).
 */
export function resolveInheritedRelations(chain_json: string, folder_relations_json: string, system_relations_json: string): string;

/**
 * DR-0068 (b): what a tree reads as in the format, or why its JSON is
 * not read, as JSON: see [`crate::rich_text::conform`].
 */
export function richTextConform(tree_json: string): string;

/**
 * DR-0068 (b), (c): `ProseMirror` JSON read as a tree under the limits
 * `limits`, or why it is not, as JSON: see
 * [`crate::rich_text::from_pm`]. Throws only for a name of no limits.
 */
export function richTextFromPmJson(json: string, limits: string): string;

/**
 * DR-0068 (b): whether a tree lying where `scope` says (`value`,
 * `body`, or `labels`) is the format exactly: see
 * [`crate::rich_text::is_canonical_v1`]. Throws only for a name of no
 * scope.
 */
export function richTextIsCanonicalV1(tree_json: string, scope: string): boolean;

/**
 * DR-0068 (i): the vocabulary, as `names.json` freezes it, as JSON.
 */
export function richTextNames(): string;

/**
 * DR-0068 (b): what a string a writer hands reads as under the limits
 * `limits` (`root`, `body`, or `label`), as JSON: see
 * [`crate::rich_text::parse`]. Throws only for a name of no limits.
 */
export function richTextParse(input: string, limits: string): string;

/**
 * DR-0068 (b): a tree's plain text, or why its JSON is not read, as
 * JSON: see [`crate::rich_text::plain`].
 */
export function richTextPlain(tree_json: string): string;

/**
 * DR-0068 (b): a tree's XML text form, or why its JSON is not read,
 * as JSON: see [`crate::rich_text::serialize_tree`].
 */
export function richTextSerialize(tree_json: string): string;

/**
 * DR-0068 (b), (c): a tree's `ProseMirror` JSON, or why its JSON is
 * not read, as JSON: see [`crate::rich_text::to_pm`].
 */
export function richTextToPmJson(tree_json: string): string;

/**
 * Runs an automation against values gathered from the documents it
 * names (FR-AUTO-044): `stored_json` is `[{ document?, block?, property,
 * value, changed?, old? }]` (`block` with `property` a field of a block
 * of the automation's document, DR-0066; `changed` with `old`, the value before the change
 * that fired it, `null` for none: FR-AUTO-053),
 * `members_json` the members of its lists by the list's name, each a
 * member's fields (`{ tasks: [{ checked: { name, document, type } }] }`,
 * DR-0065; `{}` for none), `members_before_json` the members each list
 * held before the change, which a list gets and loses members by and
 * `old` reads (DR-0066; a list it does not name held what it holds
 * now, `{}` for all),
 * `fired_json` `{ kind: "schedule" }` for a schedule; for a change
 * anything else, and the trigger it fires is told from the changed
 * values (FR-AUTO-056). An entry's label is the plain text of its
 * label in `text:labels`, as the core reads it (FR-AUTO-040). Returns `{ outcome: "ran", writes }`,
 * `{ outcome: "skipped", condition }`, `{ outcome: "failed", problems }`,
 * or `{ outcome: "idle" }` when the change fires none of its triggers;
 * nothing is written.
 */
export function runAutomation(definition_json: string, stored_json: string, members_json: string, members_before_json: string, fired_json: string, now: number, page: string, handles_json: string, labels_json: string): string;

/**
 * FR-AUTO-070 (DR-0064): the next `count` times a schedule trigger runs
 * after `now` (ms), as `{ next: [ms…] }`, or why it cannot as
 * `{ error }`: the same function the server runs it by, offline too.
 */
export function scheduleNextRuns(trigger_json: string, now: number, count: number): string;

/**
 * Makes `catalog_json`, the plugins' catalog (`GET
 * /api/plugins/catalog`: `{ plugins: [{ alias, name, summary?,
 * functions }] }`), the one every check, completion, and analysis of
 * this page reads, offline too (DR-0073, FR-AUTO-134).
 */
export function setPluginCatalog(catalog_json: string): void;

/**
 * A property name trimmed as the core trims it (DR-0068 (l)): see
 * [`planrs_crdt::trim_property_name`].
 */
export function trimPropertyName(name: string): string;

/**
 * The id of an update (FR-COLLAB-018): see [`planrs_crdt::update_id`]. Bytes
 * that are not an update are named by their hash, as the server does.
 */
export function updateId(update: Uint8Array | number[]): string;

export function verifyLocalCredential(password: string, salt: string, verifier: string): boolean;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_createdproperty_free: (a: number, b: number) => void;
    readonly __wbg_wasmaccesscontrol_free: (a: number, b: number) => void;
    readonly __wbg_wasmcrdtdocument_free: (a: number, b: number) => void;
    readonly __wbg_workspacecore_free: (a: number, b: number) => void;
    readonly analyzeAutomation: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number, number];
    readonly authModel: () => [number, number];
    readonly automationColumnName: (a: number, b: number) => [number, number];
    readonly automationFunctions: () => [number, number, number, number];
    readonly automationNextRun: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly automationOtherPages: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly checkExpression: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly checkExpressionDocument: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number, number];
    readonly checkRuleExpressionDocument: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number, number, number];
    readonly completeExpression: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly completeExpressionDocument: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number, number, number];
    readonly completeRuleExpressionDocument: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number) => [number, number, number, number];
    readonly createdproperty_id: (a: number) => [number, number];
    readonly createdproperty_update: (a: number) => [number, number];
    readonly derivedPropertyId: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly expressionFromPm: (a: number, b: number) => [number, number];
    readonly expressionRhai: (a: number, b: number, c: number, d: number) => [number, number];
    readonly expressionToPm: (a: number, b: number) => [number, number];
    readonly importExpression: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly localCredentialVerifier: (a: number, b: number, c: number, d: number) => [number, number];
    readonly pagesById: () => number;
    readonly resolveAutomation: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly resolveInheritedRelations: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly richTextConform: (a: number, b: number) => [number, number];
    readonly richTextFromPmJson: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly richTextIsCanonicalV1: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly richTextNames: () => [number, number];
    readonly richTextParse: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly richTextPlain: (a: number, b: number) => [number, number];
    readonly richTextSerialize: (a: number, b: number) => [number, number];
    readonly richTextToPmJson: (a: number, b: number) => [number, number];
    readonly runAutomation: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number) => [number, number, number, number];
    readonly scheduleNextRuns: (a: number, b: number, c: number, d: number) => [number, number];
    readonly setPluginCatalog: (a: number, b: number) => [number, number];
    readonly trimPropertyName: (a: number, b: number) => [number, number];
    readonly updateId: (a: number, b: number) => [number, number];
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
    readonly wasmaccesscontrol_new: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly wasmcrdtdocument_addBlock: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmcrdtdocument_addBlocks: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_applyAutomationWrites: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_applyAutomationWritesWithTrace: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmcrdtdocument_applyUpdate: (a: number, b: number, c: number) => [number, number];
    readonly wasmcrdtdocument_automationConflicts: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_automationHandles: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly wasmcrdtdocument_automationTraces: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_automations: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_block: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_blocksInside: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_clearAutomationTraces: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_commenters: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_createProperty: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number];
    readonly wasmcrdtdocument_declarePage: (a: number, b: number, c: number) => [number, number];
    readonly wasmcrdtdocument_defineShape: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_encodeState: (a: number) => [number, number];
    readonly wasmcrdtdocument_getSection: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_insertPageBlock: (a: number, b: number, c: number, d: number) => [number, number, number, number];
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
    readonly wasmcrdtdocument_readsPropertiesById: (a: number) => number;
    readonly wasmcrdtdocument_reconcileCommenters: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_reconcileMentions: (a: number) => [number, number, number, number];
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
    readonly wasmcrdtdocument_rewriteAutomationIds: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setActorId: (a: number, b: number, c: number) => void;
    readonly wasmcrdtdocument_setAutomation: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setAutomationLabels: (a: number, b: number, c: number) => [number, number];
    readonly wasmcrdtdocument_setBlock: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setBlockFields: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setBlockParent: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setBlocksFields: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setCommenter: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setMention: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setPageBlock: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setPageBlocks: (a: number, b: number, c: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setPageId: (a: number, b: number, c: number) => void;
    readonly wasmcrdtdocument_setProperty: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setPropertyValue: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setReference: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_setSection: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly wasmcrdtdocument_snapshot: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_takeAutomationRuns: (a: number) => [number, number, number, number];
    readonly wasmcrdtdocument_takeAutomationTracesChanged: (a: number) => number;
    readonly wasmcrdtdocument_takeLocalChanges: (a: number) => [number, number, number, number];
    readonly workspacecore_applyUpdate: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly workspacecore_canCreateFolder: (a: number, b: number, c: number) => number;
    readonly workspacecore_canRead: (a: number, b: number, c: number) => number;
    readonly workspacecore_canReadFolder: (a: number, b: number, c: number) => number;
    readonly workspacecore_canWrite: (a: number, b: number, c: number) => number;
    readonly workspacecore_canWriteFolder: (a: number, b: number, c: number) => number;
    readonly workspacecore_documentState: (a: number, b: number, c: number) => [number, number];
    readonly workspacecore_execute: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly workspacecore_importWorkspace: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number];
    readonly workspacecore_new: () => number;
    readonly workspacecore_restore: (a: number, b: number, c: number) => number;
    readonly workspacecore_snapshot: (a: number) => [number, number, number, number];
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
