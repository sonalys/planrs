import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { createRawSnippet, tick } from 'svelte'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type AwarenessCanvasDrag,
  CANVAS_DRAG_PING_MS,
  CANVAS_DRAG_TTL_MS,
} from '@/lib/collab/awareness'
import { packClipboardHtml } from '@/lib/editor/clipboardCommands'
import {
  CANVAS_CLIPBOARD_MIME,
  PAGE_CLIPBOARD_MIME,
  serializeCanvasObjectsClipboard,
  serializePageClipboard,
} from '@/lib/editor/pageClipboard'
import {
  anchorPoint,
  arrowRenderStrokeWidth,
  CANVAS_HANDLES,
  CANVAS_INKS,
  type CanvasObject,
  type CanvasStyle,
  type Point,
  resolveArrowDashHidden,
  resolveArrowHeadHidden,
  resolveShapeTextHidden,
} from '@/lib/models/canvas/canvas'
import type {
  CanvasBlockValue,
  CanvasEmbedContext,
} from '@/lib/models/canvas/canvasBlock'
import {
  canvasObjectId,
  type CanvasObjectId,
  documentId,
  userId,
} from '@/lib/models/ids'
import { jsonStorageKey } from '@/lib/storage/jsonCache'
import CanvasBlock from './CanvasBlock.svelte'

const first = canvasObjectId('0190a000-0000-7000-8000-00000000d001')
const second = canvasObjectId('0190a000-0000-7000-8000-00000000d002')
const made = canvasObjectId('0190a000-0000-7000-8000-00000000d003')
const page = documentId('0190a000-0000-7000-8000-00000000d004')

const roadmap = documentId('0190a000-0000-7000-8000-00000000d0f1')
const bea = userId('0190a000-0000-7000-8000-00000000d0f2')
const valueContext = {
  documents: [{ id: roadmap, title: 'Roadmap' }],
  users: [{ id: bea, username: 'bea' }],
}

const EVERY_TYPE: Array<{
  type: string
  value: unknown
  shows: string[]
  control: () => HTMLElement
}> = [
  {
    type: 'url',
    value: { type: 'url', value: { href: 'https://example.com/a' } },
    shows: ['https://example.com/a'],
    control: () => screen.getByRole('textbox', { name: 'Property value' }),
  },
  {
    type: 'reference',
    value: { type: 'reference', value: { $ref: roadmap } },
    shows: ['Roadmap'],
    control: () => screen.getByRole('button', { name: 'Reference target' }),
  },
  {
    type: 'user',
    value: { type: 'user', value: { $user: bea } },
    shows: ['@bea'],
    control: () => screen.getByRole('combobox'),
  },
  {
    type: 'integer',
    value: { type: 'integer', value: 42 },
    shows: ['42'],
    control: () => screen.getByRole('textbox', { name: 'Property value' }),
  },
  {
    type: 'float',
    value: { type: 'float', value: 3.5 },
    shows: ['3.5'],
    control: () => screen.getByRole('textbox', { name: 'Property value' }),
  },
  {
    type: 'boolean',
    value: { type: 'boolean', value: true },
    shows: [],
    control: () => screen.getByRole('checkbox', { name: 'Property value' }),
  },
  {
    type: 'date',
    value: { type: 'date', value: '2026-12-24' },
    shows: ['2026-12-24'],
    control: () => screen.getByRole('textbox', { name: 'Property value' }),
  },
  {
    type: 'list',
    value: { type: 'list', item_type: 'string', value: ['alpha', 'beta'] },
    shows: ['alpha', 'beta'],
    control: () => screen.getByRole('textbox', { name: 'List item 2' }),
  },
  {
    type: 'dict',
    value: { type: 'dict', value: { owner: 'Bea', size: 3 } },
    shows: ['owner', 'Bea', 'size', '3'],
    control: () => screen.getByDisplayValue('owner'),
  },
  {
    type: 'coordinates',
    value: { type: 'coordinates', value: { lat: 52.37, lng: 4.9 } },
    shows: ['52.37, 4.9'],
    control: () => screen.getByRole('textbox', { name: 'Coordinates' }),
  },
  {
    type: 'color',
    value: { type: 'color', value: '#a5d8ff' },
    shows: ['#a5d8ff'],
    control: () => screen.getByRole('textbox', { name: /hex/ }),
  },
]

function shape(
  id: CanvasObjectId,
  values: Partial<CanvasObject> = {},
): CanvasObject {
  return {
    id,
    shape: 'rectangle',
    x: 100,
    y: 100,
    width: 100,
    height: 60,
    text: 'Plan',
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

beforeEach(() => {
  localStorage.clear()
})

async function nextFrame(): Promise<void> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  await tick()
}

function setup(props: Record<string, unknown> = {}) {
  const handlers = {
    oncreate: vi.fn(async () => made as CanvasObjectId | null),
    onchange: vi.fn(),
    onremove: vi.fn(),
    onduplicate: vi.fn(async () => [made]),
    onlayer: vi.fn(),
    onheight: vi.fn(),
    onlink: vi.fn(),
    onunlink: vi.fn(),
    onpointer: vi.fn(),
    onselection: vi.fn(),
    onview: vi.fn(),
    onexit: vi.fn(),
    onvalue: vi.fn(),
  }
  block += 1
  const view = render(CanvasBlock, {
    props: {
      sectionId: `canvas-${block}`,
      objects: [
        shape(first),
        shape(second, { x: 300, y: 100, text: 'Ship', shape: 'ellipse' }),
      ],
      height: 420,
      canWrite: true,
      ...handlers,
      ...props,
    },
  })
  const surface = view.container.querySelector<HTMLElement>('.canvas-surface')
  if (!surface) throw new Error('no canvas surface')
  const pointer = (type: string, x: number, y: number, init = {}) =>
    fireEvent(
      surface,
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        button: 0,
        ...init,
      }),
    )
  const drag = async (
    from: [number, number],
    to: [number, number],
    init = {},
  ) => {
    await pointer('pointerdown', from[0], from[1], init)
    await pointer('pointermove', to[0], to[1], init)
    await pointer('pointerup', to[0], to[1], init)
  }
  const menu = (x: number, y: number) =>
    pointer('contextmenu', x, y, { button: 2 })

  const properties = async (x: number, y: number, tab?: string) => {
    await menu(x, y)
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Properties…' }))
    if (tab) await fireEvent.click(screen.getByRole('tab', { name: tab }))
  }
  const selectedIds = () => [...view.component.getCanvasDebugState().selection]
  const debug = () => view.component.getCanvasDebugState()
  const vp = () => view.component.getViewport()
  return {
    ...view,
    ...handlers,
    surface,
    pointer,
    drag,
    menu,
    properties,
    selectedIds,
    debug,
    vp,
  }
}

