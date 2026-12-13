import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api } from '@/lib/api/client'
import { graphqlMe } from '@/lib/api/graphql'
import {
  cacheJson,
  clearDeviceData,
  pendingDocumentUpdateCount,
  queuedBlobCount,
  queueAppearancePatch,
  queuePropertyPatch,
  readAppearancePatch,
  readJson,
  readPropertyPatches,
  SIGNED_OUT_KEY,
  stopDeviceWrites,
} from '@/lib/api/offline'
import { setSessionEndedHandler } from '@/lib/api/sessionEnd'
import { reconnectAccess } from '@/lib/api/socket'
import { documentId, type UserId } from '@/lib/models/ids'
import type { AccessRelation, WhoAmI } from '@/lib/models/types'
import { applyAccessRelations } from './access.svelte'
import { authState } from './auth.svelte'
import {
  connectionState,
  countUnsentChanges,
  flushWorkspaceQueues,
  workspace,
} from './connection.svelte'
import { dialogsState } from './dialogs.svelte'
import {
  adoptSignOutFromAddress,
  confirmAccountAfterReconnect,
  confirmSignedInAccount,
  deviceDataOnHold,
  discardOtherAccountChanges,
  endedSignInNotice,
  handleSessionEnded,
  isSignedOutMarked,
  readDeviceOwner,
  replayAllowed,
  requestSignOut,
  sessionState,
  signOut,
  signOutKeepingDeviceData,
  watchSignOutInOtherTabs,
} from './session.svelte'
import { registerCoreLifecycle } from './lifecycle'
import {
  resetThemeStateForSignOut,
  STORAGE_KEY as THEME_STORAGE_KEY,
  setThemePreference,
  syncThemeFromStorage,
  themeState,
} from './theme.svelte'

vi.mock('@/lib/api/offline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/offline')>()),
  clearDeviceData: vi.fn(async () => {}),
  pendingDocumentUpdateCount: vi.fn(async () => 0),
  queuedBlobCount: vi.fn(async () => 0),
  stopDeviceWrites: vi.fn(),
}))

vi.mock('@/lib/api/socket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/socket')>()),
  reconnectAccess: vi.fn(),
}))

vi.mock('@/lib/api/graphql', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/graphql')>()),
  graphqlMe: vi.fn(),
}))

/*
 * Requirements: signing out ends the session, clears the device, and keeps
 * single sign-on from starting by itself; an ended session keeps the
 * member's unsent changes and cached access until they sign in again; and
 * another account never replays or sees the device owner's data
 * (session.spec.md).
 */

const ada: WhoAmI = { user_id: 'u-ada' as UserId, username: 'ada' }
const bob: WhoAmI = { user_id: 'u-bob' as UserId, username: 'bob' }
const relation = {
  subject_id: 'u-ada',
  object_type: 'document',
  object_id: '0190a000-0000-7000-8000-000000000c02',
  relation: 'editor',
} as unknown as AccessRelation

/** The device holds `count` unsent changes (queued relation edits). */
function unsent(count: number): void {
  vi.spyOn(workspace, 'pendingDocuments').mockReturnValue(0)
  vi.spyOn(workspace, 'pendingMutations').mockReturnValue(count)
}

let replace: ReturnType<typeof vi.fn>
let reload: ReturnType<typeof vi.fn>

