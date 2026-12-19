import { describe, expect, it } from 'vitest'
import {
  CELL_FOCUS_FIELD,
  MAX_SELECTION_CONTEXT,
  MAX_SELECTION_PARTS,
  MAX_SELECTION_TEXT,
  awarenessChangePlan,
  CANVAS_DRAG_FIELD,
  CANVAS_SELECTION_FIELD,
  CANVAS_VIEW_FIELD,
  FLOW_POINTER_FIELD,
  FLOW_SELECTION_FIELD,
  FLOW_VIEW_FIELD,
  MAX_FLOW_SELECTION,
  POINTER_FIELD,
  SELECTION_FIELD,
  awarenessFocusKey,
  collectAwarenessPresence,
  compareCanvasDragOwners,
  findWinningConflictingDrag,
  normalizeSelectionPart,
  normalizeSelectionReport,
  resolveTextSelection,
} from './awareness'
import { canvasObjectId, documentId, userId } from '@/lib/models/ids'

const alice = userId('0190a000-0000-7000-8000-000000000401')
const bob = userId('0190a000-0000-7000-8000-000000000402')
const pageId = documentId('0190a000-0000-7000-8000-000000000501')

function state(
  name: string,
  id = alice,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    user: { id, name, color: '#123456' },
    ...extra,
  }
}

function report(parts: unknown[]): Record<string, unknown> {
  return { [SELECTION_FIELD]: { parts } }
}

function textPart(
  block: string,
  anchor: number,
  head: number,
  text = '',
): Record<string, unknown> {
  return {
    block,
    kind: 'text',
    anchor,
    head,
    text,
    prefix: '',
    suffix: '',
  }
}

function guest(name: string): Record<string, unknown> {
  return { user: { name, color: '#654321' } }
}