function visualLeft(el: HTMLElement | null): string | undefined {
  if (!el) return undefined
  const base = Number.parseFloat(el.style.left)
  const match = /translate3d\(([-\d.]+)px,/.exec(el.style.transform)
  const dx = match ? Number.parseFloat(match[1] ?? '0') : 0
  return `${base + dx}px`
}

describe('a linked value of every property type on the canvas', () => {
  const linked = (value: unknown) =>
    shape(first, {
      text: '',
      textValue: value,
      links: { text: { $ref: roadmap, property: 'field' } },
    })
  it.each(EVERY_TYPE)('shows a $type the way its type shows it', (entry) => {
    const { container } = setup({
      objects: [linked(entry.value)],
      values: valueContext,
    })
    const drawn = container.querySelector(`[data-canvas-object="${first}"]`)
    const shown = drawn?.querySelector('[data-canvas-value]')
    expect(shown).not.toBeNull()
    expect(drawn?.querySelector('.canvas-object-text')).toBeNull()
    const text = shown?.textContent ?? ''
    for (const part of entry.shows) expect(text).toContain(part)
    expect(text).not.toMatch(/[[{]"|\$ref|\$user/)
    if (entry.type === 'list') {
      expect(shown?.querySelectorAll('.property-display-chip')).toHaveLength(2)
    }
    if (entry.type === 'boolean') {
      const box = shown?.querySelector<HTMLInputElement>(
        'input[type="checkbox"]',
      )
      expect(box?.checked).toBe(true)
    }
    if (entry.type === 'color') {
      expect(shown?.querySelector('.color-swatch')).not.toBeNull()
    }
  })
  it.each(EVERY_TYPE)(
    'opens the $type editor on a double click, beside the object',
    async (entry) => {
      const { surface, container } = setup({
        objects: [linked(entry.value)],
        values: valueContext,
      })
      await fireEvent(
        surface,
        new MouseEvent('dblclick', {
          bubbles: true,
          clientX: 150,
          clientY: 130,
        }),
      )
      const editor = screen.getByRole('group', { name: 'Edit value' })
      expect(editor.contains(entry.control())).toBe(true)
      expect(container.querySelector('.canvas-text-editor')).toBeNull()
    },
  )
  it('stores an edit in the type of the property', async () => {
    const { surface, onvalue, rerender } = setup({
      objects: [linked({ type: 'boolean', value: true })],
      values: valueContext,
    })
    surface.focus()
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await fireEvent.keyDown(surface, { key: 'Enter' })
    await fireEvent.click(
      screen.getByRole('checkbox', { name: 'Property value' }),
    )
    expect(onvalue).toHaveBeenLastCalledWith(first, {
      type: 'boolean',
      value: false,
    })
    await rerender({
      objects: [
        linked({ type: 'list', item_type: 'string', value: ['alpha', 'beta'] }),
      ],
    })
    const item = screen.getByRole('textbox', { name: 'List item 2' })
    await fireEvent.input(item, { target: { value: 'gamma' } })
    await fireEvent.keyDown(item, { key: 'Enter' })
    expect(onvalue).toHaveBeenLastCalledWith(first, {
      type: 'list',
      item_type: 'string',
      value: ['alpha', 'gamma'],
    })
    await fireEvent.keyDown(item, { key: 'Escape' })
    expect(screen.queryByRole('group', { name: 'Edit value' })).toBeNull()
    expect(document.activeElement).toBe(surface)
  })
  it('opens no editor for a reader or a page it cannot write', async () => {
    const { surface } = setup({
      objects: [
        { ...linked({ type: 'date', value: '2026-12-24' }), locked: ['text'] },
      ],
      values: valueContext,
    })
    await fireEvent(
      surface,
      new MouseEvent('dblclick', { bubbles: true, clientX: 150, clientY: 130 }),
    )
    expect(screen.queryByRole('group', { name: 'Edit value' })).toBeNull()
  })
  it('names the object by the value it shows', () => {
    setup({
      objects: [linked({ type: 'reference', value: { $ref: roadmap } })],
      values: valueContext,
    })
    expect(screen.getByRole('img', { name: 'Roadmap' })).toBeTruthy()
  })
})

describe('several canvases on one page', () => {
  it('keeps the selection, tools, view, and full screen of each canvas apart', async () => {
    const one = setup()
    const two = setup()
    const surfaces = [one.surface, two.surface]
    await one.pointer('pointerdown', 150, 130)
    await one.pointer('pointerup', 150, 130)
    expect(one.selectedIds()).toEqual([first])
    expect(two.selectedIds()).toEqual([])
    await fireEvent.keyDown(surfaces[1] as HTMLElement, { key: 'r' })
    expect(
      two.container
        .querySelector('[data-canvas-tool="rectangle"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      one.container
        .querySelector('[data-canvas-tool="select"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true')
    const zoomIn = within(one.container).getByRole('button', {
      name: 'Zoom in',
    })
    await fireEvent.click(zoomIn)
    expect(one.vp().zoom).toBeCloseTo(1.1)
    expect(two.vp().zoom).toBeCloseTo(1)
    await fireEvent.click(
      within(one.container).getByRole('button', {
        name: 'Expand canvas to full screen',
      }),
    )
    expect(one.container.querySelector('.canvas-root.expanded')).not.toBeNull()
    expect(two.container.querySelector('.canvas-root.expanded')).toBeNull()
  })
})

describe('CanvasBlock', () => {
  it('draws each object where its document says, bottom to top', () => {
    const { container, debug } = setup()
    expect(container.querySelector('canvas.canvas-render-layer')).not.toBeNull()
    const drawn = debug().shown
    expect(drawn.map((obj) => obj.shape)).toEqual(['rectangle', 'ellipse'])
    expect(drawn[1]?.x).toBe(300)
    expect(drawn[1]?.width).toBe(100)
    expect(drawn[1]?.text).toBe('Ship')
    expect(container.querySelectorAll('.canvas-object')).toHaveLength(0)
  })
  it('offers the tools in a toolbar and by their shortcut keys', async () => {
    const { surface } = setup()
    const tool = (name: string) =>
      screen.getByRole('button', { name }).getAttribute('aria-pressed')
    expect(tool('Selection')).toBe('true')
    await fireEvent.keyDown(surface, { key: 'r' })
    expect(tool('Rectangle')).toBe('true')
    await fireEvent.keyDown(surface, { key: '4' })
    expect(tool('Ellipse')).toBe('true')
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(tool('Selection')).toBe('true')
    await fireEvent.keyDown(surface, { key: 'h' })
    expect(tool('Hand (panning tool)')).toBe('true')
    await fireEvent.keyDown(surface, { key: 'r' })
    expect(tool('Rectangle')).toBe('true')
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(tool('Hand (panning tool)')).toBe('true')
  })
  it('shows the key of every toolbar button beneath it', async () => {
    const { surface, onlink } = setup()
    const toolbar = screen.getByRole('toolbar', { name: 'Canvas tools' })
    const keys = within(toolbar)
      .getAllByRole('button')
      .filter((button) => !button.hasAttribute('data-canvas-compact-add'))
      .map((button) => [
        button.getAttribute('aria-label'),
        button.querySelector('.canvas-tool-key')?.textContent?.trim(),
      ])
    expect(keys).toEqual([
      ['Hand (panning tool)', 'H'],
      ['Selection', '1'],
      ['Rectangle', '2'],
      ['Diamond', '3'],
      ['Ellipse', '4'],
      ['Arrow', '5'],
      ['Text', '6'],
      ['Add an object from a page', '7'],
    ])
    const compactAdd = within(toolbar).getByRole('button', {
      name: 'Add to canvas',
    })
    await fireEvent.click(compactAdd)
    expect(screen.getByRole('menu', { name: 'Add to canvas' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: /Rectangle/i })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: /Add from page/i })).toBeTruthy()
    await fireEvent.keyDown(screen.getByRole('menu', { name: 'Add to canvas' }), {
      key: 'Escape',
    })
    await fireEvent.keyDown(surface, { key: '7' })
    expect(onlink).toHaveBeenCalledWith(
      null,
      'text',
      expect.stringContaining('data-canvas-add-page'),
      expect.anything(),
      expect.anything(),
    )
  })
  it('makes an object from a drag with a shape tool, then selects it', async () => {
    const { drag, oncreate, selectedIds, rerender } = setup()
    await fireEvent.click(screen.getByRole('button', { name: 'Diamond' }))
    await drag([400, 200], [520, 290])
    expect(oncreate).toHaveBeenCalledWith(
      expect.objectContaining({
        shape: 'diamond',
        x: 400,
        y: 200,
        width: 120,
        height: 90,
      }),
    )
    expect(
      screen
        .getByRole('button', { name: 'Selection' })
        .getAttribute('aria-pressed'),
    ).toBe('true')
    await rerender({
      objects: [
        shape(first),
        shape(made, { x: 400, y: 200, shape: 'diamond' }),
      ],
    })
    await tick()
    expect(selectedIds()).toEqual([made])
  })
  it('selects by click, adds with Shift, and selects with a box', async () => {
    const { pointer, drag, selectedIds, debug } = setup()
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    expect(selectedIds()).toEqual([first])
    expect(debug().selectionBounds).toEqual({
      x: 100,
      y: 100,
      width: 100,
      height: 60,
    })
    expect(CANVAS_HANDLES).toHaveLength(8)
    await pointer('pointerdown', 350, 130, { shiftKey: true })
    expect(selectedIds()).toEqual([first, second])
    await pointer('pointerdown', 20, 300)
    await pointer('pointerup', 20, 300)
    expect(selectedIds()).toEqual([])
    await drag([280, 80], [420, 180])
    expect(selectedIds()).toEqual([second])
  })
  it('stores the new position once when a drag ends', async () => {
    const { pointer, onchange, debug } = setup()
    await pointer('pointerdown', 150, 130)
    await pointer('pointermove', 190, 150)
    await nextFrame()
    expect(onchange).not.toHaveBeenCalled()
    expect(debug().moveOffset).toEqual({ dx: 40, dy: 20 })
    expect(debug().movingShapeIds?.has(first)).toBe(true)
    await pointer('pointerup', 190, 150)
    expect(onchange).toHaveBeenCalledTimes(1)
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { x: 140, y: 120 } },
    ])
  })
  it('resizes the selection from a handle', async () => {
    const { pointer, onchange } = setup()
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    await pointer('pointerdown', 204, 164)
    await pointer('pointermove', 244, 184)
    await pointer('pointerup', 244, 184)
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { x: 100, y: 100, width: 140, height: 80 } },
    ])
  })
  it('edits the text of an object on a double click', async () => {
    const { surface, onchange, container } = setup()
    await fireEvent(
      surface,
      new MouseEvent('dblclick', { bubbles: true, clientX: 150, clientY: 130 }),
    )
    const editor = container.querySelector<HTMLTextAreaElement>(
      '.canvas-text-editor',
    )
    if (!editor) throw new Error('no text editor')
    expect(editor.value).toBe('Plan')
    await fireEvent.input(editor, { target: { value: 'Plan B' } })
    await fireEvent.keyDown(editor, { key: 'Escape' })
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { text: 'Plan B' } },
    ])
    expect(container.querySelector('.canvas-text-editor')).toBeNull()
  })
  it('deletes, duplicates, and restacks the selection', async () => {
    const { pointer, menu, surface, onremove, onduplicate, onlayer } = setup()
    await menu(150, 130)
    await fireEvent.click(
      screen.getByRole('menuitem', { name: 'Bring to front' }),
    )
    expect(onlayer).toHaveBeenCalledWith([first], 'front')
    expect(screen.queryByRole('menu')).toBeNull()
    await menu(150, 130)
    await fireEvent.click(screen.getByRole('menuitem', { name: /Delete/ }))
    expect(onremove).toHaveBeenCalledWith([first])
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    expect(screen.queryByRole('menu')).toBeNull()
    await pointer('pointerdown', 20, 400)
    await pointer('pointerup', 20, 400)
    await pointer('pointerdown', 350, 130)
    await pointer('pointerup', 350, 130)
    await fireEvent.keyDown(surface, { key: 'd', ctrlKey: true })
    expect(onduplicate).toHaveBeenCalledWith([second])
  })
  it('opens the menu on a right click, then the property editor, and applies a style', async () => {
    const { pointer, menu, properties, onchange, selectedIds, surface } =
      setup()
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    expect(
      screen.queryByRole('group', { name: 'Object properties' }),
    ).toBeNull()
    await menu(350, 130)
    expect(selectedIds()).toEqual([second])
    expect(screen.getByRole('menu', { name: 'Object actions' })).toBeTruthy()
    expect(
      screen.queryByRole('group', { name: 'Object properties' }),
    ).toBeNull()
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Properties…' }))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(
      screen.getByRole('group', { name: 'Object properties' }),
    ).toBeTruthy()
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(
      screen.queryByRole('group', { name: 'Object properties' }),
    ).toBeNull()
    expect(selectedIds()).toEqual([second])
    await menu(20, 400)
    expect(screen.queryByRole('menu')).toBeNull()
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await menu(250, 130)
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(selectedIds()).toEqual([first, second])
    await pointer('pointerdown', 20, 400)
    await pointer('pointerup', 20, 400)
    await menu(350, 130)
    await fireEvent.keyDown(surface, { key: 'ContextMenu' })
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(selectedIds()).toEqual([second])
    await properties(150, 130)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Background blue' }),
    )
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { fill: 'blue' } },
    ])
  })
  it('sets the border, the corners, and the text alignment', async () => {
    const { properties, onchange, debug, rerender } = setup()
    await properties(150, 130)
    await fireEvent.click(screen.getByRole('button', { name: 'Dashed border' }))
    await fireEvent.click(
      screen.getByRole('button', { name: 'Straight corners' }),
    )
    await fireEvent.click(screen.getByRole('tab', { name: 'Text' }))
    await fireEvent.click(
      screen.getByRole('button', { name: 'Align text left' }),
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Align text bottom' }),
    )
    expect(onchange.mock.calls.map(([changes]) => changes[0].values)).toEqual([
      { stroke_style: 'dashed' },
      { corner: 'sharp' },
      { text_align: 'left' },
      { text_valign: 'bottom' },
    ])
    await rerender({
      objects: [
        shape(first, {
          stroke_style: 'dashed',
          corner: 'sharp',
          text_align: 'left',
          text_valign: 'bottom',
        }),
      ],
    })
    const drawn = debug().shown.find((o) => o.id === first)
    expect(drawn?.text_align).toBe('left')
    expect(drawn?.text_valign).toBe('bottom')
    expect(drawn?.corner).toBe('sharp')
    expect(drawn?.stroke_style).toBe('dashed')
  })
  it('draws a shape with no border as its background alone', async () => {
    const { properties, onchange, debug, rerender } = setup()
    await properties(150, 130)
    await fireEvent.click(screen.getByRole('button', { name: 'No border' }))
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { stroke_style: 'none' } },
    ])
    await rerender({
      objects: [
        shape(first, { stroke_style: 'none', fill: 'yellow' }),
        shape(second, {
          x: 300,
          shape: 'diamond',
          stroke_style: 'none',
          fill: 'green',
        }),
      ],
    })
    expect(
      screen.getByRole('button', { name: 'No border', pressed: true }),
    ).toBeTruthy()
    const box = debug().shown.find((o) => o.id === first)
    expect(box?.stroke_style).toBe('none')
    expect(box?.fill).toBe('yellow')
    const diamond = debug().shown.find((o) => o.id === second)
    expect(diamond?.shape).toBe('diamond')
    expect(diamond?.stroke_style).toBe('none')
    expect(diamond?.fill).toBe('green')
  })
  it('keeps the line of an arrow when no border is chosen', async () => {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d0a4')
    const { properties, pointer, drag, onchange, oncreate, surface } = setup({
      objects: [
        shape(first),
        shape(second, { x: 300, y: 100 }),
        shape(arrow, { shape: 'arrow', start: first, end: second }),
      ],
    })
    await properties(250, 130)
    expect(
      screen.getByRole('group', { name: 'Object properties' }),
    ).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'No border' })).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Solid border', pressed: true }),
    ).toBeTruthy()
    await fireEvent.keyDown(surface, { key: 'Escape' })
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await properties(150, 130)
    await fireEvent.click(screen.getByRole('button', { name: 'No border' }))
    expect(onchange).toHaveBeenLastCalledWith([
      { id: first, values: { stroke_style: 'none' } },
      { id: second, values: { stroke_style: 'none' } },
    ])
    await pointer('pointerdown', 20, 400)
    await pointer('pointerup', 20, 400)
    await fireEvent.keyDown(surface, { key: 'a' })
    expect(
      screen.queryByRole('group', { name: 'Style of the next object' }),
    ).toBeNull()
    await fireEvent.keyDown(surface, { key: 'a' })
    expect(screen.queryByRole('button', { name: 'No border' })).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Solid border', pressed: true }),
    ).toBeTruthy()
    await drag([150, 130], [350, 130])
    expect(oncreate).toHaveBeenCalledWith(
      expect.objectContaining({ shape: 'arrow', stroke_style: 'solid' }),
    )
  })
  it('shows the shapes’ None when an arrow comes first in the selection', async () => {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d0a5')
    const objects = [
      shape(arrow, { shape: 'arrow', start: first, end: second }),
      shape(first),
      shape(second, { x: 300, y: 100 }),
    ]
    const { properties, onchange, surface, rerender } = setup({ objects })
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await properties(150, 130)
    await fireEvent.click(screen.getByRole('button', { name: 'No border' }))
    const [changes] = onchange.mock.calls.at(-1) ?? []
    await rerender({
      objects: objects.map((object) => ({
        ...object,
        ...changes.find(
          (change: { id: CanvasObjectId }) => change.id === object.id,
        )?.values,
      })),
    })
    expect(
      screen.getByRole('button', { name: 'No border', pressed: true }),
    ).toBeTruthy()
  })
  it('offers the remembered style, draws with it, and reports a new choice', async () => {
    const nextStyle: CanvasStyle = {
      stroke: 'red',
      fill: 'yellow',
      text_color: 'ink',
      font_size: 'm',
      stroke_width: 4,
      stroke_style: 'dotted',
      arrow_style: 'elbow',
      corner: 'sharp',
      text_align: 'left',
      text_valign: 'bottom',
    }
    const onstyle = vi.fn()
    const { drag, oncreate, properties } = setup({ nextStyle, onstyle })
    const rectBtn = screen.getByRole('button', { name: 'Rectangle' })
    await fireEvent.click(rectBtn)
    expect(
      screen.queryByRole('group', { name: 'Style of the next object' }),
    ).toBeNull()
    await fireEvent.click(rectBtn)
    for (const name of [
      'Stroke red',
      'Background yellow',
      'Stroke width 4',
      'Dotted border',
      'Straight corners',
    ]) {
      expect(screen.getByRole('button', { name, pressed: true })).toBeTruthy()
    }
    await fireEvent.click(
      screen.getByRole('button', { name: 'Background blue' }),
    )
    expect(onstyle).toHaveBeenLastCalledWith({ ...nextStyle, fill: 'blue' })
    await drag([400, 200], [500, 280])
    expect(oncreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ ...nextStyle, shape: 'rectangle' }),
    )
    await properties(150, 130)
    await fireEvent.click(screen.getByRole('button', { name: 'Dashed border' }))
    expect(onstyle).toHaveBeenLastCalledWith({
      ...nextStyle,
      stroke_style: 'dashed',
    })
  })
  it('shows each border and corner choice as an icon of its own', async () => {
    const { properties } = setup()
    await properties(150, 130)
    const names = [
      'No border',
      'Solid border',
      'Dashed border',
      'Dotted border',
      'Rounded corners',
      'Straight corners',
    ]
    const icons = names.map(
      (name) =>
        screen.getByRole('button', { name }).querySelector('svg')?.innerHTML,
    )
    for (const icon of icons) expect(icon).toBeTruthy()
    expect(new Set(icons).size).toBe(names.length)
  })
  it('starts a text centred on the click, or aligned as the panel says', async () => {
    const { pointer, oncreate, surface } = setup()
    await fireEvent.keyDown(surface, { key: 't' })
    await pointer('pointerdown', 400, 300)
    await pointer('pointerup', 400, 300)
    expect(oncreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        shape: 'text',
        x: 340,
        y: 286,
        width: 120,
        height: 28,
        text_align: 'center',
        text_valign: 'middle',
      }),
    )
    await fireEvent.keyDown(surface, { key: 't' })
    await fireEvent.keyDown(surface, { key: 't' })
    await fireEvent.click(
      screen.getByRole('button', { name: 'Align text left' }),
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Align text top' }),
    )
    await pointer('pointerdown', 400, 300)
    await pointer('pointerup', 400, 300)
    expect(oncreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        shape: 'text',
        x: 400,
        y: 300,
        text_align: 'left',
        text_valign: 'top',
      }),
    )
  })
  it('keeps the centre of a text when its box fits the typed text', async () => {
    const { surface, onchange, container } = setup({
      objects: [
        shape(first, {
          shape: 'text',
          x: 100,
          y: 100,
          width: 120,
          height: 28,
          text: '',
        }),
      ],
    })
    await fireEvent(
      surface,
      new MouseEvent('dblclick', { bubbles: true, clientX: 150, clientY: 110 }),
    )
    const editor = container.querySelector<HTMLTextAreaElement>(
      '.canvas-text-editor',
    )
    if (!editor) throw new Error('no text editor')
    await fireEvent.input(editor, { target: { value: 'Hi' } })
    await fireEvent.keyDown(editor, { key: 'Escape' })
    const values = onchange.mock.calls.at(-1)?.[0]?.[0]?.values ?? {}
    expect(values.text).toBe('Hi')
    expect(values.width).toBeLessThan(120)
    expect((values.x ?? 0) + (values.width ?? 0) / 2).toBe(160)
    expect(values).not.toHaveProperty('y')
  })
  it('keeps a text box in place across a width it cannot write', async () => {
    const { surface, onchange, container } = setup({
      objects: [
        shape(first, {
          shape: 'text',
          x: 100,
          y: 100,
          width: 120,
          height: 28,
          text: '',
          locked: ['width'],
        }),
      ],
    })
    await fireEvent(
      surface,
      new MouseEvent('dblclick', { bubbles: true, clientX: 150, clientY: 110 }),
    )
    const editor = container.querySelector<HTMLTextAreaElement>(
      '.canvas-text-editor',
    )
    if (!editor) throw new Error('no text editor')
    await fireEvent.input(editor, { target: { value: 'Hi' } })
    await fireEvent.keyDown(editor, { key: 'Escape' })
    expect(onchange).toHaveBeenLastCalledWith([
      { id: first, values: { text: 'Hi' } },
    ])
  })
  it('keeps a centred text box in place when its position cannot be written', async () => {
    const { surface, onchange, onlink, container } = setup({
      objects: [
        shape(first, {
          shape: 'text',
          x: 100,
          y: 100,
          width: 120,
          height: 28,
          text: '',
          locked: ['x'],
        }),
      ],
    })
    await fireEvent(
      surface,
      new MouseEvent('dblclick', { bubbles: true, clientX: 150, clientY: 110 }),
    )
    const editor = container.querySelector<HTMLTextAreaElement>(
      '.canvas-text-editor',
    )
    if (!editor) throw new Error('no text editor')
    await fireEvent.keyDown(editor, { key: '7' })
    expect(onlink).not.toHaveBeenCalled()
    await fireEvent.input(editor, { target: { value: 'Hi' } })
    await fireEvent.keyDown(editor, { key: 'Escape' })
    expect(onchange).toHaveBeenLastCalledWith([
      { id: first, values: { text: 'Hi' } },
    ])
  })
  it('offers the style of the next object while a drawing tool is chosen', async () => {
    const { drag, oncreate, onchange } = setup()
    const rectBtn = screen.getByRole('button', { name: 'Rectangle' })
    await fireEvent.click(rectBtn)
    expect(
      screen.queryByRole('group', { name: 'Style of the next object' }),
    ).toBeNull()
    await fireEvent.click(rectBtn)
    expect(
      screen.getByRole('button', { name: 'Stroke ink', pressed: true }),
    ).toBeTruthy()
    expect(
      screen.getByRole('button', { name: 'Background none', pressed: true }),
    ).toBeTruthy()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Background yellow' }),
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Dotted border' }))
    expect(onchange).not.toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: 'Background yellow', pressed: true }),
    ).toBeTruthy()
    await drag([400, 200], [500, 280])
    expect(oncreate).toHaveBeenCalledWith(
      expect.objectContaining({
        stroke: 'ink',
        fill: 'yellow',
        stroke_style: 'dotted',
      }),
    )
  })
  it('offers every ink as a named swatch, none for the background, and no other colour', async () => {
    const { properties, onchange } = setup({
      objects: [shape(first, { stroke: 'red', fill: 'transparent' })],
    })
    await properties(150, 130)
    const swatches = (field: string) =>
      within(screen.getByRole('group', { name: field }))
        .getAllByRole('button')
        .map((button) => ({
          name: button.getAttribute('aria-label'),
          title: button.getAttribute('title'),
          pressed: button.getAttribute('aria-pressed'),
          paint: button.style.getPropertyValue('--swatch'),
        }))
    const inks = CANVAS_INKS.map(({ name, label }) => ({ name, label }))
    expect(swatches('Stroke')).toEqual(
      inks.map(({ name, label }) => ({
        name: `Stroke ${label.toLowerCase()}`,
        title: label,
        pressed: String(name === 'red'),
        paint: `var(--ink-${name}-stroke)`,
      })),
    )
    expect(swatches('Background')).toEqual([
      {
        name: 'Background none',
        title: 'None',
        pressed: 'true',
        paint: 'transparent',
      },
      ...inks.map(({ name, label }) => ({
        name: `Background ${label.toLowerCase()}`,
        title: label,
        pressed: 'false',
        paint: `var(--ink-${name}-fill)`,
      })),
    ])
    expect(screen.queryByRole('textbox', { name: /hex/i })).toBeNull()
    expect(screen.queryByLabelText(/custom/i)).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Stroke teal' }))
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { stroke: 'teal' } },
    ])
    await fireEvent.click(screen.getByRole('tab', { name: 'Text' }))
    expect(swatches('Text colour')).toEqual(
      inks.map(({ name, label }) => ({
        name: `Text colour ${label.toLowerCase()}`,
        title: label,
        pressed: String(name === 'ink'),
        paint: `var(--ink-${name}-stroke)`,
      })),
    )
    await fireEvent.click(screen.getByRole('tab', { name: 'Position' }))
    expect(screen.getByRole('spinbutton', { name: 'X' })).toHaveValue(100)
    expect(screen.queryByRole('button', { name: /Link X/i })).toBeNull()
  })
  it('draws strokes, text, and backgrounds in the variables of their inks', () => {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d0a3')
    const { container, debug } = setup({
      objects: [
        shape(first, { stroke: 'red', fill: 'yellow', text_color: 'blue' }),
        shape(second, {
          x: 300,
          shape: 'diamond',
          stroke: 'blue',
          fill: 'green',
        }),
        shape(arrow, {
          shape: 'arrow',
          stroke: 'violet',
          start: first,
          end: second,
        }),
      ],
    })
    const theme = debug().theme
    expect(theme).not.toBeNull()
    expect(theme?.inkStroke.red).toBeTruthy()
    expect(theme?.inkFill.yellow).toBeTruthy()
    expect(theme?.inkStroke.blue).toBeTruthy()
    expect(theme?.inkFill.green).toBeTruthy()
    expect(theme?.inkStroke.violet).toBeTruthy()
    expect(container.innerHTML).not.toMatch(/#[0-9a-f]{6}/i)
  })
  it('draws an arrow from one object to another with the arrow tool', async () => {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d009')
    const { drag, oncreate, debug, rerender, surface } = setup()
    await fireEvent.keyDown(surface, { key: 'a' })
    await drag([150, 130], [150, 300])
    await drag([20, 300], [350, 130])
    expect(oncreate).not.toHaveBeenCalled()
    await fireEvent.keyDown(surface, { key: 'a' })
    await drag([150, 130], [350, 130])
    expect(oncreate).toHaveBeenCalledWith(
      expect.objectContaining({
        shape: 'arrow',
        start: first,
        end: second,
        points: [],
      }),
    )
    expect(oncreate).toHaveBeenCalledWith(
      expect.not.objectContaining({ start_anchor: expect.anything() }),
    )
    expect(oncreate).toHaveBeenCalledWith(
      expect.not.objectContaining({ end_anchor: expect.anything() }),
    )
    await rerender({
      objects: [
        shape(first),
        shape(second, { x: 300, y: 100 }),
        shape(arrow, { shape: 'arrow', start: first, end: second }),
      ],
    })
    const route = debug().routes.get(arrow)
    expect(route?.path).toEqual([
      { x: 200, y: 130 },
      { x: 300, y: 130 },
    ])
  })
  it('proposes a border arrow dot on hover without selection, leaving the selection box for resize only', async () => {
    const { pointer, oncreate, debug } = setup()
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    expect(debug().selectionBounds).not.toBeNull()
    expect(debug().hoverConnector).toBeNull()
    await pointer('pointerdown', 10, 10)
    await pointer('pointerup', 10, 10)
    await pointer('pointermove', 204, 130)
    await nextFrame()
    expect(debug().hoverConnector).toMatchObject({
      object: { id: first },
      anchor: 'e',
      at: { x: 200, y: 130 },
    })
    await pointer('pointerdown', 200, 130)
    await pointer('pointermove', 300, 140)
    await nextFrame()
    expect(debug().arrowPreview?.path[0]).toEqual({ x: 200, y: 130 })
    await pointer('pointerup', 350, 130)
    expect(oncreate).toHaveBeenCalledWith(
      expect.objectContaining({
        shape: 'arrow',
        start: first,
        end: second,
        start_anchor: 'e',
      }),
    )
    expect(oncreate).toHaveBeenCalledWith(
      expect.not.objectContaining({ end_anchor: expect.anything() }),
    )
  })
  it('catches the ends of an arrow on the nearest connection point', async () => {
    const { pointer, oncreate, surface, debug } = setup()
    await pointer('pointermove', 202, 162)
    await nextFrame()
    expect(debug().hoverConnector).toMatchObject({
      object: { id: first },
      anchor: 'se',
    })
    await pointer('pointerdown', 200, 160)
    await pointer('pointermove', 285, 140)
    await nextFrame()
    expect(debug().anchorView?.anchors).toHaveLength(8)
    expect(debug().anchorView?.active).toBeNull()
    await pointer('pointermove', 296, 134)
    await nextFrame()
    expect(debug().anchorView?.active).toBe('w')
    await pointer('pointerup', 296, 134)
    expect(oncreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        start: first,
        end: second,
        start_anchor: 'se',
        end_anchor: 'w',
      }),
    )
    expect(debug().anchorView).toBeNull()
    await fireEvent.keyDown(surface, { key: 'a' })
    await pointer('pointermove', 150, 130)
    await nextFrame()
    expect(debug().anchorView?.anchors).toHaveLength(8)
    await pointer('pointerdown', 197, 103)
    await pointer('pointermove', 350, 165)
    await pointer('pointerup', 350, 165)
    expect(oncreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        start: first,
        end: second,
        start_anchor: 'ne',
        end_anchor: 's',
      }),
    )
  })
  it('attaches an end of the selected arrow somewhere else', async () => {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d009')
    const third = canvasObjectId('0190a000-0000-7000-8000-00000000d00a')
    const { pointer, onchange, debug } = setup({
      objects: [
        shape(first),
        shape(second, { x: 300, y: 100 }),
        shape(third, { x: 300, y: 300 }),
        shape(arrow, { shape: 'arrow', start: first, end: second }),
      ],
    })
    await pointer('pointerdown', 250, 131)
    await pointer('pointerup', 250, 131)
    expect(debug().editedArrow?.id).toBe(arrow)
    const dragEnd = async (x: number, y: number) => {
      await pointer('pointerdown', 296, 130)
      await pointer('pointermove', x, y)
      await pointer('pointerup', x, y)
    }
    await dragEnd(352, 163)
    expect(onchange).toHaveBeenCalledTimes(1)
    expect(onchange).toHaveBeenLastCalledWith([
      { id: arrow, values: { end: second, end_anchor: 's' } },
    ])
    await dragEnd(350, 330)
    expect(onchange).toHaveBeenCalledTimes(2)
    expect(onchange).toHaveBeenLastCalledWith([
      { id: arrow, values: { end: third, end_anchor: null } },
    ])
    await dragEnd(600, 400)
    await dragEnd(350, 130)
    expect(onchange).toHaveBeenCalledTimes(2)
    await pointer('pointerdown', 300, 130)
    await pointer('pointerup', 300, 130)
    expect(onchange).toHaveBeenCalledTimes(2)
  })
  it('makes no arrow from a click, however near a point it is', async () => {
    const { pointer, oncreate, debug, surface } = setup({
      objects: [shape(first), shape(second, { x: 210, y: 100 })],
    })
    await pointer('pointermove', 192, 130)
    await nextFrame()
    expect(debug().hoverConnector).toMatchObject({
      object: { id: first },
      anchor: 'e',
    })
    await pointer('pointerdown', 200, 130)
    await pointer('pointerup', 200, 130)
    await fireEvent.keyDown(surface, { key: 'a' })
    await pointer('pointerdown', 205, 130)
    await pointer('pointermove', 206, 131)
    await pointer('pointerup', 206, 131)
    expect(oncreate).not.toHaveBeenCalled()
    await pointer('pointerdown', 205, 130)
    await pointer('pointermove', 212, 131)
    await pointer('pointerup', 212, 131)
    expect(oncreate).toHaveBeenCalledTimes(1)
  })
  it('adds, moves, and removes the dots an arrow passes through', async () => {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d009')
    const { pointer, onchange, debug, rerender, surface } = setup({
      objects: [
        shape(first),
        shape(second, { x: 300, y: 100 }),
        shape(arrow, { shape: 'arrow', start: first, end: second }),
      ],
    })
    await pointer('pointerdown', 250, 131)
    await pointer('pointerup', 250, 131)
    const firstMid = debug().routes.get(arrow)?.midpoints[0]?.point
    if (!firstMid) throw new Error('no midpoint')
    await pointer('pointerdown', firstMid.x, firstMid.y)
    await pointer('pointermove', 250, 220)
    await pointer('pointerup', 250, 220)
    expect(onchange).toHaveBeenLastCalledWith([
      { id: arrow, values: { points: [{ x: 250, y: 220 }] } },
    ])
    await rerender({
      objects: [
        shape(first),
        shape(second, { x: 300, y: 100 }),
        shape(arrow, {
          shape: 'arrow',
          start: first,
          end: second,
          points: [{ x: 250, y: 220 }],
        }),
      ],
    })
    const later = debug()
      .routes.get(arrow)
      ?.midpoints.filter((m) => m.leg === 1)
      .at(-1)?.point
    if (!later) throw new Error('no later midpoint')
    await pointer('pointerdown', later.x, later.y)
    await pointer('pointermove', 330, 220)
    await pointer('pointerup', 330, 220)
    expect(onchange).toHaveBeenLastCalledWith([
      {
        id: arrow,
        values: {
          points: [
            { x: 250, y: 220 },
            { x: 330, y: 220 },
          ],
        },
      },
    ])
    await pointer('dblclick', 250, 220)
    expect(onchange).toHaveBeenLastCalledWith([
      { id: arrow, values: { points: [] } },
    ])
    expect(surface).toBeTruthy()
  })

  async function bentArrow() {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d00b')
    const view = setup({
      objects: [
        shape(first),
        shape(second, { x: 300, y: 100 }),
        shape(arrow, {
          shape: 'arrow',
          start: first,
          end: second,
          points: [
            { x: 250, y: 220 },
            { x: 330, y: 220 },
          ],
        }),
      ],
    })
    await view.pointer('pointerdown', 250, 220)
    await view.pointer('pointerup', 250, 220)
    const dot = (index: number) => {
      const pt = view.debug().editedArrow?.points[index]
      if (!pt) throw new Error(`no dot ${index}`)
      return view.surface
    }
    const press = (
      target: Element,
      type: string,
      x: number,
      y: number,
      init: {
        button?: number
        pointerType?: string
        pointerId?: number
        isPrimary?: boolean
      } = {},
    ) =>
      fireEvent(
        target,
        Object.assign(
          new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
            button: init.button ?? 0,
          }),
          {
            pointerType: init.pointerType ?? 'mouse',
            ...(init.pointerId !== undefined
              ? { pointerId: init.pointerId }
              : {}),
            ...(init.isPrimary !== undefined
              ? { isPrimary: init.isPrimary }
              : {}),
          },
        ),
      )
    return { ...view, arrow, dot, press }
  }
  it('removes a dot double-clicked although the clicks reach the canvas', async () => {
    const { pointer, onchange, arrow } = await bentArrow()
    await pointer('dblclick', 331, 222)
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: arrow, values: { points: [{ x: 250, y: 220 }] } },
    ])
  })
  it('offers Remove dot first on a right click on a dot', async () => {
    const { dot, press, onchange, arrow } = await bentArrow()
    await press(dot(1), 'contextmenu', 330, 220, { button: 2 })
    expect(screen.getAllByRole('menuitem')[0]).toHaveAccessibleName(
      'Remove dot',
    )
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Remove dot' }))
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: arrow, values: { points: [{ x: 250, y: 220 }] } },
    ])
    expect(screen.queryByRole('menu')).toBeNull()
  })
  it('offers Remove dot when a dot is held on a touch screen, moving nothing', async () => {
    vi.useFakeTimers()
    try {
      const { dot, press, surface, onchange, arrow } = await bentArrow()
      await press(dot(0), 'pointerdown', 250, 220, { pointerType: 'touch' })
      await press(surface, 'pointermove', 251, 221, { pointerType: 'touch' })
      vi.advanceTimersByTime(600)
      await tick()
      expect(screen.getAllByRole('menuitem')[0]).toHaveAccessibleName(
        'Remove dot',
      )
      await press(surface, 'pointerup', 251, 221, { pointerType: 'touch' })
      expect(onchange).not.toHaveBeenCalled()
      await fireEvent.click(
        screen.getByRole('menuitem', { name: 'Remove dot' }),
      )
      expect(onchange).toHaveBeenCalledExactlyOnceWith([
        { id: arrow, values: { points: [{ x: 330, y: 220 }] } },
      ])
    } finally {
      vi.useRealTimers()
    }
  })
  it('suppresses trailing contextmenu and touchend after touch-hold opens the canvas menu', async () => {
    vi.useFakeTimers()
    try {
      const { dot, press, surface } = await bentArrow()
      await press(dot(0), 'pointerdown', 250, 220, {
        pointerType: 'touch',
        pointerId: 12,
        isPrimary: true,
      })
      vi.advanceTimersByTime(600)
      await tick()
      expect(screen.getByRole('menu')).toBeTruthy()

      const trailingMenu = new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 250,
        clientY: 220,
      })
      surface.dispatchEvent(trailingMenu)
      expect(trailingMenu.defaultPrevented).toBe(true)

      await press(surface, 'pointerup', 250, 220, {
        pointerType: 'touch',
        pointerId: 12,
        isPrimary: true,
      })
      const touchEnd = new Event('touchend', {
        bubbles: true,
        cancelable: true,
      })
      surface.dispatchEvent(touchEnd)
      expect(touchEnd.defaultPrevented).toBe(true)
      expect(screen.getByRole('menu')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
  it('withdraws Remove dot when that dot moves while the menu is open', async () => {
    const { dot, press, rerender, arrow } = await bentArrow()
    await press(dot(1), 'contextmenu', 330, 220, { button: 2 })
    expect(screen.getByRole('menuitem', { name: 'Remove dot' })).toBeTruthy()
    await rerender({
      objects: [
        shape(first),
        shape(second, { x: 300, y: 100 }),
        shape(arrow, {
          shape: 'arrow',
          start: first,
          end: second,
          points: [{ x: 330, y: 220 }],
        }),
      ],
    })
    expect(screen.queryByRole('menuitem', { name: 'Remove dot' })).toBeNull()
    expect(
      screen.getByRole('menuitem', { name: 'Remove all dots' }),
    ).toBeTruthy()
  })
  it('opens no menu when a held dot is already being dragged', async () => {
    vi.useFakeTimers()
    try {
      const { dot, press, surface, onchange, arrow } = await bentArrow()
      await press(dot(0), 'pointerdown', 250, 220, { pointerType: 'touch' })
      await press(surface, 'pointermove', 250, 223, { pointerType: 'touch' })
      vi.advanceTimersByTime(600)
      await tick()
      expect(screen.queryByRole('menu')).toBeNull()
      await press(surface, 'pointerup', 250, 223, { pointerType: 'touch' })
      expect(onchange).toHaveBeenCalledExactlyOnceWith([
        {
          id: arrow,
          values: {
            points: [
              { x: 250, y: 223 },
              { x: 330, y: 220 },
            ],
          },
        },
      ])
    } finally {
      vi.useRealTimers()
    }
  })
  it('offers Remove all dots for an arrow with dots, from the keyboard too', async () => {
    const { surface, onchange, arrow, rerender, menu } = await bentArrow()
    await fireEvent.keyDown(surface, { key: 'ContextMenu' })
    expect(screen.queryByRole('menuitem', { name: 'Remove dot' })).toBeNull()
    await fireEvent.click(
      screen.getByRole('menuitem', { name: 'Remove all dots' }),
    )
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: arrow, values: { points: [] } },
    ])
    await rerender({
      objects: [
        shape(first),
        shape(second, { x: 300, y: 100 }),
        shape(arrow, { shape: 'arrow', start: first, end: second }),
      ],
    })
    await fireEvent.keyDown(surface, { key: 'ContextMenu' })
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(
      screen.queryByRole('menuitem', { name: 'Remove all dots' }),
    ).toBeNull()
    await fireEvent.keyDown(surface, { key: 'Escape' })
    await menu(150, 130)
    expect(
      screen.queryByRole('menuitem', { name: 'Remove all dots' }),
    ).toBeNull()
  })
  it('moves a dot only once a drag goes 3 pixels', async () => {
    const { surface, dot, press, pointer, onchange, arrow, debug } =
      await bentArrow()
    await press(dot(0), 'pointerdown', 250, 220)
    await pointer('pointermove', 252, 221)
    await pointer('pointerup', 252, 221)
    const faint = debug().routes.get(arrow)?.midpoints[0]?.point
    if (!faint) throw new Error('no faint dot')
    await press(surface, 'pointerdown', faint.x, faint.y)
    await pointer('pointermove', faint.x + 1, faint.y + 2)
    await pointer('pointerup', faint.x + 1, faint.y + 2)
    expect(onchange).not.toHaveBeenCalled()
    await press(dot(0), 'pointerdown', 250, 220)
    await pointer('pointermove', 250, 224)
    await pointer('pointerup', 250, 224)
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      {
        id: arrow,
        values: {
          points: [
            { x: 250, y: 224 },
            { x: 330, y: 220 },
          ],
        },
      },
    ])
  })

  const finger = (
    target: Element,
    type: string,
    id: number,
    x: number,
    y: number,
    isPrimary = false,
  ) =>
    fireEvent(
      target,
      Object.assign(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y,
          button: 0,
        }),
        { pointerType: 'touch', pointerId: id, isPrimary },
      ),
    )
  it('scrolls and zooms with two fingers about the point between them', async () => {
    const { surface, onchange, pointer, selectedIds, vp } = setup()
    await pointer('pointerdown', 350, 130)
    await pointer('pointerup', 350, 130)
    expect(selectedIds()).toEqual([second])
    await finger(surface, 'pointerdown', 1, 150, 130)
    expect(selectedIds()).toEqual([first])
    await finger(surface, 'pointerdown', 2, 250, 130)
    expect(selectedIds()).toEqual([second])
    await finger(surface, 'pointermove', 2, 350, 130)
    await nextFrame()
    expect(vp()).toEqual({ x: -150, y: -130, zoom: 2 })
    await finger(surface, 'pointermove', 1, 150, 180)
    await finger(surface, 'pointermove', 2, 350, 180)
    await nextFrame()
    expect(vp()).toEqual({ x: -150, y: -80, zoom: 2 })
    await finger(surface, 'pointermove', 2, 3000, 180)
    await nextFrame()
    expect(vp().zoom).toBe(4)
    await finger(surface, 'pointerup', 2, 3000, 180)
    await finger(surface, 'pointerup', 1, 150, 180)
    expect(onchange).not.toHaveBeenCalled()
  })
  it('abandons a drawing when a second finger lands, and the finger left starts nothing', async () => {
    vi.useFakeTimers()
    try {
      const { surface, oncreate, debug, vp } = setup()
      await fireEvent.click(screen.getByRole('button', { name: 'Rectangle' }))
      await finger(surface, 'pointerdown', 1, 400, 200)
      await finger(surface, 'pointermove', 1, 460, 250)
      expect(debug().drawPreview).not.toBeNull()
      await finger(surface, 'pointerdown', 2, 500, 300)
      expect(debug().drawPreview).toBeNull()
      await finger(surface, 'pointerup', 2, 500, 300)
      const after = { ...vp() }
      await finger(surface, 'pointermove', 1, 480, 300)
      vi.advanceTimersByTime(600)
      await tick()
      await finger(surface, 'pointerup', 1, 480, 300)
      expect(vp()).toEqual(after)
      expect(oncreate).not.toHaveBeenCalled()
      expect(screen.queryByRole('menu')).toBeNull()
      await fireEvent.click(screen.getByRole('button', { name: 'Selection' }))
      await finger(surface, 'pointerdown', 3, 150, 130)
      await finger(surface, 'pointerdown', 4, 250, 130)
      vi.advanceTimersByTime(600)
      await tick()
      expect(screen.queryByRole('menu')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
  it('puts back a box a first finger was already dragging when a second lands', async () => {
    const { surface, debug, onchange } = setup()
    await finger(surface, 'pointerdown', 1, 150, 130, true)
    await finger(surface, 'pointermove', 1, 180, 130)
    await nextFrame()
    expect(100 + (debug().moveOffset?.dx ?? 0)).toBe(130)
    await finger(surface, 'pointerdown', 2, 300, 300)
    expect(100 + (debug().moveOffset?.dx ?? 0)).toBe(100)
    await finger(surface, 'pointerup', 2, 300, 300)
    await finger(surface, 'pointerup', 1, 180, 130)
    expect(onchange).not.toHaveBeenCalled()
  })
  it('keeps two fingers scrolling when a third lifts or is cancelled, and forgets a lost finger', async () => {
    const { surface, vp, onchange } = setup()
    await finger(surface, 'pointerdown', 1, 50, 300, true)
    await finger(surface, 'pointerdown', 2, 150, 300)
    await finger(surface, 'pointerdown', 3, 250, 300)
    await finger(surface, 'pointercancel', 3, 250, 300)
    await finger(surface, 'pointermove', 2, 150, 340)
    await finger(surface, 'pointermove', 1, 50, 340)
    await nextFrame()
    expect(vp()).toEqual({ x: 0, y: 40, zoom: 1 })
    await finger(surface, 'pointerup', 1, 50, 340)
    await finger(surface, 'pointerdown', 4, 150, 170, true)
    await finger(surface, 'pointermove', 4, 170, 170)
    await finger(surface, 'pointerup', 4, 170, 170)
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: first, values: { x: 120, y: 100 } },
    ])
  })
  it('nudges the selection with the arrow keys and stores it after a pause', async () => {
    vi.useFakeTimers()
    try {
      const { pointer, surface, onchange } = setup()
      await pointer('pointerdown', 150, 130)
      await pointer('pointerup', 150, 130)
      await fireEvent.keyDown(surface, { key: 'ArrowRight' })
      await fireEvent.keyDown(surface, { key: 'ArrowDown', shiftKey: true })
      expect(onchange).not.toHaveBeenCalled()
      vi.advanceTimersByTime(400)
      expect(onchange).toHaveBeenCalledTimes(1)
      expect(onchange).toHaveBeenCalledWith([
        { id: first, values: { x: 101, y: 110 } },
      ])
    } finally {
      vi.useRealTimers()
    }
  })
  it('lets a reader look and select but not change anything', async () => {
    const {
      pointer,
      surface,
      container,
      onchange,
      onremove,
      oncreate,
      onlink,
      selectedIds,
    } = setup({ canWrite: false })
    expect(screen.queryByRole('button', { name: 'Rectangle' })).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Hand (panning tool)' }),
    ).toBeTruthy()
    await pointer('pointerdown', 150, 130)
    await pointer('pointermove', 200, 160)
    await pointer('pointerup', 200, 160)
    expect(selectedIds()).toEqual([first])
    expect(container.querySelector('[data-canvas-handle]')).toBeNull()
    await pointer('contextmenu', 150, 130, { button: 2 })
    expect(screen.queryByRole('menu')).toBeNull()
    await fireEvent.keyDown(surface, { key: 'Delete' })
    await fireEvent.keyDown(surface, { key: 'r' })
    await fireEvent.keyDown(surface, { key: '7' })
    await fireEvent(
      surface,
      new MouseEvent('dblclick', { bubbles: true, clientX: 20, clientY: 300 }),
    )
    expect(onchange).not.toHaveBeenCalled()
    expect(onremove).not.toHaveBeenCalled()
    expect(oncreate).not.toHaveBeenCalled()
    expect(onlink).not.toHaveBeenCalled()
  })
  it('does not move an object whose position it cannot write', async () => {
    const { drag, onchange } = setup({
      objects: [shape(first, { locked: ['x', 'y'] })],
    })
    await drag([150, 130], [220, 190])
    expect(onchange).not.toHaveBeenCalled()
  })
  it('pans with the hand tool and zooms with the buttons', async () => {
    const { drag, vp, onchange } = setup()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Hand (panning tool)' }),
    )
    await drag([150, 130], [180, 170])
    expect(vp()).toEqual({ x: 30, y: 40, zoom: 1 })
    expect(onchange).not.toHaveBeenCalled()
    await fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(
      screen.getByRole('button', { name: 'Reset zoom' }).textContent?.trim(),
    ).toBe('110%')
    await fireEvent.click(screen.getByRole('button', { name: 'Reset zoom' }))
    expect(vp().zoom).toBe(1)
  })
  it('zooms with Ctrl and the wheel about the centre of the view, not the pointer', async () => {
    const { vp, surface } = setup()
    surface.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 400, height: 300 }) as DOMRect
    await fireEvent.wheel(surface, {
      deltaY: -200,
      ctrlKey: true,
      clientX: 30,
      clientY: 40,
    })
    const zoom = Math.exp(0.3)
    const current = vp()
    expect(current.zoom).toBeCloseTo(zoom)
    expect(current.x).toBeCloseTo(200 - 200 * zoom)
    expect(current.y).toBeCloseTo(150 - 150 * zoom)
  })
  it('keeps the centre of the view in place when the view changes size', async () => {
    const observers: Array<() => void> = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          observers.push(callback)
        }
        observe() {}
        disconnect() {}
      },
    )
    try {
      const { vp, surface } = setup()
      const resize = (width: number, height: number) => {
        Object.defineProperty(surface, 'clientWidth', {
          configurable: true,
          value: width,
        })
        Object.defineProperty(surface, 'clientHeight', {
          configurable: true,
          value: height,
        })
        for (const observer of observers) observer()
      }
      const world = () => {
        const current = vp()
        return [current.x, current.y, current.zoom] as const
      }
      resize(400, 300)
      await tick()
      const [x0, y0, z0] = world()
      expect(z0).toBe(1)
      resize(800, 500)
      await tick()
      expect(world()).toEqual([x0 + 200, y0 + 100, 1])
      resize(400, 300)
      await tick()
      expect(world()).toEqual([x0, y0, 1])
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('zooms with the wheel alone only while it fills the window', async () => {
    const { container, surface } = setup()
    const zoom = () =>
      screen.getByRole('button', { name: 'Reset zoom' }).textContent?.trim()
    await fireEvent.wheel(surface, { deltaY: -200 })
    expect(zoom()).toBe('100%')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Expand canvas to full screen' }),
    )
    await fireEvent.wheel(surface, { deltaY: -200 })
    expect(zoom()).toBe('135%')
    expect(container.querySelector('.canvas-root.expanded')).not.toBeNull()
  })
  it('expands to fill the window and comes back', async () => {
    const { container, surface } = setup()
    const root = container.querySelector('.canvas-root')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Expand canvas to full screen' }),
    )
    expect(root?.classList.contains('expanded')).toBe(true)
    expect(screen.queryByRole('separator')).toBeNull()
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(root?.classList.contains('expanded')).toBe(false)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Expand canvas to full screen' }),
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Exit full screen' }),
    )
    expect(root?.classList.contains('expanded')).toBe(false)
  })
  it('reports the pointer in canvas coordinates and draws other people there', async () => {
    const { pointer, onpointer, debug, surface } = setup({
      pointers: [{ clientId: 7, name: 'Bea', color: '#e03131', x: 240, y: 90 }],
    })
    await pointer('pointermove', 120, 80)
    await nextFrame()
    expect(onpointer).toHaveBeenLastCalledWith({ x: 120, y: 80 })
    await fireEvent(surface, new MouseEvent('pointerleave'))
    expect(onpointer).toHaveBeenLastCalledWith(null)
    const remote = debug().remotePointers.find((p) => p.name === 'Bea')
    expect(remote).toMatchObject({ x: 240, y: 90, name: 'Bea' })
    expect(remote?.avatar).toBeUndefined()
  })
  it('draws the picture of a person whose pointer carries one', () => {
    const { debug } = setup({
      pointers: [
        {
          clientId: 7,
          name: 'Bea Arthur',
          color: '#e03131',
          avatar: 'https://images.example.test/bea.png',
          x: 240,
          y: 90,
        },
      ],
    })
    const remote = debug().remotePointers.find((p) => p.name === 'Bea Arthur')
    expect(remote?.avatar).toBe('https://images.example.test/bea.png')
    expect(remote?.name).toBe('Bea Arthur')
  })
  it('reports the selection as it changes and clears it when the canvas goes', async () => {
    const { pointer, onselection, unmount } = setup()
    expect(onselection).not.toHaveBeenCalled()
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    expect(onselection).toHaveBeenLastCalledWith([first])
    await pointer('pointerdown', 350, 130, { shiftKey: true })
    await pointer('pointerup', 350, 130, { shiftKey: true })
    expect(onselection).toHaveBeenLastCalledWith([first, second])
    await pointer('pointerdown', 600, 380)
    await pointer('pointerup', 600, 380)
    expect(onselection).toHaveBeenLastCalledWith([])
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    const calls = onselection.mock.calls.length
    unmount()
    expect(onselection).toHaveBeenCalledTimes(calls + 1)
    expect(onselection).toHaveBeenLastCalledWith([])
  })
  it('reports one or several selected objects, in selection order, to name them in the address', async () => {
    const { pointer, onselection } = setup()
    await pointer('pointerdown', 350, 130)
    await pointer('pointerup', 350, 130)
    expect(onselection).toHaveBeenLastCalledWith([second])
    await pointer('pointerdown', 150, 130, { shiftKey: true })
    await pointer('pointerup', 150, 130, { shiftKey: true })
    expect(onselection).toHaveBeenLastCalledWith([second, first])
    await pointer('pointerdown', 600, 380)
    await pointer('pointerup', 600, 380)
    expect(onselection).toHaveBeenLastCalledWith([])
  })
  it('centres the view on a linked selection, zooming out to fit but never in, and focuses the canvas', async () => {
    const width = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(800)
    const height = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(400)
    const missing = canvasObjectId('0190a000-0000-7000-8000-00000000d0ff')
    try {
      const small = setup({
        selectRequest: { ids: [second, first], key: 1, reveal: true },
      })
      await tick()
      expect(small.onselection).toHaveBeenLastCalledWith([first, second])
      expect(small.vp()).toEqual({ x: 150, y: 70, zoom: 1 })
      expect(document.activeElement).toBe(small.surface)
      small.unmount()
      const wide = setup({
        objects: [shape(first, { x: 0, y: 0, width: 1472, height: 100 })],
        selectRequest: { ids: [first, missing], key: 1, reveal: true },
      })
      await tick()
      expect(wide.onselection).toHaveBeenLastCalledWith([first])
      expect(wide.vp()).toEqual({ x: 32, y: 175, zoom: 0.5 })
      expect(document.activeElement).toBe(wide.surface)
      wide.unmount()
      const waiting = setup({
        loading: true,
        selectRequest: { ids: [first, missing], key: 1, reveal: true },
      })
      await tick()
      expect(waiting.onselection).not.toHaveBeenCalled()
      expect(waiting.vp()).toEqual({ x: 0, y: 0, zoom: 1 })
      await waiting.rerender({
        loading: false,
        objects: [shape(first), shape(missing, { x: 300 })],
      })
      await tick()
      expect(waiting.onselection).toHaveBeenLastCalledWith([first, missing])
      expect(document.activeElement).toBe(waiting.surface)
      waiting.unmount()
      const nested = setup({
        objects: [shape(first, { x: 1000, y: 600, width: 200, height: 100 })],
        selectRequest: {
          ids: [first],
          key: 2,
          reveal: true,
          select: false,
          focusSurface: false,
        },
      })
      await tick()
      expect(nested.onselection).not.toHaveBeenCalled()
      expect(nested.vp()).toEqual({ x: -700, y: -450, zoom: 1 })
      expect(document.activeElement).not.toBe(nested.surface)
      nested.unmount()
      const arrowId = canvasObjectId('0190a000-0000-7000-8000-00000000d0aa')
      const arrowReveal = setup({
        objects: [
          shape(first, { x: 500, y: 300, width: 100, height: 100 }),
          shape(second, { x: 900, y: 500, width: 100, height: 100 }),
          shape(arrowId, {
            shape: 'arrow',
            x: 0,
            y: 0,
            width: 100,
            height: 60,
            start: first,
            end: second,
          }),
        ],
        selectRequest: {
          ids: [arrowId],
          key: 3,
          reveal: true,
        },
      })
      await tick()
      expect(arrowReveal.onselection).toHaveBeenLastCalledWith([arrowId])
      expect(arrowReveal.vp().x).toBeLessThan(-200)
      expect(arrowReveal.vp().y).toBeLessThan(-100)
      arrowReveal.unmount()
    } finally {
      width.mockRestore()
      height.mockRestore()
    }
  })
  it('outlines what other people have selected in their colours', async () => {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d009')
    const { debug } = setup({
      objects: [
        shape(first),
        shape(second, { x: 300, y: 100 }),
        shape(arrow, { shape: 'arrow', start: first, end: second }),
      ],
      selections: [
        { clientId: 7, name: 'Bea', color: '#e03131', ids: [first, arrow] },
        { clientId: 8, name: 'Cal', color: '#1971c2', ids: [first] },
      ],
    })
    const frames = debug().remoteFrames
    expect(frames.map((frame) => frame.key)).toEqual([
      `7:${first}`,
      `7:${arrow}`,
      `8:${first}`,
    ])
    const [box, line, outer] = frames
    expect(box?.color).toBe('#e03131')
    expect([box?.x, box?.y, box?.width]).toEqual([100, 100, 100])
    expect([line?.x, line?.y, line?.width]).toEqual([200, 130, 100])
    expect(box?.ring).toBe(0)
    expect(outer?.ring).toBe(1)
    expect(outer?.color).toBe('#1971c2')
    expect(box?.name).toBe('Bea')
    expect(line?.name).toBeNull()
    expect(outer?.name).toBe('Cal')
  })
  it('publishes its view and follows a picked person until told otherwise', async () => {
    const width = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(800)
    const height = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(400)
    try {
      const bea = { clientId: 7, name: 'Bea', color: '#e03131' }
      const { onview, container, surface, rerender, vp } = setup({
        people: [bea],
        views: [{ ...bea, x: 500, y: 300, zoom: 2 }],
      })
      await vi.waitFor(() =>
        expect(onview).toHaveBeenLastCalledWith(
          expect.objectContaining({ zoom: 1 }),
        ),
      )
      await fireEvent.click(
        screen.getByRole('button', { name: 'Expand canvas to full screen' }),
      )
      const follow = () => screen.getByRole('button', { name: 'Follow Bea' })
      const stop = () =>
        screen.getByRole('button', { name: 'Stop following Bea' })
      const label = () => screen.queryByRole('status')
      await fireEvent.click(follow())
      expect(vp()).toEqual({ x: -600, y: -400, zoom: 2 })
      expect(label()?.textContent?.trim()).toBe('Following Bea')
      expect(container.querySelector('.canvas-root.following')).toBeTruthy()
      await rerender({ views: [{ ...bea, x: 600, y: 300, zoom: 2 }] })
      expect(vp()).toEqual({ x: -800, y: -400, zoom: 2 })
      await fireEvent.wheel(surface, { deltaY: 100 })
      expect(label()).toBeNull()
      await rerender({ views: [{ ...bea, x: 100, y: 100, zoom: 1 }] })
      expect(vp()).not.toEqual({ x: 300, y: 100, zoom: 1 })
      await fireEvent.click(follow())
      expect(vp()).toEqual({ x: 300, y: 100, zoom: 1 })
      await fireEvent.click(stop())
      expect(label()).toBeNull()
      await fireEvent.click(follow())
      await fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
      expect(label()).toBeNull()
      await fireEvent.click(follow())
      expect(label()).toBeTruthy()
      await rerender({ views: [] })
      expect(label()).toBeNull()
      await fireEvent.click(follow())
      expect(label()).toBeNull()
    } finally {
      width.mockRestore()
      height.mockRestore()
    }
  })
  it('shows the people on the page while it fills the window', async () => {
    setup({
      people: [{ clientId: 7, name: 'Bea', color: '#e03131' }],
    })
    const avatar = () => screen.queryByRole('button', { name: 'Follow Bea' })
    expect(avatar()).toBeNull()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Expand canvas to full screen' }),
    )
    expect(avatar()).toBeTruthy()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Exit full screen' }),
    )
    expect(avatar()).toBeNull()
  })
  it('opens the link form for a property and for a new object from a page', async () => {
    const { properties, onlink, onunlink } = setup({
      objects: [
        shape(first, { links: { text: { $ref: page, property: 'title' } } }),
      ],
      linkLabel: () => 'Roadmap · Title',
    })
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add an object from a page' }),
    )
    expect(onlink).toHaveBeenLastCalledWith(
      null,
      'text',
      expect.stringContaining('data-canvas-add-page'),
      expect.objectContaining({ x: expect.any(Number) }),
      expect.objectContaining({ fill: 'red' }),
    )
    await properties(150, 130, 'Card')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Link Stroke to a page property' }),
    )
    expect(onlink).toHaveBeenLastCalledWith(
      first,
      'stroke',
      expect.stringContaining('data-canvas-link="stroke"'),
      expect.anything(),
    )
    await fireEvent.click(screen.getByRole('tab', { name: 'Text' }))
    const dataValue = document.querySelector<HTMLElement>(
      '.canvas-data-row.linked .canvas-data-value',
    )
    expect(dataValue?.textContent).toBe('Roadmap · Title')
    expect(dataValue?.getAttribute('title')).toBe('Roadmap · Title')
    expect(dataValue?.querySelector('.canvas-data-page')?.textContent).toBe(
      'Roadmap',
    )
    expect(dataValue?.querySelector('.canvas-data-prop')?.textContent).toBe(
      ' · Title',
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Unlink Text' }))
    expect(onunlink).toHaveBeenCalledWith(first, 'text')
  })
  it('asks for an object from a page in the next style on the least used colour', async () => {
    const nextStyle: CanvasStyle = {
      stroke: 'blue',
      fill: 'yellow',
      text_color: 'ink',
      font_size: 'm',
      stroke_width: 4,
      stroke_style: 'dashed',
      arrow_style: 'elbow',
      corner: 'sharp',
      text_align: 'left',
      text_valign: 'top',
    }
    const { onlink } = setup({
      objects: [
        shape(first, { fill: 'red' }),
        shape(second, { x: 300, fill: 'purple' }),
      ],
      nextStyle,
    })
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add an object from a page' }),
    )
    expect(onlink).toHaveBeenLastCalledWith(
      null,
      'text',
      expect.any(String),
      expect.anything(),
      { ...nextStyle, fill: 'pink' },
    )
  })
  it('groups the selection, selects a group as one, and ungroups it', async () => {
    const third = canvasObjectId('0190a000-0000-7000-8000-00000000d00a')
    const { pointer, menu, surface, onchange, onlayer, selectedIds, rerender } =
      setup()
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await fireEvent.keyDown(surface, { key: 'g', ctrlKey: true })
    const [changes] = onchange.mock.calls.at(-1) ?? []
    const group = changes[0].values.group
    expect(typeof group).toBe('string')
    expect(changes).toEqual([
      { id: first, values: { group } },
      { id: second, values: { group } },
    ])
    await rerender({
      objects: [
        shape(first, { group }),
        shape(second, { x: 300, y: 100, group }),
        shape(third, { x: 100, y: 250 }),
      ],
    })
    await pointer('pointerdown', 20, 400)
    await pointer('pointerup', 20, 400)
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    expect(selectedIds()).toEqual([first, second])
    await pointer('pointerdown', 150, 280)
    await pointer('pointerup', 150, 280)
    await pointer('pointerdown', 350, 130, { shiftKey: true })
    expect(selectedIds()).toEqual([third, first, second])
    await pointer('pointerdown', 20, 400)
    await pointer('pointerup', 20, 400)
    await menu(350, 130)
    await fireEvent.click(
      screen.getByRole('menuitem', { name: 'Bring forward' }),
    )
    expect(onlayer).toHaveBeenLastCalledWith([first, second], 'forward')
    await pointer('pointerdown', 150, 280)
    await pointer('pointerup', 150, 280)
    await pointer('pointerdown', 350, 130, { shiftKey: true })
    await menu(150, 130)
    expect(screen.getByRole('menuitem', { name: /^Group/ })).toBeTruthy()
    await fireEvent.click(screen.getByRole('menuitem', { name: /Ungroup/ }))
    expect(onchange).toHaveBeenLastCalledWith([
      { id: first, values: { group: null } },
      { id: second, values: { group: null } },
    ])
  })
  it('leaves the canvas with the arrow keys when nothing is selected', async () => {
    const { surface, onexit } = setup()
    await fireEvent.keyDown(surface, { key: 'ArrowUp' })
    expect(onexit).toHaveBeenLastCalledWith(-1)
    await fireEvent.keyDown(surface, { key: 'ArrowDown' })
    expect(onexit).toHaveBeenLastCalledWith(1)
  })
  it('takes part in outer page caret moves and enters the canvas on Enter', async () => {
    const onblockend = vi.fn(() => true)
    const { container, surface, pointer, onexit } = setup({ onblockend })
    const root = container.querySelector('.canvas-root') as HTMLElement
    expect(root.hasAttribute('data-canvas-entered')).toBe(false)
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    expect(onblockend).toHaveBeenCalledTimes(1)
    await fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    expect(onexit).toHaveBeenLastCalledWith(-1, true)
    onexit.mockReturnValueOnce(false)
    await fireEvent.keyDown(surface, { key: 'ArrowDown' })
    expect(onexit).toHaveBeenLastCalledWith(1)
    expect(onblockend).toHaveBeenCalledTimes(2)
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    onexit.mockClear()
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    await fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    expect(onblockend).toHaveBeenCalledTimes(2)
    expect(onexit).not.toHaveBeenCalled()
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(false)
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    onexit.mockClear()
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    await fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(onblockend).toHaveBeenCalledTimes(2)
    expect(onexit).not.toHaveBeenCalled()
  })
  it('lets a reader navigate around, enter, pan with arrows, and exit with Escape', async () => {
    const onblockend = vi.fn(() => false)
    const { container, surface, onexit, oncreate, onchange, vp } = setup({
      canWrite: false,
      onblockend,
    })
    const root = container.querySelector('.canvas-root') as HTMLElement
    const right = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true,
      cancelable: true,
    })
    surface.dispatchEvent(right)
    expect(onblockend).toHaveBeenCalledTimes(1)
    expect(right.defaultPrevented).toBe(true)
    await fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    expect(onexit).toHaveBeenLastCalledWith(-1, true)
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(oncreate).not.toHaveBeenCalled()
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    const translateOf = (): [number, number] => [vp().x, vp().y]
    onexit.mockClear()
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    expect(translateOf()).toEqual([-40, 0])
    await fireEvent.keyDown(surface, { key: 'ArrowDown', shiftKey: true })
    expect(translateOf()).toEqual([-40, -120])
    await fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    expect(translateOf()).toEqual([0, -120])
    await fireEvent.keyDown(surface, { key: 'ArrowUp' })
    expect(translateOf()).toEqual([0, -80])
    expect(onexit).not.toHaveBeenCalled()
    expect(onchange).not.toHaveBeenCalled()
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    expect(translateOf()).toEqual([-40, -80])
    expect(onchange).not.toHaveBeenCalled()
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(false)
    await fireEvent.keyDown(surface, { key: 'ArrowUp' })
    expect(onexit).toHaveBeenCalledWith(-1)
  })
  it('unwinds tool, selection, fullscreen, and entered state in order and clears on focusout', async () => {
    const { container, surface, pointer, onexit, vp, debug } = setup()
    const root = container.querySelector('.canvas-root') as HTMLElement
    await pointer('pointerdown', 20, 400)
    await pointer('pointerup', 20, 400)
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    await fireEvent.keyDown(surface, { key: 'ArrowDown' })
    expect(vp()).toMatchObject({ x: 0, y: -40 })
    expect(onexit).not.toHaveBeenCalled()
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await fireEvent.keyDown(surface, { key: 'r' })
    await fireEvent.click(
      screen.getByRole('button', { name: 'Expand canvas to full screen' }),
    )
    expect(root.classList.contains('expanded')).toBe(true)
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(
      screen
        .getByRole('button', { name: 'Selection' })
        .getAttribute('aria-pressed'),
    ).toBe('true')
    expect(root.classList.contains('expanded')).toBe(true)
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(root.classList.contains('expanded')).toBe(false)
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' })
    zoomIn.focus()
    await fireEvent.keyDown(zoomIn, { key: 'Escape' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(false)
    expect(document.activeElement).toBe(surface)
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    expect(debug().selectionBounds).not.toBeNull()
    await fireEvent.focusOut(surface, { relatedTarget: zoomIn })
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    expect(debug().selectionBounds).not.toBeNull()
    await fireEvent.focusOut(surface, { relatedTarget: document.body })
    expect(root.hasAttribute('data-canvas-entered')).toBe(false)
    expect(debug().selectionBounds).toBeNull()
  })
  it('leaves Alt+ArrowUp/Down unhandled on outer and entered canvases without exiting, panning, or nudging', async () => {
    const { container, surface, pointer, onexit, onchange, vp } = setup()
    const root = container.querySelector('.canvas-root') as HTMLElement
    surface.focus()
    expect(root.hasAttribute('data-canvas-entered')).toBe(false)
    const outerUp = new KeyboardEvent('keydown', {
      key: 'ArrowUp',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    surface.dispatchEvent(outerUp)
    expect(outerUp.defaultPrevented).toBe(false)
    expect(onexit).not.toHaveBeenCalled()
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    const beforeVp = { ...vp() }
    const enteredDown = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    surface.dispatchEvent(enteredDown)
    expect(enteredDown.defaultPrevented).toBe(false)
    expect(vp()).toEqual(beforeVp)
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    const nudgeUp = new KeyboardEvent('keydown', {
      key: 'ArrowUp',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    surface.dispatchEvent(nudgeUp)
    expect(nudgeUp.defaultPrevented).toBe(false)
    expect(onchange).not.toHaveBeenCalled()
  })
  it('selects everything with Ctrl+A', async () => {
    const { surface, selectedIds } = setup()
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    expect(selectedIds()).toEqual([first, second])
  })
  it('stores a pending arrow-key move before another gesture starts', async () => {
    const { pointer, surface, onchange } = setup()
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    await pointer('pointerdown', 20, 300)
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { x: 101, y: 100 } },
    ])
  })
})

const blockId = canvasObjectId('0190a000-0000-7000-8000-00000000d005')
const CHECKLIST: CanvasBlockValue = { type: 'checklist' }

function blockObject(
  id: CanvasObjectId,
  values: Partial<CanvasObject> = {},
): CanvasObject {
  return shape(id, {
    shape: 'block',
    x: 100,
    y: 100,
    width: 300,
    height: 200,
    text: '',
    block: CHECKLIST,
    ...values,
  })
}

function embeds() {
  const contexts = new Map<string, () => CanvasEmbedContext>()
  const blockContent = createRawSnippet<[CanvasEmbedContext]>((context) => ({
    render: () => {
      const drawn = context()
      return `<div class="test-embed" data-object="${drawn.objectId}" data-kind="${drawn.block.type}" data-can-write="${drawn.canWrite}" data-in-view="${drawn.inView}" data-size="${drawn.width}x${drawn.height}"><button type="button">Cell</button><input aria-label="Entry"></div>`
    },
    setup: () => {
      contexts.set(context().objectId, context)
    },
  }))
  return { blockContent, context: (id: CanvasObjectId) => contexts.get(id)?.() }
}

function transfer(data: { files?: File[]; text?: string; html?: string }) {
  return {
    files: data.files ?? [],
    items: [],
    types: [
      ...(data.files?.length ? ['Files'] : []),
      ...(data.text ? ['text/plain'] : []),
    ],
    getData: (type: string) =>
      type === 'text/plain'
        ? (data.text ?? '')
        : type === 'text/html'
          ? (data.html ?? '')
          : '',
  }
}

async function paste(
  target: Element,
  data: { files?: File[]; text?: string; html?: string },
): Promise<Event> {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: transfer(data) })
  await fireEvent(target, event)
  return event
}

