import { api } from '@/lib/api/client'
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
import {
  cameFromSignOut,
  dropSignedOutFromAddress,
  signedOutUrl,
} from './sso'
import {
  parseExplicitTheme,
  setThemePreference,
  SIGN_OUT_THEME_PARAM,
  STORAGE_KEY as THEME_STORAGE_KEY,
  type ThemePreference,
  themeState,
} from './theme.svelte'
import { coreLifecycle } from './lifecycle'

/*
 * What the app does with the device data when a session ends: signing out,
 * a session that ended while the device held unsent changes, and another
 * account signing in on a device that holds someone else's data
 * (session.spec.md, DR-0040).
 */

/** The account whose device data the device holds. */
interface DeviceOwner {
  user_id: string
  username: string
}

/** The device owner's unsent changes another account found (FR-SESSION-021). */
interface OtherAccount {
  ownerUsername: string
  /** `null` when the device could not count them. */
  unsentCount: number | null
}

/**
 * What a sign-in may do after the device owner check: go on, wait for the
 * other-account choice, or nothing while the page reloads (FR-SESSION-022).
 */
type AccountCheck = 'proceed' | 'blocked' | 'reloading'

class SessionState {
  /** The member's session ended; the sign-in screen shows (FR-SESSION-010). */
  ended = $state(false)
  /** Whose session ended, for the sign-in notice. */
  endedUsername = $state('')
  /** The unsent changes that sync once the member signs in again. */
  unsentCount = $state(0)
  /** Set while another account's sign-in waits for the choice (FR-SESSION-021). */
  otherAccount = $state<OtherAccount | null>(null)
  signingOut = $state(false)
  /** Why signing out failed (FR-SESSION-005), or empty. */
  signOutError = $state('')
}

export const sessionState = new SessionState()

/** The account that signed in while another one owns the device data. */
let pendingAccount: DeviceOwner | null = null
/** The work started by the last ended session, so repeated reports share it. */
let sessionEndWork: Promise<void> | null = null
/**
 * The server named the signed-in account and it owns the device data
 * (FR-SESSION-020). Until then nothing of the device owner's replays.
 */
let ownerConfirmed = false
/** The account check under way after the connection came back. */
let reconnectCheck: Promise<boolean> | null = null

function confirmOwner(confirmed: boolean): void {
  ownerConfirmed = confirmed
  setReplayEnabled(confirmed)
  // FR-SYNC-035, FR-SYNC-043: the owner's updates go now, oldest first:
  // those an open document held behind its stored ones, and those of
  // documents no view holds.
  if (confirmed) void replayPendingContent()
}

/**
 * A sign-out loaded this page (FR-SESSION-008). Kept in memory as well, so
 * the sign-in screen waits for a click even where local storage was cleared
 * or refuses writes.
 */
let signedOutThisLoad = false

/** Whether someone signed out on this device since the last sign-in (FR-SESSION-006). */
export function isSignedOutMarked(): boolean {
  if (signedOutThisLoad) return true
  try {
    return localStorage.getItem(SIGNED_OUT_KEY) !== null
  } catch {
    return false
  }
}

/**
 * Boot: a page loaded by a sign-out records the mark again, in case the
 * browser applied `Clear-Site-Data` after the app stored it, restores any
 * explicit appearance override carried past the clear (FR-SESSION-009), and
 * drops those parameters from the address without changing the route
 * (FR-SESSION-008).
 */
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
  } catch {
    // URL carry-over still restores the preference on reload (FR-SESSION-009).
  }
}

/** The sign-in screen at the app's start route, without automatic single sign-on. */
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
  } catch {
    // Without local storage the sign-in screen may start single sign-on again.
  }
}

function clearSignedOutMark(): void {
  signedOutThisLoad = false
  try {
    localStorage.removeItem(SIGNED_OUT_KEY)
  } catch {
    // Nothing was stored.
  }
}

function deviceOwnerOf(value: unknown): DeviceOwner | null {
  if (typeof value !== 'object' || value === null) return null
  const { user_id, username } = value as Partial<DeviceOwner>
  if (typeof user_id !== 'string' || user_id === '') return null
  return { user_id, username: typeof username === 'string' ? username : '' }
}

