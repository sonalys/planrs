import { beforeAll, describe, expect, it } from 'vitest'
import {
  initWasm,
  mergeUpdatesWasm,
  parseSnapshot,
  WasmCrdtDocument,
  WasmEditorBridge,
} from './wasm'
import { YrsReplicaDoc } from './yrsReplica'

function keystrokeUpdates(text: string): Uint8Array[] {
  const source = new WasmCrdtDocument()
  const bridge = source.createEditorBridge('text:body', false)
  const updates: Uint8Array[] = [
    bridge.replaceChildren(
      [],
      0,
      0,
      JSON.stringify([
        { type: 'paragraph', content: [{ type: 'text', text: text[0] ?? '' }] },
      ]),
    ),
  ]
  for (let index = 1; index < text.length; index += 1) {
    updates.push(
      bridge.editText([0, 0], index, 0, text[index] as string, '{}', '[]'),
    )
  }
  bridge.free()
  source.free()
  return updates
}

function readBodyText(state: Uint8Array): string {
  const bridge = WasmEditorBridge.fromState(state, 'text:body')
  const pm = JSON.parse(bridge.toPmDocJson()) as {
    content?: Array<{ content?: Array<{ text?: string }> }>
  }
  bridge.free()
  return (pm.content ?? [])
    .flatMap((p) => (p.content ?? []).map((n) => n.text ?? ''))
    .join('')
}

describe('mergeUpdatesWasm and YrsReplicaDoc', () => {
  beforeAll(() => initWasm())

  it('merges 0, 1, 2, and many updates cleanly across clients', () => {
    expect(mergeUpdatesWasm([])).toEqual(new Uint8Array([0, 0]))

    const single = keystrokeUpdates('a')
    expect(mergeUpdatesWasm([single[0] as Uint8Array])).toEqual(single[0])

    const pair = keystrokeUpdates('ab')
    const mergedPair = mergeUpdatesWasm(pair)
    expect(readBodyText(mergedPair)).toBe('ab')

    const burst = keystrokeUpdates('hello world')
    const mergedBurst = mergeUpdatesWasm(burst)
    expect(readBodyText(mergedBurst)).toBe('hello world')

    const wideA = new WasmCrdtDocument()
    const wideB = new WasmCrdtDocument()
    const mergedWide = mergeUpdatesWasm([
      wideA.setProperty('a', '1'),
      wideB.setProperty('b', '2'),
    ])
    const wideTarget = new WasmCrdtDocument()
    wideTarget.applyUpdate(mergedWide)
    expect(parseSnapshot(wideTarget).properties).toEqual({ a: 1, b: 2 })
    wideA.free()
    wideB.free()
    wideTarget.free()
  })

  it('tracks state vectors, detects missing updates, recovers, and frees safely', () => {
    const [initPara, u1, u2, u3] = keystrokeUpdates('wxyz') as [
      Uint8Array,
      Uint8Array,
      Uint8Array,
      Uint8Array,
    ]
    const replica = new YrsReplicaDoc()
    try {
      replica.applyUpdate(initPara)
      replica.applyUpdate(u3)
      expect(replica.hasMissingUpdates()).toBe(true)

      replica.applyUpdate(u1)
      expect(replica.hasMissingUpdates()).toBe(true)

      replica.applyUpdate(u2)
      expect(replica.hasMissingUpdates()).toBe(false)

      const sv = replica.encodeStateVector()
      const state = replica.encodeState()
      expect(readBodyText(state)).toBe('wxyz')
      expect(sv.byteLength).toBeGreaterThan(0)
    } finally {
      replica.free()
      replica.free()
    }
  })

  it('hydrates from an initial state and ignores calls after free', () => {
    const source = new WasmCrdtDocument()
    source.setProperty('title', JSON.stringify('Initial'))
    const initial = source.encodeState()
    source.free()

    const replica = new YrsReplicaDoc(initial)
    const copy = new WasmCrdtDocument()
    copy.applyUpdate(replica.encodeState())
    expect(parseSnapshot(copy).properties.title).toBe('Initial')
    copy.free()

    replica.free()
    expect(replica.hasMissingUpdates()).toBe(false)
    expect(replica.encodeState()).toEqual(new Uint8Array([0, 0]))
  })
})
