import { describe, expect, it } from 'vitest'
import {
  CELL_FOCUS_FIELD,
  awarenessFocusKey,
  clearOtherTextAwarenessFields,
  collectAwarenessPresence,
  MAX_SELECTION_TEXT,
  normalizeTextSelection,
  resolveTextSelection,
  selectionField,
} from './awareness'
import { userId } from '@/lib/models/ids'

/*
 * Requirements: cursors and selections use the Yjs awareness protocol. Each
 * editor writes to a section-specific awareness key (`cursor:<section-id>`,
 * `cursor:checklist:<item-id>`, etc.) and reads the same key from every client,
 * so several rich-text sections show independent remote cursors. Awareness
 * labels use the signed-in username; the local client is skipped and users are
 * deduplicated. Selections are mapped through edits when their text still
 * exists, with coarse focus keys for table cells and non-text sections.
 * Awareness is relayed by the server, never persisted, and discarded when a
 * client disconnects or times out.
 */

const alice = userId('0190a000-0000-7000-8000-000000000401')
const bob = userId('0190a000-0000-7000-8000-000000000402')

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

describe('collectAwarenessPresence', () => {
  it('skips the local client and deduplicates users by name', () => {
    const result = collectAwarenessPresence(
      [
        [1, state('Alice')],
        [2, state('Alice', bob)],
        [3, state('Bob', bob)],
        [4, state('Self', alice)],
      ],
      4,
    )
    expect(result.users.map((user) => user.name)).toEqual(['Alice', 'Bob'])
    expect(result.users[0]?.id).toBe(alice)
  })

  it('maps focused sections to the remote users without a text caret', () => {
    const result = collectAwarenessPresence(
      [
        [1, state('Alice', alice, { focus: { key: 'section-1' } })],
        [2, state('Bob', bob, { focus: { key: 'section-1' } })],
        [
          3,
          state('Cara', bob, {
            focus: { key: 'section-2' },
            'cursor:section-2': { anchor: 1, head: 1 },
          }),
        ],
      ],
      99,
    )
    expect(result.focused['section-1']?.map((user) => user.name)).toEqual([
      'Alice',
      'Bob',
    ])
    expect(result.focused['section-2']).toBeUndefined()
  })

  it('reports text selections instead of a coarse section marker', () => {
    const result = collectAwarenessPresence(
      [
        [
          1,
          state('Alice', alice, {
            focus: { key: 'section-1' },
            [selectionField('section-1')]: {
              anchor: 2,
              head: 7,
              text: 'hello',
            },
          }),
        ],
        [
          2,
          state('Bob', bob, {
            focus: { key: 'table|status' },
            [selectionField('table|status')]: {
              anchor: 0,
              head: 0,
              text: '',
            },
          }),
        ],
      ],
      99,
    )
    expect(result.focused).toEqual({})
    expect(result.cells).toEqual({})
    expect(result.selections['section-1']).toEqual([
      {
        clientId: 1,
        id: alice,
        name: 'Alice',
        color: '#123456',
        anchor: 2,
        head: 7,
        text: 'hello',
        prefix: '',
        suffix: '',
      },
    ])
    expect(result.selections['table|status']?.[0]?.anchor).toBe(0)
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

  it('prefers text awareness over a stale cell focus marker', () => {
    const result = collectAwarenessPresence(
      [
        [
          1,
          state('Alice', alice, {
            [CELL_FOCUS_FIELD]: { key: 'row-1|status' },
            [selectionField('row-1|status')]: {
              anchor: 0,
              head: 2,
              text: '',
            },
          }),
        ],
      ],
      99,
    )
    expect(result.cells).toEqual({})
    expect(result.selections['row-1|status']).toBeDefined()
  })

  it('ignores malformed and empty presence', () => {
    const result = collectAwarenessPresence(
      [
        [1, { user: { name: '   ' } }],
        [2, { user: { name: 'Alice' }, focus: { key: '   ' } }],
        [3, { user: { name: 'Bob' }, 'selection:': { anchor: 0, head: 0 } }],
        [4, { user: { name: 'Cara' }, 'selection:key': { anchor: 'x' } }],
      ],
      99,
    )
    expect(result.users).toHaveLength(3)
    expect(result.focused).toEqual({})
    expect(result.selections).toEqual({})
  })
})

describe('clearOtherTextAwarenessFields', () => {
  // FR-PRESENCE-006
  it('keeps the active field and ignores presence or focus fields', () => {
    const keep = selectionField('section-2')
    expect(
      clearOtherTextAwarenessFields(
        {
          user: { name: 'Alice' },
          focus: { key: 'section-1' },
          [CELL_FOCUS_FIELD]: { key: 'row|status' },
          [selectionField('section-1')]: { anchor: 0, head: 1 },
          [keep]: { anchor: 2, head: 3 },
          'cursor:flow:run': { anchor: [], head: [] },
        },
        keep,
      ),
    ).toEqual([selectionField('section-1'), 'cursor:flow:run'])
  })

  it('returns nothing without local state', () => {
    expect(clearOtherTextAwarenessFields(null, selectionField('a'))).toEqual([])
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

describe('normalizeTextSelection', () => {
  it('rejects malformed payloads and caps the selected text', () => {
    expect(normalizeTextSelection(null)).toBeNull()
    expect(normalizeTextSelection({ anchor: 1 })).toBeNull()
    expect(normalizeTextSelection({ head: 2 })).toBeNull()
    expect(
      normalizeTextSelection({ anchor: -2, head: 1.9, text: 'x'.repeat(400) }),
    ).toEqual({
      anchor: 0,
      head: 1,
      text: 'x'.repeat(MAX_SELECTION_TEXT),
      prefix: '',
      suffix: '',
    })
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
