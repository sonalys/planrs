import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import type { CollectionFilterRule } from '@/lib/models/types'
import ColumnFilterMenu from './ColumnFilterMenu.svelte'

describe('ColumnFilterMenu', () => {
  it('opens the popover, applies a column rule, highlights active state, and clears it', async () => {
    let rules: CollectionFilterRule[] = []
    const onUpdateRules = vi.fn((next: CollectionFilterRule[]) => {
      rules = next
    })
    const { rerender } = render(ColumnFilterMenu, {
      propertyKey: 'status',
      label: 'Status',
      kind: 'enum',
      options: ['Todo', 'Done'],
      rules,
      onUpdateRules,
    })

    const trigger = screen.getByRole('button', { name: 'Filter Status' })
    expect(trigger.classList.contains('is-active')).toBe(false)

    await fireEvent.click(trigger)
    const select = screen.getByLabelText('Status value')
    await fireEvent.change(select, { target: { value: 'Todo' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Apply' }))

    expect(onUpdateRules).toHaveBeenCalledWith([
      { property: 'status', operator: 'equals', value: 'Todo' },
    ])

    await rerender({ rules })
    const activeTrigger = screen.getByRole('button', {
      name: 'Filter Status (active)',
    })
    expect(activeTrigger.classList.contains('is-active')).toBe(true)
    expect(activeTrigger.getAttribute('title')).toContain('Todo')

    await fireEvent.click(activeTrigger)
    await fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(onUpdateRules).toHaveBeenLastCalledWith([])
  })
})
