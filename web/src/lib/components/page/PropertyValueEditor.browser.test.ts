import { render, screen } from '@testing-library/svelte'
import { userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import PropertyValueEditor from '@/lib/components/page/PropertyValueEditor.svelte'

function topElementAt(element: Element): Element | null {
  const rect = element.getBoundingClientRect()
  return document.elementFromPoint(
    rect.left + rect.width / 2,
    rect.top + rect.height / 2,
  )
}

describe('date values in a real browser', () => {
  it('lets the user select the date text instead of opening a native picker', async () => {
    render(PropertyValueEditor, {
      value: { type: 'date', value: '2026-11-26' },
      documents: [],
      onchange: vi.fn(),
    })

    const input = screen.getByRole('textbox', { name: 'Property value' })
    expect(input).toHaveAttribute('type', 'text')
    expect(topElementAt(input)).toBe(input)

    await userEvent.click(input)
    await userEvent.tripleClick(input)

    const field = input as HTMLInputElement
    expect(field.selectionStart).toBe(0)
    expect(field.selectionEnd).toBe(field.value.length)
    expect(field.value).toBe('2026-11-26')
  })
})
