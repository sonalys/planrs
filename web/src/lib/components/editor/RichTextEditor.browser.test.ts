import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import { beginInternalDrag, endInternalDrag } from '@/lib/drag/internalDrag'
import RichTextEditor from './RichTextEditor.svelte'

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

describe('RichTextEditor drop cursor after a reorder drag', () => {
  // FR-CHECK-066
  it('leaves no drop cursor in a label the drag crossed once it ends', async () => {
    const labels = [
      renderChecklistLabel('first entry'),
      renderChecklistLabel('second entry'),
    ]
    await waitFor(() => {
      for (const label of labels) expect(label.querySelector('p')).not.toBeNull()
    })
    const cursors = () =>
      document.querySelectorAll(
        '.prosemirror-dropcursor-inline, .prosemirror-dropcursor-block',
      )

    beginInternalDrag(null)
    try {
      // The grip sits right of the entries, so a drag toward the first slot
      // crosses each label past the end of its text. The synthetic mouse
      // drag sends only dragover there, never a dragleave.
      for (const label of labels) {
        const text = label.querySelector('p')
        if (!text) throw new Error('label text missing')
        const box = text.getBoundingClientRect()
        text.dispatchEvent(
          new DragEvent('dragover', {
            bubbles: true,
            cancelable: true,
            clientX: box.right - 1,
            clientY: box.top + box.height / 2,
          }),
        )
      }
      expect(cursors()).toHaveLength(labels.length)
    } finally {
      endInternalDrag()
    }

    expect(cursors()).toHaveLength(0)
  })
})

describe('RichTextEditor undo', () => {
  // FR-EDITOR-010
  it('does not undo an external content refresh', async () => {
    const result = render(RichTextEditor, {
      value: '<p>alpha</p>',
      onchange: () => {},
    })
    const editor = result.container.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Rich text"]',
    )
    if (!editor) throw new Error('editor missing')
    await waitFor(() => expect(editor.textContent).toContain('alpha'))

    editor.focus()
    await userEvent.keyboard('abc')
    const typed = editor.textContent ?? ''
    expect(typed).toContain('abc')
    editor.blur()
    await result.rerender({
      value: `<p>${typed}</p><p>external</p>`,
      onchange: () => {},
    })
    await waitFor(() => expect(editor.textContent).toContain('external'))

    editor.focus()
    for (let step = 0; step < 4; step += 1) {
      await userEvent.keyboard('{Control>}z{/Control}')
    }
    // Undo must never take the externally refreshed content back.
    expect(editor.textContent).toContain('external')
  })
})

describe('RichTextEditor bubble menu', () => {
  // FR-EDITOR-006
  it('places the toolbar above a selection that crosses editors', async () => {
    const top = render(RichTextEditor, {
      value: '<p>alpha beta gamma</p>',
      onchange: () => {},
    })
    const bottom = render(RichTextEditor, {
      value: '<p>delta epsilon zeta</p>',
      onchange: () => {},
    })
    const topEditor = top.container.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Rich text"]',
    )
    const bottomEditor = bottom.container.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Rich text"]',
    )
    if (!topEditor || !bottomEditor) throw new Error('editors missing')
    await waitFor(() => {
      expect(topEditor.textContent).toContain('alpha')
      expect(bottomEditor.textContent).toContain('delta')
    })

    // A selection inside the bottom editor shows its toolbar first.
    bottomEditor.focus()
    const bottomText = bottomEditor.querySelector('p')?.firstChild
    if (!bottomText) throw new Error('bottom text missing')
    selectText(bottomText, 0, 5)
    await waitFor(() => expect(attachedToolbars()).toHaveLength(1))
    const toolbar = attachedToolbars()[0]
    if (!toolbar) throw new Error('toolbar missing')
    await waitFor(() => expect(toolbar.style.visibility).toBe('visible'))

    // Grow the selection upward into the editor above. ProseMirror gets no
    // transaction for the part outside the bottom editor, so the visible
    // toolbar must follow the DOM range instead of staying at the bottom.
    const topText = topEditor.querySelector('p')?.firstChild
    if (!topText) throw new Error('top text missing')
    // Grow the range upward, keeping the anchor in the editor where the
    // gesture started, as a real pointer drag does.
    const selection = window.getSelection()
    selection?.setBaseAndExtent(bottomText, 5, topText, 0)
    document.dispatchEvent(new Event('selectionchange'))

    const selectionRect = selection?.getRangeAt(0).getBoundingClientRect()
    if (!selectionRect) throw new Error('selection rect missing')
    await waitFor(() => {
      const rect = toolbar.getBoundingClientRect()
      expect(rect.bottom).toBeLessThanOrEqual(selectionRect.top + 1)
      expect(rect.left).toBeGreaterThanOrEqual(selectionRect.left - rect.width)
      expect(rect.right).toBeLessThanOrEqual(selectionRect.right + rect.width)
    })
  })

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

describe('RichTextEditor heading toolbar', () => {
  // FR-EDITOR-014
  it('formats a text section as a heading from the toolbar', async () => {
    const result = render(RichTextEditor, {
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000701',
          type: 'text',
          value: '<p>hello world</p>',
        },
      ],
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = result.container.querySelector<HTMLElement>(
      '[data-flow-editor]',
    )
    if (!editor) throw new Error('flow editor missing')
    await waitFor(() => expect(editor.textContent).toContain('hello world'))

    const text = editor.querySelector('p')?.firstChild
    if (!text) throw new Error('text missing')
    editor.focus()
    selectText(text, 0, 5)

    const heading = await waitFor(() => {
      const button = document.body.querySelector<HTMLElement>(
        ':scope > .rich-text-toolbar [aria-label="Heading 1"]',
      )
      if (!button) throw new Error('heading button missing')
      return button
    })
    await userEvent.click(heading)

    await waitFor(() =>
      expect(editor.querySelector('h1')?.textContent).toContain('hello'),
    )
  })
})

