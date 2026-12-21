import type { PluginCatalog } from '@/lib/models/automations/automations'
import type { DocumentId } from '@/lib/models/ids'
import type {
  CatalogTheme,
  ThemeInstallation,
} from '@/lib/models/theme/schema'
import type {
  AppearanceRoute,
  PluginsRoute,
  SettingsTab,
} from '@/lib/navigation/router'
import type { ThemePreference } from '@/lib/storage/jsonCache'
import { requireWasmBridge } from '@/lib/models/wasmBridge'
import type { ResolvedFolder } from './folders'
import { isCollectionNode } from './indexTree'

export type GlobalSearchIcon =
  | 'page'
  | 'folder'
  | 'collection'
  | 'settings'
  | 'plugin'
  | 'palette'
  | 'user'
  | 'offline'
  | 'sun'
  | 'moon'
  | 'trash'
  | 'share'

export interface GlobalSearchGroup {
  key: string
  label: string
  items: GlobalSearchItem[]
}

interface SearchablePluginInstallation {
  id: string
  plugin_id: string
  name: string
  version: string
  summary?: string | null
  enabled: boolean
  disabled_reason?: string | null
  load_error?: unknown
  capabilities?: readonly string[]
}

interface SearchablePluginStoreIndex {
  id: string
  name?: string | null
  plugins: ReadonlyArray<{
    id: string
    name: string
    summary?: string | null
    publisher?: string | null
    installed: readonly unknown[]
  }>
}

export type GlobalSearchCategory =
  | 'all'
  | 'pages'
  | 'folders'
  | 'settings'
  | 'extensions'
  | 'themes'

type GlobalSearchResultKind =
  | 'page'
  | 'folder'
  | 'collection'
  | 'setting'
  | 'extension'
  | 'theme'

type GlobalSearchAction =
  | { kind: 'page'; id: DocumentId }
  | { kind: 'folder'; folder: ResolvedFolder }
  | {
      kind: 'settings'
      tab: SettingsTab
      plugins?: PluginsRoute | null
      appearance?: AppearanceRoute | null
    }
  | { kind: 'profile' }
  | { kind: 'trash' }
  | { kind: 'theme-preference'; preference: ThemePreference }

export interface GlobalSearchItem {
  id: string
  kind: GlobalSearchResultKind
  category: Exclude<GlobalSearchCategory, 'all'>
  title: string
  subtitle?: string
  snippet?: string | null
  highlightTerms?: readonly string[]
  badge?: string
  icon: GlobalSearchIcon
  keywords?: string
  score: number
  action: GlobalSearchAction
}

interface HighlightSegment {
  text: string
  match: boolean
}

export function fuzzyScore(
  query: string,
  title: string,
  extra = '',
): number | null {
  const score = requireWasmBridge('fuzzyScore').fuzzyScoreCandidate(
    query,
    title,
    extra,
  )
  return score < 0 ? null : score
}

export function fuzzyMatch(query: string, title: string, extra = ''): boolean {
  return fuzzyScore(query, title, extra) !== null
}

export function rewriteOfflineSearchQuery(
  query: string,
  currentUserId: string | null | undefined,
): string {
  const uid = currentUserId?.trim() ?? ''
  if (!uid) return query
  return query.replace(/(^|\s)@me(?=$|[\s,.;:!?])/gi, `$1@u:${uid}`)
}

interface HighlightUser {
  id: string
  username: string
  first_name?: string | null
  last_name?: string | null
  groups?: readonly string[]
}

interface HighlightGroup {
  name: string
}

interface HighlightDocument {
  id: string
  title: string
}

export function resolveSearchHighlightTerms(
  query: string,
  users: readonly HighlightUser[],
  groups: readonly HighlightGroup[],
  docs: readonly HighlightDocument[],
  currentUserId: string | null | undefined,
): string[] {
  return JSON.parse(
    requireWasmBridge(
      'resolveSearchHighlightTerms',
    ).resolveSearchHighlightTerms(
      JSON.stringify({
        query,
        users,
        groups,
        docs,
        current_user_id: currentUserId ?? null,
      }),
    ),
  ) as string[]
}

export function highlightQuerySegments(
  text: string,
  query: string,
  extraTerms: readonly string[] = [],
): HighlightSegment[] {
  if (!text) return []
  return JSON.parse(
    requireWasmBridge('highlightQuerySegments').highlightQuerySegments(
      text,
      query,
      extraTerms.length > 0 ? JSON.stringify(extraTerms) : '',
    ),
  ) as HighlightSegment[]
}

interface SearchableSettingsOptions {
  signedIn: boolean
  isAdmin: boolean
  hasProfile: boolean
  activeThemePreference: ThemePreference
}

