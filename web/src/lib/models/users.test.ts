import { describe, expect, it } from 'vitest'
import { userId } from './ids'
import { isOwnProfile, replaceDirectoryUser, replaceManagedUser } from './users'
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

// FR-PROFILE-010, FR-PROFILE-011
describe('isOwnProfile', () => {
  it('is true only for the signed-in user profile', () => {
    expect(isOwnProfile(userId(ALICE), userId(ALICE))).toBe(true)
    expect(isOwnProfile(userId(ALICE), userId(BOB))).toBe(false)
  })

  it('is false when nobody is signed in or no profile is open', () => {
    expect(isOwnProfile(null, userId(ALICE))).toBe(false)
    expect(isOwnProfile(undefined, null)).toBe(false)
    expect(isOwnProfile(userId(ALICE), null)).toBe(false)
  })
})

/*
 * Requirements: clicking a username in the sidebar, page byline, `@` mentions,
 * presence list, share/user settings, or a `user` property opens that member's
 * profile at `#/u/<user-id>`. The profile loads two paginated lists in
 * parallel: **Recent activity** (documents they edited, newest touch, update
 * count) and **Created** (pages whose first update they authored). Both only
 * include pages that appear in the workspace index, respect the viewer's
 * access relations, and load 20 rows at a time. Your own profile carries the
 * account section (change own username, updating the sidebar, session, and
 * awareness identity, and change own password); see `UserProfile.spec.md`
 * (`FR-PROFILE`). Settings exposes Users (admins only: list/add users, choose
 * roles, edit usernames, reset passwords, remove users). Removal is soft; you
 * cannot remove yourself,
 * change your own role, remove the last user, or demote/remove the last admin.
 * The workspace `users` query resolves mentions and `user` values without
 * exposing roles or password data.
 */
describe('member profiles and settings', () => {
  it.todo('opens a profile from every username surface and routes to #/u/<user-id>')
  it.todo('loads recent activity and created pages in parallel, 20 rows at a time')
  it.todo('skips documents outside the workspace index and the viewer access set')
  it.todo('updates the sidebar, session, and awareness identity after a self rename')
  it.todo('hides the Users tab from members and blocks removing yourself or the last admin')
})
