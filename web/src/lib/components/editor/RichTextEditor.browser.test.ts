import { render, waitFor } from '@testing-library/svelte'
import { userEvent } from 'vitest/browser'
import { describe, expect, it } from 'vitest'
import RichTextEditor from './RichTextEditor.svelte'

/*
 * Requirements: references render as inline text in rich text and must take
 * part in native selection. Dragging through a reference keeps it highlighted,
 * and in read-only pages the selection spreads across neighboring text
 * sections and headings instead of being clamped to one editor.
 */

const referenceId = '0190a000-0000-7000-8000-000000000099'
const referenceHtml =
  `<p>Before <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">Reference Label</span> after</p>`

function renderSection(value: string) {
  const result = render(RichTextEditor, {
    value,
    readOnly: true,
    onchange: () => {},
    onOpenReference: () => {},
  })
  const editor = result.container.querySelector<HTMLElement>(
    '[role="textbox"][aria-label="Rich text"]',
  )
  if (!editor) throw new Error('editor missing')
  return { editor }
}

describe('RichTextEditor selection', () => {
  it('selects through a reference into a neighboring section', async () => {
    const first = renderSection(referenceHtml)
    const second = renderSection('<p>Neighbor text</p>')
    const reference = first.editor.querySelector<HTMLElement>(
      `[data-doc-ref="${referenceId}"]`,
    )
    if (!reference) throw new Error('reference missing')
    await waitFor(() => expect(first.editor.textContent).toContain('after'))
    await waitFor(() => expect(second.editor.textContent).toContain('Neighbor'))

    expect(getComputedStyle(reference).userSelect).toBe('text')

    await userEvent.pointer([
      { target: first.editor, coords: { x: 10, y: 10 }, keys: '[MouseLeft>]' },
      { target: second.editor, coords: { x: 120, y: 10 } },
      { keys: '[/MouseLeft]' },
    ])

    const selected = window.getSelection()?.toString() ?? ''
    expect(selected).toContain('Reference Label')
    expect(selected).toContain('Neighbor')
  })

})
