import { render, screen } from '@testing-library/svelte'
import { page, userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import type { PageSectionEntry } from '@/lib/models/types'
import { moveFromPageHeader } from '@/lib/navigation/pageSectionFocus'
import PagePropertiesHarness from '@/test/PagePropertiesHarness.svelte'
import PageTitle from './PageTitle.svelte'

/** The suite runs as a touch device; the hex field starts focused only for a
 * mouse (FR-PROP-060). */
function mousePointer(): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        dispatchEvent: () => false,
      }) as MediaQueryList,
  )
}

describe('Property table', () => {
  it('aligns the new property controls with existing rows', async () => {
    await page.viewport(1024, 768)
    const section = document.createElement('section')
    section.className = 'page-properties'
    const table = document.createElement('table')
    const body = document.createElement('tbody')
    const row = document.createElement('tr')
    row.className = 'new-property-row'
    const nameCell = document.createElement('td')
    const name = document.createElement('input')
    nameCell.append(name)
    const typeCell = document.createElement('td')
    const type = document.createElement('div')
    type.className = 'select-control inline'
    const typeSelect = document.createElement('select')
    type.append(typeSelect)
    typeCell.append(type)
    const valueCell = document.createElement('td')
    const value = document.createElement('input')
    valueCell.append(value)
    row.append(nameCell, typeCell, valueCell)
    body.append(row)
    table.append(body)
    section.append(table)
    document.body.append(section)

    expect(getComputedStyle(name).paddingLeft).toBe('0px')
    expect(getComputedStyle(name).marginLeft).toBe('-1px')
    expect(getComputedStyle(typeSelect).paddingLeft).toBe('0px')
    expect(getComputedStyle(type).marginLeft).toBe('-1px')
    expect(getComputedStyle(value).paddingLeft).toBe('3px')

    // FR-PROP-056: keyboard focus draws a ring in the cell padding; the field
    // keeps its border and its place, so nothing shifts.
    const idleBorder = getComputedStyle(name).borderTopColor
    name.focus()
    expect(name.matches(':focus-visible')).toBe(true)
    expect(getComputedStyle(name).outlineStyle).toBe('solid')
    expect(getComputedStyle(name).outlineOffset).toBe('2px')
    expect(getComputedStyle(name).borderTopColor).toBe(idleBorder)

    const idleSelectBorder = getComputedStyle(typeSelect).borderTopColor
    await userEvent.tab()
    expect(document.activeElement).toBe(typeSelect)
    expect(typeSelect.matches(':focus-visible')).toBe(true)
    expect(getComputedStyle(typeSelect).outlineStyle).toBe('solid')
    expect(getComputedStyle(typeSelect).borderTopColor).toBe(
      idleSelectBorder,
    )

    section.remove()
  })

  // FR-PROP-057, FR-PROP-058
  it('adds a colour property chosen in the new-property row popup', async () => {
    await page.viewport(1024, 768)
    mousePointer()
    const onadd = vi.fn()
    const { unmount } = render(PagePropertiesHarness, { onadd })

    await userEvent.type(screen.getByLabelText('New property name'), 'Accent')
    await userEvent.selectOptions(
      screen.getByLabelText('New property type'),
      'color',
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'New property value: no color' }),
    )
    const hex = await screen.findByRole('textbox', {
      name: 'New property value hex',
    })
    await expect.poll(() => document.activeElement).toBe(hex)
    await userEvent.keyboard('#1971C2{Enter}')

    await expect
      .poll(() => onadd.mock.calls)
      .toEqual([['Accent', { type: 'color', value: '#1971c2' }]])
    await expect
      .poll(() => document.activeElement)
      .toBe(screen.getByLabelText('New property name'))
    unmount()
    vi.restoreAllMocks()
  })

  // FR-PROP-061, FR-PROP-020
  it('finishes a colour row on Enter in its popup, with focus on the row', async () => {
    await page.viewport(1024, 768)
    mousePointer()
    const { unmount } = render(PagePropertiesHarness, {
      initial: { Accent: { type: 'color', value: '#e03131' } },
    })

    // The edit control only shows on hover; opening the row is not what this
    // test is about.
    screen.getByRole('button', { name: 'Edit Accent' }).click()
    await userEvent.click(
      await screen.findByRole('button', { name: 'Property value: #e03131' }),
    )
    const hex = await screen.findByRole('textbox', { name: 'Property value hex' })
    await expect.poll(() => document.activeElement).toBe(hex)
    await userEvent.keyboard('#1971C2{Enter}')

    await expect
      .poll(() => document.activeElement)
      .toBe(screen.getByRole('button', { name: 'Edit Accent' }))
    expect(screen.getByText('#1971c2')).toBeInTheDocument()
    unmount()
    vi.restoreAllMocks()
  })

  it('sizes name and type to content and scrolls long values', async () => {
    await page.viewport(1024, 768)
    const section = document.createElement('section')
    section.className = 'page-properties'
    section.style.width = '640px'
    const table = document.createElement('table')
    const body = document.createElement('tbody')
    const row = document.createElement('tr')

    const nameCell = document.createElement('td')
    const name = document.createElement('code')
    name.textContent =
      'a rather long property name that should stay on one line'
    nameCell.append(name)

    const typeCell = document.createElement('td')
    const type = document.createElement('span')
    type.className = 'property-type-label'
    type.textContent = 'coordinates'
    typeCell.append(type)

    const valueCell = document.createElement('td')
    valueCell.className = 'property-value-cell'
    const value = document.createElement('span')
    value.className = 'property-display'
    const valueText = document.createElement('span')
    valueText.textContent = 'a very long property value '.repeat(20)
    value.append(valueText)
    valueCell.append(value)

    row.append(nameCell, typeCell, valueCell, document.createElement('td'))
    body.append(row)
    table.append(body)
    section.append(table)
    document.body.append(section)

    expect(table.getBoundingClientRect().width).toBeLessThanOrEqual(
      section.getBoundingClientRect().width + 1,
    )
    expect(nameCell.getBoundingClientRect().width).toBeGreaterThanOrEqual(
      name.getBoundingClientRect().width,
    )
    expect(getComputedStyle(value).overflowX).toBe('auto')
    expect(value.scrollWidth).toBeGreaterThan(value.clientWidth)
    expect(row.getBoundingClientRect().height).toBeLessThan(50)

    section.remove()
  })

  // FR-PROP-018
  it('cuts a very long name short instead of displacing type and value', async () => {
    await page.viewport(1024, 768)
    const section = document.createElement('section')
    section.className = 'page-properties'
    section.style.width = '640px'
    const table = document.createElement('table')
    const body = document.createElement('tbody')
    const row = document.createElement('tr')

    const nameCell = document.createElement('td')
    const name = document.createElement('code')
    name.textContent = 'x'.repeat(120)
    nameCell.append(name)

    const typeCell = document.createElement('td')
    const type = document.createElement('span')
    type.className = 'property-type-label'
    type.textContent = 'string'
    typeCell.append(type)

    const valueCell = document.createElement('td')
    valueCell.className = 'property-value-cell'
    const value = document.createElement('span')
    value.className = 'property-display'
    value.textContent = 'v'
    valueCell.append(value)

    row.append(nameCell, typeCell, valueCell, document.createElement('td'))
    body.append(row)
    table.append(body)
    section.append(table)
    document.body.append(section)

    const sectionRect = section.getBoundingClientRect()
    expect(table.getBoundingClientRect().width).toBeLessThanOrEqual(
      sectionRect.width + 1,
    )
    expect(nameCell.getBoundingClientRect().width).toBeLessThan(
      name.getBoundingClientRect().width,
    )
    expect(getComputedStyle(nameCell).textOverflow).toBe('ellipsis')
    const valueRect = valueCell.getBoundingClientRect()
    expect(valueRect.width).toBeGreaterThan(40)
    expect(valueRect.right).toBeLessThanOrEqual(sectionRect.right + 1)

    section.remove()
  })

  it('keeps name and type widths stable when switching to edit', async () => {
    await page.viewport(1024, 768)
    const section = document.createElement('section')
    section.className = 'page-properties'
    section.style.width = '640px'
    const table = document.createElement('table')
    const body = document.createElement('tbody')
    const row = document.createElement('tr')

    const nameCell = document.createElement('td')
    const name = document.createElement('code')
    name.textContent = 'id'
    nameCell.append(name)

    const typeCell = document.createElement('td')
    const typeWrap = document.createElement('span')
    typeWrap.className = 'property-type-cell'
    const reserve = document.createElement('span')
    reserve.className = 'property-type-reserve'
    reserve.setAttribute('aria-hidden', 'true')
    reserve.textContent = 'coordinates'
    const typeLabel = document.createElement('span')
    typeLabel.className = 'property-type-label'
    typeLabel.textContent = 'string'
    typeWrap.append(reserve, typeLabel)
    typeCell.append(typeWrap)

    const valueCell = document.createElement('td')
    valueCell.className = 'property-value-cell'
    const value = document.createElement('span')
    value.className = 'property-display'
    value.textContent = 'value'
    valueCell.append(value)
    row.append(nameCell, typeCell, valueCell, document.createElement('td'))
    body.append(row)
    table.append(body)
    section.append(table)
    document.body.append(section)

    const displayName = nameCell.getBoundingClientRect().width
    const displayType = typeCell.getBoundingClientRect().width

    typeLabel.textContent = 'coordinates'
    expect(
      Math.abs(typeCell.getBoundingClientRect().width - displayType),
    ).toBeLessThanOrEqual(1)

    const nameInput = document.createElement('input')
    nameInput.size = 2
    nameCell.replaceChildren(nameInput)
    const editType = document.createElement('div')
    editType.className = 'select-control'
    editType.append(document.createElement('select'))
    typeWrap.replaceChildren(reserve, editType)

    expect(
      Math.abs(nameCell.getBoundingClientRect().width - displayName),
    ).toBeLessThanOrEqual(1)
    expect(
      Math.abs(typeCell.getBoundingClientRect().width - displayType),
    ).toBeLessThanOrEqual(1)

    section.remove()
  })

  it('fits the first columns inside a narrow page', async () => {
    await page.viewport(375, 896)
    const section = document.createElement('section')
    section.className = 'page-properties'
    section.style.width = '250px'
    const table = document.createElement('table')
    const body = document.createElement('tbody')
    const row = document.createElement('tr')
    const nameCell = document.createElement('td')
    const name = document.createElement('code')
    name.textContent = 'title'
    nameCell.append(name)
    const typeCell = document.createElement('td')
    const typeWrap = document.createElement('span')
    typeWrap.className = 'property-type-cell'
    const reserve = document.createElement('span')
    reserve.className = 'property-type-reserve'
    reserve.setAttribute('aria-hidden', 'true')
    reserve.textContent = 'coordinates'
    const type = document.createElement('span')
    type.className = 'property-type-label'
    type.textContent = 'string'
    typeWrap.append(reserve, type)
    typeCell.append(typeWrap)
    const valueCell = document.createElement('td')
    valueCell.className = 'property-value-cell'
    const value = document.createElement('span')
    value.className = 'property-display'
    valueCell.append(value)
    row.append(nameCell, typeCell, valueCell, document.createElement('td'))
    body.append(row)
    table.append(body)
    section.append(table)
    document.body.append(section)

    expect(table.getBoundingClientRect().width).toBeLessThanOrEqual(
      section.getBoundingClientRect().width + 1,
    )

    section.remove()
  })

  it('keeps display and edit rows the same height', async () => {
    await page.viewport(1024, 768)
    const section = document.createElement('section')
    section.className = 'page-properties'
    const table = document.createElement('table')
    const body = document.createElement('tbody')

    const displayRow = document.createElement('tr')
    const displayName = document.createElement('td')
    displayName.append(document.createElement('code'))
    const displayType = document.createElement('td')
    const typeLabel = document.createElement('span')
    typeLabel.className = 'property-type-label'
    displayType.append(typeLabel)
    const displayValue = document.createElement('td')
    const valueDisplay = document.createElement('span')
    valueDisplay.className = 'property-display'
    displayValue.append(valueDisplay)
    displayRow.append(displayName, displayType, displayValue)

    const editRow = document.createElement('tr')
    editRow.className = 'property-editing'
    const editName = document.createElement('td')
    editName.append(document.createElement('input'))
    const editType = document.createElement('td')
    editType.append(document.createElement('select'))
    const editValue = document.createElement('td')
    const shell = document.createElement('div')
    shell.className = 'property-editor-shell'
    shell.append(document.createElement('input'))
    editValue.append(shell)
    editRow.append(editName, editType, editValue)

    body.append(displayRow, editRow)
    table.append(body)
    section.append(table)
    document.body.append(section)

    expect(
      Math.abs(
        displayRow.getBoundingClientRect().height -
          editRow.getBoundingClientRect().height,
      ),
    ).toBeLessThanOrEqual(1)
    expect(
      getComputedStyle(editName.querySelector('input') as Element).fontSize,
    ).toBe(getComputedStyle(displayName.querySelector('code') as Element).fontSize)
    expect(
      getComputedStyle(editName.querySelector('input') as Element).paddingLeft,
    ).toBe('0px')
    expect(
      getComputedStyle(editType.querySelector('select') as Element).fontSize,
    ).toBe(getComputedStyle(typeLabel).fontSize)

    section.remove()
  })

  // FR-PROP-105
  it('closes only an open type Select on first Escape and closes the property row on the second', async () => {
    await page.viewport(1024, 768)
    const { unmount } = render(PagePropertiesHarness, {
      initial: { Status: { type: 'string', value: 'draft' } },
    })

    screen.getByRole('button', { name: 'Edit Status' }).click()
    const select = (await screen.findByLabelText(
      'Type of Status',
    )) as HTMLSelectElement
    await userEvent.click(select)
    expect(select.matches(':open')).toBe(true)

    await userEvent.keyboard('{Escape}')
    expect(select.matches(':open')).toBe(false)
    // The editing row remains open after dismissing the select dropdown.
    expect(
      document.querySelector('[data-property-editor="Status"]'),
    ).not.toBeNull()

    await userEvent.keyboard('{Escape}')
    await expect
      .poll(() => document.querySelector('[data-property-editor="Status"]'))
      .toBeNull()
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Edit Status' }),
    )
    unmount()
  })

  // FR-PROP-110, FR-PROP-111
  it('wraps reference chips cleanly on 390px mobile and keeps type column clear of chevron', async () => {
    await page.viewport(390, 844)
    const { unmount } = render(PagePropertiesHarness, {
      initial: {
        'Related pages': {
          type: 'list',
          item_type: 'string',
          value: ['Architecture overview document', 'Release checklist notes'],
        },
      },
    })

    const typeCell = document.querySelector<HTMLElement>(
      '.new-property-row td:nth-child(2)',
    )
    const typeSelect = screen.getByLabelText(
      'New property type',
    ) as HTMLSelectElement
    const chevron = typeCell?.querySelector<SVGElement>('.select-chevron')
    if (!typeCell || !chevron) throw new Error('missing type cell or chevron')

    expect(typeCell.getBoundingClientRect().width).toBeGreaterThanOrEqual(77)
    expect(Number.parseFloat(getComputedStyle(typeSelect).paddingRight)).toBeGreaterThanOrEqual(
      20,
    )

    const display = document.querySelector<HTMLElement>(
      'tr[data-property-row="Related pages"] .property-display',
    )
    const chip = document.querySelector<HTMLElement>(
      'tr[data-property-row="Related pages"] .property-display-chip',
    )
    const chipInner = chip?.firstElementChild as HTMLElement | null
    if (!display || !chip || !chipInner) throw new Error('missing chips')
    expect(getComputedStyle(display).whiteSpace).toBe('normal')
    expect(getComputedStyle(chipInner).textOverflow).toBe('ellipsis')
    expect(chip.getBoundingClientRect().right).toBeLessThanOrEqual(
      display.getBoundingClientRect().right + 1,
    )

    // FR-PROP-111: trailing action cell stays static so tr:focus-visible has no inner seam.
    const actionCell = document.querySelector<HTMLElement>(
      'tr[data-property-row="Related pages"] td:last-child',
    )
    expect(actionCell).not.toBeNull()
    expect(getComputedStyle(actionCell as Element).position).toBe('static')

    // FR-PROP-110: reference picker search input keeps border-box sizing & inset focus ring.
    await userEvent.selectOptions(typeSelect, 'reference')
    await userEvent.click(
      screen.getByRole('button', { name: 'Reference target' }),
    )
    const search = await screen.findByLabelText('Search documents')
    search.focus()
    expect(getComputedStyle(search).boxSizing).toBe('border-box')
    expect(getComputedStyle(search).outlineOffset).toBe('-2px')

    unmount()
  })
})

