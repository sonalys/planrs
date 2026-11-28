import { render } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import Select from '@/lib/forms/Select.svelte'

describe('Select', () => {
  it('renders the inline alignment variant', () => {
    const { container } = render(Select, {
      value: 'string',
      options: [{ value: 'string', label: 'Text' }],
      ariaLabel: 'Property type',
      variant: 'inline',
      onchange: vi.fn(),
    })

    expect(container.querySelector('.select-control')).toHaveClass('inline')
  })
})
