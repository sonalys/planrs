import { fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import InvitationScreen from './InvitationScreen.svelte'
import SetupScreen from './SetupScreen.svelte'
import SignInScreen from './SignInScreen.svelte'

/*
 * Requirements: the signed-out screens keep their form fields, submit through
 * the parent handler, surface server errors, and show the offline sign-in note
 * only when a verified local account exists.
 */

describe('SignInScreen', () => {
  function setup(overrides: Record<string, unknown> = {}) {
    const onsubmit = vi.fn()
    render(SignInScreen, {
      loginUsername: '',
      loginPassword: '',
      loginError: '',
      loggingIn: false,
      offlineLoginAvailable: false,
      localAuth: null,
      onsubmit,
      ...overrides,
    })
    return { onsubmit }
  }

  it('submits the credentials and keeps typed values', async () => {
    const { onsubmit } = setup()
    const username = screen.getByLabelText('Username')
    const password = screen.getByLabelText('Password')

    await fireEvent.input(username, { target: { value: 'admin' } })
    await fireEvent.input(password, { target: { value: 'secret' } })
    await fireEvent.submit(
      screen
        .getByRole('button', { name: 'Continue' })
        .closest('form') as HTMLFormElement,
    )

    expect((username as HTMLInputElement).value).toBe('admin')
    expect((password as HTMLInputElement).value).toBe('secret')
    expect(onsubmit).toHaveBeenCalledOnce()
  })

  it('shows the offline note and the server error', () => {
    setup({
      offlineLoginAvailable: true,
      localAuth: { username: 'admin' },
      loginError: 'Invalid username or password',
    })
    expect(screen.getByText('admin')).toBeVisible()
    expect(screen.getByText('Invalid username or password')).toBeVisible()
  })
})

describe('SetupScreen', () => {
  function setup(overrides: Record<string, unknown> = {}) {
    const onsubmit = vi.fn()
    render(SetupScreen, {
      setupUsername: '',
      setupPassword: '',
      setupPasswordConfirm: '',
      setupUsernameError: '',
      setupPasswordError: '',
      setupPasswordConfirmError: '',
      setupBusy: false,
      onsubmit,
      ...overrides,
    })
    return { onsubmit }
  }

  it('submits the form and reports field errors', async () => {
    const { onsubmit } = setup({
      setupUsernameError: 'Use at least 3 characters.',
    })
    expect(screen.getByText('Use at least 3 characters.')).toBeVisible()

    await fireEvent.submit(
      screen
        .getByRole('button', { name: 'Create admin account' })
        .closest('form') as HTMLFormElement,
    )
    expect(onsubmit).toHaveBeenCalledOnce()
  })

  // FR-ASSISTIVE-009
  it('names each field by its label only while an error shows', () => {
    setup({
      setupPassword: 'abc',
      setupPasswordError: 'Use at least 8 characters.',
    })
    expect(screen.getByRole('textbox', { name: 'Username' })).toBeVisible()
    const password = screen.getByLabelText('Password')
    expect(password).toHaveAccessibleName('Password')
    expect(password).toHaveAccessibleDescription('Use at least 8 characters.')
  })

  // FR-ASSISTIVE-010
  it('focuses the first invalid field after a rejected submit', async () => {
    setup({
      setupUsername: 'admin',
      setupPasswordError: 'Use at least 8 characters.',
      setupPasswordConfirmError: 'Passwords do not match.',
    })
    await fireEvent.submit(
      screen
        .getByRole('button', { name: 'Create admin account' })
        .closest('form') as HTMLFormElement,
    )
    await waitFor(() =>
      expect(screen.getByLabelText('Password')).toHaveFocus(),
    )
  })

  it('reflects the busy state', () => {
    setup({ setupBusy: true })
    expect(
      screen.getByRole('button', { name: /Creating account/ }),
    ).toBeDisabled()
  })

  it('flags mismatched passwords and clears the error when they match', async () => {
    setup()
    const password = screen.getByLabelText('Password')
    const confirm = screen.getByLabelText('Confirm password')

    await fireEvent.input(password, { target: { value: 'abcdefgh' } })
    await fireEvent.input(confirm, { target: { value: 'different' } })
    expect(screen.getByText('Passwords do not match.')).toBeVisible()

    await fireEvent.input(confirm, { target: { value: 'abcdefgh' } })
    expect(screen.queryByText('Passwords do not match.')).toBeNull()
  })
})

describe('InvitationScreen', () => {
  function setup(overrides: Record<string, unknown> = {}) {
    const onjoin = vi.fn()
    const onleave = vi.fn()
    render(InvitationScreen, {
      invitationUsername: '',
      invitationPassword: '',
      invitationPasswordConfirm: '',
      invitationUsernameError: '',
      invitationPasswordError: '',
      invitationPasswordConfirmError: '',
      invitationUsernamePinned: false,
      invitationLoading: false,
      invitationError: '',
      invitationBusy: false,
      onjoin,
      onleave,
      ...overrides,
    })
    return { onjoin, onleave }
  }

  it('joins with the chosen credentials', async () => {
    const { onjoin } = setup()
    await fireEvent.submit(
      screen
        .getByRole('button', { name: 'Register' })
        .closest('form') as HTMLFormElement,
    )
    expect(onjoin).toHaveBeenCalledOnce()
  })

  it('can go back when the invitation is invalid', async () => {
    const { onleave } = setup({ invitationError: 'Invitation expired' })
    expect(screen.getByText('Invitation expired')).toBeVisible()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Back to sign in' }),
    )
    expect(onleave).toHaveBeenCalledOnce()
  })

  it('locks the username when the invitation pins it', () => {
    setup({ invitationUsernamePinned: true })
    expect(screen.getByLabelText('Username')).toBeDisabled()
  })

  it('flags mismatched passwords before submitting', async () => {
    setup()
    const password = screen.getByLabelText('Password')
    const confirm = screen.getByLabelText('Confirm password')

    await fireEvent.input(password, { target: { value: 'abcdefgh' } })
    await fireEvent.input(confirm, { target: { value: 'different' } })
    expect(screen.getByText('Passwords do not match.')).toBeVisible()

    await fireEvent.input(confirm, { target: { value: 'abcdefgh' } })
    expect(screen.queryByText('Passwords do not match.')).toBeNull()
  })
})