async function dragFiles(
  type: 'dragover' | 'drop',
  target: Element,
  x: number,
  y: number,
  files: File[],
): Promise<Event> {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
  })
  Object.defineProperty(event, 'dataTransfer', { value: transfer({ files }) })
  await fireEvent(target, event)
  return event
}

const png = new File(['png'], 'plan.png', { type: 'image/png' })

function setupBlocks(props: Record<string, unknown> = {}) {
  const content = embeds()
  const view = setup({
    objects: [blockObject(blockId), shape(second, { x: 500, y: 100 })],
    blockContent: content.blockContent,
    ...props,
  })
  view.surface.getBoundingClientRect = () => new DOMRect(0, 0, 800, 420)
  const frame = () =>
    view.container.querySelector<HTMLElement>(
      `[data-canvas-object="${blockId}"]`,
    )
  const embed = () => {
    const node = view.container.querySelector<HTMLElement>(
      `.test-embed[data-object="${blockId}"]`,
    )
    if (!node) throw new Error('no block content')
    return node
  }

  const inContent = async (type: string, x: number, y: number, init = {}) => {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      button: 0,
      ...init,
    })
    await fireEvent(embed().querySelector('button') as HTMLElement, event)
    return event
  }
  const insert = () =>
    within(view.container).getByRole('button', { name: 'Insert' })

  const editRectangle = async () => {
    await fireEvent(
      view.surface,
      new MouseEvent('dblclick', { bubbles: true, clientX: 550, clientY: 130 }),
    )
    const editor = view.container.querySelector<HTMLTextAreaElement>(
      '.canvas-text-editor',
    )
    if (!editor) throw new Error('no text editor')
    return editor
  }
  return { ...view, ...content, frame, embed, inContent, insert, editRectangle }
}

