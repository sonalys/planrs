import { tick } from 'svelte'
import { readCachedState } from '@/lib/api/offline'
import {
  findCollectionByBlockId,
  findFolderByFilterKey,
  findFolderById,
  folderRouteKey,
  folderTrail,
  type ResolvedFolder,
} from '@/lib/models/workspace/folders'
import { isCollectionNode } from '@/lib/models/workspace/indexTree'
import type { DocumentId, UserId } from '@/lib/models/ids'
import { tryUuid } from '@/lib/models/ids'
import {
  LINK_UNAVAILABLE,
  parseTableCellReferenceSection,
} from '@/lib/models/page/references'
import {
  type AppRoute,
  cacheRoute,
  notificationsRouteHash,
  parseRoute,
  profileRouteHash,
  readCachedRoute,
  routeHash,
  settingsRouteHash,
  tabTitle,
  trashRouteHash,
} from '@/lib/navigation/router'
import { copyTextFallback } from '@/lib/utils/clipboard'
import {
  canReadReference,
  createAccessControl,
  enterPublicMode,
} from './access.svelte'
import { authState, handleUnauthorized, loadInvitation } from './auth.svelte'
import { connectionState, workspace } from './connection.svelte'
import { documentsState, pageTitle, userLabel } from './documents.svelte'
import { layoutState } from './layout.svelte'
import { coreLifecycle } from './lifecycle'
import { noticesState, showNotice, showWarning } from './notices.svelte'
import { offlinePolicyFor } from './offline.svelte'
import { sessionState } from './session.svelte'

const cachedRouteHash = readCachedRoute()

const parsedHashRoute = location.hash ? parseRoute(location.hash) : null

class RoutingState {
  selectedId = $state<DocumentId | null>(null)
  selectedFolderId = $state<string | null>(null)
  profileUserId = $state<UserId | null>(null)
  pendingRoute =
    parsedHashRoute ?? (cachedRouteHash ? parseRoute(cachedRouteHash) : null)

  publicReturnHash = $state<string | null>(null)

  profileReturnHash = $state<string | null>(null)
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
      iconName?: 'trash' | 'bell'
      documents?: Array<{ id: DocumentId; label: string }>
      onSelect?: () => void
    }> = []
    const pushRootFolder = () => {
      const rootFolder = coreLifecycle.getPageTree()[0] ?? null
      if (!rootFolder) return
      items.push({
        id: `folder:${rootFolder.id}`,
        label: rootFolder.name,
        documents: coreLifecycle.getFolderDocuments(rootFolder),
        onSelect: () => coreLifecycle.openFolder(rootFolder),
      })
    }
    if (coreLifecycle.isSettingsOpen()) {
      pushRootFolder()
      items.push({
        id: 'settings',
        label: 'Settings',
        icon: '⚙️',
        onSelect: () => coreLifecycle.openSettings('account'),
      })
      for (const crumb of coreLifecycle.getSettingsBreadcrumbs()) {
        items.push(crumb)
      }
      return items
    }
    if (coreLifecycle.isTrashOpen()) {
      pushRootFolder()
      items.push({
        id: 'trash',
        label: 'Trash',
        iconName: 'trash',
      })
      return items
    }
    if (coreLifecycle.isNotificationsOpen()) {
      pushRootFolder()
      items.push({
        id: 'notifications',
        label: 'Notifications',
        iconName: 'bell',
      })
      return items
    }
    if (this.profileUserId) {
      pushRootFolder()
      items.push(
        {
          id: 'profile',
          label: 'Profile',
          icon: '👤',
          onSelect: () => {
            if (authState.session?.user_id) {
              openUserProfile(authState.session.user_id)
            }
          },
        },
        {
          id: `profile:${this.profileUserId}`,
          label: userLabel(this.profileUserId),
        },
      )
      return items
    }
    const pageId = documentsState.selectedDocument?.id ?? null
    if (pageId && documentsState.selectedDeletedAt) {
      pushRootFolder()
      items.push({
        id: 'trash',
        label: 'Trash',
        iconName: 'trash',
        onSelect: () => coreLifecycle.openTrash(),
      })
    } else {
      const folderId = pageId
        ? (coreLifecycle.getPageFolderMap()[pageId] ?? null)
        : (coreLifecycle.getSelectedFolder()?.id ?? null)
      for (const folder of folderTrail(coreLifecycle.getPageTree(), folderId)) {
        items.push({
          id: `folder:${folder.id}`,
          label: folder.name,
          documents: coreLifecycle.getFolderDocuments(folder),
          onSelect: () => coreLifecycle.openFolder(folder),
        })
      }
    }
    if (pageId) {
      const automationsOpen = Boolean(coreLifecycle.getAutomationsRoute())
      const snapshotId = coreLifecycle.getViewingSnapshotId()
      const snapshotCounter = coreLifecycle.getViewingSnapshotCounter()
      items.push({
        id: `page:${pageId}`,
        label: pageTitle(pageId),
        ...(automationsOpen
          ? { onSelect: () => coreLifecycle.closeAutomations() }
          : snapshotId
            ? { onSelect: () => void coreLifecycle.exitSnapshotView() }
            : {}),
      })
      if (snapshotId) {
        items.push({
          id: `snapshot:${snapshotId}`,
          label:
            snapshotCounter !== null
              ? `Snapshot #${snapshotCounter}`
              : 'Snapshot',
        })
      } else if (automationsOpen) {
        items.push({
          id: 'automations',
          label: 'Automations',
          onSelect: () => coreLifecycle.showAutomationList(),
        })
        for (const crumb of coreLifecycle.getAutomationBreadcrumbs()) {
          items.push(crumb)
        }
      }
    } else if (items.length === 0) {
      items.push({ id: 'pages', label: 'Pages' })
    }
    return items
  })
}

