import { render, screen, waitFor } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import PresenceAvatarsHarness from '@/test/PresenceAvatarsHarness.svelte'
import { userId } from '@/lib/models/ids'

/*
 * Requirements: the presence control uses the free width beside the
 * breadcrumb. It must show every avatar that fits and only collapse the
 * remainder into the counter, rather than treating its own shrink-to-fit width
 * as the available space.
 */

const users = [
  {
    clientId: 1,
    id: userId('0190a000-0000-7000-8000-000000000301'),
    name: 'Ada Lovelace',
    color: '#337ea9',
  },
  {
    clientId: 2,
    id: userId('0190a000-0000-7000-8000-000000000302'),
    name: 'Grace Hopper',
    color: '#448361',
  },
  {
    clientId: 3,
    id: userId('0190a000-0000-7000-8000-000000000303'),
    name: 'Alan Turing',
    color: '#d9730d',
  },
]

describe('PresenceAvatars layout', () => {
  // FR-PRESENCE-008
  it('shows every avatar that fits beside the breadcrumb', async () => {
    render(PresenceAvatarsHarness, { users })

    await waitFor(() => {
      expect(
        screen.queryByRole('button', {
          name: /Show \d+ more (person|people) viewing this page/,
        }),
      ).toBeNull()
    })
    expect(
      screen.getByRole('button', {
        name: 'Ada Lovelace is viewing this page. Open user info',
      }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', {
        name: 'Grace Hopper is viewing this page. Open user info',
      }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', {
        name: 'Alan Turing is viewing this page. Open user info',
      }),
    ).toBeInTheDocument()
  })

  // FR-PRESENCE-008
  it('collapses only the avatars that do not fit', async () => {
    render(PresenceAvatarsHarness, { users, width: 60 })

    const counter = await screen.findByRole('button', {
      name: /Show \d+ more (person|people) viewing this page/,
    })
    expect(counter.textContent).toMatch(/\+\d+/)
    expect(
      screen.queryByRole('button', {
        name: 'Alan Turing is viewing this page. Open user info',
      }),
    ).toBeNull()
  })
})
