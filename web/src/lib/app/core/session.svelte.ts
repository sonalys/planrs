import { api } from '@/lib/api/client'
import { clearAndroidSessionData } from '@/lib/utils/androidBridge'
import { releaseUnloadGuard } from '@/lib/utils/unloadGuard'
import { graphqlMe } from '@/lib/api/graphql'
import {
  clearDeviceData,
  jsonStorageKey,
  readJson,
  SIGNED_OUT_KEY,
  stopDeviceWrites,
} from '@/lib/api/offline'
import { isSessionEndedError } from '@/lib/api/sessionEnd'
import {
  reconnectAccess,
  replayPendingContent,
  setReplayEnabled,
} from '@/lib/api/socket'
import type { WhoAmI } from '@/lib/models/types'
import {
  applyRefreshedSession,
  authState,
  type LocalAuth,
  showSignInScreen,
} from './auth.svelte'
import { connectionState, countUnsentChanges } from './connection.svelte'
import { requestConfirm } from './dialogs.svelte'
import { cleanupPushOnSignOut } from './pushNotifications.svelte'
import { clearPushMetaDb } from './pushMetaDb'
import { cameFromSignOut, dropSignedOutFromAddress, signedOutUrl } from './sso'
import {
  parseExplicitTheme,
  setThemePreference,
  SIGN_OUT_THEME_PARAM,
  STORAGE_KEY as THEME_STORAGE_KEY,
  type ThemePreference,
  themeState,
} from './theme.svelte'
import { coreLifecycle } from './lifecycle'

interface DeviceOwner {
  user_id: string
  username: string
}

interface OtherAccount {
  ownerUsername: string

  unsentCount: number | null
}

type AccountCheck = 'proceed' | 'blocked' | 'reloading'

class SessionState {
  ended = $state(false)

  endedUsername = $state('')

  unsentCount = $state(0)

  otherAccount = $state<OtherAccount | null>(null)
  signingOut = $state(false)

  signOutError = $state('')
}

export const sessionState = new SessionState()

let pendingAccount: DeviceOwner | null = null

let sessionEndWork: Promise<void> | null = null

let ownerConfirmed = false

let reconnectCheck: Promise<boolean> | null = null

function confirmOwner(confirmed: boolean): void {
  ownerConfirmed = confirmed
  setReplayEnabled(confirmed)
  if (confirmed) void replayPendingContent()
}

let signedOutThisLoad = false

export function isSignedOutMarked(): boolean {
  if (signedOutThisLoad) return true
  try {
    return localStorage.getItem(SIGNED_OUT_KEY) !== null
  } catch {
    return false
  }
}

export function adoptSignOutFromAddress(): void {
  if (!cameFromSignOut(location.search)) return
  signedOutThisLoad = true
  markSignedOut()
  const params = new URLSearchParams(location.search)
  const carriedTheme = parseExplicitTheme(params.get(SIGN_OUT_THEME_PARAM))
  if (carriedTheme) setThemePreference(carriedTheme)
  if (params.has(SIGN_OUT_THEME_PARAM)) {
    params.delete('signed_out')
    params.delete(SIGN_OUT_THEME_PARAM)
    const rest = params.toString()
    const search = rest === '' ? '' : `?${rest}`
    history.replaceState(
      null,
      '',
      `${location.pathname}${search}${location.hash}`,
    )
    return
  }
  dropSignedOutFromAddress()
}

function restoreThemeStorage(theme: ThemePreference): void {
  const explicit = parseExplicitTheme(theme)
  if (!explicit) return
  try {
    localStorage.setItem(THEME_STORAGE_KEY, explicit)
  } catch {}
}

function reloadToSignIn(
  savedTheme: ThemePreference = themeState.preference,
): void {
  releaseUnloadGuard()
  const base = signedOutUrl(location.pathname)
  const explicit = parseExplicitTheme(savedTheme)
  location.replace(
    explicit ? `${base}&${SIGN_OUT_THEME_PARAM}=${explicit}` : base,
  )
}

function markSignedOut(): void {
  try {
    localStorage.setItem(SIGNED_OUT_KEY, String(Date.now()))
  } catch {}
}

function clearSignedOutMark(): void {
  signedOutThisLoad = false
  try {
    localStorage.removeItem(SIGNED_OUT_KEY)
  } catch {}
}

