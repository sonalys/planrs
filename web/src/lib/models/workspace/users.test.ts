import { describe, expect, it } from 'vitest'
import { type UserId, userId } from '@/lib/models/ids'
import {
  activityName,
  formatGroupList,
  groupLabel,
  groupMentionId,
  groupMentionMembers,
  hasAdminGroup,
  hasFullName,
  invitationStatus,
  isAdminGroup,
  isDeletedUser,
  isOwnProfile,
  isSelfOrMemberGroupMention,
  isUploadedAvatarUrl,
  memberDisplayName,
  memberMatchesQuery,
  memberSearchOption,
  mentionOptions,
  nameInitial,
  replaceDirectoryUser,
  replaceManagedUser,
  safeAvatarUrl,
  sameGroupSet,
  sortGroups,
  updatedProfile,
  userInitial,
  userMentionOptions,
  validateAvatarFile,
  validateAvatarUrlInput,
  validateProfileName,
  validUsername,
} from './users'
import type {
  InvitationSummary,
  UserDirectoryEntry,
  UserSummary,
} from '@/lib/models/types'

function summary(
  id: string,
  username: string,
  groups: string[] = ['writer'],
): UserSummary {
  return { id: userId(id), username, groups }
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
      groups: ['admin'],
    })

    expect(updated.map((user) => user.username)).toEqual([
      'alice',
      'carol',
      'zoe',
    ])
    expect(updated.find((user) => user.id === BOB)).toMatchObject({
      username: 'zoe',
      groups: ['admin'],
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
  it('keeps the name and picture, and only the directory fields', () => {
    const users = [
      {
        ...directoryEntry(BOB, 'bob'),
        first_name: 'Bob',
        last_name: 'Stone',
        avatar_url: 'https://id.example/bob.png',
      },
    ]

    const renamed = replaceDirectoryUser(users, {
      ...summary(BOB, 'robert'),
      last_name: null,
    })

    expect(renamed).toEqual([
      {
        id: userId(BOB),
        username: 'robert',
        groups: ['writer'],
        first_name: 'Bob',
        last_name: null,
        avatar_url: 'https://id.example/bob.png',
      },
    ])
  })
})
describe('memberDisplayName', () => {
  it('shows the first and last name when the account has either', () => {
    expect(
      memberDisplayName({
        username: 'ada',
        first_name: ' Ada ',
        last_name: 'Lovelace',
      }),
    ).toBe('Ada Lovelace')
    expect(memberDisplayName({ username: 'ada', first_name: 'Ada' })).toBe(
      'Ada',
    )
    expect(
      memberDisplayName({ username: 'ada', first_name: null, last_name: 'L' }),
    ).toBe('L')
  })

  it('falls back to the username', () => {
    expect(memberDisplayName({ username: 'ada' })).toBe('ada')
    expect(
      memberDisplayName({ username: 'ada', first_name: ' ', last_name: null }),
    ).toBe('ada')
    expect(memberDisplayName({})).toBe('')
  })
  it('tells whether the username shows beside a full name', () => {
    expect(hasFullName({ username: 'ada', first_name: 'Ada' })).toBe(true)
    expect(hasFullName({ username: 'ada' })).toBe(false)
  })

  it('takes the initial from the shown name', () => {
    expect(
      userInitial({ username: 'zed', first_name: 'ada', last_name: null }),
    ).toBe('A')
    expect(userInitial({ username: 'zed' })).toBe('Z')
    expect(userInitial({ username: ' ' })).toBe('?')
  })
})
describe('memberMatchesQuery', () => {
  const ada = { username: 'ada_l', first_name: 'Ada', last_name: 'Lovelace' }

  it('matches the username', () => {
    expect(memberMatchesQuery(ada, 'ada_')).toBe(true)
    expect(memberMatchesQuery({ username: 'grace' }, 'gra')).toBe(true)
  })

  it('matches the first, last, or full name', () => {
    expect(memberMatchesQuery(ada, 'Ada')).toBe(true)
    expect(memberMatchesQuery(ada, 'love')).toBe(true)
    expect(memberMatchesQuery(ada, 'Ada Lovelace')).toBe(true)
    expect(memberMatchesQuery(ada, 'a lov')).toBe(true)
  })

  it('ignores case and surrounding spaces', () => {
    expect(memberMatchesQuery(ada, 'LOVELACE')).toBe(true)
    expect(memberMatchesQuery(ada, '  aDa_L  ')).toBe(true)
  })

  it('matches everyone on an empty query', () => {
    expect(memberMatchesQuery(ada, '')).toBe(true)
    expect(memberMatchesQuery({ username: 'grace' }, '   ')).toBe(true)
    expect(memberMatchesQuery({}, '')).toBe(true)
  })

  it('rejects a query in neither the username nor the name', () => {
    expect(memberMatchesQuery(ada, 'hopper')).toBe(false)
    expect(memberMatchesQuery({ username: 'grace' }, 'ada')).toBe(false)
    expect(memberMatchesQuery({}, 'ada')).toBe(false)
  })
})
describe('userMentionOptions', () => {
  const ada = {
    ...directoryEntry(ALICE, 'ada_l'),
    first_name: 'Ada',
    last_name: 'Lovelace',
  }
  const grace = directoryEntry(BOB, 'grace')
  const people = Array.from({ length: 10 }, (_, index) =>
    directoryEntry(
      `0190a000-0000-7000-8000-0000000001${String(index).padStart(2, '0')}`,
      `person${index}`,
    ),
  )

  it('finds users by username, shown name, or id, at most 8', () => {
    expect(userMentionOptions([ada, grace], 'love', null)).toEqual([ada])
    expect(userMentionOptions([ada, grace], '000000000002', null)).toEqual([
      grace,
    ])
    expect(userMentionOptions(people, '', null)).toHaveLength(8)
  })

  it('puts the signed-in user first for “me”', () => {
    expect(
      userMentionOptions([ada, grace], 'me', grace).map((user) => user.id),
    ).toEqual([grace.id])
    expect(userMentionOptions([ada, grace], 'me', null)).toEqual([])
  })

  it('puts the writer first whenever they match, when asked', () => {
    expect(userMentionOptions([ada, grace], '', grace)).toEqual([ada, grace])
    expect(
      userMentionOptions([ada, grace], '', grace, { writerFirst: true }),
    ).toEqual([grace, ada])
    expect(
      userMentionOptions([ada, grace], 'ada', grace, { writerFirst: true }),
    ).toEqual([ada])
  })

  it('searches names only when asked', () => {
    expect(
      userMentionOptions([ada, grace], '000000000002', null, { ids: false }),
    ).toEqual([])
    expect(
      userMentionOptions([ada, grace], 'gra', null, { ids: false }),
    ).toEqual([grace])
  })
})
describe('memberSearchOption', () => {
  it('titles a member by full name with the username and groups beside it', () => {
    expect(
      memberSearchOption({
        ...summary(ALICE, 'ada_l', ['admin', 'engineering']),
        first_name: 'Ada',
        last_name: 'Lovelace',
      }),
    ).toEqual({
      id: userId(ALICE),
      title: 'Ada Lovelace',
      description: '@ada_l · admin, engineering',
      keywords: 'ada_l',
    })
  })

  it('titles a member without a name by username, with only their groups', () => {
    expect(memberSearchOption(summary(BOB, 'bob'))).toEqual({
      id: userId(BOB),
      title: 'bob',
      description: 'writer',
      keywords: 'bob',
    })
  })

  it('drops empty groups from the description', () => {
    expect(
      memberSearchOption({
        ...summary(CAROL, 'carol', []),
        first_name: 'Carol',
      }).description,
    ).toBe('@carol')
    expect(memberSearchOption(summary(CAROL, 'carol', [' '])).description).toBe(
      '',
    )
  })
})
describe('safeAvatarUrl', () => {
  it('keeps only absolute http/https URLs and uploaded avatar paths', () => {
    const uploaded = `/api/avatars/${'a'.repeat(64)}.png`
    expect(safeAvatarUrl('https://id.example/a.png')).toBe(
      'https://id.example/a.png',
    )
    expect(safeAvatarUrl('http://id.example/a.png')).toBe(
      'http://id.example/a.png',
    )
    expect(safeAvatarUrl(uploaded)).toBe(uploaded)
    expect(isUploadedAvatarUrl(uploaded)).toBe(true)
    expect(isUploadedAvatarUrl('https://id.example/a.png')).toBe(false)
    expect(safeAvatarUrl(`/api/avatars/${'a'.repeat(64)}.svg`)).toBeNull()
    expect(safeAvatarUrl('/api/avatars/short.png')).toBeNull()
    expect(safeAvatarUrl('javascript:alert(1)')).toBeNull()
    expect(safeAvatarUrl('data:image/png;base64,AAAA')).toBeNull()
    expect(safeAvatarUrl('/relative.png')).toBeNull()
    expect(safeAvatarUrl('//evil.example/a.png')).toBeNull()
    expect(safeAvatarUrl('')).toBeNull()
    expect(safeAvatarUrl(null)).toBeNull()
    expect(safeAvatarUrl(42)).toBeNull()
  })

  it('validates profile names, external avatar URLs, and uploaded avatar files', () => {
    expect(validateProfileName('Ada')).toBeNull()
    expect(validateProfileName('   ')).toBeNull()
    expect(validateProfileName('Ada\nLovelace')).toMatch(/control characters/)
    expect(validateProfileName('a'.repeat(101))).toMatch(/at most 100/)

    expect(validateAvatarUrlInput('')).toBeNull()
    expect(validateAvatarUrlInput('https://example.com/a.png')).toBeNull()
    expect(validateAvatarUrlInput('javascript:alert(1)')).toMatch(
      /http or https/,
    )
    expect(
      validateAvatarUrlInput(`/api/avatars/${'a'.repeat(64)}.png`),
    ).toMatch(/http or https/)

    expect(
      validateAvatarFile(new File(['png'], 'pic.png', { type: 'image/png' })),
    ).toBeNull()
    expect(
      validateAvatarFile(new File([], 'empty.png', { type: 'image/png' })),
    ).toMatch(/Choose an image/)
    expect(
      validateAvatarFile(
        new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' }),
      ),
    ).toMatch(/PNG, JPEG, GIF, WebP, or AVIF/)
  })
})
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
describe('activityName', () => {
  it('prefers the directory shown name and falls back to username or short id', () => {
    const directory: UserDirectoryEntry[] = [
      {
        ...directoryEntry(ALICE, 'ada_l'),
        first_name: 'Ada',
        last_name: 'Lovelace',
      },
    ]
    expect(activityName(null, directory)).toBe('Unknown')
    expect(activityName({ id: '*' as UserId, username: null }, directory)).toBe(
      'Guest',
    )
    expect(
      activityName({ id: userId(ALICE), username: 'ada_l' }, directory),
    ).toBe('Ada Lovelace')
    expect(
      activityName({ id: userId(BOB), username: ' bob ' }, directory),
    ).toBe('bob')
    expect(activityName({ id: userId(BOB), username: ' ' }, directory)).toBe(
      `User ${BOB.slice(0, 6)}`,
    )
  })
})