export const routingState = new RoutingState()

let routeApplying = $state(false)

export async function runRouteTransition<T>(
  work: () => Promise<T>,
): Promise<T> {
  const previous = routeApplying
  routeApplying = true
  try {
    return await work()
  } finally {
    routeApplying = previous
  }
}

function closeOpenPage(): void {
  coreLifecycle.closeSelectedPage()
  routingState.selectedId = null
}

export function syncTabTitle() {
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
  const hash = routeHash(null, routingState.selectedId)
  applyRouteUrl(hash)
  void copyLinkHash(hash, 'Page link copied.')
}

export function copyFolderLink(folder: ResolvedFolder): void {
  if (isCollectionNode(folder)) {
    const hash = routeHash(null, null, null, null, folder.blockId)
    void copyLinkHash(hash, 'Collection link copied.')
    return
  }
  const hash = routeHash(folderRouteKey(folder), null)
  void copyLinkHash(hash, 'Folder link copied.')
}

export function openPageFocus(
  focusKey: string,
  focusEditor = true,
  targetElement: HTMLElement | null = null,
): void {
  if (!routingState.selectedId || focusKey === '') return
  if (!routingState.profileUserId) {
    pushRoute(routingState.selectedId, routingState.selectedFolderId, focusKey)
  }
  routingState.focusedSectionKey = focusKey
  coreLifecycle.restoreFocusKey(focusKey, 0, focusEditor, targetElement)
}

function findFolderByRouteKey(key: string): ResolvedFolder | null {
  if (key.startsWith('node~')) {
    return findFolderById(
      coreLifecycle.getPageTree(),
      key.slice('node~'.length),
    )
  }
  return findFolderByFilterKey(coreLifecycle.getPageTree(), key)
}

export function currentRouteHash(): string {
  if (coreLifecycle.isSettingsOpen()) {
    return settingsRouteHash(
      coreLifecycle.getSettingsTab(),
      coreLifecycle.getPluginsRoute(),
      coreLifecycle.getAppearanceRoute(),
    )
  }
  if (coreLifecycle.isTrashOpen()) return trashRouteHash()
  if (coreLifecycle.isNotificationsOpen()) return notificationsRouteHash()
  if (routingState.profileUserId)
    return profileRouteHash(routingState.profileUserId)
  if (routingState.selectedId) {
    return routeHash(
      null,
      routingState.selectedId,
      routingState.focusedSectionKey,
      coreLifecycle.getAutomationsRoute(),
      null,
      coreLifecycle.getViewingSnapshotId(),
    )
  }
  const folder = findFolderById(
    coreLifecycle.getPageTree(),
    routingState.selectedFolderId,
  )
  if (folder && isCollectionNode(folder)) {
    return routeHash(null, null, null, null, folder.blockId)
  }
  return routeHash(folderRouteKey(folder), null)
}

