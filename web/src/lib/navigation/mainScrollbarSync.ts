export interface MainScrollbarSyncHandle {
  sync: () => void

  destroy: () => void
}

export interface MainScrollbarSyncOptions {
  deferInitialSync?: boolean
  touchTrack?: HTMLElement | null
  touchThumb?: HTMLElement | null
}

const SYNC_EPSILON_PX = 0.5
const ECHO_TOLERANCE_PX = 1
const MIN_THUMB_HEIGHT_PX = 40
const THUMB_GRAB_SLOP_PX = 8
const SCROLL_ACTIVE_HIDE_MS = 900

export function bindMainScrollbarProxy(
  main: HTMLElement,
  proxy: HTMLElement,
  spacer: HTMLElement,
  options?: MainScrollbarSyncOptions,
): MainScrollbarSyncHandle {
  const touchTrack = options?.touchTrack ?? null
  const touchThumb = options?.touchThumb ?? null
  let destroyed = false
  let frame = 0
  let scrollIdleTimer: ReturnType<typeof setTimeout> | null = null
  let activePointerId: number | null = null
  let grabOffsetY = 0
  let currentThumbHeight = 0
  let expectedProxyTop: number | null = null
  let expectedMainTop: number | null = null
  let lastMainScrollHeight = -1
  let lastMainClientHeight = -1
  let lastProxyClientHeight = -1

  const observedChildren = new Set<Element>()

  function clearScrollIdleTimer(): void {
    if (scrollIdleTimer !== null) {
      clearTimeout(scrollIdleTimer)
      scrollIdleTimer = null
    }
  }

  function markScrollingActive(): void {
    if (!touchThumb || destroyed) return
    proxy.classList.add('is-scrolling')
    clearScrollIdleTimer()
    scrollIdleTimer = setTimeout(() => {
      scrollIdleTimer = null
      proxy.classList.remove('is-scrolling')
    }, SCROLL_ACTIVE_HIDE_MS)
  }

  function updateTouchThumb(
    scrollTop: number,
    mainScrollHeight: number,
    mainClientHeight: number,
    trackHeight: number,
  ): void {
    if (!touchThumb) return
    const maxScroll = Math.max(0, mainScrollHeight - mainClientHeight)
    if (maxScroll <= 0 || trackHeight <= 0 || mainScrollHeight <= 0) {
      currentThumbHeight = 0
      touchThumb.style.height = '0px'
      touchThumb.style.transform = 'translate3d(0, 0, 0)'
      return
    }
    const rawHeight = (mainClientHeight / mainScrollHeight) * trackHeight
    const thumbHeight = Math.min(
      trackHeight,
      Math.max(MIN_THUMB_HEIGHT_PX, Math.round(rawHeight)),
    )
    currentThumbHeight = thumbHeight
    const maxThumbY = Math.max(0, trackHeight - thumbHeight)
    const ratio = Math.min(1, Math.max(0, scrollTop / maxScroll))
    const thumbY = Math.round(ratio * maxThumbY * 100) / 100
    const nextHeight = `${thumbHeight}px`
    if (touchThumb.style.height !== nextHeight) {
      touchThumb.style.height = nextHeight
    }
    touchThumb.style.transform = `translate3d(0, ${thumbY}px, 0)`
  }

  function setProxyScrollTop(target: number): void {
    const maxProxy = Math.max(0, proxy.scrollHeight - proxy.clientHeight)
    const clamped = Math.min(maxProxy, Math.max(0, target))
    if (Math.abs(proxy.scrollTop - clamped) <= SYNC_EPSILON_PX) {
      expectedProxyTop = null
      return
    }
    proxy.scrollTop = clamped
    expectedProxyTop = clamped
  }

  function setMainScrollTop(target: number): void {
    const maxMain = Math.max(0, main.scrollHeight - main.clientHeight)
    const clamped = Math.min(maxMain, Math.max(0, target))
    if (Math.abs(main.scrollTop - clamped) <= SYNC_EPSILON_PX) {
      expectedMainTop = null
      return
    }
    main.scrollTop = clamped
    expectedMainTop = clamped
  }

  function finishDrag(pointerId?: number): void {
    if (activePointerId === null) return
    if (pointerId !== undefined && activePointerId !== pointerId) return
    const releasedId = activePointerId
    activePointerId = null
    proxy.classList.remove('is-dragging')
    if (touchTrack) {
      try {
        if (touchTrack.hasPointerCapture?.(releasedId)) {
          touchTrack.releasePointerCapture(releasedId)
        }
      } catch {}
    }
    updateTouchThumb(
      main.scrollTop,
      main.scrollHeight,
      main.clientHeight,
      proxy.clientHeight,
    )
  }

  function syncMetrics(): void {
    if (destroyed) return
    const mainScrollHeight = main.scrollHeight
    const mainClientHeight = main.clientHeight
    const mainScrollTop = main.scrollTop
    const proxyClientHeight = proxy.clientHeight
    const currentProxyScrollTop = proxy.scrollTop
    lastMainScrollHeight = mainScrollHeight
    lastMainClientHeight = mainClientHeight
    lastProxyClientHeight = proxyClientHeight

    const maxScroll = Math.max(0, mainScrollHeight - mainClientHeight)
    const active = maxScroll > 0 && proxyClientHeight > 0
    const nextHeight = active
      ? `${Math.ceil(proxyClientHeight + maxScroll)}px`
      : '0px'
    const heightChanged = spacer.style.height !== nextHeight

    proxy.classList.toggle('inactive', !active)
    if (heightChanged) {
      spacer.style.height = nextHeight
    }

    if (active) {
      const clamped = Math.min(maxScroll, Math.max(0, mainScrollTop))
      if (Math.abs(currentProxyScrollTop - clamped) <= SYNC_EPSILON_PX) {
        expectedProxyTop = null
      } else {
        proxy.scrollTop = clamped
        expectedProxyTop = clamped
      }
      updateTouchThumb(
        clamped,
        mainScrollHeight,
        mainClientHeight,
        proxyClientHeight,
      )
    } else {
      finishDrag()
      expectedProxyTop = null
      expectedMainTop = null
      if (currentProxyScrollTop !== 0) {
        proxy.scrollTop = 0
      }
      updateTouchThumb(0, 0, 0, 0)
    }
  }

  function scrubToClientY(clientY: number): void {
    if (!touchTrack) return
    const mainScrollHeight = main.scrollHeight
    const mainClientHeight = main.clientHeight
    const maxScroll = Math.max(0, mainScrollHeight - mainClientHeight)
    if (maxScroll <= 0) return
    const trackRect = touchTrack.getBoundingClientRect()
    const trackHeight =
      trackRect.height > 0 ? trackRect.height : proxy.clientHeight
    if (trackHeight <= 0) return
    const thumbHeight =
      currentThumbHeight > 0
        ? Math.min(trackHeight, currentThumbHeight)
        : Math.min(
            trackHeight,
            Math.max(
              MIN_THUMB_HEIGHT_PX,
              Math.round((mainClientHeight / mainScrollHeight) * trackHeight),
            ),
          )
    const maxThumbY = Math.max(0, trackHeight - thumbHeight)
    const nextThumbY = Math.min(
      maxThumbY,
      Math.max(0, clientY - trackRect.top - grabOffsetY),
    )
    const ratio = maxThumbY > 0 ? nextThumbY / maxThumbY : 0
    const nextScrollTop = ratio * maxScroll
    setMainScrollTop(nextScrollTop)
    setProxyScrollTop(nextScrollTop)
    updateTouchThumb(nextScrollTop, mainScrollHeight, mainClientHeight, trackHeight)
  }

  function onTouchTrackPointerDown(event: PointerEvent): void {
    if (destroyed || !touchTrack || !touchThumb) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (proxy.classList.contains('inactive')) return
    const maxScroll = Math.max(0, main.scrollHeight - main.clientHeight)
    if (maxScroll <= 0) return
    event.preventDefault()
    event.stopPropagation()

    const trackRect = touchTrack.getBoundingClientRect()
    const trackHeight =
      trackRect.height > 0 ? trackRect.height : proxy.clientHeight
    if (trackHeight <= 0) return
    updateTouchThumb(
      main.scrollTop,
      main.scrollHeight,
      main.clientHeight,
      trackHeight,
    )

    const thumbRect = touchThumb.getBoundingClientRect()
    const hitThumb =
      thumbRect.height > 0 &&
      event.clientY >= thumbRect.top - THUMB_GRAB_SLOP_PX &&
      event.clientY <= thumbRect.bottom + THUMB_GRAB_SLOP_PX

    activePointerId = event.pointerId
    proxy.classList.add('is-dragging')
    clearScrollIdleTimer()
    proxy.classList.remove('is-scrolling')
    try {
      touchTrack.setPointerCapture?.(event.pointerId)
    } catch {}

    if (hitThumb) {
      grabOffsetY = event.clientY - thumbRect.top
    } else {
      grabOffsetY = currentThumbHeight / 2
      scrubToClientY(event.clientY)
    }
  }

  function onTouchTrackPointerMove(event: PointerEvent): void {
    if (destroyed || activePointerId !== event.pointerId) return
    event.preventDefault()
    scrubToClientY(event.clientY)
  }

  function onTouchTrackPointerEnd(event: PointerEvent): void {
    finishDrag(event.pointerId)
  }

  function scheduleSync(): void {
    if (destroyed || frame !== 0) return
    if (typeof requestAnimationFrame === 'function') {
      frame = requestAnimationFrame(() => {
        frame = 0
        syncMetrics()
      })
    } else {
      syncMetrics()
    }
  }

  function onMainScroll(): void {
    if (destroyed) return
    const top = main.scrollTop
    if (activePointerId !== null) return
    if (
      expectedMainTop !== null &&
      Math.abs(top - expectedMainTop) <= ECHO_TOLERANCE_PX
    ) {
      expectedMainTop = null
      return
    }
    expectedMainTop = null
    if (
      main.scrollHeight !== lastMainScrollHeight ||
      main.clientHeight !== lastMainClientHeight ||
      proxy.clientHeight !== lastProxyClientHeight
    ) {
      syncMetrics()
      markScrollingActive()
      return
    }
    if (!proxy.classList.contains('inactive')) {
      setProxyScrollTop(top)
      updateTouchThumb(
        top,
        lastMainScrollHeight,
        lastMainClientHeight,
        lastProxyClientHeight,
      )
      markScrollingActive()
    }
  }

  function onProxyScroll(): void {
    if (destroyed || activePointerId !== null) return
    const top = proxy.scrollTop
    if (
      expectedProxyTop !== null &&
      Math.abs(top - expectedProxyTop) <= ECHO_TOLERANCE_PX
    ) {
      expectedProxyTop = null
      return
    }
    expectedProxyTop = null
    setMainScrollTop(top)
    updateTouchThumb(
      top,
      main.scrollHeight,
      main.clientHeight,
      proxy.clientHeight,
    )
  }

  const resizeObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(scheduleSync)
      : null

  function refreshChildObservers(): void {
    if (!resizeObserver) return
    const current = new Set<Element>(Array.from(main.children))
    for (const prev of observedChildren) {
      if (!current.has(prev)) {
        resizeObserver.unobserve(prev)
        observedChildren.delete(prev)
      }
    }
    for (const child of current) {
      if (!observedChildren.has(child)) {
        resizeObserver.observe(child)
        observedChildren.add(child)
      }
    }
  }

  if (resizeObserver) {
    resizeObserver.observe(main)
    resizeObserver.observe(proxy)
    refreshChildObservers()
  }

  const mutationObserver =
    typeof MutationObserver === 'function'
      ? new MutationObserver(() => {
          refreshChildObservers()
          scheduleSync()
        })
      : null
  mutationObserver?.observe(main, { childList: true })

  main.addEventListener('scroll', onMainScroll, { passive: true })
  proxy.addEventListener('scroll', onProxyScroll, { passive: true })
  if (touchTrack) {
    touchTrack.addEventListener('pointerdown', onTouchTrackPointerDown)
    touchTrack.addEventListener('pointermove', onTouchTrackPointerMove)
    touchTrack.addEventListener('pointerup', onTouchTrackPointerEnd)
    touchTrack.addEventListener('pointercancel', onTouchTrackPointerEnd)
    touchTrack.addEventListener('lostpointercapture', onTouchTrackPointerEnd)
  }

  if (options?.deferInitialSync) {
    if (!resizeObserver) {
      scheduleSync()
    }
  } else {
    syncMetrics()
  }

  return {
    sync: syncMetrics,
    destroy() {
      if (destroyed) return
      destroyed = true
      clearScrollIdleTimer()
      finishDrag()
      proxy.classList.remove('is-scrolling', 'is-dragging')
      if (frame !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame)
        frame = 0
      }
      main.removeEventListener('scroll', onMainScroll)
      proxy.removeEventListener('scroll', onProxyScroll)
      if (touchTrack) {
        touchTrack.removeEventListener('pointerdown', onTouchTrackPointerDown)
        touchTrack.removeEventListener('pointermove', onTouchTrackPointerMove)
        touchTrack.removeEventListener('pointerup', onTouchTrackPointerEnd)
        touchTrack.removeEventListener('pointercancel', onTouchTrackPointerEnd)
        touchTrack.removeEventListener(
          'lostpointercapture',
          onTouchTrackPointerEnd,
        )
      }
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      observedChildren.clear()
    },
  }
}