const DEVICE_OWNER = 'deviceOwner'

/**
 * Written straight to local storage: the owner of a device cleared on this
 * page is the one record the reload needs (FR-SESSION-021, FR-SESSION-022),
 * while every other write has stopped.
 */
function writeDeviceOwner(owner: DeviceOwner): void {
  try {
    localStorage.setItem(
      jsonStorageKey(DEVICE_OWNER),
      JSON.stringify({ user_id: owner.user_id, username: owner.username }),
    )
  } catch {
    // A full quota or private browsing should not break the app.
  }
}

/**
 * The account whose data the device holds. A device from before the owner
 * was recorded takes it from the cached session, else from the offline
 * sign-in verifier; a device with neither has no owner.
 */
export function readDeviceOwner(): DeviceOwner | null {
  const stored = deviceOwnerOf(readJson<unknown>(DEVICE_OWNER, null))
  if (stored) return stored
  const legacy =
    deviceOwnerOf(readJson<WhoAmI | null>('session', null)) ??
    deviceOwnerOf(readJson<LocalAuth | null>('localAuth', null))
  if (legacy) writeDeviceOwner(legacy)
  return legacy
}

/** The signed-in account becomes the device owner; an ended session is over. */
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

/**
 * The gate every sign-in passes once the server has named the account and
 * before anything replays or loads (FR-SESSION-020–FR-SESSION-022). The
 * device owner, or a device without one, proceeds. On a device without
 * unsent changes, another account's sign-in deletes the owner's data and
 * reloads (FR-SESSION-022); with unsent changes, or when they cannot be
 * counted, it waits for the person's choice (FR-SESSION-021).
 */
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
      // Deleting what could not be counted might lose the owner's changes.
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

/**
 * Delete the device owner's data and reload as `account`. The reload drops
 * every in-memory copy of the previous account's data, which would otherwise
 * be written back under the new one; boot then finds `account` as the owner
 * (FR-SESSION-021, FR-SESSION-022).
 */
async function openAccountOnClearedDevice(account: DeviceOwner): Promise<void> {
  await clearDeviceData()
  acceptAccount(account)
  releaseUnloadGuard()
  location.reload()
}

/**
 * Whether the device owner's queued changes may be sent now: a member is
 * signed in, the device data is not on hold, and the server confirmed the
 * account owns it (FR-SESSION-011, FR-SESSION-020).
 */
export function replayAllowed(): boolean {
  return authState.session !== null && !deviceDataOnHold() && ownerConfirmed
}

/**
 * FR-SESSION-010: the server answered `me` while a member is signed in. No
 * account (it served the public user, for example after the cookie was
 * cleared) or another account means the member's session ended here.
 */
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
  // FR-SESSION-018: adopt group, username, or profile changes made while this
  // tab stayed open (e.g. OIDC group sync in another session or admin edits).
  applyRefreshedSession(fresh)
  // Sockets that subscribed before the check held their pending updates;
  // a fresh transport replays them.
  if (!wasConfirmed) reconnectAccess()
  return true
}

/**
 * The connection came back: before anything replays, the server names the
 * account its cookie belongs to (FR-SESSION-010, FR-SESSION-020). Resolves
 * whether the caller may go on; nobody signed in has nothing to confirm.
 */
export function confirmAccountAfterReconnect(): Promise<boolean> {
  reconnectCheck ??= checkAccountAfterReconnect().finally(() => {
    reconnectCheck = null
  })
  return reconnectCheck
}

/**
 * FR-SESSION-021: delete the device owner's data and open the account that
 * signed in.
 */
export async function discardOtherAccountChanges(): Promise<void> {
  const account = pendingAccount
  if (!account) return
  await openAccountOnClearedDevice(account)
}

/**
 * FR-SESSION-021: sign the other account out and keep the device data. A
 * plain logout keeps the data; the signed-out mark keeps single sign-on from
 * starting again by itself (FR-SESSION-006).
 */
