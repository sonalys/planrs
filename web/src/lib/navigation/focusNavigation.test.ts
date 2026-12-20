import { afterEach, describe, expect, it, vi } from 'vitest'
import { focusTextSection } from './focusNavigation'

describe('focusNavigation', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('resolves focusTextSection safely without scheduling retries when document is undefined', async () => {
    expect(typeof document).toBe('undefined')
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

    await expect(focusTextSection('section-1')).resolves.toBeUndefined()
    expect(setTimeoutSpy).not.toHaveBeenCalled()
  })
})
