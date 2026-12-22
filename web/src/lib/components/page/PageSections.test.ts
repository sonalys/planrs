import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/svelte'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm } from '@/lib/api/wasm'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import {
  documentId,
  newColumnId,
  newRowId,
  trySectionId,
} from '@/lib/models/ids'
import { SECTION_COMMANDS } from '@/lib/models/page/sectionCommands'
import type { PageSectionEntry, TableSectionConfig } from '@/lib/models/types'

const heading: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000501',
  ) as PageSectionEntry['id'],
  type: 'heading',
  level: 2,
  value: 'Hello',
}

const tableBlock: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000502',
  ) as PageSectionEntry['id'],
  type: 'table',
}

const commands = SECTION_COMMANDS.slice(0, 3)

beforeAll(async () => {
  await initWasm()
})

function renderHarness(
  initialIndex: number,
  overrides: Record<string, unknown> = {},
) {
  render(PageSectionsHarness, {
    sections: [heading],
    newSectionAfterKey: heading.id,
    commands,
    initialIndex,
    ...overrides,
  })
}

function menuButtons(): HTMLElement[] {
  const menu = document.querySelector('.new-block-menu')
  if (!menu) throw new Error('Missing command menu')
  return within(menu as HTMLElement).getAllByRole('button')
}

describe('PageSections command menu binding', () => {
  it('writes the highlight back to the parent index', async () => {
    renderHarness(2)
    expect(screen.getByTestId('index')).toHaveTextContent('2')

    const input = await waitFor(() => screen.getByLabelText('New section'))
    await fireEvent.input(input, { target: { value: '/' } })
    expect(screen.getByTestId('index')).toHaveTextContent('0')

    await fireEvent.mouseEnter(menuButtons()[1])
    expect(screen.getByTestId('index')).toHaveTextContent('1')
    expect(menuButtons()[1]).toHaveClass('active')
  })

  it('deletes a block from the trailing caret with Backspace', async () => {
    const onRemoveBlockEnd = vi.fn()
    renderHarness(0, {
      onRemoveBlockEnd,
      sections: [tableBlock],
      newSectionAfterKey: null,
    })
    const caret = await waitFor(() => {
      const element = document.querySelector('.block-end-caret')
      if (!element) throw new Error('Missing block end caret')
      return element
    })
    ;(caret as HTMLElement).focus()
    await fireEvent.keyDown(caret, { key: 'Backspace' })
    expect(onRemoveBlockEnd).toHaveBeenCalledWith(tableBlock.id)
  })
  it('treats arrow keys on the trailing block caret as caret moves', async () => {
    const onRemoveBlockEnd = vi.fn()
    renderHarness(0, {
      onRemoveBlockEnd,
      sections: [tableBlock],
      newSectionAfterKey: null,
    })
    const caret = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('.block-end-caret')
      if (!element) throw new Error('Missing block end caret')
      return element
    })
    caret.focus()

    for (const key of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp']) {
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      })
      caret.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
    }
    expect(onRemoveBlockEnd).not.toHaveBeenCalled()
  })
  it('adds a block below when Enter is pressed on the trailing block caret', async () => {
    const onAddSectionAfter = vi.fn()
    const onRemoveBlockEnd = vi.fn()
    renderHarness(0, {
      onAddSectionAfter,
      onRemoveBlockEnd,
      sections: [tableBlock],
      newSectionAfterKey: null,
    })
    const caret = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('.block-end-caret')
      if (!element) throw new Error('Missing block end caret')
      return element
    })
    caret.focus()

    await fireEvent.keyDown(caret, { key: 'Enter' })

    expect(onAddSectionAfter).toHaveBeenCalledWith(tableBlock.id)
    expect(onRemoveBlockEnd).not.toHaveBeenCalled()
  })
  it('keeps the trailing block caret out of the Tab order', async () => {
    renderHarness(0, { sections: [tableBlock], newSectionAfterKey: null })
    await waitFor(() =>
      expect(document.querySelector('.block-end-caret')).not.toBeNull(),
    )
    for (const caret of document.querySelectorAll('.block-end-caret')) {
      expect(caret).toHaveAttribute('tabindex', '-1')
    }
  })
  it('gives only an opaque block a caret position after it', async () => {
    const text: PageSectionEntry = {
      id: trySectionId(
        '0190a000-0000-7000-8000-000000000503',
      ) as PageSectionEntry['id'],
      type: 'text',
      value: '<p>Plain text</p>',
    }
    renderHarness(0, { sections: [heading, text, tableBlock] })
    await waitFor(() =>
      expect(
        document.querySelector(`[data-block-end="${tableBlock.id}"]`),
      ).not.toBeNull(),
    )

    expect(
      document.querySelector(`[data-block-end="${heading.id}"]`),
    ).toBeNull()
    expect(document.querySelector(`[data-block-end="${text.id}"]`)).toBeNull()
    expect(document.querySelectorAll('.block-end-caret')).toHaveLength(1)
  })
  it('renders no drag handle beside a page block', async () => {
    renderHarness(0)
    await waitFor(() =>
      expect(document.querySelector('[data-page-block-handle]')).toBeNull(),
    )
    expect(document.querySelector('.page-block-rail')).toBeNull()
  })

  it('renders an empty draft for a view without a source', async () => {
    renderHarness(0, {
      sections: [
        {
          id: trySectionId(
            '0190a000-0000-7000-8000-000000000601',
          ) as PageSectionEntry['id'],
          type: 'view',
          draft: true,
        },
      ],
      newSectionAfterKey: null,
    })

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Link a view source' }),
      ).toBeInTheDocument(),
    )
    expect(document.querySelector('.checklist')).toBeNull()
  })
  it('says in place that a view’s block is gone and keeps its source control', async () => {
    renderHarness(0, {
      sections: [
        {
          id: trySectionId(
            '0190a000-0000-7000-8000-000000000605',
          ) as PageSectionEntry['id'],
          type: 'view',
          view: {
            $ref: documentId('0190a000-0000-7000-8000-000000000606'),
            block: trySectionId(
              '0190a000-0000-7000-8000-000000000607',
            ) as PageSectionEntry['id'],
          },
        },
      ],
      newSectionAfterKey: null,
      pageCanWrite: true,
      resolveView: () => ({
        status: 'error',
        message: 'The block this view shows was removed from Launch.',
      }),
    })

    expect(
      screen.queryByRole('button', { name: 'Link a view source' }),
    ).not.toBeInTheDocument()
    await waitFor(() =>
      expect(
        screen.getByText('The block this view shows was removed from Launch.'),
      ).toBeInTheDocument(),
    )
    expect(
      screen.getByRole('button', { name: 'Change view source' }),
    ).toBeInTheDocument()
  })

  it('discards an unlinked view draft on backspace', async () => {
    const onDiscardViewDraft = vi.fn()
    renderHarness(0, {
      sections: [
        {
          id: trySectionId(
            '0190a000-0000-7000-8000-000000000604',
          ) as PageSectionEntry['id'],
          type: 'view',
          draft: true,
        },
      ],
      newSectionAfterKey: null,
      onDiscardViewDraft,
    })

    await fireEvent.keyDown(
      await waitFor(() =>
        screen.getByRole('button', { name: 'Link a view source' }),
      ),
      { key: 'Backspace' },
    )

    expect(onDiscardViewDraft).toHaveBeenCalledWith(
      '0190a000-0000-7000-8000-000000000604',
    )
  })

  it('activates the table a pointer goes down in', async () => {
    const onActivateTable = vi.fn()
    const first = trySectionId(
      '0190a000-0000-7000-8000-000000000611',
    ) as PageSectionEntry['id']
    const second = trySectionId(
      '0190a000-0000-7000-8000-000000000612',
    ) as PageSectionEntry['id']
    renderHarness(0, {
      sections: [
        {
          id: first,
          type: 'table',
        },
        {
          id: second,
          type: 'table',
        },
      ],
      newSectionAfterKey: null,
      onActivateTable,
    })

    const content = await waitFor(() => {
      const element = document.querySelector<HTMLElement>(
        `[data-page-section="${second}"] .page-block-content`,
      )
      if (!element) throw new Error('table content missing')
      return element
    })
    await fireEvent.pointerDown(content)

    expect(onActivateTable).toHaveBeenCalledWith(second)
  })
  it('shows row drag feedback only in the table that owns the drag', async () => {
    const first = trySectionId(
      '0190a000-0000-7000-8000-000000000613',
    ) as PageSectionEntry['id']
    const second = trySectionId(
      '0190a000-0000-7000-8000-000000000614',
    ) as PageSectionEntry['id']
    const dragged = newRowId()
    const target = newRowId()
    const table: TableSectionConfig = {
      columns: [{ id: newColumnId(), name: 'Name', type: 'string' }],
      rows: [
        { id: dragged, cells: {} },
        { id: target, cells: {} },
      ],
    }
    renderHarness(0, {
      sections: [
        { id: first, type: 'table' },
        { id: second, type: 'table' },
      ],
      tableConfigFor: () => table,
      newSectionAfterKey: null,
      tableRowDrag: dragged,
      tableRowDragSection: first,
      tableRowDrop: { rowRef: target, after: true },
    })

    const sections = await waitFor(
      () => {
        const found = document.querySelectorAll<HTMLElement>(
          'section[data-page-section]',
        )
        expect(found).toHaveLength(2)
        expect(
          found[0]?.querySelector('.table-drop-placeholder'),
        ).not.toBeNull()
        return found
      },
      { timeout: 5_000 },
    )
    expect(sections[0]?.querySelector('tr.dragging')).not.toBeNull()
    expect(sections[1]?.querySelector('.table-drop-placeholder')).toBeNull()
    expect(sections[1]?.querySelector('tr.dragging')).toBeNull()
  })
  it('renders a linked table view from its own source', async () => {
    const id = trySectionId(
      '0190a000-0000-7000-8000-000000000602',
    ) as PageSectionEntry['id']
    const block = trySectionId(
      '0190a000-0000-7000-8000-000000000604',
    ) as PageSectionEntry['id']
    renderHarness(0, {
      sections: [
        {
          id,
          type: 'view',
          view: {
            $ref: documentId('0190a000-0000-7000-8000-000000000603'),
            block,
          },
        },
      ],
      newSectionAfterKey: null,
      resolveView: () => ({
        status: 'ready',
        block: { id: block, type: 'table' },
        content: null,
      }),
      viewTableStatuses: { [id]: 'loading' },
    })

    await waitFor(
      () =>
        expect(screen.getByText('Loading linked table…')).toBeInTheDocument(),
      { timeout: 5_000 },
    )
    expect(
      document
        .querySelector(`[data-page-section="${id}"]`)
        ?.classList.contains('table-block'),
    ).toBe(true)
  })
  it('does not apply table-block class to non-table live views', async () => {
    const id = trySectionId(
      '0190a000-0000-7000-8000-000000000620',
    ) as PageSectionEntry['id']
    const block = trySectionId(
      '0190a000-0000-7000-8000-000000000621',
    ) as PageSectionEntry['id']
    renderHarness(0, {
      sections: [
        {
          id,
          type: 'view',
          view: {
            $ref: documentId('0190a000-0000-7000-8000-000000000622'),
            block,
          },
        },
      ],
      newSectionAfterKey: null,
      resolveView: () => ({
        status: 'ready',
        block: { id: block, type: 'text', value: '<p>Notes</p>' },
        content: { kind: 'text', doc: '<p>Notes</p>' },
      }),
    })

    const section = await waitFor(() => {
      const el = document.querySelector(`[data-page-section="${id}"]`)
      if (!el) throw new Error('view section missing')
      return el
    })
    expect(section.classList.contains('view-block')).toBe(true)
    expect(section.classList.contains('table-block')).toBe(false)
    const remap = screen.getByRole('button', { name: 'Change view source' })
    const openSource = screen.getByRole('button', { name: /Open source page/i })
    expect(remap.closest('.view-block-source')).toBe(
      openSource.closest('.view-block-source'),
    )
    expect(openSource.querySelector('svg')).toBeNull()
  })
  it('shows inline status feedback when manual Load preview fails', async () => {
    const linkSectionId = trySectionId(
      '0190a000-0000-7000-8000-000000000623',
    ) as PageSectionEntry['id']
    const onRequestLinkBlockPreview = vi.fn(async () => false)
    renderHarness(0, {
      sections: [
        {
          id: linkSectionId,
          type: 'link',
          link: {
            href: 'https://example.invalid/offline',
            layout: 'side',
          },
        },
      ],
      newSectionAfterKey: null,
      pageCanWrite: true,
      onRequestLinkBlockPreview,
    })

    const loadButton = await waitFor(() =>
      screen.getByRole('button', { name: /Load preview/i }),
    )
    await fireEvent.click(loadButton)

    await waitFor(() =>
      expect(
        screen.getByText('Preview unavailable for this link.'),
      ).toBeInTheDocument(),
    )
    expect(onRequestLinkBlockPreview).toHaveBeenCalledWith(
      linkSectionId,
      expect.anything(),
    )
  })
  it('renders before/after slot handles and interactive canvas and map + handles in sharePlacementMode', async () => {
    const canvasId = trySectionId(
      '0190a000-0000-7000-8000-000000000624',
    ) as PageSectionEntry['id']
    const mapId = trySectionId(
      '0190a000-0000-7000-8000-000000000623',
    ) as PageSectionEntry['id']
    const textId = trySectionId(
      '0190a000-0000-7000-8000-000000000625',
    ) as PageSectionEntry['id']
    const onShareSlot = vi.fn()
    const onShareCanvasPlace = vi.fn()
    const onShareMapPlace = vi.fn()

    renderHarness(0, {
      sections: [
        heading,
        { id: canvasId, type: 'canvas', height: 240 },
        { id: mapId, type: 'map', height: 280 },
        { id: textId, type: 'text', value: '<p>Notes</p>' },
      ],
      newSectionAfterKey: null,
      pageCanWrite: true,
      realCanvas: true,
      networkOnline: false,
      sharePlacementMode: true,
      onShareSlot,
      onShareCanvasPlace,
      onShareMapPlace,
    })

    const slots = [
      ...document.querySelectorAll<HTMLButtonElement>('[data-share-slot]'),
    ]
    expect(slots.map((el) => el.dataset.shareSlot)).toEqual([
      '0',
      '1',
      '2',
      '3',
      '4',
    ])

    const headingContent = document.querySelector<HTMLElement>(
      `[data-page-section="${heading.id}"] > .page-block-content`,
    )
    const canvasContent = document.querySelector<HTMLElement>(
      `[data-page-section="${canvasId}"] .page-block-content`,
    )
    const mapContent = document.querySelector<HTMLElement>(
      `[data-page-section="${mapId}"] .page-block-content`,
    )
    const textContent = document.querySelector<HTMLElement>(
      `[data-page-section="${textId}"] > .page-block-content`,
    )
    expect(headingContent?.inert).toBe(true)
    expect(textContent?.inert).toBe(true)
    expect(Boolean(canvasContent?.inert)).toBe(false)
    expect(Boolean(mapContent?.inert)).toBe(false)

    await fireEvent.click(slots[1] as HTMLButtonElement)
    expect(onShareSlot).toHaveBeenCalledWith(1)

    const canvasPlus = screen.getByRole('button', {
      name: 'Place shared items inside this canvas',
    })
    await fireEvent.click(canvasPlus)
    expect(onShareCanvasPlace).toHaveBeenCalledWith(
      canvasId,
      expect.objectContaining({
        x: expect.any(Number),
        y: expect.any(Number),
      }),
    )

    const mapPlus = screen.getByRole('button', {
      name: 'Place shared items inside this map',
    })
    await fireEvent.click(mapPlus)
    expect(onShareMapPlace).toHaveBeenCalledWith(
      mapId,
      expect.objectContaining({
        x: expect.any(Number),
        y: expect.any(Number),
      }),
      expect.any(Function),
      expect.any(Number),
    )
  })
  it('omits invisible empty trailing text sections so only one slot appears after the last visible block', async () => {
    const canvasId = trySectionId(
      '0190a000-0000-7000-8000-000000000626',
    ) as PageSectionEntry['id']
    const empty1 = trySectionId(
      '0190a000-0000-7000-8000-000000000627',
    ) as PageSectionEntry['id']
    const empty2 = trySectionId(
      '0190a000-0000-7000-8000-000000000628',
    ) as PageSectionEntry['id']
    const empty3 = trySectionId(
      '0190a000-0000-7000-8000-000000000629',
    ) as PageSectionEntry['id']
    const onShareSlot = vi.fn()

    renderHarness(0, {
      sections: [
        heading,
        { id: canvasId, type: 'canvas', height: 240 },
        { id: empty1, type: 'text', value: '' },
        { id: empty2, type: 'text', value: '<p></p>' },
        { id: empty3, type: 'text', value: '<p>&nbsp;</p>' },
      ],
      newSectionAfterKey: null,
      pageCanWrite: true,
      realCanvas: true,
      sharePlacementMode: true,
      onShareSlot,
    })

    const slots = [
      ...document.querySelectorAll<HTMLButtonElement>('[data-share-slot]'),
    ]
    expect(slots.map((el) => el.dataset.shareSlot)).toEqual(['0', '1', '2'])
    expect(document.querySelector(`[data-page-section="${empty1}"]`)).toBeNull()
    expect(document.querySelector(`[data-page-section="${empty2}"]`)).toBeNull()
    expect(document.querySelector(`[data-page-section="${empty3}"]`)).toBeNull()

    await fireEvent.click(slots[2] as HTMLButtonElement)
    expect(onShareSlot).toHaveBeenCalledWith(2)
  })
  it('detects CRDT-backed text content vs empty CRDT trailing sections in sharePlacementMode', () => {
    const filledCrdtText = trySectionId(
      '0190a000-0000-7000-8000-000000000630',
    ) as PageSectionEntry['id']
    const emptyCrdtText1 = trySectionId(
      '0190a000-0000-7000-8000-000000000631',
    ) as PageSectionEntry['id']
    const emptyCrdtText2 = trySectionId(
      '0190a000-0000-7000-8000-000000000632',
    ) as PageSectionEntry['id']
    const collabDoc = {
      bodySectionContent: (id: string) => {
        if (id === filledCrdtText) {
          return JSON.stringify({
            kind: 'text',
            doc: {
              type: 'doc',
              content: [
                {
                  type: 'p',
                  content: [{ type: 'text', text: 'Real CRDT paragraph' }],
                },
              ],
            },
          })
        }
        if (id === emptyCrdtText1 || id === emptyCrdtText2) {
          return JSON.stringify({
            kind: 'text',
            doc: {
              type: 'doc',
              content: [{ type: 'p', content: [{ type: 'br' }] }],
            },
          })
        }
        return 'null'
      },
    }

    renderHarness(0, {
      sections: [
        { id: filledCrdtText, type: 'text', value: '' },
        { id: emptyCrdtText1, type: 'text', value: '' },
        { id: emptyCrdtText2, type: 'text', value: '' },
      ],
      newSectionAfterKey: null,
      pageCanWrite: true,
      collabDoc,
      sharePlacementMode: true,
    })

    const slots = [
      ...document.querySelectorAll<HTMLButtonElement>('[data-share-slot]'),
    ]
    expect(slots.map((el) => el.dataset.shareSlot)).toEqual(['0', '1'])
    expect(
      document.querySelector(`[data-page-section="${filledCrdtText}"]`),
    ).not.toBeNull()
    expect(
      document.querySelector(`[data-page-section="${emptyCrdtText1}"]`),
    ).toBeNull()
    expect(
      document.querySelector(`[data-page-section="${emptyCrdtText2}"]`),
    ).toBeNull()
  })
})
