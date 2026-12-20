import { render, screen, within } from '@testing-library/svelte'
import { page, userEvent } from 'vitest/browser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pageVariables } from '@/lib/app/automations/automationValues'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
import { pageSectionsState } from '@/lib/app/page/pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  type AutomationHandle,
  type PageVariable,
  variableDescription,
  variableKey,
} from '@/lib/models/automations/automations'
import { newDocumentId, newSectionId } from '@/lib/models/ids'
import ValueTreePicker from './ValueTreePicker.svelte'

function placed(
  handle: AutomationHandle,
  path: string[],
  name: string,
  extra: Partial<PageVariable> = {},
): PageVariable {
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
  {
    kind: 'property',
    name: 'Status',
    type: 'string',
    source: { kind: 'property', label: 'Status' },
  },
  ['Properties'],
  'Status',
  { value: 'Draft' },
)
const meta = placed(
  {
    kind: 'property',
    name: 'Meta',
    type: 'dict',
    source: { kind: 'property', label: 'Meta' },
  },
  ['Properties'],
  'Meta',
)
const stage = placed(
  {
    kind: 'property',
    name: 'Meta',
    type: 'string',
    path: ['stage'],
    source: { kind: 'property', label: 'Meta › stage' },
  },
  ['Properties', 'Meta'],
  'stage',
  { value: 'beta' },
)
const tasks = placed(
  {
    kind: 'list',
    block: 'b1',
    in_page: true,
    fields: {
      checked: { name: 'checked', type: 'boolean' },
      label: { name: 'label', type: 'string' },
    },
    source: { kind: 'checklist', label: 'Tasks', block: 'b1' },
  },
  [],
  'Checklist: Tasks',
  { place: { block: 'b1' } },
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
  { preview: 'Write spec', place: { block: 'b1', entry: 'e1' } },
)
const checked = placed(
  {
    kind: 'property',
    name: 'checked',
    block: 'e1',
    type: 'boolean',
    source: { kind: 'entry', label: 'Tasks › Entry 1 › checked', block: 'b1' },
  },
  ['Checklist: Tasks', 'Entry 1'],
  'checked',
  {
    hints: ['', 'Write spec'],
    value: 'true',
    place: { block: 'b1', entry: 'e1', field: 'checked' },
  },
)
const labelVar = placed(
  {
    kind: 'property',
    name: 'label',
    block: 'e1',
    type: 'string',
    source: { kind: 'entry', label: 'Tasks › Entry 1 › label', block: 'b1' },
  },
  ['Checklist: Tasks', 'Entry 1'],
  'label',
  {
    hints: ['', 'Write spec'],
    value: 'Write spec',
    place: { block: 'b1', entry: 'e1', field: 'label' },
  },
)
const planTable = placed(
  {
    kind: 'list',
    block: 'b2',
    in_page: true,
    fields: {
      name: { name: 'ca', type: 'string', typed: true },
      owner: { name: 'cb', type: 'string', typed: true },
    },
    source: {
      kind: 'table',
      label: 'Plan',
      block: 'b2',
      fields: { name: 'Name', owner: 'Owner' },
      columns: { name: 'ca', owner: 'cb' },
    },
  },
  [],
  'Table: Plan',
  { place: { block: 'b2' } },
)
const planRow1 = placed(
  {
    kind: 'object',
    fields: {
      name: { name: 'ca', block: 'r1', type: 'string', typed: true },
      owner: { name: 'cb', block: 'r1', type: 'string', typed: true },
    },
    source: { kind: 'row', label: 'Plan › Row 1', block: 'b2' },
  },
  ['Table: Plan'],
  'Row 1',
  { preview: 'Launch', place: { block: 'b2', row: 'r1' } },
)
const r1Name = placed(
  {
    kind: 'property',
    name: 'ca',
    block: 'r1',
    type: 'string',
    typed: true,
    source: { kind: 'cell', label: 'Plan › Row 1 › Name', block: 'b2' },
  },
  ['Table: Plan', 'Row 1'],
  'Name',
  {
    hints: ['', 'Launch'],
    value: 'Launch',
    place: { block: 'b2', row: 'r1', column: 'ca' },
  },
)
const r1Owner = placed(
  {
    kind: 'property',
    name: 'cb',
    block: 'r1',
    type: 'string',
    typed: true,
    source: { kind: 'cell', label: 'Plan › Row 1 › Owner', block: 'b2' },
  },
  ['Table: Plan', 'Row 1'],
  'Owner',
  {
    hints: ['', 'Launch'],
    value: 'Ana',
    place: { block: 'b2', row: 'r1', column: 'cb' },
  },
)
const planRow2 = placed(
  {
    kind: 'object',
    fields: {
      name: { name: 'ca', block: 'r2', type: 'string', typed: true },
      owner: { name: 'cb', block: 'r2', type: 'string', typed: true },
    },
    source: { kind: 'row', label: 'Plan › Row 2', block: 'b2' },
  },
  ['Table: Plan'],
  'Row 2',
  { preview: 'Ship', place: { block: 'b2', row: 'r2' } },
)
const r2Name = placed(
  {
    kind: 'property',
    name: 'ca',
    block: 'r2',
    type: 'string',
    typed: true,
    source: { kind: 'cell', label: 'Plan › Row 2 › Name', block: 'b2' },
  },
  ['Table: Plan', 'Row 2'],
  'Name',
  {
    hints: ['', 'Ship'],
    value: 'Ship',
    place: { block: 'b2', row: 'r2', column: 'ca' },
  },
)
const r2Owner = placed(
  {
    kind: 'property',
    name: 'cb',
    block: 'r2',
    type: 'string',
    typed: true,
    source: { kind: 'cell', label: 'Plan › Row 2 › Owner', block: 'b2' },
  },
  ['Table: Plan', 'Row 2'],
  'Owner',
  {
    hints: ['', 'Ship'],
    value: 'Ben',
    place: { block: 'b2', row: 'r2', column: 'cb' },
  },
)

