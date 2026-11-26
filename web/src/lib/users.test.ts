import { describe, expect, it } from 'vitest'
import { userId } from './ids'
import { replaceDirectoryUser, replaceManagedUser } from './users'
import type { UserDirectoryEntry, UserSummary } from './types'

function summary(id: string, username: string, role = 'writer'): UserSummary {
  return { id: userId(id), username, role }
}

function directoryEntry(id: string, username: string): UserDirectoryEntry {
  return { id: userId(id), username }
}

const ALICE = '0190a000-0000-7000-8000-000000000001'
const BOB = '0190a000-0000-7000-8000-000000000002'
const CAROL = '0190a000-0000-7000-8000-000000000003'

describe('replaceManagedUser', () => {
  it('propagates a rename and keeps the list sorted by username', () => {
    const users = [
      summary(ALICE, 'alice'),
      summary(BOB, 'bob'),
      summary(CAROL, 'carol'),
    ]

    const updated = replaceManagedUser(users, {
      ...summary(BOB, 'zoe'),
      role: 'admin',
    })

    expect(updated.map((user) => user.username)).toEqual([
      'alice',
      'carol',
      'zoe',
    ])
    expect(updated.find((user) => user.id === BOB)).toMatchObject({
      username: 'zoe',
      role: 'admin',
    })
  })

  it('leaves other users untouched', () => {
    const alice = summary(ALICE, 'alice')
    const bob = summary(BOB, 'bob')

    const updated = replaceManagedUser([alice, bob], summary(BOB, 'robert'))

    expect(updated).toContain(alice)
    expect(updated).toContainEqual(summary(BOB, 'robert'))
  })
})

describe('replaceDirectoryUser', () => {
  it('propagates a rename to mentions and profiles', () => {
    const users = [directoryEntry(ALICE, 'alice'), directoryEntry(BOB, 'bob')]

    const updated = replaceDirectoryUser(users, directoryEntry(BOB, 'robert'))

    expect(updated).toEqual([
      directoryEntry(ALICE, 'alice'),
      directoryEntry(BOB, 'robert'),
    ])
  })

  it('does not add or reorder unknown users', () => {
    const users = [directoryEntry(ALICE, 'alice')]

    const updated = replaceDirectoryUser(users, directoryEntry(BOB, 'bob'))

    expect(updated).toEqual(users)
  })
})
