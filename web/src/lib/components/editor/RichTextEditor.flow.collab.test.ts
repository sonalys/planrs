import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import type { Snippet } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import RichTextEditor from './RichTextEditor.svelte'

/*
 * Requirements: a flow run uses one collaborative fragment. Existing section
 * HTML seeds that fragment once, and the editor renders the seeded virtual
 * sections without falling back to per-section fragments.
 */

describe('RichTextEditor flow collaboration', () => {
  it('seeds one run fragment from the per-section values', async () => {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    render(RichTextEditor, {
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000101',
          type: 'text',
          value: '<p>Seeded text</p>',
        },
        {
          id: '0190a000-0000-7000-8000-000000000102',
          type: 'heading',
          value: 'Seeded heading',
          level: 2,
        },
      ],
      collaboration: {
        doc,
        section: 'flow:0190a000-0000-7000-8000-000000000101',
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(
      () => {
        expect(editor).toHaveTextContent('Seeded text')
        expect(editor).toHaveTextContent('Seeded heading')
      },
      { timeout: 2000 },
    )
    const fragment = doc.getXmlFragment(
      richTextRoot('flow:0190a000-0000-7000-8000-000000000101'),
    )
    expect(fragment.length).toBeGreaterThan(0)
    expect(
      doc.getXmlFragment(richTextRoot('0190a000-0000-7000-8000-000000000101')).length,
    ).toBe(0)
  })

  // FR-EDITOR-042
  it('keeps the seeded content when undo is pressed on a page just opened', async () => {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000111'
    render(RichTextEditor, {
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000111',
          type: 'text',
          value: '<p>Seeded text</p>',
        },
      ],
      collaboration: {
        doc,
        section,
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('Seeded text'), {
      timeout: 2000,
    })

    editor.focus()
    await userEvent.keyboard('{Control>}z{/Control}')
    // Give a wrong undo of the seed time to reach the editor.
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(editor).toHaveTextContent('Seeded text')
    expect(doc.getXmlFragment(richTextRoot(section)).length).toBeGreaterThan(0)
  })

  // FR-EDITOR-016
  it('seeds a page containing an opaque widget section', async () => {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const section = PAGE_BODY_ROOT
    render(RichTextEditor, {
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000111',
          type: 'text',
          value: '<p>Before the widget</p>',
        },
        {
          id: '0190a000-0000-7000-8000-000000000112',
          type: 'widget',
          widget: 'checklist',
        },
      ],
      collaboration: {
        doc,
        section,
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      sectionContext: {
        widget: (() => {}) as unknown as Snippet<[string]>,
        dropzone: (() => {}) as unknown as Snippet<[number]>,
        draft: (() => {}) as unknown as Snippet<[string]>,
        caret: (() => {}) as unknown as Snippet<[string]>,
        indexOf: () => 0,
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('Before the widget'), {
      timeout: 2000,
    })
    await waitFor(() => {
      expect(doc.getXmlFragment(richTextRoot(section)).toString().toLowerCase()).toContain(
        '<widget',
      )
    })
  })

  // A page opened on a document already holding its sections: the binding
  // renders them over the editor's first, empty document and keeps its
  // cursor, which can then land outside any text (here, in the widget that
  // starts the page). The patched binding moves it to the nearest text
  // position, so ProseMirror has nothing to warn about
  // (web/patches/@tiptap%2Fy-tiptap@3.3.1.patch).
  it('opens a page whose sections are stored, starting with a widget, without a selection warning', async () => {
    const doc = new Y.Doc()
    const section = PAGE_BODY_ROOT
    const props = () => ({
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000121',
          type: 'widget' as const,
          widget: 'checklist',
        },
        {
          id: '0190a000-0000-7000-8000-000000000122',
          type: 'text' as const,
          value: '<p>After the widget</p>',
        },
      ],
      collaboration: {
        doc,
        section,
        awareness: new Awareness(doc),
        user: { name: 'Alice', color: '#ff0000' },
      },
      sectionContext: {
        widget: (() => {}) as unknown as Snippet<[string]>,
        dropzone: (() => {}) as unknown as Snippet<[number]>,
        draft: (() => {}) as unknown as Snippet<[string]>,
        caret: (() => {}) as unknown as Snippet<[string]>,
        indexOf: () => 0,
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const seeded = render(RichTextEditor, props())
    await waitFor(
      () => expect(doc.getXmlFragment(richTextRoot(section)).length).toBeGreaterThan(0),
      { timeout: 2000 },
    )
    seeded.unmount()

    const warn = vi.spyOn(console, 'warn')
    try {
      render(RichTextEditor, props())
      const editor = await screen.findByRole('textbox', { name: 'Rich text' })
      await waitFor(() => expect(editor).toHaveTextContent('After the widget'), {
        timeout: 2000,
      })
      const warned = warn.mock.calls.filter((call) =>
        String(call[0]).includes('TextSelection endpoint'),
      )
      expect(warned).toEqual([])
    } finally {
      warn.mockRestore()
    }
  })

  // FR-EDITOR-014 (heading persistence)
  it('keeps a native heading stored in a text section', async () => {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000103'
    render(RichTextEditor, {
      value: '',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000103',
          type: 'text',
          value: '<h1>Stored heading</h1>',
        },
      ],
      collaboration: {
        doc,
        section,
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(
      () =>
        expect(editor.querySelector('h1')?.textContent).toBe('Stored heading'),
      { timeout: 2000 },
    )
    expect(doc.getXmlFragment(richTextRoot(section)).toString()).toContain(
      '<h level="1">Stored heading</h>',
    )
  })

  // FR-EDITOR-017: a one-section page must still accept an app-driven addition.
  it('writes an App-driven section insertion back into the run fragment', async () => {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000301'
    const base = [
      {
        id: '0190a000-0000-7000-8000-000000000301',
        type: 'text' as const,
        value: '<p>First section</p>',
      },
    ]
    const rendered = render(RichTextEditor, {
      value: '',
      flowSections: base,
      collaboration: {
        doc,
        section,
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('First section'), {
      timeout: 2000,
    })

    await rendered.rerender({
      value: '',
      flowSections: [
        ...base,
        {
          id: '0190a000-0000-7000-8000-000000000302',
          type: 'text' as const,
          value: '<p>Added section</p>',
        },
      ],
      collaboration: {
        doc,
        section,
        awareness,
        user: { name: 'Alice', color: '#ff0000' },
      },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })

    await waitFor(() => {
      expect(editor).toHaveTextContent('Added section')
      expect(doc.getXmlFragment(richTextRoot(section)).toString()).toContain('Added section')
    })
  })

  it('prunes a section the app removed without losing the caret', async () => {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000401'
    const keep = {
      id: '0190a000-0000-7000-8000-000000000401',
      type: 'text' as const,
      value: '<p>Keep me</p>',
    }
    const drop = {
      id: '0190a000-0000-7000-8000-000000000402',
      type: 'text' as const,
      value: '<p>Drop me</p>',
    }
    const collaboration = {
      doc,
      section,
      awareness,
      user: { name: 'Alice', color: '#ff0000' },
    }
    const rendered = render(RichTextEditor, {
      value: '',
      flowSections: [keep, drop],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('Drop me'), {
      timeout: 2000,
    })

    editor.dispatchEvent(
      new CustomEvent('planrs-focus-section', {
        bubbles: true,
        detail: { id: keep.id, atEnd: true },
      }),
    )
    await waitFor(() =>
      expect(window.getSelection()?.anchorNode?.textContent).toContain(
        'Keep me',
      ),
    )

    await rendered.rerender({
      value: '',
      flowSections: [keep],
      flowRevision: 1,
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })

    await waitFor(() => {
      expect(editor).not.toHaveTextContent('Drop me')
      expect(doc.getXmlFragment(richTextRoot(section)).toString()).not.toContain('Drop me')
      expect(window.getSelection()?.anchorNode?.textContent).toContain(
        'Keep me',
      )
    })
  })

  it('drops an empty virtual section without waiting for a revision', async () => {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000501'
    const keep = {
      id: '0190a000-0000-7000-8000-000000000501',
      type: 'text' as const,
      value: '<p>Keep me</p>',
    }
    const empty = {
      id: '0190a000-0000-7000-8000-000000000502',
      type: 'text' as const,
      value: '',
    }
    const tail = {
      id: '0190a000-0000-7000-8000-000000000503',
      type: 'text' as const,
      value: '<p>Tail section</p>',
    }
    const collaboration = {
      doc,
      section,
      awareness,
      user: { name: 'Alice', color: '#ff0000' },
    }
    const rendered = render(RichTextEditor, {
      value: '',
      flowSections: [keep, empty, tail],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('Tail section'), {
      timeout: 2000,
    })
    expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(3)

    await rendered.rerender({
      value: '',
      flowSections: [keep, tail],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })

    await waitFor(() => {
      expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(2)
      expect(doc.getXmlFragment(richTextRoot(section)).toString()).not.toContain(empty.id)
      expect(doc.getXmlFragment(richTextRoot(section)).toString()).toContain(tail.id)
    })
  })

  it('keeps an unknown non-empty section until the app is authoritative', async () => {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000601'
    const keep = {
      id: '0190a000-0000-7000-8000-000000000601',
      type: 'text' as const,
      value: '<p>Keep me</p>',
    }
    const remote = {
      id: '0190a000-0000-7000-8000-000000000602',
      type: 'text' as const,
      value: '<p>Remote insertion</p>',
    }
    const tail = {
      id: '0190a000-0000-7000-8000-000000000603',
      type: 'text' as const,
      value: '<p>Tail section</p>',
    }
    const collaboration = {
      doc,
      section,
      awareness,
      user: { name: 'Alice', color: '#ff0000' },
    }
    const rendered = render(RichTextEditor, {
      value: '',
      flowSections: [keep, remote, tail],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('Remote insertion'), {
      timeout: 2000,
    })

    await rendered.rerender({
      value: '',
      flowSections: [keep, tail],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })

    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(editor).toHaveTextContent('Remote insertion')
    expect(doc.getXmlFragment(richTextRoot(section)).toString()).toContain(remote.id)
  })

  it('does not resurrect a pruned empty section on undo', async () => {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const section = 'flow:0190a000-0000-7000-8000-000000000611'
    const keep = {
      id: '0190a000-0000-7000-8000-000000000611',
      type: 'text' as const,
      value: '<p>Keep me</p>',
    }
    const empty = {
      id: '0190a000-0000-7000-8000-000000000612',
      type: 'text' as const,
      value: '',
    }
    const tail = {
      id: '0190a000-0000-7000-8000-000000000613',
      type: 'text' as const,
      value: '<p>Tail section</p>',
    }
    const collaboration = {
      doc,
      section,
      awareness,
      user: { name: 'Alice', color: '#ff0000' },
    }
    const rendered = render(RichTextEditor, {
      value: '',
      flowSections: [keep, empty, tail],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Rich text' })
    await waitFor(() => expect(editor).toHaveTextContent('Tail section'), {
      timeout: 2000,
    })

    // Keep the seed outside the typing undo item: Yjs groups changes made
    // within its capture timeout into one stack entry.
    await new Promise((resolve) => setTimeout(resolve, 600))
    await userEvent.click(editor)
    await userEvent.keyboard('x')
    await waitFor(() => expect(editor.textContent).toContain('x'))

    await rendered.rerender({
      value: '',
      flowSections: [keep, tail],
      collaboration,
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    await waitFor(() =>
      expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(2),
    )

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(editor.textContent).not.toContain('x'))
    expect(editor.querySelectorAll('[data-section-id]')).toHaveLength(2)
    expect(editor).toHaveTextContent('Keep me')
    expect(doc.getXmlFragment(richTextRoot(section)).toString()).not.toContain(empty.id)
  })
})
