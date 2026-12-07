import { render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import CellEditorSurfaceHarness from '@/test/CellEditorSurfaceHarness.svelte'

const MARGIN = 8

function list(count: number) {
  return {
    type: 'list',
    item_type: 'string',
    value: Array.from({ length: count }, (_, index) => `item ${index + 1}`),
  }
}

function surface(): HTMLElement {
  return screen.getByRole('group', { name: 'Edit cell value' })
}

async function settled(): Promise<void> {
  await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
  await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
}

function expectInsideViewport(rect: DOMRect): void {
  expect(rect.left).toBeGreaterThanOrEqual(MARGIN - 0.5)
  expect(rect.top).toBeGreaterThanOrEqual(MARGIN - 0.5)
  expect(rect.right).toBeLessThanOrEqual(window.innerWidth - MARGIN + 0.5)
  expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight - MARGIN + 0.5)
}

describe('row height in a narrow table', () => {
  // FR-TABLE-040, FR-TABLE-011
  it('grows the row to the wrapped content and fills the cells beside it', () => {
    render(CellEditorSurfaceHarness, { editing: false, initial: list(12) })

    const cell = screen.getByTestId('cell-1')
    const content = cell
      .querySelector('.property-display')
      ?.getBoundingClientRect()
    const row = cell.closest('tr')?.getBoundingClientRect()
    expect(content?.height).toBeGreaterThan(120)
    expect(row?.height).toBeGreaterThanOrEqual(content?.height ?? Infinity)
    expect(content?.bottom).toBeLessThanOrEqual((row?.bottom ?? 0) + 0.5)
    expect(
      screen.getByTestId('cell-0').getBoundingClientRect().height,
    ).toBeGreaterThanOrEqual((row?.height ?? Infinity) - 2)
  })
})

describe('dictionary shown in a narrow cell', () => {
  // FR-TABLE-038
  it('keeps each value on a line instead of one character per line', () => {
    render(CellEditorSurfaceHarness, {
      editing: false,
      initial: {
        type: 'dict',
        value: {
          environment: { type: 'string', value: 'production' },
          tags: {
            type: 'list',
            item_type: 'string',
            value: ['red', 'green', 'blue'],
          },
        },
      },
    })

    const cell = screen.getByTestId('cell-1')
    expect(cell.getBoundingClientRect().width).toBeLessThanOrEqual(130)
    const value = screen.getByText('production')
    const lineHeight = Number.parseFloat(getComputedStyle(value).lineHeight)
    expect(value.getClientRects()).toHaveLength(1)
    // FR-PROP-106: nested lists inside dicts render as chips, each on one line.
    for (const tag of ['red', 'green', 'blue']) {
      expect(screen.getByText(tag).getClientRects()).toHaveLength(1)
    }
    // Two entries of a key and a value each: compact height without per-letter wrap.
    expect(cell.getBoundingClientRect().height).toBeLessThan(lineHeight * 5 + 16)
    expect(value.getBoundingClientRect().right).toBeLessThanOrEqual(
      cell.getBoundingClientRect().right,
    )
  })
})

