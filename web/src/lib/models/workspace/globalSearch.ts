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

const MAX_TOKENS = 8

function tokenizeSearchQuery(raw: string): string[] {
  const seen = new Set<string>()
  const tokens: string[] = []
  for (const part of raw.trim().toLowerCase().split(/\s+/)) {
    if (!part || seen.has(part)) continue
    seen.add(part)
    tokens.push(part)
    if (tokens.length >= MAX_TOKENS) break
  }
  return tokens
}

function maxFuzzyDistance(charLen: number): number {
  if (charLen >= 7) return 2
  if (charLen >= 4) return 1
  return 0
}

function boundedOsaDistance(
  left: string,
  right: string,
  maxDistance: number,
): number | null {
  const a = [...left]
  const b = [...right]
  const n = a.length
  const m = b.length
  if (Math.abs(n - m) > maxDistance) return null
  if (n === 0) return m <= maxDistance ? m : null
  if (m === 0) return n <= maxDistance ? n : null

  const inf = maxDistance + 1
  let prevPrev = new Array<number>(m + 1).fill(inf)
  let prev = Array.from({ length: m + 1 }, (_, index) => index)
  let curr = new Array<number>(m + 1).fill(inf)

  for (let i = 1; i <= n; i += 1) {
    curr.fill(inf)
    const from = Math.max(1, i - maxDistance)
    const to = Math.min(m, i + maxDistance)
    if (i <= maxDistance) curr[0] = i
    let rowMin = curr[0]
    for (let j = from; j <= to; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let best = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
      if (
        i > 1 &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        best = Math.min(best, prevPrev[j - 2] + 1)
      }
      curr[j] = best
      if (best < rowMin) rowMin = best
    }
    if (rowMin > maxDistance) return null
    ;[prevPrev, prev, curr] = [prev, curr, prevPrev]
  }

  return prev[m] <= maxDistance ? prev[m] : null
}

function isOrderedSubsequence(needle: string, haystack: string): boolean {
  let cursor = 0
  for (const ch of needle) {
    const found = haystack.indexOf(ch, cursor)
    if (found < 0) return false
    cursor = found + 1
  }
  return true
}

function splitWords(text: string): string[] {
  return text.split(/[^a-z0-9\p{L}\p{N}]+/iu).filter(Boolean)
}

function scoreTokenInField(
  token: string,
  fieldLower: string,
  words: readonly string[],
  allowSubsequence: boolean,
): number | null {
  if (!fieldLower) return null
  if (fieldLower === token) return 120
  if (fieldLower.startsWith(token)) return 100
  for (const word of words) {
    if (word === token) return 95
    if (word.startsWith(token)) return 85
  }
  if (fieldLower.includes(token)) return 70
  const maxDist = maxFuzzyDistance([...token].length)
  if (maxDist > 0) {
    let bestDist: number | null = null
    for (const word of words) {
      const dist = boundedOsaDistance(token, word, maxDist)
      if (dist !== null && (bestDist === null || dist < bestDist)) {
        bestDist = dist
      }
      if (bestDist === 1) break
    }
    if (bestDist !== null) {
      return bestDist === 1 ? 52 : 36
    }
  }
  if (allowSubsequence && [...token].length >= 3) {
    if (isOrderedSubsequence(token, fieldLower)) return 26
  }
  return null
}

