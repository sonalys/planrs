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
  it('sizes spacer for exact 1:1 scroll range and syncs bidirectionally without echo loops', () => {
    const main = mockScrollElement({ clientHeight: 800, scrollHeight: 3000 })
    const proxy = mockScrollElement({ clientHeight: 756, scrollHeight: 756 })
    const spacer = document.createElement('div')
    proxy.el.append(spacer)

    const syncProxyHeight = () => {
      const parsed = Number.parseFloat(spacer.style.height) || 0
      proxy.setMetrics({
        scrollHeight: Math.max(proxy.el.clientHeight, parsed),
      })
    }

    const handle = bindMainScrollbarProxy(main.el, proxy.el, spacer)
    syncProxyHeight()
    expect(spacer.style.height).toBe('2956px')
    expect(proxy.el.classList.contains('inactive')).toBe(false)
    main.el.scrollTop = 640
    main.el.dispatchEvent(new Event('scroll'))
    expect(proxy.el.scrollTop).toBe(640)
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
    proxy.el.scrollTop = 2200
    proxy.el.dispatchEvent(new Event('scroll'))
    expect(main.el.scrollTop).toBe(2200)
    expect(mainScrollWrites).toBe(1)
    main.el.dispatchEvent(new Event('scroll'))
    expect(proxy.el.scrollTop).toBe(2200)
    main.setMetrics({ scrollHeight: 700 })
    handle.sync()
    syncProxyHeight()
    expect(proxy.el.classList.contains('inactive')).toBe(true)
    expect(spacer.style.height).toBe('0px')
    expect(proxy.el.scrollTop).toBe(0)
    main.setMetrics({ scrollHeight: 3000 })
    proxy.setMetrics({ clientHeight: 0 })
    handle.sync()
    expect(proxy.el.classList.contains('inactive')).toBe(true)
    expect(spacer.style.height).toBe('0px')

    handle.destroy()
    proxy.setMetrics({ clientHeight: 756, scrollHeight: 2956 })
    main.el.scrollTop = 500
    main.el.dispatchEvent(new Event('scroll'))
    expect(proxy.el.scrollTop).toBe(0)
  })

  it('scrubs main scrollTop via touch/click drag on the interactive track and thumb', () => {
    const main = mockScrollElement({ clientHeight: 800, scrollHeight: 3000 })
    const proxy = mockScrollElement({ clientHeight: 756, scrollHeight: 756 })
    const spacer = document.createElement('div')
    const track = document.createElement('div')
    const thumb = document.createElement('div')
    track.append(thumb)
    proxy.el.append(spacer, track)

    let currentThumbY = 0
    track.getBoundingClientRect = () =>
      ({
        top: 44,
        bottom: 800,
        left: 372,
        right: 390,
        width: 18,
        height: 756,
        x: 372,
        y: 44,
        toJSON: () => {},
      }) as DOMRect
    thumb.getBoundingClientRect = () => {
      const h = Number.parseFloat(thumb.style.height) || 0
      const match = /translate3d\(0,\s*([\d.]+)px,\s*0\)/.exec(
        thumb.style.transform,
      )
      currentThumbY = match ? Number.parseFloat(match[1] ?? '0') : 0
      return {
        top: 44 + currentThumbY,
        bottom: 44 + currentThumbY + h,
        left: 383,
        right: 387,
        width: 4,
        height: h,
        x: 383,
        y: 44 + currentThumbY,
        toJSON: () => {},
      } as DOMRect
    }

    const handle = bindMainScrollbarProxy(main.el, proxy.el, spacer, {
      touchTrack: track,
      touchThumb: thumb,
    })

    const expectedThumbHeight = Math.round((800 / 3000) * 756)
    expect(thumb.style.height).toBe(`${expectedThumbHeight}px`)

    const dispatchPointer = (
      type: string,
      clientY: number,
      pointerId = 1,
      pointerType = 'touch',
    ) => {
      const event = new Event(type, { bubbles: true, cancelable: true }) as Event & {
        pointerId: number
        pointerType: string
        button: number
        clientY: number
      }
      Object.defineProperties(event, {
        pointerId: { value: pointerId },
        pointerType: { value: pointerType },
        button: { value: 0 },
        clientY: { value: clientY },
      })
      track.dispatchEvent(event)
    }

    dispatchPointer('pointerdown', 44 + expectedThumbHeight / 2)
    expect(proxy.el.classList.contains('is-dragging')).toBe(true)
    expect(main.el.scrollTop).toBe(0)

    const maxThumbY = 756 - expectedThumbHeight
    dispatchPointer('pointermove', 44 + expectedThumbHeight / 2 + maxThumbY / 2)
    expect(main.el.scrollTop).toBeCloseTo(1100, 0)
    dispatchPointer('pointerup', 44 + expectedThumbHeight / 2 + maxThumbY / 2)
    expect(proxy.el.classList.contains('is-dragging')).toBe(false)

    dispatchPointer('pointerdown', 44 + 756, 2, 'mouse')
    expect(main.el.scrollTop).toBeCloseTo(2200, 0)
    dispatchPointer('pointerup', 44 + 756, 2, 'mouse')

    handle.destroy()
    expect(proxy.el.classList.contains('is-dragging')).toBe(false)
    dispatchPointer('pointerdown', 44, 3, 'touch')
    expect(main.el.scrollTop).toBeCloseTo(2200, 0)
  })
})