describe('group mentions and @all alias', () => {
  const admin = {
    ...directoryEntry(ALICE, 'admin'),
    groups: ['admin'],
  }
  const bob = {
    ...directoryEntry(BOB, 'bob'),
    groups: ['member'],
  }
  const groups = [
    { name: 'admin', builtin: true },
    { name: 'member', builtin: true },
  ]

  it('aliases @all to @member and includes every user including admin', () => {
    expect(groupMentionId('all')).toBe('group:member')
    expect(groupMentionId('member')).toBe('group:member')

    const options = mentionOptions([admin, bob], groups, 'all', admin)
    expect(options[0]).toEqual({
      kind: 'group',
      name: 'member',
      memberCount: 2,
    })

    expect(
      groupMentionMembers('member', [admin, bob]).map((u) => u.username),
    ).toEqual(['admin', 'bob'])
    expect(
      groupMentionMembers('all', [admin, bob]).map((u) => u.username),
    ).toEqual(['admin', 'bob'])

    expect(isSelfOrMemberGroupMention('group:member', admin)).toBe(true)
    expect(isSelfOrMemberGroupMention('group:all', admin)).toBe(true)
    expect(isSelfOrMemberGroupMention('group:admin', bob)).toBe(false)
  })
})

describe('admin groups, profile preservation, usernames, and invitations', () => {
  it('identifies admins, orders built-in groups first, and compares group sets canonically', () => {
    expect(isAdminGroup('admin')).toBe(true)
    expect(isAdminGroup('member')).toBe(false)
    expect(hasAdminGroup(['member', 'admin'])).toBe(true)
    expect(hasAdminGroup(['member'])).toBe(false)
    expect(hasAdminGroup(null)).toBe(false)
    expect(
      sortGroups(['zeta', 'member', 'admin', 'alpha', 'admin', ' ']),
    ).toEqual(['admin', 'member', 'alpha', 'zeta'])
    expect(sameGroupSet(['member', 'admin'], ['admin', 'member', ' '])).toBe(
      true,
    )
    expect(sameGroupSet(['admin'], ['member'])).toBe(false)
    expect(formatGroupList(['editor', 'admin'])).toBe('admin, editor')
    expect(formatGroupList([])).toBe('member')
    expect(groupLabel('  editors ')).toBe('Editors')
    expect(groupLabel('   ')).toBe('Member')
  })

  it('extracts initials cleanly including unicode graphemes and empty input', () => {
    expect(nameInitial('  grace hopper')).toBe('G')
    expect(nameInitial('élan')).toBe('É')
    expect(nameInitial('   ')).toBe('?')
    expect(isOwnProfile(userId(ALICE), userId(ALICE))).toBe(true)
    expect(hasAdminGroup(['admin'])).toBe(true)
    expect(hasAdminGroup(['member'])).toBe(false)
  })

  it('preserves untouched profile fields, validates usernames, and classifies invitation status', () => {
    expect(
      updatedProfile(
        { first_name: 'Grace', last_name: undefined, avatar_url: null },
        {
          first_name: 'Ada',
          last_name: 'Lovelace',
          avatar_url: 'https://example.com/a.png',
        },
      ),
    ).toEqual({
      first_name: 'Grace',
      last_name: 'Lovelace',
      avatar_url: null,
    })

    expect(validUsername('ada_lovelace-1')).toBe(true)
    expect(validUsername('ada lovelace')).toBe(false)
    expect(validUsername('')).toBe(false)

    const future = new Date(Date.now() + 60_000).toISOString()
    const past = new Date(Date.now() - 60_000).toISOString()
    const base: InvitationSummary = {
      id: 'inv-1',
      groups: ['member'],
      username: null,
      username_pinned: false,
      created_by: userId(ALICE),
      created_at: past,
      expires_at: future,
      used_at: null,
      used_by: null,
      revoked_at: null,
      archived_at: null,
    }
    expect(invitationStatus(base)).toBe('Active')
    expect(invitationStatus({ ...base, used_at: past })).toBe('Used')
    expect(invitationStatus({ ...base, revoked_at: past })).toBe('Cancelled')
    expect(invitationStatus({ ...base, expires_at: past })).toBe('Expired')
  })

  it('excludes soft-deleted users from mention suggestions and group member lists while resolving display names', () => {
    const active = {
      ...directoryEntry(ALICE, 'alice'),
      groups: ['admin', 'member'],
    }
    const deleted = {
      ...directoryEntry(BOB, 'bob'),
      first_name: 'Bob',
      last_name: 'Builder',
      groups: ['member'],
      deleted_at: '2026-12-20T10:00:00Z',
    }
    const groups = [{ name: 'member', builtin: true }]
    expect(isDeletedUser(active)).toBe(false)
    expect(isDeletedUser(deleted)).toBe(true)
    expect(userMentionOptions([active, deleted], 'bob', active)).toEqual([])
    expect(groupMentionMembers('member', [active, deleted])).toEqual([active])
    const options = mentionOptions([active, deleted], groups, 'all', active)
    expect(options[0]).toEqual({
      kind: 'group',
      name: 'member',
      memberCount: 1,
    })
    expect(
      activityName({ id: userId(BOB), username: null }, [active, deleted]),
    ).toBe('Bob Builder')
  })
})