describe('collectAwarenessPresence', () => {
  it('skips the local client and deduplicates users by id', () => {
    const result = collectAwarenessPresence(
      [
        [1, state('Alice')],
        [2, state('Bob', bob)],
        [3, state('Bob', bob)],
        [4, state('Self', alice)],
      ],
      4,
    )
    expect(result.users.map((user) => user.name)).toEqual(['Alice', 'Bob'])
    expect(result.users[0]?.id).toBe(alice)
  })
  it('keeps one entry for one member whose clients publish different names', () => {
    const result = collectAwarenessPresence(
      [
        [1, state('alice')],
        [2, state('Alice Liddell')],
      ],
      9,
    )
    expect(result.users).toHaveLength(1)
    expect(result.users[0]?.id).toBe(alice)
  })
  it('keeps two members apart when they share a name', () => {
    const result = collectAwarenessPresence(
      [
        [1, state('Sam Lee', alice)],
        [2, state('Sam Lee', bob)],
      ],
      9,
    )
    expect(result.users.map((user) => user.id)).toEqual([alice, bob])
  })
  it('deduplicates clients without an id by their lower-cased name', () => {
    const result = collectAwarenessPresence(
      [
        [1, guest('Guest')],
        [2, guest(' guest ')],
        [3, guest('Visitor')],
        [4, state('Guest', alice)],
      ],
      9,
    )
    expect(result.users.map((user) => [user.name, user.id ?? null])).toEqual([
      ['Guest', null],
      ['Guest', alice],
      ['Visitor', null],
    ])
  })
  it('takes pictures from the directory by id, never from what a peer publishes', () => {
    const pictures: Record<string, string> = {
      [alice]: 'https://images.example.test/alice.png',
      [bob]: 'javascript:alert(1)',
    }
    const result = collectAwarenessPresence(
      [
        [
          1,
          {
            user: {
              id: alice,
              name: 'Alice Liddell',
              color: '#123456',
              avatar: 'https://attacker.example.test/track.png',
            },
          },
        ],
        [2, { user: { id: bob, name: 'Bob', color: '#123456' } }],
        [
          3,
          {
            user: {
              name: 'Guest',
              color: '#123456',
              avatar: 'https://attacker.example.test/guest.png',
            },
          },
        ],
      ],
      9,
      undefined,
      (id) => pictures[id],
    )
    const byName = Object.fromEntries(
      result.users.map((user) => [user.name, user]),
    )
    expect(byName['Alice Liddell']?.avatar).toBe(
      'https://images.example.test/alice.png',
    )
    expect(byName.Bob).not.toHaveProperty('avatar')
    expect(byName.Guest).not.toHaveProperty('avatar')
    const unresolved = collectAwarenessPresence(
      [
        [
          1,
          {
            user: {
              id: alice,
              name: 'Alice',
              color: '#1',
              avatar: 'https://x.test/a.png',
            },
          },
        ],
      ],
      9,
    )
    expect(unresolved.users[0]).not.toHaveProperty('avatar')
  })

  it('maps focused sections to the remote users without a selection report', () => {
    const result = collectAwarenessPresence(
      [
        [1, state('Alice', alice, { focus: { key: 'section-1' } })],
        [2, state('Bob', bob, { focus: { key: 'section-1' } })],
        [3, state('Cara', bob, report([textPart('section-2', 1, 1)]))],
      ],
      99,
    )
    expect(result.focused['section-1']?.map((user) => user.name)).toEqual([
      'Alice',
      'Bob',
    ])
    expect(result.focused['section-2']).toBeUndefined()
  })

  it('reports text selection parts instead of a coarse section marker', () => {
    const result = collectAwarenessPresence(
      [
        [
          1,
          state('Alice', alice, {
            focus: { key: 'section-1' },
            ...report([textPart('section-1', 2, 7, 'hello')]),
          }),
        ],
        [
          2,
          state('Bob', bob, {
            focus: { key: 'table|status' },
            ...report([textPart('table|status', 0, 0)]),
          }),
        ],
      ],
      99,
    )
    expect(result.focused).toEqual({})
    expect(result.cells).toEqual({})
    expect(result.selections['section-1']).toHaveLength(1)
    expect(result.selections['section-1']?.[0]?.ranges[0]).toMatchObject({
      block: 'section-1',
      anchor: 2,
      head: 7,
      text: 'hello',
      prefix: '',
      suffix: '',
    })
    expect(result.selections['section-1']?.[0]?.references).toEqual([])
    expect(result.selections['table|status']?.[0]?.ranges[0]?.anchor).toBe(0)
  })

  it('groups one continuous report by stable block key', () => {
    const result = collectAwarenessPresence(
      [
        [
          1,
          state('Alice', alice, {
            ...report([
              textPart('section-1', 4, 8, 'tail'),
              {
                block: 'section-1',
                kind: 'opaque',
                reference: { kind: 'document', index: 0, docId: pageId },
              },
              textPart('checklist:item-1', 0, 5),
              textPart('section-2', 0, 3, 'end'),
            ]),
          }),
        ],
      ],
      99,
    )
    expect(Object.keys(result.selections)).toEqual([
      'section-1',
      'checklist:item-1',
      'section-2',
    ])
    expect(result.selections['section-1']?.[0]?.topmost).toBe(true)
    expect(result.selections['checklist:item-1']?.[0]?.topmost).toBeFalsy()
    expect(result.selections['section-2']?.[0]?.topmost).toBeFalsy()
    expect(result.selections['section-1']?.[0]?.ranges).toHaveLength(1)
    expect(result.selections['section-1']?.[0]?.references[0]).toMatchObject({
      kind: 'document',
      index: 0,
      docId: pageId,
    })
    expect(result.selections['checklist:item-1']?.[0]?.ranges[0]?.head).toBe(5)
  })
  it('shows only the newest report when one user has several clients', () => {
    const result = collectAwarenessPresence(
      [
        [1, state('Alice', alice, report([textPart('section-1', 0, 1)]))],
        [2, state('Alice', alice, report([textPart('section-2', 0, 2)]))],
      ],
      99,
      (clientId) => (clientId === 1 ? 10 : 20),
    )

    expect(result.users.map((user) => user.name)).toEqual(['Alice'])
    expect(result.selections['section-1']).toBeUndefined()
    expect(result.selections['section-2']).toHaveLength(1)
  })
  it('groups canvas views by block, one per person, and skips the local client', () => {
    const look = (block: unknown, zoom: unknown) => ({
      [CANVAS_VIEW_FIELD]: { block, x: 10, y: 20, zoom },
    })
    const result = collectAwarenessPresence(
      [
        [1, state('Alice', alice, look('canvas-1', 1))],
        [2, state('Alice', alice, look('canvas-2', 2))],
        [3, state('Bob', bob, look('canvas-2', 0.5))],
        [4, state('Cara', bob, look('canvas-1', 0))],
        [5, state('Dan', bob, look('canvas-1', 'near'))],
        [99, state('Me', alice, look('canvas-1', 1))],
      ],
      99,
      (clientId) => clientId,
    )
    expect(result.canvasViews['canvas-1']).toBeUndefined()
    expect(
      result.canvasViews['canvas-2']?.map(({ name, x, y, zoom }) => ({
        name,
        x,
        y,
        zoom,
      })),
    ).toEqual([
      { name: 'Alice', x: 10, y: 20, zoom: 2 },
      { name: 'Bob', x: 10, y: 20, zoom: 0.5 },
    ])
  })
  it('redraws the others when a remote state arrives or another client times out', () => {
    const none = { added: [], updated: [], removed: [] }
    expect(awarenessChangePlan({ ...none, updated: [3] }, 'remote', 9)).toEqual(
      {
        refresh: true,
        send: [],
      },
    )
    expect(
      awarenessChangePlan({ ...none, removed: [3] }, 'timeout', 9),
    ).toEqual({
      refresh: true,
      send: [3],
    })
    expect(awarenessChangePlan({ ...none, updated: [9] }, 'local', 9)).toEqual({
      refresh: false,
      send: [9],
    })
    expect(awarenessChangePlan(none, undefined, 9)).toEqual({
      refresh: false,
      send: [],
    })
  })
  it('groups canvas selections by block, one per person, and skips the local client', () => {
    const a = documentId('0190a000-0000-7000-8000-0000000004a1')
    const b = documentId('0190a000-0000-7000-8000-0000000004a2')
    const pick = (block: unknown, ids: unknown) => ({
      [CANVAS_SELECTION_FIELD]: { block, ids },
    })
    const result = collectAwarenessPresence(
      [
        [1, state('Alice', alice, pick('canvas-1', [a]))],
        [2, state('Alice', alice, pick('canvas-2', [a, b, a]))],
        [3, state('Bob', bob, pick('canvas-2', ['not an id', b]))],
        [4, state('Cara', bob, pick('', [a]))],
        [5, state('Dan', bob, pick('canvas-1', 'everything'))],
        [6, state('Eve', bob, pick('canvas-1', ['nope']))],
        [99, state('Me', alice, pick('canvas-1', [a]))],
      ],
      99,
      (clientId) => clientId,
    )
    expect(result.canvasSelections['canvas-1']).toBeUndefined()
    expect(
      result.canvasSelections['canvas-2']?.map(({ name, color, ids }) => ({
        name,
        color,
        ids,
      })),
    ).toEqual([
      { name: 'Alice', color: '#123456', ids: [a, b] },
      { name: 'Bob', color: '#123456', ids: [b] },
    ])
  })
  it('groups canvas pointers by block, one per person, and skips the local client', () => {
    const result = collectAwarenessPresence(
      [
        [
          1,
          state('Alice', alice, {
            [POINTER_FIELD]: { block: 'canvas-1', x: 10, y: 20 },
          }),
        ],
        [
          2,
          state('Alice', alice, {
            [POINTER_FIELD]: { block: 'canvas-2', x: 30, y: 40 },
          }),
        ],
        [
          3,
          state('Bob', bob, {
            [POINTER_FIELD]: { block: 'canvas-2', x: 5, y: 6 },
          }),
        ],
        [4, state('Cara', bob, { [POINTER_FIELD]: { block: '', x: 1, y: 1 } })],
        [
          5,
          state('Dan', bob, {
            [POINTER_FIELD]: { block: 'canvas-1', x: 'left', y: 1 },
          }),
        ],
        [
          99,
          state('Me', alice, {
            [POINTER_FIELD]: { block: 'canvas-1', x: 1, y: 1 },
          }),
        ],
      ],
      99,
      (clientId) => clientId,
    )
    expect(result.pointers['canvas-1']).toBeUndefined()
    expect(
      result.pointers['canvas-2']?.map(({ name, x, y }) => ({ name, x, y })),
    ).toEqual([
      { name: 'Alice', x: 30, y: 40 },
      { name: 'Bob', x: 5, y: 6 },
    ])
    expect(result.pointers['canvas-2']?.[0]?.color).toBe('#123456')
  })

  it('maps focused table cells and hides the coarse section marker', () => {
    const result = collectAwarenessPresence(
      [
        [
          1,
          state('Alice', alice, {
            focus: { key: 'section-1' },
            [CELL_FOCUS_FIELD]: { key: 'row-1|status' },
          }),
        ],
        [
          2,
          state('Bob', bob, {
            focus: { key: 'section-1' },
            [CELL_FOCUS_FIELD]: { key: 'row-1|status' },
          }),
        ],
      ],
      99,
    )
    expect(result.focused).toEqual({})
    expect(result.cells['row-1|status']?.map((user) => user.name)).toEqual([
      'Alice',
      'Bob',
    ])
  })

  it('keeps cell focus visible even if a text selection report is also present', () => {
    const result = collectAwarenessPresence(
      [
        [
          1,
          state('Alice', alice, {
            [CELL_FOCUS_FIELD]: { key: 'row-1|status' },
            ...report([textPart('row-1|status', 0, 2)]),
          }),
        ],
      ],
      99,
    )
    expect(result.cells['row-1|status']?.map((user) => user.name)).toEqual([
      'Alice',
    ])
    expect(result.selections['row-1|status']).toBeDefined()
  })

  it('ignores malformed, legacy, and empty presence', () => {
    const result = collectAwarenessPresence(
      [
        [1, { user: { name: '   ' } }],
        [2, { user: { name: 'Alice' }, focus: { key: '   ' } }],
        [3, { user: { name: 'Bob' }, 'selection:section-1': { anchor: 0 } }],
        [4, { user: { name: 'Cara' }, [SELECTION_FIELD]: { parts: [] } }],
        [
          5,
          {
            user: { name: 'Dan' },
            [SELECTION_FIELD]: { parts: [{ block: 'x', kind: 'text' }] },
          },
        ],
      ],
      99,
    )
    expect(result.users).toHaveLength(4)
    expect(result.focused).toEqual({})
    expect(result.selections).toEqual({})
  })
  it('groups flow pointers, selections, and views by automation, dedupes per member, and rejects hostile payloads', () => {
    const cara = userId('0190a000-0000-7000-8000-000000000403')
    const dan = userId('0190a000-0000-7000-8000-000000000404')
    const manyNodes = Array.from(
      { length: MAX_FLOW_SELECTION + 15 },
      (_, i) => `r0:act:${i}`,
    )

    const result = collectAwarenessPresence(
      [
        [
          1,
          state('Alice', alice, {
            [FLOW_POINTER_FIELD]: { automation: 'auto-1', x: 10, y: 20 },
            [FLOW_SELECTION_FIELD]: {
              automation: 'auto-1',
              nodeIds: ['r0:trigger'],
            },
            [FLOW_VIEW_FIELD]: { automation: 'auto-1', x: 100, y: 50, zoom: 1 },
          }),
        ],
        [
          2,
          state('Alice', alice, {
            [FLOW_POINTER_FIELD]: { automation: 'auto-2', x: 300, y: -40 },
            [FLOW_SELECTION_FIELD]: {
              automation: 'auto-2',
              nodeIds: ['r0:act:0', 'r0:act:0', 'r0:cond:0'],
            },
            [FLOW_VIEW_FIELD]: {
              automation: 'auto-2',
              x: 420,
              y: 180,
              zoom: 1.5,
            },
          }),
        ],
        [
          3,
          state('Bob', bob, {
            [POINTER_FIELD]: { block: 'canvas-1', x: 5, y: 6 },
            [FLOW_POINTER_FIELD]: { automation: 'auto-2', x: 50, y: 60 },
            [FLOW_SELECTION_FIELD]: {
              automation: 'auto-2',
              nodeIds: manyNodes,
            },
            [FLOW_VIEW_FIELD]: {
              automation: 'auto-2',
              x: 200,
              y: 100,
              zoom: 0.75,
            },
          }),
        ],
        [
          4,
          state('Cara', cara, {
            [FLOW_POINTER_FIELD]: {
              automation: 'auto-2',
              x: Number.NaN,
              y: 10,
            },
            [FLOW_SELECTION_FIELD]: {
              automation: 'auto-2\u0000bad',
              nodeIds: ['r0:trigger'],
            },
            [FLOW_VIEW_FIELD]: { automation: 'auto-2', x: 10, y: 20, zoom: 0 },
          }),
        ],
        [
          5,
          state('Dan', dan, {
            [FLOW_POINTER_FIELD]: {
              automation: 'auto-2',
              x: 250_000,
              y: 10,
            },
            [FLOW_SELECTION_FIELD]: {
              automation: 'auto-2',
              nodeIds: ['', '   ', 'bad\nkey', 'x'.repeat(129)],
            },
            [FLOW_VIEW_FIELD]: {
              automation: 'auto-2',
              x: 10,
              y: 20,
              zoom: 25,
            },
          }),
        ],
        [
          99,
          state('Me', alice, {
            [FLOW_POINTER_FIELD]: { automation: 'auto-2', x: 1, y: 2 },
            [FLOW_SELECTION_FIELD]: {
              automation: 'auto-2',
              nodeIds: ['r0:trigger'],
            },
            [FLOW_VIEW_FIELD]: { automation: 'auto-2', x: 1, y: 2, zoom: 1 },
          }),
        ],
      ],
      99,
      (clientId) => clientId * 10,
    )
    expect(result.pointers['canvas-1']).toHaveLength(1)
    expect(result.flowPointers['auto-1']).toBeUndefined()
    expect(result.flowSelections['auto-1']).toBeUndefined()
    expect(result.flowViews['auto-1']).toBeUndefined()

    expect(result.flowPointers['auto-2']).toHaveLength(2)
    expect(
      result.flowPointers['auto-2']?.map((p) => [p.name, p.x, p.y]),
    ).toEqual([
      ['Alice', 300, -40],
      ['Bob', 50, 60],
    ])

    expect(result.flowSelections['auto-2']).toHaveLength(2)
    const aliceSel = result.flowSelections['auto-2']?.find(
      (s) => s.name === 'Alice',
    )
    const bobSel = result.flowSelections['auto-2']?.find(
      (s) => s.name === 'Bob',
    )
    expect(aliceSel?.nodeIds).toEqual(['r0:act:0', 'r0:cond:0'])
    expect(bobSel?.nodeIds).toHaveLength(MAX_FLOW_SELECTION)

    expect(result.flowViews['auto-2']).toHaveLength(2)
    expect(
      result.flowViews['auto-2']?.map((v) => [v.name, v.x, v.y, v.zoom]),
    ).toEqual([
      ['Alice', 420, 180, 1.5],
      ['Bob', 200, 100, 0.75],
    ])
  })
})

