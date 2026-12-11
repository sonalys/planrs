import { render, waitFor } from '@testing-library/svelte'
import { createRawSnippet } from 'svelte'
import { describe, expect, it } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import {
  BLOCK_TYPES,
  BlockType,
  VIEWABLE_BLOCK_TYPES,
} from '@/lib/models/page/blockType'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import {
  documentId,
  newColumnId,
  newRowId,
  type SectionId,
  trySectionId,
} from '@/lib/models/ids'
import type {
  PageSectionEntry,
  TableSectionConfig,
  ViewBlockConfig,
  ViewTarget,
} from '@/lib/models/types'
import { leafPoint } from '@/lib/navigation/arrowTrail'
import { measureCaretRect } from '@/lib/navigation/caretScroll'
import {
  blockFields,
  focusBlockEnd,
  focusSectionTarget,
} from '@/lib/navigation/focusNavigation'
import {
  focusAdjacentPageSection,
  moveFromPageHeader,
} from '@/lib/navigation/pageSectionFocus'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'

/*
 * Requirements (FR-SECTION-134–FR-SECTION-142, FR-CHECK-101, FR-CHECK-102,
 * DR-0085): an arrow key and its opposite bring the caret back where it was,
 * wherever it was: in text, in a block's field, before or after a block, or in
 * the page title and properties table. Moving between editors places the caret
 * directly at its destination without transiently visiting position 0.
 *
 * The block kinds come from `BlockType`: `FIXTURES` must name a fixture for
 * each (`satisfies Record<BlockType, …>`), and a view is built for every kind
 * of block it can show, so a new block kind is covered as soon as it compiles.
 */

const SOURCE = documentId('0190a000-0000-7000-8000-00000000e000')

let blockCounter = 0
function nextBlockId(): SectionId {
  blockCounter += 1
  const suffix = blockCounter.toString(16).padStart(12, '0')
  return trySectionId(`0190a000-0000-7000-8000-${suffix}`) as SectionId
}

interface Fixture {
  /** Shown in the test name. */
  name: string
  /** A new block of this kind, with an id of its own. */
  create: () => PageSectionEntry
  /** For a view: the block it shows. */
  shows?: PageSectionEntry
}

const entries: ChecklistItemState[] = ['first entry', 'second entry'].map(
  (label, index) => ({
    key: `checklist:${index}`,
    index,
    indent: 0,
    targetId: documentId(`0190a000-0000-7000-8000-00000000e10${index}`),
    mapping: { label: 'label', done: 'checked' },
    values: { label, checked: false },
    labelIsProperty: true,
    label,
    done: false,
    loaded: true,
    status: 'live',
  }),
)

function tableConfig(): TableSectionConfig {
  const colId = newColumnId()
  return {
    columns: [{ id: colId, name: 'Name', type: 'string' as const }],
    rows: [{ id: newRowId(), cells: { [colId]: 'cell' } }],
  }
}

/** The blocks of each kind; a view gets one per kind of block it shows. */
const BLOCKS = {
  [BlockType.Text]: () => ({
    id: nextBlockId(),
    type: 'text',
    value: '<p>plain text words</p>',
  }),
  [BlockType.Heading]: () => ({
    id: nextBlockId(),
    type: 'heading',
    level: 2,
    value: 'Heading words',
  }),
  [BlockType.Checklist]: () => ({ id: nextBlockId(), type: 'checklist' }),
  [BlockType.View]: () => {
    throw new Error('a view is built by viewOf')
  },
  [BlockType.Table]: () => ({
    id: nextBlockId(),
    type: 'table',
  }),
  [BlockType.Canvas]: () => ({
    id: nextBlockId(),
    type: 'canvas',
  }),
  [BlockType.Image]: () => ({
    id: nextBlockId(),
    type: 'image',
    image: {
      blob: documentId('0190a000-0000-7000-8000-00000000e301'),
      alt: 'Plan',
      width: 200,
      height: 100,
    },
  }),
  [BlockType.Link]: () => ({
    id: nextBlockId(),
    type: 'link',
    link: {
      href: 'https://example.com/a',
      preview: { title: 'Example article', site: 'Example' },
    },
  }),
  [BlockType.Poll]: () => ({
    id: nextBlockId(),
    type: 'poll',
    poll: { question: 'Lunch spot?' },
  }),
  [BlockType.Map]: () => ({
    id: nextBlockId(),
    type: 'map',
    map: { lat: 52.3702, lng: 4.8952, zoom: 13, label: 'Amsterdam' },
  }),
  [BlockType.File]: () => ({
    id: nextBlockId(),
    type: 'file',
    file: {
      blob: documentId('0190a000-0000-7000-8000-00000000e302'),
      name: 'notes.pdf',
      mediaType: 'application/pdf',
      size: 2048,
    },
  }),
  [BlockType.Math]: () => ({
    id: nextBlockId(),
    type: 'math',
    math: { latex: 'E = mc^2' },
  }),
  [BlockType.Embed]: () => ({
    id: nextBlockId(),
    type: 'embed',
    embed: {
      url: 'https://example.com/demo',
      embedUrl: 'https://example.com/demo',
      title: 'Demo',
    },
  }),
  [BlockType.Comments]: () => ({
    id: nextBlockId(),
    type: 'comments',
    comments: { title: 'Notes' },
  }),
} satisfies Record<BlockType, () => PageSectionEntry>

/** A view of a block of `kind` on another page. */
function viewOf(kind: BlockType): Fixture {
  const shows = BLOCKS[kind]()
  return {
    name: `view of ${kind}`,
    shows,
    create: () => ({
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: shows.id },
    }),
  }
}

const FIXTURES = {
  [BlockType.Text]: [{ name: 'text', create: BLOCKS[BlockType.Text] }],
  [BlockType.Heading]: [{ name: 'heading', create: BLOCKS[BlockType.Heading] }],
  [BlockType.Checklist]: [
    { name: 'checklist', create: BLOCKS[BlockType.Checklist] },
  ],
  [BlockType.View]: VIEWABLE_BLOCK_TYPES.map(viewOf),
  [BlockType.Table]: [{ name: 'table', create: BLOCKS[BlockType.Table] }],
  [BlockType.Canvas]: [{ name: 'canvas', create: BLOCKS[BlockType.Canvas] }],
  [BlockType.Image]: [{ name: 'image', create: BLOCKS[BlockType.Image] }],
  [BlockType.Link]: [{ name: 'link', create: BLOCKS[BlockType.Link] }],
  [BlockType.Poll]: [{ name: 'poll', create: BLOCKS[BlockType.Poll] }],
  [BlockType.Map]: [{ name: 'map', create: BLOCKS[BlockType.Map] }],
  [BlockType.File]: [{ name: 'file', create: BLOCKS[BlockType.File] }],
  [BlockType.Math]: [{ name: 'math', create: BLOCKS[BlockType.Math] }],
  [BlockType.Embed]: [{ name: 'embed', create: BLOCKS[BlockType.Embed] }],
  [BlockType.Comments]: [
    { name: 'comments', create: BLOCKS[BlockType.Comments] },
  ],
} satisfies Record<BlockType, readonly Fixture[]>

const ALL_FIXTURES: Fixture[] = BLOCK_TYPES.flatMap((kind) => FIXTURES[kind])

const PAIRS: Array<[string, Fixture, Fixture]> = ALL_FIXTURES.flatMap((from) =>
  ALL_FIXTURES.map((to): [string, Fixture, Fixture] => [
    `${from.name} → ${to.name}`,
    from,
    to,
  ]),
)

const OPPOSITE = {
  ArrowLeft: 'ArrowRight',
  ArrowRight: 'ArrowLeft',
  ArrowUp: 'ArrowDown',
  ArrowDown: 'ArrowUp',
} as const
type ArrowKey = keyof typeof OPPOSITE
const ARROWS = Object.keys(OPPOSITE) as ArrowKey[]