describe('block objects', () => {
  it('draws a frame with a top bar and the content filling the rest', async () => {
    const { frame, embed, context, rerender } = setupBlocks()
    expect(frame()?.classList.contains('canvas-block-object')).toBe(true)
    expect(frame()?.dataset).toMatchObject({
      shape: 'block',
      block: 'checklist',
    })
    expect(frame()?.getAttribute('role')).toBe('group')
    expect(frame()?.style.width).toBe('300px')
    expect(frame()?.style.height).toBe('200px')
    const bar = frame()?.querySelector('[data-canvas-block-bar]')
    expect(bar?.querySelector('.canvas-block-icon svg')).not.toBeNull()
    expect(bar?.querySelector('.canvas-block-title')?.textContent).toBe(
      'Checklist',
    )
    const content = frame()?.querySelector(
      `[data-canvas-block-content="${blockId}"]`,
    )
    expect(content?.contains(embed())).toBe(true)
    expect(bar?.contains(embed())).toBe(false)
    expect(embed().dataset).toMatchObject({
      kind: 'checklist',
      canWrite: 'true',
      inView: 'false',
      size: '300x172',
    })
    expect(context(blockId)).toMatchObject({
      objectId: blockId,
      block: CHECKLIST,
      text: '',
      canWrite: true,
      inView: false,
      width: 300,
      height: 172,
      zoom: 1,
      selected: false,
    })
    await rerender({ objects: [blockObject(blockId, { text: 'Groceries' })] })
    expect(frame()?.querySelector('.canvas-block-title')?.textContent).toBe(
      'Groceries',
    )
    expect(screen.getByRole('group', { name: 'Checklist: Groceries' })).toBe(
      frame(),
    )
  })
  it('draws an object whose block value is missing as a rectangle', () => {
    const { frame, container, debug } = setupBlocks({
      objects: [blockObject(blockId, { block: null, text: 'Lost' })],
    })
    expect(frame()).toBeNull()
    expect(container.querySelector('.test-embed')).toBeNull()
    expect(debug().liveBlockIds.has(blockId)).toBe(false)
    const shownObj = debug().shown.find((o) => o.id === blockId)
    expect(shownObj?.block).toBeNull()
    expect(shownObj?.text).toBe('Lost')
  })
  it('selects and moves a block object from its top bar', async () => {
    const { pointer, selectedIds, onchange, frame, context, surface } =
      setupBlocks()
    surface.setPointerCapture = vi.fn()
    await pointer('pointerdown', 150, 110)
    expect(selectedIds()).toEqual([blockId])
    expect(context(blockId)?.selected).toBe(true)
    expect(surface.setPointerCapture).toHaveBeenCalled()
    await pointer('pointermove', 190, 140)
    await nextFrame()
    expect(visualLeft(frame())).toBe('140px')
    expect(frame()?.style.transform).toBe('translate3d(40px, 30px, 0px)')
    expect(onchange).not.toHaveBeenCalled()
    await pointer('pointerup', 190, 140)
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: blockId, values: { x: 140, y: 130 } },
    ])
  })
  it('leaves a press, double click, and right click in the content to the block', async () => {
    const {
      pointer,
      inContent,
      selectedIds,
      onchange,
      oncreate,
      surface,
      frame,
      container,
    } = setupBlocks()
    surface.setPointerCapture = vi.fn()
    const world = () =>
      container.querySelector<HTMLElement>('.canvas-world')?.style.transform
    const before = world()
    const press = await inContent('pointerdown', 150, 200)
    expect(press.defaultPrevented).toBe(false)
    expect(selectedIds()).toEqual([])
    expect(surface.setPointerCapture).not.toHaveBeenCalled()
    await pointer('pointermove', 220, 260)
    await pointer('pointerup', 220, 260)
    expect(frame()?.style.left).toBe('100px')
    expect(world()).toBe(before)
    expect(onchange).not.toHaveBeenCalled()
    await inContent('dblclick', 150, 200)
    expect(container.querySelector('.canvas-text-editor')).toBeNull()
    expect(oncreate).not.toHaveBeenCalled()
    const right = await inContent('contextmenu', 150, 200, { button: 2 })
    expect(right.defaultPrevented).toBe(false)
    expect(screen.queryByRole('menuitem', { name: 'Properties…' })).toBeNull()
    expect(selectedIds()).toEqual([])
  })
  it('edits the title and opens the menu from the top bar', async () => {
    const { surface, container, menu, onchange } = setupBlocks()
    await fireEvent(
      surface,
      new MouseEvent('dblclick', { bubbles: true, clientX: 150, clientY: 110 }),
    )
    const editor = container.querySelector<HTMLTextAreaElement>(
      '.canvas-block-title-editor',
    )
    if (!editor) throw new Error('no title editor')
    expect(editor.value).toBe('')
    await fireEvent.input(editor, { target: { value: 'Groceries' } })
    await fireEvent.keyDown(editor, { key: 'Enter' })
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: blockId, values: { text: 'Groceries' } },
    ])
    expect(container.querySelector('.canvas-block-title-editor')).toBeNull()
    await menu(150, 110)
    expect(screen.getByRole('menuitem', { name: 'Properties…' })).toBeTruthy()
  })

  const listObject = (title = '') =>
    blockObject(blockId, {
      block: { type: 'list' },
      text: 'alpha',
      textValue: { type: 'list', item_type: 'string', value: ['alpha'] },
      title,
    })
  const titleEditor = (container: HTMLElement) =>
    container.querySelector<HTMLTextAreaElement>('.canvas-block-title-editor')
  const doubleClickBar = (surface: HTMLElement) =>
    fireEvent(
      surface,
      new MouseEvent('dblclick', { bubbles: true, clientX: 150, clientY: 110 }),
    )
  it('renames a list object from its top bar, apart from its value', async () => {
    const onrename = vi.fn()
    const { surface, container, onchange, frame, rerender, pointer, embed } =
      setupBlocks({ onrename, objects: [listObject()] })
    expect(frame()?.querySelector('.canvas-block-title')?.textContent).toBe(
      'List',
    )
    await doubleClickBar(surface)
    const editor = titleEditor(container)
    if (!editor) throw new Error('no title editor')
    expect(editor.value).toBe('')
    expect(document.activeElement).toBe(editor)
    await fireEvent.input(editor, { target: { value: 'Tags' } })
    await fireEvent.keyDown(editor, { key: 'Enter' })
    expect(onrename).toHaveBeenCalledExactlyOnceWith(blockId, 'Tags')
    expect(onchange).not.toHaveBeenCalled()
    expect(titleEditor(container)).toBeNull()
    expect(document.activeElement).toBe(surface)
    await rerender({ objects: [listObject('Tags')] })
    expect(frame()?.querySelector('.canvas-block-title')?.textContent).toBe(
      'Tags',
    )
    await pointer('pointerdown', 150, 110)
    await pointer('pointerup', 150, 110)
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(titleEditor(container)).toBeNull()
    expect(document.activeElement).toBe(embed().querySelector('button'))
  })
  it('renames a table object from its menu, in its text', async () => {
    const table: CanvasBlockValue = {
      type: 'table',
    }
    const { menu, container, onchange } = setupBlocks({
      objects: [blockObject(blockId, { block: table, text: 'Plan' })],
    })
    await menu(150, 110)
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    expect(screen.queryByRole('menu', { name: 'Object actions' })).toBeNull()
    const editor = titleEditor(container)
    if (!editor) throw new Error('no title editor')
    expect(editor.value).toBe('Plan')
    expect(document.activeElement).toBe(editor)
    await fireEvent.input(editor, { target: { value: 'Roadmap' } })
    await fireEvent.blur(editor)
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: blockId, values: { text: 'Roadmap' } },
    ])
  })
  it('writes nothing for a cancelled or unchanged name', async () => {
    const onrename = vi.fn()
    const { surface, container, menu, onchange } = setupBlocks({
      onrename,
      objects: [listObject('Tags')],
    })
    await doubleClickBar(surface)
    let editor = titleEditor(container)
    if (!editor) throw new Error('no title editor')
    expect(editor.value).toBe('Tags')
    await fireEvent.input(editor, { target: { value: 'Other' } })
    await fireEvent.keyDown(editor, { key: 'Escape' })
    expect(titleEditor(container)).toBeNull()
    expect(document.activeElement).toBe(surface)
    await menu(150, 110)
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    editor = titleEditor(container)
    if (!editor) throw new Error('no title editor')
    await fireEvent.keyDown(editor, { key: 'Enter' })
    expect(onrename).not.toHaveBeenCalled()
    expect(onchange).not.toHaveBeenCalled()
  })
  it('offers no rename to a reader, nor of a list where nothing is renamed', async () => {
    const onrename = vi.fn()
    const reader = setupBlocks({
      onrename,
      canWrite: false,
      objects: [listObject()],
    })
    await doubleClickBar(reader.surface)
    expect(titleEditor(reader.container)).toBeNull()
    await reader.menu(150, 110)
    expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull()
    reader.unmount()
    const view = setupBlocks({ objects: [listObject()] })
    await doubleClickBar(view.surface)
    expect(titleEditor(view.container)).toBeNull()
    await view.menu(150, 110)
    expect(screen.getByRole('menuitem', { name: 'Properties…' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull()
    expect(onrename).not.toHaveBeenCalled()
    expect(reader.onchange).not.toHaveBeenCalled()
  })

  const tabNames = () =>
    screen.getAllByRole('tab').map((tab) => tab.textContent?.trim())
  it('offers a block object its frame style and no text alignment', async () => {
    const { properties, onchange } = setupBlocks()
    await properties(150, 110)
    expect(tabNames()).toEqual(['Card', 'Position'])
    for (const name of [
      'Stroke blue',
      'Background blue',
      'No border',
      'Straight corners',
    ]) {
      expect(screen.getByRole('button', { name })).toBeTruthy()
    }
    await fireEvent.click(
      screen.getByRole('button', { name: 'Background blue' }),
    )
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: blockId, values: { fill: 'blue' } },
    ])
  })
  it('offers one image object its fit, border color, dash, width, and corner controls', async () => {
    const onimagefit = vi.fn()
    const image: CanvasBlockValue = { type: 'image', image: { blob: page } }
    const view = setupBlocks({
      onimagefit,
      objects: [
        blockObject(blockId, {
          block: image,
          stroke: 'ink',
          stroke_width: 2,
          stroke_style: 'none',
          corner: 'sharp',
        }),
      ],
    })
    expect(view.frame()?.classList.contains('frameless')).toBe(true)
    expect(view.frame()?.classList.contains('sharp')).toBe(true)
    expect(view.frame()?.classList.contains('inked')).toBe(false)

    await view.properties(150, 200)
    expect(tabNames()).toEqual(['Image', 'Position'])
    expect(screen.queryByRole('button', { name: 'Background blue' })).toBeNull()
    expect(
      screen.getByRole('button', {
        name: 'Link Stroke to a page property',
      }),
    ).toBeTruthy()
    const fit = screen.getByRole('button', { name: 'Fit image' })
    expect(fit.getAttribute('aria-pressed')).toBe('true')
    expect(
      screen
        .getByRole('button', { name: 'No border' })
        .getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      screen
        .getByRole('button', { name: 'Straight corners' })
        .getAttribute('aria-pressed'),
    ).toBe('true')
    await fireEvent.click(fit)
    expect(onimagefit).not.toHaveBeenCalled()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Fill with image' }),
    )
    expect(onimagefit).toHaveBeenCalledExactlyOnceWith(blockId, 'fill')
    expect(view.onchange).not.toHaveBeenCalled()

    await fireEvent.click(screen.getByRole('button', { name: 'Stroke blue' }))
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { stroke: 'blue', stroke_style: 'solid' } },
    ])
    await fireEvent.click(
      screen.getByRole('button', { name: 'Dashed border' }),
    )
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { stroke_style: 'dashed' } },
    ])
    await fireEvent.click(
      screen.getByRole('button', { name: 'Dotted border' }),
    )
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { stroke_style: 'dotted' } },
    ])
    await fireEvent.click(
      screen.getByRole('button', { name: 'Stroke width 4' }),
    )
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { stroke_width: 4, stroke_style: 'solid' } },
    ])
    await fireEvent.click(
      screen.getByRole('button', { name: 'Rounded corners' }),
    )
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { corner: 'round' } },
    ])

    await view.rerender({
      objects: [
        blockObject(blockId, {
          block: image,
          stroke: 'blue',
          stroke_width: 4,
          stroke_style: 'dashed',
          corner: 'round',
        }),
      ],
    })
    await tick()
    expect(view.frame()?.classList.contains('frameless')).toBe(true)
    expect(view.frame()?.classList.contains('sharp')).toBe(false)
    expect(view.frame()?.classList.contains('inked')).toBe(true)
    expect(view.frame()?.style.getPropertyValue('--block-stroke')).toBe(
      'var(--ink-blue-stroke)',
    )
    expect(view.frame()?.style.getPropertyValue('--block-border-width')).toBe(
      '4px',
    )
    expect(view.frame()?.style.getPropertyValue('--block-border-style')).toBe(
      'dashed',
    )

    await fireEvent.click(screen.getByRole('button', { name: 'Stroke red' }))
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { stroke: 'red' } },
    ])

    await view.rerender({
      objects: [
        blockObject(blockId, {
          block: image,
          stroke: 'ink',
          stroke_width: 2,
          stroke_style: 'solid',
          corner: 'sharp',
        }),
      ],
    })
    await tick()
    expect(view.frame()?.classList.contains('inked')).toBe(true)
    expect(view.frame()?.classList.contains('sharp')).toBe(true)
    expect(view.frame()?.style.getPropertyValue('--block-stroke')).toBe(
      'var(--ink-ink-stroke)',
    )
  })
  it('renders an image block frameless without a header and drags from anywhere on the image', async () => {
    const image: CanvasBlockValue = { type: 'image', image: { blob: page } }
    const view = setupBlocks({
      objects: [blockObject(blockId, { block: image })],
    })
    view.surface.setPointerCapture = vi.fn()
    expect(view.frame()?.classList.contains('frameless')).toBe(true)
    expect(view.frame()?.querySelector('[data-canvas-block-bar]')).toBeNull()
    expect(view.embed().dataset.size).toBe('300x200')
    expect(view.context(blockId)).toMatchObject({ width: 300, height: 200 })

    const button = view.embed().querySelector('button')
    if (!button) throw new Error('expected interactive button inside embed')
    const buttonPress = new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 150,
      clientY: 200,
    })
    await fireEvent(button, buttonPress)
    expect(buttonPress.defaultPrevented).toBe(false)
    expect(view.selectedIds()).toEqual([])
    expect(view.surface.setPointerCapture).not.toHaveBeenCalled()

    const press = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 150,
      clientY: 200,
    })
    await fireEvent(view.embed(), press)
    expect(press.defaultPrevented).toBe(true)
    expect(view.selectedIds()).toEqual([blockId])
    expect(document.activeElement).toBe(view.surface)
    expect(view.surface.setPointerCapture).toHaveBeenCalled()
    await view.pointer('pointermove', 210, 245)
    await nextFrame()
    expect(visualLeft(view.frame())).toBe('160px')
    expect(view.frame()?.style.transform).toBe('translate3d(60px, 45px, 0px)')
    await view.pointer('pointerup', 210, 245)
    expect(view.onchange).toHaveBeenCalledExactlyOnceWith([
      { id: blockId, values: { x: 160, y: 145 } },
    ])

    await fireEvent(
      view.embed(),
      new MouseEvent('dblclick', {
        bubbles: true,
        cancelable: true,
        clientX: 200,
        clientY: 220,
      }),
    )
    expect(view.container.querySelector('.canvas-text-editor')).toBeNull()
    expect(view.oncreate).not.toHaveBeenCalled()

    await view.menu(200, 220)
    expect(screen.getByRole('menuitem', { name: 'Properties…' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull()
  })
  it('resizes a frameless image block from corners and sides and connects it with arrows', async () => {
    const image: CanvasBlockValue = { type: 'image', image: { blob: page } }
    const view = setupBlocks({
      objects: [
        blockObject(blockId, {
          x: 100,
          y: 100,
          width: 300,
          height: 200,
          block: image,
        }),
        shape(second, { x: 500, y: 150, width: 100, height: 80 }),
      ],
    })
    view.surface.setPointerCapture = vi.fn()

    await fireEvent(
      view.embed(),
      new MouseEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 200,
        clientY: 200,
      }),
    )
    await view.pointer('pointerup', 200, 200)
    expect(view.selectedIds()).toEqual([blockId])

    await view.pointer('pointerdown', 404, 304)
    await view.pointer('pointermove', 344, 264)
    await view.pointer('pointerup', 344, 264)
    expect(view.onchange).toHaveBeenLastCalledWith([
      {
        id: blockId,
        values: { x: 100, y: 100, width: 240, height: 160, scale: 0.8 },
      },
    ])

    await view.pointer('pointerdown', 404, 200)
    await view.pointer('pointermove', 354, 200)
    await view.pointer('pointerup', 354, 200)
    expect(view.onchange).toHaveBeenLastCalledWith([
      {
        id: blockId,
        values: { x: 100, y: 100, width: 250, height: 200 },
      },
    ])

    await fireEvent.keyDown(view.surface, { key: 'Escape' })
    expect(view.selectedIds()).toEqual([])

    await view.pointer('pointermove', 400, 200)
    await nextFrame()
    await view.pointer('pointerdown', 400, 200)
    await view.pointer('pointermove', 500, 190)
    await view.pointer('pointerup', 500, 190)
    expect(view.oncreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        shape: 'arrow',
        start: blockId,
        start_anchor: 'e',
        end: second,
        end_anchor: 'w',
      }),
    )

    await fireEvent.keyDown(view.surface, { key: 'a' })
    await view.pointer('pointerdown', 500, 190)
    await view.pointer('pointermove', 400, 200)
    await view.pointer('pointerup', 400, 200)
    expect(view.oncreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        shape: 'arrow',
        start: second,
        start_anchor: 'w',
        end: blockId,
        end_anchor: 'e',
      }),
    )
  })
  it('tightens legacy fit-mode image bounds without move jump, keeps side resize proportional in fit mode, and allows free side crop in fill mode', async () => {
    const square: CanvasBlockValue = {
      type: 'image',
      image: { blob: page, width: 500, height: 500 },
    }
    const view = setupBlocks({
      objects: [
        blockObject(blockId, {
          x: 100,
          y: 100,
          width: 360,
          height: 388,
          block: square,
        }),
      ],
    })
    view.surface.setPointerCapture = vi.fn()

    expect(view.frame()?.style.left).toBe('100px')
    expect(view.frame()?.style.top).toBe('114px')
    expect(view.frame()?.style.width).toBe('360px')
    expect(view.frame()?.style.height).toBe('360px')

    await fireEvent(
      view.embed(),
      new MouseEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 250,
        clientY: 250,
      }),
    )
    expect(view.debug().selectionBounds).toEqual({
      x: 100,
      y: 114,
      width: 360,
      height: 360,
    })
    await view.pointer('pointermove', 290, 270)
    await nextFrame()
    await view.pointer('pointerup', 290, 270)
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 140, y: 120 } },
    ])

    await view.pointer('pointerdown', 464, 294)
    await view.pointer('pointermove', 504, 294)
    await view.pointer('pointerup', 504, 294)
    expect(view.onchange).toHaveBeenLastCalledWith([
      {
        id: blockId,
        values: {
          x: 100,
          y: 94,
          width: 400,
          height: 400,
          scale: 1.1111,
        },
      },
    ])

    await view.properties(250, 250, 'Position')
    const widthInput = screen.getByLabelText('Width') as HTMLInputElement
    widthInput.value = '200'
    await fireEvent.change(widthInput)
    expect(view.onchange).toHaveBeenLastCalledWith([
      {
        id: blockId,
        values: {
          x: 100,
          y: 114,
          width: 200,
          height: 200,
        },
      },
    ])

    await fireEvent.click(
      screen.getByRole('button', { name: 'Close properties' }),
    )

    const filled: CanvasBlockValue = {
      type: 'image',
      image: { blob: page, width: 500, height: 500 },
      fit: 'fill',
    }
    await view.rerender({
      objects: [
        blockObject(blockId, {
          x: 100,
          y: 100,
          width: 360,
          height: 360,
          block: filled,
        }),
      ],
    })
    await tick()
    await fireEvent(
      view.embed(),
      new MouseEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 250,
        clientY: 250,
      }),
    )
    await view.pointer('pointerup', 250, 250)
    expect(view.selectedIds()).toEqual([blockId])
    expect(view.debug().selectionBounds).toEqual({
      x: 100,
      y: 100,
      width: 360,
      height: 360,
    })
    const vp = view.vp()
    const eastX = 464 * vp.zoom + vp.x
    const eastY = 280 * vp.zoom + vp.y
    await view.pointer('pointerdown', eastX, eastY)
    await view.pointer('pointermove', eastX + 40 * vp.zoom, eastY)
    await view.pointer('pointerup', eastX + 40 * vp.zoom, eastY)
    expect(view.onchange).toHaveBeenLastCalledWith([
      {
        id: blockId,
        values: {
          x: 100,
          y: 100,
          width: 400,
          height: 360,
        },
      },
    ])
  })
  it('tightens an unmeasured fit-mode image once natural dimensions are reported', async () => {
    const view = setupBlocks({
      objects: [
        blockObject(blockId, {
          x: 100,
          y: 100,
          width: 360,
          height: 388,
          block: { type: 'image', image: { blob: page } },
        }),
      ],
    })
    expect(view.frame()?.style.height).toBe('388px')
    view.context(blockId)?.onImageNaturalSize?.(500, 500)
    await tick()
    expect(view.frame()?.style.top).toBe('114px')
    expect(view.frame()?.style.width).toBe('360px')
    expect(view.frame()?.style.height).toBe('360px')
  })
  it('offers image fit toggle and download in the popup menu for writers and download-only for readers', async () => {
    const onimagefit = vi.fn()
    const image: CanvasBlockValue = { type: 'image', image: { blob: page } }
    const view = setupBlocks({
      onimagefit,
      objects: [
        blockObject(blockId, {
          block: image,
          stroke_style: 'none',
          corner: 'sharp',
        }),
      ],
    })
    view.context(blockId)?.onImageDownload?.({
      url: 'blob:test/img',
      filename: 'Diagram.png',
      alt: 'Diagram',
    })
    await tick()

    await view.menu(200, 200)
    expect(screen.getByRole('menuitem', { name: 'Properties…' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Fit image' })).toBeNull()
    const fillItem = screen.getByRole('menuitem', { name: 'Fill with image' })
    const downloadItem = screen.getByRole('menuitem', { name: 'Download' })
    expect(downloadItem.getAttribute('href')).toBe('blob:test/img')
    expect(downloadItem.getAttribute('download')).toBe('Diagram.png')
    await fireEvent.click(fillItem)
    expect(onimagefit).toHaveBeenCalledExactlyOnceWith(blockId, 'fill')

    await view.rerender({
      objects: [
        blockObject(blockId, {
          block: { type: 'image', image: { blob: page }, fit: 'fill' },
          stroke_style: 'none',
          corner: 'sharp',
        }),
      ],
    })
    await tick()
    await view.menu(200, 200)
    expect(screen.getByRole('menuitem', { name: 'Fit image' })).toBeTruthy()
    expect(
      screen.queryByRole('menuitem', { name: 'Fill with image' }),
    ).toBeNull()
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Properties…' }))
    const panelDownload = screen.getByRole('link', { name: 'Download' })
    expect(panelDownload.getAttribute('href')).toBe('blob:test/img')
    expect(panelDownload.getAttribute('download')).toBe('Diagram.png')
    view.unmount()

    const reader = setupBlocks({
      canWrite: false,
      onimagefit,
      objects: [
        blockObject(blockId, {
          block: image,
          stroke_style: 'none',
          corner: 'sharp',
        }),
        shape(second, { x: 500, y: 100, width: 140, height: 80 }),
      ],
    })
    reader.context(blockId)?.onImageDownload?.({
      url: 'blob:test/reader',
      filename: 'Photo.png',
      alt: 'Photo',
    })
    await tick()

    await reader.menu(550, 130)
    expect(screen.queryByRole('menu')).toBeNull()

    await reader.menu(200, 200)
    const items = screen.getAllByRole('menuitem')
    expect(items.map((item) => item.textContent?.trim())).toEqual(['Download'])
    expect(items[0]?.getAttribute('href')).toBe('blob:test/reader')
    expect(items[0]?.getAttribute('download')).toBe('Photo.png')
  })
  it('offers fit, border, and corners for multiple selected images and skips only background fill in mixed selections', async () => {
    const onimagefit = vi.fn()
    const imageA: CanvasBlockValue = { type: 'image', image: { blob: page } }
    const imageB: CanvasBlockValue = {
      type: 'image',
      image: { blob: page },
      fit: 'fill',
    }
    const multi = setupBlocks({
      onimagefit,
      objects: [
        blockObject(blockId, {
          block: imageA,
          stroke_style: 'none',
          corner: 'sharp',
        }),
        blockObject(first, {
          x: 460,
          y: 100,
          block: imageB,
          stroke_style: 'dashed',
          corner: 'sharp',
        }),
      ],
    })
    await fireEvent.keyDown(multi.surface, { key: 'a', ctrlKey: true })
    await multi.properties(200, 200)
    expect(screen.queryAllByRole('tab')).toEqual([])
    await fireEvent.click(
      screen.getByRole('button', { name: 'Fill with image' }),
    )
    expect(onimagefit).toHaveBeenCalledExactlyOnceWith(blockId, 'fill')
    await fireEvent.click(screen.getByRole('button', { name: 'Stroke red' }))
    expect(multi.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { stroke: 'red', stroke_style: 'solid' } },
      { id: first, values: { stroke: 'red' } },
    ])
    await fireEvent.click(
      screen.getByRole('button', { name: 'Dashed border' }),
    )
    expect(multi.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { stroke_style: 'dashed' } },
      { id: first, values: { stroke_style: 'dashed' } },
    ])
    await fireEvent.click(
      screen.getByRole('button', { name: 'Rounded corners' }),
    )
    expect(multi.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { corner: 'round' } },
      { id: first, values: { corner: 'round' } },
    ])
    multi.unmount()

    const mixed = setupBlocks({
      onimagefit,
      objects: [
        blockObject(blockId, {
          block: imageA,
          stroke_style: 'none',
          corner: 'sharp',
        }),
        shape(second, { x: 500, y: 100, width: 140, height: 80 }),
      ],
    })
    await fireEvent.keyDown(mixed.surface, { key: 'a', ctrlKey: true })
    await mixed.properties(550, 130)
    expect(tabNames()).toEqual(['Card', 'Text'])
    await fireEvent.click(screen.getByRole('button', { name: 'Dashed border' }))
    expect(mixed.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { stroke_style: 'dashed' } },
      { id: second, values: { stroke_style: 'dashed' } },
    ])
    await fireEvent.click(
      screen.getByRole('button', { name: 'Rounded corners' }),
    )
    expect(mixed.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { corner: 'round' } },
      { id: second, values: { corner: 'round' } },
    ])
    await fireEvent.click(screen.getByRole('button', { name: 'Stroke blue' }))
    expect(mixed.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { stroke: 'blue' } },
      { id: second, values: { stroke: 'blue' } },
    ])
    await fireEvent.click(
      screen.getByRole('button', { name: 'Background blue' }),
    )
    expect(mixed.onchange).toHaveBeenLastCalledWith([
      { id: second, values: { fill: 'blue' } },
    ])
  })
  it('offers one link object its card layout', async () => {
    const onlinklayout = vi.fn()
    const link = { href: 'https://example.com/' }
    const { properties } = setupBlocks({
      onlinklayout,
      objects: [blockObject(blockId, { block: { type: 'link', link } })],
    })
    await properties(150, 110, 'Link')
    expect(tabNames()).toEqual(['Card', 'Link', 'Position'])
    const side = screen.getByRole('button', { name: 'Image beside text' })
    expect(side.getAttribute('aria-pressed')).toBe('true')
    await fireEvent.click(side)
    expect(onlinklayout).not.toHaveBeenCalled()
    await fireEvent.click(screen.getByRole('button', { name: 'Image on top' }))
    expect(onlinklayout).toHaveBeenCalledExactlyOnceWith(
      blockId,
      link,
      'stacked',
    )
  })
  it('offers no fit or layout where it cannot be stored, or to a link without one', async () => {
    const image: CanvasBlockValue = { type: 'image', image: { blob: page } }
    const view = setupBlocks({
      objects: [
        blockObject(blockId, {
          block: image,
          stroke_style: 'none',
          corner: 'sharp',
        }),
      ],
    })
    await view.properties(150, 200)
    expect(tabNames()).toEqual(['Image', 'Position'])
    expect(screen.queryByRole('button', { name: 'Fit image' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Dashed border' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Rounded corners' })).toBeTruthy()
    await fireEvent.click(screen.getByRole('tab', { name: 'Position' }))
    expect(screen.getByRole('spinbutton', { name: 'Width' })).toBeTruthy()
    view.unmount()
    const empty = setupBlocks({
      onlinklayout: vi.fn(),
      objects: [blockObject(blockId, { block: { type: 'link', link: null } })],
    })
    await empty.properties(150, 110)
    expect(tabNames()).toEqual(['Card', 'Position'])
  })
  it('aligns the text of the shapes only, with block objects selected too', async () => {
    const { surface, properties, onchange, selectedIds } = setupBlocks()
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await properties(550, 130, 'Text')
    expect(selectedIds()).toEqual([blockId, second])
    await fireEvent.click(
      screen.getByRole('button', { name: 'Align text left' }),
    )
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: second, values: { text_align: 'left' } },
    ])
    await fireEvent.click(screen.getByRole('tab', { name: 'Card' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Dashed border' }))
    expect(onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { stroke_style: 'dashed' } },
      { id: second, values: { stroke_style: 'dashed' } },
    ])
  })

  async function handles(view: ReturnType<typeof setupBlocks>) {
    await view.pointer('pointerdown', 150, 110)
    await view.pointer('pointerup', 150, 110)
    const press = async (_handle: string, from: Point, to: Point) => {
      await view.pointer('pointerdown', from.x, from.y)
      await view.pointer('pointermove', to.x, to.y)
    }
    const resize = async (handle: string, from: Point, to: Point) => {
      await press(handle, from, to)
      await view.pointer('pointerup', to.x, to.y)
    }
    return { press, resize }
  }
  it('stops a resize from a side at the smallest block object, at its scale', async () => {
    const view = setupBlocks()
    const { resize } = await handles(view)
    await resize('e', { x: 400, y: 200 }, { x: 150, y: 200 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 100, y: 100, width: 120, height: 200 } },
    ])
    await resize('s', { x: 250, y: 300 }, { x: 250, y: 120 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 100, y: 100, width: 300, height: 72 } },
    ])
    await resize('w', { x: 100, y: 200 }, { x: 390, y: 200 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 280, y: 100, width: 120, height: 200 } },
    ])
    await resize('n', { x: 250, y: 100 }, { x: 250, y: 290 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 100, y: 228, width: 300, height: 72 } },
    ])
    view.unmount()
    const half = setupBlocks({
      objects: [blockObject(blockId, { scale: 0.5 })],
    })
    const halfHandles = await handles(half)
    await halfHandles.resize('e', { x: 400, y: 200 }, { x: 150, y: 200 })
    expect(half.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 100, y: 100, width: 60, height: 200 } },
    ])
    await halfHandles.resize('s', { x: 250, y: 300 }, { x: 250, y: 120 })
    expect(half.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 100, y: 100, width: 300, height: 36 } },
    ])
  })
  it('scales a block object from a corner as a whole, in one change', async () => {
    const view = setupBlocks()
    const { press, resize } = await handles(view)
    const inner = () =>
      view.frame()?.querySelector<HTMLElement>('.canvas-block-frame')?.style
    await press('se', { x: 400, y: 300 }, { x: 350, y: 270 })
    await nextFrame()
    expect(view.frame()?.style.width).toBe('255px')
    expect(view.frame()?.style.height).toBe('170px')
    expect(inner()?.transform).toBe('scale(0.85)')
    expect(view.onchange).not.toHaveBeenCalled()
    await view.pointer('pointerup', 350, 270)
    expect(view.onchange).toHaveBeenCalledExactlyOnceWith([
      {
        id: blockId,
        values: { x: 100, y: 100, width: 255, height: 170, scale: 0.85 },
      },
    ])
    await resize('nw', { x: 100, y: 100 }, { x: 130, y: 130 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      {
        id: blockId,
        values: { x: 130, y: 120, width: 270, height: 180, scale: 0.9 },
      },
    ])
    await resize('ne', { x: 400, y: 100 }, { x: 700, y: 100 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      {
        id: blockId,
        values: { x: 100, y: -100, width: 600, height: 400, scale: 2 },
      },
    ])
    await resize('sw', { x: 100, y: 300 }, { x: 160, y: 260 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      {
        id: blockId,
        values: { x: 160, y: 100, width: 240, height: 160, scale: 0.8 },
      },
    ])
    await resize('se', { x: 400, y: 300 }, { x: 2000, y: 300 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      {
        id: blockId,
        values: { x: 100, y: 100, width: 1200, height: 800, scale: 4 },
      },
    ])
    await resize('se', { x: 400, y: 300 }, { x: 110, y: 105 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      {
        id: blockId,
        values: { x: 100, y: 100, width: 75, height: 50, scale: 0.25 },
      },
    ])
    view.unmount()
    const large = setupBlocks({ objects: [blockObject(blockId, { scale: 2 })] })
    const largeHandles = await handles(large)
    await largeHandles.resize('se', { x: 400, y: 300 }, { x: 2000, y: 300 })
    expect(large.onchange).toHaveBeenLastCalledWith([
      {
        id: blockId,
        values: { x: 100, y: 100, width: 600, height: 400, scale: 4 },
      },
    ])
    await largeHandles.resize('e', { x: 400, y: 200 }, { x: 500, y: 200 })
    expect(large.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 100, y: 100, width: 400, height: 200 } },
    ])
  })
  it('scales every block object of a selection by the same factor from a corner', async () => {
    const view = setupBlocks({
      objects: [
        blockObject(blockId),
        blockObject(first, {
          x: 500,
          y: 100,
          width: 200,
          height: 100,
          scale: 2,
        }),
      ],
    })
    await fireEvent.keyDown(view.surface, { key: 'a', ctrlKey: true })
    expect(view.selectedIds()).toEqual([blockId, first])
    await view.pointer('pointerdown', 700, 300)
    await view.pointer('pointermove', 400, 250)
    await view.pointer('pointerup', 400, 250)
    expect(view.onchange).toHaveBeenCalledExactlyOnceWith([
      {
        id: blockId,
        values: { x: 100, y: 100, width: 225, height: 150, scale: 0.75 },
      },
      {
        id: first,
        values: { x: 400, y: 100, width: 150, height: 75, scale: 1.5 },
      },
    ])
  })
  it('lays a scaled block object out at its size before the scale', async () => {
    const view = setupBlocks({ objects: [blockObject(blockId, { scale: 2 })] })
    const inner = view
      .frame()
      ?.querySelector<HTMLElement>('.canvas-block-frame')
    expect(view.frame()?.style.width).toBe('300px')
    expect(view.frame()?.style.height).toBe('200px')
    expect(inner?.style.width).toBe('150px')
    expect(inner?.style.height).toBe('100px')
    expect(inner?.style.transform).toBe('scale(2)')
    expect(inner?.querySelector('[data-canvas-block-bar]')).not.toBeNull()
    expect(inner?.contains(view.embed())).toBe(true)
    expect(view.embed().dataset.size).toBe('150x72')
    expect(view.context(blockId)).toMatchObject({
      width: 150,
      height: 72,
      zoom: 2,
    })
    view.surface.setPointerCapture = vi.fn()
    const content = await view.inContent('pointerdown', 150, 157)
    expect(content.defaultPrevented).toBe(false)
    expect(view.selectedIds()).toEqual([])
    await view.pointer('pointerup', 150, 157)
    await view.inContent('pointerdown', 150, 140)
    expect(view.selectedIds()).toEqual([blockId])
    await view.pointer('pointerup', 150, 140)
  })
  it('shows a block object scale and sets it back to 100%', async () => {
    const view = setupBlocks({ objects: [blockObject(blockId, { scale: 2 })] })
    await view.properties(150, 110, 'Position')
    const shownScale = () =>
      view.container.querySelector('[data-canvas-scale]')?.textContent?.trim()
    expect(shownScale()).toBe('200%')
    const reset = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Reset to 100%',
    })
    expect(reset.disabled).toBe(false)
    await fireEvent.click(reset)
    expect(view.onchange).toHaveBeenCalledExactlyOnceWith([
      { id: blockId, values: { width: 150, height: 100, scale: 1 } },
    ])
    await view.rerender({
      objects: [blockObject(blockId, { width: 150, height: 100 })],
    })
    expect(shownScale()).toBe('100%')
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Reset to 100%' })
        .disabled,
    ).toBe(true)
    view.unmount()
    const shapes = setupBlocks()
    await shapes.properties(550, 130, 'Position')
    expect(screen.queryByRole('button', { name: 'Reset to 100%' })).toBeNull()
  })
  it('inserts a block object of the kind chosen from Insert', async () => {
    const oninsert = vi.fn()
    const { container, insert, surface } = setupBlocks({ oninsert })
    expect(
      insert().querySelector('.canvas-tool-key')?.textContent?.trim(),
    ).toBe('8')
    expect(insert().getAttribute('aria-haspopup')).toBe('menu')
    expect(insert().getAttribute('aria-expanded')).toBe('false')
    await fireEvent.click(insert())
    expect(insert().getAttribute('aria-expanded')).toBe('true')
    const items = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[data-canvas-insert-kind]',
      ),
    ]
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      'Image',
      'File',
      'Link',
      'Table',
      'Checklist',
      'View',
      'List',
      'Dictionary',
    ])
    await fireEvent.click(items[3] as HTMLButtonElement)
    expect(oninsert).toHaveBeenCalledExactlyOnceWith('table', {
      x: 400,
      y: 210,
    })
    expect(insert().getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(surface)
  })
  it('opens Insert at its first item with 8', async () => {
    const oninsert = vi.fn()
    const { container, insert, surface } = setupBlocks({ oninsert })
    surface.focus()
    await fireEvent.keyDown(surface, { key: '8' })
    expect(insert().getAttribute('aria-expanded')).toBe('true')
    const items = container.querySelectorAll<HTMLButtonElement>(
      '[data-canvas-insert-kind]',
    )
    expect(document.activeElement).toBe(items[0])
    await fireEvent.keyDown(items[0] as HTMLButtonElement, { key: 'Escape' })
    expect(insert().getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(surface)
    expect(oninsert).not.toHaveBeenCalled()
  })
  it('offers no Insert to a reader, nor to an 8 typed in a text', async () => {
    const oninsert = vi.fn()
    const reader = setupBlocks({ oninsert, canWrite: false })
    expect(
      within(reader.container).queryByRole('button', { name: 'Insert' }),
    ).toBeNull()
    await fireEvent.keyDown(reader.surface, { key: '8' })
    expect(
      reader.container.querySelector('[data-canvas-insert-kind]'),
    ).toBeNull()
    const writer = setupBlocks({ oninsert })
    const editor = await writer.editRectangle()
    await fireEvent.keyDown(editor, { key: '8' })
    expect(writer.insert().getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(editor)
    expect(oninsert).not.toHaveBeenCalled()
  })
  it('keeps the canvas keys from the content', async () => {
    const { pointer, embed, selectedIds, onremove, onchange, container } =
      setupBlocks()
    await pointer('pointerdown', 150, 110)
    await pointer('pointerup', 150, 110)
    const field = embed().querySelector('input') as HTMLInputElement
    field.focus()
    for (const key of ['Delete', 'Backspace', 'r', 'ArrowLeft', 'Enter']) {
      await fireEvent.keyDown(field, { key })
    }
    await fireEvent.keyDown(field, { key: 'a', ctrlKey: true })
    expect(onremove).not.toHaveBeenCalled()
    expect(selectedIds()).toEqual([blockId])
    expect(
      within(container)
        .getByRole('button', { name: 'Selection' })
        .getAttribute('aria-pressed'),
    ).toBe('true')
    expect(container.querySelector('.canvas-block-title-editor')).toBeNull()
    expect(document.activeElement).toBe(field)
    await pointer('pointerdown', 20, 380)
    expect(onchange).not.toHaveBeenCalled()
  })
  it('gives an Escape the content does not use back to the canvas', async () => {
    const { embed, selectedIds, surface } = setupBlocks()
    const button = embed().querySelector('button') as HTMLButtonElement
    button.focus()
    await fireEvent.keyDown(button, { key: 'Escape' })
    expect(document.activeElement).toBe(surface)
    expect(selectedIds()).toEqual([blockId])
  })
  it('leaves an Escape the content uses to it', async () => {
    const { embed, selectedIds } = setupBlocks()
    const button = embed().querySelector('button') as HTMLButtonElement
    button.addEventListener('keydown', (event) => event.preventDefault())
    button.focus()
    await fireEvent.keyDown(button, { key: 'Escape' })
    expect(document.activeElement).toBe(button)
    expect(selectedIds()).toEqual([])
  })
  it('adds objects for image files or a lone link pasted onto the canvas', async () => {
    const onpastefiles = vi.fn()
    const onpastelink = vi.fn()
    const { surface, editRectangle } = setupBlocks({
      onpastefiles,
      onpastelink,
    })
    expect(surface.hasAttribute('data-canvas-paste')).toBe(true)
    surface.focus()
    const notes = new File(['notes'], 'notes.txt', { type: 'text/plain' })
    const files = await paste(surface, { files: [png, notes] })
    expect(files.defaultPrevented).toBe(true)
    expect(onpastefiles).toHaveBeenCalledExactlyOnceWith([png], {
      x: 400,
      y: 210,
    })
    const link = await paste(surface, { text: ' https://example.com/a ' })
    expect(link.defaultPrevented).toBe(true)
    expect(onpastelink).toHaveBeenCalledExactlyOnceWith(
      'https://example.com/a',
      {
        x: 400,
        y: 210,
      },
    )
    const words = await paste(surface, { text: 'see https://example.com/a' })
    expect(words.defaultPrevented).toBe(false)
    const editor = await editRectangle()
    await paste(editor, { files: [png] })
    await paste(editor, { text: 'https://example.com/b' })
    expect(onpastefiles).toHaveBeenCalledTimes(1)
    expect(onpastelink).toHaveBeenCalledTimes(1)
  })
  it('pastes data-URI images, copied page image blocks, and clipboard images via Insert and empty-canvas context menu', async () => {
    const onpastefiles = vi.fn()
    const onpasteimageblocks = vi.fn()
    const oninsert = vi.fn()
    const { surface, container, insert, menu } = setupBlocks({
      onpastefiles,
      onpasteimageblocks,
      oninsert,
    })
    surface.focus()
    const dataHtml =
      '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" alt="Clip">'
    const fromHtml = await paste(surface, { html: dataHtml })
    expect(fromHtml.defaultPrevented).toBe(true)
    expect(onpastefiles).toHaveBeenCalledTimes(1)
    expect(
      (onpastefiles.mock.calls[0]?.[0] as File[] | undefined)?.[0]?.name,
    ).toBe('Clip.png')

    const blobId = documentId('0190a000-0000-7000-8000-00000000d901')
    const copiedPageImage = packClipboardHtml('<img src="/api/blobs/x">', {
      [PAGE_CLIPBOARD_MIME]: serializePageClipboard([
        {
          type: 'image',
          image: { blob: blobId, width: 640, height: 480, alt: 'Board' },
        },
      ]),
    })
    const fromPageBlock = await paste(surface, { html: copiedPageImage })
    expect(fromPageBlock.defaultPrevented).toBe(true)
    expect(onpasteimageblocks).toHaveBeenCalledExactlyOnceWith(
      [{ blob: blobId, width: 640, height: 480, alt: 'Board' }],
      { x: 400, y: 210 },
    )

    const clipBlob = new Blob([new Uint8Array([1, 2, 3])], {
      type: 'image/png',
    })
    vi.stubGlobal('navigator', {
      clipboard: {
        read: vi.fn(async () => [
          {
            types: ['image/png'],
            getType: vi.fn(async () => clipBlob),
          },
        ]),
      },
    })
    try {
      await fireEvent.click(insert())
      const pasteItem = container.querySelector<HTMLButtonElement>(
        '[data-canvas-paste-image]',
      )
      expect(pasteItem).not.toBeNull()
      if (pasteItem) await fireEvent.click(pasteItem)
      await vi.waitFor(() => expect(onpastefiles).toHaveBeenCalledTimes(2))
      expect(onpastefiles.mock.calls[1]?.[1]).toEqual({ x: 400, y: 210 })

      await menu(20, 300)
      const surfaceMenu = screen.getByRole('menu', { name: 'Canvas actions' })
      const pasteBtn = within(surfaceMenu).getByRole('menuitem', {
        name: /Paste/,
      })
      await fireEvent.click(pasteBtn)
      await vi.waitFor(() => expect(onpastefiles).toHaveBeenCalledTimes(3))
      expect(onpastefiles.mock.calls[2]?.[1]).toEqual({ x: 20, y: 300 })
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('adds nothing for the selection a middle click pastes', async () => {
    const onpastefiles = vi.fn()
    const onpastelink = vi.fn()
    const { surface } = setupBlocks({ onpastefiles, onpastelink })
    surface.setPointerCapture = vi.fn()
    surface.focus()
    await fireEvent.pointerDown(surface, {
      button: 1,
      buttons: 4,
      pointerId: 7,
    })
    await fireEvent.pointerUp(surface, { button: 1, buttons: 0, pointerId: 7 })
    const link = await paste(surface, { text: 'https://example.com/a' })
    const files = await paste(surface, { files: [png] })
    expect(link.defaultPrevented).toBe(true)
    expect(files.defaultPrevented).toBe(true)
    expect(onpastelink).not.toHaveBeenCalled()
    expect(onpastefiles).not.toHaveBeenCalled()
  })
  it('only pans with the middle button in a block object’s content', async () => {
    const {
      pointer,
      inContent,
      embed,
      selectedIds,
      onchange,
      surface,
      frame,
      container,
    } = setupBlocks()
    surface.setPointerCapture = vi.fn()
    const world = () =>
      container.querySelector<HTMLElement>('.canvas-world')?.style.transform
    const before = world()
    const press = await inContent('pointerdown', 150, 200, {
      button: 1,
      buttons: 4,
    })
    expect(press.defaultPrevented).toBe(true)
    expect(surface.setPointerCapture).toHaveBeenCalled()
    await pointer('pointermove', 190, 240, { button: -1, buttons: 4 })
    await nextFrame()
    expect(world()).not.toBe(before)
    await pointer('pointerup', 190, 240, { button: 1, buttons: 0 })
    expect(selectedIds()).toEqual([])
    expect(frame()?.style.left).toBe('100px')
    expect(onchange).not.toHaveBeenCalled()
    const link = document.createElement('a')
    link.href = 'https://example.com/a'
    link.textContent = 'Example'
    const ownClick = vi.fn()
    link.addEventListener('auxclick', ownClick)
    embed().append(link)
    const middle = new MouseEvent('auxclick', {
      bubbles: true,
      cancelable: true,
      button: 1,
    })
    await fireEvent(link, middle)
    expect(middle.defaultPrevented).toBe(true)
    expect(ownClick).not.toHaveBeenCalled()
    const right = new MouseEvent('auxclick', {
      bubbles: true,
      cancelable: true,
      button: 2,
    })
    await fireEvent(link, right)
    expect(right.defaultPrevented).toBe(false)
    expect(ownClick).toHaveBeenCalledOnce()
  })
  it('adds nothing for a paste into a block object’s content', async () => {
    const onpastefiles = vi.fn()
    const onpastelink = vi.fn()
    const { embed } = setupBlocks({ onpastefiles, onpastelink })
    const field = embed().querySelector('input') as HTMLInputElement
    field.focus()
    const files = await paste(field, { files: [png] })
    const link = await paste(field, { text: 'https://example.com/a' })
    expect(files.defaultPrevented).toBe(false)
    expect(link.defaultPrevented).toBe(false)
    expect(onpastefiles).not.toHaveBeenCalled()
    expect(onpastelink).not.toHaveBeenCalled()
  })
  it('scrolls and zooms with a finger in the content and another on the canvas', async () => {
    const { embed, surface, container, selectedIds, onchange, frame } =
      setupBlocks()
    surface.setPointerCapture = vi.fn()
    const world = () =>
      container.querySelector<HTMLElement>('.canvas-world')?.style.transform
    const finger = (
      target: Element,
      type: string,
      id: number,
      x: number,
      y: number,
      isPrimary = false,
    ) =>
      fireEvent(
        target,
        Object.assign(
          new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
            button: 0,
          }),
          { pointerType: 'touch', pointerId: id, isPrimary },
        ),
      )
    const cell = embed().querySelector('button') as HTMLElement
    await finger(cell, 'pointerdown', 1, 150, 200, true)
    await finger(surface, 'pointerdown', 2, 150, 380)
    await finger(surface, 'pointermove', 2, 150, 560)
    await nextFrame()
    expect(world()).toMatch(/scale\(2\)$/)
    await finger(surface, 'pointerup', 2, 150, 560)
    await finger(surface, 'pointerup', 1, 150, 200)
    expect(selectedIds()).toEqual([])
    expect(frame()?.style.left).toBe('100px')
    expect(onchange).not.toHaveBeenCalled()
  })
  it('adds image objects where image files are dropped', async () => {
    const onpastefiles = vi.fn()
    const { surface, container } = setupBlocks({ onpastefiles })
    await fireEvent.click(
      within(container).getByRole('button', { name: 'Zoom in' }),
    )
    const transform =
      container.querySelector<HTMLElement>('.canvas-world')?.style.transform ??
      ''
    const [x, y, zoom] = (transform.match(/-?[\d.]+/g) ?? []).map(Number)
    expect(zoom).toBeCloseTo(1.1)
    const over = await dragFiles('dragover', surface, 250, 150, [png])
    expect(over.defaultPrevented).toBe(true)
    const slot = container.querySelector<HTMLElement>('[data-canvas-drop-slot="image"]')
    expect(slot).not.toBeNull()
    expect(container.querySelector('.canvas-root.file-dropping')).not.toBeNull()
    const dropped = await dragFiles('drop', surface, 250, 150, [png])
    expect(dropped.defaultPrevented).toBe(true)
    expect(container.querySelector('[data-canvas-drop-preview]')).toBeNull()
    expect(onpastefiles).toHaveBeenCalledTimes(1)
    const [given, at] = onpastefiles.mock.calls[0] as [File[], Point]
    expect(given).toEqual([png])
    expect(at.x).toBeCloseTo((250 - (x ?? 0)) / (zoom ?? 1))
    expect(at.y).toBeCloseTo((150 - (y ?? 0)) / (zoom ?? 1))
  })
  it('shows tiled image and file drop slots avoiding obstacles and clears on leave or cancel', async () => {
    const ondropfiles = vi.fn()
    const pdf = new File(['pdf'], 'spec.pdf', { type: 'application/pdf' })
    const { surface, container, embed } = setupBlocks({ ondropfiles })
    await dragFiles('dragover', surface, 200, 140, [png, pdf])
    const slots = container.querySelectorAll<HTMLElement>('[data-canvas-drop-slot]')
    expect(slots).toHaveLength(2)
    expect(slots[0]?.dataset.canvasDropSlot).toBe('image')
    expect(slots[1]?.dataset.canvasDropSlot).toBe('file')
    expect(Number.parseFloat(slots[0]?.style.width ?? '0')).toBe(320)
    expect(Number.parseFloat(slots[0]?.style.height ?? '0')).toBe(240)
    expect(Number.parseFloat(slots[1]?.style.width ?? '0')).toBe(380)
    expect(Number.parseFloat(slots[1]?.style.height ?? '0')).toBe(120)

    const insideLeave = new MouseEvent('dragleave', {
      bubbles: true,
      cancelable: true,
      relatedTarget: embed(),
    })
    await fireEvent(surface, insideLeave)
    expect(container.querySelectorAll('[data-canvas-drop-slot]')).toHaveLength(2)

    const outsideLeave = new MouseEvent('dragleave', {
      bubbles: true,
      cancelable: true,
      relatedTarget: document.body,
    })
    await fireEvent(surface, outsideLeave)
    expect(container.querySelector('[data-canvas-drop-preview]')).toBeNull()

    await dragFiles('dragover', surface, 220, 160, [pdf])
    expect(container.querySelector('[data-canvas-drop-slot="file"]')).not.toBeNull()
    await fireEvent(window, new Event('dragend'))
    expect(container.querySelector('[data-canvas-drop-preview]')).toBeNull()

    await dragFiles('dragover', surface, 220, 160, [png, pdf])
    const dropped = await dragFiles('drop', surface, 220, 160, [png, pdf])
    expect(dropped.defaultPrevented).toBe(true)
    expect(container.querySelector('[data-canvas-drop-preview]')).toBeNull()
    expect(ondropfiles).toHaveBeenCalledTimes(1)
    expect(ondropfiles.mock.calls[0]?.[0]).toEqual([png, pdf])
  })
  it('hides the empty canvas hint while showing a drop slot', async () => {
    const ondropfiles = vi.fn()
    const { surface, container } = setup({ objects: [], ondropfiles })
    surface.getBoundingClientRect = () => new DOMRect(0, 0, 800, 420)
    expect(container.querySelector('.canvas-hint')).not.toBeNull()
    await dragFiles('dragover', surface, 300, 200, [png])
    expect(container.querySelector('.canvas-hint')).toBeNull()
    expect(container.querySelector('[data-canvas-drop-slot="image"]')).not.toBeNull()
    await fireEvent(surface, new MouseEvent('dragleave', { bubbles: true, relatedTarget: null }))
    expect(container.querySelector('.canvas-hint')).not.toBeNull()
  })
  it('takes no paste or drop from a reader', async () => {
    const onpastefiles = vi.fn()
    const onpastelink = vi.fn()
    const { surface, container } = setupBlocks({
      canWrite: false,
      onpastefiles,
      onpastelink,
    })
    expect(surface.hasAttribute('data-canvas-paste')).toBe(false)
    expect((await paste(surface, { files: [png] })).defaultPrevented).toBe(
      false,
    )
    expect(
      (await paste(surface, { text: 'https://example.com/a' }))
        .defaultPrevented,
    ).toBe(false)
    expect(
      (await dragFiles('dragover', surface, 250, 150, [png])).defaultPrevented,
    ).toBe(false)
    expect(container.querySelector('[data-canvas-drop-preview]')).toBeNull()
    expect(
      (await dragFiles('drop', surface, 250, 150, [png])).defaultPrevented,
    ).toBe(false)
    expect(onpastefiles).not.toHaveBeenCalled()
    expect(onpastelink).not.toHaveBeenCalled()
  })
  it('selects what the app made once it is drawn, and only once', async () => {
    const { rerender, selectedIds, surface, container } = setupBlocks({
      objects: [shape(first)],
    })
    await fireEvent.keyDown(surface, { key: 'r' })
    await rerender({ selectRequest: { ids: [blockId], key: 1 } })
    expect(selectedIds()).toEqual([])
    await rerender({ objects: [shape(first), blockObject(blockId)] })
    await tick()
    expect(selectedIds()).toEqual([blockId])
    expect(
      within(container)
        .getByRole('button', { name: 'Selection' })
        .getAttribute('aria-pressed'),
    ).toBe('true')
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(selectedIds()).toEqual([])
    await rerender({
      objects: [shape(first), blockObject(blockId, { x: 120 })],
    })
    await tick()
    expect(selectedIds()).toEqual([])
    await rerender({ selectRequest: { ids: [first, blockId], key: 2 } })
    await tick()
    expect(selectedIds()).toEqual([first, blockId])
  })
  it('lets the content change nothing in a view, for a reader, or when locked', () => {
    const shownInView = setupBlocks({ inView: true })
    expect(shownInView.context(blockId)).toMatchObject({
      inView: true,
      canWrite: false,
    })
    expect(shownInView.embed().dataset).toMatchObject({
      inView: 'true',
      canWrite: 'false',
    })
    const reader = setupBlocks({ canWrite: false })
    expect(reader.context(blockId)).toMatchObject({
      inView: false,
      canWrite: false,
    })
    const locked = setupBlocks({
      objects: [blockObject(blockId, { locked: ['shape'] })],
    })
    expect(locked.context(blockId)?.canWrite).toBe(false)
  })
})

describe('canvas usability regressions', () => {
  it('opens the Next object style panel on second press and toggles/closes without leaving the active tool', async () => {
    const { container, drag, oncreate } = setup()
    const rectBtn = within(container).getByRole('button', { name: 'Rectangle' })
    await fireEvent.click(rectBtn)
    expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
    expect(rectBtn.getAttribute('aria-expanded')).toBe('false')
    expect(
      within(container).queryByRole('group', {
        name: 'Style of the next object',
      }),
    ).toBeNull()
    await fireEvent.click(rectBtn)
    expect(rectBtn.getAttribute('aria-expanded')).toBe('true')
    expect(
      within(container).getByRole('group', {
        name: 'Style of the next object',
      }),
    ).toBeTruthy()
    await fireEvent.click(
      within(container).getByRole('button', { name: 'Background yellow' }),
    )
    await fireEvent.click(rectBtn)
    expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
    expect(rectBtn.getAttribute('aria-expanded')).toBe('false')
    expect(
      within(container).queryByRole('group', {
        name: 'Style of the next object',
      }),
    ).toBeNull()
    await fireEvent.click(rectBtn)
    expect(
      within(container).getByRole('button', {
        name: 'Background yellow',
        pressed: true,
      }),
    ).toBeTruthy()
    await fireEvent.click(
      within(container).getByRole('button', { name: 'Hide style panel' }),
    )
    expect(
      within(container).queryByRole('group', {
        name: 'Style of the next object',
      }),
    ).toBeNull()
    expect(rectBtn.getAttribute('aria-pressed')).toBe('true')

    await fireEvent.click(rectBtn)
    const panel = within(container).getByRole('group', {
      name: 'Style of the next object',
    })
    panel.focus()
    await fireEvent.keyDown(panel, { key: 'Escape' })
    expect(
      within(container).queryByRole('group', {
        name: 'Style of the next object',
      }),
    ).toBeNull()
    expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
    await drag([400, 200], [500, 280])
    expect(oncreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ shape: 'rectangle', fill: 'yellow' }),
    )
    rectBtn.focus()
    await fireEvent.click(rectBtn)
    expect(document.activeElement).toBe(rectBtn)
    await fireEvent.click(rectBtn)
    expect(document.activeElement).toBe(rectBtn)
    const blueBg = within(container).getByRole('button', {
      name: 'Background blue',
    })
    blueBg.focus()
    await fireEvent.click(blueBg)
    expect(document.activeElement).toBe(blueBg)
    await drag([400, 200], [500, 280])
    expect(
      within(container).queryByRole('group', {
        name: 'Style of the next object',
      }),
    ).toBeNull()
    expect(oncreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ shape: 'rectangle', fill: 'blue' }),
    )
  })
  it('supports 3rd-press keyboard shortcut toggle, expanded-mode Escape unwind, input-safe Arrow bend keys, and outside-click/unmount focus handling', async () => {
    const outside = document.createElement('div')
    outside.textContent = 'Outside page content'
    document.body.append(outside)
    const otherBlockPopover = document.createElement('div')
    otherBlockPopover.className = 'table-cell-setup floating'
    document.body.append(otherBlockPopover)

    try {
      const { container, surface, properties } = setup({
        objects: [shape(first, { x: 100, y: 100, width: 100, height: 60 })],
      })
      const rectBtn = within(container).getByRole('button', {
        name: 'Rectangle',
      })
      const arrowBtn = within(container).getByRole('button', { name: 'Arrow' })
      await fireEvent.keyDown(surface, { key: 'r' })
      expect(
        within(container).queryByRole('group', {
          name: 'Style of the next object',
        }),
      ).toBeNull()
      await fireEvent.keyDown(surface, { key: 'r' })
      expect(
        within(container).getByRole('group', {
          name: 'Style of the next object',
        }),
      ).toBeTruthy()
      await fireEvent.keyDown(surface, { key: 'r' })
      expect(
        within(container).queryByRole('group', {
          name: 'Style of the next object',
        }),
      ).toBeNull()
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.click(
        within(container).getByRole('button', {
          name: 'Expand canvas to full screen',
        }),
      )
      await fireEvent.click(rectBtn)
      expect(
        within(container).getByRole('group', {
          name: 'Style of the next object',
        }),
      ).toBeTruthy()
      await fireEvent.keyDown(window, { key: 'Escape' })
      expect(
        within(container).queryByRole('group', {
          name: 'Style of the next object',
        }),
      ).toBeNull()
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.click(
        within(container).getByRole('button', { name: 'Exit full screen' }),
      )
      await fireEvent.click(arrowBtn)
      await fireEvent.click(arrowBtn)
      const rootEl = container.querySelector('.canvas-root') as HTMLElement
      const inputInside = document.createElement('input')
      rootEl.append(inputInside)
      inputInside.focus()
      const keyEv = new KeyboardEvent('keydown', {
        key: '1',
        bubbles: true,
        cancelable: true,
      })
      inputInside.dispatchEvent(keyEv)
      expect(keyEv.defaultPrevented).toBe(false)
      expect(
        within(container).getByRole('group', {
          name: 'Style of the next object',
        }),
      ).toBeTruthy()
      inputInside.remove()
      await fireEvent.pointerDown(otherBlockPopover)
      expect(
        within(container).queryByRole('group', {
          name: 'Style of the next object',
        }),
      ).toBeNull()
      await fireEvent.click(rectBtn)
      await fireEvent.click(rectBtn)
      await fireEvent.click(
        within(container).getByRole('button', { name: 'Background green' }),
      )
      await fireEvent.pointerDown(outside)
      expect(
        within(container).queryByRole('group', {
          name: 'Style of the next object',
        }),
      ).toBeNull()
      expect(
        within(container)
          .getByRole('button', { name: 'Selection' })
          .getAttribute('aria-pressed'),
      ).toBe('true')
      expect(rectBtn.getAttribute('aria-pressed')).toBe('false')
      await fireEvent.click(rectBtn)
      await fireEvent.click(rectBtn)
      const panel = within(container).getByRole('group', {
        name: 'Style of the next object',
      })
      expect(
        within(panel).getByRole('button', {
          name: 'Background green',
          pressed: true,
        }),
      ).toBeTruthy()
      await fireEvent.focusOut(panel, { relatedTarget: outside })
      expect(
        within(container).queryByRole('group', {
          name: 'Style of the next object',
        }),
      ).toBeNull()
      expect(rectBtn.getAttribute('aria-pressed')).toBe('false')
      await fireEvent.contextMenu(surface, { clientX: 150, clientY: 130 })
      expect(
        within(container).getByRole('menu', { name: 'Object actions' }),
      ).toBeTruthy()
      await fireEvent.pointerDown(outside)
      expect(
        within(container).queryByRole('menu', { name: 'Object actions' }),
      ).toBeNull()

      await properties(150, 130)
      const propsPanel = within(container).getByRole('group', {
        name: 'Object properties',
      })
      const tempBtn = document.createElement('button')
      propsPanel.append(tempBtn)
      tempBtn.focus()
      tempBtn.remove()
      await fireEvent.focusOut(tempBtn, { relatedTarget: null })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(
        within(container).getByRole('group', { name: 'Object properties' }),
      ).toBeTruthy()

      await fireEvent.pointerDown(outside)
      expect(
        within(container).queryByRole('group', { name: 'Object properties' }),
      ).toBeNull()
    } finally {
      outside.remove()
      otherBlockPopover.remove()
    }
  })
  it('hides inapplicable style controls for Text, Ellipse, and Diamond', async () => {
    const { container, properties } = setup({
      objects: [
        shape(first, { shape: 'text', x: 100, y: 100, text: 'Note' }),
        shape(second, { shape: 'ellipse', x: 300, y: 100, text: 'Ship' }),
        shape(made, { shape: 'diamond', x: 500, y: 100, text: 'Review?' }),
      ],
    })
    const textBtn = within(container).getByRole('button', { name: 'Text' })
    await fireEvent.click(textBtn)
    await fireEvent.click(textBtn)
    const textPanel = within(container).getByRole('group', {
      name: 'Style of the next object',
    })
    expect(
      within(textPanel).getByRole('group', { name: 'Text colour' }),
    ).toBeTruthy()
    expect(
      within(textPanel).getByRole('group', { name: 'Text size' }),
    ).toBeTruthy()
    expect(within(textPanel).queryByText('Background')).toBeNull()
    expect(within(textPanel).queryByText('Width')).toBeNull()
    expect(within(textPanel).queryByText('Border')).toBeNull()
    expect(within(textPanel).queryByText('Corners')).toBeNull()
    const ellipseBtn = within(container).getByRole('button', {
      name: 'Ellipse',
    })
    await fireEvent.click(ellipseBtn)
    await fireEvent.click(ellipseBtn)
    const ellipsePanel = within(container).getByRole('group', {
      name: 'Style of the next object',
    })
    expect(within(ellipsePanel).getByText('Background')).toBeTruthy()
    expect(within(ellipsePanel).getByText('Border')).toBeTruthy()
    expect(within(ellipsePanel).queryByText('Corners')).toBeNull()
    await fireEvent.click(
      within(container).getByRole('button', { name: 'Selection' }),
    )
    await properties(550, 130)
    const diamondPanel = within(container).getByRole('group', {
      name: 'Object properties',
    })
    expect(within(diamondPanel).queryByText('Corners')).toBeNull()
  })
  it('moves focus into the Properties panel, positions it clear of the toolbar and shape, and closes on immediate Escape', async () => {
    const { container, surface, properties } = setup({
      objects: [shape(first, { x: 80, y: 80, width: 120, height: 60 })],
    })
    surface.getBoundingClientRect = () => new DOMRect(0, 0, 800, 420)
    await properties(120, 100)
    await tick()
    const panel = within(container).getByRole('group', {
      name: 'Object properties',
    })
    expect(document.activeElement).toBe(panel)
    expect(parseFloat(panel.style.top)).toBeGreaterThanOrEqual(60)
    expect(parseFloat(panel.style.left)).toBeGreaterThan(200)

    await fireEvent.keyDown(panel, { key: 'Escape' })
    expect(
      within(container).queryByRole('group', { name: 'Object properties' }),
    ).toBeNull()
    expect(document.activeElement).toBe(surface)
  })
  it('renders linked badges as page links with sync wording and edits full linked titles including inline emojis', async () => {
    const { container, surface, onchange, properties } = setup({
      objects: [
        shape(first, {
          text: '📄 Roadmap',
          links: { text: { $ref: page, property: 'title' } },
        }),
        shape(second, {
          x: 300,
          text: '🔒 Read-only checklist',
          links: { text: { $ref: roadmap, property: 'title' } },
          locked: ['text'],
        }),
      ],
      linkLabel: (link: { $ref: string; property: string }) =>
        link.$ref === page ? 'Roadmap · Title' : 'Read-only checklist · Title',
    })

    const writableBadge = container.querySelector<HTMLAnchorElement>(
      `[data-canvas-object="${first}"] a.canvas-object-linked`,
    )
    expect(writableBadge?.getAttribute('href')).toBe(`#/p/${page}`)
    expect(writableBadge?.getAttribute('aria-label')).toBe(
      'Linked to Roadmap · Title — edits update the page. Open page',
    )
    const readOnlyBadge = container.querySelector<HTMLAnchorElement>(
      `[data-canvas-object="${second}"] a.canvas-object-linked`,
    )
    expect(readOnlyBadge?.getAttribute('href')).toBe(`#/p/${roadmap}`)
    expect(readOnlyBadge?.getAttribute('aria-label')).toBe(
      'Linked to Read-only checklist · Title (read-only). Open page',
    )
    await properties(150, 130, 'Text')
    expect(
      within(container).getByText(
        'Stays in sync with the page — edits update the page when writable.',
      ),
    ).toBeTruthy()
    await fireEvent.click(
      within(container).getByRole('button', { name: 'Close properties' }),
    )
    await fireEvent(
      surface,
      new MouseEvent('dblclick', { bubbles: true, clientX: 150, clientY: 130 }),
    )
    const editor = container.querySelector<HTMLTextAreaElement>(
      '.canvas-text-editor',
    )
    expect(editor?.value).toBe('📄 Roadmap')
    if (editor) {
      await fireEvent.input(editor, { target: { value: 'Roadmap v2' } })
      await fireEvent.keyDown(editor, { key: 'Escape' })
    }
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { text: 'Roadmap v2' } },
    ])
  })
  it('focuses the URL input of a newly inserted empty Link block', async () => {
    const linkBlockId = canvasObjectId('0190a000-0000-7000-8000-00000000d077')
    const linkContent = createRawSnippet<[CanvasEmbedContext]>(() => ({
      render: () =>
        `<div data-canvas-embed="link"><input type="url" aria-label="Link address" /></div>`,
    }))
    const { rerender, container } = setup({
      objects: [],
      blockContent: linkContent,
    })
    const emptyLink = shape(linkBlockId, {
      shape: 'block',
      width: 340,
      height: 150,
      block: { type: 'link', link: null },
    })
    await rerender({
      objects: [emptyLink],
      selectRequest: { ids: [linkBlockId], key: 1 },
    })
    await tick()
    await tick()
    const input = container.querySelector<HTMLInputElement>(
      `[data-canvas-object="${linkBlockId}"] input[type="url"]`,
    )
    expect(input).not.toBeNull()
    expect(document.activeElement).toBe(input)
  })
  it('aborts pending async Text creation cleanly if the user switches tools before oncreate resolves', async () => {
    let finishCreate!: (id: CanvasObjectId | null) => void
    const oncreate = vi.fn(
      () =>
        new Promise<CanvasObjectId | null>((resolve) => {
          finishCreate = resolve
        }),
    )
    const { container, surface, pointer, onremove } = setup({ oncreate })
    await fireEvent.click(
      within(container).getByRole('button', { name: 'Text' }),
    )
    await pointer('pointerdown', 200, 200)
    await pointer('pointerup', 200, 200)
    expect(oncreate).toHaveBeenCalledTimes(1)
    await fireEvent.click(
      within(container).getByRole('button', { name: 'Rectangle' }),
    )
    finishCreate(made)
    await Promise.resolve()
    await tick()
    expect(
      within(container)
        .getByRole('button', { name: 'Rectangle' })
        .getAttribute('aria-pressed'),
    ).toBe('true')
    expect(container.querySelector('.canvas-text-editor')).toBeNull()
    expect(onremove).toHaveBeenCalledWith([made])
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(
      within(container)
        .getByRole('button', { name: 'Selection' })
        .getAttribute('aria-pressed'),
    ).toBe('true')
  })
  it('clears stale arrow waypoints on re-attachment, shows dot tooltips, and reports empty drops', async () => {
    const arrowId = canvasObjectId('0190a000-0000-7000-8000-00000000d088')
    const third = canvasObjectId('0190a000-0000-7000-8000-00000000d089')
    const { container, surface, pointer, drag, onchange, debug } = setup({
      objects: [
        shape(first, { x: 40, y: 80, width: 100, height: 60 }),
        shape(second, { x: 260, y: 80, width: 100, height: 60 }),
        shape(third, { x: 260, y: 240, width: 100, height: 60 }),
        shape(arrowId, {
          shape: 'arrow',
          start: first,
          end: second,
          start_anchor: 'e',
          end_anchor: 'w',
          points: [{ x: 200, y: 180 }],
        }),
      ],
    })
    await drag([200, 180], [200, 180])
    const route = debug().routes.get(arrowId)
    const midPt = route?.midpoints.find((m) => m.span >= 36)?.point
    const endPt = route?.path[route.path.length - 1]
    if (!midPt || !endPt) throw new Error('missing arrow points')
    await pointer('pointermove', 200, 180)
    await nextFrame()
    expect(surface.getAttribute('title')).toBe(
      'Drag to move · Double-click to remove',
    )
    await pointer('pointermove', midPt.x, midPt.y)
    await nextFrame()
    expect(surface.getAttribute('title')).toBe('Drag to add a waypoint')
    await pointer('pointermove', endPt.x, endPt.y)
    await nextFrame()
    expect(surface.getAttribute('title')).toBe(
      'Drag to attach this end elsewhere',
    )
    const dragEnd = async (to: [number, number]) => {
      const currentRoute = debug().routes.get(arrowId)
      const pt = currentRoute?.path[currentRoute.path.length - 1]
      if (!pt) throw new Error('missing end dot')
      await pointer('pointerdown', pt.x, pt.y)
      await pointer('pointermove', to[0], to[1])
      await pointer('pointerup', to[0], to[1])
    }
    await dragEnd([500, 350])
    expect(onchange).not.toHaveBeenCalled()
    expect(
      container.querySelector('.canvas-feedback')?.textContent?.trim(),
    ).toBe('Drop on a shape to attach arrow')
    await dragEnd([300, 270])
    expect(onchange).toHaveBeenCalledWith([
      {
        id: arrowId,
        values: { end: third, end_anchor: null, points: [] },
      },
    ])
  })
  it('exits full screen on Escape from a toolbar or expand button even in read-only mode', async () => {
    const { container } = setup({ canWrite: false })
    const expand = within(container).getByRole('button', {
      name: 'Expand canvas to full screen',
    })
    await fireEvent.click(expand)
    const exit = within(container).getByRole('button', {
      name: 'Exit full screen',
    })
    exit.focus()
    await fireEvent.keyDown(exit, { key: 'Escape' })
    expect(
      within(container).getByRole('button', {
        name: 'Expand canvas to full screen',
      }),
    ).toBeTruthy()
  })
  it('fits overflowing diagrams into narrow mobile viewports while preserving desktop 100% framing', async () => {
    const origClientWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientWidth',
    )
    const origClientHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientHeight',
    )
    try {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get: () => 360,
      })
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get: () => 420,
      })
      const mobile = setup({
        objects: [
          shape(first, { x: 32, y: 100, width: 140, height: 80 }),
          shape(second, { x: 480, y: 100, width: 140, height: 80 }),
        ],
      })
      await tick()
      expect(mobile.vp().zoom).toBeLessThan(1)
      mobile.unmount()

      Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get: () => 800,
      })
      const desktop = setup({
        objects: [
          shape(first, { x: 32, y: 100, width: 140, height: 80 }),
          shape(second, { x: 480, y: 100, width: 140, height: 80 }),
        ],
      })
      await tick()
      expect(desktop.vp().zoom).toBe(1)
      desktop.unmount()

      const wideDesktop = setup({
        objects: [
          shape(first, { x: 0, y: 0, width: 140, height: 80 }),
          shape(second, { x: 1400, y: 0, width: 140, height: 80 }),
        ],
      })
      await tick()
      expect(wideDesktop.vp().zoom).toBeLessThan(1)
      wideDesktop.unmount()
    } finally {
      if (origClientWidth)
        Object.defineProperty(
          HTMLElement.prototype,
          'clientWidth',
          origClientWidth,
        )
      else
        delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth
      if (origClientHeight)
        Object.defineProperty(
          HTMLElement.prototype,
          'clientHeight',
          origClientHeight,
        )
      else
        delete (HTMLElement.prototype as { clientHeight?: unknown })
          .clientHeight
    }
  })
  it('shows permanent group badges, tinted block top bars, clear ellipse connectors, and height handle tooltip', async () => {
    const groupedObjects = [
      shape(first, { x: 60, y: 80, width: 100, height: 60, group: 'g1' }),
      shape(second, {
        x: 260,
        y: 80,
        width: 148,
        height: 80,
        shape: 'ellipse',
        group: 'g1',
      }),
    ]
    const { container, pointer, rerender, debug } = setup({
      objects: groupedObjects,
    })
    expect(
      container.querySelector('.canvas-height-handle')?.getAttribute('title'),
    ).toBe('Drag to resize canvas height')
    await pointer('pointerdown', 100, 100)
    await pointer('pointerup', 100, 100)
    expect(debug().selectedGroup).toBe(true)
    expect(debug().selection).toEqual([first, second])
    const ellipseOnly = shape(second, {
      x: 200,
      y: 100,
      width: 148,
      height: 80,
      shape: 'ellipse',
      group: null,
    })
    await rerender({ objects: [ellipseOnly] })
    const nePt = anchorPoint(ellipseOnly, 'ne')
    const cornerDist = Math.hypot(nePt.x - (200 + 148 + 4), nePt.y - (100 - 4))
    expect(cornerDist).toBeGreaterThanOrEqual(20)
    const tinted = setupBlocks({
      objects: [blockObject(blockId, { fill: 'yellow' })],
    })
    expect(tinted.frame()?.classList.contains('tinted')).toBe(true)
  })
})