describe('awareness focus keys', () => {
  it('accepts object and string payloads and trims them', () => {
    expect(awarenessFocusKey({ key: '  row|status ' })).toBe('row|status')
    expect(awarenessFocusKey(' row|status ')).toBe('row|status')
    expect(awarenessFocusKey({ key: '   ' })).toBe('')
    expect(awarenessFocusKey(null)).toBe('')
  })
})

describe('normalizeSelectionPart', () => {
  it('rejects malformed parts and caps block, text, and context', () => {
    expect(normalizeSelectionPart(null)).toBeNull()
    expect(
      normalizeSelectionPart({ kind: 'text', anchor: 0, head: 0 }),
    ).toBeNull()
    expect(normalizeSelectionPart({ block: ' ', kind: 'text' })).toBeNull()
    expect(
      normalizeSelectionPart({ block: 'a', kind: 'text', anchor: 1 }),
    ).toBeNull()
    expect(normalizeSelectionPart({ block: 'a', kind: 'wat' })).toBeNull()
    expect(
      normalizeSelectionPart({
        block: 'a',
        kind: 'text',
        anchor: -2,
        head: 1.9,
        text: 'x'.repeat(400),
        prefix: 'p'.repeat(100),
        suffix: 's'.repeat(100),
      }),
    ).toEqual({
      block: 'a',
      kind: 'text',
      anchor: 0,
      head: 1,
      text: 'x'.repeat(MAX_SELECTION_TEXT),
      prefix: 'p'.repeat(MAX_SELECTION_CONTEXT),
      suffix: 's'.repeat(MAX_SELECTION_CONTEXT),
    })
  })

  it('keeps a block-owned payload and validates opaque references', () => {
    expect(
      normalizeSelectionPart({
        block: 'flow:run',
        kind: 'text',
        anchor: 1,
        head: 2,
        payload: { scope: 'page-body', anchor: { type: 1 }, head: { type: 1 } },
      })?.payload,
    ).toEqual({ scope: 'page-body', anchor: { type: 1 }, head: { type: 1 } })
    expect(
      normalizeSelectionPart({
        block: 'section-1',
        kind: 'opaque',
        reference: { kind: 'document', index: 0, docId: pageId },
      }),
    ).toMatchObject({
      kind: 'opaque',
      reference: { kind: 'document', index: 0 },
    })
    expect(
      normalizeSelectionPart({
        block: 'section-1',
        kind: 'opaque',
        reference: { kind: 'document', index: 0 },
      }),
    ).toBeNull()
    expect(
      normalizeSelectionPart({
        block: 'section-1',
        kind: 'opaque',
        reference: { kind: 'user', index: 0, userId: bob },
      }),
    ).toMatchObject({
      kind: 'opaque',
      reference: { kind: 'user', userId: bob },
    })
    expect(
      normalizeSelectionPart({
        block: 'section-1',
        kind: 'opaque',
        reference: { kind: 'user', index: 0 },
      }),
    ).toBeNull()
  })
})

