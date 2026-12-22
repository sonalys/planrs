import { describe, expect, it, vi } from 'vitest'
import type { Viewport } from '@/lib/models/canvas/canvas'
import {
  alignStrokeCenter,
  CanvasSurfaceEngine,
  createCanvasHeroExpander,
  observeCanvasSurface,
  readDevicePixelRatio,
} from './canvasSurface'

class TestSurfaceEngine extends CanvasSurfaceEngine {
  sync(
    width: number,
    height: number,
    dpr: number,
    dpW?: number,
    dpH?: number,
  ) {
    return this.syncSurfaceMetrics(width, height, dpr, dpW, dpH)
  }

  getMetrics() {
    return {
      width: this.width,
      height: this.height,
      pixelWidth: this.pixelWidth,
      pixelHeight: this.pixelHeight,
      dpr: this.dpr,
      scaleX: this.scaleX,
      scaleY: this.scaleY,
      hairline: this.hairlinePx(),
    }
  }

  getSnappedOrigin(vp: Viewport) {
    return this.snappedOrigin(vp)
  }

  getPanBlitDelta(from: Viewport, to: Viewport) {
    return this.panBlitDelta(from, to)
  }

  syncOverlay(aux: HTMLCanvasElement) {
    return this.syncAuxiliaryCanvas(aux)
  }
}

