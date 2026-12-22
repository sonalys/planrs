import { render, screen } from '@testing-library/svelte'
import { createRawSnippet, mount, unmount } from 'svelte'
import { cdp, page, userEvent } from 'vitest/browser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
import type { AwarenessCanvasDrag } from '@/lib/collab/awareness'
import {
  arrowRenderStrokeWidth,
  type CanvasObject,
  type Point,
  type Rect,
  type Viewport,
} from '@/lib/models/canvas/canvas'
import type { CanvasEmbedContext } from '@/lib/models/canvas/canvasBlock'
import {
  canvasObjectId,
  documentId,
  newSectionId,
  type CanvasObjectId,
  userId,
} from '@/lib/models/ids'
import { serializeCanvasObjectsClipboard } from '@/lib/editor/pageClipboard'
import CanvasBlock from './CanvasBlock.svelte'
import CanvasLinkPanel from './CanvasLinkPanel.svelte'
import CanvasImageEmbed from '@/lib/components/app/canvas/CanvasImageEmbed.svelte'
import CanvasLinkEmbed from '@/lib/components/app/canvas/CanvasLinkEmbed.svelte'
import {
  clearThemePreview,
  setThemePreference,
  setThemePreview,
} from '@/lib/app/core/theme.svelte'
import { defaultThemeManifest } from '@/lib/models/theme/builtins'

const first = canvasObjectId('0190a000-0000-7000-8000-00000000e001')
const second = canvasObjectId('0190a000-0000-7000-8000-00000000e002')
const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000e003')

function shape(
  id: CanvasObjectId,
  values: Partial<CanvasObject> = {},
): CanvasObject {
  return {
    id,
    shape: 'rectangle',
    x: 20,
    y: 40,
    width: 80,
    height: 60,
    text: '',
    fill: 'transparent',
    stroke: 'ink',
    text_color: 'ink',
    font_size: 'm',
    stroke_width: 2,
    stroke_style: 'solid',
    arrow_style: 'elbow',
    corner: 'round',
    text_align: 'center',
    text_valign: 'middle',
    scale: 1,
    links: {},
    locked: [],
    start: null,
    end: null,
    start_anchor: null,
    end_anchor: null,
    points: [],
    group: null,
    ...values,
  }
}

let block = 0

function surfacePointFor(vp: Viewport, point: Point): Point {
  return {
    x: point.x * vp.zoom + vp.x,
    y: point.y * vp.zoom + vp.y,
  }
}

function clientRectFor(
  surface: HTMLElement,
  vp: Viewport,
  rect: Rect,
): {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
} {
  const box = surface.getBoundingClientRect()
  const left = box.left + rect.x * vp.zoom + vp.x
  const top = box.top + rect.y * vp.zoom + vp.y
  const width = rect.width * vp.zoom
  const height = rect.height * vp.zoom
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  }
}

async function bentArrow() {
  const onchange = vi.fn()
  block += 1
  const view = render(CanvasBlock, {
    props: {
      sectionId: `canvas-browser-${block}`,
      objects: [
        shape(first),
        shape(second, { x: 260, y: 40 }),
        shape(arrow, {
          shape: 'arrow',
          start: first,
          end: second,
          start_anchor: 'e',
          end_anchor: 'w',
          points: [
            { x: 180, y: 200 },
            { x: 220, y: 200 },
          ],
        }),
      ],
      height: 420,
      canWrite: true,
      oncreate: vi.fn(async () => null),
      onchange,
      onremove: vi.fn(),
      onduplicate: vi.fn(async () => []),
      onlayer: vi.fn(),
      onheight: vi.fn(),
      onlink: vi.fn(),
      onunlink: vi.fn(),
      onpointer: vi.fn(),
      onselection: vi.fn(),
      onview: vi.fn(),
      onexit: vi.fn(),
      onvalue: vi.fn(),
    },
  })
  const surface = view.container.querySelector<HTMLElement>('.canvas-surface')
  if (!surface) throw new Error('the arrow is not drawn')
  const route = view.component.getCanvasDebugState().routes.get(arrow)
  if (!route || route.path.length < 2) throw new Error('the arrow is not drawn')
  const p0 = route.path[0] as Point
  const p1 = route.path[1] as Point
  const clickWorld = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 }
  const clickSurface = surfacePointFor(view.component.getViewport(), clickWorld)
  await userEvent.click(surface, {
    position: clickSurface,
  })
  await expect
    .poll(() => view.component.getCanvasDebugState().editedArrow?.id ?? null)
    .toBe(arrow)
  const dotPos = (index: number): Point => {
    const edited = view.component.getCanvasDebugState().editedArrow
    const pt = edited?.points[index]
    if (!pt) throw new Error(`no dot ${index}`)
    return surfacePointFor(view.component.getViewport(), pt)
  }
  const dotClient = (index: number): Point => {
    const box = surface.getBoundingClientRect()
    const pos = dotPos(index)
    return { x: box.left + pos.x, y: box.top + pos.y }
  }
  return { ...view, surface, onchange, dotPos, dotClient }
}

describe('CanvasBlock dots with real input', () => {
  it('removes a dot that is double-clicked, and nothing else', async () => {
    const { surface, dotPos, onchange } = await bentArrow()
    await userEvent.dblClick(surface, { position: dotPos(0) })
    await expect.poll(() => onchange.mock.calls.length).toBe(1)
    expect(onchange).toHaveBeenCalledWith([
      { id: arrow, values: { points: [{ x: 220, y: 200 }] } },
    ])
  })
  it('removes a dot double-clicked at the corner of where it can be hit', async () => {
    const { surface, dotPos, onchange, container } = await bentArrow()
    const pt = dotPos(0)
    const reach = 11.5
    await userEvent.dblClick(surface, {
      position: {
        x: pt.x + reach * 0.9,
        y: pt.y - reach * 0.9,
      },
    })
    await expect.poll(() => onchange.mock.calls.length).toBe(1)
    expect(onchange).toHaveBeenCalledWith([
      { id: arrow, values: { points: [{ x: 220, y: 200 }] } },
    ])
    expect(container.querySelector('.canvas-text-editor')).toBeNull()
  })
  it('offers Remove dot first when a dot is right-clicked', async () => {
    const { surface, dotPos, onchange } = await bentArrow()
    await userEvent.click(surface, { button: 'right', position: dotPos(1) })
    const items = screen.getAllByRole('menuitem')
    expect(items[0]).toHaveAccessibleName('Remove dot')
    await userEvent.click(screen.getByRole('menuitem', { name: 'Remove dot' }))
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: arrow, values: { points: [{ x: 180, y: 200 }] } },
    ])
    expect(screen.queryByRole('menu')).toBeNull()
  })
  it('draws dots that stand out from the sheet and grow under the pointer', async () => {
    const { container, surface, component, dotPos, dotClient } =
      await bentArrow()
    const canvas = container.querySelector<HTMLCanvasElement>(
      '.canvas-render-layer',
    )
    if (!canvas) throw new Error('missing render canvas')
    const debug = component.getCanvasDebugState()
    const route = debug.routes.get(arrow)
    const midpoint = route?.midpoints.find(
      (mp) => mp.span * debug.viewport.zoom >= 36,
    )
    if (!midpoint || !debug.theme) throw new Error('no faint dot or theme')
    expect(
      contrast(resolvedRgb(debug.theme.accent), resolvedRgb(debug.theme.paper)),
    ).toBeGreaterThanOrEqual(3)

    component.flushCanvas()
    const beforeImg = await shown(canvas)
    const canvasBox = canvas.getBoundingClientRect()
    const scaleX = beforeImg.width / Math.max(1, canvasBox.width)
    const scaleY = beforeImg.height / Math.max(1, canvasBox.height)
    const countAccentNear = (img: ImageData, pt: Point, radiusCss: number) => {
      const cx = Math.round(pt.x * scaleX)
      const cy = Math.round(pt.y * scaleY)
      const rx = Math.round(radiusCss * scaleX)
      const ry = Math.round(radiusCss * scaleY)
      const [pr, pg, pb] = parseRgbTuple(
        resolvedRgb(debug.theme?.paper ?? '#ffffff'),
      )
      let hits = 0
      for (
        let y = Math.max(0, cy - ry);
        y <= Math.min(img.height - 1, cy + ry);
        y += 1
      ) {
        for (
          let x = Math.max(0, cx - rx);
          x <= Math.min(img.width - 1, cx + rx);
          x += 1
        ) {
          const i = (y * img.width + x) * 4
          const diff =
            Math.abs((img.data[i] ?? 0) - pr) +
            Math.abs((img.data[i + 1] ?? 0) - pg) +
            Math.abs((img.data[i + 2] ?? 0) - pb)
          if (diff > 60) hits += 1
        }
      }
      return hits
    }
    const dot0 = dotPos(0)
    const midPt = surfacePointFor(component.getViewport(), midpoint.point)
    const beforeDotPixels = countAccentNear(beforeImg, dot0, 10)
    const faintPixels = countAccentNear(beforeImg, midPt, 8)
    expect(beforeDotPixels).toBeGreaterThan(20)
    expect(faintPixels).toBeGreaterThan(10)

    const client = dotClient(0)
    surface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        clientX: client.x,
        clientY: client.y,
        pointerId: 1,
        pointerType: 'mouse',
      }),
    )
    await expect
      .poll(() => component.getCanvasDebugState().hoveredControl)
      .toEqual({ kind: 'point', index: 0 })
    component.flushCanvas()
    const afterImg = await shown(canvas)
    const afterDotPixels = countAccentNear(afterImg, dot0, 12)
    expect(afterDotPixels).toBeGreaterThan(beforeDotPixels)
  })
})

describe('CanvasBlock style choices as Chromium draws them', () => {
  it('draws each border and corner choice as what it does', async () => {
    block += 1
    render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-${block}`,
        objects: [shape(first)],
        height: 800,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })
    const surface = document.querySelector<HTMLElement>('.canvas-surface')
    surface?.focus()
    const rectBtn = screen.getByRole('button', { name: 'Rectangle' })
    await userEvent.click(rectBtn)
    await userEvent.click(rectBtn)
    const icon = async (name: string) => {
      const button = screen.getByRole('button', { name })
      button.scrollIntoView({ block: 'center' })
      const svg = button.querySelector('svg')
      if (!svg) throw new Error(`no icon for ${name}`)
      return shown(svg)
    }
    const across = (image: ImageData, unit: number) =>
      marks(image, Math.round((image.height * unit) / 20))
    expect(across(await icon('Solid border'), 10)).toBe(1)
    expect(across(await icon('Dashed border'), 10)).toBe(3)
    expect(across(await icon('Dotted border'), 10)).toBe(5)
    for (const name of ['Rounded corners', 'Straight corners']) {
      const image = await icon(name)
      expect(across(image, 5), name).toBeGreaterThan(0)
      const inside = Math.round(image.width * 0.75)
      expect(inked(image, inside, Math.round(image.height * 0.75)), name).toBe(
        false,
      )
    }
  })
})

async function shown(element: Element): Promise<ImageData> {
  const rect = element.getBoundingClientRect()
  const start = framePoint(rect.left, rect.top)
  const end = framePoint(rect.right, rect.bottom)
  const session = cdp() as unknown as {
    send: (method: string, params: object) => Promise<{ data: string }>
  }
  const { data } = await session.send('Page.captureScreenshot', {
    format: 'png',
    clip: {
      x: start.x,
      y: start.y,
      width: end.x - start.x,
      height: end.y - start.y,
      scale: 4,
    },
  })
  const image = new Image()
  image.src = `data:image/png;base64,${data}`
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = image.naturalWidth
  canvas.height = image.naturalHeight
  const context = canvas.getContext('2d')
  if (!context) throw new Error('no 2d context')
  context.drawImage(image, 0, 0)
  return context.getImageData(0, 0, canvas.width, canvas.height)
}

function inked(image: ImageData, x: number, y: number): boolean {
  const at = (px: number, py: number) => {
    const index = (py * image.width + px) * 4
    return [0, 1, 2].map((channel) => image.data[index + channel] ?? 0)
  }
  const ground = at(0, 0)
  const difference = at(x, y).reduce(
    (sum, value, channel) => sum + Math.abs(value - (ground[channel] ?? 0)),
    0,
  )
  return difference > 150
}

function marks(image: ImageData, row: number): number {
  let count = 0
  let inside = false
  for (let x = 0; x < image.width; x += 1) {
    const ink = inked(image, x, row)
    if (ink && !inside) count += 1
    inside = ink
  }
  return count
}

function contrast(a: string, b: string): number {
  const luminance = (color: string) => {
    const [r, g, bl] = (color.match(/[\d.]+/g) ?? []).map(Number)
    const linear = (channel = 0) => {
      const value = channel / 255
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(bl)
  }
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return ((high ?? 0) + 0.05) / ((low ?? 0) + 0.05)
}

function framePoint(x: number, y: number): { x: number; y: number } {
  const frame = window.frameElement?.getBoundingClientRect()
  const scale =
    frame && window.innerWidth > 0 ? frame.width / window.innerWidth : 1
  return {
    x: (frame?.left ?? 0) + x * scale,
    y: (frame?.top ?? 0) + y * scale,
  }
}

async function touch(
  type: 'touchStart' | 'touchMove' | 'touchEnd',
  fingers: Array<{ x: number; y: number }>,
): Promise<void> {
  const session = cdp() as unknown as {
    send: (method: string, params: object) => Promise<unknown>
  }
  await session.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: fingers.map((finger, id) => ({
      ...framePoint(finger.x, finger.y),
      id,
    })),
  })
}

async function mouse(
  type: 'mousePressed' | 'mouseMoved' | 'mouseReleased',
  at: { x: number; y: number },
): Promise<void> {
  const session = cdp() as unknown as {
    send: (method: string, params: object) => Promise<unknown>
  }
  await session.send('Input.dispatchMouseEvent', {
    type,
    ...framePoint(at.x, at.y),
    button: 'left',
    buttons: type === 'mouseReleased' ? 0 : 1,
    clickCount: type === 'mouseMoved' ? 0 : 1,
  })
}

describe('CanvasBlock block objects with real input', () => {
  const lower = canvasObjectId('0190a000-0000-7000-8000-00000000e004')
  const upper = canvasObjectId('0190a000-0000-7000-8000-00000000e005')

  function blocks(objects: CanvasObject[]) {
    const onchange = vi.fn()
    block += 1
    const blockContent = createRawSnippet<[CanvasEmbedContext]>((context) => ({
      render: () =>
        `<div data-test-embed="${context().objectId}"><div data-test-layer style="position: absolute; inset: 0; z-index: 5"><button type="button">Cell</button></div></div>`,
    }))
    const view = render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-${block}`,
        objects,
        blockContent,
        height: 420,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange,
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })
    const bar = (id: CanvasObjectId) => {
      const element = view.container.querySelector<HTMLElement>(
        `[data-canvas-block-bar="${id}"]`,
      )
      if (!element) throw new Error(`no top bar for ${id}`)
      return element
    }
    const selected = () =>
      [
        ...view.container.querySelectorAll<HTMLElement>(
          '.canvas-object.selected',
        ),
      ].map((element) => element.dataset.canvasObject)
    return { ...view, onchange, bar, selected }
  }

  const blockObject = (
    id: CanvasObjectId,
    values: Partial<CanvasObject> = {},
  ) =>
    shape(id, {
      shape: 'block',
      width: 300,
      height: 200,
      block: { type: 'checklist' },
      ...values,
    })
  it('leaves a press in the content to the block and moves it by its top bar', async () => {
    const { container, onchange, bar, selected } = blocks([blockObject(upper)])
    const button = container.querySelector<HTMLButtonElement>(
      `[data-test-embed="${upper}"] button`,
    )
    if (!button) throw new Error('no content')
    await userEvent.click(button)
    expect(selected()).toEqual([])
    expect(document.activeElement).toBe(button)
    expect(onchange).not.toHaveBeenCalled()
    const world = container.querySelector<HTMLElement>('.canvas-world')
    const zoom = Number(
      world?.style.transform.match(/scale\(([\d.]+)\)/)?.[1] ?? 1,
    )
    const box = bar(upper).getBoundingClientRect()
    const start = { x: box.left + 60, y: box.top + box.height / 2 }
    await mouse('mousePressed', start)
    for (let step = 1; step <= 4; step += 1) {
      await mouse('mouseMoved', {
        x: start.x + step * 10,
        y: start.y + step * 6,
      })
    }
    await mouse('mouseReleased', { x: start.x + 40, y: start.y + 24 })
    await expect.poll(() => onchange.mock.calls.length).toBe(1)
    expect(onchange).toHaveBeenCalledWith([
      {
        id: upper,
        values: {
          x: 20 + Math.round(40 / zoom),
          y: 40 + Math.round(24 / zoom),
        },
      },
    ])
    expect(selected()).toEqual([upper])
  })
  it('keeps the raised layers of a block object beneath the objects above it', () => {
    const { bar } = blocks([
      blockObject(lower, { x: 20, y: 40 }),
      blockObject(upper, { x: 100, y: 100 }),
    ])
    const box = bar(upper).getBoundingClientRect()
    const hit = document.elementFromPoint(
      box.left + box.width / 2,
      box.top + box.height / 2,
    )
    expect(hit?.closest('[data-canvas-block-bar]')).toBe(bar(upper))
  })
})

