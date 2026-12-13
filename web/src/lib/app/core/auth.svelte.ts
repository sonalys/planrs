import { api, ApiError } from '@/lib/api/client'
import { graphqlMe } from '@/lib/api/graphql'
import { cacheJson, isNetworkError, readJson } from '@/lib/api/offline'
import { isSessionEndedError } from '@/lib/api/sessionEnd'
import { reconnectAccess } from '@/lib/api/socket'
import {
  errorText,
  localCredentialVerifier,
  verifyLocalCredential,
} from '@/lib/api/wasm'
import { type UserId, uuidv7 } from '@/lib/models/ids'
import type { AuthMethods, MemberProfile, WhoAmI } from '@/lib/models/types'
import {
  type AccountControls,
  isOwnProfile,
  MEMBER_GROUP,
  sameGroupSet,
  sortGroups,
  validUsername,
} from '@/lib/models/workspace/users'
import {
  accessState,
  clearUnseenGroupSync,
  failedDocumentRequests,
  rebuildAccessControl,
  refreshAccessRelations,
} from './access.svelte'
import { connectionState, flushWorkspaceQueues } from './connection.svelte'
import { coreLifecycle } from './lifecycle'
import { showError } from './notices.svelte'
import {
  applyOfflineAccessContext,
  persistOfflineAccess,
} from './offline.svelte'
import { routingState } from './routing.svelte'
import {
  confirmSignedInAccount,
  handleSessionEnded,
  isSignedOutMarked,
  readDeviceOwner,
  sessionState,
} from './session.svelte'
import {
  readAutoRedirectAt,
  recordAutoRedirect,
  shouldAutoRedirect,
  startSso,
} from './sso'

/** The offline sign-in identity; the name and picture are optional extras. */
export interface LocalAuth extends MemberProfile {
  user_id: UserId
  username: string
  groups: string[]
  salt: string
  verifier: string
}

function normalizedGroups(groups?: readonly string[] | null): string[] {
  const ordered = sortGroups(groups ?? [])
  return ordered.length > 0 ? ordered : [MEMBER_GROUP]
}

class AuthState {
  booting = $state(true)
  /**
   * Set once boot has chosen the first screen; only then may a sign-in screen
   * redirect to the provider by itself (FR-OIDC-041, FR-OIDC-043).
   */
  bootSettled = false
  bootError = $state('')
  session = $state<WhoAmI | null>(null)
  publicMode = $state(false)
  authMethods = $state<AuthMethods>(cachedAuthMethods())
  /** The message for the `sso_error` the app opened with (FR-OIDC-042). */
  ssoError = $state('')
  loginUsername = $state('')
  loginPassword = $state('')
  loginError = $state('')
  localAuth = $state<LocalAuth | null>(
    readJson<LocalAuth | null>('localAuth', null),
  )
  offlineLoginAvailable = $state(false)
  loggingIn = $state(false)
  setupRequired = $state(false)
  setupUsername = $state('')
  setupPassword = $state('')
  setupPasswordConfirm = $state('')
  setupUsernameError = $state('')
  setupPasswordError = $state('')
  setupPasswordConfirmError = $state('')
  setupBusy = $state(false)
  invitationCode = $state<string | null>(null)
  invitationLoading = $state(false)
  invitationError = $state('')
  invitationUsername = $state('')
  invitationUsernamePinned = $state(false)
  invitationPassword = $state('')
  invitationPasswordConfirm = $state('')
  invitationUsernameError = $state('')
  invitationPasswordError = $state('')
  invitationPasswordConfirmError = $state('')
  invitationBusy = $state(false)
  // The mention picker's "me" entry carries the name and picture too
  // (FR-PROFILE-060, FR-PROFILE-061).
  currentUserSummary = $derived(
    this.session
      ? {
          id: this.session.user_id,
          username: this.session.username?.trim() || this.session.user_id,
          first_name: this.session.first_name ?? null,
          last_name: this.session.last_name ?? null,
          avatar_url: this.session.avatar_url ?? null,
        }
      : null,
  )
  isAdmin = $derived(accessState.accessControl?.isAdmin() ?? false)
  // FR-PROFILE-010, FR-PROFILE-011: only the signed-in user's own profile gets
  // the account controls.
  ownProfileAccount = $derived<AccountControls | null>(
    this.session &&
      isOwnProfile(this.session.user_id, routingState.profileUserId)
      ? {
          groups: normalizedGroups(this.session.groups),
          online: connectionState.networkOnline,
          onSaveUsername: (username) => coreLifecycle.saveProfileName(username),
          onSavePassword: (password) =>
            coreLifecycle.saveProfilePassword(password),
        }
      : null,
  )
  isGuest = $derived(this.publicMode && !this.session)
  signInShown = $derived(
    !this.booting &&
      !this.setupRequired &&
      !this.invitationCode &&
      !this.session &&
      !this.publicMode,
  )
  authMode = $derived(
    this.booting ||
      this.setupRequired ||
      this.invitationCode !== null ||
      (!this.session && !this.publicMode),
  )
}

