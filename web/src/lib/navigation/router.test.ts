import { describe, expect, it } from 'vitest'
import {
  documentId,
  newColumnId,
  newRowId,
  tryDocumentId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import {
  cacheRoute,
  invitationLink,
  invitationRouteHash,
  notificationsRouteHash,
  parseRoute,
  readCachedRoute,
  routeHash,
  SETTINGS_TABS,
  settingsRouteHash,
  tabTitle,
  trashRouteHash,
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

describe('trash routes', () => {
  it('parses and formats the trash page route', () => {
    expect(trashRouteHash()).toBe('#/trash')
    expect(parseRoute('#/trash')).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      trash: true,
    })
    expect(parseRoute('#/trash/')).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      trash: true,
    })
  })
})

describe('notifications routes', () => {
  it('parses and formats the notifications page route', () => {
    expect(notificationsRouteHash()).toBe('#/notifications')
    expect(parseRoute('#/notifications')).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      notifications: true,
    })
    expect(parseRoute('#/notifications/')).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      notifications: true,
    })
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

  it('defaults bare settings links to the account tab', () => {
    expect(parseRoute('#/settings')?.settingsTab).toBe('account')
    expect(parseRoute('#/settings/')?.settingsTab).toBe('account')
  })

  it('accepts the user and members aliases and rejects unknown tabs', () => {
    expect(parseRoute('#/settings/user')?.settingsTab).toBe('account')
    expect(parseRoute('#/settings/members')?.settingsTab).toBe('users')
    expect(parseRoute('#/settings/unknown')).toBeNull()
  })

  it('round-trips Plugins sub-tabs, installed plugin detail by UUID, inline settings, and rejects malformed subpaths', () => {
    const hcId = '0190a000-0000-7000-8000-000000000010'
    expect(settingsRouteHash('plugins', { tab: 'installed' })).toBe(
      '#/settings/plugins',
    )
    expect(settingsRouteHash('plugins', { tab: 'store' })).toBe(
      '#/settings/plugins/store',
    )
    expect(settingsRouteHash('repositories')).toBe('#/settings/repositories')
    expect(settingsRouteHash('plugins', { tab: 'installed', id: hcId })).toBe(
      `#/settings/plugins/installed/${hcId}`,
    )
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
    expect(parseRoute('#/settings/repositories')).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'repositories',
    })
    expect(parseRoute('#/settings/plugins/sources')).toBeNull()
    expect(parseRoute(`#/settings/plugins/installed/${hcId}`)).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'plugins',
      plugins: { tab: 'installed', id: hcId },
    })
    expect(parseRoute(`#/settings/plugins/installed/${hcId}/settings`)).toEqual(
      {
        folderKey: null,
        pageId: null,
        focus: null,
        settingsTab: 'plugins',
        plugins: { tab: 'installed', id: hcId, settings: true },
      },
    )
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

  it('round-trips plugin install and update review screens and rejects malformed paths', () => {
    const weatherId = '0190a000-0000-7000-8000-000000000020'
    expect(
      settingsRouteHash('plugins', {
        tab: 'store',
        install: {
          repositoryId: 'repo-1',
          pluginId: 'planrs-examples.weather',
          version: '0.1.0',
        },
      }),
    ).toBe(
      '#/settings/plugins/store/install/repo-1/planrs-examples.weather/0.1.0',
    )
    expect(
      settingsRouteHash('plugins', {
        tab: 'installed',
        id: weatherId,
        update: true,
      }),
    ).toBe(`#/settings/plugins/installed/${weatherId}/update`)

    expect(
      parseRoute(
        '#/settings/plugins/store/install/repo-1/planrs-examples.weather/0.1.0',
      ),
    ).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'plugins',
      plugins: {
        tab: 'store',
        install: {
          repositoryId: 'repo-1',
          pluginId: 'planrs-examples.weather',
          version: '0.1.0',
        },
      },
    })
    expect(
      parseRoute('#/settings/plugins/store/install/a%2Fb/c%2Fd/1.0.0%2Bbuild'),
    ).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'plugins',
      plugins: {
        tab: 'store',
        install: {
          repositoryId: 'a/b',
          pluginId: 'c/d',
          version: '1.0.0+build',
        },
      },
    })
    expect(
      parseRoute(`#/settings/plugins/installed/${weatherId}/update`),
    ).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'plugins',
      plugins: { tab: 'installed', id: weatherId, update: true },
    })

    expect(parseRoute('#/settings/plugins/store/install')).toBeNull()
    expect(
      parseRoute('#/settings/plugins/store/install/idx-1/weather'),
    ).toBeNull()
    expect(
      parseRoute('#/settings/plugins/store/install/idx-1//0.1.0'),
    ).toBeNull()
    expect(
      parseRoute('#/settings/plugins/store/install/idx-1/weather/0.1.0/extra'),
    ).toBeNull()
  })
})

