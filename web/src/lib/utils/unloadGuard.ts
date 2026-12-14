const checks = new Set<() => boolean>()
let released = false

export function guardUnload(check: () => boolean): void {
  checks.add(check)
}

export function releaseUnloadGuard(): void {
  released = true
}

export function unloadWouldLose(): boolean {
  return !released && [...checks].some((check) => check())
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (event) => {
    if (unloadWouldLose()) event.preventDefault()
  })
}
