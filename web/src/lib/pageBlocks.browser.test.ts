import { page } from 'vitest/browser'
import { describe, expect, it } from 'vitest'

function rect(element: Element): DOMRect {
  return element.getBoundingClientRect()
}

describe('Page block lanes', () => {
  it('reserves space for the rails and actions at mobile width', async () => {
    await page.viewport(414, 896)
    const pageElement = document.createElement('div')
    pageElement.className = 'page'
    const block = document.createElement('div')
    block.className = 'page-block'
    const rail = document.createElement('div')
    rail.className = 'page-block-rail'
    const actions = document.createElement('div')
    actions.className = 'page-block-actions'
    const trigger = document.createElement('button')
    trigger.className = 'page-block-actions-trigger'
    actions.append(trigger)
    block.append(rail, actions)
    pageElement.append(block)
    document.body.append(pageElement)

    const pageRect = rect(pageElement)
    expect(rect(rail).left).toBeGreaterThanOrEqual(pageRect.left)
    expect(rect(actions).right).toBeLessThanOrEqual(pageRect.right)

    pageElement.remove()
  })

  it('keeps checklist grips in the right gutter and visible on touch', async () => {
    await page.viewport(414, 896)
    const host = document.createElement('div')
    host.style.width = '300px'
    const checklist = document.createElement('div')
    checklist.className = 'checklist'
    const row = document.createElement('div')
    row.className = 'check-row'
    const label = document.createElement('div')
    label.className = 'check-label-editor'
    const handle = document.createElement('button')
    handle.className = 'check-drag'
    row.append(label, handle)
    checklist.append(row)
    host.append(checklist)
    document.body.append(host)

    const rowRect = rect(row)
    const handleRect = rect(handle)
    expect(handleRect.left).toBeGreaterThanOrEqual(rowRect.right)
    expect(getComputedStyle(handle).opacity).toBe('1')

    host.remove()
  })

  it('keeps the first checklist grip below the section action lane', async () => {
    await page.viewport(414, 896)
    const host = document.createElement('div')
    host.style.width = '300px'
    const block = document.createElement('section')
    block.className = 'block checklist-block page-block'
    const content = document.createElement('div')
    content.className = 'page-block-content'
    const checklist = document.createElement('div')
    checklist.className = 'checklist'
    const row = document.createElement('div')
    row.className = 'check-row'
    const handle = document.createElement('button')
    handle.className = 'check-drag'
    row.append(handle)
    checklist.append(row)
    content.append(checklist)
    const actions = document.createElement('div')
    actions.className = 'page-block-actions'
    const trigger = document.createElement('button')
    trigger.className = 'page-block-actions-trigger'
    actions.append(trigger)
    block.append(content, actions)
    host.append(block)
    document.body.append(host)

    expect(rect(handle).top).toBeGreaterThanOrEqual(rect(trigger).bottom)

    host.remove()
  })

  it('keeps an open actions menu above later triggers', async () => {
    await page.viewport(414, 896)
    const first = document.createElement('div')
    first.className = 'page-block'
    const openActions = document.createElement('div')
    openActions.className = 'page-block-actions open'
    first.append(openActions)
    const second = document.createElement('div')
    second.className = 'page-block'
    const laterActions = document.createElement('div')
    laterActions.className = 'page-block-actions'
    second.append(laterActions)
    document.body.append(first, second)

    expect(getComputedStyle(openActions).zIndex).toBe('10')
    expect(getComputedStyle(laterActions).zIndex).toBe('3')

    first.remove()
    second.remove()
  })
})