describe('RichTextEditor text alignment', () => {
  // FR-EDITOR-045
  it('aligns the selected paragraphs from the toolbar menu, as one undo step', async () => {
    const result = render(RichTextEditor, {
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000711',
          type: 'text',
          value: '<p>first line</p><p>second line</p><p>third line</p>',
        },
      ],
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = result.container.querySelector<HTMLElement>(
      '[data-flow-editor]',
    )
    if (!editor) throw new Error('flow editor missing')
    await waitFor(() => expect(editor.textContent).toContain('third line'))
    const [first, second] = [...editor.querySelectorAll('p')]
    const from = first?.firstChild
    const to = second?.firstChild
    if (!from || !to) throw new Error('text missing')
    editor.focus()
    const range = document.createRange()
    range.setStart(from, 2)
    range.setEnd(to, 3)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    const button = (label: string) =>
      document.body.querySelector<HTMLElement>(
        `:scope > .rich-text-toolbar [aria-label="${label}"]`,
      )
    const toggle = await waitFor(() => {
      const found = button('Text alignment')
      if (!found) throw new Error('alignment button missing')
      return found
    })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await userEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(button('Align left')?.getAttribute('aria-pressed')).toBe('true')
    const centre = button('Align centre')
    if (!centre) throw new Error('Align centre missing')
    await userEvent.click(centre)

    // Both paragraphs the selection touches, and nothing else. A changed
    // paragraph is drawn anew: read the editor's paragraphs again.
    const aligned = () =>
      [...editor.querySelectorAll('p')].map((paragraph) => paragraph.style.textAlign)
    await waitFor(() => expect(aligned()).toEqual(['center', 'center', '']))
    expect(button('Align centre')?.getAttribute('aria-pressed')).toBe('true')
    expect(
      toggle.querySelector('.align-glyph')?.getAttribute('data-align'),
    ).toBe('center')

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(aligned()).toEqual(['', '', '']))
  })
})

describe('RichTextEditor toolbar while Shift is held', () => {
  function shownToolbars(): HTMLElement[] {
    return attachedToolbars().filter(
      (toolbar) => toolbar.style.visibility === 'visible',
    )
  }

  async function renderFocusedEditor(): Promise<HTMLElement> {
    const result = render(RichTextEditor, {
      value: '<p>alpha beta gamma delta</p>',
      onchange: () => {},
    })
    const editor = result.container.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Rich text"]',
    )
    if (!editor) throw new Error('editor missing')
    await waitFor(() => expect(editor.textContent).toContain('delta'))
    const text = editor.querySelector('p')?.firstChild
    if (!text) throw new Error('text missing')
    editor.focus()
    selectText(text, 0, 0)
    return editor
  }

  // FR-EDITOR-041
  it('keeps the toolbar hidden while Shift extends a selection with the arrow keys', async () => {
    await renderFocusedEditor()

    await userEvent.keyboard('{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}')
    await waitFor(() =>
      expect(window.getSelection()?.toString()).toBe('alp'),
    )
    // Give a wrongly shown toolbar the frames it needs to appear.
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(shownToolbars()).toHaveLength(0)

    await userEvent.keyboard('{ArrowRight}{ArrowRight}')
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(window.getSelection()?.toString()).toBe('alpha')
    expect(shownToolbars()).toHaveLength(0)

    await userEvent.keyboard('{/Shift}')
    await waitFor(() => expect(shownToolbars()).toHaveLength(1))
    expect(window.getSelection()?.toString()).toBe('alpha')
  })

  // FR-EDITOR-041
  it('hides a visible toolbar when Shift is pressed and shows it on release', async () => {
    const editor = await renderFocusedEditor()
    const text = editor.querySelector('p')?.firstChild
    if (!text) throw new Error('text missing')
    selectText(text, 0, 5)
    await waitFor(() => expect(shownToolbars()).toHaveLength(1))

    await userEvent.keyboard('{Shift>}')
    await waitFor(() => expect(shownToolbars()).toHaveLength(0))

    await userEvent.keyboard('{/Shift}')
    await waitFor(() => expect(shownToolbars()).toHaveLength(1))
  })

  // FR-EDITOR-041
  it('keeps the toolbar hidden after a Shift+click until Shift is released', async () => {
    const editor = await renderFocusedEditor()
    const paragraph = editor.querySelector('p')
    if (!paragraph) throw new Error('paragraph missing')

    await userEvent.keyboard('{Shift>}')
    await userEvent.pointer([
      { target: paragraph, coords: { x: 90, y: 10 }, keys: '[MouseLeft>]' },
      { keys: '[/MouseLeft]' },
    ])
    await waitFor(() =>
      expect(window.getSelection()?.toString().length).toBeGreaterThan(2),
    )
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(shownToolbars()).toHaveLength(0)

    await userEvent.keyboard('{/Shift}')
    await waitFor(() => expect(shownToolbars()).toHaveLength(1))
  })
})
