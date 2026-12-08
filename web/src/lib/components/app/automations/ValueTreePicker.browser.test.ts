import { render, screen, within } from '@testing-library/svelte'
import { SvelteMap } from 'svelte/reactivity'
import { page, userEvent } from 'vitest/browser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type PageBlock, pageVariables } from '@/lib/app/automations/automationValues'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
import { pageSectionsState } from '@/lib/app/page/pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { loadEntryChecklistPreview, loadTablePreview } from '@/lib/app/page/viewPreviews'
import { type AutomationHandle, type PageVariable, variableDescription, variableKey } from '@/lib/models/automations/automations'
import { newDocumentId, newSectionId } from '@/lib/models/ids'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import ValueTreePicker from './ValueTreePicker.svelte'

// Both checklist entries and table columns/rows are read synchronously from `inside`.
vi.mock('@/lib/app/page/viewPreviews', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/app/page/viewPreviews')>()
  return {
    ...original,
    loadEntryChecklistPreview: vi.fn(original.loadEntryChecklistPreview),
    loadTablePreview: vi.fn(original.loadTablePreview),
  }
})

/*
 * FR-AUTO-051, FR-AUTO-057, FR-AUTO-080, FR-AUTO-090, FR-AUTO-093–097: the
 * value picker is a modal dialog holding a tree of the page's values (the
 * WAI-ARIA tree view: one tab stop, the arrow keys inside it) beside a
 * preview of the node in focus, in Chromium.
 */

function placed(handle: AutomationHandle, path: string[], name: string, extra: Partial<PageVariable> = {}): PageVariable {
  return {
    key: variableKey(handle),
    label: handle.source?.label ?? name,
    description: variableDescription(handle),
    path,
    name,
    handle,
    ...extra,
  }
}

const status = placed(
  { kind: 'property', name: 'Status', type: 'string', source: { kind: 'property', label: 'Status' } },
  ['Properties'],
  'Status',
  { value: 'Draft' },
)
const meta = placed(
  { kind: 'property', name: 'Meta', type: 'dict', source: { kind: 'property', label: 'Meta' } },
  ['Properties'],
  'Meta',
)
const stage = placed(
  { kind: 'property', name: 'Meta', type: 'string', path: ['stage'], source: { kind: 'property', label: 'Meta › stage' } },
  ['Properties', 'Meta'],
  'stage',
  { value: 'beta' },
)
const tasks = placed(
  {
    kind: 'list',
    block: 'b1',
    in_page: true,
    fields: { checked: { name: 'checked', type: 'boolean' }, label: { name: 'label', type: 'string' } },
    source: { kind: 'checklist', label: 'Tasks', block: 'b1' },
  },
  [],
  'Checklist: Tasks',
)
const entry = placed(
  {
    kind: 'object',
    fields: {
      checked: { name: 'checked', block: 'e1', type: 'boolean' },
      label: { name: 'label', block: 'e1', type: 'string' },
    },
    source: { kind: 'entry', label: 'Tasks › Entry 1', block: 'b1' },
  },
  ['Checklist: Tasks'],
  'Entry 1',
  { preview: 'Write spec' },
)
const checked = placed(
  { kind: 'property', name: 'checked', block: 'e1', type: 'boolean', source: { kind: 'entry', label: 'Tasks › Entry 1 › checked' } },
  ['Checklist: Tasks', 'Entry 1'],
  'checked',
  { hints: ['', 'Write spec'], value: 'true' },
)
const label = placed(
  { kind: 'property', name: 'label', block: 'e1', type: 'string', source: { kind: 'entry', label: 'Tasks › Entry 1 › label' } },
  ['Checklist: Tasks', 'Entry 1'],
  'label',
  { hints: ['', 'Write spec'], value: 'Write spec' },
)
const cell = placed(
  { kind: 'property', name: 'Owner', document: 'r1', type: 'string', source: { kind: 'cell', label: 'Plan › Row 1 › Owner' } },
  ['Table: Plan', 'Row 1'],
  'Owner',
  { hints: ['', 'Launch'], value: 'Ana' },
)

const variables = [status, meta, stage, tasks, entry, checked, label, cell]

function dialog(): HTMLDialogElement {
  const element = document.querySelector('dialog')
  if (!element) throw new Error('no dialog')
  return element
}

function tree(): HTMLElement {
  return within(dialog()).getByRole('tree', { name: 'Values of this page' })
}

function item(name: string): HTMLElement {
  return within(tree()).getByRole('treeitem', { name: new RegExp(`^${name}`) })
}

function shown(): string[] {
  return within(tree())
    .getAllByRole('treeitem')
    .map((node) => node.querySelector('.value-tree-label')?.textContent ?? '')
}

/** What an element says, its white space as one space. */
function text(element: Element): string {
  return (element.textContent ?? '').replace(/\s+/g, ' ')
}

