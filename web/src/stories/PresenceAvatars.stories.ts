import type { Meta, StoryObj } from '@storybook/svelte-vite'
import { expect, fn, screen, userEvent, within } from 'storybook/test'
import { userId } from '@/lib/models/ids'
import PresenceAvatarsDemo from '@/stories/PresenceAvatarsDemo.svelte'

const colors = [
  '#e11d48',
  '#7c3aed',
  '#2563eb',
  '#0d9488',
  '#d97706',
  '#db2777',
  '#4f46e5',
  '#0891b2',
]

const names = [
  'Ada Lovelace',
  'Grace Hopper',
  'Alan Turing',
  'Katherine Johnson',
  'Edsger Dijkstra',
  'Barbara Liskov',
  'Donald Knuth',
  'Margaret Hamilton',
  'Linus Torvalds',
  'Radia Perlman',
  'Ken Thompson',
  'Frances Allen',
  'Dennis Ritchie',
  'Anita Borg',
]

function people(count: number, options: { guestIndex?: number } = {}) {
  return names.slice(0, count).map((name, index) => ({
    clientId: index + 1,
    ...(index === options.guestIndex
      ? {}
      : {
          id: userId(
            `0190a000-0000-7000-8000-${String(400 + index).padStart(12, '0')}`,
          ),
        }),
    name,
    color: colors[index % colors.length] ?? '#337ea9',
  }))
}

const meta = {
  title: 'Collaboration/Presence avatars',
  component: PresenceAvatarsDemo,
  args: {
    users: people(3),
    slotWidth: 240,
    onopenuser: fn(),
  },
} satisfies Meta<typeof PresenceAvatarsDemo>

export default meta
type Story = StoryObj<typeof meta>

export const SingleViewer: Story = {
  args: {
    users: people(1),
    slotWidth: 240,
  },
}

export const SeveralViewers: Story = {
  args: {
    users: people(3),
    slotWidth: 240,
  },
}

export const OverflowCounter: Story = {
  args: {
    users: people(14),
    slotWidth: 200,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    const counter = await canvas.findByRole('button', {
      name: /Show \d+ more people viewing this page/,
    })
    await expect(counter).toHaveTextContent(/^\+\d+$/)

    await userEvent.click(counter)

    const list = screen.getByRole('dialog', {
      name: 'People viewing this page',
    })
    await expect(within(list).getAllByRole('button')).toHaveLength(14)
  },
}

export const OpenUserCard: Story = {
  args: {
    users: people(3),
    slotWidth: 240,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await userEvent.click(
      canvas.getByRole('button', {
        name: 'Ada Lovelace is viewing this page. Open user info',
      }),
    )

    const card = await screen.findByRole('dialog', {
      name: 'Ada Lovelace is viewing this page',
    })
    await expect(card).toHaveTextContent('Viewing this page')
    await expect(
      within(card).getByRole('button', { name: /View profile/ }),
    ).toBeInTheDocument()
  },
}

export const GuestUserCard: Story = {
  args: {
    users: people(2, { guestIndex: 1 }),
    slotWidth: 240,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await userEvent.click(
      canvas.getByRole('button', {
        name: 'Grace Hopper is viewing this page. Open user info',
      }),
    )

    const card = await screen.findByRole('dialog', {
      name: 'Grace Hopper is viewing this page',
    })
    await expect(card).toHaveTextContent('Profile unavailable for this guest.')
    await expect(
      within(card).queryByRole('button', { name: /View profile/ }),
    ).not.toBeInTheDocument()
  },
}
