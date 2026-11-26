import init, {
  WasmAccessControl,
  WasmCrdtDocument,
  WorkspaceCore,
  authModel,
  localCredentialVerifier,
  verifyLocalCredential,
} from '../wasm/planrs.js'
import type { Snapshot } from './types'

let ready: Promise<void> | null = null

/** Loads the wasm-bindgen module once; safe to call from every consumer. */
export function initWasm(): Promise<void> {
  if (!ready) {
    ready = init().then(() => undefined)
  }
  return ready
}

export {
  WasmAccessControl,
  WasmCrdtDocument,
  WorkspaceCore,
  authModel,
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
    page_sections: raw.page_sections ?? null,
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
