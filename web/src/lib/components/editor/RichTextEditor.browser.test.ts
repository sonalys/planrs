import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'

/*
 * Requirements: references render as inline text in rich text and must take
 * part in native selection. Dragging through a reference keeps it highlighted,
 * and in read-only pages the selection spreads across neighboring text
 * sections and headings instead of being clamped to one editor.
 */

const referenceId = '0190a000-0000-7000-8000-000000000099'
const referenceHtml = `<p>Before <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">Reference Label</span> after</p>`

function selectText(node: Node, start: number, end: number): void {
  const range = document.createRange()
  range.setStart(node, start)
  range.setEnd(node, end)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  document.dispatchEvent(new Event('selectionchange'))
}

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

function renderChecklistLabel(value: string) {
  const result = render(RichTextEditor, {
    value,
    singleLine: true,
    inlineOnly: true,
    onchange: () => {},
  })
  const editor =
    result.container.querySelector<HTMLElement>('.rich-text-content')
  if (!editor) throw new Error('label editor missing')
  return editor
}

function selectLabelText(
  editor: HTMLElement,
  start: number,
  end: number,
): void {
  editor.focus()
  const node = editor.querySelector('p')?.firstChild
  if (!node) throw new Error('label text missing')
  const range = document.createRange()
  range.setStart(node, start)
  range.setEnd(node, end)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  document.dispatchEvent(new Event('selectionchange'))
}

function attachedToolbars(): HTMLElement[] {
  return [
    ...document.querySelectorAll<HTMLElement>('.rich-text-toolbar'),
  ].filter((toolbar) => toolbar.parentElement === document.body)
}

describe('RichTextEditor checklist label toolbar', () => {
  it('keeps only the toolbar for the selected label', async () => {
    const first = renderChecklistLabel('alpha beta gamma delta')
    const second = renderChecklistLabel('second entry text')

    selectLabelText(first, 0, 5)
    await waitFor(() => expect(attachedToolbars()).toHaveLength(1))

    selectLabelText(second, 0, 5)
    await waitFor(() => expect(attachedToolbars()).toHaveLength(1))
    expect(document.activeElement).toBe(second)
  })

  it('does not keep a label toolbar after using a formatting button', async () => {
    const first = renderChecklistLabel('alpha beta gamma delta')
    const second = renderChecklistLabel('second entry text')

    selectLabelText(first, 0, 5)
    await waitFor(() => expect(attachedToolbars()).toHaveLength(1))
    const bold = attachedToolbars()[0]?.querySelector<HTMLButtonElement>(
      '[aria-label="Bold"]',
    )
    if (!bold) throw new Error('bold button missing')
    await userEvent.click(bold)
    await waitFor(() => expect(attachedToolbars()).toHaveLength(1))

    selectLabelText(second, 0, 5)
    await waitFor(() => expect(attachedToolbars()).toHaveLength(1))
    expect(document.activeElement).toBe(second)
  })

  it('hides the label toolbar when focus leaves the editor', async () => {
    const label = renderChecklistLabel('alpha beta gamma delta')
    const input = document.createElement('input')
    document.body.append(input)

    selectLabelText(label, 0, 5)
    await waitFor(() => expect(attachedToolbars()).toHaveLength(1))

    input.focus()
    await waitFor(() => expect(attachedToolbars()).toHaveLength(0))
  })
})

describe('RichTextEditor bubble menu', () => {
  it('positions the toolbar for the current selection after a paused drag', async () => {
    const paragraphs = Array.from(
      { length: 8 },
      (_, index) => `<p>Paragraph ${index + 1} text for selection</p>`,
    ).join('')
    const result = render(RichTextEditor, {
      value: paragraphs,
      onchange: () => {},
    })
    const editor = result.container.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Rich text"]',
    )
    if (!editor) throw new Error('editor missing')
    const toolbar = document.querySelector<HTMLElement>('.rich-text-toolbar')
    if (!toolbar) throw new Error('toolbar missing')
    await waitFor(() => expect(editor.textContent).toContain('Paragraph 8'))
    editor.focus()

    const firstParagraph = editor.querySelectorAll('p')[0]?.firstChild
    if (!firstParagraph) throw new Error('first paragraph missing')
    selectText(firstParagraph, 0, 9)
    await waitFor(() => expect(toolbar.style.visibility).toBe('visible'))
    const firstRect = toolbar.getBoundingClientRect()

    editor.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
    )
    expect(toolbar.style.visibility).toBe('hidden')

    // Pause before releasing so the old debounce would have fired already.
    await new Promise((resolve) => setTimeout(resolve, 350))
    const lastParagraph = editor.querySelectorAll('p')[7]?.firstChild
    if (!lastParagraph) throw new Error('last paragraph missing')
    selectText(lastParagraph, 0, 9)
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(toolbar.style.visibility).toBe('hidden')

    document.dispatchEvent(
      new PointerEvent('pointerup', { bubbles: true, button: 0 }),
    )
    // Do not reveal the toolbar at the stale coordinates even for one frame.
    expect(toolbar.style.visibility).toBe('hidden')

    await waitFor(() => expect(toolbar.style.visibility).toBe('visible'))
    const range = window.getSelection()?.getRangeAt(0)
    const textRect = range?.getBoundingClientRect()
    if (!textRect) throw new Error('selection rect missing')
    const rect = toolbar.getBoundingClientRect()
    const gap =
      rect.top >= textRect.bottom
        ? rect.top - textRect.bottom
        : textRect.top - rect.bottom
    expect(gap).toBeLessThan(40)
    expect(rect.left).toBeGreaterThanOrEqual(textRect.left - rect.width)
    expect(rect.right).toBeLessThanOrEqual(textRect.right + rect.width)
    expect(Math.abs(rect.top - firstRect.top)).toBeGreaterThan(40)
  })
})
