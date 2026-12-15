import { describe, expect, it } from 'vitest'
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
} from 'y-protocols/awareness'
import * as Y from 'yjs'

const MAX_UINT32 = 0xffff_ffff

describe('53-bit yjs client IDs', () => {
  it('generates safe 53-bit client IDs above the 32-bit range', () => {
    const ids: number[] = []
    for (let i = 0; i < 64; i += 1) {
      const doc = new Y.Doc()
      expect(Number.isSafeInteger(doc.clientID)).toBe(true)
      expect(doc.clientID).toBeGreaterThanOrEqual(0)
      expect(doc.clientID).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER)
      ids.push(doc.clientID)
      doc.destroy()
    }
    expect(ids.some((id) => id > MAX_UINT32)).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('round-trips 53-bit client IDs across Yjs V1 updates and awareness', () => {
    const source = new Y.Doc()
    source.clientID = Number.MAX_SAFE_INTEGER - 7
    source.getMap('map:properties').set('title', 'Wide client')
    const update = Y.encodeStateAsUpdate(source)

    const target = new Y.Doc()
    Y.applyUpdate(target, update)
    expect(target.getMap('map:properties').get('title')).toBe('Wide client')
    expect(Y.decodeStateVector(Y.encodeStateVector(target)).get(source.clientID)).toBe(1)

    const sourceAwareness = new Awareness(source)
    sourceAwareness.setLocalState({ user: { name: 'Ada' } })
    const encodedAwareness = encodeAwarenessUpdate(sourceAwareness, [source.clientID])

    const targetAwareness = new Awareness(target)
    applyAwarenessUpdate(targetAwareness, encodedAwareness, 'remote')
    expect(targetAwareness.getStates().get(source.clientID)).toEqual({
      user: { name: 'Ada' },
    })

    sourceAwareness.destroy()
    targetAwareness.destroy()
    source.destroy()
    target.destroy()
  })
})
