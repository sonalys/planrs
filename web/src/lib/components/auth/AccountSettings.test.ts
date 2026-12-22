import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import AccountSettings from './AccountSettings.svelte'

type Save = (value: string) => Promise<string | null>

function setup(overrides: Record<string, unknown> = {}) {
  const callbacks = {
    onSaveUsername: vi.fn<Save>(async () => null),
    onSavePassword: vi.fn<Save>(async () => null),
  }
  const view = render(AccountSettings, {
    username: 'alice',
    groups: ['admin'],
    online: true,
    ...callbacks,
    ...overrides,
  })
  return { ...callbacks, ...view, user: userEvent.setup() }
}

const changeUsername = () =>
  screen.getByRole('button', { name: 'Change username' })
const changePassword = () =>
  screen.getByRole('button', { name: 'Change password' })

describe('AccountSettings', () => {
  it('reveals the username form in place, filled and focused', async () => {
    const { user } = setup()
    expect(screen.queryByLabelText('New username')).toBeNull()
    expect(changeUsername()).toHaveAttribute('aria-expanded', 'false')

    await user.click(changeUsername())

    const field = screen.getByLabelText('New username')
    expect(field).toHaveValue('alice')
    expect(field).toHaveFocus()
    expect(changeUsername()).toHaveAttribute('aria-expanded', 'true')
  })
  it('reveals the password form in place, empty and focused', async () => {
    const { user } = setup()

    await user.click(changePassword())

    const field = screen.getByLabelText('New password')
    expect(field).toHaveValue('')
    expect(field).toHaveFocus()
    expect(changePassword()).toHaveAttribute('aria-expanded', 'true')
  })
  it('discards the draft and returns focus when cancelled', async () => {
    const { user, onSaveUsername } = setup()
    await user.click(changeUsername())
    await user.clear(screen.getByLabelText('New username'))
    await user.type(screen.getByLabelText('New username'), 'bob')

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByLabelText('New username')).toBeNull()
    expect(changeUsername()).toHaveFocus()
    expect(onSaveUsername).not.toHaveBeenCalled()
    await user.click(changeUsername())
    expect(screen.getByLabelText('New username')).toHaveValue('alice')
  })
  it('closes the open form on Escape', async () => {
    const { user } = setup()
    await user.click(changePassword())
    await user.type(screen.getByLabelText('New password'), 'secret')

    await user.keyboard('{Escape}')

    expect(screen.queryByLabelText('New password')).toBeNull()
    expect(changePassword()).toHaveFocus()
  })
  it('keeps one form open at a time and drops the other draft', async () => {
    const { user } = setup()
    await user.click(changePassword())
    await user.type(screen.getByLabelText('New password'), 'long-enough-1')

    await user.click(changeUsername())

    expect(screen.queryByLabelText('New password')).toBeNull()
    expect(screen.getByLabelText('New username')).toHaveFocus()
    await user.click(changePassword())
    expect(screen.getByLabelText('New password')).toHaveValue('')
  })
  it('disables both changes offline and says why', () => {
    setup({ online: false })

    expect(changeUsername()).toBeDisabled()
    expect(changePassword()).toBeDisabled()
    expect(screen.getByText(/needs a connection/)).toBeVisible()
    expect(changePassword()).toHaveAccessibleDescription(/needs a connection/)
  })
  it('enables the changes again once the device is back online', async () => {
    const { rerender } = setup({ online: false })

    await rerender({ online: true })

    expect(changeUsername()).toBeEnabled()
    expect(changePassword()).toBeEnabled()
    expect(screen.queryByText(/needs a connection/)).toBeNull()
  })
  it.each([
    ['   ', 'Enter a username.'],
    ['bad name!', 'Use only letters, numbers, hyphens, and underscores.'],
  ])('rejects the username %j beside the field', async (value, reason) => {
    const { user, onSaveUsername } = setup()
    await user.click(changeUsername())
    const field = screen.getByLabelText('New username')
    await user.clear(field)
    await user.type(field, value)

    await user.click(screen.getByRole('button', { name: 'Save username' }))

    expect(await screen.findByText(reason)).toBeVisible()
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(field).toHaveAccessibleDescription(expect.stringContaining(reason))
    await waitFor(() => expect(field).toHaveFocus())
    expect(onSaveUsername).not.toHaveBeenCalled()
  })
  it('closes without a request when the username is unchanged', async () => {
    const { user, onSaveUsername } = setup()
    await user.click(changeUsername())

    await user.click(screen.getByRole('button', { name: 'Save username' }))

    await waitFor(() =>
      expect(screen.queryByLabelText('New username')).toBeNull(),
    )
    expect(onSaveUsername).not.toHaveBeenCalled()
    expect(screen.queryByText('Username updated.')).toBeNull()
  })
  it('saves a trimmed username, closes, and confirms it', async () => {
    const { user, onSaveUsername } = setup()
    await user.click(changeUsername())
    const field = screen.getByLabelText('New username')
    await user.clear(field)
    await user.type(field, ' alice_2 {Enter}')

    expect(await screen.findByText('Username updated.')).toBeVisible()
    expect(onSaveUsername).toHaveBeenCalledExactlyOnceWith('alice_2')
    expect(screen.queryByLabelText('New username')).toBeNull()
    expect(changeUsername()).toHaveFocus()
  })
  it('rejects a short password beside the new password field', async () => {
    const { user, onSavePassword } = setup()
    await user.click(changePassword())
    const field = screen.getByLabelText('New password')
    await user.type(field, 'short')
    await user.type(screen.getByLabelText('Confirm new password'), 'short')

    await user.click(screen.getByRole('button', { name: 'Update password' }))

    expect(await screen.findByText('Use at least 8 characters.')).toBeVisible()
    expect(field).toHaveAttribute('aria-invalid', 'true')
    await waitFor(() => expect(field).toHaveFocus())
    expect(onSavePassword).not.toHaveBeenCalled()
  })
  it('rejects a confirmation that does not match', async () => {
    const { user, onSavePassword } = setup()
    await user.click(changePassword())
    await user.type(screen.getByLabelText('New password'), 'long-enough-1')
    const confirm = screen.getByLabelText('Confirm new password')
    await user.type(confirm, 'long-enough-2')

    await user.click(screen.getByRole('button', { name: 'Update password' }))

    expect(await screen.findByText('Passwords do not match.')).toBeVisible()
    expect(confirm).toHaveAttribute('aria-invalid', 'true')
    await waitFor(() => expect(confirm).toHaveFocus())
    expect(onSavePassword).not.toHaveBeenCalled()
  })
  it('masks both password fields until asked to show them', async () => {
    const { user } = setup()
    await user.click(changePassword())
    const field = screen.getByLabelText('New password')
    const confirm = screen.getByLabelText('Confirm new password')
    const reveal = screen.getByRole('button', { name: 'Show password' })
    expect(field).toHaveAttribute('type', 'password')
    expect(confirm).toHaveAttribute('type', 'password')
    expect(reveal).toHaveAttribute('aria-pressed', 'false')

    await user.click(reveal)
    expect(field).toHaveAttribute('type', 'text')
    expect(confirm).toHaveAttribute('type', 'text')
    expect(reveal).toHaveAttribute('aria-pressed', 'true')

    await user.click(reveal)
    expect(field).toHaveAttribute('type', 'password')
    expect(confirm).toHaveAttribute('type', 'password')
  })
  it('saves the password, closes, and forgets what was typed', async () => {
    const { user, onSavePassword } = setup()
    await user.click(changePassword())
    await user.type(screen.getByLabelText('New password'), 'long-enough-1')
    await user.type(
      screen.getByLabelText('Confirm new password'),
      'long-enough-1{Enter}',
    )

    expect(await screen.findByText('Password updated.')).toBeVisible()
    expect(onSavePassword).toHaveBeenCalledExactlyOnceWith('long-enough-1')
    expect(screen.queryByLabelText('New password')).toBeNull()

    await user.click(changePassword())
    expect(screen.getByLabelText('New password')).toHaveValue('')
    expect(screen.getByLabelText('Confirm new password')).toHaveValue('')
    expect(screen.queryByText('Password updated.')).toBeNull()
  })
  it('ignores a second submit and a cancel while the save is pending', async () => {
    let settle: (reason: string | null) => void = () => {}
    const onSaveUsername = vi.fn<Save>(
      () => new Promise((resolve) => (settle = resolve)),
    )
    const { user } = setup({ onSaveUsername })
    await user.click(changeUsername())
    const field = screen.getByLabelText('New username')
    await user.clear(field)
    await user.type(field, 'bob{Enter}')

    const saving = await screen.findByRole('button', { name: 'Saving…' })
    expect(saving).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await user.type(field, '{Enter}')
    await user.keyboard('{Escape}')
    expect(onSaveUsername).toHaveBeenCalledOnce()
    expect(field).toBeInTheDocument()

    settle(null)
    expect(await screen.findByText('Username updated.')).toBeVisible()
  })
  it('ignores a second password submit while the save is pending', async () => {
    let settle: (reason: string | null) => void = () => {}
    const onSavePassword = vi.fn<Save>(
      () => new Promise((resolve) => (settle = resolve)),
    )
    const { user } = setup({ onSavePassword })
    await user.click(changePassword())
    await user.type(screen.getByLabelText('New password'), 'long-enough-1')
    const confirm = screen.getByLabelText('Confirm new password')
    await user.type(confirm, 'long-enough-1{Enter}')

    expect(
      await screen.findByRole('button', { name: 'Updating…' }),
    ).toBeDisabled()
    await user.type(confirm, '{Enter}')
    expect(onSavePassword).toHaveBeenCalledOnce()

    settle(null)
    expect(await screen.findByText('Password updated.')).toBeVisible()
  })

  it('leaves focus where the user moved it while the save was pending', async () => {
    let settle: (reason: string | null) => void = () => {}
    const onSaveUsername = vi.fn<Save>(
      () => new Promise((resolve) => (settle = resolve)),
    )
    const { user } = setup({ onSaveUsername })
    await user.click(changeUsername())
    const field = screen.getByLabelText('New username')
    await user.clear(field)
    await user.type(field, 'bob{Enter}')
    await screen.findByRole('button', { name: 'Saving…' })
    changePassword().focus()

    settle(null)

    expect(await screen.findByText('Username updated.')).toBeVisible()
    expect(changePassword()).toHaveFocus()
  })
  it('keeps the form usable when the save throws', async () => {
    const { user } = setup({
      onSaveUsername: vi.fn<Save>(async () => {
        throw new Error('network down')
      }),
    })
    await user.click(changeUsername())
    const field = screen.getByLabelText('New username')
    await user.clear(field)
    await user.type(field, 'bob{Enter}')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Something went wrong. Try again.',
    )
    expect(field).toHaveValue('bob')
    expect(screen.getByRole('button', { name: 'Save username' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('New username')).toBeNull()
  })
  it('keeps the form and the draft when the change is rejected', async () => {
    const { user } = setup({
      onSaveUsername: vi.fn<Save>(async () => 'Username already exists'),
    })
    await user.click(changeUsername())
    const field = screen.getByLabelText('New username')
    await user.clear(field)
    await user.type(field, 'bob{Enter}')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Username already exists',
    )
    expect(field).toHaveValue('bob')
    expect(screen.getByRole('button', { name: 'Save username' })).toBeEnabled()
    expect(screen.queryByText('Username updated.')).toBeNull()
  })
  it('keeps the typed password when the change is rejected', async () => {
    const { user } = setup({
      onSavePassword: vi.fn<Save>(async () => 'Something went wrong.'),
    })
    await user.click(changePassword())
    await user.type(screen.getByLabelText('New password'), 'long-enough-1')
    await user.type(
      screen.getByLabelText('Confirm new password'),
      'long-enough-1{Enter}',
    )

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Something went wrong.',
    )
    expect(screen.getByLabelText('New password')).toHaveValue('long-enough-1')
  })

  it('lets non-OIDC users set, update, and clear their name', async () => {
    const onSaveName = vi.fn(async () => null)
    const { user } = setup({
      firstName: 'Ada',
      lastName: 'Lovelace',
      onSaveName,
    })

    const trigger = screen.getByRole('button', { name: 'Change name' })
    await user.click(trigger)
    const first = screen.getByLabelText('First name')
    const last = screen.getByLabelText('Last name')
    expect(first).toHaveValue('Ada')
    expect(last).toHaveValue('Lovelace')
    expect(first).toHaveFocus()

    await user.clear(first)
    await user.type(first, '  Augusta  ')
    await user.clear(last)
    await user.click(screen.getByRole('button', { name: 'Save name' }))

    expect(await screen.findByText('Name updated.')).toBeVisible()
    expect(onSaveName).toHaveBeenCalledExactlyOnceWith({
      first_name: 'Augusta',
      last_name: null,
    })
    expect(trigger).toHaveFocus()
  })

  it('lets non-OIDC users upload an avatar, set an image URL, and remove an avatar', async () => {
    const onUploadAvatar = vi.fn(async () => null)
    const onSaveAvatarUrl = vi.fn(async () => null)
    const onRemoveAvatar = vi.fn(async () => null)
    const uploadedUrl = `/api/avatars/${'c'.repeat(64)}.png`
    const { user, rerender } = setup({
      avatarUrl: null,
      onUploadAvatar,
      onSaveAvatarUrl,
      onRemoveAvatar,
    })

    const trigger = screen.getByRole('button', { name: 'Change avatar' })
    await user.click(trigger)

    const fileInput = screen.getByLabelText(
      'Upload avatar image',
    ) as HTMLInputElement
    const file = new File(['png'], 'me.png', { type: 'image/png' })
    await user.upload(fileInput, file)

    expect(await screen.findByText('Avatar updated.')).toBeVisible()
    expect(onUploadAvatar).toHaveBeenCalledExactlyOnceWith(file)

    await rerender({ avatarUrl: uploadedUrl })
    await user.click(trigger)
    expect(screen.getByLabelText('Or image URL')).toHaveValue('')
    await user.click(screen.getByRole('button', { name: 'Save URL' }))
    expect(onSaveAvatarUrl).not.toHaveBeenCalled()

    await user.click(trigger)
    await user.type(
      screen.getByLabelText('Or image URL'),
      'https://example.com/me.png',
    )
    await user.click(screen.getByRole('button', { name: 'Save URL' }))
    expect(await screen.findByText('Avatar updated.')).toBeVisible()
    expect(onSaveAvatarUrl).toHaveBeenCalledExactlyOnceWith(
      'https://example.com/me.png',
    )

    await user.click(trigger)
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    expect(await screen.findByText('Avatar removed.')).toBeVisible()
    expect(onRemoveAvatar).toHaveBeenCalledOnce()
  })

  it('rejects invalid avatar URLs and locks name and avatar for OIDC users', async () => {
    const onSaveAvatarUrl = vi.fn(async () => null)
    const { user, rerender } = setup({
      firstName: 'Ada',
      lastName: 'Lovelace',
      avatarUrl: 'https://id.example/ada.png',
      onSaveName: vi.fn(async () => null),
      onSaveAvatarUrl,
      onUploadAvatar: vi.fn(async () => null),
      onRemoveAvatar: vi.fn(async () => null),
    })

    await user.click(screen.getByRole('button', { name: 'Change avatar' }))
    const urlInput = screen.getByLabelText('Or image URL')
    await user.clear(urlInput)
    await user.type(urlInput, 'javascript:alert(1)')
    await user.click(screen.getByRole('button', { name: 'Save URL' }))
    expect(
      await screen.findByText('Enter an http or https image URL.'),
    ).toBeVisible()
    expect(onSaveAvatarUrl).not.toHaveBeenCalled()

    await rerender({ oidcManaged: true, ssoName: 'Pocket ID' })
    expect(screen.queryByRole('button', { name: 'Change name' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Change avatar' })).toBeNull()
    expect(screen.getByText(/Ada Lovelace · Managed by Pocket ID\./)).toBeVisible()
    expect(screen.getByText('Managed by Pocket ID.')).toBeVisible()
  })
})
