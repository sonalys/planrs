import { beforeEach, describe, expect, it, vi } from 'vitest'

// DR-0028: the modules import each other in cycles, so none of them may read
// another while it is being evaluated. Whichever one is imported first is
// evaluated last in its cycle, which is where such a read would fail.
const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])

describe('app modules', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('finds the modules', () => {
    expect(Object.keys(modules).length).toBeGreaterThan(40)
  })

  // Each case loads the whole module graph afresh; the first pays for
  // transforming it cold, which under the full suite's load can take longer
  // than the default five seconds.
  it.each(Object.keys(modules))(
    '%s loads as the entry point',
    async (path) => {
      await expect(modules[path]?.()).resolves.toBeDefined()
    },
    30_000,
  )
})
