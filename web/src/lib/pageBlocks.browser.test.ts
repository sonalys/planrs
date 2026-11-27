import { page } from 'vitest/browser'
import { describe, expect, it } from 'vitest'

function rect(element: Element): DOMRect {
  return element.getBoundingClientRect()
}

describe('Page block rails', () => {
  it('keeps mobile section grips hidden until reorder mode', async () => {
    await page.viewport(414, 896)
    const pageElement = document.createElement('div')
    pageElement.className = 'page'
    const block = document.createElement('div')
    block.className = 'page-block'
    const rail = document.createElement('div')
    rail.className = 'page-block-rail'
    const grip = document.createElement('button')
    grip.className = 'page-block-drag'
    rail.append(grip)
    block.append(rail)
    pageElement.append(block)
    document.body.append(pageElement)

    expect(getComputedStyle(grip).opacity).toBe('0')
    expect(rect(rail).left).toBeGreaterThanOrEqual(rect(pageElement).left)

    pageElement.classList.add('reordering')

    expect(getComputedStyle(grip).opacity).toBe('1')
    expect(rect(grip).width).toBeGreaterThanOrEqual(44)
    expect(rect(rail).left).toBeGreaterThanOrEqual(rect(pageElement).left)

    pageElement.remove()
  })

  it('gives mode actions a full touch target', async () => {
    await page.viewport(414, 896)
    const action = document.createElement('button')
    action.className = 'page-block-mode-action'
    document.body.append(action)

    expect(rect(action).width).toBeGreaterThanOrEqual(44)
    expect(rect(action).height).toBeGreaterThanOrEqual(44)

    action.remove()
  })

  it('drops the old table row grip gutter', async () => {
    await page.viewport(414, 896)
    const host = document.createElement('div')
    host.style.width = '300px'
    const wrap = document.createElement('div')
    wrap.className = 'data-table-wrap'
    const table = document.createElement('table')
    table.className = 'data-table'
    wrap.append(table)
    host.append(wrap)
    document.body.append(host)

    expect(Math.round(rect(wrap).width)).toBe(300)

    host.remove()
  })

  it('drops the old checklist grip gutter', async () => {
    await page.viewport(414, 896)
    const host = document.createElement('div')
    host.style.width = '300px'
    const checklist = document.createElement('div')
    checklist.className = 'checklist'
    const row = document.createElement('div')
    row.className = 'check-row'
    const label = document.createElement('div')
    label.className = 'check-label-editor'
    row.append(label)
    checklist.append(row)
    host.append(checklist)
    document.body.append(host)

    expect(Math.round(rect(checklist).width)).toBe(300)

    host.remove()
  })
})
