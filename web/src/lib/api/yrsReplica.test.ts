import { beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { initWasm, mergeUpdatesWasm } from './wasm'
import { YrsReplicaDoc } from './yrsReplica'

function keystrokeUpdates(text: string): Uint8Array[] {
  const source = new Y.Doc()
  const updates: Uint8Array[] = []
  source.on('update', (update) => updates.push(update))
  const value = source.getText('text:body')
  for (let index = 0; index < text.length; index += 1) {
    value.insert(index, text[index] as string)
  }
  source.destroy()
  return updates
}

describe('mergeUpdatesWasm and YrsReplicaDoc', () => {
  beforeAll(() => initWasm())

  it('merges 0, 1, 2, and many updates identically to Yjs including 53-bit client IDs', () => {
    expect(mergeUpdatesWasm([])).toEqual(new Uint8Array([0, 0]))

    const single = keystrokeUpdates('a')
    expect(mergeUpdatesWasm(single)).toEqual(single[0])

    const pair = keystrokeUpdates('ab')
    const mergedPair = mergeUpdatesWasm(pair)
    const pairTarget = new Y.Doc()
    Y.applyUpdate(pairTarget, mergedPair)
    expect(pairTarget.getText('text:body').toString()).toBe('ab')
    pairTarget.destroy()

    const burst = keystrokeUpdates('hello world')
    const mergedBurst = mergeUpdatesWasm(burst)
    const burstTarget = new Y.Doc()
    Y.applyUpdate(burstTarget, mergedBurst)
    expect(burstTarget.getText('text:body').toString()).toBe('hello world')
    burstTarget.destroy()

    const wideA = new Y.Doc()
    wideA.clientID = Number.MAX_SAFE_INTEGER - 11
    wideA.getMap('map:properties').set('a', 1)
    const wideB = new Y.Doc()
    wideB.clientID = Number.MAX_SAFE_INTEGER - 23
    wideB.getMap('map:properties').set('b', 2)
    const mergedWide = mergeUpdatesWasm([
      Y.encodeStateAsUpdate(wideA),
      Y.encodeStateAsUpdate(wideB),
    ])
    const wideTarget = new Y.Doc()
    Y.applyUpdate(wideTarget, mergedWide)
    expect(wideTarget.getMap('map:properties').get('a')).toBe(1)
    expect(wideTarget.getMap('map:properties').get('b')).toBe(2)
    wideA.destroy()
    wideB.destroy()
    wideTarget.destroy()
  })

  it('tracks state vectors, detects missing updates, recovers, and frees safely', () => {
    const [u1, u2, u3] = keystrokeUpdates('xyz') as [
      Uint8Array,
      Uint8Array,
      Uint8Array,
    ]
    const replica = new YrsReplicaDoc()
    try {
      replica.applyUpdate(u3)
      expect(replica.hasMissingUpdates()).toBe(true)

      replica.applyUpdate(u1)
      expect(replica.hasMissingUpdates()).toBe(true)

      replica.applyUpdate(u2)
      expect(replica.hasMissingUpdates()).toBe(false)

      const sv = replica.encodeStateVector()
      const state = replica.encodeState()
      const verify = new Y.Doc()
      Y.applyUpdate(verify, state)
      expect(verify.getText('text:body').toString()).toBe('xyz')
      expect(sv).toEqual(Y.encodeStateVector(verify))
      verify.destroy()
    } finally {
      replica.free()
      replica.free()
    }
  })

  it('hydrates from an initial state and ignores calls after free', () => {
    const source = new Y.Doc()
    source.getMap('map:properties').set('title', 'Initial')
    const initial = Y.encodeStateAsUpdate(source)
    source.destroy()

    const replica = new YrsReplicaDoc(initial)
    const copy = new Y.Doc()
    Y.applyUpdate(copy, replica.encodeState())
    expect(copy.getMap('map:properties').get('title')).toBe('Initial')
    copy.destroy()

    replica.free()
    expect(replica.hasMissingUpdates()).toBe(false)
    expect(replica.encodeState()).toEqual(new Uint8Array([0, 0]))
  })
})
