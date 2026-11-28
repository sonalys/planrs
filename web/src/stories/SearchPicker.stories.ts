import type { Meta, StoryObj } from '@storybook/svelte-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import SearchPicker from '../lib/components/common/SearchPicker.svelte'
import { documentId } from '../lib/models/ids'

const pages = [
  { id: documentId('0190a000-0000-7000-8000-000000000101'), title: 'Roadmap' },
  {
    id: documentId('0190a000-0000-7000-8000-000000000102'),
    title: 'Release tracker',
  },
  {
    id: documentId('0190a000-0000-7000-8000-000000000103'),
    title: 'Launch checklist',
  },
]

const meta = {
  title: 'Menus/Search picker',
  component: SearchPicker,
  args: {
    value: null,
    options: pages,
    placeholder: 'Search pages…',
    ariaLabel: 'Search pages',
    disabled: false,
    autoOpen: false,
    onchange: fn(),
  },
} satisfies Meta<typeof SearchPicker>

export default meta
type Story = StoryObj<typeof meta>

export const OpensAndSelectsAnOption: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)

    await userEvent.click(
      canvas.getByRole('button', { name: 'Search pages' }),
    )

    const menu = canvas.getByRole('listbox')
    const options = within(menu).getAllByRole('option')
    await expect(options.map((option) => option.textContent?.trim())).toEqual([
      'Roadmap',
      'Release tracker',
      'Launch checklist',
    ])

    await userEvent.click(
      within(menu).getByRole('option', { name: 'Release tracker' }),
    )

    await expect(args.onchange).toHaveBeenCalledWith(pages[1]?.id)
    await expect(canvas.queryByRole('listbox')).not.toBeInTheDocument()
  },
}

export const FiltersAsYouType: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await userEvent.click(
      canvas.getByRole('button', { name: 'Search pages' }),
    )
    await userEvent.type(
      canvas.getByRole('combobox', { name: 'Search pages' }),
      'track',
    )

    const menu = canvas.getByRole('listbox')
    const options = within(menu).getAllByRole('option')
    await expect(options.map((option) => option.textContent?.trim())).toEqual([
      'Release tracker',
    ])
  },
}

export const KeyboardSelection: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)

    await userEvent.click(
      canvas.getByRole('button', { name: 'Search pages' }),
    )
    await userEvent.type(
      canvas.getByRole('combobox', { name: 'Search pages' }),
      'launch{Enter}',
    )

    await expect(args.onchange).toHaveBeenCalledWith(pages[2]?.id)
  },
}
