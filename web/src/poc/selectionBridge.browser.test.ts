import { afterEach, describe, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import { createBridgePage } from '@/poc/selectionBridge'

let page: HTMLElement | null = null

afterEach(() => {
  page?.remove()
  page = null
  window.getSelection()?.removeAllRanges()
})

function roots(element: HTMLElement): [HTMLElement, HTMLElement] {
  const editors = element.querySelectorAll<HTMLElement>('.ProseMirror')
  const first = editors[0]
  const second = editors[1]
  if (!first || !second) throw new Error('editors missing')
  return [first, second]
}

describe('selection bridge POC', () => {
  it('keeps the selection inside one editor without the bridge', async () => {
    const created = createBridgePage(false)
    page = created.page
    const [first, second] = roots(page)
    await new Promise((resolve) => setTimeout(resolve, 50))

    await userEvent.pointer([
      { target: first, coords: { x: 8, y: 12 }, keys: '[MouseLeft>]' },
      { target: second, coords: { x: 200, y: 12 } },
      { keys: '[/MouseLeft]' },
    ])

    const selected = window.getSelection()?.toString() ?? ''
    expect(selected).not.toContain('Second section text')
  })

  it('selects across editors when the page is the editable ancestor', async () => {
    const created = createBridgePage(true)
    page = created.page
    const [first, second] = roots(page)
    await new Promise((resolve) => setTimeout(resolve, 50))

    await userEvent.pointer([
      { target: first, coords: { x: 8, y: 12 }, keys: '[MouseLeft>]' },
      { target: second, coords: { x: 200, y: 12 } },
      { keys: '[/MouseLeft]' },
    ])

    expect(window.getSelection()?.toString()).toContain('section text')
    expect(window.getSelection()?.toString()).toContain('Second section text')
  })

  it('still edits inside a section after a native click', async () => {
    const created = createBridgePage(true)
    page = created.page
    const [, second] = roots(page)
    await new Promise((resolve) => setTimeout(resolve, 50))

    await userEvent.click(second)
    await userEvent.keyboard('!')

    expect(created.second.getHTML()).toContain('Second section text!')
    expect(created.first.getHTML()).toContain('First section text')
  })

  it('places the caret from a native click before typing', async () => {
    const created = createBridgePage(true)
    page = created.page
    const [first] = roots(page)
    await new Promise((resolve) => setTimeout(resolve, 50))

    await userEvent.pointer([
      { target: first, coords: { x: 140, y: 12 }, keys: '[MouseLeft]' },
    ])
    await new Promise((resolve) => setTimeout(resolve, 100))
    await userEvent.keyboard('X')

    const html = created.first.getHTML()
    expect(html).toContain('First section text')
    expect(html).toContain('X')
    expect(created.second.getHTML()).not.toContain('X')
  })

  it('copies the whole cross-section selection', async () => {
    const created = createBridgePage(true)
    page = created.page
    const [first, second] = roots(page)
    await new Promise((resolve) => setTimeout(resolve, 50))

    await userEvent.pointer([
      { target: first, coords: { x: 8, y: 12 }, keys: '[MouseLeft>]' },
      { target: second, coords: { x: 200, y: 12 } },
      { keys: '[/MouseLeft]' },
    ])
    let copied = ''
    const onCopy = () => {
      copied = window.getSelection()?.toString() ?? ''
    }
    document.addEventListener('copy', onCopy, true)
    try {
      await userEvent.copy()
    } finally {
      document.removeEventListener('copy', onCopy, true)
    }
    expect(copied).toContain('section text')
    expect(copied).toContain('Second section text')
  })

  it('includes a contenteditable heading section in the selection', async () => {
    const created = createBridgePage(true)
    page = created.page
    const [first, second] = roots(page)
    const heading = document.createElement('h2')
    heading.textContent = 'Heading text'
    heading.setAttribute('contenteditable', 'true')
    heading.style.padding = '12px'
    page.insertBefore(heading, page.lastElementChild)
    await new Promise((resolve) => setTimeout(resolve, 50))

    await userEvent.pointer([
      { target: first, coords: { x: 8, y: 12 }, keys: '[MouseLeft>]' },
      { target: second, coords: { x: 200, y: 12 } },
      { keys: '[/MouseLeft]' },
    ])

    const selected = window.getSelection()?.toString() ?? ''
    expect(selected).toContain('Heading text')
    expect(selected).toContain('Second section text')
  })
})
