import { describe, expect, it } from 'vitest'
import {
  invitationLink,
  invitationRouteHash,
  parseRoute,
  SETTINGS_TABS,
  settingsRouteHash,
} from '@/lib/navigation/router'

describe('invitation routes', () => {
  it('parses a URL-encoded invitation code from the join route', () => {
    const code = 'abc123_safe-code'
    const hash = invitationRouteHash(code)

    expect(parseRoute(hash)).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      inviteCode: code,
    })
  })

  it('builds an absolute invitation link on the current origin', () => {
    expect(invitationLink('a b+c/1', 'https://plan.rs')).toBe(
      'https://plan.rs/#/join/a%20b%2Bc%2F1',
    )
  })

  it('ignores an empty invitation route', () => {
    expect(parseRoute('#/join/')).toBeNull()
  })
})

describe('settings routes', () => {
  it('parses every settings tab from the deep link', () => {
    for (const tab of SETTINGS_TABS) {
      expect(parseRoute(settingsRouteHash(tab))).toEqual({
        folderKey: null,
        pageId: null,
        focus: null,
        settingsTab: tab,
      })
    }
  })

  it('defaults bare settings links to the user tab', () => {
    expect(parseRoute('#/settings')?.settingsTab).toBe('user')
    expect(parseRoute('#/settings/')?.settingsTab).toBe('user')
  })

  it('accepts the members alias and rejects unknown tabs', () => {
    expect(parseRoute('#/settings/members')?.settingsTab).toBe('users')
    expect(parseRoute('#/settings/unknown')).toBeNull()
  })
})