describe('normalizeSelectionReport', () => {
  it('requires a parts array and drops invalid parts', () => {
    expect(normalizeSelectionReport(null)).toBeNull()
    expect(normalizeSelectionReport({})).toBeNull()
    expect(normalizeSelectionReport({ parts: [] })).toBeNull()
    expect(
      normalizeSelectionReport({
        parts: [
          textPart('a', 0, 1),
          { block: 'b', kind: 'nope' },
          textPart('', 0, 1),
        ],
      })?.parts,
    ).toHaveLength(1)
  })

  it('keeps an explicit backward direction only when it is a boolean', () => {
    expect(
      normalizeSelectionReport({
        parts: [textPart('a', 0, 1)],
        backward: true,
      })?.backward,
    ).toBe(true)
    expect(
      normalizeSelectionReport({
        parts: [textPart('a', 0, 1)],
        backward: 'yes',
      })?.backward,
    ).toBeUndefined()
  })

  it('caps the number of parts in one report', () => {
    const parts = Array.from({ length: MAX_SELECTION_PARTS + 10 }, (_, index) =>
      textPart(`block-${index}`, 0, 1),
    )
    expect(normalizeSelectionReport({ parts })?.parts).toHaveLength(
      MAX_SELECTION_PARTS,
    )
  })
})

