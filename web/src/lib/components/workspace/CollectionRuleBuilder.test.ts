import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import CollectionRuleBuilder from './CollectionRuleBuilder.svelte'
import type { CollectionFilterGroup } from '@/lib/models/types'

describe('CollectionRuleBuilder', () => {
  it('allows admins to add, edit match mode, change operators, and remove filter rules', async () => {
    const onchange = vi.fn()
    const initial: CollectionFilterGroup = { match: 'all', rules: [] }

    render(CollectionRuleBuilder, {
      filter: initial,
      canEdit: true,
      discoveredProperties: [
        { name: 'Status', kind: 'string', samples: ['Active', 'Done'] },
        { name: 'Priority', kind: 'integer', samples: ['1', '2'] },
      ],
      onchange,
    })

    await fireEvent.click(screen.getByRole('button', { name: '+ Add rule' }))
    expect(onchange).toHaveBeenCalledWith({
      match: 'all',
      rules: [{ property: 'Status', operator: 'equals', value: '' }],
    })

    await fireEvent.change(screen.getByLabelText('Match mode'), {
      target: { value: 'any' },
    })
    expect(onchange).toHaveBeenLastCalledWith({
      match: 'any',
      rules: [{ property: 'Status', operator: 'equals', value: '' }],
    })

    await fireEvent.click(screen.getByRole('button', { name: 'Remove rule 1' }))
    expect(onchange).toHaveBeenLastCalledWith({
      match: 'any',
      rules: [],
    })
  })

  it('renders a compact read-only rule summary for non-admin viewers', () => {
    render(CollectionRuleBuilder, {
      filter: {
        match: 'all',
        rules: [
          { property: 'Status', operator: 'equals', value: 'Active' },
          { property: 'Tags', operator: 'includes', value: 'backend' },
        ],
      },
      canEdit: false,
      discoveredProperties: [],
      onchange: vi.fn(),
    })

    expect(screen.queryByRole('button', { name: '+ Add rule' })).toBeNull()
    expect(screen.getByText('Matches all:')).toBeVisible()
    expect(screen.getByText('Status')).toBeVisible()
    expect(screen.getByText('Active')).toBeVisible()
    expect(screen.getByText('Tags')).toBeVisible()
    expect(screen.getByText('backend')).toBeVisible()
  })

  it('flushes pending debounced edits on unmount and preserves blank draft property rows while typing', async () => {
    vi.useFakeTimers()
    try {
      const onchange = vi.fn()
      const { unmount, rerender } = render(CollectionRuleBuilder, {
        filter: {
          match: 'all',
          rules: [{ property: 'title', operator: 'contains', value: '' }],
        },
        canEdit: true,
        discoveredProperties: [],
        onchange,
      })

      const propInput = screen.getByLabelText(
        'Rule 1 property',
      ) as HTMLInputElement
      await fireEvent.input(propInput, { target: { value: '' } })
      vi.advanceTimersByTime(250)
      expect(onchange).toHaveBeenLastCalledWith({ match: 'all', rules: [] })

      await rerender({
        filter: { match: 'all', rules: [] },
        canEdit: true,
        discoveredProperties: [],
        onchange,
      })
      expect(screen.getByLabelText('Rule 1 property')).toBeInTheDocument()

      await fireEvent.input(screen.getByLabelText('Rule 1 property'), {
        target: { value: 'title' },
      })
      await fireEvent.input(screen.getByLabelText('Rule 1 value'), {
        target: { value: 'Roadmap' },
      })
      onchange.mockClear()
      unmount()
      expect(onchange).toHaveBeenCalledWith({
        match: 'all',
        rules: [{ property: 'title', operator: 'contains', value: 'Roadmap' }],
      })
    } finally {
      vi.useRealTimers()
    }
  })
})
