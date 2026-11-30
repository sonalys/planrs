import { render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import PropertyValueEditorHarness from '@/test/PropertyValueEditorHarness.svelte'

const initial = {
  type: 'dict',
  value: {
    owner: { type: 'string', value: 'alice' },
    stage: { type: 'string', value: 'beta' },
  },
}

function layout(width: number) {
  const target = document.createElement('div')
  target.style.width = `${width}px`
  document.body.append(target)
  render(PropertyValueEditorHarness, { target, props: { initial } })
  const key = screen.getByRole('textbox', { name: 'Key owner' })
  const entry = key.closest('.dict-entry') as HTMLElement
  const value = entry.querySelector('.dict-value input') as HTMLElement
  return {
    bounds: target.getBoundingClientRect(),
    key: key.getBoundingClientRect(),
    type: screen
      .getByRole('combobox', { name: 'Type of owner' })
      .getBoundingClientRect(),
    value: value.getBoundingClientRect(),
    remove: screen
      .getByRole('button', { name: 'Remove entry owner' })
      .getBoundingClientRect(),
  }
}

function middle(rect: DOMRect): number {
  return rect.top + rect.height / 2
}

describe('dictionary entries in a real layout', () => {
  // FR-PROP-042
  it('puts the value beside its key when the row is wide enough', () => {
    const { bounds, key, type, value, remove } = layout(560)

    expect(value.left).toBeGreaterThan(type.right - 1)
    expect(type.left).toBeGreaterThan(key.right - 1)
    expect(Math.abs(middle(value) - middle(key))).toBeLessThan(2)
    expect(Math.abs(middle(remove) - middle(key))).toBeLessThan(2)
    expect(remove.right).toBeLessThanOrEqual(bounds.right)
  })

  // FR-PROP-042
  it('moves the value below its key in a 280px row', () => {
    const { bounds, key, type, value, remove } = layout(280)

    expect(Math.abs(middle(type) - middle(key))).toBeLessThan(2)
    expect(value.top).toBeGreaterThanOrEqual(key.bottom - 1)
    // The remove control stays on the value's line instead of wrapping alone.
    expect(Math.abs(middle(remove) - middle(value))).toBeLessThan(2)
    for (const rect of [key, type, value, remove]) {
      expect(rect.left).toBeGreaterThanOrEqual(bounds.left)
      expect(rect.right).toBeLessThanOrEqual(bounds.right)
    }
    expect(value.width).toBeGreaterThan(180)
  })
})
