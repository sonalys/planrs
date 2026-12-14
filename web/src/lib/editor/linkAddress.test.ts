import { Editor } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import { render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import ViewTextContent from '@/lib/components/page/ViewTextContent.svelte'
import { editorSchemaExtensions } from './editorSchema'

const UNSAFE = [
  'javascript:alert(1)',
  ' JaVaScRiPt:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
]

function live(href: string | null): boolean {
  return href !== null && /^\s*(javascript|data|vbscript):/i.test(href)
}

const editors: Editor[] = []

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy()
})

function stored(href: string): Y.XmlFragment {
  const unit = new Y.Doc().getXmlFragment('text:value')
  const paragraph = new Y.XmlElement('p')
  unit.push([paragraph])
  const text = new Y.XmlText()
  paragraph.push([text])
  text.insert(0, 'click', { link: { href, title: null } })
  return unit
}

describe("a stored link to a script's address (DR-0068 5d-2)", () => {
  it('is never drawn live by the editor, nor in the HTML it hands on', () => {
    for (const href of UNSAFE) {
      const editor = new Editor({
        element: document.body.appendChild(document.createElement('div')),
        extensions: [
          ...editorSchemaExtensions({ heading: true, undoRedo: false }),
          Collaboration.configure({ fragment: stored(href) }),
        ],
      })
      editors.push(editor)
      const anchors = [...editor.view.dom.querySelectorAll('a')]
      expect(anchors.length, href).toBe(1)
      for (const anchor of anchors)
        expect(live(anchor.getAttribute('href')), href).toBe(false)
      const host = document.createElement('div')
      host.innerHTML = editor.getHTML()
      for (const anchor of host.querySelectorAll('a')) {
        expect(live(anchor.getAttribute('href')), href).toBe(false)
      }
    }
  })

  it('is never drawn live by a read-only view of the text', async () => {
    for (const href of UNSAFE) {
      const view = render(ViewTextContent, {
        content: {
          kind: 'text',
          doc: {
            type: 'doc',
            content: [
              {
                type: 'p',
                content: [
                  {
                    type: 'text',
                    text: 'click',
                    marks: [{ type: 'link', attrs: { href, title: null } }],
                  },
                ],
              },
            ],
          },
        },
      })
      const editor = await screen.findByRole(
        'textbox',
        { name: 'Viewed text' },
        { timeout: 10_000 },
      )
      await waitFor(() =>
        expect(editor.querySelector('a'), href).not.toBeNull(),
      )
      for (const anchor of editor.querySelectorAll('a')) {
        expect(live(anchor.getAttribute('href')), href).toBe(false)
      }
      view.unmount()
    }
  }, 20_000)
})