export function buildSearchableSettings(
  options: SearchableSettingsOptions,
): GlobalSearchItem[] {
  const items: GlobalSearchItem[] = []

  if (options.signedIn) {
    items.push(
      {
        id: 'setting:account',
        kind: 'setting',
        category: 'settings',
        title: 'Account settings',
        subtitle: 'Username, password, groups, and session',
        icon: 'user',
        keywords: 'account user profile username password sign out security settings',
        score: 0,
        action: { kind: 'settings', tab: 'account' },
      },
      {
        id: 'setting:appearance',
        kind: 'setting',
        category: 'settings',
        title: 'Appearance & themes',
        subtitle: 'Select installed themes and visual preferences',
        icon: 'palette',
        keywords: 'theme appearance style colors dark light mode settings',
        score: 0,
        action: {
          kind: 'settings',
          tab: 'appearance',
          appearance: { tab: 'themes' },
        },
      },
      {
        id: 'setting:customize-theme',
        kind: 'setting',
        category: 'settings',
        title: 'Customize theme',
        subtitle: 'Edit custom theme colors, typography, and layout tokens',
        icon: 'palette',
        keywords: 'custom theme editor palette fonts css tokens appearance',
        score: 0,
        action: {
          kind: 'settings',
          tab: 'appearance',
          appearance: { tab: 'customize' },
        },
      },
      {
        id: 'setting:offline',
        kind: 'setting',
        category: 'settings',
        title: 'Offline storage',
        subtitle: 'Manage cached pages, pinned offline copies, and device quota',
        icon: 'offline',
        keywords: 'offline cache storage sync local device quota limit pages',
        score: 0,
        action: { kind: 'settings', tab: 'offline' },
      },
      {
        id: 'setting:trash',
        kind: 'setting',
        category: 'settings',
        title: 'Trash',
        subtitle: 'View and restore recently deleted pages',
        icon: 'trash',
        keywords: 'trash deleted bin restore pages',
        score: 0,
        action: { kind: 'trash' },
      },
    )

    if (options.hasProfile) {
      items.push({
        id: 'setting:profile',
        kind: 'setting',
        category: 'settings',
        title: 'My profile',
        subtitle: 'Profile details, recent activity, mentions, and comments',
        icon: 'user',
        keywords: 'profile avatar activity mentions comments account',
        score: 0,
        action: { kind: 'profile' },
      })
    }

    if (options.isAdmin) {
      items.push(
        {
          id: 'setting:members',
          kind: 'setting',
          category: 'settings',
          title: 'Members & invitations',
          subtitle: 'Manage workspace users, groups, and invite links',
          icon: 'share',
          keywords: 'users members groups invitations roles permissions admin',
          score: 0,
          action: { kind: 'settings', tab: 'users' },
        },
        {
          id: 'setting:plugins',
          kind: 'setting',
          category: 'settings',
          title: 'Extensions & plugins',
          subtitle: 'Manage installed workspace plugins and automations',
          icon: 'plugin',
          keywords: 'plugins extensions addons integrations automations admin',
          score: 0,
          action: {
            kind: 'settings',
            tab: 'plugins',
            plugins: { tab: 'installed' },
          },
        },
        {
          id: 'setting:plugins-store',
          kind: 'setting',
          category: 'settings',
          title: 'Plugin store',
          subtitle: 'Browse and install extensions from configured repositories',
          icon: 'plugin',
          keywords: 'plugin extension store marketplace catalog install',
          score: 0,
          action: {
            kind: 'settings',
            tab: 'plugins',
            plugins: { tab: 'store' },
          },
        },
        {
          id: 'setting:themes-store',
          kind: 'setting',
          category: 'settings',
          title: 'Theme store',
          subtitle: 'Browse and install themes from configured repositories',
          icon: 'palette',
          keywords: 'theme store marketplace catalog install appearance',
          score: 0,
          action: {
            kind: 'settings',
            tab: 'appearance',
            appearance: { tab: 'store' },
          },
        },
        {
          id: 'setting:repositories',
          kind: 'setting',
          category: 'settings',
          title: 'Repositories',
          subtitle: 'Manage plugin and theme repository URLs',
          icon: 'settings',
          keywords:
            'repositories sources plugins themes extensions store index registry admin',
          score: 0,
          action: {
            kind: 'settings',
            tab: 'repositories',
          },
        },
      )
    }
  }

  items.push(
    {
      id: 'setting:color-scheme:light',
      kind: 'setting',
      category: 'settings',
      title: 'Switch to Light mode',
      subtitle: 'Color scheme preference',
      badge: options.activeThemePreference === 'light' ? 'Active' : undefined,
      icon: 'sun',
      keywords: 'light mode bright day color scheme theme appearance',
      score: 0,
      action: { kind: 'theme-preference', preference: 'light' },
    },
    {
      id: 'setting:color-scheme:dark',
      kind: 'setting',
      category: 'settings',
      title: 'Switch to Dark mode',
      subtitle: 'Color scheme preference',
      badge: options.activeThemePreference === 'dark' ? 'Active' : undefined,
      icon: 'moon',
      keywords: 'dark mode night color scheme theme appearance',
      score: 0,
      action: { kind: 'theme-preference', preference: 'dark' },
    },
    {
      id: 'setting:color-scheme:system',
      kind: 'setting',
      category: 'settings',
      title: 'Use System color scheme',
      subtitle: 'Match operating system light or dark appearance',
      badge: options.activeThemePreference === 'system' ? 'Active' : undefined,
      icon: 'settings',
      keywords: 'system auto default os color scheme theme appearance',
      score: 0,
      action: { kind: 'theme-preference', preference: 'system' },
    },
  )

  return items
}