export const authState = new AuthState()

/**
 * Starts single sign-on without a click while the sign-in screen shows and
 * the server asks for it (FR-OIDC-041). The setup and invitation screens and
 * public link visitors never get here (FR-OIDC-043).
 */
export function autoRedirectToSso(): boolean {
  if (!authState.bootSettled || !authState.signInShown) return false
  // FR-SESSION-021: the other-account choice shows instead of the sign-in
  // screen; going back to the provider would only return to it.
  if (sessionState.otherAccount !== null) return false
  const now = Date.now()
  if (
    !shouldAutoRedirect({
      methods: authState.authMethods,
      online: connectionState.networkOnline && navigator.onLine,
      search: location.search,
      ssoErrorShown: authState.ssoError !== '',
      signedOut: isSignedOutMarked(),
      lastAutoRedirectAt: readAutoRedirectAt(),
      now,
    })
  ) {
    return false
  }
  recordAutoRedirect(now)
  void startSso(true)
  return true
}

/**
 * The sign-in methods the server offered last, so a start without a
 * connection still shows them (FR-OIDC-040, FR-OIDC-063). Local storage is
 * untrusted, so anything unexpected counts as password sign-in only.
 */
function cachedAuthMethods(): AuthMethods {
  const cached = readJson<unknown>('authMethods', null)
  if (typeof cached !== 'object' || cached === null) {
    return { password: true, oidc: null }
  }
  const { password, oidc } = cached as Partial<AuthMethods>
  return {
    password: password !== false,
    oidc:
      typeof oidc === 'object' && oidc !== null && typeof oidc.name === 'string'
        ? { name: oidc.name, auto_redirect: oidc.auto_redirect === true }
        : null,
  }
}

/**
 * Asks the server which sign-in methods it offers and remembers the answer.
 * Without a connection the last answer stands.
 */
export async function refreshAuthMethods(): Promise<void> {
  try {
    const methods = await api.authMethods()
    authState.authMethods = methods
    cacheJson('authMethods', methods)
  } catch {
    // Offline: keep what the server said last.
  }
}

/** A `401` means the session ended; the session layer decides what follows. */
export function handleUnauthorized(error: unknown): boolean {
  if (!isSessionEndedError(error)) return false
  void handleSessionEnded()
  return true
}

/**
 * Replaces the workspace with the sign-in screen. `endedUsername` names the
 * member whose session ended: it fills in the username (FR-SESSION-010),
 * their cached access and pages stay on the device (FR-SESSION-012), and
 * single sign-on may start again (FR-OIDC-041). `null` is a visitor, who is
 * never redirected (FR-OIDC-043).
 */
export function showSignInScreen(endedUsername: string | null): void {
  authState.session = null
  authState.publicMode = false
  accessState.accessRelations = []
  accessState.hydratedDocuments = {}
  accessState.deniedReferenceIds = {}
  failedDocumentRequests.clear()
  if (authState.localAuth) {
    authState.offlineLoginAvailable = true
    authState.loginUsername = authState.localAuth.username
  }
  if (endedUsername) authState.loginUsername = endedUsername
  // FR-SESSION-010: whoever sits at the device must type the password again.
  authState.loginPassword = ''
  cacheJson('session', null)
  if (endedUsername === null && readDeviceOwner() === null) {
    cacheJson('accessRelations', [])
  }
  rebuildAccessControl()
  if (endedUsername !== null && authState.bootSettled) {
    authState.ssoError = ''
    autoRedirectToSso()
  }
}

export function saveLocalAuth(password: string): void {
  if (!authState.session) return
  try {
    const salt = uuidv7()
    const verifier = localCredentialVerifier(password, salt)
    authState.localAuth = {
      user_id: authState.session.user_id,
      username: authState.session.username ?? '',
      groups: normalizedGroups(authState.session.groups),
      ...profileOf(authState.session),
      salt,
      verifier,
    }
    cacheJson('localAuth', authState.localAuth)
  } catch {
    // Local offline sign-in is optional; the session still works online.
  }
}

/** The name and picture of a session or account, without its other fields. */
function profileOf(profile: MemberProfile): MemberProfile {
  return {
    first_name: profile.first_name ?? null,
    last_name: profile.last_name ?? null,
    avatar_url: profile.avatar_url ?? null,
  }
}

