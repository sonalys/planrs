export interface MainScrollbarSyncHandle {
  sync: () => void

  destroy: () => void
}

export interface MainScrollbarSyncOptions {
  deferInitialSync?: boolean
}

const SYNC_EPSILON_PX = 0.5
const ECHO_TOLERANCE_PX = 1

export function bindMainScrollbarProxy(
  main: HTMLElement,
  proxy: HTMLElement,
  spacer: HTMLElement,
  options?: MainScrollbarSyncOptions,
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
    } else {
      expectedProxyTop = null
      expectedMainTop = null
      if (currentProxyScrollTop !== 0) {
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
