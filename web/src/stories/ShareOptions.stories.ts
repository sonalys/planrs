import type { Meta, StoryObj } from '@storybook/svelte-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import ShareOptions from '@/lib/components/auth/ShareOptions.svelte'
import { folderKey, userId } from '@/lib/models/ids'

const alice = userId('0190a000-0000-7000-8000-000000000301')
const bob = userId('0190a000-0000-7000-8000-000000000302')

const meta = {
  title: 'Menus/Share access',
  component: ShareOptions,
  args: {
    publicRelation: '',
    users: [
      { id: alice, username: 'alice', groups: ['admin'] },
      { id: bob, username: 'bob', groups: ['member'] },
    ],
    relations: {},
    groups: ['admin', 'member'],
    currentUserId: alice,
    saving: false,
    loading: false,
    error: '',
    onPublicChange: fn(),
    onGroupChange: fn(),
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
      'group:member': 'viewer',
      'group:admin': 'editor',
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const publicSelect = canvas.getByRole('combobox', {
      name: 'General access',
    })
    const bobSelect = canvas.getByRole('combobox', {
      name: 'Access for bob',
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
    ).toEqual(['Restricted', 'Anyone with link can view'])
    await expect(
      within(bobSelect)
        .getAllByRole('option')
        .map((option) => option.textContent?.trim()),
    ).toEqual(['Remove access', 'Can view', 'Can edit', 'No access'])
    await expect(
      within(memberSelect)
        .getAllByRole('option')
        .map((option) => option.textContent?.trim()),
    ).toEqual(['Remove access', 'Can view', 'Can edit', 'No access'])
    await expect(adminSelect).toHaveValue('editor')
  },
}

export const ChangesPublicAndMemberAccess: Story = {
  args: {
    relations: { [bob]: 'editor', 'group:member': 'viewer' },
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)

    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'General access' }),
      'viewer',
    )
    await expect(args.onPublicChange).toHaveBeenCalledWith('viewer')

    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Access for bob' }),
      'viewer',
    )
    await expect(args.onUserChange).toHaveBeenCalledWith(bob, 'viewer')

    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Access for member' }),
      'editor',
    )
    await expect(args.onGroupChange).toHaveBeenCalledWith('member', 'editor')
  },
}

export const SearchesPeopleToAdd: Story = {
  args: {
    relations: {},
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)

    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Access for new people' }),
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

export const OverridesInheritedPublicAndRevokesAccess: Story = {
  args: {
    publicRelation: 'none',
    inheritedPublic: {
      subject_id: '*',
      relation: 'viewer',
      folder: folderKey('0190a000-0000-7000-8000-000000000001'),
      folderLabel: 'Workspace',
    },
    relations: { [bob]: 'none' },
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    const publicSelect = canvas.getByRole('combobox', {
      name: 'General access',
    })
    await expect(
      within(publicSelect)
        .getAllByRole('option')
        .map((option) => option.textContent?.trim()),
    ).toEqual(['Inherited (Can view)', 'Restricted'])
    await expect(publicSelect).toHaveValue('none')
    await expect(
      canvas.getByRole('combobox', { name: 'Access for bob' }),
    ).toHaveValue('none')

    await userEvent.selectOptions(publicSelect, '')
    await expect(args.onPublicChange).toHaveBeenCalledWith('')
  },
}