export function fuzzyScore(
  query: string,
  title: string,
  extra = '',
): number | null {
  const tokens = tokenizeSearchQuery(query)
  if (tokens.length === 0) return 0
  const titleLower = title.toLowerCase()
  const extraLower = extra.toLowerCase()
  const titleWords = splitWords(titleLower)
  const extraWords = splitWords(extraLower)

  let total = 0
  for (const token of tokens) {
    const titleScore = scoreTokenInField(token, titleLower, titleWords, true)
    const extraScore = scoreTokenInField(token, extraLower, extraWords, false)
    if (titleScore === null && extraScore === null) return null
    total += (titleScore ?? 0) * 3 + (extraScore ?? 0)
  }

  const trimmed = query.trim().toLowerCase()
  if (titleLower === trimmed) total += 180
  else if (titleLower.startsWith(trimmed)) total += 110
  else if (titleLower.includes(trimmed)) total += 60

  return total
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
  const parts = tokenizeSearchQuery(query)
  const extra = new Set<string>()
  const knownGroups = new Set<string>(['member'])
  for (const group of groups) {
    const name = group.name.trim().toLowerCase()
    if (name) knownGroups.add(name)
  }
  for (const user of users) {
    for (const group of user.groups ?? []) {
      const name = group.trim().toLowerCase()
      if (name) knownGroups.add(name)
    }
  }
  const addUserHighlights = (user: HighlightUser) => {
    const username = user.username.trim().toLowerCase()
    if (username) extra.add(`@${username}`)
    extra.add('@member')
    for (const group of user.groups ?? []) {
      const name = group.trim().toLowerCase()
      if (name) extra.add(`@${name}`)
    }
  }
  for (const part of parts) {
    if (part.startsWith('@') && part.length > 1) {
      const term = part
        .slice(1)
        .replace(/[^a-z0-9\p{L}\p{N}_:-]+$/iu, '')
      if (!term) continue
      if (term.startsWith('u:')) {
        const uid = term.slice(2)
        const user = users.find((u) => u.id.toLowerCase() === uid)
        if (user) addUserHighlights(user)
        continue
      }
      if (term.startsWith('g:')) {
        const name = term.slice(2) === 'all' ? 'member' : term.slice(2)
        if (name) extra.add(`@${name}`)
        continue
      }
      if (term === 'me' && currentUserId) {
        const me = users.find(
          (u) => u.id.toLowerCase() === currentUserId.toLowerCase(),
        )
        if (me) addUserHighlights(me)
      }
      if (term === 'all') {
        extra.add('@member')
      }
      for (const user of users) {
        const fields = [
          user.username,
          user.first_name ?? '',
          user.last_name ?? '',
          `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim(),
        ]
          .map((f) => f.trim().toLowerCase())
          .filter(Boolean)
        const matched =
          user.id.toLowerCase() === term ||
          fields.some(
            (field) => field === term || (term.length >= 2 && field.includes(term)),
          )
        if (matched) addUserHighlights(user)
      }
      for (const group of knownGroups) {
        if (
          group === term ||
          (term.length >= 2 && group.includes(term)) ||
          (group === 'member' && term.length >= 2 && 'all'.startsWith(term))
        ) {
          extra.add(`@${group}`)
        }
      }
    } else if (part.startsWith('#') && part.length > 1) {
      const term = part
        .slice(1)
        .replace(/[^a-z0-9\p{L}\p{N}_:-]+$/iu, '')
      if (!term) continue
      const explicitId = term.startsWith('d:') ? term.slice(2) : term
      const exactDoc = docs.find((d) => d.id.toLowerCase() === explicitId)
      if (exactDoc && exactDoc.title.trim()) {
        extra.add(`#${exactDoc.title.trim().toLowerCase()}`)
        continue
      }
      for (const doc of docs) {
        const titleLower = doc.title.trim().toLowerCase()
        if (!titleLower) continue
        if (titleLower.includes(term)) {
          extra.add(`#${titleLower}`)
        }
      }
    }
  }
  return [...extra]
}

export function highlightQuerySegments(
  text: string,
  query: string,
  extraTerms: readonly string[] = [],
): HighlightSegment[] {
  if (!text) return []
  const baseTokens = tokenizeSearchQuery(query).filter(
    (token, _, list) => list.length === 1 || token.length >= 2,
  )
  const combined = new Set<string>(baseTokens)
  for (const term of extraTerms) {
    const normalized = term.trim().toLowerCase()
    if (normalized.length >= 2) combined.add(normalized)
  }
  const tokens = [...combined].toSorted(
    (left, right) => right.length - left.length,
  )
  if (tokens.length === 0) return [{ text, match: false }]

  const lower = text.toLowerCase()
  const ranges: Array<[number, number]> = []

  for (const token of tokens) {
    let matchedLiteral = false
    let pos = 0
    while (pos < lower.length) {
      const idx = lower.indexOf(token, pos)
      if (idx < 0) break
      matchedLiteral = true
      ranges.push([idx, idx + token.length])
      pos = idx + Math.max(1, token.length)
    }
    if (!matchedLiteral) {
      const maxDist = maxFuzzyDistance([...token].length)
      if (maxDist > 0) {
        const wordRegex = /[a-z0-9\p{L}\p{N}]+/giu
        let bestRange: [number, number] | null = null
        let bestDist = maxDist + 1
        for (const match of text.matchAll(wordRegex)) {
          const word = match[0].toLowerCase()
          const dist = boundedOsaDistance(token, word, maxDist)
          if (dist !== null && dist < bestDist) {
            bestDist = dist
            bestRange = [match.index, match.index + match[0].length]
            if (dist === 1) break
          }
        }
        if (bestRange) ranges.push(bestRange)
      }
    }
  }

  if (ranges.length === 0) return [{ text, match: false }]
  ranges.sort((left, right) => left[0] - right[0] || right[1] - left[1])
  const merged: Array<[number, number]> = []
  for (const [start, end] of ranges) {
    const prev = merged.at(-1)
    if (!prev || start > prev[1]) {
      merged.push([start, end])
    } else if (end > prev[1]) {
      prev[1] = end
    }
  }

  const segments: HighlightSegment[] = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), match: false })
    }
    segments.push({ text: text.slice(start, end), match: true })
    cursor = end
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false })
  }
  return segments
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
          subtitle: 'Browse and install extensions from configured sources',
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
          id: 'setting:plugins-sources',
          kind: 'setting',
          category: 'settings',
          title: 'Plugin sources',
          subtitle: 'Configure extension store index URLs',
          icon: 'plugin',
          keywords: 'plugin extension sources repositories index registry',
          score: 0,
          action: {
            kind: 'settings',
            tab: 'plugins',
            plugins: { tab: 'sources' },
          },
        },
        {
          id: 'setting:themes-store',
          kind: 'setting',
          category: 'settings',
          title: 'Theme store',
          subtitle: 'Browse and install themes from configured sources',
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
          id: 'setting:themes-sources',
          kind: 'setting',
          category: 'settings',
          title: 'Theme sources',
          subtitle: 'Configure theme store index URLs',
          icon: 'palette',
          keywords: 'theme sources repositories index registry appearance',
          score: 0,
          action: {
            kind: 'settings',
            tab: 'appearance',
            appearance: { tab: 'sources' },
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
