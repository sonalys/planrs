import { render, screen, waitFor } from '@testing-library/svelte'
import { flushSync } from 'svelte'
import { SvelteMap } from 'svelte/reactivity'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SectionContent } from '@/lib/editor/sectionContent'
import type { DocumentId, SectionId } from '@/lib/models/ids'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import ViewBlockPreview from './ViewBlockPreview.svelte'
import {
  loadCanvasPreview,
  loadChecklistPreview,
  loadEntryChecklistPreview,
  loadTablePreview,
  type PreviewMark,
  textPreviewLines,
} from './viewPreviews'

const contents = vi.hoisted(() => new Map<string, SectionContent>())
/** The entries of each checklist of the source page, by block; reactive. */
const inside = vi.hoisted(() => ({
  blocks: null as Map<string, readonly CoreBlock[]> | null,
}))

vi.mock('@/lib/app/viewSources.svelte', async () => {
  const { SvelteMap } = await import('svelte/reactivity')
  const blocks = new SvelteMap<string, readonly CoreBlock[]>()
  inside.blocks = blocks
  return {
    viewSourceSectionContent: (_page: string, block: string) =>
      contents.get(block) ?? null,
    viewSourceBlocksInside: (_page: string, block: string) =>
      blocks.get(block) ?? [],
  }
})

vi.mock('./viewPreviews', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./viewPreviews')>()),
  loadChecklistPreview: vi.fn(),
  loadEntryChecklistPreview: vi.fn(),
  loadTablePreview: vi.fn(),
  loadCanvasPreview: vi.fn(),
}))

/** Set the entries the source page holds inside checklist `block`. */
function setEntries(block: string, entries: readonly CoreBlock[]): void {
  if (!inside.blocks) throw new Error('the view sources mock is not loaded')
  inside.blocks.set(block, entries)
}

