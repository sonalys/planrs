import { beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import { initWasm, updateId, WasmCrdtDocument } from './wasm'

/*
 * Requirements (FR-COLLAB-018, DR-0051): the server and the device name an
 * update by the same id, computed from its bytes by the shared Rust core:
 * the CRDT id of the items it adds, `client:from-to` per client in
 * ascending order, exactly the ranges `Y.parseUpdateMeta` reports; an
 * update that only deletes is `h:` and 16 hex digits of its SHA-256.
 */

/** The id as Yjs reads the update's ranges. */
function yjsId(update: Uint8Array): string {
  const { from, to } = Y.parseUpdateMeta(update)
  return [...from.keys()]
    .toSorted((left, right) => left - right)
    .map((client) => `${client}:${from.get(client)}-${to.get(client)}`)
    .join(',')
}

/** The updates a Yjs document emits for `change`, merged as one. */
function yjsUpdate(doc: Y.Doc, change: () => void): Uint8Array {
  const updates: Uint8Array[] = []
  const collect = (update: Uint8Array) => updates.push(update)
  doc.on('update', collect)
  change()
  doc.off('update', collect)
  return Y.mergeUpdates(updates)
}

describe('update ids', () => {
  beforeAll(async () => {
    await initWasm()
  })

  /** The text of a rich-text root of `doc`, made when there is none. */
  function bodyText(doc: Y.Doc): Y.XmlText {
    const fragment = doc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT))
    const existing = fragment.get(0)
    if (existing instanceof Y.XmlText) return existing
    const text = new Y.XmlText()
    fragment.insert(0, [text])
    return text
  }

  it('match the ranges Yjs reads from updates Yjs made', () => {
    const left = new Y.Doc()
    left.clientID = 4_000_000_001
    const right = new Y.Doc()
    right.clientID = 17
    // The text itself, then five characters in it.
    const typed = yjsUpdate(left, () => bodyText(left).insert(0, 'hello'))
    const more = yjsUpdate(left, () => {
      bodyText(left).insert(5, ' world')
      left.getMap('map:properties').set('k', 1)
    })
    Y.applyUpdate(right, Y.mergeUpdates([typed, more]))
    const other = yjsUpdate(right, () =>
      right.getArray('list:display-order').insert(0, ['1', '2', '3']),
    )
    const merged = Y.mergeUpdates([typed, more, other])
    // A gap between this client's two runs: Yjs writes a skip between them.
    const gapped = Y.mergeUpdates([typed, other, yjsUpdate(left, () => {
      bodyText(left).insert(0, '!')
    })])

    for (const update of [typed, more, other, merged, gapped]) {
      expect(updateId(update)).toBe(yjsId(update))
    }
    expect(updateId(typed)).toBe('4000000001:0-6')
    expect(updateId(merged)).toBe(`17:0-3,4000000001:0-${yjsId(more).split('-')[1]}`)
  })

  it('match the ranges Yjs reads from updates the shared core made', () => {
    const document = new WasmCrdtDocument()
    const updates = [
      document.setProperty('title', JSON.stringify('A')),
      document.setPageBlocks(JSON.stringify([{ id: 'b1', type: 'text', value: 'x' }])),
      document.setProperty('title', JSON.stringify('B')),
    ]
    for (const update of updates) {
      expect(updateId(update)).toBe(yjsId(update))
      expect(updateId(update)).toMatch(/^\d+:\d+-\d+$/)
    }
    const merged = Y.mergeUpdates(updates)
    expect(updateId(merged)).toBe(yjsId(merged))
    expect(updateId(document.encodeState())).toBe(yjsId(document.encodeState()))
  })

  it('name an update that only deletes by the hash of its bytes', () => {
    const doc = new Y.Doc()
    yjsUpdate(doc, () => bodyText(doc).insert(0, 'hello'))
    const deleted = yjsUpdate(doc, () => bodyText(doc).delete(1, 2))
    expect(Y.parseUpdateMeta(deleted).from.size).toBe(0)

    const id = updateId(deleted)
    expect(id).toMatch(/^h:[0-9a-f]{16}$/)
    expect(updateId(deleted)).toBe(id)
    expect(updateId(new Uint8Array(deleted))).toBe(id)
  })
})
