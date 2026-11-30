/**
 * Hash routes keep deep links on the static app shell, so a refresh works
 * without server-side rewrites and without a network connection.
 *
 * Canonical shapes:
 *   #/                                  no folder or page selected
 *   #/w/<folder-key>                    folder selected
 *   #/w/<folder-key>/p/<page-id>        folder and page selected
 *   #/p/<page-id>                       page selected without a folder key
 *   .../p/<page-id>/s/<section-key>       the focused page section
 *   #/join/<invitation-code>            redeem an invitation link
 *   #/settings/<tab>                    settings page (user|users|offline)
 */
import { tryDocumentId, tryFolderKey, tryUserId } from '@/lib/models/ids'
import type { DocumentId, FolderKey, UserId } from '@/lib/models/ids'

export type SettingsTab = 'user' | 'users' | 'offline'

export const SETTINGS_TABS: readonly SettingsTab[] = [
  'user',
  'users',
  'offline',
]

function isSettingsTab(value: string): value is SettingsTab {
  return (SETTINGS_TABS as readonly string[]).includes(value)
}

export interface AppRoute {
  folderKey: FolderKey | null
  pageId: DocumentId | null
  focus: string | null
  profileId?: UserId | null
  inviteCode?: string | null
  settingsTab?: SettingsTab | null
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
    const tab = safeDecode(raw.slice('/settings'.length)).replace(/^\//, '')
    const normalized = tab === '' ? 'user' : tab === 'members' ? 'users' : tab
    return isSettingsTab(normalized)
      ? {
          folderKey: null,
          pageId: null,
          focus: null,
          settingsTab: normalized,
        }
      : null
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
      ? { folderKey: null, pageId: page.pageId, focus: page.focus }
      : null
  }
  if (!raw.startsWith('/w/')) return null
  const rest = raw.slice(3)
  if (rest === '') return null
  const pageMarker = rest.lastIndexOf('/p/')
  if (pageMarker >= 0) {
    const folderKey = decodeFolderKey(rest.slice(0, pageMarker))
    const page = parsePageAndFocus(rest.slice(pageMarker + 3))
    if (!folderKey || !page.pageId) return null
    return { folderKey, pageId: page.pageId, focus: page.focus }
  }
  const folderKey = decodeFolderKey(rest)
  return folderKey
    ? { folderKey, pageId: null, focus: null }
    : null
}

function parsePageAndFocus(value: string): {
  pageId: DocumentId | null
  focus: string | null
} {
  const focusMarker = Math.max(
    value.lastIndexOf('/s/'),
    value.lastIndexOf('/f/'),
  )
  if (focusMarker >= 0) {
    const pageId = tryDocumentId(safeDecode(value.slice(0, focusMarker)))
    const focus = safeDecode(value.slice(focusMarker + 3))
    return { pageId, focus: focus || null }
  }
  return { pageId: tryDocumentId(safeDecode(value)), focus: null }
}

export function profileRouteHash(userId: UserId): string {
  return `#/u/${encodeURIComponent(userId)}`
}

export function settingsRouteHash(tab: SettingsTab): string {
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
): string {
  const focusSuffix =
    pageId && focus ? `/s/${encodeURIComponent(focus)}` : ''
  if (folderKey && pageId) {
    return `#/w/${encodeFolderKey(folderKey)}/p/${encodeURIComponent(pageId)}${focusSuffix}`
  }
  if (pageId) {
    return `#/p/${encodeURIComponent(pageId)}${focusSuffix}`
  }
  if (folderKey) return `#/w/${encodeFolderKey(folderKey)}`
  return '#/'
}

export function cacheRoute(hash: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, hash)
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
