import init, {
  analyzeAutomation,
  updateId,
  WasmAccessControl,
  WasmCrdtDocument,
  WorkspaceCore,
  localCredentialVerifier,
  verifyLocalCredential,
} from '@/wasm/planrs.js'
import type { Snapshot } from '@/lib/models/types'
import { finishWasmDownload, trackWasmDownload } from './wasmDownload'

let ready: Promise<void> | null = null
let loaded = false

/** Loads the wasm-bindgen module once; safe to call from every consumer. */
export function initWasm(): Promise<void> {
  if (!ready) {
    // FR-LOADING-003: the module is fetched here, not by the loader, so the
    // startup screen can say how much of it has arrived.
    const url = new URL('../../wasm/planrs_bg.wasm', import.meta.url)
    ready = init({
      module_or_path: fetch(url).then(
        (response) => trackWasmDownload(response).response,
      ),
    })
      .then(() => {
        loaded = true
      })
      .finally(finishWasmDownload)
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