describe('CanvasBlock with real fingers', () => {
  afterEach(async () => {
    await touch('touchEnd', []).catch(() => undefined)
  })

  function watchMoves() {
    const moves: Array<{ fingers: number; kept: boolean }> = []
    const listener = (event: TouchEvent) =>
      moves.push({
        fingers: event.touches.length,
        kept: event.defaultPrevented,
      })
    window.addEventListener('touchmove', listener)
    return {
      moves,
      stop: () => window.removeEventListener('touchmove', listener),
    }
  }
  it('scrolls and zooms with two fingers and keeps them from the page', async () => {
    const { container, component, onchange } = await bentArrow()
    const surface = container.querySelector<HTMLElement>('.canvas-surface')
    if (!surface) throw new Error('no canvas surface')
    const box = surface.getBoundingClientRect()
    const at = (x: number, y: number) => ({ x: box.left + x, y: box.top + y })
    const before = { ...component.getViewport() }
    const watch = watchMoves()
    let fingers = [at(100, 200), at(160, 200)]
    await touch('touchStart', [fingers[0] as { x: number; y: number }])
    await touch('touchStart', fingers)
    for (let step = 1; step <= 5; step += 1) {
      fingers = [at(100, 200 + step * 10), at(160, 200 + step * 10)]
      await touch('touchMove', fingers)
    }
    await new Promise((resolve) => requestAnimationFrame(resolve))
    const panned = { ...component.getViewport() }
    expect(panned.zoom).toBeCloseTo(before.zoom)
    expect(panned.y - before.y).toBeCloseTo(50, 0)
    for (let step = 1; step <= 6; step += 1) {
      fingers = [at(100 - step * 5, 250), at(160 + step * 5, 250)]
      await touch('touchMove', fingers)
    }
    await touch('touchEnd', [])
    const zoomed = { ...component.getViewport() }
    expect(zoomed.zoom).toBeCloseTo(before.zoom * 2, 1)
    const first = {
      x: (130 - before.x) / before.zoom,
      y: (200 - before.y) / before.zoom,
    }
    expect(first.x * zoomed.zoom + zoomed.x).toBeCloseTo(130, 0)
    expect(first.y * zoomed.zoom + zoomed.y).toBeCloseTo(250, 0)
    watch.stop()
    const twoFinger = watch.moves.filter((move) => move.fingers === 2)
    expect(twoFinger.length).toBeGreaterThan(0)
    expect(twoFinger.every((move) => move.kept)).toBe(true)
    expect(onchange).not.toHaveBeenCalled()
  })
  it('keeps two fingers from the page when one lands on a dot of a canvas not in use', async () => {
    const { container, component, dotClient } = await bentArrow()
    const surface = container.querySelector<HTMLElement>('.canvas-surface')
    if (!surface) throw new Error('no canvas surface')
    surface.blur()
    const box = surface.getBoundingClientRect()
    const before = { ...component.getViewport() }
    const watch = watchMoves()
    const a = dotClient(0)
    const b = { x: box.left + 40, y: box.top + 120 }
    await touch('touchStart', [a])
    await touch('touchStart', [a, b])
    for (let step = 1; step <= 4; step += 1) {
      await touch('touchMove', [
        { x: a.x, y: a.y + step * 10 },
        { x: b.x, y: b.y + step * 10 },
      ])
    }
    await touch('touchEnd', [])
    watch.stop()
    const twoFinger = watch.moves.filter((move) => move.fingers === 2)
    expect(twoFinger.length).toBeGreaterThan(0)
    expect(twoFinger.every((move) => move.kept)).toBe(true)
    expect(component.getViewport().y - before.y).toBeCloseTo(40, 0)
  })
  it('leaves one finger to the page over a canvas not in use', async () => {
    const { container } = await bentArrow()
    const surface = container.querySelector<HTMLElement>('.canvas-surface')
    if (!surface) throw new Error('no canvas surface')
    surface.blur()
    const box = surface.getBoundingClientRect()
    const watch = watchMoves()
    await touch('touchStart', [{ x: box.left + 30, y: box.top + 300 }])
    for (let step = 1; step <= 4; step += 1) {
      await touch('touchMove', [
        { x: box.left + 30, y: box.top + 300 - step * 15 },
      ])
    }
    await touch('touchEnd', [])
    watch.stop()
    expect(watch.moves.length).toBeGreaterThan(0)
    expect(watch.moves.some((move) => move.kept)).toBe(false)
  })
  it('keeps the touch-hold context menu open after lifting the finger and lets the user tap a menu entry', async () => {
    await page.viewport(800, 600)
    block += 1
    const onduplicate = vi.fn(async () => [])
    const targetSpec = shape(first, { x: 80, y: 120, width: 120, height: 60 })
    const { container, component } = render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-${block}`,
        objects: [targetSpec],
        height: 420,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate,
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })
    const surface = container.querySelector<HTMLElement>('.canvas-surface')
    if (!surface) throw new Error('missing canvas surface')
    const objRect = clientRectFor(surface, component.getViewport(), targetSpec)
    const holdPt = {
      x: Math.round(objRect.left + objRect.width / 2),
      y: Math.round(objRect.top + objRect.height / 2),
    }

    await touch('touchStart', [holdPt])

    const ctxMenu = await vi.waitFor(
      () => {
        const el = container.querySelector<HTMLElement>('.canvas-menu')
        if (!el?.matches(':popover-open')) {
          throw new Error('touch-hold canvas menu did not open while held')
        }
        return el
      },
      { timeout: 1500 },
    )

    const trailingContextMenu = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: holdPt.x,
      clientY: holdPt.y,
    })
    surface.dispatchEvent(trailingContextMenu)
    expect(trailingContextMenu.defaultPrevented).toBe(true)

    await touch('touchEnd', [])
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(ctxMenu.matches(':popover-open')).toBe(true)
    expect(ctxMenu.getBoundingClientRect().height).toBeGreaterThan(100)

    const propsItem = screen.getByRole('menuitem', { name: 'Properties…' })
    const itemBox = propsItem.getBoundingClientRect()
    const tapPt = {
      x: Math.round(itemBox.left + itemBox.width / 2),
      y: Math.round(itemBox.top + itemBox.height / 2),
    }
    await touch('touchStart', [tapPt])
    await touch('touchEnd', [])

    await vi.waitFor(() => {
      expect(
        container.querySelector<HTMLElement>('.canvas-panel.floating'),
      ).not.toBeNull()
    })
    expect(container.querySelector('.canvas-menu')).toBeNull()
  })
  it('keeps the canvas menu open when touch contextmenu fires before the hold timer expires', async () => {
    await page.viewport(800, 600)
    block += 1
    const onduplicate = vi.fn(async () => [])
    const targetSpec = shape(first, { x: 80, y: 120, width: 120, height: 60 })
    const { container, component } = render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-${block}`,
        objects: [targetSpec],
        height: 420,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate,
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })
    const surface = container.querySelector<HTMLElement>('.canvas-surface')
    if (!surface) throw new Error('missing canvas surface')
    const objRect = clientRectFor(surface, component.getViewport(), targetSpec)
    const holdPt = {
      x: Math.round(objRect.left + objRect.width / 2),
      y: Math.round(objRect.top + objRect.height / 2),
    }

    await touch('touchStart', [holdPt])
    const earlyContextMenu = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: holdPt.x,
      clientY: holdPt.y,
    })
    surface.dispatchEvent(earlyContextMenu)
    expect(earlyContextMenu.defaultPrevented).toBe(true)

    const ctxMenu = await vi.waitFor(() => {
      const el = container.querySelector<HTMLElement>('.canvas-menu')
      if (!el?.matches(':popover-open')) {
        throw new Error('touch contextmenu canvas menu did not open')
      }
      return el
    })

    await touch('touchEnd', [])
    await new Promise((resolve) => setTimeout(resolve, 650))

    expect(ctxMenu.matches(':popover-open')).toBe(true)

    const duplicateItem = screen.getByRole('menuitem', { name: /Duplicate/ })
    const itemBox = duplicateItem.getBoundingClientRect()
    const tapPt = {
      x: Math.round(itemBox.left + itemBox.width / 2),
      y: Math.round(itemBox.top + itemBox.height / 2),
    }
    await touch('touchStart', [tapPt])
    await touch('touchEnd', [])

    await vi.waitFor(() => {
      expect(onduplicate).toHaveBeenCalledTimes(1)
    })
    expect(container.querySelector('.canvas-menu')).toBeNull()
  })
})

