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
