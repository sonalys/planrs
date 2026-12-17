import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import ViewLayoutHarness from '@/test/ViewLayoutHarness.svelte'

describe('ViewLayout and ViewChrome (DR-0109)', () => {
  it('renders standard layout with a single h1, width preset, tabs, footer, and heading focus', async () => {
    const { container, rerender } = render(ViewLayoutHarness, {
      width: 'wide',
      showTabs: true,
      showFooter: true,
      focusHeading: true,
      focusKey: 'step-1',
    })

    const heading = screen.getByRole('heading', {
      level: 1,
      name: 'Primary view',
    })
    expect(heading).toBeVisible()
    expect(document.activeElement).toBe(heading)
    expect(screen.getByText('Standardized subtitle')).toBeVisible()
    expect(screen.getByRole('tablist', { name: 'Demo tabs' })).toBeVisible()
    expect(screen.getByText('Footer note')).toBeVisible()
    expect(container.querySelector('.view-layout')).toHaveAttribute(
      'data-width',
      'wide',
    )
    expect(container.querySelector('.view-layout-shell')).toHaveAttribute(
      'data-view-layout',
      'standard',
    )
    ;(document.activeElement as HTMLElement)?.blur()
    await rerender({ focusKey: 'step-2' })
    expect(document.activeElement).toBe(heading)
  })
  it('supports full-bleed and centered layout modes', async () => {
    const { container, rerender } = render(ViewLayoutHarness, {
      layout: 'full-bleed',
    })

    expect(container.querySelector('.view-layout-shell')).toHaveAttribute(
      'data-view-layout',
      'full-bleed',
    )
    expect(screen.getByTestId('full-bleed-canvas')).toBeVisible()
    expect(screen.queryByRole('heading', { name: 'Primary view' })).toBeNull()

    await rerender({ layout: 'centered' })
    expect(container.querySelector('.view-layout-shell')).toHaveAttribute(
      'data-view-layout',
      'centered',
    )
    expect(
      screen.getByRole('heading', { level: 1, name: 'Empty state' }),
    ).toBeVisible()
  })
  it('omits view-level Back buttons and unwinds nested sub-views via Escape', async () => {
    const baseBack = vi.fn()
    const nestedBack = vi.fn()
    const { component, rerender } = render(ViewLayoutHarness, {
      back: { action: baseBack, escape: true },
      nestedBackActive: false,
      onNestedBack: nestedBack,
    })

    expect(screen.queryByRole('button', { name: /Back/ })).toBeNull()
    await rerender({ nestedBackActive: true })
    expect(screen.queryByRole('button', { name: /Back/ })).toBeNull()
    expect(component.triggerEscape()).toBe(true)
    expect(nestedBack).toHaveBeenCalledOnce()
    expect(baseBack).not.toHaveBeenCalled()

    await rerender({ nestedBackActive: false })
    expect(component.triggerEscape()).toBe(true)
    expect(baseBack).toHaveBeenCalledOnce()
  })
  it('scopes ViewChrome topbar actions and presence strictly to the currently mounted view', async () => {
    const user = userEvent.setup()
    const onTopbarAction = vi.fn()
    const { rerender } = render(ViewLayoutHarness, {
      activeView: 'first',
      onTopbarAction,
    })

    const firstAction = screen.getByRole('button', { name: 'First action' })
    expect(firstAction).toBeVisible()
    expect(screen.getByTestId('presence-badge')).toBeVisible()

    await user.click(firstAction)
    expect(onTopbarAction).toHaveBeenCalledOnce()
    await rerender({ activeView: 'second' })
    expect(screen.queryByRole('button', { name: 'First action' })).toBeNull()
    expect(screen.queryByTestId('presence-badge')).toBeNull()
    expect(screen.getByRole('button', { name: 'Second action' })).toBeVisible()
    await rerender({ activeView: 'none' })
    expect(screen.queryByRole('button', { name: 'Second action' })).toBeNull()
  })
})