const variables: PageVariable[] = [
  status,
  meta,
  stage,
  tasks,
  entry,
  checked,
  labelVar,
  planTable,
  planRow1,
  r1Name,
  r1Owner,
  planRow2,
  r2Name,
  r2Owner,
]

function dialog(): HTMLDialogElement {
  const element = document.querySelector('dialog')
  if (!element) throw new Error('no dialog')
  return element
}

function listbox(): HTMLElement {
  return within(dialog()).getByRole('listbox', { name: 'Values of this page' })
}

function optionNames(): string[] {
  return within(listbox())
    .getAllByRole('option')
    .map(
      (node) =>
        node
          .querySelector('.reference-picker-name')
          ?.textContent?.replace(/\s+/g, ' ')
          .trim() ?? '',
    )
}

function optionByName(name: string | RegExp): HTMLElement {
  return within(listbox()).getByRole('option', { name })
}

async function open(name = 'Add a value…'): Promise<HTMLElement> {
  const trigger = screen.getByRole('button', { name })
  await userEvent.click(trigger)
  await expect
    .poll(() => document.querySelector('dialog')?.matches(':modal'))
    .toBe(true)
  return trigger
}

describe('ValueTreePicker', () => {
  afterEach(async () => {
    document.querySelector('.scroll-spacer')?.remove()
    window.scrollTo(0, 0)
    await page.viewport(1024, 800)
  })

  it('opens a modal ReferencePicker dialog while holding page scroll steady', async () => {
    const spacer = document.createElement('div')
    spacer.className = 'scroll-spacer'
    spacer.style.height = '3000px'
    document.body.append(spacer)
    render(ValueTreePicker, { variables, onpick: vi.fn() })
    window.scrollTo(0, 400)
    await open()
    const scrolled = window.scrollY
    expect(scrolled).toBeGreaterThan(0)
    expect(
      within(dialog()).getByRole('heading', { level: 1, name: 'Pick a value' }),
    ).toBeInTheDocument()
    expect(dialog()).toHaveAccessibleName('Pick a value')
    const search = within(dialog()).getByRole('combobox', {
      name: "Search the page's values",
    })
    await expect.poll(() => document.activeElement).toBe(search)
    expect(getComputedStyle(dialog()).overscrollBehaviorY).toBe('contain')
    expect(getComputedStyle(dialog(), '::backdrop').overflow).toBe('hidden')
    expect(getComputedStyle(dialog(), '::backdrop').overscrollBehaviorY).toBe(
      'contain',
    )
    expect(optionNames()).toEqual([
      'Status',
      'Meta',
      'stage',
      'Plan',
      'Tasks',
      'Entry 1',
      'Entry 1 › checked',
      'Entry 1 › label',
    ])
    const stageName = optionByName(/\bstage\b/).querySelector<HTMLElement>(
      '.reference-picker-name',
    )
    expect(parseFloat(stageName?.style.paddingLeft ?? '0')).toBeGreaterThan(0)

    await userEvent.keyboard('{ArrowDown}')
    expect(optionByName(/\bMeta\b/)).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{Control>}{End}{/Control}')
    expect(window.scrollY).toBe(scrolled)
    expect(optionByName(/\blabel\b/)).toHaveAttribute('aria-selected', 'true')
  })

  it('filters by search query and type chips, supports nested search across table cells, and restores full list', async () => {
    render(ValueTreePicker, { variables, onpick: vi.fn() })
    await open()

    const search = within(dialog()).getByRole('combobox', {
      name: "Search the page's values",
    })
    await userEvent.type(search, 'stage')
    expect(optionNames()).toEqual(['Meta › stage'])
    const orphanStageName = optionByName(/Meta › stage/).querySelector<HTMLElement>(
      '.reference-picker-name',
    )
    expect(parseFloat(orphanStageName?.style.paddingLeft ?? '0')).toBe(0)

    await userEvent.fill(search, 'Ana')
    expect(optionNames()).toEqual(['Plan'])

    await userEvent.fill(search, 'nothing like it')
    expect(within(dialog()).queryByRole('option')).toBeNull()
    expect(dialog().textContent).toContain('No value matches “nothing like it”.')

    await userEvent.keyboard('{Escape}')
    expect(search).toHaveValue('')
    expect(optionNames()).toHaveLength(8)

    const filterGroup = within(dialog()).getByRole('group', {
      name: 'Filter by type',
    })
    await userEvent.click(
      within(filterGroup).getByRole('button', { name: 'table' }),
    )
    expect(optionNames()).toEqual(['Plan'])

    await userEvent.keyboard('{Escape}')
    expect(optionNames()).toHaveLength(8)
  })

  it('drills into a 2D table grid with sticky headers, 2D keyboard navigation, preview bar, and picks cells, rows, and whole tables', async () => {
    const onpick = vi.fn()
    const { container } = render(ValueTreePicker, { variables, onpick })
    const trigger = await open()

    await userEvent.click(optionByName(/\bPlan\b/))
    const grid = within(dialog()).getByRole('grid', { name: /Plan/ })
    expect(within(grid).getByText('Name')).toBeInTheDocument()
    expect(within(grid).getByText('Owner')).toBeInTheDocument()

    const r1NameBtn = within(grid).getByRole('button', {
      name: /Name, row 1: Launch/,
    })
    const r2OwnerBtn = within(grid).getByRole('button', {
      name: /Owner, row 2: Ben/,
    })
    const r1RowBtn = within(grid).getByRole('button', {
      name: /Select row 1: Launch/,
    })
    expect(r1RowBtn).toBeVisible()

    await expect.poll(() => r1NameBtn.tabIndex).toBe(0)
    r1NameBtn.focus()

    await userEvent.keyboard('{ArrowRight}{ArrowDown}')
    await expect.poll(() => document.activeElement).toBe(r2OwnerBtn)
    expect(r2OwnerBtn.tabIndex).toBe(0)
    expect(
      dialog().querySelector('.reference-picker-cell-preview')?.textContent,
    ).toMatch(/Row 2 · Owner\s*Ben/)

    await userEvent.keyboard('{Enter}')
    expect(onpick).toHaveBeenCalledWith(r2Owner.key)
    await expect.poll(() => container.querySelector('dialog')).toBeNull()
    await expect.poll(() => document.activeElement).toBe(trigger)

    await open()
    await userEvent.click(optionByName(/\bPlan\b/))
    const grid2 = within(dialog()).getByRole('grid', { name: /Plan/ })
    const firstCell = within(grid2).getByRole('button', {
      name: /Name, row 1: Launch/,
    })
    firstCell.focus()
    await userEvent.keyboard('{ArrowLeft}')
    await expect.poll(() => document.activeElement).toBe(
      within(grid2).getByRole('button', { name: /Select row 1: Launch/ }),
    )
    expect(
      dialog().querySelector('.reference-picker-cell-preview')?.textContent,
    ).toMatch(/Row 1\s*Launch/)
    await userEvent.keyboard('{Enter}')
    expect(onpick).toHaveBeenLastCalledWith(planRow1.key)
    await expect.poll(() => document.activeElement).toBe(trigger)

    await open()
    await userEvent.click(optionByName(/\bPlan\b/))
    await userEvent.click(
      within(dialog()).getByRole('button', { name: /Use whole table · Plan/ }),
    )
    expect(onpick).toHaveBeenLastCalledWith(planTable.key)
    await expect.poll(() => document.activeElement).toBe(trigger)
  })

  it('filters inside the 2D table, steps back on Escape before closing, and restores focus on Close', async () => {
    const onpick = vi.fn()
    render(ValueTreePicker, { variables, onpick })
    const trigger = await open()

    await userEvent.click(optionByName(/\bPlan\b/))
    const tableFilter = within(dialog()).getByRole('searchbox', {
      name: 'Filter table cells',
    })
    await userEvent.type(tableFilter, 'Ben')
    const grid = within(dialog()).getByRole('grid', { name: /Plan/ })
    expect(within(grid).queryByText('Ana')).toBeNull()
    expect(within(grid).getByText('Ben')).toBeInTheDocument()

    await userEvent.keyboard('{Escape}')
    expect(tableFilter).toHaveValue('')
    expect(within(grid).getByText('Ana')).toBeInTheDocument()

    await userEvent.keyboard('{Escape}')
    expect(within(dialog()).queryByRole('grid')).toBeNull()
    expect(optionByName(/\bPlan\b/)).toHaveAttribute('aria-selected', 'true')

    await userEvent.keyboard('{Escape}')
    await expect.poll(() => document.querySelector('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    await open()
    await userEvent.click(
      within(dialog()).getByRole('button', { name: 'Close' }),
    )
    await expect.poll(() => document.querySelector('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(onpick).not.toHaveBeenCalled()
  })

  it('opens directly on the current section row or directly into the 2D table cell', async () => {
    const onpick = vi.fn()
    const { unmount } = render(ValueTreePicker, {
      variables,
      current: checked.key,
      label: 'Change',
      onpick,
    })
    await open('Change')
    expect(dialog()).toHaveAccessibleName('Change the value')
    expect(optionByName(/\bchecked\b/)).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(onpick).toHaveBeenCalledWith(labelVar.key)
    unmount()

    const onpickCell = vi.fn()
    render(ValueTreePicker, {
      variables,
      current: r2Owner.key,
      label: 'Change cell',
      onpick: onpickCell,
    })
    await open('Change cell')
    const grid = within(dialog()).getByRole('grid', { name: /Plan/ })
    const activeCell = within(grid).getByRole('button', {
      name: /Owner, row 2: Ben/,
    })
    expect(activeCell).toHaveClass('active')
    expect(activeCell).toHaveClass('current')
    expect(
      dialog().querySelector('.reference-picker-cell-preview')?.textContent,
    ).toMatch(/Row 2 · Owner\s*Ben/)
  })

  it('fits wide 2D tables and narrow mobile viewports inside the viewport without horizontal clipping', async () => {
    const cols = Array.from({ length: 8 }, (_, index) => ({
      id: `w${index + 1}`,
      key: `col${index + 1}`,
      name: `Column ${index + 1} with long name`,
    }))
    const wideVars: PageVariable[] = [
      placed(
        {
          kind: 'list',
          block: 'b3',
          in_page: true,
          fields: Object.fromEntries(
            cols.map((c) => [c.key, { name: c.id, type: 'string', typed: true }]),
          ),
          source: {
            kind: 'table',
            label: 'Wide',
            block: 'b3',
            fields: Object.fromEntries(cols.map((c) => [c.key, c.name])),
            columns: Object.fromEntries(cols.map((c) => [c.key, c.id])),
          },
        },
        [],
        'Table: Wide',
        { place: { block: 'b3' } },
      ),
      ...cols.map((c) =>
        placed(
          {
            kind: 'property',
            name: c.id,
            block: 'q1',
            type: 'string',
            typed: true,
            source: { kind: 'cell', label: `Wide › Row 1 › ${c.name}`, block: 'b3' },
          },
          ['Table: Wide', 'Row 1'],
          c.name,
          {
            value: `Value ${c.id}`,
            place: { block: 'b3', row: 'q1', column: c.id },
          },
        ),
      ),
    ]

    await page.viewport(390, 844)
    render(ValueTreePicker, { variables: wideVars, onpick: vi.fn() })
    await open()

    const dialogRect = dialog().getBoundingClientRect()
    expect(dialogRect.left).toBeGreaterThanOrEqual(0)
    expect(dialogRect.right).toBeLessThanOrEqual(390)
    expect(dialogRect.bottom).toBeLessThanOrEqual(844)

    await userEvent.click(optionByName(/\bWide\b/))
    const gridWrap = dialog().querySelector<HTMLElement>(
      '.reference-picker-grid-wrap',
    )
    if (!gridWrap) throw new Error('expected grid wrap')
    expect(gridWrap.scrollWidth).toBeGreaterThan(gridWrap.clientWidth)

    const tableDialogRect = dialog().getBoundingClientRect()
    expect(tableDialogRect.right).toBeLessThanOrEqual(390)
    expect(tableDialogRect.bottom).toBeLessThanOrEqual(844)

    const wholeTableBtn = within(dialog()).getByRole('button', {
      name: /Use whole table · Wide/,
    })
    expect(wholeTableBtn.getBoundingClientRect().right).toBeLessThanOrEqual(
      tableDialogRect.right,
    )
  })

  it('offers nothing of a view', async () => {
    const [checklist, own, view] = [
      newSectionId(),
      newSectionId(),
      newSectionId(),
    ]
    const blocks = [
      { id: checklist, type: 'checklist' },
      {
        id: view,
        type: 'view',
        view: { $ref: newDocumentId(), block: newSectionId() },
      },
    ] as typeof pageSectionsState.pageSections
    routingState.selectedId = newDocumentId()
    pagePropertiesState.pageProperties = {}
    pageDocumentState.snapshot = {
      shape: null,
      sections: {},
      properties: {},
      blocks,
      inside: {
        [checklist]: [
          {
            id: own,
            type: 'entry',
            parent: checklist,
            checked: false,
            label: 'Draft',
          },
        ],
      },
    }
    pageSectionsState.pageSections = blocks
    render(ValueTreePicker, { variables: pageVariables(), onpick: vi.fn() })
    await open()
    expect(optionNames()).toEqual([
      'Title',
      'Checklist 1',
      'Entry 1',
      'Entry 1 › checked',
      'Entry 1 › label',
    ])
    expect(optionByName(/\bchecked\b/).textContent).toContain('false')
  })
})
