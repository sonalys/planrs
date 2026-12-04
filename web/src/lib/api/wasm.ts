import init, {
  analyzeAutomation,
  automationFunctions,
  automationNextRun,
  checkExpression,
  completeExpression,
  runAutomation,
  scheduleNextRuns,
  updateId,
  WasmAccessControl,
  WasmCrdtDocument,
  WorkspaceCore,
  localCredentialVerifier,
  verifyLocalCredential,
} from '@/wasm/planrs.js'
import type { Snapshot } from '@/lib/models/types'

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
   * from several documents. All take and return JSON.
   */
  automationFunctions,
  checkExpression,
  completeExpression,
  runAutomation,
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
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
