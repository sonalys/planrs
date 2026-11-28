import type { Meta, StoryObj } from '@storybook/svelte-vite'
import { expect, fn, screen, userEvent, within } from 'storybook/test'
import SidebarMenuDemo from '@/stories/SidebarMenuDemo.svelte'

const meta = {
  title: 'Menus/Sidebar row menu',
  component: SidebarMenuDemo,
  args: {
    title: 'Roadmap',
    onopen: fn(),
    onselect: fn(),
    onrowclick: fn(),
  },
} satisfies Meta<typeof SidebarMenuDemo>

export default meta
type Story = StoryObj<typeof meta>

export const OpensAndSelectsAnOption: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    const trigger = canvas.getByRole('button', {
      name: 'Page menu for Roadmap',
    })

    await userEvent.click(trigger)
    await expect(args.onopen).toHaveBeenCalledOnce()
    await expect(args.onrowclick).not.toHaveBeenCalled()

    const menu = screen.getByRole('menu', { name: 'Item actions' })
    const options = within(menu).getAllByRole('menuitem')
    await expect(options.map((option) => option.textContent?.trim())).toEqual([
      'Change icon',
      'Rename page',
      'Move to trash',
    ])

    await userEvent.click(
      within(menu).getByRole('menuitem', { name: 'Rename page' }),
    )

    await expect(args.onselect).toHaveBeenCalledWith('Rename page')
    await expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  },
}

export const BackdropClosesTheMenu: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await userEvent.click(
      canvas.getByRole('button', { name: 'Page menu for Roadmap' }),
    )
    await expect(
      screen.getByRole('menu', { name: 'Item actions' }),
    ).toBeInTheDocument()

    await userEvent.click(
      screen.getByRole('button', { name: 'Close context menu' }),
    )
    await expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  },
}
