import type { AwarenessSelectionReport } from './awareness'
import { buildSelectionReport } from './selectionReport'

/**
 * Entry point for the app: turn the current native selection into the one
 * ordered selection report that awareness publishes.
 */
export function activeSelectionReport(): AwarenessSelectionReport | null {
  return buildSelectionReport(window.getSelection())
}
