import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import PresenceAvatars from './PresenceAvatars.svelte'
import { userId } from '@/lib/models/ids'

/*
 * Requirements: the page byline shows who created the page and who last
 * updated it from the document update history. Active collaborators report
 * awareness and appear as round avatars in the top bar; their states expire
 * automatically when they disconnect. Clicking an avatar opens user info and
 * navigates to that member's profile; overflow collapses into a counter.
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

afterEach(() => {
  vi.restoreAllMocks()
})

describe('PresenceAvatars', () => {
  // FR-CANVAS-065
  it('picks a person instead of opening their card when asked to', async () => {
    const onpick = vi.fn()
    const view = render(PresenceAvatars, {
      props: { users, onpick, picked: 2 },
    })
    await userEvent.click(screen.getByRole('button', { name: 'Follow Ada Lovelace' }))
    expect(onpick).toHaveBeenCalledWith(users[0])
    expect(screen.queryByRole('dialog')).toBeNull()
    const picked = screen.getByRole('button', { name: 'Stop following Grace Hopper' })
    expect(picked.getAttribute('aria-pressed')).toBe('true')
    expect(picked.classList.contains('picked')).toBe(true)
    view.unmount()
  })

  it('opens user info and navigates to the profile', async () => {
    const onopenuser = vi.fn()
    render(PresenceAvatars, { users, onopenuser })

    await userEvent.click(
      screen.getByRole('button', {
        name: 'Ada Lovelace is viewing this page. Open user info',
      }),
    )

    const card = screen.getByRole('dialog', {
      name: 'Ada Lovelace is viewing this page',
    })
    expect(card).toHaveTextContent('Ada Lovelace')
    expect(card).toHaveTextContent('Viewing this page')

    await userEvent.click(screen.getByRole('button', { name: /View profile/ }))

    expect(onopenuser).toHaveBeenCalledWith(users[0]?.id)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('closes the user card on Escape and restores focus', async () => {
    render(PresenceAvatars, { users })

    const avatar = screen.getByRole('button', {
      name: 'Ada Lovelace is viewing this page. Open user info',
    })
    await userEvent.click(avatar)
    expect(
      screen.getByRole('dialog', { name: 'Ada Lovelace is viewing this page' }),
    ).toBeTruthy()

    await userEvent.keyboard('{Escape}')

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(avatar).toHaveFocus()
  })

  it('collapses overflow into a counter with the remaining people', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 50,
      right: 50,
      bottom: 44,
      left: 0,
      top: 0,
      height: 24,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect)

    render(PresenceAvatars, { users })

    const counter = await screen.findByRole('button', {
      name: 'Show 2 more people viewing this page',
    })
    await userEvent.click(counter)

    const list = screen.getByRole('dialog', {
      name: 'People viewing this page',
    })
    expect(list).toHaveTextContent('Ada Lovelace')
    expect(list).toHaveTextContent('Grace Hopper')
    expect(list).toHaveTextContent('Alan Turing')
  })
})
