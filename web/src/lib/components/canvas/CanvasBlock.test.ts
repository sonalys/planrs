import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { createRawSnippet, tick } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import {
  CANVAS_INKS,
  type CanvasObject,
  type CanvasStyle,
  type Point,
} from '@/lib/models/canvas/canvas'
import type { CanvasBlockValue, CanvasEmbedContext } from '@/lib/models/canvas/canvasBlock'
import {
  canvasObjectId,
  type CanvasObjectId,
  documentId,
  userId,
} from '@/lib/models/ids'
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

/**
 * FR-CANVAS-130: a stored value of every property type, what the canvas must
 * show for it, and the control its editor offers.
 */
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

function shape(id: CanvasObjectId, values: Partial<CanvasObject> = {}): CanvasObject {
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
      // A canvas of its own, so no test starts from another one's viewport.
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
  // jsdom lays nothing out: the surface is at the origin, so at 100% a
  // client coordinate is a canvas coordinate.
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
  /** Right click, then the menu's way into the property editor. */
  const properties = async (x: number, y: number, tab?: string) => {
    await menu(x, y)
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Properties…' }))
    if (tab) await fireEvent.click(screen.getByRole('tab', { name: tab }))
  }
  const selectedIds = () =>
    [...view.container.querySelectorAll('.canvas-object.selected')].map(
      (node) => (node as HTMLElement).dataset.canvasObject,
    )
  return {
    ...view,
    ...handlers,
    surface,
    pointer,
    drag,
    menu,
    properties,
    selectedIds,
  }
}

