/**
 * Read state for a reference target, resolved against the local authorization
 * snapshot.
 *
 * `unknown` is deliberately distinct from `unreadable`: the server filters the
 * document list, so a page that is absent from the local snapshot may simply
 * not have been loaded yet (for example a page created in another tab). The
 * caller resolves `unknown` on demand instead of treating it as a denial.
 */
export type ReferenceAccessKind =
  | 'readable'
  | 'unreadable'
  | 'unknown'
  | 'unavailable'

export interface ReadableControl {
  canReadDocumentById(id: string): boolean
}

/**
 * Classify the access control resolved for a target. `undefined` means the
 * WASM core is unavailable, `null` means no metadata was found.
 */
export function referenceAccessKind(
  control: ReadableControl | null | undefined,
  id: string,
): ReferenceAccessKind {
  if (control === undefined) return 'unavailable'
  if (control === null) return 'unknown'
  try {
    return control.canReadDocumentById(id) ? 'readable' : 'unreadable'
  } catch {
    return 'unavailable'
  }
}

export interface ReferenceVisibility {
  /** Whether the reference may be rendered instead of redacted. */
  visible: boolean
  /** Whether the caller should load the target metadata on demand. */
  request: boolean
  /**
   * FR-ACCESS-012: hidden only because the device is offline and knows
   * nothing of the target; shown as not available offline, not as redacted.
   */
  offline: boolean
}

/**
 * Decide whether a reference may be shown.
 *
 * Only a known readable target is visible. A known denial hides the value, and
 * so does a target the server already denied, even if the local snapshot still
 * considers it readable. An unknown target is hidden while it is resolved on
 * demand online; offline there is no authority to resolve it, so it is hidden
 * as not available offline until the connection returns (FR-ACCESS-012). The
 * WASM core being unavailable keeps the previous fail-open behavior.
 */
export function referenceVisibility(
  kind: ReferenceAccessKind,
  { denied, online }: { denied: boolean; online: boolean },
): ReferenceVisibility {
  if (kind === 'unavailable') return { visible: true, request: false, offline: false }
  if (denied) return { visible: false, request: false, offline: false }
  if (kind === 'readable') return { visible: true, request: false, offline: false }
  if (kind === 'unreadable') return { visible: false, request: false, offline: false }
  if (!online) return { visible: false, request: false, offline: true }
  return { visible: false, request: true, offline: false }
}
