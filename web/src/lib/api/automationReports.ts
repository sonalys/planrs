/**
 * Where writers hand what the automations their writes triggered did, and
 * which properties those writes changed (FR-AUTO-015, FR-AUTO-044). The api
 * layer reports them; the app decides how to tell the member and which
 * automations of other documents to run.
 */
let runsListener: ((runs: string) => void) | null = null
let changesListener: ((document: string, changes: Record<string, unknown>) => void) | null = null

/** Sets who is told of runs; the last one set is told. */
export function onAutomationRuns(next: (runs: string) => void): void {
  runsListener = next
}

/** Hands a writer's runs on; nothing happens before a listener is set. */
export function reportAutomationRuns(runs: string): void {
  if (runs !== '[]') runsListener?.(runs)
}

/**
 * Sets who is told which properties a device's own write changed, each
 * with the value it had before (`null`: none; FR-AUTO-053).
 */
export function onLocalChanges(
  next: (document: string, changes: Record<string, unknown>) => void,
): void {
  changesListener = next
}

/**
 * Hands on the properties a write of `document` changed (the JSON of
 * `takeLocalChanges`); nothing happens when it changed none.
 */
export function reportLocalChanges(document: string, changes: string): void {
  if (changes === '{}' || !changesListener) return
  try {
    const before: unknown = JSON.parse(changes)
    if (!before || typeof before !== 'object' || Array.isArray(before)) return
    if (Object.keys(before).length > 0)
      changesListener(document, before as Record<string, unknown>)
  } catch {
    // Nothing to hand on.
  }
}
