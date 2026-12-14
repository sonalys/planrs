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
  it('overrides the single top-right BackButton from nested sub-views and unwinds via Escape', async () => {
    const user = userEvent.setup()
    const baseBack = vi.fn()
    const nestedBack = vi.fn()
    const { component, rerender } = render(ViewLayoutHarness, {
      back: { title: 'Back to workspace', action: baseBack, escape: true },
      nestedBackActive: false,
      nestedBackTitle: 'Back to plugins',
      onNestedBack: nestedBack,
    })

    const initialBack = screen.getByRole('button', {
      name: 'Back to workspace',
    })
    expect(initialBack).toHaveTextContent('Back')
    expect(initialBack).toHaveAttribute('title', 'Back to workspace')
    await rerender({ nestedBackActive: true })
    const buttons = screen.getAllByRole('button', { name: /Back/ })
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toHaveAccessibleName('Back to plugins')
    expect(buttons[0]).toHaveAttribute('title', 'Back to plugins')
    expect(component.triggerEscape()).toBe(true)
    expect(nestedBack).toHaveBeenCalledOnce()
    expect(baseBack).not.toHaveBeenCalled()

    await user.click(buttons[0])
    expect(nestedBack).toHaveBeenCalledTimes(2)
    await rerender({ nestedBackActive: false })
    expect(
      screen.getByRole('button', { name: 'Back to workspace' }),
    ).toHaveAttribute('title', 'Back to workspace')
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
