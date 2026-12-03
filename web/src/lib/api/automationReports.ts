/**
 * FR-AUTO-015: where a writer hands the runs of the automations its write
 * triggered (the JSON of `takeAutomationRuns`). The api layer reports them;
 * the app decides how to tell the member.
 */
let listener: ((runs: string) => void) | null = null

/** Sets who is told of runs; the last one set is told. */
export function onAutomationRuns(next: (runs: string) => void): void {
  listener = next
}

/** Hands a writer's runs on; nothing happens before a listener is set. */
export function reportAutomationRuns(runs: string): void {
  if (runs !== '[]') listener?.(runs)
}
