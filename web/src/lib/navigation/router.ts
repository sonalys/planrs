/**
 * Hash routes keep deep links on the static app shell, so a refresh works
 * without server-side rewrites and without a network connection.
 *
 * Canonical shapes (DR-0097, FR-NAV-015, FR-NAV-016):
 *   #/                                  no folder or page selected
 *   #/w/<folder-key>                    folder selected (no open page)
 *   #/p/<page-id>                       page selected (folder resolved from tree)
 *   #/p/<page-id>/<block-id>            single deepest block UUID on the page
 *   #/join/<invitation-code>            redeem an invitation link
 *   #/p/<page-id>/automations                     the page's automations
 *   #/p/<page-id>/automations/new                 a new automation of the page
 *   #/p/<page-id>/automations/new/map/<n1>[/…]    nested Map List in a new automation
 *   #/p/<page-id>/automations/<id>                one automation of the page
 *   #/p/<page-id>/automations/<id>/map/<n1>[/…]   nested Map List in an automation
 *   #/settings/<tab>                                              settings page (user|users|offline|plugins)
 *   #/settings/plugins/store                                      plugins Store tab (FR-NAV-012)
 *   #/settings/plugins/store/install/<index-id>/<plugin-id>/<ver> plugin install screen (FR-NAV-013)
 *   #/settings/plugins/sources                                    plugins Sources tab (FR-NAV-012)
 *   #/settings/plugins/installed/<id>                             installed plugin detail view (FR-NAV-012, DR-0095)
 *   #/settings/plugins/installed/<id>/settings                    installed plugin detail with settings open (FR-NAV-012)
 *   #/settings/plugins/installed/<id>/update                      installed plugin update review screen (FR-NAV-013)
 *
 * Legacy shapes (`#/w/<folder-key>/p/<page-id>…`, `…/s/<focus>`, `…/f/<focus>`)
 * remain parseable and normalize in place to the canonical shape (FR-NAV-017).
 */
import {
  tryDocumentId,
  tryFolderKey,
  tryUserId,
  tryUuid,
} from '@/lib/models/ids'
import type { DocumentId, FolderKey, UserId } from '@/lib/models/ids'

export type SettingsTab = 'user' | 'users' | 'offline' | 'plugins'

export const SETTINGS_TABS: readonly SettingsTab[] = [
  'user',
  'users',
  'offline',
  'plugins',
]

export type PluginsSubTab = 'installed' | 'store' | 'sources'

/** Target for the full-page plugin install screen (FR-NAV-013). */
interface PluginInstallRoute {
  indexId: string
  pluginId: string
  version: string
}

/** Sub-route inside Settings -> Plugins (FR-NAV-012, FR-NAV-013, DR-0095). */
export type PluginsRoute =
  | { tab: 'installed'; id?: string; settings?: boolean; update?: boolean }
  | { tab: 'store'; install?: PluginInstallRoute }
  | { tab: 'sources' }

function isSettingsTab(value: string): value is SettingsTab {
  return (SETTINGS_TABS as readonly string[]).includes(value)
}

/** Maximum nested `Map List` segments in an automation deep path (FR-NAV-010). */
const MAX_MAP_ROUTE_DEPTH = 6

/** What the automations page of a page shows (FR-NAV-007, FR-NAV-010). */
export type AutomationsRoute =
  | { view: 'list' }
  | { view: 'new'; mapPath?: readonly string[] }
  | { view: 'edit'; id: string; mapPath?: readonly string[] }

