import {
  tryDocumentId,
  tryFolderKey,
  tryUserId,
  tryUuid,
} from '@/lib/models/ids'
import type { DocumentId, FolderKey, UserId } from '@/lib/models/ids'
import { parseTableCellReferenceSection } from '@/lib/models/page/references'

export type SettingsTab =
  | 'account'
  | 'appearance'
  | 'users'
  | 'offline'
  | 'plugins'
  | 'repositories'

export const SETTINGS_TABS: readonly SettingsTab[] = [
  'account',
  'appearance',
  'users',
  'offline',
  'plugins',
  'repositories',
]

export type AppearanceSubTab = 'themes' | 'customize' | 'store'

interface ThemeInstallRoute {
  repositoryId: string
  themeId: string
  version: string
}

export type AppearanceRoute =
  | { tab: 'themes'; id?: string; update?: boolean }
  | { tab: 'customize' }
  | { tab: 'store'; install?: ThemeInstallRoute }


interface PluginInstallRoute {
  repositoryId: string
  pluginId: string
  version: string
}

export type PluginsRoute =
  | { tab: 'installed'; id?: string; settings?: boolean; update?: boolean }
  | { tab: 'store'; install?: PluginInstallRoute }

function isSettingsTab(value: string): value is SettingsTab {
  return (SETTINGS_TABS as readonly string[]).includes(value)
}

const MAX_MAP_ROUTE_DEPTH = 6

export type AutomationsRoute =
  | { view: 'list' }
  | { view: 'new'; mapPath?: readonly string[] }
  | { view: 'edit'; id: string; mapPath?: readonly string[] }

export type ShareTab = 'permissions' | 'graph'

export interface ShareRoute {
  tab: ShareTab
}

export interface AppRoute {
  folderKey: FolderKey | null
  collectionId?: string | null
  pageId: DocumentId | null
  focus: string | null
  snapshotId?: string | null
  profileId?: UserId | null
  inviteCode?: string | null
  settingsTab?: SettingsTab | null
  plugins?: PluginsRoute | null
  appearance?: AppearanceRoute | null
  automations?: AutomationsRoute | null
  share?: ShareRoute | null
  trash?: boolean
  notifications?: boolean
}