export async function signOutKeepingDeviceData(): Promise<boolean> {
  sessionState.signOutError = ''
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

/** The sign-in screen's notice after the member's session ended (FR-SESSION-010). */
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
  } catch {
    // The notice keeps the last count.
  }
}

/**
 * FR-SESSION-016: ask the server to clear an ended session's cookie, keeping
 * the device data, and reconnect as the public user.
 */
export async function clearEndedSession(): Promise<void> {
  try {
    await api.logout()
  } catch {
    // The next request presents the cookie again and is refused again.
  }
  reconnectAccess()
}

async function settleWithoutMember(clearCookie: boolean): Promise<void> {
  const owner = readDeviceOwner()
  if (owner) {
    const unsent = await countUnsentChanges().catch(() => 0)
    if (unsent > 0) {
      // FR-SESSION-014: the owner's changes keep the sign-in screen up.
      sessionState.ended = true
      sessionState.endedUsername = owner.username
      sessionState.unsentCount = unsent
      showSignInScreen(owner.username)
      return
    }
  }
  if (clearCookie) await clearEndedSession()
}

/**
 * The device's session ended (FR-AUTH-016, FR-AUTH-017). A signed-in member
 * gets the sign-in screen with their username and the unsent-change count,
 * and the device keeps their data (FR-SESSION-010–FR-SESSION-012). Nobody
 * signed in: the owner's unsent changes still keep the sign-in screen up
 * (FR-SESSION-014); otherwise `clearCookie` clears the ended session so the
 * visitor continues as the public user (FR-SESSION-016).
 */
export function handleSessionEnded(clearCookie = true): Promise<void> {
  // FR-SESSION-011: nothing replays until the member signs in again.
  confirmOwner(false)
  // A sign-out under way ended the session itself: the server closes its
  // connections before the response arrives (FR-AUTH-015), and the sign-out
  // decides what the screen shows next (FR-SESSION-008).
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

/**
 * Whether the device data waits for its owner: their session ended, another
 * account waits for the choice, or nobody is signed in on a device that has
 * an owner. Access snapshots then neither replace the cached access nor send
 * the owner's changes (FR-SESSION-011, FR-SESSION-012, FR-SESSION-020).
 */
export function deviceDataOnHold(): boolean {
  if (sessionState.ended || sessionState.otherAccount !== null) return true
  return authState.session === null && readDeviceOwner() !== null
}

/**
 * FR-SESSION-004–FR-SESSION-006: end the session, have the browser clear the
 * site's data, delete the device data, and reload to the sign-in screen.
 * Resolves `false` and keeps everything when the device is offline or the
 * server does not confirm.
 */
export async function signOut(): Promise<boolean> {
  if (sessionState.signingOut) return false
  if (!connectionState.networkOnline || !navigator.onLine) return false
  const savedTheme = themeState.preference
  sessionState.signingOut = true
  sessionState.signOutError = ''
  try {
    await api.logout({ forgetDevice: true })
  } catch {
    sessionState.signOutError = 'Signing out failed. Try again.'
    sessionState.signingOut = false
    return false
  }
  // After the response: `Clear-Site-Data` removes local storage too. Restore
  // the non-sensitive color scheme (FR-SESSION-009) and write the mark first
  // so other tabs still signed in see both (FR-SESSION-007).
  restoreThemeStorage(savedTheme)
  markSignedOut()
  try {
    await clearDeviceData()
  } catch {
    // The reload still drops every in-memory copy.
  }
  restoreThemeStorage(savedTheme)
  reloadToSignIn(savedTheme)
  return true
}

/**
 * The **Sign out** action (FR-SESSION-001–FR-SESSION-003): nothing while the
 * device is offline or already signing out; with unsent changes, sign out
 * only once the member confirms losing them.
 */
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

/** The keys another tab writes when an account signs in there. */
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

/**
 * FR-SESSION-007: a sign-out in another tab reloads this one to the sign-in
 * screen when it still shows a member's workspace. FR-SESSION-020: another
 * account signing in elsewhere reloads a signed-in tab, whose requests now
 * carry that account's cookie; boot then checks the device owner. Either
 * way, the tab writes nothing more to the device on its way out.
 */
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