describe('a linked value of every property type on the canvas', () => {
  const linked = (value: unknown) =>
    shape(first, {
      text: '',
      textValue: value,
      links: { text: { $ref: roadmap, property: 'field' } },
    })

  // FR-CANVAS-130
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
    // Never the stored JSON.
    expect(text).not.toMatch(/[[{]"|\$ref|\$user/)
    if (entry.type === 'list') {
      expect(shown?.querySelectorAll('.property-display-chip')).toHaveLength(2)
    }
    if (entry.type === 'boolean') {
      const box = shown?.querySelector<HTMLInputElement>('input[type="checkbox"]')
      expect(box?.checked).toBe(true)
    }
    if (entry.type === 'color') {
      expect(shown?.querySelector('.color-swatch')).not.toBeNull()
    }
  })

  // FR-CANVAS-131
  it.each(EVERY_TYPE)(
    'opens the $type editor on a double click, beside the object',
    async (entry) => {
      const { surface, container } = setup({
        objects: [linked(entry.value)],
        values: valueContext,
      })
      await fireEvent(
        surface,
        new MouseEvent('dblclick', { bubbles: true, clientX: 150, clientY: 130 }),
      )
      const editor = screen.getByRole('group', { name: 'Edit value' })
      expect(editor.contains(entry.control())).toBe(true)
      // The text editor of a plain value does not open.
      expect(container.querySelector('.canvas-text-editor')).toBeNull()
    },
  )

  // FR-CANVAS-131
  it('stores an edit in the type of the property', async () => {
    const { surface, onvalue, rerender } = setup({
      objects: [linked({ type: 'boolean', value: true })],
      values: valueContext,
    })
    surface.focus()
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await fireEvent.keyDown(surface, { key: 'Enter' })
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Property value' }))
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
    // Escape drops the draft, closes the editor, and gives the keys back
    // to the canvas.
    await fireEvent.keyDown(item, { key: 'Escape' })
    expect(screen.queryByRole('group', { name: 'Edit value' })).toBeNull()
    expect(document.activeElement).toBe(surface)
  })

  // FR-CANVAS-131
  it('opens no editor for a reader or a page it cannot write', async () => {
    const { surface } = setup({
      objects: [{ ...linked({ type: 'date', value: '2026-12-24' }), locked: ['text'] }],
      values: valueContext,
    })
    await fireEvent(
      surface,
      new MouseEvent('dblclick', { bubbles: true, clientX: 150, clientY: 130 }),
    )
    expect(screen.queryByRole('group', { name: 'Edit value' })).toBeNull()
  })

  // FR-CANVAS-130
  it('names the object by the value it shows', () => {
    setup({
      objects: [linked({ type: 'reference', value: { $ref: roadmap } })],
      values: valueContext,
    })
    expect(screen.getByRole('img', { name: 'Roadmap' })).toBeTruthy()
  })
})

describe('several canvases on one page', () => {
  // FR-CANVAS-140
  it('keeps the selection, tools, view, and full screen of each canvas apart', async () => {
    const one = setup()
    const two = setup()
    const surfaces = [one.surface, two.surface]
    const world = (index: number) =>
      [one.container, two.container][index]?.querySelector<HTMLElement>(
        '.canvas-world',
      )?.style.transform
    // Select in the first; the second keeps nothing selected.
    await one.pointer('pointerdown', 150, 130)
    await one.pointer('pointerup', 150, 130)
    expect(one.selectedIds()).toEqual([first])
    expect(two.selectedIds()).toEqual([])
    // A tool chosen in the second leaves the first on selection.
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
    // Zooming one leaves the other where it was.
    const zoomIn = within(one.container).getByRole('button', { name: 'Zoom in' })
    await fireEvent.click(zoomIn)
    expect(world(0)).toContain('scale(1.1)')
    expect(world(1)).toContain('scale(1)')
    // Full screen is the first canvas's alone.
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
  // FR-CANVAS-010
  it('draws each object where its document says, bottom to top', () => {
    const { container } = setup()
    const drawn = [...container.querySelectorAll<HTMLElement>('.canvas-object')]
    expect(drawn.map((node) => node.dataset.shape)).toEqual([
      'rectangle',
      'ellipse',
    ])
    expect(drawn[1]?.style.left).toBe('300px')
    expect(drawn[1]?.style.width).toBe('100px')
    expect(drawn[1]?.querySelector('.canvas-shape.ellipse')).not.toBeNull()
    expect(screen.getByRole('img', { name: 'Ship' })).toBeTruthy()
  })

  // FR-CANVAS-020
  it('offers the tools in a toolbar and by their shortcut keys', async () => {
    const { surface } = setup()
    const tool = (name: string) =>
      screen.getByRole('button', { name }).getAttribute('aria-pressed')
    expect(tool('Selection')).toBe('true')
    await fireEvent.keyDown(surface, { key: 'r' })
    expect(tool('Rectangle')).toBe('true')
    await fireEvent.keyDown(surface, { key: '4' })
    expect(tool('Ellipse')).toBe('true')
    await fireEvent.keyDown(surface, { key: 'h' })
    expect(tool('Hand (panning tool)')).toBe('true')
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(tool('Selection')).toBe('true')
  })

  // FR-CANVAS-169, FR-CANVAS-170
  it('shows the key of every toolbar button beneath it', async () => {
    const { surface, onlink } = setup()
    const toolbar = screen.getByRole('toolbar', { name: 'Canvas tools' })
    const keys = within(toolbar)
      .getAllByRole('button')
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
    await fireEvent.keyDown(surface, { key: '7' })
    expect(onlink).toHaveBeenCalledWith(
      null,
      'text',
      expect.stringContaining('data-canvas-add-page'),
      expect.anything(),
      expect.anything(),
    )
  })

  // FR-CANVAS-025, FR-CANVAS-030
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
    // The tool goes back to selection once the shape is drawn.
    expect(
      screen.getByRole('button', { name: 'Selection' }).getAttribute('aria-pressed'),
    ).toBe('true')
    await rerender({
      objects: [shape(first), shape(made, { x: 400, y: 200, shape: 'diamond' })],
    })
    await tick()
    expect(selectedIds()).toEqual([made])
  })

  // FR-CANVAS-023, FR-CANVAS-024
  it('selects by click, adds with Shift, and selects with a box', async () => {
    const { pointer, drag, selectedIds, container } = setup()
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    expect(selectedIds()).toEqual([first])
    expect(
      container.querySelectorAll('[data-canvas-handle]:not([data-canvas-connector])'),
    ).toHaveLength(8)
    await pointer('pointerdown', 350, 130, { shiftKey: true })
    expect(selectedIds()).toEqual([first, second])
    // A press on empty canvas clears the selection.
    await pointer('pointerdown', 20, 300)
    await pointer('pointerup', 20, 300)
    expect(selectedIds()).toEqual([])
    await drag([280, 80], [420, 180])
    expect(selectedIds()).toEqual([second])
  })

  // FR-CANVAS-027
  it('stores the new position once when a drag ends', async () => {
    const { pointer, onchange, container } = setup()
    await pointer('pointerdown', 150, 130)
    await pointer('pointermove', 190, 150)
    await nextFrame()
    expect(onchange).not.toHaveBeenCalled()
    const moving = container.querySelector<HTMLElement>(
      `[data-canvas-object="${first}"]`,
    )
    expect(moving?.style.left).toBe('140px')
    await pointer('pointerup', 190, 150)
    expect(onchange).toHaveBeenCalledTimes(1)
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { x: 140, y: 120 } },
    ])
  })

  // FR-CANVAS-028
  it('resizes the selection from a handle', async () => {
    const { pointer, onchange, container } = setup()
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    const handle = container.querySelector('[data-canvas-handle="se"]')
    if (!handle) throw new Error('no handle')
    await fireEvent(
      handle,
      new MouseEvent('pointerdown', { bubbles: true, clientX: 200, clientY: 160 }),
    )
    await pointer('pointermove', 240, 180)
    await pointer('pointerup', 240, 180)
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { x: 100, y: 100, width: 140, height: 80 } },
    ])
  })

  // FR-CANVAS-029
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

  // FR-CANVAS-031, FR-CANVAS-033, FR-CANVAS-034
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
    // The menu does not come back with the next selection.
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    expect(screen.queryByRole('menu')).toBeNull()
    await pointer('pointerdown', 20, 400)
    await pointer('pointerup', 20, 400)
    await pointer('pointerdown', 350, 130)
    await pointer('pointerup', 350, 130)
    await fireEvent.keyDown(surface, { key: 'd', ctrlKey: true })
    expect(onduplicate).toHaveBeenCalledWith([second])
  })

  // FR-CANVAS-035, FR-CANVAS-100, FR-CANVAS-101, FR-CANVAS-146
  it('opens the menu on a right click, then the property editor, and applies a style', async () => {
    const { pointer, menu, properties, onchange, selectedIds, surface } =
      setup()
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    // Selecting alone opens nothing.
    expect(screen.queryByRole('group', { name: 'Object properties' })).toBeNull()
    await menu(350, 130)
    expect(selectedIds()).toEqual([second])
    expect(screen.getByRole('menu', { name: 'Object actions' })).toBeTruthy()
    expect(screen.queryByRole('group', { name: 'Object properties' })).toBeNull()
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Properties…' }))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('group', { name: 'Object properties' })).toBeTruthy()
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(screen.queryByRole('group', { name: 'Object properties' })).toBeNull()
    expect(selectedIds()).toEqual([second])
    // Empty canvas opens nothing, unless it is inside the selection frame.
    await menu(20, 400)
    expect(screen.queryByRole('menu')).toBeNull()
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await menu(250, 130)
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(selectedIds()).toEqual([first, second])
    await pointer('pointerdown', 20, 400)
    await pointer('pointerup', 20, 400)
    await menu(350, 130)
    // The keyboard reaches the menu without changing the selection.
    await fireEvent.keyDown(surface, { key: 'ContextMenu' })
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(selectedIds()).toEqual([second])
    await properties(150, 130)
    await fireEvent.click(screen.getByRole('button', { name: 'Background blue' }))
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { fill: 'blue' } },
    ])
  })

  // FR-CANVAS-081, FR-CANVAS-082, FR-CANVAS-083
  it('sets the border, the corners, and the text alignment', async () => {
    const { properties, onchange, container, rerender } = setup()
    await properties(150, 130)
    await fireEvent.click(screen.getByRole('button', { name: 'Dashed border' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Straight corners' }))
    await fireEvent.click(screen.getByRole('tab', { name: 'Text' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Align text left' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Align text bottom' }))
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
    const drawn = container.querySelector<HTMLElement>(
      `[data-canvas-object="${first}"]`,
    )
    expect(drawn?.style.justifyContent).toBe('flex-start')
    expect(drawn?.style.alignItems).toBe('flex-end')
    const outline = drawn?.querySelector<HTMLElement>('.canvas-shape')
    expect(outline?.classList.contains('sharp')).toBe(true)
    expect(outline?.style.border).toContain('dashed')
  })

  // FR-CANVAS-158
  it('draws a shape with no border as its background alone', async () => {
    const { properties, onchange, container, rerender } = setup()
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
    const art = (id: CanvasObjectId) =>
      Array.from(
        container
          .querySelector(`[data-canvas-object="${id}"]`)
          ?.querySelectorAll<HTMLElement>('.canvas-shape, .canvas-line') ?? [],
      )
    const [box] = art(first)
    expect(box?.style.borderStyle).toBe('none')
    expect(box?.getAttribute('style')).not.toContain('var(--ink-ink-stroke)')
    expect(box?.style.background).toContain('var(--ink-yellow-fill)')
    // A diamond keeps its background and draws none of its four sides.
    const diamond = art(second)
    expect(diamond).toHaveLength(1)
    expect(diamond[0]?.classList.contains('canvas-line')).toBe(false)
    expect(diamond[0]?.style.background).toContain('var(--ink-green-fill)')
  })

  // FR-CANVAS-159, FR-CANVAS-163, FR-CANVAS-164
  it('keeps the line of an arrow when no border is chosen', async () => {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d0a4')
    const { properties, pointer, drag, onchange, oncreate, surface } = setup({
      objects: [
        shape(first),
        shape(second, { x: 300, y: 100 }),
        shape(arrow, { shape: 'arrow', start: first, end: second }),
      ],
    })
    // An arrow alone is offered no None.
    await properties(250, 130)
    expect(screen.getByRole('group', { name: 'Object properties' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'No border' })).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Solid border', pressed: true }),
    ).toBeTruthy()
    // None for a selection with an arrow leaves the arrow's border alone.
    await fireEvent.keyDown(surface, { key: 'Escape' })
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await properties(150, 130)
    await fireEvent.click(screen.getByRole('button', { name: 'No border' }))
    expect(onchange).toHaveBeenLastCalledWith([
      { id: first, values: { stroke_style: 'none' } },
      { id: second, values: { stroke_style: 'none' } },
    ])
    // The next object's border is now None; a new arrow still gets a line.
    await pointer('pointerdown', 20, 400)
    await pointer('pointerup', 20, 400)
    // FR-CANVAS-246: 1st press activates Arrow with last preset; 2nd press opens preset popup.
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

  // FR-CANVAS-163, FR-CANVAS-171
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
        ...changes.find((change: { id: CanvasObjectId }) => change.id === object.id)
          ?.values,
      })),
    })
    expect(
      screen.getByRole('button', { name: 'No border', pressed: true }),
    ).toBeTruthy()
  })

  // FR-CANVAS-167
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
    // FR-CANVAS-246: 1st click selects Rectangle with remembered preset; 2nd click opens style popup.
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
    await fireEvent.click(screen.getByRole('button', { name: 'Background blue' }))
    expect(onstyle).toHaveBeenLastCalledWith({ ...nextStyle, fill: 'blue' })
    await drag([400, 200], [500, 280])
    // The app had not handed back the new choice: the given style is drawn.
    expect(oncreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ ...nextStyle, shape: 'rectangle' }),
    )
    // A choice made for objects on the canvas is remembered too.
    await properties(150, 130)
    await fireEvent.click(screen.getByRole('button', { name: 'Dashed border' }))
    expect(onstyle).toHaveBeenLastCalledWith({
      ...nextStyle,
      stroke_style: 'dashed',
    })
  })

  // FR-CANVAS-160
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

  // FR-CANVAS-083, FR-CANVAS-161
  it('starts a text centred on the click, or aligned as the panel says', async () => {
    const { pointer, oncreate, surface } = setup()
    await fireEvent.keyDown(surface, { key: 't' })
    await pointer('pointerdown', 400, 300)
    await pointer('pointerup', 400, 300)
    // One line is 28 high; the box is 120 wide around the click.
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
    // FR-CANVAS-246: 1st press activates Text; 2nd press opens Text preset popup.
    await fireEvent.keyDown(surface, { key: 't' })
    await fireEvent.keyDown(surface, { key: 't' })
    // Text tool shows Text controls directly without a Card tab (FR-CANVAS-230).
    await fireEvent.click(screen.getByRole('button', { name: 'Align text left' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Align text top' }))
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

  // FR-CANVAS-162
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
    // One line still: the height and the top stay.
    expect(values).not.toHaveProperty('y')
  })

  // FR-CANVAS-162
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

  // FR-CANVAS-162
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
    // FR-CANVAS-170: a 7 typed into the text is text, not a command.
    await fireEvent.keyDown(editor, { key: '7' })
    expect(onlink).not.toHaveBeenCalled()
    await fireEvent.input(editor, { target: { value: 'Hi' } })
    await fireEvent.keyDown(editor, { key: 'Escape' })
    expect(onchange).toHaveBeenLastCalledWith([
      { id: first, values: { text: 'Hi' } },
    ])
  })

  // FR-CANVAS-035, FR-CANVAS-145, FR-CANVAS-146
  it('offers the style of the next object while a drawing tool is chosen', async () => {
    const { drag, oncreate, onchange } = setup()
    const rectBtn = screen.getByRole('button', { name: 'Rectangle' })
    // FR-CANVAS-246: 1st click uses last preset; 2nd click opens style popup.
    await fireEvent.click(rectBtn)
    expect(
      screen.queryByRole('group', { name: 'Style of the next object' }),
    ).toBeNull()
    await fireEvent.click(rectBtn)
    // A new object starts with the Ink stroke and no background.
    expect(
      screen.getByRole('button', { name: 'Stroke ink', pressed: true }),
    ).toBeTruthy()
    expect(
      screen.getByRole('button', { name: 'Background none', pressed: true }),
    ).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Background yellow' }))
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

  // FR-CANVAS-146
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
    // No picker of free colours.
    expect(screen.queryByRole('textbox', { name: /hex/i })).toBeNull()
    expect(screen.queryByLabelText(/custom/i)).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Stroke teal' }))
    expect(onchange).toHaveBeenCalledWith([
      { id: first, values: { stroke: 'teal' } },
    ])
    // Text colour lives in the Text tab independently of border Stroke (FR-CANVAS-229).
    await fireEvent.click(screen.getByRole('tab', { name: 'Text' }))
    expect(swatches('Text colour')).toEqual(
      inks.map(({ name, label }) => ({
        name: `Text colour ${label.toLowerCase()}`,
        title: label,
        pressed: String(name === 'ink'),
        paint: `var(--ink-${name}-stroke)`,
      })),
    )
    // Position tab shows editable X/Y/Width/Height without link controls (FR-CANVAS-230, FR-CANVAS-232).
    await fireEvent.click(screen.getByRole('tab', { name: 'Position' }))
    expect(screen.getByRole('spinbutton', { name: 'X' })).toHaveValue(100)
    expect(screen.queryByRole('button', { name: /Link X/i })).toBeNull()
  })

  // FR-CANVAS-143, FR-CANVAS-229
  it('draws strokes, text, and backgrounds in the variables of their inks', () => {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d0a3')
    const { container } = setup({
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
    const drawn = (id: CanvasObjectId) =>
      container.querySelector<HTMLElement>(`[data-canvas-object="${id}"]`)
    const styles = (id: CanvasObjectId) =>
      Array.from(
        drawn(id)?.querySelectorAll<HTMLElement>('.canvas-shape, .canvas-line') ??
          [],
        (node) => node.getAttribute('style') ?? '',
      ).join(' ')

    // Text colour uses `text_color` independently of border `stroke` (FR-CANVAS-229).
    expect(drawn(first)?.getAttribute('style')).toContain(
      'color: var(--ink-blue-stroke)',
    )
    expect(styles(first)).toContain('var(--ink-red-stroke)')
    expect(styles(first)).toContain('var(--ink-yellow-fill)')
    expect(drawn(second)?.getAttribute('style')).toContain(
      'color: var(--ink-ink-stroke)',
    )
    expect(styles(second)).toContain('var(--ink-blue-stroke)')
    expect(styles(second)).toContain('var(--ink-green-fill)')
    expect(styles(arrow)).toContain('var(--ink-violet-stroke)')
    // Nothing is drawn in a colour of its own.
    expect(container.innerHTML).not.toMatch(/#[0-9a-f]{6}/i)
  })

  // FR-CANVAS-090, FR-CANVAS-091
  it('draws an arrow from one object to another with the arrow tool', async () => {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d009')
    const { drag, oncreate, container, rerender, surface } = setup()
    await fireEvent.keyDown(surface, { key: 'a' })
    // A drag that ends on empty canvas, or starts there, makes nothing.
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
    // Pressed and released away from any point: both ends have none.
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
    const drawn = container.querySelector(`[data-canvas-object="${arrow}"]`)
    const lines = [...(drawn?.querySelectorAll<HTMLElement>('.canvas-line') ?? [])]
    // One stretch from the edge of the first box to the edge of the second,
    // touching both, and the two strokes of the head.
    expect(lines).toHaveLength(3)
    expect(lines[0]?.style.left).toBe('200px')
    expect(lines[0]?.style.width).toBe('100px')
    expect(screen.getByRole('img', { name: 'Arrow' })).toBeTruthy()
  })

  // FR-CANVAS-096, FR-CANVAS-097, FR-CANVAS-227
  it('proposes a border arrow dot on hover without selection, leaving the selection box for resize only', async () => {
    const { pointer, oncreate, container } = setup()
    // Selecting a shape shows resize handles only — zero connector dots on the selection box.
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    expect(container.querySelectorAll('[data-canvas-handle]')).toHaveLength(8)
    expect(container.querySelectorAll('[data-canvas-connector]')).toHaveLength(0)

    // Deselect, then hover near the east border of the first shape (x=200, y=130):
    // one border connector dot appears directly on the shape outline.
    await pointer('pointerdown', 10, 10)
    await pointer('pointerup', 10, 10)
    await pointer('pointermove', 204, 130)
    await nextFrame()
    const dots = container.querySelectorAll('[data-canvas-connector]')
    expect(dots).toHaveLength(1)
    const east = container.querySelector('[data-canvas-connector="e"]')
    if (!east) throw new Error('no east dot')
    await fireEvent(
      east,
      new MouseEvent('pointerdown', { bubbles: true, clientX: 200, clientY: 130 }),
    )
    await pointer('pointermove', 300, 140)
    await nextFrame()
    // While it is pulled, the arrow is drawn from the point it left.
    const pending = container.querySelector('.canvas-arrow.pending .canvas-line')
    expect((pending as HTMLElement | null)?.style.left).toBe('200px')
    // A line is placed by its top edge, half its width above the point.
    expect((pending as HTMLElement | null)?.style.top).toBe('129px')
    await pointer('pointerup', 350, 130)
    expect(oncreate).toHaveBeenCalledWith(
      expect.objectContaining({
        shape: 'arrow',
        start: first,
        end: second,
        start_anchor: 'e',
      }),
    )
    // Dropped in the middle of the ellipse, away from its points.
    expect(oncreate).toHaveBeenCalledWith(
      expect.not.objectContaining({ end_anchor: expect.anything() }),
    )
  })

  // FR-CANVAS-099, FR-CANVAS-091, FR-CANVAS-227
  it('catches the ends of an arrow on the nearest connection point', async () => {
    const { pointer, oncreate, container } = setup()
    // Hover near the south-east corner of the unselected first shape (200, 160).
    await pointer('pointermove', 202, 162)
    await nextFrame()
    const corner = container.querySelector('[data-canvas-connector="se"]')
    if (!corner) throw new Error('no corner dot')
    await fireEvent(
      corner,
      new MouseEvent('pointerdown', { bubbles: true, clientX: 200, clientY: 160 }),
    )
    // Near the ellipse, its points are shown; within reach of the left one,
    // that point is taken.
    await pointer('pointermove', 285, 140)
    await nextFrame()
    expect(container.querySelectorAll('[data-canvas-anchor]')).toHaveLength(8)
    expect(container.querySelector('.canvas-anchor.active')).toBeNull()
    await pointer('pointermove', 296, 134)
    await nextFrame()
    expect(
      container.querySelector('.canvas-anchor.active')?.getAttribute(
        'data-canvas-anchor',
      ),
    ).toBe('w')
    await pointer('pointerup', 296, 134)
    expect(oncreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        start: first,
        end: second,
        start_anchor: 'se',
        end_anchor: 'w',
      }),
    )
    expect(container.querySelector('[data-canvas-anchor]')).toBeNull()
    // The arrow tool starts at a point within reach of the press, too, and
    // shows the points of the shape it hovers.
    await fireEvent.keyDown(container.querySelector('.canvas-surface') as Element, {
      key: 'a',
    })
    await pointer('pointermove', 150, 130)
    await nextFrame()
    expect(container.querySelectorAll('[data-canvas-anchor]')).toHaveLength(8)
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

  // FR-CANVAS-102
  it('attaches an end of the selected arrow somewhere else', async () => {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d009')
    const third = canvasObjectId('0190a000-0000-7000-8000-00000000d00a')
    const { pointer, onchange, container } = setup({
      objects: [
        shape(first),
        shape(second, { x: 300, y: 100 }),
        shape(third, { x: 300, y: 300 }),
        shape(arrow, { shape: 'arrow', start: first, end: second }),
      ],
    })
    await pointer('pointerdown', 250, 131)
    await pointer('pointerup', 250, 131)
    const end = () => {
      const handle = container.querySelector('[data-canvas-end="end"]')
      if (!handle) throw new Error('no end handle')
      return handle
    }
    expect(container.querySelector('[data-canvas-end="start"]')).toBeTruthy()
    const dragEnd = async (x: number, y: number) => {
      await fireEvent(
        end(),
        new MouseEvent('pointerdown', { bubbles: true, clientX: 296, clientY: 130 }),
      )
      await pointer('pointermove', x, y)
      await pointer('pointerup', x, y)
    }
    // Another point of the same shape.
    await dragEnd(352, 163)
    expect(onchange).toHaveBeenCalledTimes(1)
    expect(onchange).toHaveBeenLastCalledWith([
      { id: arrow, values: { end: second, end_anchor: 's' } },
    ])
    // Another shape, away from its points.
    await dragEnd(350, 330)
    expect(onchange).toHaveBeenCalledTimes(2)
    expect(onchange).toHaveBeenLastCalledWith([
      { id: arrow, values: { end: third, end_anchor: null } },
    ])
    // Empty canvas, or where it already is: nothing changes.
    await dragEnd(600, 400)
    await dragEnd(350, 130)
    expect(onchange).toHaveBeenCalledTimes(2)
    // A click on the handle, on the point it already sits on, is no drag.
    await fireEvent(
      end(),
      new MouseEvent('pointerdown', { bubbles: true, clientX: 300, clientY: 130 }),
    )
    await pointer('pointerup', 300, 130)
    expect(onchange).toHaveBeenCalledTimes(2)
  })

  // FR-CANVAS-091, FR-CANVAS-096, FR-CANVAS-227
  it('makes no arrow from a click, however near a point it is', async () => {
    const { pointer, oncreate, container, surface } = setup({
      objects: [shape(first), shape(second, { x: 210, y: 100 })],
    })
    // Hover near the east border of the first shape (inside its right edge, away from second at x=210) without selecting it.
    await pointer('pointermove', 192, 130)
    await nextFrame()
    const east = container.querySelector('[data-canvas-connector="e"]')
    if (!east) throw new Error('no east dot')
    await fireEvent(
      east,
      new MouseEvent('pointerdown', { bubbles: true, clientX: 200, clientY: 130 }),
    )
    await pointer('pointerup', 200, 130)
    await fireEvent.keyDown(surface, { key: 'a' })
    await pointer('pointerdown', 205, 130)
    await pointer('pointermove', 206, 131)
    await pointer('pointerup', 206, 131)
    expect(oncreate).not.toHaveBeenCalled()
    // The same press, dragged, does.
    await pointer('pointerdown', 205, 130)
    await pointer('pointermove', 212, 131)
    await pointer('pointerup', 212, 131)
    expect(oncreate).toHaveBeenCalledTimes(1)
  })

  // FR-CANVAS-092
  it('adds, moves, and removes the dots an arrow passes through', async () => {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d009')
    const { pointer, onchange, container, rerender, surface } = setup({
      objects: [
        shape(first),
        shape(second, { x: 300, y: 100 }),
        shape(arrow, { shape: 'arrow', start: first, end: second }),
      ],
    })
    // Select the arrow by its line.
    await pointer('pointerdown', 250, 131)
    await pointer('pointerup', 250, 131)
    const middle = container.querySelector('[data-canvas-midpoint="0"]')
    if (!middle) throw new Error('no midpoint')
    await fireEvent(
      middle,
      new MouseEvent('pointerdown', { bubbles: true, clientX: 250, clientY: 130 }),
    )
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
    // A dot pulled out of a stretch after the first dot goes after it.
    const later = [
      ...container.querySelectorAll<HTMLElement>('[data-canvas-midpoint="1"]'),
    ].at(-1)
    if (!later) throw new Error('no later midpoint')
    const at = {
      x: Number.parseFloat(later.style.left),
      y: Number.parseFloat(later.style.top),
    }
    await fireEvent(
      later,
      new MouseEvent('pointerdown', { bubbles: true, clientX: at.x, clientY: at.y }),
    )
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
    const dot = container.querySelector('[data-canvas-point="0"]')
    if (!dot) throw new Error('no dot')
    await fireEvent(
      dot,
      new MouseEvent('dblclick', { bubbles: true, clientX: 250, clientY: 220 }),
    )
    expect(onchange).toHaveBeenLastCalledWith([
      { id: arrow, values: { points: [] } },
    ])
    expect(surface).toBeTruthy()
  })

  /** Two boxes joined by an arrow bent through two dots, the arrow selected. */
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
    // Select the arrow where its line passes through the first dot.
    await view.pointer('pointerdown', 250, 220)
    await view.pointer('pointerup', 250, 220)
    const dot = (index: number) => {
      const element = view.container.querySelector<HTMLElement>(
        `[data-canvas-point="${index}"]`,
      )
      if (!element) throw new Error(`no dot ${index}`)
      return element
    }
    const press = (
      target: Element,
      type: string,
      x: number,
      y: number,
      init: { button?: number; pointerType?: string } = {},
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
          { pointerType: init.pointerType ?? 'mouse' },
        ),
      )
    return { ...view, arrow, dot, press }
  }

  // FR-CANVAS-092
  it('removes a dot double-clicked although the clicks reach the canvas', async () => {
    const { pointer, onchange, arrow } = await bentArrow()
    // The press on the dot captured the pointer, so the browser sends the
    // double click to the canvas, at the dot.
    await pointer('dblclick', 331, 222)
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: arrow, values: { points: [{ x: 250, y: 220 }] } },
    ])
  })

  // FR-CANVAS-148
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

  // FR-CANVAS-148, FR-CANVAS-150
  it('offers Remove dot when a dot is held on a touch screen, moving nothing', async () => {
    vi.useFakeTimers()
    try {
      const { dot, press, surface, onchange, arrow } = await bentArrow()
      await press(dot(0), 'pointerdown', 250, 220, { pointerType: 'touch' })
      // A finger trembles less than the 3 pixels a drag needs.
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

  // FR-CANVAS-148
  it('withdraws Remove dot when that dot moves while the menu is open', async () => {
    const { dot, press, rerender, arrow } = await bentArrow()
    await press(dot(1), 'contextmenu', 330, 220, { button: 2 })
    expect(screen.getByRole('menuitem', { name: 'Remove dot' })).toBeTruthy()
    // Someone else removes the first dot: index 1 no longer names it.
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
    expect(screen.getByRole('menuitem', { name: 'Remove all dots' })).toBeTruthy()
  })

  // FR-CANVAS-148, FR-CANVAS-150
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

  // FR-CANVAS-149
  it('offers Remove all dots for an arrow with dots, from the keyboard too', async () => {
    const { surface, onchange, arrow, rerender, menu } = await bentArrow()
    await fireEvent.keyDown(surface, { key: 'ContextMenu' })
    // Opened away from a dot, the menu has no single dot to remove.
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
    // Straight already, and a box: nothing to remove.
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

  // FR-CANVAS-150
  it('moves a dot only once a drag goes 3 pixels', async () => {
    const { container, dot, press, pointer, onchange, arrow } =
      await bentArrow()
    // A click on a dot, and on a faint dot, leaves the path as it was.
    await press(dot(0), 'pointerdown', 250, 220)
    await pointer('pointermove', 252, 221)
    await pointer('pointerup', 252, 221)
    const faint = container.querySelector<HTMLElement>('[data-canvas-midpoint]')
    if (!faint) throw new Error('no faint dot')
    const at = {
      x: Number.parseFloat(faint.style.left),
      y: Number.parseFloat(faint.style.top),
    }
    await press(faint, 'pointerdown', at.x, at.y)
    await pointer('pointermove', at.x + 1, at.y + 2)
    await pointer('pointerup', at.x + 1, at.y + 2)
    expect(onchange).not.toHaveBeenCalled()
    // Further than that, it is a drag.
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

  /** A finger on the canvas: a touch pointer of its own. */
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

  // FR-CANVAS-151, FR-CANVAS-152
  it('scrolls and zooms with two fingers about the point between them', async () => {
    const { surface, container, onchange, pointer, selectedIds } = setup()
    const world = () =>
      container.querySelector<HTMLElement>('.canvas-world')?.style.transform
    await pointer('pointerdown', 350, 130)
    await pointer('pointerup', 350, 130)
    expect(selectedIds()).toEqual([second])
    // The first finger lands on a box, which would select it and start a
    // move; the second turns that into scrolling and keeps the selection.
    await finger(surface, 'pointerdown', 1, 150, 130)
    expect(selectedIds()).toEqual([first])
    await finger(surface, 'pointerdown', 2, 250, 130)
    expect(selectedIds()).toEqual([second])
    // Apart to twice the distance: twice the zoom, and the canvas point that
    // was between the fingers, (200, 130), is between them still, at
    // (250, 130): 200 × 2 − 150 = 250.
    await finger(surface, 'pointermove', 2, 350, 130)
    await nextFrame()
    expect(world()).toBe('translate(-150px, -130px) scale(2)')
    // Both down by 50: the view follows.
    await finger(surface, 'pointermove', 1, 150, 180)
    await finger(surface, 'pointermove', 2, 350, 180)
    await nextFrame()
    expect(world()).toBe('translate(-150px, -80px) scale(2)')
    // Never past 400%.
    await finger(surface, 'pointermove', 2, 3000, 180)
    await nextFrame()
    expect(world()).toMatch(/scale\(4\)$/)
    await finger(surface, 'pointerup', 2, 3000, 180)
    await finger(surface, 'pointerup', 1, 150, 180)
    // The box under the first finger stayed where it was.
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-CANVAS-152
  it('abandons a drawing when a second finger lands, and the finger left starts nothing', async () => {
    vi.useFakeTimers()
    try {
      const { surface, container, oncreate } = setup()
      const world = () =>
        container.querySelector<HTMLElement>('.canvas-world')?.style.transform
      await fireEvent.click(screen.getByRole('button', { name: 'Rectangle' }))
      await finger(surface, 'pointerdown', 1, 400, 200)
      await finger(surface, 'pointermove', 1, 460, 250)
      expect(container.querySelector('.canvas-object.pending')).not.toBeNull()
      await finger(surface, 'pointerdown', 2, 500, 300)
      expect(container.querySelector('.canvas-object.pending')).toBeNull()
      await finger(surface, 'pointerup', 2, 500, 300)
      const after = world()
      // The finger left behind neither draws nor scrolls, held or moved.
      await finger(surface, 'pointermove', 1, 480, 300)
      vi.advanceTimersByTime(600)
      await tick()
      await finger(surface, 'pointerup', 1, 480, 300)
      expect(world()).toBe(after)
      expect(oncreate).not.toHaveBeenCalled()
      expect(screen.queryByRole('menu')).toBeNull()
      // A held finger that is joined by a second one opens no menu either.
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

  // FR-CANVAS-152
  it('puts back a box a first finger was already dragging when a second lands', async () => {
    const { surface, container, onchange } = setup()
    const left = () =>
      container.querySelector<HTMLElement>(`[data-canvas-object="${first}"]`)
        ?.style.left
    await finger(surface, 'pointerdown', 1, 150, 130, true)
    await finger(surface, 'pointermove', 1, 180, 130)
    await nextFrame()
    expect(left()).toBe('130px')
    await finger(surface, 'pointerdown', 2, 300, 300)
    expect(left()).toBe('100px')
    await finger(surface, 'pointerup', 2, 300, 300)
    await finger(surface, 'pointerup', 1, 180, 130)
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-CANVAS-151, FR-CANVAS-152
  it('keeps two fingers scrolling when a third lifts or is cancelled, and forgets a lost finger', async () => {
    const { surface, container, onchange } = setup()
    const world = () =>
      container.querySelector<HTMLElement>('.canvas-world')?.style.transform
    await finger(surface, 'pointerdown', 1, 50, 300, true)
    await finger(surface, 'pointerdown', 2, 150, 300)
    await finger(surface, 'pointerdown', 3, 250, 300)
    await finger(surface, 'pointercancel', 3, 250, 300)
    await finger(surface, 'pointermove', 2, 150, 340)
    await finger(surface, 'pointermove', 1, 50, 340)
    await nextFrame()
    expect(world()).toBe('translate(0px, 40px) scale(1)')
    // Finger 2's lift never reaches the canvas. A new primary touch is the
    // only finger down, so it drags the box as one finger does.
    await finger(surface, 'pointerup', 1, 50, 340)
    await finger(surface, 'pointerdown', 4, 150, 170, true)
    await finger(surface, 'pointermove', 4, 170, 170)
    await finger(surface, 'pointerup', 4, 170, 170)
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: first, values: { x: 120, y: 100 } },
    ])
  })

  // FR-CANVAS-036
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

  // FR-CANVAS-004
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
    expect(screen.getByRole('button', { name: 'Hand (panning tool)' })).toBeTruthy()
    await pointer('pointerdown', 150, 130)
    await pointer('pointermove', 200, 160)
    await pointer('pointerup', 200, 160)
    expect(selectedIds()).toEqual([first])
    expect(container.querySelector('[data-canvas-handle]')).toBeNull()
    await pointer('contextmenu', 150, 130, { button: 2 })
    expect(screen.queryByRole('menu')).toBeNull()
    await fireEvent.keyDown(surface, { key: 'Delete' })
    await fireEvent.keyDown(surface, { key: 'r' })
    // FR-CANVAS-170: a reader's 7 asks for no object from a page.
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

  // FR-CANVAS-055
  it('does not move an object whose position it cannot write', async () => {
    const { drag, onchange } = setup({
      objects: [shape(first, { locked: ['x', 'y'] })],
    })
    await drag([150, 130], [220, 190])
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-CANVAS-021, FR-CANVAS-022
  it('pans with the hand tool and zooms with the buttons', async () => {
    const { drag, container, onchange } = setup()
    const world = () =>
      container.querySelector<HTMLElement>('.canvas-world')?.style.transform
    await fireEvent.click(
      screen.getByRole('button', { name: 'Hand (panning tool)' }),
    )
    await drag([150, 130], [180, 170])
    expect(world()).toBe('translate(30px, 40px) scale(1)')
    expect(onchange).not.toHaveBeenCalled()
    await fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.getByRole('button', { name: 'Reset zoom' }).textContent?.trim())
      .toBe('110%')
    await fireEvent.click(screen.getByRole('button', { name: 'Reset zoom' }))
    expect(world()).toContain('scale(1)')
  })

  // FR-CANVAS-021
  it('zooms with Ctrl and the wheel about the centre of the view, not the pointer', async () => {
    const { container, surface } = setup()
    surface.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 400, height: 300 }) as DOMRect
    await fireEvent.wheel(surface, {
      deltaY: -200,
      ctrlKey: true,
      clientX: 30,
      clientY: 40,
    })
    const zoom = Math.exp(0.3)
    const transform =
      container.querySelector<HTMLElement>('.canvas-world')?.style.transform ??
      ''
    const [x, y, scale] = (transform.match(/-?[\d.]+/g) ?? []).map(Number)
    expect(scale).toBeCloseTo(zoom)
    // The canvas point at the centre (200, 150) is still drawn there.
    expect(x).toBeCloseTo(200 - 200 * zoom)
    expect(y).toBeCloseTo(150 - 150 * zoom)
  })

  // FR-CANVAS-074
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
      const { container, surface } = setup()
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
      // x, y, and zoom of the drawn world; `translate(0px)` means 0, 0.
      const world = () => {
        const [x = 0, y = 0, zoom = 1] = (
          container
            .querySelector<HTMLElement>('.canvas-world')
            ?.style.transform.match(/-?[\d.]+/g) ?? []
        ).map(Number)
        const flat = /translate\([^,]*\)/.test(
          container.querySelector<HTMLElement>('.canvas-world')?.style
            .transform ?? '',
        )
        return flat ? [x, 0, y] : [x, y, zoom]
      }
      // The first size the view gets is where it starts from.
      resize(400, 300)
      await tick()
      expect(world()).toEqual([0, 0, 1])
      resize(800, 500)
      await tick()
      expect(world()).toEqual([200, 100, 1])
      resize(400, 300)
      await tick()
      expect(world()).toEqual([0, 0, 1])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // FR-CANVAS-070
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

  // FR-CANVAS-070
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
    await fireEvent.click(screen.getByRole('button', { name: 'Exit full screen' }))
    expect(root?.classList.contains('expanded')).toBe(false)
  })

  // FR-CANVAS-060, FR-CANVAS-061
  it('reports the pointer in canvas coordinates and draws other people there', async () => {
    const { pointer, onpointer, container, surface } = setup({
      pointers: [
        { clientId: 7, name: 'Bea', color: '#e03131', x: 240, y: 90 },
      ],
    })
    await pointer('pointermove', 120, 80)
    await nextFrame()
    expect(onpointer).toHaveBeenLastCalledWith({ x: 120, y: 80 })
    await fireEvent(surface, new MouseEvent('pointerleave'))
    expect(onpointer).toHaveBeenLastCalledWith(null)
    const remote = container.querySelector<HTMLElement>(
      '[data-canvas-pointer="Bea"]',
    )
    expect(remote?.style.left).toBe('240px')
    expect(remote?.style.top).toBe('90px')
    expect(remote?.querySelector('.canvas-pointer-label')?.textContent).toBe(
      'Bea',
    )
    // FR-PRESENCE-018: no picture, so the avatar shows the initial.
    const avatar = remote?.querySelector('.canvas-pointer-avatar')
    expect(avatar?.textContent?.trim()).toBe('B')
    expect(avatar?.querySelector('img')).toBeNull()
  })

  // FR-PRESENCE-018
  it('draws the picture of a person whose pointer carries one', () => {
    const { container } = setup({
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
    const remote = container.querySelector<HTMLElement>(
      '[data-canvas-pointer="Bea Arthur"]',
    )
    expect(
      remote?.querySelector('.canvas-pointer-avatar img'),
    ).toHaveAttribute('src', 'https://images.example.test/bea.png')
    expect(remote?.querySelector('.canvas-pointer-label')?.textContent).toBe(
      'Bea Arthur',
    )
  })

  // FR-CANVAS-062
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

  // FR-CANVAS-193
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

  // FR-CANVAS-194
  it('centres the view on a linked selection, zooming out to fit but never in, and focuses the canvas', async () => {
    // jsdom lays nothing out: give the surface a size.
    const width = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(800)
    const height = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(400)
    const missing = canvasObjectId('0190a000-0000-7000-8000-00000000d0ff')
    try {
      // Two small objects: centred at 100%, which they fit at twice over.
      const small = setup({
        selectRequest: { ids: [second, first], key: 1, reveal: true },
      })
      const world = (container: HTMLElement) =>
        container.querySelector<HTMLElement>('.canvas-world')?.style.transform
      await tick()
      // The canvas holds a selection in its list order (FR-CANVAS-110).
      expect(small.onselection).toHaveBeenLastCalledWith([first, second])
      expect(world(small.container)).toBe('translate(150px, 70px) scale(1)')
      expect(document.activeElement).toBe(small.surface)
      small.unmount()
      // One wider than the view: zoomed out until it fits inside the margin.
      // An object the canvas does not draw once loaded is left out.
      const wide = setup({
        objects: [shape(first, { x: 0, y: 0, width: 1472, height: 100 })],
        selectRequest: { ids: [first, missing], key: 1, reveal: true },
      })
      await tick()
      expect(wide.onselection).toHaveBeenLastCalledWith([first])
      expect(world(wide.container)).toBe('translate(32px, 175px) scale(0.5)')
      expect(document.activeElement).toBe(wide.surface)
      wide.unmount()
      // While the canvas is still loading, it waits for every object.
      const waiting = setup({
        loading: true,
        selectRequest: { ids: [first, missing], key: 1, reveal: true },
      })
      await tick()
      expect(waiting.onselection).not.toHaveBeenCalled()
      // jsdom writes `translate(0px)` for 0, 0.
      expect(world(waiting.container)).toBe('translate(0px) scale(1)')
      await waiting.rerender({
        loading: false,
        objects: [shape(first), shape(missing, { x: 300 })],
      })
      await tick()
      expect(waiting.onselection).toHaveBeenLastCalledWith([first, missing])
      expect(document.activeElement).toBe(waiting.surface)
      waiting.unmount()

      // FR-CANVAS-241: revealing a nested block inside a canvas embed centers
      // the non-maximized viewport on the hosting canvas object without
      // changing selection or stealing keyboard focus to the canvas surface.
      const nested = setup({
        objects: [
          shape(first, { x: 1000, y: 600, width: 200, height: 100 }),
        ],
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
      // Object center (1100, 650) lands at viewport center (400, 200) -> translate(-700px, -450px).
      expect(world(nested.container)).toBe('translate(-700px, -450px) scale(1)')
      expect(document.activeElement).not.toBe(nested.surface)
      nested.unmount()

      // FR-CANVAS-241: revealing an arrow centers on its routed path bounds
      // rather than its raw (0, 0) placeholder coordinates.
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
      const arrowTransform = world(arrowReveal.container) ?? ''
      const match = arrowTransform.match(
        /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/,
      )
      expect(match).not.toBeNull()
      // Arrow spans from right/bottom of (500..600, 300..400) to (900..1000, 500..600),
      // so center is around (750, 450) -> negative translation around (-350, -250).
      expect(Number(match?.[1])).toBeLessThan(-200)
      expect(Number(match?.[2])).toBeLessThan(-100)
      arrowReveal.unmount()
    } finally {
      width.mockRestore()
      height.mockRestore()
    }
  })

  // FR-CANVAS-063
  it('outlines what other people have selected in their colours', async () => {
    const arrow = canvasObjectId('0190a000-0000-7000-8000-00000000d009')
    const { container } = setup({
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
    const frames = [
      ...container.querySelectorAll<HTMLElement>('[data-canvas-remote-selection]'),
    ]
    expect(frames.map((frame) => frame.dataset.canvasRemoteSelection)).toEqual([
      `7:${first}`,
      `7:${arrow}`,
      `8:${first}`,
    ])
    const [box, line, outer] = frames
    expect(box?.style.getPropertyValue('--person')).toBe('#e03131')
    expect([box?.style.left, box?.style.top, box?.style.width]).toEqual([
      '100px',
      '100px',
      '100px',
    ])
    // The arrow is outlined along its line; a second person's outline of the
    // same box is a ring outside the first.
    expect([line?.style.left, line?.style.top, line?.style.width]).toEqual([
      '200px',
      '130px',
      '100px',
    ])
    expect(box?.style.getPropertyValue('--ring')).toBe('0')
    expect(outer?.style.getPropertyValue('--ring')).toBe('1')
    expect(outer?.style.getPropertyValue('--person')).toBe('#1971c2')
    // Each person's name is shown once, beside their first object.
    expect(box?.textContent?.trim()).toBe('Bea')
    expect(line?.textContent?.trim()).toBe('')
    expect(outer?.textContent?.trim()).toBe('Cal')
  })

  // FR-CANVAS-064, FR-CANVAS-065, FR-CANVAS-066
  it('publishes its view and follows a picked person until told otherwise', async () => {
    // jsdom lays nothing out: give the surface a size.
    const width = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(800)
    const height = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(400)
    try {
      const bea = { clientId: 7, name: 'Bea', color: '#e03131' }
      const { onview, container, surface, rerender } = setup({
        people: [bea],
        views: [{ ...bea, x: 500, y: 300, zoom: 2 }],
      })
      await vi.waitFor(() =>
        expect(onview).toHaveBeenLastCalledWith({ x: 400, y: 200, zoom: 1 }),
      )
      await fireEvent.click(
        screen.getByRole('button', { name: 'Expand canvas to full screen' }),
      )
      const world = () =>
        container.querySelector<HTMLElement>('.canvas-world')?.style.transform
      const follow = () => screen.getByRole('button', { name: 'Follow Bea' })
      const stop = () => screen.getByRole('button', { name: 'Stop following Bea' })
      const label = () => screen.queryByRole('status')
      await fireEvent.click(follow())
      expect(world()).toBe('translate(-600px, -400px) scale(2)')
      expect(label()?.textContent?.trim()).toBe('Following Bea')
      expect(container.querySelector('.canvas-root.following')).toBeTruthy()
      // Her view moves; this one goes with it.
      await rerender({ views: [{ ...bea, x: 600, y: 300, zoom: 2 }] })
      expect(world()).toBe('translate(-800px, -400px) scale(2)')
      // A turn of the wheel here stops following.
      await fireEvent.wheel(surface, { deltaY: 100 })
      expect(label()).toBeNull()
      await rerender({ views: [{ ...bea, x: 100, y: 100, zoom: 1 }] })
      expect(world()).not.toBe('translate(300px, 100px) scale(1)')
      // Picking her again stops; so does a zoom button, and her leaving.
      await fireEvent.click(follow())
      expect(world()).toBe('translate(300px, 100px) scale(1)')
      await fireEvent.click(stop())
      expect(label()).toBeNull()
      await fireEvent.click(follow())
      await fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
      expect(label()).toBeNull()
      await fireEvent.click(follow())
      expect(label()).toBeTruthy()
      await rerender({ views: [] })
      expect(label()).toBeNull()
      // Nobody to follow while their view of this canvas is unknown.
      await fireEvent.click(follow())
      expect(label()).toBeNull()
    } finally {
      width.mockRestore()
      height.mockRestore()
    }
  })

  // FR-CANVAS-075
  it('shows the people on the page while it fills the window', async () => {
    setup({
      people: [{ clientId: 7, name: 'Bea', color: '#e03131' }],
    })
    const avatar = () =>
      screen.queryByRole('button', { name: 'Follow Bea' })
    expect(avatar()).toBeNull()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Expand canvas to full screen' }),
    )
    expect(avatar()).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Exit full screen' }))
    expect(avatar()).toBeNull()
  })

  // FR-CANVAS-050, FR-CANVAS-053, FR-CANVAS-054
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
    // FR-CANVAS-231: Color links sit inline in the Card tab, text link in the Text tab.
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

  // FR-CANVAS-166, FR-CANVAS-168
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
    // Red and purple are taken; pink is the first colour used least.
    expect(onlink).toHaveBeenLastCalledWith(
      null,
      'text',
      expect.any(String),
      expect.anything(),
      { ...nextStyle, fill: 'pink' },
    )
  })

  // FR-CANVAS-110, FR-CANVAS-111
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
    // A click on one member selects the whole group.
    await pointer('pointerdown', 20, 400)
    await pointer('pointerup', 20, 400)
    await pointer('pointerdown', 150, 130)
    await pointer('pointerup', 150, 130)
    expect(selectedIds()).toEqual([first, second])
    // Shift takes the whole group out, or adds it.
    await pointer('pointerdown', 150, 280)
    await pointer('pointerup', 150, 280)
    await pointer('pointerdown', 350, 130, { shiftKey: true })
    expect(selectedIds()).toEqual([first, second, third])
    // FR-CANVAS-112: a layer move takes the whole group.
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

  // FR-CANVAS-005
  it('leaves the canvas with the arrow keys when nothing is selected', async () => {
    const { surface, onexit } = setup()
    await fireEvent.keyDown(surface, { key: 'ArrowUp' })
    expect(onexit).toHaveBeenLastCalledWith(-1)
    await fireEvent.keyDown(surface, { key: 'ArrowDown' })
    expect(onexit).toHaveBeenLastCalledWith(1)
  })

  // FR-CANVAS-155, FR-CANVAS-224
  it('takes part in outer page caret moves and enters the canvas on Enter', async () => {
    const onblockend = vi.fn(() => true)
    const { container, surface, pointer, onexit } = setup({ onblockend })
    const root = container.querySelector('.canvas-root') as HTMLElement
    expect(root.hasAttribute('data-canvas-entered')).toBe(false)
    // Right is the caret after the block; left the end of the block above.
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    expect(onblockend).toHaveBeenCalledTimes(1)
    // A sideways move stays among the page's blocks (FR-SECTION-111).
    await fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    expect(onexit).toHaveBeenLastCalledWith(-1, true)
    // Down on the page's last block stops after it.
    onexit.mockReturnValueOnce(false)
    await fireEvent.keyDown(surface, { key: 'ArrowDown' })
    expect(onexit).toHaveBeenLastCalledWith(1)
    expect(onblockend).toHaveBeenCalledTimes(2)
    // Enter enters the canvas instead of escaping to a new page block.
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    // While entered, arrow keys stay inside the canvas and never exit.
    onexit.mockClear()
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    await fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    expect(onblockend).toHaveBeenCalledTimes(2)
    expect(onexit).not.toHaveBeenCalled()
    // Escape returns to the outer block-focused level.
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(false)
    // Selecting an object also enters and keeps canvas meaning for arrows/Enter.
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

  // FR-CANVAS-155, FR-CANVAS-004, FR-CANVAS-224, FR-CANVAS-225, FR-CANVAS-226
  it('lets a reader navigate around, enter, pan with arrows, and exit with Escape', async () => {
    const onblockend = vi.fn(() => false)
    const { container, surface, onexit, oncreate, onchange } = setup({
      canWrite: false,
      onblockend,
    })
    const root = container.querySelector('.canvas-root') as HTMLElement
    const world = container.querySelector('.canvas-world') as HTMLElement
    // A reader has no caret after the block: the canvas keeps the focus.
    const right = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true,
      cancelable: true,
    })
    surface.dispatchEvent(right)
    expect(onblockend).toHaveBeenCalledTimes(1)
    expect(right.defaultPrevented).toBe(true)
    // A sideways move stays among the page's blocks (FR-SECTION-111).
    await fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    expect(onexit).toHaveBeenLastCalledWith(-1, true)
    // Enter enters the read-only canvas without writing anything.
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(oncreate).not.toHaveBeenCalled()
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    // While entered, arrow keys pan the viewport (and Shift pans further)
    // without calling onexit or onchange.
    const translateOf = (el: HTMLElement): [number, number] => {
      const m = /translate\((-?\d+(?:\.\d+)?)px(?:,\s*(-?\d+(?:\.\d+)?)px)?\)/.exec(
        el.style.transform,
      )
      return m ? [Number(m[1]), Number(m[2] ?? 0)] : [0, 0]
    }
    onexit.mockClear()
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    expect(translateOf(world)).toEqual([-40, 0])
    await fireEvent.keyDown(surface, { key: 'ArrowDown', shiftKey: true })
    expect(translateOf(world)).toEqual([-40, -120])
    await fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    expect(translateOf(world)).toEqual([0, -120])
    await fireEvent.keyDown(surface, { key: 'ArrowUp' })
    expect(translateOf(world)).toEqual([0, -80])
    expect(onexit).not.toHaveBeenCalled()
    expect(onchange).not.toHaveBeenCalled()
    // Even with a selection, a reader's arrows still pan instead of writing.
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    expect(translateOf(world)).toEqual([-40, -80])
    expect(onchange).not.toHaveBeenCalled()
    // Escape unwinds selection first, then exits entered mode.
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(false)
    // Outer arrows leave the canvas again.
    await fireEvent.keyDown(surface, { key: 'ArrowUp' })
    expect(onexit).toHaveBeenCalledWith(-1)
  })

  // FR-CANVAS-224, FR-CANVAS-225, FR-CANVAS-226
  it('unwinds tool, selection, fullscreen, and entered state in order and clears on focusout', async () => {
    const { container, surface, pointer, onexit } = setup()
    const root = container.querySelector('.canvas-root') as HTMLElement
    const world = container.querySelector('.canvas-world') as HTMLElement

    // Clicking empty canvas enters it so arrow keys pan instead of escaping.
    await pointer('pointerdown', 20, 400)
    await pointer('pointerup', 20, 400)
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    await fireEvent.keyDown(surface, { key: 'ArrowDown' })
    expect(world.style.transform).toContain('translate(0px, -40px)')
    expect(onexit).not.toHaveBeenCalled()

    // Select all, switch to rectangle tool, expand fullscreen, and unwind with Escape.
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await fireEvent.keyDown(surface, { key: 'r' })
    await fireEvent.click(
      screen.getByRole('button', { name: 'Expand canvas to full screen' }),
    )
    expect(root.classList.contains('expanded')).toBe(true)
    // 1. Escape returns tool from rectangle to select.
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(
      screen.getByRole('button', { name: 'Selection' }).getAttribute('aria-pressed'),
    ).toBe('true')
    expect(root.classList.contains('expanded')).toBe(true)
    // 2. Escape exits full screen while staying entered.
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(root.classList.contains('expanded')).toBe(false)
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    // 3. Escape from a toolbar button exits entered mode and returns focus to surface.
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' })
    zoomIn.focus()
    await fireEvent.keyDown(zoomIn, { key: 'Escape' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(false)
    expect(document.activeElement).toBe(surface)

    // Focus moving outside canvas-root clears entered state and inner object
    // selection (FR-CANVAS-251); moving focus inside keeps both.
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    expect(container.querySelector('.canvas-selection')).not.toBeNull()
    await fireEvent.focusOut(surface, { relatedTarget: zoomIn })
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    expect(container.querySelector('.canvas-selection')).not.toBeNull()
    await fireEvent.focusOut(surface, { relatedTarget: document.body })
    expect(root.hasAttribute('data-canvas-entered')).toBe(false)
    expect(container.querySelector('.canvas-selection')).toBeNull()
  })

  // FR-SECTION-153, FR-SECTION-154
  it('leaves Alt+ArrowUp/Down unhandled on outer and entered canvases without exiting, panning, or nudging', async () => {
    const { container, surface, pointer, onexit, onchange } = setup()
    const root = container.querySelector('.canvas-root') as HTMLElement
    const world = container.querySelector('.canvas-world') as HTMLElement

    // Outer block-focused state: Alt+ArrowUp/Down does not call onexit or preventDefault.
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

    // Entered canvas with pan active: Alt+ArrowDown does not pan.
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(root.hasAttribute('data-canvas-entered')).toBe(true)
    const beforeTransform = world.style.transform
    const enteredDown = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    surface.dispatchEvent(enteredDown)
    expect(enteredDown.defaultPrevented).toBe(false)
    expect(world.style.transform).toBe(beforeTransform)

    // Selected shape: Alt+ArrowUp does not nudge the shape.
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

  // FR-CANVAS-038
  it('selects everything with Ctrl+A', async () => {
    const { surface, selectedIds } = setup()
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    expect(selectedIds()).toEqual([first, second])
  })

  // NFR-CANVAS-001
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

/** A checklist object: its top bar is y 100–128, its content 128–300. */
function blockObject(id: CanvasObjectId, values: Partial<CanvasObject> = {}): CanvasObject {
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

/**
 * Block content with a button and a field of its own, which keeps how it was
 * drawn: `context(id)` reads an object's context as it is now.
 */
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

/** What a paste or a drop carries. */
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

/** A canvas with a checklist object and a rectangle beside it. */
function setupBlocks(props: Record<string, unknown> = {}) {
  const content = embeds()
  const view = setup({
    objects: [blockObject(blockId), shape(second, { x: 500, y: 100 })],
    blockContent: content.blockContent,
    ...props,
  })
  // jsdom lays nothing out: give the surface a size, so the view has a middle
  // at (400, 210).
  view.surface.getBoundingClientRect = () => new DOMRect(0, 0, 800, 420)
  const frame = () =>
    view.container.querySelector<HTMLElement>(`[data-canvas-object="${blockId}"]`)
  const embed = () => {
    const node = view.container.querySelector<HTMLElement>(
      `.test-embed[data-object="${blockId}"]`,
    )
    if (!node) throw new Error('no block content')
    return node
  }
  /** A mouse event on the button inside the content, at a canvas point. */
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
  /** Double-click the rectangle, to edit its text. */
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
  // FR-CANVAS-175
  it('draws a frame with a top bar and the content filling the rest', async () => {
    const { frame, embed, context, rerender } = setupBlocks()
    expect(frame()?.classList.contains('canvas-block-object')).toBe(true)
    expect(frame()?.dataset).toMatchObject({ shape: 'block', block: 'checklist' })
    expect(frame()?.getAttribute('role')).toBe('group')
    expect(frame()?.style.width).toBe('300px')
    expect(frame()?.style.height).toBe('200px')
    const bar = frame()?.querySelector('[data-canvas-block-bar]')
    expect(bar?.querySelector('.canvas-block-icon svg')).not.toBeNull()
    // With no title, the bar names the kind.
    expect(bar?.querySelector('.canvas-block-title')?.textContent).toBe('Checklist')
    const content = frame()?.querySelector(`[data-canvas-block-content="${blockId}"]`)
    expect(content?.contains(embed())).toBe(true)
    expect(bar?.contains(embed())).toBe(false)
    // The content is drawn with the box below the bar.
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
    expect(screen.getByRole('group', { name: 'Checklist: Groceries' })).toBe(frame())
  })

  // FR-CANVAS-175
  it('draws an object whose block value is missing as a rectangle', () => {
    const { frame, container } = setupBlocks({
      objects: [blockObject(blockId, { block: null, text: 'Lost' })],
    })
    expect(frame()?.classList.contains('canvas-block-object')).toBe(false)
    expect(frame()?.querySelector('[data-canvas-block-bar]')).toBeNull()
    expect(container.querySelector('.test-embed')).toBeNull()
    const art = frame()?.querySelector('.canvas-shape')
    expect(art).not.toBeNull()
    expect(art?.classList.contains('ellipse')).toBe(false)
    expect(frame()?.querySelector('.canvas-object-text')?.textContent).toBe('Lost')
  })

  // FR-CANVAS-176, NFR-CANVAS-001
  it('selects and moves a block object from its top bar', async () => {
    const { pointer, selectedIds, onchange, frame, context, surface } = setupBlocks()
    surface.setPointerCapture = vi.fn()
    await pointer('pointerdown', 150, 110)
    expect(selectedIds()).toEqual([blockId])
    expect(context(blockId)?.selected).toBe(true)
    expect(surface.setPointerCapture).toHaveBeenCalled()
    await pointer('pointermove', 190, 140)
    await nextFrame()
    expect(frame()?.style.left).toBe('140px')
    expect(onchange).not.toHaveBeenCalled()
    await pointer('pointerup', 190, 140)
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: blockId, values: { x: 140, y: 130 } },
    ])
  })

  // FR-CANVAS-176
  it('leaves a press, double click, and right click in the content to the block', async () => {
    const { pointer, inContent, selectedIds, onchange, oncreate, surface, frame, container } =
      setupBlocks()
    surface.setPointerCapture = vi.fn()
    const world = () =>
      container.querySelector<HTMLElement>('.canvas-world')?.style.transform
    const before = world()
    const press = await inContent('pointerdown', 150, 200)
    expect(press.defaultPrevented).toBe(false)
    expect(selectedIds()).toEqual([])
    expect(surface.setPointerCapture).not.toHaveBeenCalled()
    // Neither a move nor a pan follows.
    await pointer('pointermove', 220, 260)
    await pointer('pointerup', 220, 260)
    expect(frame()?.style.left).toBe('100px')
    expect(world()).toBe(before)
    expect(onchange).not.toHaveBeenCalled()
    // A double click edits no title and starts no text.
    await inContent('dblclick', 150, 200)
    expect(container.querySelector('.canvas-text-editor')).toBeNull()
    expect(oncreate).not.toHaveBeenCalled()
    // A right click keeps the browser's menu.
    const right = await inContent('contextmenu', 150, 200, { button: 2 })
    expect(right.defaultPrevented).toBe(false)
    expect(screen.queryByRole('menuitem', { name: 'Properties…' })).toBeNull()
    expect(selectedIds()).toEqual([])
  })

  // FR-CANVAS-176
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

  /** A list object of its own, named `title`. */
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

  // FR-CANVAS-191
  it('renames a list object from its top bar, apart from its value', async () => {
    const onrename = vi.fn()
    const { surface, container, onchange, frame, rerender, pointer, embed } =
      setupBlocks({ onrename, objects: [listObject()] })
    expect(frame()?.querySelector('.canvas-block-title')?.textContent).toBe('List')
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
    expect(frame()?.querySelector('.canvas-block-title')?.textContent).toBe('Tags')
    // Enter on the selected list still moves into its value.
    await pointer('pointerdown', 150, 110)
    await pointer('pointerup', 150, 110)
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(titleEditor(container)).toBeNull()
    expect(document.activeElement).toBe(embed().querySelector('button'))
  })

  // FR-CANVAS-191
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

  // FR-CANVAS-191
  it('writes nothing for a cancelled or unchanged name', async () => {
    const onrename = vi.fn()
    const { surface, container, menu, onchange } = setupBlocks({
      onrename,
      objects: [listObject('Tags')],
    })
    // Escape leaves the name as it was.
    await doubleClickBar(surface)
    let editor = titleEditor(container)
    if (!editor) throw new Error('no title editor')
    expect(editor.value).toBe('Tags')
    await fireEvent.input(editor, { target: { value: 'Other' } })
    await fireEvent.keyDown(editor, { key: 'Escape' })
    expect(titleEditor(container)).toBeNull()
    expect(document.activeElement).toBe(surface)
    // The same name again is not a change.
    await menu(150, 110)
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    editor = titleEditor(container)
    if (!editor) throw new Error('no title editor')
    await fireEvent.keyDown(editor, { key: 'Enter' })
    expect(onrename).not.toHaveBeenCalled()
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-CANVAS-191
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
    // A canvas without a way to store the name, such as a view of it.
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

  // FR-CANVAS-195, FR-CANVAS-230
  it('offers a block object its frame style and no text alignment', async () => {
    const { properties, onchange } = setupBlocks()
    await properties(150, 110)
    expect(tabNames()).toEqual(['Card', 'Position'])
    for (const name of ['Stroke blue', 'Background blue', 'No border', 'Straight corners']) {
      expect(screen.getByRole('button', { name })).toBeTruthy()
    }
    await fireEvent.click(screen.getByRole('button', { name: 'Background blue' }))
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: blockId, values: { fill: 'blue' } },
    ])
  })

  // FR-CANVAS-195, FR-CANVAS-196, FR-CANVAS-230
  it('offers one image object its fit', async () => {
    const onimagefit = vi.fn()
    const image: CanvasBlockValue = { type: 'image', image: { blob: page } }
    const { properties, onchange } = setupBlocks({
      onimagefit,
      objects: [blockObject(blockId, { block: image })],
    })
    await properties(150, 110)
    expect(tabNames()).toEqual(['Card', 'Image', 'Position'])
    await fireEvent.click(screen.getByRole('tab', { name: 'Image' }))
    const fit = screen.getByRole('button', { name: 'Fit image' })
    expect(fit.getAttribute('aria-pressed')).toBe('true')
    // The fit it has is no change.
    await fireEvent.click(fit)
    expect(onimagefit).not.toHaveBeenCalled()
    await fireEvent.click(screen.getByRole('button', { name: 'Fill with image' }))
    expect(onimagefit).toHaveBeenCalledExactlyOnceWith(blockId, 'fill')
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-CANVAS-195, FR-CANVAS-230
  it('offers one link object its card layout', async () => {
    const onlinklayout = vi.fn()
    const link = { href: 'https://example.com/' }
    const { properties } = setupBlocks({
      onlinklayout,
      objects: [blockObject(blockId, { block: { type: 'link', link } })],
    })
    await properties(150, 110, 'Link')
    expect(tabNames()).toEqual(['Card', 'Link', 'Position'])
    // A wide box without a stored layout shows the image beside the text.
    const side = screen.getByRole('button', { name: 'Image beside text' })
    expect(side.getAttribute('aria-pressed')).toBe('true')
    await fireEvent.click(side)
    expect(onlinklayout).not.toHaveBeenCalled()
    await fireEvent.click(screen.getByRole('button', { name: 'Image on top' }))
    expect(onlinklayout).toHaveBeenCalledExactlyOnceWith(blockId, link, 'stacked')
  })

  // FR-CANVAS-195, FR-CANVAS-230
  it('offers no fit or layout where it cannot be stored, or to a link without one', async () => {
    const image: CanvasBlockValue = { type: 'image', image: { blob: page } }
    const view = setupBlocks({ objects: [blockObject(blockId, { block: image })] })
    await view.properties(150, 110)
    expect(tabNames()).toEqual(['Card', 'Position'])
    view.unmount()
    const empty = setupBlocks({
      onlinklayout: vi.fn(),
      objects: [blockObject(blockId, { block: { type: 'link', link: null } })],
    })
    await empty.properties(150, 110)
    expect(tabNames()).toEqual(['Card', 'Position'])
  })

  // FR-CANVAS-195, FR-CANVAS-230
  it('aligns the text of the shapes only, with block objects selected too', async () => {
    const { surface, properties, onchange, selectedIds } = setupBlocks()
    await fireEvent.keyDown(surface, { key: 'a', ctrlKey: true })
    await properties(550, 130, 'Text')
    expect(selectedIds()).toEqual([blockId, second])
    await fireEvent.click(screen.getByRole('button', { name: 'Align text left' }))
    expect(onchange).toHaveBeenCalledExactlyOnceWith([
      { id: second, values: { text_align: 'left' } },
    ])
    // The card style still changes both.
    await fireEvent.click(screen.getByRole('tab', { name: 'Card' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Dashed border' }))
    expect(onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { stroke_style: 'dashed' } },
      { id: second, values: { stroke_style: 'dashed' } },
    ])
  })

  /**
   * Select what is under (150, 110), the top bar at any scale, and drag the
   * selection's handles: `resize(handle, from, to)` presses the handle at
   * `from` and lets go at `to`; `press` stops before letting go.
   */
  async function handles(view: ReturnType<typeof setupBlocks>) {
    await view.pointer('pointerdown', 150, 110)
    await view.pointer('pointerup', 150, 110)
    const press = async (handle: string, from: Point, to: Point) => {
      const node = view.container.querySelector(`[data-canvas-handle="${handle}"]`)
      if (!node) throw new Error(`no ${handle} handle`)
      await fireEvent(
        node,
        new MouseEvent('pointerdown', {
          bubbles: true,
          clientX: from.x,
          clientY: from.y,
        }),
      )
      await view.pointer('pointermove', to.x, to.y)
    }
    const resize = async (handle: string, from: Point, to: Point) => {
      await press(handle, from, to)
      await view.pointer('pointerup', to.x, to.y)
    }
    return { press, resize }
  }

  // FR-CANVAS-177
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
    // From the left or the top, the opposite side stays where it is.
    await resize('w', { x: 100, y: 200 }, { x: 390, y: 200 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 280, y: 100, width: 120, height: 200 } },
    ])
    await resize('n', { x: 250, y: 100 }, { x: 250, y: 290 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 100, y: 228, width: 300, height: 72 } },
    ])
    view.unmount()
    // At 50%, the smallest is half as big.
    const half = setupBlocks({ objects: [blockObject(blockId, { scale: 0.5 })] })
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

  // FR-CANVAS-200
  it('scales a block object from a corner as a whole, in one change', async () => {
    const view = setupBlocks()
    const { press, resize } = await handles(view)
    const inner = () =>
      view.frame()?.querySelector<HTMLElement>('.canvas-block-frame')?.style
    // Drawn while it is dragged, stored once it is let go.
    await press('se', { x: 400, y: 300 }, { x: 350, y: 270 })
    await nextFrame()
    expect(view.frame()?.style.width).toBe('255px')
    expect(view.frame()?.style.height).toBe('170px')
    expect(inner()?.transform).toBe('scale(0.85)')
    expect(view.onchange).not.toHaveBeenCalled()
    await view.pointer('pointerup', 350, 270)
    expect(view.onchange).toHaveBeenCalledExactlyOnceWith([
      { id: blockId, values: { x: 100, y: 100, width: 255, height: 170, scale: 0.85 } },
    ])
    // From the top left, the bottom right corner stays where it is.
    await resize('nw', { x: 100, y: 100 }, { x: 130, y: 130 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 130, y: 120, width: 270, height: 180, scale: 0.9 } },
    ])
    await resize('ne', { x: 400, y: 100 }, { x: 700, y: 100 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 100, y: -100, width: 600, height: 400, scale: 2 } },
    ])
    await resize('sw', { x: 100, y: 300 }, { x: 160, y: 260 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 160, y: 100, width: 240, height: 160, scale: 0.8 } },
    ])
    // Never past 400% or below 25%.
    await resize('se', { x: 400, y: 300 }, { x: 2000, y: 300 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 100, y: 100, width: 1200, height: 800, scale: 4 } },
    ])
    await resize('se', { x: 400, y: 300 }, { x: 110, y: 105 })
    expect(view.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 100, y: 100, width: 75, height: 50, scale: 0.25 } },
    ])
    view.unmount()
    // From 200%, it doubles at most.
    const large = setupBlocks({ objects: [blockObject(blockId, { scale: 2 })] })
    const largeHandles = await handles(large)
    await largeHandles.resize('se', { x: 400, y: 300 }, { x: 2000, y: 300 })
    expect(large.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 100, y: 100, width: 600, height: 400, scale: 4 } },
    ])
    // A side lays it out again and keeps its scale.
    await largeHandles.resize('e', { x: 400, y: 200 }, { x: 500, y: 200 })
    expect(large.onchange).toHaveBeenLastCalledWith([
      { id: blockId, values: { x: 100, y: 100, width: 400, height: 200 } },
    ])
  })

  // FR-CANVAS-200
  it('scales every block object of a selection by the same factor from a corner', async () => {
    const view = setupBlocks({
      objects: [
        blockObject(blockId),
        blockObject(first, { x: 500, y: 100, width: 200, height: 100, scale: 2 }),
      ],
    })
    await fireEvent.keyDown(view.surface, { key: 'a', ctrlKey: true })
    expect(view.selectedIds()).toEqual([blockId, first])
    const node = view.container.querySelector('[data-canvas-handle="se"]')
    if (!node) throw new Error('no se handle')
    // The selection is 600 by 200; three quarters of it.
    await fireEvent(
      node,
      new MouseEvent('pointerdown', { bubbles: true, clientX: 700, clientY: 300 }),
    )
    await view.pointer('pointermove', 400, 250)
    await view.pointer('pointerup', 400, 250)
    expect(view.onchange).toHaveBeenCalledExactlyOnceWith([
      { id: blockId, values: { x: 100, y: 100, width: 225, height: 150, scale: 0.75 } },
      { id: first, values: { x: 400, y: 100, width: 150, height: 75, scale: 1.5 } },
    ])
  })

  // FR-CANVAS-200
  it('lays a scaled block object out at its size before the scale', async () => {
    const view = setupBlocks({ objects: [blockObject(blockId, { scale: 2 })] })
    const inner = view.frame()?.querySelector<HTMLElement>('.canvas-block-frame')
    expect(view.frame()?.style.width).toBe('300px')
    expect(view.frame()?.style.height).toBe('200px')
    expect(inner?.style.width).toBe('150px')
    expect(inner?.style.height).toBe('100px')
    expect(inner?.style.transform).toBe('scale(2)')
    expect(inner?.querySelector('[data-canvas-block-bar]')).not.toBeNull()
    expect(inner?.contains(view.embed())).toBe(true)
    expect(view.embed().dataset.size).toBe('150x72')
    expect(view.context(blockId)).toMatchObject({ width: 150, height: 72, zoom: 2 })
    // Its top bar is 56 units tall: a press just below it is the content's.
    view.surface.setPointerCapture = vi.fn()
    const content = await view.inContent('pointerdown', 150, 157)
    expect(content.defaultPrevented).toBe(false)
    expect(view.selectedIds()).toEqual([])
    await view.pointer('pointerup', 150, 157)
    await view.inContent('pointerdown', 150, 140)
    expect(view.selectedIds()).toEqual([blockId])
    await view.pointer('pointerup', 150, 140)
  })

  // FR-CANVAS-201, FR-CANVAS-230
  it('shows a block object scale and sets it back to 100%', async () => {
    const view = setupBlocks({ objects: [blockObject(blockId, { scale: 2 })] })
    await view.properties(150, 110, 'Position')
    const shownScale = () =>
      view.container.querySelector('[data-canvas-scale]')?.textContent?.trim()
    expect(shownScale()).toBe('200%')
    const reset = screen.getByRole<HTMLButtonElement>('button', { name: 'Reset to 100%' })
    expect(reset.disabled).toBe(false)
    await fireEvent.click(reset)
    // The top left corner stays: the box is halved, x and y are kept.
    expect(view.onchange).toHaveBeenCalledExactlyOnceWith([
      { id: blockId, values: { width: 150, height: 100, scale: 1 } },
    ])
    await view.rerender({ objects: [blockObject(blockId, { width: 150, height: 100 })] })
    expect(shownScale()).toBe('100%')
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Reset to 100%' }).disabled,
    ).toBe(true)
    view.unmount()
    // A shape has no scale.
    const shapes = setupBlocks()
    await shapes.properties(550, 130, 'Position')
    expect(screen.queryByRole('button', { name: 'Reset to 100%' })).toBeNull()
  })

  // FR-CANVAS-173
  it('inserts a block object of the kind chosen from Insert', async () => {
    const oninsert = vi.fn()
    const { container, insert, surface } = setupBlocks({ oninsert })
    expect(insert().querySelector('.canvas-tool-key')?.textContent?.trim()).toBe('8')
    expect(insert().getAttribute('aria-haspopup')).toBe('menu')
    expect(insert().getAttribute('aria-expanded')).toBe('false')
    await fireEvent.click(insert())
    expect(insert().getAttribute('aria-expanded')).toBe('true')
    const items = [
      ...container.querySelectorAll<HTMLButtonElement>('[data-canvas-insert-kind]'),
    ]
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      'Image',
      'Link',
      'Table',
      'Checklist',
      'View',
      'List',
      'Dictionary',
    ])
    await fireEvent.click(items[2] as HTMLButtonElement)
    // In the middle of the view.
    expect(oninsert).toHaveBeenCalledExactlyOnceWith('table', { x: 400, y: 210 })
    expect(insert().getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(surface)
  })

  // FR-CANVAS-173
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
    // Escape closes it and gives the keys back to the canvas.
    await fireEvent.keyDown(items[0] as HTMLButtonElement, { key: 'Escape' })
    expect(insert().getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(surface)
    expect(oninsert).not.toHaveBeenCalled()
  })

  // FR-CANVAS-173
  it('offers no Insert to a reader, nor to an 8 typed in a text', async () => {
    const oninsert = vi.fn()
    const reader = setupBlocks({ oninsert, canWrite: false })
    expect(within(reader.container).queryByRole('button', { name: 'Insert' })).toBeNull()
    await fireEvent.keyDown(reader.surface, { key: '8' })
    expect(reader.container.querySelector('[data-canvas-insert-kind]')).toBeNull()
    const writer = setupBlocks({ oninsert })
    const editor = await writer.editRectangle()
    await fireEvent.keyDown(editor, { key: '8' })
    expect(writer.insert().getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(editor)
    expect(oninsert).not.toHaveBeenCalled()
  })

  // FR-CANVAS-189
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
    // No arrow-key move is pending: the next press stores nothing.
    await pointer('pointerdown', 20, 380)
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-CANVAS-189
  it('gives an Escape the content does not use back to the canvas', async () => {
    const { embed, selectedIds, surface } = setupBlocks()
    const button = embed().querySelector('button') as HTMLButtonElement
    button.focus()
    await fireEvent.keyDown(button, { key: 'Escape' })
    expect(document.activeElement).toBe(surface)
    expect(selectedIds()).toEqual([blockId])
  })

  // FR-CANVAS-189
  it('leaves an Escape the content uses to it', async () => {
    const { embed, selectedIds } = setupBlocks()
    const button = embed().querySelector('button') as HTMLButtonElement
    button.addEventListener('keydown', (event) => event.preventDefault())
    button.focus()
    await fireEvent.keyDown(button, { key: 'Escape' })
    expect(document.activeElement).toBe(button)
    expect(selectedIds()).toEqual([])
  })

  // FR-CANVAS-179, FR-CANVAS-180
  it('adds objects for image files or a lone link pasted onto the canvas', async () => {
    const onpastefiles = vi.fn()
    const onpastelink = vi.fn()
    const { surface, editRectangle } = setupBlocks({ onpastefiles, onpastelink })
    expect(surface.hasAttribute('data-canvas-paste')).toBe(true)
    surface.focus()
    const notes = new File(['notes'], 'notes.txt', { type: 'text/plain' })
    const files = await paste(surface, { files: [png, notes] })
    expect(files.defaultPrevented).toBe(true)
    expect(onpastefiles).toHaveBeenCalledExactlyOnceWith([png], { x: 400, y: 210 })
    const link = await paste(surface, { text: ' https://example.com/a ' })
    expect(link.defaultPrevented).toBe(true)
    expect(onpastelink).toHaveBeenCalledExactlyOnceWith('https://example.com/a', {
      x: 400,
      y: 210,
    })
    // Text that is more than a link is not taken.
    const words = await paste(surface, { text: 'see https://example.com/a' })
    expect(words.defaultPrevented).toBe(false)
    // Nor is a paste while an object's text is edited.
    const editor = await editRectangle()
    await paste(editor, { files: [png] })
    await paste(editor, { text: 'https://example.com/b' })
    expect(onpastefiles).toHaveBeenCalledTimes(1)
    expect(onpastelink).toHaveBeenCalledTimes(1)
  })

  // FR-CANVAS-199
  it('adds nothing for the selection a middle click pastes', async () => {
    const onpastefiles = vi.fn()
    const onpastelink = vi.fn()
    const { surface } = setupBlocks({ onpastefiles, onpastelink })
    surface.setPointerCapture = vi.fn()
    surface.focus()
    // A middle click (it pans the canvas), then the paste Linux follows it
    // with.
    await fireEvent.pointerDown(surface, { button: 1, buttons: 4, pointerId: 7 })
    await fireEvent.pointerUp(surface, { button: 1, buttons: 0, pointerId: 7 })
    const link = await paste(surface, { text: 'https://example.com/a' })
    const files = await paste(surface, { files: [png] })
    expect(link.defaultPrevented).toBe(true)
    expect(files.defaultPrevented).toBe(true)
    expect(onpastelink).not.toHaveBeenCalled()
    expect(onpastefiles).not.toHaveBeenCalled()
  })

  // FR-CANVAS-202, FR-CANVAS-176
  it('only pans with the middle button in a block object’s content', async () => {
    const { pointer, inContent, embed, selectedIds, onchange, surface, frame, container } =
      setupBlocks()
    surface.setPointerCapture = vi.fn()
    const world = () =>
      container.querySelector<HTMLElement>('.canvas-world')?.style.transform
    const before = world()
    const press = await inContent('pointerdown', 150, 200, { button: 1, buttons: 4 })
    expect(press.defaultPrevented).toBe(true)
    expect(surface.setPointerCapture).toHaveBeenCalled()
    await pointer('pointermove', 190, 240, { button: -1, buttons: 4 })
    await nextFrame()
    expect(world()).not.toBe(before)
    await pointer('pointerup', 190, 240, { button: 1, buttons: 0 })
    expect(selectedIds()).toEqual([])
    expect(frame()?.style.left).toBe('100px')
    expect(onchange).not.toHaveBeenCalled()
    // A middle click on a link in the content opens no tab and never reaches
    // the block's own handler.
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
    // Other buttons are left to the content.
    const right = new MouseEvent('auxclick', {
      bubbles: true,
      cancelable: true,
      button: 2,
    })
    await fireEvent(link, right)
    expect(right.defaultPrevented).toBe(false)
    expect(ownClick).toHaveBeenCalledOnce()
  })

  // FR-CANVAS-179, FR-CANVAS-180, FR-CANVAS-189
  it('adds nothing for a paste into a block object’s content', async () => {
    const onpastefiles = vi.fn()
    const onpastelink = vi.fn()
    const { embed } = setupBlocks({ onpastefiles, onpastelink })
    const field = embed().querySelector('input') as HTMLInputElement
    field.focus()
    const files = await paste(field, { files: [png] })
    const link = await paste(field, { text: 'https://example.com/a' })
    // The field takes the paste as the browser gives it.
    expect(files.defaultPrevented).toBe(false)
    expect(link.defaultPrevented).toBe(false)
    expect(onpastefiles).not.toHaveBeenCalled()
    expect(onpastelink).not.toHaveBeenCalled()
  })

  // FR-CANVAS-151, FR-CANVAS-176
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
    // The first finger lands in the checklist's content, the second on the
    // canvas below the object.
    await finger(cell, 'pointerdown', 1, 150, 200, true)
    await finger(surface, 'pointerdown', 2, 150, 380)
    // Apart to twice the distance: twice the zoom.
    await finger(surface, 'pointermove', 2, 150, 560)
    await nextFrame()
    expect(world()).toMatch(/scale\(2\)$/)
    await finger(surface, 'pointerup', 2, 150, 560)
    await finger(surface, 'pointerup', 1, 150, 200)
    // Neither finger selected or moved anything.
    expect(selectedIds()).toEqual([])
    expect(frame()?.style.left).toBe('100px')
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-CANVAS-179
  it('adds image objects where image files are dropped', async () => {
    const onpastefiles = vi.fn()
    const { surface, container } = setupBlocks({ onpastefiles })
    // Zoomed, so the drop point is turned into canvas units.
    await fireEvent.click(within(container).getByRole('button', { name: 'Zoom in' }))
    const transform =
      container.querySelector<HTMLElement>('.canvas-world')?.style.transform ?? ''
    const [x, y, zoom] = (transform.match(/-?[\d.]+/g) ?? []).map(Number)
    expect(zoom).toBeCloseTo(1.1)
    const over = await dragFiles('dragover', surface, 250, 150, [png])
    expect(over.defaultPrevented).toBe(true)
    const dropped = await dragFiles('drop', surface, 250, 150, [png])
    expect(dropped.defaultPrevented).toBe(true)
    expect(onpastefiles).toHaveBeenCalledTimes(1)
    const [given, at] = onpastefiles.mock.calls[0] as [File[], Point]
    expect(given).toEqual([png])
    expect(at.x).toBeCloseTo((250 - (x ?? 0)) / (zoom ?? 1))
    expect(at.y).toBeCloseTo((150 - (y ?? 0)) / (zoom ?? 1))
  })

  // FR-CANVAS-179, FR-CANVAS-180
  it('takes no paste or drop from a reader', async () => {
    const onpastefiles = vi.fn()
    const onpastelink = vi.fn()
    const { surface } = setupBlocks({ canWrite: false, onpastefiles, onpastelink })
    expect(surface.hasAttribute('data-canvas-paste')).toBe(false)
    expect((await paste(surface, { files: [png] })).defaultPrevented).toBe(false)
    expect(
      (await paste(surface, { text: 'https://example.com/a' })).defaultPrevented,
    ).toBe(false)
    expect((await dragFiles('dragover', surface, 250, 150, [png])).defaultPrevented).toBe(
      false,
    )
    expect((await dragFiles('drop', surface, 250, 150, [png])).defaultPrevented).toBe(
      false,
    )
    expect(onpastefiles).not.toHaveBeenCalled()
    expect(onpastelink).not.toHaveBeenCalled()
  })

  // FR-CANVAS-174, FR-CANVAS-173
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
    // The same request again selects nothing.
    await rerender({ objects: [shape(first), blockObject(blockId, { x: 120 })] })
    await tick()
    expect(selectedIds()).toEqual([])
    // A new one is taken.
    await rerender({ selectRequest: { ids: [first, blockId], key: 2 } })
    await tick()
    expect(selectedIds()).toEqual([first, blockId])
  })

  // FR-CANVAS-188
  it('lets the content change nothing in a view, for a reader, or when locked', () => {
    const shownInView = setupBlocks({ inView: true })
    expect(shownInView.context(blockId)).toMatchObject({ inView: true, canWrite: false })
    expect(shownInView.embed().dataset).toMatchObject({
      inView: 'true',
      canWrite: 'false',
    })
    const reader = setupBlocks({ canWrite: false })
    expect(reader.context(blockId)).toMatchObject({ inView: false, canWrite: false })
    const locked = setupBlocks({
      objects: [blockObject(blockId, { locked: ['shape'] })],
    })
    expect(locked.context(blockId)?.canWrite).toBe(false)
  })
})