beforeEach(async () => {
  // Leave any state an earlier test left behind.
  await confirmSignedInAccount(ada)
  localStorage.clear()
  replace = vi.fn()
  reload = vi.fn()
  vi.stubGlobal('location', {
    hash: '#/page/1',
    search: '',
    pathname: '/app/',
    assign: vi.fn(),
    replace,
    reload,
  })
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
  unsent(0)
  vi.mocked(clearDeviceData).mockReset().mockResolvedValue()
  vi.mocked(pendingDocumentUpdateCount).mockReset().mockResolvedValue(0)
  vi.mocked(queuedBlobCount).mockReset().mockResolvedValue(0)
  vi.mocked(stopDeviceWrites).mockReset()
  vi.mocked(reconnectAccess).mockReset()
  authState.session = null
  authState.publicMode = false
  authState.localAuth = null
  authState.bootSettled = false
  authState.loginUsername = ''
  connectionState.networkOnline = true
  sessionState.signingOut = false
  sessionState.signOutError = ''
  document.head.innerHTML =
    '<meta name="color-scheme" content="light dark" />'
  setThemePreference('system')
  syncThemeFromStorage()
  setSessionEndedHandler(() => void handleSessionEnded())
})

afterEach(() => {
  setSessionEndedHandler(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('the signed-out mark', () => {
  // FR-SESSION-006
  it('is read from local storage and cleared by the next sign-in', async () => {
    expect(isSignedOutMarked()).toBe(false)
    localStorage.setItem(SIGNED_OUT_KEY, '1')
    expect(isSignedOutMarked()).toBe(true)
    await confirmSignedInAccount(ada)
    expect(isSignedOutMarked()).toBe(false)
  })
})

describe('the device owner', () => {
  it('is nobody on a device without data', () => {
    expect(readDeviceOwner()).toBeNull()
  })

  it('comes from the cached session on an older device, else the offline verifier', () => {
    cacheJson('session', { ...ada, groups: ['member'] })
    expect(readDeviceOwner()).toEqual({ user_id: 'u-ada', username: 'ada' })
    expect(readJson('deviceOwner', null)).toEqual({
      user_id: 'u-ada',
      username: 'ada',
    })

    localStorage.clear()
    cacheJson('localAuth', { ...bob, groups: ['member'], salt: 's', verifier: 'v' })
    expect(readDeviceOwner()).toEqual({ user_id: 'u-bob', username: 'bob' })
  })

  it('is recorded at every sign-in', async () => {
    expect(await confirmSignedInAccount(ada)).toBe('proceed')
    expect(readJson('deviceOwner', null)).toEqual({
      user_id: 'u-ada',
      username: 'ada',
    })
  })
})

describe('another account', () => {
  beforeEach(() => {
    cacheJson('deviceOwner', { user_id: 'u-ada', username: 'ada' })
  })

  it('lets the device owner proceed without clearing anything', async () => {
    unsent(3)
    expect(await confirmSignedInAccount(ada)).toBe('proceed')
    expect(clearDeviceData).not.toHaveBeenCalled()
    expect(sessionState.otherAccount).toBeNull()
  })

  // FR-SESSION-022
  it('deletes the device data and reloads as the new owner when nothing is unsent', async () => {
    localStorage.setItem(SIGNED_OUT_KEY, '1')
    // The reload drops the previous account's in-memory data; nothing goes on.
    expect(await confirmSignedInAccount(bob)).toBe('reloading')
    expect(clearDeviceData).toHaveBeenCalledOnce()
    expect(readDeviceOwner()).toEqual({ user_id: 'u-bob', username: 'bob' })
    expect(isSignedOutMarked()).toBe(false)
    expect(sessionState.otherAccount).toBeNull()
    expect(reload).toHaveBeenCalledOnce()
    expect(replayAllowed()).toBe(false)
  })

  // FR-SESSION-021
  it('waits for the choice when the unsent changes cannot be counted', async () => {
    vi.mocked(pendingDocumentUpdateCount).mockRejectedValue(
      new Error('Offline storage is unavailable'),
    )
    expect(await confirmSignedInAccount(bob)).toBe('blocked')
    expect(sessionState.otherAccount).toEqual({
      ownerUsername: 'ada',
      unsentCount: null,
    })
    expect(clearDeviceData).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
    expect(readDeviceOwner()?.user_id).toBe('u-ada')
  })

  // FR-SESSION-020, FR-SESSION-021
  it('waits for the choice and replays nothing when changes are unsent', async () => {
    unsent(3)
    cacheJson('accessRelations', [relation])
    const flush = vi.spyOn(workspace, 'flushMutations').mockResolvedValue()

    expect(await confirmSignedInAccount(bob)).toBe('blocked')
    expect(sessionState.otherAccount).toEqual({
      ownerUsername: 'ada',
      unsentCount: 3,
    })
    expect(clearDeviceData).not.toHaveBeenCalled()
    expect(reconnectAccess).not.toHaveBeenCalled()
    expect(readDeviceOwner()?.user_id).toBe('u-ada')
    expect(deviceDataOnHold()).toBe(true)

    // A snapshot arriving meanwhile neither replays nor replaces anything.
    applyAccessRelations([])
    expect(flush).not.toHaveBeenCalled()
    expect(readJson('accessRelations', null)).toEqual([relation])
  })

  // FR-SESSION-021
  it('deletes the device data and opens the new account on request', async () => {
    unsent(3)
    await confirmSignedInAccount(bob)
    await discardOtherAccountChanges()
    expect(clearDeviceData).toHaveBeenCalledOnce()
    expect(readDeviceOwner()).toEqual({ user_id: 'u-bob', username: 'bob' })
    expect(sessionState.otherAccount).toBeNull()
    expect(reload).toHaveBeenCalledOnce()
  })

  // FR-SESSION-021, FR-SESSION-006
  it('signs out keeping the device data on request', async () => {
    unsent(3)
    const logout = vi.spyOn(api, 'logout').mockResolvedValue()
    await confirmSignedInAccount(bob)
    expect(await signOutKeepingDeviceData()).toBe(true)
    expect(logout).toHaveBeenCalledWith()
    expect(clearDeviceData).not.toHaveBeenCalled()
    expect(isSignedOutMarked()).toBe(true)
    expect(sessionState.otherAccount).toBeNull()
    expect(readDeviceOwner()?.user_id).toBe('u-ada')
    expect(replace).toHaveBeenCalledWith('/app/?signed_out=1')
  })
})

describe('an ended session', () => {
  // FR-SESSION-010, FR-SESSION-011, FR-SESSION-012
  it('shows the sign-in screen for the member and keeps their data', async () => {
    const logout = vi.spyOn(api, 'logout').mockResolvedValue()
    unsent(2)
    cacheJson('accessRelations', [relation])
    authState.session = ada
    // A password left from the last sign-in must not be offered again.
    authState.loginPassword = 'ada-password'

    await handleSessionEnded()

    expect(authState.session).toBeNull()
    expect(authState.loginUsername).toBe('ada')
    expect(authState.loginPassword).toBe('')
    expect(sessionState.ended).toBe(true)
    expect(sessionState.endedUsername).toBe('ada')
    expect(sessionState.unsentCount).toBe(2)
    expect(readJson('accessRelations', null)).toEqual([relation])
    expect(clearDeviceData).not.toHaveBeenCalled()
    expect(logout).not.toHaveBeenCalled()

    // Snapshots keep the cached access while the session is over.
    applyAccessRelations([])
    expect(readJson('accessRelations', null)).toEqual([relation])
  })

  // FR-SESSION-011, FR-REL-049
  it('keeps a property patch the server refused because the session ended', async () => {
    const id = documentId('0190a000-0000-7000-8000-000000000c01')
    queuePropertyPatch(id, { done: true })
    authState.session = ada
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ errors: [{ message: 'Unauthorized' }] }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    await flushWorkspaceQueues()

    expect(readPropertyPatches()).toEqual([
      expect.objectContaining({ id, properties: { done: true } }),
    ])
    expect(sessionState.ended).toBe(true)
  })

  // FR-SESSION-002, FR-SESSION-011, FR-REL-044
  it('counts and preserves a queued appearance patch when the session ends', async () => {
    queueAppearancePatch({ theme_selection: 'installed' })
    authState.session = ada
    expect(await countUnsentChanges()).toBe(1)

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ errors: [{ message: 'Unauthorized' }] }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    await flushWorkspaceQueues()

    expect(readAppearancePatch()?.patch).toEqual({
      theme_selection: 'installed',
    })
    expect(sessionState.ended).toBe(true)
  })

  // FR-SESSION-016
  it('clears an ended cookie for a visitor, keeping the device data', async () => {
    const logout = vi.spyOn(api, 'logout').mockResolvedValue()
    authState.publicMode = true

    await handleSessionEnded()

    expect(logout).toHaveBeenCalledWith()
    expect(reconnectAccess).toHaveBeenCalledOnce()
    expect(clearDeviceData).not.toHaveBeenCalled()
    expect(sessionState.ended).toBe(false)
    expect(authState.publicMode).toBe(true)
  })

  // FR-SESSION-014
  it("keeps the sign-in screen up for the owner's unsent changes", async () => {
    const logout = vi.spyOn(api, 'logout').mockResolvedValue()
    cacheJson('deviceOwner', { user_id: 'u-ada', username: 'ada' })
    unsent(4)

    await handleSessionEnded()

    expect(sessionState.ended).toBe(true)
    expect(sessionState.endedUsername).toBe('ada')
    expect(sessionState.unsentCount).toBe(4)
    expect(authState.loginUsername).toBe('ada')
    expect(logout).not.toHaveBeenCalled()
  })

  // FR-SESSION-013
  it('ends when the device owner signs in again', async () => {
    authState.session = ada
    await handleSessionEnded()
    expect(await confirmSignedInAccount(ada)).toBe('proceed')
    expect(sessionState.ended).toBe(false)
    expect(deviceDataOnHold()).toBe(true) // nobody is signed in yet
    authState.session = ada
    expect(deviceDataOnHold()).toBe(false)
  })
})

describe('signing out', () => {
  // FR-SESSION-002
  it('does nothing while the device is offline', async () => {
    const logout = vi.spyOn(api, 'logout').mockResolvedValue()
    connectionState.networkOnline = false
    expect(await signOut()).toBe(false)
    connectionState.networkOnline = true
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    expect(await signOut()).toBe(false)
    expect(logout).not.toHaveBeenCalled()
  })

  // FR-SESSION-005
  it('keeps everything and says so when the server does not confirm', async () => {
    vi.spyOn(api, 'logout').mockRejectedValue(new ApiError(500, 'down'))
    expect(await signOut()).toBe(false)
    expect(sessionState.signOutError).not.toBe('')
    expect(sessionState.signingOut).toBe(false)
    expect(clearDeviceData).not.toHaveBeenCalled()
    expect(isSignedOutMarked()).toBe(false)
    expect(replace).not.toHaveBeenCalled()
  })

  // FR-SESSION-004, FR-SESSION-006
  it('ends the session, clears the device, marks the sign-out, and reloads', async () => {
    let markedDuringRequest: boolean | null = null
    const logout = vi.spyOn(api, 'logout').mockImplementation(async () => {
      markedDuringRequest = isSignedOutMarked()
    })

    expect(await signOut()).toBe(true)

    expect(logout).toHaveBeenCalledWith({ forgetDevice: true })
    expect(markedDuringRequest).toBe(false)
    expect(clearDeviceData).toHaveBeenCalledOnce()
    expect(isSignedOutMarked()).toBe(true)
    expect(replace).toHaveBeenCalledWith('/app/?signed_out=1')
  })

  // FR-SESSION-008: the server ends the session's connections before the
  // logout response arrives; that 4401 must not turn the sign-out into an
  // ended session.
  it('ignores the session ending while it signs out', async () => {
    authState.session = ada
    vi.spyOn(api, 'logout').mockImplementation(async () => {
      await handleSessionEnded()
    })

    expect(await signOut()).toBe(true)

    expect(sessionState.ended).toBe(false)
    expect(replace).toHaveBeenCalledWith('/app/?signed_out=1')
  })

  // FR-SESSION-009
  it('preserves an explicit dark or light preference across sign-out and storage clear', async () => {
    setThemePreference('dark')
    vi.spyOn(api, 'logout').mockImplementation(async () => {
      // Simulate browser Clear-Site-Data: "storage" clearing localStorage.
      localStorage.clear()
    })

    expect(await signOut()).toBe(true)

    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark')
    expect(replace).toHaveBeenCalledWith('/app/?signed_out=1&color_scheme=dark')

    sessionState.signingOut = false
    setThemePreference('light')
    expect(await signOut()).toBe(true)
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light')
    expect(replace).toHaveBeenLastCalledWith(
      '/app/?signed_out=1&color_scheme=light',
    )
  })
})

describe('the ended-session notice', () => {
  afterEach(() => {
    sessionState.ended = false
    sessionState.unsentCount = 0
  })

  // FR-SESSION-010
  it('says how many unsent changes sync after signing in', () => {
    expect(endedSignInNotice()).toBe('')
    sessionState.ended = true
    expect(endedSignInNotice()).toBe(
      'Your session ended. Sign in again to continue.',
    )
    sessionState.unsentCount = 1
    expect(endedSignInNotice()).toContain('sync 1 unsent change from')
    sessionState.unsentCount = 4
    expect(endedSignInNotice()).toBe(
      'Your session ended. Sign in to sync 4 unsent changes from this device.',
    )
  })
})

describe('the sign-out action', () => {
  afterEach(() => {
    dialogsState.confirmDialog = null
  })

  // FR-SESSION-003
  it('signs out directly when nothing is unsent', async () => {
    const logout = vi.spyOn(api, 'logout').mockResolvedValue()
    await requestSignOut()
    expect(dialogsState.confirmDialog).toBeNull()
    expect(logout).toHaveBeenCalledWith({ forgetDevice: true })
    expect(replace).toHaveBeenCalledWith('/app/?signed_out=1')
  })

  // FR-SESSION-003
  it('says how many changes will be lost and signs out only once confirmed', async () => {
    const logout = vi.spyOn(api, 'logout').mockResolvedValue()
    unsent(3)

    await requestSignOut()

    const dialog = dialogsState.confirmDialog
    expect(dialog?.message).toContain('3 unsent changes')
    expect(dialog?.confirmLabel).toBe('Sign out')
    expect(logout).not.toHaveBeenCalled()

    await dialog?.action()
    expect(logout).toHaveBeenCalledWith({ forgetDevice: true })
    expect(replace).toHaveBeenCalledWith('/app/?signed_out=1')
  })

  // FR-SESSION-003
  it('names a single unsent change in the singular', async () => {
    unsent(1)
    await requestSignOut()
    expect(dialogsState.confirmDialog?.message).toContain(
      "1 unsent change on this device hasn't reached the server",
    )
  })

  // FR-SESSION-002, FR-SESSION-003
  it('does nothing while the device is offline', async () => {
    const logout = vi.spyOn(api, 'logout').mockResolvedValue()
    unsent(3)
    connectionState.networkOnline = false
    await requestSignOut()
    connectionState.networkOnline = true
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    await requestSignOut()
    expect(dialogsState.confirmDialog).toBeNull()
    expect(logout).not.toHaveBeenCalled()
  })
})

describe('signing out in another tab', () => {
  function signOutElsewhere(key = SIGNED_OUT_KEY, newValue: string | null = '1') {
    window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
  }

  // FR-SESSION-008
  it('keeps the sign-out from the address even when storage loses the mark', async () => {
    const replaceState = vi.spyOn(history, 'replaceState').mockImplementation(() => {})
    try {
      vi.stubGlobal('location', {
        hash: '#/',
        search: '?signed_out=1&theme=dark',
        pathname: '/app/',
        replace,
        reload,
      })
      adoptSignOutFromAddress()
      expect(localStorage.getItem(SIGNED_OUT_KEY)).not.toBeNull()
      // The parameter leaves the address; the route and other parameters stay.
      expect(replaceState).toHaveBeenCalledWith(null, '', '/app/?theme=dark#/')

      // `Clear-Site-Data` applied late removes the stored mark.
      localStorage.clear()
      expect(isSignedOutMarked()).toBe(true)

      // The next sign-in ends it.
      await confirmSignedInAccount(ada)
      expect(isSignedOutMarked()).toBe(false)
    } finally {
      replaceState.mockRestore()
    }
  })

  // FR-SESSION-009
  it('restores explicit color_scheme from the sign-out address and drops both params', () => {
    const replaceState = vi
      .spyOn(history, 'replaceState')
      .mockImplementation(() => {})
    try {
      localStorage.clear()
      setThemePreference('system')
      vi.stubGlobal('location', {
        hash: '#/',
        search: '?signed_out=1&color_scheme=dark&keep=1',
        pathname: '/app/',
        replace,
        reload,
      })

      adoptSignOutFromAddress()

      expect(themeState.preference).toBe('dark')
      expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark')
      expect(
        document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
          ?.content,
      ).toBe('dark')
      expect(replaceState).toHaveBeenCalledWith(null, '', '/app/?keep=1#/')
    } finally {
      replaceState.mockRestore()
    }
  })

  // FR-SESSION-007, FR-SESSION-009
  it('carries an explicit appearance override when reloading for sign-out in another tab', () => {
    setThemePreference('dark')
    authState.session = ada
    const stop = watchSignOutInOtherTabs()
    try {
      signOutElsewhere()
      expect(replace).toHaveBeenCalledWith(
        '/app/?signed_out=1&color_scheme=dark',
      )
    } finally {
      stop()
    }
  })

  it('leaves an ordinary address alone', () => {
    const replaceState = vi.spyOn(history, 'replaceState').mockImplementation(() => {})
    try {
      adoptSignOutFromAddress()
      expect(replaceState).not.toHaveBeenCalled()
      expect(isSignedOutMarked()).toBe(false)
    } finally {
      replaceState.mockRestore()
    }
  })

  // FR-SESSION-007
  it('reloads a signed-in tab to the sign-in screen', () => {
    const stop = watchSignOutInOtherTabs()
    signOutElsewhere()
    expect(replace).not.toHaveBeenCalled()

    authState.session = ada
    signOutElsewhere('planrs:offline:session')
    signOutElsewhere(SIGNED_OUT_KEY, null)
    expect(replace).not.toHaveBeenCalled()
    expect(stopDeviceWrites).not.toHaveBeenCalled()
    signOutElsewhere()
    expect(replace).toHaveBeenCalledWith('/app/?signed_out=1')
    // Nothing is flushed to the device on the way out.
    expect(stopDeviceWrites).toHaveBeenCalledOnce()
    expect(vi.mocked(stopDeviceWrites).mock.invocationCallOrder[0]).toBeLessThan(
      replace.mock.invocationCallOrder[0],
    )

    stop()
    signOutElsewhere()
    expect(replace).toHaveBeenCalledOnce()
  })

  // FR-SESSION-020
  it('reloads a signed-in tab when another account signs in elsewhere', () => {
    const stop = watchSignOutInOtherTabs()
    try {
      const bobJson = JSON.stringify({ user_id: 'u-bob', username: 'bob' })
      // Nobody signed in here: nothing to reload.
      signOutElsewhere('planrs:offline:deviceOwner', bobJson)
      expect(reload).not.toHaveBeenCalled()

      authState.session = ada
      // The same member, a cleared key, or malformed data change nothing.
      signOutElsewhere(
        'planrs:offline:session',
        JSON.stringify({ ...ada, display_name: 'Ada' }),
      )
      signOutElsewhere('planrs:offline:deviceOwner', null)
      signOutElsewhere('planrs:offline:session', '{')
      expect(reload).not.toHaveBeenCalled()
      expect(stopDeviceWrites).not.toHaveBeenCalled()

      signOutElsewhere('planrs:offline:session', bobJson)
      expect(stopDeviceWrites).toHaveBeenCalledOnce()
      expect(reload).toHaveBeenCalledOnce()

      signOutElsewhere('planrs:offline:deviceOwner', bobJson)
      expect(reload).toHaveBeenCalledTimes(2)
    } finally {
      stop()
    }
  })
})

describe("replaying the device owner's changes", () => {
  // FR-SESSION-020
  it('waits until the server confirmed the signed-in account', async () => {
    vi.resetModules()
    const session = await import('./session.svelte')
    const auth = await import('./auth.svelte')
    // A cached session restored offline is not a confirmation.
    auth.authState.session = ada
    expect(session.replayAllowed()).toBe(false)
    expect(await session.confirmSignedInAccount(ada)).toBe('proceed')
    expect(session.replayAllowed()).toBe(true)
  })

  // FR-SESSION-020
  it("sends no queued change under another account's cookie", async () => {
    cacheJson('deviceOwner', { user_id: 'u-ada', username: 'ada' })
    unsent(1)
    const id = documentId('0190a000-0000-7000-8000-000000000c03')
    queuePropertyPatch(id, { done: true })
    const send = vi.spyOn(workspace, 'updateDocumentProperties')

    expect(await confirmSignedInAccount(bob)).toBe('blocked')
    authState.session = bob
    expect(replayAllowed()).toBe(false)

    expect(await flushWorkspaceQueues()).toBe(false)
    expect(await workspace.flushDocumentMutations()).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(readPropertyPatches()).toEqual([
      expect.objectContaining({ id, properties: { done: true } }),
    ])
  })

  // FR-SESSION-011
  it('stops when the session ends until the member signs in again', async () => {
    authState.session = ada
    expect(replayAllowed()).toBe(true)
    await handleSessionEnded()
    // Signing in offline does not confirm the account with the server.
    sessionState.ended = false
    authState.session = ada
    expect(replayAllowed()).toBe(false)
    expect(await flushWorkspaceQueues()).toBe(false)

    expect(await confirmSignedInAccount(ada)).toBe('proceed')
    expect(replayAllowed()).toBe(true)
  })
})

describe('the connection coming back', () => {
  // FR-SESSION-010
  it("ends the member's session when the server answers as nobody", async () => {
    vi.mocked(graphqlMe).mockResolvedValue(null)
    authState.session = ada

    expect(await confirmAccountAfterReconnect()).toBe(false)

    expect(sessionState.ended).toBe(true)
    expect(sessionState.endedUsername).toBe('ada')
    expect(authState.session).toBeNull()
    expect(replayAllowed()).toBe(false)
  })

  // FR-SESSION-010
  it("ends it when the cookie is another account's", async () => {
    vi.mocked(graphqlMe).mockResolvedValue(bob)
    authState.session = ada

    expect(await confirmAccountAfterReconnect()).toBe(false)

    expect(sessionState.ended).toBe(true)
    expect(clearDeviceData).not.toHaveBeenCalled()
  })

  // FR-SESSION-020
  it('confirms an unconfirmed member and reconnects so held updates replay', async () => {
    authState.session = ada
    await handleSessionEnded()
    sessionState.ended = false
    authState.session = ada
    vi.mocked(graphqlMe).mockResolvedValue(ada)

    expect(await confirmAccountAfterReconnect()).toBe(true)

    expect(replayAllowed()).toBe(true)
    expect(reconnectAccess).toHaveBeenCalledOnce()
  })

  // FR-SESSION-018, FR-OIDC-036
  it('updates cached session groups and profile when reconnect confirms changed groups', async () => {
    authState.session = {
      user_id: 'u-ada' as UserId,
      username: 'ada',
      groups: ['member'],
      first_name: 'Ada',
      last_name: null,
      avatar_url: null,
    }
    await confirmSignedInAccount(authState.session)
    const synced: WhoAmI = {
      user_id: 'u-ada' as UserId,
      username: 'ada',
      groups: ['admin', 'engineering'],
      first_name: 'Augusta',
      last_name: 'King',
      avatar_url: 'https://id.example.com/ada.png',
    }
    vi.mocked(graphqlMe).mockResolvedValue(synced)

    expect(await confirmAccountAfterReconnect()).toBe(true)

    expect(authState.session?.groups).toEqual(['admin', 'engineering'])
    expect(authState.session?.first_name).toBe('Augusta')
    expect(authState.session?.last_name).toBe('King')
    expect(readJson<WhoAmI | null>('session', null)?.groups).toEqual([
      'admin',
      'engineering',
    ])
    expect(
      readJson<{ groups?: string[] } | null>('offlineAccess', null)?.groups,
    ).toEqual(['admin', 'engineering'])
  })
})

describe('images queued on the device', () => {
  beforeEach(() => {
    dialogsState.confirmDialog = null
  })

  // FR-IMAGE-034, FR-SESSION-003
  it('counts them when signing out', async () => {
    vi.mocked(queuedBlobCount).mockResolvedValue(2)
    await requestSignOut()
    expect(dialogsState.confirmDialog?.message).toContain('2 unsent changes')
  })

  // FR-IMAGE-034, FR-SESSION-010, FR-SESSION-011
  it('counts and keeps them when the session ends', async () => {
    vi.mocked(pendingDocumentUpdateCount).mockResolvedValue(1)
    vi.mocked(queuedBlobCount).mockResolvedValue(2)
    authState.session = ada
    await handleSessionEnded()
    expect(sessionState.unsentCount).toBe(3)
    expect(clearDeviceData).not.toHaveBeenCalled()
    expect(replayAllowed()).toBe(false)
  })

  // FR-IMAGE-034, FR-SESSION-020, FR-SESSION-021: another account neither
  // sends nor deletes them without the choice, also when they cannot be
  // counted.
  it('keep the device data for its owner when another account signs in', async () => {
    cacheJson('deviceOwner', { user_id: 'u-ada', username: 'ada' })
    vi.mocked(queuedBlobCount).mockResolvedValue(1)
    expect(await confirmSignedInAccount(bob)).toBe('blocked')
    expect(sessionState.otherAccount).toEqual({
      ownerUsername: 'ada',
      unsentCount: 1,
    })
    expect(clearDeviceData).not.toHaveBeenCalled()
    expect(replayAllowed()).toBe(false)

    vi.mocked(queuedBlobCount).mockRejectedValue(new Error('IndexedDB is unavailable'))
    expect(await confirmSignedInAccount(bob)).toBe('blocked')
    expect(sessionState.otherAccount?.unsentCount).toBeNull()
  })

  // FR-SESSION-010, FR-SESSION-011, FR-REL-044: ended session with `boot.ts`-wired
  // `onSessionClear` (`resetThemeStateForSignOut`) preserves queued appearancePatch
  // and counts it in `sessionState.unsentCount`.
  it('preserves queued appearance changes when a session ends with onSessionClear wired', async () => {
    registerCoreLifecycle({
      onSessionClear: () => {
        resetThemeStateForSignOut()
      },
    })
    queueAppearancePatch({
      theme_selection: 'installed',
      theme_installation_id: 't-ocean',
    })
    authState.session = ada

    await handleSessionEnded()

    expect(readAppearancePatch()?.patch).toEqual({
      theme_selection: 'installed',
      theme_installation_id: 't-ocean',
    })
    expect(sessionState.ended).toBe(true)
    expect(sessionState.unsentCount).toBe(1)
    expect(clearDeviceData).not.toHaveBeenCalled()
  })
})
