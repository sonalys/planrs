import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthMethods } from '@/lib/models/types'
import {
  authState,
  autoRedirectToSso,
  handleUnauthorized,
  refreshAuthMethods,
} from './auth.svelte'
import { ApiError, api } from '@/lib/api/client'
import {
  pendingWritesSettled,
  readJson,
  SIGNED_OUT_KEY,
} from '@/lib/api/offline'
import { sessionState } from './session.svelte'
import {
  cameFromSignOut,
  dropSsoErrorFromAddress,
  readAutoRedirectAt,
  readSsoError,
  recordAutoRedirect,
  searchWithoutSsoError,
  shouldAutoRedirect,
  signedOutUrl,
  ssoErrorMessage,
  ssoLoginUrl,
  startSso,
} from './sso'

vi.mock('@/lib/api/offline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/offline')>()),
  pendingWritesSettled: vi.fn(async () => {}),
}))

/*
 * Requirements: the sign-in screen starts single sign-on on request and, when
 * the server asks, by itself; it shows a message for every refusal code and
 * drops the code from the address; the setup and invitation screens and
 * public link visitors are never redirected; with password sign-in disabled
 * `?login=password` brings back no form.
 */

const AUTO: AuthMethods = {
  password: true,
  oidc: { name: 'Acme ID', auto_redirect: true },
}

function context(overrides: Partial<Parameters<typeof shouldAutoRedirect>[0]>) {
  return {
    methods: AUTO,
    online: true,
    search: '',
    ssoErrorShown: false,
    signedOut: false,
    lastAutoRedirectAt: null,
    now: 1_000_000,
    ...overrides,
  }
}

describe('ssoLoginUrl', () => {
  // FR-OIDC-040
  it('returns to the current hash route', () => {
    expect(ssoLoginUrl('#/page/abc?x=1')).toBe(
      `/api/auth/oidc/login?return=${encodeURIComponent('#/page/abc?x=1')}`,
    )
  })

  it('returns to the workspace home from anything but a hash route', () => {
    const home = `/api/auth/oidc/login?return=${encodeURIComponent('#/')}`
    expect(ssoLoginUrl('')).toBe(home)
    expect(ssoLoginUrl('#settings')).toBe(home)
    expect(ssoLoginUrl('/elsewhere')).toBe(home)
  })
})

describe('sso errors', () => {
  // FR-OIDC-042
  it('reads the error code from the query string', () => {
    expect(readSsoError('?sso_error=cancelled')).toBe('cancelled')
    expect(readSsoError('?login=password&sso_error=expired')).toBe('expired')
    expect(readSsoError('')).toBeNull()
    expect(readSsoError('?login=password')).toBeNull()
  })

  // FR-OIDC-016, FR-OIDC-042
  it.each([
    ['cancelled', 'Single sign-on was cancelled.'],
    [
      'expired',
      'The sign-in took too long or was started in another tab. Try again.',
    ],
    [
      'not_allowed',
      'Your Acme ID account has no access to this workspace. Ask an administrator.',
    ],
    [
      'username_taken',
      'An account with your username already exists. Ask an administrator to link it.',
    ],
    ['setup_required', 'This workspace is not set up yet.'],
    ['provider', 'Acme ID could not complete the sign-in. Try again.'],
    ['server', 'Signing in failed. Try again.'],
    ['something-new', 'Signing in failed. Try again.'],
  ])('explains %s', (code, message) => {
    expect(ssoErrorMessage(code, 'Acme ID')).toBe(message)
  })

  // FR-OIDC-042
  it('drops only the error code from the address', () => {
    expect(searchWithoutSsoError('?sso_error=cancelled')).toBe('')
    expect(searchWithoutSsoError('?sso_error=cancelled&login=password')).toBe(
      '?login=password',
    )
    history.replaceState(
      null,
      '',
      '/?sso_error=provider&login=password#/page/1',
    )
    dropSsoErrorFromAddress()
    expect(location.search).toBe('?login=password')
    expect(location.hash).toBe('#/page/1')
    history.replaceState(null, '', '/')
  })
})

