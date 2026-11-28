import type { Meta, StoryObj } from '@storybook/svelte-vite'
import { expect, fn, screen, userEvent, within } from 'storybook/test'
import Breadcrumb from '../lib/components/navigation/Breadcrumb.svelte'
import { documentId } from '../lib/models/ids'

const documents = [
  {
    id: documentId('0190a000-0000-7000-8000-000000000201'),
    label: 'Roadmap',
  },
  {
    id: documentId('0190a000-0000-7000-8000-000000000202'),
    label: 'Release tracker',
  },
  {
    id: documentId('0190a000-0000-7000-8000-000000000203'),
    label: 'Launch checklist',
  },
]

const meta = {
  title: 'Menus/Breadcrumb',
  component: Breadcrumb,
  args: {
    items: [
      {
        id: '0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002',
        label: 'Projects',
        icon: '🚀',
        documents,
      },
      {
        id: '0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002/0190a000-0000-7000-8000-000000000003',
        label: 'Roadmap',
      },
    ],
    onselect: fn(),
    onopenpage: fn(),
  },
} satisfies Meta<typeof Breadcrumb>

export default meta
type Story = StoryObj<typeof meta>

export const OpensTheDocumentMenu: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)

    const trigger = canvas.getByRole('button', {
      name: 'List documents in Projects',
    })
    await userEvent.click(trigger)
    await expect(trigger).toHaveAttribute('aria-expanded', 'true')

    const menu = screen.getByRole('menu', { name: 'Documents in Projects' })
    const options = within(menu).getAllByRole('menuitem')
    await expect(options.map((option) => option.textContent?.trim())).toEqual([
      'Roadmap',
      'Release tracker',
      'Launch checklist',
    ])

    await userEvent.click(
      within(menu).getByRole('menuitem', { name: 'Release tracker' }),
    )

    await expect(args.onopenpage).toHaveBeenCalledWith(documents[1]?.id)
    await expect(
      screen.queryByRole('menu', { name: 'Documents in Projects' }),
    ).not.toBeInTheDocument()
  },
}

export const ClosesWhenClickingOutside: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await userEvent.click(
      canvas.getByRole('button', { name: 'List documents in Projects' }),
    )
    await expect(
      screen.getByRole('menu', { name: 'Documents in Projects' }),
    ).toBeInTheDocument()

    await userEvent.click(document.body)

    await expect(
      screen.queryByRole('menu', { name: 'Documents in Projects' }),
    ).not.toBeInTheDocument()
  },
}

export const CollapsedPath: Story = {
  args: {
    items: [
      { id: 'folder:workspace', label: 'Workspace' },
      { id: 'folder:team', label: 'Team' },
      { id: 'folder:resources', label: 'Resources' },
      { id: 'page:notes', label: 'Private notes' },
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await userEvent.click(
      canvas.getByRole('button', { name: /Show full path/ }),
    )
    const menu = screen.getByRole('menu', { name: 'Full path' })
    await expect(within(menu).getAllByRole('menuitem')).toHaveLength(4)
  },
}