interface SearchableExtensionsOptions {
  signedIn: boolean
  isAdmin: boolean
  installations: readonly SearchablePluginInstallation[]
  catalog: PluginCatalog | null
  store: readonly SearchablePluginStoreIndex[] | null
}

export function buildSearchableExtensions(
  options: SearchableExtensionsOptions,
): GlobalSearchItem[] {
  if (!options.signedIn || !options.isAdmin) return []
  const items: GlobalSearchItem[] = []
  const seenIds = new Set<string>()

  for (const installation of options.installations) {
    seenIds.add(installation.id)
    const statusBadge = installation.enabled
      ? 'Enabled'
      : installation.load_error ||
          installation.disabled_reason === 'load_failed'
        ? 'Error'
        : 'Disabled'
    items.push({
      id: `extension:installed:${installation.id}`,
      kind: 'extension',
      category: 'extensions',
      title: installation.name,
      subtitle:
        installation.summary ||
        `${installation.plugin_id} · v${installation.version}`,
      badge: statusBadge,
      icon: 'plugin',
      keywords: [
        installation.plugin_id,
        installation.version,
        installation.summary ?? '',
        ...(installation.capabilities ?? []),
        'plugin extension',
      ].join(' '),
      score: 0,
      action: {
        kind: 'settings',
        tab: 'plugins',
        plugins: { tab: 'installed', id: installation.id },
      },
    })
  }

  for (const plugin of options.catalog?.plugins ?? []) {
    if (seenIds.has(plugin.id)) continue
    seenIds.add(plugin.id)
    items.push({
      id: `extension:catalog:${plugin.id}`,
      kind: 'extension',
      category: 'extensions',
      title: plugin.name,
      subtitle:
        plugin.summary ||
        `${plugin.functions.length} functions · ${plugin.triggers.length} triggers`,
      badge: 'Enabled',
      icon: 'plugin',
      keywords: [
        plugin.id,
        plugin.summary ?? '',
        ...plugin.functions.map((fn) => fn.name),
        ...plugin.triggers.map((trigger) => trigger.name),
        'plugin extension',
      ].join(' '),
      score: 0,
      action: {
        kind: 'settings',
        tab: 'plugins',
        plugins: { tab: 'installed', id: plugin.id },
      },
    })
  }

  for (const index of options.store ?? []) {
    for (const plugin of index.plugins) {
      if (plugin.installed.length > 0) continue
      const key = `extension:store:${index.id}:${plugin.id}`
      if (seenIds.has(key)) continue
      seenIds.add(key)
      items.push({
        id: key,
        kind: 'extension',
        category: 'extensions',
        title: plugin.name,
        subtitle: plugin.summary || `Available in ${index.name || 'Store'}`,
        badge: 'Store',
        icon: 'plugin',
        keywords: [
          plugin.id,
          plugin.summary ?? '',
          plugin.publisher ?? '',
          index.name ?? '',
          'plugin extension store install',
        ].join(' '),
        score: 0,
        action: {
          kind: 'settings',
          tab: 'plugins',
          plugins: { tab: 'store' },
        },
      })
    }
  }

  return items
}

interface SearchableThemesOptions {
  signedIn: boolean
  isAdmin: boolean
  catalog: readonly CatalogTheme[]
  installations: readonly ThemeInstallation[]
  activeKey: string
  customThemeName: string | null
}

