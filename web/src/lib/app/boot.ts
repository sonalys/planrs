import { api, ApiError } from '@/lib/api/client'
import { graphqlMe } from '@/lib/api/graphql'
import {
  cacheJson,
  isNetworkError,
  readJson,
  resetWorkspaceCaches,
} from '@/lib/api/offline'
import { subscribeConnectionStatus } from '@/lib/api/socket'
import { errorText, initWasm } from '@/lib/api/wasm'
import {
  CARET_ACTIVATED_EVENT,
  installCaretActivationGuard,
} from '@/lib/collab/caretActivation'
import { selectAllScope } from '@/lib/collab/textSelection'
import { suppressInternalDrag } from '@/lib/drag/internalDrag'
import { installTouchDrag } from '@/lib/drag/touchDrag'
import type { WhoAmI } from '@/lib/models/types'
import {
  applyAccessRelations,
  enterPublicMode,
  rebuildAccessControl,
  refreshAccessRelations,
} from './access.svelte'
import {
  authState,
  autoRedirectToSso,
  refreshAuthMethods,
  handleUnauthorized,
  loadInvitation,
  updateLocalAuthIdentity,
} from './auth.svelte'
import {
  connectionState,
  handleBrowserOffline,
  handleBrowserOnline,
  refreshPendingSyncCount,
  workspace,
} from './connection.svelte'
import { documentsState, metadataSockets } from './documents.svelte'
import { handleWindowResize } from './layout.svelte'
import { noticesState } from './notices.svelte'
import {
  applyOfflineAccessContext,
  offlineState,
  persistOfflineSet,
} from './offline.svelte'
import {
  destroyCollaboration,
  flushCollabUpdates,
  pageDocumentState,
  refreshCollaborationIdentity,
} from './pageDocument.svelte'
import {
  flushQueuedProperties,
  handlePropertyPointerDown,
} from './pageProperties.svelte'
import { pageTitleState } from './pageTitle.svelte'
import {
  containEscapedSelectAll,
  handleSectionFocusIn,
  handleSectionFocusOut,
  handleSelectStart,
  presenceState,
  publishActiveTextAwareness,
  refreshCollabSelection,
  syncFlowSectionFocus,
} from './presence.svelte'
import {
  stopReferenceResolvers,
  stopReferenceValueSubscriptions,
} from './references.svelte'
import { handleHashChange, routingState } from './routing.svelte'
import { closeSettings } from './settings.svelte'
import { dropSsoErrorFromAddress, readSsoError, ssoErrorMessage } from './sso'
import { stopTableSubscriptions } from './tableData.svelte'
import { workspaceIndexState } from './workspaceIndex.svelte'
import { loadWorkspace, resetDeviceStateForSetup } from './workspaceLoad'

export function installPageLifecycle(): void {
  if (typeof window !== 'undefined') {
    const flush = () => flushCollabUpdates()
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush()
    })

    // The emoji picker is a lazy chunk. Warm it while idle so the first open
    // is instant and the service worker has it cached for offline use.
    const prefetchEmojiPicker = () => {
      void import('@/lib/components/common/EmojiPicker.svelte').catch(() => {})
    }
    const idleWindow = window as Window & {
      requestIdleCallback?: (
        callback: () => void,
        options?: { timeout: number },
      ) => number
    }
    if (idleWindow.requestIdleCallback) {
      idleWindow.requestIdleCallback(prefetchEmojiPicker, { timeout: 5_000 })
    } else {
      setTimeout(prefetchEmojiPicker, 3_000)
    }
  }
}

