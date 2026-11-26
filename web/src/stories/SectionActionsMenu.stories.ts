import type { Meta, StoryObj } from '@storybook/svelte-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import SectionActionsMenu from '../lib/SectionActionsMenu.svelte'

const meta = {
  title: 'Menus/Section actions',
  component: SectionActionsMenu,
  args: {
    focusKey: 'section-1',
    viewLinkKey: 'section-1',
    showViewLink: true,
    canWrite: true,
    onViewLink: fn(),
    onCopyLink: fn(),
    onRemove: fn(),
  },
  globals: {
    viewport: { value: 'mobile1' },
  },
} satisfies Meta<typeof SectionActionsMenu>

export default meta
type Story = StoryObj<typeof meta>

export const OpensAndSelectsAnAction: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)
    const trigger = canvas.getByRole('button', { name: 'Section actions' })

    // Focus also reveals the trigger on a wide/hover-capable canvas.
    trigger.focus()
    await userEvent.click(trigger)

    const menu = canvas.getByRole('menu', { name: 'Section actions' })
    const items = within(menu).getAllByRole('menuitem')
    await expect(items.map((item) => item.getAttribute('aria-label'))).toEqual([
      'Change linked source',
      'Copy link to this section',
      'Delete section',
    ])

    await userEvent.click(
      within(menu).getByRole('menuitem', {
        name: 'Copy link to this section',
      }),
    )
    await expect(args.onCopyLink).toHaveBeenCalledOnce()
    await expect(canvas.queryByRole('menu')).not.toBeInTheDocument()
  },
}
