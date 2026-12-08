import type { Meta, StoryObj } from '@storybook/svelte-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import PropertyValueEditor from '@/lib/components/properties/PropertyValueEditor.svelte'

const meta = {
  title: 'Editors/Property value',
  component: PropertyValueEditor,
  args: {
    value: { type: 'date', value: '2026-11-26' },
    documents: [],
    users: [],
    readOnly: false,
    showType: false,
    multiline: false,
    onchange: fn(),
  },
} satisfies Meta<typeof PropertyValueEditor>

export default meta
type Story = StoryObj<typeof meta>

export const SelectableDate: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const input = canvas.getByRole('textbox', { name: 'Property value' })

    // Dates use a text field so selecting and copying never opens the native
    // date picker. The ISO placeholder still documents the accepted format.
    await expect(input).toHaveAttribute('type', 'text')
    await expect(input).toHaveAttribute('placeholder', 'YYYY-MM-DD')

    await userEvent.tripleClick(input)
    await expect(input).toHaveValue('2026-11-26')
    await expect((input as HTMLInputElement).selectionStart).toBe(0)
    await expect((input as HTMLInputElement).selectionEnd).toBe(10)
  },
}
