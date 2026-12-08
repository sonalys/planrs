import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { beginInternalDrag, endInternalDrag } from '@/lib/drag/internalDrag'
import { userId as toUserId } from '@/lib/models/ids'
import { SECTION_COMMANDS } from '@/lib/models/page/sectionCommands'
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
    const center = button('Align center')
    if (!center) throw new Error('Align center missing')
    await userEvent.click(center)

    // Both paragraphs the selection touches, and nothing else. A changed
    // paragraph is drawn anew: read the editor's paragraphs again.
    const aligned = () =>
      [...editor.querySelectorAll('p')].map((paragraph) => paragraph.style.textAlign)
    await waitFor(() => expect(aligned()).toEqual(['center', 'center', '']))
    // FR-EDITOR-045: selecting an alignment closes the alignment popover.
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(
      toggle.querySelector('.align-glyph')?.getAttribute('data-align'),
    ).toBe('center')
    // Reopening confirms the chosen alignment is marked pressed.
    await userEvent.click(toggle)
    expect(button('Align center')?.getAttribute('aria-pressed')).toBe('true')
    await userEvent.keyboard('{Escape}')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    editor.focus()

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

describe('RichTextEditor inline atoms, toolbar state, links, and slash commands', () => {
  // FR-EDITOR-060
  it('navigates on unmodified single-click of editable doc refs and user mentions, not on drag', async () => {
    const onOpenReference = vi.fn()
    const onOpenUser = vi.fn()
    const mentionUser = toUserId('0190a000-0000-7000-8000-000000000088')
    const result = render(RichTextEditor, {
      value:
        `<p>See <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">Roadmap</span>` +
        ` and <span data-user-id="${mentionUser}" data-user-label="admin" class="user-mention">@admin</span> today</p>`,
      onchange: () => {},
      onOpenReference,
      onOpenUser,
      users: [{ id: mentionUser, username: 'admin' }],
    })
    const editor = result.container.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Rich text"]',
    )
    if (!editor) throw new Error('editor missing')
    const docRef = await waitFor(() => {
      const el = editor.querySelector<HTMLElement>(`[data-doc-ref="${referenceId}"]`)
      if (!el) throw new Error('doc ref missing')
      return el
    })
    const mention = editor.querySelector<HTMLElement>(`[data-user-id="${mentionUser}"]`)
    if (!mention) throw new Error('mention missing')

    await userEvent.click(docRef)
    expect(onOpenReference).toHaveBeenCalledWith(referenceId, null, 'title')

    await userEvent.click(mention)
    expect(onOpenUser).toHaveBeenCalledWith(mentionUser)

    // Dragging across the mention must select text rather than navigate.
    onOpenUser.mockClear()
    const editorRect = editor.getBoundingClientRect()
    const mentionRect = mention.getBoundingClientRect()
    await userEvent.pointer([
      {
        target: editor,
        coords: {
          x: Math.max(2, mentionRect.left - editorRect.left - 24),
          y: mentionRect.top - editorRect.top + mentionRect.height / 2,
        },
        keys: '[MouseLeft>]',
      },
      {
        target: editor,
        coords: {
          x: mentionRect.right - editorRect.left + 20,
          y: mentionRect.top - editorRect.top + mentionRect.height / 2,
        },
      },
      {
        target: editor,
        coords: {
          x: mentionRect.right - editorRect.left + 20,
          y: mentionRect.top - editorRect.top + mentionRect.height / 2,
        },
        keys: '[/MouseLeft]',
      },
    ])
    expect(onOpenUser).not.toHaveBeenCalled()
  })

  // FR-EDITOR-066, FR-EDITOR-045
  it('exposes aria-pressed on all stateful toolbar toggle buttons and opens popovers above toolbar', async () => {
    const result = render(RichTextEditor, {
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000721',
          type: 'text',
          value: '<p>Formatting target text</p>',
        },
      ],
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const wrapper = result.container.firstElementChild as HTMLElement | null
    if (wrapper) wrapper.style.marginTop = '220px'
    const editor = result.container.querySelector<HTMLElement>(
      '[data-flow-editor]',
    )
    if (!editor) throw new Error('editor missing')
    await waitFor(() => expect(editor.textContent).toContain('Formatting target'))
    const text = editor.querySelector('p')?.firstChild
    if (!text) throw new Error('text missing')
    editor.focus()
    selectText(text, 0, 10)

    const toolbar = await waitFor(() => {
      const found = document.body.querySelector<HTMLElement>(':scope > .rich-text-toolbar')
      if (!found) throw new Error('toolbar missing')
      return found
    })

    const toggleLabels = [
      'Bold',
      'Italic',
      'Underline',
      'Strikethrough',
      'Inline code',
      'Heading 1',
      'Heading 2',
      'Heading 3',
      'Bullet list',
      'Numbered list',
      'Quote',
      'Code block',
    ]
    for (const label of toggleLabels) {
      const btn = toolbar.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
      expect(btn, `${label} button`).not.toBeNull()
      expect(btn?.getAttribute('aria-pressed')).toBe('false')
    }

    const bold = toolbar.querySelector<HTMLButtonElement>('[aria-label="Bold"]')
    if (!bold) throw new Error('bold missing')
    await userEvent.click(bold)
    await waitFor(() => expect(bold.getAttribute('aria-pressed')).toBe('true'))

    // FR-EDITOR-045: Color and Alignment popovers open above the toolbar when space allows.
    const alignToggle = toolbar.querySelector<HTMLButtonElement>(
      '[aria-label="Text alignment"]',
    )
    if (!alignToggle) throw new Error('align toggle missing')
    await userEvent.click(alignToggle)
    const alignMenu = toolbar.querySelector<HTMLElement>('.rich-text-aligns')
    if (!alignMenu) throw new Error('align menu missing')
    expect(alignMenu.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      toolbar.getBoundingClientRect().top + 1,
    )

    const colorToggle = toolbar.querySelector<HTMLButtonElement>(
      '[aria-label="Text color"]',
    )
    if (!colorToggle) throw new Error('color toggle missing')
    await userEvent.click(colorToggle)
    const colorMenu = toolbar.querySelector<HTMLElement>('.rich-text-colors')
    if (!colorMenu) throw new Error('color menu missing')
    expect(colorMenu.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      toolbar.getBoundingClientRect().top + 1,
    )
  })

  // FR-EDITOR-063
  it('offers URL preview, Edit link with URL validation, and Remove link in the inline link popup', async () => {
    const result = render(RichTextEditor, {
      value: '<p>Read <a href="https://example.com/guide">our guide</a> now</p>',
      onchange: () => {},
    })
    const editor = result.container.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Rich text"]',
    )
    if (!editor) throw new Error('editor missing')
    const anchor = await waitFor(() => {
      const el = editor.querySelector<HTMLAnchorElement>('a')
      if (!el) throw new Error('anchor missing')
      return el
    })

    await userEvent.hover(anchor)
    const popup = await waitFor(() => {
      const el = document.body.querySelector<HTMLElement>(':scope > .rich-text-link-popup')
      if (!el) throw new Error('link popup missing')
      return el
    })
    expect(popup.querySelector('.rich-text-link-url')?.textContent?.trim()).toBe(
      'https://example.com/guide',
    )

    const editBtn = popup.querySelector<HTMLButtonElement>('[aria-label="Edit link"]')
    if (!editBtn) throw new Error('Edit link missing')
    await userEvent.click(editBtn)

    const urlInput = await waitFor(() => {
      const input = document.body.querySelector<HTMLInputElement>(
        '.rich-text-link-panel input[aria-label="Link URL"]',
      )
      if (!input) throw new Error('Link URL input missing')
      return input
    })
    const applyBtn = document.body.querySelector<HTMLButtonElement>(
      '.rich-text-link-panel button[aria-label="Apply link"]',
    )
    if (!applyBtn) throw new Error('Apply link missing')
    expect(urlInput.value).toBe('https://example.com/guide')
    expect(applyBtn.disabled).toBe(false)

    await userEvent.clear(urlInput)
    await waitFor(() => expect(applyBtn.disabled).toBe(true))

    await userEvent.type(urlInput, 'not a valid url')
    await waitFor(() => {
      expect(applyBtn.disabled).toBe(true)
      expect(
        document.body.querySelector('.rich-text-link-panel [role="alert"]')?.textContent,
      ).toContain('valid URL')
    })

    await userEvent.keyboard('{Escape}')

    // Hover again and click Remove link: strips the link mark, keeps text.
    const liveAnchor = editor.querySelector<HTMLAnchorElement>('a')
    if (!liveAnchor) throw new Error('anchor missing after escape')
    await userEvent.unhover(liveAnchor)
    await userEvent.hover(liveAnchor)
    const removeBtn = await waitFor(() => {
      const btn = document.body.querySelector<HTMLButtonElement>(
        '.rich-text-link-popup [aria-label="Remove link"]',
      )
      if (!btn) throw new Error('Remove link missing')
      return btn
    })
    await userEvent.click(removeBtn)

    await waitFor(() => expect(editor.querySelector('a')).toBeNull())
    expect(editor.textContent).toContain('our guide')
  })

  // FR-EDITOR-064
  it('applies formatting slash commands and lets Enter insert a newline when no slash commands match', async () => {
    const result = render(RichTextEditor, {
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000722',
          type: 'text',
          value: '<p></p>',
        },
      ],
      onFlowSectionsChange: () => {},
      sectionCommands: SECTION_COMMANDS,
      onSectionCommand: () => undefined,
      onchange: () => {},
    })
    const editor = result.container.querySelector<HTMLElement>(
      '[data-flow-editor]',
    )
    if (!editor) throw new Error('editor missing')
    await waitFor(() => expect(editor.querySelector('p')).not.toBeNull())

    await userEvent.click(editor)
    await userEvent.keyboard('/h2')
    await waitFor(() =>
      expect(document.body.querySelector('.slash-picker')).not.toBeNull(),
    )
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(editor.querySelector('h2')).not.toBeNull())

    await userEvent.keyboard('Section title{Enter}')
    await userEvent.keyboard('/zzzznomatch')
    await waitFor(() =>
      expect(document.body.querySelector('.slash-picker-empty')?.textContent).toContain(
        'No commands found',
      ),
    )
    const paragraphsBefore = editor.querySelectorAll('p').length
    await userEvent.keyboard('{Enter}')
    await waitFor(() =>
      expect(document.body.querySelector('.slash-picker')).toBeNull(),
    )
    expect(editor.querySelectorAll('p').length).toBeGreaterThan(paragraphsBefore)
  })

  // FR-EDITOR-067
  it('omits the floating toolbar while read-only and attaches BubbleMenu cleanly when becoming writable', async () => {
    const result = render(RichTextEditor, {
      value: '<p>Upgrade read only text</p>',
      readOnly: true,
      onchange: () => {},
    })
    await waitFor(() => {
      const content = result.container.querySelector<HTMLElement>(
        '[role="textbox"][aria-label="Rich text"]',
      )
      expect(content?.textContent).toContain('Upgrade read only text')
      expect(content).toHaveAttribute('contenteditable', 'false')
    })
    expect(document.querySelectorAll('.rich-text-toolbar')).toHaveLength(0)

    await result.rerender({
      value: '<p>Upgrade read only text</p>',
      readOnly: false,
      onchange: () => {},
    })
    const liveEditor = await waitFor(() => {
      const content = result.container.querySelector<HTMLElement>(
        '[role="textbox"][aria-label="Rich text"]',
      )
      if (content?.getAttribute('contenteditable') !== 'true') {
        throw new Error('editor not yet writable')
      }
      return content
    })
    const textNode = liveEditor.querySelector('p')?.firstChild
    if (!textNode) throw new Error('text node missing')
    liveEditor.focus()
    selectText(textNode, 0, 7)

    const bold = await waitFor(() => {
      const button = document.body.querySelector<HTMLButtonElement>(
        ':scope > .rich-text-toolbar button[aria-label="Bold"]',
      )
      if (!button) throw new Error('bold button missing')
      return button
    })
    await userEvent.click(bold)
    await waitFor(() =>
      expect(liveEditor.querySelector('strong')?.textContent).toBe('Upgrade'),
    )
  })
})