describe('Property table arrow keys', () => {
  const firstBlockId = '0190a000-0000-7000-8000-000000000f01'
  const sections = [
    { id: firstBlockId, type: 'text' },
  ] as unknown as PageSectionEntry[]
  const onarrow = (from: HTMLElement, direction: -1 | 1) =>
    moveFromPageHeader(sections, from, direction)

  /** The page around the table: its title above and its first block below. */
  function renderPage(options: { canWrite?: boolean } = {}) {
    const title = render(PageTitle, {
      value: 'Plan',
      editable: true,
      onchange: () => {},
      oncommit: () => {},
      onfocus: () => {},
      oniconclick: () => {},
      onarrowdown: (input: HTMLInputElement) => onarrow(input, 1),
    })
    const table = render(PagePropertiesHarness, {
      initial: {
        Status: { type: 'string', value: 'open' },
        Owner: { type: 'string', value: 'me' },
      },
      canWrite: options.canWrite ?? true,
      onarrow,
    })
    const block = document.createElement('div')
    block.dataset.pageSection = firstBlockId
    const editor = document.createElement('div')
    editor.className = 'rich-text-content'
    editor.contentEditable = 'true'
    editor.textContent = 'the first block'
    block.append(editor)
    document.body.append(block)
    const rows = [
      ...document.querySelectorAll<HTMLElement>('tr[data-property-row]'),
    ]
    return {
      title: screen.getByRole('textbox', { name: 'Page title' }),
      rows,
      editor,
      cleanup: () => {
        title.unmount()
        table.unmount()
        block.remove()
      },
    }
  }

  // FR-SECTION-108, FR-PROP-072, FR-PROP-073, FR-PROP-074
  it('walks from the title through each row into the first block and back', async () => {
    await page.viewport(1024, 768)
    const { title, rows, editor, cleanup } = renderPage()
    const newName = screen.getByLabelText('New property name')
    expect(rows.map((row) => row.dataset.propertyRow)).toEqual([
      'Status',
      'Owner',
    ])
    // A row is an arrow-key stop, not a Tab stop.
    expect(rows[0]?.tabIndex).toBe(-1)

    await userEvent.click(title)
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(rows[0])
    // The row the keys moved to is marked whole (FR-PROP-074).
    expect(rows[0]?.matches(':focus-visible')).toBe(true)
    expect(getComputedStyle(rows[0] as Element).outlineStyle).toBe('solid')

    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(rows[1])
    // A writer's last row is the new-property name field.
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(newName)
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(editor)

    newName.focus()
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(rows[1])
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(rows[0])
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(title)

    // A modifier leaves the key to the field.
    await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}')
    expect(document.activeElement).toBe(title)
    cleanup()
  })

  // FR-PROP-075, FR-PROP-076, FR-PROP-020
  it('opens a focused row with Enter and keeps the arrow keys in its fields', async () => {
    await page.viewport(1024, 768)
    const { title, rows, cleanup } = renderPage()

    await userEvent.click(title)
    await userEvent.keyboard('{ArrowDown}')
    // A row names its shortcut, and Enter with a modifier opens nothing.
    expect(rows[0]?.getAttribute('aria-keyshortcuts')).toBe('Enter')
    await userEvent.keyboard('{Control>}{Enter}{/Control}')
    expect(document.activeElement).toBe(rows[0])
    expect(document.querySelector('[data-property-editor]')).toBeNull()

    await userEvent.keyboard('{Enter}')
    const value = rows[0]?.querySelector<HTMLInputElement>(
      '[data-property-editor="Status"] input',
    )
    await expect.poll(() => document.activeElement).toBe(value)

    // The open row's fields keep their own arrow keys.
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(value)
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(value)

    // FR-PROP-079: a press on the row's blank space keeps focus in the row,
    // so the page does not take it as leaving the row.
    const typeCell = rows[0]?.querySelector('td:nth-child(2)') as HTMLElement
    await userEvent.click(typeCell, { position: { x: 2, y: 2 } })
    expect(rows[0]?.contains(document.activeElement)).toBe(true)
    value?.focus()

    // Escape closes the row onto its edit control, which counts as the row.
    await userEvent.keyboard('{Escape}')
    await expect
      .poll(() => document.activeElement)
      .toBe(screen.getByRole('button', { name: 'Edit Status' }))
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(rows[1])
    cleanup()
  })

  // FR-PROP-077
  it('moves on from the value field and checkbox of the new-property row', async () => {
    await page.viewport(1024, 768)
    const { rows, editor, cleanup } = renderPage()
    const type = screen.getByLabelText('New property type')

    // A text value moves as the name does, once nothing is selected in it.
    const text = screen.getByRole('textbox', { name: 'New property value' })
    await userEvent.type(text, 'draft')
    ;(text as HTMLInputElement).setSelectionRange(0, 5)
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(text)
    await userEvent.clear(text)
    text.focus()
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(rows[1])
    screen.getByRole('textbox', { name: 'New property value' }).focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(editor)

    // So does the boolean checkbox, which has no use for the arrows.
    await userEvent.selectOptions(type, 'boolean')
    const checkbox = screen.getByRole('checkbox', { name: 'New property value' })
    checkbox.focus()
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(rows[1])
    checkbox.focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(editor)

    // A date field steps its value with the arrows, and keeps them.
    await userEvent.selectOptions(type, 'date')
    const date = screen.getByLabelText('New property value')
    date.focus()
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(date)

    // The type select keeps them too; customizable base-select opens its
    // picker and moves focus to the selected <option> inside the <select>.
    type.focus()
    await userEvent.keyboard('{ArrowUp}')
    expect(type.contains(document.activeElement)).toBe(true)
    cleanup()
  })

  // FR-PROP-073, FR-PROP-075
  it('takes a reader from the last property row into the first block', async () => {
    await page.viewport(1024, 768)
    const { title, rows, editor, cleanup } = renderPage({ canWrite: false })
    expect(screen.queryByLabelText('New property name')).toBeNull()

    await userEvent.click(title)
    await userEvent.keyboard('{ArrowDown}{ArrowDown}')
    expect(document.activeElement).toBe(rows[1])
    // Enter opens nothing for a reader.
    await userEvent.keyboard('{Enter}')
    expect(document.activeElement).toBe(rows[1])
    expect(document.querySelector('[data-property-editor]')).toBeNull()

    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(editor)
    cleanup()
  })
})