/** Where the caret is: the focused element and the caret inside it. */
interface Spot {
  element: Element | null
  node: Node | null
  offset: number | null
}

function where(): Spot {
  const element = document.activeElement
  const selection = window.getSelection()
  const node = selection?.focusNode ?? null
  if (!element || !node || !element.contains(node)) {
    return { element, node: null, offset: null }
  }
  // The same position, whether it names an element or the text inside it.
  const leaf = leafPoint(node, selection?.focusOffset ?? 0)
  return { element, node: leaf.node, offset: leaf.offset }
}

function describeSpot(spot: Spot): string {
  const element = spot.element
  if (!element) return 'nothing'
  const block =
    element.closest<HTMLElement>('[data-page-section]')?.dataset.pageSection ??
    element.getAttribute('data-block-end') ??
    element.getAttribute('data-block-start') ??
    '?'
  const kind = element.matches('[data-block-end]')
    ? 'after'
    : element.matches('[data-block-start]')
      ? 'before'
      : (element.className.toString().split(' ')[0] ?? element.tagName)
  const text = spot.node?.textContent?.slice(0, 16) ?? ''
  return `${kind} ${block.slice(-4)} "${text}"@${spot.offset ?? '-'}`
}

function sameSpot(a: Spot, b: Spot): boolean {
  return a.element === b.element && a.node === b.node && a.offset === b.offset
}