export function pushCurrentRoute(): void {
  const hash = currentRouteHash()
  if (hash !== location.hash) window.history.pushState(null, '', hash)
  routingState.lastAppliedHash = hash
  cacheRoute(hash)
}

export function replaceCurrentRoute(): void {
  const hash = currentRouteHash()
  if (hash !== location.hash) window.history.replaceState(null, '', hash)
  routingState.lastAppliedHash = hash
  cacheRoute(hash)
}

export function pushRoute(
  pageId: DocumentId | null,
  folderId: string | null,
  focus: string | null = null,
): void {
  coreLifecycle.closeSettings()
  coreLifecycle.closeTrash()
  coreLifecycle.closeNotifications()
  routingState.profileUserId = null
  routingState.profileReturnHash = null
  coreLifecycle.showAutomations(null)
  const folder = findFolderById(coreLifecycle.getPageTree(), folderId)
  const hash =
    !pageId && folder && isCollectionNode(folder)
      ? routeHash(null, null, null, null, folder.blockId)
      : routeHash(folderRouteKey(folder), pageId, focus)
  if (hash !== location.hash) window.history.pushState(null, '', hash)
  routingState.lastAppliedHash = hash
  cacheRoute(hash)
}

export function openUserProfile(userId: UserId | null | undefined): void {
  if (!userId || userId === '*') return
  if (authState.publicMode && !authState.session) return
  if (!routingState.profileUserId) {
    routingState.profileReturnHash = currentRouteHash()
  }
  coreLifecycle.closeSettings()
  coreLifecycle.closeTrash()
  coreLifecycle.closeNotifications()
  if (routingState.selectedId) closeOpenPage()
  routingState.profileUserId = userId
  routingState.focusedSectionKey = null
  routingState.selectedFolderId = null
  layoutState.mobileSidebarOpen = false
  const hash = profileRouteHash(userId)
  if (hash !== location.hash) window.history.pushState(null, '', hash)
  routingState.lastAppliedHash = hash
  cacheRoute(hash)
}

export function profileBackTitle(): string {
  return routingState.profileReturnHash?.startsWith('#/settings')
    ? 'Back to settings'
    : 'Back to workspace'
}

export async function closeUserProfile(): Promise<void> {
  if (!routingState.profileUserId || routeApplying) return
  const targetHash = routingState.profileReturnHash
  routingState.profileReturnHash = null
  if (targetHash) {
    const targetRoute = parseRoute(targetHash)
    if (targetRoute && !targetRoute.profileId) {
      routeApplying = true
      try {
        const applied = await applyRoute(targetRoute)
        if (applied) {
          pushCurrentRoute()
          return
        }
      } finally {
        routeApplying = false
      }
    }
  }
  routingState.profileUserId = null
  const fallbackFolder = coreLifecycle.getPageTree()[0] ?? null
  if (fallbackFolder) {
    coreLifecycle.openFolder(fallbackFolder)
  } else {
    pushRoute(null, null)
  }
}

