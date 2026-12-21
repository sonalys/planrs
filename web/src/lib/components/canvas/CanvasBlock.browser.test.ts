import { render, screen } from '@testing-library/svelte'
import { createRawSnippet, mount, unmount } from 'svelte'
import { cdp, page, userEvent } from 'vitest/browser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
import type { AwarenessCanvasDrag } from '@/lib/collab/awareness'
import type { CanvasObject } from '@/lib/models/canvas/canvas'
import type { CanvasEmbedContext } from '@/lib/models/canvas/canvasBlock'
import {
  canvasObjectId,
  documentId,
  type CanvasObjectId,
  userId,
} from '@/lib/models/ids'
import { serializeCanvasObjectsClipboard } from '@/lib/editor/pageClipboard'
import CanvasBlock from './CanvasBlock.svelte'
import CanvasLinkPanel from './CanvasLinkPanel.svelte'
import CanvasImageEmbed from '@/lib/components/app/canvas/CanvasImageEmbed.svelte'
import CanvasLinkEmbed from '@/lib/components/app/canvas/CanvasLinkEmbed.svelte'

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
  const line = view.container.querySelector<SVGPathElement>(
    `[data-canvas-object="${arrow}"] .canvas-arrow-shaft`,
  )
  const surface = view.container.querySelector<HTMLElement>('.canvas-surface')
  if (!line || !surface) throw new Error('the arrow is not drawn')
  const along = line.getBoundingClientRect()
  const box = surface.getBoundingClientRect()
  await userEvent.click(surface, {
    position: {
      x: along.left + along.width / 2 - box.left,
      y: along.top + 1 - box.top,
    },
  })
  await expect
    .poll(() => view.container.querySelector('[data-canvas-point="0"]'))
    .not.toBeNull()
  const dot = (index: number) => {
    const element = view.container.querySelector<HTMLElement>(
      `[data-canvas-point="${index}"]`,
    )
    if (!element) throw new Error(`no dot ${index}`)
    return element
  }
  return { ...view, onchange, dot }
}

