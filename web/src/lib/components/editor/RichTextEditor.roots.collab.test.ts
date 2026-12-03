import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import RichTextEditor from './RichTextEditor.svelte'

/*
 * NFR-RELIABILITY-025: rich text lives in Yjs roots named `text:<section>`.
 * The server refuses an element or text put into any other root, so an editor
 * bound to an unprefixed root could not save anything.
 */

const user = { name: 'Alice', color: '#ff0000' }

/** The live XML elements and texts held directly by one root type. */
function sharedRichText(type: { _start: Y.Item | null }): unknown[] {
  const found: unknown[] = []
  for (let item = type._start; item !== null; item = item.right) {
    if (item.deleted || !(item.content instanceof Y.ContentType)) continue
    const child = item.content.type
    if (child instanceof Y.XmlElement || child instanceof Y.XmlText) {
      found.push(child)
    }
  }
  return found
}

describe('RichTextEditor rich-text roots', () => {
  // NFR-RELIABILITY-025
  it('binds the page body and a checklist label to text: roots', async () => {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const labelSection = 'checklist:0190a000-0000-7000-8000-000000000301'
    render(RichTextEditor, {
      value: '',
      ariaLabel: 'Page body',
      flowSections: [
        {
          id: '0190a000-0000-7000-8000-000000000302',
          type: 'text',
          value: '<p>Body text</p>',
        },
      ],
      collaboration: { doc, section: PAGE_BODY_ROOT, awareness, user },
      onFlowSectionsChange: () => {},
      onchange: () => {},
    })
    render(RichTextEditor, {
      value: '<p>Label</p>',
      ariaLabel: 'Item label',
      compact: true,
      inlineOnly: true,
      singleLine: true,
      nativeSelection: true,
      collaboration: { doc, section: labelSection, awareness, user },
      onchange: () => {},
    })
    const body = await screen.findByRole('textbox', { name: 'Page body' })
    const label = await screen.findByRole('textbox', { name: 'Item label' })
    await waitFor(
      () => {
        expect(body).toHaveTextContent('Body text')
        expect(label).toHaveTextContent('Label')
      },
      { timeout: 2000 },
    )

    await userEvent.click(label)
    await userEvent.keyboard('x')
    await userEvent.click(body)
    await userEvent.keyboard('y')
    await waitFor(() => {
      expect(
        doc.getXmlFragment(richTextRoot(labelSection)).toString(),
      ).toContain('x')
      expect(
        doc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT)).toString(),
      ).toContain('y')
    })

    expect(richTextRoot(PAGE_BODY_ROOT)).toBe('text:page-body')
    expect(richTextRoot(labelSection)).toBe(`text:${labelSection}`)
    expect(doc.share.get('text:page-body')).toBeInstanceOf(Y.XmlFragment)
    expect(doc.getXmlFragment('text:page-body').toString()).toContain(
      'Body text',
    )
    expect(doc.share.get(`text:${labelSection}`)).toBeInstanceOf(Y.XmlFragment)
    // No element or text sits in a root without the `text:` prefix.
    for (const [name, type] of doc.share) {
      if (name.startsWith('text:')) continue
      expect(type, name).not.toBeInstanceOf(Y.XmlFragment)
      expect(sharedRichText(type), name).toEqual([])
    }
  })
})
