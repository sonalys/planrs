import type { Meta, StoryObj } from '@storybook/svelte-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import ShareOptions from '../lib/ShareOptions.svelte'
import { userId } from '../lib/ids'

const alice = userId('0190a000-0000-7000-8000-000000000301')
const bob = userId('0190a000-0000-7000-8000-000000000302')

const meta = {
  title: 'Menus/Share access',
  component: ShareOptions,
  args: {
    publicRelation: '',
    users: [
      { id: alice, username: 'alice', role: 'admin' },
      { id: bob, username: 'bob', role: 'member' },
    ],
    relations: {},
    currentUserId: alice,
    saving: false,
    loading: false,
    error: '',
    onPublicChange: fn(),
    onUserChange: fn(),
    onOpenUser: fn(),
  },
} satisfies Meta<typeof ShareOptions>

export default meta
type Story = StoryObj<typeof meta>

export const ShowsAccessOptions: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const publicSelect = canvas.getByRole('combobox', {
      name: 'Public access',
    })
    const bobSelect = canvas.getByRole('combobox', {
      name: 'Access for bob',
    })

    await expect(
      within(publicSelect)
        .getAllByRole('option')
        .map((option) => option.textContent?.trim()),
    ).toEqual(['No public access', 'Can view', 'Can edit', 'Blocked'])
    await expect(
      within(bobSelect)
        .getAllByRole('option')
        .map((option) => option.textContent?.trim()),
    ).toEqual([
      'Inherited / no direct access',
      'Can view',
      'Can edit',
      'Blocked',
    ])
  },
}

export const ChangesPublicAndMemberAccess: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)

    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Public access' }),
      'viewer',
    )
    await expect(args.onPublicChange).toHaveBeenCalledWith('viewer')

    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Access for bob' }),
      'editor',
    )
    await expect(args.onUserChange).toHaveBeenCalledWith(bob, 'editor')
  },
}
