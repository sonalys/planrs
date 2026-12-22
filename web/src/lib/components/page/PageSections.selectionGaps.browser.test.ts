import { cleanup, render, waitFor } from '@testing-library/svelte'
import { createRawSnippet } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, userEvent } from 'vitest/browser'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import {
  checklist,
  coord,
  flowAndLabels,
  items,
  pngBlob,
  resetDragSelection,
  section,
  setup,
  textA,
  textC,
} from '@/test/pageSelectionBrowserHelpers'
import { routingState } from '@/lib/app/core/routing.svelte'
import { activeSelectionReport } from '@/lib/collab/textSelectionState'
import {
  documentId,
  newColumnId,
  newRowId,
  type SectionId,
  trySectionId,
  userId,
} from '@/lib/models/ids'
import type { PageSectionEntry, TableSectionConfig } from '@/lib/models/types'

describe('PageSections drag selection over the gaps between blocks', () => {
  const middleText = '0190a000-0000-7000-8000-000000000f02'
  const tableBlock = '0190a000-0000-7000-8000-000000000f01'
  const imageBlock = '0190a000-0000-7000-8000-000000000f03'
  const tailText = '0190a000-0000-7000-8000-000000000f04'
  const canvasBlock = '0190a000-0000-7000-8000-000000000f05'
  const fetchFromNetwork = globalThis.fetch
  beforeEach(() => {
    routingState.selectedId = documentId('0190a000-0000-7000-8000-000000000f21')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.href)
        if (!url.pathname.startsWith('/api/blobs')) {
          return fetchFromNetwork(input, init)
        }
        const blob = await pngBlob(200, 60)
        return new Response(blob, { headers: { 'Content-Type': 'image/png' } })
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    routingState.selectedId = null
  })

  interface Block {
    name: string
    element: HTMLElement

    edge: (after: boolean) => string
  }

  async function setupGaps() {
    cleanup()
    const { container } = render(PageSectionsHarness, {
      sections: [
        section(textA, {
          type: 'text',
          value: '<p>alpha beta gamma delta</p>',
        }),
        section(checklist, { type: 'checklist' }),
        section(middleText, {
          type: 'text',
          value: '<p>middle one</p><p>middle two</p>',
        }),
        section(tableBlock, { type: 'table' }),
        section(imageBlock, {
          type: 'image',
          image: {
            blob: documentId('0190a000-0000-7000-8000-000000000f12'),
            alt: 'Plan',
            width: 200,
            height: 60,
          },
        }),
        section(canvasBlock, { type: 'canvas' }),
        section(tailText, {
          type: 'text',
          value: '<p>tail one</p><p>tail two</p>',
        }),
      ],
      newSectionAfterKey: null,
      checklistItems: items,
      checklistItemsFor: (id: string) => (id === checklist ? items : []),
      tableConfigFor: () => ({
        columns: [{ id: newColumnId(), name: 'Name', type: 'string' }],
        rows: [{ id: newRowId(), cells: {} }],
      }),
      checklistSupported: true,
      realCanvas: true,
    })
    container.style.padding = '40px 30px'
    await waitFor(
      () =>
        expect(container.querySelector('[data-flow-editor]')).not.toBeNull(),
      { timeout: 5000 },
    )
    const { flow } = await flowAndLabels(container)
    await waitFor(() => {
      expect(container.querySelector('.image-section img')).not.toBeNull()
      expect(
        container.querySelector(
          `[data-page-section="${canvasBlock}"] .canvas-surface`,
        ),
      ).not.toBeNull()
    })
    expect(container.getBoundingClientRect().bottom).toBeLessThan(
      window.innerHeight,
    )
    const paragraph = (text: string): HTMLElement => {
      const found = [...container.querySelectorAll<HTMLElement>('p')].find(
        (entry) => entry.textContent === text,
      )
      if (!found) throw new Error(`paragraph "${text}" missing`)
      return found
    }
    const frame = (id: string): HTMLElement => {
      const found = container
        .querySelector(`[data-page-section="${id}"]`)
        ?.closest<HTMLElement>('[data-section-widget-frame]')
      if (!found) throw new Error(`frame of ${id} missing`)
      return found
    }
    const text = (name: string): Block => ({
      name,
      element: paragraph(name),
      edge: (after) => `${name}@${after ? name.length : 0}`,
    })
    const opaque = (name: string, id: string): Block => ({
      name,
      element: frame(id),
      edge: (after) => {
        const index = Array.prototype.indexOf.call(flow.childNodes, frame(id))
        return `between blocks @${after ? index + 1 : index}`
      },
    })
    const blocks = [
      text('alpha beta gamma delta'),
      opaque('checklist', checklist),
      text('middle one'),
      text('middle two'),
      opaque('table', tableBlock),
      opaque('image', imageBlock),
      opaque('canvas', canvasBlock),
      text('tail one'),
      text('tail two'),
    ]

    const end = (): string => {
      const selection = window.getSelection()
      const node = selection?.focusNode
      if (!selection || !node) return 'none'
      const offset = selection.focusOffset
      if (node === flow) return `between blocks @${offset}`
      const block = blocks.find((entry) => entry.element.contains(node))
      if (!block) return 'elsewhere'
      if (block.element.matches('[data-section-widget-frame]')) {
        return `in ${block.name}`
      }
      const range = document.createRange()
      range.setStart(block.element, 0)
      range.setEnd(node, offset)
      return `${block.name}@${range.toString().length}`
    }
    return { container, flow, blocks, end, paragraph, frame }
  }

  const root = document.documentElement

  type GapsFixture = Awaited<ReturnType<typeof setupGaps>>

  function recordSelection(
    end: () => string,
    at: { stop: string | null; next: string | null },
  ) {
    const states: Array<{
      stop: string | null
      end: string
      ranges: number
      collapsed: boolean
      shown: boolean
      anchor: Node | null
      anchorOffset: number
    }> = []
    const record = (): void => {
      const selection = window.getSelection()
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null
      states.push({
        stop: at.stop,
        end: end(),
        ranges: selection?.rangeCount ?? 0,
        collapsed: selection?.isCollapsed ?? true,
        shown:
          (selection?.toString() ?? '').trim().length > 0 &&
          (range?.getClientRects().length ?? 0) > 0,
        anchor: selection?.anchorNode ?? null,
        anchorOffset: selection?.anchorOffset ?? 0,
      })
    }
    let moved = false
    let bubbled = false
    const readFrame = (): void => {
      moved = false
      record()
    }
    const onMoveCapture = (): void => {
      at.stop = at.next
      moved = true
      bubbled = false
      requestAnimationFrame(() => {
        if (!bubbled) readFrame()
      })
    }
    const onMove = (): void => {
      bubbled = true
      requestAnimationFrame(readFrame)
    }
    let frame = 0
    const everyFrame = (): void => {
      if (!moved) record()
      frame = requestAnimationFrame(everyFrame)
    }
    document.addEventListener('selectionchange', record)
    window.addEventListener('pointermove', onMoveCapture, { capture: true })
    window.addEventListener('pointermove', onMove)
    frame = requestAnimationFrame(everyFrame)
    return {
      states,
      stop: () => {
        cancelAnimationFrame(frame)
        document.removeEventListener('selectionchange', record)
        window.removeEventListener('pointermove', onMoveCapture, {
          capture: true,
        })
        window.removeEventListener('pointermove', onMove)
      },
    }
  }

  const singleFrame = () => new Promise((done) => requestAnimationFrame(done))

  async function dragOverGaps(
    fixture: GapsFixture,
    start: 'text' | 'margin',
    direction: 'up' | 'down',
    column: 'content' | 'margin',
  ) {
    await resetDragSelection()
    const { container, blocks, end, paragraph } = fixture
    const box = container.getBoundingClientRect()
    expect(root.getBoundingClientRect().top).toBe(0)
    const first = paragraph(
      direction === 'up' ? 'tail two' : 'alpha beta gamma delta',
    )
    const line = first.getBoundingClientRect()
    const pressX =
      start === 'text'
        ? line.left + 30
        : direction === 'up'
          ? box.right - 10
          : box.left + 10
    const x = column === 'content' ? line.left + 40 : box.right - 10
    const stops: Array<{ y: number; expected: string; where: string }> = []
    for (let index = 0; index + 1 < blocks.length; index += 1) {
      const above = blocks[index]
      const below = blocks[index + 1]
      if (!above || !below) continue
      const top = above.element.getBoundingClientRect().bottom
      const bottom = below.element.getBoundingClientRect().top
      expect(bottom - top, `${above.name} | ${below.name}`).toBeGreaterThan(2)
      const where = `${above.name} | ${below.name}`
      const near = direction === 'down' ? above.edge(true) : below.edge(false)
      stops.push({ y: top + 1, expected: near, where: `${where}: below` })
      stops.push({ y: bottom - 1, expected: near, where: `${where}: above` })
    }
    if (direction === 'up') stops.reverse()

    await userEvent.pointer([
      { ...coord(pressX, line.top + line.height / 2), keys: '[MouseLeft>]' },
    ])
    const anchor = window.getSelection()?.anchorNode ?? null
    const anchorOffset = window.getSelection()?.anchorOffset ?? 0
    expect(first.contains(anchor)).toBe(true)
    const pointer: { stop: string | null; next: string | null } = {
      stop: null,
      next: null,
    }
    const recording = recordSelection(end, pointer)
    const ends: Record<string, string> = {}
    const expected: Record<string, string> = {}
    let y = line.top + line.height / 2
    try {
      for (const stop of stops) {
        const dir = Math.sign(stop.y - y)
        const intermediate: Array<ReturnType<typeof coord>> = []
        while (Math.abs(stop.y - y) > 6) {
          const remaining = Math.abs(stop.y - y)
          const step = remaining > 48 ? Math.min(remaining - 18, 48) : 6
          y += dir * Math.max(6, step)
          intermediate.push(coord(x, y))
        }
        pointer.next = null
        if (intermediate.length > 0) {
          await userEvent.pointer(intermediate)
        }
        y = stop.y
        pointer.next = stop.where
        await userEvent.pointer([coord(x, y)])
        await singleFrame()
        ends[stop.where] = end()
        expected[stop.where] = stop.expected
      }
      pointer.next = null
      await userEvent.pointer([{ keys: '[/MouseLeft]' }])
      await singleFrame()
    } finally {
      recording.stop()
    }
    expect(ends).toEqual(expected)
    const moved = recording.states.slice(
      recording.states.findIndex((state) => !state.collapsed),
    )
    expect(moved.length).toBeGreaterThan(stops.length)
    const broken = moved.filter(
      (state) =>
        state.ranges !== 1 ||
        state.collapsed ||
        !state.shown ||
        state.anchor !== anchor ||
        state.anchorOffset !== anchorOffset,
    )
    expect(broken).toEqual([])
    for (const stop of stops) {
      const painted = moved.filter((state) => state.stop === stop.where)
      expect(painted.length, stop.where).toBeGreaterThan(0)
      expect(
        painted.filter((state) => state.end !== stop.expected),
        stop.where,
      ).toEqual([])
    }
  }
  it('ends a drag at one height in a gap at the same place moving up as moving down', async () => {
    const fixture = await setupGaps()
    const { container, flow, end, paragraph, frame } = fixture
    const box = container.getBoundingClientRect()
    const between = (element: HTMLElement, after: boolean): string => {
      const index = Array.prototype.indexOf.call(flow.childNodes, element)
      return `between blocks @${after ? index + 1 : index}`
    }
    const checklistFrame = frame(checklist)
    const table = frame(tableBlock)
    const image = frame(imageBlock)
    const canvas = frame(canvasBlock)
    const baseGaps = [
      {
        name: 'alpha | checklist',
        upper: paragraph('alpha beta gamma delta'),
        lower: checklistFrame,
        end: 'alpha beta gamma delta@22',
        start: between(checklistFrame, false),
      },
      {
        name: 'middle one | middle two',
        upper: paragraph('middle one'),
        lower: paragraph('middle two'),
        end: 'middle one@10',
        start: 'middle two@0',
      },
      {
        name: 'middle two | table',
        upper: paragraph('middle two'),
        lower: table,
        end: 'middle two@10',
        start: between(table, false),
      },
      {
        name: 'table | image',
        upper: table,
        lower: image,
        end: between(table, true),
        start: between(image, false),
      },
      {
        name: 'image | canvas',
        upper: image,
        lower: canvas,
        end: between(image, true),
        start: between(canvas, false),
      },
      {
        name: 'canvas | tail one',
        upper: canvas,
        lower: paragraph('tail one'),
        end: between(canvas, true),
        start: 'tail one@0',
      },
    ]
    for (const from of ['above', 'below'] as const) {
      for (const column of ['content', 'margin'] as const) {
        await resetDragSelection()
        const gaps = from === 'below' ? [...baseGaps].reverse() : baseGaps
        const pressed = paragraph(
          from === 'above' ? 'alpha beta gamma delta' : 'tail two',
        ).getBoundingClientRect()
        const x = column === 'content' ? pressed.left + 40 : box.right - 10
        let y = pressed.top + pressed.height / 2
        const stepsTo = (target: number): Array<ReturnType<typeof coord>> => {
          const direction = Math.sign(target - y)
          const moves: Array<ReturnType<typeof coord>> = []
          while (Math.abs(target - y) > 6) {
            const remaining = Math.abs(target - y)
            const step = remaining > 48 ? Math.min(remaining - 18, 48) : 6
            y += direction * Math.max(6, step)
            moves.push(coord(x, y))
          }
          y = target
          moves.push(coord(x, y))
          return moves
        }
        const moveTo = async (target: number): Promise<void> => {
          await userEvent.pointer(stepsTo(target))
          await singleFrame()
        }
        await userEvent.pointer([
          { ...coord(pressed.left + 30, y), keys: '[MouseLeft>]' },
        ])
        const found: Record<string, { there: string; back: string }> = {}
        const expected: Record<string, { there: string; back: string }> = {}
        const away = from === 'above' ? 24 : -24
        try {
          for (const gap of gaps) {
            const top = gap.upper.getBoundingClientRect().bottom
            const bottom = gap.lower.getBoundingClientRect().top
            expect(bottom - top, gap.name).toBeGreaterThan(3)
            const near = from === 'above' ? gap.end : gap.start
            for (const [name, height] of [
              ['near the top', top + 1],
              ['near the bottom', bottom - 1],
            ] as const) {
              await moveTo(height)
              const there = end()
              await userEvent.pointer([
                ...stepsTo(height + away),
                ...stepsTo(height),
              ])
              await singleFrame()
              found[`${gap.name}, ${name}`] = { there, back: end() }
              expected[`${gap.name}, ${name}`] = { there: near, back: near }
            }
          }
        } finally {
          await userEvent.pointer([{ keys: '[/MouseLeft]' }])
        }
        expect(found, `${from}, ${column}`).toEqual(expected)
      }
    }
  }, 120_000)

  for (const start of ['text', 'margin'] as const) {
    for (const direction of ['up', 'down'] as const) {
      it(`ends a drag from ${start === 'text' ? 'a paragraph' : 'the margin'} ${direction}wards at the nearer edge of the blocks around each gap`, async () => {
        const fixture = await setupGaps()
        await dragOverGaps(fixture, start, direction, 'content')
        await dragOverGaps(fixture, start, direction, 'margin')
      }, 60_000)
    }
  }
})

