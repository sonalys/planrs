import { describe, expect, it } from 'vitest'
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from './collabAwareness'

describe('collabAwareness binary wire protocol', () => {
  it('round-trips 53-bit client IDs, UTF-8 states, updates, and removals', () => {
    const a = new Awareness({ clientID: Number.MAX_SAFE_INTEGER - 11 })
    const b = new Awareness({ clientID: 42 })
    try {
      const seen: Array<{ added: number[]; updated: number[]; removed: number[] }> = []
      b.on('change', (changes) => {
        seen.push(changes)
      })

      a.setLocalState({ user: { name: 'Ada 🚀', color: '#00aa55' } })
      const encoded = encodeAwarenessUpdate(a, [a.clientID])
      applyAwarenessUpdate(b, encoded, 'remote')

      expect(b.getStates().get(a.clientID)).toEqual({
        user: { name: 'Ada 🚀', color: '#00aa55' },
      })
      expect(seen.at(-1)?.added).toEqual([a.clientID])

      a.setLocalStateField('pointer', { x: 10, y: 20 })
      const encoded2 = encodeAwarenessUpdate(a, [a.clientID])
      applyAwarenessUpdate(b, encoded2, 'remote')
      expect(b.getStates().get(a.clientID)).toEqual({
        user: { name: 'Ada 🚀', color: '#00aa55' },
        pointer: { x: 10, y: 20 },
      })
      expect(seen.at(-1)?.updated).toEqual([a.clientID])

      applyAwarenessUpdate(b, encoded, 'remote')
      expect(b.getStates().get(a.clientID)?.pointer).toEqual({ x: 10, y: 20 })

      removeAwarenessStates(b, [a.clientID], 'disconnect')
      expect(b.getStates().has(a.clientID)).toBe(false)
      expect(seen.at(-1)?.removed).toEqual([a.clientID])
    } finally {
      a.destroy()
      b.destroy()
    }
  })

  it('rejects malformed or truncated payloads', () => {
    const a = new Awareness({ clientID: 7 })
    try {
      expect(() =>
        applyAwarenessUpdate(a, new Uint8Array([1, 5, 1, 99]), 'remote'),
      ).toThrow()
    } finally {
      a.destroy()
    }
  })
})