const PAGE = '00000000-0000-4000-8000-000000000001' as DocumentId
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` as DocumentId

function preview(block: PageSectionEntry) {
  return render(ViewBlockPreview, { props: { pageId: PAGE, block } })
}

/**
 * A preview whose mark changes alone, as a parent's prop does: the other
 * props stay as they are.
 */
function previewMarking(props: Record<string, unknown>, first?: PreviewMark) {
  const marks = new SvelteMap<'mark', PreviewMark | undefined>([['mark', first]])
  const rendered = render(ViewBlockPreview, {
    props: {
      pageId: PAGE,
      ...props,
      get mark() {
        return marks.get('mark')
      },
    } as never,
  })
  const setMark = (mark: PreviewMark | undefined) => {
    marks.set('mark', mark)
    flushSync()
  }
  return { ...rendered, setMark }
}

beforeEach(() => {
  contents.clear()
  inside.blocks?.clear()
  vi.mocked(loadChecklistPreview).mockReset()
  vi.mocked(loadEntryChecklistPreview).mockReset()
  vi.mocked(loadTablePreview).mockReset()
  vi.mocked(loadCanvasPreview).mockReset()
})

describe('ViewBlockPreview', () => {
  // FR-SECTION-078
  it('shows the start of a text block from the page text', () => {
    contents.set('t1', {
      kind: 'text',
      doc: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'First line' }],
          },
          { type: 'paragraph', content: [{ type: 'text', text: 'Second' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'Third' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'Fourth' }] },
        ],
      },
    })
    const { container } = preview({
      id: 't1' as SectionId,
      type: 'text',
      value: '',
    })

    expect(container.querySelector('.view-block-kind')).toHaveTextContent(
      'Text',
    )
    const text = container.querySelector('.view-block-text')
    expect(text?.textContent).toBe('First line\nSecond\nThird')
    expect(container.querySelector('.view-block-body')).toHaveAttribute(
      'aria-hidden',
      'true',
    )
  })

  // FR-SECTION-078
  it('reads stored HTML when the page text was never opened', () => {
    expect(textPreviewLines('<p>One</p><ul><li>Two</li></ul><p></p>')).toEqual([
      'One',
      'Two',
    ])
  })

  // FR-SECTION-078
  it('shows a heading with its level', () => {
    contents.set('h1', { kind: 'heading', level: 1, text: 'Roadmap' })
    const { container } = preview({
      id: 'h1' as SectionId,
      type: 'heading',
      level: 2,
    })

    expect(
      container.querySelector('.view-block-heading.level-1'),
    ).toHaveTextContent('Roadmap')
    expect(container.querySelector('.view-block-caption')).toHaveTextContent(
      'Heading Level 1',
    )
  })

  // FR-SECTION-078
  it('shows a checklist’s first entries and how many more there are', async () => {
    vi.mocked(loadChecklistPreview).mockResolvedValue({
      entries: [
        { id: id(10), label: 'Buy milk', done: true },
        { id: id(11), label: 'Call Ana', done: false },
      ],
      total: 7,
    })
    const { container } = preview({
      id: 'c1' as SectionId,
      type: 'checklist',
      checklist: { $ref: id(9) },
    })

    expect(container.querySelector('.skeleton')).not.toBeNull()
    await waitFor(() =>
      expect(container.querySelectorAll('.view-block-entry')).toHaveLength(2),
    )
    expect(loadChecklistPreview).toHaveBeenCalledWith(PAGE, id(9))
    const [first, second] = container.querySelectorAll('.view-block-entry')
    expect(first).toHaveClass('done')
    expect(first).toHaveTextContent('Buy milk')
    expect(second).not.toHaveClass('done')
    expect(container.querySelector('.view-block-more')).toHaveTextContent(
      '+5 more',
    )
    expect(container.querySelector('.view-block-caption')).toHaveTextContent(
      'Checklist 7 entries',
    )
    expect(screen.getByText('Buy milk, Call Ana')).toHaveClass(
      'view-block-summary',
    )
  })

  // FR-SECTION-117
  it('previews a checklist whose entries are blocks of its page, and follows a change to them', async () => {
    const entry = (id: string, label: string, checked = false): CoreBlock => ({
      id,
      type: 'entry',
      parent: 'c2',
      label,
      checked,
    })
    // Each entry as its label and tick, as the real loader reads them.
    vi.mocked(loadEntryChecklistPreview).mockImplementation(async (blocks) => ({
      entries: blocks.map((block) => ({
        id: block.id,
        label: String(block.label),
        done: block.checked === true,
      })),
      total: blocks.length,
    }))
    const first = [entry('e1', 'Buy milk'), entry('e2', 'Call Ana', true)]
    setEntries('c2', first)
    const { container } = preview({ id: 'c2' as SectionId, type: 'checklist' })

    await waitFor(() =>
      expect(container.querySelectorAll('.view-block-entry')).toHaveLength(2),
    )
    expect(loadChecklistPreview).not.toHaveBeenCalled()
    expect(loadEntryChecklistPreview).toHaveBeenLastCalledWith(first)
    const labels = () =>
      Array.from(container.querySelectorAll('.view-block-entry'), (row) => [
        row.textContent?.replace(/\s+/g, ' ').trim(),
        row.classList.contains('done'),
      ])
    expect(labels()).toEqual([
      ['Buy milk', false],
      ['✓ Call Ana', true],
    ])
    expect(container.querySelector('.view-block-caption')).toHaveTextContent(
      'Checklist 2 entries',
    )

    // A tick and a new entry on the source page: the preview is read again,
    // and keeps what it shows meanwhile instead of drawing placeholders.
    const next = [
      entry('e1', 'Buy milk', true),
      entry('e2', 'Call Ana', true),
      entry('e3', 'Book flights'),
    ]
    setEntries('c2', next)
    flushSync()
    expect(container.querySelector('.skeleton')).toBeNull()
    expect(loadEntryChecklistPreview).toHaveBeenLastCalledWith(next)
    await waitFor(() =>
      expect(container.querySelectorAll('.view-block-entry')).toHaveLength(3),
    )
    expect(labels()).toEqual([
      ['✓ Buy milk', true],
      ['✓ Call Ana', true],
      ['Book flights', false],
    ])
    expect(container.querySelector('.view-block-caption')).toHaveTextContent(
      'Checklist 3 entries',
    )
  })

  // FR-SECTION-117
  it('says a checklist with no entries on its page has none', async () => {
    vi.mocked(loadEntryChecklistPreview).mockResolvedValue({
      entries: [],
      total: 0,
    })
    const { container } = preview({ id: 'c3' as SectionId, type: 'checklist' })

    await waitFor(() =>
      expect(container.querySelector('.view-block-empty')).toHaveTextContent(
        'No entries',
      ),
    )
    expect(loadEntryChecklistPreview).toHaveBeenCalledWith([])
  })

  // FR-SECTION-078
  it('shows a table’s column names and first rows', async () => {
    vi.mocked(loadTablePreview).mockResolvedValue({
      columns: ['Name', 'Status'],
      rows: [
        ['Alpha', 'Open'],
        ['Beta', '✓'],
      ],
    })
    const table = {
      columns: [
        { id: 'a', name: 'Name', type: 'string' },
        { id: 'b', name: 'Status', type: 'string' },
      ],
      rows: [1, 2, 3, 4, 5].map((n) => ({ $ref: id(20 + n) })),
      cells: {},
    } as unknown as NonNullable<PageSectionEntry['table']>
    const { container } = preview({
      id: 'tb' as SectionId,
      type: 'table',
      table,
    })

    await waitFor(() =>
      expect(container.querySelectorAll('.view-block-grid th')).toHaveLength(2),
    )
    expect(
      Array.from(container.querySelectorAll('.view-block-grid th'), (th) =>
        th.textContent?.trim(),
      ),
    ).toEqual(['Name', 'Status'])
    expect(
      container.querySelectorAll('.view-block-grid tbody tr'),
    ).toHaveLength(2)
    expect(container.querySelector('.view-block-more')).toHaveTextContent(
      '+3 more rows',
    )
    expect(container.querySelector('.view-block-caption')).toHaveTextContent(
      'Table 2 columns · 5 rows',
    )
  })

  // FR-AUTO-098: the part the value picker's tree has in focus is marked;
  // another mark reads nothing again, and no mark draws it as before.
  it('marks an entry, its tick, or its label, reading the checklist once', async () => {
    vi.mocked(loadEntryChecklistPreview).mockImplementation(async (blocks) => ({
      entries: blocks.map((block) => ({
        id: block.id,
        label: String(block.label),
        done: block.checked === true,
      })),
      total: blocks.length,
    }))
    const held: CoreBlock[] = [
      { id: 'e1', type: 'entry', parent: 'c4', label: 'Buy milk', checked: true },
      { id: 'e2', type: 'entry', parent: 'c4', label: 'Call Ana', checked: false },
    ]
    const block = { id: 'c4' as SectionId, type: 'checklist' } as PageSectionEntry
    const { container, setMark } = previewMarking({ block, inside: held })
    await waitFor(() =>
      expect(container.querySelectorAll('.view-block-entry')).toHaveLength(2),
    )
    // The entries the caller holds, not the view's copy of the page.
    expect(loadEntryChecklistPreview).toHaveBeenCalledWith(held)
    const marked = () => Array.from(container.querySelectorAll('[data-marked]'))
    expect(marked()).toEqual([])

    const [first, second] = container.querySelectorAll('.view-block-entry')
    setMark({ entry: 'e2' })
    expect(marked()).toEqual([second])
    setMark({ entry: 'e1', field: 'checked' })
    expect(marked()).toEqual([first.querySelector('.view-block-check')])
    setMark({ entry: 'e1', field: 'label' })
    expect(marked()).toEqual([first.querySelector('.view-block-label')])
    // The same entries drawn all along, read once.
    expect(container.querySelectorAll('.view-block-entry')[0]).toBe(first)
    expect(loadEntryChecklistPreview).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.view-block-body')).toHaveAttribute('inert')
  })

  // FR-AUTO-098
  it('marks a row or a cell of a table', async () => {
    vi.mocked(loadTablePreview).mockResolvedValue({
      columns: ['Name', 'Owner'],
      rows: [
        ['Alpha', 'Ana'],
        ['Beta', 'Bo'],
      ],
      rowIds: [id(51), id(52)],
      columnIds: ['a', 'b'],
    })
    const block = {
      id: 'tb2' as SectionId,
      type: 'table',
      table: {
        columns: [
          { id: 'a', name: 'Name', type: 'string' },
          { id: 'b', name: 'Owner', type: 'string' },
        ],
        rows: [{ $ref: id(51) }, { $ref: id(52) }],
        cells: {},
      },
    } as unknown as PageSectionEntry
    const limits = { entries: 50, rows: 50, columns: 12 }
    const { container, setMark } = previewMarking({ block, limits }, { row: id(52) })
    await waitFor(() =>
      expect(container.querySelectorAll('.view-block-grid tbody tr')).toHaveLength(2),
    )
    // As much of the table as asked for.
    expect(loadTablePreview).toHaveBeenCalledWith(block.table, limits)
    const rows = container.querySelectorAll('.view-block-grid tbody tr')
    const marked = () => Array.from(container.querySelectorAll('[data-marked]'))
    expect(marked()).toEqual([rows[1]])
    setMark({ row: id(51), column: 'b' })
    expect(marked()).toEqual([rows[0].querySelectorAll('td')[1]])
    expect(marked()[0]).toHaveTextContent('Ana')
    // No mark: the table as a view draws it.
    setMark(undefined)
    expect(marked()).toEqual([])
    expect(loadTablePreview).toHaveBeenCalledTimes(1)
  })

  // FR-AUTO-098: a part past what is drawn is still marked: an entry or a
  // row by the line saying how many more there are, a cell by its row.
  it('marks the line of more entries, of more rows, or the row of a cell not drawn', async () => {
    vi.mocked(loadEntryChecklistPreview).mockImplementation(async (blocks, limits) => ({
      entries: blocks.slice(0, limits?.entries ?? 4).map((block) => ({
        id: block.id,
        label: String(block.label),
        done: false,
      })),
      total: blocks.length,
    }))
    const held: CoreBlock[] = Array.from({ length: 60 }, (_, index) => ({
      id: `e${index + 1}`,
      type: 'entry',
      parent: 'c5',
      label: `Task ${index + 1}`,
    }))
    const limits = { entries: 50, rows: 50, columns: 8 }
    const checklist = previewMarking(
      { block: { id: 'c5', type: 'checklist' } as PageSectionEntry, inside: held, limits },
      { entry: 'e51' },
    )
    await waitFor(() =>
      expect(checklist.container.querySelectorAll('.view-block-entry')).toHaveLength(50),
    )
    const markedIn = (container: Element) => Array.from(container.querySelectorAll('[data-marked]'))
    const moreEntries = checklist.container.querySelector('.view-block-more')
    expect(moreEntries).toHaveTextContent('+10 more')
    expect(markedIn(checklist.container)).toEqual([moreEntries])
    checklist.setMark({ entry: 'e50', field: 'checked' })
    expect(markedIn(checklist.container)).toEqual([
      checklist.container.querySelectorAll('.view-block-check')[49],
    ])
    checklist.unmount()

    const rowIds = Array.from({ length: 60 }, (_, index) => id(100 + index))
    const columnIds = Array.from({ length: 9 }, (_, index) => `c${index + 1}`)
    vi.mocked(loadTablePreview).mockResolvedValue({
      columns: columnIds.slice(0, 8),
      rows: rowIds.slice(0, 50).map(() => columnIds.slice(0, 8)),
      rowIds: rowIds.slice(0, 50),
      columnIds: columnIds.slice(0, 8),
    })
    const block = {
      id: 'tb3' as SectionId,
      type: 'table',
      table: {
        columns: columnIds.map((column) => ({ id: column, name: column, type: 'string' })),
        rows: rowIds.map(($ref) => ({ $ref })),
        cells: {},
      },
    } as unknown as PageSectionEntry
    const table = previewMarking({ block, limits }, { row: rowIds[50] })
    await waitFor(() =>
      expect(table.container.querySelectorAll('.view-block-grid tbody tr')).toHaveLength(50),
    )
    const moreRows = table.container.querySelector('.view-block-more')
    expect(moreRows).toHaveTextContent('+10 more rows')
    expect(markedIn(table.container)).toEqual([moreRows])
    // A cell in the ninth column, past the eight drawn: its row.
    table.setMark({ row: rowIds[0], column: 'c9' })
    expect(markedIn(table.container)).toEqual([
      table.container.querySelectorAll('.view-block-grid tbody tr')[0],
    ])
    // A cell of a row past the drawn ones: the line of more rows.
    table.setMark({ row: rowIds[55], column: 'c2' })
    expect(markedIn(table.container)).toEqual([moreRows])
  })

  // FR-AUTO-098: a table drawn from the values its caller holds follows a
  // change to them, as "Now" does: no placeholder, nothing read.
  it('redraws a held cell when its value changes, reading nothing', async () => {
    const actual = await vi.importActual<typeof import('./viewPreviews')>('./viewPreviews')
    vi.mocked(loadTablePreview).mockImplementation(actual.loadTablePreview)
    const row = id(60)
    const rows = new SvelteMap<string, Record<string, unknown>>([[row, { Owner: 'Ana' }]])
    const values = vi.fn((document: DocumentId) => rows.get(document))
    const block = {
      id: 'tb4' as SectionId,
      type: 'table',
      table: {
        columns: [{ id: 'o', name: 'Owner', type: 'string' }],
        rows: [{ $ref: row }],
        cells: { [`${row}|o`]: { $ref: row, path: 'Owner' } },
      },
    } as unknown as PageSectionEntry
    const { container } = render(ViewBlockPreview, {
      props: { pageId: PAGE, block, values },
    })
    const cell = () => container.querySelector('.view-block-grid td')
    await waitFor(() => expect(cell()).toHaveTextContent('Ana'))

    rows.set(row, { Owner: 'Bo' })
    flushSync()
    expect(container.querySelector('.skeleton')).toBeNull()
    await waitFor(() => expect(cell()).toHaveTextContent('Bo'))
    expect(values).toHaveBeenCalledWith(row)
  })

  // FR-SECTION-078
  it('draws a canvas’s objects small', async () => {
    const shape = {
      fill: 'transparent' as const,
      stroke: 'ink' as const,
      outline: true,
      text: '',
      path: null,
      block: null,
    }
    vi.mocked(loadCanvasPreview).mockResolvedValue({
      shapes: [
        {
          ...shape,
          id: id(30),
          shape: 'rectangle',
          x: 0,
          y: 0,
          width: 100,
          height: 50,
        },
        {
          ...shape,
          id: id(31),
          shape: 'ellipse',
          x: 200,
          y: 0,
          width: 80,
          height: 80,
          fill: 'blue',
          outline: false,
        },
        {
          ...shape,
          id: id(32),
          shape: 'arrow',
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          path: [
            { x: 100, y: 25 },
            { x: 200, y: 40 },
          ],
        },
      ],
      bounds: { x: 0, y: 0, width: 280, height: 80 },
    })
    const { container } = preview({
      id: 'cv' as SectionId,
      type: 'canvas',
      canvas: {
        objects: [{ $ref: id(30) }, { $ref: id(31) }, { $ref: id(32) }],
      },
    })

    await waitFor(() =>
      expect(container.querySelector('.view-canvas-mini')).not.toBeNull(),
    )
    expect(
      Array.from(container.querySelectorAll('[data-shape]'), (node) =>
        node.getAttribute('data-shape'),
      ),
    ).toEqual(['rectangle', 'ellipse', 'arrow'])
    // FR-CANVAS-143: drawn in the variant of the ink for the scheme in use.
    expect(
      container.querySelector('[data-shape="rectangle"]')?.getAttribute('style'),
    ).toContain('var(--ink-ink-stroke)')
    expect(
      container.querySelector('.view-canvas-mini-line')?.getAttribute('style'),
    ).toContain('var(--ink-ink-stroke)')
    // FR-CANVAS-158: a shape with no border keeps its background alone.
    const bare = container.querySelector<HTMLElement>('[data-shape="ellipse"]')
    expect(bare?.style.borderColor).toBe('')
    expect(bare?.style.background).toContain('var(--ink-blue-fill)')
    expect(container.querySelector('.view-block-caption')).toHaveTextContent(
      'Canvas 3 objects',
    )
  })

  // FR-CANVAS-190
  it('draws a block object as a frame with a bar naming its kind', async () => {
    vi.mocked(loadCanvasPreview).mockResolvedValue({
      shapes: [
        {
          id: id(40),
          shape: 'rectangle',
          x: 0,
          y: 0,
          width: 300,
          height: 160,
          fill: 'transparent',
          stroke: 'ink',
          outline: true,
          text: '',
          path: null,
          block: 'dict',
        },
        {
          id: id(41),
          shape: 'rectangle',
          x: 320,
          y: 0,
          width: 100,
          height: 50,
          fill: 'transparent',
          stroke: 'ink',
          outline: true,
          text: '',
          path: null,
          block: null,
        },
      ],
      bounds: { x: 0, y: 0, width: 420, height: 160 },
    })
    const { container } = preview({
      id: 'cv2' as SectionId,
      type: 'canvas',
      canvas: { objects: [{ $ref: id(40) }, { $ref: id(41) }] },
    })

    await waitFor(() =>
      expect(container.querySelector('.view-canvas-mini')).not.toBeNull(),
    )
    const block = container.querySelector<HTMLElement>('[data-shape="block"]')
    expect(block).toHaveAttribute('data-block-kind', 'dict')
    expect(block?.querySelector('.view-canvas-mini-block-bar')).toHaveTextContent(
      'Dictionary',
    )
    // The other object stays a plain rectangle.
    expect(
      Array.from(container.querySelectorAll('[data-shape]'), (node) =>
        node.getAttribute('data-shape'),
      ),
    ).toEqual(['block', 'rectangle'])
  })
})
