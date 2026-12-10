import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import InvitationRow from './InvitationRow.svelte'
import { userId } from '@/lib/models/ids'
import type { InvitationSummary } from '@/lib/models/types'

const invitation: InvitationSummary = {
  id: 'invitation-1',
  groups: ['member', 'engineering'],
  username: 'new-person',
  username_pinned: false,
  created_by: userId('0190a000-0000-7000-8000-000000000301'),
  created_at: '2026-11-01T10:00:00Z',
  expires_at: '2026-12-01T10:00:00Z',
  used_at: null,
  used_by: null,
  revoked_at: null,
  archived_at: null,
}

describe('InvitationRow', () => {
  it('cancels an active invitation', async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    const onArchive = vi.fn()
    render(InvitationRow, {
      invitation,
      status: 'Active',
      archiving: false,
      onCancel,
      onArchive,
    })

    expect(
      screen.getByText('Member, Engineering invitation'),
    ).toBeInTheDocument()
    expect(screen.getByText('new-person')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalledWith(invitation)
    expect(onArchive).not.toHaveBeenCalled()
  })

  it('archives a used invitation and shows progress while busy', async () => {
    const user = userEvent.setup()
    const onArchive = vi.fn()
    render(InvitationRow, {
      invitation: { ...invitation, used_at: '2026-11-02T10:00:00Z' },
      status: 'Used',
      archiving: false,
      onCancel: vi.fn(),
      onArchive,
    })

    await user.click(screen.getByRole('button', { name: 'Archive' }))
    expect(onArchive).toHaveBeenCalledOnce()
  })

  it('disables archive while the request is running', () => {
    render(InvitationRow, {
      invitation: { ...invitation, used_at: '2026-11-02T10:00:00Z' },
      status: 'Used',
      archiving: true,
      onCancel: vi.fn(),
      onArchive: vi.fn(),
    })

    expect(screen.getByRole('button', { name: 'Archiving…' })).toBeDisabled()
  })
})
