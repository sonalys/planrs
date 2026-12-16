import { render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import ViewTextContent from '@/lib/components/page/ViewTextContent.svelte'
import { createEditorPlugins, createEditorSchema } from './editorSchema'
import { PmEditor as Editor } from './pmEditor'
import { createYrsCollaborationPlugins } from './yrsEditorBinding'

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
const docs: WasmCrdtDocument[] = []

beforeAll(() => initWasm())

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy()
  for (const doc of docs.splice(0)) doc.free()
})

function stored(href: string): WasmCrdtDocument {
  const doc = new WasmCrdtDocument()
  docs.push(doc)
  doc.writeRootPmDocJson(
    'text:value',
    JSON.stringify({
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
    }),
  )
  return doc
}

describe("a stored link to a script's address (DR-0068 5d-2)", () => {
  it('is never drawn live by the editor, nor in the HTML it hands on', () => {
    for (const href of UNSAFE) {
      const doc = stored(href)
      const bridge = doc.createEditorBridge('text:value', false)
      const schema = createEditorSchema({ heading: true })
      const editor = new Editor({
        element: document.body.appendChild(document.createElement('div')),
        schema,
        plugins: [
          ...createEditorPlugins(schema, { undoRedo: false }),
          ...createYrsCollaborationPlugins({
            doc,
            bridge,
            ownsBridge: true,
          }),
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