describe('resolveTextSelection', () => {
  it('keeps offsets that still match the rendered text', () => {
    expect(
      resolveTextSelection('hello world', {
        anchor: 6,
        head: 11,
        text: 'world',
      }),
    ).toEqual({ start: 6, end: 11 })
  })

  it('follows text that shifted underneath the selection', () => {
    expect(
      resolveTextSelection('say hello world', {
        anchor: 0,
        head: 5,
        text: 'hello',
      }),
    ).toEqual({ start: 4, end: 9 })
  })

  it('relocates a range when text is inserted before it', () => {
    expect(
      resolveTextSelection('typed first: hello world', {
        anchor: 0,
        head: 5,
        text: 'hello',
        prefix: '',
        suffix: ' world',
      }),
    ).toEqual({ start: 13, end: 18 })
  })

  it('uses the surrounding context when the selected text repeats', () => {
    expect(
      resolveTextSelection('NEW NEW NEW Welcome', {
        anchor: 0,
        head: 3,
        text: 'NEW',
        prefix: '',
        suffix: ' NEW Welcome',
      }),
    ).toEqual({ start: 4, end: 7 })
  })

  it('expands a range when text is inserted inside it', () => {
    expect(
      resolveTextSelection('say hello big world', {
        anchor: 6,
        head: 11,
        text: 'hello',
        prefix: 'say ',
        suffix: ' world',
      }),
    ).toEqual({ start: 4, end: 13 })
  })

  it('relocates a caret when text is inserted around it', () => {
    expect(
      resolveTextSelection('say hello world', {
        anchor: 3,
        head: 3,
        text: '',
        prefix: 'say',
        suffix: ' hello',
      }),
    ).toEqual({ start: 3, end: 3 })
  })

  it('drops selections whose text is no longer present', () => {
    expect(
      resolveTextSelection('goodbye', {
        anchor: 0,
        head: 5,
        text: 'hello',
      }),
    ).toBeNull()
  })

  it('keeps a range that publishes offsets without its text', () => {
    expect(
      resolveTextSelection('In progress', {
        anchor: 0,
        head: 3,
        text: '',
      }),
    ).toEqual({ start: 0, end: 3 })
  })

  it('clamps caret positions to the local text', () => {
    expect(
      resolveTextSelection('short', { anchor: 99, head: 99, text: '' }),
    ).toEqual({ start: 5, end: 5 })
  })
})

