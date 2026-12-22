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

export interface LocalAuth extends MemberProfile {
  user_id: UserId
  username: string
  groups: string[]
  oidc_managed?: boolean
  salt: string
  verifier: string
}

function normalizedGroups(groups?: readonly string[] | null): string[] {
  const ordered = sortGroups(groups ?? [])
  return ordered.length > 0 ? ordered : [MEMBER_GROUP]
}

class AuthState {
  booting = $state(true)

  bootSettled = false
  bootError = $state('')
  session = $state<WhoAmI | null>(null)
  publicMode = $state(false)
  authMethods = $state<AuthMethods>(cachedAuthMethods())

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
  currentUserSummary = $derived(
    this.session
      ? {
          id: this.session.user_id,
          username: this.session.username?.trim() || this.session.user_id,
          ...(this.session.groups ? { groups: this.session.groups } : {}),
          first_name: this.session.first_name ?? null,
          last_name: this.session.last_name ?? null,
          avatar_url: this.session.avatar_url ?? null,
        }
      : null,
  )
  isAdmin = $derived(accessState.accessControl?.isAdmin() ?? false)
  selfAccount = $derived<AccountControls | null>(
    this.session
      ? {
          groups: normalizedGroups(this.session.groups),
          online: connectionState.networkOnline,
          oidcManaged: this.session.oidc_managed === true,
          ssoName: this.authMethods.oidc?.name ?? null,
          onSaveUsername: (username) => coreLifecycle.saveProfileName(username),
          onSavePassword: (password) =>
            coreLifecycle.saveProfilePassword(password),
          onSaveName: (name) => coreLifecycle.saveProfileDisplayName(name),
          onSaveAvatarUrl: (avatarUrl) =>
            coreLifecycle.saveProfileAvatarUrl(avatarUrl),
          onUploadAvatar: (file) => coreLifecycle.uploadProfileAvatar(file),
          onRemoveAvatar: () => coreLifecycle.removeProfileAvatar(),
        }
      : null,
  )
  ownProfile = $derived(
    this.session !== null &&
      isOwnProfile(this.session.user_id, routingState.profileUserId),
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

export function autoRedirectToSso(): boolean {
  if (!authState.bootSettled || !authState.signInShown) return false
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

export async function refreshAuthMethods(
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  try {
    const methods = await api.authMethods(options)
    authState.authMethods = methods
    cacheJson('authMethods', methods)
  } catch {}
}

export function handleUnauthorized(error: unknown): boolean {
  if (!isSessionEndedError(error)) return false
  void handleSessionEnded()
  return true
}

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
      ...(authState.session.oidc_managed ? { oidc_managed: true } : {}),
      salt,
      verifier,
    }
    cacheJson('localAuth', authState.localAuth)
  } catch {}
}

function profileOf(profile: MemberProfile): MemberProfile {
  return {
    first_name: profile.first_name ?? null,
    last_name: profile.last_name ?? null,
    avatar_url: profile.avatar_url ?? null,
  }
}

export function updateLocalAuthIdentity(): void {
  if (!authState.localAuth || !authState.session) return
  if (authState.localAuth.user_id !== authState.session.user_id) return
  authState.localAuth = {
    ...authState.localAuth,
    username: authState.session.username ?? authState.localAuth.username,
    groups: authState.session.groups
      ? normalizedGroups(authState.session.groups)
      : normalizedGroups(authState.localAuth.groups),
    ...profileOf(authState.session),
    oidc_managed: authState.session.oidc_managed === true,
  }
  cacheJson('localAuth', authState.localAuth)
}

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
    (current.avatar_url ?? null) !== (fresh.avatar_url ?? null) ||
    (current.oidc_managed === true) !== (fresh.oidc_managed === true)
  if (!identityChanged) return false
  authState.session = {
    ...fresh,
    groups: nextGroups,
    ...profileOf(fresh),
    oidc_managed: fresh.oidc_managed === true,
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
    ...(authState.localAuth.oidc_managed ? { oidc_managed: true } : {}),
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
    if (!fresh) {
      throw new ApiError(
        401,
        'Invalid username or password',
        'INVALID_CREDENTIALS',
        undefined,
        true,
      )
    }
    if ((await confirmSignedInAccount(fresh)) === 'blocked') return
    authState.session = fresh
    connectionState.networkOnline = true
    authState.publicMode = false
    reconnectAccess()
    cacheJson('session', authState.session)
    saveLocalAuth(authState.loginPassword)
    authState.loginPassword = ''
    updateLocalAuthIdentity()
    coreLifecycle.refreshCollaborationIdentity()
    await refreshAccessRelations(true)
    await flushWorkspaceQueues()
    await coreLifecycle.loadWorkspace()
  } catch (error) {
    if (error instanceof ApiError && error.acknowledged && error.status === 401) {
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