function deviceOwnerOf(value: unknown): DeviceOwner | null {
  if (typeof value !== 'object' || value === null) return null
  const { user_id, username } = value as Partial<DeviceOwner>
  if (typeof user_id !== 'string' || user_id === '') return null
  return { user_id, username: typeof username === 'string' ? username : '' }
}

const DEVICE_OWNER = 'deviceOwner'

function writeDeviceOwner(owner: DeviceOwner): void {
  try {
    localStorage.setItem(
      jsonStorageKey(DEVICE_OWNER),
      JSON.stringify({ user_id: owner.user_id, username: owner.username }),
    )
  } catch {}
}

export function readDeviceOwner(): DeviceOwner | null {
  const stored = deviceOwnerOf(readJson<unknown>(DEVICE_OWNER, null))
  if (stored) return stored
  const legacy =
    deviceOwnerOf(readJson<WhoAmI | null>('session', null)) ??
    deviceOwnerOf(readJson<LocalAuth | null>('localAuth', null))
  if (legacy) writeDeviceOwner(legacy)
  return legacy
}

function acceptAccount(account: DeviceOwner): void {
  writeDeviceOwner(account)
  clearSignedOutMark()
  sessionState.ended = false
  sessionState.endedUsername = ''
  sessionState.unsentCount = 0
  sessionState.otherAccount = null
  pendingAccount = null
  sessionEndWork = null
}

export async function confirmSignedInAccount(
  user: Pick<WhoAmI, 'user_id' | 'username'>,
): Promise<AccountCheck> {
  const account = { user_id: user.user_id, username: user.username ?? '' }
  const owner = readDeviceOwner()
  if (owner && owner.user_id !== account.user_id) {
    let unsent: number | null
    try {
      unsent = await countUnsentChanges({ strict: true })
    } catch {
      unsent = null
    }
    confirmOwner(false)
    if (unsent === null || unsent > 0) {
      pendingAccount = account
      sessionState.otherAccount = {
        ownerUsername: owner.username,
        unsentCount: unsent,
      }
      return 'blocked'
    }
    await openAccountOnClearedDevice(account)
    return 'reloading'
  }
  acceptAccount(account)
  confirmOwner(true)
  return 'proceed'
}

async function openAccountOnClearedDevice(account: DeviceOwner): Promise<void> {
  await Promise.all([clearDeviceData(), clearPushMetaDb().catch(() => {})])
  acceptAccount(account)
  releaseUnloadGuard()
  location.reload()
}

export function replayAllowed(): boolean {
  return authState.session !== null && !deviceDataOnHold() && ownerConfirmed
}

export function endsMemberSession(fresh: WhoAmI | null): boolean {
  const member = authState.session
  if (!member || fresh?.user_id === member.user_id) return false
  void handleSessionEnded()
  return true
}

async function checkAccountAfterReconnect(): Promise<boolean> {
  const member = authState.session
  if (!member) return true
  if (deviceDataOnHold()) return false
  let fresh: WhoAmI | null
  try {
    fresh = await graphqlMe()
  } catch (error) {
    if (isSessionEndedError(error)) void handleSessionEnded()
    return false
  }
  if (authState.session !== member || endsMemberSession(fresh) || !fresh) {
    return false
  }
  const wasConfirmed = ownerConfirmed
  if ((await confirmSignedInAccount(fresh)) !== 'proceed') return false
  applyRefreshedSession(fresh)
  if (!wasConfirmed) reconnectAccess()
  return true
}

export function confirmAccountAfterReconnect(): Promise<boolean> {
  reconnectCheck ??= checkAccountAfterReconnect().finally(() => {
    reconnectCheck = null
  })
  return reconnectCheck
}

export async function discardOtherAccountChanges(): Promise<void> {
  const account = pendingAccount
  if (!account) return
  await openAccountOnClearedDevice(account)
}

export async function signOutKeepingDeviceData(): Promise<boolean> {
  sessionState.signOutError = ''
  await cleanupPushOnSignOut()
  await clearAndroidSessionData(false)
  try {
    await api.logout()
  } catch {
    sessionState.signOutError = 'Signing out failed. Try again.'
    return false
  }
  markSignedOut()
  sessionState.otherAccount = null
  pendingAccount = null
  reloadToSignIn()
  return true
}