/** Let the editors take the selection change the last step made. */
function settle(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

/** A table cell that takes focus and leaves its table as the app's does. */
function tableCell(sections: () => PageSectionEntry[]) {
  return createRawSnippet(() => ({
    render: () => '<div class="table-cell" tabindex="0">cell</div>',
    setup: (cell: Element) => {
      // FR-TABLE-027: Up and Down leave the table from its only row; Left and
      // Right stay in its only column.
      cell.addEventListener('keydown', (event) => {
        const key = (event as KeyboardEvent).key
        if (key !== 'ArrowUp' && key !== 'ArrowDown') return
        event.preventDefault()
        const id = cell.closest<HTMLElement>('[data-page-section]')?.dataset
          .pageSection
        if (!id) return
        const direction = key === 'ArrowUp' ? -1 : 1
        if (
          !focusAdjacentPageSection(sections(), id, direction, {
            columnX: null,
          })
        ) {
          if (direction > 0) focusBlockEnd(id)
        }
      })
    },
  }))
}

function buildTableMaps(
  blocks: readonly PageSectionEntry[],
  shown: ReadonlyMap<string, PageSectionEntry>,
) {
  const localTables = new Map<string, TableSectionConfig>()
  const viewTableConfigs: Record<string, TableSectionConfig> = {}
  const viewTableStatuses: Record<string, 'ready'> = {}
  for (const block of blocks) {
    if (block.type === 'table') {
      localTables.set(block.id, tableConfig())
    }
    const target = shown.get(block.id)
    if (block.type === 'view' && target?.type === 'table') {
      viewTableConfigs[block.id] = tableConfig()
      viewTableStatuses[block.id] = 'ready'
    }
  }
  return {
    tableConfigFor: (sectionId: string): TableSectionConfig =>
      localTables.get(sectionId) ?? { columns: [], rows: [] },
    viewTableConfigs,
    viewTableStatuses,
  }
}

function isFlowBlock(block: PageSectionEntry): boolean {
  return block.type === 'text' || block.type === 'heading'
}

/** How many fields a block of each kind renders here, once it is ready. */
function fieldsOf(block: PageSectionEntry, shown?: PageSectionEntry): number {
  switch (block.type) {
    case 'checklist':
      return entries.length
    case 'table':
    case 'canvas':
    case 'image':
      return 1
    case 'view':
      // A view of text holds its text as one field (FR-SECTION-139).
      return shown ? (isFlowBlock(shown) ? 1 : fieldsOf(shown)) : 0
    default:
      return 0
  }
}

/**
 * Whether a block has rendered what the caret moves through: the text of a
 * text block, or every field of another block (label editors load lazily).
 */
function isReady(block: PageSectionEntry, shown?: PageSectionEntry): boolean {
  const wrapper = document.querySelector(`[data-page-section="${block.id}"]`)
  if (!wrapper) return false
  const viewed = block.type === 'view' ? shown : block
  const text = (viewed?.value ?? '').replace(/<[^>]+>/g, '')
  if (
    viewed &&
    isFlowBlock(viewed) &&
    !(wrapper.textContent ?? '').includes(text)
  ) {
    return false
  }
  return blockFields(block.id).length >= fieldsOf(block, shown)
}

async function renderPair(from: Fixture, to: Fixture) {
  const blocks = [from.create(), to.create()]
  const shown = new Map<string, PageSectionEntry>()
  for (const [fixture, block] of [
    [from, blocks[0]],
    [to, blocks[1]],
  ] as const) {
    if (fixture.shows && block) shown.set(block.id, fixture.shows)
  }
  const resolveView = (view: ViewBlockConfig): ViewTarget => {
    const block = [...shown.values()].find((entry) => entry.id === view.block)
    if (!block) return { status: 'loading' }
    return {
      status: 'ready',
      block,
      content:
        block.type === 'text'
          ? { kind: 'text', doc: block.value ?? '' }
          : block.type === 'heading'
            ? {
                kind: 'heading',
                level: block.level ?? 2,
                text: block.value ?? '',
              }
            : null,
    }
  }
  const tables = buildTableMaps(blocks, shown)
  const { container } = render(PageSectionsHarness, {
    sections: blocks,
    newSectionAfterKey: null,
    checklistItems: entries,
    checklistSupported: true,
    realCanvas: true,
    // Keep map, embed, and file blocks offline so browser tests make zero external requests.
    networkOnline: false,
    resolveView,
    ...tables,
    tableCellSnippet: tableCell(() => blocks) as never,
    viewTableCellSnippet: tableCell(() => blocks) as never,
  })
  await waitFor(
    () => {
      for (const block of blocks) {
        if (!isReady(block, shown.get(block.id))) {
          throw new Error(`${block.type} not ready`)
        }
      }
    },
    { timeout: 5000 },
  )
  await settle()
  return { blocks, container }
}

/** Put the caret at the start or end of a text block of the page text. */
function placeInText(block: PageSectionEntry, atEnd: boolean): boolean {
  const flow = document
    .querySelector(`[data-page-section="${block.id}"]`)
    ?.closest<HTMLElement>('[data-flow-editor]')
  if (!flow) throw new Error('page text missing')
  flow.dispatchEvent(
    new CustomEvent('planrs-focus-section', {
      bubbles: true,
      detail: { id: block.id, atEnd, columnX: null },
    }),
  )
  return true
}

/** Put the caret at character `offset` inside flow text/heading block `id`. */
function placeInTextAt(id: string, offset: number): void {
  const host = document.querySelector<HTMLElement>(
    `[data-flow-editor] [data-page-section="${id}"] :is(p, h1, h2, h3)`,
  )
  const textNode = host?.firstChild
  if (!host || !textNode) throw new Error(`text node missing for ${id}`)
  const clamped = Math.max(0, Math.min(offset, textNode.textContent?.length ?? 0))
  const detail = { node: textNode, offset: clamped, placed: false }
  host.dispatchEvent(
    new CustomEvent('planrs-place-caret', { detail, bubbles: true }),
  )
  if (!detail.placed) throw new Error(`failed to place caret in ${id}`)
}

/** Put the caret at character `offset` inside a rich-text element. */
function placeInElementAt(element: HTMLElement, offset: number): void {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  const textNode = walker.nextNode()
  if (!textNode) throw new Error('element text node missing')
  const clamped = Math.max(0, Math.min(offset, textNode.textContent?.length ?? 0))
  const detail = { node: textNode, offset: clamped, placed: false }
  element.dispatchEvent(
    new CustomEvent('planrs-place-caret', { detail, bubbles: true }),
  )
  if (!detail.placed) {
    const selection = window.getSelection()
    selection?.setBaseAndExtent(textNode, clamped, textNode, clamped)
    element.focus({ preventScroll: true })
  }
}

/** Put the caret on a position; false when the page has no such position. */
type Placer = () => boolean

function focusIfThere(selector: string): boolean {
  const found = document.querySelector<HTMLElement>(selector)
  found?.focus()
  return found !== null
}

function fieldEdge(id: string, side: 'first' | 'last'): boolean {
  const fields = blockFields(id)
  const field = side === 'first' ? fields[0] : fields.at(-1)
  if (!field) return false
  focusSectionTarget(field, side === 'first' ? 1 : -1)
  return true
}

function boundaryPlaces(
  first: PageSectionEntry,
  second: PageSectionEntry,
): Array<[string, Placer]> {
  const places: Array<[string, Placer]> = []
  if (isFlowBlock(first)) {
    places.push(['end of the first block', () => placeInText(first, true)])
  } else {
    places.push([
      'last field of the first block',
      () => fieldEdge(first.id, 'last'),
    ])
    places.push([
      'after the first block',
      () => focusIfThere(`[data-block-end="${first.id}"]`),
    ])
  }
  if (isFlowBlock(second)) {
    places.push(['start of the second block', () => placeInText(second, false)])
  } else {
    places.push([
      'before the second block',
      () => focusIfThere(`[data-block-start="${second.id}"]`),
    ])
    places.push([
      'first field of the second block',
      () => fieldEdge(second.id, 'first'),
    ])
  }
  return places
}

/** The label editor of entry `index` in the checklist block `id`. */
function label(id: string, index: number): HTMLElement {
  const found = document.querySelectorAll<HTMLElement>(
    `[data-page-section="${id}"] .check-row .rich-text-content`,
  )[index]
  if (!found) throw new Error(`entry ${index} of ${id} missing`)
  return found
}

function caretBeside(side: 'start' | 'end', id: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(
    `[data-block-${side}="${id}"]`,
  )
  if (!found) throw new Error(`caret ${side} ${id} missing`)
  return found
}

/** The caret's text offset in `element`, or null when it is not there. */
function offsetIn(element: HTMLElement): number | null {
  const selection = window.getSelection()
  if (
    document.activeElement !== element &&
    !element.contains(document.activeElement)
  ) {
    return null
  }
  if (!selection?.focusNode || !element.contains(selection.focusNode)) {
    return null
  }
  const range = document.createRange()
  range.setStart(element, 0)
  range.setEnd(selection.focusNode, selection.focusOffset)
  return range.toString().length
}

/** The caret's text offset in the page text block `id`, or null. */
function offsetInText(id: string): number | null {
  const paragraph = document.querySelector<HTMLElement>(
    `[data-flow-editor] [data-page-section="${id}"] :is(p, h1, h2, h3)`,
  )
  if (!paragraph) return null
  const selection = window.getSelection()
  if (!selection?.focusNode || !paragraph.contains(selection.focusNode)) {
    return null
  }
  const range = document.createRange()
  range.setStart(paragraph, 0)
  range.setEnd(selection.focusNode, selection.focusOffset)
  return range.toString().length
}

async function press(key: ArrowKey): Promise<void> {
  await userEvent.keyboard(`{${key}}`)
  await settle()
}

describe('single arrow steps between checklist entries and their neighbors', () => {
  async function renderPage(
    blocks: PageSectionEntry[],
    views?: Map<string, PageSectionEntry>,
    items: ChecklistItemState[] = entries,
  ) {
    const { container } = render(PageSectionsHarness, {
      sections: blocks,
      newSectionAfterKey: null,
      checklistItems: items,
      checklistSupported: true,
      resolveView: (view: ViewBlockConfig): ViewTarget => {
        const block = views?.get(view.block)
        if (!block) return { status: 'loading' }
        return {
          status: 'ready',
          block,
          content:
            block.type === 'text'
              ? { kind: 'text', doc: block.value ?? '' }
              : block.type === 'heading'
                ? {
                    kind: 'heading',
                    level: block.level ?? 2,
                    text: block.value ?? '',
                  }
                : null,
        }
      },
    })
    await waitFor(
      () => {
        for (const block of blocks) {
          const shown = block.view ? views?.get(block.view.block) : undefined
          const expectedFields =
            block.type === 'checklist' ||
            (block.type === 'view' && shown?.type === 'checklist')
              ? items.length
              : fieldsOf(block, shown)
          const wrapper = document.querySelector(
            `[data-page-section="${block.id}"]`,
          )
          if (!wrapper) throw new Error(`${block.type} wrapper missing`)
          if (blockFields(block.id).length < expectedFields) {
            throw new Error(`${block.type} fields not ready`)
          }
        }
      },
      { timeout: 5000 },
    )
    await settle()
    return container
  }

  // FR-CHECK-101
  it('moves Left from the start of an entry to the end of the one above, and back', async () => {
    const checklist = BLOCKS[BlockType.Checklist]()
    await renderPage([BLOCKS[BlockType.Text](), checklist])
    focusSectionTarget(label(checklist.id, 1), 1)
    await settle()

    await press('ArrowLeft')
    expect(offsetIn(label(checklist.id, 0))).toBe('first entry'.length)

    await press('ArrowRight')
    expect(offsetIn(label(checklist.id, 1))).toBe(0)
  })

  // FR-CHECK-101, FR-SECTION-135, FR-SECTION-136
  it('moves Right from the last entry after the checklist, then to the start of the heading below', async () => {
    const checklist = BLOCKS[BlockType.Checklist]()
    const heading = BLOCKS[BlockType.Heading]()
    await renderPage([checklist, heading])
    focusSectionTarget(label(checklist.id, 1), -1)
    await settle()

    await press('ArrowRight')
    expect(document.activeElement).toBe(caretBeside('end', checklist.id))

    await press('ArrowRight')
    expect(offsetInText(heading.id)).toBe(0)

    // Back the same way: before the heading's first character is after the
    // checklist (FR-SECTION-026), and Left from there is the end of the last
    // entry.
    await press('ArrowLeft')
    expect(document.activeElement).toBe(caretBeside('end', checklist.id))
    await press('ArrowLeft')
    expect(offsetIn(label(checklist.id, 1))).toBe('second entry'.length)
  })

  // FR-CHECK-101, FR-SECTION-092
  it('moves Left from the first entry before the checklist, then to the end of the text above', async () => {
    const text = BLOCKS[BlockType.Text]()
    const checklist = BLOCKS[BlockType.Checklist]()
    await renderPage([text, checklist])
    focusSectionTarget(label(checklist.id, 0), 1)
    await settle()

    await press('ArrowLeft')
    expect(document.activeElement).toBe(caretBeside('start', checklist.id))

    await press('ArrowLeft')
    expect(offsetInText(text.id)).toBe('plain text words'.length)

    // FR-SECTION-093, FR-SECTION-092: and Right walks back into the entry.
    await press('ArrowRight')
    expect(document.activeElement).toBe(caretBeside('start', checklist.id))
    await press('ArrowRight')
    expect(offsetIn(label(checklist.id, 0))).toBe(0)
  })

  // FR-SECTION-136, FR-SECTION-137
  it('moves Right from after a block to before the opaque block below, and Left across a fieldless block', async () => {
    const first = BLOCKS[BlockType.Checklist]()
    const second = BLOCKS[BlockType.Link]()
    await renderPage([first, second])
    caretBeside('end', first.id).focus()

    await press('ArrowRight')
    expect(document.activeElement).toBe(caretBeside('start', second.id))

    await press('ArrowRight')
    expect(document.activeElement).toBe(caretBeside('end', second.id))

    await press('ArrowLeft')
    expect(document.activeElement).toBe(caretBeside('start', second.id))
  })

  // FR-CHECK-102, FR-SECTION-139, FR-SECTION-140
  it('moves a read-only caret through a checklist view as through a checklist', async () => {
    const above = BLOCKS[BlockType.Text]()
    const shown = BLOCKS[BlockType.Checklist]()
    const view: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: shown.id },
    }
    const below = BLOCKS[BlockType.Text]()
    await renderPage([above, view, below], new Map([[shown.id, shown]]))
    placeInText(above, true)
    await settle()

    // Up and Down walk the entries and leave the view at its end.
    await press('ArrowDown')
    expect(offsetIn(label(view.id, 0))).not.toBeNull()
    await press('ArrowDown')
    expect(offsetIn(label(view.id, 1))).not.toBeNull()
    await press('ArrowDown')
    expect(offsetInText(below.id)).not.toBeNull()

    // Left and Right move character by character, and from one entry's
    // start to the end of the entry above, as in an editable entry.
    focusSectionTarget(label(view.id, 1), 1)
    await press('ArrowRight')
    expect(offsetIn(label(view.id, 1))).toBe(1)
    focusSectionTarget(label(view.id, 1), 1)
    await press('ArrowLeft')
    expect(offsetIn(label(view.id, 0))).toBe('first entry'.length)
    // And the caret is drawn there, though the browser draws none.
    await settle()
    expect(label(view.id, 0).hasAttribute('data-read-only-caret')).toBe(true)

    focusSectionTarget(label(view.id, 0), 1)
    await press('ArrowLeft')
    expect(document.activeElement).toBe(caretBeside('start', view.id))
  })

  // FR-SECTION-138, FR-SECTION-139
  it('moves the caret into, through, and out of a view of text as through text', async () => {
    const above = BLOCKS[BlockType.Text]()
    const shown = BLOCKS[BlockType.Text]()
    const view: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: shown.id },
    }
    const below = BLOCKS[BlockType.Text]()
    await renderPage([above, view, below], new Map([[shown.id, shown]]))
    const viewed = blockFields(view.id)[0]
    if (!viewed) throw new Error('viewed text missing')

    // No caret before or after it: Right from the end of the text above is
    // its first character.
    expect(document.querySelector(`[data-block-start="${view.id}"]`)).toBeNull()
    expect(document.querySelector(`[data-block-end="${view.id}"]`)).toBeNull()
    placeInText(above, true)
    await settle()
    await press('ArrowRight')
    expect(offsetIn(viewed)).toBe(0)
    await press('ArrowRight')
    expect(offsetIn(viewed)).toBe(1)

    // Its last character, then the start of the text below.
    fieldEdge(view.id, 'last')
    await settle()
    await press('ArrowRight')
    expect(offsetInText(below.id)).toBe(0)
    // And Left from there is its end again.
    placeInText(below, false)
    await settle()
    await press('ArrowLeft')
    expect(offsetIn(viewed)).toBe('plain text words'.length)
  })

  // FR-SECTION-142, FR-SECTION-134: regression test for the "Canvas" ->
  // "Check the redacted private reference" pos-0 flicker and 20 ms stale-caret
  // snap-back.
  it('moves from heading Canvas into checklist entry without transiently jumping to pos 0 or snapping back', async () => {
    const checklist = BLOCKS[BlockType.Checklist]()
    const heading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Canvas',
    }
    const items: ChecklistItemState[] = [
      'Review the table view above',
      'Check the redacted private reference',
    ].map((text, index) => ({
      key: `checklist:flicker:${index}`,
      index,
      indent: 0,
      targetId: documentId(`0190a000-0000-7000-8000-00000000f10${index}`),
      mapping: { label: 'label', done: 'checked' },
      values: { label: text, checked: false },
      labelIsProperty: true,
      label: text,
      done: false,
      loaded: true,
      status: 'live',
    }))
    await renderPage([checklist, heading], undefined, items)
    const targetLabel = label(checklist.id, 1)

    // Pre-seed a stale ProseMirror selection at offset 18 inside the target
    // checklist entry so ProseMirror's 20 ms focus sync would snap back if
    // `view.state.selection` were not updated before focusing.
    placeInElementAt(targetLabel, 18)
    await settle()
    expect(offsetIn(targetLabel)).toBe(18)

    for (const startOffset of [0, 1, 3, 5, 6]) {
      placeInTextAt(heading.id, startOffset)
      await settle()
      expect(offsetInText(heading.id)).toBe(startOffset)

      const observedOffsets: number[] = []
      const recordIfInside = (): void => {
        const selection = window.getSelection()
        if (!selection?.focusNode || !targetLabel.contains(selection.focusNode)) {
          return
        }
        const range = document.createRange()
        range.setStart(targetLabel, 0)
        range.setEnd(selection.focusNode, selection.focusOffset)
        observedOffsets.push(range.toString().length)
      }
      const onFocusIn = (event: FocusEvent): void => {
        if (event.target === targetLabel) recordIfInside()
      }
      const onSelectionChange = (): void => recordIfInside()
      document.addEventListener('focusin', onFocusIn, true)
      document.addEventListener('selectionchange', onSelectionChange)

      await userEvent.keyboard('{ArrowUp}')
      for (let frame = 0; frame < 4; frame += 1) {
        recordIfInside()
        await settle()
      }
      // Wait past ProseMirror's 20 ms focus sync timer.
      await new Promise((resolve) => setTimeout(resolve, 45))
      recordIfInside()

      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('selectionchange', onSelectionChange)

      const finalOffset = offsetIn(targetLabel)
      expect(finalOffset).not.toBeNull()
      // Never transiently visit pos 0 when the destination offset is non-zero,
      // and never snap back to the stale offset (18) when landing at pos 0 or
      // any other offset.
      if (finalOffset !== 0) {
        expect(observedOffsets).not.toContain(0)
      }
      expect(new Set(observedOffsets)).toEqual(new Set([finalOffset]))

      // Symmetric return: ArrowDown returns to the exact starting offset in Canvas.
      await press('ArrowDown')
      expect(offsetInText(heading.id)).toBe(startOffset)
    }

    // Immediate ArrowLeft to offset 0 within 200 ms of entering a checklist
    // editor must not be snapped back to offset 1 by ProseMirror's focus guard.
    placeInElementAt(targetLabel, 1)
    await settle()
    expect(offsetIn(targetLabel)).toBe(1)
    await press('ArrowLeft')
    expect(offsetIn(targetLabel)).toBe(0)
  })

  // FR-SECTION-134, FR-SECTION-141: moving between textual blocks returns to
  // the exact same caret offset in both directions.
  it('preserves exact caret position on Up/Down, Down/Up, Left/Right, and Right/Left between textual blocks', async () => {
    const para: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>First paragraph line</p>',
    }
    const heading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Canvas',
    }
    const checklist = BLOCKS[BlockType.Checklist]()
    const shownText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>Viewed paragraph text</p>',
    }
    const viewText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: shownText.id },
    }
    await renderPage(
      [para, heading, checklist, viewText],
      new Map([[shownText.id, shownText]]),
    )
    const viewed = blockFields(viewText.id)[0]
    if (!viewed) throw new Error('viewed text missing')

    // Paragraph <-> Heading (Down/Up and Up/Down at multiple offsets)
    for (const pos of [0, 3, 10, 'First paragraph line'.length]) {
      placeInTextAt(para.id, pos)
      await settle()
      await press('ArrowDown')
      expect(offsetInText(heading.id)).not.toBeNull()
      await press('ArrowUp')
      expect(offsetInText(para.id)).toBe(pos)
    }
    for (const pos of [0, 2, 6]) {
      placeInTextAt(heading.id, pos)
      await settle()
      await press('ArrowUp')
      expect(offsetInText(para.id)).not.toBeNull()
      await press('ArrowDown')
      expect(offsetInText(heading.id)).toBe(pos)
    }

    // Heading <-> Checklist first entry (Down/Up and Up/Down)
    for (const pos of [0, 3, 6]) {
      placeInTextAt(heading.id, pos)
      await settle()
      await press('ArrowDown')
      expect(offsetIn(label(checklist.id, 0))).not.toBeNull()
      await press('ArrowUp')
      expect(offsetInText(heading.id)).toBe(pos)
    }

    // Checklist entry 1 <-> Checklist entry 2 (Down/Up and Up/Down)
    for (const pos of [0, 4, 'first entry'.length]) {
      placeInElementAt(label(checklist.id, 0), pos)
      await settle()
      await press('ArrowDown')
      expect(offsetIn(label(checklist.id, 1))).not.toBeNull()
      await press('ArrowUp')
      expect(offsetIn(label(checklist.id, 0))).toBe(pos)
    }

    // Checklist last entry <-> Viewed text (Down/Up and Up/Down)
    for (const pos of [0, 5, 'second entry'.length]) {
      placeInElementAt(label(checklist.id, 1), pos)
      await settle()
      await press('ArrowDown')
      expect(offsetIn(viewed)).not.toBeNull()
      await press('ArrowUp')
      expect(offsetIn(label(checklist.id, 1))).toBe(pos)
    }

    // Left/Right and Right/Left across textual block boundaries
    placeInTextAt(para.id, 'First paragraph line'.length)
    await settle()
    await press('ArrowRight')
    expect(offsetInText(heading.id)).toBe(0)
    await press('ArrowLeft')
    expect(offsetInText(para.id)).toBe('First paragraph line'.length)

    placeInTextAt(heading.id, 0)
    await settle()
    await press('ArrowLeft')
    expect(offsetInText(para.id)).toBe('First paragraph line'.length)
    await press('ArrowRight')
    expect(offsetInText(heading.id)).toBe(0)
  })

  // FR-SECTION-145: Up, Right, Down (and Down, Right, Up) between textual
  // blocks preserves the shifted horizontal column instead of snapping to pos 0
  // or the end of the line, including headings with tight line-height and
  // off-screen targets.
  it('preserves shifted horizontal column on Up/Right/Down across headings, paragraphs, checklists, and views', async () => {
    const abovePara: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>First paragraph line above the heading</p>',
    }
    const heading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Table view',
    }
    const belowPara: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>Second paragraph line below the heading</p>',
    }
    const checklist = BLOCKS[BlockType.Checklist]()
    const headingBelowChecklist: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Local table',
    }
    const shownText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>Viewed paragraph text with enough width</p>',
    }
    const viewText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: shownText.id },
    }
    const headingBelowView: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Canvas view',
    }
    const items: ChecklistItemState[] = [
      'Review the table view above carefully',
      'Check the redacted private reference',
    ].map((text, index) => ({
      key: `checklist:col:${index}`,
      index,
      indent: 0,
      targetId: documentId(`0190a000-0000-7000-8000-00000000f20${index}`),
      mapping: { label: 'label', done: 'checked' },
      values: { label: text, checked: false },
      labelIsProperty: true,
      label: text,
      done: false,
      loaded: true,
      status: 'live',
    }))
    await renderPage(
      [
        abovePara,
        heading,
        belowPara,
        checklist,
        headingBelowChecklist,
        viewText,
        headingBelowView,
      ],
      new Map([[shownText.id, shownText]]),
      items,
    )

    // Give headings a tight line-height matching editor.css (`line-height: 1.2`)
    // where glyph boxes can exceed the element box in Firefox.
    for (const h2 of document.querySelectorAll<HTMLElement>('[data-flow-editor] h2')) {
      h2.style.lineHeight = '1.2'
      h2.style.fontSize = '1.4375rem'
    }

    // 1. Heading <-> Paragraph above: Up, Right, Down keeps shifted column (not 0)
    for (const startPos of [3, 6, 8]) {
      placeInTextAt(heading.id, startPos)
      await settle()
      await press('ArrowUp')
      expect(offsetInText(abovePara.id)).not.toBeNull()
      await press('ArrowRight')
      await press('ArrowDown')
      const landed = offsetInText(heading.id)
      expect(landed).not.toBeNull()
      expect(landed).toBeGreaterThanOrEqual(startPos)
    }

    // 2. Paragraph below -> Heading above -> Back: Up, Right, Down keeps column
    for (const startPos of [4, 10]) {
      placeInTextAt(belowPara.id, startPos)
      await settle()
      await press('ArrowUp')
      const inHeading = offsetInText(heading.id)
      expect(inHeading).not.toBeNull()
      expect(inHeading).toBeGreaterThan(0)
      expect(inHeading).toBeLessThan('Table view'.length)
      await press('ArrowRight')
      await press('ArrowDown')
      const landed = offsetInText(belowPara.id)
      expect(landed).not.toBeNull()
      expect(landed).toBeGreaterThan(startPos - 1)
    }

    // 3. Heading below editable checklist: Up, Right, Down keeps column (not 0)
    for (const startPos of [3, 6, 9]) {
      placeInTextAt(headingBelowChecklist.id, startPos)
      await settle()
      await press('ArrowUp')
      expect(offsetIn(label(checklist.id, 1))).not.toBeNull()
      await press('ArrowRight')
      await press('ArrowDown')
      const landed = offsetInText(headingBelowChecklist.id)
      expect(landed).not.toBeNull()
      expect(landed).toBeGreaterThan(0)
    }

    // 4. Heading below read-only text view: Up, Right, Down keeps column (not 0)
    for (const startPos of [3, 6, 9]) {
      placeInTextAt(headingBelowView.id, startPos)
      await settle()
      await press('ArrowUp')
      const viewed = blockFields(viewText.id)[0]
      if (!viewed) throw new Error('viewed text missing')
      expect(offsetIn(viewed)).not.toBeNull()
      await press('ArrowRight')
      await press('ArrowDown')
      const landed = offsetInText(headingBelowView.id)
      expect(landed).not.toBeNull()
      expect(landed).toBeGreaterThan(0)
    }

    // 5. Off-screen flow section targeted by planrs-focus-section keeps column
    const flow = document.querySelector<HTMLElement>('[data-flow-editor]')
    const canvasHeadingEl = document.querySelector<HTMLElement>(
      `[data-page-section="${headingBelowView.id}"] h2`,
    )
    if (!flow || !canvasHeadingEl) throw new Error('flow or heading missing')
    const h2Left = canvasHeadingEl.getBoundingClientRect().left
    // Push the heading far below the viewport so caretRangeFromPoint returns null.
    const spacer = document.createElement('div')
    spacer.style.height = '4000px'
    document.body.prepend(spacer)
    try {
      expect(canvasHeadingEl.getBoundingClientRect().top).toBeGreaterThan(
        window.innerHeight,
      )
      flow.dispatchEvent(
        new CustomEvent('planrs-focus-section', {
          bubbles: true,
          detail: {
            id: headingBelowView.id,
            atEnd: false,
            columnX: h2Left + 65,
          },
        }),
      )
      await settle()
      const landed = offsetInText(headingBelowView.id)
      expect(landed).not.toBeNull()
      expect(landed).toBeGreaterThan(0)
      expect(landed).toBeLessThan('Canvas view'.length)
    } finally {
      spacer.remove()
    }
  })

  // FR-SECTION-146, FR-SECTION-134, FR-SECTION-141: arrow trail and vertical
  // goal column stay intact across inline atoms (mentions), inline mark
  // boundaries, undone horizontal detours, and soft-wrapped line starts.
  it('keeps arrow trail and column across inline atoms, mark boundaries, horizontal detours, and soft wraps', async () => {
    const topPara: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>Top paragraph with plenty of words across the full line</p>',
    }
    const atomAndMarkPara: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value:
        '<p>Rich text <span data-user-id="0190a000-0000-7000-8000-000000000001">@admin</span> and <code>inline code</code> right here</p>',
    }
    const headingBelow: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Checklist view heading text',
    }
    const wrappedPara: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value:
        '<p>alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau</p>',
    }
    const headingAfterWrap: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'After wrapped paragraph',
    }
    const container = await renderPage([
      topPara,
      atomAndMarkPara,
      headingBelow,
      wrappedPara,
      headingAfterWrap,
    ])

    // 1. Up, Right (onto @admin NodeSelection), Left, Down retraces cleanly!
    const atomEl = document.querySelector<HTMLElement>(
      `[data-page-section="${atomAndMarkPara.id}"] [data-user-id]`,
    )
    if (!atomEl) throw new Error('mention atom missing')
    const atomLeft = atomEl.getBoundingClientRect().left
    const headingEl = document.querySelector<HTMLElement>(
      `[data-page-section="${headingBelow.id}"] h2`,
    )
    if (!headingEl) throw new Error('heading below missing')
    // Start in the heading just left of @admin so ArrowUp lands right before
    // @admin and ArrowRight selects the @admin NodeSelection.
    const startRange = document.createRange()
    const hText = headingEl.firstChild as Text
    let nearAtomOffset = 0
    let bestDist = Number.POSITIVE_INFINITY
    for (let i = 0; i <= hText.length; i += 1) {
      startRange.setStart(hText, i)
      startRange.setEnd(hText, i)
      const dist = Math.abs(startRange.getBoundingClientRect().left - (atomLeft - 4))
      if (dist < bestDist) {
        bestDist = dist
        nearAtomOffset = i
      }
    }
    placeInTextAt(headingBelow.id, nearAtomOffset)
    await settle()
    await press('ArrowUp')
    // Step right until the mention chip is selected via NodeSelection.
    let rightSteps = 0
    while (
      !document.querySelector('.ProseMirror-selectednode') &&
      rightSteps < 6
    ) {
      await press('ArrowRight')
      rightSteps += 1
    }
    expect(document.querySelector('.ProseMirror-selectednode')).toBe(atomEl)
    // Reverse every Right step, then Down: must return to exact starting offset!
    for (let i = 0; i < rightSteps; i += 1) {
      await press('ArrowLeft')
    }
    await press('ArrowDown')
    expect(offsetInText(headingBelow.id)).toBe(nearAtomOffset)

    // 2. Up, Right, Left, Up across an inline <code> mark boundary preserves
    // the vertical run's goal column instead of dropping it after the detour.
    const codeEl = document.querySelector<HTMLElement>(
      `[data-page-section="${atomAndMarkPara.id}"] code`,
    )
    if (!codeEl) throw new Error('code mark missing')
    const codeLeft = codeEl.getBoundingClientRect().left
    let nearCodeOffset = 0
    bestDist = Number.POSITIVE_INFINITY
    for (let i = 0; i <= hText.length; i += 1) {
      startRange.setStart(hText, i)
      startRange.setEnd(hText, i)
      const dist = Math.abs(startRange.getBoundingClientRect().left - codeLeft)
      if (dist < bestDist) {
        bestDist = dist
        nearCodeOffset = i
      }
    }
    placeInTextAt(headingBelow.id, nearCodeOffset)
    await settle()
    const startSel = window.getSelection()
    if (!startSel || startSel.rangeCount === 0) throw new Error('selection missing')
    const startX = startSel.getRangeAt(0).getBoundingClientRect().left
    await press('ArrowUp')
    await press('ArrowRight')
    await press('ArrowLeft')
    await press('ArrowUp')
    expect(offsetInText(topPara.id)).not.toBeNull()
    const topSel = window.getSelection()
    if (!topSel || topSel.rangeCount === 0) throw new Error('top selection missing')
    const topX = topSel.getRangeAt(0).getBoundingClientRect().left
    expect(Math.abs(topX - startX)).toBeLessThan(20)

    // 3. Soft-wrap line-2 start: pressing ArrowDown lands near pos 0 of the
    // heading below, never teleporting to the end of line 1.
    container.style.maxWidth = '240px'
    await settle()
    const wrapP = document.querySelector<HTMLElement>(
      `[data-page-section="${wrappedPara.id}"] p`,
    )
    if (!wrapP?.firstChild || wrapP.firstChild.nodeType !== Node.TEXT_NODE) {
      throw new Error('wrapped paragraph missing')
    }
    const wrapText = wrapP.firstChild as Text
    const charRange = document.createRange()
    charRange.setStart(wrapText, 0)
    charRange.setEnd(wrapText, 1)
    const firstLineTop = charRange.getBoundingClientRect().top
    // Find the first offset after a space whose following character sits on the
    // last visual line.
    let lastLineStartOffset = -1
    let maxTop = firstLineTop
    for (let i = 0; i < wrapText.length; i += 1) {
      charRange.setStart(wrapText, i)
      charRange.setEnd(wrapText, i + 1)
      const rect = charRange.getBoundingClientRect()
      if (rect.top > maxTop + 4) {
        maxTop = rect.top
        lastLineStartOffset = i
      }
    }
    expect(lastLineStartOffset).toBeGreaterThan(0)
    expect(wrapText.data.charAt(lastLineStartOffset - 1)).toBe(' ')
    placeInTextAt(wrappedPara.id, lastLineStartOffset)
    await settle()
    await press('ArrowDown')
    expect(offsetInText(headingAfterWrap.id)).toBe(0)
  })

  // FR-SECTION-134, FR-SECTION-108, FR-SECTION-109: page header stops retrace
  // cleanly with the arrow trail installed on `.page`.
  it('retraces ArrowDown/ArrowUp across PageTitle, PageProperties, and the first block without changing caret offset', async () => {
    const first = BLOCKS[BlockType.Text]()
    const blocks = [first]
    const pageArticle = document.createElement('article')
    pageArticle.className = 'page'
    const title = document.createElement('input')
    title.className = 'page-title-input'
    title.value = 'All features'
    title.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown') return
      if (moveFromPageHeader(blocks, title, 1)) event.preventDefault()
    })
    const table = document.createElement('table')
    table.id = 'page-properties-table'
    const row = document.createElement('tr')
    row.tabIndex = 0
    row.setAttribute('data-property-stop', '')
    row.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      if (moveFromPageHeader(blocks, row, event.key === 'ArrowDown' ? 1 : -1)) {
        event.preventDefault()
      }
    })
    const cell = document.createElement('td')
    cell.textContent = 'Status: Open'
    row.append(cell)
    table.append(row)
    const body = document.createElement('div')
    pageArticle.append(title, table, body)
    document.body.append(pageArticle)

    try {
      render(PageSectionsHarness, {
        target: body,
        props: {
          sections: blocks,
          newSectionAfterKey: null,
        },
      })
      await waitFor(() => {
        if (!isReady(first)) throw new Error('first block not ready')
      })
      await settle()

      title.focus()
      title.setSelectionRange(5, 5)
      await settle()

      await press('ArrowDown')
      expect(document.activeElement).toBe(row)

      await press('ArrowUp')
      expect(document.activeElement).toBe(title)
      expect(title.selectionStart).toBe(5)
      expect(title.selectionEnd).toBe(5)

      await press('ArrowDown')
      expect(document.activeElement).toBe(row)
      await press('ArrowDown')
      expect(offsetInText(first.id)).not.toBeNull()
      await press('ArrowUp')
      expect(document.activeElement).toBe(row)
    } finally {
      pageArticle.remove()
    }
  })

  // FR-SECTION-152: plain ArrowUp and ArrowDown across text blocks, headings,
  // multi-line text views, heading views, checklist views, and retraced
  // arrow-trail steps synchronously keep the caret below the overlaying topbar
  // without scrolling downward on ArrowUp or upward on ArrowDown.
  it('synchronously keeps the caret below the overlaying topbar across text blocks, views, and headings without reversing scroll direction', async () => {
    await page.viewport(900, 700)
    const topHeading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Top section heading',
    }
    const topText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value:
        '<p>First multi-line paragraph with enough words to wrap across multiple visual lines inside the constrained page column so line-to-line movement exercises native scrolling.</p>',
    }
    const viewedHeadingSource: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Viewed source heading',
    }
    const headingView: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: viewedHeadingSource.id },
    }
    const midHeading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Text view section',
    }
    const midText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value:
        '<p>A view can show any block of another page, not just tables and checklists. Below is a text block from the source page introduction; edit the text there and the view follows.</p>',
    }
    const viewedTextSource: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value:
        '<p>This shared source text block spans multiple wrapped lines inside the read-only view so pressing ArrowUp and ArrowDown inside the view itself must synchronously scroll the page scroller without letting the caret pass behind the top bar.</p>',
    }
    const textView: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: viewedTextSource.id },
    }
    const lowerHeading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Local table heading',
    }
    const lowerText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value:
        '<p>Paragraph below the text view and heading with plenty of words so it wraps to multiple lines and sits in the lower half of the scroll container.</p>',
    }
    const viewedChecklistSource: PageSectionEntry = {
      id: nextBlockId(),
      type: 'checklist',
    }
    const checklistView: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: viewedChecklistSource.id },
    }
    const viewedTableSource: PageSectionEntry = {
      id: nextBlockId(),
      type: 'table',
    }
    const tableView: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: viewedTableSource.id },
    }
    const viewedCanvasSource: PageSectionEntry = {
      id: nextBlockId(),
      type: 'canvas',
    }
    const canvasView: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: viewedCanvasSource.id },
    }
    const tailHeading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Final section heading',
    }
    const tailText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>Trailing paragraph at the bottom of the scrolled page.</p>',
    }

    const blocks: PageSectionEntry[] = [
      topHeading,
      topText,
      headingView,
      midHeading,
      midText,
      textView,
      lowerHeading,
      lowerText,
      checklistView,
      tableView,
      canvasView,
      tailHeading,
      tailText,
    ]
    const shownBySection = new Map<string, PageSectionEntry>([
      [headingView.id, viewedHeadingSource],
      [textView.id, viewedTextSource],
      [checklistView.id, viewedChecklistSource],
      [tableView.id, viewedTableSource],
      [canvasView.id, viewedCanvasSource],
    ])
    const viewsByBlock = new Map<string, PageSectionEntry>([
      [viewedHeadingSource.id, viewedHeadingSource],
      [viewedTextSource.id, viewedTextSource],
      [viewedChecklistSource.id, viewedChecklistSource],
      [viewedTableSource.id, viewedTableSource],
      [viewedCanvasSource.id, viewedCanvasSource],
    ])
    const tables = buildTableMaps(blocks, shownBySection)

    const shell = document.createElement('div')
    shell.className = 'app-shell'
    shell.style.cssText =
      'position: fixed; inset: 0 auto auto 0; display: grid; grid-template-columns: 520px; grid-template-rows: 340px; width: 520px; height: 340px; overflow: hidden;'
    const topbar = document.createElement('header')
    topbar.className = 'topbar'
    topbar.style.cssText =
      'grid-column: 1; grid-row: 1; align-self: start; height: 44px; z-index: 5;'
    const main = document.createElement('main')
    main.className = 'main'
    main.style.cssText =
      'grid-column: 1; grid-row: 1; padding-top: 44px; overflow-y: auto; height: 340px; box-sizing: border-box; scroll-padding-top: 52px; scroll-padding-bottom: 16px;'
    const pageArticle = document.createElement('article')
    pageArticle.className = 'page'
    pageArticle.style.cssText = 'width: 440px; margin: 0 auto; padding: 36px 24px 80px;'
    main.append(pageArticle)
    shell.append(topbar, main)
    document.body.append(shell)

    const activeCaretRect = () => {
      const active = document.activeElement
      return active instanceof HTMLElement ? measureCaretRect(active) : null
    }

    try {
      const { unmount } = render(PageSectionsHarness, {
        target: pageArticle,
        props: {
          sections: blocks,
          newSectionAfterKey: null,
          checklistItems: entries,
          checklistSupported: true,
          realCanvas: true,
          ...tables,
          resolveView: (view: ViewBlockConfig): ViewTarget => {
            const block = viewsByBlock.get(view.block)
            if (!block) return { status: 'loading' }
            return {
              status: 'ready',
              block,
              content:
                block.type === 'text'
                  ? { kind: 'text', doc: block.value ?? '' }
                  : block.type === 'heading'
                    ? {
                        kind: 'heading',
                        level: block.level ?? 2,
                        text: block.value ?? '',
                      }
                    : null,
            }
          },
          tableCellSnippet: tableCell(() => blocks) as never,
          viewTableCellSnippet: tableCell(() => blocks) as never,
        },
      })

      await waitFor(
        () => {
          for (const block of blocks) {
            const viewed = block.view
              ? viewsByBlock.get(block.view.block)
              : undefined
            if (!isReady(block, viewed)) throw new Error('not ready')
          }
        },
        { timeout: 5000 },
      )
      await settle()

      const topbarBottom = topbar.getBoundingClientRect().bottom
      const mainBottom = main.getBoundingClientRect().bottom
      expect(topbarBottom).toBe(44)
      expect(main.scrollHeight).toBeGreaterThan(main.clientHeight + 250)

      // 1. Fresh ArrowUp run from bottom to top across text, headings,
      // checklist view, multi-line text view, and heading view.
      main.scrollTop = main.scrollHeight - main.clientHeight
      placeInTextAt(tailText.id, 10)
      await settle()

      const visitedIds = new Set<string>()
      for (let step = 0; step < 44; step += 1) {
        const prevScroll = main.scrollTop
        await userEvent.keyboard('{ArrowUp}')
        await settle()
        const afterScroll = main.scrollTop
        // Moving UP must never scroll the page DOWN.
        expect(afterScroll).toBeLessThanOrEqual(prevScroll + 1)

        const rect = activeCaretRect()
        expect(rect).not.toBeNull()
        if (rect) {
          // A target shorter than the scrollport fits fully below the topbar;
          // a tall canvas view reveals its entering edge below the topbar.
          const visibleBand = mainBottom - topbarBottom
          if (rect.bottom - rect.top <= visibleBand) {
            expect(rect.top).toBeGreaterThanOrEqual(topbarBottom - 1)
            expect(rect.bottom).toBeLessThanOrEqual(mainBottom + 1)
          } else {
            expect(rect.bottom).toBeGreaterThan(topbarBottom)
            expect(rect.top).toBeLessThan(mainBottom)
          }
        }
        const active = document.activeElement
        const selectionNode = window.getSelection()?.focusNode ?? null
        const probe =
          active?.matches('[data-flow-editor]') && selectionNode
            ? selectionNode instanceof Element
              ? selectionNode
              : selectionNode.parentElement
            : active
        const secId =
          probe?.closest<HTMLElement>('[data-page-section]')?.dataset
            .pageSection
        if (secId) visitedIds.add(secId)
        if (secId === topHeading.id) break
      }
      expect(visitedIds.has(tailHeading.id)).toBe(true)
      expect(visitedIds.has(canvasView.id)).toBe(true)
      expect(visitedIds.has(tableView.id)).toBe(true)
      expect(visitedIds.has(checklistView.id)).toBe(true)
      expect(visitedIds.has(lowerHeading.id)).toBe(true)
      expect(visitedIds.has(textView.id)).toBe(true)
      expect(visitedIds.has(midHeading.id)).toBe(true)
      expect(visitedIds.has(headingView.id)).toBe(true)
      expect(visitedIds.has(topHeading.id)).toBe(true)

      // 2. Move DOWN through topHeading -> topText -> headingView -> midHeading
      // -> midText -> textView -> lowerHeading -> lowerText, then retrace UP
      // through arrowTrail without ever scrolling downward on ArrowUp or
      // letting the caret slip behind the topbar.
      let downSteps = 0
      for (let step = 0; step < 26; step += 1) {
        const prevScroll = main.scrollTop
        await userEvent.keyboard('{ArrowDown}')
        await settle()
        const afterScroll = main.scrollTop
        // Moving DOWN must never scroll the page UP.
        expect(afterScroll).toBeGreaterThanOrEqual(prevScroll - 1)
        const rect = activeCaretRect()
        expect(rect).not.toBeNull()
        if (rect) {
          expect(rect.top).toBeGreaterThanOrEqual(topbarBottom - 1)
          expect(rect.bottom).toBeLessThanOrEqual(mainBottom + 1)
        }
        downSteps += 1
        const selectionNode = window.getSelection()?.focusNode ?? null
        const active = document.activeElement
        const probe =
          active?.matches('[data-flow-editor]') && selectionNode
            ? selectionNode instanceof Element
              ? selectionNode
              : selectionNode.parentElement
            : active
        const secId =
          probe?.closest<HTMLElement>('[data-page-section]')?.dataset
            .pageSection
        if (secId === lowerText.id) break
      }
      expect(downSteps).toBeGreaterThan(6)

      // Retrace every ArrowDown step with ArrowUp (exercises arrowTrail!).
      for (let step = 0; step < downSteps; step += 1) {
        const prevScroll = main.scrollTop
        await userEvent.keyboard('{ArrowUp}')
        await settle()
        const afterScroll = main.scrollTop
        expect(afterScroll).toBeLessThanOrEqual(prevScroll + 1)
        const rect = activeCaretRect()
        expect(rect).not.toBeNull()
        if (rect) {
          expect(rect.top).toBeGreaterThanOrEqual(topbarBottom - 1)
          expect(rect.bottom).toBeLessThanOrEqual(mainBottom + 1)
        }
      }

      unmount()
    } finally {
      shell.remove()
    }
  })
})

