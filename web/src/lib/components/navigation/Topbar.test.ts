import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import Topbar from './Topbar.svelte'
import { createRawSnippet } from 'svelte'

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
  it('renders no view-specific actions or presence when none are contributed', () => {
    setup()
    expect(screen.queryByRole('button', { name: /contents/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /share/i })).toBeNull()
    expect(screen.queryByTestId('topbar-presence')).toBeNull()
  })

  it('toggles the mobile sidebar', async () => {
    const handlers = setup()
    const button = screen.getByRole('button', { name: 'Open sidebar' })

    expect(button).toHaveClass('borderless')
    await fireEvent.click(button)

    expect(handlers.onmobiletoggle).toHaveBeenCalledOnce()
  })

  it('renders the global search trigger aligned in topbar actions when onopensearch is provided', async () => {
    const onopensearch = vi.fn()
    setup({ onopensearch })

    const trigger = screen.getByRole('button', { name: 'Search workspace' })
    expect(trigger).toBeVisible()
    expect(trigger.closest('.topbar-actions')).not.toBeNull()

    await fireEvent.click(trigger)
    expect(onopensearch).toHaveBeenCalledOnce()
  })
})
