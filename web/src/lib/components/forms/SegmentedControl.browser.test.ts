import { render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import SegmentedControl from './SegmentedControl.svelte'

describe('SegmentedControl in a real browser', () => {
  it('renders selected chip without a border and anchors a smooth sliding indicator across value changes', async () => {
    await page.viewport(800, 600)
    const options = [
      { value: 'table', label: 'Table' },
      { value: 'grid', label: 'Grid' },
      { value: 'card', label: 'Card' },
    ] as const

    const { container, rerender } = render(SegmentedControl, {
      value: 'table',
      ariaLabel: 'Layout mode',
      options,
      onchange: (next) => {
        void rerender({
          value: next,
          ariaLabel: 'Layout mode',
          options,
          onchange: () => {},
        })
      },
    })

    const group = container.querySelector<HTMLElement>('.segmented-control')
    expect(group).not.toBeNull()
    expect(group?.classList.contains('has-active')).toBe(true)

    const tableBtn = screen.getByRole('button', { name: 'Table' })
    const gridBtn = screen.getByRole('button', { name: 'Grid' })

    const activeBtnStyle = getComputedStyle(tableBtn)
    expect(activeBtnStyle.borderTopWidth).toBe('0px')
    expect(activeBtnStyle.borderRightWidth).toBe('0px')
    expect(activeBtnStyle.borderBottomWidth).toBe('0px')
    expect(activeBtnStyle.borderLeftWidth).toBe('0px')

    const indicatorBefore = getComputedStyle(group as HTMLElement, '::before')
    expect(indicatorBefore.content).toBe('""')
    expect(indicatorBefore.position).toBe('absolute')
    expect(indicatorBefore.borderTopWidth).toBe('0px')
    expect(Number.parseFloat(indicatorBefore.width)).toBeCloseTo(
      tableBtn.getBoundingClientRect().width,
      0,
    )

    const initialLeft = Number.parseFloat(indicatorBefore.left)
    await userEvent.click(gridBtn)
    expect(gridBtn).toHaveAttribute('aria-pressed', 'true')
    expect(tableBtn).toHaveAttribute('aria-pressed', 'false')

    await new Promise((resolve) => setTimeout(resolve, 260))
    const indicatorAfter = getComputedStyle(group as HTMLElement, '::before')
    const nextLeft = Number.parseFloat(indicatorAfter.left)
    expect(nextLeft).toBeGreaterThan(initialLeft)
    expect(Number.parseFloat(indicatorAfter.width)).toBeCloseTo(
      gridBtn.getBoundingClientRect().width,
      0,
    )
  })
})
