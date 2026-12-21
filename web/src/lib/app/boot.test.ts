import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api } from '@/lib/api/client'
import { graphqlMe } from '@/lib/api/graphql'
import { cacheJson, resetWorkspaceCaches } from '@/lib/api/offline'
import { subscribeConnectionStatus, type SocketStatus } from '@/lib/api/socket'
import { initWasm } from '@/lib/api/wasm'
import type { UserId } from '@/lib/models/ids'
import type { WhoAmI } from '@/lib/models/types'
import {
  rebuildAccessControl,
  refreshAccessRelations,
} from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { layoutState, setMobileSidebarOpen } from '@/lib/app/core/layout.svelte'
import { handleOverlayPopState } from '@/lib/navigation/overlayHistory'
import { routingState } from '@/lib/app/core/routing.svelte'
import { settingsState } from '@/lib/app/workspace/settings.svelte'
import {
  confirmAccountAfterReconnect,
  replayAllowed,
} from '@/lib/app/core/session.svelte'
import { startApp } from './boot'
import {
  loadWorkspace,
  resetDeviceStateForSetup,
} from '@/lib/app/workspace/workspaceLoad'

vi.mock('@/lib/api/wasm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/wasm')>()),
  initWasm: vi.fn(),
}))

vi.mock('@/lib/api/graphql', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/graphql')>()),
  graphqlMe: vi.fn(),
}))

const statusListeners = new Set<
  (status: SocketStatus, detail: string) => void
>()

vi.mock('@/lib/api/socket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/socket')>()),
  subscribeConnectionStatus: vi.fn(
    (listener: (status: SocketStatus, detail: string) => void) => {
      statusListeners.add(listener)
      return () => {
        statusListeners.delete(listener)
      }
    },
  ),
  replayDevicePendingUpdates: vi.fn(async () => {}),
}))

vi.mock('@/lib/app/core/session.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/core/session.svelte')>()),
  confirmAccountAfterReconnect: vi.fn(async () => true),
  replayAllowed: vi.fn(() => true),
}))

vi.mock('@/lib/api/offline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/offline')>()),
  resetWorkspaceCaches: vi.fn(async () => {}),
  pendingDocumentUpdateCount: vi.fn(async () => 0),
  queuedBlobCount: vi.fn(async () => 0),
}))

vi.mock('@/lib/app/core/access.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/core/access.svelte')>()),
  enterPublicMode: vi.fn(async () => false),
  rebuildAccessControl: vi.fn(),
  refreshAccessRelations: vi.fn(async () => {}),
}))

vi.mock('@/lib/app/workspace/workspaceLoad', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/lib/app/workspace/workspaceLoad')
  >()),
  loadWorkspace: vi.fn(async () => {}),
  resetDeviceStateForSetup: vi.fn(),
}))

