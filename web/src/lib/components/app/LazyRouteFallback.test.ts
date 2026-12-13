import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import LazyRouteFallback from './LazyRouteFallback.svelte'

/*
 * Requirements: FR-SYNC-047 in `docs/specs/product.spec.md`. Lazy workspace
 * routes render a centered ViewLayout fallback with an isolated `role="status"`
 * message, accurate online/offline copy, and working Retry and Back actions.
 */

describe('LazyRouteFallback', () => {
  // FR-SYNC-047
  it('renders offline copy with Retry and Back actions and keeps role="status" on the message only', async () => {
    const onRetry = vi.fn()
    const onBack = vi.fn()
    render(LazyRouteFallback, {
      props: {
        title: 'Could not open Profile',
        online: false,
        onRetry,
        onBack,
        backLabel: 'Back to settings',
      },
    })

    const heading = screen.getByRole('heading', {
      level: 1,
      name: 'Could not open Profile',
    })
    const status = screen.getByRole('status')
    expect(status.tagName).toBe('P')
    expect(status).toHaveTextContent(
      'This view isn’t cached on this device yet. Reconnect to load it, or go back.',
    )
    expect(status.contains(heading)).toBe(false)

    const retryBtn = screen.getByRole('button', { name: 'Try again' })
    const backBtn = screen.getByRole('button', { name: 'Back to settings' })
    expect(status.contains(retryBtn)).toBe(false)
    expect(status.contains(backBtn)).toBe(false)

    await fireEvent.click(retryBtn)
    await fireEvent.click(backBtn)
    expect(onRetry).toHaveBeenCalledOnce()
    expect(onBack).toHaveBeenCalledOnce()
  })

  // FR-SYNC-047
  it('omits back copy and Back button when no onBack handler is provided and adapts copy when online', async () => {
    const { rerender } = render(LazyRouteFallback, {
      props: {
        title: 'Could not open Setup',
        online: false,
        onRetry: vi.fn(),
      },
    })

    expect(screen.getByRole('status')).toHaveTextContent(
      'This view isn’t cached on this device yet. Reconnect to load it.',
    )
    expect(screen.getByRole('status').textContent).not.toContain('go back')
    expect(screen.queryByRole('button', { name: /Back/ })).toBeNull()

    await rerender({
      title: 'Could not open Settings',
      online: true,
      onRetry: vi.fn(),
    })
    expect(screen.getByRole('status')).toHaveTextContent(
      'This view couldn’t be loaded right now. Try again, or reload if an update is available.',
    )
  })
})
