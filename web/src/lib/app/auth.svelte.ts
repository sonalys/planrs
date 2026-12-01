import { api, ApiError } from '@/lib/api/client'
import { graphqlMe } from '@/lib/api/graphql'
import { cacheJson, isNetworkError, readJson } from '@/lib/api/offline'
import { reconnectAccess } from '@/lib/api/socket'
import {
  errorText,
  localCredentialVerifier,
  verifyLocalCredential,
} from '@/lib/api/wasm'
import { type UserId, uuidv7 } from '@/lib/models/ids'
import type { WhoAmI } from '@/lib/models/types'
import {
  type AccountControls,
  isOwnProfile,
  validUsername,
} from '@/lib/models/users'
import {
  accessState,
  failedDocumentRequests,
  rebuildAccessControl,
  refreshAccessRelations,
} from './access.svelte'
import { connectionState } from './connection.svelte'
import { saveProfileName, saveProfilePassword } from './members.svelte'
import { showError } from './notices.svelte'
import { applyOfflineAccessContext } from './offline.svelte'
import { refreshCollaborationIdentity } from './pageDocument.svelte'
import { flushQueuedProperties } from './pageProperties.svelte'
import { routingState } from './routing.svelte'
import { finishSignIn, loadWorkspace } from './workspaceLoad'

export interface LocalAuth {
  user_id: UserId
  username: string
  role: string
  salt: string
  verifier: string
}

class AuthState {
  booting = $state(true)
  bootError = $state('')
  session = $state<WhoAmI | null>(null)
  publicMode = $state(false)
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
          role: this.session.role ?? 'member',
          online: connectionState.networkOnline,
          onSaveUsername: saveProfileName,
          onSavePassword: saveProfilePassword,
        }
      : null,
  )
  isGuest = $derived(this.publicMode && !this.session)
  authMode = $derived(
    this.booting ||
      this.setupRequired ||
      this.invitationCode !== null ||
      (!this.session && !this.publicMode),
  )
}

export const authState = new AuthState()

export function handleUnauthorized(error: unknown): boolean {
  if (error instanceof ApiError && error.status === 401) {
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
    cacheJson('session', null)
    cacheJson('accessRelations', [])
    rebuildAccessControl()
    return true
  }
  return false
}

export function saveLocalAuth(password: string): void {
  if (!authState.session) return
  try {
    const salt = uuidv7()
    const verifier = localCredentialVerifier(password, salt)
    authState.localAuth = {
      user_id: authState.session.user_id,
      username: authState.session.username ?? '',
      role: authState.session.role ?? 'member',
      salt,
      verifier,
    }
    cacheJson('localAuth', authState.localAuth)
  } catch {
    // Local offline sign-in is optional; the session still works online.
  }
}

export function updateLocalAuthIdentity(): void {
  if (!authState.localAuth || !authState.session) return
  authState.localAuth = {
    ...authState.localAuth,
    username: authState.session.username ?? authState.localAuth.username,
    role: authState.session.role ?? authState.localAuth.role,
  }
  cacheJson('localAuth', authState.localAuth)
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
    role: authState.localAuth.role,
  }
  connectionState.networkOnline = false
  authState.offlineLoginAvailable = false
  authState.publicMode = false
  authState.loginError = ''
  cacheJson('session', authState.session)
  refreshCollaborationIdentity()
  applyOfflineAccessContext()
  rebuildAccessControl()
  await loadWorkspace()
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
    await finishSignIn(
      { user_id: user.id, username: user.username, role: user.role },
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
    await finishSignIn(
      { user_id: user.id, username: user.username, role: user.role },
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
    authState.session = fresh
    connectionState.networkOnline = true
    authState.publicMode = false
    reconnectAccess()
    cacheJson('session', authState.session)
    saveLocalAuth(authState.loginPassword)
    updateLocalAuthIdentity()
    refreshCollaborationIdentity()
    await refreshAccessRelations(true)
    await flushQueuedProperties()
    await loadWorkspace()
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
