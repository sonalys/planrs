import { pendingWritesSettled } from '@/lib/api/offline'
import type { AuthMethods } from '@/lib/models/types'
import { flushCollabUpdates } from '@/lib/app/page/pageDocument.svelte'

/*
 * Single sign-on on the signed-out screens: the start URL, the error codes the
 * server returns in `sso_error`, and when the sign-in screen redirects to the
 * provider without a click (FR-OIDC-040–FR-OIDC-043, FR-OIDC-063).
 */

/** How long a tab waits before it redirects automatically again (FR-OIDC-041). */
const AUTO_REDIRECT_PAUSE_MS = 60_000
const AUTO_REDIRECT_KEY = 'planrs.sso.autoRedirectAt'

/** The route single sign-on returns to: a hash route, or the workspace home. */
function returnRoute(hash: string): string {
  return hash.startsWith('#/') ? hash : '#/'
}

/** Where the browser goes to start single sign-on (FR-OIDC-040). */
export function ssoLoginUrl(hash: string): string {
  return `/api/auth/oidc/login?return=${encodeURIComponent(returnRoute(hash))}`
}

/** The `sso_error` code in a query string, or `null` when there is none. */
export function readSsoError(search: string): string | null {
  return new URLSearchParams(search).get('sso_error')
}

/** The sign-in screen's message for an `sso_error` code (FR-OIDC-016, FR-OIDC-042). */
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

/** A query string without its `sso_error` parameter, keeping the others. */
export function searchWithoutSsoError(search: string): string {
  return searchWithout(search, 'sso_error')
}

/** Drops `sso_error` from the address without changing the route (FR-OIDC-042). */
export function dropSsoErrorFromAddress(): void {
  const search = searchWithoutSsoError(location.search)
  history.replaceState(null, '', `${location.pathname}${search}${location.hash}`)
}

/**
 * The parameter a sign-out reloads with (FR-SESSION-008). Browsers do not
 * promise when they apply `Clear-Site-Data`, which may remove the signed-out
 * mark the app just stored; the address carries the sign-out past it.
 */
const SIGNED_OUT_PARAM = 'signed_out'

/** The sign-in screen at the app's start route, right after a sign-out. */
export function signedOutUrl(pathname: string): string {
  return `${pathname}?${SIGNED_OUT_PARAM}=1`
}

/** Whether a sign-out loaded this page (FR-SESSION-008). */
export function cameFromSignOut(search: string): boolean {
  return new URLSearchParams(search).has(SIGNED_OUT_PARAM)
}

/** Drops `signed_out` from the address without changing the route. */
export function dropSignedOutFromAddress(): void {
  const search = searchWithout(location.search, SIGNED_OUT_PARAM)
  history.replaceState(null, '', `${location.pathname}${search}${location.hash}`)
}

interface AutoRedirectContext {
  methods: AuthMethods
  online: boolean
  search: string
  ssoErrorShown: boolean
  /** Someone signed out on this device since the last sign-in. */
  signedOut: boolean
  lastAutoRedirectAt: number | null
  now: number
}

/**
 * Whether showing the sign-in screen starts single sign-on without a click
 * (FR-OIDC-041). `?login=password` keeps the password form, except when
 * password sign-in is disabled and there is no form to keep (FR-OIDC-063).
 * After a sign-out it waits for a click until the next sign-in
 * (FR-SESSION-006), including on the page the sign-out loaded
 * (FR-SESSION-008).
 */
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

/** When this tab last redirected to the provider by itself, if it did. */
export function readAutoRedirectAt(): number | null {
  try {
    const value = Number(sessionStorage.getItem(AUTO_REDIRECT_KEY))
    return Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

/** Remembers an automatic redirect so a failing provider cannot loop the tab. */
export function recordAutoRedirect(now: number): void {
  try {
    sessionStorage.setItem(AUTO_REDIRECT_KEY, String(now))
  } catch {
    // Without session storage the next sign-in screen may redirect again.
  }
}

/** How long single sign-on waits for the edits to be stored (FR-SESSION-015). */
const PENDING_WRITES_WAIT_MS = 1_500

function settleOrTimeout(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Starts single sign-on, returning to the current route (FR-OIDC-040). An
 * automatic start replaces the sign-in screen in the history, so Back from
 * the provider does not land on a screen that sends the person there again.
 * The edits typed so far are stored first, so they are among the unsent
 * changes after the return (FR-SESSION-015); storage that hangs delays the
 * start by at most `PENDING_WRITES_WAIT_MS`.
 */
export async function startSso(automatic = false): Promise<void> {
  flushCollabUpdates()
  await settleOrTimeout(pendingWritesSettled(), PENDING_WRITES_WAIT_MS)
  const url = ssoLoginUrl(location.hash)
  if (automatic) location.replace(url)
  else location.assign(url)
}
