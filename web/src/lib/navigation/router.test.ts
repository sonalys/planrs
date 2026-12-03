import { describe, expect, it } from 'vitest'
import {
  documentId,
  tryDocumentId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import { canvasFocusKey } from './canvasFocusKey'
import {
  invitationLink,
  invitationRouteHash,
  parseRoute,
  routeHash,
  SETTINGS_TABS,
  settingsRouteHash,
  tabTitle,
} from './router'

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

// FR-NAV-001
describe('page routes', () => {
  it('round-trips a page section anchor', () => {
    const folderKey = WORKSPACE_FOLDER_KEY
    const pageId = tryDocumentId('0190a000-0000-7000-8000-000000000001')
    if (!pageId) throw new Error('fixture page missing')
    const focus = '01a227b5-461d-77a3-b84a-5dd3e2d44f24'
    const hash = routeHash(folderKey, pageId, focus)

    expect(hash).toBe(
      '#/w/0190a000-0000-7000-8000-000000000001/p/0190a000-0000-7000-8000-000000000001/s/01a227b5-461d-77a3-b84a-5dd3e2d44f24',
    )
    expect(parseRoute(hash)).toEqual({ folderKey, pageId, focus })
  })

  // FR-CANVAS-193, FR-CANVAS-194
  it('round-trips an anchor naming objects of a canvas', () => {
    const pageId = tryDocumentId('0190a000-0000-7000-8000-000000000001')
    if (!pageId) throw new Error('fixture page missing')
    const focus = canvasFocusKey('01a227b5-461d-77a3-b84a-5dd3e2d44f24', [
      documentId('0190a000-0000-7000-8000-00000000c002'),
      documentId('0190a000-0000-7000-8000-00000000c001'),
    ])
    const hash = routeHash(WORKSPACE_FOLDER_KEY, pageId, focus)

    expect(hash).not.toMatch(/[|,]/)
    expect(parseRoute(hash)).toEqual({
      folderKey: WORKSPACE_FOLDER_KEY,
      pageId,
      focus,
    })
  })

  it('omits a focus key without a page', () => {
    expect(routeHash(WORKSPACE_FOLDER_KEY, null, 'section')).toBe(
      '#/w/0190a000-0000-7000-8000-000000000001',
    )
  })
})

describe('tab title', () => {
  // FR-NAV-004
  it('names the place before the product', () => {
    expect(tabTitle('Release tracker')).toBe('Release tracker · planrs')
  })

  it('falls back to the product name without a place', () => {
    expect(tabTitle(null)).toBe('planrs')
    expect(tabTitle('  ')).toBe('planrs')
  })
})
