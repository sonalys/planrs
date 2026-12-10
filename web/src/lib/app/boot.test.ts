import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api/client'
import { graphqlMe } from '@/lib/api/graphql'
import { resetWorkspaceCaches } from '@/lib/api/offline'
import { initWasm } from '@/lib/api/wasm'
import type { UserId } from '@/lib/models/ids'
import type { WhoAmI } from '@/lib/models/types'
import { rebuildAccessControl, refreshAccessRelations } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { startApp } from './boot'
import { loadWorkspace, resetDeviceStateForSetup } from '@/lib/app/workspace/workspaceLoad'

vi.mock('@/lib/api/wasm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/wasm')>()),
  initWasm: vi.fn(),
}))

vi.mock('@/lib/api/graphql', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/graphql')>()),
  graphqlMe: vi.fn(),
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
  ...(await importOriginal<typeof import('@/lib/app/workspace/workspaceLoad')>()),
  loadWorkspace: vi.fn(async () => {}),
  resetDeviceStateForSetup: vi.fn(),
}))

vi.mock('@/lib/app/page/pageProperties.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/page/pageProperties.svelte')>()),
  flushQueuedProperties: vi.fn(async () => true),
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
    vi.mocked(initWasm).mockReset()
    vi.mocked(graphqlMe).mockReset()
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

    // WASM-backed workspace load and access control rebuild must wait for WASM.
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
})