describe('cell editor surface in a narrow table', () => {
  // FR-TABLE-033, FR-TABLE-034
  it('gives a 120px list cell room for every item', async () => {
    const view = render(CellEditorSurfaceHarness, {
      initial: list(6),
      editing: false,
    })
    const cell = screen.getByTestId('cell-1')
    const idle = cell.getBoundingClientRect()
    expect(idle.width).toBeLessThanOrEqual(130)

    await view.rerender({ editing: true })
    await settled()

    const box = surface().getBoundingClientRect()
    expect(box.width).toBeGreaterThanOrEqual(320)
    expect(box.width).toBeGreaterThan(idle.width * 2)
    // FR-TABLE-095: a widened surface over a narrow wrapped cell uses a compact
    // minimum height instead of inheriting the tall narrow cell height, while
    // still growing to hold every item without clipping.
    expect(box.height).toBeGreaterThanOrEqual(40)
    expect(box.height).toBeLessThanOrEqual(idle.height)
    expectInsideViewport(box)

    // Every item is laid out inside the surface and is what a press there
    // hits: the table's scroll container does not clip it.
    const items = screen.getAllByRole('textbox', { name: /^List item \d+$/ })
    expect(items).toHaveLength(6)
    for (const item of items) {
      const rect = item.getBoundingClientRect()
      expect(rect.left).toBeGreaterThanOrEqual(box.left)
      expect(rect.right).toBeLessThanOrEqual(box.right)
      expect(rect.bottom).toBeLessThanOrEqual(box.bottom)
      expect(
        document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        ),
      ).toBe(item)
    }

    // The table itself keeps its shape.
    const open = cell.getBoundingClientRect()
    expect(open.width).toBeCloseTo(idle.width, 0)
    expect(open.height).toBeCloseTo(idle.height, 0)
  })

  // FR-TABLE-033
  it('widens a narrow text cell as well', async () => {
    render(CellEditorSurfaceHarness, {
      initial: { type: 'string', value: 'A sentence too long for the column' },
    })
    await settled()

    const cell = screen.getByTestId('cell-1').getBoundingClientRect()
    const box = surface().getBoundingClientRect()
    expect(box.width).toBeGreaterThanOrEqual(220)
    expect(box.left).toBeCloseTo(cell.left, 0)
    expect(box.top).toBeCloseTo(cell.top, 0)
  })

  // FR-TABLE-034
  it('stays inside the viewport for a cell at the right edge', async () => {
    render(CellEditorSurfaceHarness, { initial: list(3), column: 5 })
    const wrap = screen.getByTestId('wrap')
    wrap.scrollLeft = wrap.scrollWidth
    await settled()

    expectInsideViewport(surface().getBoundingClientRect())
  })

  // FR-TABLE-034
  it('scrolls its own content when it is taller than the viewport', async () => {
    render(CellEditorSurfaceHarness, { initial: list(160) })
    await settled()

    const editor = surface()
    expectInsideViewport(editor.getBoundingClientRect())
    expect(editor.scrollHeight).toBeGreaterThan(editor.clientHeight)
  })

  // FR-TABLE-039
  it('lets the wheel scroll the page from over the surface', async () => {
    // The page scrolls inside a container, as the app's main area does.
    const scroller = document.createElement('div')
    scroller.style.cssText = 'height: 400px; overflow-y: auto;'
    const tall = document.createElement('div')
    tall.style.height = '1600px'
    scroller.append(tall)
    document.body.append(scroller)
    render(CellEditorSurfaceHarness, {
      target: tall,
      props: { initial: { type: 'string', value: 'text' } },
    })
    await settled()

    surface().dispatchEvent(
      new WheelEvent('wheel', { deltaY: 120, bubbles: true }),
    )
    expect(scroller.scrollTop).toBe(120)

    surface().dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: 3,
        deltaMode: WheelEvent.DOM_DELTA_LINE,
        bubbles: true,
      }),
    )
    expect(scroller.scrollTop).toBe(168)
    scroller.remove()
  })

  // FR-TABLE-039
  it('keeps the wheel while its own content has more to scroll', async () => {
    const scroller = document.createElement('div')
    scroller.style.cssText = 'height: 400px; overflow-y: auto;'
    const tall = document.createElement('div')
    tall.style.height = '1600px'
    scroller.append(tall)
    document.body.append(scroller)
    render(CellEditorSurfaceHarness, {
      target: tall,
      props: { initial: list(160) },
    })
    await settled()

    const editor = surface()
    expect(editor.scrollHeight).toBeGreaterThan(editor.clientHeight)
    editor.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true }))
    expect(scroller.scrollTop).toBe(0)

    // At the end of its own content the wheel goes on to the page.
    editor.scrollTop = editor.scrollHeight
    editor.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true }))
    expect(scroller.scrollTop).toBe(120)
    scroller.remove()
  })

  // FR-TABLE-035
  it('follows its cell when the table scrolls sideways', async () => {
    render(CellEditorSurfaceHarness, {
      initial: { type: 'string', value: 'text' },
    })
    await settled()
    const wrap = screen.getByTestId('wrap')
    const cell = screen.getByTestId('cell-1')
    const before = surface().getBoundingClientRect().left
    expect(before).toBeCloseTo(cell.getBoundingClientRect().left, 0)

    wrap.scrollLeft = 60
    wrap.dispatchEvent(new Event('scroll'))
    await settled()

    const after = surface().getBoundingClientRect().left
    expect(wrap.scrollLeft).toBe(60)
    expect(after).toBeCloseTo(before - 60, 0)
    expect(after).toBeCloseTo(cell.getBoundingClientRect().left, 0)
  })
})
