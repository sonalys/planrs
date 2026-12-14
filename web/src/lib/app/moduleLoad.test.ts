import { beforeEach, describe, expect, it, vi } from 'vitest'
const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])

describe('app modules', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('finds the modules', () => {
    expect(Object.keys(modules).length).toBeGreaterThan(40)
  })
  it.each(Object.keys(modules))(
    '%s loads as the entry point',
    async (path) => {
      await expect(modules[path]?.()).resolves.toBeDefined()
    },
    30_000,
  )
})