describe('flow awareness scope field (FR-AUTO-265)', () => {
  it('preserves optional scope on flow pointers and flow views', () => {
    const result = collectAwarenessPresence(
      [
        [
          1,
          state('Alice', alice, {
            [FLOW_POINTER_FIELD]: {
              automation: 'auto-1',
              x: 120,
              y: 80,
              scope: 'n5',
            },
            [FLOW_VIEW_FIELD]: {
              automation: 'auto-1',
              x: 300,
              y: 200,
              zoom: 1,
              scope: 'n5',
            },
          }),
        ],
        [
          2,
          state('Bob', bob, {
            [FLOW_POINTER_FIELD]: {
              automation: 'auto-1',
              x: 40,
              y: 60,
            },
            [FLOW_VIEW_FIELD]: {
              automation: 'auto-1',
              x: 100,
              y: 100,
              zoom: 1,
            },
          }),
        ],
      ],
      99,
    )
    expect(result.flowPointers['auto-1']).toEqual([
      expect.objectContaining({ name: 'Alice', x: 120, y: 80, scope: 'n5' }),
      expect.objectContaining({ name: 'Bob', x: 40, y: 60 }),
    ])
    expect(result.flowPointers['auto-1']?.[1]?.scope).toBeUndefined()
    expect(result.flowViews['auto-1']).toEqual([
      expect.objectContaining({ name: 'Alice', scope: 'n5' }),
      expect.objectContaining({ name: 'Bob' }),
    ])
    expect(result.flowViews['auto-1']?.[1]?.scope).toBeUndefined()
  })
})