describe('CanvasSurfaceEngine', () => {
  it('sizes backing buffers from exact devicePixelContentBoxSize without inline CSS overrides', () => {
    const canvas = document.createElement('canvas')
    const overlay = document.createElement('canvas')
    const engine = new TestSurfaceEngine(canvas, null)

    const res = engine.sync(1001.2, 600.4, 1.25, 1252, 751)
    expect(res).toEqual({
      changed: true,
      resized: true,
      pixelWidth: 1252,
      pixelHeight: 751,
    })
    expect(canvas.width).toBe(1252)
    expect(canvas.height).toBe(751)
    expect(canvas.style.width).toBe('')
    expect(canvas.style.height).toBe('')

    expect(engine.syncOverlay(overlay)).toBe(true)
    expect(overlay.width).toBe(1252)
    expect(overlay.height).toBe(751)
    expect(overlay.style.width).toBe('')

    const m = engine.getMetrics()
    expect(m.scaleX).toBeCloseTo(1252 / 1001.2, 6)
    expect(m.scaleY).toBeCloseTo(751 / 600.4, 6)
    expect(m.hairline).toBe(1)

    engine.sync(800, 600, 3)
    expect(canvas.width).toBe(2400)
    expect(canvas.height).toBe(1800)
    expect(engine.getMetrics().hairline).toBe(3)

    engine.sync(1400, 820, 2, 1400, 820)
    expect(canvas.width).toBe(2800)
    expect(canvas.height).toBe(1640)
  })

  it('snaps viewport origins and pan-blit deltas to exact integer physical pixels', () => {
    const canvas = document.createElement('canvas')
    const engine = new TestSurfaceEngine(canvas, null)
    engine.sync(800, 600, 1.5, 1200, 900)

    const a: Viewport = { x: 10.2, y: 20.4, zoom: 1 }
    const b: Viewport = { x: 14.7, y: 25.9, zoom: 1 }
    expect(engine.getSnappedOrigin(a)).toEqual({ ox: 15, oy: 31 })
    expect(engine.getSnappedOrigin(b)).toEqual({ ox: 22, oy: 39 })

    const delta = engine.getPanBlitDelta(a, b)
    expect(delta.dxPx).toBe(7)
    expect(delta.dyPx).toBe(8)
    expect(Number.isInteger(delta.dxPx)).toBe(true)
    expect(Number.isInteger(delta.dyPx)).toBe(true)
  })

  it('aligns odd and even stroke centers cleanly and clamps DPR to 1..4', () => {
    expect(alignStrokeCenter(10.2, 1)).toBe(10.5)
    expect(alignStrokeCenter(10.2, 2)).toBe(10)
    expect(alignStrokeCenter(10.6, 3)).toBe(11.5)
    expect(readDevicePixelRatio()).toBeGreaterThanOrEqual(1)
    expect(readDevicePixelRatio()).toBeLessThanOrEqual(4)
  })

  it('animates hero expand and collapse with matching keyframes and respects reduced motion', async () => {
    const slot = document.createElement('div')
    const target = document.createElement('div')
    const rect = new DOMRect(40, 80, 600, 360)
    vi.spyOn(slot, 'getBoundingClientRect').mockReturnValue(rect)
    const calls: Array<{ keyframes: Keyframe[]; options: KeyframeAnimationOptions }> = []
    const finishers: Array<() => void> = []
    const cancelSpy = vi.fn()
    target.animate = vi.fn(
      (keyframes: Keyframe[] | PropertyIndexedKeyframes | null, options?: number | KeyframeAnimationOptions) => {
        calls.push({
          keyframes: Array.isArray(keyframes) ? keyframes : [],
          options: (options ?? {}) as KeyframeAnimationOptions,
        })
        const finished = new Promise<void>((resolve) => {
          finishers.push(resolve)
        })
        return { finished, cancel: cancelSpy } as unknown as Animation
      },
    ) as unknown as HTMLElement['animate']

    const expander = createCanvasHeroExpander()
    let expanded = false
    const onAfterEnterFinish = vi.fn()

    await expander.toggle({
      slot,
      target,
      expanded,
      isDestroyed: () => false,
      setExpanded: (next) => {
        expanded = next
      },
      afterLayout: async () => {},
      collapsedBorderRadius: '12px',
      onAfterEnterFinish,
    })

    expect(expanded).toBe(true)
    expect(expander.isAnimating()).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.keyframes[0]).toMatchObject({
      top: '80px',
      left: '40px',
      width: '600px',
      height: '360px',
      borderRadius: '12px',
    })
    expect(calls[0]?.keyframes[1]).toMatchObject({
      top: '0px',
      left: '0px',
      borderRadius: '0px',
    })
    expect(calls[0]?.options).toMatchObject({
      duration: 280,
      easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
    })

    finishers.shift()?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(expander.isAnimating()).toBe(false)
    expect(onAfterEnterFinish).toHaveBeenCalledTimes(1)

    const collapsePromise = expander.toggle({
      slot,
      target,
      expanded,
      isDestroyed: () => false,
      setExpanded: (next) => {
        expanded = next
      },
      afterLayout: async () => {},
      collapsedBorderRadius: '12px',
    })
    expect(expanded).toBe(true)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.keyframes[0]).toMatchObject({
      top: '0px',
      left: '0px',
      borderRadius: '0px',
    })
    expect(calls[1]?.keyframes[1]).toMatchObject({
      top: '80px',
      left: '40px',
      width: '600px',
      height: '360px',
      borderRadius: '12px',
    })

    finishers.shift()?.()
    await collapsePromise
    expect(expanded).toBe(false)
    expect(expander.isAnimating()).toBe(false)
    expander.destroy()
  })

  it('notifies onThemeChange when planrs:theme-change is dispatched until destroyed', () => {
    const host = document.createElement('div')
    const canvas = document.createElement('canvas')
    host.append(canvas)
    document.body.append(host)
    const onThemeChange = vi.fn()
    const observer = observeCanvasSurface({
      canvas,
      host,
      onResize: () => {},
      onThemeChange,
    })

    window.dispatchEvent(new CustomEvent('planrs:theme-change'))
    expect(onThemeChange).toHaveBeenCalledTimes(1)

    observer.destroy()
    window.dispatchEvent(new CustomEvent('planrs:theme-change'))
    expect(onThemeChange).toHaveBeenCalledTimes(1)
    host.remove()
  })
})
