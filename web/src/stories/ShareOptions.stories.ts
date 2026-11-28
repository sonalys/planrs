import type { Meta, StoryObj } from '@storybook/svelte-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import ShareOptions from '../lib/components/auth/ShareOptions.svelte'
import { userId } from '../lib/models/ids'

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
    roles: ['admin', 'member'],
    currentUserId: alice,
    saving: false,
    loading: false,
    error: '',
    onPublicChange: fn(),
    onRoleChange: fn(),
    onUserChange: fn(),
    onOpenUser: fn(),
  },
} satisfies Meta<typeof ShareOptions>

export default meta
type Story = StoryObj<typeof meta>

export const ShowsAccessOptions: Story = {
  args: {
    relations: {
      [bob]: 'editor',
      'role:member': 'viewer',
      'role:admin': 'editor',
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const publicSelect = canvas.getByRole('combobox', {
      name: 'General access',
    })
    const bobSelect = canvas.getByRole('combobox', {
      name: 'Role for bob',
    })
    const memberSelect = canvas.getByRole('combobox', {
      name: 'Access for member',
    })
    const adminSelect = canvas.getByRole('combobox', {
      name: 'Access for admin',
    })

    await expect(
      within(publicSelect)
        .getAllByRole('option')
        .map((option) => option.textContent?.trim()),
    ).toEqual([
      'Restricted',
      'Anyone with link can view',
      'Anyone with link can edit',
    ])
    await expect(
      within(bobSelect)
        .getAllByRole('option')
        .map((option) => option.textContent?.trim()),
    ).toEqual(['Remove access', 'Can view', 'Can edit'])
    await expect(
      within(memberSelect)
        .getAllByRole('option')
        .map((option) => option.textContent?.trim()),
    ).toEqual(['No role access', 'Can view', 'Can edit'])
    await expect(adminSelect).toHaveValue('editor')
  },
}

export const ChangesPublicAndMemberAccess: Story = {
  args: {
    relations: { [bob]: 'editor', 'role:member': 'viewer' },
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)

    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'General access' }),
      'viewer',
    )
    await expect(args.onPublicChange).toHaveBeenCalledWith('viewer')

    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Role for bob' }),
      'viewer',
    )
    await expect(args.onUserChange).toHaveBeenCalledWith(bob, 'viewer')

    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Access for member' }),
      'editor',
    )
    await expect(args.onRoleChange).toHaveBeenCalledWith('member', 'editor')
  },
}

export const SearchesPeopleToAdd: Story = {
  args: {
    relations: {},
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)

    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Role for new people' }),
      'editor',
    )
    await userEvent.click(
      canvas.getByRole('button', { name: 'Search people' }),
    )
    await userEvent.type(
      canvas.getByRole('combobox', { name: 'Search people' }),
      'bob',
    )
    await userEvent.click(await canvas.findByRole('option', { name: /bob/ }))
    await expect(args.onUserChange).toHaveBeenCalledWith(bob, 'editor')
  },
}
