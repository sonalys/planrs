import { pendingWritesSettled } from '@/lib/api/offline'
import type { AuthMethods } from '@/lib/models/types'
import {
  isAndroidNative,
  startAndroidOidcLogin,
} from '@/lib/utils/androidBridge'
import { coreLifecycle } from './lifecycle'

const AUTO_REDIRECT_PAUSE_MS = 60_000
const AUTO_REDIRECT_KEY = 'planrs.sso.autoRedirectAt'

function returnRoute(hash: string): string {
  return hash.startsWith('#/') ? hash : '#/'
}

export function ssoLoginUrl(hash: string): string {
  return `/api/auth/oidc/login?return=${encodeURIComponent(returnRoute(hash))}`
}

export function readSsoError(search: string): string | null {
  return new URLSearchParams(search).get('sso_error')
}

export function ssoErrorMessage(code: string, providerName: string): string {
  switch (code) {
    case 'cancelled':
      return 'Single sign-on was cancelled.'
    case 'expired':
      return 'The sign-in took too long or was started in another tab. Try again.'
    case 'not_allowed':
      return `Your ${providerName} account has no access to this workspace. Ask an administrator.`
    case 'username_taken':
      return 'An account with your username already exists. Ask an administrator to link it.'
    case 'setup_required':
      return 'This workspace is not set up yet.'
    case 'provider':
      return `${providerName} could not complete the sign-in. Try again.`
    default:
      return 'Signing in failed. Try again.'
  }
}

function searchWithout(search: string, name: string): string {
  const params = new URLSearchParams(search)
  params.delete(name)
  const rest = params.toString()
  return rest === '' ? '' : `?${rest}`
}

export function searchWithoutSsoError(search: string): string {
  return searchWithout(search, 'sso_error')
}

export function dropSsoErrorFromAddress(): void {
  const search = searchWithoutSsoError(location.search)
  history.replaceState(
    null,
    '',
    `${location.pathname}${search}${location.hash}`,
  )
}

const SIGNED_OUT_PARAM = 'signed_out'

export function signedOutUrl(pathname: string): string {
  return `${pathname}?${SIGNED_OUT_PARAM}=1`
}

export function cameFromSignOut(search: string): boolean {
  return new URLSearchParams(search).has(SIGNED_OUT_PARAM)
}

export function dropSignedOutFromAddress(): void {
  const search = searchWithout(location.search, SIGNED_OUT_PARAM)
  history.replaceState(
    null,
    '',
    `${location.pathname}${search}${location.hash}`,
  )
}

interface AutoRedirectContext {
  methods: AuthMethods
  online: boolean
  search: string
  ssoErrorShown: boolean

  signedOut: boolean
  lastAutoRedirectAt: number | null
  now: number
}

export function shouldAutoRedirect({
  methods,
  online,
  search,
  ssoErrorShown,
  signedOut,
  lastAutoRedirectAt,
  now,
}: AutoRedirectContext): boolean {
  if (!methods.oidc?.auto_redirect || !online || signedOut) return false
  if (cameFromSignOut(search)) return false
  if (ssoErrorShown || readSsoError(search) !== null) return false
  const params = new URLSearchParams(search)
  if (methods.password && params.get('login') === 'password') return false
  return (
    lastAutoRedirectAt === null ||
    Math.abs(now - lastAutoRedirectAt) >= AUTO_REDIRECT_PAUSE_MS
  )
}

export function readAutoRedirectAt(): number | null {
  try {
    const value = Number(sessionStorage.getItem(AUTO_REDIRECT_KEY))
    return Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

export function recordAutoRedirect(now: number): void {
  try {
    sessionStorage.setItem(AUTO_REDIRECT_KEY, String(now))
  } catch {}
}

const PENDING_WRITES_WAIT_MS = 1_500

function settleOrTimeout(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

export async function startSso(automatic = false): Promise<void> {
  coreLifecycle.flushCollabUpdates()
  await settleOrTimeout(pendingWritesSettled(), PENDING_WRITES_WAIT_MS)
  if (isAndroidNative()) {
    const started = await startAndroidOidcLogin(returnRoute(location.hash))
    if (started) return
  }
  const url = ssoLoginUrl(location.hash)
  if (automatic) location.replace(url)
  else location.assign(url)
}
