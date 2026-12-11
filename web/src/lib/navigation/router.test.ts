import { describe, expect, it } from 'vitest'
import {
  canvasObjectId,
  documentId,
  tryDocumentId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import { canvasFocusKey } from './canvasFocusKey'
import {
  cacheRoute,
  invitationLink,
  invitationRouteHash,
  parseRoute,
  readCachedRoute,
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

  // FR-NAV-012
  it('round-trips Plugins sub-tabs, installed plugin detail by UUID, inline settings, and rejects malformed subpaths', () => {
    const hcId = '0190a000-0000-7000-8000-000000000010'
    expect(settingsRouteHash('plugins', { tab: 'installed' })).toBe('#/settings/plugins')
    expect(settingsRouteHash('plugins', { tab: 'store' })).toBe('#/settings/plugins/store')
    expect(settingsRouteHash('plugins', { tab: 'sources' })).toBe('#/settings/plugins/sources')
    expect(
      settingsRouteHash('plugins', { tab: 'installed', id: hcId }),
    ).toBe(`#/settings/plugins/installed/${hcId}`)
    expect(
      settingsRouteHash('plugins', {
        tab: 'installed',
        id: hcId,
        settings: true,
      }),
    ).toBe(`#/settings/plugins/installed/${hcId}/settings`)

    expect(parseRoute('#/settings/plugins/installed')).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'plugins',
      plugins: { tab: 'installed' },
    })
    expect(parseRoute('#/settings/plugins/store')).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'plugins',
      plugins: { tab: 'store' },
    })
    expect(parseRoute('#/settings/plugins/sources')).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'plugins',
      plugins: { tab: 'sources' },
    })
    expect(parseRoute(`#/settings/plugins/installed/${hcId}`)).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'plugins',
      plugins: { tab: 'installed', id: hcId },
    })
    expect(
      parseRoute(`#/settings/plugins/installed/${hcId}/settings`),
    ).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'plugins',
      plugins: { tab: 'installed', id: hcId, settings: true },
    })
    // Encoded slashes stay inside the id segment.
    expect(parseRoute('#/settings/plugins/installed/a%2Fb')).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'plugins',
      plugins: { tab: 'installed', id: 'a/b' },
    })

    expect(parseRoute('#/settings/plugins/unknown')).toBeNull()
    expect(parseRoute('#/settings/plugins/store/extra')).toBeNull()
    expect(parseRoute('#/settings/plugins/installed/')).toBeNull()
    expect(parseRoute(`#/settings/plugins/installed/${hcId}/other`)).toBeNull()
    expect(parseRoute('#/settings/user/extra')).toBeNull()
  })

  // FR-NAV-013
  it('round-trips plugin install and update review screens and rejects malformed paths', () => {
    const weatherId = '0190a000-0000-7000-8000-000000000020'
    expect(
      settingsRouteHash('plugins', {
        tab: 'store',
        install: {
          indexId: 'idx-1',
          pluginId: 'planrs-examples.weather',
          version: '0.1.0',
        },
      }),
    ).toBe('#/settings/plugins/store/install/idx-1/planrs-examples.weather/0.1.0')
    expect(
      settingsRouteHash('plugins', {
        tab: 'installed',
        id: weatherId,
        update: true,
      }),
    ).toBe(`#/settings/plugins/installed/${weatherId}/update`)

    expect(
      parseRoute('#/settings/plugins/store/install/idx-1/planrs-examples.weather/0.1.0'),
    ).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'plugins',
      plugins: {
        tab: 'store',
        install: {
          indexId: 'idx-1',
          pluginId: 'planrs-examples.weather',
          version: '0.1.0',
        },
      },
    })
    expect(parseRoute('#/settings/plugins/store/install/a%2Fb/c%2Fd/1.0.0%2Bbuild')).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'plugins',
      plugins: {
        tab: 'store',
        install: {
          indexId: 'a/b',
          pluginId: 'c/d',
          version: '1.0.0+build',
        },
      },
    })
    expect(parseRoute(`#/settings/plugins/installed/${weatherId}/update`)).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'plugins',
      plugins: { tab: 'installed', id: weatherId, update: true },
    })

    expect(parseRoute('#/settings/plugins/store/install')).toBeNull()
    expect(parseRoute('#/settings/plugins/store/install/idx-1/weather')).toBeNull()
    expect(parseRoute('#/settings/plugins/store/install/idx-1//0.1.0')).toBeNull()
    expect(parseRoute('#/settings/plugins/store/install/idx-1/weather/0.1.0/extra')).toBeNull()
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
      canvasObjectId('0190a000-0000-7000-8000-00000000c002'),
      canvasObjectId('0190a000-0000-7000-8000-00000000c001'),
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

