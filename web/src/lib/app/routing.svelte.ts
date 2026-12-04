import { tick } from 'svelte'
import { cacheJson, readCachedState } from '@/lib/api/offline'
import {
  findFolderByFilterKey,
  findFolderById,
  folderRouteKey,
  folderTrail,
  type ResolvedFolder,
} from '@/lib/models/folders'
import type { DocumentId, UserId } from '@/lib/models/ids'
import { LINK_UNAVAILABLE } from '@/lib/models/references'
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
import { canReadReference, createAccessControl } from './access.svelte'
import { authState, handleUnauthorized, loadInvitation } from './auth.svelte'
import { automationsRoute, showAutomations } from './automations.svelte'
import { cellSetupState } from './cellSetup.svelte'
import { checklistEntriesState } from './checklistEntries.svelte'
import { closeChecklistEntryEditor } from './checklistEntryEditor.svelte'
import { connectionState, workspace } from './connection.svelte'
import { documentsState, pageTitle, userLabel } from './documents.svelte'
import { layoutState } from './layout.svelte'
import { linkedChecklistState } from './linkedChecklist.svelte'
import { noticesState, showNotice, showWarning } from './notices.svelte'
import { offlinePolicyFor } from './offline.svelte'
import {
  closeSelectedPage,
  connectDocument,
  pageDocumentState,
} from './pageDocument.svelte'
import { pagePropertiesState } from './pageProperties.svelte'
import { isFocusKeyAllowed } from './pageSections.svelte'
import { restoreFocusKey } from './presence.svelte'
import { openSettings, settingsState } from './settings.svelte'
import { tableCellsState } from './tableCells.svelte'
import { tableColumnsState } from './tableColumns.svelte'
import { pageSectionFocusKey } from './viewSource.svelte'
import { workspaceIndexState } from './workspaceIndex.svelte'
import { leavePublicMode } from './workspaceLoad'
import { folderDocuments, workspaceTreeState } from './workspaceTree.svelte'

const cachedRouteHash = readCachedRoute()

const parsedHashRoute = location.hash ? parseRoute(location.hash) : null

class RoutingState {
  selectedId = $state<DocumentId | null>(null)
  selectedFolderId = $state<string | null>(null)
  profileUserId = $state<UserId | null>(null)
  pendingRoute =
    parsedHashRoute ?? (cachedRouteHash ? parseRoute(cachedRouteHash) : null)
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
      leavePublicMode()
      authState.loginError = LINK_UNAVAILABLE
      return false
    }
    if (route.pageId && !canReadReference(route.pageId)) {
      leavePublicMode()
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
        leavePublicMode()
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

export async function handleHashChange(): Promise<void> {
  if (!routingState.initialRouteDone || routeApplying) return
  const hash = location.hash
  if (hash === routingState.lastAppliedHash) return
  const invite = parseRoute(hash)?.inviteCode
  if (invite) {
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
  const route = parseRoute(hash)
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
  closeChecklistEntryEditor()
  linkedChecklistState.checklistMigrationPage = null
  checklistEntriesState.checklistDraft = null
  checklistEntriesState.pendingChecklistFocus = null
  tableCellsState.tableCellEdit = null
  tableColumnsState.tableColumnEditor = null
  tableColumnsState.tableColumnMenu = null
  cellSetupState.tableCellSetup = null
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
  const row = document.querySelector<HTMLElement>(
    `[data-property-row="${CSS.escape(name)}"]`,
  )
  if (!row) return
  row.scrollIntoView({ block: 'center', behavior: 'smooth' })
  row.classList.add('property-row-target')
  setTimeout(() => row.classList.remove('property-row-target'), 1600)
}
