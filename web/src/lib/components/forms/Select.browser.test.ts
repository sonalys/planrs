import '@/styles/controls.css'
import { render, screen } from '@testing-library/svelte'
import { userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import FieldDropdown from './FieldDropdown.svelte'
import Select from './Select.svelte'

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
  it('stops Escape propagation while open and lets it propagate once closed', async () => {
    const parentEscape = vi.fn()
    const { container } = render(Select, {
      value: 'text',
      options: [
        { value: 'text', label: 'Text' },
        { value: 'number', label: 'Number' },
      ],
      ariaLabel: 'Row type',
      onchange: vi.fn(),
    })
    container.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') parentEscape()
    })

    const select = screen.getByLabelText('Row type') as HTMLSelectElement
    await userEvent.click(select)
    expect(select.matches(':open')).toBe(true)

    await userEvent.keyboard('{Escape}')
    expect(select.matches(':open')).toBe(false)
    expect(parentEscape).not.toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    expect(parentEscape).toHaveBeenCalledOnce()
  })

  it('applies progressive base-select styling and inline alignment cleanly', async () => {
    const onchange = vi.fn()
    render(Select, {
      value: 'text',
      variant: 'inline',
      options: [
        { value: 'text', label: 'Text' },
        { value: 'number', label: 'Number' },
      ],
      ariaLabel: 'Inline property type',
      onchange,
    })

    const select = screen.getByLabelText(
      'Inline property type',
    ) as HTMLSelectElement
    expect(getComputedStyle(select).paddingLeft).toBe('0px')

    if (CSS.supports('appearance', 'base-select')) {
      expect(getComputedStyle(select).appearance).toBe('base-select')
      expect(getComputedStyle(select).alignItems).toBe('center')
      expect(getComputedStyle(select, '::picker-icon').display).toBe('none')
    }

    await userEvent.click(select)
    expect(select.matches(':open')).toBe(true)

    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(select.matches(':open')).toBe(false)
    expect(onchange).toHaveBeenCalledWith('number')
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

  it('renders disabled select with reduced opacity and not-allowed cursor', () => {
    render(Select, {
      value: 'single',
      disabled: true,
      options: [
        { value: 'single', label: 'Parallelism: One at a time' },
        { value: 'parallel', label: 'Parallelism: Allow overlap' },
      ],
      ariaLabel: 'Parallelism',
      onchange: vi.fn(),
    })

    const select = screen.getByLabelText('Parallelism') as HTMLSelectElement
    expect(select.disabled).toBe(true)
    const style = getComputedStyle(select)
    expect(style.cursor).toBe('not-allowed')
    expect(Number.parseFloat(style.opacity)).toBeLessThan(0.8)
  })
})
