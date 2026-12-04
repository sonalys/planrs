import { render, screen, within } from '@testing-library/svelte'
import { page, userEvent } from 'vitest/browser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pageVariables } from '@/lib/app/automationValues.svelte'
import { pageDocumentState } from '@/lib/app/pageDocument.svelte'
import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
import { pageSectionsState } from '@/lib/app/pageSections.svelte'
import { routingState } from '@/lib/app/routing.svelte'
import { type AutomationHandle, type PageVariable, variableDescription, variableKey } from '@/lib/models/automations'
import { newDocumentId, newSectionId } from '@/lib/models/ids'
import ValueTreePicker from './ValueTreePicker.svelte'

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
    expect(text(preview())).toMatch(/Type\s*list of \{ checked: true or false, label: text \}/)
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
})