describe('CanvasBlock usability in Chromium', () => {
  afterEach(async () => {
    await page.viewport(1024, 768)
  })
  it('returns focus and selection to the canvas when Escape is pressed inside an embedded ProseMirror checklist editor', async () => {
    await page.viewport(1024, 768)
    const checklistId = canvasObjectId('0190a000-0000-7000-8000-00000000e011')
    block += 1
    const blockContent = createRawSnippet<[CanvasEmbedContext]>(() => ({
      render: () => `<div data-test-checklist-host></div>`,
      setup(target) {
        const instance = mount(RichTextEditor, {
          target,
          props: {
            value: '<p>Launch item</p>',
            compact: true,
            inlineOnly: true,
            singleLine: true,
            ariaLabel: 'Checklist entry',
          },
        })
        return () => {
          void unmount(instance)
        }
      },
    }))
    const { container } = render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-${block}`,
        objects: [
          shape(checklistId, {
            shape: 'block',
            x: 60,
            y: 80,
            width: 300,
            height: 200,
            block: { type: 'checklist' },
          }),
        ],
        blockContent,
        height: 420,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })

    const editor = await expect
      .poll(() =>
        container.querySelector<HTMLElement>(
          `[data-canvas-object="${checklistId}"] .rich-text-content`,
        ),
      )
      .not.toBeNull()
      .then(() =>
        container.querySelector<HTMLElement>(
          `[data-canvas-object="${checklistId}"] .rich-text-content`,
        ),
      )
    if (!editor) throw new Error('no rich text editor')
    await userEvent.click(editor)
    expect(editor.contains(document.activeElement)).toBe(true)

    await userEvent.keyboard('{Escape}')

    const surface = container.querySelector<HTMLElement>('.canvas-surface')
    expect(document.activeElement).toBe(surface)
    const selected = [
      ...container.querySelectorAll<HTMLElement>('.canvas-object.selected'),
    ].map((el) => el.dataset.canvasObject)
    expect(selected).toEqual([checklistId])
  })
  it('stacks the Link embed Edit link form cleanly inside narrow frames without clipping', async () => {
    await page.viewport(1024, 768)
    for (const width of [126, 200]) {
      const host = document.createElement('div')
      host.style.width = `${width}px`
      host.style.height = '130px'
      host.style.overflow = 'hidden'
      document.body.appendChild(host)
      const view = render(CanvasLinkEmbed, {
        target: host,
        props: {
          ctx: {
            sectionId: 'canvas',
            objectId: first,
            block: {
              type: 'link',
              link: {
                href: 'https://example.com/a',
                preview: { title: 'Example', description: 'Desc', site: 'Ex' },
              },
            },
            text: '',
            canWrite: true,
            inView: false,
            width,
            height: 130,
            zoom: 1,
            selected: false,
          },
        },
      })
      try {
        const editBtn = host.querySelector<HTMLButtonElement>(
          'button[aria-label="Edit link"]',
        )
        if (!editBtn) throw new Error('missing Edit link button')
        await userEvent.click(editBtn)
        const input = host.querySelector<HTMLInputElement>('input[type="url"]')
        const saveBtn = [...host.querySelectorAll('button')].find(
          (b) => b.textContent?.trim() === 'Save',
        )
        const cancelBtn = [...host.querySelectorAll('button')].find(
          (b) => b.textContent?.trim() === 'Cancel',
        )
        if (!input || !saveBtn || !cancelBtn)
          throw new Error('missing edit form controls')
        const hostRect = host.getBoundingClientRect()
        const inputRect = input.getBoundingClientRect()
        const saveRect = saveBtn.getBoundingClientRect()
        const cancelRect = cancelBtn.getBoundingClientRect()
        expect(inputRect.width, `width=${width}`).toBeGreaterThanOrEqual(90)
        expect(inputRect.right, `width=${width}`).toBeLessThanOrEqual(
          hostRect.right + 1,
        )
        expect(saveRect.top, `width=${width}`).toBeGreaterThanOrEqual(
          inputRect.bottom - 1,
        )
        expect(saveRect.right, `width=${width}`).toBeLessThanOrEqual(
          hostRect.right + 1,
        )
        expect(cancelRect.right, `width=${width}`).toBeLessThanOrEqual(
          hostRect.right + 1,
        )
        expect(cancelRect.left, `width=${width}`).toBeGreaterThanOrEqual(
          saveRect.right - 1,
        )
      } finally {
        view.unmount()
        host.remove()
      }
    }
  })
  it('keeps mobile toolbar buttons >= 36px, clear of Expand, fits overflowing diagrams, and emits no derived_inert warnings', async () => {
    await page.viewport(390, 844)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      block += 1
      const { container, component, unmount: unmountCanvas } = render(
        CanvasBlock,
        {
          props: {
            sectionId: `canvas-mobile-${block}`,
            objects: [
              shape(first, { x: 32, y: 100, width: 140, height: 80 }),
              shape(second, { x: 480, y: 100, width: 140, height: 80 }),
            ],
            height: 420,
            canWrite: true,
            oncreate: vi.fn(async () => null),
            onchange: vi.fn(),
            onremove: vi.fn(),
            onduplicate: vi.fn(async () => []),
            onlayer: vi.fn(),
            onheight: vi.fn(),
            onlink: vi.fn(),
            onunlink: vi.fn(),
            onpointer: vi.fn(),
            onselection: vi.fn(),
            onview: vi.fn(),
            onexit: vi.fn(),
            onvalue: vi.fn(),
            oninsert: vi.fn(),
          },
        },
      )
      await expect.poll(() => component.getViewport().zoom).toBeLessThan(1)

      const surfaceEl = container.querySelector<HTMLElement>('.canvas-surface')
      surfaceEl?.focus()
      const toolbar = container.querySelector<HTMLElement>('.canvas-toolbar')
      const expand = container.querySelector<HTMLElement>('.canvas-expand')
      if (!toolbar || !expand) throw new Error('missing toolbar or expand')
      await expect
        .poll(() => getComputedStyle(toolbar).pointerEvents)
        .toBe('auto')
      const visibleTools = [
        ...container.querySelectorAll<HTMLElement>('.canvas-toolbar .canvas-tool'),
      ].filter((el) => el.getBoundingClientRect().width > 0)
      expect(visibleTools.length).toBeGreaterThanOrEqual(3)
      const toolbarRect = toolbar.getBoundingClientRect()
      const expandRect = expand.getBoundingClientRect()
      expect(toolbarRect.right).toBeLessThanOrEqual(expandRect.left + 1)
      expect(toolbar.scrollWidth).toBeLessThanOrEqual(toolbar.clientWidth + 1)
      for (const tool of visibleTools) {
        const rect = tool.getBoundingClientRect()
        expect(
          rect.width,
          tool.getAttribute('aria-label') ?? '',
        ).toBeGreaterThanOrEqual(36)
        expect(
          rect.height,
          tool.getAttribute('aria-label') ?? '',
        ).toBeGreaterThanOrEqual(36)
      }
      const compactBtn = screen.getByRole('button', { name: 'Add to canvas' })
      await userEvent.click(compactBtn)
      const rectItem = screen.getByRole('menuitem', { name: /Rectangle/i })
      await userEvent.click(rectItem)
      const activeStyleBtn = screen.getByRole('button', {
        name: 'Rectangle style',
      })
      expect(activeStyleBtn.getBoundingClientRect().width).toBeGreaterThanOrEqual(
        36,
      )
      await userEvent.click(activeStyleBtn)
      await userEvent.click(
        screen.getByRole('button', { name: 'Hide style panel' }),
      )
      unmountCanvas()
      const derivedInert = warn.mock.calls.filter((args) =>
        args.join(' ').includes('derived_inert'),
      )
      expect(derivedInert).toEqual([])
    } finally {
      warn.mockRestore()
    }
  })
  it('isolates drawing surface containment without clipping controls and commits fast drags accurately', async () => {
    const onchange = vi.fn()
    block += 1
    const firstSpec = shape(first, { x: 60, y: 120, width: 100, height: 60 })
    const { container, component } = render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-${block}`,
        objects: [
          firstSpec,
          shape(second, { x: 260, y: 120, width: 100, height: 60 }),
        ],
        height: 420,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange,
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
        oninsert: vi.fn(),
        canUndo: true,
        canRedo: false,
        onundo: vi.fn(),
        onredo: vi.fn(),
      },
    })
    const surface = container.querySelector<HTMLElement>('.canvas-surface')
    if (!surface) throw new Error('no canvas surface')
    expect(getComputedStyle(surface).contain).toMatch(
      /^(content|layout style paint)$/,
    )
    const toolbarEl = container.querySelector<HTMLElement>('.canvas-toolbar')
    const historyGroup = screen.getByRole('group', { name: 'History' })
    const zoomGroup = screen.getByRole('group', { name: 'Zoom' })
    const fitReveal = container.querySelector<HTMLElement>('.canvas-fit-reveal')
    if (!toolbarEl || !fitReveal)
      throw new Error('missing toolbar or fit reveal')
    expect(getComputedStyle(toolbarEl).pointerEvents).toBe('none')
    expect(getComputedStyle(historyGroup).pointerEvents).toBe('none')
    expect(fitReveal.getBoundingClientRect().width).toBeLessThanOrEqual(1)
    expect(zoomGroup.getBoundingClientRect().width).toBeGreaterThan(40)
    surface.focus()
    await expect
      .poll(() => fitReveal.getBoundingClientRect().width)
      .toBeGreaterThan(20)
    const historyRect = historyGroup.getBoundingClientRect()
    const zoomRect = zoomGroup.getBoundingClientRect()
    expect(historyRect.bottom).toBeLessThanOrEqual(zoomRect.top + 1)
    expect(Math.abs(historyRect.left - zoomRect.left)).toBeLessThanOrEqual(5)
    const rectBtn = screen.getByRole('button', { name: 'Rectangle' })
    await userEvent.click(rectBtn)
    expect(container.querySelector('.canvas-panel')).toBeNull()
    await userEvent.click(rectBtn)
    const panel = container.querySelector<HTMLElement>('.canvas-panel')
    const toolbar = container.querySelector<HTMLElement>('.canvas-toolbar')
    expect(panel?.getBoundingClientRect().height).toBeGreaterThan(0)
    expect(toolbar?.getBoundingClientRect().height).toBeGreaterThan(0)
    await userEvent.click(screen.getByRole('button', { name: 'Insert' }))
    const insertMenu = container.querySelector<HTMLElement>(
      '.canvas-insert-menu',
    )
    expect(insertMenu?.getBoundingClientRect().height).toBeGreaterThan(0)
    await userEvent.click(screen.getByRole('button', { name: 'Selection' }))
    const firstRect = clientRectFor(surface, component.getViewport(), firstSpec)
    const start = {
      x: firstRect.left + firstRect.width / 2,
      y: firstRect.top + firstRect.height / 2,
    }
    await mouse('mousePressed', start)
    await mouse('mouseMoved', { x: start.x + 15, y: start.y + 10 })
    await mouse('mouseMoved', { x: start.x + 55, y: start.y + 35 })
    await mouse('mouseReleased', { x: start.x + 55, y: start.y + 35 })
    await expect.poll(() => onchange.mock.calls.length).toBe(1)
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { x: 115, y: 155 } },
    ])
  })
  it('anchors the tool preset popup below the active toolbar button, closes on 3rd press keeping settings, and dismisses popups and resets tool on outside click', async () => {
    const outside = document.createElement('p')
    outside.textContent = 'Outside canvas paragraph'
    outside.style.margin = '16px'
    document.body.prepend(outside)

    try {
      block += 1
      const oncreate = vi.fn(async () => null)
      const presetSpec = shape(first, { x: 80, y: 120, width: 100, height: 60 })
      const { container, component } = render(CanvasBlock, {
        props: {
          sectionId: `canvas-browser-${block}`,
          objects: [presetSpec],
          height: 360,
          canWrite: true,
          oncreate,
          onchange: vi.fn(),
          onremove: vi.fn(),
          onduplicate: vi.fn(async () => []),
          onlayer: vi.fn(),
          onheight: vi.fn(),
          onlink: vi.fn(),
          onunlink: vi.fn(),
          onpointer: vi.fn(),
          onselection: vi.fn(),
          onview: vi.fn(),
          onexit: vi.fn(),
          onvalue: vi.fn(),
          oninsert: vi.fn(),
        },
      })

      const canvasRoot = container.querySelector<HTMLElement>('.canvas-root')
      const surface = container.querySelector<HTMLElement>('.canvas-surface')
      if (!canvasRoot || !surface)
        throw new Error('missing canvas root or surface')
      surface.focus()
      const arrowBtn = screen.getByRole('button', { name: 'Arrow' })
      await userEvent.click(arrowBtn)
      expect(arrowBtn.getAttribute('aria-pressed')).toBe('true')
      expect(arrowBtn.getAttribute('aria-expanded')).toBe('false')
      expect(
        container.querySelector('.canvas-panel.tool-preset-panel'),
      ).toBeNull()
      await userEvent.click(arrowBtn)
      const panel = container.querySelector<HTMLElement>(
        '.canvas-panel.tool-preset-panel',
      )
      if (!panel) throw new Error('expected anchored canvas preset panel')
      const panelStyle = getComputedStyle(panel)
      expect(panelStyle.position).toBe('fixed')
      expect(Number(panelStyle.zIndex)).toBeLessThan(5)

      const btnRect = arrowBtn.getBoundingClientRect()
      const panelRect = panel.getBoundingClientRect()
      expect(panelRect.top).toBeGreaterThanOrEqual(btnRect.bottom - 1)
      expect(panelRect.top - btnRect.bottom).toBeLessThanOrEqual(24)
      expect(panelRect.left).toBeGreaterThanOrEqual(0)
      expect(panelRect.right).toBeLessThanOrEqual(window.innerWidth + 1)
      const btnCenter = btnRect.left + btnRect.width / 2
      const panelCenter = panelRect.left + panelRect.width / 2
      expect(Math.abs(panelCenter - btnCenter)).toBeLessThanOrEqual(
        panelRect.width / 2 + 12,
      )
      await userEvent.click(
        screen.getByRole('button', { name: 'Curved arrow' }),
      )
      await userEvent.click(arrowBtn)
      expect(arrowBtn.getAttribute('aria-pressed')).toBe('true')
      expect(arrowBtn.getAttribute('aria-expanded')).toBe('false')
      expect(
        container.querySelector('.canvas-panel.tool-preset-panel'),
      ).toBeNull()
      await userEvent.click(arrowBtn)
      expect(
        screen.getByRole('button', { name: 'Curved arrow', pressed: true }),
      ).toBeTruthy()
      await userEvent.click(outside)
      expect(
        container.querySelector('.canvas-panel.tool-preset-panel'),
      ).toBeNull()
      expect(
        screen
          .getByRole('button', { name: 'Selection' })
          .getAttribute('aria-pressed'),
      ).toBe('true')
      expect(arrowBtn.getAttribute('aria-pressed')).toBe('false')
      const rectBtn = screen.getByRole('button', { name: 'Rectangle' })
      surface.focus()
      await userEvent.click(rectBtn)
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      await userEvent.click(outside)
      expect(rectBtn.getAttribute('aria-pressed')).toBe('false')
      const returnBox = surface.getBoundingClientRect()
      await mouse('mousePressed', {
        x: returnBox.left + 260,
        y: returnBox.top + 180,
      })
      await mouse('mouseReleased', {
        x: returnBox.left + 260,
        y: returnBox.top + 180,
      })
      expect(oncreate).not.toHaveBeenCalled()
      canvasRoot.style.setProperty(
        '--popover-backdrop',
        'blur(28px) saturate(190%)',
      )
      surface.focus()
      await userEvent.click(screen.getByRole('button', { name: 'Selection' }))
      const firstRect = clientRectFor(
        surface,
        component.getViewport(),
        presetSpec,
      )
      const cx = firstRect.left + firstRect.width / 2
      const cy = firstRect.top + firstRect.height / 2
      await mouse('mousePressed', { x: cx, y: cy })
      await mouse('mouseReleased', { x: cx, y: cy })
      surface.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }),
      )
      await userEvent.click(
        await screen.findByRole('menuitem', { name: 'Properties…' }),
      )
      const propsPanel = container.querySelector<HTMLElement>(
        '.canvas-panel.floating',
      )
      const bottomControls = container.querySelector<HTMLElement>(
        '.canvas-bottom-controls',
      )
      if (!propsPanel || !bottomControls) {
        throw new Error('missing floating properties panel or bottom controls')
      }
      const propsStyle = getComputedStyle(propsPanel)
      expect(propsStyle.position).toBe('fixed')
      expect(Number(propsStyle.zIndex)).toBeGreaterThan(
        Number(getComputedStyle(bottomControls).zIndex),
      )
      expect(Number(propsStyle.zIndex)).toBeLessThan(5)
      expect(propsStyle.backdropFilter).toContain('blur(28px)')
      const fitBtn = screen.getByRole('button', { name: 'Fit canvas to view' })
      expect(fitBtn.getAttribute('aria-keyshortcuts')).toBe('f')
      await userEvent.click(fitBtn)
      expect(container.querySelector('.canvas-panel.floating')).toBeNull()
      canvasRoot.style.removeProperty('--popover-backdrop')
    } finally {
      outside.remove()
    }
  })
  it('keeps right-click canvas menu open past pointerup, flips cleanly near viewport bottom, tracks live object bounds and topbar clearance, and opens CanvasLinkPanel SearchPicker downward', async () => {
    await page.viewport(900, 680)
    const topbar = document.createElement('header')
    topbar.className = 'topbar'
    topbar.style.cssText =
      'position: fixed; top: 12px; left: 0; right: 0; height: 44px; z-index: 5;'
    const spacer = document.createElement('div')
    spacer.style.height = '320px'
    document.body.prepend(topbar, spacer)

    try {
      block += 1
      let currentObjects = [
        shape(first, { x: 80, y: 240, width: 120, height: 60 }),
      ]
      const { container, component, rerender } = render(CanvasBlock, {
        props: {
          sectionId: `canvas-browser-${block}`,
          objects: currentObjects,
          height: 340,
          canWrite: true,
          oncreate: vi.fn(async () => null),
          onchange: vi.fn(),
          onremove: vi.fn(),
          onduplicate: vi.fn(async () => []),
          onlayer: vi.fn(),
          onheight: vi.fn(),
          onlink: vi.fn(),
          onunlink: vi.fn(),
          onpointer: vi.fn(),
          onselection: vi.fn(),
          onview: vi.fn(),
          onexit: vi.fn(),
          onvalue: vi.fn(),
          oninsert: vi.fn(),
        },
      })

      const surface = container.querySelector<HTMLElement>('.canvas-surface')
      if (!surface) throw new Error('missing canvas surface')
      window.scrollTo(0, 0)
      await vi.waitFor(() => {
        expect(window.innerWidth).toBe(900)
        expect(window.innerHeight).toBe(680)
        const rect = surface.getBoundingClientRect()
        expect(rect.width).toBeGreaterThan(200)
        expect(rect.height).toBeGreaterThan(200)
      })
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      )
      const targetSpec = currentObjects[0]
      if (!targetSpec) throw new Error('missing target object')
      const targetRect = clientRectFor(
        surface,
        component.getViewport(),
        targetSpec,
      )
      const rightX = Math.round(targetRect.left + targetRect.width / 2)
      const rightY = Math.round(targetRect.top + targetRect.height / 2)
      const session = cdp() as unknown as {
        send: (method: string, params: object) => Promise<unknown>
      }
      const clickPt = framePoint(rightX, rightY)
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        ...clickPt,
      })
      await session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        ...clickPt,
        button: 'right',
        buttons: 2,
        clickCount: 1,
      })
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        ...clickPt,
        button: 'right',
        buttons: 0,
        clickCount: 1,
      })

      const ctxMenu = await vi.waitFor(
        () => {
          const el = container.querySelector<HTMLElement>('.canvas-menu')
          if (!el?.matches(':popover-open')) {
            throw new Error('canvas context menu did not remain open')
          }
          return el
        },
        { timeout: 3000 },
      )
      const ctxStyle = getComputedStyle(ctxMenu)
      expect(ctxStyle.position).toBe('fixed')
      const ctxRect = ctxMenu.getBoundingClientRect()
      expect(ctxRect.height).toBeGreaterThanOrEqual(180)
      expect(ctxRect.top).toBeGreaterThanOrEqual(0)
      expect(ctxRect.bottom).toBeLessThanOrEqual(680)
      await userEvent.keyboard('{Escape}')
      await vi.waitFor(() => {
        expect(container.querySelector('.canvas-menu')).toBeNull()
      })
      await session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        ...clickPt,
        button: 'right',
        buttons: 2,
        clickCount: 1,
      })
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        ...clickPt,
        button: 'right',
        buttons: 0,
        clickCount: 1,
      })
      await vi.waitFor(() => {
        const el = container.querySelector<HTMLElement>('.canvas-menu')
        if (!el?.matches(':popover-open')) {
          throw new Error('canvas context menu did not reopen')
        }
      })
      await userEvent.click(
        screen.getByRole('menuitem', { name: 'Properties…' }),
      )
      const propsPanel = await vi.waitFor(() => {
        const el = container.querySelector<HTMLElement>(
          '.canvas-panel.floating',
        )
        if (!el) throw new Error('missing properties panel')
        return el
      })
      const initialRect = propsPanel.getBoundingClientRect()
      expect(initialRect.top).toBeGreaterThanOrEqual(60)
      const tools = [
        ...container.querySelectorAll<HTMLButtonElement>(
          '.canvas-toolbar > .canvas-tool',
        ),
      ]
      expect(tools.length).toBeGreaterThanOrEqual(3)
      expect(
        parseFloat(getComputedStyle(tools[0]).borderTopLeftRadius),
      ).toBeGreaterThan(0)
      expect(parseFloat(getComputedStyle(tools[0]).borderTopRightRadius)).toBe(
        0,
      )
      expect(parseFloat(getComputedStyle(tools[1]).borderTopLeftRadius)).toBe(0)
      expect(parseFloat(getComputedStyle(tools[1]).borderTopRightRadius)).toBe(
        0,
      )
      expect(
        parseFloat(
          getComputedStyle(tools[tools.length - 1]).borderTopLeftRadius,
        ),
      ).toBe(0)
      expect(
        parseFloat(
          getComputedStyle(tools[tools.length - 1]).borderTopRightRadius,
        ),
      ).toBeGreaterThan(0)
      spacer.style.height = '0px'
      currentObjects = [shape(first, { x: 80, y: 4, width: 120, height: 50 })]
      await rerender({
        sectionId: `canvas-browser-${block}`,
        objects: currentObjects,
        height: 340,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
        oninsert: vi.fn(),
      })
      await vi.waitFor(() => {
        expect(propsPanel.getBoundingClientRect().top).toBeGreaterThanOrEqual(
          60,
        )
      })
      spacer.style.height = '320px'
      currentObjects = [
        shape(first, { x: 260, y: 240, width: 120, height: 60 }),
      ]
      await rerender({
        sectionId: `canvas-browser-${block}`,
        objects: currentObjects,
        height: 340,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
        oninsert: vi.fn(),
      })
      await vi.waitFor(() => {
        const movedRect = propsPanel.getBoundingClientRect()
        expect(Math.abs(movedRect.left - initialRect.left)).toBeGreaterThan(80)
      })
      await page.viewport(560, 520)
      spacer.style.height = '100px'
      currentObjects = [shape(first, { x: 20, y: 120, width: 480, height: 80 })]
      await rerender({
        sectionId: `canvas-browser-${block}`,
        objects: currentObjects,
        height: 340,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
        oninsert: vi.fn(),
      })
      await vi.waitFor(() => {
        const currentWide = currentObjects[0]
        if (!currentWide) throw new Error('missing wide object')
        const wideObj = clientRectFor(
          surface,
          component.getViewport(),
          currentWide,
        )
        const panelRect = propsPanel.getBoundingClientRect()
        const clearAbove = panelRect.bottom <= wideObj.top + 2
        const clearBelow = panelRect.top >= wideObj.bottom - 2
        expect(clearAbove || clearBelow).toBe(true)
        expect(panelRect.top).toBeGreaterThanOrEqual(60)
        expect(panelRect.bottom).toBeLessThanOrEqual(520)
      })
      await page.viewport(900, 680)
      const anchorBtn = document.createElement('button')
      anchorBtn.type = 'button'
      anchorBtn.setAttribute('data-canvas-link', 'stroke')
      anchorBtn.style.cssText =
        'position: fixed; left: 160px; top: 410px; width: 24px; height: 24px;'
      document.body.append(anchorBtn)
      const pageA = documentId('0190a000-0000-7000-8000-00000000a101')
      const pageB = documentId('0190a000-0000-7000-8000-00000000a102')
      const onLinkClose = vi.fn()
      const linkView = render(CanvasLinkPanel, {
        props: {
          editor: {
            objectId: first,
            property: 'stroke',
            anchor: '[data-canvas-link="stroke"]',
            docId: null,
            path: '',
            loading: false,
            error: '',
          },
          pageOptions: [
            { id: pageA, title: 'Alpha page' },
            { id: pageB, title: 'Beta page' },
          ],
          fieldOptions: [],
          linked: false,
          onclose: onLinkClose,
          onChooseDoc: vi.fn(),
          onChooseProperty: vi.fn(),
          onUnlink: vi.fn(),
          onLink: vi.fn(),
        },
      })
      try {
        await vi.waitFor(() => {
          const menu = linkView.container.querySelector<HTMLElement>(
            '.search-picker-menu',
          )
          if (!menu) throw new Error('missing search picker menu')
          expect(menu.classList.contains('drop-up')).toBe(false)
          const input = linkView.container.querySelector<HTMLElement>(
            '.search-picker-input',
          )
          expect(menu.getBoundingClientRect().top).toBeGreaterThanOrEqual(
            (input?.getBoundingClientRect().bottom ?? 0) - 1,
          )
        })
        await userEvent.keyboard('{Escape}')
        await vi.waitFor(() => {
          expect(
            linkView.container.querySelector('.search-picker-menu'),
          ).toBeNull()
        })
        expect(onLinkClose).not.toHaveBeenCalled()
        await userEvent.keyboard('{Escape}')
        await vi.waitFor(() => {
          expect(onLinkClose).toHaveBeenCalledOnce()
        })
        expect(document.activeElement).toBe(anchorBtn)
      } finally {
        linkView.unmount()
        anchorBtn.remove()
      }
    } finally {
      topbar.remove()
      spacer.remove()
    }
  })
  it('anchors Insert menu and Next object directly below their toolbar triggers, omits redundant shortcut tooltips, and renders Card/Text tabs without an underline', async () => {
    await page.viewport(1280, 800)
    block += 1
    const { container } = render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-${block}`,
        objects: [shape(first, { x: 80, y: 120, width: 120, height: 64 })],
        height: 420,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
        oninsert: vi.fn(),
      },
    })

    const surface = container.querySelector<HTMLElement>('.canvas-surface')
    const toolbar = container.querySelector<HTMLElement>('.canvas-toolbar')
    if (!surface || !toolbar)
      throw new Error('missing canvas surface or toolbar')
    surface.focus()
    await expect.poll(() => getComputedStyle(toolbar).transform).toBe('none')
    const insertBtn = screen.getByRole('button', { name: 'Insert' })
    const addPageBtn = screen.getByRole('button', {
      name: 'Add an object from a page',
    })
    const rectBtn = screen.getByRole('button', { name: 'Rectangle' })
    const fitBtn = screen.getByRole('button', { name: 'Fit canvas to view' })
    expect(insertBtn.getAttribute('title')).toBe('Insert')
    expect(insertBtn.getAttribute('aria-keyshortcuts')).toBe('8')
    expect(addPageBtn.getAttribute('title')).toBe('Add an object from a page')
    expect(rectBtn.getAttribute('title')).toBe('Rectangle')
    expect(fitBtn.getAttribute('title')).toBe('Fit to view')
    for (const btn of toolbar.querySelectorAll<HTMLButtonElement>(
      '.canvas-tool',
    )) {
      expect(btn.getAttribute('title') ?? '').not.toContain('—')
    }
    await userEvent.click(insertBtn)
    const insertMenu = await vi.waitFor(() => {
      const el = container.querySelector<HTMLElement>('.canvas-insert-menu')
      if (!el || el.getBoundingClientRect().height === 0) {
        throw new Error('insert menu not open')
      }
      return el
    })
    const insertBtnRect = insertBtn.getBoundingClientRect()
    const insertMenuRect = insertMenu.getBoundingClientRect()
    expect(
      insertMenu.closest<HTMLElement>('[data-floating-menu-root]')?.dataset
        .floatingAnchored,
    ).toBe('css')
    expect(
      Math.abs(insertMenuRect.left - insertBtnRect.left),
    ).toBeLessThanOrEqual(4)
    expect(insertMenuRect.top).toBeGreaterThanOrEqual(insertBtnRect.bottom - 1)
    expect(insertMenuRect.top - insertBtnRect.bottom).toBeLessThanOrEqual(16)
    await userEvent.keyboard('{Escape}')
    await userEvent.click(rectBtn)
    await userEvent.click(rectBtn)
    const presetPanel = await vi.waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        '.canvas-panel.tool-preset-panel',
      )
      if (!el) throw new Error('preset panel not open')
      return el
    })
    const rectBtnBox = rectBtn.getBoundingClientRect()
    const presetBox = presetPanel.getBoundingClientRect()
    expect(presetBox.top).toBeGreaterThanOrEqual(rectBtnBox.bottom - 1)
    expect(presetBox.top - rectBtnBox.bottom).toBeLessThanOrEqual(20)
    const expectedCenter = rectBtnBox.left + rectBtnBox.width / 2
    const actualCenter = presetBox.left + presetBox.width / 2
    expect(Math.abs(actualCenter - expectedCenter)).toBeLessThanOrEqual(16)

    const selectedTab = presetPanel.querySelector<HTMLButtonElement>(
      '.canvas-tabs button[aria-selected="true"]',
    )
    if (!selectedTab) throw new Error('missing selected canvas tab')
    expect(getComputedStyle(selectedTab, '::after').content).toBe('none')
    const session = cdp() as unknown as {
      send: (method: string, params?: object) => Promise<unknown>
    }
    await session.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'forced-colors', value: 'active' }],
    })
    try {
      const unfocusedTab = getComputedStyle(selectedTab)
      expect(unfocusedTab.forcedColorAdjust).toBe('none')
      expect(unfocusedTab.outlineStyle).toBe('none')

      presetPanel.focus()
      await userEvent.keyboard('{Tab}{Tab}')
      expect(document.activeElement).toBe(selectedTab)
      const focusedTab = getComputedStyle(selectedTab)
      expect(focusedTab.outlineStyle).toBe('solid')
      expect(focusedTab.outlineWidth).toBe('2px')
      expect(focusedTab.outlineOffset).toBe('2px')
    } finally {
      await session.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      })
    }
  })
  it('virtualizes off-viewport canvas objects and only fetches image blobs when both canvas and object are in the viewport', async () => {
    await page.viewport(900, 680)
    const blobNear = documentId('0190a000-0000-7000-8000-00000000e901')
    const blobOverscan = documentId('0190a000-0000-7000-8000-00000000e902')
    const blobFar = documentId('0190a000-0000-7000-8000-00000000e903')
    const blobBelowFold = documentId('0190a000-0000-7000-8000-00000000e904')
    const imgNearId = canvasObjectId('0190a000-0000-7000-8000-00000000e911')
    const imgOverscanId = canvasObjectId('0190a000-0000-7000-8000-00000000e912')
    const imgFarId = canvasObjectId('0190a000-0000-7000-8000-00000000e913')
    const imgBelowId = canvasObjectId('0190a000-0000-7000-8000-00000000e914')
    const farBoxId = canvasObjectId('0190a000-0000-7000-8000-00000000e915')

    const pngBytes = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      ),
      (char) => char.charCodeAt(0),
    )
    const fetchedUrls: string[] = []
    const originalFetch = window.fetch.bind(window)
    const fetchSpy = vi
      .spyOn(window, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.startsWith('/api/blobs/')) {
          fetchedUrls.push(url)
          return new Response(pngBytes, {
            status: 200,
            headers: {
              'Content-Type': 'image/png',
              'Content-Length': String(pngBytes.byteLength),
            },
          })
        }
        return originalFetch(input, init)
      })

    const imageEmbedSnippet = createRawSnippet<[CanvasEmbedContext]>(
      (context) => ({
        render: () => `<div data-test-img-host style="height:100%"></div>`,
        setup(target) {
          const instance = mount(CanvasImageEmbed, {
            target,
            props: {
              get ctx() {
                return context()
              },
            },
          })
          return () => {
            void unmount(instance)
          }
        },
      }),
    )

    const spacer = document.createElement('div')
    spacer.style.height = '1800px'
    const belowHost = document.createElement('div')

    try {
      block += 1
      const { container, component } = render(CanvasBlock, {
        props: {
          sectionId: `canvas-virt-${block}`,
          fitOnMount: false,
          objects: [
            shape(imgNearId, {
              shape: 'block',
              x: 40,
              y: 60,
              width: 200,
              height: 150,
              block: {
                type: 'image',
                image: { blob: blobNear, alt: 'Near photo' },
              },
            }),
            shape(imgOverscanId, {
              shape: 'block',
              x: 960,
              y: 60,
              width: 200,
              height: 150,
              block: {
                type: 'image',
                image: { blob: blobOverscan, alt: 'Overscan photo' },
              },
            }),
            shape(imgFarId, {
              shape: 'block',
              x: 2400,
              y: 60,
              width: 200,
              height: 150,
              block: {
                type: 'image',
                image: { blob: blobFar, alt: 'Far photo' },
              },
            }),
            shape(farBoxId, { x: 2700, y: 60, width: 120, height: 80 }),
          ],
          blockContent: imageEmbedSnippet,
          height: 420,
          canWrite: true,
          oncreate: vi.fn(async () => null),
          onchange: vi.fn(),
          onremove: vi.fn(),
          onduplicate: vi.fn(async () => []),
          onlayer: vi.fn(),
          onheight: vi.fn(),
          onlink: vi.fn(),
          onunlink: vi.fn(),
          onpointer: vi.fn(),
          onselection: vi.fn(),
          onview: vi.fn(),
          onexit: vi.fn(),
          onvalue: vi.fn(),
        },
      })

      await vi.waitFor(() => {
        expect(
          container.querySelector<HTMLImageElement>(
            `[data-canvas-object="${imgNearId}"] img`,
          ),
        ).not.toBeNull()
      })
      expect(
        container.querySelector(`[data-canvas-object="${imgFarId}"]`),
      ).toBeNull()
      expect(
        component.getCanvasDebugState().visibleShown.some((o) => o.id === farBoxId),
      ).toBe(false)
      expect(fetchedUrls).toEqual([`/api/blobs/${blobNear}`])

      const surface = container.querySelector<HTMLElement>('.canvas-surface')
      surface?.focus()
      await userEvent.click(
        screen.getByRole('button', { name: 'Fit canvas to view' }),
      )

      await vi.waitFor(() => {
        expect(
          container.querySelector<HTMLImageElement>(
            `[data-canvas-object="${imgOverscanId}"] img`,
          ),
        ).not.toBeNull()
        expect(
          container.querySelector<HTMLImageElement>(
            `[data-canvas-object="${imgFarId}"] img`,
          ),
        ).not.toBeNull()
        expect(
          component
            .getCanvasDebugState()
            .visibleShown.some((o) => o.id === farBoxId),
        ).toBe(true)
      })
      expect(fetchedUrls).toContain(`/api/blobs/${blobOverscan}`)
      expect(fetchedUrls).toContain(`/api/blobs/${blobFar}`)

      document.body.append(spacer, belowHost)
      window.scrollTo(0, 0)
      block += 1
      const belowView = render(CanvasBlock, {
        target: belowHost,
        props: {
          sectionId: `canvas-virt-${block}`,
          fitOnMount: false,
          objects: [
            shape(imgBelowId, {
              shape: 'block',
              x: 40,
              y: 60,
              width: 200,
              height: 150,
              block: {
                type: 'image',
                image: { blob: blobBelowFold, alt: 'Below fold photo' },
              },
            }),
          ],
          blockContent: imageEmbedSnippet,
          height: 420,
          canWrite: true,
          oncreate: vi.fn(async () => null),
          onchange: vi.fn(),
          onremove: vi.fn(),
          onduplicate: vi.fn(async () => []),
          onlayer: vi.fn(),
          onheight: vi.fn(),
          onlink: vi.fn(),
          onunlink: vi.fn(),
          onpointer: vi.fn(),
          onselection: vi.fn(),
          onview: vi.fn(),
          onexit: vi.fn(),
          onvalue: vi.fn(),
        },
      })
      try {
        await vi.waitFor(() => {
          expect(
            belowHost.querySelector(`[data-canvas-object="${imgBelowId}"]`),
          ).toBeNull()
        })
        expect(fetchedUrls).not.toContain(`/api/blobs/${blobBelowFold}`)

        belowHost.scrollIntoView({ block: 'center' })
        await vi.waitFor(() => {
          expect(
            belowHost.querySelector<HTMLImageElement>(
              `[data-canvas-object="${imgBelowId}"] img`,
            ),
          ).not.toBeNull()
        })
        expect(fetchedUrls).toContain(`/api/blobs/${blobBelowFold}`)
      } finally {
        belowView.unmount()
      }
    } finally {
      window.scrollTo(0, 0)
      spacer.remove()
      belowHost.remove()
      fetchSpy.mockRestore()
    }
  })

  it('renders shadow-depth without translucency while dragging locally and shadow-depth with slight translucency when another user drags a block or shape', async () => {
    const blockId = canvasObjectId('0190a000-0000-7000-8000-00000000e501')
    const shapeId = canvasObjectId('0190a000-0000-7000-8000-00000000e502')
    const alice = userId('0190a000-0000-7000-8000-000000000501')
    const bob = userId('0190a000-0000-7000-8000-000000000502')
    const objects: CanvasObject[] = [
      shape(blockId, {
        shape: 'block',
        x: 40,
        y: 40,
        width: 220,
        height: 140,
        text: 'Notes',
        block: { type: 'checklist' },
      }),
      shape(shapeId, {
        shape: 'diamond',
        x: 320,
        y: 60,
        width: 110,
        height: 80,
        text: 'Step',
      }),
    ]
    const baseProps = {
      sectionId: `canvas-browser-drag-style-${++block}`,
      objects,
      height: 360,
      canWrite: true,
      selfDragOwner: { ownerId: bob, clientId: 2 },
      drags: [] as AwarenessCanvasDrag[],
      oncreate: async () => null,
      onchange: vi.fn(),
      onremove: vi.fn(),
      onduplicate: async () => [],
      onlayer: vi.fn(),
      onheight: vi.fn(),
      onlink: vi.fn(),
      onunlink: vi.fn(),
      blockContent: createRawSnippet(() => ({
        render: () => '<div>Block body</div>',
      })),
    }

    const view = render(CanvasBlock, { props: baseProps })
    const surface = view.container.querySelector<HTMLElement>('.canvas-surface')
    const blockEl = view.container.querySelector<HTMLElement>(
      `[data-canvas-object="${blockId}"]`,
    )
    const shapeSpec = objects[1]
    if (!surface || !blockEl || !shapeSpec) throw new Error('missing elements')

    const restBlockShadow = getComputedStyle(blockEl).boxShadow
    const blockRect = blockEl.getBoundingClientRect()
    const startX = blockRect.left + blockRect.width / 2
    const startY = blockRect.top + blockRect.height / 2
    surface.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        clientX: startX,
        clientY: startY,
      }),
    )
    surface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        clientX: startX + 40,
        clientY: startY + 20,
      }),
    )

    await vi.waitFor(() => {
      expect(blockEl.getAttribute('data-canvas-dragging')).toBe('self')
    })
    const selfBlockStyle = getComputedStyle(blockEl)
    expect(selfBlockStyle.boxShadow).not.toBe(restBlockShadow)
    expect(selfBlockStyle.opacity).toBe('1')

    await view.rerender({
      ...baseProps,
      drags: [
        {
          clientId: 1,
          id: alice,
          name: 'Alice',
          color: '#e03131',
          ownerId: alice,
          ids: [blockId, shapeId],
          ping: 1,
        },
      ],
    })

    await vi.waitFor(() => {
      expect(blockEl.getAttribute('data-canvas-dragging')).toBe('remote')
      expect(
        view.component.getCanvasDebugState().draggingRemoteIds.has(shapeId),
      ).toBe(true)
    })
    await vi.waitFor(() => {
      expect(Number.parseFloat(getComputedStyle(blockEl).opacity)).toBeCloseTo(
        0.72,
        1,
      )
    })
    expect(getComputedStyle(blockEl).boxShadow).not.toBe(restBlockShadow)

    surface.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        clientX: startX + 40,
        clientY: startY + 20,
      }),
    )
    expect(baseProps.onchange).not.toHaveBeenCalled()

    await view.rerender({
      ...baseProps,
      drags: [],
    })
    await vi.waitFor(() => {
      expect(
        view.component.getCanvasDebugState().draggingRemoteIds.has(shapeId),
      ).toBe(false)
    })
    const shapeRect = clientRectFor(
      surface,
      view.component.getViewport(),
      shapeSpec,
    )
    const shapeStartX = shapeRect.left + shapeRect.width / 2
    const shapeStartY = shapeRect.top + shapeRect.height / 2
    surface.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 2,
        clientX: shapeStartX,
        clientY: shapeStartY,
      }),
    )
    surface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 2,
        clientX: shapeStartX + 30,
        clientY: shapeStartY + 20,
      }),
    )
    await vi.waitFor(() => {
      expect(
        view.component.getCanvasDebugState().draggingSelfIds.has(shapeId),
      ).toBe(true)
    })
    expect(view.component.getCanvasDebugState().moveOffset).toEqual({
      dx: 30,
      dy: 20,
    })
    surface.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 2,
        clientX: shapeStartX + 30,
        clientY: shapeStartY + 20,
      }),
    )
  })
  it('hides the layout settings gear when idle and keeps it visible on focus-within, open menu, and resize mode', async () => {
    await page.viewport(900, 700)
    block += 1
    const { container, unmount: unmountCanvas } = render(CanvasBlock, {
      props: {
        sectionId: `canvas-layout-focus-${block}`,
        objects: [],
        height: 420,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
        oninsert: vi.fn(),
      },
    })
    const outside = document.createElement('button')
    outside.type = 'button'
    outside.textContent = 'Outside canvas'
    document.body.append(outside)
    try {
      const root = container.querySelector<HTMLElement>('.canvas-root')
      const surface = container.querySelector<HTMLElement>('.canvas-surface')
      if (!root || !surface) throw new Error('missing canvas root or surface')
      const gear = screen.getByRole('button', { name: 'Layout settings' })

      expect(root.matches(':focus-within')).toBe(false)
      expect(getComputedStyle(gear).opacity).toBe('0')
      expect(getComputedStyle(gear).pointerEvents).toBe('none')

      surface.focus()
      await expect.poll(() => getComputedStyle(gear).opacity).toBe('1')
      expect(getComputedStyle(gear).pointerEvents).toBe('auto')

      await userEvent.click(gear)
      const menu = container.querySelector<HTMLElement>('.block-layout-menu')
      if (!menu) throw new Error('missing layout settings menu')
      expect(gear.getAttribute('aria-expanded')).toBe('true')
      expect(getComputedStyle(gear).opacity).toBe('1')
      expect(getComputedStyle(gear).pointerEvents).toBe('auto')
      expect(getComputedStyle(menu).pointerEvents).toBe('auto')

      await userEvent.click(screen.getByRole('button', { name: 'Resize' }))
      expect(gear.classList.contains('is-resizing')).toBe(true)
      expect(getComputedStyle(gear).opacity).toBe('1')
      expect(getComputedStyle(gear).pointerEvents).toBe('auto')

      outside.focus()
      await expect.poll(() => root.matches(':focus-within')).toBe(false)
      expect(getComputedStyle(gear).opacity).toBe('1')
      expect(getComputedStyle(gear).pointerEvents).toBe('auto')

      await userEvent.keyboard('{Escape}')
      await expect
        .poll(() => gear.classList.contains('is-resizing'))
        .toBe(false)
      await expect.poll(() => getComputedStyle(gear).opacity).toBe('0')
      expect(getComputedStyle(gear).pointerEvents).toBe('none')
    } finally {
      unmountCanvas()
      outside.remove()
    }
  })
})

describe('CanvasBlock inline text editor alignment and placement', () => {
  function renderCanvas(objects: CanvasObject[]) {
    block += 1
    const onchange = vi.fn()
    const oncreate = vi.fn(async () => null)
    const view = render(CanvasBlock, {
      props: {
        sectionId: `canvas-align-${block}`,
        objects,
        height: 420,
        canWrite: true,
        oncreate,
        onchange,
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })
    const surface = view.container.querySelector<HTMLElement>('.canvas-surface')
    if (!surface) throw new Error('canvas surface missing')
    return { ...view, surface, onchange, oncreate }
  }

  it('positions the inline editor over the displayed text across all horizontal and vertical alignments', async () => {
    await page.viewport(1280, 800)
    const cases: Array<{
      label: string
      spec: Partial<CanvasObject>
    }> = [
      {
        label: 'rectangle center/middle',
        spec: {
          shape: 'rectangle',
          x: 40,
          y: 40,
          width: 200,
          height: 120,
          text: 'Hello',
          text_align: 'center',
          text_valign: 'middle',
        },
      },
      {
        label: 'rectangle left/top',
        spec: {
          shape: 'rectangle',
          x: 40,
          y: 40,
          width: 200,
          height: 120,
          text: 'Hello',
          text_align: 'left',
          text_valign: 'top',
        },
      },
      {
        label: 'rectangle right/bottom',
        spec: {
          shape: 'rectangle',
          x: 40,
          y: 40,
          width: 200,
          height: 120,
          text: 'Hello',
          text_align: 'right',
          text_valign: 'bottom',
        },
      },
      {
        label: 'rectangle right/middle multiline',
        spec: {
          shape: 'rectangle',
          x: 40,
          y: 40,
          width: 200,
          height: 140,
          text: 'First line\nSecond',
          text_align: 'right',
          text_valign: 'middle',
        },
      },
      {
        label: 'diamond center/middle',
        spec: {
          shape: 'diamond',
          x: 40,
          y: 40,
          width: 200,
          height: 140,
          text: 'Decision',
          text_align: 'center',
          text_valign: 'middle',
        },
      },
      {
        label: 'diamond right/bottom',
        spec: {
          shape: 'diamond',
          x: 40,
          y: 40,
          width: 200,
          height: 140,
          text: 'Go',
          text_align: 'right',
          text_valign: 'bottom',
        },
      },
      {
        label: 'ellipse left/bottom',
        spec: {
          shape: 'ellipse',
          x: 40,
          y: 40,
          width: 200,
          height: 120,
          text: 'Note',
          text_align: 'left',
          text_valign: 'bottom',
        },
      },
      {
        label: 'text-shape left/top',
        spec: {
          shape: 'text',
          x: 80,
          y: 80,
          width: 56,
          height: 28,
          text: 'Hello',
          fill: 'transparent',
          stroke_width: 0,
          text_align: 'left',
          text_valign: 'top',
        },
      },
      {
        label: 'text-shape center/middle',
        spec: {
          shape: 'text',
          x: 100,
          y: 80,
          width: 56,
          height: 28,
          text: 'Hello',
          fill: 'transparent',
          stroke_width: 0,
          text_align: 'center',
          text_valign: 'middle',
        },
      },
      {
        label: 'text-shape right/bottom',
        spec: {
          shape: 'text',
          x: 120,
          y: 80,
          width: 56,
          height: 28,
          text: 'Hello',
          fill: 'transparent',
          stroke_width: 0,
          text_align: 'right',
          text_valign: 'bottom',
        },
      },
    ]

    for (const entry of cases) {
      const target = shape(first, entry.spec)
      const {
        container,
        component,
        surface,
        unmount: unmountView,
      } = renderCanvas([target])
      component.flushCanvas()
      const canvas = container.querySelector<HTMLCanvasElement>(
        'canvas.canvas-render-layer',
      )
      if (!canvas) throw new Error(`${entry.label}: canvas missing`)
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error(`${entry.label}: 2d context missing`)
      const dpr = canvas.width / Math.max(1, surface.clientWidth)
      const beforeImg = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const objRect = clientRectFor(surface, component.getViewport(), target)
      const surfaceRect = surface.getBoundingClientRect()

      await userEvent.dblClick(surface, {
        position: {
          x: objRect.left + objRect.width / 2 - surfaceRect.left,
          y: objRect.top + objRect.height / 2 - surfaceRect.top,
        },
      })
      const editor = await expect
        .poll(() =>
          container.querySelector<HTMLTextAreaElement>('.canvas-text-editor'),
        )
        .not.toBeNull()
        .then(() =>
          container.querySelector<HTMLTextAreaElement>('.canvas-text-editor'),
        )
      if (!editor) throw new Error(`${entry.label}: editor missing`)
      component.flushCanvas()
      const afterImg = ctx.getImageData(0, 0, canvas.width, canvas.height)

      const pad = 2
      const rx0 = Math.max(
        0,
        Math.floor((objRect.left - surfaceRect.left + pad) * dpr),
      )
      const ry0 = Math.max(
        0,
        Math.floor((objRect.top - surfaceRect.top + pad) * dpr),
      )
      const rx1 = Math.min(
        canvas.width - 1,
        Math.ceil((objRect.right - surfaceRect.left - pad) * dpr),
      )
      const ry1 = Math.min(
        canvas.height - 1,
        Math.ceil((objRect.bottom - surfaceRect.top - pad) * dpr),
      )
      let minX = canvas.width
      let minY = canvas.height
      let maxX = -1
      let maxY = -1
      for (let py = ry0; py <= ry1; py += 1) {
        for (let px = rx0; px <= rx1; px += 1) {
          const i = (py * canvas.width + px) * 4
          const diff = Math.max(
            Math.abs((beforeImg.data[i] ?? 0) - (afterImg.data[i] ?? 0)),
            Math.abs((beforeImg.data[i + 1] ?? 0) - (afterImg.data[i + 1] ?? 0)),
            Math.abs((beforeImg.data[i + 2] ?? 0) - (afterImg.data[i + 2] ?? 0)),
          )
          if (diff > 24) {
            if (px < minX) minX = px
            if (py < minY) minY = py
            if (px > maxX) maxX = px
            if (py > maxY) maxY = py
          }
        }
      }
      expect(maxX, `${entry.label}: rendered text pixels found`).toBeGreaterThan(
        minX,
      )
      const inkBox = {
        left: minX / dpr,
        top: minY / dpr,
        right: (maxX + 1) / dpr,
        bottom: (maxY + 1) / dpr,
      }

      const editorRect = editor.getBoundingClientRect()
      const editorStyle = getComputedStyle(editor)
      const relEditor = {
        left: editorRect.left - surfaceRect.left,
        top: editorRect.top - surfaceRect.top,
        right: editorRect.right - surfaceRect.left,
        bottom: editorRect.bottom - surfaceRect.top,
      }

      expect(editorStyle.textAlign, entry.label).toBe(
        entry.spec.text_align ?? 'center',
      )
      const editorMidY = (relEditor.top + relEditor.bottom) / 2
      const inkMidY = (inkBox.top + inkBox.bottom) / 2
      expect(
        Math.abs(editorMidY - inkMidY),
        `${entry.label} midY: editor=${editorMidY} ink=${inkMidY}`,
      ).toBeLessThanOrEqual(4)
      expect(
        inkBox.top,
        `${entry.label} ink top inside editor: ink=${inkBox.top} editor=${relEditor.top}`,
      ).toBeGreaterThanOrEqual(relEditor.top - 3)
      expect(
        inkBox.bottom,
        `${entry.label} ink bottom inside editor: ink=${inkBox.bottom} editor=${relEditor.bottom}`,
      ).toBeLessThanOrEqual(relEditor.bottom + 3)
      if (entry.spec.shape === 'text') {
        expect(
          inkBox.left,
          `${entry.label} text-shape ink left inside editor: ink=${inkBox.left} editor=${relEditor.left}`,
        ).toBeGreaterThanOrEqual(relEditor.left - 3)
        expect(
          inkBox.right,
          `${entry.label} text-shape ink right inside editor: ink=${inkBox.right} editor=${relEditor.right}`,
        ).toBeLessThanOrEqual(relEditor.right + 3)
      }
      unmountView()
    }
  })

  it('anchors empty shapes and live typing growth according to horizontal and vertical alignment', async () => {
    await page.viewport(1280, 800)

    for (const entry of [
      { align: 'left' as const, valign: 'top' as const },
      { align: 'center' as const, valign: 'middle' as const },
      { align: 'right' as const, valign: 'bottom' as const },
    ]) {
      const target = shape(first, {
        shape: 'rectangle',
        x: 40,
        y: 40,
        width: 200,
        height: 120,
        text: '',
        text_align: entry.align,
        text_valign: entry.valign,
      })
      const {
        container,
        component,
        surface,
        unmount: unmountView,
      } = renderCanvas([target])
      const objRect = clientRectFor(surface, component.getViewport(), target)
      const surfaceRect = surface.getBoundingClientRect()

      await userEvent.dblClick(surface, {
        position: {
          x: objRect.left + objRect.width / 2 - surfaceRect.left,
          y: objRect.top + objRect.height / 2 - surfaceRect.top,
        },
      })
      const editor = await expect
        .poll(() =>
          container.querySelector<HTMLTextAreaElement>('.canvas-text-editor'),
        )
        .not.toBeNull()
        .then(() =>
          container.querySelector<HTMLTextAreaElement>('.canvas-text-editor'),
        )
      if (!editor) throw new Error('empty rectangle editor missing')

      const initialRect = editor.getBoundingClientRect()
      expect(getComputedStyle(editor).textAlign).toBe(entry.align)
      expect(initialRect.height).toBeGreaterThanOrEqual(24)
      expect(initialRect.height).toBeLessThanOrEqual(34)
      if (entry.valign === 'top') {
        expect(Math.abs(initialRect.top - objRect.top)).toBeLessThanOrEqual(2)
      } else if (entry.valign === 'middle') {
        const editorMidY = initialRect.top + initialRect.height / 2
        const objMidY = objRect.top + objRect.height / 2
        expect(Math.abs(editorMidY - objMidY)).toBeLessThanOrEqual(2)
      } else {
        expect(
          Math.abs(initialRect.bottom - objRect.bottom),
        ).toBeLessThanOrEqual(2)
      }

      await userEvent.type(editor, 'Line one{Enter}Line two')
      const grownRect = editor.getBoundingClientRect()
      expect(grownRect.height).toBeGreaterThan(initialRect.height + 14)
      if (entry.valign === 'top') {
        expect(Math.abs(grownRect.top - objRect.top)).toBeLessThanOrEqual(2)
      } else if (entry.valign === 'middle') {
        const editorMidY = grownRect.top + grownRect.height / 2
        const objMidY = objRect.top + objRect.height / 2
        expect(Math.abs(editorMidY - objMidY)).toBeLessThanOrEqual(2)
      } else {
        expect(Math.abs(grownRect.bottom - objRect.bottom)).toBeLessThanOrEqual(
          2,
        )
      }

      await userEvent.type(
        editor,
        '{Enter}Line three{Enter}Line four{Enter}Line five{Enter}Line six{Enter}Line seven',
      )
      const cappedRect = editor.getBoundingClientRect()
      expect(cappedRect.height).toBeLessThanOrEqual(objRect.height + 1)
      unmountView()
    }

    for (const entry of [
      { align: 'left' as const, valign: 'top' as const },
      { align: 'center' as const, valign: 'middle' as const },
      { align: 'right' as const, valign: 'bottom' as const },
    ]) {
      const target = shape(first, {
        shape: 'text',
        x: 240,
        y: 160,
        width: 48,
        height: 28,
        text: 'Hi',
        fill: 'transparent',
        stroke_width: 0,
        text_align: entry.align,
        text_valign: entry.valign,
      })
      const {
        container,
        component,
        surface,
        unmount: unmountView,
      } = renderCanvas([target])
      const objRect = clientRectFor(surface, component.getViewport(), target)
      const surfaceRect = surface.getBoundingClientRect()

      await userEvent.dblClick(surface, {
        position: {
          x: objRect.left + objRect.width / 2 - surfaceRect.left,
          y: objRect.top + objRect.height / 2 - surfaceRect.top,
        },
      })
      const editor = await expect
        .poll(() =>
          container.querySelector<HTMLTextAreaElement>('.canvas-text-editor'),
        )
        .not.toBeNull()
        .then(() =>
          container.querySelector<HTMLTextAreaElement>('.canvas-text-editor'),
        )
      if (!editor) throw new Error('text shape editor missing')
      const displayRect = editor.getBoundingClientRect()

      await userEvent.type(editor, 'Much longer text line{Enter}Second line')
      const grownRect = editor.getBoundingClientRect()
      expect(grownRect.width).toBeGreaterThan(displayRect.width + 60)
      expect(grownRect.height).toBeGreaterThan(displayRect.height + 14)

      if (entry.align === 'left') {
        expect(Math.abs(grownRect.left - displayRect.left)).toBeLessThanOrEqual(
          2,
        )
      } else if (entry.align === 'center') {
        const editorMidX = grownRect.left + grownRect.width / 2
        const displayMidX = displayRect.left + displayRect.width / 2
        expect(Math.abs(editorMidX - displayMidX)).toBeLessThanOrEqual(2)
      } else {
        expect(
          Math.abs(grownRect.right - displayRect.right),
        ).toBeLessThanOrEqual(2)
      }

      if (entry.valign === 'top') {
        expect(Math.abs(grownRect.top - displayRect.top)).toBeLessThanOrEqual(2)
      } else if (entry.valign === 'middle') {
        const editorMidY = grownRect.top + grownRect.height / 2
        const displayMidY = displayRect.top + displayRect.height / 2
        expect(Math.abs(editorMidY - displayMidY)).toBeLessThanOrEqual(2)
      } else {
        expect(
          Math.abs(grownRect.bottom - displayRect.bottom),
        ).toBeLessThanOrEqual(2)
      }
      unmountView()
    }
  })
})

function resolvedRgb(cssColor: string): string {
  const canvas = document.createElement('canvas')
  canvas.width = 1
  canvas.height = 1
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2d canvas unavailable')
  ctx.fillStyle = cssColor
  ctx.fillRect(0, 0, 1, 1)
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
  return `rgb(${r}, ${g}, ${b})`
}

function firstGradientStopColor(backgroundImage: string): string {
  const match = backgroundImage.match(
    /linear-gradient\(((?:[^(),]+|\([^)]*\))+)\s*,/,
  )
  if (!match?.[1]) {
    throw new Error(`unexpected swatch background-image: ${backgroundImage}`)
  }
  return resolvedRgb(match[1].trim())
}

function centerPixelRgb(image: ImageData): [number, number, number] {
  const x = Math.floor(image.width / 2)
  const y = Math.floor(image.height / 2)
  const offset = (y * image.width + x) * 4
  return [
    image.data[offset] ?? 0,
    image.data[offset + 1] ?? 0,
    image.data[offset + 2] ?? 0,
  ]
}

function parseRgbTuple(rgb: string): [number, number, number] {
  const [r, g, b] = (rgb.match(/\d+/g) ?? []).map(Number)
  return [r ?? 0, g ?? 0, b ?? 0]
}

describe('CanvasBlock background swatch preview across color schemes', () => {
  afterEach(() => {
    for (const el of document.querySelectorAll(
      'meta[name="color-scheme"][data-test-canvas-swatch]',
    )) {
      el.remove()
    }
  })

  it('previews exact dark and light fill colors in background circles with >= 3:1 border contrast', async () => {
    await page.viewport(1280, 800)
    const existing = document.head.querySelector<HTMLMetaElement>(
      'meta[name="color-scheme"]',
    )
    const previousContent = existing?.content ?? null
    const meta = existing ?? document.createElement('meta')
    if (!existing) {
      meta.name = 'color-scheme'
      meta.dataset.testCanvasSwatch = '1'
      document.head.append(meta)
    }

    const cases = [
      {
        scheme: 'dark',
        redFill: 'rgb(100, 30, 30)',
        redStroke: 'rgb(255, 135, 135)',
        inkFill: 'rgb(46, 46, 53)',
      },
      {
        scheme: 'light',
        redFill: 'rgb(255, 201, 201)',
        redStroke: 'rgb(224, 49, 49)',
        inkFill: 'rgb(241, 243, 245)',
      },
    ] as const

    try {
      for (const entry of cases) {
        meta.content = entry.scheme
        block += 1
        const redRectSpec = shape(first, {
          shape: 'rectangle',
          x: 80,
          y: 80,
          width: 140,
          height: 90,
          fill: 'red',
          stroke: 'red',
        })
        const view = render(CanvasBlock, {
          props: {
            sectionId: `canvas-swatch-scheme-${entry.scheme}-${block}`,
            objects: [redRectSpec],
            height: 420,
            canWrite: true,
            oncreate: vi.fn(async () => null),
            onchange: vi.fn(),
            onremove: vi.fn(),
            onduplicate: vi.fn(async () => []),
            onlayer: vi.fn(),
            onheight: vi.fn(),
            onlink: vi.fn(),
            onunlink: vi.fn(),
            onpointer: vi.fn(),
            onselection: vi.fn(),
            onview: vi.fn(),
            onexit: vi.fn(),
            onvalue: vi.fn(),
          },
        })

        const surface =
          view.container.querySelector<HTMLElement>('.canvas-surface')
        const canvas = view.container.querySelector<HTMLCanvasElement>(
          '.canvas-render-layer',
        )
        if (!surface || !canvas) throw new Error('canvas shape missing')
        view.component.refreshTheme()
        view.component.flushCanvas()
        const rectCenterSurface = surfacePointFor(
          view.component.getViewport(),
          {
            x: redRectSpec.x + redRectSpec.width / 2,
            y: redRectSpec.y + redRectSpec.height / 2,
          },
        )
        const canvasImg = await shown(canvas)
        const canvasBox = canvas.getBoundingClientRect()
        const sampleX = Math.round(
          (rectCenterSurface.x / Math.max(1, canvasBox.width)) *
            canvasImg.width,
        )
        const sampleY = Math.round(
          (rectCenterSurface.y / Math.max(1, canvasBox.height)) *
            canvasImg.height,
        )
        const idx = (sampleY * canvasImg.width + sampleX) * 4
        const [cr, cg, cb] = [
          canvasImg.data[idx] ?? 0,
          canvasImg.data[idx + 1] ?? 0,
          canvasImg.data[idx + 2] ?? 0,
        ]
        const [er0, eg0, eb0] = parseRgbTuple(entry.redFill)
        expect(
          Math.max(Math.abs(cr - er0), Math.abs(cg - eg0), Math.abs(cb - eb0)),
          `${entry.scheme} canvas rendered shape fill`,
        ).toBeLessThanOrEqual(2)
        const renderedFill = entry.redFill

        await userEvent.click(surface, {
          button: 'right',
          position: rectCenterSurface,
        })
        const propsItem = await screen.findByRole('menuitem', {
          name: 'Properties…',
        })
        await userEvent.click(propsItem)

        const bgRed = await screen.findByRole('button', {
          name: 'Background red',
        })
        const bgInk = screen.getByRole('button', { name: 'Background ink' })
        const strokeRed = screen.getByRole('button', { name: 'Stroke red' })
        const panel = bgRed.closest<HTMLElement>('.canvas-panel')
        if (!panel) throw new Error('canvas properties panel missing')

        expect(
          firstGradientStopColor(getComputedStyle(bgRed).backgroundImage),
          `${entry.scheme} background red circle`,
        ).toBe(renderedFill)
        expect(
          firstGradientStopColor(getComputedStyle(bgInk).backgroundImage),
          `${entry.scheme} background ink circle`,
        ).toBe(entry.inkFill)
        expect(
          firstGradientStopColor(getComputedStyle(strokeRed).backgroundImage),
          `${entry.scheme} stroke red circle`,
        ).toBe(entry.redStroke)

        const [pr, pg, pb] = centerPixelRgb(await shown(bgRed))
        const [er, eg, eb] = parseRgbTuple(entry.redFill)
        expect(
          Math.max(Math.abs(pr - er), Math.abs(pg - eg), Math.abs(pb - eb)),
          `${entry.scheme} rendered pixel inside background red circle`,
        ).toBeLessThanOrEqual(2)

        const [ir, ig, ib] = centerPixelRgb(await shown(bgInk))
        const [eir, eig, eib] = parseRgbTuple(entry.inkFill)
        expect(
          Math.max(Math.abs(ir - eir), Math.abs(ig - eig), Math.abs(ib - eib)),
          `${entry.scheme} rendered pixel inside background ink circle`,
        ).toBeLessThanOrEqual(2)

        const panelBg = resolvedRgb(getComputedStyle(panel).backgroundColor)
        const swatchBorder = resolvedRgb(getComputedStyle(bgInk).borderTopColor)
        expect(
          contrast(swatchBorder, panelBg),
          `${entry.scheme} swatch border contrast against panel`,
        ).toBeGreaterThanOrEqual(3)

        view.unmount()
      }
    } finally {
      if (existing && previousContent !== null) {
        existing.content = previousContent
      }
    }
  })
})

describe('CanvasBlock low-zoom thin arrows, magnetic snapping, and Ctrl+C/Ctrl+V', () => {
  it('renders thin 1px straight, dashed elbow, and dotted curved arrows visibly at 25% zoom', async () => {
    await page.viewport(1280, 800)
    const third = canvasObjectId('0190a000-0000-7000-8000-00000000e011')
    const fourth = canvasObjectId('0190a000-0000-7000-8000-00000000e012')
    const straightArrow = canvasObjectId('0190a000-0000-7000-8000-00000000e013')
    const elbowArrow = canvasObjectId('0190a000-0000-7000-8000-00000000e014')
    const curvedArrow = canvasObjectId('0190a000-0000-7000-8000-00000000e015')
    block += 1
    const view = render(CanvasBlock, {
      props: {
        sectionId: `canvas-low-zoom-${block}`,
        objects: [
          shape(first, { x: 40, y: 60, width: 100, height: 60 }),
          shape(second, { x: 360, y: 60, width: 100, height: 60 }),
          shape(third, { x: 40, y: 260, width: 100, height: 60 }),
          shape(fourth, { x: 360, y: 260, width: 100, height: 60 }),
          shape(straightArrow, {
            shape: 'arrow',
            start: first,
            end: second,
            start_anchor: 'e',
            end_anchor: 'w',
            stroke: 'red',
            stroke_width: 1,
            stroke_style: 'solid',
            arrow_style: 'straight',
          }),
          shape(elbowArrow, {
            shape: 'arrow',
            start: first,
            end: fourth,
            start_anchor: 's',
            end_anchor: 'n',
            stroke: 'blue',
            stroke_width: 1,
            stroke_style: 'dashed',
            arrow_style: 'elbow',
          }),
          shape(curvedArrow, {
            shape: 'arrow',
            start: third,
            end: fourth,
            start_anchor: 'e',
            end_anchor: 'w',
            stroke: 'green',
            stroke_width: 1,
            stroke_style: 'dotted',
            arrow_style: 'curved',
          }),
        ],
        height: 460,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })

    const zoomOut = screen.getByRole('button', { name: 'Zoom out' })
    for (let i = 0; i < 8; i += 1) {
      await userEvent.click(zoomOut)
    }
    const vp = view.component.getViewport()
    const zoom = vp.zoom
    expect(zoom).toBeLessThan(0.35)

    view.component.flushCanvas()
    const canvas = view.container.querySelector<HTMLCanvasElement>(
      '.canvas-render-layer',
    )
    if (!canvas) throw new Error('missing render canvas')
    const canvasBox = canvas.getBoundingClientRect()
    const img = await shown(canvas)
    const sx = img.width / Math.max(1, canvasBox.width)
    const sy = img.height / Math.max(1, canvasBox.height)
    const debug = view.component.getCanvasDebugState()
    const [pr, pg, pb] = parseRgbTuple(
      resolvedRgb(debug.theme?.paper ?? '#ffffff'),
    )

    for (const id of [straightArrow, elbowArrow, curvedArrow]) {
      const route = debug.routes.get(id)
      if (!route?.bounds) throw new Error(`missing route for ${id}`)
      expect(
        arrowRenderStrokeWidth(1, zoom) * zoom,
        `${id} screen width`,
      ).toBeGreaterThanOrEqual(1)
      const b = route.bounds
      const x0 = Math.max(
        0,
        Math.floor((b.x * zoom + vp.x - 4) * sx),
      )
      const y0 = Math.max(
        0,
        Math.floor((b.y * zoom + vp.y - 4) * sy),
      )
      const x1 = Math.min(
        img.width - 1,
        Math.ceil(((b.x + b.width) * zoom + vp.x + 4) * sx),
      )
      const y1 = Math.min(
        img.height - 1,
        Math.ceil(((b.y + b.height) * zoom + vp.y + 4) * sy),
      )
      let inkedPixels = 0
      for (let y = y0; y <= y1; y += 1) {
        for (let x = x0; x <= x1; x += 1) {
          const i = (y * img.width + x) * 4
          const r = img.data[i] ?? 0
          const g = img.data[i + 1] ?? 0
          const bl = img.data[i + 2] ?? 0
          const chromatic =
            Math.max(r, g, bl) - Math.min(r, g, bl)
          const diff =
            Math.abs(r - pr) + Math.abs(g - pg) + Math.abs(bl - pb)
          if (chromatic > 30 && diff > 60) inkedPixels += 1
        }
      }
      expect(inkedPixels, `${id} rendered pixels at low zoom`).toBeGreaterThan(
        10,
      )
    }
    view.unmount()
  })

  it('snaps dragged block to matching X/Y alignment with visible guide line in Chromium', async () => {
    await page.viewport(1280, 800)
    const onchange = vi.fn()
    block += 1
    const firstSpec = shape(first, { x: 80, y: 80, width: 100, height: 60 })
    const view = render(CanvasBlock, {
      props: {
        sectionId: `canvas-snap-browser-${block}`,
        objects: [
          firstSpec,
          shape(second, { x: 260, y: 200, width: 100, height: 60 }),
        ],
        height: 460,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange,
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })
    const surface = view.container.querySelector<HTMLElement>('.canvas-surface')
    if (!surface) throw new Error('canvas elements missing')
    const rect = clientRectFor(surface, view.component.getViewport(), firstSpec)
    const startX = rect.left + rect.width / 2
    const startY = rect.top + rect.height / 2

    surface.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        pointerId: 7,
        pointerType: 'mouse',
        clientX: startX,
        clientY: startY,
      }),
    )
    surface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        pointerId: 7,
        pointerType: 'mouse',
        clientX: startX + 177,
        clientY: startY,
      }),
    )

    await expect
      .poll(() =>
        view.component
          .getCanvasDebugState()
          .snapGuides.find((g) => g.axis === 'x'),
      )
      .toBeDefined()
    const guide = view.component
      .getCanvasDebugState()
      .snapGuides.find((g) => g.axis === 'x')
    expect((guide?.to ?? 0) - (guide?.from ?? 0)).toBeGreaterThan(150)

    surface.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 0,
        pointerId: 7,
        pointerType: 'mouse',
        clientX: startX + 177,
        clientY: startY,
      }),
    )
    await expect
      .poll(() => view.component.getCanvasDebugState().snapGuides.length)
      .toBe(0)
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { x: 260, y: 80 } },
    ])
    view.unmount()
  })

  it('copies and pastes selected canvas blocks with real Ctrl+C and Ctrl+V inside an outer contenteditable page flow', async () => {
    await page.viewport(900, 640)
    const flowRoot = document.createElement('div')
    flowRoot.contentEditable = 'true'
    const outside = document.createElement('p')
    outside.textContent = 'Outside editable paragraph'
    const frame = document.createElement('div')
    frame.setAttribute('data-section-widget-frame', 'canvas-frame')
    frame.contentEditable = 'false'
    const canvasHost = document.createElement('div')
    frame.append(canvasHost)
    flowRoot.append(outside, frame)
    document.body.prepend(flowRoot)

    const pastedId = canvasObjectId('0190a000-0000-7000-8000-00000000e099')
    const sectionId = `canvas-browser-clip-${++block}`
    const payload = serializeCanvasObjectsClipboard(
      [
        {
          id: first,
          type: 'canvas_object',
          fields: {
            shape: { type: 'string', value: 'rectangle' },
            x: { type: 'float', value: 80 },
            y: { type: 'float', value: 80 },
            width: { type: 'float', value: 120 },
            height: { type: 'float', value: 60 },
          },
        },
      ],
      sectionId,
    )
    const oncopyobjects = vi.fn(() => ({ payload, plain: '' }))
    const onpasteobjects = vi.fn(async () => [pastedId])
    const clipSpec = shape(first, { x: 80, y: 80, width: 120, height: 60 })
    const view = render(CanvasBlock, {
      target: canvasHost,
      props: {
        sectionId,
        objects: [clipSpec],
        height: 360,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
        oncopyobjects,
        onpasteobjects,
      },
    })
    try {
      await userEvent.click(outside)
      const surface =
        view.container.querySelector<HTMLElement>('.canvas-surface')
      if (!surface) throw new Error('canvas box missing')
      const rect = clientRectFor(surface, view.component.getViewport(), clipSpec)
      await mouse('mousePressed', {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      })
      await mouse('mouseReleased', {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      })

      await userEvent.keyboard('{Control>}c{/Control}')
      await expect.poll(() => oncopyobjects.mock.calls.length).toBe(1)

      await userEvent.keyboard('{Control>}v{/Control}')
      await expect.poll(() => onpasteobjects.mock.calls.length).toBe(1)
    } finally {
      view.unmount()
      flowRoot.remove()
    }
  })

  it('keeps floating canvas properties panel above height, width resize handles, and trailing block carets', async () => {
    await page.viewport(900, 640)
    block += 1
    const hostBlock = document.createElement('section')
    hostBlock.className = 'block page-block canvas-block'
    hostBlock.style.cssText = 'width: 340px; margin: 40px 0 40px 40px;'
    const contentWrap = document.createElement('div')
    contentWrap.className = 'page-block-content'
    const startCaret = document.createElement('div')
    startCaret.className = 'block-start-caret'
    startCaret.contentEditable = 'true'
    const endCaret = document.createElement('div')
    endCaret.className = 'block-end-caret'
    endCaret.contentEditable = 'true'
    hostBlock.append(contentWrap, startCaret, endCaret)
    document.body.prepend(hostBlock)

    const rectSpec = shape(first, { x: 40, y: 80, width: 100, height: 60 })
    const view = render(CanvasBlock, {
      target: contentWrap,
      props: {
        sectionId: `canvas-browser-z-${block}`,
        objects: [rectSpec],
        height: 280,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })
    const { container, component } = view
    try {
      const surface = container.querySelector<HTMLElement>('.canvas-surface')
      if (!surface) throw new Error('canvas surface missing')
      surface.focus()
      const rect = clientRectFor(surface, component.getViewport(), rectSpec)
      await mouse('mousePressed', {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      })
      await mouse('mouseReleased', {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      })
      surface.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }),
      )
      await userEvent.click(
        await screen.findByRole('menuitem', { name: 'Properties…' }),
      )
      const panel = container.querySelector<HTMLElement>(
        '.canvas-panel.floating',
      )
      const heightHandle = container.querySelector<HTMLElement>(
        '.canvas-height-handle',
      )
      const layoutControl = container.querySelector<HTMLElement>(
        '.canvas-layout-control',
      )
      const edgeHandles = [
        ...container.querySelectorAll<HTMLElement>('.block-resize-handle'),
      ]
      if (
        !panel ||
        !heightHandle ||
        !layoutControl ||
        edgeHandles.length === 0
      ) {
        throw new Error('missing panel or resize handles')
      }
      const panelZ = Number(getComputedStyle(panel).zIndex)
      expect(panelZ).toBeLessThan(5)
      expect(panelZ).toBeGreaterThan(
        Number(getComputedStyle(heightHandle).zIndex),
      )
      expect(panelZ).toBeGreaterThan(
        Number(getComputedStyle(layoutControl).zIndex),
      )
      expect(panelZ).toBeGreaterThan(Number(getComputedStyle(startCaret).zIndex))
      expect(panelZ).toBeGreaterThan(Number(getComputedStyle(endCaret).zIndex))
      for (const handle of edgeHandles) {
        expect(panelZ).toBeGreaterThan(Number(getComputedStyle(handle).zIndex))
      }
      const endCaretRect = endCaret.getBoundingClientRect()
      const panelRect = panel.getBoundingClientRect()
      const caretHitX = endCaretRect.left + endCaretRect.width / 2
      const caretHitY = Math.min(
        panelRect.bottom - 12,
        Math.max(panelRect.top + 12, endCaretRect.top + endCaretRect.height / 2),
      )
      expect(caretHitX).toBeGreaterThanOrEqual(panelRect.left)
      expect(caretHitX).toBeLessThanOrEqual(panelRect.right)
      await mouse('mouseMoved', { x: caretHitX, y: caretHitY })
      const caretHit = document.elementFromPoint(caretHitX, caretHitY)
      expect(caretHit && panel.contains(caretHit)).toBe(true)
      expect(getComputedStyle(endCaret).backgroundColor).toBe(
        'rgba(0, 0, 0, 0)',
      )
      const heightRect = heightHandle.getBoundingClientRect()
      const overlapLeft = Math.max(panelRect.left, heightRect.left)
      const overlapRight = Math.min(panelRect.right, heightRect.right)
      const overlapTop = Math.max(panelRect.top, heightRect.top)
      const overlapBottom = Math.min(panelRect.bottom, heightRect.bottom)
      if (overlapRight > overlapLeft && overlapBottom > overlapTop) {
        const hit = document.elementFromPoint(
          (overlapLeft + overlapRight) / 2,
          (overlapTop + overlapBottom) / 2,
        )
        expect(hit && panel.contains(hit)).toBe(true)
      }
    } finally {
      view.unmount()
      hostBlock.remove()
    }
  })

  it('renders blockBarActions inside the canvas block topbar and isolates pointer events', async () => {
    await page.viewport(900, 640)
    block += 1
    const viewId = canvasObjectId('0190a000-0000-7000-8000-00000000e091')
    const actionClicked = vi.fn()
    const blockBarActions = createRawSnippet<[CanvasEmbedContext]>(() => ({
      render: () =>
        `<button type="button" class="canvas-block-bar-action" data-test-bar-action>Clip</button>`,
      setup(target) {
        const stop = (event: Event) => event.stopPropagation()
        const onClick = (event: Event) => {
          event.stopPropagation()
          actionClicked()
        }
        target.addEventListener('pointerdown', stop)
        target.addEventListener('click', onClick)
        return () => {
          target.removeEventListener('pointerdown', stop)
          target.removeEventListener('click', onClick)
        }
      },
    }))
    const { container } = render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-bar-${block}`,
        objects: [
          shape(viewId, {
            shape: 'block',
            x: 60,
            y: 60,
            width: 320,
            height: 200,
            block: {
              type: 'view',
              view: {
                $ref: documentId('0190a000-0000-7000-8000-00000000f001'),
                block: newSectionId(),
              },
            },
          }),
        ],
        blockBarActions,
        height: 360,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })
    const actionBtn = container.querySelector<HTMLButtonElement>(
      '.canvas-block-bar [data-test-bar-action]',
    )
    if (!actionBtn) throw new Error('expected topbar action button')
    const content = container.querySelector<HTMLElement>('.canvas-block-content')
    if (!content) throw new Error('expected block content')
    expect(actionBtn.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      content.getBoundingClientRect().top + 1,
    )
    await userEvent.click(actionBtn)
    expect(actionClicked).toHaveBeenCalledTimes(1)
  })

  it('copies and pastes a canvas view block with real Ctrl+C and Ctrl+V from inside viewed table or read-only text without leaking to outer page editor', async () => {
    await page.viewport(960, 680)
    const flowRoot = document.createElement('div')
    flowRoot.contentEditable = 'true'
    const outside = document.createElement('p')
    outside.textContent = 'Outer page text'
    const frame = document.createElement('div')
    frame.setAttribute('data-section-widget-frame', 'canvas-view-clip-frame')
    frame.contentEditable = 'false'
    const canvasHost = document.createElement('div')
    frame.append(canvasHost)
    flowRoot.append(outside, frame)
    document.body.prepend(flowRoot)

    const tableViewId = canvasObjectId('0190a000-0000-7000-8000-00000000e0a1')
    const textViewId = canvasObjectId('0190a000-0000-7000-8000-00000000e0a2')
    const dupTableId = canvasObjectId('0190a000-0000-7000-8000-00000000e0a3')
    const dupTextId = canvasObjectId('0190a000-0000-7000-8000-00000000e0a4')
    const sectionKey = `canvas-browser-view-clip-${++block}`
    const targetDoc = documentId('0190a000-0000-7000-8000-00000000f010')
    const tableSource = newSectionId()
    const textSource = newSectionId()

    const payloadFor = (id: CanvasObjectId, sourceBlock: string) =>
      serializeCanvasObjectsClipboard(
        [
          {
            id,
            type: 'canvas_object',
            fields: {
              shape: { type: 'string', value: 'block' },
              x: { type: 'float', value: 40 },
              y: { type: 'float', value: 40 },
              width: { type: 'float', value: 260 },
              height: { type: 'float', value: 180 },
              block: {
                type: 'view',
                view: { $ref: targetDoc, block: sourceBlock },
              },
            },
          },
        ],
        sectionKey,
      )

    const oncopyobjects = vi.fn((ids: CanvasObjectId[]) => ({
      payload:
        ids[0] === textViewId
          ? payloadFor(textViewId, textSource)
          : payloadFor(tableViewId, tableSource),
      plain: '',
    }))
    let pasteCount = 0
    const onpasteobjects = vi.fn(async () => {
      pasteCount += 1
      return [pasteCount === 1 ? dupTableId : dupTextId]
    })

    const blockContent = createRawSnippet<[CanvasEmbedContext]>((getCtx) => ({
      render: () => `<div data-test-view-embed></div>`,
      setup(target) {
        const ctx = getCtx()
        if (ctx.objectId === tableViewId) {
          const cell = document.createElement('div')
          cell.className = 'table-cell'
          cell.tabIndex = -1
          cell.textContent = 'Table cell'
          cell.addEventListener('pointerdown', () => cell.focus())
          target.append(cell)
          return () => cell.remove()
        }
        const instance = mount(RichTextEditor, {
          target,
          props: {
            value: '<p>Read only note</p>',
            readOnly: true,
            nativeSelection: true,
            ariaLabel: 'Viewed text',
            onchange: () => {},
          },
        })
        return () => {
          void unmount(instance)
        }
      },
    }))

    const view = render(CanvasBlock, {
      target: canvasHost,
      props: {
        sectionId: sectionKey,
        objects: [
          shape(tableViewId, {
            shape: 'block',
            x: 40,
            y: 40,
            width: 240,
            height: 160,
            block: {
              type: 'view',
              view: { $ref: targetDoc, block: tableSource },
            },
          }),
          shape(textViewId, {
            shape: 'block',
            x: 320,
            y: 40,
            width: 240,
            height: 160,
            block: {
              type: 'view',
              view: { $ref: targetDoc, block: textSource },
            },
          }),
        ],
        blockContent,
        height: 360,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
        oncopyobjects,
        onpasteobjects,
      },
    })
    try {
      await userEvent.click(outside)
      const surface =
        view.container.querySelector<HTMLElement>('.canvas-surface')
      const cell = view.container.querySelector<HTMLElement>('.table-cell')
      if (!surface || !cell) throw new Error('missing surface or viewed cell')

      await userEvent.click(cell)
      expect(document.activeElement).toBe(cell)
      await userEvent.keyboard('{Control>}c{/Control}')
      await expect.poll(() => oncopyobjects.mock.calls.length).toBe(1)
      expect(oncopyobjects.mock.calls[0]?.[0]).toEqual([tableViewId])

      await userEvent.keyboard('{Control>}v{/Control}')
      await expect.poll(() => onpasteobjects.mock.calls.length).toBe(1)
      await expect.poll(() => document.activeElement).toBe(surface)

      const readOnlyEditor = await expect
        .poll(() =>
          view.container.querySelector<HTMLElement>(
            `[data-canvas-block-content="${textViewId}"] .rich-text-content`,
          ),
        )
        .not.toBeNull()
        .then(() =>
          view.container.querySelector<HTMLElement>(
            `[data-canvas-block-content="${textViewId}"] .rich-text-content`,
          ),
        )
      if (!readOnlyEditor) throw new Error('missing read-only view editor')
      readOnlyEditor.focus()
      window.getSelection()?.removeAllRanges()

      await userEvent.keyboard('{Control>}c{/Control}')
      await expect.poll(() => oncopyobjects.mock.calls.length).toBe(2)
      expect(oncopyobjects.mock.calls[1]?.[0]).toEqual([textViewId])

      await userEvent.keyboard('{Control>}v{/Control}')
      await expect.poll(() => onpasteobjects.mock.calls.length).toBe(2)
      expect(outside.textContent).toBe('Outer page text')
      expect(document.querySelectorAll('.rich-text-toolbar')).toHaveLength(0)
    } finally {
      view.unmount()
      flowRoot.remove()
    }
  })

  it('keeps the canvas painted (never solid black) throughout expand and collapse hero animations', async () => {
    await page.viewport(960, 680)
    block += 1
    const host = document.createElement('div')
    host.style.cssText = '--page: #f7f6f2; --bg: #efede7; padding: 40px;'
    document.body.prepend(host)
    const view = render(CanvasBlock, {
      target: host,
      props: {
        sectionId: `canvas-browser-hero-${block}`,
        objects: [shape(first, { x: 80, y: 80, width: 140, height: 90 })],
        height: 320,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })
    const blackFrames: Array<{ width: number; height: number }> = []
    const observedWidths = new Set<number>()
    let sampling = false
    let rafId = 0
    const canvas =
      view.container.querySelector<HTMLCanvasElement>('.canvas-render-layer')
    if (!canvas) throw new Error('canvas render layer missing')

    const samplePixel = () => {
      if (canvas.width < 4 || canvas.height < 4) return
      observedWidths.add(canvas.width)
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const data = ctx.getImageData(
        Math.floor(canvas.width / 2),
        Math.floor(canvas.height / 2),
        1,
        1,
      ).data
      const r = data[0] ?? 0
      const g = data[1] ?? 0
      const b = data[2] ?? 0
      if (r === 0 && g === 0 && b === 0) {
        blackFrames.push({ width: canvas.width, height: canvas.height })
      }
    }
    const tickSample = () => {
      if (!sampling) return
      samplePixel()
      rafId = requestAnimationFrame(tickSample)
    }

    try {
      view.component.flushCanvas()
      samplePixel()
      sampling = true
      rafId = requestAnimationFrame(tickSample)

      const expandBtn = screen.getByRole('button', {
        name: 'Expand canvas to full screen',
      })
      await userEvent.click(expandBtn)
      await expect
        .poll(() =>
          Boolean(view.container.querySelector('.canvas-root.expanded')),
        )
        .toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 340))

      const backBtn = screen.getByRole('button', { name: 'Exit full screen' })
      await userEvent.click(backBtn)
      await expect
        .poll(() =>
          Boolean(view.container.querySelector('.canvas-root.expanded')),
        )
        .toBe(false)
      await new Promise((resolve) => setTimeout(resolve, 60))

      sampling = false
      cancelAnimationFrame(rafId)
      expect(observedWidths.size).toBeGreaterThan(1)
      expect(blackFrames).toEqual([])
    } finally {
      sampling = false
      cancelAnimationFrame(rafId)
      view.unmount()
      host.remove()
    }
  })

  it('allows pasting inside nested RichTextEditors (widgets & canvas checklists), portals ReferencePicker unclipped, and stacks toolbars & column editors above expanded canvas', async () => {
    await page.viewport(960, 680)
    block += 1
    const widgetHost = document.createElement('div')
    widgetHost.setAttribute('data-section-widget-frame', 'checklist-widget')
    document.body.prepend(widgetHost)

    const nestedChecklist = render(RichTextEditor, {
      target: widgetHost,
      props: {
        value: '<p>Start </p>',
        compact: true,
        inlineOnly: true,
        singleLine: true,
        ariaLabel: 'Widget checklist item',
        onchange: () => {},
      },
    })

    const checklistObjId = canvasObjectId('0190a000-0000-7000-8000-00000000e0b1')
    const targetDocId = documentId('0190a000-0000-7000-8000-00000000f099')
    const blockContent = createRawSnippet<[CanvasEmbedContext]>(() => ({
      render: () => `<div data-test-canvas-rte></div>`,
      setup(target) {
        const instance = mount(RichTextEditor, {
          target,
          props: {
            value: '<p>CanvasItem </p>',
            compact: true,
            inlineOnly: true,
            singleLine: true,
            ariaLabel: 'Canvas checklist entry',
            referenceOptions: [
              { id: targetDocId, title: 'Roadmap', kind: 'page' },
            ],
            onchange: () => {},
          },
        })
        return () => {
          void unmount(instance)
        }
      },
    }))
    const canvasView = render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-qa-${block}`,
        objects: [
          shape(checklistObjId, {
            shape: 'block',
            x: 80,
            y: 80,
            width: 300,
            height: 180,
            block: { type: 'checklist' },
          }),
        ],
        blockContent,
        height: 360,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })
    const fakeColEditor = document.createElement('div')
    fakeColEditor.className = 'table-column-editor floating'
    document.body.append(fakeColEditor)

    try {
      const widgetEditor = await expect
        .poll(() =>
          nestedChecklist.container.querySelector<HTMLElement>(
            '.rich-text-content',
          ),
        )
        .not.toBeNull()
        .then(() =>
          nestedChecklist.container.querySelector<HTMLElement>(
            '.rich-text-content',
          ),
        )
      if (!widgetEditor) throw new Error('widget editor missing')
      await userEvent.click(widgetEditor)
      const widgetPaste = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: new DataTransfer(),
      })
      widgetPaste.clipboardData?.setData('text/plain', 'pasted-widget')
      widgetEditor.dispatchEvent(widgetPaste)
      await expect
        .poll(() => widgetEditor.textContent ?? '')
        .toContain('pasted-widget')

      const canvasEditor = await expect
        .poll(() =>
          canvasView.container.querySelector<HTMLElement>(
            '[data-test-canvas-rte] .rich-text-content',
          ),
        )
        .not.toBeNull()
        .then(() =>
          canvasView.container.querySelector<HTMLElement>(
            '[data-test-canvas-rte] .rich-text-content',
          ),
        )
      if (!canvasEditor) throw new Error('canvas editor missing')
      await userEvent.click(canvasEditor)
      const canvasPaste = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: new DataTransfer(),
      })
      canvasPaste.clipboardData?.setData('text/plain', 'pasted-canvas')
      canvasEditor.dispatchEvent(canvasPaste)
      await expect
        .poll(() => canvasEditor.textContent ?? '')
        .toContain('pasted-canvas')

      await userEvent.keyboard(' $')
      const picker = await expect
        .poll(() => document.querySelector<HTMLElement>('.reference-picker'))
        .not.toBeNull()
        .then(() => document.querySelector<HTMLElement>('.reference-picker'))
      if (!picker) throw new Error('reference picker missing')
      expect(picker.parentElement).toBe(document.body)
      const pickerRect = picker.getBoundingClientRect()
      expect(pickerRect.left).toBeGreaterThanOrEqual(0)
      expect(pickerRect.right).toBeLessThanOrEqual(window.innerWidth + 1)
      expect(pickerRect.bottom).toBeLessThanOrEqual(window.innerHeight + 1)
      await userEvent.keyboard('{Escape}')

      const expandBtn = canvasView.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Expand canvas to full screen"]',
      )
      if (!expandBtn) throw new Error('expand button missing')
      await userEvent.click(expandBtn)
      const expandedRoot = await expect
        .poll(() =>
          canvasView.container.querySelector<HTMLElement>(
            '.canvas-root.expanded',
          ),
        )
        .not.toBeNull()
        .then(() =>
          canvasView.container.querySelector<HTMLElement>(
            '.canvas-root.expanded',
          ),
        )
      if (!expandedRoot) throw new Error('expanded root missing')
      const expandedZ = Number(getComputedStyle(expandedRoot).zIndex)
      expect(Number(getComputedStyle(fakeColEditor).zIndex)).toBeGreaterThan(
        expandedZ,
      )

      await userEvent.click(canvasEditor)
      await userEvent.keyboard('{Control>}a{/Control}')
      const toolbar = await expect
        .poll(() => document.querySelector<HTMLElement>('.rich-text-toolbar'))
        .not.toBeNull()
        .then(() => document.querySelector<HTMLElement>('.rich-text-toolbar'))
      if (!toolbar) throw new Error('rich text toolbar missing')
      expect(Number(getComputedStyle(toolbar).zIndex)).toBeGreaterThan(
        expandedZ,
      )
    } finally {
      fakeColEditor.remove()
      canvasView.unmount()
      nestedChecklist.unmount()
      widgetHost.remove()
    }
  })

  it('paints and drags resize handles above overlapping DOM blocks without clicking underlying block content', async () => {
    await page.viewport(960, 680)
    block += 1
    const underId = canvasObjectId('0190a000-0000-7000-8000-00000000e0c1')
    const overId = canvasObjectId('0190a000-0000-7000-8000-00000000e0c2')
    const onchange = vi.fn()
    const underPointerDown = vi.fn()
    const underClick = vi.fn()
    const blockContent = createRawSnippet<[CanvasEmbedContext]>((ctx) => ({
      render: () => `<div data-test-block-body="${ctx().objectId}"></div>`,
      setup(target) {
        const objId = ctx().objectId
        if (target instanceof HTMLElement) {
          target.style.cssText =
            'width: 100%; height: 100%; background: rgb(32, 32, 32); position: relative;'
        }
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.dataset.testUnderButton = objId
        btn.style.cssText =
          'width: 100%; height: 100%; border: 0; background: rgb(32, 32, 32); cursor: text; display: block;'
        if (objId === underId) {
          btn.addEventListener('pointerdown', underPointerDown)
          btn.addEventListener('click', underClick)
        }
        target.append(btn)
        return () => {
          btn.remove()
        }
      },
    }))
    const view = render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-overlay-${block}`,
        objects: [
          shape(underId, {
            shape: 'block',
            x: 40,
            y: 40,
            width: 240,
            height: 220,
            block: { type: 'checklist' },
          }),
          shape(overId, {
            shape: 'block',
            x: 180,
            y: 110,
            width: 220,
            height: 180,
            block: { type: 'checklist' },
          }),
        ],
        blockContent,
        height: 440,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange,
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })
    try {
      const surface = view.container.querySelector<HTMLElement>('.canvas-surface')
      const world = view.container.querySelector<HTMLElement>('.canvas-world')
      const overlay = view.container.querySelector<HTMLCanvasElement>(
        '.canvas-overlay-layer',
      )
      if (!surface || !world || !overlay) {
        throw new Error('canvas layers missing')
      }
      expect(
        world.compareDocumentPosition(overlay) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
      expect(Number(getComputedStyle(overlay).zIndex)).toBeGreaterThan(
        Number(getComputedStyle(world).zIndex),
      )

      const overBar = await expect
        .poll(() =>
          view.container.querySelector<HTMLElement>(
            `[data-canvas-object="${overId}"] .canvas-block-bar`,
          ),
        )
        .not.toBeNull()
        .then(() =>
          view.container.querySelector<HTMLElement>(
            `[data-canvas-object="${overId}"] .canvas-block-bar`,
          ),
        )
      if (!overBar) throw new Error('overlapping block bar missing')
      await userEvent.click(overBar)
      await expect
        .poll(() => view.component.getCanvasDebugState().selectionBounds)
        .not.toBeNull()
      view.component.flushCanvas()

      const vp = view.component.getViewport()
      const box = surface.getBoundingClientRect()
      const nwWorld = { x: 180 - 6 / vp.zoom, y: 110 - 6 / vp.zoom }
      const nwSurface = surfacePointFor(vp, nwWorld)
      const nwClient = { x: box.left + nwSurface.x, y: box.top + nwSurface.y }

      const underBtn = view.container.querySelector<HTMLButtonElement>(
        `[data-test-under-button="${underId}"]`,
      )
      if (!underBtn) throw new Error('underlying button missing')
      const underRect = underBtn.getBoundingClientRect()
      expect(nwClient.x).toBeGreaterThan(underRect.left)
      expect(nwClient.x).toBeLessThan(underRect.right)
      expect(nwClient.y).toBeGreaterThan(underRect.top)
      expect(nwClient.y).toBeLessThan(underRect.bottom)

      const overlayCtx = overlay.getContext('2d')
      if (!overlayCtx) throw new Error('overlay 2d context missing')
      const dprX = overlay.width / Math.max(1, box.width)
      const dprY = overlay.height / Math.max(1, box.height)
      const ox = Math.max(0, Math.round((nwSurface.x - 8) * dprX))
      const oy = Math.max(0, Math.round((nwSurface.y - 8) * dprY))
      const ow = Math.min(overlay.width - ox, Math.round(16 * dprX))
      const oh = Math.min(overlay.height - oy, Math.round(16 * dprY))
      const overlayPixels = overlayCtx.getImageData(ox, oy, ow, oh).data
      let opaqueOverlayPixels = 0
      for (let i = 3; i < overlayPixels.length; i += 4) {
        if ((overlayPixels[i] ?? 0) > 200) opaqueOverlayPixels += 1
      }
      expect(opaqueOverlayPixels).toBeGreaterThan(10)

      const shot = await shown(surface)
      const shotScaleX = shot.width / Math.max(1, box.width)
      const shotScaleY = shot.height / Math.max(1, box.height)
      const scx = Math.round(nwSurface.x * shotScaleX)
      const scy = Math.round(nwSurface.y * shotScaleY)
      let brightPixelsOnScreen = 0
      for (let y = scy - 12; y <= scy + 12; y += 1) {
        for (let x = scx - 12; x <= scx + 12; x += 1) {
          if (x < 0 || y < 0 || x >= shot.width || y >= shot.height) continue
          const idx = (y * shot.width + x) * 4
          const r = shot.data[idx] ?? 0
          const g = shot.data[idx + 1] ?? 0
          const b = shot.data[idx + 2] ?? 0
          if (Math.abs(r - 32) + Math.abs(g - 32) + Math.abs(b - 32) > 90) {
            brightPixelsOnScreen += 1
          }
        }
      }
      expect(brightPixelsOnScreen).toBeGreaterThan(15)

      underBtn.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          clientX: nwClient.x,
          clientY: nwClient.y,
          pointerId: 1,
          pointerType: 'mouse',
        }),
      )
      await expect
        .poll(() => view.component.getCanvasDebugState().hoveredControl)
        .toEqual({ kind: 'handle', handle: 'nw' })
      expect(surface.dataset.controlCursor).toBe('')
      expect(getComputedStyle(underBtn).cursor).toBe('nwse-resize')

      underBtn.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          clientX: nwClient.x,
          clientY: nwClient.y,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      )
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          buttons: 1,
          clientX: nwClient.x - 30,
          clientY: nwClient.y - 20,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      )
      surface.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          button: 0,
          buttons: 0,
          clientX: nwClient.x - 30,
          clientY: nwClient.y - 20,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      )

      await expect.poll(() => onchange.mock.calls.length).toBeGreaterThan(0)
      expect(underPointerDown).not.toHaveBeenCalled()
      expect(underClick).not.toHaveBeenCalled()
      const lastCall = onchange.mock.calls.at(-1)?.[0] as
        | Array<{ id: string; values: Partial<CanvasObject> }>
        | undefined
      const resized = lastCall?.find((entry) => entry.id === overId)
      expect(resized?.values.width).toBeGreaterThan(220)
      expect(resized?.values.height).toBeGreaterThan(180)
    } finally {
      view.unmount()
    }
  })

  it('collapses canvas toolbar creation tools into a compact + Add menu on narrow containers without horizontal overflow', async () => {
    await page.viewport(1280, 800)
    block += 1
    const host = document.createElement('div')
    host.style.cssText = 'width: 640px; padding: 8px;'
    document.body.prepend(host)
    const oninsert = vi.fn()
    const view = render(CanvasBlock, {
      target: host,
      props: {
        sectionId: `canvas-browser-compact-toolbar-${block}`,
        objects: [shape(first, { x: 40, y: 40, width: 120, height: 80 })],
        height: 360,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
        oninsert,
      },
    })
    try {
      const surface = view.container.querySelector<HTMLElement>('.canvas-surface')
      const toolbar = view.container.querySelector<HTMLElement>('.canvas-toolbar')
      const expand = view.container.querySelector<HTMLElement>('.canvas-expand')
      if (!surface || !toolbar || !expand) {
        throw new Error('canvas toolbar controls missing')
      }
      surface.focus()
      await expect
        .poll(() => getComputedStyle(toolbar).pointerEvents)
        .toBe('auto')

      const wideCompact = view.container.querySelector<HTMLElement>(
        '[data-canvas-compact-add]',
      )
      expect(wideCompact?.getBoundingClientRect().width ?? 0).toBe(0)
      expect(
        screen.getByRole('button', { name: 'Rectangle' }).getBoundingClientRect()
          .width,
      ).toBeGreaterThan(0)

      host.style.width = '280px'
      await expect
        .poll(
          () =>
            view.container
              .querySelector<HTMLElement>('[data-canvas-compact-add]')
              ?.getBoundingClientRect().width ?? 0,
        )
        .toBeGreaterThan(0)

      const narrowToolbarRect = toolbar.getBoundingClientRect()
      const narrowExpandRect = expand.getBoundingClientRect()
      expect(toolbar.scrollWidth).toBeLessThanOrEqual(toolbar.clientWidth + 1)
      expect(narrowToolbarRect.right).toBeLessThanOrEqual(
        narrowExpandRect.left + 1,
      )
      expect(
        view.container
          .querySelector<HTMLElement>('[data-canvas-tool="rectangle"]')
          ?.getBoundingClientRect().width ?? 0,
      ).toBe(0)

      const compactBtn = screen.getByRole('button', { name: 'Add to canvas' })
      await userEvent.click(compactBtn)
      const menu = await expect
        .poll(() =>
          document.querySelector<HTMLElement>('.canvas-compact-add-popover'),
        )
        .not.toBeNull()
        .then(() =>
          document.querySelector<HTMLElement>('.canvas-compact-add-popover'),
        )
      if (!menu) throw new Error('compact add menu missing')

      await userEvent.click(screen.getByRole('menuitem', { name: /Insert block/i }))
      const insertMenu = await expect
        .poll(() => document.querySelector<HTMLElement>('.canvas-insert-menu'))
        .not.toBeNull()
        .then(() => document.querySelector<HTMLElement>('.canvas-insert-menu'))
      if (!insertMenu) throw new Error('insert menu missing')
      const insertRect = insertMenu.getBoundingClientRect()
      const compactRect = compactBtn.getBoundingClientRect()
      expect(insertRect.height).toBeGreaterThan(0)
      expect(insertRect.top).toBeGreaterThanOrEqual(compactRect.bottom - 2)
      await userEvent.click(
        screen.getByRole('menuitem', { name: 'Table' }),
      )
      expect(oninsert).toHaveBeenCalledWith('table', expect.any(Object))

      await userEvent.click(compactBtn)
      await userEvent.click(screen.getByRole('menuitem', { name: /Rectangle/i }))
      const styleToggle = screen.getByRole('button', {
        name: 'Rectangle style',
      })
      expect(styleToggle.getBoundingClientRect().width).toBeGreaterThan(0)
      expect(toolbar.scrollWidth).toBeLessThanOrEqual(toolbar.clientWidth + 1)
      expect(toolbar.getBoundingClientRect().right).toBeLessThanOrEqual(
        expand.getBoundingClientRect().left + 1,
      )
      await userEvent.click(styleToggle)
      await expect
        .poll(() => view.container.querySelector('.canvas-panel'))
        .not.toBeNull()
    } finally {
      view.unmount()
      host.remove()
    }
  })

  it('renders frameless image blocks without a header, drags from the image body, resizes, and connects edges in Chromium', async () => {
    await page.viewport(960, 640)
    const imgId = canvasObjectId('0190a000-0000-7000-8000-00000000e951')
    const targetId = canvasObjectId('0190a000-0000-7000-8000-00000000e952')
    const blobId = documentId('0190a000-0000-7000-8000-00000000c951')
    const pngBytes = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      ),
      (char) => char.charCodeAt(0),
    )
    const originalFetch = window.fetch.bind(window)
    const fetchSpy = vi
      .spyOn(window, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url === `/api/blobs/${blobId}`) {
          return new Response(pngBytes, {
            status: 200,
            headers: {
              'Content-Type': 'image/png',
              'Content-Length': String(pngBytes.byteLength),
            },
          })
        }
        return originalFetch(input, init)
      })
    const imageEmbedSnippet = createRawSnippet<[CanvasEmbedContext]>(
      (context) => ({
        render: () => `<div data-test-img-host style="height:100%"></div>`,
        setup(target) {
          const instance = mount(CanvasImageEmbed, {
            target,
            props: {
              get ctx() {
                return context()
              },
            },
          })
          return () => {
            void unmount(instance)
          }
        },
      }),
    )
    const onchange = vi.fn()
    const onimagefit = vi.fn()
    const oncreate = vi.fn(async () =>
      canvasObjectId('0190a000-0000-7000-8000-00000000e953'),
    )
    const onremove = vi.fn()
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    const hoverAt = async (at: Point) => {
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        ...framePoint(at.x, at.y),
        button: 'none',
        buttons: 0,
      })
    }

    block += 1
    const view = render(CanvasBlock, {
      props: {
        sectionId: `canvas-frameless-image-${block}`,
        fitOnMount: false,
        objects: [
          shape(imgId, {
            shape: 'block',
            x: 80,
            y: 80,
            width: 240,
            height: 160,
            stroke_style: 'none',
            corner: 'sharp',
            block: {
              type: 'image',
              image: { blob: blobId, width: 240, height: 160, alt: 'Diagram' },
            },
          }),
          shape(targetId, { x: 460, y: 120, width: 120, height: 80 }),
        ],
        blockContent: imageEmbedSnippet,
        height: 460,
        canWrite: true,
        oncreate,
        onchange,
        onremove,
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onimagefit,
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })

    try {
      const surface = view.container.querySelector<HTMLElement>('.canvas-surface')
      if (!surface) throw new Error('canvas surface missing')
      const objEl = await expect
        .poll(() =>
          view.container.querySelector<HTMLElement>(
            `[data-canvas-object="${imgId}"]`,
          ),
        )
        .not.toBeNull()
        .then(() =>
          view.container.querySelector<HTMLElement>(
            `[data-canvas-object="${imgId}"]`,
          ),
        )
      if (!objEl) throw new Error('image object missing')
      const imgEl = await expect
        .poll(() => objEl.querySelector<HTMLImageElement>('img'))
        .not.toBeNull()
        .then(() => objEl.querySelector<HTMLImageElement>('img'))
      if (!imgEl) throw new Error('rendered img missing')

      expect(objEl.classList.contains('frameless')).toBe(true)
      expect(objEl.querySelector('[data-canvas-block-bar]')).toBeNull()
      const frameEl = objEl.querySelector<HTMLElement>('.canvas-block-frame')
      const contentEl = objEl.querySelector<HTMLElement>('.canvas-block-content')
      if (!frameEl || !contentEl) throw new Error('image wrappers missing')

      const objStyle = getComputedStyle(objEl)
      const frameStyle = getComputedStyle(frameEl)
      const contentStyle = getComputedStyle(contentEl)
      expect(objStyle.backgroundColor).toBe('rgba(0, 0, 0, 0)')
      expect(objStyle.boxShadow).toBe('none')
      expect(objStyle.borderTopLeftRadius).toBe('0px')
      expect(frameStyle.borderTopWidth).toBe('0px')
      expect(frameStyle.borderTopLeftRadius).toBe('0px')
      expect(getComputedStyle(frameEl, '::after').content).toBe('none')
      expect(contentStyle.cursor).toBe('grab')

      const imgRect = imgEl.getBoundingClientRect()
      const center = {
        x: imgRect.left + imgRect.width / 2,
        y: imgRect.top + imgRect.height / 2,
      }

      await mouse('mousePressed', center)
      await mouse('mouseMoved', { x: center.x + 50, y: center.y + 30 })
      await mouse('mouseReleased', { x: center.x + 50, y: center.y + 30 })
      await expect
        .poll(() => onchange.mock.calls.length)
        .toBeGreaterThanOrEqual(1)
      expect(onchange).toHaveBeenLastCalledWith([
        { id: imgId, values: { x: 130, y: 110 } },
      ])
      expect(document.activeElement).toBe(surface)

      const vp = view.component.getViewport()
      const box = surface.getBoundingClientRect()
      const clientFor = (pt: Point): Point => {
        const sp = surfacePointFor(vp, pt)
        return { x: box.left + sp.x, y: box.top + sp.y }
      }

      const seHandle = clientFor({
        x: 80 + 240 + 4 / vp.zoom,
        y: 80 + 160 + 4 / vp.zoom,
      })
      await mouse('mousePressed', seHandle)
      await mouse('mouseMoved', { x: seHandle.x - 48, y: seHandle.y - 32 })
      await mouse('mouseReleased', { x: seHandle.x - 48, y: seHandle.y - 32 })
      expect(onchange).toHaveBeenLastCalledWith([
        {
          id: imgId,
          values: expect.objectContaining({
            width: 192,
            height: 128,
            scale: 0.8,
          }),
        },
      ])

      const eastHandle = clientFor({
        x: 80 + 240 + 4 / vp.zoom,
        y: 80 + 80,
      })
      await mouse('mousePressed', eastHandle)
      await mouse('mouseMoved', { x: eastHandle.x + 40, y: eastHandle.y })
      await mouse('mouseReleased', { x: eastHandle.x + 40, y: eastHandle.y })
      expect(onchange).toHaveBeenLastCalledWith([
        {
          id: imgId,
          values: expect.objectContaining({
            width: 280,
            height: 186.67,
            scale: 1.1667,
            y: 66.67,
          }),
        },
      ])

      await view.rerender({
        objects: [
          shape(imgId, {
            shape: 'block',
            x: 80,
            y: 80,
            width: 240,
            height: 160,
            block: {
              type: 'image',
              image: { blob: blobId, width: 240, height: 160, alt: 'Diagram' },
              fit: 'fill',
            },
          }),
          shape(targetId, { x: 460, y: 120, width: 120, height: 80 }),
        ],
      })
      await mouse('mousePressed', eastHandle)
      await mouse('mouseMoved', { x: eastHandle.x + 40, y: eastHandle.y })
      await mouse('mouseReleased', { x: eastHandle.x + 40, y: eastHandle.y })
      expect(onchange).toHaveBeenLastCalledWith([
        {
          id: imgId,
          values: expect.objectContaining({
            width: 280,
            height: 160,
          }),
        },
      ])

      await view.rerender({
        objects: [
          shape(imgId, {
            shape: 'block',
            x: 80,
            y: 80,
            width: 240,
            height: 160,
            stroke_style: 'none',
            corner: 'sharp',
            block: {
              type: 'image',
              image: { blob: blobId, width: 240, height: 160, alt: 'Diagram' },
            },
          }),
          shape(targetId, { x: 460, y: 120, width: 120, height: 80 }),
        ],
      })

      await userEvent.keyboard('{Escape}')
      await expect
        .poll(() => view.component.getCanvasDebugState().selectionBounds)
        .toBeNull()

      const eastAnchor = clientFor({ x: 80 + 240, y: 80 + 80 })
      const targetWest = clientFor({ x: 460, y: 120 + 40 })
      await hoverAt(eastAnchor)
      await expect
        .poll(() => surface.style.cursor)
        .toBe('crosshair')
      await mouse('mousePressed', eastAnchor)
      await mouse('mouseMoved', targetWest)
      await mouse('mouseReleased', targetWest)
      await expect.poll(() => oncreate.mock.calls.length).toBe(1)
      expect(oncreate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          shape: 'arrow',
          start: imgId,
          start_anchor: 'e',
          end: targetId,
          end_anchor: 'w',
        }),
      )

      const callsBeforeMenu = onchange.mock.calls.length
      expect(objEl.querySelector('.image-block-download')).toBeNull()
      expect(objEl.querySelector('.canvas-image-actions')).toBeNull()
      imgEl.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: center.x,
          clientY: center.y,
        }),
      )
      const downloadItem = await expect
        .poll(() =>
          [
            ...view.container.querySelectorAll<HTMLAnchorElement>(
              '[role="menuitem"]',
            ),
          ].find((item) => item.textContent?.trim() === 'Download'),
        )
        .not.toBeUndefined()
        .then(() =>
          [
            ...view.container.querySelectorAll<HTMLAnchorElement>(
              '[role="menuitem"]',
            ),
          ].find((item) => item.textContent?.trim() === 'Download'),
        )
      expect(downloadItem?.getAttribute('href')).toMatch(/^blob:/)
      expect(downloadItem?.getAttribute('download')).toBe('Diagram.png')
      const fillItem = [
        ...view.container.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]',
        ),
      ].find((item) => item.textContent?.trim() === 'Fill with image')
      if (!fillItem) throw new Error('Fill with image menuitem missing')
      await userEvent.click(fillItem)
      expect(onimagefit).toHaveBeenCalledExactlyOnceWith(imgId, 'fill')
      expect(onchange.mock.calls.length).toBe(callsBeforeMenu)

      await mouse('mousePressed', center)
      await mouse('mouseReleased', center)
      expect(document.activeElement).toBe(surface)
      await userEvent.keyboard('{Delete}')
      expect(onremove).toHaveBeenCalledWith([imgId])
    } finally {
      view.unmount()
      fetchSpy.mockRestore()
    }
  })

  it('matches selection bounds to rendered image dimensions without floating buttons on legacy, unmeasured, and short images in Chromium', async () => {
    const legacyId = canvasObjectId('0190a000-0000-7000-8000-00000000e961')
    const unmeasuredId = canvasObjectId('0190a000-0000-7000-8000-00000000e962')
    const bannerId = canvasObjectId('0190a000-0000-7000-8000-00000000e963')
    const blobId = documentId('0190a000-0000-7000-8000-00000000c961')
    const pngBytes = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      ),
      (char) => char.charCodeAt(0),
    )
    const originalFetch = window.fetch.bind(window)
    const fetchSpy = vi
      .spyOn(window, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url === `/api/blobs/${blobId}`) {
          return new Response(pngBytes, {
            status: 200,
            headers: {
              'Content-Type': 'image/png',
              'Content-Length': String(pngBytes.byteLength),
            },
          })
        }
        return originalFetch(input, init)
      })
    const imageEmbedSnippet = createRawSnippet<[CanvasEmbedContext]>(
      (context) => ({
        render: () => `<div data-test-img-bounds style="height:100%"></div>`,
        setup(target) {
          const instance = mount(CanvasImageEmbed, {
            target,
            props: {
              get ctx() {
                return context()
              },
            },
          })
          return () => {
            void unmount(instance)
          }
        },
      }),
    )
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    const hoverAt = async (at: Point) => {
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        ...framePoint(at.x, at.y),
        button: 'none',
        buttons: 0,
      })
    }
    const onchange = vi.fn()
    block += 1
    const view = render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-image-bounds-${block}`,
        fitOnMount: false,
        objects: [
          shape(legacyId, {
            shape: 'block',
            x: 40,
            y: 40,
            width: 240,
            height: 268,
            block: {
              type: 'image',
              image: { blob: blobId, width: 500, height: 500, alt: 'Legacy square' },
            },
          }),
          shape(unmeasuredId, {
            shape: 'block',
            x: 320,
            y: 40,
            width: 200,
            height: 228,
            block: {
              type: 'image',
              image: { blob: blobId, alt: 'Unmeasured square' },
            },
          }),
          shape(bannerId, {
            shape: 'block',
            x: 40,
            y: 340,
            width: 360,
            height: 40,
            block: {
              type: 'image',
              image: { blob: blobId, width: 360, height: 40, alt: 'Short banner' },
            },
          }),
        ],
        blockContent: imageEmbedSnippet,
        height: 460,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange,
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onimagefit: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })

    try {
      const legacyEl = await expect
        .poll(() =>
          view.container.querySelector<HTMLElement>(
            `[data-canvas-object="${legacyId}"]`,
          ),
        )
        .not.toBeNull()
        .then(() =>
          view.container.querySelector<HTMLElement>(
            `[data-canvas-object="${legacyId}"]`,
          )!,
        )
      const unmeasuredEl = view.container.querySelector<HTMLElement>(
        `[data-canvas-object="${unmeasuredId}"]`,
      )!
      const bannerEl = view.container.querySelector<HTMLElement>(
        `[data-canvas-object="${bannerId}"]`,
      )!

      const legacyImg = await expect
        .poll(() => legacyEl.querySelector<HTMLImageElement>('img'))
        .not.toBeNull()
        .then(() => legacyEl.querySelector<HTMLImageElement>('img')!)
      const unmeasuredImg = await expect
        .poll(() => unmeasuredEl.querySelector<HTMLImageElement>('img'))
        .not.toBeNull()
        .then(() => unmeasuredEl.querySelector<HTMLImageElement>('img')!)
      const bannerImg = await expect
        .poll(() => bannerEl.querySelector<HTMLImageElement>('img'))
        .not.toBeNull()
        .then(() => bannerEl.querySelector<HTMLImageElement>('img')!)

      await expect
        .poll(() => Math.round(unmeasuredEl.getBoundingClientRect().height))
        .toBe(200)

      for (const [, el, img, expectedW, expectedH] of [
        [legacyId, legacyEl, legacyImg, 240, 240],
        [unmeasuredId, unmeasuredEl, unmeasuredImg, 200, 200],
      ] as const) {
        const objRect = el.getBoundingClientRect()
        const imgRect = img.getBoundingClientRect()
        expect(Math.abs(objRect.width - expectedW)).toBeLessThanOrEqual(1.5)
        expect(Math.abs(objRect.height - expectedH)).toBeLessThanOrEqual(1.5)
        expect(Math.abs(imgRect.width - objRect.width)).toBeLessThanOrEqual(1.5)
        expect(Math.abs(imgRect.height - objRect.height)).toBeLessThanOrEqual(1.5)

        const center = {
          x: imgRect.left + imgRect.width / 2,
          y: imgRect.top + imgRect.height / 2,
        }
        await hoverAt(center)
        expect(el.querySelector('.image-block-download')).toBeNull()
        expect(el.querySelector('.canvas-image-actions')).toBeNull()

        await mouse('mousePressed', center)
        await mouse('mouseReleased', center)
        const sel = view.component.getCanvasDebugState().selectionBounds
        expect(sel).not.toBeNull()
        expect(Math.abs((sel?.width ?? 0) - expectedW)).toBeLessThanOrEqual(1)
        expect(Math.abs((sel?.height ?? 0) - expectedH)).toBeLessThanOrEqual(1)
      }

      const legacyRect = legacyImg.getBoundingClientRect()
      const dragStart = {
        x: legacyRect.left + legacyRect.width / 2,
        y: legacyRect.top + legacyRect.height / 2,
      }
      await mouse('mousePressed', dragStart)
      await mouse('mouseMoved', { x: dragStart.x + 30, y: dragStart.y + 20 })
      await mouse('mouseReleased', { x: dragStart.x + 30, y: dragStart.y + 20 })
      await expect.poll(() => onchange.mock.calls.length).toBeGreaterThanOrEqual(1)
      expect(onchange).toHaveBeenLastCalledWith([
        { id: legacyId, values: { x: 70, y: 60 } },
      ])

      const bannerRect = bannerImg.getBoundingClientRect()
      const bannerCenter = {
        x: bannerRect.left + bannerRect.width / 2,
        y: bannerRect.top + bannerRect.height / 2,
      }
      await hoverAt(bannerCenter)
      expect(bannerEl.querySelector('.image-block-download')).toBeNull()
      expect(bannerEl.querySelector('.canvas-image-actions')).toBeNull()
      bannerImg.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: bannerCenter.x,
          clientY: bannerCenter.y,
        }),
      )
      await expect
        .poll(() =>
          [
            ...view.container.querySelectorAll<HTMLElement>('[role="menuitem"]'),
          ].map((item) => item.textContent?.trim()),
        )
        .toEqual(expect.arrayContaining(['Fill with image', 'Download']))
    } finally {
      view.unmount()
      fetchSpy.mockRestore()
    }
  })

  it('restores last chosen Hand vs Selection on outside click, Escape, and remount in Chromium', async () => {
    localStorage.clear()
    const outside = document.createElement('p')
    outside.textContent = 'Outside canvas block'
    outside.style.margin = '16px'
    document.body.prepend(outside)
    const oncreate = vi.fn(async () => null)
    block += 1
    const view = render(CanvasBlock, {
      props: {
        sectionId: `canvas-pointer-pref-${block}`,
        objects: [shape(first, { x: 80, y: 120, width: 100, height: 60 })],
        height: 360,
        canWrite: true,
        oncreate,
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
        oninsert: vi.fn(),
      },
    })

    try {
      const rootEl = view.container.querySelector<HTMLElement>('.canvas-root')!
      const surface =
        view.container.querySelector<HTMLElement>('.canvas-surface')!
      const handBtn = screen.getByRole('button', {
        name: 'Hand (panning tool)',
      })
      const selectBtn = screen.getByRole('button', { name: 'Selection' })
      const rectBtn = screen.getByRole('button', { name: 'Rectangle' })

      surface.focus()
      await userEvent.click(handBtn)
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')

      await userEvent.click(rectBtn)
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      await userEvent.click(outside)
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rectBtn.getAttribute('aria-pressed')).toBe('false')
      expect(rootEl.hasAttribute('data-canvas-entered')).toBe(false)

      const beforeVp = view.component.getViewport()
      const box = surface.getBoundingClientRect()
      await mouse('mousePressed', { x: box.left + 260, y: box.top + 180 })
      await mouse('mouseMoved', { x: box.left + 310, y: box.top + 210 })
      await mouse('mouseReleased', { x: box.left + 310, y: box.top + 210 })
      expect(oncreate).not.toHaveBeenCalled()
      const afterVp = view.component.getViewport()
      expect(afterVp.x - beforeVp.x).toBeCloseTo(50, 0)
      expect(afterVp.y - beforeVp.y).toBeCloseTo(30, 0)

      surface.focus()
      await userEvent.keyboard('r')
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      await userEvent.keyboard('{Escape}')
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rootEl.hasAttribute('data-canvas-entered')).toBe(true)
      await userEvent.keyboard('{Escape}')
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rootEl.hasAttribute('data-canvas-entered')).toBe(false)

      view.unmount()
      block += 1
      const remounted = render(CanvasBlock, {
        props: {
          sectionId: `canvas-pointer-pref-${block}`,
          objects: [shape(first, { x: 80, y: 120, width: 100, height: 60 })],
          height: 360,
          canWrite: true,
          oncreate,
          onchange: vi.fn(),
          onremove: vi.fn(),
          onduplicate: vi.fn(async () => []),
          onlayer: vi.fn(),
          onheight: vi.fn(),
          onlink: vi.fn(),
          onunlink: vi.fn(),
          onpointer: vi.fn(),
          onselection: vi.fn(),
          onview: vi.fn(),
          onexit: vi.fn(),
          onvalue: vi.fn(),
          oninsert: vi.fn(),
        },
      })
      try {
        const remountedHand = remounted.container.querySelector<HTMLButtonElement>(
          '[data-canvas-tool="hand"]',
        )!
        const remountedSelect =
          remounted.container.querySelector<HTMLButtonElement>(
            '[data-canvas-tool="select"]',
          )!
        expect(remountedHand.getAttribute('aria-pressed')).toBe('true')
        expect(remountedSelect.getAttribute('aria-pressed')).toBe('false')
        remounted.container.querySelector<HTMLElement>('.canvas-surface')?.focus()
        await userEvent.click(remountedSelect)
        expect(remountedSelect.getAttribute('aria-pressed')).toBe('true')
        expect(selectBtn).toBeTruthy()
      } finally {
        remounted.unmount()
      }
    } finally {
      outside.remove()
      localStorage.clear()
    }
  })

  it('pastes clipboard images into an empty canvas inside an outer contenteditable page flow and via right-click Paste', async () => {
    await page.viewport(900, 640)
    const flowRoot = document.createElement('div')
    flowRoot.contentEditable = 'true'
    const outside = document.createElement('p')
    outside.textContent = 'Outside text'
    const frame = document.createElement('div')
    frame.setAttribute('data-section-widget-frame', 'canvas-img-frame')
    frame.contentEditable = 'false'
    const canvasHost = document.createElement('div')
    frame.append(canvasHost)
    flowRoot.append(outside, frame)
    document.body.prepend(flowRoot)

    const onpastefiles = vi.fn()
    const view = render(CanvasBlock, {
      target: canvasHost,
      props: {
        sectionId: `canvas-browser-img-paste-${++block}`,
        objects: [],
        height: 360,
        canWrite: true,
        oncreate: vi.fn(async () => null),
        onchange: vi.fn(),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
        oninsert: vi.fn(),
        onpastefiles,
      },
    })
    try {
      await userEvent.click(outside)
      const surface =
        view.container.querySelector<HTMLElement>('.canvas-surface')!
      const box = surface.getBoundingClientRect()
      await mouse('mousePressed', { x: box.left + 120, y: box.top + 120 })
      await mouse('mouseReleased', { x: box.left + 120, y: box.top + 120 })
      expect(document.activeElement).toBe(surface)

      const dt = new DataTransfer()
      dt.items.add(new File([new Uint8Array([1, 2, 3])], 'board.png', { type: 'image/png' }))
      dt.setData('text/plain', '/tmp/board.png')
      const pasted = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
      })
      Object.defineProperty(pasted, 'clipboardData', { value: dt })
      surface.dispatchEvent(pasted)
      expect(pasted.defaultPrevented).toBe(true)
      expect(onpastefiles).toHaveBeenCalledTimes(1)
      expect(
        (onpastefiles.mock.calls[0]?.[0] as File[] | undefined)?.[0]?.name,
      ).toBe('board.png')

      const clipBlob = new Blob([new Uint8Array([4, 5, 6])], {
        type: 'image/png',
      })
      const readSpy = vi
        .spyOn(navigator.clipboard, 'read')
        .mockResolvedValue([
          {
            types: ['image/png'],
            getType: async () => clipBlob,
          } as unknown as ClipboardItem,
        ])
      try {
        surface.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: box.left + 180,
            clientY: box.top + 150,
          }),
        )
        const pasteBtn = await screen.findByRole('menuitem', { name: /Paste/ })
        await userEvent.click(pasteBtn)
        await expect.poll(() => onpastefiles.mock.calls.length).toBe(2)
      } finally {
        readSpy.mockRestore()
      }
    } finally {
      view.unmount()
      flowRoot.remove()
    }
  })

  it('renders a dashed drop preview slot on file dragover in Chromium, shifts around obstacles, and clears on drop', async () => {
    const ondropfiles = vi.fn()
    const obstacle = shape(
      canvasObjectId('0190a000-0000-7000-8000-00000000f101'),
      {
        x: 160,
        y: 80,
        width: 180,
        height: 140,
        text: 'Existing',
      },
    )
    const view = render(CanvasBlock, {
      sectionId: `canvas-browser-drop-slot-${++block}`,
      objects: [obstacle],
      height: 420,
      canWrite: true,
      fitOnMount: false,
      oncreate: vi.fn(async () => null),
      onchange: vi.fn(),
      onremove: vi.fn(),
      onduplicate: vi.fn(async () => []),
      onlayer: vi.fn(),
      onheight: vi.fn(),
      onlink: vi.fn(),
      onunlink: vi.fn(),
      onpointer: vi.fn(),
      onselection: vi.fn(),
      onview: vi.fn(),
      onexit: vi.fn(),
      onvalue: vi.fn(),
      oninsert: vi.fn(),
      ondropfiles,
    })
    try {
      const surface =
        view.container.querySelector<HTMLElement>('.canvas-surface')!
      const box = surface.getBoundingClientRect()
      const dt = new DataTransfer()
      dt.items.add(
        new File([new Uint8Array([1, 2, 3])], 'diagram.png', {
          type: 'image/png',
        }),
      )
      const over = new DragEvent('dragover', {
        bubbles: true,
        cancelable: true,
        clientX: box.left + 250,
        clientY: box.top + 150,
        dataTransfer: dt,
      })
      surface.dispatchEvent(over)
      expect(over.defaultPrevented).toBe(true)

      await expect
        .poll(() =>
          view.container.querySelector<HTMLElement>(
            '[data-canvas-drop-slot="image"]',
          ),
        )
        .not.toBeNull()
      const slot = view.container.querySelector<HTMLElement>(
        '[data-canvas-drop-slot="image"]',
      )!
      const slotRect = slot.getBoundingClientRect()
      expect(slotRect.width).toBeGreaterThan(200)
      expect(slotRect.height).toBeGreaterThan(150)
      expect(getComputedStyle(slot).borderTopStyle).toBe('dashed')
      expect(slot.textContent).toContain('Drop image')

      const obsLeft = box.left + obstacle.x
      const obsTop = box.top + obstacle.y
      const overlapsObstacle =
        slotRect.left < obsLeft + obstacle.width &&
        slotRect.right > obsLeft &&
        slotRect.top < obsTop + obstacle.height &&
        slotRect.bottom > obsTop
      expect(overlapsObstacle).toBe(false)

      const drop = new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        clientX: box.left + 250,
        clientY: box.top + 150,
        dataTransfer: dt,
      })
      surface.dispatchEvent(drop)
      expect(drop.defaultPrevented).toBe(true)
      await expect
        .poll(() => view.container.querySelector('[data-canvas-drop-preview]'))
        .toBeNull()
      expect(ondropfiles).toHaveBeenCalledTimes(1)
      expect(
        (ondropfiles.mock.calls[0]?.[0] as File[] | undefined)?.[0]?.name,
      ).toBe('diagram.png')
    } finally {
      view.unmount()
    }
  })

  it('renders border color, dash, width, and rounded corners on frameless image blocks in Chromium', async () => {
    await page.viewport(960, 640)
    const imgId = canvasObjectId('0190a000-0000-7000-8000-00000000e971')
    const blobId = documentId('0190a000-0000-7000-8000-00000000c971')
    const pngBytes = Uint8Array.from(
      atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      ),
      (char) => char.charCodeAt(0),
    )
    const originalFetch = window.fetch.bind(window)
    const fetchSpy = vi
      .spyOn(window, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url === `/api/blobs/${blobId}`) {
          return new Response(pngBytes, {
            status: 200,
            headers: {
              'Content-Type': 'image/png',
              'Content-Length': String(pngBytes.byteLength),
            },
          })
        }
        return originalFetch(input, init)
      })
    const imageEmbedSnippet = createRawSnippet<[CanvasEmbedContext]>(
      (context) => ({
        render: () => `<div data-test-img-host style="height:100%"></div>`,
        setup(target) {
          const instance = mount(CanvasImageEmbed, {
            target,
            props: {
              get ctx() {
                return context()
              },
            },
          })
          return () => {
            void unmount(instance)
          }
        },
      }),
    )
    const onchange = vi.fn()
    const baseImage = shape(imgId, {
      shape: 'block',
      x: 80,
      y: 80,
      width: 240,
      height: 160,
      stroke: 'ink',
      stroke_width: 2,
      stroke_style: 'none',
      corner: 'sharp',
      block: {
        type: 'image',
        image: { blob: blobId, width: 240, height: 160, alt: 'Framed diagram' },
      },
    })

    block += 1
    const view = render(CanvasBlock, {
      props: {
        sectionId: `canvas-image-border-round-${block}`,
        fitOnMount: false,
        objects: [baseImage],
        blockContent: imageEmbedSnippet,
        height: 460,
        canWrite: true,
        oncreate: vi.fn(async () =>
          canvasObjectId('0190a000-0000-7000-8000-00000000e962'),
        ),
        onchange,
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
        onimagefit: vi.fn(),
        onpointer: vi.fn(),
        onselection: vi.fn(),
        onview: vi.fn(),
        onexit: vi.fn(),
        onvalue: vi.fn(),
      },
    })

    try {
      const objEl = await expect
        .poll(() =>
          view.container.querySelector<HTMLElement>(
            `[data-canvas-object="${imgId}"]`,
          ),
        )
        .not.toBeNull()
        .then(() =>
          view.container.querySelector<HTMLElement>(
            `[data-canvas-object="${imgId}"]`,
          ),
        )
      if (!objEl) throw new Error('image object missing')
      const imgEl = await expect
        .poll(() => objEl.querySelector<HTMLImageElement>('img'))
        .not.toBeNull()
        .then(() => objEl.querySelector<HTMLImageElement>('img'))
      if (!imgEl) throw new Error('rendered img missing')
      const frameEl = objEl.querySelector<HTMLElement>('.canvas-block-frame')!

      expect(getComputedStyle(objEl).borderTopLeftRadius).toBe('0px')
      expect(getComputedStyle(frameEl).borderTopWidth).toBe('0px')
      expect(getComputedStyle(frameEl, '::after').content).toBe('none')

      await view.rerender({
        objects: [
          {
            ...baseImage,
            stroke: 'blue',
            stroke_width: 4,
            stroke_style: 'dashed',
            corner: 'round',
          },
        ],
      })

      await expect
        .poll(() => getComputedStyle(objEl).borderTopLeftRadius)
        .toBe('8px')
      expect(getComputedStyle(frameEl).borderTopLeftRadius).toBe('8px')
      expect(getComputedStyle(frameEl).borderTopWidth).toBe('0px')

      const afterStyle = getComputedStyle(frameEl, '::after')
      expect(afterStyle.borderTopWidth).toBe('4px')
      expect(afterStyle.borderTopStyle).toBe('dashed')
      expect(afterStyle.borderTopLeftRadius).toBe('8px')
      expect(afterStyle.pointerEvents).toBe('none')
      expect(afterStyle.borderTopColor).not.toBe('rgba(0, 0, 0, 0)')

      const frameRect = frameEl.getBoundingClientRect()
      const imgRect = imgEl.getBoundingClientRect()
      expect(Math.abs(imgRect.width - frameRect.width)).toBeLessThan(1)
      expect(Math.abs(imgRect.height - frameRect.height)).toBeLessThan(1)

      const center = {
        x: imgRect.left + imgRect.width / 2,
        y: imgRect.top + imgRect.height / 2,
      }
      imgEl.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: center.x,
          clientY: center.y,
        }),
      )
      const propsItem = await expect
        .poll(() =>
          view.container.querySelector<HTMLButtonElement>(
            '[role="menuitem"]:has(> span)',
          ),
        )
        .not.toBeNull()
        .then(() =>
          [...view.container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
            (btn) => btn.textContent?.includes('Properties'),
          ),
        )
      if (!propsItem) throw new Error('Properties menuitem missing')
      await userEvent.click(propsItem)

      const straightBtn = await expect
        .poll(() =>
          view.container.querySelector<HTMLButtonElement>(
            'button[aria-label="Straight corners"]',
          ),
        )
        .not.toBeNull()
        .then(() =>
          view.container.querySelector<HTMLButtonElement>(
            'button[aria-label="Straight corners"]',
          ),
        )
      const dottedBtn = view.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dotted border"]',
      )
      const redBtn = view.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Stroke red"]',
      )
      if (!straightBtn || !dottedBtn || !redBtn) {
        throw new Error('image border/corner controls missing')
      }
      await userEvent.click(redBtn)
      expect(onchange).toHaveBeenLastCalledWith([
        { id: imgId, values: { stroke: 'red' } },
      ])
      await userEvent.click(dottedBtn)
      expect(onchange).toHaveBeenLastCalledWith([
        { id: imgId, values: { stroke_style: 'dotted' } },
      ])
      await userEvent.click(straightBtn)
      expect(onchange).toHaveBeenLastCalledWith([
        { id: imgId, values: { corner: 'sharp' } },
      ])
    } finally {
      view.unmount()
      fetchSpy.mockRestore()
    }
  })

  it('clearly distinguishes active choice and link buttons in the properties popover across default and themed accents', async () => {
    await page.viewport(960, 640)
    const imgId = canvasObjectId('0190a000-0000-7000-8000-00000000e961')
    const blobId = documentId('0190a000-0000-7000-8000-00000000c960')
    const linkedDocId = documentId('0190a000-0000-7000-8000-00000000c961')
    block += 1
    const view = render(CanvasBlock, {
      props: {
        sectionId: `canvas-active-choice-${block}`,
        fitOnMount: false,
        objects: [
          shape(imgId, {
            shape: 'block',
            x: 80,
            y: 80,
            width: 180,
            height: 140,
            stroke: 'lime',
            stroke_width: 2,
            stroke_style: 'solid',
            corner: 'round',
            block: {
              type: 'image',
              image: {
                blob: blobId,
                width: 180,
                height: 140,
                alt: 'Cover',
              },
            },
            links: {
              stroke: { $ref: linkedDocId, property: 'status' },
            },
          }),
        ],
        canWrite: true,
        height: 460,
        onchange: vi.fn(),
        onimagefit: vi.fn(),
        oncreate: vi.fn(async () =>
          canvasObjectId('0190a000-0000-7000-8000-00000000e962'),
        ),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
      },
    })

    try {
      setThemePreference('dark')
      setThemePreview(defaultThemeManifest(), { accent: 'violet' })

      const objEl = await expect
        .poll(() =>
          view.container.querySelector<HTMLElement>(
            `[data-canvas-object="${imgId}"]`,
          ),
        )
        .not.toBeNull()
        .then(() =>
          view.container.querySelector<HTMLElement>(
            `[data-canvas-object="${imgId}"]`,
          ),
        )
      if (!objEl) throw new Error('image object missing')
      const objRect = objEl.getBoundingClientRect()
      objEl.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: objRect.left + objRect.width / 2,
          clientY: objRect.top + objRect.height / 2,
        }),
      )
      const propsItem = await expect
        .poll(() =>
          [
            ...view.container.querySelectorAll<HTMLButtonElement>(
              '[role="menuitem"]',
            ),
          ].find((btn) => btn.textContent?.includes('Properties')),
        )
        .not.toBeUndefined()
        .then(() =>
          [
            ...view.container.querySelectorAll<HTMLButtonElement>(
              '[role="menuitem"]',
            ),
          ].find((btn) => btn.textContent?.includes('Properties')),
        )
      if (!propsItem) throw new Error('Properties menuitem missing')
      await userEvent.click(propsItem)

      const panel = await expect
        .poll(() => {
          const el = view.container.querySelector<HTMLElement>(
            '.canvas-panel.floating',
          )
          return el && getComputedStyle(el).visibility === 'visible' ? el : null
        })
        .not.toBeNull()
        .then(() =>
          view.container.querySelector<HTMLElement>('.canvas-panel.floating'),
        )
      if (!panel) throw new Error('floating properties panel missing')

      const activeFit = panel.querySelector<HTMLButtonElement>(
        'button[aria-label="Fit image"]',
      )
      const inactiveFit = panel.querySelector<HTMLButtonElement>(
        'button[aria-label="Fill with image"]',
      )
      const activeWidth = panel.querySelector<HTMLButtonElement>(
        'button[aria-label="Stroke width 2"]',
      )
      const inactiveWidth = panel.querySelector<HTMLButtonElement>(
        'button[aria-label="Stroke width 1"]',
      )
      const activeBorder = panel.querySelector<HTMLButtonElement>(
        'button[aria-label="Solid border"]',
      )
      const inactiveBorder = panel.querySelector<HTMLButtonElement>(
        'button[aria-label="No border"]',
      )
      const activeCorner = panel.querySelector<HTMLButtonElement>(
        'button[aria-label="Rounded corners"]',
      )
      const inactiveCorner = panel.querySelector<HTMLButtonElement>(
        'button[aria-label="Straight corners"]',
      )
      const activeLink = panel.querySelector<HTMLButtonElement>(
        'button.canvas-data-link[data-canvas-link="stroke"]',
      )
      if (
        !activeFit ||
        !inactiveFit ||
        !activeWidth ||
        !inactiveWidth ||
        !activeBorder ||
        !inactiveBorder ||
        !activeCorner ||
        !inactiveCorner ||
        !activeLink
      ) {
        throw new Error('property controls missing')
      }

      const pairs = [
        [activeFit, inactiveFit],
        [activeWidth, inactiveWidth],
        [activeBorder, inactiveBorder],
        [activeCorner, inactiveCorner],
      ] as const

      for (const [activeBtn, inactiveBtn] of pairs) {
        const activeStyle = getComputedStyle(activeBtn)
        const inactiveStyle = getComputedStyle(inactiveBtn)
        expect(activeStyle.borderTopWidth).toBe('1px')
        expect(activeStyle.borderTopColor).toBe('rgb(167, 139, 250)')
        expect(inactiveStyle.borderTopColor).toBe('rgba(0, 0, 0, 0)')
        expect(activeStyle.backgroundColor).not.toBe(
          inactiveStyle.backgroundColor,
        )
        expect(activeStyle.color).toBe('rgb(167, 139, 250)')
        expect(activeStyle.color).not.toBe(inactiveStyle.color)
      }

      const activeLinkStyle = getComputedStyle(activeLink)
      expect(activeLinkStyle.color).toBe('rgb(167, 139, 250)')
      expect(activeLinkStyle.backgroundColor).not.toBe('rgba(0, 0, 0, 0)')

      const canvasRoot = view.container.querySelector<HTMLElement>('.canvas-root')
      if (!canvasRoot) throw new Error('canvas root missing')
      canvasRoot.style.setProperty('--canvas-chip', 'var(--accent-soft)')
      for (const [activeBtn, inactiveBtn] of pairs) {
        const activeStyle = getComputedStyle(activeBtn)
        const inactiveStyle = getComputedStyle(inactiveBtn)
        expect(activeStyle.borderTopColor).toBe('rgb(167, 139, 250)')
        expect(inactiveStyle.borderTopColor).toBe('rgba(0, 0, 0, 0)')
        expect(activeStyle.color).toBe('rgb(167, 139, 250)')
        expect(activeStyle.color).not.toBe(inactiveStyle.color)
      }
      canvasRoot.style.removeProperty('--canvas-chip')

      clearThemePreview()
      await expect
        .poll(() => getComputedStyle(activeWidth).borderTopColor)
        .toBe('rgb(110, 168, 255)')

      setThemePreference('light')
      await expect
        .poll(() => getComputedStyle(activeWidth).borderTopColor)
        .toBe('rgb(26, 111, 199)')
      for (const [activeBtn, inactiveBtn] of pairs) {
        const activeStyle = getComputedStyle(activeBtn)
        const inactiveStyle = getComputedStyle(inactiveBtn)
        expect(activeStyle.borderTopColor).toBe('rgb(26, 111, 199)')
        expect(inactiveStyle.borderTopColor).toBe('rgba(0, 0, 0, 0)')
        expect(activeStyle.backgroundColor).not.toBe(
          inactiveStyle.backgroundColor,
        )
        expect(activeStyle.color).not.toBe(inactiveStyle.color)
      }
    } finally {
      clearThemePreview()
      setThemePreference('system')
      view.unmount()
    }
  })
})
