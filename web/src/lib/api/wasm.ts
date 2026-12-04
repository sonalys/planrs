import init, {
  analyzeAutomation,
  automationFunctions,
  automationNextRun,
  checkExpression,
  completeExpression,
  runAutomation,
  scheduleNextRuns,
  setPluginCatalog,
  updateId,
  WasmAccessControl,
  WasmCrdtDocument,
  WorkspaceCore,
  localCredentialVerifier,
  verifyLocalCredential,
} from '@/wasm/planrs.js'
import type { CoreBlock, Snapshot } from '@/lib/models/types'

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
  WasmAccessControl,
  WasmCrdtDocument,
  WorkspaceCore,
  localCredentialVerifier,
  verifyLocalCredential,
}

export function parseSnapshot(document: WasmCrdtDocument): Snapshot {
  return normalizeSnapshot(JSON.parse(document.snapshot()) as Partial<Snapshot>)
}

/**
 * Normalizes a raw snapshot so callers always get the current shape and can
 * ignore caches written by older builds.
 */
export function normalizeSnapshot(raw: Partial<Snapshot>): Snapshot {
  return {
    shape: raw.shape ?? null,
    sections: raw.sections ?? {},
    properties: raw.properties ?? {},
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

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