export function endedSignInNotice(): string {
  if (!sessionState.ended) return ''
  const count = sessionState.unsentCount
  if (count <= 0) return 'Your session ended. Sign in again to continue.'
  const changes = count === 1 ? '1 unsent change' : `${count} unsent changes`
  return `Your session ended. Sign in to sync ${changes} from this device.`
}

async function refreshUnsentCount(): Promise<void> {
  try {
    sessionState.unsentCount = await countUnsentChanges()
  } catch {}
}

export async function clearEndedSession(): Promise<void> {
  try {
    await api.logout()
  } catch {}
  reconnectAccess()
}

async function settleWithoutMember(clearCookie: boolean): Promise<void> {
  const owner = readDeviceOwner()
  if (owner) {
    const unsent = await countUnsentChanges().catch(() => 0)
    if (unsent > 0) {
      sessionState.ended = true
      sessionState.endedUsername = owner.username
      sessionState.unsentCount = unsent
      showSignInScreen(owner.username)
      return
    }
  }
  if (clearCookie) await clearEndedSession()
}

export function handleSessionEnded(clearCookie = true): Promise<void> {
  confirmOwner(false)
  if (sessionState.signingOut) return Promise.resolve()
  const member = authState.session
  if (member) {
    sessionState.ended = true
    sessionState.endedUsername = member.username ?? ''
    coreLifecycle.onSessionClear()
    showSignInScreen(member.username ?? '')
    sessionEndWork = refreshUnsentCount()
    return sessionEndWork
  }
  if (sessionEndWork) return sessionEndWork
  const work = settleWithoutMember(clearCookie).finally(() => {
    if (!sessionState.ended && sessionEndWork === work) sessionEndWork = null
  })
  sessionEndWork = work
  return work
}

export function deviceDataOnHold(): boolean {
  if (sessionState.ended || sessionState.otherAccount !== null) return true
  return authState.session === null && readDeviceOwner() !== null
}

export async function signOut(): Promise<boolean> {
  if (sessionState.signingOut) return false
  if (!connectionState.networkOnline || !navigator.onLine) return false
  const savedTheme = themeState.preference
  sessionState.signingOut = true
  sessionState.signOutError = ''
  await cleanupPushOnSignOut()
  try {
    await api.logout({ forgetDevice: true })
  } catch {
    sessionState.signOutError = 'Signing out failed. Try again.'
    sessionState.signingOut = false
    return false
  }
  await clearAndroidSessionData(true)
  restoreThemeStorage(savedTheme)
  markSignedOut()
  try {
    await clearDeviceData()
  } catch {}
  restoreThemeStorage(savedTheme)
  reloadToSignIn(savedTheme)
  return true
}

export async function requestSignOut(): Promise<void> {
  if (!connectionState.networkOnline || !navigator.onLine) return
  if (sessionState.signingOut) return
  const count = await countUnsentChanges()
  if (count > 0) {
    const changes = count === 1 ? '1 unsent change' : `${count} unsent changes`
    const verb = count === 1 ? "hasn't" : "haven't"
    requestConfirm({
      title: 'Sign out?',
      message: `${changes} on this device ${verb} reached the server and will be lost.`,
      confirmLabel: 'Sign out',
      action: async () => {
        await signOut()
      },
    })
    return
  }
  await signOut()
}

const ACCOUNT_KEYS = new Set([
  jsonStorageKey(DEVICE_OWNER),
  jsonStorageKey('session'),
])

function accountIdIn(value: string | null): string | null {
  if (value === null) return null
  try {
    return deviceOwnerOf(JSON.parse(value))?.user_id ?? null
  } catch {
    return null
  }
}

export function watchSignOutInOtherTabs(): () => void {
  const listener = (event: StorageEvent) => {
    if (event.key === SIGNED_OUT_KEY) {
      if (event.newValue === null) return
      if (!authState.session && !sessionState.ended) return
      stopDeviceWrites()
      reloadToSignIn()
      return
    }
    if (event.key === null || !ACCOUNT_KEYS.has(event.key)) return
    const member = authState.session
    const account = accountIdIn(event.newValue)
    if (!member || account === null || account === member.user_id) return
    stopDeviceWrites()
    releaseUnloadGuard()
    location.reload()
  }
  window.addEventListener('storage', listener)
  return () => window.removeEventListener('storage', listener)
}
