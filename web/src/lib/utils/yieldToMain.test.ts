import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createYieldBudget,
  MAIN_THREAD_BUDGET_MS,
  yieldToMain,
} from './yieldToMain'

/*
 * Requirements: FR-SYNC-042, NFR-WS-004. Long background loops yield back to
 * the main thread with a 50ms budget using `scheduler.yield()` where available
 * and falling back to `setTimeout(..., 0)`.
 */

const originalDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  'scheduler',
)

function setScheduler(value: unknown): void {
  Object.defineProperty(globalThis, 'scheduler', {
    value,
    configurable: true,
    writable: true,
  })
}

function restoreScheduler(): void {
  if (originalDescriptor) {
    Object.defineProperty(globalThis, 'scheduler', originalDescriptor)
  } else {
    delete (globalThis as { scheduler?: unknown }).scheduler
  }
}

describe('yieldToMain', () => {
  afterEach(() => {
    restoreScheduler()
    vi.restoreAllMocks()
  })

  // FR-SYNC-042, NFR-WS-004
  it('uses scheduler.yield() bound to scheduler when supported', async () => {
    let calledThis: unknown = null
    const yieldSpy = vi.fn(function (this: unknown) {
      calledThis = this
      return Promise.resolve()
    })
    const schedulerObj = { yield: yieldSpy }
    setScheduler(schedulerObj)
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

    await yieldToMain()

    expect(yieldSpy).toHaveBeenCalledTimes(1)
    expect(calledThis).toBe(schedulerObj)
    expect(setTimeoutSpy).not.toHaveBeenCalled()
  })

  // FR-SYNC-042, NFR-WS-004
  it('falls back to setTimeout(..., 0) when scheduler.yield() is unavailable', async () => {
    setScheduler(undefined)
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

    await yieldToMain()

    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 0)
  })

  // FR-SYNC-042, NFR-WS-004
  it('yields only once the 50ms deadline budget elapses and resets the deadline', async () => {
    const yieldSpy = vi.fn(() => Promise.resolve())
    setScheduler({ yield: yieldSpy })
    let now = 100
    vi.spyOn(performance, 'now').mockImplementation(() => now)

    const budget = createYieldBudget()
    expect(MAIN_THREAD_BUDGET_MS).toBe(50)
    expect(budget.shouldYield()).toBe(false)

    now = 149
    expect(budget.shouldYield()).toBe(false)

    now = 150
    expect(budget.shouldYield()).toBe(true)

    await budget.yield()
    expect(yieldSpy).toHaveBeenCalledTimes(1)
    expect(budget.shouldYield()).toBe(false)

    now = 199
    expect(budget.shouldYield()).toBe(false)

    now = 200
    expect(budget.shouldYield()).toBe(true)
  })
})
