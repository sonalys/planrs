import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'svelte'
import RichTextEditor from './RichTextEditor.svelte'

async function setup(
  props: Partial<ComponentProps<typeof RichTextEditor>> = {},
) {
  const onchange = vi.fn()
  const onEnterAtEnd = vi.fn()
  render(RichTextEditor, {
    value: 'Hello',
    onchange,
    onEnterAtEnd,
    ...props,
  })
  const editor = await screen.findByRole('textbox', { name: 'Rich text' })
  await userEvent.click(editor)
  return { editor, onchange, onEnterAtEnd }
}

describe('RichTextEditor', () => {
  it('inserts a hard break for Shift+Enter in a single-line editor', async () => {
    const { onchange } = await setup({ singleLine: true })

    await userEvent.keyboard('{Shift>}{Enter}{/Shift}')

    await waitFor(() => expect(onchange).toHaveBeenCalled())
    expect(onchange.mock.calls.at(-1)?.[0]).toContain('<br')
  })

  it('leaves a single-line editor on plain Enter without a hard break', async () => {
    const { editor, onchange } = await setup({ singleLine: true })

    await userEvent.keyboard('{Enter}')

    expect(editor).not.toHaveFocus()
    expect(onchange.mock.calls.at(-1)?.[0] ?? '').not.toContain('<br')
  })

  it('inserts a hard break for Shift+Enter without submitting at the end', async () => {
    const { onchange, onEnterAtEnd } = await setup()

    await userEvent.keyboard('{Shift>}{Enter}{/Shift}')

    await waitFor(() => expect(onchange).toHaveBeenCalled())
    expect(onchange.mock.calls.at(-1)?.[0]).toContain('<br')
    expect(onEnterAtEnd).not.toHaveBeenCalled()
  })
})