describe('CanvasBlock dots with real input', () => {
  it('removes a dot that is double-clicked, and nothing else', async () => {
    const { dot, onchange } = await bentArrow()
    await userEvent.dblClick(dot(0))
    await expect.poll(() => onchange.mock.calls.length).toBe(1)
    expect(onchange).toHaveBeenCalledWith([
      { id: arrow, values: { points: [{ x: 220, y: 200 }] } },
    ])
  })
  it('removes a dot double-clicked at the corner of where it can be hit', async () => {
    const { dot, onchange, container } = await bentArrow()
    const box = dot(0).getBoundingClientRect()
    const reach = box.width / 2 + 5
    await userEvent.dblClick(dot(0), {
      position: {
        x: box.width / 2 + reach * 0.9,
        y: box.height / 2 - reach * 0.9,
      },
    })
    await expect.poll(() => onchange.mock.calls.length).toBe(1)
    expect(onchange).toHaveBeenCalledWith([
      { id: arrow, values: { points: [{ x: 220, y: 200 }] } },
    ])
    expect(container.querySelector('.canvas-text-editor')).toBeNull()
  })
  it('offers Remove dot first when a dot is right-clicked', async () => {
    const { dot, onchange } = await bentArrow()
    await userEvent.click(dot(1), { button: 'right' })
    const items = screen.getAllByRole('menuitem')
    expect(items[0]).toHaveAccessibleName('Remove dot')
    await userEvent.click(screen.getByRole('menuitem', { name: 'Remove dot' }))
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: arrow, values: { points: [{ x: 180, y: 200 }] } },
    ])
    expect(screen.queryByRole('menu')).toBeNull()
  })
  it('draws dots that stand out from the sheet and grow under the pointer', async () => {
    const { container, dot } = await bentArrow()
    const sheet = getComputedStyle(
      container.querySelector('.canvas-root') as HTMLElement,
    ).backgroundColor
    const faint = container.querySelector<HTMLElement>('[data-canvas-midpoint]')
    if (!faint) throw new Error('no faint dot')
    for (const element of [dot(0), faint]) {
      const style = getComputedStyle(element)
      expect(style.opacity).toBe('1')
      expect(
        contrast(style.borderTopColor, sheet),
        element.className,
      ).toBeGreaterThanOrEqual(3)
    }
    await userEvent.hover(dot(0))
    expect(dot(0).matches(':hover')).toBe(true)
    expect(getComputedStyle(dot(0)).scale).toBe('none')
    const hoverRule = [...document.styleSheets]
      .flatMap((sheet) => [...sheet.cssRules])
      .filter(
        (rule): rule is CSSMediaRule =>
          rule instanceof CSSMediaRule &&
          rule.conditionText === '(hover: hover)',
      )
      .flatMap((rule) => [...rule.cssRules])
      .find(
        (rule): rule is CSSStyleRule =>
          rule instanceof CSSStyleRule &&
          rule.selectorText === '.canvas-dot:hover',
      )
    expect(hoverRule?.style.scale).toBe('1.35')
    expect(hoverRule?.style.background).toBe('var(--canvas-accent)')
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

  function view(container: HTMLElement) {
    const world = container.querySelector<HTMLElement>('.canvas-world')
    const [x, y, zoom] = (world?.style.transform.match(/-?[\d.]+/g) ?? []).map(
      Number,
    )
    return { x: x ?? 0, y: y ?? 0, zoom: zoom ?? 1 }
  }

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
    const { container, onchange } = await bentArrow()
    const surface = container.querySelector<HTMLElement>('.canvas-surface')
    if (!surface) throw new Error('no canvas surface')
    const box = surface.getBoundingClientRect()
    const at = (x: number, y: number) => ({ x: box.left + x, y: box.top + y })
    const before = view(container)
    const watch = watchMoves()
    let fingers = [at(100, 200), at(160, 200)]
    await touch('touchStart', [fingers[0] as { x: number; y: number }])
    await touch('touchStart', fingers)
    for (let step = 1; step <= 5; step += 1) {
      fingers = [at(100, 200 + step * 10), at(160, 200 + step * 10)]
      await touch('touchMove', fingers)
    }
    await new Promise((resolve) => requestAnimationFrame(resolve))
    const panned = view(container)
    expect(panned.zoom).toBeCloseTo(before.zoom)
    expect(panned.y - before.y).toBeCloseTo(50, 0)
    for (let step = 1; step <= 6; step += 1) {
      fingers = [at(100 - step * 5, 250), at(160 + step * 5, 250)]
      await touch('touchMove', fingers)
    }
    await touch('touchEnd', [])
    const zoomed = view(container)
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
    const { container, dot } = await bentArrow()
    const surface = container.querySelector<HTMLElement>('.canvas-surface')
    if (!surface) throw new Error('no canvas surface')
    surface.blur()
    const onDot = dot(0).getBoundingClientRect()
    const box = surface.getBoundingClientRect()
    const before = view(container)
    const watch = watchMoves()
    const a = {
      x: onDot.left + onDot.width / 2,
      y: onDot.top + onDot.height / 2,
    }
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
    expect(view(container).y - before.y).toBeCloseTo(40, 0)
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
    const { container } = render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-${block}`,
        objects: [shape(first, { x: 80, y: 120, width: 120, height: 60 })],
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
    const objEl = container.querySelector<HTMLElement>(
      `[data-canvas-object="${first}"]`,
    )
    if (!surface || !objEl) throw new Error('missing canvas surface or shape')
    const objRect = objEl.getBoundingClientRect()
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
    const { container } = render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-${block}`,
        objects: [shape(first, { x: 80, y: 120, width: 120, height: 60 })],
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
    const objEl = container.querySelector<HTMLElement>(
      `[data-canvas-object="${first}"]`,
    )
    if (!surface || !objEl) throw new Error('missing canvas surface or shape')
    const objRect = objEl.getBoundingClientRect()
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
      const { container, unmount: unmountCanvas } = render(CanvasBlock, {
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
      })
      await expect
        .poll(() => {
          const transform =
            container.querySelector<HTMLElement>('.canvas-world')?.style
              .transform ?? ''
          const [, , zoom] = (transform.match(/-?[\d.]+/g) ?? []).map(Number)
          return zoom ?? 1
        })
        .toBeLessThan(1)

      const surfaceEl = container.querySelector<HTMLElement>('.canvas-surface')
      surfaceEl?.focus()
      const toolbar = container.querySelector<HTMLElement>('.canvas-toolbar')
      const expand = container.querySelector<HTMLElement>('.canvas-expand')
      const tools = [...container.querySelectorAll<HTMLElement>('.canvas-tool')]
      expect(tools.length).toBeGreaterThanOrEqual(8)
      if (!toolbar || !expand) throw new Error('missing toolbar or expand')
      await expect
        .poll(() => getComputedStyle(toolbar).pointerEvents)
        .toBe('auto')
      const toolbarRect = toolbar.getBoundingClientRect()
      const expandRect = expand.getBoundingClientRect()
      expect(toolbarRect.right).toBeLessThanOrEqual(expandRect.left + 1)
      for (const tool of tools) {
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
      const rectBtn = screen.getByRole('button', { name: 'Rectangle' })
      await userEvent.click(rectBtn)
      await userEvent.click(rectBtn)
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
    const { container } = render(CanvasBlock, {
      props: {
        sectionId: `canvas-browser-${block}`,
        objects: [
          shape(first, { x: 60, y: 120, width: 100, height: 60 }),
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
    const firstEl = container.querySelector<HTMLElement>(
      `[data-canvas-object="${first}"]`,
    )
    if (!firstEl) throw new Error('missing first object')
    const firstRect = firstEl.getBoundingClientRect()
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
      const { container } = render(CanvasBlock, {
        props: {
          sectionId: `canvas-browser-${block}`,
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
      const firstEl = container.querySelector<HTMLElement>(
        `[data-canvas-object="${first}"]`,
      )
      if (!firstEl) throw new Error('missing first object')
      const firstRect = firstEl.getBoundingClientRect()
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
      const { container, rerender } = render(CanvasBlock, {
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
      const targetEl = container.querySelector<HTMLElement>(
        `[data-canvas-object="${first}"]`,
      )
      if (!targetEl) throw new Error('missing target object')
      const targetRect = targetEl.getBoundingClientRect()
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
        const wideObj = container
          .querySelector<HTMLElement>(`[data-canvas-object="${first}"]`)
          ?.getBoundingClientRect()
        const panelRect = propsPanel.getBoundingClientRect()
        if (!wideObj) throw new Error('missing wide object')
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
      await session.send('Emulation.setEmulatedMedia', { features: [] })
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
      const { container } = render(CanvasBlock, {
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
        container.querySelector(`[data-canvas-object="${farBoxId}"]`),
      ).toBeNull()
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
          container.querySelector(`[data-canvas-object="${farBoxId}"]`),
        ).not.toBeNull()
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
    const shapeEl = view.container.querySelector<HTMLElement>(
      `[data-canvas-object="${shapeId}"]`,
    )
    if (!surface || !blockEl || !shapeEl) throw new Error('missing elements')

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
      expect(shapeEl.getAttribute('data-canvas-dragging')).toBe('remote')
    })
    await vi.waitFor(() => {
      expect(Number.parseFloat(getComputedStyle(blockEl).opacity)).toBeCloseTo(
        0.72,
        1,
      )
      expect(Number.parseFloat(getComputedStyle(shapeEl).opacity)).toBeCloseTo(
        0.72,
        1,
      )
    })
    expect(getComputedStyle(blockEl).boxShadow).not.toBe(restBlockShadow)
    expect(getComputedStyle(shapeEl).filter).toContain('drop-shadow')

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
      expect(shapeEl.getAttribute('data-canvas-dragging')).toBeNull()
    })
    const shapeRect = shapeEl.getBoundingClientRect()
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
      expect(shapeEl.getAttribute('data-canvas-dragging')).toBe('self')
    })
    const selfShapeStyle = getComputedStyle(shapeEl)
    expect(selfShapeStyle.filter).toContain('drop-shadow')
    expect(selfShapeStyle.opacity).toBe('1')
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
      const { container, surface, unmount: unmountView } = renderCanvas([
        shape(first, entry.spec),
      ])
      const objEl = container.querySelector<HTMLElement>(
        `[data-canvas-object="${first}"]`,
      )
      const textEl = objEl?.querySelector<HTMLElement>('.canvas-object-text')
      if (!objEl || !textEl) throw new Error(`${entry.label}: text missing`)
      const displayRect = textEl.getBoundingClientRect()
      const objRect = objEl.getBoundingClientRect()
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
      const editorRect = editor.getBoundingClientRect()
      const editorStyle = getComputedStyle(editor)

      expect(editorStyle.textAlign, entry.label).toBe(
        entry.spec.text_align ?? 'center',
      )
      expect(
        Math.abs(editorRect.top - displayRect.top),
        `${entry.label} top: editor=${editorRect.top} display=${displayRect.top}`,
      ).toBeLessThanOrEqual(2)
      expect(
        Math.abs(editorRect.bottom - displayRect.bottom),
        `${entry.label} bottom: editor=${editorRect.bottom} display=${displayRect.bottom}`,
      ).toBeLessThanOrEqual(2)
      if (entry.spec.shape === 'text') {
        expect(
          Math.abs(editorRect.left - displayRect.left),
          `${entry.label} left: editor=${editorRect.left} display=${displayRect.left}`,
        ).toBeLessThanOrEqual(2)
        expect(
          Math.abs(editorRect.right - displayRect.right),
          `${entry.label} right: editor=${editorRect.right} display=${displayRect.right}`,
        ).toBeLessThanOrEqual(2)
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
      const { container, surface, unmount: unmountView } = renderCanvas([
        shape(first, {
          shape: 'rectangle',
          x: 40,
          y: 40,
          width: 200,
          height: 120,
          text: '',
          text_align: entry.align,
          text_valign: entry.valign,
        }),
      ])
      const objEl = container.querySelector<HTMLElement>(
        `[data-canvas-object="${first}"]`,
      )
      if (!objEl) throw new Error('empty rectangle missing')
      const objRect = objEl.getBoundingClientRect()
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
      const { container, surface, unmount: unmountView } = renderCanvas([
        shape(first, {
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
        }),
      ])
      const objEl = container.querySelector<HTMLElement>(
        `[data-canvas-object="${first}"]`,
      )
      const textEl = objEl?.querySelector<HTMLElement>('.canvas-object-text')
      if (!objEl || !textEl) throw new Error('text shape missing')
      const displayRect = textEl.getBoundingClientRect()
      const objRect = objEl.getBoundingClientRect()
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
        const view = render(CanvasBlock, {
          props: {
            sectionId: `canvas-swatch-scheme-${entry.scheme}-${block}`,
            objects: [
              shape(first, {
                shape: 'rectangle',
                x: 80,
                y: 80,
                width: 140,
                height: 90,
                fill: 'red',
                stroke: 'red',
              }),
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
          },
        })

        const rectEl = view.container.querySelector<HTMLElement>(
          `[data-canvas-object="${first}"] .canvas-shape`,
        )
        const surface =
          view.container.querySelector<HTMLElement>('.canvas-surface')
        if (!rectEl || !surface) throw new Error('canvas shape missing')

        const renderedFill = resolvedRgb(
          getComputedStyle(rectEl).backgroundColor,
        )
        expect(renderedFill, `${entry.scheme} shape fill`).toBe(entry.redFill)

        const rectBox = rectEl.getBoundingClientRect()
        const surfaceBox = surface.getBoundingClientRect()
        await userEvent.click(surface, {
          button: 'right',
          position: {
            x: rectBox.left + rectBox.width / 2 - surfaceBox.left,
            y: rectBox.top + rectBox.height / 2 - surfaceBox.top,
          },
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
    const world = view.container.querySelector<HTMLElement>('.canvas-world')
    const zoomMatch = world?.style.transform.match(/scale\(([\d.]+)\)/)
    const zoom = Number(zoomMatch?.[1] ?? '1')
    expect(zoom).toBeLessThan(0.35)

    for (const id of [straightArrow, elbowArrow, curvedArrow]) {
      const svg = view.container.querySelector<SVGSVGElement>(
        `[data-canvas-object="${id}"] .canvas-arrow-svg`,
      )
      const shaft = svg?.querySelector<SVGPathElement>('.canvas-arrow-shaft')
      if (!svg || !shaft) throw new Error(`missing arrow svg for ${id}`)
      const strokeWidth = Number(shaft.getAttribute('stroke-width') ?? '0')
      expect(strokeWidth * zoom, `${id} screen width`).toBeGreaterThanOrEqual(1)
      const img = await shown(svg)
      let inkedPixels = 0
      for (let y = 0; y < img.height; y += 1) {
        for (let x = 0; x < img.width; x += 1) {
          if (inked(img, x, y)) inkedPixels += 1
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
    const view = render(CanvasBlock, {
      props: {
        sectionId: `canvas-snap-browser-${block}`,
        objects: [
          shape(first, { x: 80, y: 80, width: 100, height: 60 }),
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
    const boxEl = view.container.querySelector<HTMLElement>(
      `[data-canvas-object="${first}"]`,
    )
    if (!surface || !boxEl) throw new Error('canvas elements missing')
    const rect = boxEl.getBoundingClientRect()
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
        view.container.querySelector<HTMLElement>('[data-canvas-guide="x"]'),
      )
      .not.toBeNull()
    const guide = view.container.querySelector<HTMLElement>(
      '[data-canvas-guide="x"]',
    )
    expect(guide?.getBoundingClientRect().height ?? 0).toBeGreaterThan(150)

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
      .poll(() => view.container.querySelector('[data-canvas-guide]'))
      .toBeNull()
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
    const view = render(CanvasBlock, {
      target: canvasHost,
      props: {
        sectionId,
        objects: [shape(first, { x: 80, y: 80, width: 120, height: 60 })],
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
      const boxEl = view.container.querySelector<HTMLElement>(
        `[data-canvas-object="${first}"]`,
      )
      if (!boxEl) throw new Error('canvas box missing')
      const rect = boxEl.getBoundingClientRect()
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
})