const ada: WhoAmI = {
  user_id: 'u-ada' as UserId,
  username: 'ada',
  groups: ['member'],
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('startApp parallel boot waterfall', () => {
  let stop: (() => void) | null = null

  beforeEach(() => {
    localStorage.clear()
    authState.booting = true
    authState.bootSettled = false
    authState.bootError = ''
    authState.setupRequired = false
    authState.invitationCode = null
    authState.session = null
    authState.publicMode = false
    authState.ssoError = ''
    connectionState.transportStatus = 'idle'
    statusListeners.clear()
    vi.mocked(initWasm).mockReset()
    vi.mocked(graphqlMe).mockReset()
    vi.mocked(confirmAccountAfterReconnect).mockReset().mockResolvedValue(true)
    vi.mocked(replayAllowed).mockReset().mockReturnValue(true)
    vi.mocked(subscribeConnectionStatus).mockClear()
    vi.mocked(rebuildAccessControl).mockReset()
    vi.mocked(refreshAccessRelations).mockReset().mockResolvedValue()
    vi.mocked(loadWorkspace).mockReset().mockResolvedValue()
    vi.mocked(resetWorkspaceCaches).mockReset().mockResolvedValue()
    vi.mocked(resetDeviceStateForSetup).mockReset()
  })

  afterEach(() => {
    stop?.()
    stop = null
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('starts setup, auth-method, and session HTTP requests before WASM finishes loading', async () => {
    const wasm = deferred<void>()
    vi.mocked(initWasm).mockReturnValue(wasm.promise)
    const authMethods = vi
      .spyOn(api, 'authMethods')
      .mockResolvedValue({ password: true, oidc: null })
    const setupStatus = vi
      .spyOn(api, 'setupStatus')
      .mockResolvedValue({ required: false })
    vi.mocked(graphqlMe).mockResolvedValue(ada)

    stop = startApp()

    await vi.waitFor(() => {
      expect(authMethods).toHaveBeenCalledOnce()
      expect(setupStatus).toHaveBeenCalledOnce()
      expect(graphqlMe).toHaveBeenCalledOnce()
      expect(refreshAccessRelations).toHaveBeenCalledOnce()
    })
    expect(loadWorkspace).not.toHaveBeenCalled()
    expect(rebuildAccessControl).not.toHaveBeenCalled()
    expect(authState.booting).toBe(true)

    wasm.resolve()

    await vi.waitFor(() => {
      expect(authState.booting).toBe(false)
      expect(authState.bootSettled).toBe(true)
    })
    expect(rebuildAccessControl).toHaveBeenCalled()
    expect(loadWorkspace).toHaveBeenCalledOnce()
  })

  it('records bootError when WASM fails while still completing setup detection', async () => {
    vi.mocked(initWasm).mockRejectedValue(new Error('network down'))
    vi.spyOn(api, 'authMethods').mockResolvedValue({
      password: true,
      oidc: null,
    })
    vi.spyOn(api, 'setupStatus').mockResolvedValue({ required: true })

    stop = startApp()

    await vi.waitFor(() => {
      expect(authState.booting).toBe(false)
    })
    expect(authState.setupRequired).toBe(true)
    expect(authState.bootError).toBe('WASM failed to load: network down')
    expect(resetWorkspaceCaches).toHaveBeenCalledOnce()
    expect(resetDeviceStateForSetup).toHaveBeenCalledOnce()
    expect(graphqlMe).not.toHaveBeenCalled()
  })
  it('refreshes the session after a WebSocket reconnect so synced groups apply without reloading', async () => {
    vi.mocked(initWasm).mockResolvedValue(undefined)
    vi.spyOn(api, 'authMethods').mockResolvedValue({
      password: true,
      oidc: null,
    })
    vi.spyOn(api, 'setupStatus').mockResolvedValue({ required: false })
    vi.mocked(graphqlMe).mockResolvedValue(ada)

    stop = startApp()

    await vi.waitFor(() => {
      expect(authState.booting).toBe(false)
      expect(authState.session?.user_id).toBe(ada.user_id)
    })

    const notifSpy = vi.spyOn(workspace, 'myNotifications').mockResolvedValue({
      items: [],
      next_cursor: null,
      read_cursor: null,
    })

    const emit = (status: SocketStatus) => {
      for (const listener of statusListeners) listener(status, '')
    }
    emit('open')
    expect(confirmAccountAfterReconnect).not.toHaveBeenCalled()
    expect(notifSpy).not.toHaveBeenCalled()
    emit('connecting')
    emit('open')
    expect(confirmAccountAfterReconnect).toHaveBeenCalledOnce()
    await vi.waitFor(() => {
      expect(notifSpy).toHaveBeenCalledOnce()
    })
  })
  it('confirms an unconfirmed offline session on the first WebSocket open', async () => {
    vi.mocked(initWasm).mockResolvedValue(undefined)
    vi.spyOn(api, 'authMethods').mockResolvedValue({
      password: true,
      oidc: null,
    })
    vi.spyOn(api, 'setupStatus').mockResolvedValue({ required: false })
    vi.mocked(graphqlMe).mockResolvedValue(ada)
    vi.mocked(replayAllowed).mockReturnValue(false)

    stop = startApp()

    await vi.waitFor(() => {
      expect(authState.booting).toBe(false)
      expect(authState.session?.user_id).toBe(ada.user_id)
    })

    for (const listener of statusListeners) listener('open', '')
    expect(confirmAccountAfterReconnect).toHaveBeenCalledOnce()
  })

  it('syncs routes on popstate and detaches the listener on teardown', async () => {
    vi.mocked(initWasm).mockResolvedValue(undefined)
    vi.spyOn(api, 'authMethods').mockResolvedValue({
      password: true,
      oidc: null,
    })
    vi.spyOn(api, 'setupStatus').mockResolvedValue({ required: false })
    vi.mocked(graphqlMe).mockResolvedValue(ada)

    stop = startApp()
    await vi.waitFor(() => {
      expect(authState.booting).toBe(false)
      expect(authState.session?.user_id).toBe(ada.user_id)
    })

    routingState.initialRouteDone = true
    routingState.lastAppliedHash = '#/'
    settingsState.settingsOpen = false
    window.history.replaceState(null, '', '#/settings/account')
    window.dispatchEvent(new PopStateEvent('popstate'))

    await vi.waitFor(() => {
      expect(settingsState.settingsOpen).toBe(true)
    })

    stop()
    stop = null
    window.history.replaceState(null, '', '#/')
    window.dispatchEvent(new PopStateEvent('popstate'))
    await Promise.resolve()
    expect(settingsState.settingsOpen).toBe(true)
    settingsState.settingsOpen = false
  })

  it('closes the mobile sidebar on popstate without changing route and detaches on teardown', async () => {
    vi.mocked(initWasm).mockResolvedValue(undefined)
    vi.spyOn(api, 'authMethods').mockResolvedValue({
      password: true,
      oidc: null,
    })
    vi.spyOn(api, 'setupStatus').mockResolvedValue({ required: false })
    vi.mocked(graphqlMe).mockResolvedValue(ada)
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query === '(max-width: 860px)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(() => false),
      })),
    })

    try {
      stop = startApp()
      await vi.waitFor(() => {
        expect(authState.booting).toBe(false)
        expect(authState.session?.user_id).toBe(ada.user_id)
      })

      routingState.initialRouteDone = true
      routingState.lastAppliedHash = '#/settings/account'
      settingsState.settingsOpen = true
      window.history.replaceState(null, '', '#/settings/account')

      setMobileSidebarOpen(true)
      expect(layoutState.mobileSidebarOpen).toBe(true)
      expect(window.history.state).toMatchObject({
        planrsOverlays: [expect.any(Number)],
      })

      await new Promise<void>((resolve) => {
        window.addEventListener('popstate', () => resolve(), { once: true })
        window.history.back()
      })

      expect(layoutState.mobileSidebarOpen).toBe(false)
      expect(settingsState.settingsOpen).toBe(true)
      expect(window.location.hash).toBe('#/settings/account')

      stop()
      stop = null
      setMobileSidebarOpen(true)
      expect(window.history.state).toBeNull()
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
      await Promise.resolve()
      expect(layoutState.mobileSidebarOpen).toBe(true)
    } finally {
      handleOverlayPopState(new PopStateEvent('popstate', { state: null }))
      layoutState.mobileSidebarOpen = false
      settingsState.settingsOpen = false
      Reflect.deleteProperty(window, 'matchMedia')
    }
  })

  it('boots immediately into cached workspace when offline or when server returns 500 or proxy 401', async () => {
    vi.mocked(initWasm).mockResolvedValue(undefined)
    cacheJson('session', ada)
    const setupSpy = vi.spyOn(api, 'setupStatus')
    const methodsSpy = vi.spyOn(api, 'authMethods')
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)

    stop = startApp()
    await vi.waitFor(() => {
      expect(authState.booting).toBe(false)
      expect(authState.session?.user_id).toBe(ada.user_id)
    })
    expect(connectionState.networkOnline).toBe(false)
    expect(setupSpy).not.toHaveBeenCalled()
    expect(methodsSpy).not.toHaveBeenCalled()
    expect(graphqlMe).not.toHaveBeenCalled()
    expect(loadWorkspace).toHaveBeenCalledOnce()

    stop()
    stop = null
    authState.booting = true
    authState.session = null
    connectionState.networkOnline = true
    vi.mocked(loadWorkspace).mockClear()
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
    setupSpy.mockRejectedValue(new ApiError(500, 'Server crashed'))
    methodsSpy.mockRejectedValue(new ApiError(502, 'Bad Gateway'))
    vi.mocked(graphqlMe).mockRejectedValue(
      new ApiError(
        401,
        'Proxy login required',
        undefined,
        undefined,
        false,
        true,
      ),
    )

    stop = startApp()
    await vi.waitFor(() => {
      expect(authState.booting).toBe(false)
      expect(authState.session?.user_id).toBe(ada.user_id)
    })
    expect(connectionState.networkOnline).toBe(false)
    expect(loadWorkspace).toHaveBeenCalledOnce()
  })
})