describe('CanvasBlock pointermove and route performance', () => {
  it('coalesces rapid pointermove bursts to one animation frame and flushes final coordinates on pointerup', async () => {
    const callbacks: FrameRequestCallback[] = []
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        callbacks.push(cb)
        return callbacks.length
      })
    const cancelSpy = vi
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation(() => undefined)
    try {
      const { pointer, onchange, onpointer, debug } = setup()
      const left = () => 100 + (debug().moveOffset?.dx ?? 0)

      await pointer('pointerdown', 150, 130)
      await pointer('pointermove', 160, 135)
      await pointer('pointermove', 175, 142)
      await pointer('pointermove', 210, 165)
      expect(rafSpy).toHaveBeenCalledTimes(1)
      expect(left()).toBe(100)
      expect(onpointer).not.toHaveBeenCalled()
      callbacks.shift()?.(16)
      await tick()
      expect(left()).toBe(160)
      expect(onpointer).toHaveBeenCalledTimes(1)
      expect(onpointer).toHaveBeenLastCalledWith({ x: 210, y: 165 })
      await pointer('pointermove', 235, 205)
      expect(rafSpy).toHaveBeenCalledTimes(2)
      await pointer('pointerup', 235, 205)
      expect(cancelSpy).toHaveBeenCalled()
      expect(onchange).toHaveBeenCalledExactlyOnceWith([
        { id: first, values: { x: 185, y: 175 } },
      ])
    } finally {
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
    }
  })
  it('caches surface bounds across pointermoves, refreshes on pointerdown, and invalidates on scroll', async () => {
    const { pointer, surface, onpointer } = setup()
    let rectTop = 20
    const rectSpy = vi
      .spyOn(surface, 'getBoundingClientRect')
      .mockImplementation(() => new DOMRect(10, rectTop, 800, 420))
    await pointer('pointermove', 110, 120)
    await nextFrame()
    await pointer('pointermove', 130, 140)
    await nextFrame()
    await pointer('pointermove', 150, 160)
    await nextFrame()
    expect(rectSpy).toHaveBeenCalledTimes(1)
    expect(onpointer).toHaveBeenCalledWith({ x: 100, y: 100 })
    rectSpy.mockClear()
    await pointer('pointerdown', 150, 160)
    await pointer('pointermove', 170, 170)
    await nextFrame()
    await pointer('pointermove', 190, 180)
    await nextFrame()
    await pointer('pointerup', 190, 180)
    expect(rectSpy).toHaveBeenCalledTimes(1)
    rectSpy.mockClear()
    rectTop = 60
    const scroller = document.createElement('div')
    document.body.append(scroller)
    try {
      scroller.dispatchEvent(new Event('scroll'))
      expect(rectSpy).not.toHaveBeenCalled()
      onpointer.mockClear()
      await pointer('pointermove', 110, 160)
      await nextFrame()
      expect(rectSpy).toHaveBeenCalledTimes(1)
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(onpointer).toHaveBeenLastCalledWith({ x: 100, y: 100 })
    } finally {
      scroller.remove()
    }
  })
  it('reuses cached arrow routes without JSON.stringify while still rerouting connected arrows', async () => {
    const third = canvasObjectId('0190a000-0000-7000-8000-00000000d099')
    const arrowId = canvasObjectId('0190a000-0000-7000-8000-00000000d098')
    const { pointer, debug } = setup({
      objects: [
        shape(first, { x: 100, y: 100, width: 100, height: 60 }),
        shape(second, { x: 300, y: 100, width: 100, height: 60 }),
        shape(third, { x: 100, y: 260, width: 100, height: 60 }),
        shape(arrowId, {
          shape: 'arrow',
          start: first,
          end: second,
          start_anchor: 'e',
          end_anchor: 'w',
          points: [],
        }),
      ],
    })
    const arrowShaftPath = () => {
      const state = debug()
      return (
        state.boundaryRoutes?.get(arrowId)?.path ??
        state.routes.get(arrowId)?.path
      )
    }

    expect(arrowShaftPath()).toEqual([
      { x: 200, y: 130 },
      { x: 300, y: 130 },
    ])
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    const routeSerializations = () =>
      stringifySpy.mock.calls.filter(
        ([arg]) => Array.isArray(arg) && Array.isArray(arg[0]),
      )
    try {
      await pointer('pointerdown', 150, 290)
      await pointer('pointermove', 210, 290)
      await nextFrame()
      expect(arrowShaftPath()).toEqual([
        { x: 200, y: 130 },
        { x: 300, y: 130 },
      ])
      expect(routeSerializations()).toEqual([])
      await pointer('pointerup', 210, 290)
      await pointer('pointerdown', 150, 130)
      await pointer('pointermove', 190, 130)
      await nextFrame()
      expect(arrowShaftPath()).toEqual([
        { x: 240, y: 130 },
        { x: 300, y: 130 },
      ])
      expect(routeSerializations()).toEqual([])
      await pointer('pointerup', 190, 130)
    } finally {
      stringifySpy.mockRestore()
    }
  })
  it('opens the next-arrow preset popup on second toolbar click or second A/5 press, closes on third press keeping settings, and creates curved or straight arrows', async () => {
    const onstyle = vi.fn()
    const { container, surface, drag, oncreate } = setup({
      onstyle,
      objects: [
        shape(first, { x: 100, y: 100, width: 100, height: 60 }),
        shape(second, { x: 320, y: 160, width: 100, height: 60 }),
      ],
    })
    const arrowBtn = within(container).getByRole('button', { name: 'Arrow' })
    await fireEvent.click(arrowBtn)
    expect(
      within(container).queryByRole('group', {
        name: 'Style of the next object',
      }),
    ).toBeNull()
    await fireEvent.click(arrowBtn)
    const panel = within(container).getByRole('group', {
      name: 'Style of the next object',
    })
    expect(panel).toBeTruthy()
    await fireEvent.click(
      within(panel).getByRole('button', { name: 'Curved arrow' }),
    )
    expect(onstyle).toHaveBeenLastCalledWith(
      expect.objectContaining({ arrow_style: 'curved' }),
    )
    await fireEvent.click(arrowBtn)
    expect(
      within(container).queryByRole('group', {
        name: 'Style of the next object',
      }),
    ).toBeNull()
    await fireEvent.keyDown(surface, { key: 'v' })
    await fireEvent.keyDown(surface, { key: 'a' })
    expect(
      within(container).queryByRole('group', {
        name: 'Style of the next object',
      }),
    ).toBeNull()
    await fireEvent.keyDown(surface, { key: 'a' })
    expect(
      within(container).getByRole('group', {
        name: 'Style of the next object',
      }),
    ).toBeTruthy()
    await fireEvent.keyDown(surface, { key: '1' })
    expect(onstyle).toHaveBeenLastCalledWith(
      expect.objectContaining({ arrow_style: 'straight' }),
    )
    expect(
      within(container).queryByRole('group', {
        name: 'Style of the next object',
      }),
    ).toBeNull()

    await drag([150, 130], [370, 190])
    expect(oncreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        shape: 'arrow',
        arrow_style: 'straight',
      }),
    )
  })
  it('supports independent text colour, text size presets, and editable Position inputs without pos/size linking', async () => {
    const { properties, onchange } = setup({
      objects: [
        shape(first, { x: 100, y: 120, width: 140, height: 80, text: 'Hello' }),
      ],
    })
    await properties(150, 150, 'Text')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Text colour purple' }),
    )
    expect(onchange).toHaveBeenLastCalledWith([
      { id: first, values: { text_color: 'purple' } },
    ])
    await fireEvent.click(screen.getByRole('button', { name: 'Large text' }))
    expect(onchange).toHaveBeenLastCalledWith([
      { id: first, values: { font_size: 'l' } },
    ])

    await fireEvent.click(screen.getByRole('tab', { name: 'Position' }))
    const xInput = screen.getByRole('spinbutton', { name: 'X' })
    await fireEvent.change(xInput, { target: { value: '180' } })
    expect(onchange).toHaveBeenLastCalledWith([
      { id: first, values: { x: 180 } },
    ])
    for (const disallowed of ['x', 'y', 'width', 'height']) {
      expect(
        document.querySelector(`[data-canvas-link="${disallowed}"]`),
      ).toBeNull()
    }
  })
  it('omits Undo/Redo while history is empty, renders them above Zoom when available, and omits them for readers', async () => {
    const onundo = vi.fn()
    const onredo = vi.fn()
    const writable = setup({
      canWrite: true,
      canUndo: false,
      canRedo: false,
      onundo,
      onredo,
    })

    const controls = writable.container.querySelector('.canvas-bottom-controls')
    expect(controls).not.toBeNull()
    expect(
      within(controls as HTMLElement).queryByRole('group', { name: 'History' }),
    ).toBeNull()
    const zoom = within(controls as HTMLElement).getByRole('group', {
      name: 'Zoom',
    })

    await writable.rerender({
      sectionId: 'canvas-history-rerender',
      objects: [shape(first)],
      height: 420,
      canWrite: true,
      canUndo: true,
      canRedo: false,
      onundo,
      onredo,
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
    })

    const history = within(controls as HTMLElement).getByRole('group', {
      name: 'History',
    })
    expect(
      Boolean(
        history.compareDocumentPosition(zoom) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true)

    const undoBtn = within(history).getByRole('button', {
      name: 'Undo',
    }) as HTMLButtonElement
    const redoBtn = within(history).getByRole('button', {
      name: 'Redo',
    }) as HTMLButtonElement
    expect(undoBtn.disabled).toBe(false)
    expect(redoBtn.disabled).toBe(true)
    await fireEvent.click(undoBtn)
    expect(onundo).toHaveBeenCalledTimes(1)

    await writable.rerender({
      sectionId: 'canvas-history-rerender',
      objects: [shape(first)],
      height: 420,
      canWrite: true,
      canUndo: false,
      canRedo: true,
      onundo,
      onredo,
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
    })
    expect(undoBtn.disabled).toBe(true)
    expect(redoBtn.disabled).toBe(false)
    await fireEvent.click(redoBtn)
    expect(onredo).toHaveBeenCalledTimes(1)

    writable.unmount()
    setup({ canWrite: false, canUndo: true, canRedo: true, onundo, onredo })
    expect(screen.queryByRole('group', { name: 'History' })).toBeNull()
    expect(screen.getByRole('group', { name: 'Zoom' })).toBeTruthy()
  })
  it('suppresses arrow connector and anchor dots for objects hidden beneath a higher object', async () => {
    const cover = canvasObjectId('0190a000-0000-7000-8000-00000000d099')
    const { pointer, debug, surface } = setup({
      objects: [
        shape(first, { x: 100, y: 100, width: 100, height: 60 }),
        shape(cover, { x: 150, y: 70, width: 160, height: 120 }),
      ],
    })
    await pointer('pointermove', 200, 130)
    await nextFrame()
    expect(debug().hoverConnector).toBeNull()
    await pointer('pointerdown', 230, 130)
    await pointer('pointerup', 230, 130)
    await pointer('pointermove', 200, 130)
    await nextFrame()
    expect(debug().hoverConnector).toBeNull()
    await pointer('pointermove', 96, 130)
    await nextFrame()
    expect(debug().hoverConnector).toMatchObject({
      object: { id: first },
      anchor: 'w',
    })
    await fireEvent.keyDown(surface, { key: 'a' })
    await pointer('pointermove', 110, 130)
    await nextFrame()
    const visibleAnchors = debug().anchorView?.anchors ?? []
    expect(visibleAnchors).toEqual(['sw', 'w', 'nw'])
    await pointer('pointermove', 200, 130)
    await nextFrame()
    const coverView = debug().anchorView
    expect(coverView?.anchors).toHaveLength(8)
    expect(
      coverView ? anchorPoint(coverView.object, 'w').x : null,
    ).toBe(150)
    const oncreate = vi.fn(async () => null)
    const dragCase = setup({
      objects: [
        shape(first, { x: 100, y: 100, width: 100, height: 60 }),
        shape(cover, { x: 150, y: 70, width: 160, height: 120 }),
      ],
      oncreate,
    })
    await fireEvent.keyDown(dragCase.surface, { key: 'a' })
    await dragCase.pointer('pointerdown', 260, 130)
    await dragCase.pointer('pointermove', 200, 130)
    await nextFrame()
    expect(dragCase.debug().anchorView).toBeNull()
    await dragCase.pointer('pointerup', 200, 130)
    expect(oncreate).not.toHaveBeenCalled()

    await dragCase.pointer('pointerdown', 260, 130)
    await dragCase.pointer('pointermove', 100, 130)
    await nextFrame()
    expect(dragCase.debug().anchorView?.active).toBe('w')
    await dragCase.pointer('pointerup', 100, 130)
    expect(oncreate).toHaveBeenCalledWith(
      expect.objectContaining({
        shape: 'arrow',
        start: cover,
        end: first,
        end_anchor: 'w',
      }),
    )
  })
  it('focuses interactive embed inputs on Enter and falls back to click-focusable wrappers', async () => {
    const listObj = canvasObjectId('0190a000-0000-7000-8000-00000000d0a1')
    const dictObj = canvasObjectId('0190a000-0000-7000-8000-00000000d0a2')
    const { container, pointer, surface } = setup({
      objects: [
        shape(listObj, {
          shape: 'block',
          block: { type: 'list' },
          x: 60,
          y: 80,
          width: 240,
          height: 120,
        }),
        shape(dictObj, {
          shape: 'block',
          block: { type: 'dict' },
          x: 340,
          y: 80,
          width: 240,
          height: 120,
        }),
      ],
    })
    const listHost = container.querySelector<HTMLElement>(
      `[data-canvas-block-content="${listObj}"]`,
    )
    const dictHost = container.querySelector<HTMLElement>(
      `[data-canvas-block-content="${dictObj}"]`,
    )
    if (!listHost || !dictHost) throw new Error('block content hosts missing')

    const listWrapper = document.createElement('div')
    listWrapper.dataset.canvasEmbed = 'list'
    listWrapper.tabIndex = -1
    const listInput = document.createElement('input')
    listInput.type = 'text'
    listInput.setAttribute('aria-label', 'List item 1')
    listWrapper.append(listInput)
    listHost.append(listWrapper)

    const dictWrapper = document.createElement('div')
    dictWrapper.dataset.canvasEmbed = 'dict'
    dictWrapper.tabIndex = -1
    dictWrapper.textContent = 'Read-only entries'
    dictHost.append(dictWrapper)
    await pointer('pointerdown', 120, 90)
    await pointer('pointerup', 120, 90)
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(document.activeElement).toBe(listInput)
    await pointer('pointerdown', 400, 90)
    await pointer('pointerup', 400, 90)
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(document.activeElement).toBe(dictWrapper)
  })
  it('resets the active drawing tool to Select when an inline canvas loses focus or receives an outside click, while keeping the tool while expanded', async () => {
    const outside = document.createElement('button')
    outside.textContent = 'Outside canvas button'
    document.body.append(outside)

    try {
      const { container, oncreate, pointer, surface } = setup({
        objects: [shape(first, { x: 80, y: 120, width: 100, height: 60 })],
      })
      const selectBtn = within(container).getByRole('button', {
        name: 'Selection',
      })
      const rectBtn = within(container).getByRole('button', {
        name: 'Rectangle',
      })
      const expandBtn = within(container).getByRole('button', {
        name: 'Expand canvas to full screen',
      })
      await fireEvent.click(rectBtn)
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.pointerDown(outside)
      expect(selectBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rectBtn.getAttribute('aria-pressed')).toBe('false')
      await pointer('pointerdown', 280, 200)
      await pointer('pointerup', 280, 200)
      expect(oncreate).not.toHaveBeenCalled()
      await fireEvent.click(rectBtn)
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.focusOut(surface, { relatedTarget: outside })
      expect(selectBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rectBtn.getAttribute('aria-pressed')).toBe('false')
      await fireEvent.click(expandBtn)
      await fireEvent.click(rectBtn)
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.focusOut(surface, { relatedTarget: outside })
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
    } finally {
      outside.remove()
    }
  })
  it('remembers last chosen Hand vs Selection in localStorage for canvas blocks and restores it on leave, Escape, sibling sync, and remount', async () => {
    const outside = document.createElement('button')
    outside.textContent = 'Outside canvas block'
    document.body.append(outside)

    try {
      const firstView = setup({
        objects: [shape(first, { x: 80, y: 120, width: 100, height: 60 })],
      })
      const siblingView = setup({
        objects: [shape(second, { x: 240, y: 120, width: 100, height: 60 })],
      })
      const rootEl = firstView.container.querySelector('.canvas-root') as HTMLElement
      const handBtn = within(firstView.container).getByRole('button', {
        name: 'Hand (panning tool)',
      })
      const selectBtn = within(firstView.container).getByRole('button', {
        name: 'Selection',
      })
      const rectBtn = within(firstView.container).getByRole('button', {
        name: 'Rectangle',
      })
      const expandBtn = within(firstView.container).getByRole('button', {
        name: 'Expand canvas to full screen',
      })
      const siblingHandBtn = within(siblingView.container).getByRole('button', {
        name: 'Hand (panning tool)',
      })
      const siblingSelectBtn = within(siblingView.container).getByRole(
        'button',
        { name: 'Selection' },
      )

      expect(selectBtn.getAttribute('aria-pressed')).toBe('true')
      expect(siblingSelectBtn.getAttribute('aria-pressed')).toBe('true')

      await fireEvent.click(handBtn)
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(siblingHandBtn.getAttribute('aria-pressed')).toBe('true')
      expect(
        JSON.parse(
          localStorage.getItem(jsonStorageKey('canvasPointerTool')) ?? 'null',
        ),
      ).toBe('hand')
      expect(localStorage.getItem(jsonStorageKey('mapPointerTool'))).toBeNull()

      await fireEvent.pointerDown(outside)
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(selectBtn.getAttribute('aria-pressed')).toBe('false')
      expect(rootEl.hasAttribute('data-canvas-entered')).toBe(false)

      await fireEvent.click(rectBtn)
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.pointerDown(outside)
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rectBtn.getAttribute('aria-pressed')).toBe('false')

      await firstView.drag([260, 200], [310, 240])
      expect(firstView.oncreate).not.toHaveBeenCalled()
      expect(firstView.vp()).toEqual({ x: 50, y: 40, zoom: 1 })

      await fireEvent.click(rectBtn)
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.focusOut(firstView.surface, { relatedTarget: outside })
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rectBtn.getAttribute('aria-pressed')).toBe('false')

      firstView.surface.focus()
      await fireEvent.keyDown(firstView.surface, { key: 'r' })
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rootEl.hasAttribute('data-canvas-entered')).toBe(true)
      await fireEvent.keyDown(firstView.surface, { key: 'Escape' })
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rootEl.hasAttribute('data-canvas-entered')).toBe(true)
      await fireEvent.keyDown(firstView.surface, { key: 'Escape' })
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rootEl.hasAttribute('data-canvas-entered')).toBe(false)

      await fireEvent.click(rectBtn)
      await firstView.drag([400, 200], [520, 290])
      expect(firstView.oncreate).toHaveBeenCalledOnce()
      await tick()
      expect(selectBtn.getAttribute('aria-pressed')).toBe('true')
      expect(firstView.selectedIds()).toEqual([made])
      await fireEvent.keyDown(firstView.surface, { key: 'Escape' })
      expect(firstView.selectedIds()).toEqual([])
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')

      await fireEvent.click(rectBtn)
      await firstView.drag([400, 200], [520, 290])
      await tick()
      expect(selectBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.pointerDown(outside)
      expect(firstView.selectedIds()).toEqual([])
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')

      await fireEvent.click(expandBtn)
      await fireEvent.click(rectBtn)
      await fireEvent.keyDown(window, { key: 'Escape' })
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rootEl.classList.contains('expanded')).toBe(true)
      await fireEvent.keyDown(window, { key: 'Escape' })
      expect(rootEl.classList.contains('expanded')).toBe(false)
      expect(handBtn.getAttribute('aria-pressed')).toBe('true')

      firstView.unmount()
      siblingView.unmount()

      const remountedReadOnly = setup({ canWrite: false })
      expect(
        within(remountedReadOnly.container)
          .getByRole('button', { name: 'Hand (panning tool)' })
          .getAttribute('aria-pressed'),
      ).toBe('true')
      await fireEvent.pointerDown(outside)
      expect(
        within(remountedReadOnly.container)
          .getByRole('button', { name: 'Hand (panning tool)' })
          .getAttribute('aria-pressed'),
      ).toBe('true')

      localStorage.setItem(
        jsonStorageKey('canvasPointerTool'),
        JSON.stringify('select'),
      )
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: jsonStorageKey('canvasPointerTool'),
        }),
      )
      await tick()
      expect(
        within(remountedReadOnly.container)
          .getByRole('button', { name: 'Selection' })
          .getAttribute('aria-pressed'),
      ).toBe('true')
    } finally {
      outside.remove()
    }
  })
})

