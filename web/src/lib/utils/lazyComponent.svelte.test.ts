import { describe, expect, it, vi } from 'vitest'
import { createLazyComponent } from './lazyComponent.svelte'

/*
 * Requirements: FR-SYNC-047 in `docs/specs/product.spec.md`. Lazy workspace
 * routes track active load failures, guard against undefined module exports,
 * keep speculative preloads silent on failure, and support clean retries.
 */

describe('createLazyComponent', () => {
  // FR-SYNC-047
  it('loads on first get() and returns the component synchronously afterwards', async () => {
    const FakeComponent = { name: 'SettingsPage' }
    const loader = vi.fn(async () => ({ default: FakeComponent }))
    const lazy = createLazyComponent(loader)

    expect(lazy.loaded).toBe(false)
    expect(lazy.failed).toBe(false)
    expect(lazy.get()).toBeNull()
    expect(loader).toHaveBeenCalledOnce()

    await vi.waitFor(() => expect(lazy.loaded).toBe(true))
    expect(lazy.get()).toBe(FakeComponent)
    expect(lazy.failed).toBe(false)
    expect(loader).toHaveBeenCalledOnce()
  })

  // FR-SYNC-047
  it('keeps speculative preload failures silent until actively requested, then surfaces failure and retries cleanly', async () => {
    const FakeComponent = { name: 'UserProfile' }
    let attempt = 0
    const loader = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('offline preload')
      if (attempt === 2) return undefined
      return { default: FakeComponent }
    })
    const lazy = createLazyComponent(loader)

    // Background speculative preload fails silently without setting failed=true.
    await lazy.preload()
    expect(lazy.loaded).toBe(false)
    expect(lazy.failed).toBe(false)

    // Active get() when module resolves to undefined (e.g. prevented preload error)
    // sets failed=true and does not spin on repeated get() calls.
    expect(lazy.get()).toBeNull()
    await vi.waitFor(() => expect(lazy.failed).toBe(true))
    expect(loader).toHaveBeenCalledTimes(2)
    expect(lazy.get()).toBeNull()
    expect(loader).toHaveBeenCalledTimes(2)

    // Explicit retry clears failure and resolves once network recovers.
    await lazy.retry()
    expect(lazy.failed).toBe(false)
    expect(lazy.loaded).toBe(true)
    expect(lazy.get()).toBe(FakeComponent)
    expect(loader).toHaveBeenCalledTimes(3)
  })

  // FR-SYNC-047
  it('surfaces failure if an in-flight preload rejects after get() requests the view', async () => {
    let rejectLoad!: (reason?: unknown) => void
    const loader = vi.fn(
      () =>
        new Promise<{ default: { name: string } }>((_resolve, reject) => {
          rejectLoad = reject
        }),
    )
    const lazy = createLazyComponent(loader)

    const preloadPromise = lazy.preload()
    expect(lazy.get()).toBeNull()
    expect(loader).toHaveBeenCalledOnce()

    rejectLoad(new Error('network lost'))
    await preloadPromise
    expect(lazy.failed).toBe(true)
    expect(lazy.loaded).toBe(false)
  })
})
