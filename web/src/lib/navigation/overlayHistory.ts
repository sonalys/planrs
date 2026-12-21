const OVERLAY_HISTORY_KEY = 'planrsOverlays'

interface OverlayEntry {
  id: number
  close: () => void
}

let activeOverlays: OverlayEntry[] = []

let committedIds: number[] = []

let pendingNav: { hash: string; replace: boolean } | null = null

let pendingReplaceHash: string | null = null

let waitingForPopState = false

let flushScheduled = false

let nextOverlayId = 1

let attachedCount = 0

function readOverlayIds(state: unknown): number[] {
  if (typeof state !== 'object' || state === null) return []
  const raw = (state as Record<string, unknown>)[OVERLAY_HISTORY_KEY]
  if (!Array.isArray(raw)) return []
  return raw.filter((value): value is number => typeof value === 'number')
}

function sameIds(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function baseState(): Record<string, unknown> {
  if (
    typeof window === 'undefined' ||
    typeof window.history.state !== 'object' ||
    window.history.state === null
  ) {
    return {}
  }
  const copy = { ...(window.history.state as Record<string, unknown>) }
  Reflect.deleteProperty(copy, OVERLAY_HISTORY_KEY)
  return copy
}

function nextStateWith(ids: readonly number[]): Record<string, unknown> {
  return {
    ...baseState(),
    [OVERLAY_HISTORY_KEY]: [...ids],
  }
}

function syncCommittedWithHistory(): void {
  if (typeof window === 'undefined' || committedIds.length === 0) return
  if (!sameIds(readOverlayIds(window.history.state), committedIds)) {
    committedIds = []
    pendingReplaceHash = null
  }
}

function commonPrefixLength(
  a: readonly number[],
  b: readonly number[],
): number {
  const limit = Math.min(a.length, b.length)
  let i = 0
  while (i < limit && a[i] === b[i]) i += 1
  return i
}

function stepHistoryBack(count: number): void {
  waitingForPopState = true
  if (count === 1) {
    window.history.back()
  } else {
    window.history.go(-count)
  }
}

function executeNav(nav: { hash: string; replace: boolean }): void {
  if (nav.hash === location.hash) return
  if (nav.replace) {
    window.history.replaceState(null, '', nav.hash)
  } else {
    window.history.pushState(null, '', nav.hash)
  }
}

function pushMissingOverlays(activeIds: readonly number[]): void {
  for (let i = committedIds.length; i < activeIds.length; i += 1) {
    const next = activeIds.slice(0, i + 1)
    window.history.pushState(nextStateWith(next), '')
    committedIds = next
  }
}

function flush(): void {
  flushScheduled = false
  if (typeof window === 'undefined' || waitingForPopState) return
  syncCommittedWithHistory()
  if (pendingNav !== null) {
    const nav = pendingNav
    if (committedIds.length === 0) {
      pendingNav = null
      executeNav(nav)
      return
    }
    if (nav.hash === location.hash) {
      pendingNav = null
      stepHistoryBack(committedIds.length)
      return
    }
    if (committedIds.length === 1) {
      pendingNav = null
      committedIds = []
      window.history.replaceState(null, '', nav.hash)
      return
    }
    stepHistoryBack(committedIds.length)
    return
  }
  const activeIds = activeOverlays.map((entry) => entry.id)
  const lcp = commonPrefixLength(committedIds, activeIds)
  if (lcp < committedIds.length) {
    if (
      committedIds.length === activeIds.length &&
      lcp === committedIds.length - 1
    ) {
      window.history.replaceState(nextStateWith(activeIds), '')
      committedIds = [...activeIds]
      return
    }
    stepHistoryBack(committedIds.length - lcp)
    return
  }
  if (activeIds.length > committedIds.length) {
    pushMissingOverlays(activeIds)
  }
}

function scheduleFlush(): void {
  if (flushScheduled || waitingForPopState) return
  flushScheduled = true
  queueMicrotask(flush)
}

function closeActiveOverlays(): void {
  const closing = [...activeOverlays].reverse()
  activeOverlays = []
  for (const entry of closing) {
    entry.close()
  }
}

export function attachOverlayHistory(): () => void {
  attachedCount += 1
  let released = false
  return () => {
    if (released) return
    released = true
    attachedCount = Math.max(0, attachedCount - 1)
    if (attachedCount === 0) {
      activeOverlays = []
      committedIds = []
      pendingNav = null
      pendingReplaceHash = null
      waitingForPopState = false
      flushScheduled = false
    }
  }
}

export function pushOverlayHistory(close: () => void): number | null {
  if (typeof window === 'undefined' || attachedCount === 0) return null
  const id = nextOverlayId
  nextOverlayId += 1
  activeOverlays.push({ id, close })
  if (waitingForPopState || flushScheduled) return id
  syncCommittedWithHistory()
  pushMissingOverlays(activeOverlays.map((entry) => entry.id))
  return id
}

export function popOverlayHistory(token: number | null): void {
  if (token === null) return
  const index = activeOverlays.findIndex((entry) => entry.id === token)
  if (index < 0) return
  activeOverlays.splice(index, 1)
  if (typeof window === 'undefined' || attachedCount === 0) return
  scheduleFlush()
}

export function pushHistoryRoute(hash: string): void {
  if (typeof window === 'undefined' || hash === location.hash) return
  pendingReplaceHash = null
  if (waitingForPopState) {
    closeActiveOverlays()
    pendingNav = { hash, replace: false }
    return
  }
  syncCommittedWithHistory()
  if (committedIds.length === 0) {
    closeActiveOverlays()
    window.history.pushState(null, '', hash)
    return
  }
  closeActiveOverlays()
  if (committedIds.length === 1 && !flushScheduled) {
    committedIds = []
    window.history.replaceState(null, '', hash)
    return
  }
  pendingNav = { hash, replace: false }
  scheduleFlush()
}

export function replaceHistoryRoute(
  hash: string,
  options?: { consumeOverlays?: boolean },
): void {
  if (typeof window === 'undefined') return
  if (options?.consumeOverlays) {
    pendingReplaceHash = null
    if (hash === location.hash) {
      closeActiveOverlays()
      if (committedIds.length > 0 || waitingForPopState) scheduleFlush()
      return
    }
    if (waitingForPopState) {
      closeActiveOverlays()
      pendingNav = { hash, replace: true }
      return
    }
    syncCommittedWithHistory()
    closeActiveOverlays()
    if (committedIds.length === 0) {
      window.history.replaceState(null, '', hash)
      return
    }
    if (committedIds.length === 1 && !flushScheduled) {
      committedIds = []
      window.history.replaceState(null, '', hash)
      return
    }
    pendingNav = { hash, replace: true }
    scheduleFlush()
    return
  }
  if (hash === location.hash) return
  if (waitingForPopState) {
    if (pendingNav === null) {
      pendingNav = { hash, replace: true }
    }
    return
  }
  syncCommittedWithHistory()
  if (committedIds.length > 0) {
    pendingReplaceHash = hash
    window.history.replaceState(window.history.state, '', hash)
    return
  }
  pendingReplaceHash = null
  window.history.replaceState(null, '', hash)
}

export function handleOverlayPopState(event?: PopStateEvent): boolean {
  if (typeof window === 'undefined') return false
  const stateIds = readOverlayIds(event ? event.state : window.history.state)
  if (waitingForPopState) {
    waitingForPopState = false
    committedIds = stateIds
    if (pendingNav === null && pendingReplaceHash !== null) {
      const preserved = pendingReplaceHash
      if (committedIds.length === 0) pendingReplaceHash = null
      if (location.hash !== preserved) {
        window.history.replaceState(window.history.state, '', preserved)
      }
    }
    flush()
    return true
  }
  const keepSet = new Set(stateIds)
  committedIds = activeOverlays
    .filter((entry) => keepSet.has(entry.id))
    .map((entry) => entry.id)
  if (committedIds.length === 0) pendingReplaceHash = null
  const closing: OverlayEntry[] = []
  const remaining: OverlayEntry[] = []
  for (const entry of activeOverlays) {
    if (keepSet.has(entry.id)) remaining.push(entry)
    else closing.push(entry)
  }
  activeOverlays = remaining
  for (let i = closing.length - 1; i >= 0; i -= 1) {
    closing[i]?.close()
  }
  return false
}
