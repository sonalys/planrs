import { fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import { beginInternalDrag, endInternalDrag } from '@/lib/drag/internalDrag'
import { documentId, userId } from '@/lib/models/ids'
import { REDACTED_REASON, REDACTED_REFERENCE } from '@/lib/models/references'
import RichTextEditor from './RichTextEditor.svelte'

/*
 * Requirements: text sections use a lazily loaded TipTap editor, store HTML in
 * the section value, and mirror edits into a Yjs `XmlFragment` keyed by the
 * section id. Formatting controls appear as a floating bubble menu on
 * selection: inline marks, lists, quotes, code, a text-color palette, and link
 * editing with separate label and URL inputs. Headings are separate sections,
 * so rich text does not offer heading formatting. Typing `#` opens a document
 * picker and then a table picker for the chosen document's textual sections
 * and properties; typing `@` opens the member picker and inserts a mention.
 * Mentions store the user id and render the current username. Pasting a URL,
 * email, or phone number creates a link (`https://`, `mailto:`, or `tel:`).
 * Referenced sections keep live subscriptions, and nested references are
 * resolved recursively with cycle and depth guards. References to unreadable
 * documents render as a blue `[Redacted]` with an explanatory tooltip. On
 * touch devices a tap reveals open and edit actions instead of navigating
 * immediately, so inline references stay editable without hover.
 */

async function setup(
  props: Partial<ComponentProps<typeof RichTextEditor>> = {},
) {
  const onchange = vi.fn()
  const onEnterAtEnd = vi.fn()
  const rendered = render(RichTextEditor, {
    value: 'Hello',
    onchange,
    onEnterAtEnd,
    ...props,
  })
  const editor = await screen.findByRole('textbox', { name: 'Rich text' })
  await userEvent.click(editor)
  return { ...rendered, editor, onchange, onEnterAtEnd }
}

function clipboardEvent(type: string, data: Record<string, string>): Event {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', {
    value: {
      types: Object.keys(data),
      getData: (format: string) => data[format] ?? '',
    },
  })
  return event
}

function setEditorCaret(editor: HTMLElement, offset: number): void {
  const text = editor.querySelector('p')?.firstChild
  if (!text) throw new Error('editor text missing')
  const range = document.createRange()
  range.setStart(text, offset)
  range.collapse(true)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  document.dispatchEvent(new Event('selectionchange'))
}

