import type { Meta, StoryObj } from '@storybook/svelte-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import FieldDropdown from '@/lib/components/forms/FieldDropdown.svelte'

const meta = {
  title: 'Menus/Field dropdown',
  component: FieldDropdown,
  args: {
    value: 'status',
    options: [
      { value: 'status', label: 'Status', type: 'string' },
      { value: 'due', label: 'Due', type: 'date' },
      { value: 'owner', label: 'Owner', type: 'user', note: '1 member' },
    ],
    placeholder: 'Choose a property…',
    ariaLabel: 'Row property',
    disabled: false,
    showType: true,
    allowEmpty: true,
    onchange: fn(),
  },
} satisfies Meta<typeof FieldDropdown>

export default meta
type Story = StoryObj<typeof meta>

export const ShowsEveryOption: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const select = canvas.getByRole('combobox', { name: 'Row property' })

    await expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent?.trim()),
    ).toEqual([
      'Choose a property…',
      'Status · string',
      'Due · date',
      'Owner · user (1 member)',
    ])
  },
}

export const SelectsAnOption: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement)

    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Row property' }),
      'due',
    )

    await expect(args.onchange).toHaveBeenCalledWith('due')
  },
}
