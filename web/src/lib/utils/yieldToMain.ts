/**
 * Default main-thread time slice in milliseconds. Tasks exceeding 50ms become
 * long tasks that delay user input handling (INP).
 */
export const MAIN_THREAD_BUDGET_MS = 50

interface SchedulerWithYield {
  yield?: () => Promise<void>
}

export interface YieldBudget {
  shouldYield(): boolean
  yield(): Promise<void>
}

function getSchedulerYield(): (() => Promise<void>) | null {
  if (typeof globalThis === 'undefined' || !('scheduler' in globalThis)) {
    return null
  }
  const scheduler = (globalThis as { scheduler?: SchedulerWithYield }).scheduler
  const yieldMethod = scheduler?.yield
  return typeof yieldMethod === 'function'
    ? () => yieldMethod.call(scheduler)
    : null
}

/**
 * Yield control back to the browser main thread so pending user inputs and
 * paint frames can run between chunks of async work. Uses `scheduler.yield()`
 * when supported and falls back to `setTimeout(..., 0)`.
 */
export function yieldToMain(): Promise<void> {
  const yieldFn = getSchedulerYield()
  if (yieldFn) return yieldFn()
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

/**
 * Time-based deadline budget (default 50ms) for breaking up long async loops
 * without suspending on iterations that stay within the current frame budget.
 */
export function createYieldBudget(
  budgetMs = MAIN_THREAD_BUDGET_MS,
): YieldBudget {
  let deadline = performance.now() + budgetMs
  return {
    shouldYield(): boolean {
      return performance.now() >= deadline
    },
    async yield(): Promise<void> {
      await yieldToMain()
      deadline = performance.now() + budgetMs
    },
  }
}
