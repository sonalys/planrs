import { render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import PropertyValueEditorHarness from '@/test/PropertyValueEditorHarness.svelte'

function container(width: number): HTMLElement {
  const element = document.createElement('div')
  element.style.width = `${width}px`
  document.body.append(element)
  return element
}

describe('list items in a real layout', () => {
  // FR-PROP-035
  it('wraps the item fields inside a 300px container', () => {
    const target = container(300)
    render(PropertyValueEditorHarness, {
      target,
      props: {
        initial: {
          type: 'list',
          item_type: 'string',
          value: [
            'design',
            'a considerably longer tag',
            'qa',
            'release',
            'docs',
            'backend',
            'frontend',
          ],
        },
      },
    })

    const bounds = target.getBoundingClientRect()
    const items = screen.getAllByRole('textbox', { name: /^List item \d+$/ })
    const rects = items.map((item) => item.getBoundingClientRect())
    for (const rect of rects) {
      expect(rect.left).toBeGreaterThanOrEqual(bounds.left)
      expect(rect.right).toBeLessThanOrEqual(bounds.right)
    }
    expect(new Set(rects.map((rect) => Math.round(rect.top))).size).toBeGreaterThan(
      1,
    )

    // Each field is as wide as its text, not one full-width row per item.
    const [design, longer, qa] = rects
    expect(qa?.width).toBeLessThan(design?.width ?? 0)
    expect(design?.width).toBeLessThan(longer?.width ?? 0)
    expect(longer?.width).toBeLessThan(220)

    const draft = screen
      .getByRole('textbox', { name: 'New list item' })
      .getBoundingClientRect()
    expect(draft.right).toBeLessThanOrEqual(bounds.right)
    expect(draft.width).toBeGreaterThanOrEqual(60)
  })

  // FR-PROP-035
  it('keeps an item longer than the container inside it', () => {
    const target = container(200)
    render(PropertyValueEditorHarness, {
      target,
      props: {
        initial: {
          type: 'list',
          item_type: 'string',
          value: ['an item whose text is far wider than the space it has'],
        },
      },
    })

    const bounds = target.getBoundingClientRect()
    const rect = screen
      .getByRole('textbox', { name: 'List item 1' })
      .getBoundingClientRect()
    expect(rect.right).toBeLessThanOrEqual(bounds.right)
    expect(
      screen.getByRole('button', { name: 'Remove item 1' }).getBoundingClientRect()
        .right,
    ).toBeLessThanOrEqual(bounds.right)
  })
})
