import { render, waitFor } from '@testing-library/svelte'
import { createRawSnippet } from 'svelte'
import { cdp } from 'vitest/browser'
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
import {
  blockFields,
  focusBlockEnd,
  focusSectionTarget,
} from '@/lib/navigation/focusNavigation'
import { focusAdjacentPageSection } from '@/lib/navigation/pageSectionFocus'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'

export const SOURCE = documentId('0190a000-0000-7000-8000-00000000e000')

let blockCounter = 0
export function nextBlockId(): SectionId {
  blockCounter += 1
  const suffix = blockCounter.toString(16).padStart(12, '0')
  return trySectionId(`0190a000-0000-7000-8000-${suffix}`) as SectionId
}

export interface Fixture {
  name: string

  create: () => PageSectionEntry

  shows?: PageSectionEntry
}

export const entries: ChecklistItemState[] = ['first entry', 'second entry'].map(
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

export const BLOCKS = {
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
  [BlockType.Recurring]: () => ({
    id: nextBlockId(),
    type: 'recurring',
    recurring: { title: 'Chores' },
  }),
} satisfies Record<BlockType, () => PageSectionEntry>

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

export const FIXTURES = {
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
  [BlockType.Recurring]: [
    { name: 'recurring', create: BLOCKS[BlockType.Recurring] },
  ],
} satisfies Record<BlockType, readonly Fixture[]>

const ALL_FIXTURES: Fixture[] = BLOCK_TYPES.flatMap((kind) => FIXTURES[kind])

function primaryFixture(kind: BlockType): Fixture {
  const fixture = FIXTURES[kind][0]
  if (!fixture) throw new Error(`missing fixture for ${kind}`)
  return fixture
}

const TEXT_FIXTURE = primaryFixture(BlockType.Text)

const CLASS_FIXTURES: readonly Fixture[] = [
  TEXT_FIXTURE,
  primaryFixture(BlockType.Checklist),
  primaryFixture(BlockType.Table),
  primaryFixture(BlockType.Image),
  primaryFixture(BlockType.Link),
]

export const PAIRS: Array<[string, Fixture, Fixture]> = (() => {
  const seen = new Set<string>()
  const pairs: Array<[string, Fixture, Fixture]> = []
  const add = (from: Fixture, to: Fixture) => {
    const label = `${from.name} → ${to.name}`
    if (seen.has(label)) return
    seen.add(label)
    pairs.push([label, from, to])
  }
  for (const from of CLASS_FIXTURES) {
    for (const to of CLASS_FIXTURES) {
      add(from, to)
    }
  }
  for (const fixture of ALL_FIXTURES) {
    add(TEXT_FIXTURE, fixture)
    add(fixture, TEXT_FIXTURE)
  }
  return pairs
})()

export const OPPOSITE = {
  ArrowLeft: 'ArrowRight',
  ArrowRight: 'ArrowLeft',
  ArrowUp: 'ArrowDown',
  ArrowDown: 'ArrowUp',
} as const
export type ArrowKey = keyof typeof OPPOSITE
export const ARROWS = Object.keys(OPPOSITE) as ArrowKey[]

export interface Spot {
  element: Element | null
  node: Node | null
  offset: number | null
}

export function where(): Spot {
  const element = document.activeElement
  const selection = window.getSelection()
  const node = selection?.focusNode ?? null
  if (!element || !node || !element.contains(node)) {
    return { element, node: null, offset: null }
  }
  const leaf = leafPoint(node, selection?.focusOffset ?? 0)
  return { element, node: leaf.node, offset: leaf.offset }
}

export function describeSpot(spot: Spot): string {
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

export function sameSpot(a: Spot, b: Spot): boolean {
  return a.element === b.element && a.node === b.node && a.offset === b.offset
}

export function settle(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

export function tableCell(sections: () => PageSectionEntry[]) {
  return createRawSnippet(() => ({
    render: () => '<div class="table-cell" tabindex="0">cell</div>',
    setup: (cell: Element) => {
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

export function buildTableMaps(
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

export function fieldsOf(block: PageSectionEntry, shown?: PageSectionEntry): number {
  switch (block.type) {
    case 'checklist':
      return entries.length
    case 'table':
    case 'canvas':
    case 'image':
      return 1
    case 'view':
      return shown ? (isFlowBlock(shown) ? 1 : fieldsOf(shown)) : 0
    default:
      return 0
  }
}

export function isReady(block: PageSectionEntry, shown?: PageSectionEntry): boolean {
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

export async function renderPair(from: Fixture, to: Fixture) {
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

export function placeInText(block: PageSectionEntry, atEnd: boolean): boolean {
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

export function placeInTextAt(id: string, offset: number): void {
  const host = document.querySelector<HTMLElement>(
    `[data-flow-editor] [data-page-section="${id}"] :is(p, h1, h2, h3)`,
  )
  const textNode = host?.firstChild
  if (!host || !textNode) throw new Error(`text node missing for ${id}`)
  const clamped = Math.max(
    0,
    Math.min(offset, textNode.textContent?.length ?? 0),
  )
  const detail = { node: textNode, offset: clamped, placed: false }
  host.dispatchEvent(
    new CustomEvent('planrs-place-caret', { detail, bubbles: true }),
  )
  if (!detail.placed) throw new Error(`failed to place caret in ${id}`)
}

export function placeInElementAt(element: HTMLElement, offset: number): void {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  const textNode = walker.nextNode()
  if (!textNode) throw new Error('element text node missing')
  const clamped = Math.max(
    0,
    Math.min(offset, textNode.textContent?.length ?? 0),
  )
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

type Placer = () => boolean

function focusIfThere(selector: string): boolean {
  const found = document.querySelector<HTMLElement>(selector)
  found?.focus()
  return found !== null
}

export function fieldEdge(id: string, side: 'first' | 'last'): boolean {
  const fields = blockFields(id)
  const field = side === 'first' ? fields[0] : fields.at(-1)
  if (!field) return false
  focusSectionTarget(field, side === 'first' ? 1 : -1)
  return true
}

export function boundaryPlaces(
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

export function label(id: string, index: number): HTMLElement {
  const found = document.querySelectorAll<HTMLElement>(
    `[data-page-section="${id}"] .check-row .rich-text-content`,
  )[index]
  if (!found) throw new Error(`entry ${index} of ${id} missing`)
  return found
}

export function caretBeside(side: 'start' | 'end', id: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(
    `[data-block-${side}="${id}"]`,
  )
  if (!found) throw new Error(`caret ${side} ${id} missing`)
  return found
}

export function offsetIn(element: HTMLElement): number | null {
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

export function offsetInText(id: string): number | null {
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

const ARROW_KEY_CODES: Record<ArrowKey, number> = {
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
}

export async function dispatchArrow(key: ArrowKey): Promise<void> {
  const session = cdp() as unknown as {
    send: (method: string, params: object) => Promise<unknown>
  }
  const code = ARROW_KEY_CODES[key]
  await Promise.all([
    session.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code: key,
      windowsVirtualKeyCode: code,
      nativeVirtualKeyCode: code,
    }),
    session.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: key,
      windowsVirtualKeyCode: code,
      nativeVirtualKeyCode: code,
    }),
  ])
  await Promise.resolve()
}

export async function press(key: ArrowKey): Promise<void> {
  await dispatchArrow(key)
}


export function expectedBlockContract(
  block: PageSectionEntry,
  shown?: PageSectionEntry,
): { fields: number; hasBlockEdges: boolean } {
  const viewed = block.type === 'view' ? shown : block
  const hasBlockEdges = !(viewed && isFlowBlock(viewed))
  const fields =
    block.type === 'heading' || block.type === 'map'
      ? 1
      : fieldsOf(block, shown)
  return { fields, hasBlockEdges }
}