describe('PageSections drag selection of the first and last blocks', () => {
  const firstBlock = '0190a000-0000-7000-8000-000000001001'
  const secondText = '0190a000-0000-7000-8000-000000001002'
  const lastBlock = '0190a000-0000-7000-8000-000000001003'
  const fetchFromNetwork = globalThis.fetch

  beforeEach(() => {
    routingState.selectedId = documentId('0190a000-0000-7000-8000-000000001021')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.href)
        if (!url.pathname.startsWith('/api/blobs')) {
          return fetchFromNetwork(input, init)
        }
        const blob = await pngBlob(200, 80)
        return new Response(blob, { headers: { 'Content-Type': 'image/png' } })
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    routingState.selectedId = null
  })

  type Kind = 'text' | 'image' | 'canvas'

  const entry = (id: string, kind: Kind, text: string): PageSectionEntry =>
    kind === 'text'
      ? section(id, { type: 'text', value: `<p>${text}</p>` })
      : kind === 'image'
        ? section(id, {
            type: 'image',
            image: {
              blob: documentId('0190a000-0000-7000-8000-000000001011'),
              alt: 'Plan',
              width: 200,
              height: 80,
            },
          })
        : section(id, { type: 'canvas' })

  async function setupEdge(kind: Kind, at: 'first' | 'last') {
    cleanup()
    const id = at === 'first' ? firstBlock : lastBlock
    const blocks =
      at === 'first'
        ? [
            entry(firstBlock, kind, 'first block words'),
            entry(secondText, 'text', 'second block words'),
          ]
        : [
            entry(secondText, 'text', 'second block words'),
            entry(lastBlock, kind, 'last block words'),
          ]
    const { container } = render(PageSectionsHarness, {
      sections: blocks,
      newSectionAfterKey: null,
      checklistItems: [],
      checklistSupported: true,
      realCanvas: true,
    })
    container.style.padding = '40px 30px'
    const flow = await waitFor(
      () => {
        const found = container.querySelector<HTMLElement>('[data-flow-editor]')
        if (!found) throw new Error('flow missing')
        return found
      },
      { timeout: 5000 },
    )
    const block = await waitFor(() => {
      const found = container.querySelector<HTMLElement>(
        kind === 'text'
          ? `[data-section-id="${id}"] p`
          : `[data-page-section="${id}"]`,
      )
      if (!found) throw new Error('block missing')
      if (kind === 'image' && !found.querySelector('img'))
        throw new Error('image not shown')
      if (kind === 'canvas' && !found.querySelector('.canvas-surface')) {
        throw new Error('canvas missing')
      }
      return found
    })
    const second = [...container.querySelectorAll<HTMLElement>('p')].find(
      (paragraph) => paragraph.textContent === 'second block words',
    )
    if (!second) throw new Error('second block missing')

    const wholly = (): boolean => {
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0) return false
      if (kind === 'text') {
        return (selection.toString() ?? '').includes(
          at === 'first' ? 'first block words' : 'last block words',
        )
      }
      const range = selection.getRangeAt(0)
      const frame = block.closest('[data-section-widget-frame]')
      if (!frame) return false
      const index = Array.prototype.indexOf.call(flow.childNodes, frame)
      const before = document.createRange()
      before.setStart(flow, index)
      const after = document.createRange()
      after.setStart(flow, index + 1)
      const covered =
        range.compareBoundaryPoints(Range.START_TO_START, before) <= 0 &&
        range.compareBoundaryPoints(Range.START_TO_END, after) >= 0
      const figure = block.querySelector('figure')
      return covered && (!figure || figure.hasAttribute('data-selected'))
    }
    return { container, block, second, wholly }
  }

  const singleFrame = () => new Promise((done) => requestAnimationFrame(done))

  async function dragTo(
    from: { x: number; y: number },
    x: number,
    target: number,
  ): Promise<void> {
    let y = from.y
    const direction = Math.sign(target - y)
    const moves: Array<ReturnType<typeof coord> & { keys?: string }> = [
      { ...coord(from.x, y), keys: '[MouseLeft>]' },
    ]
    while (Math.abs(target - y) > 8) {
      const remaining = Math.abs(target - y)
      const step = remaining > 32 ? Math.min(remaining - 18, 32) : 8
      y += direction * Math.max(8, step)
      moves.push(coord(x, y))
    }
    moves.push(coord(x, target))
    await userEvent.pointer(moves)
    await singleFrame()
  }
  it('selects the first block wholly from above it, from the text or the margin', async () => {
    const found: Record<string, boolean> = {}
    const wanted: Record<string, boolean> = {}
    for (const kind of ['text', 'image', 'canvas'] as const) {
      const { container, block, second, wholly } = await setupEdge(
        kind,
        'first',
      )
      for (const start of ['text', 'margin'] as const) {
        for (const height of ['just above', 'top of the page'] as const) {
          await resetDragSelection()
          const page = container.getBoundingClientRect()
          const line = second.getBoundingClientRect()
          const top = block.getBoundingClientRect().top
          const x = start === 'text' ? line.left + 40 : page.right - 10
          const target = height === 'just above' ? top - 3 : page.top + 4
          await dragTo(
            {
              x: start === 'text' ? line.left + 30 : page.right - 10,
              y: line.top + line.height / 2,
            },
            x,
            target,
          )
          const name = `${kind}, from the ${start}, ${height}`
          found[name] = wholly()
          wanted[name] = true
          await userEvent.pointer([{ keys: '[/MouseLeft]' }])
          await singleFrame()
          found[`${name}, released`] = wholly()
          wanted[`${name}, released`] = true
        }
      }
    }
    expect(found).toEqual(wanted)
  }, 120_000)
  it('selects the last block wholly from below it', async () => {
    const found: Record<string, boolean> = {}
    const wanted: Record<string, boolean> = {}
    for (const kind of ['text', 'image', 'canvas'] as const) {
      const { container, block, second, wholly } = await setupEdge(kind, 'last')
      for (const start of ['text', 'margin'] as const) {
        await resetDragSelection()
        const page = container.getBoundingClientRect()
        const line = second.getBoundingClientRect()
        const bottom = block.getBoundingClientRect().bottom
        const x = start === 'text' ? line.left + 40 : page.right - 10
        const target = Math.min(bottom + 12, page.bottom - 2)
        await dragTo(
          {
            x: start === 'text' ? line.left + 2 : page.left + 10,
            y: line.top + line.height / 2,
          },
          x,
          target,
        )
        found[`${kind}, from the ${start}`] = wholly()
        wanted[`${kind}, from the ${start}`] = true
        await userEvent.pointer([{ keys: '[/MouseLeft]' }])
        await singleFrame()
      }
    }
    expect(found).toEqual(wanted)
  }, 120_000)
})