/**
 * Where the caret is, by its place on the page rather than by element: the
 * block's index, then a text position (`field:offset`, a text block being one
 * field) or the caret before or after the block.
 */
function pagePlace(blocks: PageSectionEntry[]): string {
  const active = document.activeElement
  if (!active) return 'nowhere'
  const index = blocks.findIndex((block) =>
    document
      .querySelector(`[data-page-section="${block.id}"]`)
      ?.contains(
        active.matches('[data-flow-editor]')
          ? (window.getSelection()?.focusNode ?? null)
          : active,
      ),
  )
  const block = blocks[index]
  if (!block) return 'outside'
  if (active.matches('[data-block-start]')) return `${index} before`
  if (active.matches('[data-block-end]')) return `${index} after`
  const fields = blockFields(block.id)
  const field = active.matches('[data-flow-editor]')
    ? 0
    : fields.findIndex((entry) => entry === active || entry.contains(active))
  const host = active.matches('[data-flow-editor]')
    ? document.querySelector<HTMLElement>(
        `[data-flow-editor] [data-page-section="${block.id}"] :is(p, h1, h2, h3)`,
      )
    : (fields[field] ?? null)
  const selection = window.getSelection()
  let offset = '-'
  if (host && selection?.focusNode && host.contains(selection.focusNode)) {
    const range = document.createRange()
    range.setStart(host, 0)
    range.setEnd(selection.focusNode, selection.focusOffset)
    offset = String(range.toString().length)
  }
  return `${index} field ${field}:${offset}`
}

