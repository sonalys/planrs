import { tick } from 'svelte'
import { cacheJson, readCachedState } from '@/lib/api/offline'
import {
  findFolderByFilterKey,
  findFolderById,
  folderRouteKey,
  folderTrail,
  type ResolvedFolder,
} from '@/lib/models/workspace/folders'
import type { DocumentId, UserId } from '@/lib/models/ids'
import { LINK_UNAVAILABLE } from '@/lib/models/page/references'
import {
  type AppRoute,
  cacheRoute,
  parseRoute,
  profileRouteHash,
  readCachedRoute,
  routeHash,
  settingsRouteHash,
  tabTitle,
} from '@/lib/navigation/router'
import { copyTextFallback } from '@/lib/utils/clipboard'
import {
  canReadReference,
  createAccessControl,
  enterPublicMode,
} from './access.svelte'
import { authState, handleUnauthorized, loadInvitation } from './auth.svelte'
import { automationsRoute, showAutomations } from '@/lib/app/automations/automations.svelte'
import { checklistEntriesState } from '@/lib/app/page/checklistEntries.svelte'
import { connectionState, workspace } from './connection.svelte'
import { documentsState, pageTitle, userLabel } from './documents.svelte'
import { layoutState } from './layout.svelte'
import { noticesState, showNotice, showWarning } from './notices.svelte'
import { offlinePolicyFor } from './offline.svelte'
import {
  closeSelectedPage,
  connectDocument,
  pageDocumentState,
} from '@/lib/app/page/pageDocument.svelte'
import { pagePropertiesState, pagePropertyKey } from '@/lib/app/page/pageProperties.svelte'
import { isFocusKeyAllowed } from '@/lib/app/page/pageSections.svelte'
import { restoreFocusKey } from '@/lib/app/page/presence'
import { openSettings, settingsState } from '@/lib/app/workspace/settings.svelte'
import { sessionState } from './session.svelte'
import { tableCellsState } from '@/lib/app/page/tableCells.svelte'
import { tableColumnsState } from '@/lib/app/page/tableColumns.svelte'
import { pageSectionFocusKey } from '@/lib/app/page/viewSource.svelte'
import { workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'
import { leavePublicModeWithoutReturn } from '@/lib/app/workspace/workspaceLoad'
import { folderDocuments, workspaceTreeState } from '@/lib/app/workspace/workspaceTree.svelte'

const cachedRouteHash = readCachedRoute()

const parsedHashRoute = location.hash ? parseRoute(location.hash) : null

class RoutingState {
  selectedId = $state<DocumentId | null>(null)
  selectedFolderId = $state<string | null>(null)
  profileUserId = $state<UserId | null>(null)
  pendingRoute =
    parsedHashRoute ?? (cachedRouteHash ? parseRoute(cachedRouteHash) : null)
  /**
   * FR-NAV-009: the public hash route to return to when a guest clicks Back on
   * the sign-in screen after choosing Sign in from a public page or folder.
   */
  publicReturnHash = $state<string | null>(null)
  initialRouteDone = $state(false)
  lastAppliedHash = location.hash
  focusedSectionKey = $state<string | null>(
    this.pendingRoute?.pageId ? this.pendingRoute.focus : null,
  )
  breadcrumbItems = $derived.by(() => {
    const items: Array<{
      id: string
      label: string
      icon?: string
      documents?: Array<{ id: DocumentId; label: string }>
    }> = []
    if (settingsState.settingsOpen) {
      items.push({
        id: 'settings',
        label: 'Settings',
        icon: '⚙️',
      })
      return items
    }
    if (this.profileUserId) {
      items.push({
        id: `profile:${this.profileUserId}`,
        label: userLabel(this.profileUserId),
      })
      return items
    }
    const pageId = documentsState.selectedDocument?.id ?? null
    const folderId = pageId
      ? (workspaceIndexState.pageFolderMap[pageId] ?? null)
      : (workspaceTreeState.selectedFolder?.id ?? null)
    for (const folder of folderTrail(workspaceIndexState.pageTree, folderId)) {
      items.push({
        id: `folder:${folder.id}`,
        label: folder.name,
        icon: folder.icon,
        documents: folderDocuments(folder),
      })
    }
    if (pageId) {
      items.push({ id: `page:${pageId}`, label: pageTitle(pageId) })
      // FR-AUTO-060: the automations page is a place under its page.
      if (automationsRoute()) items.push({ id: 'automations', label: 'Automations' })
    } else if (items.length === 0) {
      items.push({ id: 'pages', label: 'Pages' })
    }
    return items
  })
}

export const routingState = new RoutingState()

let routeApplying = $state(false)

export function syncTabTitle() {
  // FR-NAV-004
  document.title = tabTitle(
    authState.authMode ? null : routingState.breadcrumbItems.at(-1)?.label,
  )
}

async function copyLinkHash(hash: string, label: string): Promise<void> {
  const link = `${location.origin}${location.pathname}${location.search}${hash}`
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(link)
    } else {
      copyTextFallback(link)
    }
    showNotice(label)
  } catch {
    try {
      copyTextFallback(link)
      showNotice(label)
    } catch {
      noticesState.editorError = 'Could not copy the link.'
    }
  }
}

