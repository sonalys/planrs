/**
 * Asks before the app is closed or reloaded while something would be lost
 * (FR-AUTO-035). A reload or redirect the app makes itself (signing out,
 * another account, a new version) first releases the guard: the browser
 * would otherwise ask, and staying would keep a tab the app meant to end.
 */
const checks = new Set<() => boolean>()
let released = false

/** Asks before unloading while `check` says something would be lost. */
export function guardUnload(check: () => boolean): void {
  checks.add(check)
}

/** The app is about to unload on purpose: nothing asks any more. */
export function releaseUnloadGuard(): void {
  released = true
}

/** Whether leaving now would lose something (for tests). */
export function unloadWouldLose(): boolean {
  return !released && [...checks].some((check) => check())
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (event) => {
    if (unloadWouldLose()) event.preventDefault()
  })
}
