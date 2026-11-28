import { describe, expect, it } from 'vitest'
import { formatBytes } from '@/lib/utils/format'

describe('formatBytes', () => {
  it('formats byte sizes with compact units', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(-1)).toBe('0 B')
    expect(formatBytes(Number.NaN)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1024)).toBe('1 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(10 * 1024)).toBe('10 KB')
    expect(formatBytes(20 * 1024 * 1024)).toBe('20 MB')
  })
})
