import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { authState } from '@/lib/app/core/auth.svelte'
import type { GroupSummary } from '@/lib/models/types'
import SettingsInvitationsTab from './SettingsInvitationsTab.svelte'

const GROUPS: GroupSummary[] = [
  { name: 'admin', builtin: true },
  { name: 'member', builtin: true },
  { name: 'design', builtin: false },
]

describe('SettingsInvitationsTab GroupChipInput Enter handling (H-10)', () => {
  beforeEach(() => {
    authState.authMethods = { password: true, oidc: null }
  })

  it('never submits the Invite member form when pressing Enter inside the Groups combobox', async () => {
    const user = userEvent.setup()
    const onCreateInvitation = vi.fn()
    render(SettingsInvitationsTab, {
      groupOptions: GROUPS,
      inviteGroupsDraft: ['member'],
      inviteUsernameDraft: '',
      pinInviteUsername: false,
      creatingInvitation: false,
      createdInvitation: null,
      createdInvitationLink: '',
      invitationsError: '',
      invitationNotice: '',
      invitations: [],
      activeInvitations: [],
      invitationsLoading: false,
      archivingInvitationId: null,
      onCreateInvitation,
      onCopyCreatedInvitation: vi.fn(),
      onCancelInvitation: vi.fn(),
      onArchiveInvitation: vi.fn(),
    })

    const groupsInput = screen.getByRole('combobox', { name: 'Groups' })
    await user.click(groupsInput)
    await user.type(groupsInput, 'des{Enter}')

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Remove design group' }),
      ).toBeInTheDocument()
    })
    expect(onCreateInvitation).not.toHaveBeenCalled()

    await user.keyboard('{Enter}')
    expect(onCreateInvitation).not.toHaveBeenCalled()

    await user.type(groupsInput, 'unknown-group{Enter}')
    expect(onCreateInvitation).not.toHaveBeenCalled()

    await user.click(
      screen.getByRole('button', { name: 'Create invitation link' }),
    )
    expect(onCreateInvitation).toHaveBeenCalledTimes(1)
  })
})