const STORAGE_KEY = 'planrs:route'

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function encodeFolderKey(key: FolderKey): string {
  return key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function decodeFolderKey(value: string): FolderKey | null {
  return tryFolderKey(
    value
      .split('/')
      .map((segment) => safeDecode(segment))
      .join('/'),
  )
}

export function parseRoute(hash: string): AppRoute | null {
  const raw = hash.replace(/^#/, '')
  if (raw === '' || raw === '/') {
    return { folderKey: null, pageId: null, focus: null }
  }
  if (raw.startsWith('/join/')) {
    const inviteCode = safeDecode(raw.slice('/join/'.length))
    return inviteCode
      ? { folderKey: null, pageId: null, focus: null, inviteCode }
      : null
  }
  if (raw === '/trash' || raw === '/trash/') {
    return { folderKey: null, pageId: null, focus: null, trash: true }
  }
  if (raw === '/notifications' || raw === '/notifications/') {
    return { folderKey: null, pageId: null, focus: null, notifications: true }
  }
  if (raw === '/settings' || raw.startsWith('/settings/')) {
    const rest = raw.slice('/settings'.length).replace(/^\//, '')
    if (rest === '') {
      return {
        folderKey: null,
        pageId: null,
        focus: null,
        settingsTab: 'account',
      }
    }
    const segments = rest.split('/')
    const first = safeDecode(segments[0])
    const normalized =
      first === 'members' ? 'users' : first === 'user' ? 'account' : first
    if (!isSettingsTab(normalized)) return null
    if (segments.length === 1) {
      return {
        folderKey: null,
        pageId: null,
        focus: null,
        settingsTab: normalized,
      }
    }
    if (normalized === 'appearance') {
      const sub = safeDecode(segments[1])
      if (segments.length === 2) {
        if (sub === 'themes' || sub === 'customize' || sub === 'store') {
          return {
            folderKey: null,
            pageId: null,
            focus: null,
            settingsTab: 'appearance',
            appearance: { tab: sub },
          }
        }
        return null
      }
      if (
        sub === 'store' &&
        segments.length === 6 &&
        safeDecode(segments[2]) === 'install'
      ) {
        const [, , , rawRepositoryId, rawThemeId, rawVersion] = segments
        if (rawRepositoryId === '' || rawThemeId === '' || rawVersion === '')
          return null
        const repositoryId = safeDecode(rawRepositoryId)
        const themeId = safeDecode(rawThemeId)
        const version = safeDecode(rawVersion)
        if (!repositoryId || !themeId || !version) return null
        return {
          folderKey: null,
          pageId: null,
          focus: null,
          settingsTab: 'appearance',
          appearance: {
            tab: 'store',
            install: { repositoryId, themeId, version },
          },
        }
      }
      const fourth = segments.length === 4 ? safeDecode(segments[3]) : null
      if (
        sub === 'installed' &&
        (segments.length === 3 ||
          (segments.length === 4 && fourth === 'update'))
      ) {
        const rawId = segments[2]
        if (rawId === '') return null
        const id = safeDecode(rawId)
        if (!id) return null
        return {
          folderKey: null,
          pageId: null,
          focus: null,
          settingsTab: 'appearance',
          appearance:
            fourth === 'update'
              ? { tab: 'themes', id, update: true }
              : { tab: 'themes', id },
        }
      }
      return null
    }
    if (normalized !== 'plugins') return null
    const sub = safeDecode(segments[1])
    if (segments.length === 2) {
      if (sub === 'installed' || sub === 'store') {
        return {
          folderKey: null,
          pageId: null,
          focus: null,
          settingsTab: 'plugins',
          plugins: { tab: sub },
        }
      }
      return null
    }
    if (
      sub === 'store' &&
      segments.length === 6 &&
      safeDecode(segments[2]) === 'install'
    ) {
      const [, , , rawRepositoryId, rawPluginId, rawVersion] = segments
      if (rawRepositoryId === '' || rawPluginId === '' || rawVersion === '')
        return null
      const repositoryId = safeDecode(rawRepositoryId)
      const pluginId = safeDecode(rawPluginId)
      const version = safeDecode(rawVersion)
      if (!repositoryId || !pluginId || !version) return null
      return {
        folderKey: null,
        pageId: null,
        focus: null,
        settingsTab: 'plugins',
        plugins: {
          tab: 'store',
          install: { repositoryId, pluginId, version },
        },
      }
    }
    const fourth = segments.length === 4 ? safeDecode(segments[3]) : null
    if (
      (segments.length === 3 ||
        (segments.length === 4 &&
          (fourth === 'settings' || fourth === 'update'))) &&
      sub === 'installed'
    ) {
      const rawId = segments[2]
      if (rawId === '') return null
      const id = safeDecode(rawId)
      if (!id) return null
      return {
        folderKey: null,
        pageId: null,
        focus: null,
        settingsTab: 'plugins',
        plugins:
          fourth === 'settings'
            ? { tab: 'installed', id, settings: true }
            : fourth === 'update'
              ? { tab: 'installed', id, update: true }
              : { tab: 'installed', id },
      }
    }
    return null
  }
  if (raw.startsWith('/u/')) {
    const profileId = tryUserId(safeDecode(raw.slice(3)))
    return profileId
      ? { folderKey: null, pageId: null, focus: null, profileId }
      : null
  }
  if (raw.startsWith('/c/')) {
    const rest = raw.slice(3)
    if (rest === '' || rest.includes('/')) return null
    const collectionId = tryUuid(safeDecode(rest))
    return collectionId
      ? { folderKey: null, collectionId, pageId: null, focus: null }
      : null
  }
  if (raw.startsWith('/p/')) {
    const page = parsePageAndFocus(raw.slice(3))
    return page.pageId
      ? {
          folderKey: null,
          pageId: page.pageId,
          focus: page.focus,
          ...page.extra,
        }
      : null
  }
  if (!raw.startsWith('/w/')) return null
  const rest = raw.slice(3)
  if (rest === '' || rest.includes('/p/')) return null
  const shareMarker = rest.indexOf(SHARE_SEGMENT)
  if (shareMarker >= 0) {
    const share = parseShareTail(rest.slice(shareMarker + SHARE_SEGMENT.length))
    if (!share) return null
    const folderKey = decodeFolderKey(rest.slice(0, shareMarker))
    return folderKey ? { folderKey, pageId: null, focus: null, share } : null
  }
  const folderKey = decodeFolderKey(rest)
  return folderKey ? { folderKey, pageId: null, focus: null } : null
}

const AUTOMATIONS = '/automations'
const SHARE_SEGMENT = '/share'
const BLOCK_SEGMENT = '/b/'
const SNAPSHOTS_SEGMENT = '/snapshots/'

function parseShareTail(tail: string): ShareRoute | null {
  if (tail === '' || tail === '/') return { tab: 'permissions' }
  if (tail === '/graph' || tail === '/graph/') return { tab: 'graph' }
  return null
}

function parsePageAndFocus(value: string): {
  pageId: DocumentId | null
  focus: string | null
  extra?: {
    automations?: AutomationsRoute
    snapshotId?: string
    share?: ShareRoute
  }
} {
  const shareMarker = value.indexOf(SHARE_SEGMENT)
  if (shareMarker >= 0) {
    const tail = value.slice(shareMarker + SHARE_SEGMENT.length)
    if (tail === '' || tail.startsWith('/')) {
      const share = parseShareTail(tail)
      if (!share) return { pageId: null, focus: null }
      const pageId = tryDocumentId(safeDecode(value.slice(0, shareMarker)))
      return pageId ? { pageId, focus: null, extra: { share } } : { pageId: null, focus: null }
    }
  }
  const snapshotMarker = value.indexOf(SNAPSHOTS_SEGMENT)
  if (snapshotMarker >= 0) {
    const pageId = tryDocumentId(safeDecode(value.slice(0, snapshotMarker)))
    const tail = value.slice(snapshotMarker + SNAPSHOTS_SEGMENT.length)
    if (!pageId || tail === '' || tail.includes('/')) {
      return { pageId: null, focus: null }
    }
    const snapshotId = safeDecode(tail)
    if (!/^\d+$/.test(snapshotId)) return { pageId: null, focus: null }
    return { pageId, focus: null, extra: { snapshotId } }
  }
  const marker = value.indexOf(AUTOMATIONS)
  if (marker >= 0) {
    const rest = value.slice(marker + AUTOMATIONS.length)
    if (rest === '' || rest.startsWith('/')) {
      const pageId = tryDocumentId(safeDecode(value.slice(0, marker)))
      const raw = rest.slice(1)
      if (raw === '') {
        return { pageId, focus: null, extra: { automations: { view: 'list' } } }
      }
      const segments = raw.split('/')
      if (segments.length === 1) {
        const id = safeDecode(segments[0])
        if (!id) return { pageId: null, focus: null }
        const automations: AutomationsRoute =
          segments[0] === 'new' ? { view: 'new' } : { view: 'edit', id }
        return { pageId, focus: null, extra: { automations } }
      }
      if (segments.length >= 3 && segments[1] === 'map') {
        const rawMapSegments = segments.slice(2)
        if (rawMapSegments.length > MAX_MAP_ROUTE_DEPTH) {
          return { pageId: null, focus: null }
        }
        const mapPath: string[] = []
        const seen = new Set<string>()
        for (const seg of rawMapSegments) {
          if (seg === '') return { pageId: null, focus: null }
          const decoded = safeDecode(seg)
          if (!decoded || seen.has(decoded)) {
            return { pageId: null, focus: null }
          }
          seen.add(decoded)
          mapPath.push(decoded)
        }
        if (segments[0] === 'new') {
          return {
            pageId,
            focus: null,
            extra: { automations: { view: 'new', mapPath } },
          }
        }
        const id = safeDecode(segments[0])
        if (!id) return { pageId: null, focus: null }
        return {
          pageId,
          focus: null,
          extra: { automations: { view: 'edit', id, mapPath } },
        }
      }
      return { pageId: null, focus: null }
    }
  }
  const blockMarker = value.indexOf(BLOCK_SEGMENT)
  if (blockMarker >= 0) {
    const pageId = tryDocumentId(safeDecode(value.slice(0, blockMarker)))
    const tail = value.slice(blockMarker + BLOCK_SEGMENT.length)
    if (!pageId || tail.includes('/')) return { pageId: null, focus: null }
    const blockId = tryUuid(safeDecode(tail))
    return blockId ? { pageId, focus: blockId } : { pageId: null, focus: null }
  }
  if (value.includes('/')) return { pageId: null, focus: null }
  return { pageId: tryDocumentId(safeDecode(value)), focus: null }
}

export function profileRouteHash(userId: UserId): string {
  return `#/u/${encodeURIComponent(userId)}`
}

export function trashRouteHash(): string {
  return '#/trash'
}

export function notificationsRouteHash(): string {
  return '#/notifications'
}

export function settingsRouteHash(
  tab: SettingsTab,
  plugins?: PluginsRoute | null,
  appearance?: AppearanceRoute | null,
): string {
  if (tab === 'appearance' && appearance) {
    if (appearance.tab === 'themes') {
      if (!appearance.id) return '#/settings/appearance'
      const base = `#/settings/appearance/installed/${encodeURIComponent(appearance.id)}`
      return appearance.update ? `${base}/update` : base
    }
    if (appearance.tab === 'store' && appearance.install) {
      const { repositoryId, themeId, version } = appearance.install
      return `#/settings/appearance/store/install/${encodeURIComponent(repositoryId)}/${encodeURIComponent(themeId)}/${encodeURIComponent(version)}`
    }
    return `#/settings/appearance/${appearance.tab}`
  }
  if (tab === 'plugins' && plugins) {
    if (plugins.tab === 'installed') {
      if (!plugins.id) return '#/settings/plugins'
      const base = `#/settings/plugins/installed/${encodeURIComponent(plugins.id)}`
      if (plugins.update) return `${base}/update`
      return plugins.settings ? `${base}/settings` : base
    }
    if (plugins.tab === 'store' && plugins.install) {
      const { repositoryId, pluginId, version } = plugins.install
      return `#/settings/plugins/store/install/${encodeURIComponent(repositoryId)}/${encodeURIComponent(pluginId)}/${encodeURIComponent(version)}`
    }
    return `#/settings/plugins/${plugins.tab}`
  }
  return `#/settings/${tab}`
}

export function invitationRouteHash(code: string): string {
  return `#/join/${encodeURIComponent(code)}`
}

export function invitationLink(code: string, origin: string): string {
  return `${origin.replace(/\/$/, '')}/${invitationRouteHash(code)}`
}

function collectionRouteHash(collectionId: string): string {
  return `#/c/${encodeURIComponent(collectionId)}`
}

export function routeHash(
  folderKey: FolderKey | null,
  pageId: DocumentId | null,
  focus: string | null = null,
  automations: AutomationsRoute | null = null,
  collectionId: string | null = null,
  snapshotId: string | null = null,
  share: ShareRoute | null = null,
): string {
  if (pageId) {
    if (snapshotId) {
      return `#/p/${encodeURIComponent(pageId)}/snapshots/${encodeURIComponent(snapshotId)}`
    }
    if (automations) {
      return `#/p/${encodeURIComponent(pageId)}${automationsSuffix(automations)}`
    }
    if (share) {
      return `#/p/${encodeURIComponent(pageId)}${shareSuffix(share)}`
    }
    const blockId =
      tryUuid(focus) ?? parseTableCellReferenceSection(focus)?.rowId ?? null
    return blockId
      ? `#/p/${encodeURIComponent(pageId)}/b/${encodeURIComponent(blockId)}`
      : `#/p/${encodeURIComponent(pageId)}`
  }
  if (collectionId) return collectionRouteHash(collectionId)
  if (folderKey) {
    const base = `#/w/${encodeFolderKey(folderKey)}`
    return share ? `${base}${shareSuffix(share)}` : base
  }
  return '#/'
}

function shareSuffix(route: ShareRoute): string {
  return route.tab === 'graph' ? `${SHARE_SEGMENT}/graph` : SHARE_SEGMENT
}

function automationsSuffix(route: AutomationsRoute): string {
  if (route.view === 'list') return AUTOMATIONS
  const base =
    route.view === 'new'
      ? `${AUTOMATIONS}/new`
      : `${AUTOMATIONS}/${encodeURIComponent(route.id)}`
  if (route.mapPath && route.mapPath.length > 0) {
    const encodedMap = route.mapPath
      .slice(0, MAX_MAP_ROUTE_DEPTH)
      .map((nodeId) => encodeURIComponent(nodeId))
      .join('/')
    return `${base}/map/${encodedMap}`
  }
  return base
}

export function cacheRoute(hash: string): void {
  try {
    const parsed = parseRoute(hash)
    const stored =
      (parsed?.automations || parsed?.snapshotId || parsed?.share) &&
      parsed.pageId
        ? routeHash(null, parsed.pageId, null)
        : parsed?.share && parsed.folderKey
          ? routeHash(parsed.folderKey, null)
          : parsed?.pageId
            ? routeHash(null, parsed.pageId, parsed.focus)
            : parsed
              ? hash
              : hash
                  .replace(/\/automations(\/.*)?$/, '')
                  .replace(/\/snapshots(\/.*)?$/, '')
                  .replace(/\/share(\/.*)?$/, '')
    localStorage.setItem(STORAGE_KEY, stored)
  } catch {}
}

export function readCachedRoute(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

export function tabTitle(place: string | null | undefined): string {
  const label = place?.trim()
  return label ? `${label} · planrs` : 'planrs'
}
