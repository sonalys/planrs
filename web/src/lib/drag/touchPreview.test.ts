import { afterEach, describe, expect, it } from 'vitest'
import {
  hasTouchPreview,
  hideTouchPreview,
  moveTouchPreview,
  showTouchPreview,
} from './touchPreview'

function sized(element: HTMLElement): HTMLElement {
  element.getBoundingClientRect = () =>
    ({ left: 100, top: 50, width: 200, height: 100 } as DOMRect)
  return element
}

describe('touch preview', () => {
  afterEach(() => {
    hideTouchPreview()
    document.body.replaceChildren()
  })

  it('clones the dragged surface under the pointer', () => {
    const source = sized(document.createElement('section'))
    source.textContent = 'Drag me'
    document.body.append(source)

    showTouchPreview(source, 150, 80)

    const preview = document.querySelector<HTMLElement>('.touch-drag-preview')
    expect(preview).not.toBeNull()
    expect(preview?.textContent).toBe('Drag me')
    expect(preview?.getAttribute('aria-hidden')).toBe('true')
    expect(preview?.style.left).toBe('100px')
    expect(preview?.style.top).toBe('50px')
    expect(preview?.style.width).toBe('200px')
    expect(preview?.style.height).toBe('100px')
  })

  it('follows the pointer and is removed when hidden', () => {
    const source = sized(document.createElement('section'))
    document.body.append(source)

    showTouchPreview(source, 150, 80)
    moveTouchPreview(200, 130)

    const preview = document.querySelector<HTMLElement>('.touch-drag-preview')
    expect(preview?.style.left).toBe('150px')
    expect(preview?.style.top).toBe('100px')

    hideTouchPreview()
    expect(hasTouchPreview()).toBe(false)
    expect(document.querySelector('.touch-drag-preview')).toBeNull()
  })

  it('wraps a table row so its columns keep their layout', () => {
    const table = document.createElement('table')
    table.className = 'data-table'
    const body = document.createElement('tbody')
    const row = sized(document.createElement('tr'))
    body.append(row)
    table.append(body)
    document.body.append(table)

    showTouchPreview(row, 110, 60)

    const preview = document.querySelector<HTMLElement>(
      '.touch-drag-preview',
    )
    expect(preview?.tagName).toBe('TABLE')
    expect(preview?.classList.contains('data-table')).toBe(true)
    expect(preview?.querySelector('tr')).not.toBeNull()
  })
})