export function updateLocalAuthIdentity(): void {
  if (!authState.localAuth || !authState.session) return
  // Another account's session never renames the device owner's verifier.
  if (authState.localAuth.user_id !== authState.session.user_id) return
  authState.localAuth = {
    ...authState.localAuth,
    username: authState.session.username ?? authState.localAuth.username,
    groups: authState.session.groups
      ? normalizedGroups(authState.session.groups)
      : normalizedGroups(authState.localAuth.groups),
    ...profileOf(authState.session),
  }
  cacheJson('localAuth', authState.localAuth)
}

/**
 * Applies a fresh `me` response for the already-signed-in member
 * (FR-SESSION-018). Updates the cached session, offline access context, and
 * WASM access control when groups, username, or profile changed so live OIDC
 * or admin group updates take effect without a reload.
 */
export function applyRefreshedSession(fresh: WhoAmI): boolean {
  const current = authState.session
  if (!current || current.user_id !== fresh.user_id) return false
  const nextGroups = normalizedGroups(fresh.groups)
  const groupsChanged = !sameGroupSet(
    normalizedGroups(current.groups),
    nextGroups,
  )
  const identityChanged =
    groupsChanged ||
    current.username !== fresh.username ||
    (current.first_name ?? null) !== (fresh.first_name ?? null) ||
    (current.last_name ?? null) !== (fresh.last_name ?? null) ||
    (current.avatar_url ?? null) !== (fresh.avatar_url ?? null)
  if (!identityChanged) return false
  authState.session = {
    ...fresh,
    groups: nextGroups,
    ...profileOf(fresh),
  }
  cacheJson('session', authState.session)
  updateLocalAuthIdentity()
  coreLifecycle.refreshCollaborationIdentity()
  if (groupsChanged) {
    clearUnseenGroupSync()
    persistOfflineAccess()
    rebuildAccessControl()
    if (connectionState.networkOnline) {
      void coreLifecycle.resolvePageTree(true)
    }
  }
  return true
}

async function loginOffline(): Promise<boolean> {
  if (!authState.localAuth) {
    authState.loginError = 'Offline sign-in is not available on this device.'
    return false
  }
  if (authState.loginUsername.trim() !== authState.localAuth.username) {
    authState.loginError = `Offline sign-in only works for ${authState.localAuth.username}.`
    return false
  }
  if (
    !verifyLocalCredential(
      authState.loginPassword,
      authState.localAuth.salt,
      authState.localAuth.verifier,
    )
  ) {
    authState.loginError = 'Invalid username or password'
    return false
  }
  authState.session = {
    user_id: authState.localAuth.user_id,
    username: authState.localAuth.username,
    groups: normalizedGroups(authState.localAuth.groups),
    ...profileOf(authState.localAuth),
  }
  connectionState.networkOnline = false
  authState.offlineLoginAvailable = false
  authState.publicMode = false
  authState.loginError = ''
  authState.loginPassword = ''
  cacheJson('session', authState.session)
  coreLifecycle.refreshCollaborationIdentity()
  applyOfflineAccessContext()
  rebuildAccessControl()
  await coreLifecycle.loadWorkspace()
  return true
}

export const USERNAME_RULE =
  'Use only letters, numbers, hyphens, and underscores'

function validateSetupFields(): boolean {
  const username = authState.setupUsername.trim()
  authState.setupUsernameError =
    username === ''
      ? 'Enter a username.'
      : !validUsername(username)
        ? USERNAME_RULE
        : ''
  authState.setupPasswordError =
    authState.setupPassword.length < 8 ? 'Use at least 8 characters.' : ''
  authState.setupPasswordConfirmError =
    authState.setupPassword !== authState.setupPasswordConfirm
      ? 'Passwords do not match.'
      : ''
  return (
    authState.setupUsernameError === '' &&
    authState.setupPasswordError === '' &&
    authState.setupPasswordConfirmError === ''
  )
}

export async function submitSetup(): Promise<void> {
  if (!validateSetupFields()) return
  const username = authState.setupUsername.trim()
  if (!navigator.onLine) {
    showError('Connect to the network to create the administrator account.')
    return
  }
  authState.setupBusy = true
  try {
    const user = await api.completeSetup(username, authState.setupPassword)
    authState.setupRequired = false
    window.history.replaceState(null, '', '#/')
    routingState.lastAppliedHash = '#/'
    await coreLifecycle.finishSignIn(
      {
        user_id: user.id,
        username: user.username,
        groups: user.groups,
        ...profileOf(user),
      },
      authState.setupPassword,
    )
  } catch (error) {
    showError(
      isNetworkError(error)
        ? 'Creating the administrator needs a connection.'
        : errorText(error),
    )
  } finally {
    authState.setupBusy = false
  }
}

