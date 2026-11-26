import { describe, expect, it } from 'vitest'
import { collectAwarenessPresence } from './awareness'
import { userId } from './ids'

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

  it('ignores malformed and empty presence', () => {
    const result = collectAwarenessPresence(
      [
        [1, { user: { name: '   ' } }],
        [2, { user: { name: 'Alice' }, focus: { key: '   ' } }],
      ],
      99,
    )
    expect(result.users).toHaveLength(1)
    expect(result.focused).toEqual({})
  })
})