function applyRouteUrl(hash: string): void {
  if (location.hash !== hash) {
    window.history.replaceState(null, '', hash)
  }
  routingState.lastAppliedHash = hash
  cacheRoute(hash)
}

export function copyPageLink(): void {
  routingState.focusedSectionKey = null
  if (
    document.activeElement instanceof HTMLElement &&
    document.activeElement.closest('[data-focus-key]')
  ) {
    document.activeElement.blur()
  }
  const folder = findFolderById(
    workspaceIndexState.pageTree,
    routingState.selectedFolderId,
  )
  const hash = routeHash(folderRouteKey(folder), routingState.selectedId)
  applyRouteUrl(hash)
  void copyLinkHash(hash, 'Page link copied.')
}

export function copyFolderLink(folder: ResolvedFolder): void {
  const hash = routeHash(folderRouteKey(folder), null)
  void copyLinkHash(hash, 'Folder link copied.')
}

export function openPageFocus(focusKey: string, focusEditor = true): void {
  if (!routingState.selectedId || focusKey === '') return
  pushRoute(routingState.selectedId, routingState.selectedFolderId, focusKey)
  routingState.focusedSectionKey = focusKey
  restoreFocusKey(focusKey, 0, focusEditor)
}

function findFolderByRouteKey(key: string): ResolvedFolder | null {
  if (key.startsWith('node~')) {
    return findFolderById(
      workspaceIndexState.pageTree,
      key.slice('node~'.length),
    )
  }
  return findFolderByFilterKey(workspaceIndexState.pageTree, key)
}

export function currentRouteHash(): string {
  if (settingsState.settingsOpen)
    return settingsRouteHash(settingsState.settingsTab)
  if (routingState.profileUserId)
    return profileRouteHash(routingState.profileUserId)
  const folder = findFolderById(
    workspaceIndexState.pageTree,
    routingState.selectedFolderId,
  )
  return routeHash(
    folderRouteKey(folder),
    routingState.selectedId,
    routingState.selectedId ? routingState.focusedSectionKey : null,
    automationsRoute(),
  )
}

/**
 * Adds a history entry for the place the app shows now, for a place the
 * member went to on purpose (the automations page and what it shows).
 */
export function pushCurrentRoute(): void {
  const hash = currentRouteHash()
  if (hash !== location.hash) window.history.pushState(null, '', hash)
  routingState.lastAppliedHash = hash
  cacheRoute(hash)
}

export function pushRoute(
  pageId: DocumentId | null,
  folderId: string | null,
  focus: string | null = null,
): void {
  settingsState.settingsOpen = false
  routingState.profileUserId = null
  showAutomations(null)
  const folder = findFolderById(workspaceIndexState.pageTree, folderId)
  const hash = routeHash(folderRouteKey(folder), pageId, focus)
  if (hash !== location.hash) window.history.pushState(null, '', hash)
  routingState.lastAppliedHash = hash
  cacheRoute(hash)
}

export function openUserProfile(userId: UserId | null | undefined): void {
  if (!userId || userId === '*') return
  if (authState.publicMode && !authState.session) return
  settingsState.settingsOpen = false
  if (routingState.selectedId) closeSelectedPage()
  routingState.profileUserId = userId
  routingState.focusedSectionKey = null
  routingState.selectedFolderId = null
  layoutState.mobileSidebarOpen = false
  const hash = profileRouteHash(userId)
  if (hash !== location.hash) window.history.pushState(null, '', hash)
  routingState.lastAppliedHash = hash
  cacheRoute(hash)
}

