import { beforeAll, describe, expect, it } from 'vitest'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import {
  initWasm,
  mergeUpdatesWasm,
  updateId,
  WasmCrdtDocument,
} from './wasm'

function parseRanges(id: string): Array<{
  client: number
  from: number
  to: number
}> {
  return id.split(',').map((part) => {
    const match = /^(\d+):(\d+)-(\d+)$/.exec(part)
    if (!match) throw new Error(`unexpected updateId: ${id}`)
    return {
      client: Number(match[1]),
      from: Number(match[2]),
      to: Number(match[3]),
    }
  })
}

describe('update ids', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('produces sorted client clock ranges for single, multi-client, merged, and gapped updates', () => {
    const left = new WasmCrdtDocument()
    const right = new WasmCrdtDocument()
    const leftBridge = left.createEditorBridge(
      richTextRoot(PAGE_BODY_ROOT),
      false,
    )
    const typed = leftBridge.replaceChildren(
      [],
      0,
      0,
      JSON.stringify([
        { type: 'paragraph', content: [{ type: 'text', text: 'hello' }] },
      ]),
    )
    left.commitLocalBridgeEdit()
    const edited = leftBridge.editText([0, 0], 5, 0, ' world', '{}', '[]')
    left.commitLocalBridgeEdit()
    const more = mergeUpdatesWasm([edited, left.setProperty('k', '1')])
    right.applyUpdate(mergeUpdatesWasm([typed, more]))
    const other = right.setPageBlocks(
      JSON.stringify([{ id: 'b1', type: 'text', value: '1' }]),
    )
    const merged = mergeUpdatesWasm([typed, more, other])
    const later = leftBridge.editText([0, 0], 0, 0, '!', '{}', '[]')
    const gapped = mergeUpdatesWasm([typed, other, later])

    const [typedRange] = parseRanges(updateId(typed))
    const [moreRange] = parseRanges(updateId(more))
    const [otherRange] = parseRanges(updateId(other))
    expect(typedRange?.client).toBe(left.clientID)
    expect(typedRange?.from).toBe(0)
    expect(moreRange?.client).toBe(left.clientID)
    expect(moreRange?.from).toBe(typedRange?.to)
    expect(otherRange?.client).toBe(right.clientID)

    const mergedRanges = parseRanges(updateId(merged))
    expect(mergedRanges).toHaveLength(2)
    expect(mergedRanges[0]?.client).toBeLessThan(mergedRanges[1]?.client ?? 0)
    expect(mergedRanges.find((r) => r.client === left.clientID)).toEqual({
      client: left.clientID,
      from: 0,
      to: moreRange?.to,
    })
    expect(mergedRanges.find((r) => r.client === right.clientID)).toEqual(
      otherRange,
    )

    const gappedRanges = parseRanges(updateId(gapped))
    expect(gappedRanges).toHaveLength(2)
    expect(gappedRanges[0]?.client).toBeLessThan(gappedRanges[1]?.client ?? 0)

    leftBridge.free()
    left.free()
    right.free()
  })

  it('produces consistent ranges for updates from WasmCrdtDocument and merged state', () => {
    const document = new WasmCrdtDocument()
    const updates = [
      document.setProperty('title', JSON.stringify('A')),
      document.setPageBlocks(
        JSON.stringify([{ id: 'b1', type: 'text', value: 'x' }]),
      ),
      document.setProperty('title', JSON.stringify('B')),
    ]
    let cursor = 0
    for (const update of updates) {
      const id = updateId(update)
      expect(id).toMatch(/^\d+:\d+-\d+$/)
      const [range] = parseRanges(id)
      expect(range?.client).toBe(document.clientID)
      expect(range?.from).toBe(cursor)
      expect(range?.to).toBeGreaterThan(cursor)
      cursor = range?.to ?? cursor
    }
    const merged = mergeUpdatesWasm(updates)
    expect(updateId(merged)).toBe(`${document.clientID}:0-${cursor}`)
    expect(updateId(document.encodeState())).toBe(
      `${document.clientID}:0-${cursor}`,
    )
    document.free()
  })

  it('name an update that only deletes by the hash of its bytes', () => {
    const doc = new WasmCrdtDocument()
    const bridge = doc.createEditorBridge(richTextRoot(PAGE_BODY_ROOT), false)
    bridge.replaceChildren(
      [],
      0,
      0,
      JSON.stringify([
        { type: 'paragraph', content: [{ type: 'text', text: 'hello' }] },
      ]),
    )
    const deleted = bridge.editText([0, 0], 1, 2, '', '{}', '[]')

    const id = updateId(deleted)
    expect(id).toMatch(/^h:[0-9a-f]{16}$/)
    expect(updateId(deleted)).toBe(id)
    expect(updateId(new Uint8Array(deleted))).toBe(id)
    bridge.free()
    doc.free()
  })
})