describe('CanvasBlock virtualization and viewport-gated embeds', () => {
  it('virtualizes far off-screen objects, gates overscan embed inViewport, and mounts objects when panned or fitted into view', async () => {
    const resizeCallbacks: Array<() => void> = []
    const intersectionCallbacks: Array<IntersectionObserverCallback> = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resizeCallbacks.push(callback)
        }
        observe() {}
        disconnect() {}
      },
    )
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback) {
          intersectionCallbacks.push(callback)
        }
        observe() {}
        disconnect() {}
      },
    )
    try {
      const onViewBlock = canvasObjectId('0190a000-0000-7000-8000-00000000d901')
      const overscanBlock = canvasObjectId(
        '0190a000-0000-7000-8000-00000000d902',
      )
      const farBlock = canvasObjectId('0190a000-0000-7000-8000-00000000d903')
      const farShape = canvasObjectId('0190a000-0000-7000-8000-00000000d904')
      const farArrow = canvasObjectId('0190a000-0000-7000-8000-00000000d905')
      const blob = documentId('0190a000-0000-7000-8000-00000000d9c1')
      const content = embeds()
      const { container, surface, onselection, debug } = setup({
        fitOnMount: false,
        objects: [
          blockObject(onViewBlock, {
            x: 40,
            y: 40,
            width: 200,
            height: 140,
            block: { type: 'image', image: { blob } },
          }),
          blockObject(overscanBlock, {
            x: 860,
            y: 40,
            width: 200,
            height: 140,
            block: { type: 'image', image: { blob } },
          }),
          blockObject(farBlock, {
            x: 2400,
            y: 40,
            width: 200,
            height: 140,
            block: { type: 'image', image: { blob } },
          }),
          shape(farShape, { x: 2700, y: 40, width: 100, height: 60 }),
          shape(farArrow, {
            shape: 'arrow',
            start: farBlock,
            end: farShape,
          }),
        ],
        blockContent: content.blockContent,
      })

      Object.defineProperty(surface, 'clientWidth', {
        configurable: true,
        value: 800,
      })
      Object.defineProperty(surface, 'clientHeight', {
        configurable: true,
        value: 420,
      })
      surface.getBoundingClientRect = () => new DOMRect(0, 0, 800, 420)
      for (const cb of resizeCallbacks) cb()
      await tick()

      const hasVisible = (id: CanvasObjectId) =>
        debug().visibleShown.some((obj) => obj.id === id)
      expect(
        container.querySelector(`[data-canvas-object="${onViewBlock}"]`),
      ).not.toBeNull()
      expect(
        container.querySelector(`[data-canvas-object="${overscanBlock}"]`),
      ).not.toBeNull()
      expect(
        container.querySelector(`[data-canvas-object="${farBlock}"]`),
      ).toBeNull()
      expect(hasVisible(farShape)).toBe(false)
      expect(hasVisible(farArrow)).toBe(false)
      expect(content.context(onViewBlock)?.inViewport).toBe(false)
      expect(content.context(overscanBlock)?.inViewport).toBe(false)

      for (const cb of intersectionCallbacks) {
        cb(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        )
      }
      await tick()

      expect(content.context(onViewBlock)?.inViewport).toBe(true)
      expect(content.context(overscanBlock)?.inViewport).toBe(false)

      await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
      expect(onselection).toHaveBeenLastCalledWith([
        onViewBlock,
        overscanBlock,
        farBlock,
        farShape,
        farArrow,
      ])
      expect(
        container.querySelector(`[data-canvas-object="${farBlock}"]`),
      ).toBeNull()

      for (const cb of intersectionCallbacks) {
        cb(
          [{ isIntersecting: false } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        )
      }
      await tick()
      expect(container.querySelectorAll('.canvas-object')).toHaveLength(0)

      for (const cb of intersectionCallbacks) {
        cb(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        )
      }
      await tick()
      expect(
        container.querySelector(`[data-canvas-object="${onViewBlock}"]`),
      ).not.toBeNull()

      await fireEvent.click(
        within(container).getByRole('button', { name: 'Fit canvas to view' }),
      )
      await tick()
      expect(
        container.querySelector(`[data-canvas-object="${farBlock}"]`),
      ).not.toBeNull()
      expect(hasVisible(farShape)).toBe(true)
      expect(hasVisible(farArrow)).toBe(true)
      expect(content.context(farBlock)?.inViewport).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('ignores plain wheel events on an inline canvas without measuring surface layout', async () => {
    const { surface } = setup()
    const rectSpy = vi.spyOn(surface, 'getBoundingClientRect')
    await fireEvent.wheel(surface, { deltaY: -120 })
    expect(rectSpy).not.toHaveBeenCalled()
  })

  it('cancels orphaned arrow creation, endpoint drags, and move drags when targets are deleted remotely, and prunes stale selection and editingValue', async () => {
    const arrowId = canvasObjectId('0190a000-0000-7000-8000-00000000d901')
    const linkedValId = canvasObjectId('0190a000-0000-7000-8000-00000000d902')
    const thirdId = canvasObjectId('0190a000-0000-7000-8000-00000000d903')
    const oncreate = vi.fn(async () => made as CanvasObjectId | null)
    const onchange = vi.fn()
    const onselection = vi.fn()
    const initialObjects = [
      shape(first, { x: 80, y: 80, width: 100, height: 60 }),
      shape(second, { x: 280, y: 80, width: 100, height: 60 }),
      shape(thirdId, { x: 80, y: 220, width: 100, height: 60 }),
      shape(arrowId, {
        shape: 'arrow',
        start: first,
        end: second,
        x: 0,
        y: 0,
        width: 0,
        height: 0,
      }),
      shape(linkedValId, {
        x: 280,
        y: 220,
        width: 100,
        height: 60,
        textValue: { type: 'integer', value: 7 },
        links: { text: { $ref: page, property: 'count' } },
      }),
    ]
    const { container, rerender, surface, pointer } = setup({
      objects: initialObjects,
      oncreate,
      onchange,
      onselection,
    })

    await fireEvent.click(screen.getByRole('button', { name: 'Arrow' }))
    await pointer('pointerdown', 180, 110, { pointerId: 1 })
    await pointer('pointermove', 240, 110, { pointerId: 1 })
    await nextFrame()
    await rerender({
      sectionId: `canvas-${block}`,
      objects: initialObjects.filter(
        (entry) => entry.id !== first && entry.id !== arrowId,
      ),
      height: 420,
      canWrite: true,
      oncreate,
      onchange,
      onselection,
      onremove: vi.fn(),
      onduplicate: vi.fn(async () => []),
      onlayer: vi.fn(),
      onheight: vi.fn(),
      onlink: vi.fn(),
      onunlink: vi.fn(),
    })
    await pointer('pointerup', 320, 110, { pointerId: 1 })
    expect(oncreate).not.toHaveBeenCalled()

    await fireEvent.click(screen.getByRole('button', { name: 'Selection' }))
    await pointer('pointerdown', 320, 110, { pointerId: 2 })
    await pointer('pointermove', 350, 140, { pointerId: 2 })
    await nextFrame()
    await rerender({
      sectionId: `canvas-${block}`,
      objects: initialObjects.filter(
        (entry) =>
          entry.id !== first && entry.id !== arrowId && entry.id !== second,
      ),
      height: 420,
      canWrite: true,
      oncreate,
      onchange,
      onselection,
      onremove: vi.fn(),
      onduplicate: vi.fn(async () => []),
      onlayer: vi.fn(),
      onheight: vi.fn(),
      onlink: vi.fn(),
      onunlink: vi.fn(),
    })
    await pointer('pointerup', 370, 160, { pointerId: 2 })
    expect(onchange).not.toHaveBeenCalled()
    expect(onselection).toHaveBeenLastCalledWith([])

    await fireEvent.dblClick(surface, { clientX: 320, clientY: 250 })
    await tick()
    expect(container.querySelector('.canvas-value-editor')).not.toBeNull()
    await rerender({
      sectionId: `canvas-${block}`,
      objects: [shape(thirdId, { x: 80, y: 220, width: 100, height: 60 })],
      height: 420,
      canWrite: true,
      oncreate,
      onchange,
      onselection,
      onremove: vi.fn(),
      onduplicate: vi.fn(async () => []),
      onlayer: vi.fn(),
      onheight: vi.fn(),
      onlink: vi.fn(),
      onunlink: vi.fn(),
    })
    await tick()
    expect(container.querySelector('.canvas-value-editor')).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Rectangle' }))
    await pointer('pointerdown', 200, 200, { pointerId: 3 })
    await pointer('pointermove', 280, 260, { pointerId: 3 })
    await nextFrame()
    await pointer('pointerup', 280, 260, { pointerId: 3 })
    await tick()
    expect(oncreate).toHaveBeenCalledTimes(1)
    expect(onselection).toHaveBeenLastCalledWith([made])
  })

  it('pins grabbed objects before DRAG_THRESHOLD so a remote off-viewport move does not unmount and remount them', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(800)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(400)
    try {
      const box = blockObject(first, { x: 100, y: 100, width: 160, height: 100 })
      const onchange = vi.fn()
      const { container, rerender, pointer, debug } = setup({
        fitOnMount: false,
        objects: [box],
        onchange,
      })
      await tick()
      const nodeBefore = container.querySelector(
        `[data-canvas-object="${first}"]`,
      )
      expect(nodeBefore).not.toBeNull()

      await pointer('pointerdown', 140, 110, { pointerId: 1 })
      await rerender({
        sectionId: `canvas-${block}`,
        fitOnMount: false,
        objects: [
          blockObject(first, { x: 4000, y: 4000, width: 160, height: 100 }),
        ],
        height: 420,
        canWrite: true,
        onchange,
        oncreate: vi.fn(async () => null),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
      })
      await tick()
      expect(debug().pinnedIds.has(first)).toBe(true)

      await pointer('pointermove', 170, 140, { pointerId: 1 })
      await nextFrame()
      expect(debug().pinnedIds.has(first)).toBe(true)
      await pointer('pointerup', 170, 140, { pointerId: 1 })
      expect(onchange).toHaveBeenCalledWith([
        { id: first, values: { x: 130, y: 130 } },
      ])
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('broadcasts drag start, sustained healthcheck pings, and drag end, resolves conflicts by smallest UUID, and expires stale remote drags', async () => {
    vi.useFakeTimers()
    try {
      const smallOwner = userId('0190a000-0000-7000-8000-000000000001')
      const largeOwner = userId('0190a000-0000-7000-8000-000000000009')
      const ondrag = vi.fn()
      const onchange = vi.fn()
      const box = shape(first, { x: 100, y: 100, width: 100, height: 60 })
      const baseProps = {
        sectionId: `canvas-${block + 1}`,
        objects: [box],
        height: 420,
        canWrite: true,
        ondrag,
        onchange,
        oncreate: vi.fn(async () => null),
        onremove: vi.fn(),
        onduplicate: vi.fn(async () => []),
        onlayer: vi.fn(),
        onheight: vi.fn(),
        onlink: vi.fn(),
        onunlink: vi.fn(),
      }
      const { rerender, pointer, debug } = setup({
        ...baseProps,
        selfDragOwner: { ownerId: largeOwner, clientId: 2 },
        drags: [],
      })
      const dragState = () =>
        debug().draggingSelfIds.has(first)
          ? 'self'
          : debug().draggingRemoteIds.has(first)
            ? 'remote'
            : null

      await pointer('pointerdown', 140, 120, { pointerId: 1 })
      await pointer('pointerup', 141, 120, { pointerId: 1 })
      await tick()
      expect(ondrag).not.toHaveBeenCalled()

      await pointer('pointerdown', 140, 120, { pointerId: 2 })
      await pointer('pointermove', 170, 140, { pointerId: 2 })
      vi.advanceTimersByTime(20)
      await tick()

      expect(ondrag).toHaveBeenCalledWith({
        ids: [first],
        ownerId: largeOwner,
        ping: 1,
      })
      expect(dragState()).toBe('self')

      vi.advanceTimersByTime(CANVAS_DRAG_PING_MS)
      expect(ondrag).toHaveBeenLastCalledWith({
        ids: [first],
        ownerId: largeOwner,
        ping: 2,
      })
      vi.advanceTimersByTime(CANVAS_DRAG_PING_MS)
      expect(ondrag).toHaveBeenLastCalledWith({
        ids: [first],
        ownerId: largeOwner,
        ping: 3,
      })

      const smallerRemoteDrag: AwarenessCanvasDrag = {
        clientId: 1,
        id: smallOwner,
        name: 'Alice',
        color: '#e03131',
        ownerId: smallOwner,
        ids: [first],
        ping: 1,
      }
      await rerender({
        ...baseProps,
        sectionId: `canvas-${block}`,
        selfDragOwner: { ownerId: largeOwner, clientId: 2 },
        drags: [smallerRemoteDrag],
      })
      await tick()

      expect(ondrag).toHaveBeenLastCalledWith(null)
      expect(dragState()).toBe('remote')
      await pointer('pointerup', 190, 160, { pointerId: 2 })
      expect(onchange).not.toHaveBeenCalled()

      vi.advanceTimersByTime(CANVAS_DRAG_TTL_MS - 1_000)
      await tick()
      expect(dragState()).toBe('remote')

      await rerender({
        ...baseProps,
        sectionId: `canvas-${block}`,
        selfDragOwner: { ownerId: largeOwner, clientId: 2 },
        drags: [{ ...smallerRemoteDrag, ping: 2 }],
      })
      await tick()
      vi.advanceTimersByTime(CANVAS_DRAG_TTL_MS - 1_000)
      await tick()
      expect(dragState()).toBe('remote')

      vi.advanceTimersByTime(1_050)
      await tick()
      expect(dragState()).toBeNull()

      ondrag.mockClear()
      await rerender({
        ...baseProps,
        sectionId: `canvas-${block}`,
        selfDragOwner: { ownerId: smallOwner, clientId: 1 },
        drags: [],
      })
      await tick()

      await pointer('pointerdown', 140, 120, { pointerId: 3 })
      await pointer('pointermove', 175, 145, { pointerId: 3 })
      vi.advanceTimersByTime(20)
      await tick()
      expect(dragState()).toBe('self')

      await rerender({
        ...baseProps,
        sectionId: `canvas-${block}`,
        selfDragOwner: { ownerId: smallOwner, clientId: 1 },
        drags: [
          {
            clientId: 2,
            id: largeOwner,
            name: 'Bob',
            color: '#1971c2',
            ownerId: largeOwner,
            ids: [first],
            ping: 1,
          },
        ],
      })
      await tick()
      expect(dragState()).toBe('self')
      await pointer('pointerup', 175, 145, { pointerId: 3 })
      await tick()
      expect(onchange).toHaveBeenCalledWith([
        { id: first, values: { x: 135, y: 125 } },
      ])
      expect(ondrag).toHaveBeenLastCalledWith(null)
    } finally {
      vi.useRealTimers()
    }
  })
  it('snaps dragged blocks magnetically with alignment guides and lets Alt bypass snapping', async () => {
    const { pointer, onchange, debug } = setup({
      objects: [
        shape(first, { x: 100, y: 100, width: 100, height: 60 }),
        shape(second, { x: 300, y: 240, width: 100, height: 60 }),
      ],
    })

    await pointer('pointerdown', 150, 130)
    await pointer('pointermove', 347, 130)
    await nextFrame()
    const xGuide = debug().snapGuides.find((g) => g.axis === 'x')
    expect(xGuide).toBeDefined()
    expect(xGuide?.at).toBe(300)
    expect(100 + (debug().moveOffset?.dx ?? 0)).toBe(300)

    await pointer('pointerup', 347, 130)
    expect(debug().snapGuides).toEqual([])
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { x: 300, y: 100 } },
    ])

    onchange.mockClear()
    await pointer('pointerdown', 150, 130)
    await pointer('pointermove', 347, 130, { altKey: true })
    await nextFrame()
    expect(debug().snapGuides).toEqual([])
    await pointer('pointerup', 347, 130, { altKey: true })
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { x: 297, y: 100 } },
    ])
  })
  it('supports copy, cut, and paste of selected canvas blocks with cascade and prioritizes canvas payload over lone links', async () => {
    const pastedFirst = canvasObjectId('0190a000-0000-7000-8000-00000000d091')
    const payload = serializeCanvasObjectsClipboard(
      [
        {
          id: first,
          type: 'canvas_object',
          fields: {
            shape: { type: 'string', value: 'rectangle' },
            x: { type: 'float', value: 100 },
            y: { type: 'float', value: 100 },
            width: { type: 'float', value: 100 },
            height: { type: 'float', value: 60 },
            text: { type: 'string', value: 'https://example.com' },
          },
        },
      ],
      'canvas-copy-test',
    )
    const oncopyobjects = vi.fn(() => ({
      payload,
      plain: 'https://example.com',
    }))
    const onpasteobjects = vi.fn(
      async (_payload: unknown, _options: { step: number }) => [pastedFirst],
    )
    const onpastelink = vi.fn()
    const { surface, pointer, onremove } = setup({
      oncopyobjects,
      onpasteobjects,
      onpastelink,
    })

    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)

    const written = new Map<string, string>()
    const copyEvent = new Event('copy', { bubbles: true, cancelable: true })
    Object.defineProperty(copyEvent, 'clipboardData', {
      value: {
        clearData: () => written.clear(),
        setData: (type: string, value: string) => written.set(type, value),
      },
    })
    surface.dispatchEvent(copyEvent)
    expect(copyEvent.defaultPrevented).toBe(true)
    expect(oncopyobjects).toHaveBeenCalledWith([first])
    expect(written.get('text/plain')).toBe('https://example.com')
    expect(written.get('text/html')).toContain('data-planrs-clipboard')

    const html = packClipboardHtml('', { [CANVAS_CLIPBOARD_MIME]: payload })
    const dispatchCanvasPaste = () => {
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', {
        value: {
          files: [],
          items: [],
          types: ['text/html', 'text/plain'],
          getData: (type: string) => {
            if (type === 'text/html') return html
            if (type === 'text/plain') return 'https://example.com'
            return ''
          },
        },
      })
      surface.dispatchEvent(event)
      return event
    }

    const firstPaste = dispatchCanvasPaste()
    expect(firstPaste.defaultPrevented).toBe(true)
    expect(onpastelink).not.toHaveBeenCalled()
    expect(onpasteobjects).toHaveBeenCalledTimes(1)
    expect(onpasteobjects.mock.calls[0]?.[1].step).toBe(1)

    dispatchCanvasPaste()
    expect(onpasteobjects).toHaveBeenCalledTimes(2)
    expect(onpasteobjects.mock.calls[1]?.[1].step).toBe(2)

    const cutEvent = new Event('cut', { bubbles: true, cancelable: true })
    Object.defineProperty(cutEvent, 'clipboardData', {
      value: { clearData: vi.fn(), setData: vi.fn() },
    })
    surface.dispatchEvent(cutEvent)
    expect(cutEvent.defaultPrevented).toBe(true)
    expect(onremove).toHaveBeenCalledOnce()
  })

  it('supports layout gear inside card, dual center resize handles, edge width resize, and keyboard resize mode for width and height', async () => {
    localStorage.clear()
    const { container, onheight } = setup({
      sectionId: 'canvas-layout-gear',
      height: 420,
      objects: [],
    })
    const slot = container.querySelector<HTMLElement>('.canvas-slot')
    const root = container.querySelector<HTMLElement>('.canvas-root')
    const gear = root?.querySelector<HTMLButtonElement>(
      'button[aria-label="Layout settings"]',
    )
    const leftHandle = root?.querySelector<HTMLButtonElement>(
      'button[aria-label="Resize canvas width from left"]',
    )
    const rightHandle = root?.querySelector<HTMLButtonElement>(
      'button[aria-label="Resize canvas width from right"]',
    )
    const heightHandle = root?.querySelector<HTMLElement>(
      '.canvas-height-handle',
    )
    if (!slot || !root || !gear || !leftHandle || !rightHandle || !heightHandle) {
      throw new Error('canvas layout controls missing')
    }

    expect(slot.dataset.align).toBe('center')
    expect(leftHandle.dataset.side).toBe('start')
    expect(rightHandle.dataset.side).toBe('end')
    expect(leftHandle.getAttribute('tabindex')).toBe('-1')
    expect(rightHandle.getAttribute('tabindex')).toBe('-1')
    expect(heightHandle.getAttribute('tabindex')).toBeNull()

    vi.spyOn(slot, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      width: 600,
      height: 420,
      top: 0,
      right: 600,
      bottom: 420,
      left: 0,
      toJSON: () => ({}),
    })

    await fireEvent.pointerDown(rightHandle, {
      button: 0,
      pointerId: 1,
      clientX: 600,
    })
    await fireEvent.pointerUp(rightHandle, { pointerId: 1, clientX: 600 })
    expect(slot.hasAttribute('data-custom-width')).toBe(false)

    await fireEvent.pointerDown(leftHandle, {
      button: 0,
      pointerId: 2,
      clientX: 0,
    })
    await fireEvent.pointerMove(leftHandle, { pointerId: 2, clientX: 40 })
    await fireEvent.pointerUp(leftHandle, { pointerId: 2, clientX: 40 })
    expect(slot.style.getPropertyValue('--canvas-frame-width')).toBe('520px')

    await fireEvent.pointerDown(rightHandle, {
      button: 0,
      pointerId: 3,
      clientX: 600,
    })
    await fireEvent.pointerMove(rightHandle, { pointerId: 3, clientX: 580 })
    await fireEvent.pointerUp(rightHandle, { pointerId: 3, clientX: 580 })
    expect(slot.style.getPropertyValue('--canvas-frame-width')).toBe('560px')

    await fireEvent.click(gear)
    const alignRight = screen.getByRole('button', { name: 'Align right' })
    await fireEvent.click(alignRight)
    expect(slot.dataset.align).toBe('right')
    expect(
      root.querySelectorAll('button.block-resize-handle'),
    ).toHaveLength(1)
    expect(
      root.querySelector<HTMLElement>('button.block-resize-handle')?.dataset
        .side,
    ).toBe('start')

    const alignLeft = screen.getByRole('button', { name: 'Align left' })
    await fireEvent.click(alignLeft)
    expect(slot.dataset.align).toBe('left')
    expect(
      root.querySelectorAll('button.block-resize-handle'),
    ).toHaveLength(1)
    const singleRight = root.querySelector<HTMLButtonElement>(
      'button.block-resize-handle',
    )
    expect(singleRight?.dataset.side).toBe('end')

    const fullBtn = screen.getByRole('button', { name: 'Full width' })
    await fireEvent.click(fullBtn)
    expect(slot.hasAttribute('data-full-width')).toBe(true)

    const resizeBtn = screen.getByRole('button', { name: 'Resize' })
    await fireEvent.click(resizeBtn)
    await tick()

    expect(gear.classList.contains('is-resizing')).toBe(true)
    expect(singleRight?.getAttribute('tabindex')).toBe('0')
    expect(heightHandle.getAttribute('tabindex')).toBe('0')
    expect(document.activeElement).toBe(gear)

    await fireEvent.keyDown(gear, { key: 'ArrowLeft' })
    expect(slot.style.getPropertyValue('--canvas-frame-width')).toBe('576px')

    await fireEvent.keyDown(gear, { key: 'ArrowDown' })
    expect(onheight).toHaveBeenCalledWith(444)

    heightHandle.focus()
    await fireEvent.keyDown(heightHandle, { key: 'ArrowUp' })
    expect(onheight).toHaveBeenCalledWith(396)

    await fireEvent.keyDown(heightHandle, { key: 'Escape' })
    await tick()
    expect(gear.classList.contains('is-resizing')).toBe(false)
    expect(singleRight?.getAttribute('tabindex')).toBe('-1')
    expect(heightHandle.getAttribute('tabindex')).toBeNull()
    expect(document.activeElement).toBe(gear)

    const readOnly = setup({ sectionId: 'canvas-layout-ro', canWrite: false })
    expect(
      readOnly.container.querySelector('button[aria-label="Layout settings"]'),
    ).toBeNull()
    expect(
      readOnly.container.querySelector('button.block-resize-handle'),
    ).toBeNull()
    localStorage.clear()
  })

  it('isolates grid background to a leaf element and keeps --canvas-inverse off canvas-root', async () => {
    const { container, surface, pointer, debug } = setup()
    const root = container.querySelector<HTMLElement>('.canvas-root')
    const canvas = container.querySelector<HTMLCanvasElement>(
      'canvas.canvas-render-layer',
    )
    expect(root?.style.getPropertyValue('--canvas-inverse')).toBe('')
    expect(surface.style.getPropertyValue('--canvas-grid')).toBe('')
    expect(surface.style.getPropertyValue('--canvas-grid-x')).toBe('')
    expect(surface.style.getPropertyValue('--canvas-grid-y')).toBe('')
    expect(canvas).not.toBeNull()
    expect(canvas?.children.length).toBe(0)

    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    expect(debug().selectionBounds).not.toBeNull()
    expect(root?.style.getPropertyValue('--canvas-inverse')).toBe('')
  })

  it('translates multi-selected shapes and internal arrows with translate3d while re-routing boundary arrows', async () => {
    const third = canvasObjectId('0190a000-0000-7000-8000-0000000000f3')
    const internalArrow = canvasObjectId('0190a000-0000-7000-8000-0000000000f4')
    const boundaryArrow = canvasObjectId('0190a000-0000-7000-8000-0000000000f5')
    const { pointer, onchange, debug } = setup({
      objects: [
        shape(first, { x: 100, y: 100, width: 80, height: 60 }),
        shape(second, { x: 260, y: 100, width: 80, height: 60 }),
        shape(third, { x: 520, y: 100, width: 80, height: 60 }),
        shape(internalArrow, {
          shape: 'arrow',
          start: first,
          end: second,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
        }),
        shape(boundaryArrow, {
          shape: 'arrow',
          start: second,
          end: third,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
        }),
      ],
    })
    const beforeInternalPath = debug().routes.get(internalArrow)?.path
    const beforeBoundaryPath = debug().routes.get(boundaryArrow)?.path

    await pointer('pointerdown', 140, 130)
    await pointer('pointerup', 140, 130)
    await pointer('pointerdown', 300, 130, { shiftKey: true })
    await pointer('pointerup', 300, 130, { shiftKey: true })

    await pointer('pointerdown', 140, 130)
    await pointer('pointermove', 190, 170)
    await nextFrame()

    const mid = debug()
    expect(mid.moveOffset).toEqual({ dx: 50, dy: 40 })
    expect(mid.movingShapeIds?.has(first)).toBe(true)
    expect(mid.movingShapeIds?.has(second)).toBe(true)
    expect(mid.rigidArrowIds?.has(internalArrow)).toBe(true)
    expect(mid.routes.get(internalArrow)?.path).toEqual(beforeInternalPath)
    expect(mid.boundaryArrowIds?.has(boundaryArrow)).toBe(true)
    expect(mid.boundaryRoutes?.get(boundaryArrow)?.path).not.toEqual(
      beforeBoundaryPath,
    )
    expect(mid.translateSelectionBox).toBe(true)

    await pointer('pointerup', 190, 170)
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: first, values: { x: 150, y: 140 } },
      { id: second, values: { x: 310, y: 140 } },
    ])
    expect(debug().moveOffset).toBeNull()
  })

  it('adds dragging-many class only when dragging more than 12 objects', async () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      shape(
        canvasObjectId(
          `0190a000-0000-7000-8000-${(0xe000 + i).toString(16).padStart(12, '0')}`,
        ),
        { x: 40 + (i % 7) * 90, y: 40 + Math.floor(i / 7) * 90, width: 60, height: 40 },
      ),
    )
    const { surface, pointer } = setup({ objects: many })
    await pointer('pointerdown', 10, 10)
    await pointer('pointermove', 700, 260)
    await nextFrame()
    await pointer('pointerup', 700, 260)

    await pointer('pointerdown', 70, 60)
    await pointer('pointermove', 110, 90)
    await nextFrame()
    expect(surface.classList.contains('dragging-many')).toBe(true)
    await pointer('pointerup', 110, 90)
    expect(surface.classList.contains('dragging-many')).toBe(false)
  })

  it('pins mounted block embeds across wheel zoom bursts and releases them after zoom settles', async () => {
    vi.useFakeTimers()
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(800)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(400)
    try {
      const edgeBlock = canvasObjectId('0190a000-0000-7000-8000-00000000e901')
      const { container, surface } = setup({
        fitOnMount: false,
        objects: [
          shape(first, { x: 350, y: 170, width: 100, height: 60 }),
          shape(edgeBlock, {
            shape: 'block',
            x: 680,
            y: 300,
            width: 120,
            height: 80,
            block: { type: 'checklist' },
          }),
        ],
      })
      await tick()
      expect(
        container.querySelector(`[data-canvas-object="${edgeBlock}"]`),
      ).not.toBeNull()

      for (let i = 0; i < 15; i += 1) {
        surface.dispatchEvent(
          new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            ctrlKey: true,
            deltaY: -120,
          }),
        )
      }
      await tick()
      expect(surface.classList.contains('zooming')).toBe(true)
      expect(
        container.querySelector(`[data-canvas-object="${edgeBlock}"]`),
      ).not.toBeNull()

      vi.advanceTimersByTime(200)
      await tick()
      expect(surface.classList.contains('zooming')).toBe(false)
      expect(
        container.querySelector(`[data-canvas-object="${edgeBlock}"]`),
      ).toBeNull()
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('pins unselected rigid arrows dragged from outside the viewport while dragging', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(800)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    try {
      const third = canvasObjectId('0190a000-0000-7000-8000-00000000f103')
      const farArrow = canvasObjectId('0190a000-0000-7000-8000-00000000f104')
      const { pointer, debug } = setup({
        fitOnMount: false,
        objects: [
          shape(first, { x: 100, y: 100, width: 100, height: 60, group: 'g1' }),
          shape(second, {
            x: 2400,
            y: 100,
            width: 100,
            height: 60,
            group: 'g1',
          }),
          shape(third, {
            x: 2650,
            y: 100,
            width: 100,
            height: 60,
            group: 'g1',
          }),
          shape(farArrow, {
            shape: 'arrow',
            start: second,
            end: third,
            x: 0,
            y: 0,
            width: 0,
            height: 0,
          }),
        ],
      })
      await tick()
      expect(debug().pinnedIds.has(farArrow)).toBe(false)

      await pointer('pointerdown', 150, 130)
      await pointer('pointermove', 190, 150)
      await nextFrame()

      expect(debug().pinnedIds.has(farArrow)).toBe(true)
      expect(debug().rigidArrowIds?.has(farArrow)).toBe(true)
      expect(debug().moveOffset).toEqual({ dx: 40, dy: 20 })

      await pointer('pointerup', 190, 150)
      expect(debug().pinnedIds.has(farArrow)).toBe(false)
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('refreshes move snap targets when visible objects change remotely mid-drag', async () => {
    const { pointer, rerender, onchange, debug } = setup({
      objects: [
        shape(first, { x: 60, y: 80, width: 100, height: 60 }),
        shape(second, { x: 360, y: 240, width: 100, height: 60 }),
      ],
    })
    await pointer('pointerdown', 100, 100)
    await pointer('pointermove', 150, 120)
    await nextFrame()
    expect(debug().moveOffset).toEqual({ dx: 50, dy: 20 })

    await rerender({
      objects: [
        shape(first, { x: 60, y: 80, width: 100, height: 60 }),
        shape(second, { x: 160, y: 240, width: 100, height: 60 }),
      ],
    })
    await tick()

    await pointer('pointermove', 198, 120)
    await nextFrame()
    expect(debug().moveOffset).toEqual({ dx: 100, dy: 20 })
    const xGuide = debug().snapGuides.find((g) => g.axis === 'x')
    expect(xGuide).toBeDefined()

    await pointer('pointerup', 198, 120)
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: first, values: { x: 160, y: 100 } },
    ])
  })

  it('applies dragTransform to moving group member outlines in partially locked groups', async () => {
    const { pointer, onchange, debug } = setup({
      objects: [
        shape(first, { x: 60, y: 80, width: 100, height: 60, group: 'g1' }),
        shape(second, {
          x: 260,
          y: 80,
          width: 100,
          height: 60,
          group: 'g1',
          locked: ['x', 'y'],
        }),
      ],
    })
    await pointer('pointerdown', 100, 100)
    await pointer('pointermove', 150, 130)
    await nextFrame()

    const mid = debug()
    expect(mid.translateSelectionBox).toBe(false)
    expect(mid.selectedGroup).toBe(true)
    expect(mid.movingShapeIds?.has(first)).toBe(true)
    expect(mid.movingShapeIds?.has(second)).toBe(false)
    expect(mid.moveOffset).toEqual({ dx: 50, dy: 30 })

    await pointer('pointerup', 150, 130)
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: first, values: { x: 110, y: 110 } },
    ])
    expect(debug().moveOffset).toBeNull()
  })

  it('preserves in-flight arrow-waypoint drag when the last moving shape is remotely deleted', async () => {
    const third = canvasObjectId('0190a000-0000-7000-8000-00000000f203')
    const bent = canvasObjectId('0190a000-0000-7000-8000-00000000f204')
    const shapeSecond = shape(second, { x: 340, y: 80, width: 80, height: 60 })
    const shapeThird = shape(third, { x: 340, y: 240, width: 80, height: 60 })
    const bentArrow = shape(bent, {
      shape: 'arrow',
      start: second,
      end: third,
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      points: [{ x: 260, y: 180 }],
    })
    const { pointer, rerender, onchange } = setup({
      objects: [
        shape(first, { x: 60, y: 80, width: 80, height: 60 }),
        shapeSecond,
        shapeThird,
        bentArrow,
      ],
      selectRequest: { ids: [first, bent], key: 1 },
    })
    await tick()

    await pointer('pointerdown', 100, 110)
    await pointer('pointermove', 140, 140)
    await nextFrame()

    await rerender({
      objects: [shapeSecond, shapeThird, bentArrow],
    })
    await tick()

    await pointer('pointerup', 140, 140)
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: bent, values: { points: [{ x: 300, y: 210 }] } },
    ])
  })

  it('clears translate3d transforms and snap guides on Escape and pointercancel mid-move', async () => {
    const { surface, pointer, onchange, debug } = setup({
      objects: [
        shape(first, { x: 60, y: 80, width: 100, height: 60 }),
        shape(second, { x: 160, y: 240, width: 100, height: 60 }),
      ],
    })

    await pointer('pointerdown', 100, 100)
    await pointer('pointermove', 199, 100)
    await nextFrame()
    expect(debug().moveOffset).toEqual({ dx: 100, dy: 0 })
    expect(debug().snapGuides.some((g) => g.axis === 'x')).toBe(true)

    await fireEvent.keyDown(surface, { key: 'Escape' })
    await tick()
    expect(debug().moveOffset).toBeNull()
    expect(debug().snapGuides).toEqual([])
    expect(onchange).not.toHaveBeenCalled()

    await pointer('pointerdown', 100, 100)
    await pointer('pointermove', 199, 100)
    await nextFrame()
    expect(debug().moveOffset).toEqual({ dx: 100, dy: 0 })
    expect(debug().snapGuides.some((g) => g.axis === 'x')).toBe(true)

    await pointer('pointercancel', 199, 100)
    await tick()
    expect(debug().moveOffset).toBeNull()
    expect(debug().snapGuides).toEqual([])
    expect(onchange).not.toHaveBeenCalled()
  })

  it('applies screen-space pixel LOD to shape text while keeping xl text and selected shapes visible', async () => {
    const { container, pointer, debug, vp } = setup({
      objects: [
        shape(first, {
          x: 60,
          y: 80,
          width: 120,
          height: 70,
          text: 'Small label',
          font_size: 'm',
        }),
        shape(second, {
          x: 240,
          y: 80,
          width: 240,
          height: 120,
          text: 'Large 4K heading',
          font_size: 'xl',
        }),
      ],
    })
    const textHidden = (id: CanvasObjectId, fontSize: 'm' | 'xl') => {
      const obj = debug().shown.find((o) => o.id === id)
      return resolveShapeTextHidden(
        fontSize === 'xl' ? 24 : 14,
        obj?.width ?? 120,
        obj?.height ?? 70,
        vp().zoom,
        true,
        debug().detailObjectIds.has(id),
      )
    }
    expect(textHidden(first, 'm')).toBe(false)
    expect(textHidden(second, 'xl')).toBe(false)

    const zoomOut = within(container).getByRole('button', { name: 'Zoom out' })
    const zoomIn = within(container).getByRole('button', { name: 'Zoom in' })
    for (let i = 0; i < 7; i += 1) {
      await fireEvent.click(zoomOut)
    }
    await tick()
    expect(textHidden(first, 'm')).toBe(false)

    await fireEvent.click(zoomOut)
    await tick()

    expect(textHidden(first, 'm')).toBe(true)
    expect(textHidden(second, 'xl')).toBe(false)

    const cur = vp()
    expect(cur.zoom).toBeCloseTo(0.2, 4)
    const sx = cur.x + 120 * cur.zoom
    const sy = cur.y + 115 * cur.zoom
    await pointer('pointerdown', sx, sy)
    await pointer('pointerup', sx, sy)
    await tick()

    expect(textHidden(first, 'm')).toBe(false)

    await pointer('pointerdown', 300, 300)
    await pointer('pointerup', 300, 300)
    await tick()
    expect(textHidden(first, 'm')).toBe(true)

    await fireEvent.click(zoomIn)
    await tick()
    expect(textHidden(first, 'm')).toBe(false)
  })

  it('swaps tiny rich blocks to lightweight draggable skeletons while keeping large 4K blocks and image thumbnails mounted', async () => {
    const smallTable = canvasObjectId('0190a000-0000-7000-8000-00000000f301')
    const largeTable = canvasObjectId('0190a000-0000-7000-8000-00000000f302')
    const photoBlock = canvasObjectId('0190a000-0000-7000-8000-00000000f303')
    const blob = documentId('0190a000-0000-7000-8000-00000000f3c1')
    const content = embeds()
    const { container, surface, pointer, onchange, debug, vp } = setup({
      fitOnMount: false,
      objects: [
        blockObject(smallTable, {
          x: 60,
          y: 80,
          width: 300,
          height: 200,
          block: { type: 'table' },
        }),
        blockObject(largeTable, {
          x: 420,
          y: 80,
          width: 600,
          height: 400,
          block: { type: 'table' },
        }),
        blockObject(photoBlock, {
          x: 60,
          y: 340,
          width: 220,
          height: 150,
          block: { type: 'image', image: { blob } },
        }),
      ],
      blockContent: content.blockContent,
    })

    const zoomOut = within(container).getByRole('button', { name: 'Zoom out' })
    const zoomIn = within(container).getByRole('button', { name: 'Zoom in' })
    for (let i = 0; i < 7; i += 1) {
      await fireEvent.click(zoomOut)
    }
    await tick()

    expect(debug().liveBlockIds.has(smallTable)).toBe(true)
    expect(
      container.querySelector(`[data-canvas-block-content="${smallTable}"]`),
    ).not.toBeNull()

    await fireEvent.click(zoomOut)
    await tick()

    expect(debug().liveBlockIds.has(smallTable)).toBe(false)
    expect(
      container.querySelector(`[data-canvas-block-content="${smallTable}"]`),
    ).toBeNull()
    expect(debug().liveBlockIds.has(largeTable)).toBe(true)
    expect(debug().liveBlockIds.has(photoBlock)).toBe(true)

    const cur = vp()
    expect(cur.zoom).toBeCloseTo(0.2, 4)
    const sx = cur.x + 200 * cur.zoom
    const sy = cur.y + 200 * cur.zoom

    await pointer('pointerdown', sx, sy)
    await pointer('pointermove', sx + 40 * cur.zoom, sy + 20 * cur.zoom, {
      altKey: true,
    })
    await nextFrame()
    await pointer('pointerup', sx + 40 * cur.zoom, sy + 20 * cur.zoom, {
      altKey: true,
    })
    expect(onchange).toHaveBeenCalledWith([
      { id: smallTable, values: { x: 100, y: 100 } },
    ])

    await fireEvent.keyDown(surface, { key: 'Enter' })
    await tick()
    expect(debug().liveBlockIds.has(smallTable)).toBe(true)

    surface.focus()
    await tick()
    expect(debug().liveBlockIds.has(smallTable)).toBe(false)

    await fireEvent.click(zoomIn)
    await tick()
    expect(debug().liveBlockIds.has(smallTable)).toBe(true)
  })

  it('applies screen-space arrow LOD for heads, dasharrays, and tiny elbows while restoring full detail on selection', async () => {
    const third = canvasObjectId('0190a000-0000-7000-8000-00000000f403')
    const tinyArrow = canvasObjectId('0190a000-0000-7000-8000-00000000f404')
    const wideArrow = canvasObjectId('0190a000-0000-7000-8000-00000000f405')
    const { container, rerender, debug, vp } = setup({
      fitOnMount: false,
      objects: [
        shape(first, { x: 40, y: 60, width: 100, height: 60 }),
        shape(second, { x: 220, y: 120, width: 100, height: 60 }),
        shape(third, { x: 760, y: 360, width: 100, height: 60 }),
        shape(tinyArrow, {
          shape: 'arrow',
          start: first,
          end: second,
          start_anchor: 'e',
          end_anchor: 'w',
          arrow_style: 'elbow',
          stroke_style: 'dashed',
          stroke_width: 2,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
        }),
        shape(wideArrow, {
          shape: 'arrow',
          start: first,
          end: third,
          start_anchor: 'e',
          end_anchor: 'w',
          arrow_style: 'elbow',
          stroke_style: 'dashed',
          stroke_width: 4,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
        }),
      ],
    })

    const zoomOut = within(container).getByRole('button', { name: 'Zoom out' })
    const zoomIn = within(container).getByRole('button', { name: 'Zoom in' })
    for (let i = 0; i < 8; i += 1) {
      await fireEvent.click(zoomOut)
    }
    await tick()

    const arrowLod = (id: CanvasObjectId, sw: number) => {
      const state = debug()
      const route = state.routes.get(id)
      const zoom = vp().zoom
      const detail = state.detailObjectIds.has(id)
      const span = route?.bounds
        ? Math.hypot(route.bounds.width, route.bounds.height)
        : 0
      const renderSw = arrowRenderStrokeWidth(sw, zoom)
      return {
        headHidden: resolveArrowHeadHidden(span, renderSw, zoom, detail),
        dashHidden: resolveArrowDashHidden(
          'dashed',
          span,
          renderSw,
          zoom,
          detail,
        ),
        segments: Math.max(0, (route?.path.length ?? 1) - 1),
      }
    }

    expect(arrowLod(tinyArrow, 2).headHidden).toBe(false)
    expect(arrowLod(tinyArrow, 2).dashHidden).toBe(false)
    expect(arrowLod(tinyArrow, 2).segments).toBeGreaterThan(1)

    await fireEvent.click(zoomOut)
    await tick()

    expect(arrowLod(tinyArrow, 2).headHidden).toBe(true)
    expect(arrowLod(tinyArrow, 2).dashHidden).toBe(true)
    expect(arrowLod(tinyArrow, 2).segments).toBe(1)

    expect(arrowLod(wideArrow, 4).headHidden).toBe(false)
    expect(arrowLod(wideArrow, 4).dashHidden).toBe(false)
    expect(arrowLod(wideArrow, 4).segments).toBeGreaterThan(1)

    await rerender({ selectRequest: { ids: [tinyArrow], key: 1 } })
    await tick()
    expect(arrowLod(tinyArrow, 2).headHidden).toBe(false)
    expect(arrowLod(tinyArrow, 2).dashHidden).toBe(false)
    expect(arrowLod(tinyArrow, 2).segments).toBeGreaterThan(1)

    await rerender({ selectRequest: { ids: [], key: 2 } })
    await tick()
    expect(arrowLod(tinyArrow, 2).headHidden).toBe(true)

    await fireEvent.click(zoomIn)
    await tick()
    expect(arrowLod(tinyArrow, 2).headHidden).toBe(false)
    expect(arrowLod(tinyArrow, 2).dashHidden).toBe(false)
    expect(arrowLod(tinyArrow, 2).segments).toBeGreaterThan(1)
  })

  it('updates marquee rectangle cleanly without stale overlays on pointerup or Escape', async () => {
    const { surface, pointer, debug } = setup()
    await pointer('pointerdown', 20, 20)
    await pointer('pointermove', 260, 220)
    await nextFrame()
    expect(debug().marqueeRect).toEqual({
      x: 20,
      y: 20,
      width: 240,
      height: 200,
    })

    await fireEvent.keyDown(surface, { key: 'Escape' })
    await tick()
    expect(debug().marqueeRect).toBeNull()

    await pointer('pointerdown', 20, 20)
    await pointer('pointermove', 180, 140)
    await nextFrame()
    expect(debug().marqueeRect).not.toBeNull()
    await pointer('pointerup', 180, 140)
    await tick()
    expect(debug().marqueeRect).toBeNull()
  })

  it('keeps dasharrays and arrowheads on long 1px dashed and dotted arrows down to 12.5% zoom while hiding them symmetrically on tiny arrows', async () => {
    const third = canvasObjectId('0190a000-0000-7000-8000-00000000f503')
    const fourth = canvasObjectId('0190a000-0000-7000-8000-00000000f504')
    const longDashed = canvasObjectId('0190a000-0000-7000-8000-00000000f505')
    const longDotted = canvasObjectId('0190a000-0000-7000-8000-00000000f506')
    const shortDashed = canvasObjectId('0190a000-0000-7000-8000-00000000f507')
    const { surface, debug, vp } = setup({
      fitOnMount: false,
      objects: [
        shape(first, { x: 40, y: 60, width: 100, height: 60 }),
        shape(second, { x: 210, y: 60, width: 100, height: 60 }),
        shape(third, { x: 640, y: 60, width: 100, height: 60 }),
        shape(fourth, { x: 640, y: 260, width: 100, height: 60 }),
        shape(longDashed, {
          shape: 'arrow',
          start: first,
          end: third,
          start_anchor: 'e',
          end_anchor: 'w',
          arrow_style: 'elbow',
          stroke_style: 'dashed',
          stroke_width: 1,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
        }),
        shape(longDotted, {
          shape: 'arrow',
          start: first,
          end: fourth,
          start_anchor: 's',
          end_anchor: 'w',
          arrow_style: 'curved',
          stroke_style: 'dotted',
          stroke_width: 1,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
        }),
        shape(shortDashed, {
          shape: 'arrow',
          start: first,
          end: second,
          start_anchor: 'e',
          end_anchor: 'w',
          arrow_style: 'straight',
          stroke_style: 'dashed',
          stroke_width: 1,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
        }),
      ],
    })

    const scaleZoom = async (factor: number) => {
      surface.dispatchEvent(
        new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          deltaY: -Math.log(factor) / 0.0015,
        }),
      )
      await tick()
    }
    const lodOf = (
      id: CanvasObjectId,
      strokeStyle: 'dashed' | 'dotted' = 'dashed',
    ) => {
      const route = debug().routes.get(id)
      const zoom = vp().zoom
      const span = route?.bounds
        ? Math.hypot(route.bounds.width, route.bounds.height)
        : 0
      const renderSw = arrowRenderStrokeWidth(1, zoom)
      return {
        headHidden: resolveArrowHeadHidden(span, renderSw, zoom, false),
        dashHidden: resolveArrowDashHidden(
          strokeStyle,
          span,
          renderSw,
          zoom,
          false,
        ),
      }
    }

    await scaleZoom(0.5)
    expect(lodOf(longDashed, 'dashed')).toEqual({
      headHidden: false,
      dashHidden: false,
    })
    expect(lodOf(longDotted, 'dotted')).toEqual({
      headHidden: false,
      dashHidden: false,
    })
    expect(lodOf(shortDashed, 'dashed')).toEqual({
      headHidden: false,
      dashHidden: false,
    })

    await scaleZoom(0.5)
    expect(lodOf(longDashed, 'dashed')).toEqual({
      headHidden: false,
      dashHidden: false,
    })
    expect(lodOf(longDotted, 'dotted')).toEqual({
      headHidden: false,
      dashHidden: false,
    })
    expect(lodOf(shortDashed, 'dashed')).toEqual({
      headHidden: false,
      dashHidden: false,
    })

    await scaleZoom(0.5)
    expect(lodOf(longDashed, 'dashed')).toEqual({
      headHidden: false,
      dashHidden: false,
    })
    expect(lodOf(longDotted, 'dotted')).toEqual({
      headHidden: false,
      dashHidden: false,
    })
    expect(lodOf(shortDashed, 'dashed')).toEqual({
      headHidden: true,
      dashHidden: true,
    })

    await scaleZoom(2)
    expect(lodOf(shortDashed, 'dashed')).toEqual({
      headHidden: false,
      dashHidden: false,
    })
  })

  it('clears marquee and draw previews on middle-button pan interruption, Escape, and pointercancel', async () => {
    const { container, surface, pointer, debug } = setup()

    await pointer('pointerdown', 20, 20)
    await pointer('pointermove', 200, 160)
    await nextFrame()
    expect(debug().marqueeRect).not.toBeNull()

    await pointer('pointerdown', 200, 160, { button: 1, buttons: 4 })
    await tick()
    expect(debug().marqueeRect).toBeNull()
    await pointer('pointerup', 220, 180, { button: 1, buttons: 0 })

    const rectTool = within(container).getByRole('button', {
      name: 'Rectangle',
    })
    await fireEvent.click(rectTool)
    await pointer('pointerdown', 40, 40)
    await pointer('pointermove', 180, 140)
    await nextFrame()
    expect(debug().drawPreview).not.toBeNull()

    await pointer('pointerdown', 180, 140, { button: 1, buttons: 4 })
    await tick()
    expect(debug().drawPreview).toBeNull()
    await pointer('pointerup', 200, 160, { button: 1, buttons: 0 })

    await pointer('pointerdown', 40, 40)
    await pointer('pointermove', 160, 120)
    await nextFrame()
    expect(debug().drawPreview).not.toBeNull()
    await fireEvent.keyDown(surface, { key: 'Escape' })
    await tick()
    expect(debug().drawPreview).toBeNull()

    await pointer('pointerdown', 40, 40)
    await pointer('pointermove', 160, 120)
    await nextFrame()
    expect(debug().drawPreview).not.toBeNull()
    await pointer('pointercancel', 160, 120)
    await tick()
    expect(debug().drawPreview).toBeNull()
  })

  it('restores full LOD detail for selections up to 4 objects while keeping LOD active for 5 or more selected objects', async () => {
    const ids = Array.from({ length: 5 }, (_, i) =>
      canvasObjectId(
        `0190a000-0000-7000-8000-${(0xf600 + i).toString(16).padStart(12, '0')}`,
      ),
    )
    const { container, rerender, debug, vp } = setup({
      fitOnMount: false,
      objects: ids.map((id, i) =>
        shape(id, {
          x: 40 + i * 160,
          y: 80,
          width: 120,
          height: 70,
          text: `Node ${i + 1}`,
          font_size: 'm',
        }),
      ),
    })

    const zoomOut = within(container).getByRole('button', { name: 'Zoom out' })
    for (let i = 0; i < 8; i += 1) {
      await fireEvent.click(zoomOut)
    }
    await tick()

    const hidden = (id: CanvasObjectId) =>
      resolveShapeTextHidden(
        14,
        120,
        70,
        vp().zoom,
        true,
        debug().detailObjectIds.has(id),
      )

    for (const id of ids) {
      expect(hidden(id)).toBe(true)
    }

    await rerender({
      selectRequest: { ids: ids.slice(0, 4), key: 1 },
    })
    await tick()
    for (const id of ids.slice(0, 4)) {
      expect(hidden(id)).toBe(false)
    }
    expect(hidden(ids[4] as CanvasObjectId)).toBe(true)

    await rerender({
      selectRequest: { ids, key: 2 },
    })
    await tick()
    for (const id of ids) {
      expect(hidden(id)).toBe(true)
    }
  })

  it('keeps off-screen overscan rich blocks skeletonized and unpinned during wheel zoom, mounts on pan with edge hysteresis, and promotes on Enter', async () => {
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(800)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    try {
      const overscanTable = canvasObjectId(
        '0190a000-0000-7000-8000-00000000f701',
      )
      const farBottomTable = canvasObjectId(
        '0190a000-0000-7000-8000-00000000f702',
      )
      const content = embeds()
      const { container, surface, pointer, rerender, debug } = setup({
        fitOnMount: false,
        objects: [
          shape(first, { x: 350, y: 170, width: 100, height: 60 }),
          blockObject(overscanTable, {
            x: 920,
            y: 80,
            width: 320,
            height: 200,
            block: { type: 'table' },
          }),
          blockObject(farBottomTable, {
            x: 180,
            y: 2400,
            width: 460,
            height: 220,
            block: { type: 'table' },
          }),
        ],
        blockContent: content.blockContent,
      })
      await tick()

      const overscanContent = () =>
        container.querySelector<HTMLElement>(
          `[data-canvas-block-content="${overscanTable}"]`,
        )
      expect(debug().liveBlockIds.has(overscanTable)).toBe(false)
      expect(overscanContent()).toBeNull()

      await pointer('pointerdown', 400, 200, { button: 1, buttons: 4 })
      await pointer('pointermove', 200, 200, { button: 1, buttons: 4 })
      await nextFrame()
      await pointer('pointerup', 200, 200, { button: 1, buttons: 0 })
      await tick()
      expect(debug().liveBlockIds.has(overscanTable)).toBe(true)
      expect(overscanContent()?.querySelector('.test-embed')).not.toBeNull()

      await pointer('pointerdown', 200, 200, { button: 1, buttons: 4 })
      await pointer('pointermove', 340, 200, { button: 1, buttons: 4 })
      await nextFrame()
      await pointer('pointerup', 340, 200, { button: 1, buttons: 0 })
      await tick()
      expect(debug().liveBlockIds.has(overscanTable)).toBe(true)
      expect(overscanContent()?.querySelector('.test-embed')).not.toBeNull()

      await pointer('pointerdown', 340, 200, { button: 1, buttons: 4 })
      await pointer('pointermove', 420, 200, { button: 1, buttons: 4 })
      await nextFrame()
      await pointer('pointerup', 420, 200, { button: 1, buttons: 0 })
      await tick()
      expect(debug().liveBlockIds.has(overscanTable)).toBe(false)
      expect(overscanContent()).toBeNull()

      await rerender({
        selectRequest: { ids: [overscanTable], key: 1, reveal: false },
      })
      await tick()
      await fireEvent.keyDown(surface, { key: 'Enter' })
      await tick()
      expect(debug().liveBlockIds.has(overscanTable)).toBe(true)
      expect(overscanContent()?.querySelector('.test-embed')).not.toBeNull()

      await fireEvent.keyDown(surface, { key: 'Escape' })
      await tick()
      const zoomOut = within(container).getByRole('button', {
        name: 'Zoom out',
      })
      for (let i = 0; i < 8; i += 1) {
        await fireEvent.click(zoomOut)
      }
      await tick()
      expect(debug().liveBlockIds.has(farBottomTable)).toBe(false)
      expect(
        container.querySelector(`[data-canvas-object="${farBottomTable}"]`),
      ).toBeNull()

      for (let i = 0; i < 10; i += 1) {
        surface.dispatchEvent(
          new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            ctrlKey: true,
            deltaY: -120,
          }),
        )
        await tick()
        expect(debug().liveBlockIds.has(farBottomTable)).toBe(false)
      }
      expect(
        container.querySelector(`[data-canvas-object="${farBottomTable}"]`),
      ).toBeNull()
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })

  it('remounts 120x72 min-size rich blocks after off-screen pan and upgrades skeletonized blocks after wheel zoom settles', async () => {
    vi.useFakeTimers()
    const widthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(800)
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(420)
    try {
      const minBlock = canvasObjectId('0190a000-0000-7000-8000-00000000f801')
      const zoomTable = canvasObjectId('0190a000-0000-7000-8000-00000000f802')
      const content = embeds()
      const { container, surface, pointer, debug } = setup({
        fitOnMount: false,
        objects: [
          blockObject(minBlock, {
            x: 680,
            y: 80,
            width: 120,
            height: 72,
            block: { type: 'table' },
          }),
          blockObject(zoomTable, {
            x: 240,
            y: 120,
            width: 320,
            height: 200,
            block: { type: 'table' },
          }),
        ],
        blockContent: content.blockContent,
      })
      await tick()

      const minContent = () =>
        container.querySelector<HTMLElement>(
          `[data-canvas-block-content="${minBlock}"]`,
        )
      const zoomContent = () =>
        container.querySelector<HTMLElement>(
          `[data-canvas-block-content="${zoomTable}"]`,
        )

      expect(debug().liveBlockIds.has(minBlock)).toBe(true)
      expect(minContent()?.querySelector('.test-embed')).not.toBeNull()

      await pointer('pointerdown', 200, 200, { button: 1, buttons: 4 })
      await pointer('pointermove', 440, 200, { button: 1, buttons: 4 })
      vi.advanceTimersByTime(20)
      await pointer('pointerup', 440, 200, { button: 1, buttons: 0 })
      await tick()
      expect(debug().liveBlockIds.has(minBlock)).toBe(false)
      expect(minContent()).toBeNull()

      await pointer('pointerdown', 440, 200, { button: 1, buttons: 4 })
      await pointer('pointermove', 200, 200, { button: 1, buttons: 4 })
      vi.advanceTimersByTime(20)
      await pointer('pointerup', 200, 200, { button: 1, buttons: 0 })
      await tick()
      expect(debug().liveBlockIds.has(minBlock)).toBe(true)
      expect(minContent()?.querySelector('.test-embed')).not.toBeNull()

      const zoomOut = within(container).getByRole('button', {
        name: 'Zoom out',
      })
      for (let i = 0; i < 8; i += 1) {
        await fireEvent.click(zoomOut)
      }
      await tick()
      expect(debug().liveBlockIds.has(zoomTable)).toBe(false)
      expect(zoomContent()).toBeNull()

      for (let i = 0; i < 10; i += 1) {
        surface.dispatchEvent(
          new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            ctrlKey: true,
            deltaY: -120,
          }),
        )
      }
      await tick()
      expect(debug().liveBlockIds.has(zoomTable)).toBe(false)
      expect(zoomContent()).toBeNull()

      vi.advanceTimersByTime(150)
      await tick()
      expect(debug().liveBlockIds.has(zoomTable)).toBe(true)
      expect(zoomContent()?.querySelector('.test-embed')).not.toBeNull()
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
      vi.useRealTimers()
    }
  })
})
