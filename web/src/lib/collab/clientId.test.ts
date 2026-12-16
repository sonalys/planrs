import { beforeAll, describe, expect, it } from 'vitest'
import {
  initWasm,
  parseSnapshot,
  updateId,
  WasmCrdtDocument,
  WasmYrsDoc,
} from '@/lib/api/wasm'
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
} from './collabAwareness'

const MAX_UINT32 = 0xffff_ffff

describe('53-bit yrs client IDs', () => {
  beforeAll(() => initWasm())

  it('generates safe 53-bit client IDs above the 32-bit range', () => {
    const ids: number[] = []
    for (let i = 0; i < 64; i += 1) {
      const doc = new WasmCrdtDocument()
      expect(Number.isSafeInteger(doc.clientID)).toBe(true)
      expect(doc.clientID).toBeGreaterThanOrEqual(0)
      expect(doc.clientID).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER)
      ids.push(doc.clientID)
      doc.free()
    }
    expect(ids.some((id) => id > MAX_UINT32)).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('round-trips 53-bit client IDs across V1 updates and awareness', () => {
    const source = new WasmCrdtDocument()
    const update = source.setProperty('title', JSON.stringify('Wide client'))
    expect(updateId(update)).toBe(`${source.clientID}:0-1`)

    const target = new WasmCrdtDocument()
    target.applyUpdate(update)
    expect(parseSnapshot(target).properties.title).toBe('Wide client')
    const replica = WasmYrsDoc.fromState(target.encodeState())
    expect(replica.encodeStateVector().byteLength).toBeGreaterThan(0)
    replica.free()

    const wideClientId = Number.MAX_SAFE_INTEGER - 7
    const sourceAwareness = new Awareness({ clientID: wideClientId })
    sourceAwareness.setLocalState({ user: { name: 'Ada' } })
    const encodedAwareness = encodeAwarenessUpdate(sourceAwareness, [
      wideClientId,
    ])

    const targetAwareness = new Awareness(target)
    applyAwarenessUpdate(targetAwareness, encodedAwareness, 'remote')
    expect(targetAwareness.getStates().get(wideClientId)).toEqual({
      user: { name: 'Ada' },
    })

    sourceAwareness.destroy()
    targetAwareness.destroy()
    source.free()
    target.free()
  })
})
