import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import DateTimePicker from './DateTimePicker.svelte'
import {
  buildMonthGrid,
  buildYearGrid,
  daysInMonth,
  formatCalendarDate,
  formatTriggerDateTime,
  yearPageStart,
} from './dateTimeCalendar'

describe('dateTimeCalendar', () => {
  it('handles leap years, day clamping, 42-cell Monday-first grids, and 12-year pages', () => {
    expect(daysInMonth(2026, 2)).toBe(28)
    expect(daysInMonth(2028, 2)).toBe(29)
    expect(formatCalendarDate(2026, 2, 31)).toBe('2026-02-28')
    expect(formatCalendarDate(2028, 2, 31)).toBe('2028-02-29')

    const dec2026 = buildMonthGrid(2026, 12)
    expect(dec2026).toHaveLength(42)
    expect(dec2026[0]?.iso).toBe('2026-11-30')
    expect(dec2026[1]).toMatchObject({
      iso: '2026-12-01',
      inCurrentMonth: true,
    })

    const start = yearPageStart(2026)
    const years = buildYearGrid(start)
    expect(years).toHaveLength(12)
    expect(years).toContain(2026)
    expect(formatTriggerDateTime('2026-12-29', '10:30')).toContain('10:30')
    expect(formatTriggerDateTime('2026-12-29', '10:30')).toContain('2026')
  })
})

describe('DateTimePicker', () => {
  it('supports choosing year, month, day, and time inside one popover with day clamping', async () => {
    const onchange = vi.fn<(next: { date: string; time: string }) => void>()
    const { rerender } = render(DateTimePicker, {
      id: 'due-picker',
      date: '2026-01-31',
      time: '09:00',
      timeZone: 'UTC',
      ariaLabel: 'Next due',
      onchange,
    })

    const trigger = screen.getByRole('button', { name: 'Next due' })
    expect(trigger.textContent).toContain('2026')
    expect(trigger.textContent).toContain('09:00')

    await fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'Choose date and time' })

    await fireEvent.click(
      within(dialog).getByRole('button', { name: 'Choose year' }),
    )
    await fireEvent.click(within(dialog).getByRole('button', { name: '2028' }))
    expect(onchange).toHaveBeenLastCalledWith({
      date: '2028-01-31',
      time: '09:00',
    })
    await rerender({
      id: 'due-picker',
      date: '2028-01-31',
      time: '09:00',
      timeZone: 'UTC',
      ariaLabel: 'Next due',
      onchange,
    })

    await fireEvent.click(
      within(dialog).getByRole('button', { name: 'February 2028' }),
    )
    expect(onchange).toHaveBeenLastCalledWith({
      date: '2028-02-29',
      time: '09:00',
    })
    await rerender({
      id: 'due-picker',
      date: '2028-02-29',
      time: '09:00',
      timeZone: 'UTC',
      ariaLabel: 'Next due',
      onchange,
    })

    await fireEvent.click(
      within(dialog).getByRole('button', { name: 'February 14, 2028' }),
    )
    expect(onchange).toHaveBeenLastCalledWith({
      date: '2028-02-14',
      time: '09:00',
    })
    await rerender({
      id: 'due-picker',
      date: '2028-02-14',
      time: '09:00',
      timeZone: 'UTC',
      ariaLabel: 'Next due',
      onchange,
    })

    await fireEvent.click(
      within(dialog).getByRole('button', { name: 'Pick time' }),
    )
    await fireEvent.click(
      within(dialog).getByRole('button', { name: 'Hour 14' }),
    )
    await rerender({
      id: 'due-picker',
      date: '2028-02-14',
      time: '14:00',
      timeZone: 'UTC',
      ariaLabel: 'Next due',
      onchange,
    })
    await fireEvent.click(
      within(dialog).getByRole('button', { name: 'Minute 35' }),
    )
    expect(onchange).toHaveBeenLastCalledWith({
      date: '2028-02-14',
      time: '14:35',
    })

    const minuteInput = within(dialog).getByRole('textbox', { name: 'Minute' })
    await fireEvent.input(minuteInput, { target: { value: '42' } })
    expect(onchange).toHaveBeenLastCalledWith({
      date: '2028-02-14',
      time: '14:42',
    })

    await fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    expect(
      screen.queryByRole('dialog', { name: 'Choose date and time' }),
    ).toBeNull()
  })
})