describe('page routes', () => {
  const pageId = documentId('0190a000-0000-7000-8000-000000000001')
  const blockId = '01a227b5-461d-77a3-b84a-5dd3e2d44f24'

  it('emits flat page and explicit /b/<block-id> routes without a folder prefix', () => {
    const pageOnly = routeHash(WORKSPACE_FOLDER_KEY, pageId)
    expect(pageOnly).toBe(`#/p/${pageId}`)
    expect(parseRoute(pageOnly)).toEqual({
      folderKey: null,
      pageId,
      focus: null,
    })

    const withBlock = routeHash(WORKSPACE_FOLDER_KEY, pageId, blockId)
    expect(withBlock).toBe(`#/p/${pageId}/b/${blockId}`)
    expect(parseRoute(withBlock)).toEqual({
      folderKey: null,
      pageId,
      focus: blockId,
    })

    expect(routeHash(WORKSPACE_FOLDER_KEY, pageId, 'title')).toBe(
      `#/p/${pageId}`,
    )

    const row = newRowId()
    const col = newColumnId()
    expect(routeHash(WORKSPACE_FOLDER_KEY, pageId, `${row}:${col}`)).toBe(
      `#/p/${pageId}/b/${row}`,
    )

    cacheRoute(withBlock)
    expect(readCachedRoute()).toBe(`#/p/${pageId}/b/${blockId}`)
  })

  it('rejects malformed block segments and all legacy URL formats without fallback', () => {
    const obj1 = '0190a000-0000-7000-8000-00000000c002'
    const obj2 = '0190a000-0000-7000-8000-00000000c001'
    const row = newRowId()
    const col = newColumnId()

    expect(parseRoute(`#/p/${pageId}/b/not-a-uuid`)).toBeNull()
    expect(parseRoute(`#/p/${pageId}/b/`)).toBeNull()
    expect(parseRoute(`#/p/${pageId}/b`)).toBeNull()
    expect(parseRoute(`#/p/${pageId}/b/${blockId}/extra`)).toBeNull()
    expect(parseRoute(`#/p/${pageId}/not-a-uuid`)).toBeNull()
    expect(parseRoute(`#/p/${pageId}/`)).toBeNull()

    expect(parseRoute(`#/p/${pageId}/${blockId}`)).toBeNull()
    expect(parseRoute(`#/p/${pageId}/${blockId}/extra`)).toBeNull()

    expect(parseRoute(`#/w/${WORKSPACE_FOLDER_KEY}/p/${pageId}`)).toBeNull()
    expect(
      parseRoute(`#/w/${WORKSPACE_FOLDER_KEY}/p/${pageId}/s/${blockId}`),
    ).toBeNull()
    expect(
      parseRoute(`#/w/${WORKSPACE_FOLDER_KEY}/p/${pageId}/f/${blockId}`),
    ).toBeNull()
    expect(
      parseRoute(
        `#/w/${WORKSPACE_FOLDER_KEY}/p/${pageId}/s/${encodeURIComponent(`canvas:${blockId}|${obj1},${obj2}`)}`,
      ),
    ).toBeNull()
    expect(
      parseRoute(`#/p/${pageId}/s/${encodeURIComponent(`cell:${row}|${col}`)}`),
    ).toBeNull()
    expect(
      parseRoute(`#/p/${pageId}/s/${encodeURIComponent(`toc:${blockId}:1`)}`),
    ).toBeNull()
    expect(
      parseRoute(`#/p/${pageId}/s/${encodeURIComponent(`checklist:${obj1}`)}`),
    ).toBeNull()
    expect(parseRoute(`#/p/${pageId}/s/title`)).toBeNull()
    expect(
      parseRoute(`#/w/${WORKSPACE_FOLDER_KEY}/p/${pageId}/automations`),
    ).toBeNull()
  })

  it('keeps folder-only routes and omits a focus key without a page', () => {
    expect(routeHash(WORKSPACE_FOLDER_KEY, null, blockId)).toBe(
      `#/w/${WORKSPACE_FOLDER_KEY}`,
    )
    expect(parseRoute(`#/w/${WORKSPACE_FOLDER_KEY}`)).toEqual({
      folderKey: WORKSPACE_FOLDER_KEY,
      pageId: null,
      focus: null,
    })
    expect(tryDocumentId(pageId)).toBe(pageId)
  })
})