export function buildSearchableThemes(
  options: SearchableThemesOptions,
): GlobalSearchItem[] {
  if (!options.signedIn) return []
  const items: GlobalSearchItem[] = [
    {
      id: 'theme:default',
      kind: 'theme',
      category: 'themes',
      title: 'Default theme',
      subtitle: 'Built-in planrs appearance',
      badge: options.activeKey === 'default' ? 'Active' : 'Built-in',
      icon: 'palette',
      keywords: 'default builtin theme appearance light dark',
      score: 0,
      action: {
        kind: 'settings',
        tab: 'appearance',
        appearance: { tab: 'themes' },
      },
    },
    {
      id: 'theme:custom',
      kind: 'theme',
      category: 'themes',
      title: options.customThemeName || 'Custom theme',
      subtitle: options.customThemeName
        ? 'Your custom workspace theme'
        : 'Create and edit a custom theme',
      badge: options.activeKey === 'custom' ? 'Active' : 'Custom',
      icon: 'palette',
      keywords: 'custom theme personalize palette appearance',
      score: 0,
      action: {
        kind: 'settings',
        tab: 'appearance',
        appearance: { tab: 'customize' },
      },
    },
  ]

  const seen = new Set<string>()
  for (const theme of options.catalog) {
    seen.add(theme.id)
    items.push({
      id: `theme:catalog:${theme.id}`,
      kind: 'theme',
      category: 'themes',
      title: theme.name,
      subtitle:
        theme.summary ||
        theme.manifest.summary ||
        `Installed theme · v${theme.version}`,
      badge: options.activeKey === theme.id ? 'Active' : undefined,
      icon: 'palette',
      keywords: [
        theme.theme_id,
        theme.manifest.id,
        theme.publisher || theme.manifest.publisher || '',
        theme.summary || theme.manifest.summary || '',
        ...(theme.tags ?? theme.manifest.tags ?? []),
        theme.manifest.schemes,
        'theme appearance',
      ].join(' '),
      score: 0,
      action: {
        kind: 'settings',
        tab: 'appearance',
        appearance: options.isAdmin
          ? { tab: 'themes', id: theme.id }
          : { tab: 'themes' },
      },
    })
  }

  if (options.isAdmin) {
    for (const installation of options.installations) {
      if (seen.has(installation.id)) continue
      seen.add(installation.id)
      items.push({
        id: `theme:installed:${installation.id}`,
        kind: 'theme',
        category: 'themes',
        title: installation.name,
        subtitle:
          installation.summary ||
          `${installation.theme_id} · v${installation.version}`,
        badge: installation.enabled ? undefined : 'Disabled',
        icon: 'palette',
        keywords: [
          installation.theme_id,
          installation.summary ?? '',
          ...(installation.tags ?? []),
          installation.schemes,
          'theme appearance',
        ].join(' '),
        score: 0,
        action: {
          kind: 'settings',
          tab: 'appearance',
          appearance: { tab: 'themes', id: installation.id },
        },
      })
    }
  }

  return items
}

export function buildSearchableFolders(
  tree: readonly ResolvedFolder[],
): GlobalSearchItem[] {
  const items: GlobalSearchItem[] = []
  const visit = (nodes: readonly ResolvedFolder[], trail: string[]) => {
    for (const node of nodes) {
      const collection = isCollectionNode(node)
      items.push({
        id: `folder:${node.blockId}`,
        kind: collection ? 'collection' : 'folder',
        category: 'folders',
        title: node.name,
        subtitle:
          trail.length > 0
            ? trail.join(' / ')
            : collection
              ? 'Dynamic collection'
              : 'Workspace folder',
        badge: collection ? 'Collection' : undefined,
        icon: collection ? 'collection' : 'folder',
        keywords: [
          ...trail,
          collection ? 'collection filter dynamic view' : 'folder directory',
        ].join(' '),
        score: 0,
        action: { kind: 'folder', folder: node },
      })
      if (node.children.length > 0) {
        visit(node.children, [...trail, node.name])
      }
    }
  }
  visit(tree, [])
  return items
}

export function rankSearchItems(
  items: readonly GlobalSearchItem[],
  query: string,
  limit = 20,
): GlobalSearchItem[] {
  const trimmed = query.trim()
  if (trimmed === '') return items.slice(0, limit)
  const scored: GlobalSearchItem[] = []
  for (const item of items) {
    const score = fuzzyScore(
      trimmed,
      item.title,
      `${item.subtitle ?? ''} ${item.keywords ?? ''}`,
    )
    if (score === null) continue
    scored.push({ ...item, score })
  }
  scored.sort(
    (left, right) =>
      right.score - left.score || left.title.localeCompare(right.title),
  )
  return scored.slice(0, limit)
}
