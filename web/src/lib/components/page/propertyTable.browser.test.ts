import { page } from 'vitest/browser'
import { describe, expect, it } from 'vitest'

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

    const idleBorder = getComputedStyle(name).borderTopColor
    name.focus()
    expect(getComputedStyle(name).outlineStyle).toBe('none')
    expect(getComputedStyle(name).borderTopColor).toBe(idleBorder)

    const idleSelectBorder = getComputedStyle(typeSelect).borderTopColor
    typeSelect.focus()
    expect(getComputedStyle(typeSelect).outlineStyle).toBe('none')
    expect(getComputedStyle(typeSelect).borderTopColor).toBe(
      idleSelectBorder,
    )

    section.remove()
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
})
