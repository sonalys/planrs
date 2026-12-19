import { fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { ComponentProps } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import { beginInternalDrag, endInternalDrag } from '@/lib/drag/internalDrag'
import { documentId, userId } from '@/lib/models/ids'
import {
  OFFLINE_REASON,
  OFFLINE_REFERENCE,
  REDACTED_REASON,
  REDACTED_REFERENCE,
} from '@/lib/models/page/references'
import RichTextEditor from './RichTextEditor.svelte'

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

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      selectText()
      await vi.advanceTimersByTimeAsync(300)
      expect(toolbar.style.visibility).toBe('visible')

      fireEvent.pointerDown(editor, { button: 0 })
      expect(toolbar.style.visibility).toBe('hidden')

      selectText()
      await vi.advanceTimersByTimeAsync(300)
      expect(toolbar.style.visibility).toBe('hidden')

      fireEvent.pointerUp(document, { button: 0 })
      await vi.advanceTimersByTimeAsync(300)
      expect(toolbar.style.visibility).toBe('visible')
    } finally {
      vi.useRealTimers()
    }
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
  it('keeps what the writer typed when a refresh arrived during the edit', async () => {
    const onblur = vi.fn()
    const { editor, rerender, onchange } = await setup({
      value: 'Bravo',
      onblur,
    })
    await userEvent.type(editor, 'two')
    expect(editor.textContent).toContain('two')
    await rerender({ value: '<p>Bravo</p>', onchange, onblur })
    await rerender({ value: 'Bravo', onchange, onblur })
    editor.blur()

    await waitFor(() => expect(onblur).toHaveBeenCalled())
    expect(onblur.mock.calls.at(-1)?.[0]).toContain('two')
    expect(editor.textContent).toContain('two')
  })

  it('applies a refresh on blur when the writer did not edit', async () => {
    const onblur = vi.fn()
    const { editor, rerender, onchange } = await setup({
      value: 'Bravo',
      onblur,
    })

    await rerender({ value: 'Charlie', onchange, onblur })
    expect(editor).toHaveTextContent('Bravo')
    editor.blur()

    await waitFor(() => expect(editor).toHaveTextContent('Charlie'))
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
    await new Promise((resolve) => setTimeout(resolve, 0))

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
  it('shows a reference not available offline without storing the placeholder', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000099')
    const onchange = vi.fn()
    const value = `<p>See <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">Stored title</span></p>`
    const rendered = render(RichTextEditor, {
      value,
      referenceValues: { [`${referenceId}||title`]: OFFLINE_REFERENCE },
      onchange,
    })
    const editor = rendered.container.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Rich text"]',
    )
    if (!editor) throw new Error('editor not found')

    await waitFor(() => {
      expect(editor).toHaveTextContent(OFFLINE_REFERENCE)
    })
    expect(editor).not.toHaveTextContent('Stored title')
    expect(editor).not.toHaveTextContent(REDACTED_REFERENCE)
    const reference = editor.querySelector(`[data-doc-ref="${referenceId}"]`)
    expect(reference).toHaveClass('reference-offline')
    expect(reference).not.toHaveClass('reference-redacted')
    expect(reference).toHaveAttribute('title', OFFLINE_REASON)
    expect(
      reference?.querySelector('[data-offline-placeholder]')?.textContent,
    ).toBe(OFFLINE_REFERENCE)
    for (const [html] of onchange.mock.calls) {
      expect(html).not.toContain(OFFLINE_REFERENCE)
    }
    await rendered.rerender({
      value,
      referenceValues: { [`${referenceId}||title`]: 'Stored title' },
      onchange,
    })
    await waitFor(() => {
      expect(editor).toHaveTextContent('Stored title')
    })
    expect(editor).not.toHaveTextContent(OFFLINE_REFERENCE)
    expect(editor.querySelector('[data-offline-placeholder]')).toBeNull()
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
            type: 'p',
            content: [
              { type: 'text', text: 'See ' },
              {
                type: 'ref',
                attrs: {
                  doc: referenceId,
                  section: null,
                  property: 'title',
                  label: 'Roadmap',
                },
              },
              { type: 'text', text: ' with ' },
              {
                type: 'mention',
                attrs: { user: mentionUserId, label: 'alice' },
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
  it('lists members in the mention picker by shown name, username, and picture', async () => {
    const adaId = userId('0190a000-0000-7000-8000-000000000093')
    const graceId = userId('0190a000-0000-7000-8000-000000000094')
    const onchange = vi.fn()
    const { editor } = await setup({
      value: '',
      onchange,
      users: [
        {
          id: adaId,
          username: 'ada_l',
          first_name: 'Ada',
          last_name: 'Lovelace',
          avatar_url: 'https://id.example/ada.png',
        },
        { id: graceId, username: 'grace', avatar_url: 'javascript:alert(1)' },
      ],
    })

    await userEvent.type(editor, '@')

    const picker = await screen.findByRole('dialog', {
      name: 'Mention a user',
    })
    const [ada, grace] = Array.from(
      picker.querySelectorAll<HTMLElement>('[role="option"]'),
    )
    expect(ada?.querySelector('.mention-picker-name')).toHaveTextContent(
      'Ada Lovelace',
    )
    expect(ada?.querySelector('.mention-picker-username')).toHaveTextContent(
      '@ada_l',
    )
    expect(
      ada?.querySelector('.mention-picker-avatar img')?.getAttribute('src'),
    ).toBe('https://id.example/ada.png')
    expect(grace?.querySelector('.mention-picker-name')).toHaveTextContent(
      '@grace',
    )
    expect(grace?.querySelector('.mention-picker-username')).toBeNull()
    expect(grace?.querySelector('.mention-picker-avatar img')).toBeNull()
    expect(grace?.querySelector('.mention-picker-avatar')).toHaveTextContent(
      'G',
    )
    await userEvent.type(editor, 'love')
    await waitFor(() =>
      expect(picker.querySelectorAll('[role="option"]')).toHaveLength(1),
    )
    const match = picker.querySelector<HTMLElement>('[role="option"]')
    expect(match).toHaveTextContent('Ada Lovelace')
    if (!match) throw new Error('mention option missing')
    await userEvent.click(match)
    await waitFor(() =>
      expect(onchange.mock.calls.at(-1)?.[0] ?? '').toContain(
        `data-user-id="${adaId}"`,
      ),
    )
    expect(editor).toHaveTextContent('@ada_l')
  })

  it('offers groups in the mention picker and inserts a group mention chip', async () => {
    const adaId = userId('0190a000-0000-7000-8000-000000000081')
    const bobId = userId('0190a000-0000-7000-8000-000000000082')
    const onOpenUser = vi.fn()
    const { editor, onchange } = await setup({
      value: '',
      users: [
        { id: adaId, username: 'ada', groups: ['member', 'engineering'] },
        { id: bobId, username: 'bob', groups: ['member', 'engineering'] },
      ],
      groups: [
        { name: 'member', builtin: true },
        { name: 'engineering', builtin: false },
      ],
      onOpenUser,
    })

    await userEvent.type(editor, '@eng')
    const picker = await screen.findByRole('dialog', { name: 'Mention a user' })
    await waitFor(() =>
      expect(picker.querySelectorAll('[role="option"]')).toHaveLength(1),
    )
    const option = picker.querySelector<HTMLElement>('[role="option"]')
    expect(option).toHaveTextContent('@engineering')
    expect(option).toHaveTextContent('2 members')
    if (!option) throw new Error('group option missing')
    await userEvent.click(option)

    await waitFor(() =>
      expect(onchange.mock.calls.at(-1)?.[0] ?? '').toContain(
        'data-user-id="group:engineering"',
      ),
    )
    const chip = editor.querySelector<HTMLElement>(
      '[data-user-id="group:engineering"]',
    )
    expect(chip).not.toBeNull()
    expect(chip).toHaveClass('group-mention')
    expect(chip).toHaveTextContent('@engineering')
    if (chip) await userEvent.click(chip)
    expect(onOpenUser).not.toHaveBeenCalled()
  })
  it("stores a mention's and a reference's label without the characters XML forbids", async () => {
    const adaId = userId('0190a000-0000-7000-8000-000000000095')
    const referenceId = documentId('0190a000-0000-7000-8000-000000000098')
    const { editor } = await setup({
      value: '',
      users: [{ id: adaId, username: 'ada\u0007_l' }],
      referenceOptions: [{ id: referenceId, title: 'Target\u0001 page' }],
    })
    const atoms = () => {
      const found: Record<string, unknown>[] = []
      ;(
        editor as HTMLElement & { editor: { state: { doc: ProseMirrorNode } } }
      ).editor.state.doc.descendants((node) => {
        if ('label' in node.attrs)
          found.push({ type: node.type.name, ...node.attrs })
      })
      return found
    }

    await userEvent.type(editor, '@')
    const picker = await screen.findByRole('dialog', { name: 'Mention a user' })
    const option = picker.querySelector<HTMLElement>('[role="option"]')
    if (!option) throw new Error('mention option missing')
    await userEvent.click(option)
    await waitFor(() => expect(atoms()).toHaveLength(1))

    await userEvent.keyboard('$')
    await screen.findByRole('dialog', { name: 'Insert reference' })
    await userEvent.keyboard('{Enter}')
    await screen.findByRole('button', { name: 'Back' })
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(atoms()).toHaveLength(2))

    expect(atoms()).toEqual([
      expect.objectContaining({ user: adaId, label: 'ada_l' }),
      expect.objectContaining({ doc: referenceId, label: 'Target page' }),
    ])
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

    await userEvent.keyboard('$')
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
  it('lists a boolean property in the reference target table', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000097')
    await setup({
      value: '',
      referenceOptions: [
        {
          id: referenceId,
          title: 'Target page',
          properties: [
            {
              path: 'Done',
              label: 'Done',
              depth: 0,
              value: 'false',
              type: 'boolean',
            },
          ],
        },
      ],
    })

    await userEvent.keyboard('$')
    await userEvent.click(
      await screen.findByRole('option', { name: /Target page/ }),
    )

    expect(
      await screen.findByRole('option', { name: /boolean Done false/ }),
    ).toBeInTheDocument()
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

    await userEvent.keyboard('$')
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

    await userEvent.keyboard('$')
    await screen.findByRole('dialog', { name: 'Insert reference' })
    await userEvent.keyboard('{Enter}')

    await screen.findByRole('button', { name: 'Back' })
    expect(
      screen.getByRole('dialog', { name: 'Insert reference' }),
    ).toBeTruthy()
    expect(
      screen.queryByRole('combobox', { name: 'Search documents' }),
    ).toBeNull()

    await userEvent.keyboard('{Escape}')

    await waitFor(() =>
      expect(
        screen.getByRole('combobox', { name: 'Search documents' }),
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

  it('does not render an unsafe link target', async () => {
    const { editor } = await setup({
      value: '<p><a href="javascript:alert(1)">unsafe</a></p>',
      readOnly: true,
    })

    const anchor = editor.querySelector('a')
    expect(anchor?.getAttribute('href') ?? '').toBe('')
    expect(editor).toHaveTextContent('unsafe')
  })
  it('opens a text link styled as a link card through the editor', async () => {
    const { editor } = await setup({
      value:
        '<p><a href="https://example.com/" class="link-card" rel="opener" target="_blank">card</a></p>',
      readOnly: true,
    })
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    try {
      const anchor = editor.querySelector('a')
      expect(anchor).not.toBeNull()
      const click = new MouseEvent('click', { bubbles: true, cancelable: true })
      anchor?.dispatchEvent(click)
      expect(click.defaultPrevented).toBe(true)
      expect(open).toHaveBeenCalledWith(
        'https://example.com/',
        '_blank',
        'noopener,noreferrer',
      )
    } finally {
      open.mockRestore()
    }
  })
  it('keeps the mention picker closed while unfocused and stays dismissed after Escape', async () => {
    const mentionUserId = '0190a000-0000-7000-8000-000000000077' as never
    const { editor } = await setup({
      value: '<p>Hello </p>',
      users: [{ id: mentionUserId, username: 'alice' }],
    })

    await userEvent.keyboard('@al')
    await waitFor(() =>
      expect(document.querySelector('.mention-picker')).not.toBeNull(),
    )
    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(document.querySelector('.mention-picker')).toBeNull(),
    )
    await fireEvent.focus(editor)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(document.querySelector('.mention-picker')).toBeNull()
    editor.blur()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(document.querySelector('.mention-picker')).toBeNull()
  })
  it('renders [Redacted] as real DOM text inside the reference label', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000097')
    const { editor } = await setup({
      value: `<p>See <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">Secret</span></p>`,
      referenceValues: {
        [`${referenceId}||title`]: '[Redacted]',
      },
      readOnly: true,
    })

    const atom = await waitFor(() => {
      const el = editor.querySelector<HTMLElement>(
        `[data-doc-ref="${referenceId}"]`,
      )
      if (!el?.classList.contains('reference-redacted')) {
        throw new Error('redacted class missing')
      }
      return el
    })
    const label = atom.querySelector<HTMLElement>('.document-reference-label')
    expect(label?.textContent).toBe('[Redacted]')
    expect(atom.getAttribute('title')).toBeTruthy()
  })
  it('omits the floating toolbar while read-only and mounts it when becoming writable', async () => {
    const onchange = vi.fn()
    const rendered = render(RichTextEditor, {
      value: '<p>Hello world</p>',
      readOnly: true,
      onchange,
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    expect(editor).toHaveAttribute('contenteditable', 'false')
    expect(document.querySelectorAll('.rich-text-toolbar')).toHaveLength(0)

    await rendered.rerender({
      value: '<p>Hello world</p>',
      readOnly: false,
      onchange,
    })
    await waitFor(() => {
      const live = rendered.container.querySelector<HTMLElement>(
        '[role="textbox"][aria-label="Rich text"]',
      )
      expect(live).toHaveAttribute('contenteditable', 'true')
      expect(document.querySelectorAll('.rich-text-toolbar')).toHaveLength(1)
    })

    const liveEditor = rendered.container.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Rich text"]',
    )
    if (!liveEditor) throw new Error('writable editor missing')
    await userEvent.click(liveEditor)
    await userEvent.keyboard('!')
    await waitFor(() => expect(liveEditor).toHaveTextContent('!'))

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(liveEditor.textContent).not.toContain('!'))

    await rendered.rerender({
      value: '<p>Hello world</p>',
      readOnly: true,
      onchange,
    })
    await waitFor(() => {
      expect(document.querySelectorAll('.rich-text-toolbar')).toHaveLength(0)
    })
  })
  it('defers mounting the toolbar on compact inline-only editors until focused', async () => {
    render(RichTextEditor, {
      value: '<p>Checklist entry</p>',
      compact: true,
      inlineOnly: true,
      singleLine: true,
      onchange: vi.fn(),
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    expect(document.querySelectorAll('.rich-text-toolbar')).toHaveLength(0)

    await userEvent.click(editor)
    await waitFor(() => {
      expect(document.querySelectorAll('.rich-text-toolbar')).toHaveLength(1)
    })

    const outside = document.createElement('button')
    outside.type = 'button'
    document.body.appendChild(outside)
    try {
      outside.focus()
      await waitFor(() => {
        expect(document.querySelectorAll('.rich-text-toolbar')).toHaveLength(0)
      })
    } finally {
      outside.remove()
    }
  })
  it('unregisters the compact bubble menu cleanly across repeated focus cycles without leaving duplicate toolbars', async () => {
    const primary = render(RichTextEditor, {
      value: '<p>Page body</p>',
      ariaLabel: 'Page body',
      onchange: vi.fn(),
    })
    const compact = render(RichTextEditor, {
      value: '<p>Comment draft</p>',
      ariaLabel: 'Comment draft',
      compact: true,
      singleLine: true,
      onchange: vi.fn(),
    })
    const outside = document.createElement('button')
    outside.type = 'button'
    document.body.appendChild(outside)
    try {
      const editor = await screen.findByRole('textbox', {
        name: 'Comment draft',
      })
      for (let cycle = 0; cycle < 2; cycle += 1) {
        await userEvent.click(editor)
        editor.dispatchEvent(new Event('planrs-select-all', { bubbles: true }))
        await waitFor(() => {
          const visible = [
            ...document.body.querySelectorAll<HTMLElement>(
              ':scope > .rich-text-toolbar',
            ),
          ].filter((el) => el.style.visibility === 'visible')
          expect(visible).toHaveLength(1)
        })
        outside.focus()
        await waitFor(() => {
          const visible = [
            ...document.body.querySelectorAll<HTMLElement>(
              ':scope > .rich-text-toolbar',
            ),
          ].filter((el) => el.style.visibility === 'visible')
          expect(visible).toHaveLength(0)
        })
      }

      await userEvent.click(editor)
      editor.dispatchEvent(new Event('planrs-select-all', { bubbles: true }))
      const bold = await waitFor(() => {
        const visible = [
          ...document.body.querySelectorAll<HTMLElement>(
            ':scope > .rich-text-toolbar',
          ),
        ].filter((el) => el.style.visibility === 'visible')
        expect(visible).toHaveLength(1)
        const button = visible[0]?.querySelector<HTMLButtonElement>(
          'button[aria-label="Bold"]',
        )
        if (!button) throw new Error('bold button missing')
        return button
      })
      await userEvent.click(bold)
      await waitFor(() => {
        expect(editor.querySelector('strong')?.textContent).toBe(
          'Comment draft',
        )
      })
    } finally {
      outside.remove()
      compact.unmount()
      primary.unmount()
    }
  })
  it('omits floating toolbar Undo and Redo controls while history is empty and shows them once editable history exists', async () => {
    const { editor } = await setup({ value: '<p>Hello world</p>' })
    const toolbar = document.querySelector<HTMLElement>('.rich-text-toolbar')
    if (!toolbar) throw new Error('toolbar missing')

    const selectAll = () => {
      editor.dispatchEvent(new Event('planrs-select-all', { bubbles: true }))
    }
    selectAll()
    await waitFor(() => expect(toolbar.style.visibility).toBe('visible'))
    expect(toolbar.querySelector('button[aria-label="Undo"]')).toBeNull()
    expect(toolbar.querySelector('button[aria-label="Redo"]')).toBeNull()
    const emptySeparators = toolbar.querySelectorAll(
      '.rich-text-separator',
    ).length
    await userEvent.click(editor)
    await userEvent.keyboard('!')
    selectAll()
    await waitFor(() => {
      const undo = toolbar.querySelector<HTMLButtonElement>(
        'button[aria-label="Undo"]',
      )
      const redo = toolbar.querySelector<HTMLButtonElement>(
        'button[aria-label="Redo"]',
      )
      expect(undo).not.toBeNull()
      expect(undo?.disabled).toBe(false)
      expect(redo).not.toBeNull()
      expect(redo?.disabled).toBe(true)
      expect(toolbar.querySelectorAll('.rich-text-separator').length).toBe(
        emptySeparators + 1,
      )
    })
    const undoBtn = toolbar.querySelector<HTMLButtonElement>(
      'button[aria-label="Undo"]',
    )
    if (!undoBtn) throw new Error('undo button missing')
    await fireEvent.click(undoBtn)
    await waitFor(() => {
      const undo = toolbar.querySelector<HTMLButtonElement>(
        'button[aria-label="Undo"]',
      )
      const redo = toolbar.querySelector<HTMLButtonElement>(
        'button[aria-label="Redo"]',
      )
      expect(undo?.disabled).toBe(true)
      expect(redo?.disabled).toBe(false)
    })
  })
  it('lists more than 8 documents in Stage 1, triggers # after "(", keeps search focused, and ignores Enter while Stage 2 loads', async () => {
    const docs = Array.from({ length: 12 }, (_, idx) => ({
      id: documentId(
        `0190a000-0000-7000-8000-0000000001${String(idx).padStart(2, '0')}`,
      ),
      title: idx === 10 ? 'Shared resources' : `Page ${idx + 1}`,
    }))
    let resolveLoad!: (details: {
      properties: Array<{
        path: string
        label: string
        depth: number
        value: string
        type?: string
      }>
      sections: Array<{ key: string; label: string; value?: string }>
    }) => void
    const loadReferenceTarget = vi.fn(
      () =>
        new Promise<{
          properties: Array<{
            path: string
            label: string
            depth: number
            value: string
            type?: string
          }>
          sections: Array<{ key: string; label: string; value?: string }>
        }>((resolve) => {
          resolveLoad = resolve
        }),
    )

    const { editor } = await setup({
      value: '<p>See </p>',
      referenceOptions: docs,
      loadReferenceTarget,
    })
    await userEvent.keyboard('($')
    const search = await screen.findByRole('combobox', {
      name: 'Search documents',
    })
    const buttons = document.querySelectorAll('.reference-picker-list button')
    expect(buttons.length).toBe(12)
    expect(document.body.textContent).toContain('Shared resources')
    await userEvent.click(search)
    await userEvent.type(search, 'Shared')
    await waitFor(() =>
      expect(
        document.querySelectorAll('.reference-picker-list button'),
      ).toHaveLength(1),
    )

    await userEvent.keyboard('{Enter}')
    await waitFor(() =>
      expect(
        document.querySelector('.reference-picker-loading'),
      ).not.toBeNull(),
    )
    await userEvent.keyboard('{Enter}')
    expect(document.querySelector('.reference-picker')).not.toBeNull()
    expect(editor.querySelector('[data-doc-ref]')).toBeNull()

    resolveLoad({
      properties: [
        {
          path: 'title',
          label: 'Title',
          depth: 0,
          value: 'Shared resources',
          type: 'string',
        },
      ],
      sections: [],
    })

    const titleRow = await screen.findByRole('option', {
      name: /Shared resources/i,
    })
    await userEvent.click(titleRow)
    await waitFor(() =>
      expect(
        editor.querySelector(`[data-doc-ref="${docs[10]?.id}"]`),
      ).not.toBeNull(),
    )
  })
  it('replaces an existing reference when switching via Back to a different document', async () => {
    const firstId = documentId('0190a000-0000-7000-8000-000000000201')
    const secondId = documentId('0190a000-0000-7000-8000-000000000202')
    const { editor } = await setup({
      value: `<p>See <span data-doc-ref="${firstId}" data-doc-property="title" class="document-reference">First</span></p>`,
      referenceOptions: [
        { id: firstId, title: 'First' },
        { id: secondId, title: 'Second' },
      ],
      loadReferenceTarget: async (id) => ({
        properties: [
          {
            path: 'title',
            label: 'Title',
            depth: 0,
            value: id === firstId ? 'First' : 'Second',
            type: 'string',
          },
        ],
        sections: [],
      }),
    })

    const chip = editor.querySelector<HTMLElement>(
      `[data-doc-ref="${firstId}"]`,
    )
    if (!chip) throw new Error('reference chip missing')
    chip.dispatchEvent(
      new CustomEvent('planrs-edit-reference', {
        bubbles: true,
        detail: { position: 5, clientX: 20, clientY: 20 },
      }),
    )

    const backBtn = await screen.findByRole('button', { name: 'Back' })
    await userEvent.click(backBtn)

    const secondBtn = await screen.findByRole('option', { name: 'Second' })
    await userEvent.click(secondBtn)

    const secondTitle = await screen.findByRole('option', { name: /Second/i })
    await userEvent.click(secondTitle)

    await waitFor(() => {
      expect(
        editor.querySelector(`[data-doc-ref="${secondId}"]`),
      ).not.toBeNull()
      expect(editor.querySelector(`[data-doc-ref="${firstId}"]`)).toBeNull()
    })
  })
  it('invokes onEscape only when no picker or popover handles Escape first', async () => {
    const onEscape = vi.fn()
    const docId = documentId('0190a000-0000-7000-8000-000000000203')
    await setup({
      value: '<p>Hello </p>',
      referenceOptions: [{ id: docId, title: 'Roadmap' }],
      onEscape,
    })

    await userEvent.keyboard('$')
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).not.toBeNull(),
    )
    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).toBeNull(),
    )
    expect(onEscape).not.toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    expect(onEscape).toHaveBeenCalledOnce()
  })
  it('lets Tab-focused buttons activate on Enter and ignores IME Enter in reference search', async () => {
    const firstId = documentId('0190a000-0000-7000-8000-000000000211')
    const secondId = documentId('0190a000-0000-7000-8000-000000000212')
    const { editor } = await setup({
      value: '<p>Check </p>',
      referenceOptions: [
        { id: firstId, title: 'Alpha' },
        { id: secondId, title: 'Beta' },
      ],
      loadReferenceTarget: async (id) => ({
        properties: [
          {
            path: 'title',
            label: 'Title',
            depth: 0,
            value: id === firstId ? 'Alpha' : 'Beta',
            type: 'string',
          },
        ],
        sections: [],
      }),
    })

    await userEvent.keyboard('$')
    const search = await screen.findByRole('combobox', {
      name: 'Search documents',
    })
    await userEvent.click(search)
    const composingEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    })
    search.dispatchEvent(composingEnter)
    expect(composingEnter.defaultPrevented).toBe(true)
    expect(document.querySelector('.reference-picker-search')).not.toBeNull()

    const safariImeEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    })
    search.dispatchEvent(safariImeEnter)
    expect(safariImeEnter.defaultPrevented).toBe(true)
    expect(document.querySelector('.reference-picker-search')).not.toBeNull()
    const betaBtn = screen.getByRole('option', { name: 'Beta' })
    betaBtn.focus()
    const betaEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    })
    betaBtn.dispatchEvent(betaEnter)
    expect(betaEnter.defaultPrevented).toBe(false)
    await userEvent.click(betaBtn)

    const backBtn = await screen.findByRole('button', { name: 'Back' })
    backBtn.focus()
    const backEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    })
    backBtn.dispatchEvent(backEnter)
    expect(backEnter.defaultPrevented).toBe(false)
    expect(editor.querySelector('[data-doc-ref]')).toBeNull()
  })

  it('highlights self and own-group mentions in orange and expands group members on click with Show all', async () => {
    const makeId = (n: number) =>
      `0190a000-0000-7000-8000-00000000e${String(n).padStart(3, '0')}` as never
    const users = Array.from({ length: 7 }, (_, i) => ({
      id: makeId(i + 1),
      username: `eng_${i + 1}`,
      groups: i === 0 ? ['engineering', 'admin'] : ['engineering'],
    }))
    const outsider = {
      id: makeId(99),
      username: 'outsider',
      groups: ['design'],
    }
    const allUsers = [...users, outsider]
    const onOpenUser = vi.fn()

    const { editor } = await setup({
      value:
        `<p>` +
        `<span data-user-id="${users[0].id}" class="user-mention">@eng_1</span> ` +
        `<span data-user-id="${outsider.id}" class="user-mention">@outsider</span> ` +
        `<span data-user-id="group:engineering" class="user-mention group-mention">@engineering</span> ` +
        `<span data-user-id="group:design" class="user-mention group-mention">@design</span>` +
        `</p>`,
      readOnly: true,
      users: allUsers,
      currentUser: users[0],
      groups: [{ name: 'engineering' }, { name: 'design' }],
      onOpenUser,
    })

    const selfChip = editor.querySelector<HTMLElement>(
      `[data-user-id="${users[0].id}"]`,
    )
    const otherChip = editor.querySelector<HTMLElement>(
      `[data-user-id="${outsider.id}"]`,
    )
    const ownGroupChip = editor.querySelector<HTMLElement>(
      '[data-user-id="group:engineering"]',
    )
    const otherGroupChip = editor.querySelector<HTMLElement>(
      '[data-user-id="group:design"]',
    )
    expect(selfChip).toHaveClass('user-mention-self')
    expect(otherChip).not.toHaveClass('user-mention-self')
    expect(ownGroupChip).toHaveClass('user-mention-self')
    expect(otherGroupChip).not.toHaveClass('user-mention-self')

    if (!ownGroupChip) throw new Error('expected own group mention chip')
    await userEvent.click(ownGroupChip)
    const popover = await screen.findByRole('group', {
      name: 'Members of @engineering',
    })
    expect(popover.querySelectorAll('.group-mention-popover-item')).toHaveLength(
      5,
    )
    const expandBtn = screen.getByRole('button', {
      name: /Show all 7 members/i,
    })
    await userEvent.click(expandBtn)
    expect(popover.querySelectorAll('.group-mention-popover-item')).toHaveLength(
      7,
    )
    const memberBtn = screen.getByRole('button', { name: /eng_7/i })
    await userEvent.click(memberBtn)
    expect(onOpenUser).toHaveBeenCalledExactlyOnceWith(users[6].id)
  })

  it('does not open slash, mention, or reference pickers inside a code block and closes open pickers on toggle', async () => {
    const referenceId = documentId('0190a000-0000-7000-8000-000000000096')
    const mentionUserId = '0190a000-0000-7000-8000-000000000076' as never
    const onSectionCommand = vi.fn()
    const { editor } = await setup({
      value: '',
      onSectionCommand,
      referenceOptions: [{ id: referenceId, title: 'Roadmap' }],
      users: [{ id: mentionUserId, username: 'alice' }],
    })
    const pm = (
      editor as HTMLElement & {
        editor: {
          commands: {
            toggleCodeBlock: () => boolean
            insertContent: (content: string) => boolean
          }
        }
      }
    ).editor

    await userEvent.type(editor, '/')
    await waitFor(() =>
      expect(document.querySelector('.slash-picker')).not.toBeNull(),
    )

    pm.commands.toggleCodeBlock()
    await waitFor(() =>
      expect(document.querySelector('.slash-picker')).toBeNull(),
    )

    pm.commands.insertContent('table')
    expect(document.querySelector('.slash-picker')).toBeNull()

    pm.commands.insertContent(' @')
    pm.commands.insertContent('alice')
    expect(document.querySelector('.mention-picker')).toBeNull()

    pm.commands.insertContent(' $')
    pm.commands.insertContent('Road')
    expect(document.querySelector('.reference-picker')).toBeNull()
    expect(editor.querySelector('pre code')?.textContent).toBe(
      '/table @alice $Road',
    )
  })

  it('does not open the reference picker on # and dismisses unmatched $ queries on space or Enter', async () => {
    const docId = documentId('0190a000-0000-7000-8000-000000000221')
    const { onEnterAtEnd } = await setup({
      value: '<p></p>',
      referenceOptions: [{ id: docId, title: 'Roadmap' }],
    })

    await userEvent.keyboard('#')
    expect(document.querySelector('.reference-picker')).toBeNull()

    await userEvent.keyboard(' $100 ')
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).toBeNull(),
    )

    await userEvent.keyboard('$99')
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).not.toBeNull(),
    )
    await userEvent.keyboard('{Enter}')
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).toBeNull(),
    )
    expect(onEnterAtEnd).toHaveBeenCalledOnce()
  })

  it('selects highlighted reference on Tab, closes on unmatched Tab or Shift+Tab, and focuses search on / without inserting slash', async () => {
    const docId = documentId('0190a000-0000-7000-8000-000000000222')
    const { editor } = await setup({
      value: '<p></p>',
      referenceOptions: [
        {
          id: docId,
          title: 'Grocery Tracker',
          properties: [
            {
              path: 'Owner',
              label: 'Owner',
              depth: 0,
              value: 'Ada',
              type: 'string',
            },
          ],
        },
      ],
      loadReferenceTarget: async () => ({
        properties: [
          {
            path: 'title',
            label: 'Title',
            depth: 0,
            value: 'Grocery Tracker',
            type: 'string',
          },
          {
            path: 'Owner',
            label: 'Owner',
            depth: 0,
            value: 'Ada',
            type: 'string',
          },
        ],
        sections: [{ key: 'chk-1', label: 'Checklist', value: 'Buy oat milk' }],
      }),
    })

    await userEvent.keyboard('$')
    await screen.findByRole('dialog', { name: 'Insert reference' })

    await userEvent.keyboard('/')
    const search = screen.getByRole('combobox', { name: 'Search documents' })
    expect(document.activeElement).toBe(search)
    expect(editor.textContent).toBe('$')
    expect(document.querySelector('.slash-picker')).toBeNull()

    await userEvent.type(search, 'a/b')
    expect(search).toHaveValue('a/b')
    await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(search).toHaveValue('')

    await userEvent.keyboard('{Tab}')
    await screen.findByRole('button', { name: 'Back' })
    await userEvent.keyboard('{Tab}')
    await waitFor(() => {
      expect(editor.querySelector(`[data-doc-ref="${docId}"]`)).not.toBeNull()
      expect(document.querySelector('.reference-picker')).toBeNull()
    })

    await userEvent.keyboard('$100')
    await screen.findByRole('dialog', { name: 'Insert reference' })
    const unmatchedTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    editor.dispatchEvent(unmatchedTab)
    expect(unmatchedTab.defaultPrevented).toBe(false)
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).toBeNull(),
    )

    await userEvent.keyboard(' $')
    await screen.findByRole('dialog', { name: 'Insert reference' })
    const shiftTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    editor.dispatchEvent(shiftTab)
    expect(shiftTab.defaultPrevented).toBe(false)
    await waitFor(() =>
      expect(document.querySelector('.reference-picker')).toBeNull(),
    )
  })

  it('runs global fuzzy reference search across pages, properties, checklists, and tables and inserts directly', async () => {
    const docId = documentId('0190a000-0000-7000-8000-000000000223')
    const searchGlobalReferences = vi.fn().mockResolvedValue({
      remoteHits: [
        {
          doc: { id: docId, title: 'Grocery Tracker' },
          snippet: 'Buy oat milk',
          matchedInTitle: false,
          matchedInContent: true,
          score: 180,
          highlightTerms: ['oat', 'milk'],
        },
      ],
      detailsByDocId: new Map([
        [
          docId,
          {
            properties: [
              {
                path: 'Owner',
                label: 'Owner',
                depth: 0,
                value: 'Ada',
                type: 'string',
              },
            ],
            sections: [
              { key: 'chk-1', label: 'Checklist', value: 'Buy oat milk' },
            ],
            tables: [],
          },
        ],
      ]),
    })
    const { editor } = await setup({
      value: '<p></p>',
      referenceOptions: [{ id: docId, title: 'Grocery Tracker' }],
      referenceSearchProvider: {
        isOnline: () => true,
        recentDocumentIds: () => [docId],
        folderNameByDocId: () => new Map(),
        getCachedDetails: () => new Map(),
        searchGlobalReferences,
      },
      referenceValueResolver: async () => 'Buy oat milk',
    })

    await userEvent.keyboard('$oat mlk')
    const option = await screen.findByRole('option', {
      name: /Buy oat milk checklist/i,
    })
    expect(option).toHaveAttribute('aria-selected', 'true')
    await userEvent.keyboard('{Tab}')

    await waitFor(() => {
      const chip = editor.querySelector(
        `[data-doc-ref="${docId}"][data-doc-section="chk-1"]`,
      )
      expect(chip).not.toBeNull()
      expect(chip?.textContent).toBe('Buy oat milk')
    })
  })
})
