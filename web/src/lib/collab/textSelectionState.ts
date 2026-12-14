import type { AwarenessSelectionReport } from './awareness'
import { buildSelectionReport } from './selectionReport'

export function activeSelectionReport(): AwarenessSelectionReport | null {
  return buildSelectionReport(window.getSelection())
}
