/* tslint:disable */
/* eslint-disable */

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
    constructor(role: string, relations_json: string, documents_json: string);
}

export class WasmCrdtDocument {
    free(): void;
    [Symbol.dispose](): void;
    applyUpdate(update: Uint8Array | number[]): void;
    defineShape(name: string, sections_json: string): Uint8Array;
    /**
     * Encodes the complete merged CRDT state. The offline cache stores this
     * so a document can be reopened without the server.
     */
    encodeState(): Uint8Array;
    getSection(section: string): string;
    insertPageSection(index: number, value_json: string): Uint8Array;
    loadSnapshot(snapshot: Uint8Array | number[]): void;
    movePageSection(id: string, index: number): Uint8Array;
    constructor();
    removePageSection(id: string): Uint8Array;
    removeProperty(name: string): Uint8Array;
    setPageSection(id: string, value_json: string): Uint8Array;
    setPageSections(sections_json: string): Uint8Array;
    setProperty(name: string, value_json: string): Uint8Array;
    setSection(section: string, value_json: string): Uint8Array;
    snapshot(): string;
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
    importWorkspace(documents_json: string, relations_json: string, role: string, offline_set_json: string): void;
    constructor();
    restore(snapshot: Uint8Array | number[]): boolean;
    snapshot(): Uint8Array;
}

export function authModel(): string;

/**
 * Device-local credential verifier for cached offline sign-in. This is
 * not the server password hash; the API still verifies the real bcrypt
 * hash when a session is created or refreshed.
 */
export function localCredentialVerifier(password: string, salt: string): string;

export function verifyLocalCredential(password: string, salt: string, verifier: string): boolean;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_wasmaccesscontrol_free: (a: number, b: number) => void;
    readonly __wbg_wasmcrdtdocument_free: (a: number, b: number) => void;
    readonly __wbg_workspacecore_free: (a: number, b: number) => void;
    readonly authModel: (a: number) => void;
    readonly localCredentialVerifier: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly verifyLocalCredential: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly wasmaccesscontrol_canCreateFolder: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_canManageFolders: (a: number) => number;
    readonly wasmaccesscontrol_canManageUsers: (a: number) => number;
    readonly wasmaccesscontrol_canReadDocument: (a: number, b: number, c: number, d: number) => void;
    readonly wasmaccesscontrol_canReadDocumentById: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_canReadFolder: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_canShare: (a: number) => number;
    readonly wasmaccesscontrol_canWriteDocument: (a: number, b: number, c: number, d: number) => void;
    readonly wasmaccesscontrol_canWriteDocumentById: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_canWriteFolder: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_hasDocument: (a: number, b: number, c: number) => number;
    readonly wasmaccesscontrol_isAdmin: (a: number) => number;
    readonly wasmaccesscontrol_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly wasmcrdtdocument_applyUpdate: (a: number, b: number, c: number, d: number) => void;
    readonly wasmcrdtdocument_defineShape: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly wasmcrdtdocument_encodeState: (a: number, b: number) => void;
    readonly wasmcrdtdocument_getSection: (a: number, b: number, c: number, d: number) => void;
    readonly wasmcrdtdocument_insertPageSection: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly wasmcrdtdocument_loadSnapshot: (a: number, b: number, c: number, d: number) => void;
    readonly wasmcrdtdocument_movePageSection: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly wasmcrdtdocument_new: () => number;
    readonly wasmcrdtdocument_removePageSection: (a: number, b: number, c: number, d: number) => void;
    readonly wasmcrdtdocument_removeProperty: (a: number, b: number, c: number, d: number) => void;
    readonly wasmcrdtdocument_setPageSection: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly wasmcrdtdocument_setPageSections: (a: number, b: number, c: number, d: number) => void;
    readonly wasmcrdtdocument_setProperty: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly wasmcrdtdocument_setSection: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly wasmcrdtdocument_snapshot: (a: number, b: number) => void;
    readonly workspacecore_applyUpdate: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly workspacecore_canCreateFolder: (a: number, b: number, c: number) => number;
    readonly workspacecore_canRead: (a: number, b: number, c: number) => number;
    readonly workspacecore_canReadFolder: (a: number, b: number, c: number) => number;
    readonly workspacecore_canWrite: (a: number, b: number, c: number) => number;
    readonly workspacecore_canWriteFolder: (a: number, b: number, c: number) => number;
    readonly workspacecore_documentState: (a: number, b: number, c: number, d: number) => void;
    readonly workspacecore_execute: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly workspacecore_importWorkspace: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
    readonly workspacecore_new: () => number;
    readonly workspacecore_restore: (a: number, b: number, c: number) => number;
    readonly workspacecore_snapshot: (a: number, b: number) => void;
    readonly __wbindgen_export: (a: number) => void;
    readonly __wbindgen_export2: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export4: (a: number, b: number) => number;
    readonly __wbindgen_export5: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export6: (a: number) => void;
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