export async function applyRoute(route: AppRoute | null): Promise<boolean> {
  if (!route) return false
  coreLifecycle.onRouteApplyStart()
  if (route.settingsTab) {
    if (!authState.session) return false
    coreLifecycle.closeTrash()
    coreLifecycle.closeNotifications()
    routingState.profileUserId = null
    routingState.profileReturnHash = null
    coreLifecycle.openSettings(
      route.settingsTab,
      route.plugins ?? null,
      route.appearance ?? null,
      false,
    )
    return true
  }
  coreLifecycle.closeSettings()
  if (route.trash) {
    if (!authState.session) return false
    coreLifecycle.closeNotifications()
    routingState.profileUserId = null
    routingState.profileReturnHash = null
    coreLifecycle.showAutomations(null)
    coreLifecycle.openTrash(false)
    return true
  }
  coreLifecycle.closeTrash()
  if (route.notifications) {
    if (!authState.session) return false
    routingState.profileUserId = null
    routingState.profileReturnHash = null
    coreLifecycle.showAutomations(null)
    coreLifecycle.openNotifications(false)
    return true
  }
  coreLifecycle.closeNotifications()
  if (!route.automations) coreLifecycle.showAutomations(null)
  if (authState.publicMode && !authState.session) {
    if (route.profileId) {
      coreLifecycle.leavePublicModeWithoutReturn()
      authState.loginError = LINK_UNAVAILABLE
      return false
    }
    if (route.pageId && !canReadReference(route.pageId)) {
      coreLifecycle.leavePublicModeWithoutReturn()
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
        coreLifecycle.leavePublicModeWithoutReturn()
        authState.loginError = LINK_UNAVAILABLE
        return false
      }
    }
  }
  if (route.profileId) {
    if (routingState.selectedId) closeOpenPage()
    routingState.profileUserId = route.profileId
    routingState.selectedFolderId = null
    routingState.focusedSectionKey = null
    return true
  }
  if (route.collectionId) {
    if (authState.publicMode && !authState.session) {
      coreLifecycle.leavePublicModeWithoutReturn()
      authState.loginError = LINK_UNAVAILABLE
      return false
    }
    const collection = findCollectionByBlockId(
      coreLifecycle.getPageTree(),
      route.collectionId,
    )
    if (!collection) return false
    routingState.profileUserId = null
    routingState.profileReturnHash = null
    if (routingState.selectedId) closeOpenPage()
    routingState.selectedFolderId = collection.id
    routingState.focusedSectionKey = null
    return true
  }
  if (!route.folderKey && !route.pageId) {
    routingState.profileUserId = null
    routingState.profileReturnHash = null
    if (routingState.selectedId) closeOpenPage()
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
    routingState.profileUserId = null
    routingState.profileReturnHash = null
    if (routingState.selectedId) closeOpenPage()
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
    if (!cached && !known) {
      if (connectionState.networkOnline) {
        showWarning('You do not have access to this page.')
      }
      return false
    }
  }

  if (route.pageId !== routingState.selectedId) {
    await selectPage(route.pageId)
  }
  if (!coreLifecycle.isPageInitialLoaded()) return false
  layoutState.mobileSidebarOpen = false
  routingState.profileUserId = null
  routingState.profileReturnHash = null
  const pageFolderMap = coreLifecycle.getPageFolderMap()
  if (pageFolderMap[route.pageId]) {
    routingState.selectedFolderId = pageFolderMap[route.pageId]
  } else if (folderId) {
    routingState.selectedFolderId = folderId
  } else {
    routingState.selectedFolderId = null
  }
  routingState.focusedSectionKey = route.focus
  if (route.snapshotId) {
    coreLifecycle.showAutomations(null)
    if (coreLifecycle.getViewingSnapshotId() !== route.snapshotId) {
      await coreLifecycle.openSnapshotById(route.pageId, route.snapshotId, false)
    }
    return true
  }
  if (coreLifecycle.getViewingSnapshotId()) {
    await coreLifecycle.exitSnapshotView(false)
  }
  if (
    route.automations &&
    authState.session &&
    !documentsState.selectedDeletedAt &&
    routingState.selectedId === route.pageId
  ) {
    coreLifecycle.showAutomations(route.automations)
    return true
  }
  coreLifecycle.showAutomations(null)
  coreLifecycle.restoreFocusKey(route.focus)
  return true
}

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
      if (routingState.selectedId) closeOpenPage()
      routingState.selectedFolderId = null
      routingState.initialRouteDone = false
    }
    routingState.lastAppliedHash = location.hash
    return entered
  } finally {
    routeApplying = false
  }
}

let queuedRouteHash: string | null = null