export async function loadInvitation(code: string): Promise<void> {
  authState.invitationLoading = true
  authState.invitationError = ''
  try {
    const details = await api.getInvitation(code)
    authState.invitationUsername = details.username ?? ''
    authState.invitationUsernamePinned = details.username_pinned
  } catch (error) {
    authState.invitationError =
      error instanceof ApiError &&
      (error.status === 404 || error.status === 410)
        ? 'This invitation is invalid, expired, or was cancelled.'
        : isNetworkError(error)
          ? 'Checking the invitation needs a connection.'
          : errorText(error)
  } finally {
    authState.invitationLoading = false
  }
}

function validateInvitationFields(): boolean {
  const username = authState.invitationUsername.trim()
  authState.invitationUsernameError =
    username === ''
      ? 'Enter a username.'
      : !validUsername(username)
        ? USERNAME_RULE
        : ''
  authState.invitationPasswordError =
    authState.invitationPassword.length < 8 ? 'Use at least 8 characters.' : ''
  authState.invitationPasswordConfirmError =
    authState.invitationPassword !== authState.invitationPasswordConfirm
      ? 'Passwords do not match.'
      : ''
  return (
    authState.invitationUsernameError === '' &&
    authState.invitationPasswordError === '' &&
    authState.invitationPasswordConfirmError === ''
  )
}

export async function joinWithInvitation(): Promise<void> {
  if (!validateInvitationFields()) return
  const code = authState.invitationCode
  if (!code) return
  const username = authState.invitationUsername.trim()
  if (!navigator.onLine) {
    showError('Joining a workspace needs a connection.')
    return
  }
  authState.invitationBusy = true
  const password = authState.invitationPassword
  try {
    const user = await api.acceptInvitation(code, username, password)
    authState.invitationCode = null
    authState.invitationUsername = ''
    authState.invitationUsernamePinned = false
    authState.invitationPassword = ''
    authState.invitationPasswordConfirm = ''
    authState.invitationUsernameError = ''
    authState.invitationPasswordError = ''
    authState.invitationPasswordConfirmError = ''
    window.history.replaceState(null, '', '#/')
    routingState.lastAppliedHash = '#/'
    await coreLifecycle.finishSignIn(
      {
        user_id: user.id,
        username: user.username,
        groups: user.groups,
        ...profileOf(user),
      },
      password,
    )
  } catch (error) {
    showError(
      error instanceof ApiError && error.status === 404
        ? 'This invitation is no longer available.'
        : isNetworkError(error)
          ? 'Joining a workspace needs a connection.'
          : errorText(error),
    )
  } finally {
    authState.invitationBusy = false
  }
}

export function leaveInvitation(): void {
  authState.invitationCode = null
  authState.invitationError = ''
  authState.invitationUsername = ''
  authState.invitationUsernamePinned = false
  authState.invitationPassword = ''
  authState.invitationPasswordConfirm = ''
  authState.invitationUsernameError = ''
  authState.invitationPasswordError = ''
  authState.invitationPasswordConfirmError = ''
  window.history.replaceState(null, '', '#/')
  routingState.lastAppliedHash = '#/'
}

export async function login(): Promise<void> {
  authState.loggingIn = true
  authState.loginError = ''
  if (!navigator.onLine) {
    try {
      await loginOffline()
    } finally {
      authState.loggingIn = false
    }
    return
  }
  try {
    await api.login(authState.loginUsername, authState.loginPassword)
    const fresh = await graphqlMe()
    if (!fresh) throw new ApiError(401, 'Invalid username or password')
    // FR-SESSION-020, FR-SESSION-021: nothing replays or loads before the
    // account is known to own the device data.
    if ((await confirmSignedInAccount(fresh)) === 'blocked') return
    authState.session = fresh
    connectionState.networkOnline = true
    authState.publicMode = false
    reconnectAccess()
    cacheJson('session', authState.session)
    saveLocalAuth(authState.loginPassword)
    // Used; the sign-in screen shown after the session ends must not hold it.
    authState.loginPassword = ''
    updateLocalAuthIdentity()
    coreLifecycle.refreshCollaborationIdentity()
    await refreshAccessRelations(true)
    await flushWorkspaceQueues()
    await coreLifecycle.loadWorkspace()
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      authState.loginError = 'Invalid username or password'
    } else if (isNetworkError(error)) {
      connectionState.networkOnline = false
      authState.offlineLoginAvailable = authState.localAuth !== null
      if (authState.localAuth && (await loginOffline())) {
        return
      }
      authState.loginError =
        'You are offline. Sign in again when the connection returns.'
    } else {
      authState.loginError = errorText(error)
    }
  } finally {
    authState.loggingIn = false
  }
}