export async function applyRoute(route: AppRoute | null): Promise<boolean> {
  if (!route) return false
  tableCellsState.tableCellClipboardSnapshot = null
  if (route.settingsTab) {
    if (!authState.session) return false
    openSettings(route.settingsTab)
    return true
  }
  settingsState.settingsOpen = false
  if (!route.automations) showAutomations(null)
  if (authState.publicMode && !authState.session) {
    if (route.profileId) {
      leavePublicModeWithoutReturn()
      authState.loginError = LINK_UNAVAILABLE
      return false
    }
    if (route.pageId && !canReadReference(route.pageId)) {
      leavePublicModeWithoutReturn()
      authState.loginError = LINK_UNAVAILABLE
      return false
    }
    if (
      !route.pageId &&
      route.folderKey &&
      !route.folderKey.startsWith('node~')
    ) {
      const control = createAccessControl()
      if (!control?.canReadFolder(route.folderKey)) {
        leavePublicModeWithoutReturn()
        authState.loginError = LINK_UNAVAILABLE
        return false
      }
    }
  }
  if (route.profileId) {
    if (routingState.selectedId) closeSelectedPage()
    routingState.profileUserId = route.profileId
    routingState.selectedFolderId = null
    routingState.focusedSectionKey = null
    return true
  }
  routingState.profileUserId = null
  if (!route.folderKey && !route.pageId) {
    if (routingState.selectedId) closeSelectedPage()
    routingState.selectedFolderId = null
    routingState.focusedSectionKey = null
    return true
  }
  if (
    route.pageId &&
    (!connectionState.networkOnline ||
      (typeof navigator !== 'undefined' && !navigator.onLine)) &&
    offlinePolicyFor(route.pageId) === 'excluded'
  ) {
    return false
  }

  let folderId: string | null = null
  if (route.folderKey) {
    const folder = findFolderByRouteKey(route.folderKey)
    if (folder) {
      folderId = folder.id
      routingState.selectedFolderId = folder.id
    } else if (!route.pageId) {
      return false
    }
  }

  if (!route.pageId) {
    if (routingState.selectedId) closeSelectedPage()
    routingState.focusedSectionKey = null
    return folderId !== null
  }

  let known = documentsState.documents.some(
    (document) => document.id === route.pageId,
  )
  if (!known) {
    let cached = false
    try {
      cached = (await readCachedState(route.pageId)) !== null
    } catch {
      cached = false
    }
    if (!cached && connectionState.networkOnline) {
      try {
        const summary = await workspace.getDocument(route.pageId)
        if (!summary) throw new Error('Page not found')
        documentsState.documentMetadata = {
          ...documentsState.documentMetadata,
          [summary.id]: summary,
        }
        documentsState.documentDeletedAt = {
          ...documentsState.documentDeletedAt,
          [summary.id]: summary.deleted_at,
        }
        known = true
      } catch (error) {
        if (handleUnauthorized(error)) return false
      }
    }
    if (!cached && !known) return false
  }

  if (route.pageId !== routingState.selectedId) {
    await selectPage(route.pageId)
  }
  if (!pageDocumentState.initialLoaded) return false
  if (folderId) {
    routingState.selectedFolderId = folderId
  } else if (workspaceIndexState.pageFolderMap[route.pageId]) {
    routingState.selectedFolderId =
      workspaceIndexState.pageFolderMap[route.pageId]
  }
  routingState.focusedSectionKey = route.focus
  // FR-NAV-007: a member's link to the page's automations opens them; an
  // automation the page does not hold shows the list.
  if (
    route.automations &&
    authState.session &&
    !documentsState.selectedDeletedAt &&
    // Another page may have been opened while this one loaded.
    routingState.selectedId === route.pageId
  ) {
    showAutomations(route.automations)
    return true
  }
  showAutomations(null)
  restoreFocusKey(route.focus)
  return true
}

/**
 * FR-NAV-009: return from the sign-in screen to the public page or folder the
 * guest left when they clicked Sign in.
 */
export async function returnToPublicMode(): Promise<boolean> {
  const targetHash = routingState.publicReturnHash
  if (!targetHash || authState.session || routeApplying) return false
  const route = parseRoute(targetHash)
  if (!route || (!route.pageId && !route.folderKey)) {
    routingState.publicReturnHash = null
    return false
  }
  routeApplying = true
  try {
    routingState.publicReturnHash = null
    authState.loginError = ''
    if (location.hash !== targetHash) {
      window.history.replaceState(null, '', targetHash)
    }
    routingState.pendingRoute = route
    routingState.initialRouteDone = false
    const entered = await enterPublicMode()
    if (!entered) {
      if (routingState.selectedId) closeSelectedPage()
      routingState.selectedFolderId = null
      routingState.initialRouteDone = false
    }
    routingState.lastAppliedHash = location.hash
    return entered
  } finally {
    routeApplying = false
  }
}

