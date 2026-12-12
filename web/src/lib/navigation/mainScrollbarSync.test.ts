import { describe, expect, it } from 'vitest'
import { bindMainScrollbarProxy } from './mainScrollbarSync'

function mockScrollElement(metrics: {
  clientHeight: number
  scrollHeight: number
}): {
  el: HTMLDivElement
  setMetrics: (next: { clientHeight?: number; scrollHeight?: number }) => void
} {
  const el = document.createElement('div')
  let clientHeight = metrics.clientHeight
  let scrollHeight = metrics.scrollHeight
  let scrollTop = 0

  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    get: () => clientHeight,
  })
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    get: () => scrollHeight,
  })
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      const max = Math.max(0, scrollHeight - clientHeight)
      scrollTop = Math.min(max, Math.max(0, value))
    },
  })

  return {
    el,
    setMetrics(next) {
      if (next.clientHeight !== undefined) clientHeight = next.clientHeight
      if (next.scrollHeight !== undefined) scrollHeight = next.scrollHeight
      const max = Math.max(0, scrollHeight - clientHeight)
      if (scrollTop > max) scrollTop = max
    },
  }
}

describe('bindMainScrollbarProxy (FR-NAV-020)', () => {
  // FR-NAV-020
  it('sizes spacer for exact 1:1 scroll range and syncs bidirectionally without echo loops', () => {
    const main = mockScrollElement({ clientHeight: 800, scrollHeight: 3000 })
    const proxy = mockScrollElement({ clientHeight: 756, scrollHeight: 756 })
    const spacer = document.createElement('div')
    proxy.el.append(spacer)

    const syncProxyHeight = () => {
      const parsed = Number.parseFloat(spacer.style.height) || 0
      proxy.setMetrics({ scrollHeight: Math.max(proxy.el.clientHeight, parsed) })
    }

    const handle = bindMainScrollbarProxy(main.el, proxy.el, spacer)
    syncProxyHeight()

    // maxScroll = 3000 - 800 = 2200 -> spacer = 756 + 2200 = 2956 -> proxyMax = 2200
    expect(spacer.style.height).toBe('2956px')
    expect(proxy.el.classList.contains('inactive')).toBe(false)

    // Scrolling main syncs proxy 1:1
    main.el.scrollTop = 640
    main.el.dispatchEvent(new Event('scroll'))
    expect(proxy.el.scrollTop).toBe(640)

    // Async echo scroll event from proxy does not fight main
    let mainScrollWrites = 0
    const origScrollTop = Object.getOwnPropertyDescriptor(main.el, 'scrollTop')
    Object.defineProperty(main.el, 'scrollTop', {
      configurable: true,
      get: () => origScrollTop?.get?.call(main.el) ?? 0,
      set: (value: number) => {
        mainScrollWrites += 1
        origScrollTop?.set?.call(main.el, value)
      },
    })
    proxy.el.dispatchEvent(new Event('scroll'))
    expect(mainScrollWrites).toBe(0)

    // User dragging proxy syncs main 1:1 all the way to bottom
    proxy.el.scrollTop = 2200
    proxy.el.dispatchEvent(new Event('scroll'))
    expect(main.el.scrollTop).toBe(2200)
    expect(mainScrollWrites).toBe(1)

    // Async echo from main does not fight proxy
    main.el.dispatchEvent(new Event('scroll'))
    expect(proxy.el.scrollTop).toBe(2200)

    // Dynamic content shrinking below viewport hides the proxy
    main.setMetrics({ scrollHeight: 700 })
    handle.sync()
    syncProxyHeight()
    expect(proxy.el.classList.contains('inactive')).toBe(true)
    expect(spacer.style.height).toBe('0px')
    expect(proxy.el.scrollTop).toBe(0)

    // Hidden proxy (e.g. auth-mode / pointer: coarse where clientHeight === 0) stays inactive
    main.setMetrics({ scrollHeight: 3000 })
    proxy.setMetrics({ clientHeight: 0 })
    handle.sync()
    expect(proxy.el.classList.contains('inactive')).toBe(true)
    expect(spacer.style.height).toBe('0px')

    handle.destroy()
    // After destroy, scroll events no longer mutate proxy
    proxy.setMetrics({ clientHeight: 756, scrollHeight: 2956 })
    main.el.scrollTop = 500
    main.el.dispatchEvent(new Event('scroll'))
    expect(proxy.el.scrollTop).toBe(0)
  })
})
