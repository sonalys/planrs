import { render, screen } from '@testing-library/svelte'
import { userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import FieldDropdown from '@/lib/forms/FieldDropdown.svelte'
import Select from '@/lib/forms/Select.svelte'

async function expectRotated(element: Element, angle: 0 | 180): Promise<void> {
  const matrix = angle === 180 ? 'matrix(-1' : 'matrix(1'
  await expect.poll(() => getComputedStyle(element).transform).toContain(matrix)
}

describe('native select chevrons', () => {
  it('rotates the select chevron with the native picker', async () => {
    render(Select, {
      value: 'text',
      options: [
        { value: 'text', label: 'Text' },
        { value: 'number', label: 'Number' },
      ],
      ariaLabel: 'Property type',
      onchange: vi.fn(),
    })

    const select = screen.getByLabelText('Property type') as HTMLSelectElement
    const chevron = document.querySelector('.select-chevron') as SVGElement
    expect(select.matches(':open')).toBe(false)

    await userEvent.click(select)
    expect(select.matches(':open')).toBe(true)
    await expectRotated(chevron, 180)

    await userEvent.keyboard('{Escape}')
    expect(select.matches(':open')).toBe(false)
    await expectRotated(chevron, 0)
  })

  it('rotates the field dropdown chevron with the native picker', async () => {
    render(FieldDropdown, {
      value: 'status',
      options: [
        { value: 'status', label: 'Status', type: 'string' },
        { value: 'due', label: 'Due', type: 'date' },
      ],
      ariaLabel: 'Row property',
      onchange: vi.fn(),
    })

    const select = screen.getByRole('combobox', {
      name: 'Row property',
    }) as HTMLSelectElement
    const chevron = document.querySelector(
      '.field-dropdown-chevron',
    ) as SVGElement
    expect(select.matches(':open')).toBe(false)

    await userEvent.click(select)
    expect(select.matches(':open')).toBe(true)
    await expectRotated(chevron, 180)

    await userEvent.keyboard('{Escape}')
    expect(select.matches(':open')).toBe(false)
    await expectRotated(chevron, 0)
  })
})