function preview(): HTMLElement {
  const element = dialog().querySelector<HTMLElement>('.value-tree-preview')
  if (!element) throw new Error('no preview')
  return element
}

async function open(name = 'Add a value…'): Promise<HTMLElement> {
  const trigger = screen.getByRole('button', { name })
  await userEvent.click(trigger)
  await expect.poll(() => document.querySelector('dialog')?.matches(':modal')).toBe(true)
  return trigger
}

describe('ValueTreePicker', () => {
  afterEach(async () => {
    document.querySelector('.scroll-spacer')?.remove()
    window.scrollTo(0, 0)
    await page.viewport(414, 896)
  })

  // FR-AUTO-051, FR-AUTO-093, FR-AUTO-097: a modal dialog over a page that
  // does not scroll under it; the preview under the tree when narrow.
  it('opens a modal dialog of the page\'s values, the page under it still', async () => {
    const spacer = document.createElement('div')
    spacer.className = 'scroll-spacer'
    spacer.style.height = '3000px'
    document.body.append(spacer)
    render(ValueTreePicker, { variables, onpick: vi.fn() })
    window.scrollTo(0, 400)
    // The press scrolls its button into view; the dialog moves nothing after.
    await open()
    const scrolled = window.scrollY
    expect(scrolled).toBeGreaterThan(0)
    expect(within(dialog()).getByRole('heading', { level: 1, name: 'Pick a value' })).toBeInTheDocument()
    expect(dialog()).toHaveAccessibleName('Pick a value')
    expect(document.activeElement).toBe(within(dialog()).getByRole('searchbox', { name: "Search the page's values" }))
    // prevent-page-scroll-under-modal-dialog: scrolling stays in the dialog.
    expect(getComputedStyle(dialog()).overscrollBehaviorY).toBe('contain')
    expect(getComputedStyle(dialog(), '::backdrop').overflow).toBe('hidden')
    expect(getComputedStyle(dialog(), '::backdrop').overscrollBehaviorY).toBe('contain')
    expect(shown()).toEqual(['This page', 'Properties', 'Checklist: Tasks', 'Table: Plan'])
    expect(item('This page')).toHaveAttribute('aria-expanded', 'true')
    expect(item('Properties')).toHaveAttribute('aria-level', '2')
    expect(item('Properties')).toHaveAttribute('aria-setsize', '3')
    expect(item('Properties')).toHaveAttribute('aria-posinset', '1')
    // One tab stop in the tree.
    expect(within(tree()).getAllByRole('treeitem').filter((node) => node.tabIndex === 0)).toEqual([item('This page')])
    await userEvent.keyboard('{ArrowDown}{End}')
    expect(document.activeElement).toBe(item('Table: Plan'))
    expect(window.scrollY).toBe(scrolled)
    // Narrow: the preview lies under the tree.
    const treeBox = tree().getBoundingClientRect()
    expect(preview().getBoundingClientRect().top).toBeGreaterThanOrEqual(treeBox.bottom)
    // Wide: beside it.
    await page.viewport(1000, 800)
    await expect.poll(() => preview().getBoundingClientRect().left >= tree().getBoundingClientRect().right).toBe(true)
  })

  // FR-AUTO-093, FR-AUTO-094, FR-AUTO-080, FR-AUTO-097
  it('moves through the tree by its keys, previews the node in focus, and picks', async () => {
    const onpick = vi.fn()
    const { container } = render(ValueTreePicker, { variables, onpick })
    const trigger = await open()
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(item('This page'))
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(item('Properties'))
    expect(text(preview())).toMatch(/Holds\s*2 values/)
    // Enter expands a node that cannot be picked; Right too.
    await userEvent.keyboard('{Enter}')
    expect(item('Properties')).toHaveAttribute('aria-expanded', 'true')
    await userEvent.keyboard('{Enter}')
    expect(item('Properties')).toHaveAttribute('aria-expanded', 'false')
    await userEvent.keyboard('{ArrowRight}')
    expect(item('Properties')).toHaveAttribute('aria-expanded', 'true')
    expect(document.activeElement).toBe(item('Properties'))
    await userEvent.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(item('Status'))
    // The preview: its name, its type in words, and what it holds now.
    expect(within(preview()).getByRole('heading', { level: 2, name: 'Status' })).toBeInTheDocument()
    expect(text(preview())).toMatch(/Type\s*text/)
    expect(text(preview())).toMatch(/Now\s*Draft/)
    expect(item('Status')).toHaveAccessibleDescription(/Type\s*text\s*Now\s*Draft/)
    // Left goes to the node holding it, then collapses it.
    await userEvent.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(item('Properties'))
    await userEvent.keyboard('{ArrowLeft}')
    expect(item('Properties')).toHaveAttribute('aria-expanded', 'false')
    await userEvent.keyboard('{End}')
    expect(document.activeElement).toBe(item('Table: Plan'))
    await userEvent.keyboard('{Home}')
    expect(document.activeElement).toBe(item('This page'))
    // Type-ahead.
    await userEvent.keyboard('c')
    expect(document.activeElement).toBe(item('Checklist: Tasks'))
    // A node that holds more is a value too: its type, and what lies in it.
    expect(text(preview())).toMatch(/Type\s*\[\]\{ checked: boolean, label: text \}/)
    expect(text(within(preview()).getByRole('list', { name: 'In Checklist: Tasks' }))).toMatch(/Entry 1\s*Write spec/)
    // Expand, into it, expand, into it.
    await userEvent.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}')
    expect(document.activeElement).toBe(item('checked'))
    expect(item('Entry 1')).toHaveAttribute('aria-level', '3')
    expect(item('checked')).toHaveAttribute('aria-level', '4')
    // Picked by its own button.
    await userEvent.click(within(preview()).getByRole('button', { name: 'Pick checked' }))
    expect(onpick).toHaveBeenCalledWith(checked.key)
    await expect.poll(() => container.querySelector('dialog')).toBeNull()
    await expect.poll(() => document.activeElement).toBe(trigger)
    // Enter picks a value that holds more, which never opens it.
    await open()
    await userEvent.click(item('Checklist: Tasks'))
    expect(item('Checklist: Tasks')).toHaveAttribute('aria-expanded', 'false')
    await userEvent.keyboard('{Enter}')
    expect(onpick).toHaveBeenLastCalledWith(tasks.key)
    await expect.poll(() => document.activeElement).toBe(trigger)
  })

  // FR-AUTO-080: a press on a node's arrow expands it; on its name, shows it.
  it('expands a node by its arrow and shows it by its name', async () => {
    render(ValueTreePicker, { variables, onpick: vi.fn() })
    await open()
    const arrow = item('Table: Plan').querySelector<HTMLElement>('.value-tree-toggle')
    if (!arrow) throw new Error('no arrow')
    expect(arrow.getBoundingClientRect().width).toBeGreaterThanOrEqual(24)
    await userEvent.click(arrow)
    expect(item('Table: Plan')).toHaveAttribute('aria-expanded', 'true')
    await userEvent.click(item('Row 1'))
    expect(item('Row 1')).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(item('Row 1'))
    expect(within(preview()).getByRole('heading', { name: 'Row 1' })).toBeInTheDocument()
    expect(text(preview())).toMatch(/Owner\s*Ana/)
  })

  // FR-AUTO-095
  it('searches the whole tree, keeping where each match lies, and restores it', async () => {
    render(ValueTreePicker, { variables, onpick: vi.fn() })
    await open()
    await userEvent.click(item('Properties'))
    await userEvent.keyboard('{ArrowRight}')
    expect(shown()).toEqual(['This page', 'Properties', 'Status', 'Meta', 'Checklist: Tasks', 'Table: Plan'])
    const search = within(dialog()).getByRole('searchbox')
    await userEvent.type(search, 'write')
    expect(shown()).toEqual(['This page', 'Checklist: Tasks', 'Entry 1'])
    expect(item('Checklist: Tasks')).toHaveAttribute('aria-expanded', 'true')
    expect(item('Entry 1')).toHaveAttribute('aria-expanded', 'false')
    expect(item('Entry 1').tabIndex).toBe(0)
    expect(within(preview()).getByRole('heading', { name: 'Entry 1' })).toBeInTheDocument()
    await userEvent.fill(search, 'nothing like it')
    expect(shown()).toEqual(['This page'])
    expect(within(dialog()).getByRole('status')).toHaveTextContent('No value matches “nothing like it”.')
    await userEvent.fill(search, 'stage')
    expect(shown()).toEqual(['This page', 'Properties', 'Meta', 'stage'])
    await userEvent.fill(search, '')
    // The expansion before the search, and the focus on what holds the match.
    expect(shown()).toEqual(['This page', 'Properties', 'Status', 'Meta', 'Checklist: Tasks', 'Table: Plan'])
    expect(item('Meta').tabIndex).toBe(0)
    // Down from the search goes into the tree; Enter would send no form.
    await userEvent.click(search)
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(item('Meta'))
  })

  // FR-AUTO-097
  it('closes on Escape and by Close, picking nothing, focus back on its button', async () => {
    const onpick = vi.fn()
    render(ValueTreePicker, { variables, onpick })
    const trigger = await open()
    await userEvent.keyboard('{ArrowDown}{ArrowDown}')
    await userEvent.keyboard('{Escape}')
    await expect.poll(() => document.querySelector('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    await open()
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Close' }))
    await expect.poll(() => document.querySelector('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(onpick).not.toHaveBeenCalled()
  })

  // FR-AUTO-057, FR-AUTO-096
  it('opens on the value a variable has, every node holding it expanded', async () => {
    const onpick = vi.fn()
    render(ValueTreePicker, { variables, current: checked.key, label: 'Change', onpick })
    await open('Change')
    expect(dialog()).toHaveAccessibleName('Change the value')
    await expect.poll(() => document.activeElement).toBe(item('checked'))
    expect(item('Checklist: Tasks')).toHaveAttribute('aria-expanded', 'true')
    expect(item('Entry 1')).toHaveAttribute('aria-expanded', 'true')
    expect(item('Properties')).toHaveAttribute('aria-expanded', 'false')
    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(onpick).toHaveBeenCalledWith(label.key)
  })

  // FR-AUTO-090: a view only points at another page's block; the tree of
  // the page's values holds nothing of it.
  it('offers nothing of a view', async () => {
    const [checklist, own, view] = [newSectionId(), newSectionId(), newSectionId()]
    const blocks = [
      { id: checklist, type: 'checklist' },
      { id: view, type: 'view', view: { $ref: newDocumentId(), block: newSectionId() } },
    ] as typeof pageSectionsState.pageSections
    routingState.selectedId = newDocumentId()
    pagePropertiesState.pageProperties = {}
    pageDocumentState.snapshot = {
      shape: null,
      sections: {},
      properties: {},
      blocks,
      inside: { [checklist]: [{ id: own, type: 'entry', parent: checklist, checked: false, label: 'Draft' }] },
    }
    pageSectionsState.pageSections = blocks
    render(ValueTreePicker, { variables: pageVariables(), onpick: vi.fn() })
    await open()
    expect(shown()).toEqual(['This page', 'Properties', 'Checklist: Checklist 1'])
    await userEvent.click(item('Checklist: Checklist 1'))
    await userEvent.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}')
    expect(shown()).toEqual(['This page', 'Properties', 'Checklist: Checklist 1', 'Entry 1', 'checked', 'label'])
    expect(document.activeElement).toBe(item('checked'))
    expect(text(preview())).toMatch(/Now\s*false/)
  })

  // FR-AUTO-098: the checklist or table holding the node in focus, drawn as
  // a view's preview draws it, with the part in focus marked.
  describe('the block holding the node in focus', () => {
    const PAGE = newDocumentId()
    const COUNT = 30
    const entryBlocks: CoreBlock[] = Array.from({ length: COUNT }, (_, index) => ({
      id: `e${index + 1}`,
      type: 'entry',
      parent: 'b1',
      label: `Task ${index + 1}`,
      checked: index % 2 === 0,
    }))
    const tableBlocks: CoreBlock[] = [
      { id: 'ca', type: 'column', parent: 'b2', name: 'Name', columnType: 'string' },
      { id: 'cb', type: 'column', parent: 'b2', name: 'Owner', columnType: 'string' },
      {
        id: 'r1',
        type: 'row',
        parent: 'b2',
        ca: { type: 'string', value: 'Name of r1' },
        cb: { type: 'string', value: 'Owner of r1' },
      },
      {
        id: 'r2',
        type: 'row',
        parent: 'b2',
        ca: { type: 'string', value: 'Name of r2' },
        cb: { type: 'string', value: 'Owner of r2' },
      },
    ]
    // A table wider than the preview: a cell of its last column lies to the
    // right of what the drawn block shows first.
    const wideTableBlocks: CoreBlock[] = [
      ...Array.from({ length: 8 }, (_, index) => ({
        id: `w${index + 1}`,
        type: 'column',
        parent: 'b3',
        name: `Column ${index + 1} with a rather long name`,
        columnType: 'string',
      })),
      {
        id: 'q1',
        type: 'row',
        parent: 'b3',
        ...Object.fromEntries(
          Array.from({ length: 8 }, (_, index) => [
            `w${index + 1}`,
            { type: 'string', value: `Column ${index + 1} with a rather long name of q1` },
          ]),
        ),
      },
    ]
    const blocks: Record<string, PageSectionEntry> = {
      b1: { id: 'b1', type: 'checklist' } as PageSectionEntry,
      b2: { id: 'b2', type: 'table' } as PageSectionEntry,
      b3: { id: 'b3', type: 'table' } as PageSectionEntry,
    }
    const insideByBlock: Record<string, CoreBlock[]> = {
      b1: entryBlocks,
      b2: tableBlocks,
      b3: wideTableBlocks,
    }
    const blockOf = (id: string): PageBlock | null =>
      blocks[id] ? { pageId: PAGE, block: blocks[id], inside: insideByBlock[id] ?? [] } : null

    const drawnVariables: PageVariable[] = [
      status,
      placed(
        {
          kind: 'list',
          block: 'b1',
          in_page: true,
          fields: { checked: { name: 'checked', type: 'boolean' } },
          source: { kind: 'checklist', label: 'Tasks', block: 'b1' },
        },
        [],
        'Checklist: Tasks',
        { place: { block: 'b1' } },
      ),
      ...entryBlocks.flatMap((block, index) => {
        const name = `Entry ${index + 1}`
        const place = { block: 'b1', entry: block.id }
        return [
          placed(
            {
              kind: 'object',
              fields: { checked: { name: 'checked', block: block.id, type: 'boolean' } },
              source: { kind: 'entry', label: `Tasks › ${name}`, block: 'b1' },
            },
            ['Checklist: Tasks'],
            name,
            { preview: `Task ${index + 1}`, place },
          ),
          placed(
            {
              kind: 'property',
              name: 'checked',
              block: block.id,
              type: 'boolean',
              source: { kind: 'entry', label: `Tasks › ${name} › checked`, block: 'b1' },
            },
            ['Checklist: Tasks', name],
            'checked',
            { value: String(block.checked), place: { ...place, field: 'checked' } },
          ),
        ]
      }),
      placed(
        {
          kind: 'list',
          block: 'b2',
          fields: { name: { name: 'title', type: 'string' } },
          source: { kind: 'table', label: 'Plan', block: 'b2' },
        },
        [],
        'Table: Plan',
        { place: { block: 'b2' } },
      ),
      ...['r1', 'r2'].flatMap((row, index) => {
        const name = `Row ${index + 1}`
        return [
          placed(
            {
              kind: 'object',
              fields: { name: { name: 'title', document: row, type: 'string' } },
              source: { kind: 'row', label: `Plan › ${name}`, block: 'b2' },
            },
            ['Table: Plan'],
            name,
            { place: { block: 'b2', row } },
          ),
          ...[
            ['ca', 'Name', 'title'],
            ['cb', 'Owner', 'Owner'],
          ].map(([column, label, property]) =>
            placed(
              {
                kind: 'property',
                name: property,
                document: row,
                type: 'string',
                source: { kind: 'cell', label: `Plan › ${name} › ${label}`, block: 'b2' },
              },
              ['Table: Plan', name],
              label,
              {
                value: `${label} of ${row}`,
                drawn: { value: `${label} of ${row}` },
                place: { block: 'b2', row, column },
              },
            ),
          ),
        ]
      }),
    ]

    const wideVariables: PageVariable[] = [
      placed(
        {
          kind: 'list',
          block: 'b3',
          fields: { last: { name: 'Last', type: 'string' } },
          source: { kind: 'table', label: 'Wide', block: 'b3' },
        },
        [],
        'Table: Wide',
        { place: { block: 'b3' } },
      ),
      placed(
        {
          kind: 'object',
          fields: { last: { name: 'Last', document: 'q1', type: 'string' } },
          source: { kind: 'row', label: 'Wide › Row 1', block: 'b3' },
        },
        ['Table: Wide'],
        'Row 1',
        { place: { block: 'b3', row: 'q1' } },
      ),
      placed(
        {
          kind: 'property',
          name: 'Last',
          document: 'q1',
          type: 'string',
          source: { kind: 'cell', label: 'Wide › Row 1 › Last', block: 'b3' },
        },
        ['Table: Wide', 'Row 1'],
        'Last',
        { value: 'far right', place: { block: 'b3', row: 'q1', column: 'w8' } },
      ),
    ]

    function drawn(): HTMLElement | null {
      return dialog().querySelector<HTMLElement>('.value-tree-drawn')
    }

    function marked(): Element[] {
      return Array.from(drawn()?.querySelectorAll('[data-marked]') ?? [])
    }

    function entryItem(n: number): HTMLElement {
      return within(tree()).getByRole('treeitem', { name: new RegExp(`^Entry ${n} `) })
    }

    /** Whether `part` lies wholly in what `container` shows. */
    function inSight(part: Element, container: Element): boolean {
      const outer = container.getBoundingClientRect()
      const inner = part.getBoundingClientRect()
      return inner.top >= outer.top && inner.bottom <= outer.bottom && inner.left >= outer.left && inner.right <= outer.right
    }

    afterEach(() => {
      vi.mocked(loadEntryChecklistPreview).mockClear()
      vi.mocked(loadTablePreview).mockClear()
    })

    it('draws a checklist with its entries, an entry’s tick marked and in sight', async () => {
      render(ValueTreePicker, { variables: drawnVariables, blockOf, onpick: vi.fn() })
      await open()
      const height = dialog().getBoundingClientRect().height
      // "This page" and a property draw no block.
      await userEvent.click(item('This page'))
      expect(drawn()).toBeNull()
      await userEvent.click(item('Checklist: Tasks'))
      await expect.poll(() => drawn()?.querySelectorAll('.view-block-entry').length).toBe(COUNT)
      expect(text(drawn() as HTMLElement)).toMatch(/Checklist\s*30 entries/)
      expect(marked()).toEqual([])
      // The block is a picture: inert, and not read twice by assistive
      // technology; the details stay the tree item's description.
      expect(drawn()).toHaveAttribute('inert')
      expect(drawn()).toHaveAttribute('aria-hidden', 'true')
      expect(item('Checklist: Tasks')).toHaveAccessibleDescription(/Type\s*\[\]\{ checked: boolean \}/)
      // The last entry's tick, far down the drawn list, marked and in sight.
      await userEvent.keyboard('{ArrowRight}')
      await userEvent.click(entryItem(COUNT))
      await userEvent.keyboard('{ArrowRight}{ArrowRight}')
      expect(document.activeElement).toBe(within(tree()).getAllByRole('treeitem', { name: /^checked/ }).at(-1))
      const last = drawn()?.querySelectorAll('.view-block-entry')[COUNT - 1]
      expect(marked()).toEqual([last?.querySelector('.view-block-check')])
      await expect.poll(() => inSight(marked()[0], drawn() as HTMLElement)).toBe(true)
      // The dialog keeps its height whatever the node in focus draws.
      expect(dialog().getBoundingClientRect().height).toBe(height)
    })

    it('keeps one drawn checklist while moving between its entries, reading it once', async () => {
      render(ValueTreePicker, { variables: drawnVariables, blockOf, onpick: vi.fn() })
      await open()
      await userEvent.click(item('Checklist: Tasks'))
      await userEvent.keyboard('{ArrowRight}{ArrowDown}')
      expect(document.activeElement).toBe(entryItem(1))
      await expect.poll(() => drawn()?.querySelectorAll('.view-block-entry').length).toBe(COUNT)
      const block = drawn()
      const entries = Array.from(block?.querySelectorAll('.view-block-entry') ?? [])
      expect(marked()).toEqual([entries[0]])
      await userEvent.keyboard('{ArrowDown}{ArrowDown}')
      expect(document.activeElement).toBe(entryItem(3))
      expect(marked()).toEqual([entries[2]])
      expect(drawn()).toBe(block)
      expect(Array.from(drawn()?.querySelectorAll('.view-block-entry') ?? [])).toEqual(entries)
      expect(loadEntryChecklistPreview).toHaveBeenCalledTimes(1)
    })

    it('marks a table’s row and its cell', async () => {
      render(ValueTreePicker, { variables: drawnVariables, blockOf, onpick: vi.fn() })
      await open()
      await userEvent.click(item('Table: Plan'))
      await userEvent.keyboard('{ArrowRight}{ArrowDown}{ArrowDown}')
      expect(document.activeElement).toBe(item('Row 2'))
      await expect.poll(() => drawn()?.querySelectorAll('tbody tr').length).toBe(2)
      const rows = drawn()?.querySelectorAll('tbody tr') ?? []
      expect(marked()).toEqual([rows[1]])
      await userEvent.keyboard('{ArrowRight}{ArrowRight}{ArrowDown}')
      expect(document.activeElement).toBe(item('Owner'))
      expect(marked()).toEqual([rows[1].querySelectorAll('td')[1]])
      expect(marked()[0]).toHaveTextContent('Owner of r2')
      expect(loadTablePreview).toHaveBeenCalledTimes(1)
    })

    it('never takes the focus into the drawn block', async () => {
      render(ValueTreePicker, { variables: drawnVariables, blockOf, onpick: vi.fn() })
      await open()
      await userEvent.click(item('Table: Plan'))
      await expect.poll(() => drawn()?.querySelectorAll('tbody tr').length).toBe(2)
      for (let press = 0; press < 6; press += 1) {
        await userEvent.keyboard('{Tab}')
        expect(drawn()?.contains(document.activeElement)).toBe(false)
      }
      // A press on it does nothing either.
      expect(drawn()?.inert).toBe(true)
    })

    // FR-AUTO-093, FR-AUTO-098: on a narrow screen, Pick stays in sight
    // whatever the details and the drawn block hold.
    it('keeps Pick in sight on a narrow screen', async () => {
      await page.viewport(390, 844)
      render(ValueTreePicker, { variables: drawnVariables, blockOf, onpick: vi.fn() })
      await open()
      const inSightOfPane = (name: string) => {
        const box = within(preview()).getByRole('button', { name }).getBoundingClientRect()
        const pane = preview().getBoundingClientRect()
        return box.top >= pane.top && box.bottom <= pane.bottom && box.bottom <= window.innerHeight
      }
      await userEvent.click(item('Table: Plan'))
      await userEvent.keyboard('{ArrowRight}{ArrowDown}')
      expect(document.activeElement).toBe(item('Row 1'))
      await expect.poll(() => drawn()?.querySelectorAll('tbody tr').length).toBe(2)
      expect(inSightOfPane('Pick Row 1')).toBe(true)
      expect(within(preview()).getByRole('heading', { name: 'Row 1' }).getBoundingClientRect().height).toBeGreaterThan(0)
      // A checklist lists its thirty entries in the details: Pick stays.
      await userEvent.click(item('Checklist: Tasks'))
      await expect.poll(() => drawn()?.querySelectorAll('.view-block-entry').length).toBe(COUNT)
      expect(inSightOfPane('Pick Checklist: Tasks')).toBe(true)
    })

    // FR-AUTO-098: a cell of a table wider than the preview, scrolled
    // sideways into sight.
    it('brings a cell of a wide table into sight sideways', async () => {
      render(ValueTreePicker, { variables: wideVariables, blockOf, onpick: vi.fn() })
      await open()
      await userEvent.click(item('Table: Wide'))
      await userEvent.keyboard('{ArrowRight}{ArrowDown}{ArrowRight}{ArrowRight}')
      expect(document.activeElement).toBe(item('Last'))
      await expect.poll(() => drawn()?.querySelectorAll('tbody td').length).toBe(8)
      const container = drawn() as HTMLElement
      expect(container.scrollWidth).toBeGreaterThan(container.clientWidth)
      expect(marked()).toEqual([container.querySelectorAll('tbody td')[7]])
      await expect.poll(() => inSight(marked()[0], container)).toBe(true)
      expect(container.scrollLeft).toBeGreaterThan(0)
    })

    // FR-AUTO-098, FR-AUTO-099: a cell draws its value above its table,
    // marked in it.
    it('draws a cell’s value and its table together', async () => {
      const valueLook = { documents: [] }
      render(ValueTreePicker, { variables: drawnVariables, blockOf, valueLook, onpick: vi.fn() })
      await open()
      await userEvent.click(item('Table: Plan'))
      await userEvent.keyboard('{ArrowRight}{ArrowDown}{ArrowDown}{ArrowRight}{ArrowRight}{ArrowDown}')
      expect(document.activeElement).toBe(item('Owner'))
      const value = dialog().querySelector<HTMLElement>('.value-tree-value')
      expect(value).toHaveTextContent('Owner of r2')
      await expect.poll(() => marked()[0]?.textContent).toBe('Owner of r2')
      // The value above the table, both pictures.
      expect((value as HTMLElement).getBoundingClientRect().bottom).toBeLessThanOrEqual(
        (drawn() as HTMLElement).getBoundingClientRect().top,
      )
      expect(value).toHaveAttribute('inert')
    })

    // FR-AUTO-098: a block the page loses while the picker is open is drawn
    // no more, and nothing throws.
    it('draws nothing of a block removed while it is open', async () => {
      const live = new SvelteMap(Object.entries(blocks))
      const liveBlockOf = (id: string): PageBlock | null => {
        const block = live.get(id)
        return block ? { pageId: PAGE, block, inside: insideByBlock[id] ?? [] } : null
      }
      render(ValueTreePicker, { variables: drawnVariables, blockOf: liveBlockOf, onpick: vi.fn() })
      await open()
      await userEvent.click(item('Checklist: Tasks'))
      await userEvent.keyboard('{ArrowRight}{ArrowDown}')
      await expect.poll(() => drawn()?.querySelectorAll('.view-block-entry').length).toBe(COUNT)
      live.delete('b1')
      await expect.poll(() => drawn()).toBeNull()
      // The details still describe the node in focus; the tree still moves.
      expect(within(preview()).getByRole('heading', { name: 'Entry 1' })).toBeInTheDocument()
      await userEvent.keyboard('{ArrowDown}')
      expect(document.activeElement).toBe(entryItem(2))
      expect(drawn()).toBeNull()
    })

    it('draws no block for a property', async () => {
      render(ValueTreePicker, { variables: drawnVariables, blockOf, onpick: vi.fn() })
      await open()
      await userEvent.click(item('Properties'))
      expect(drawn()).toBeNull()
      await userEvent.keyboard('{ArrowRight}{ArrowRight}')
      expect(document.activeElement).toBe(item('Status'))
      expect(drawn()).toBeNull()
    })
  })

  // FR-AUTO-099: the value in focus drawn as the page's property table
  // draws values.
  describe('the value in focus', () => {
    const PARENT = newDocumentId()
    const valueLook = {
      documents: [{ id: PARENT, title: 'Roadmap' }],
      referenceAccess: () => 'readable' as const,
    }
    const tagsValue = { type: 'list', item_type: 'string', value: ['urgent', 'web', 'q3'] }
    const metaValue = { type: 'dict', value: { stage: 'beta', owner: 'Ana' } }
    const shownVariables: PageVariable[] = [
      placed(
        { kind: 'property', name: 'Tags', type: 'list', item_type: 'string', source: { kind: 'property', label: 'Tags' } },
        ['Properties'],
        'Tags',
        { value: 'urgent, web, q3', drawn: { value: tagsValue } },
      ),
      placed(
        { kind: 'property', name: 'Parent', type: 'reference', source: { kind: 'property', label: 'Parent' } },
        ['Properties'],
        'Parent',
        { value: 'Roadmap', drawn: { value: { type: 'reference', value: { $ref: PARENT } } } },
      ),
      placed(
        { kind: 'property', name: 'Meta', type: 'dict', source: { kind: 'property', label: 'Meta' } },
        ['Properties'],
        'Meta',
        { drawn: { value: metaValue } },
      ),
      ...['stage', 'owner'].map((key) =>
        placed(
          {
            kind: 'property',
            name: 'Meta',
            type: 'string',
            path: [key],
            source: { kind: 'property', label: `Meta › ${key}` },
          },
          ['Properties', 'Meta'],
          key,
          { value: metaValue.value[key as 'stage' | 'owner'], drawn: { value: metaValue, key } },
        ),
      ),
      { ...cell, drawn: { value: 'Ana' } },
    ]

    function drawnValue(): HTMLElement | null {
      return dialog().querySelector<HTMLElement>('.value-tree-value')
    }

    it('draws a list as its items and a reference as the page it names', async () => {
      render(ValueTreePicker, { variables: shownVariables, valueLook, onpick: vi.fn() })
      await open()
      // "This page" and Properties draw no value.
      await userEvent.click(item('This page'))
      expect(drawnValue()).toBeNull()
      await userEvent.click(item('Properties'))
      expect(drawnValue()).toBeNull()
      await userEvent.keyboard('{ArrowRight}{ArrowRight}')
      expect(document.activeElement).toBe(item('Tags'))
      const chips = drawnValue()?.querySelectorAll('.property-display-chip') ?? []
      expect(Array.from(chips, (chip) => chip.textContent?.trim())).toEqual(['urgent', 'web', 'q3'])
      // A picture: inert, and not read twice; the details still describe it.
      expect(drawnValue()).toHaveAttribute('inert')
      expect(drawnValue()).toHaveAttribute('aria-hidden', 'true')
      expect(item('Tags')).toHaveAccessibleDescription(/Type\s*\[\]text\s*Now\s*urgent, web, q3/)
      await userEvent.keyboard('{ArrowDown}')
      expect(document.activeElement).toBe(item('Parent'))
      expect(drawnValue()?.querySelector('.property-display-link')).toHaveTextContent('Roadmap')
      // Tab never lands in it.
      for (let press = 0; press < 4; press += 1) {
        await userEvent.keyboard('{Tab}')
        expect(drawnValue()?.contains(document.activeElement)).toBe(false)
      }
    })

    it('draws a value inside a dictionary as the dictionary with its key marked', async () => {
      render(ValueTreePicker, { variables: shownVariables, valueLook, onpick: vi.fn() })
      await open()
      await userEvent.click(item('Properties'))
      await userEvent.keyboard('{ArrowRight}')
      await userEvent.click(item('Meta'))
      // The dictionary itself: its keys, none marked.
      expect(Array.from(drawnValue()?.querySelectorAll('.property-display-key') ?? [], (key) => key.textContent)).toEqual([
        'stage',
        'owner',
      ])
      expect(drawnValue()?.querySelector('[data-marked]')).toBeNull()
      await userEvent.keyboard('{ArrowRight}{ArrowRight}{ArrowDown}')
      expect(document.activeElement).toBe(item('owner'))
      const marked = Array.from(drawnValue()?.querySelectorAll('[data-marked]') ?? [], (part) => part.textContent?.trim())
      expect(marked).toEqual(['owner', 'Ana'])
    })

    // FR-AUTO-099: the key in focus of a long dictionary, in sight.
    it('brings the marked key of a long dictionary into sight', async () => {
      const keys = Array.from({ length: 40 }, (_, index) => `key${index + 1}`)
      const big = { type: 'dict', value: Object.fromEntries(keys.map((key) => [key, `value of ${key}`])) }
      const last = keys[keys.length - 1]
      render(ValueTreePicker, {
        variables: [
          placed(
            { kind: 'property', name: 'Big', type: 'dict', source: { kind: 'property', label: 'Big' } },
            ['Properties'],
            'Big',
            { drawn: { value: big } },
          ),
          placed(
            {
              kind: 'property',
              name: 'Big',
              type: 'string',
              path: [last],
              source: { kind: 'property', label: `Big › ${last}` },
            },
            ['Properties', 'Big'],
            last,
            { value: `value of ${last}`, drawn: { value: big, key: last } },
          ),
        ],
        valueLook,
        onpick: vi.fn(),
      })
      await open()
      await userEvent.click(item('Properties'))
      await userEvent.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}')
      expect(document.activeElement).toBe(item(last))
      const container = drawnValue() as HTMLElement
      expect(container.scrollHeight).toBeGreaterThan(container.clientHeight)
      const key = container.querySelector('.property-display-key[data-marked]')
      expect(key).toHaveTextContent(last)
      await expect
        .poll(() => {
          const outer = container.getBoundingClientRect()
          const inner = (key as Element).getBoundingClientRect()
          return inner.top >= outer.top && inner.bottom <= outer.bottom
        })
        .toBe(true)
    })

    it('draws a cell’s value', async () => {
      render(ValueTreePicker, { variables: shownVariables, valueLook, onpick: vi.fn() })
      await open()
      await userEvent.click(item('Table: Plan'))
      await userEvent.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}')
      expect(document.activeElement).toBe(item('Owner'))
      expect(drawnValue()).toHaveTextContent('Ana')
    })
  })
})
