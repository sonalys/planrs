import { render, screen, waitFor } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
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
      'flow:0190a000-0000-7000-8000-000000000101',
    )
    expect(fragment.length).toBeGreaterThan(0)
    expect(
      doc.getXmlFragment('0190a000-0000-7000-8000-000000000101').length,
    ).toBe(0)
  })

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
      expect(doc.getXmlFragment(section).toString()).toContain('Added section')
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
      expect(doc.getXmlFragment(section).toString()).not.toContain('Drop me')
      expect(window.getSelection()?.anchorNode?.textContent).toContain(
        'Keep me',
      )
    })
  })
})
