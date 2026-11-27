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
    expect(getComputedStyle(typeSelect).paddingLeft).toBe('0px')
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
})
