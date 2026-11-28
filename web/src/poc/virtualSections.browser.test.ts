import { afterEach, describe, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import {
  createVirtualSectionEditor,
  sectionIdAt,
  serializeVirtualSections,
} from '@/poc/virtualSections'

/*
 * POC A: one editor, virtual sections. Proves that a single ProseMirror
 * contenteditable can select across section boundaries and references while
 * still persisting each section as its own HTML string.
 */

const referenceId = '0190a000-0000-7000-8000-000000000099'

const content = {
  type: 'doc',
  content: [
    {
      type: 'section',
      attrs: { id: 's1', kind: 'text' },
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Before ' },
            {
              type: 'documentReference',
              attrs: { docId: referenceId, label: 'Reference Label' },
            },
            { type: 'text', text: ' after' },
          ],
        },
      ],
    },
    {
      type: 'section',
      attrs: { id: 's2', kind: 'heading' },
      content: [
        {
          type: 'heading',
          attrs: { level: 2 },
          content: [{ type: 'text', text: 'Neighbor heading text' }],
        },
      ],
    },
  ],
}

let host: HTMLElement | null = null

afterEach(() => {
  host?.remove()
  host = null
  window.getSelection()?.removeAllRanges()
})

describe('virtual sections POC', () => {
  it('selects across virtual sections and references', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    const editor = createVirtualSectionEditor(host, content)
    await new Promise((resolve) => setTimeout(resolve, 50))

    const first = host.querySelector<HTMLElement>('[data-section-id="s1"]')
    const second = host.querySelector<HTMLElement>('[data-section-id="s2"]')
    if (!first || !second) throw new Error('sections missing')

    await userEvent.pointer([
      { target: first, coords: { x: 3, y: 8 }, keys: '[MouseLeft>]' },
      { target: second, coords: { x: 300, y: 8 } },
      { keys: '[/MouseLeft]' },
    ])

    const selected = window.getSelection()?.toString() ?? ''
    expect(selected).toContain('Reference Label')
    expect(selected).toContain('Neighbor heading text')

    const { from, to } = editor.state.selection
    expect(sectionIdAt(editor.state.doc, from)).toBe('s1')
    expect(sectionIdAt(editor.state.doc, to)).toBe('s2')
  })

  it('serializes one section per virtual block', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    const editor = createVirtualSectionEditor(host, content)
    await new Promise((resolve) => setTimeout(resolve, 50))

    const sections = serializeVirtualSections(editor)
    expect(sections.map((section) => section.id)).toEqual(['s1', 's2'])
    expect(sections[0]?.html).toContain('data-doc-ref')
    expect(sections[0]?.html).toContain('Reference Label')
    expect(sections[1]?.html).toContain('Neighbor heading text')
    expect(sections[1]?.html).toContain('<h2')
  })

  it('adds a virtual section without creating another contenteditable root', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    const editor = createVirtualSectionEditor(host, content)
    await new Promise((resolve) => setTimeout(resolve, 50))

    editor.commands.insertContentAt(editor.state.doc.content.size, {
      type: 'section',
      attrs: { id: 's3', kind: 'text' },
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'New' }] }],
    })

    expect(host.querySelectorAll('.ProseMirror')).toHaveLength(1)
    const sections = serializeVirtualSections(editor)
    expect(sections.map((section) => section.id)).toEqual(['s1', 's2', 's3'])
  })
})
