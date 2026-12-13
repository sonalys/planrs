import { describe, expect, it, vi } from 'vitest'
import { syncMainScrollOnViewChange } from './viewScroll'

/*
 * Requirements (DR-0109, FR-NAV-025):
 * - Top-level view switches reset `.main.scrollTop` to 0 even when a page
 *   previously had a focused block (`focusedSectionKey`).
 * - Direct page deep-links with a pending block anchor preserve anchor scroll.
 * - Returning from Settings or Automations to a page with a focused block
 *   discards the overlay's scroll offset and restores the block scroll target.
 */

describe('syncMainScrollOnViewChange (FR-NAV-025)', () => {
  // FR-NAV-025
  it('resets main scrollTop when switching from a focused page to Settings, Settings tabs, or Automations', () => {
    const main = document.createElement('main')
    main.scrollTop = 480

    expect(
      syncMainScrollOnViewChange(main, 'page:p1', 'settings:user', 'block-1'),
    ).toBe('reset')
    expect(main.scrollTop).toBe(0)

    main.scrollTop = 320
    expect(
      syncMainScrollOnViewChange(
        main,
        'settings:user',
        'settings:plugins',
        'block-1',
      ),
    ).toBe('reset')
    expect(main.scrollTop).toBe(0)

    main.scrollTop = 210
    expect(
      syncMainScrollOnViewChange(
        main,
        'page:p1',
        'automations:p1:list',
        'block-1',
      ),
    ).toBe('reset')
    expect(main.scrollTop).toBe(0)
  })

  // FR-NAV-025
  it('preserves scroll for direct page deep-links with a pending block focus anchor', () => {
    const main = document.createElement('main')
    main.scrollTop = 420
    const restoreFocus = vi.fn()

    expect(
      syncMainScrollOnViewChange(
        main,
        'folder:f1',
        'page:p1',
        'block-anchor',
        restoreFocus,
      ),
    ).toBe('preserve-anchor')
    expect(main.scrollTop).toBe(420)
    expect(restoreFocus).not.toHaveBeenCalled()
  })

  // FR-NAV-025
  it('resets overlay scroll offset and restores block focus when returning to a page from Settings or Automations', () => {
    const main = document.createElement('main')
    main.scrollTop = 640
    const restoreFocus = vi.fn()

    expect(
      syncMainScrollOnViewChange(
        main,
        'settings:offline',
        'page:p1',
        'block-7',
        restoreFocus,
      ),
    ).toBe('reset-and-restore')
    expect(main.scrollTop).toBe(0)
    expect(restoreFocus).toHaveBeenCalledWith('block-7')

    main.scrollTop = 300
    restoreFocus.mockClear()
    expect(
      syncMainScrollOnViewChange(
        main,
        'automations:p1:list',
        'page:p1',
        'block-7',
        restoreFocus,
      ),
    ).toBe('reset-and-restore')
    expect(main.scrollTop).toBe(0)
    expect(restoreFocus).toHaveBeenCalledWith('block-7')
  })

  // FR-NAV-025
  it('ignores initial render, identical view keys, and missing main element', () => {
    const main = document.createElement('main')
    main.scrollTop = 150

    expect(syncMainScrollOnViewChange(main, null, 'page:p1', null)).toBe('none')
    expect(syncMainScrollOnViewChange(main, 'page:p1', 'page:p1', null)).toBe(
      'none',
    )
    expect(syncMainScrollOnViewChange(null, 'page:p1', 'folder:f1', null)).toBe(
      'none',
    )
    expect(main.scrollTop).toBe(150)
  })
})