export async function handleHashChange(): Promise<void> {
  if (authState.booting || authState.setupRequired || routeApplying) return
  const hash = location.hash
  if (hash === routingState.lastAppliedHash) return
  const parsed = parseRoute(hash)
  const invite = parsed?.inviteCode
  if (invite) {
    routingState.publicReturnHash = null
    authState.invitationCode = invite
    authState.invitationUsername = ''
    authState.invitationUsernamePinned = false
    authState.invitationPassword = ''
    authState.invitationPasswordConfirm = ''
    authState.invitationUsernameError = ''
    authState.invitationPasswordError = ''
    authState.invitationPasswordConfirmError = ''
    await loadInvitation(invite)
    routingState.lastAppliedHash = hash
    return
  }
  if (authState.invitationCode) {
    authState.invitationCode = null
    authState.invitationError = ''
  }
  // FR-NAV-008: on the sign-in screen, hash navigation to a public page or
  // folder enters public mode without requiring a reload.
  if (!authState.session && !authState.publicMode) {
    // FR-SESSION-014, FR-SESSION-021: keep the sign-in / other-account screen
    // up while unsent changes wait for the device owner.
    if (
      sessionState.otherAccount !== null ||
      (sessionState.ended && sessionState.unsentCount > 0)
    ) {
      return
    }
    if (!parsed || (!parsed.pageId && !parsed.folderKey)) {
      routingState.lastAppliedHash = hash
      return
    }
    routeApplying = true
    try {
      routingState.publicReturnHash = null
      routingState.pendingRoute = parsed
      routingState.initialRouteDone = false
      authState.loginError = ''
      const entered = await enterPublicMode()
      if (!entered) {
        if (routingState.selectedId) closeSelectedPage()
        routingState.selectedFolderId = null
        routingState.initialRouteDone = false
      }
      routingState.lastAppliedHash = entered ? location.hash : hash
    } finally {
      routeApplying = false
    }
    return
  }
  if (!routingState.initialRouteDone) return
  const route = parsed
  if (!route) {
    const fallback = currentRouteHash()
    window.history.replaceState(null, '', fallback)
    routingState.lastAppliedHash = fallback
    if (!settingsState.settingsOpen) cacheRoute(fallback)
    return
  }
  routeApplying = true
  try {
    const applied = await applyRoute(route)
    if (!authState.session && !authState.publicMode) {
      routingState.lastAppliedHash = location.hash
      return
    }
    const nextHash = applied ? location.hash : currentRouteHash()
    if (!applied && nextHash !== location.hash) {
      window.history.replaceState(null, '', nextHash)
    }
    routingState.lastAppliedHash = nextHash
    if (!settingsState.settingsOpen) cacheRoute(nextHash)
  } finally {
    routeApplying = false
  }
}

export function syncRouteHash() {
  if (
    layoutState.pointerGestureActive ||
    !routingState.initialRouteDone ||
    routeApplying ||
    authState.authMode ||
    authState.invitationCode ||
    authState.setupRequired ||
    settingsState.settingsOpen
  )
    return
  const focus = routingState.focusedSectionKey
  if (
    focus &&
    Array.isArray(pageDocumentState.snapshot.blocks) &&
    !isFocusKeyAllowed(focus)
  ) {
    routingState.focusedSectionKey = null
    return
  }
  const hash = currentRouteHash()
  cacheRoute(hash)
  if (hash === location.hash) {
    routingState.lastAppliedHash = hash
    return
  }
  window.history.replaceState(null, '', hash)
  routingState.lastAppliedHash = hash
}

export async function selectPage(id: DocumentId): Promise<void> {
  const folderId = workspaceIndexState.pageFolderMap[id]
  if (folderId) routingState.selectedFolderId = folderId
  checklistEntriesState.checklistDraft = null
  tableCellsState.tableCellEdit = null
  tableColumnsState.tableColumnEditor = null
  tableColumnsState.tableColumnMenu = null
  await connectDocument(id)
}

export async function openDocumentReference(
  id: DocumentId,
  section: string | null = null,
  property: string | null = null,
): Promise<void> {
  if (!canReadReference(id)) {
    showWarning('You do not have access to this document.')
    return
  }
  if (id === routingState.selectedId) {
    layoutState.mobileSidebarOpen = false
    if (property !== null) await focusPropertyReference(property)
    return
  }
  const folderId = workspaceIndexState.pageFolderMap[id] ?? null
  const focus = section ? pageSectionFocusKey(section) : null
  // Push the new location before changing selection: the route effect would
  // otherwise replace the current entry when selectedId updates.
  pushRoute(id, folderId, focus)
  await selectPage(id)
  layoutState.mobileSidebarOpen = false
  if (property !== null) await focusPropertyReference(property)
}

async function focusPropertyReference(path: string): Promise<void> {
  const name = path.split('.')[0]
  if (!name) return
  if (!pagePropertiesState.propertiesOpen) {
    pagePropertiesState.propertiesOpen = true
    cacheJson('propertiesOpen', pagePropertiesState.propertiesOpen)
  }
  await tick()
  // DR-0068 (l): a row is keyed by its property's id on a page read by id.
  const row = document.querySelector<HTMLElement>(
    `[data-property-row="${CSS.escape(pagePropertyKey(name))}"]`,
  )
  if (!row) return
  row.scrollIntoView({ block: 'center', behavior: 'smooth' })
  row.classList.add('property-row-target')
  setTimeout(() => row.classList.remove('property-row-target'), 1600)
}