describe('automations routes', () => {
  const pageId = documentId('0190a000-0000-7000-8000-00000000a001')

  it("round-trips the page's automations, a new one, and one of them on flat page routes", () => {
    const list = routeHash(WORKSPACE_FOLDER_KEY, pageId, null, { view: 'list' })
    expect(list).toBe(`#/p/${pageId}/automations`)
    expect(parseRoute(list)).toEqual({
      folderKey: null,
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
    const one = routeHash(WORKSPACE_FOLDER_KEY, pageId, id, {
      view: 'edit',
      id,
    })
    expect(one).toBe(`#/p/${pageId}/automations/${id}`)
    expect(parseRoute(one)?.automations).toEqual({ view: 'edit', id })
    expect(parseRoute(one)?.focus).toBeNull()
  })

  it('preserves an automation id holding an encoded slash', () => {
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

  it('round-trips nested Map List deep paths, strips them in cacheRoute, and rejects malformed map routes', () => {
    const id = '0190a000-0000-7000-8000-0000000000f1'
    const single = routeHash(WORKSPACE_FOLDER_KEY, pageId, null, {
      view: 'edit',
      id,
      mapPath: ['n5'],
    })
    expect(single).toBe(`#/p/${pageId}/automations/${id}/map/n5`)
    expect(parseRoute(single)).toEqual({
      folderKey: null,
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
    expect(createdNested).toBe(`#/p/${pageId}/automations/new/map/n3/n9`)
    expect(parseRoute(createdNested)?.automations).toEqual({
      view: 'new',
      mapPath: ['n3', 'n9'],
    })

    expect(
      routeHash(null, pageId, null, { view: 'edit', id, mapPath: [] }),
    ).toBe(`#/p/${pageId}/automations/${id}`)

    cacheRoute(single)
    expect(readCachedRoute()).toBe(`#/p/${pageId}`)
    cacheRoute(createdNested)
    expect(readCachedRoute()).toBe(`#/p/${pageId}`)
    const blockFocus = routeHash(null, pageId, id)
    cacheRoute(blockFocus)
    expect(readCachedRoute()).toBe(blockFocus)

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
  it('names the place before the product', () => {
    expect(tabTitle('Release tracker')).toBe('Release tracker · planrs')
  })

  it('falls back to the product name without a place', () => {
    expect(tabTitle(null)).toBe('planrs')
    expect(tabTitle('  ')).toBe('planrs')
  })
})

describe('Settings -> Appearance routes (FR-NAV-019)', () => {
  it('round-trips appearance tabs, theme detail, update, and store install routes', () => {
    expect(settingsRouteHash('appearance', null, { tab: 'themes' })).toBe(
      '#/settings/appearance',
    )
    expect(parseRoute('#/settings/appearance')).toEqual({
      folderKey: null,
      pageId: null,
      focus: null,
      settingsTab: 'appearance',
    })

    for (const sub of ['themes', 'customize', 'store'] as const) {
      const hash = `#/settings/appearance/${sub}`
      expect(parseRoute(hash)?.appearance).toEqual({ tab: sub })
    }
    expect(parseRoute('#/settings/appearance/sources')).toBeNull()

    const detailHash = settingsRouteHash('appearance', null, {
      tab: 'themes',
      id: 'theme-123',
    })
    expect(detailHash).toBe('#/settings/appearance/installed/theme-123')
    expect(parseRoute(detailHash)?.appearance).toEqual({
      tab: 'themes',
      id: 'theme-123',
    })

    const updateHash = settingsRouteHash('appearance', null, {
      tab: 'themes',
      id: 'theme-123',
      update: true,
    })
    expect(updateHash).toBe('#/settings/appearance/installed/theme-123/update')
    expect(parseRoute(updateHash)?.appearance).toEqual({
      tab: 'themes',
      id: 'theme-123',
      update: true,
    })

    const installHash = settingsRouteHash('appearance', null, {
      tab: 'store',
      install: {
        repositoryId: 'repo-1',
        themeId: 'planrs-examples.apple-glass',
        version: '1.0.0',
      },
    })
    expect(installHash).toBe(
      '#/settings/appearance/store/install/repo-1/planrs-examples.apple-glass/1.0.0',
    )
    expect(parseRoute(installHash)?.appearance).toEqual({
      tab: 'store',
      install: {
        repositoryId: 'repo-1',
        themeId: 'planrs-examples.apple-glass',
        version: '1.0.0',
      },
    })

    expect(parseRoute('#/settings/appearance/unknown')).toBeNull()
    expect(parseRoute('#/settings/appearance/installed/id/extra')).toBeNull()
    expect(parseRoute('#/settings/appearance/themes/theme-123')).toBeNull()
  })

  it('round-trips canonical dynamic collection routes and rejects malformed collection ids', () => {
    const colId = '0190a000-0000-7000-8000-00000000c001'
    const hash = routeHash(null, null, null, null, colId)
    expect(hash).toBe(`#/c/${colId}`)
    expect(parseRoute(hash)).toEqual({
      folderKey: null,
      collectionId: colId,
      pageId: null,
      focus: null,
    })
    expect(parseRoute('#/c/not-a-uuid')).toBeNull()
    expect(parseRoute('#/c/')).toBeNull()
    expect(parseRoute(`#/c/${colId}/extra`)).toBeNull()
  })

  it('round-trips snapshot routes, caches live page hash, and rejects malformed snapshot ids', () => {
    const pageId = documentId('0190a000-0000-7000-8000-00000000d001')
    const hash = routeHash(null, pageId, null, null, null, '42')
    expect(hash).toBe(`#/p/${pageId}/snapshots/42`)
    expect(parseRoute(hash)).toEqual({
      folderKey: null,
      pageId,
      focus: null,
      snapshotId: '42',
    })
    cacheRoute(hash)
    expect(readCachedRoute()).toBe(`#/p/${pageId}`)
    expect(parseRoute(`#/p/${pageId}/snapshots/`)).toBeNull()
    expect(parseRoute(`#/p/${pageId}/snapshots/abc`)).toBeNull()
    expect(parseRoute(`#/p/${pageId}/snapshots/42/extra`)).toBeNull()
  })

  it('round-trips page and folder share routes, strips them in cacheRoute, and rejects malformed share paths', () => {
    const pageId = documentId('0190a000-0000-7000-8000-00000000e001')
    const projectsFolder = `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-00000000e002` as typeof WORKSPACE_FOLDER_KEY

    const pageShare = routeHash(null, pageId, null, null, null, null, {
      tab: 'permissions',
    })
    expect(pageShare).toBe(`#/p/${pageId}/share`)
    expect(parseRoute(pageShare)).toEqual({
      folderKey: null,
      pageId,
      focus: null,
      share: { tab: 'permissions' },
    })
    expect(parseRoute(`${pageShare}/`)?.share).toEqual({ tab: 'permissions' })

    const pageGraph = routeHash(null, pageId, null, null, null, null, {
      tab: 'graph',
    })
    expect(pageGraph).toBe(`#/p/${pageId}/share/graph`)
    expect(parseRoute(pageGraph)).toEqual({
      folderKey: null,
      pageId,
      focus: null,
      share: { tab: 'graph' },
    })

    const folderShare = routeHash(
      projectsFolder,
      null,
      null,
      null,
      null,
      null,
      { tab: 'permissions' },
    )
    expect(folderShare).toBe(`#/w/${projectsFolder}/share`)
    expect(parseRoute(folderShare)).toEqual({
      folderKey: projectsFolder,
      pageId: null,
      focus: null,
      share: { tab: 'permissions' },
    })

    const folderGraph = routeHash(
      projectsFolder,
      null,
      null,
      null,
      null,
      null,
      { tab: 'graph' },
    )
    expect(folderGraph).toBe(`#/w/${projectsFolder}/share/graph`)
    expect(parseRoute(folderGraph)).toEqual({
      folderKey: projectsFolder,
      pageId: null,
      focus: null,
      share: { tab: 'graph' },
    })

    cacheRoute(pageGraph)
    expect(readCachedRoute()).toBe(`#/p/${pageId}`)
    cacheRoute(folderGraph)
    expect(readCachedRoute()).toBe(`#/w/${projectsFolder}`)

    expect(parseRoute(`#/p/${pageId}/share/unknown`)).toBeNull()
    expect(parseRoute(`#/p/${pageId}/share/graph/extra`)).toBeNull()
    expect(parseRoute(`#/w/${projectsFolder}/share/unknown`)).toBeNull()
    expect(parseRoute('#/w/share')).toBeNull()
  })
})