describe('shouldAutoRedirect', () => {
  // FR-OIDC-041
  it('redirects while the server asks for it and the device is online', () => {
    expect(shouldAutoRedirect(context({}))).toBe(true)
  })

  it('stays without single sign-on or without auto-redirect', () => {
    expect(
      shouldAutoRedirect(context({ methods: { password: true, oidc: null } })),
    ).toBe(false)
    expect(
      shouldAutoRedirect(
        context({
          methods: {
            password: true,
            oidc: { name: 'Acme ID', auto_redirect: false },
          },
        }),
      ),
    ).toBe(false)
  })

  it('stays offline', () => {
    expect(shouldAutoRedirect(context({ online: false }))).toBe(false)
  })

  it('stays while an error shows', () => {
    expect(shouldAutoRedirect(context({ ssoErrorShown: true }))).toBe(false)
    expect(
      shouldAutoRedirect(context({ search: '?sso_error=cancelled' })),
    ).toBe(false)
  })

  // FR-SESSION-006, FR-OIDC-041
  it('waits for a click after someone signed out on the device', () => {
    expect(shouldAutoRedirect(context({ signedOut: true }))).toBe(false)
  })

  // FR-SESSION-008: even with the mark gone, the page a sign-out loaded
  // waits for a click.
  it('waits for a click on the page a sign-out loaded', () => {
    expect(signedOutUrl('/app/')).toBe('/app/?signed_out=1')
    expect(cameFromSignOut('?signed_out=1')).toBe(true)
    expect(cameFromSignOut('?login=password')).toBe(false)
    expect(
      shouldAutoRedirect(context({ search: '?signed_out=1', signedOut: false })),
    ).toBe(false)
  })

  it('keeps the password form for ?login=password', () => {
    expect(shouldAutoRedirect(context({ search: '?login=password' }))).toBe(
      false,
    )
  })

  // FR-OIDC-063
  it('ignores ?login=password while password sign-in is disabled', () => {
    expect(
      shouldAutoRedirect(
        context({
          methods: { ...AUTO, password: false },
          search: '?login=password',
        }),
      ),
    ).toBe(true)
  })

  it('waits a minute after the last automatic redirect in this tab', () => {
    const now = 1_000_000
    expect(
      shouldAutoRedirect(context({ lastAutoRedirectAt: now - 59_999, now })),
    ).toBe(false)
    expect(
      shouldAutoRedirect(context({ lastAutoRedirectAt: now - 60_000, now })),
    ).toBe(true)
  })
})

describe('automatic redirect timestamp', () => {
  beforeEach(() => sessionStorage.clear())

  it('round-trips through session storage', () => {
    expect(readAutoRedirectAt()).toBeNull()
    recordAutoRedirect(123_456)
    expect(readAutoRedirectAt()).toBe(123_456)
  })

  it('ignores a malformed value', () => {
    sessionStorage.setItem('planrs.sso.autoRedirectAt', 'soon')
    expect(readAutoRedirectAt()).toBeNull()
  })
})

