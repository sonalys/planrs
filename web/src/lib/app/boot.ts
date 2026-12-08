import { api } from '@/lib/api/client'
import { graphqlMe } from '@/lib/api/graphql'
import {
  cacheJson,
  isNetworkError,
  readJson,
  resetWorkspaceCaches,
} from '@/lib/api/offline'
import {
  isSessionEndedError,
  setSessionEndedHandler,
} from '@/lib/api/sessionEnd'
import {
  replayDevicePendingUpdates,
  subscribeConnectionStatus,
} from '@/lib/api/socket'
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
} from '@/lib/app/core/access.svelte'
import { startAppUpdateWatcher } from '@/lib/app/core/appUpdate.svelte'
import {
  authState,
  autoRedirectToSso,
  refreshAuthMethods,
  loadInvitation,
  showSignInScreen,
  updateLocalAuthIdentity,
} from '@/lib/app/core/auth.svelte'
import {
  connectionState,
  handleBrowserOffline,
  handleBrowserOnline,
  refreshPendingSyncCount,
  workspace,
} from '@/lib/app/core/connection.svelte'
import { documentsState, metadataSockets } from '@/lib/app/core/documents.svelte'
import { handleWindowResize } from '@/lib/app/core/layout.svelte'
import { clearNotices } from '@/lib/app/core/notices.svelte'
import {
  applyOfflineAccessContext,
  offlineState,
  persistOfflineSet,
} from '@/lib/app/core/offline.svelte'
import {
  closeSelectedPage,
  destroyCollaboration,
  flushCollabUpdates,
  pageDocumentState,
  refreshCollaborationIdentity,
} from '@/lib/app/page/pageDocument.svelte'
import {
  flushQueuedProperties,
  handlePropertyPointerDown,
} from '@/lib/app/page/pageProperties.svelte'
import { pageTitleState } from '@/lib/app/page/pageTitle.svelte'
import {
  containEscapedSelectAll,
  handleSectionFocusIn,
  handleSectionFocusOut,
  handleSelectStart,
  presenceState,
  publishActiveTextAwareness,
  refreshCollabSelection,
  syncFlowSectionFocus,
} from '@/lib/app/page/presence'
import {
  stopReferenceResolvers,
  stopReferenceValueSubscriptions,
} from '@/lib/app/page/references.svelte'
import { handleHashChange, routingState } from '@/lib/app/core/routing.svelte'
import {
  adoptSignOutFromAddress,
  clearEndedSession,
  confirmSignedInAccount,
  handleSessionEnded,
  sessionState,
  watchSignOutInOtherTabs,
} from '@/lib/app/core/session.svelte'
import { closeSettings } from '@/lib/app/workspace/settings.svelte'
import { dropSsoErrorFromAddress, readSsoError, ssoErrorMessage } from '@/lib/app/core/sso'
import { stopTableSubscriptions } from '@/lib/app/page/tableData.svelte'
import { clearTrashState } from '@/lib/app/workspace/trash.svelte'
import { workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'
import { loadWorkspace, resetDeviceStateForSetup } from '@/lib/app/workspace/workspaceLoad'
import { refreshPluginCatalog } from '@/lib/app/plugins/pluginCatalog.svelte'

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

/**
 * Nobody is signed in: the device owner's unsent changes keep the sign-in
 * screen up (FR-SESSION-014); otherwise a public page opens, once an ended
 * session's cookie is cleared (FR-SESSION-016).
 */
async function continueSignedOut(staleCookie: boolean): Promise<void> {
  await handleSessionEnded(staleCookie)
  if (sessionState.ended) return
  if (await enterPublicMode()) return
  if (routingState.selectedId) closeSelectedPage()
  routingState.selectedFolderId = null
  routingState.initialRouteDone = false
  clearTrashState()
  showSignInScreen(null)
  routingState.lastAppliedHash = location.hash
}

export function startApp() {
  // The transport and the replay queues report an ended session here
  // (FR-SESSION-010, FR-SESSION-011).
  setSessionEndedHandler(() => void handleSessionEnded())
  const unwatchSignOut = watchSignOutInOtherTabs()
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
      // FR-SESSION-020: another account signed in elsewhere. This tab
      // reloads instead (`watchSignOutInOtherTabs`); only the same member's
      // updates, such as a profile change, apply in place.
      const current = authState.session
      if (next && current && next.user_id !== current.user_id) return
      authState.session = next
      if (next) {
        updateLocalAuthIdentity()
        refreshCollaborationIdentity()
        void refreshAccessRelations(true)
      } else {
        closeSettings()
        clearTrashState()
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
  const stopUpdateWatcher = startAppUpdateWatcher()
  const unsubscribeConnection = subscribeConnectionStatus((status, detail) => {
    const opened = status === 'open' && connectionState.transportStatus !== 'open'
    connectionState.transportStatus = status
    connectionState.transportDetail = detail
    if (connectionState.connectionMenuOpen) void refreshPendingSyncCount()
    // FR-SYNC-035: what waits on this device for documents no view holds
    // goes once the transport is (back) up.
    if (opened) {
      void replayDevicePendingUpdates()
      // FR-AUTO-134: the catalog may have changed while the device was away.
      void refreshPluginCatalog()
    }
  })

  void (async () => {
    // Start WASM initialization immediately without blocking the initial setup,
    // auth-method, or session HTTP checks. Every branch awaits `wasmReady`
    // before touching WASM-backed access control, local auth, or CRDTs.
    const wasmReady = initWasm()
      .then(() => {
        // An access snapshot may have arrived while WASM was loading.
        rebuildAccessControl()
      })
      .catch((error) => {
        authState.bootError = `WASM failed to load: ${errorText(error)}`
      })

    // FR-OIDC-042: a refused single sign-on comes back with `sso_error`; keep
    // its message for the sign-in screen and drop it from the address.
    const ssoErrorCode = readSsoError(location.search)
    if (ssoErrorCode !== null) dropSsoErrorFromAddress()
    // FR-SESSION-008: a sign-out reloads here with `signed_out`; keep single
    // sign-on from starting by itself and drop it from the address.
    adoptSignOutFromAddress()
    // Offline, the methods the server named last stand.
    const methodsRequest = refreshAuthMethods().then(() => {
      if (ssoErrorCode !== null) {
        authState.ssoError = ssoErrorMessage(
          ssoErrorCode,
          authState.authMethods.oidc?.name ?? 'Single sign-on',
        )
      }
    })

    // A fresh workspace belongs to the first visitor. The setup screen is
    // shown before any login or cached-session path so no generated
    // credentials are ever needed.
    try {
      authState.setupRequired = (await api.setupStatus()).required
    } catch (error) {
      if (isNetworkError(error)) connectionState.networkOnline = false
    }
    if (authState.setupRequired) {
      // A workspace without accounts cannot own any cached page, route, or
      // session on this device. Drop them before the admin screen so the
      // first authenticated load starts from the freshly seeded workspace.
      await Promise.all([methodsRequest, resetWorkspaceCaches(), wasmReady])
      resetDeviceStateForSetup()
      authState.booting = false
      return
    }

    // An invitation link is redeemable before signing in and always wins
    // over a cached session so the visitor can create their own account.
    const pendingInvite = routingState.pendingRoute?.inviteCode ?? null
    if (pendingInvite) {
      authState.invitationCode = pendingInvite
      await Promise.all([
        loadInvitation(pendingInvite),
        methodsRequest,
        wasmReady,
      ])
      authState.booting = false
      return
    }

    // Offline-first boot: when a previous session is cached, the local
    // workspace opens without a connection. Online, the server confirms the
    // session and its account before anything loads or replays
    // (FR-SESSION-011, FR-SESSION-020); the server becomes the source of
    // truth again as sockets reconnect and merge their state.
    const cachedSession = readJson<WhoAmI | null>('session', null)
    if (cachedSession) {
      let fresh: WhoAmI | null = null
      let ended = false
      let staleCookie = false
      try {
        fresh = await graphqlMe()
        ended = fresh === null
      } catch (error) {
        if (isSessionEndedError(error)) {
          ended = true
          staleCookie = true
        } else if (isNetworkError(error)) {
          connectionState.networkOnline = false
        }
      }
      if (ended) {
        await Promise.all([wasmReady, methodsRequest])
        authState.session = cachedSession
        try {
          await handleSessionEnded()
          // FR-SESSION-014: unsent changes keep the sign-in screen up, even
          // on a publicly readable page.
          if (sessionState.unsentCount === 0) {
            if (staleCookie) await clearEndedSession()
            if (!(await enterPublicMode())) {
              if (routingState.selectedId) closeSelectedPage()
              routingState.selectedFolderId = null
              routingState.initialRouteDone = false
              clearTrashState()
              routingState.lastAppliedHash = location.hash
            }
          }
        } finally {
          authState.booting = false
        }
        return
      }
      if (fresh) {
        const check = await confirmSignedInAccount(fresh)
        // A reload is under way: the splash stays until it lands.
        if (check === 'blocked') {
          await Promise.all([wasmReady, methodsRequest])
          authState.booting = false
        }
        if (check !== 'proceed') return
      }
      authState.session = fresh ?? cachedSession
      if (fresh) {
        connectionState.networkOnline = true
        cacheJson('session', fresh)
      }
      updateLocalAuthIdentity()
      refreshCollaborationIdentity()
      applyOfflineAccessContext()
      await Promise.all([refreshAccessRelations(), wasmReady])
      rebuildAccessControl()
      try {
        await loadWorkspace()
      } finally {
        authState.booting = false
      }
      if (fresh) void flushQueuedProperties()
      return
    }

    try {
      const fresh = await graphqlMe()
      if (!fresh) {
        await Promise.all([wasmReady, methodsRequest])
        await continueSignedOut(false)
        return
      }
      // FR-SESSION-020: another account's sign-in, single sign-on included,
      // replays nothing of the device owner's; a reload may be under way
      // (FR-SESSION-022).
      if ((await confirmSignedInAccount(fresh)) !== 'proceed') {
        await Promise.all([wasmReady, methodsRequest])
        return
      }
      authState.session = fresh
      connectionState.networkOnline = true
      cacheJson('session', authState.session)
      updateLocalAuthIdentity()
      refreshCollaborationIdentity()
      await Promise.all([refreshAccessRelations(), wasmReady])
      rebuildAccessControl()
      await flushQueuedProperties()
      await loadWorkspace()
    } catch (error) {
      await Promise.all([wasmReady, methodsRequest])
      if (isSessionEndedError(error)) {
        await continueSignedOut(true)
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
    stopUpdateWatcher()
    setSessionEndedHandler(null)
    unwatchSignOut()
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
    clearNotices()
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
