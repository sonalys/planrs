import { render, screen } from '@testing-library/svelte'
import { userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import type { CanvasObject } from '@/lib/models/canvas'
import { documentId, type DocumentId } from '@/lib/models/ids'
import CanvasBlock from './CanvasBlock.svelte'

/**
 * Real input in Chromium: a press on a dot captures the pointer to the
 * canvas, so the clicks that follow reach the canvas, not the dot. jsdom
 * cannot capture a pointer, so only a real browser shows that.
 */

const first = documentId('0190a000-0000-7000-8000-00000000e001')
const second = documentId('0190a000-0000-7000-8000-00000000e002')
const arrow = documentId('0190a000-0000-7000-8000-00000000e003')

function shape(id: DocumentId, values: Partial<CanvasObject> = {}): CanvasObject {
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
    stroke_width: 2,
    stroke_style: 'solid',
    corner: 'round',
    text_align: 'center',
    text_valign: 'middle',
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

/** A canvas with two boxes joined by an arrow bent through two dots. */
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
  // Select the arrow by pressing its line.
  const line = view.container.querySelector<HTMLElement>(
    `[data-canvas-object="${arrow}"] .canvas-line`,
  )
  const surface = view.container.querySelector<HTMLElement>('.canvas-surface')
  if (!line || !surface) throw new Error('the arrow is not drawn')
  // The line is a border with no height of its own: press the canvas on it.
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
  // FR-CANVAS-092, FR-CANVAS-150
  it('removes a dot that is double-clicked, and nothing else', async () => {
    const { dot, onchange } = await bentArrow()
    await userEvent.dblClick(dot(0))
    await expect.poll(() => onchange.mock.calls.length).toBe(1)
    expect(onchange).toHaveBeenCalledWith([
      { id: arrow, values: { points: [{ x: 220, y: 200 }] } },
    ])
  })

  // FR-CANVAS-148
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
})