export interface AppRoute {
  folderKey: FolderKey | null
  pageId: DocumentId | null
  focus: string | null
  profileId?: UserId | null
  inviteCode?: string | null
  settingsTab?: SettingsTab | null
  plugins?: PluginsRoute | null
  automations?: AutomationsRoute | null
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
  if (raw === '/settings' || raw.startsWith('/settings/')) {
    const rest = raw.slice('/settings'.length).replace(/^\//, '')
    if (rest === '') {
      return {
        folderKey: null,
        pageId: null,
        focus: null,
        settingsTab: 'user',
      }
    }
    // Split before decoding so an encoded `/` in a plugin segment stays one segment.
    const segments = rest.split('/')
    const first = safeDecode(segments[0])
    const normalized = first === 'members' ? 'users' : first
    if (!isSettingsTab(normalized)) return null
    if (segments.length === 1) {
      return {
        folderKey: null,
        pageId: null,
        focus: null,
        settingsTab: normalized,
      }
    }
    if (normalized !== 'plugins') return null
    const sub = safeDecode(segments[1])
    if (segments.length === 2) {
      if (sub === 'installed' || sub === 'store' || sub === 'sources') {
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
    if (sub === 'store' && segments.length === 6 && safeDecode(segments[2]) === 'install') {
      const [, , , rawIndexId, rawPluginId, rawVersion] = segments
      if (rawIndexId === '' || rawPluginId === '' || rawVersion === '') return null
      const indexId = safeDecode(rawIndexId)
      const pluginId = safeDecode(rawPluginId)
      const version = safeDecode(rawVersion)
      if (!indexId || !pluginId || !version) return null
      return {
        folderKey: null,
        pageId: null,
        focus: null,
        settingsTab: 'plugins',
        plugins: { tab: 'store', install: { indexId, pluginId, version } },
      }
    }
    const fourth = segments.length === 4 ? safeDecode(segments[3]) : null
    if (
      (segments.length === 3 ||
        (segments.length === 4 && (fourth === 'settings' || fourth === 'update'))) &&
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
  if (raw.startsWith('/p/')) {
    const page = parsePageAndFocus(raw.slice(3))
    return page.pageId
      ? { folderKey: null, pageId: page.pageId, focus: page.focus, ...page.extra }
      : null
  }
  if (!raw.startsWith('/w/')) return null
  const rest = raw.slice(3)
  if (rest === '') return null
  const pageMarker = rest.lastIndexOf('/p/')
  if (pageMarker >= 0) {
    // FR-NAV-017: legacy `#/w/<folder-key>/p/<page-id>…` maps onto the flat
    // page route (folder is resolved from the workspace tree on open).
    const folderKey = decodeFolderKey(rest.slice(0, pageMarker))
    const page = parsePageAndFocus(rest.slice(pageMarker + 3))
    if (!folderKey || !page.pageId) return null
    return {
      folderKey: null,
      pageId: page.pageId,
      focus: page.focus,
      ...page.extra,
    }
  }
  const folderKey = decodeFolderKey(rest)
  return folderKey
    ? { folderKey, pageId: null, focus: null }
    : null
}

const AUTOMATIONS = '/automations'

/**
 * FR-NAV-017: extract the single target block UUID from a legacy `/s/<focus>`
 * or `/f/<focus>` payload (`canvas:<board>|<obj1>,…`, `cell:<row>|<col>`,
 * `toc:<block>:<index>`, `checklist:<entry>`, or a bare block UUID).
 */
function parseLegacyFocusBlockId(raw: string): string | null {
  if (!raw || raw === 'title') return null
  const direct = tryUuid(raw)
  if (direct) return direct
  if (raw.startsWith('canvas:')) {
    const body = raw.slice('canvas:'.length)
    const pipe = body.indexOf('|')
    if (pipe < 0) return tryUuid(body)
    const boardId = tryUuid(body.slice(0, pipe))
    const objects = body.slice(pipe + 1).split(',')
    for (const candidate of objects) {
      const id = tryUuid(candidate)
      if (id) return id
    }
    return boardId
  }
  if (raw.startsWith('cell:')) {
    const body = raw.slice('cell:'.length)
    const pipe = body.indexOf('|')
    return pipe > 0 ? tryUuid(body.slice(0, pipe)) : null
  }
  if (raw.startsWith('toc:')) {
    const body = raw.slice('toc:'.length)
    const colon = body.lastIndexOf(':')
    return colon > 0 ? tryUuid(body.slice(0, colon)) : tryUuid(body)
  }
  if (raw.startsWith('checklist:')) {
    return tryUuid(raw.slice('checklist:'.length))
  }
  return null
}

function parsePageAndFocus(value: string): {
  pageId: DocumentId | null
  focus: string | null
  extra?: { automations: AutomationsRoute }
} {
  const focusMarker = Math.max(
    value.lastIndexOf('/s/'),
    value.lastIndexOf('/f/'),
  )
  // FR-NAV-007, FR-NAV-010: the page's automations, one of them, a new one,
  // or a nested Map List scope (`/map/<nodeId>[/<childId>…]`).
  const marker = value.indexOf(AUTOMATIONS)
  if (marker >= 0 && focusMarker < 0) {
    const rest = value.slice(marker + AUTOMATIONS.length)
    if (rest === '' || rest.startsWith('/')) {
      const pageId = tryDocumentId(safeDecode(value.slice(0, marker)))
      const raw = rest.slice(1)
      if (raw === '') {
        return { pageId, focus: null, extra: { automations: { view: 'list' } } }
      }
      // Split before decoding: an id holding an encoded `/` (`%2F`) stays one segment.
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
  if (focusMarker >= 0) {
    // FR-NAV-017: legacy `/s/<focus>` and `/f/<focus>` suffixes.
    const pageId = tryDocumentId(safeDecode(value.slice(0, focusMarker)))
    const legacy = safeDecode(value.slice(focusMarker + 3))
    return { pageId, focus: parseLegacyFocusBlockId(legacy) }
  }
  const slash = value.indexOf('/')
  if (slash >= 0) {
    // FR-NAV-016: canonical `#/p/<page-id>/<block-id>` holds a single UUID.
    const pageId = tryDocumentId(safeDecode(value.slice(0, slash)))
    const tail = value.slice(slash + 1)
    if (!pageId || tail.includes('/')) return { pageId: null, focus: null }
    const blockId = tryUuid(safeDecode(tail))
    return blockId ? { pageId, focus: blockId } : { pageId: null, focus: null }
  }
  return { pageId: tryDocumentId(safeDecode(value)), focus: null }
}

export function profileRouteHash(userId: UserId): string {
  return `#/u/${encodeURIComponent(userId)}`
}

export function settingsRouteHash(
  tab: SettingsTab,
  plugins?: PluginsRoute | null,
): string {
  if (tab === 'plugins' && plugins) {
    if (plugins.tab === 'installed') {
      if (!plugins.id) return '#/settings/plugins'
      const base = `#/settings/plugins/installed/${encodeURIComponent(plugins.id)}`
      if (plugins.update) return `${base}/update`
      return plugins.settings ? `${base}/settings` : base
    }
    if (plugins.tab === 'store' && plugins.install) {
      const { indexId, pluginId, version } = plugins.install
      return `#/settings/plugins/store/install/${encodeURIComponent(indexId)}/${encodeURIComponent(pluginId)}/${encodeURIComponent(version)}`
    }
    return `#/settings/plugins/${plugins.tab}`
  }
  return `#/settings/${tab}`
}

/** Invitation codes travel URL-encoded so links survive copy/paste intact. */
export function invitationRouteHash(code: string): string {
  return `#/join/${encodeURIComponent(code)}`
}

export function invitationLink(code: string, origin: string): string {
  return `${origin.replace(/\/$/, '')}/${invitationRouteHash(code)}`
}

export function routeHash(
  folderKey: FolderKey | null,
  pageId: DocumentId | null,
  focus: string | null = null,
  automations: AutomationsRoute | null = null,
): string {
  // FR-NAV-015, FR-NAV-016: page routes omit `/w/<folder-key>` and encode at
  // most a single block UUID (`#/p/<page-id>/<block-id>`) or automations path.
  if (pageId) {
    if (automations) {
      return `#/p/${encodeURIComponent(pageId)}${automationsSuffix(automations)}`
    }
    const blockId = tryUuid(focus)
    return blockId
      ? `#/p/${encodeURIComponent(pageId)}/${encodeURIComponent(blockId)}`
      : `#/p/${encodeURIComponent(pageId)}`
  }
  if (folderKey) return `#/w/${encodeFolderKey(folderKey)}`
  return '#/'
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

/**
 * Keeps the route the app opens at next time. A page's automations (and any
 * nested Map List deep path) are not a place to start: their page is kept
 * instead, as Settings is not kept (`FR-NAV-007`, `FR-NAV-010`).
 */
export function cacheRoute(hash: string): void {
  try {
    const parsed = parseRoute(hash)
    const stored =
      parsed?.automations && parsed.pageId
        ? routeHash(null, parsed.pageId, null)
        : parsed?.pageId
          ? routeHash(null, parsed.pageId, parsed.focus)
          : parsed
            ? hash
            : hash.replace(/\/automations(\/.*)?$/, '')
    localStorage.setItem(STORAGE_KEY, stored)
  } catch {
    // Private browsing or a full quota should not break navigation.
  }
}

export function readCachedRoute(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

/** Browser tab title for the place the app is showing. */
export function tabTitle(place: string | null | undefined): string {
  const label = place?.trim()
  return label ? `${label} · planrs` : 'planrs'
}