describe('starting single sign-on', () => {
  let assign: ReturnType<typeof vi.fn>
  let replace: ReturnType<typeof vi.fn>

  beforeEach(() => {
    sessionStorage.clear()
    assign = vi.fn()
    replace = vi.fn()
    vi.stubGlobal('location', {
      hash: '#/page/1',
      search: '',
      pathname: '/',
      assign,
      replace,
    })
    authState.booting = false
    authState.bootSettled = true
    authState.setupRequired = false
    authState.invitationCode = null
    authState.publicMode = false
    authState.session = null
    authState.ssoError = ''
    authState.authMethods = AUTO
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    authState.bootSettled = false
    authState.authMethods = { password: true, oidc: null }
  })

  // FR-OIDC-040
  it('navigates to the provider, returning to the current route', async () => {
    await startSso()
    expect(assign).toHaveBeenCalledWith(ssoLoginUrl('#/page/1'))
  })

  // FR-SESSION-015
  it('stores the edits typed so far before it navigates', async () => {
    let stored = () => {}
    vi.mocked(pendingWritesSettled).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        stored = resolve
      }),
    )
    const started = startSso()
    await Promise.resolve()
    await Promise.resolve()
    expect(assign).not.toHaveBeenCalled()

    stored()
    await started
    expect(assign).toHaveBeenCalledOnce()
  })

  // FR-SESSION-015
  it('does not wait for storage that never answers', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(pendingWritesSettled).mockReturnValueOnce(new Promise(() => {}))
      const started = startSso()
      await vi.advanceTimersByTimeAsync(1_499)
      expect(assign).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await started
      expect(assign).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  // FR-OIDC-041
  it('redirects from the sign-in screen once a minute', async () => {
    expect(autoRedirectToSso()).toBe(true)
    // Replacing the sign-in screen keeps Back from looping to the provider.
    await vi.waitFor(() =>
      expect(replace).toHaveBeenCalledWith(ssoLoginUrl('#/page/1')),
    )
    expect(assign).not.toHaveBeenCalled()
    expect(readAutoRedirectAt()).not.toBeNull()
    expect(autoRedirectToSso()).toBe(false)
    expect(replace).toHaveBeenCalledOnce()
  })

  // FR-OIDC-042
  it('stays on the sign-in screen while an error shows', () => {
    authState.ssoError = 'Single sign-on was cancelled.'
    expect(autoRedirectToSso()).toBe(false)
  })

  // FR-OIDC-043
  it('never redirects from setup, an invitation, or a public link', () => {
    authState.setupRequired = true
    expect(autoRedirectToSso()).toBe(false)
    authState.setupRequired = false
    authState.invitationCode = 'invite'
    expect(autoRedirectToSso()).toBe(false)
    authState.invitationCode = null
    authState.publicMode = true
    expect(autoRedirectToSso()).toBe(false)
    expect(assign).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
  })

  // FR-SESSION-006
  it('never redirects after a sign-out on the device', () => {
    localStorage.setItem(SIGNED_OUT_KEY, '1')
    try {
      expect(autoRedirectToSso()).toBe(false)
      expect(replace).not.toHaveBeenCalled()
    } finally {
      localStorage.removeItem(SIGNED_OUT_KEY)
    }
  })

  // FR-SESSION-021
  it('never redirects while another account waits for the choice', () => {
    sessionState.otherAccount = { ownerUsername: 'ada', unsentCount: 2 }
    try {
      expect(autoRedirectToSso()).toBe(false)
      expect(replace).not.toHaveBeenCalled()
    } finally {
      sessionState.otherAccount = null
    }
  })

  // FR-OIDC-043
  it('never redirects before boot has chosen the screen', () => {
    authState.bootSettled = false
    expect(autoRedirectToSso()).toBe(false)
  })

  // FR-OIDC-041, FR-OIDC-043
  it('redirects when a session ends, but not when a public visit does', async () => {
    authState.publicMode = true
    handleUnauthorized(new ApiError(401, 'Unauthorized'))
    await Promise.resolve()
    expect(replace).not.toHaveBeenCalled()

    authState.session = { user_id: 'u1' as never, username: 'ada' }
    authState.ssoError = 'Single sign-on was cancelled.'
    handleUnauthorized(new ApiError(401, 'Unauthorized'))
    expect(authState.ssoError).toBe('')
    await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce())
  })
})

describe('the sign-in methods', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    authState.authMethods = { password: true, oidc: null }
  })

  // FR-OIDC-040, FR-OIDC-063
  it('remembers the last answer and keeps it while the server cannot answer', async () => {
    const onlySso: AuthMethods = {
      password: false,
      oidc: { name: 'Acme ID', auto_redirect: false },
    }
    vi.spyOn(api, 'authMethods').mockResolvedValueOnce(onlySso)
    await refreshAuthMethods()
    expect(authState.authMethods).toEqual(onlySso)
    expect(readJson('authMethods', null)).toEqual(onlySso)

    vi.spyOn(api, 'authMethods').mockRejectedValueOnce(new TypeError('offline'))
    await refreshAuthMethods()
    expect(authState.authMethods).toEqual(onlySso)
  })
})