describe('canvas usability regressions', () => {
  // FR-CANVAS-208, FR-CANVAS-246
  it('opens the Next object style panel on second press and toggles/closes without leaving the active tool', async () => {
    const { container, drag, oncreate } = setup()
    const rectBtn = within(container).getByRole('button', { name: 'Rectangle' })

    // 1st click activates Rectangle using last preset with popup closed.
    await fireEvent.click(rectBtn)
    expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
    expect(rectBtn.getAttribute('aria-expanded')).toBe('false')
    expect(
      within(container).queryByRole('group', {
        name: 'Style of the next object',
      }),
    ).toBeNull()

    // 2nd click opens the anchored preset popup.
    await fireEvent.click(rectBtn)
    expect(rectBtn.getAttribute('aria-expanded')).toBe('true')
    expect(
      within(container).getByRole('group', { name: 'Style of the next object' }),
    ).toBeTruthy()

    // Changing a preset and clicking Rectangle a 3rd time closes popup keeping settings.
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

    // Reopen via active button, close via close button, reopen again and close via Escape.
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

    // Drawing still uses the remembered preset after closing the popup.
    await drag([400, 200], [500, 280])
    expect(oncreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ shape: 'rectangle', fill: 'yellow' }),
    )

    // Keyboard-only toolbar activation keeps focus on the toolbar button across
    // 1st -> 2nd -> 3rd presses and inside the popup on swatch clicks (no focus stealing).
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
    // Starting a drawing gesture while the preset popup is open closes it and draws with blue.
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

  // FR-CANVAS-246, FR-CANVAS-247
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

      // Shortcut 1st -> 2nd -> 3rd press toggles Rectangle preset popup cleanly.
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

      // Expanded mode: window Escape (focus on document.body) closes non-Arrow preset popup first.
      await fireEvent.click(
        within(container).getByRole('button', {
          name: 'Expand canvas to full screen',
        }),
      )
      // Rectangle is already active after `r -> r -> r`, so one click opens its preset popup.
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

      // Typing 1/2/3 inside an editable input inside canvas-root is NOT swallowed by Arrow bend shortcut.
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

      // Clicking another block's unrelated floating overlay outside .canvas-root DOES dismiss popup.
      await fireEvent.pointerDown(otherBlockPopover)
      expect(
        within(container).queryByRole('group', {
          name: 'Style of the next object',
        }),
      ).toBeNull()

      // Open preset popup, change preset, dismiss via outside click, verify tool
      // resets to Select (FR-CANVAS-256), then reactivate + reopen to verify preset kept.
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

      // Focusout to an outside node dismisses popup and resets tool to Select immediately.
      await fireEvent.focusOut(panel, { relatedTarget: outside })
      expect(
        within(container).queryByRole('group', {
          name: 'Style of the next object',
        }),
      ).toBeNull()
      expect(rectBtn.getAttribute('aria-pressed')).toBe('false')

      // Context menu (.canvas-menu) and Object properties editor dismiss on outside click.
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
      // Unmounting a focused descendant inside the properties panel must NOT dismiss it.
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

  // FR-CANVAS-209
  it('hides inapplicable style controls for Text, Ellipse, and Diamond', async () => {
    const { container, properties } = setup({
      objects: [
        shape(first, { shape: 'text', x: 100, y: 100, text: 'Note' }),
        shape(second, { shape: 'ellipse', x: 300, y: 100, text: 'Ship' }),
        shape(made, { shape: 'diamond', x: 500, y: 100, text: 'Review?' }),
      ],
    })
    // Text tool shows Text controls (Color, Size) and hides Background, Width, Border, and Corners (FR-CANVAS-229, FR-CANVAS-230, FR-CANVAS-246).
    const textBtn = within(container).getByRole('button', { name: 'Text' })
    await fireEvent.click(textBtn)
    await fireEvent.click(textBtn)
    const textPanel = within(container).getByRole('group', {
      name: 'Style of the next object',
    })
    expect(within(textPanel).getByRole('group', { name: 'Text colour' })).toBeTruthy()
    expect(within(textPanel).getByRole('group', { name: 'Text size' })).toBeTruthy()
    expect(within(textPanel).queryByText('Background')).toBeNull()
    expect(within(textPanel).queryByText('Width')).toBeNull()
    expect(within(textPanel).queryByText('Border')).toBeNull()
    expect(within(textPanel).queryByText('Corners')).toBeNull()

    // Ellipse tool hides Corners but keeps Background, Width, and Border.
    const ellipseBtn = within(container).getByRole('button', { name: 'Ellipse' })
    await fireEvent.click(ellipseBtn)
    await fireEvent.click(ellipseBtn)
    const ellipsePanel = within(container).getByRole('group', {
      name: 'Style of the next object',
    })
    expect(within(ellipsePanel).getByText('Background')).toBeTruthy()
    expect(within(ellipsePanel).getByText('Border')).toBeTruthy()
    expect(within(ellipsePanel).queryByText('Corners')).toBeNull()

    // Diamond selection in Properties… hides Corners.
    await fireEvent.click(
      within(container).getByRole('button', { name: 'Selection' }),
    )
    await properties(550, 130)
    const diamondPanel = within(container).getByRole('group', {
      name: 'Object properties',
    })
    expect(within(diamondPanel).queryByText('Corners')).toBeNull()
  })

  // FR-CANVAS-210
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
    // Shape is on the left (center x=140 < 400), so panel opens on the right.
    expect(parseFloat(panel.style.left)).toBeGreaterThan(200)

    await fireEvent.keyDown(panel, { key: 'Escape' })
    expect(
      within(container).queryByRole('group', { name: 'Object properties' }),
    ).toBeNull()
    expect(document.activeElement).toBe(surface)
  })

  // FR-CANVAS-211, FR-CANVAS-212, FR-CANVAS-245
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

    // Text tab explains two-way sync for linked text (FR-CANVAS-231).
    await properties(150, 130, 'Text')
    expect(
      within(container).getByText(
        'Stays in sync with the page — edits update the page when writable.',
      ),
    ).toBeTruthy()
    await fireEvent.click(
      within(container).getByRole('button', { name: 'Close properties' }),
    )

    // FR-CANVAS-245: double-clicking a shape linked to `title` edits the full
    // title string directly without stripping or re-prepending a leading emoji.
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

  // FR-CANVAS-213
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

  // FR-CANVAS-214
  it('aborts pending async Text creation cleanly if the user switches tools before oncreate resolves', async () => {
    let finishCreate!: (id: CanvasObjectId | null) => void
    const oncreate = vi.fn(
      () =>
        new Promise<CanvasObjectId | null>((resolve) => {
          finishCreate = resolve
        }),
    )
    const { container, surface, pointer, onremove } = setup({ oncreate })
    await fireEvent.click(within(container).getByRole('button', { name: 'Text' }))
    await pointer('pointerdown', 200, 200)
    await pointer('pointerup', 200, 200)
    expect(oncreate).toHaveBeenCalledTimes(1)

    // Switch tool before the async create finishes.
    await fireEvent.click(
      within(container).getByRole('button', { name: 'Rectangle' }),
    )
    finishCreate(made)
    await Promise.resolve()
    await tick()

    // Active tool stays Rectangle, no text editor opens, and abandoned empty text is removed.
    expect(
      within(container)
        .getByRole('button', { name: 'Rectangle' })
        .getAttribute('aria-pressed'),
    ).toBe('true')
    expect(container.querySelector('.canvas-text-editor')).toBeNull()
    expect(onremove).toHaveBeenCalledWith([made])
    // Surface stays responsive after the cancelled race.
    await fireEvent.keyDown(surface, { key: 'Escape' })
    expect(
      within(container)
        .getByRole('button', { name: 'Selection' })
        .getAttribute('aria-pressed'),
    ).toBe('true')
  })

  // FR-CANVAS-215
  it('clears stale arrow waypoints on re-attachment, shows dot tooltips, and reports empty drops', async () => {
    const arrowId = canvasObjectId('0190a000-0000-7000-8000-00000000d088')
    const third = canvasObjectId('0190a000-0000-7000-8000-00000000d089')
    const { container, surface, drag, onchange } = setup({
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
    // Select the arrow by clicking its line.
    await drag([200, 180], [200, 180])
    const waypoint = container.querySelector<HTMLElement>('[data-canvas-point="0"]')
    const midpoint = container.querySelector<HTMLElement>('[data-canvas-midpoint]')
    const endDot = container.querySelector<HTMLElement>('[data-canvas-end="end"]')
    expect(waypoint?.getAttribute('title')).toBe(
      'Drag to move · Double-click to remove',
    )
    expect(midpoint?.getAttribute('title')).toBe('Drag to add a waypoint')
    expect(endDot?.getAttribute('title')).toBe('Drag to attach this end elsewhere')

    // Drag the arrow's end onto empty space: gives non-blocking feedback and changes nothing.
    const dragEnd = async (to: [number, number]) => {
      const dot = container.querySelector<HTMLElement>('[data-canvas-end="end"]')
      if (!dot) throw new Error('missing end dot')
      const startX = parseFloat(dot.style.left || '260')
      const startY = parseFloat(dot.style.top || '110')
      await fireEvent(
        dot,
        new MouseEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          clientX: startX,
          clientY: startY,
          button: 0,
        }),
      )
      await fireEvent(
        surface,
        new MouseEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          clientX: to[0],
          clientY: to[1],
          button: 0,
        }),
      )
      await fireEvent(
        surface,
        new MouseEvent('pointerup', {
          bubbles: true,
          cancelable: true,
          clientX: to[0],
          clientY: to[1],
          button: 0,
        }),
      )
    }
    await dragEnd([500, 350])
    expect(onchange).not.toHaveBeenCalled()
    expect(container.querySelector('.canvas-feedback')?.textContent?.trim()).toBe(
      'Drop on a shape to attach arrow',
    )

    // Re-attach the arrow's end to a DIFFERENT shape: clears stale manual waypoints.
    await dragEnd([300, 270])
    expect(onchange).toHaveBeenCalledWith([
      {
        id: arrowId,
        values: { end: third, end_anchor: null, points: [] },
      },
    ])
  })

  // FR-CANVAS-070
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

  // FR-CANVAS-216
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
      const mobileTransform =
        mobile.container.querySelector<HTMLElement>('.canvas-world')?.style
          .transform ?? ''
      const [, , mobileZoom] = (mobileTransform.match(/-?[\d.]+/g) ?? []).map(
        Number,
      )
      expect(mobileZoom).toBeLessThan(1)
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
      const desktopTransform =
        desktop.container.querySelector<HTMLElement>('.canvas-world')?.style
          .transform ?? ''
      expect(desktopTransform).toMatch(/scale\(1\)$/)
    } finally {
      if (origClientWidth)
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      else delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth
      if (origClientHeight)
        Object.defineProperty(
          HTMLElement.prototype,
          'clientHeight',
          origClientHeight,
        )
      else delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight
    }
  })

  // FR-CANVAS-217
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
    const { container, pointer, rerender } = setup({ objects: groupedObjects })
    // Height resize handle carries a tooltip.
    expect(
      container
        .querySelector('.canvas-height-handle')
        ?.getAttribute('title'),
    ).toBe('Drag to resize canvas height')

    // Selecting a permanent group renders the Group badge and member outlines.
    await pointer('pointerdown', 100, 100)
    await pointer('pointerup', 100, 100)
    expect(container.querySelector('.canvas-group-badge')?.textContent).toBe(
      'Group',
    )
    expect(container.querySelectorAll('.canvas-group-member')).toHaveLength(2)

    // Small ellipse diagonal connector dots stay clear of corner resize handles.
    const ellipseOnly = shape(second, {
      x: 200,
      y: 100,
      width: 148,
      height: 80,
      shape: 'ellipse',
      group: null,
    })
    await rerender({ objects: [ellipseOnly] })
    await pointer('pointerdown', 274, 140)
    await pointer('pointerup', 274, 140)
    const neDot = container.querySelector<HTMLElement>(
      '.canvas-connector[data-canvas-anchor="ne"]',
    )
    const neX = parseFloat(neDot?.style.left ?? '0')
    const neY = parseFloat(neDot?.style.top ?? '0')
    const cornerDist = Math.hypot(neX - (200 + 148 + 4), neY - (100 - 4))
    expect(cornerDist).toBeGreaterThanOrEqual(20)

    // Tinted block objects carry the `.tinted` class for high-contrast top bars.
    const tinted = setupBlocks({
      objects: [blockObject(blockId, { fill: 'yellow' })],
    })
    expect(tinted.frame()?.classList.contains('tinted')).toBe(true)
  })
})

