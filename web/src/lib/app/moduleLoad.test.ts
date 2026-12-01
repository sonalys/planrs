import { beforeEach, describe, expect, it, vi } from 'vitest'

// DR-0028: the modules import each other in cycles, so none of them may read
// another while it is being evaluated. Whichever one is imported first is
// evaluated last in its cycle, which is where such a read would fail.
const modules = import.meta.glob(['./*.ts', '!./*.test.ts'])

describe('app modules', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('finds the modules', () => {
    expect(Object.keys(modules).length).toBeGreaterThan(40)
  })

  it.each(Object.keys(modules))('%s loads as the entry point', async (path) => {
    await expect(modules[path]?.()).resolves.toBeDefined()
  })
})
