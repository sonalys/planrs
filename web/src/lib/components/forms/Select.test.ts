import { render } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import Select from './Select.svelte'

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

  it('renders native optgroups when options include group labels', () => {
    const { container } = render(Select, {
      value: 'Status',
      options: [
        { value: 'Status', label: 'Status', group: 'Property schema' },
        { value: 'Priority', label: 'Priority', group: 'Property schema' },
        { value: 'title', label: 'Title', group: 'Document fields' },
      ],
      ariaLabel: 'Filter property',
      onchange: vi.fn(),
    })

    const groups = [...container.querySelectorAll('optgroup')].map(
      (group) => group.label,
    )
    expect(groups).toEqual(['Property schema', 'Document fields'])
  })
})