export async function openRouteHash(rawUrlOrHash: string): Promise<boolean> {
  const trimmed = rawUrlOrHash.trim()
  const nextHash = trimmed.startsWith('/#/')
    ? trimmed.slice(1)
    : trimmed.startsWith('#/')
      ? trimmed
      : ''
  if (!nextHash) return false
  const parsed = parseRoute(nextHash)
  if (!parsed) return false

  layoutState.mobileSidebarOpen = false
  if (authState.booting || !routingState.initialRouteDone) {
    routingState.pendingRoute = parsed
    routingState.focusedSectionKey = parsed.pageId ? parsed.focus : null
    if (location.hash !== nextHash) {
      window.history.replaceState(null, '', nextHash)
    }
    routingState.lastAppliedHash = nextHash
    if (!parsed.settingsTab) cacheRoute(nextHash)
    return true
  }

  if (routeApplying) {
    queuedRouteHash = nextHash
    return true
  }

  if (!authState.session && !authState.publicMode) {
    if (location.hash !== nextHash) {
      location.hash = nextHash
    } else {
      await handleHashChange()
    }
    return true
  }

  routeApplying = true
  try {
    await applyRoute(parsed)
    if (!authState.session && !authState.publicMode) {
      routingState.lastAppliedHash = location.hash
      return false
    }
    const appliedHash = currentRouteHash()
    if (appliedHash !== location.hash) {
      window.history.replaceState(null, '', appliedHash)
    }
    routingState.lastAppliedHash = appliedHash
    if (!coreLifecycle.isSettingsOpen()) cacheRoute(appliedHash)
    return true
  } finally {
    routeApplying = false
    const queued = queuedRouteHash
    queuedRouteHash = null
    if (queued) {
      void openRouteHash(queued)
    }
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
  if (!authState.session && !authState.publicMode) {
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
        if (routingState.selectedId) closeOpenPage()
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
    if (!coreLifecycle.isSettingsOpen()) cacheRoute(fallback)
    return
  }
  routeApplying = true
  try {
    await applyRoute(route)
    if (!authState.session && !authState.publicMode) {
      routingState.lastAppliedHash = location.hash
      return
    }
    const nextHash = currentRouteHash()
    if (nextHash !== location.hash) {
      window.history.replaceState(null, '', nextHash)
    }
    routingState.lastAppliedHash = nextHash
    if (!coreLifecycle.isSettingsOpen()) cacheRoute(nextHash)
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
    coreLifecycle.isSettingsOpen()
  )
    return
  const focus = routingState.focusedSectionKey
  if (
    focus &&
    coreLifecycle.hasPageBlocks() &&
    !coreLifecycle.isFocusKeyAllowed(focus)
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
  const folderId = coreLifecycle.getPageFolderMap()[id]
  if (folderId) routingState.selectedFolderId = folderId
  coreLifecycle.onBeforeSelectPage()
  await coreLifecycle.connectDocument(id)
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
  const blockFocus =
    tryUuid(section) ??
    (parseTableCellReferenceSection(section) ? section : null)
  if (id === routingState.selectedId) {
    layoutState.mobileSidebarOpen = false
    if (blockFocus) openPageFocus(blockFocus)
    if (property !== null && property !== 'title') {
      await focusPropertyReference(property)
    }
    return
  }
  const folderId = coreLifecycle.getPageFolderMap()[id] ?? null
  const focus =
    blockFocus ?? (section ? coreLifecycle.pageSectionFocusKey(section) : null)
  routeApplying = true
  try {
    pushRoute(id, folderId, focus)
    await selectPage(id)
    if (
      routingState.selectedId !== id ||
      !coreLifecycle.isPageInitialLoaded()
    ) {
      return
    }
    if (focus) {
      routingState.focusedSectionKey = focus
      coreLifecycle.restoreFocusKey(focus)
    }
    layoutState.mobileSidebarOpen = false
    if (property !== null && property !== 'title') {
      await focusPropertyReference(property)
    }
  } finally {
    routeApplying = false
  }
}

async function focusPropertyReference(path: string): Promise<void> {
  const name = path.split('.')[0]
  if (!name) return
  coreLifecycle.openPageProperties()
  await tick()
  const row = document.querySelector<HTMLElement>(
    `[data-property-row="${CSS.escape(coreLifecycle.getPagePropertyKey(name))}"]`,
  )
  if (!row) return
  row.scrollIntoView({ block: 'center', behavior: 'smooth' })
  row.classList.add('property-row-target')
  setTimeout(() => row.classList.remove('property-row-target'), 1600)
}