function editorCaretOffset(editor: HTMLElement): number | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  if (!editor.contains(range.startContainer)) return null
  return range.startOffset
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

  // FR-TABLE-002
  it('does not advertise itself as a drop target for internal reorder drags', async () => {
    const { editor } = await setup()

    beginInternalDrag(null)
    try {
      const event = new Event('dragover', {
        bubbles: true,
        cancelable: true,
      })
      Object.defineProperty(event, 'dataTransfer', { value: null })

      editor.dispatchEvent(event)

      expect(event.defaultPrevented).toBe(false)
    } finally {
      endInternalDrag()
    }
  })

  it('does not accept a checklist or table reorder drop as text', async () => {
    const { editor, onchange } = await setup()
    onchange.mockClear()

    beginInternalDrag(null)
    try {
      const event = new Event('drop', {
        bubbles: true,
        cancelable: true,
      })
      Object.defineProperty(event, 'dataTransfer', { value: null })

      editor.dispatchEvent(event)

      expect(event.defaultPrevented).toBe(true)
    } finally {
      endInternalDrag()
    }

    expect(onchange).not.toHaveBeenCalled()
    expect(editor).toHaveTextContent('Hello')
  })

  it('defers value updates while focused so the caret survives keyboard resizes', async () => {
    const onchange = vi.fn()
    const rendered = render(RichTextEditor, {
      value: '<p>Hello world</p>',
      onchange,
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await userEvent.click(editor)

    await rendered.rerender({
      value: '<p>External change</p>',
      onchange,
    })

    expect(editor).toHaveTextContent('Hello world')

    editor.blur()
    await waitFor(() => expect(editor).toHaveTextContent('External change'))
  })

  it('restores the caret when the keyboard resets it to the start', async () => {
    const { editor } = await setup({ value: 'Hello world' })

    // The keyboard opens well after the tap, once ProseMirror's own short
    // post-focus selection guard has already expired.
    await new Promise((resolve) => setTimeout(resolve, 500))

    setEditorCaret(editor, 5)
    await waitFor(() => expect(editorCaretOffset(editor)).toBe(5))

    // Mobile browsers collapse the selection to the editor start while the
    // software keyboard opens. ProseMirror reports that as a normal selection
    // change, so the tap caret must win over it.
    setEditorCaret(editor, 0)
    await waitFor(() => expect(editorCaretOffset(editor)).toBe(5))

    // Browsers may repeat the reset while the keyboard animates.
    setEditorCaret(editor, 0)
    await waitFor(() => expect(editorCaretOffset(editor)).toBe(5))
  })

  it('restores the caret in a section that starts with a list', async () => {
    const { editor } = await setup({
      value: '<ul><li><p>Alpha</p></li></ul>',
    })
    await new Promise((resolve) => setTimeout(resolve, 500))

    setEditorCaret(editor, 2)
    await waitFor(() => expect(editorCaretOffset(editor)).toBe(2))

    // The browser resets to the first caret position, which is inside the
    // list item rather than position 1 of the document.
    setEditorCaret(editor, 0)
    await waitFor(() => expect(editorCaretOffset(editor)).toBe(2))
  })

  it('stops guarding the caret once the user types', async () => {
    const { editor } = await setup({ value: 'Hello world' })
    await new Promise((resolve) => setTimeout(resolve, 500))

    setEditorCaret(editor, 5)
    await waitFor(() => expect(editorCaretOffset(editor)).toBe(5))

    await userEvent.keyboard('!')

    setEditorCaret(editor, 0)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(editorCaretOffset(editor)).toBe(0)
  })

  it('keeps the bubble menu hidden until the mouse is released', async () => {
    const { editor } = await setup({ value: 'Hello world' })
    const toolbar = document.querySelector<HTMLElement>('.rich-text-toolbar')
    if (!toolbar) throw new Error('toolbar missing')

    const selectText = () => {
      const text = editor.querySelector('p')?.firstChild
      if (!text) throw new Error('editor text missing')
      const range = document.createRange()
      range.setStart(text, 0)
      range.setEnd(text, 5)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
    }

    selectText()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(toolbar.style.visibility).toBe('visible')

    fireEvent.pointerDown(editor, { button: 0 })
    expect(toolbar.style.visibility).toBe('hidden')

    selectText()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(toolbar.style.visibility).toBe('hidden')

    fireEvent.pointerUp(document, { button: 0 })
    await waitFor(() => expect(toolbar.style.visibility).toBe('visible'))
  })

  it('selects its own content when the page asks for a contained select all', async () => {
    const { editor } = await setup({ value: 'Hello world' })
    const content = editor
      .closest('.rich-text-section')
      ?.querySelector('.rich-text-content')
    if (!content) throw new Error('editor content missing')

    content.dispatchEvent(new Event('planrs-select-all', { bubbles: true }))

    await waitFor(() => {
      expect(window.getSelection()?.toString()).toContain('Hello world')
    })
  })

  it('emits resolved inline reference labels for CRDT persistence', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000099')
    const onchange = vi.fn()
    const html = (label: string) =>
      `<p>See <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">${label}</span></p>`
    const rendered = render(RichTextEditor, {
      value: html('Cached title'),
      referenceValues: { [`${referenceId}||title`]: 'Cached title' },
      onchange,
    })
    await screen.findByRole('textbox', { name: 'Rich text' })

    onchange.mockClear()
    await rendered.rerender({
      value: html('Cached title'),
      referenceValues: { [`${referenceId}||title`]: 'Resolved title' },
      onchange,
    })

    await waitFor(() => {
      const latest = onchange.mock.calls.at(-1)?.[0] ?? ''
      expect(latest).toContain('Resolved title')
    })
    const latest = onchange.mock.calls.at(-1)?.[0] as string
    expect(latest).toContain(`data-doc-ref="${referenceId}"`)
    expect(latest).toContain('data-doc-property="title"')
    expect(latest).not.toContain('Cached title')
  })

  it('opens section commands for a slash query and reports the chosen command', async () => {
    const onSectionCommand = vi.fn()
    const { editor } = await setup({ value: '', onSectionCommand })

    await userEvent.type(editor, '/checklist')
    await userEvent.click(
      await screen.findByRole('option', { name: /Checklist/ }),
    )

    await waitFor(() =>
      expect(onSectionCommand).toHaveBeenCalledWith(
        'checklist',
        expect.any(String),
      ),
    )
    expect(editor.textContent).not.toContain('/checklist')
  })

  it('takes a slash command back on undo', async () => {
    const cancel = vi.fn()
    const onSectionCommand = vi.fn(() => cancel)
    const { editor } = await setup({ value: '', onSectionCommand })

    await userEvent.type(editor, '/checklist')
    await userEvent.click(
      await screen.findByRole('option', { name: /Checklist/ }),
    )
    await waitFor(() => expect(onSectionCommand).toHaveBeenCalled())
    expect(editor.textContent).not.toContain('/checklist')

    await userEvent.keyboard('{Control>}z{/Control}')

    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1))
    expect(editor.textContent).toContain('/checklist')
  })

  it('leaves undo to the editor after another edit', async () => {
    const cancel = vi.fn()
    const onSectionCommand = vi.fn(() => cancel)
    const { editor } = await setup({ value: '', onSectionCommand })

    await userEvent.type(editor, '/checklist')
    await userEvent.click(
      await screen.findByRole('option', { name: /Checklist/ }),
    )
    await waitFor(() => expect(onSectionCommand).toHaveBeenCalled())

    await userEvent.keyboard('a')
    await userEvent.keyboard('{Control>}z{/Control}')
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(cancel).not.toHaveBeenCalled()
  })

  it('keeps read-only editors focusable for shared selection awareness', async () => {
    const rendered = render(RichTextEditor, {
      value: 'Read only text',
      readOnly: true,
      onchange: vi.fn(),
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => {
      expect(editor).toHaveAttribute('contenteditable', 'false')
      expect(editor).toHaveAttribute('tabindex', '0')
    })
    expect(rendered.container.querySelector('.rich-text-section')).toHaveClass(
      'read-only',
    )
  })

  it('replaces cached labels for references the session cannot read', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000097')
    const onchange = vi.fn()
    const rendered = render(RichTextEditor, {
      value: `<p>Private <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">Secret title</span></p>`,
      referenceValues: {
        [`${referenceId}||title`]: REDACTED_REFERENCE,
      },
      readOnly: true,
      onchange,
    })
    const editor = rendered.container.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Rich text"]',
    )
    if (!editor) throw new Error('editor not found')

    await waitFor(() => {
      expect(editor).toHaveTextContent(REDACTED_REFERENCE)
    })
    expect(editor).not.toHaveTextContent('Secret title')
    const referenceElement = editor.querySelector(
      `[data-doc-ref="${referenceId}"]`,
    )
    expect(referenceElement).toHaveClass('reference-redacted')
    expect(referenceElement).toHaveAttribute('title', REDACTED_REASON)
    await waitFor(() => {
      expect(onchange).toHaveBeenCalled()
    })
    expect(onchange.mock.calls.at(-1)?.[0]).toContain(REDACTED_REFERENCE)
    expect(onchange.mock.calls.at(-1)?.[0]).not.toContain('Secret title')
  })

  it('keeps two sessions on the same page in sync and updates their references', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000098')
    const html = (label: string) =>
      `<p>Shared page <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">${label}</span></p>`
    const initial = html('Cached title')
    const cachedReferences = { [`${referenceId}||title`]: 'Cached title' }
    const onchangeA = vi.fn()
    const onchangeB = vi.fn()
    const sessionA = render(RichTextEditor, {
      value: initial,
      referenceValues: cachedReferences,
      onchange: onchangeA,
    })
    const sessionB = render(RichTextEditor, {
      value: initial,
      referenceValues: cachedReferences,
      onchange: onchangeB,
    })
    const editorA = sessionA.container.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Rich text"]',
    )
    const editorB = sessionB.container.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Rich text"]',
    )
    if (!editorA || !editorB) throw new Error('editors not found')
    await waitFor(() => {
      expect(editorA).toHaveTextContent('Cached title')
      expect(editorB).toHaveTextContent('Cached title')
    })

    onchangeA.mockClear()
    await userEvent.click(editorA)
    await userEvent.keyboard('!')
    await waitFor(() => {
      expect(onchangeA.mock.calls.at(-1)?.[0] ?? '').toContain('!')
    })
    const propagated = onchangeA.mock.calls.at(-1)?.[0] as string
    await sessionB.rerender({
      value: propagated,
      referenceValues: cachedReferences,
      onchange: onchangeB,
    })
    await waitFor(() => {
      expect(editorB).toHaveTextContent('!')
    })

    const resolvedReferences = {
      [`${referenceId}||title`]: 'Resolved title',
    }
    await sessionA.rerender({
      value: propagated,
      referenceValues: resolvedReferences,
      onchange: onchangeA,
    })
    await sessionB.rerender({
      value: propagated,
      referenceValues: resolvedReferences,
      onchange: onchangeB,
    })
    await waitFor(() => {
      expect(editorA).toHaveTextContent('Resolved title')
      expect(editorB).toHaveTextContent('Resolved title')
    })
  })

  it('parses references and user tags copied from property displays', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000090')
    const mentionUserId = userId('0190a000-0000-7000-8000-000000000091')
    render(RichTextEditor, {
      value: `<p>See <a data-doc-ref="${referenceId}" data-doc-property="title">Roadmap</a> by <button data-user-id="${mentionUserId}">@alice</button></p>`,
      users: [{ id: mentionUserId, username: 'alice' }],
      onchange: vi.fn(),
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })

    await waitFor(() => {
      expect(
        editor.querySelector(`[data-doc-ref="${referenceId}"]`),
      ).toBeTruthy()
      expect(
        editor.querySelector(`[data-user-id="${mentionUserId}"]`),
      ).toBeTruthy()
    })
    expect(
      editor.querySelector(`[data-user-id="${mentionUserId}"]`),
    ).toHaveTextContent('@alice')
  })

  it('pastes the Planrs clipboard flavour with references and user tags', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000090')
    const mentionUserId = userId('0190a000-0000-7000-8000-000000000091')
    const onchange = vi.fn()
    const { editor } = await setup({
      value: '',
      onchange,
      users: [{ id: mentionUserId, username: 'alice' }],
    })
    const payload = JSON.stringify({
      version: 1,
      slice: {
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'See ' },
              {
                type: 'documentReference',
                attrs: {
                  docId: referenceId,
                  docSection: null,
                  docProperty: 'title',
                  label: 'Roadmap',
                },
              },
              { type: 'text', text: ' with ' },
              {
                type: 'userMention',
                attrs: { userId: mentionUserId, label: 'alice' },
              },
            ],
          },
        ],
        openStart: 0,
        openEnd: 0,
      },
    })

    editor.dispatchEvent(
      clipboardEvent('paste', {
        'text/plain': 'See Roadmap with @alice',
        'text/html': '<p>See Roadmap with @alice</p>',
        'application/x-planrs-rich-text+json': payload,
      }),
    )

    await waitFor(() => {
      const html = onchange.mock.calls.at(-1)?.[0] ?? ''
      expect(html).toContain(`data-doc-ref="${referenceId}"`)
      expect(html).toContain(`data-user-id="${mentionUserId}"`)
    })
  })

  it('turns plain-text @names into user tags on paste', async () => {
    const mentionUserId = userId('0190a000-0000-7000-8000-000000000092')
    const onchange = vi.fn()
    const { editor } = await setup({
      value: '',
      onchange,
      users: [{ id: mentionUserId, username: 'alice' }],
    })

    editor.dispatchEvent(
      clipboardEvent('paste', { 'text/plain': 'Hi @alice!' }),
    )

    await waitFor(() => {
      expect(onchange.mock.calls.at(-1)?.[0] ?? '').toContain(
        `data-user-id="${mentionUserId}"`,
      )
    })
  })

  it('closes the reference picker when a compact checklist label blurs', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000096')
    const onblur = vi.fn()
    await setup({
      value: '',
      compact: true,
      inlineOnly: true,
      singleLine: true,
      referenceOptions: [{ id: referenceId, title: 'Target page' }],
      onblur,
    })

    await userEvent.keyboard('#')
    await screen.findByRole('dialog', { name: 'Insert reference' })

    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()
    expect(document.activeElement).toBe(outside)

    await waitFor(() => expect(onblur).toHaveBeenCalled())
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Insert reference' }),
      ).toBeNull(),
    )
    outside.remove()
  })

  it('hides the reference tooltip while the reference picker is open', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000093')
    await setup({
      value: `<p>See <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">Target page</span></p>`,
      referenceOptions: [{ id: referenceId, title: 'Target page' }],
    })

    const atom = document.querySelector<HTMLElement>(
      `[data-doc-ref="${referenceId}"]`,
    )
    expect(atom).not.toBeNull()
    if (!atom) throw new Error('reference not rendered')
    await fireEvent.mouseEnter(atom)
    const tooltip = document.querySelector<HTMLElement>(
      '.document-reference-tooltip',
    )
    expect(tooltip).not.toBeNull()
    await waitFor(() => expect(tooltip).toHaveClass('visible'))

    await userEvent.click(atom)
    await screen.findByRole('dialog', { name: 'Insert reference' })

    await waitFor(() => expect(tooltip).not.toHaveClass('visible'))
  })

  it('keeps a text selection when a click ends on a reference', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000089')
    const onOpenReference = vi.fn()
    render(RichTextEditor, {
      value: `<p>See <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">Target page</span></p>`,
      onOpenReference,
      onchange: vi.fn(),
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    const atom = editor.querySelector<HTMLElement>(
      `[data-doc-ref="${referenceId}"]`,
    )
    if (!atom) throw new Error('reference not rendered')

    const range = document.createRange()
    range.selectNodeContents(atom)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    await fireEvent.click(atom)
    expect(onOpenReference).not.toHaveBeenCalled()

    selection?.removeAllRanges()
    await fireEvent.click(atom)
    expect(onOpenReference).toHaveBeenCalledWith(referenceId, null, 'title')
  })

  it('shows reference actions on a touch tap instead of navigating', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000092')
    const onOpenReference = vi.fn()
    await setup({
      value: `<p>See <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">Target page</span></p>`,
      referenceOptions: [{ id: referenceId, title: 'Target page' }],
      onOpenReference,
    })

    const atom = document.querySelector<HTMLElement>(
      `[data-doc-ref="${referenceId}"]`,
    )
    if (!atom) throw new Error('reference not rendered')
    await fireEvent.pointerDown(atom, { pointerType: 'touch' })
    await fireEvent.click(atom)
    const tooltip = document.querySelector<HTMLElement>(
      '.document-reference-tooltip',
    )
    if (!tooltip) throw new Error('tooltip missing')
    await waitFor(() => expect(tooltip).toHaveClass('visible'))
    expect(onOpenReference).not.toHaveBeenCalled()

    const open = tooltip.querySelector<HTMLElement>(
      '.document-reference-tooltip-open',
    )
    if (!open) throw new Error('open action missing')
    await fireEvent.click(open)
    expect(onOpenReference).toHaveBeenCalledWith(referenceId, null, 'title')

    await fireEvent.pointerDown(atom, { pointerType: 'touch' })
    await fireEvent.click(atom)
    await waitFor(() => expect(tooltip).toHaveClass('visible'))
    const edit = tooltip.querySelector<HTMLElement>('.document-reference-edit')
    if (!edit) throw new Error('edit action missing')
    await fireEvent.click(edit)
    await screen.findByRole('dialog', { name: 'Insert reference' })
  })

  it('closes the reference picker on Escape from the document list', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000095')
    await setup({
      value: '',
      compact: true,
      inlineOnly: true,
      singleLine: true,
      referenceOptions: [{ id: referenceId, title: 'Target page' }],
    })

    await userEvent.keyboard('#')
    await screen.findByRole('dialog', { name: 'Insert reference' })

    await userEvent.keyboard('{Escape}')

    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Insert reference' }),
      ).toBeNull(),
    )
  })

  it('steps back to document selection before closing on Escape', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000094')
    await setup({
      value: '',
      compact: true,
      inlineOnly: true,
      singleLine: true,
      referenceOptions: [{ id: referenceId, title: 'Target page' }],
    })

    await userEvent.keyboard('#')
    await screen.findByRole('dialog', { name: 'Insert reference' })
    await userEvent.keyboard('{Enter}')

    await screen.findByRole('button', { name: 'Back' })
    expect(
      screen.getByRole('dialog', { name: 'Insert reference' }),
    ).toBeTruthy()
    expect(
      screen.queryByRole('textbox', { name: 'Search documents' }),
    ).toBeNull()

    await userEvent.keyboard('{Escape}')

    await waitFor(() =>
      expect(
        screen.getByRole('textbox', { name: 'Search documents' }),
      ).toBeTruthy(),
    )
    expect(
      screen.getByRole('dialog', { name: 'Insert reference' }),
    ).toBeTruthy()

    await userEvent.keyboard('{Escape}')

    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Insert reference' }),
      ).toBeNull(),
    )
  })
})
