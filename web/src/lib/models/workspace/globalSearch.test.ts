import { describe, expect, it } from 'vitest'
import type { Installation, StoreRepository } from '@/lib/api/plugins'
import type { CatalogTheme, ThemeInstallation } from '@/lib/models/theme/schema'
import type { ResolvedFolder } from './folders'
import {
  buildSearchableExtensions,
  buildSearchableFolders,
  buildSearchableSettings,
  buildSearchableThemes,
  fuzzyMatch,
  fuzzyScore,
  highlightQuerySegments,
  rankSearchItems,
  resolveSearchHighlightTerms,
  rewriteOfflineSearchQuery,
} from './globalSearch'

describe('globalSearch model', () => {
  it('matches exact, prefix, typo, and subsequence queries while scoring titles higher', () => {
    expect(fuzzyMatch('quaterly budgt', 'Quarterly Budget Plan')).toBe(true)
    expect(fuzzyMatch('aprn', 'Appearance')).toBe(true)
    expect(fuzzyMatch('dark', 'Switch to Dark mode')).toBe(true)
    expect(fuzzyMatch('nonexistent', 'Quarterly Budget Plan')).toBe(false)

    const titleHit = fuzzyScore('budget', 'Quarterly Budget', '') ?? 0
    const extraHit = fuzzyScore('budget', 'Notes', 'Quarterly budget review') ?? 0
    expect(titleHit).toBeGreaterThan(extraHit)
  })

  it('highlights exact and fuzzy-typo tokens safely as text segments', () => {
    const exact = highlightQuerySegments(
      'Quarterly budget planning',
      'budget plan',
    )
    expect(exact).toEqual([
      { text: 'Quarterly ', match: false },
      { text: 'budget', match: true },
      { text: ' ', match: false },
      { text: 'plan', match: true },
      { text: 'ning', match: false },
    ])

    const typo = highlightQuerySegments(
      'Configure quarterly budget projections',
      'quaterly budgt',
    )
    expect(typo.filter((s) => s.match).map((s) => s.text)).toEqual([
      'quarterly',
      'budget',
    ])

    const extraTerms = resolveSearchHighlightTerms(
      '@robert #strategy',
      [
        {
          id: '0190a000-0000-7000-8000-000000000002',
          username: 'robert',
          groups: ['engineering', 'member'],
        },
      ],
      [{ name: 'engineering' }, { name: 'member' }],
      [{ id: '0190b000-0000-7000-8000-000000000010', title: '2027 Strategy' }],
      null,
    )
    expect(extraTerms).toContain('@robert')
    expect(extraTerms).toContain('@engineering')
    expect(extraTerms).toContain('@member')
    expect(extraTerms).toContain('#2027 strategy')

    const groupHit = highlightQuerySegments(
      'Heads up @engineering about #2027 Strategy',
      '@robert #strategy',
      extraTerms,
    )
    expect(groupHit.filter((s) => s.match).map((s) => s.text)).toEqual([
      '@engineering',
      '#2027 Strategy',
    ])

    expect(
      rewriteOfflineSearchQuery(
        'Check @me notes',
        '0190a000-0000-7000-8000-000000000002',
      ),
    ).toBe('Check @u:0190a000-0000-7000-8000-000000000002 notes')
  })

  it('builds settings, extensions, themes, and folder catalogs with proper admin gating', () => {
    const memberSettings = buildSearchableSettings({
      signedIn: true,
      isAdmin: false,
      hasProfile: true,
      activeThemePreference: 'dark',
    })
    expect(memberSettings.some((item) => item.id === 'setting:offline')).toBe(
      true,
    )
    expect(memberSettings.some((item) => item.id === 'setting:plugins')).toBe(
      false,
    )

    const adminSettings = buildSearchableSettings({
      signedIn: true,
      isAdmin: true,
      hasProfile: true,
      activeThemePreference: 'system',
    })
    expect(adminSettings.some((item) => item.id === 'setting:plugins')).toBe(
      true,
    )
    expect(adminSettings.some((item) => item.id === 'setting:members')).toBe(
      true,
    )
    expect(
      adminSettings.some((item) => item.id === 'setting:repositories'),
    ).toBe(true)
    expect(
      memberSettings.some((item) => item.id === 'setting:repositories'),
    ).toBe(false)

    const installation = {
      id: 'inst-1',
      plugin_id: 'acme.jira',
      name: 'Jira Sync',
      version: '1.2.0',
      summary: 'Synchronizes sprint tickets',
      enabled: true,
      capabilities: ['automations'],
    } as unknown as Installation
    const store = [
      {
        id: 'store-1',
        name: 'Official Store',
        plugins: [
          {
            id: 'acme.slack',
            name: 'Slack Notifier',
            summary: 'Send channel notifications',
            publisher: 'Acme',
            installed: [],
          },
        ],
      },
    ] as unknown as StoreRepository[]

    expect(
      buildSearchableExtensions({
        signedIn: true,
        isAdmin: false,
        installations: [installation],
        catalog: null,
        store,
      }),
    ).toEqual([])

    const adminExtensions = buildSearchableExtensions({
      signedIn: true,
      isAdmin: true,
      installations: [installation],
      catalog: null,
      store,
    })
    expect(rankSearchItems(adminExtensions, 'jira synk')[0]?.title).toBe(
      'Jira Sync',
    )
    expect(rankSearchItems(adminExtensions, 'slak')[0]?.title).toBe(
      'Slack Notifier',
    )

    const catalogThemes = [
      {
        id: 'theme-nord',
        name: 'Nord Aurora',
        theme_id: 'nord-aurora',
        version: '1.0.0',
        summary: 'Arctic cool color palette',
        publisher: 'Planrs',
        tags: ['arctic'],
        manifest: {
          id: 'nord-aurora',
          name: 'Nord Aurora',
          summary: 'Arctic cool color palette',
          publisher: 'Planrs',
          schemes: 'both',
        },
      },
    ] as unknown as CatalogTheme[]
    const adminThemes = [
      {
        id: 'theme-disabled',
        theme_id: 'retro',
        name: 'Retro Terminal',
        version: '0.9.0',
        summary: 'Phosphor green CRT look',
        tags: ['crt'],
        enabled: false,
        schemes: 'dark',
      },
    ] as unknown as ThemeInstallation[]

    const themes = buildSearchableThemes({
      signedIn: true,
      isAdmin: true,
      catalog: catalogThemes,
      installations: adminThemes,
      activeKey: 'theme-nord',
      customThemeName: 'Solarized Personal',
    })
    const nordHit = rankSearchItems(themes, 'nord arora')[0]
    expect(nordHit?.title).toBe('Nord Aurora')
    expect(nordHit?.badge).toBe('Active')
    expect(rankSearchItems(themes, 'solarzied')[0]?.title).toBe(
      'Solarized Personal',
    )
    expect(rankSearchItems(themes, 'retro')[0]?.badge).toBe('Disabled')

    const folders: ResolvedFolder[] = [
      {
        id: 'ws',
        blockId: 'ws',
        name: 'Workspace',
        depth: 0,
        filter: { folder: 'root' },
        pages: [],
        children: [
          {
            id: 'col-1',
            blockId: 'col-1',
            kind: 'collection',
            name: 'Active Tasks',
            depth: 1,
            filter: {},
            pages: [],
            children: [],
          },
        ],
      },
    ]
    const folderItems = buildSearchableFolders(folders)
    const colHit = rankSearchItems(folderItems, 'activ tsks')[0]
    expect(colHit?.kind).toBe('collection')
    expect(colHit?.subtitle).toBe('Workspace')
  })
})