describe('canvas drag awareness and smallest-UUID conflict resolution', () => {
  const shapeA = canvasObjectId('0190a000-0000-7000-8000-00000000a001')
  const shapeB = canvasObjectId('0190a000-0000-7000-8000-00000000a002')
  const guestUuid = '0190a000-0000-7000-8000-000000000403'

  it('collects per-client canvas drags, enforces authenticated user UUID over spoofed ownerId, and preserves multi-tab sessions', () => {
    const result = collectAwarenessPresence(
      [
        [
          1,
          state('Alice', alice, {
            [CANVAS_DRAG_FIELD]: {
              block: 'canvas-1',
              ids: [shapeA, shapeA],
              ownerId: '00000000-0000-7000-8000-000000000000',
              ping: 3,
            },
          }),
        ],
        [
          2,
          state('Alice', alice, {
            [CANVAS_DRAG_FIELD]: {
              block: 'canvas-1',
              ids: [shapeA],
              ownerId: alice,
              ping: 1,
            },
          }),
        ],
        [
          3,
          {
            user: { name: 'Guest', color: '#654321' },
            [CANVAS_DRAG_FIELD]: {
              block: 'canvas-1',
              ids: [shapeB],
              ownerId: guestUuid.toUpperCase(),
              ping: 2,
            },
          },
        ],
        [
          4,
          state('Bob', bob, {
            [CANVAS_DRAG_FIELD]: {
              block: 'canvas-1',
              ids: [shapeB],
              ownerId: bob,
              ping: -1,
            },
          }),
        ],
      ],
      99,
    )

    expect(result.canvasDrags['canvas-1']).toHaveLength(3)
    expect(result.canvasDrags['canvas-1']).toEqual([
      expect.objectContaining({
        clientId: 1,
        name: 'Alice',
        ownerId: alice,
        ids: [shapeA],
        ping: 3,
      }),
      expect.objectContaining({
        clientId: 2,
        name: 'Alice',
        ownerId: alice,
        ids: [shapeA],
        ping: 1,
      }),
      expect.objectContaining({
        clientId: 3,
        name: 'Guest',
        ownerId: guestUuid,
        ids: [shapeB],
        ping: 2,
      }),
    ])
  })

  it('resolves overlapping drag conflicts in favor of the smallest UUID and clientId tie-breaker', () => {
    expect(
      compareCanvasDragOwners(
        { ownerId: alice, clientId: 10 },
        { ownerId: bob, clientId: 1 },
      ),
    ).toBeLessThan(0)
    expect(
      compareCanvasDragOwners(
        { ownerId: alice, clientId: 2 },
        { ownerId: alice, clientId: 9 },
      ),
    ).toBeLessThan(0)

    const remoteDrags = [
      {
        clientId: 10,
        id: bob,
        name: 'Bob',
        color: '#222',
        ownerId: bob,
        ids: [shapeA],
        ping: 1,
      },
      {
        clientId: 20,
        id: alice,
        name: 'Alice',
        color: '#111',
        ownerId: alice,
        ids: [shapeA],
        ping: 1,
      },
    ]

    expect(
      findWinningConflictingDrag(
        { ownerId: guestUuid, clientId: 30 },
        new Set([shapeA]),
        remoteDrags,
      )?.ownerId,
    ).toBe(alice)
    expect(
      findWinningConflictingDrag(
        { ownerId: alice, clientId: 5 },
        new Set([shapeA]),
        remoteDrags,
      ),
    ).toBeNull()
    expect(
      findWinningConflictingDrag(
        { ownerId: alice, clientId: 25 },
        new Set([shapeA]),
        remoteDrags,
      )?.clientId,
    ).toBe(20)
    expect(
      findWinningConflictingDrag(
        { ownerId: guestUuid, clientId: 30 },
        new Set([shapeB]),
        remoteDrags,
      ),
    ).toBeNull()
  })

  it('deduplicates focused sections and cell focus per user by most recent updatedAt while keeping per-client canvasDrags', () => {
    const updatedTimes: Record<number, number> = {
      1: 100,
      2: 200,
      3: 150,
      4: 250,
    }
    const result = collectAwarenessPresence(
      [
        [
          1,
          state('Alice', alice, {
            [CELL_FOCUS_FIELD]: { key: 't1:r1:c1' },
            [CANVAS_DRAG_FIELD]: {
              block: 'canvas-1',
              ids: [shapeA],
              ownerId: alice,
              ping: 1,
            },
          }),
        ],
        [
          2,
          state('Alice', alice, {
            [CELL_FOCUS_FIELD]: { key: 't1:r2:c2' },
            [CANVAS_DRAG_FIELD]: {
              block: 'canvas-1',
              ids: [shapeB],
              ownerId: alice,
              ping: 2,
            },
          }),
        ],
        [
          3,
          state('Bob', bob, {
            focus: { key: 'sec-old' },
          }),
        ],
        [
          4,
          state('Bob', bob, {
            focus: { key: 'sec-new' },
          }),
        ],
      ],
      99,
      (clientId) => updatedTimes[clientId] ?? 0,
    )

    expect(result.focused['sec-old']).toBeUndefined()
    expect(result.focused['sec-new']).toEqual([
      expect.objectContaining({ id: bob, name: 'Bob' }),
    ])
    expect(result.cells['t1:r1:c1']).toBeUndefined()
    expect(result.cells['t1:r2:c2']).toEqual([
      expect.objectContaining({ id: alice, name: 'Alice' }),
    ])
    expect(result.canvasDrags['canvas-1']).toHaveLength(2)
  })
})