describe('a view moves the caret exactly as the block it shows', () => {
  // FR-SECTION-139, FR-SECTION-141: the same keys over a block and over a view
  // of a block of the same kind, between the same neighbors, visit the same
  // places.
  it.each(VIEWABLE_BLOCK_TYPES.map((kind) => [kind]))(
    'a view of %s',
    async (kind) => {
      // The neighbors' lines reach past every block's content, so a run of
      // ArrowUp or ArrowDown from either end of them keeps a column at the
      // start or past the end of each line it crosses: the walk compares
      // where the keys go, not how far a view's frame indents its text.
      await page.viewport(1024, 768)
      const LONG =
        'a line of page text that reaches well past the content of every block'
      const walk = async (
        middle: PageSectionEntry,
        shown?: PageSectionEntry,
      ) => {
        const above: PageSectionEntry = {
          ...BLOCKS[BlockType.Text](),
          value: `<p>${LONG}</p>`,
        }
        const below: PageSectionEntry = {
          ...BLOCKS[BlockType.Text](),
          value: `<p>${LONG}</p>`,
        }
        const blocks: PageSectionEntry[] = [above, middle, below]
        const shownBySection = new Map<string, PageSectionEntry>(
          shown ? [[middle.id, shown]] : [],
        )
        const viewsByBlock = new Map<string, PageSectionEntry>(
          shown ? [[shown.id, shown]] : [],
        )
        const tables = buildTableMaps(blocks, shownBySection)
        const { unmount } = render(PageSectionsHarness, {
          sections: blocks,
          newSectionAfterKey: null,
          checklistItems: entries,
          checklistSupported: true,
          realCanvas: true,
          ...tables,
          resolveView: (view: ViewBlockConfig): ViewTarget => {
            const block = viewsByBlock.get(view.block)
            if (!block) return { status: 'loading' }
            return {
              status: 'ready',
              block,
              content:
                block.type === 'text'
                  ? { kind: 'text', doc: block.value ?? '' }
                  : block.type === 'heading'
                    ? {
                        kind: 'heading',
                        level: block.level ?? 2,
                        text: block.value ?? '',
                      }
                    : null,
            }
          },
          tableCellSnippet: tableCell(() => blocks) as never,
          viewTableCellSnippet: tableCell(() => blocks) as never,
        })
        await waitFor(
          () => {
            for (const block of blocks) {
              const viewed = block.view
                ? viewsByBlock.get(block.view.block)
                : undefined
              if (!isReady(block, viewed)) throw new Error('not ready')
            }
          },
          { timeout: 5000 },
        )
        await settle()
        const places: string[] = []
        const run = async (
          start: () => boolean,
          key: ArrowKey,
          times: number,
        ) => {
          start()
          await settle()
          places.push(`start ${pagePlace(blocks)}`)
          for (let step = 0; step < times; step += 1) {
            await press(key)
            places.push(`${key} ${pagePlace(blocks)}`)
          }
        }
        await run(() => placeInText(above, false), 'ArrowRight', LONG.length + 40)
        await run(() => placeInText(below, true), 'ArrowLeft', LONG.length + 40)
        await run(() => placeInText(above, false), 'ArrowDown', 6)
        await run(() => placeInText(below, true), 'ArrowUp', 6)
        unmount()
        return places
      }

      const block = BLOCKS[kind]()
      const fixture = viewOf(kind)
      const plain = await walk(block)
      const viewed = await walk(fixture.create(), fixture.shows)
      expect(viewed).toEqual(plain)
    },
    120_000,
  )
})

