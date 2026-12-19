import { render, screen, waitFor } from '@testing-library/svelte'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import { authState } from '@/lib/app/core/auth.svelte'
import type { GroupSummary } from '@/lib/models/types'
import SettingsInvitationsTab from './SettingsInvitationsTab.svelte'

const GROUPS: GroupSummary[] = [
  { name: 'admin', builtin: true },
  { name: 'member', builtin: true },
  { name: 'qa-reviewers', builtin: false },
]

describe('SettingsInvitationsTab GroupChipInput Enter handling in Chromium (H-10)', () => {
  beforeEach(() => {
    authState.authMethods = { password: true, oidc: null }
  })

  it('adds the matching group chip on Enter without submitting the Invite member form', async () => {
    await page.viewport(1024, 800)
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
    await userEvent.click(groupsInput)
    await userEvent.keyboard('qa-reviewers{Enter}')

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Remove qa-reviewers group' }),
      ).toBeInTheDocument()
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(onCreateInvitation).not.toHaveBeenCalled()

    await userEvent.keyboard('{Enter}')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(onCreateInvitation).not.toHaveBeenCalled()

    await userEvent.click(
      screen.getByRole('button', { name: 'Create invitation link' }),
    )
    expect(onCreateInvitation).toHaveBeenCalledTimes(1)
  })

  it('never submits the form when CDP dispatches keyDown + char \\r + keyUp Enter', async () => {
    await page.viewport(1024, 800)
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
    await userEvent.click(groupsInput)
    await userEvent.keyboard('qa-reviewers')

    const events: string[] = []
    window.addEventListener(
      'keydown',
      (e) => {
        events.push(
          `kd:${JSON.stringify(e.key)}:${e.code}:${e.keyCode}:${e.defaultPrevented}`,
        )
      },
      true,
    )
    window.addEventListener(
      'keypress',
      (e) => {
        events.push(
          `kp:${JSON.stringify(e.key)}:${e.code}:${e.keyCode}:${e.defaultPrevented}`,
        )
      },
      true,
    )
    window.addEventListener(
      'submit',
      () => {
        events.push('submit')
      },
      true,
    )

    const session = cdp() as unknown as {
      send: (method: string, params: Record<string, unknown>) => Promise<void>
    }
    await session.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    })
    await session.send('Input.dispatchKeyEvent', {
      type: 'char',
      text: '\r',
      unmodifiedText: '\r',
    })
    await session.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    })

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Remove qa-reviewers group' }),
      ).toBeInTheDocument()
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(events.join(' | ')).not.toContain('submit')
    expect(onCreateInvitation).not.toHaveBeenCalled()
  })
})
