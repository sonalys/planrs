import { render, screen } from '@testing-library/svelte'
import { createRawSnippet } from 'svelte'
import { describe, expect, it } from 'vitest'
import Chip from './Chip.svelte'

describe('Chip', () => {
  it('renders a bordered pill chip with semantic tone, size, role, and optional icon', () => {
    const label = createRawSnippet(() => ({
      render: () => '<span>Latest</span>',
    }))
    render(Chip, {
      tone: 'good',
      size: 'md',
      icon: 'check',
      role: 'status',
      children: label,
    })

    const chip = screen.getByRole('status')
    expect(chip).toHaveTextContent('Latest')
    expect(chip).toHaveAttribute('data-tone', 'good')
    expect(chip).toHaveAttribute('data-size', 'md')
    expect(chip.querySelector('svg')).not.toBeNull()
  })

  it('supports compact uppercase and tabular variants', () => {
    const label = createRawSnippet(() => ({
      render: () => '<span>Admin</span>',
    }))
    render(Chip, {
      tone: 'accent',
      size: 'sm',
      uppercase: true,
      tabular: true,
      class: 'group-badge admin',
      children: label,
    })

    const chip = screen.getByText('Admin').closest('.chip')
    expect(chip).toHaveAttribute('data-tone', 'accent')
    expect(chip).toHaveAttribute('data-size', 'sm')
    expect(chip).toHaveAttribute('data-uppercase', 'true')
    expect(chip).toHaveAttribute('data-tabular', 'true')
    expect(chip).toHaveClass('group-badge', 'admin')
  })
})