describe('PageSections caret beside a block is the browser caret', () => {
  function textHeightIn(element: HTMLElement): number {
    const style = getComputedStyle(element)
    const box = document.createElement('div')
    box.style.cssText =
      'position: fixed; inset: 0 auto auto 0; visibility: hidden;'
    const text = document.createElement('span')
    text.style.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
    text.textContent = 'x'
    box.append(text)
    document.body.append(box)
    const height = text.getBoundingClientRect().height
    box.remove()
    return height
  }

  function caretBeside(
    container: HTMLElement,
    side: 'start' | 'end',
  ): HTMLElement {
    const found = container.querySelector<HTMLElement>(
      `[data-block-${side}="${checklist}"]`,
    )
    if (!found) throw new Error(`caret ${side} of the checklist missing`)
    return found
  }
  it('shows the browser caret, as tall as the block, before and after it', async () => {
    const container = setup()
    await flowAndLabels(container)

    for (const side of ['end', 'start'] as const) {
      const caret = caretBeside(container, side)
      caret.focus()
      await waitFor(() => expect(document.activeElement).toBe(caret))
      const selection = window.getSelection()
      expect(caret.isContentEditable).toBe(true)
      expect(selection?.isCollapsed).toBe(true)
      expect(caret.contains(selection?.anchorNode ?? null)).toBe(true)
      const height = caret.getBoundingClientRect().height
      expect(height).toBeGreaterThan(40)
      await waitFor(() => {
        expect(
          Number.parseFloat(getComputedStyle(caret).lineHeight),
        ).toBeCloseTo(height, 0)
        expect(Math.abs(textHeightIn(caret) - height)).toBeLessThanOrEqual(1.5)
      })
      expect(caret.getBoundingClientRect().width).toBeCloseTo(2, 0)
      expect(getComputedStyle(caret).clipPath).toBe('inset(0px)')
      expect(getComputedStyle(caret).animationName).toBe('none')
      expect(getComputedStyle(caret).backgroundColor).toBe('rgba(0, 0, 0, 0)')
      expect(activeSelectionReport()).toBeNull()
    }
  })
  it('puts no caret position after a text block in the page text', async () => {
    const container = setup()
    await flowAndLabels(container)

    expect(caretBeside(container, 'end')).not.toBeNull()
    expect(container.querySelector(`[data-block-end="${textA}"]`)).toBeNull()
    expect(container.querySelector(`[data-block-end="${textC}"]`)).toBeNull()
    expect(container.querySelectorAll('.block-end-caret')).toHaveLength(1)
  })
  it('keeps the caret as tall as the block when the block grows', async () => {
    const container = setup()
    await flowAndLabels(container)
    const caret = caretBeside(container, 'end')
    caret.focus()
    await waitFor(() => expect(document.activeElement).toBe(caret))
    const before = caret.getBoundingClientRect().height
    const block = caret.closest<HTMLElement>('[data-page-section]')
    if (!block) throw new Error('checklist section missing')
    block.style.minHeight = `${before + 60}px`

    await waitFor(() => {
      const height = caret.getBoundingClientRect().height
      expect(height).toBeGreaterThan(before + 30)
      expect(Number.parseFloat(getComputedStyle(caret).lineHeight)).toBeCloseTo(
        height,
        0,
      )
    })
  })
  it('takes no text typed at the caret and leaves no selection behind', async () => {
    const container = setup()
    const { flow, labels } = await flowAndLabels(container)
    const caret = caretBeside(container, 'end')
    const text = flow.textContent
    caret.focus()
    await waitFor(() => expect(document.activeElement).toBe(caret))

    await userEvent.keyboard('xy ')

    expect(caret.textContent).toBe('')
    expect(caret.childNodes).toHaveLength(0)
    expect(flow.textContent).toBe(text)
    expect(document.activeElement).toBe(caret)

    labels[0]?.focus()
    await waitFor(() => expect(document.activeElement).toBe(labels[0]))
    expect(caret.contains(window.getSelection()?.anchorNode ?? null)).toBe(
      false,
    )
  })
  it('focuses the trailing block-end caret when clicking whitespace below a trailing opaque block', async () => {
    const trailingTable = section('0190a000-0000-7000-8000-000000000899', {
      type: 'table',
    })
    const trailingTableConfig: TableSectionConfig = {
      columns: [{ id: newColumnId(), name: 'Item', type: 'string' }],
      rows: [],
    }
    const result = render(PageSectionsHarness, {
      sections: [trailingTable],
      tableConfigFor: () => trailingTableConfig,
      newSectionAfterKey: null,
      pageCanWrite: true,
    })
    const container = result.container
    const sectionsEl = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('.page-selection-bridge')
      if (!el) throw new Error('page-selection-bridge missing')
      return el
    })
    sectionsEl.style.paddingBottom = '120px'
    const caret = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-block-end="${trailingTable.id}"]`,
      )
      if (!el) throw new Error('trailing block-end caret missing')
      return el
    })
    expect(getComputedStyle(caret).zIndex).toBe('3')

    const bridgeBox = sectionsEl.getBoundingClientRect()
    const blockEl = container.querySelector<HTMLElement>(
      `[data-page-section="${trailingTable.id}"]`,
    )
    if (!blockEl) throw new Error('trailing table section missing')
    const blockBox = blockEl.getBoundingClientRect()
    await userEvent.pointer([
      {
        target: sectionsEl,
        coords: {
          x: blockBox.left - bridgeBox.left + 40,
          y: blockBox.bottom - bridgeBox.top + 40,
        },
        keys: '[MouseLeft>]',
      },
      {
        target: sectionsEl,
        coords: {
          x: blockBox.left - bridgeBox.left + 40,
          y: blockBox.bottom - bridgeBox.top + 40,
        },
        keys: '[/MouseLeft]',
      },
    ])

    await waitFor(() => expect(document.activeElement).toBe(caret))
  })
})

describe('opaque blocks selected tint vs focused outline', () => {
  function expectedTint(container: HTMLElement): string {
    const swatch = document.createElement('div')
    swatch.style.background = 'color-mix(in srgb, Highlight 60%, transparent)'
    swatch.style.forcedColorAdjust = 'none'
    container.append(swatch)
    try {
      return getComputedStyle(swatch).backgroundColor
    } finally {
      swatch.remove()
    }
  }

  function overlayTint(element: HTMLElement): string | null {
    const overlay = getComputedStyle(element, '::after')
    return overlay.content === 'none' ? null : overlay.backgroundColor
  }

  function hasOutline(element: HTMLElement): boolean {
    const style = getComputedStyle(element)
    return (
      style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0
    )
  }
  it('applies translucent Highlight tint when selected and distinct focus outline/border when focused across all opaque block types', async () => {
    const colId = newColumnId()
    const tableCfg: TableSectionConfig = {
      columns: [{ id: colId, name: 'Title', type: 'string' }],
      rows: [{ id: newRowId(), cells: { [colId]: 'Row value' } }],
    }
    const sourcePage = documentId('0190a000-0000-7000-8000-000000000f00')
    const beforeId = '0190a000-0000-7000-8000-000000000f01'
    const canvasId = '0190a000-0000-7000-8000-000000000f02'
    const imageId = '0190a000-0000-7000-8000-000000000f03'
    const linkId = '0190a000-0000-7000-8000-000000000f04'
    const pollId = '0190a000-0000-7000-8000-000000000f10'
    const mapId = '0190a000-0000-7000-8000-000000000f11'
    const fileId = '0190a000-0000-7000-8000-000000000f12'
    const mathId = '0190a000-0000-7000-8000-000000000f13'
    const embedId = '0190a000-0000-7000-8000-000000000f14'
    const commentsId = '0190a000-0000-7000-8000-000000000f15'
    const tableId = '0190a000-0000-7000-8000-000000000f05'
    const checklistId = '0190a000-0000-7000-8000-000000000f06'
    const canvasViewId = '0190a000-0000-7000-8000-000000000f07'
    const tableViewId = '0190a000-0000-7000-8000-000000000f08'
    const checklistViewId = '0190a000-0000-7000-8000-000000000f09'
    const errorViewId = '0190a000-0000-7000-8000-000000000f0a'
    const draftViewId = '0190a000-0000-7000-8000-000000000f0b'
    const textViewId = '0190a000-0000-7000-8000-000000000f0c'
    const unknownId = '0190a000-0000-7000-8000-000000000f0d'
    const afterId = '0190a000-0000-7000-8000-000000000f0e'

    const viewedCanvas = section('0190a000-0000-7000-8000-000000000f21', {
      type: 'canvas',
    })
    const viewedTable = section('0190a000-0000-7000-8000-000000000f22', {
      type: 'table',
    })
    const viewedChecklist = section('0190a000-0000-7000-8000-000000000f23', {
      type: 'checklist',
    })
    const viewedText = section('0190a000-0000-7000-8000-000000000f24', {
      type: 'text',
      value: '<p>Viewed inline paragraph</p>',
    })

    const allSections: PageSectionEntry[] = [
      section(beforeId, { type: 'text', value: '<p>Leading paragraph</p>' }),
      section(canvasId, { type: 'canvas' }),
      section(imageId, {
        type: 'image',
        image: {
          blob: documentId('0190a000-0000-7000-8000-000000000f30'),
          alt: 'Blueprint',
          width: 200,
          height: 100,
        },
      }),
      section(linkId, {
        type: 'link',
        link: {
          href: 'https://example.com/spec',
          preview: { title: 'Spec Card', site: 'Example' },
        },
      }),
      section(pollId, {
        type: 'poll',
        poll: { question: 'Choose a snack' },
      }),
      section(mapId, {
        type: 'map',
      }),
      section(fileId, {
        type: 'file',
        file: {
          blob: documentId('0190a000-0000-7000-8000-000000000f31'),
          name: 'design.pdf',
          mediaType: 'application/pdf',
          size: 4096,
        },
      }),
      section(mathId, {
        type: 'math',
        math: { latex: 'E = mc^2' },
      }),
      section(embedId, {
        type: 'embed',
        embed: {
          url: 'https://example.com/embed',
          embedUrl: 'https://example.com/embed',
          title: 'Embedded spec',
        },
      }),
      section(commentsId, {
        type: 'comments',
        comments: { title: 'Feedback' },
      }),
      section(tableId, { type: 'table' }),
      section(checklistId, { type: 'checklist' }),
      section(canvasViewId, {
        type: 'view',
        view: { $ref: sourcePage, block: viewedCanvas.id },
      }),
      section(tableViewId, {
        type: 'view',
        view: { $ref: sourcePage, block: viewedTable.id },
      }),
      section(checklistViewId, {
        type: 'view',
        view: { $ref: sourcePage, block: viewedChecklist.id },
      }),
      section(errorViewId, {
        type: 'view',
        view: { $ref: sourcePage, block: 'missing-block' as SectionId },
      }),
      section(draftViewId, { type: 'view', draft: true }),
      section(textViewId, {
        type: 'view',
        view: { $ref: sourcePage, block: viewedText.id },
      }),
      section(unknownId, { type: 'mystery' as PageSectionEntry['type'] }),
      section(afterId, { type: 'text', value: '<p>Trailing paragraph</p>' }),
    ]

    const { container } = render(PageSectionsHarness, {
      sections: allSections,
      newSectionAfterKey: null,
      pageCanWrite: true,
      realCanvas: true,
      networkOnline: false,
      pollOptionsFor: () => [
        {
          id: trySectionId('0190a000-0000-7000-8000-000000000f41') as SectionId,
          label: 'Option A',
          voters: [],
        },
        {
          id: trySectionId('0190a000-0000-7000-8000-000000000f42') as SectionId,
          label: 'Option B',
          voters: [],
        },
      ],
      commentsFor: () => [
        {
          id: trySectionId('0190a000-0000-7000-8000-000000000f43') as SectionId,
          author: userId('0190a000-0000-7000-8000-000000000f44'),
          body: 'Ship it!',
          createdAt: '2026-12-11T10:00:00.000Z',
          likes: [],
          dislikes: [],
          reactions: [],
        },
      ],
      checklistItems: items,
      checklistSupported: true,
      tableConfigFor: () => tableCfg,
      tableHeaderSnippet: createRawSnippet(() => ({
        render: () =>
          '<button type="button" class="table-column-button">Column</button>',
      })) as never,
      tableCellSnippet: createRawSnippet(() => ({
        render: () => '<div class="table-cell" tabindex="0">Cell</div>',
      })) as never,
      viewTableConfigs: { [tableViewId]: tableCfg },
      viewTableStatuses: { [tableViewId]: 'ready' },
      resolveView: (view) => {
        if (view.block === viewedCanvas.id) {
          return { status: 'ready', block: viewedCanvas, content: null }
        }
        if (view.block === viewedTable.id) {
          return { status: 'ready', block: viewedTable, content: null }
        }
        if (view.block === viewedChecklist.id) {
          return { status: 'ready', block: viewedChecklist, content: null }
        }
        if (view.block === viewedText.id) {
          return {
            status: 'ready',
            block: viewedText,
            content: { kind: 'text', doc: '<p>Viewed inline paragraph</p>' },
          }
        }
        return { status: 'error', message: 'Source block removed' }
      },
    })

    const beforeParagraph = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-flow-editor] [data-page-section="${beforeId}"] p`,
      )
      if (!el) throw new Error('before paragraph missing')
      return el
    })
    await waitFor(() =>
      expect(
        container.querySelector(
          `[data-page-section="${canvasId}"] .canvas-root`,
        ),
      ).not.toBeNull(),
    )
    await waitFor(() =>
      expect(
        container.querySelector(
          `[data-page-section="${checklistId}"] .check-row .rich-text-content`,
        ),
      ).not.toBeNull(),
    )

    const contentOf = (id: string): HTMLElement => {
      const el = container.querySelector<HTMLElement>(
        `[data-page-section="${id}"] > .page-block-content`,
      )
      if (!el) throw new Error(`missing content for ${id}`)
      return el
    }

    const opaqueContentIds = [
      canvasId,
      linkId,
      pollId,
      mapId,
      fileId,
      mathId,
      embedId,
      commentsId,
      tableId,
      checklistId,
      canvasViewId,
      tableViewId,
      checklistViewId,
      errorViewId,
      draftViewId,
      unknownId,
    ]
    const imageFigure = container.querySelector<HTMLElement>(
      `[data-page-section="${imageId}"] figure.image-block`,
    )
    if (!imageFigure) throw new Error('image figure missing')
    await userEvent.click(beforeParagraph)
    await userEvent.keyboard('{Control>}a{/Control}')

    const tint = expectedTint(container)
    await waitFor(() => {
      for (const id of opaqueContentIds) {
        expect(contentOf(id).hasAttribute('data-in-selection'), id).toBe(true)
      }
      expect(imageFigure.hasAttribute('data-in-selection')).toBe(true)
    })

    for (const id of opaqueContentIds) {
      const content = contentOf(id)
      expect(overlayTint(content), id).toBe(tint)
      expect(getComputedStyle(content).isolation, id).toBe('isolate')
      expect(getComputedStyle(content, '::after').forcedColorAdjust, id).toBe(
        'none',
      )
      expect(hasOutline(content), id).toBe(false)
    }
    expect(overlayTint(imageFigure)).toBe(tint)
    expect(contentOf(textViewId).hasAttribute('data-in-selection')).toBe(false)
    if (/Chrome|Chromium/i.test(navigator.userAgent)) {
      const session = cdp() as unknown as {
        send: (method: string, params: object) => Promise<unknown>
      }
      try {
        await session.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'forced-colors', value: 'active' }],
        })
        await waitFor(() =>
          expect(matchMedia('(forced-colors: active)').matches).toBe(true),
        )
        const forcedTint = expectedTint(container)
        expect(overlayTint(contentOf(canvasId))).toBe(forcedTint)
        expect(overlayTint(contentOf(tableId))).toBe(forcedTint)
        expect(overlayTint(contentOf(checklistId))).toBe(forcedTint)
      } finally {
        await session.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
        })
      }
    }
    await userEvent.click(beforeParagraph)
    await waitFor(() => {
      for (const id of opaqueContentIds) {
        expect(contentOf(id).hasAttribute('data-in-selection'), id).toBe(false)
      }
      expect(imageFigure.hasAttribute('data-in-selection')).toBe(false)
    })
    const canvasSurface = container.querySelector<HTMLElement>(
      `[data-page-section="${canvasId}"] .canvas-surface`,
    )
    const canvasRoot = canvasSurface?.closest<HTMLElement>('.canvas-root')
    if (!canvasSurface || !canvasRoot) throw new Error('canvas missing')
    canvasSurface.focus()
    expect(hasOutline(canvasRoot)).toBe(true)
    expect(overlayTint(contentOf(canvasId))).toBeNull()

    const mapSurface = container.querySelector<HTMLElement>(
      `[data-page-section="${mapId}"] .canvas-surface[data-map-mode]`,
    )
    const mapCard = mapSurface?.closest<HTMLElement>('.canvas-root[data-map]')
    if (!mapSurface || !mapCard) throw new Error('map missing')
    mapSurface.focus()
    expect(hasOutline(mapCard)).toBe(true)
    expect(overlayTint(contentOf(mapId))).toBeNull()
    const checklistLabel = container.querySelector<HTMLElement>(
      `[data-page-section="${checklistId}"] .check-row .rich-text-content`,
    )
    const checklistRow = checklistLabel?.closest<HTMLElement>('.check-row')
    if (!checklistLabel || !checklistRow) throw new Error('checklist missing')
    checklistLabel.focus()
    expect(hasOutline(contentOf(checklistId))).toBe(false)
    expect(getComputedStyle(checklistRow).outlineStyle).toBe('none')
    expect(overlayTint(contentOf(checklistId))).toBeNull()
    const removeButton = container.querySelector<HTMLElement>(
      `[data-page-section="${unknownId}"] .block-placeholder-remove`,
    )
    const placeholder = removeButton?.closest<HTMLElement>('.block-placeholder')
    if (!removeButton || !placeholder) throw new Error('placeholder missing')
    removeButton.focus()
    expect(hasOutline(placeholder)).toBe(true)
    expect(overlayTint(contentOf(unknownId))).toBeNull()
    const draftButton = container.querySelector<HTMLElement>(
      `[data-page-section="${draftViewId}"] .view-source-draft`,
    )
    if (!draftButton) throw new Error('draft view button missing')
    draftButton.focus()
    await userEvent.keyboard('{Tab}{Shift>}{Tab}{/Shift}')
    expect(overlayTint(contentOf(draftViewId))).toBeNull()
    const richFocusChecks: Array<[string, string, string]> = [
      [pollId, '.poll-card', '.poll-icon-btn'],
      [fileId, '.file-card', '.file-card-download'],
      [mathId, '.math-card', '.math-edit-btn'],
      [embedId, '.embed-card', '.embed-icon-btn'],
      [
        commentsId,
        '.comments-card',
        '.comments-composer :is(.rich-text-content, textarea)',
      ],
    ]
    for (const [id, cardSelector, focusSelector] of richFocusChecks) {
      const target = container.querySelector<HTMLElement>(
        `[data-page-section="${id}"] ${focusSelector}`,
      )
      const card = container.querySelector<HTMLElement>(
        `[data-page-section="${id}"] ${cardSelector}`,
      )
      if (!target || !card) {
        throw new Error(`missing rich block focus target for ${id}`)
      }
      target.focus()
      expect(document.activeElement, id).toBe(target)
      expect(hasOutline(card), id).toBe(false)
      expect(overlayTint(contentOf(id)), id).toBeNull()
    }
    const tableElement = container.querySelector<HTMLElement>(
      `[data-page-section="${tableId}"] .data-table`,
    )
    const tableColumnButton = container.querySelector<HTMLElement>(
      `[data-page-section="${tableId}"] .table-column-button`,
    )
    const tableCell = container.querySelector<HTMLElement>(
      `[data-page-section="${tableId}"] .table-cell`,
    )
    if (!tableElement || !tableColumnButton || !tableCell) {
      throw new Error('table missing')
    }
    const restingTableBorder = getComputedStyle(tableElement).borderTopColor
    tableCell.focus()
    expect(hasOutline(tableCell)).toBe(true)
    expect(hasOutline(tableElement)).toBe(false)
    expect(hasOutline(contentOf(tableId))).toBe(false)
    expect(getComputedStyle(tableElement).borderTopColor).toBe(
      restingTableBorder,
    )
    tableColumnButton.focus()
    expect(getComputedStyle(tableElement).borderTopColor).toBe(
      restingTableBorder,
    )
    expect(overlayTint(contentOf(tableId))).toBeNull()
    expect(overlayTint(contentOf(linkId))).toBeNull()
  })
  it('leaves presses on classic and overlay vertical scrollbars to the browser without stealing focus', async () => {
    const main = document.createElement('main')
    main.className = 'main'
    main.style.cssText =
      'position: fixed; inset: 0; overflow-y: auto; overflow-x: hidden; height: 480px;'
    const shell = document.createElement('div')
    shell.className = 'page-shell'
    shell.style.cssText = 'width: 100%; min-height: 1800px; padding: 0 120px;'
    const pageEl = document.createElement('article')
    pageEl.className = 'page'
    shell.append(pageEl)
    main.append(shell)
    document.body.append(main)

    try {
      const paragraphId = '0190a000-0000-7000-8000-000000000f01' as SectionId
      render(PageSectionsHarness, {
        target: pageEl,
        props: {
          sections: [
            {
              id: paragraphId,
              type: 'text',
              value: '<p>Scrollbar press should not focus this paragraph.</p>',
            },
          ],
          newSectionAfterKey: null,
        },
      })
      await waitFor(() =>
        expect(pageEl.querySelector('[data-flow-editor] p')).toHaveTextContent(
          'Scrollbar press should not focus this paragraph.',
        ),
      )

      const paragraph = pageEl.querySelector<HTMLElement>(
        '[data-flow-editor] p',
      )
      if (!paragraph) throw new Error('paragraph missing')
      const lineY =
        paragraph.getBoundingClientRect().top +
        paragraph.getBoundingClientRect().height / 2
      Object.defineProperty(main, 'offsetWidth', {
        configurable: true,
        get: () => main.clientWidth,
      })

      const mainBox = main.getBoundingClientRect()
      const scrollbarX = mainBox.left + main.clientWidth - 6

      for (const pressTarget of [main, shell]) {
        ;(document.activeElement as HTMLElement | null)?.blur?.()
        pressTarget.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerType: 'mouse',
            clientX: scrollbarX,
            clientY: lineY,
          }),
        )
        const down = new MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: scrollbarX,
          clientY: lineY,
        })
        pressTarget.dispatchEvent(down)
        expect(down.defaultPrevented).toBe(false)
        expect(document.activeElement).not.toBe(
          pageEl.querySelector('[data-flow-editor]'),
        )
      }
      const marginX = paragraph.getBoundingClientRect().right + 20
      expect(marginX).toBeLessThan(mainBox.left + main.clientWidth - 20)
      shell.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerType: 'mouse',
          clientX: marginX,
          clientY: lineY,
        }),
      )
      const marginDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: marginX,
        clientY: lineY,
      })
      shell.dispatchEvent(marginDown)
      expect(marginDown.defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(
        pageEl.querySelector('[data-flow-editor]'),
      )
    } finally {
      main.remove()
    }
  })
  it('absorbs clicks on non-focusable opaque widget chrome without focusing the flow editor or painting a stray caret', async () => {
    const beforeId = '0190a000-0000-7000-8000-000000000f81'
    const commentsId = '0190a000-0000-7000-8000-000000000f82'
    const mapId = '0190a000-0000-7000-8000-000000000f83'

    const { container } = render(PageSectionsHarness, {
      sections: [
        section(beforeId, { type: 'text', value: '<p>Lead text</p>' }),
        section(commentsId, {
          type: 'comments',
          comments: { title: 'Comments' },
        }),
        section(mapId, {
          type: 'map',
        }),
      ],
      newSectionAfterKey: null,
      pageCanWrite: true,
      networkOnline: false,
      commentsFor: () => [
        {
          id: trySectionId('0190a000-0000-7000-8000-000000000f84') as SectionId,
          author: userId('0190a000-0000-7000-8000-000000000f85'),
          body: 'Review this thread',
          createdAt: '2026-12-12T08:00:00.000Z',
          likes: [userId('0190a000-0000-7000-8000-000000000f85')],
          dislikes: [],
          reactions: [],
        },
      ],
    })

    const flowEditor = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-flow-editor]')
      if (!el) throw new Error('flow editor missing')
      return el
    })
    const commentsFrame = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-section-widget-frame="${commentsId}"]`,
      )
      if (!el?.querySelector('.comments-card')) {
        throw new Error('comments frame missing')
      }
      return el
    })
    const mapFrame = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-section-widget-frame="${mapId}"]`,
      )
      if (!el?.querySelector('.canvas-root[data-map]')) {
        throw new Error('map frame missing')
      }
      return el
    })
    expect(commentsFrame.tabIndex).toBe(-1)
    expect(mapFrame.tabIndex).toBe(-1)
    expect(getComputedStyle(commentsFrame).caretColor).toBe('rgba(0, 0, 0, 0)')
    expect(getComputedStyle(mapFrame).caretColor).toBe('rgba(0, 0, 0, 0)')
    const commentsFooter = commentsFrame.querySelector<HTMLElement>(
      '.comments-footer-bar',
    )
    const mapBanner = mapFrame.querySelector<HTMLElement>(
      '.map-card-offline-banner',
    )
    if (!commentsFooter || !mapBanner) {
      throw new Error('widget chrome missing')
    }
    commentsFooter.scrollIntoView({ block: 'center' })
    await userEvent.click(commentsFooter)
    expect(document.activeElement).not.toBe(flowEditor)

    mapBanner.scrollIntoView({ block: 'center' })
    await userEvent.click(mapBanner)
    expect(document.activeElement).not.toBe(flowEditor)
    const commentTextEl = commentsFrame.querySelector<HTMLElement>(
      '.comments-body-rich p, .comments-body',
    )
    if (!commentTextEl) throw new Error('comment body missing')
    commentTextEl.scrollIntoView({ block: 'center' })
    const box = commentTextEl.getBoundingClientRect()
    const midY = Math.max(2, Math.round(box.height / 2))
    await userEvent.pointer([
      {
        target: commentTextEl,
        coords: { x: 4, y: midY },
        keys: '[MouseLeft>]',
      },
      {
        target: commentTextEl,
        coords: { x: 72, y: midY },
      },
      { keys: '[/MouseLeft]' },
    ])
    expect(
      window.getSelection()?.toString().trim().length ?? 0,
    ).toBeGreaterThan(0)
    const composer = await waitFor(() => {
      const el = commentsFrame.querySelector<HTMLElement>(
        'form.comments-composer :is(.rich-text-content, textarea)',
      )
      if (!el) throw new Error('composer missing')
      return el
    })
    const blockEndCaret =
      commentsFrame.querySelector<HTMLElement>('.block-end-caret')
    expect(getComputedStyle(composer).caretColor).not.toBe('rgba(0, 0, 0, 0)')
    if (!blockEndCaret) throw new Error('block-end caret missing')
    expect(getComputedStyle(blockEndCaret).caretColor).not.toBe(
      'rgba(0, 0, 0, 0)',
    )
  })
})
