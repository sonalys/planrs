/**
 * Synchronizes a transparent native below-topbar scrollbar proxy 1:1 with the
 * main page scroller (FR-NAV-020).
 *
 * The main scroller keeps full height from the top of the column so page
 * content slides visibly behind the translucent blurred topbar, while the
 * proxy starts strictly at the bottom of the topbar. Setting the proxy's inner
 * spacer to `proxy.clientHeight + (main.scrollHeight - main.clientHeight)`
 * gives both containers the exact same `maxScroll`, enabling direct 1:1
 * `scrollTop` mirroring without proportional rounding drift.
 */

export interface MainScrollbarSyncHandle {
  /** Re-measure scroll bounds and mirror current `main.scrollTop` immediately. */
  sync: () => void
  /** Disconnect observers, listeners, and pending frames. */
  destroy: () => void
}

const SYNC_EPSILON_PX = 0.5
const ECHO_TOLERANCE_PX = 1

export function bindMainScrollbarProxy(
  main: HTMLElement,
  proxy: HTMLElement,
  spacer: HTMLElement,
): MainScrollbarSyncHandle {
  let destroyed = false
  let frame = 0
  let expectedProxyTop: number | null = null
  let expectedMainTop: number | null = null
  let lastMainScrollHeight = -1
  let lastMainClientHeight = -1
  let lastProxyClientHeight = -1

  const observedChildren = new Set<Element>()

  function setProxyScrollTop(target: number): void {
    const maxProxy = Math.max(0, proxy.scrollHeight - proxy.clientHeight)
    const clamped = Math.min(maxProxy, Math.max(0, target))
    if (Math.abs(proxy.scrollTop - clamped) <= SYNC_EPSILON_PX) {
      expectedProxyTop = null
      return
    }
    proxy.scrollTop = clamped
    expectedProxyTop = proxy.scrollTop
  }

  function setMainScrollTop(target: number): void {
    const maxMain = Math.max(0, main.scrollHeight - main.clientHeight)
    const clamped = Math.min(maxMain, Math.max(0, target))
    if (Math.abs(main.scrollTop - clamped) <= SYNC_EPSILON_PX) {
      expectedMainTop = null
      return
    }
    main.scrollTop = clamped
    expectedMainTop = main.scrollTop
  }

  function syncMetrics(): void {
    if (destroyed) return
    const mainScrollHeight = main.scrollHeight
    const mainClientHeight = main.clientHeight
    const proxyClientHeight = proxy.clientHeight
    lastMainScrollHeight = mainScrollHeight
    lastMainClientHeight = mainClientHeight
    lastProxyClientHeight = proxyClientHeight

    const maxScroll = Math.max(0, mainScrollHeight - mainClientHeight)
    const active = maxScroll > 0 && proxyClientHeight > 0

    proxy.classList.toggle('inactive', !active)
    const nextHeight = active ? `${Math.ceil(proxyClientHeight + maxScroll)}px` : '0px'
    if (spacer.style.height !== nextHeight) {
      spacer.style.height = nextHeight
    }

    if (active) {
      setProxyScrollTop(main.scrollTop)
    } else {
      expectedProxyTop = null
      expectedMainTop = null
      if (proxy.scrollTop !== 0) {
        proxy.scrollTop = 0
      }
    }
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
      return
    }
    if (!proxy.classList.contains('inactive')) {
      setProxyScrollTop(top)
    }
  }

  function onProxyScroll(): void {
    if (destroyed) return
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

  syncMetrics()

  return {
    sync: syncMetrics,
    destroy() {
      if (destroyed) return
      destroyed = true
      if (frame !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame)
        frame = 0
      }
      main.removeEventListener('scroll', onMainScroll)
      proxy.removeEventListener('scroll', onProxyScroll)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      observedChildren.clear()
    },
  }
}