describe('automations routes', () => {
  const pageId = documentId('0190a000-0000-7000-8000-00000000a001')

  // FR-NAV-007
  it('round-trips the page\'s automations, a new one, and one of them', () => {
    const list = routeHash(WORKSPACE_FOLDER_KEY, pageId, null, { view: 'list' })
    expect(list).toBe(`#/w/${WORKSPACE_FOLDER_KEY}/p/${pageId}/automations`)
    expect(parseRoute(list)).toEqual({
      folderKey: WORKSPACE_FOLDER_KEY,
      pageId,
      focus: null,
      automations: { view: 'list' },
    })
    expect(parseRoute(`${list}/`)?.automations).toEqual({ view: 'list' })

    const created = routeHash(null, pageId, null, { view: 'new' })
    expect(created).toBe(`#/p/${pageId}/automations/new`)
    expect(parseRoute(created)).toEqual({
      folderKey: null,
      pageId,
      focus: null,
      automations: { view: 'new' },
    })

    const id = '0190a000-0000-7000-8000-0000000000f1'
    const one = routeHash(WORKSPACE_FOLDER_KEY, pageId, 'section', { view: 'edit', id })
    expect(one).toBe(`#/w/${WORKSPACE_FOLDER_KEY}/p/${pageId}/automations/${id}`)
    expect(parseRoute(one)?.automations).toEqual({ view: 'edit', id })
    expect(parseRoute(one)?.focus).toBeNull()
  })

  it('keeps a focus key that holds the word, and an id holding a slash', () => {
    const focus = routeHash(null, pageId, 'automations')
    expect(parseRoute(focus)).toEqual({ folderKey: null, pageId, focus: 'automations' })
    const id = 'a/b'
    const one = routeHash(null, pageId, null, { view: 'edit', id })
    expect(one).toBe(`#/p/${pageId}/automations/a%2Fb`)
    expect(parseRoute(one)?.automations).toEqual({ view: 'edit', id })
  })

  it('opens next time at the page, not its automations', () => {
    cacheRoute(routeHash(null, pageId, null, { view: 'new' }))
    expect(readCachedRoute()).toBe(`#/p/${pageId}`)
    cacheRoute(routeHash(null, pageId, null, { view: 'list' }))
    expect(readCachedRoute()).toBe(`#/p/${pageId}`)
  })

  it('names no automations without a page, and refuses a malformed link', () => {
    expect(routeHash(WORKSPACE_FOLDER_KEY, null, null, { view: 'list' })).toBe(
      `#/w/${WORKSPACE_FOLDER_KEY}`,
    )
    expect(parseRoute(`#/p/${pageId}/automations/a/b`)).toBeNull()
    expect(parseRoute('#/p/automations')).toBeNull()
    expect(parseRoute(`#/p/${pageId}`)?.automations).toBeUndefined()
  })

  // FR-NAV-010
  it('round-trips nested Map List deep paths, strips them in cacheRoute, and rejects malformed map routes', () => {
    const id = '0190a000-0000-7000-8000-0000000000f1'
    const single = routeHash(WORKSPACE_FOLDER_KEY, pageId, null, {
      view: 'edit',
      id,
      mapPath: ['n5'],
    })
    expect(single).toBe(
      `#/w/${WORKSPACE_FOLDER_KEY}/p/${pageId}/automations/${id}/map/n5`,
    )
    expect(parseRoute(single)).toEqual({
      folderKey: WORKSPACE_FOLDER_KEY,
      pageId,
      focus: null,
      automations: { view: 'edit', id, mapPath: ['n5'] },
    })

    const nested = routeHash(null, pageId, null, {
      view: 'edit',
      id: 'a/b',
      mapPath: ['n5', 'n12'],
    })
    expect(nested).toBe(`#/p/${pageId}/automations/a%2Fb/map/n5/n12`)
    expect(parseRoute(nested)?.automations).toEqual({
      view: 'edit',
      id: 'a/b',
      mapPath: ['n5', 'n12'],
    })

    const createdNested = routeHash(WORKSPACE_FOLDER_KEY, pageId, null, {
      view: 'new',
      mapPath: ['n3', 'n9'],
    })
    expect(createdNested).toBe(
      `#/w/${WORKSPACE_FOLDER_KEY}/p/${pageId}/automations/new/map/n3/n9`,
    )
    expect(parseRoute(createdNested)?.automations).toEqual({
      view: 'new',
      mapPath: ['n3', 'n9'],
    })

    // Empty mapPath omits `/map/...`
    expect(
      routeHash(null, pageId, null, { view: 'edit', id, mapPath: [] }),
    ).toBe(`#/p/${pageId}/automations/${id}`)

    // Caching strips deep automation map routes down to the owning page, while preserving `/s/automations`
    cacheRoute(single)
    expect(readCachedRoute()).toBe(`#/w/${WORKSPACE_FOLDER_KEY}/p/${pageId}`)
    cacheRoute(createdNested)
    expect(readCachedRoute()).toBe(`#/w/${WORKSPACE_FOLDER_KEY}/p/${pageId}`)
    const focusHash = routeHash(null, pageId, 'automations')
    cacheRoute(focusHash)
    expect(readCachedRoute()).toBe(focusHash)

    // Rejects malformed, empty, duplicate, and over-depth (> 6) map routes
    expect(parseRoute(`#/p/${pageId}/automations/${id}/map`)).toBeNull()
    expect(parseRoute(`#/p/${pageId}/automations/${id}/map/`)).toBeNull()
    expect(parseRoute(`#/p/${pageId}/automations/${id}/map/n5/`)).toBeNull()
    expect(parseRoute(`#/p/${pageId}/automations/${id}/map/n5//n6`)).toBeNull()
    expect(parseRoute(`#/p/${pageId}/automations/${id}/map/n5/n5`)).toBeNull()
    expect(
      parseRoute(`#/p/${pageId}/automations/${id}/map/n1/n2/n3/n4/n5/n6/n7`),
    ).toBeNull()
    expect(parseRoute(`#/p/${pageId}/automations/${id}/other/n5`)).toBeNull()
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
