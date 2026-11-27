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