describe('arrow keys and their opposites across every pair of blocks', () => {
  it('has a fixture for every block type and a view of every other one', () => {
    expect(Object.keys(FIXTURES).sort()).toEqual([...BLOCK_TYPES].sort())
    expect(
      FIXTURES[BlockType.View].map((fixture) => fixture.shows?.type),
    ).toEqual(VIEWABLE_BLOCK_TYPES)
  })

  // FR-SECTION-134, FR-SECTION-135–140, FR-CHECK-101, FR-CHECK-102
  it.each(PAIRS)('%s', async (_name, from, to) => {
    const { blocks } = await renderPair(from, to)
    const [first, second] = blocks
    if (!first || !second) throw new Error('blocks missing')
    const failures: string[] = []
    for (const [place, put] of boundaryPlaces(first, second)) {
      for (const key of ARROWS) {
        // A position this pair does not have: no field, or no caret beside a
        // block (a view of text has none).
        if (!put()) break
        await settle()
        const start = where()
        await userEvent.keyboard(`{${key}}`)
        await settle()
        const moved = where()
        // FR-SECTION-134 holds for a key that moved the caret.
        if (sameSpot(moved, start)) continue
        await userEvent.keyboard(`{${OPPOSITE[key]}}`)
        await settle()
        const back = where()
        if (!sameSpot(back, start)) {
          failures.push(
            `${place}: ${key} then ${OPPOSITE[key]} went ${describeSpot(start)} → ${describeSpot(moved)} → ${describeSpot(back)}`,
          )
        }
      }
    }
    expect(failures).toEqual([])
  })
})
