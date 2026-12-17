const activeTouchPointers = new Map<number, EventTarget | null>()
let trackingInstalled = false

export function ensureActiveTouchTracking(): void {
  if (trackingInstalled || typeof window === 'undefined') return
  trackingInstalled = true
  window.addEventListener(
    'pointerdown',
    (event: PointerEvent) => {
      if (event.pointerType === 'touch') {
        if (event.isPrimary) activeTouchPointers.clear()
        activeTouchPointers.set(event.pointerId, event.target)
      } else {
        activeTouchPointers.clear()
      }
    },
    true,
  )
  const onPointerEnd = (event: PointerEvent) => {
    if (event.pointerType === 'touch') {
      activeTouchPointers.delete(event.pointerId)
    }
  }
  const onTouchListEnd = (event: TouchEvent) => {
    if (!event.touches || event.touches.length === 0) {
      activeTouchPointers.clear()
    }
  }
  window.addEventListener('pointerup', onPointerEnd, true)
  window.addEventListener('pointercancel', onPointerEnd, true)
  window.addEventListener('touchend', onTouchListEnd, true)
  window.addEventListener('touchcancel', onTouchListEnd, true)
  window.addEventListener('blur', () => {
    activeTouchPointers.clear()
  })
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) activeTouchPointers.clear()
    })
  }
}

export function readActiveTouchPointerIds(): Set<number> {
  ensureActiveTouchTracking()
  const live = new Set<number>()
  for (const [id, target] of activeTouchPointers) {
    if (target instanceof Node && !target.isConnected) {
      activeTouchPointers.delete(id)
      continue
    }
    live.add(id)
  }
  return live
}

export interface TouchReleaseGuard {
  isGuarded: () => boolean
  clear: (notifyRelease?: boolean) => void
}

export function createTouchReleaseGuard(
  openingTouchIds: Set<number>,
  options: { onAllReleased?: () => void } = {},
): TouchReleaseGuard {
  if (openingTouchIds.size === 0 || typeof window === 'undefined') {
    return {
      isGuarded: () => false,
      clear: () => {},
    }
  }

  let guarded = true
  let suppressTouchEnd = false
  let releaseNotified = false
  let decayTimer: ReturnType<typeof setTimeout> | null = null
  let releaseTimer: ReturnType<typeof setTimeout> | null = null
  let listenersAttached = true

  const notifyAllReleased = () => {
    if (releaseNotified) return
    releaseNotified = true
    options.onAllReleased?.()
  }

  const clear = (notifyRelease = false) => {
    guarded = false
    suppressTouchEnd = false
    openingTouchIds.clear()
    if (decayTimer !== null) {
      clearTimeout(decayTimer)
      decayTimer = null
    }
    if (releaseTimer !== null) {
      clearTimeout(releaseTimer)
      releaseTimer = null
    }
    if (listenersAttached) {
      listenersAttached = false
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('pointerup', onPointerEnd, true)
      window.removeEventListener('pointercancel', onPointerEnd, true)
      window.removeEventListener('touchend', onTouchEnd, true)
      window.removeEventListener('keydown', onKeydown, true)
      window.removeEventListener('click', onClick, true)
      window.removeEventListener('blur', onBlur)
    }
    if (notifyRelease) notifyAllReleased()
  }

  const onPointerDown = () => {
    clear(true)
  }

  const onKeydown = () => {
    clear(true)
  }

  const onBlur = () => {
    clear(true)
  }

  const onPointerEnd = (event: PointerEvent) => {
    if (event.pointerType !== 'touch') return
    if (!openingTouchIds.delete(event.pointerId)) return
    if (openingTouchIds.size === 0 && guarded) {
      if (event.type === 'pointerup') suppressTouchEnd = true
      if (releaseTimer !== null) clearTimeout(releaseTimer)
      releaseTimer = setTimeout(() => {
        releaseTimer = null
        notifyAllReleased()
      }, 0)
      if (decayTimer !== null) clearTimeout(decayTimer)
      decayTimer = setTimeout(() => clear(true), 350)
    }
  }

  const onTouchEnd = (event: TouchEvent) => {
    if (!guarded) return
    if (openingTouchIds.size > 0 || suppressTouchEnd) {
      suppressTouchEnd = false
      if (event.cancelable) event.preventDefault()
    }
  }

  const onClick = (event: MouseEvent) => {
    if (!guarded || !event.isTrusted || event.detail === 0) return
    clear(true)
    event.preventDefault()
    event.stopPropagation()
  }

  window.addEventListener('pointerdown', onPointerDown, true)
  window.addEventListener('pointerup', onPointerEnd, true)
  window.addEventListener('pointercancel', onPointerEnd, true)
  window.addEventListener('touchend', onTouchEnd, {
    capture: true,
    passive: false,
  })
  window.addEventListener('keydown', onKeydown, true)
  window.addEventListener('click', onClick, true)
  window.addEventListener('blur', onBlur)

  return {
    isGuarded: () => guarded,
    clear,
  }
}

ensureActiveTouchTracking()