export function startApp() {
  if (
    offlineState.offlineCacheConfigured ||
    offlineState.offlineRecent.length > 0 ||
    Object.keys(offlineState.offlinePolicies).length > 0
  ) {
    persistOfflineSet()
  }
  const uninstallTouchDrag = installTouchDrag()
  const uninstallCaretActivation = installCaretActivationGuard()
  const onlineListener = () => {
    handleBrowserOnline()
    // A sign-in screen shown offline learns the methods once it can ask.
    if (!authState.session) {
      void refreshAuthMethods().then(() => autoRedirectToSso())
    }
  }
  const offlineListener = () => handleBrowserOffline()
  const hashListener = () => void handleHashChange()
  const focusInListener = (event: FocusEvent) => handleSectionFocusIn(event)
  const focusOutListener = (event: FocusEvent) => handleSectionFocusOut(event)
  const caretActivationListener = () => publishActiveTextAwareness()
  const selectionChangeListener = () => {
    syncFlowSectionFocus()
    refreshCollabSelection()
    containEscapedSelectAll()
  }
  const pointerDownListener = (event: PointerEvent) => {
    presenceState.pointerSelectAllContainer =
      selectAllScope(event.target)?.container ?? null
    handlePropertyPointerDown(event)
  }
  const selectStartListener = (event: Event) => handleSelectStart(event)
  const resizeListener = () => handleWindowResize()
  const internalDragListener = (event: DragEvent) => suppressInternalDrag(event)
  const storageListener = (event: StorageEvent) => {
    if (event.key !== 'planrs:offline:session') return
    try {
      const next = event.newValue
        ? (JSON.parse(event.newValue) as WhoAmI)
        : null
      authState.session = next
      if (next) {
        updateLocalAuthIdentity()
        refreshCollaborationIdentity()
        void refreshAccessRelations(true)
      } else {
        closeSettings()
      }
    } catch {
      // Ignore malformed cross-tab session data.
    }
  }
  window.addEventListener('online', onlineListener)
  window.addEventListener('offline', offlineListener)
  window.addEventListener('hashchange', hashListener)
  window.addEventListener('resize', resizeListener)
  window.addEventListener('storage', storageListener)
  window.addEventListener('pointerdown', pointerDownListener, true)
  document.addEventListener('focusin', focusInListener)
  document.addEventListener('focusout', focusOutListener)
  document.addEventListener('selectionchange', selectionChangeListener)
  document.addEventListener(CARET_ACTIVATED_EVENT, caretActivationListener)
  document.addEventListener('selectstart', selectStartListener, true)
  // Reorder drags must never fall back to the browser's text drop.
  document.addEventListener('drop', internalDragListener, true)
  // Keep the WASM authorization model subscribed to authoritative relation
  // snapshots even when no document is open.
  const unsubscribeAccess = workspace.subscribeAccess(applyAccessRelations)
  // The sidebar dot represents the physical socket, not the currently open
  // page, so it stays accurate on folder screens and while pages reconnect.
  const unsubscribeConnection = subscribeConnectionStatus((status, detail) => {
    connectionState.transportStatus = status
    connectionState.transportDetail = detail
    if (connectionState.connectionMenuOpen) void refreshPendingSyncCount()
  })

  void (async () => {
    try {
      await initWasm()
    } catch (error) {
      authState.bootError = `WASM failed to load: ${errorText(error)}`
    }
    // An access snapshot may have arrived while WASM was loading.
    rebuildAccessControl()

    // FR-OIDC-042: a refused single sign-on comes back with `sso_error`; keep
    // its message for the sign-in screen and drop it from the address.
    const ssoErrorCode = readSsoError(location.search)
    if (ssoErrorCode !== null) dropSsoErrorFromAddress()
    // Offline, the methods the server named last stand.
    const methodsRequest = refreshAuthMethods()

    // A fresh workspace belongs to the first visitor. The setup screen is
    // shown before any login or cached-session path so no generated
    // credentials are ever needed.
    try {
      authState.setupRequired = (await api.setupStatus()).required
    } catch (error) {
      if (isNetworkError(error)) connectionState.networkOnline = false
    }
    await methodsRequest
    if (ssoErrorCode !== null) {
      authState.ssoError = ssoErrorMessage(
        ssoErrorCode,
        authState.authMethods.oidc?.name ?? 'Single sign-on',
      )
    }
    if (authState.setupRequired) {
      // A workspace without accounts cannot own any cached page, route, or
      // session on this device. Drop them before the admin screen so the
      // first authenticated load starts from the freshly seeded workspace.
      await resetWorkspaceCaches()
      resetDeviceStateForSetup()
      authState.booting = false
      return
    }

    // An invitation link is redeemable before signing in and always wins
    // over a cached session so the visitor can create their own account.
    const pendingInvite = routingState.pendingRoute?.inviteCode ?? null
    if (pendingInvite) {
      authState.invitationCode = pendingInvite
      await loadInvitation(pendingInvite)
      authState.booting = false
      return
    }

    // Offline-first boot: when a previous session is cached, render the
    // local workspace immediately and validate the session in the
    // background. The server becomes the source of truth again as sockets
    // reconnect and merge their state.
    const cachedSession = readJson<WhoAmI | null>('session', null)
    if (cachedSession) {
      authState.session = cachedSession
      updateLocalAuthIdentity()
      applyOfflineAccessContext()
      await refreshAccessRelations()
      rebuildAccessControl()
      try {
        await loadWorkspace()
      } finally {
        authState.booting = false
      }
      try {
        const fresh = await graphqlMe()
        if (!fresh) throw new ApiError(401, 'Session expired')
        connectionState.networkOnline = true
        authState.session = fresh
        cacheJson('session', fresh)
        updateLocalAuthIdentity()
        refreshCollaborationIdentity()
        await refreshAccessRelations()
        void flushQueuedProperties()
      } catch (error) {
        if (handleUnauthorized(error)) {
          if (await enterPublicMode()) return
          // The cached session is stale; the login form takes over.
        } else if (isNetworkError(error)) {
          connectionState.networkOnline = false
        }
      }
      return
    }

    try {
      const fresh = await graphqlMe()
      if (!fresh) throw new ApiError(401, 'Unauthorized')
      authState.session = fresh
      connectionState.networkOnline = true
      cacheJson('session', authState.session)
      updateLocalAuthIdentity()
      refreshCollaborationIdentity()
      await refreshAccessRelations()
      await flushQueuedProperties()
      await loadWorkspace()
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        if (await enterPublicMode()) return
        handleUnauthorized(error)
      } else if (isNetworkError(error)) {
        connectionState.networkOnline = false
        if (authState.localAuth) {
          authState.offlineLoginAvailable = true
          authState.loginUsername = authState.localAuth.username
        } else {
          authState.bootError =
            'You are offline and this workspace has not been cached yet.'
        }
      } else {
        authState.bootError = errorText(error)
      }
    } finally {
      authState.booting = false
    }
  })().finally(() => {
    // FR-OIDC-041: the first screen is settled; a sign-in screen may now
    // start single sign-on by itself.
    authState.bootSettled = true
    autoRedirectToSso()
  })
  return () => {
    uninstallTouchDrag()
    uninstallCaretActivation()
    window.removeEventListener('online', onlineListener)
    window.removeEventListener('offline', offlineListener)
    window.removeEventListener('hashchange', hashListener)
    window.removeEventListener('resize', resizeListener)
    window.removeEventListener('storage', storageListener)
    window.removeEventListener('pointerdown', pointerDownListener, true)
    document.removeEventListener('focusin', focusInListener)
    document.removeEventListener('focusout', focusOutListener)
    document.removeEventListener('selectionchange', selectionChangeListener)
    document.removeEventListener(CARET_ACTIVATED_EVENT, caretActivationListener)
    document.removeEventListener('selectstart', selectStartListener, true)
    document.removeEventListener('drop', internalDragListener, true)
    unsubscribeAccess()
    unsubscribeConnection()
    if (documentsState.pageMetaRefreshTimer)
      clearTimeout(documentsState.pageMetaRefreshTimer)
    if (noticesState.noticeTimer) clearTimeout(noticesState.noticeTimer)
    if (pageTitleState.titleSaveTimer)
      clearTimeout(pageTitleState.titleSaveTimer)
    if (workspaceIndexState.indexResolveTimer)
      clearTimeout(workspaceIndexState.indexResolveTimer)
    if (connectionState.workspaceCacheTimer)
      clearTimeout(connectionState.workspaceCacheTimer)
    pageDocumentState.socket?.close()
    workspaceIndexState.indexSocket?.close()
    for (const metadataSocket of metadataSockets.values()) {
      metadataSocket.close()
    }
    metadataSockets.clear()
    stopReferenceValueSubscriptions()
    stopReferenceResolvers(true)
    stopTableSubscriptions()
    destroyCollaboration()
  }
}
