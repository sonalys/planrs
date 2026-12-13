import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import Topbar from './Topbar.svelte'
import { createRawSnippet } from 'svelte'

/*
 * Requirements (DR-0109, FR-NAV-025): the topbar renders the mobile sidebar
 * toggle, Breadcrumb, and view-contributed presence/actions snippets without
 * hardcoding view-specific branches.
 */

function setup(overrides: Record<string, unknown> = {}) {
  const handlers = {
    onmobiletoggle: vi.fn(),
    onnavigatebreadcrumb: vi.fn(),
    onopenbreadcrumbpage: vi.fn(),
  }
  render(Topbar, {
    mobileSidebarOpen: false,
    breadcrumbItems: [{ id: 'workspace', label: 'planrs' }],
    ...handlers,
    ...overrides,
  })
  return handlers
}

describe('Topbar', () => {
  // FR-NAV-025
  it('renders custom actions and presence snippets when supplied by the active view', async () => {
    const onAction = vi.fn()
    const actions = createRawSnippet(() => ({
      render: () => '<button type="button">Open contents</button>',
      setup: (node) => {
        node.addEventListener('click', onAction)
        return () => node.removeEventListener('click', onAction)
      },
    }))
    const presence = createRawSnippet(() => ({
      render: () => '<span data-testid="topbar-presence">Alice</span>',
    }))

    setup({ actions, presence })

    expect(screen.getByTestId('topbar-presence')).toHaveTextContent('Alice')
    await fireEvent.click(screen.getByRole('button', { name: 'Open contents' }))
    expect(onAction).toHaveBeenCalledOnce()
  })

  // FR-NAV-025
  it('renders no view-specific actions or presence when none are contributed', () => {
    setup()
    expect(screen.queryByRole('button', { name: /contents/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /share/i })).toBeNull()
    expect(screen.queryByTestId('topbar-presence')).toBeNull()
  })

  it('toggles the mobile sidebar', async () => {
    const handlers = setup()

    await fireEvent.click(screen.getByRole('button', { name: 'Open sidebar' }))

    expect(handlers.onmobiletoggle).toHaveBeenCalledOnce()
  })
})
