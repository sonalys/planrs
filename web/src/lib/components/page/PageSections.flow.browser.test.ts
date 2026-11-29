import { render, waitFor } from '@testing-library/svelte'
import type { Editor } from '@tiptap/core'
import { describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import * as Y from 'yjs'
import { Awareness } from 'y-protocols/awareness'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import type { ChecklistItemState } from '@/lib/models/checklist'
import { documentId, trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

/*
 * Requirements: PageSections renders one flow editor for neighboring text and
 * heading sections, keeping the virtual section DOM identities that focus, TOC,
 * and persistence rely on.
 */

const referenceId = '0190a000-0000-7000-8000-000000000099'
const textA: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000201',
  ) as PageSectionEntry['id'],
  type: 'text',
  value: `<p>Before <span data-doc-ref="${referenceId}" data-doc-property="title" class="document-reference">Reference Label</span> after</p>`,
}
const heading: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000202',
  ) as PageSectionEntry['id'],
  type: 'heading',
  level: 2,
  value: 'Neighbor heading text',
}
const textB: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000203',
  ) as PageSectionEntry['id'],
  type: 'text',
  value: '<p>Last section</p>',
}
const emptyText: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000205',
  ) as PageSectionEntry['id'],
  type: 'text',
  value: '',
}

describe('PageSections flow run', () => {
  it('renders one editor for neighboring text and heading sections', async () => {
    render(PageSectionsHarness, {
      sections: [textA, heading, textB],
      newSectionAfterKey: null,
    })

    await waitFor(() =>
      expect(document.querySelector('[data-flow-editor]')).not.toBeNull(),
    )
    expect(document.querySelectorAll('.rich-text-content')).toHaveLength(1)
    expect(document.querySelectorAll('[data-section-id]')).toHaveLength(3)
    expect(
      document.querySelector<HTMLElement>(
        '[data-page-section="0190a000-0000-7000-8000-000000000202"] .heading-input',
      )?.dataset.headingLevel,
    ).toBe('2')
  })

  // FR-EDITOR-015
  it('mirrors a heading change into the section save while collaborating', async () => {
    const onScheduleSectionSave = vi.fn()
    render(PageSectionsHarness, {
      sections: [textA],
      newSectionAfterKey: null,
      collabDoc: {} as never,
      onScheduleSectionSave,
    })

    const editor = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-flow-editor]')
      if (!element) throw new Error('flow editor missing')
      return element
    })
    const paragraph = editor.querySelector<HTMLElement>('p')
    if (!paragraph) throw new Error('paragraph missing')
    await waitFor(() => expect(paragraph.textContent).toContain('Before'))

    editor.focus()
    const text = paragraph.firstChild
    if (!text) throw new Error('text missing')
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 6)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))

    const heading = await waitFor(() => {
      const button = document.body.querySelector<HTMLElement>(
        ':scope > .rich-text-toolbar [aria-label="Heading 1"]',
      )
      if (!button) throw new Error('heading button missing')
      return button
    })
    await userEvent.click(heading)
    await waitFor(() =>
      expect(editor.querySelector('h1')?.textContent).toContain('Before'),
    )
    await waitFor(() => expect(onScheduleSectionSave).toHaveBeenCalled())
    const latest = onScheduleSectionSave.mock.calls.at(-1)
    expect(latest?.[0]).toBe(textA.id)
    expect(latest?.[1]).toContain('<h1>Before')
  })

  it('selects across the virtual sections', async () => {
    render(PageSectionsHarness, {
      sections: [textA, heading, textB],
      newSectionAfterKey: null,
    })

    const editor = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-flow-editor]')
      if (!element) throw new Error('flow editor missing')
      return element
    })
    const first = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000201"]',
    )
    const headingElement = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000202"]',
    )
    if (!first || !headingElement) throw new Error('sections missing')
    await waitFor(() => expect(first.textContent).toContain('Reference Label'))

    const editorRect = editor.getBoundingClientRect()
    const firstRect = first.getBoundingClientRect()
    const headingRect = headingElement.getBoundingClientRect()
    await userEvent.pointer([
      {
        target: editor,
        coords: {
          x: firstRect.left - editorRect.left + 8,
          y: firstRect.top - editorRect.top + 16,
        },
        keys: '[MouseLeft>]',
      },
      {
        target: editor,
        coords: {
          x: headingRect.left - editorRect.left + 320,
          y: headingRect.top - editorRect.top + 16,
        },
      },
      { keys: '[/MouseLeft]' },
    ])

    const selected = window.getSelection()?.toString() ?? ''
    expect(selected).toContain('Reference Label')
    expect(selected).toContain('Neighbor heading text')
  })

  it('keeps a changed heading level in the virtual section', async () => {
    render(PageSectionsHarness, {
      sections: [textA, heading, textB],
      newSectionAfterKey: null,
    })
    const headingElement = await waitFor(() => {
      const element = document.querySelector<HTMLElement>(
        '[data-page-section="0190a000-0000-7000-8000-000000000202"]',
      )
      if (!element) throw new Error('heading missing')
      return element
    })
    const menu = headingElement.querySelector<HTMLElement>(
      '.heading-level-menu',
    )
    const h3 = headingElement.querySelector<HTMLButtonElement>(
      '.heading-level-options button[data-level="3"]',
    )
    if (!menu || !h3) throw new Error('level menu missing')
    await userEvent.hover(menu)
    await userEvent.click(h3)

    await waitFor(() => {
      expect(
        document.querySelector(
          '[data-page-section="0190a000-0000-7000-8000-000000000202"] h3',
        ),
      ).toHaveTextContent('Neighbor heading text')
    })
  })

  it('selects and copies across virtual sections in read-only pages', async () => {
    render(PageSectionsHarness, {
      sections: [textA, heading, textB],
      newSectionAfterKey: null,
      pageCanWrite: false,
    })

    const editor = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-flow-editor]')
      if (!element) throw new Error('flow editor missing')
      return element
    })
    expect(editor).toHaveAttribute('contenteditable', 'false')
    window.getSelection()?.removeAllRanges()
    const first = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000201"]',
    )
    const headingElement = editor.querySelector<HTMLElement>(
      '[data-section-id="0190a000-0000-7000-8000-000000000202"]',
    )
    if (!first || !headingElement) throw new Error('sections missing')
    await waitFor(() => expect(first.textContent).toContain('Reference Label'))

    const editorRect = editor.getBoundingClientRect()
    const firstRect = first.getBoundingClientRect()
    const headingRect = headingElement.getBoundingClientRect()
    await userEvent.pointer([
      {
        target: editor,
        coords: {
          x: firstRect.left - editorRect.left + 8,
          y: firstRect.top - editorRect.top + 16,
        },
        keys: '[MouseLeft>]',
      },
      {
        target: editor,
        coords: {
          x: headingRect.left - editorRect.left + 320,
          y: headingRect.top - editorRect.top + 16,
        },
      },
      { keys: '[/MouseLeft]' },
    ])

    const selected = window.getSelection()?.toString() ?? ''
    expect(selected).toContain('Reference Label')
    expect(selected).toContain('Neighbor heading text')

    let copied = ''
    const onCopy = () => {
      copied = window.getSelection()?.toString() ?? ''
    }
    document.addEventListener('copy', onCopy, true)
    try {
      await userEvent.copy()
    } finally {
      document.removeEventListener('copy', onCopy, true)
    }
    expect(copied).toContain('Reference Label')
    expect(copied).toContain('Neighbor heading text')
  })

  // FR-SECTION-005
  it('falls back to per-section editors while rearranging', async () => {
    const props = {
      sections: [textA, heading, textB],
      newSectionAfterKey: null,
    }
    const { rerender } = render(PageSectionsHarness, props)
    await waitFor(() =>
      expect(document.querySelector('[data-flow-editor]')).not.toBeNull(),
    )
    await rerender({ ...props, pageReorderMode: true })

    await waitFor(() =>
      expect(
        document.querySelector<HTMLInputElement>('.heading-input'),
      ).not.toBeNull(),
    )
    expect(document.querySelector('[data-flow-editor]')).toBeNull()
  })

  it('keeps separate text runs in the default renderer', async () => {
    const checklistId = trySectionId('0190a000-0000-7000-8000-000000000204')
    if (!checklistId) throw new Error('Invalid fixture ID')
    const { container } = render(PageSectionsHarness, {
      sections: [textA, { id: checklistId, type: 'checklist' }, textB],
      newSectionAfterKey: null,
      singlePageRoot: false,
    })
    await waitFor(() => {
      expect(container.querySelectorAll('[data-flow-editor]')).toHaveLength(2)
    })
    const checklist = container.querySelector(
      `[data-page-section="${checklistId}"]`,
    )
    expect(checklist).not.toBeNull()
    expect(checklist?.closest('[data-flow-editor]')).toBeNull()
  })

  // FR-SECTION-002, FR-SECTION-003
  it('renders a reactive checklist without putting its content in the page document', async () => {
    const checklist: PageSectionEntry = {
      id: trySectionId(
        '0190a000-0000-7000-8000-000000000204',
      ) as PageSectionEntry['id'],
      type: 'checklist',
    }
    const item: ChecklistItemState = {
      key: 'checklist:0',
      index: 0,
      indent: 0,
      targetId: documentId(referenceId),
      mapping: { label: 'title', done: 'done' },
      values: {},
      labelIsProperty: false,
      label: '<p>Original checklist label</p>',
      done: false,
      loaded: true,
      status: 'live',
    }
    const props = {
      sections: [textA, checklist, heading, textB],
      newSectionAfterKey: null,
      checklistSupported: true,
      checklistItems: [item],
    }
    const { container, rerender } = render(PageSectionsHarness, props)

    await waitFor(() =>
      expect(document.querySelectorAll('[data-flow-editor]')).toHaveLength(1),
    )
    const root = container.querySelector<HTMLElement & { editor: Editor }>(
      '[data-flow-editor]',
    )
    if (!root) throw new Error('Page editor missing')
    const widget = root.querySelector(`[data-page-section="${checklist.id}"]`)
    expect(widget?.closest('[data-section-widget-frame]')).toHaveAttribute(
      'contenteditable',
      'false',
    )
    expect(
      [...root.querySelectorAll('[data-page-section]')].map((section) =>
        section.getAttribute('data-page-section'),
      ),
    ).toEqual(props.sections.map((section) => section.id))
    await waitFor(() =>
      expect(widget?.querySelector('.rich-text-content')).toHaveTextContent(
        'Original checklist label',
      ),
    )
    const before = root.editor.state.doc
    expect(before.child(1).toJSON()).toEqual({
      type: 'sectionWidget',
      attrs: { id: checklist.id, kind: 'checklist' },
    })

    await rerender({
      ...props,
      checklistItems: [{ ...item, label: '<p>Updated checklist label</p>' }],
    })
    await waitFor(() =>
      expect(widget?.querySelector('.rich-text-content')).toHaveTextContent(
        'Updated checklist label',
      ),
    )
    expect(root.editor.state.doc).toBe(before)

    root.editor.view.focus()
    await rerender({
      ...props,
      sections: [
        textA,
        checklist,
        emptyText,
        heading,
        { ...textB, value: '<p>Updated tail</p>' },
      ],
    })
    await waitFor(() =>
      expect(
        root.querySelector(`[data-page-section="${emptyText.id}"]`),
      ).not.toBeNull(),
    )
    expect(root.querySelector(`[data-page-section="${checklist.id}"]`)).toBe(
      widget,
    )
    expect(
      root.querySelector(`[data-page-section="${textB.id}"]`),
    ).toHaveTextContent('Updated tail')
  })

  // FR-EDITOR-001
  it('removes an empty text section on Backspace and keeps the caret above', async () => {
    const removed: string[] = []
    render(PageSectionsHarness, {
      sections: [textA, emptyText, textB],
      newSectionAfterKey: null,
      onRemoveEmptyTextSection: (id) => removed.push(id),
    })
    const editor = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-flow-editor]')
      if (!element) throw new Error('flow editor missing')
      return element
    })
    await waitFor(() => expect(editor.textContent).toContain('Last section'))

    editor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: { id: emptyText.id },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    await userEvent.keyboard('{Backspace}')

    await waitFor(() => expect(removed).toEqual([emptyText.id]))
    await waitFor(() =>
      expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(2),
    )
    expect(
      editor.querySelector(`[data-section-id="${emptyText.id}"]`),
    ).toBeNull()
    const selection = window.getSelection()
    const node = selection?.anchorNode
    const element =
      node instanceof Element ? node : (node?.parentElement ?? null)
    expect(
      element?.closest<HTMLElement>('[data-section-id]')?.dataset.sectionId,
    ).toBe(textA.id)
  })

  // FR-EDITOR-003
  it('keeps an empty first text section when Backspace has no section above', async () => {
    const removed: string[] = []
    render(PageSectionsHarness, {
      sections: [emptyText, textB],
      newSectionAfterKey: null,
      onRemoveEmptyTextSection: (id) => removed.push(id),
    })
    const editor = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-flow-editor]')
      if (!element) throw new Error('flow editor missing')
      return element
    })
    await waitFor(() => expect(editor.textContent).toContain('Last section'))

    editor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: { id: emptyText.id },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    await userEvent.keyboard('{Backspace}')
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(removed).toEqual([])
    expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(2)
  })

  // FR-SECTION-002, FR-DOC-010, FR-SYNC-008
  it('binds the live page body to one page-body fragment', async () => {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const user = { name: 'Alice', color: '#123456' }
    awareness.setLocalStateField('user', user)

    const { rerender } = render(PageSectionsHarness, {
      sections: [textA, heading, textB],
      newSectionAfterKey: null,
      collabDoc: doc,
      collaborationFor: (section: string) => ({
        doc,
        section,
        awareness,
        user,
      }),
    })

    const editor = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-flow-editor]')
      if (!element) throw new Error('flow editor missing')
      return element
    })
    expect(document.querySelectorAll('[data-flow-editor]')).toHaveLength(1)
    await waitFor(() => expect(editor.textContent).toContain('Before'))
    await waitFor(
      () =>
        expect(doc.getXmlFragment('page-body').toString()).toContain('Before'),
      { timeout: 2_000 },
    )
    expect([...doc.share.keys()]).toContain('page-body')
    expect([...doc.share.keys()]).not.toContain(textA.id)
    expect([...doc.share.keys()]).not.toContain(heading.id)

    const paragraph = editor.querySelector('p')
    if (!paragraph) throw new Error('paragraph missing')
    await userEvent.click(paragraph)
    await userEvent.keyboard('X')
    await waitFor(() =>
      expect(doc.getXmlFragment('page-body').toString()).toContain('X'),
    )

    await rerender({
      sections: [textA, emptyText, heading, textB],
      newSectionAfterKey: null,
      collabDoc: doc,
      collaborationFor: (section: string) => ({
        doc,
        section,
        awareness,
        user,
      }),
    })
    await waitFor(() =>
      expect(
        editor.querySelector(`[data-section-id="${emptyText.id}"]`),
      ).not.toBeNull(),
    )
    expect(editor.textContent).toContain('X')
    expect(doc.getXmlFragment('page-body').toString()).toContain('X')

    const replica = new Y.Doc()
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc))
    expect(replica.getXmlFragment('page-body').toString()).toContain('X')

    awareness.destroy()
    replica.destroy()
    doc.destroy()
  })
})