describe('CanvasBlock pointermove and route performance', () => {
  // NFR-CANVAS-002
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
      const { pointer, onchange, onpointer, container } = setup()
      const left = () =>
        container.querySelector<HTMLElement>(`[data-canvas-object="${first}"]`)
          ?.style.left

      await pointer('pointerdown', 150, 130)
      await pointer('pointermove', 160, 135)
      await pointer('pointermove', 175, 142)
      await pointer('pointermove', 210, 165)

      // All three moves inside one frame schedule only a single rAF pass.
      expect(rafSpy).toHaveBeenCalledTimes(1)
      expect(left()).toBe('100px')
      expect(onpointer).not.toHaveBeenCalled()

      // Running that frame applies only the latest coalesced coordinates once.
      callbacks.shift()?.(16)
      await tick()
      expect(left()).toBe('160px')
      expect(onpointer).toHaveBeenCalledTimes(1)
      expect(onpointer).toHaveBeenLastCalledWith({ x: 210, y: 165 })

      // A further move followed immediately by pointerup before rAF fires
      // flushes synchronously so the final coordinates are committed intact.
      await pointer('pointermove', 235, 185)
      expect(rafSpy).toHaveBeenCalledTimes(2)
      await pointer('pointerup', 235, 185)
      expect(cancelSpy).toHaveBeenCalled()
      expect(onchange).toHaveBeenCalledExactlyOnceWith([
        { id: first, values: { x: 185, y: 155 } },
      ])
    } finally {
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
    }
  })

  // NFR-CANVAS-003
  it('caches surface bounds across pointermoves, refreshes on pointerdown, and invalidates on scroll', async () => {
    const { pointer, surface, onpointer } = setup()
    let rectTop = 20
    const rectSpy = vi
      .spyOn(surface, 'getBoundingClientRect')
      .mockImplementation(() => new DOMRect(10, rectTop, 800, 420))

    // Idle pointermove burst reads layout bounds once, then reuses the cache.
    await pointer('pointermove', 110, 120)
    await nextFrame()
    await pointer('pointermove', 130, 140)
    await nextFrame()
    await pointer('pointermove', 150, 160)
    await nextFrame()
    expect(rectSpy).toHaveBeenCalledTimes(1)
    expect(onpointer).toHaveBeenCalledWith({ x: 100, y: 100 })

    // A drag refreshes bounds once at pointerdown, then reuses them across moves.
    rectSpy.mockClear()
    await pointer('pointerdown', 150, 160)
    await pointer('pointermove', 170, 170)
    await nextFrame()
    await pointer('pointermove', 190, 180)
    await nextFrame()
    await pointer('pointerup', 190, 180)
    expect(rectSpy).toHaveBeenCalledTimes(1)

    // Scrolling an ancestor invalidates the cache without measuring during scroll;
    // the next pointermove re-measures once and uses the new offset.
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
      // Wait for pointer throttle if needed: verify coordinate reflects top=60 -> y=100.
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(onpointer).toHaveBeenLastCalledWith({ x: 100, y: 100 })
    } finally {
      scroller.remove()
    }
  })

  // NFR-CANVAS-004
  it('reuses cached arrow routes without JSON.stringify while still rerouting connected arrows', async () => {
    const third = canvasObjectId('0190a000-0000-7000-8000-00000000d099')
    const arrowId = canvasObjectId('0190a000-0000-7000-8000-00000000d098')
    const { pointer, container } = setup({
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
    const arrowLineLeft = () =>
      container.querySelector<HTMLElement>(
        `[data-canvas-object="${arrowId}"] .canvas-line`,
      )?.style.left

    expect(arrowLineLeft()).toBe('200px')

    // Dragging an unrelated shape must not serialize arrow route dependencies.
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    const routeSerializations = () =>
      stringifySpy.mock.calls.filter(
        ([arg]) => Array.isArray(arg) && Array.isArray(arg[0]),
      )
    try {
      await pointer('pointerdown', 150, 290)
      await pointer('pointermove', 210, 290)
      await nextFrame()
      expect(arrowLineLeft()).toBe('200px')
      expect(routeSerializations()).toEqual([])
      await pointer('pointerup', 210, 290)

      // Dragging an attached endpoint still reroutes the arrow without JSON.stringify.
      await pointer('pointerdown', 150, 130)
      await pointer('pointermove', 190, 130)
      await nextFrame()
      expect(arrowLineLeft()).toBe('240px')
      expect(routeSerializations()).toEqual([])
      await pointer('pointerup', 190, 130)
    } finally {
      stringifySpy.mockRestore()
    }
  })

  // FR-CANVAS-228, FR-CANVAS-246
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
    // First click activates the Arrow tool using the last preset; popup stays closed.
    await fireEvent.click(arrowBtn)
    expect(
      within(container).queryByRole('group', {
        name: 'Style of the next object',
      }),
    ).toBeNull()
    // Second click opens the anchored next-arrow preset popup with Bend controls.
    await fireEvent.click(arrowBtn)
    const panel = within(container).getByRole('group', {
      name: 'Style of the next object',
    })
    expect(panel).toBeTruthy()
    // Selecting Curved remembers arrow_style: 'curved'; third click closes popup keeping settings.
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

    // Pressing `a` once activates Arrow without popup; second `a` opens preset popup so `1` picks Straight.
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

  // FR-CANVAS-229, FR-CANVAS-230, FR-CANVAS-232
  it('supports independent text colour, text size presets, and editable Position inputs without pos/size linking', async () => {
    const { properties, onchange } = setup({
      objects: [shape(first, { x: 100, y: 120, width: 140, height: 80, text: 'Hello' })],
    })
    await properties(150, 150, 'Text')
    await fireEvent.click(screen.getByRole('button', { name: 'Text colour purple' }))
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
    // Position/size linking is disallowed.
    for (const disallowed of ['x', 'y', 'width', 'height']) {
      expect(document.querySelector(`[data-canvas-link="${disallowed}"]`)).toBeNull()
    }
  })

  // FR-CANVAS-233, FR-CANVAS-243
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
    // FR-CANVAS-243: hidden when both undo and redo stacks are empty.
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
    // Undo/Redo sits above Zoom in DOM order within the bottom-left column.
    expect(
      Boolean(
        history.compareDocumentPosition(zoom) & Node.DOCUMENT_POSITION_FOLLOWING,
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

    // Read-only canvas omits Undo/Redo while keeping Zoom.
    setup({ canWrite: false, canUndo: true, canRedo: true, onundo, onredo })
    expect(screen.queryByRole('group', { name: 'History' })).toBeNull()
    expect(screen.getByRole('group', { name: 'Zoom' })).toBeTruthy()
  })

  // FR-CANVAS-244
  it('suppresses arrow connector and anchor dots for objects hidden beneath a higher object', async () => {
    const cover = canvasObjectId('0190a000-0000-7000-8000-00000000d099')
    // `first` is (100, 100, 100, 60); `cover` sits on top covering its right half (150..310, 70..190).
    const { pointer, container, surface } = setup({
      objects: [
        shape(first, { x: 100, y: 100, width: 100, height: 60 }),
        shape(cover, { x: 150, y: 70, width: 160, height: 120 }),
      ],
    })

    // Hover inside `cover` directly over `first`'s hidden east border (200, 130):
    // neither `first` nor `cover` (interior) shows a connector dot.
    await pointer('pointermove', 200, 130)
    await nextFrame()
    expect(container.querySelectorAll('[data-canvas-connector]')).toHaveLength(0)

    // Even when `cover` is selected, hovering over `first`'s hidden east border shows no dot.
    await pointer('pointerdown', 230, 130)
    await pointer('pointerup', 230, 130)
    await pointer('pointermove', 200, 130)
    await nextFrame()
    expect(container.querySelectorAll('[data-canvas-connector]')).toHaveLength(0)

    // Hovering `first`'s exposed west border (96, 130) still shows `first`'s west dot.
    await pointer('pointermove', 96, 130)
    await nextFrame()
    const exposed = container.querySelector('[data-canvas-connector="w"]')
    expect(exposed?.getAttribute('data-canvas-connector-object')).toBe(first)

    // With the arrow tool, hovering `first`'s exposed side shows only its unoccluded
    // anchors (nw, w, sw) and omits the five anchors tucked beneath `cover`.
    await fireEvent.keyDown(surface, { key: 'a' })
    await pointer('pointermove', 110, 130)
    await nextFrame()
    const visibleAnchors = [
      ...container.querySelectorAll('[data-canvas-anchor]'),
    ].map((node) => node.getAttribute('data-canvas-anchor'))
    expect(visibleAnchors).toEqual(['sw', 'w', 'nw'])

    // Hovering inside `cover` over `first`'s hidden east edge attaches to `cover` (not hidden `first`).
    await pointer('pointermove', 200, 130)
    await nextFrame()
    expect(container.querySelectorAll('[data-canvas-anchor]')).toHaveLength(8)
    expect(
      container
        .querySelector('[data-canvas-anchor="w"]')
        ?.getAttribute('style'),
    ).toContain('left: 150px')

    // Active arrow drag starting on `cover`: dragging over `first`'s hidden east
    // edge beneath `cover` must neither display `first`'s hidden anchors nor
    // attach an arrow on release; dragging to `first`'s exposed west edge attaches cleanly.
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
    expect(dragCase.container.querySelectorAll('[data-canvas-anchor]')).toHaveLength(0)
    await dragCase.pointer('pointerup', 200, 130)
    expect(oncreate).not.toHaveBeenCalled()

    await dragCase.pointer('pointerdown', 260, 130)
    await dragCase.pointer('pointermove', 100, 130)
    await nextFrame()
    expect(
      dragCase.container
        .querySelector('.canvas-anchor.active')
        ?.getAttribute('data-canvas-anchor'),
    ).toBe('w')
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

  // FR-CANVAS-242: Enter on a selected list/dict block object focuses the first
  // interactive control inside a `tabindex="-1"` embed wrapper (not the wrapper
  // itself), and falls back to the click-focusable wrapper when read-only.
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

    // Populate each `[data-canvas-block-content]` with realistic `tabindex="-1"` embeds.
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

    // Select list block via its top bar and press Enter -> focuses `<input>`, not wrapper.
    await pointer('pointerdown', 120, 90)
    await pointer('pointerup', 120, 90)
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(document.activeElement).toBe(listInput)

    // Select read-only dict block via its top bar and press Enter -> falls back to wrapper.
    await pointer('pointerdown', 400, 90)
    await pointer('pointerup', 400, 90)
    await fireEvent.keyDown(surface, { key: 'Enter' })
    expect(document.activeElement).toBe(dictWrapper)
  })

  // FR-CANVAS-256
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

      // 1st click selects Rectangle (preset panel stays closed); outside click resets to Select.
      await fireEvent.click(rectBtn)
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.pointerDown(outside)
      expect(selectBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rectBtn.getAttribute('aria-pressed')).toBe('false')

      // Returning with a click on the canvas must NOT inadvertently create a rectangle.
      await pointer('pointerdown', 280, 200)
      await pointer('pointerup', 280, 200)
      expect(oncreate).not.toHaveBeenCalled()

      // Focus leaving to another element also resets a selected tool to Select.
      await fireEvent.click(rectBtn)
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.focusOut(surface, { relatedTarget: outside })
      expect(selectBtn.getAttribute('aria-pressed')).toBe('true')
      expect(rectBtn.getAttribute('aria-pressed')).toBe('false')

      // In full-screen expanded mode, the toolbar remains visible and keeps the active tool.
      await fireEvent.click(expandBtn)
      await fireEvent.click(rectBtn)
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
      await fireEvent.focusOut(surface, { relatedTarget: outside })
      expect(rectBtn.getAttribute('aria-pressed')).toBe('true')
    } finally {
      outside.remove()
    }
  })
})
