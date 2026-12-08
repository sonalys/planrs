import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import {
  clearNotices,
  noticesState,
  showError,
} from '@/lib/app/core/notices.svelte'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import RichTextEditor from './RichTextEditor.svelte'

/*
 * FR-EDITOR-048: when a document holds rich text the editor's schema cannot
 * represent, the editor leaves the document unchanged, stops accepting edits
 * to that text, and tells the member to reload to update the app.
 */

const SECTION = '0190a000-0000-7000-8000-000000000401'
const NOTICE =
  'This page was edited with a newer version of the app. Reload to update.'
const NOTE =
  'Read only: edited with a newer version of the app. Reload to update.'

/** The page body as a newer build could have written it. */
function seedPage(doc: Y.Doc, unknown: boolean): Y.XmlFragment {
  const fragment = doc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT))
  doc.transact(() => {
    const section = new Y.XmlElement('section')
    const paragraph = new Y.XmlElement('p')
    const text = new Y.XmlText()
    fragment.insert(0, [section])
    section.setAttribute('id', SECTION)
    section.setAttribute('kind', 'text')
    section.insert(0, [paragraph])
    paragraph.insert(0, [text])
    text.insert(0, 'Known text ')
    if (!unknown) return
    // (2) a text with a mark this schema does not know. The binding cannot
    // show any of that text, so it is a paragraph of its own here.
    const marked = new Y.XmlElement('p')
    const markedText = new Y.XmlText()
    section.insert(1, [marked])
    marked.insert(0, [markedText])
    markedText.insert(0, 'Plain, then ')
    markedText.insert(markedText.length, 'in a future mark', {
      futureMark: { tone: 'gold' },
    })
    // (1) an element whose name this schema does not know
    const block = new Y.XmlElement('futureBlock')
    fragment.insert(1, [block])
    block.setAttribute('id', '0190a000-0000-7000-8000-000000000402')
    const blockText = new Y.XmlText()
    block.insert(0, [blockText])
    blockText.insert(0, 'Future content')
  })
  return fragment
}

/** What the editor reported to its owner. */
const reported = { blocked: 0, blurs: 0, changes: 0 }

function mountPage(doc: Y.Doc) {
  return render(RichTextEditor, {
    value: '',
    ariaLabel: 'Page body',
    readOnly: false,
    flowSections: [{ id: SECTION, type: 'text', value: '<p>Known text</p>' }],
    collaboration: {
      doc,
      section: PAGE_BODY_ROOT,
      awareness: new Awareness(doc),
      user: { name: 'Alice', color: '#ff0000' },
      onSchemaBlocked: () => {
        reported.blocked += 1
      },
    },
    onFlowSectionsChange: () => {
      reported.changes += 1
    },
    onFlowBlur: () => {
      reported.blurs += 1
    },
    onError: showError,
    onchange: () => {},
  })
}

/** Past the 350 ms the editor waits before it fills an empty fragment. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 500))

function raisedNotices() {
  return noticesState.notices.filter((notice) => notice.message === NOTICE)
}

describe('RichTextEditor with text from a newer schema', () => {
  beforeEach(() => {
    clearNotices()
    Object.assign(reported, { blocked: 0, blurs: 0, changes: 0 })
  })

  // FR-EDITOR-048
  it('leaves an unknown node and mark in place and accepts no edit', async () => {
    const doc = new Y.Doc()
    const fragment = seedPage(doc, true)
    const content = fragment.toString()
    const vector = Y.encodeStateVector(doc)
    const updates: Uint8Array[] = []
    doc.on('update', (update: Uint8Array) => updates.push(update))

    const { rerender } = mountPage(doc)
    const body = await screen.findByRole('textbox', { name: 'Page body' })
    await waitFor(() => {
      expect(body).toHaveTextContent('Known text')
      expect(body).toHaveAttribute('contenteditable', 'false')
    })
    // The lasting note, tied to the editor: the notice closes by itself.
    expect(screen.getByText(NOTE)).toBeInTheDocument()
    expect(body).toHaveAccessibleDescription(NOTE)

    await settle()
    await rerender({ readOnly: true })
    await rerender({ readOnly: false })
    await settle()
    expect(body).toHaveAttribute('contenteditable', 'false')
    await userEvent.click(body)
    await userEvent.keyboard('x')
    // Leaving the editor reports nothing: its owner would save or remove
    // blocks from the part of the text this build shows. Nor does undo
    // write past the editor.
    body.focus()
    body.blur()
    await userEvent.keyboard('{Control>}z{/Control}')
    await settle()
    expect(reported).toEqual({ blocked: 1, blurs: 0, changes: 0 })

    expect(updates).toEqual([])
    expect(Y.encodeStateVector(doc)).toEqual(vector)
    expect(fragment.toString()).toBe(content)
    expect((fragment.get(1) as Y.XmlElement).nodeName).toBe('futureBlock')
    expect(fragment.toString()).toContain('<futureMark tone="gold">')
    expect(raisedNotices()).toHaveLength(1)
    expect(raisedNotices()[0]?.count).toBe(1)
  })

  // FR-EDITOR-048
  it('blocks when a later update brings what the schema cannot represent', async () => {
    const doc = new Y.Doc()
    const fragment = seedPage(doc, false)
    mountPage(doc)
    const body = await screen.findByRole('textbox', { name: 'Page body' })
    await waitFor(() => expect(body).toHaveAttribute('contenteditable', 'true'))
    await settle()

    const local: Uint8Array[] = []
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== 'remote') local.push(update)
    })
    // A newer build adds an attribute this schema does not know to a known
    // paragraph: ProseMirror would drop it without a word.
    const remote = new Y.Doc()
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc))
    const remoteFragment = remote.getXmlFragment(richTextRoot(PAGE_BODY_ROOT))
    const paragraph = (remoteFragment.get(0) as Y.XmlElement).get(
      0,
    ) as Y.XmlElement
    paragraph.setAttribute('futureIndent', '2')
    Y.applyUpdate(
      doc,
      Y.encodeStateAsUpdate(remote, Y.encodeStateVector(doc)),
      'remote',
    )

    await waitFor(() =>
      expect(body).toHaveAttribute('contenteditable', 'false'),
    )
    expect(screen.getByText(NOTE)).toBeInTheDocument()
    await userEvent.click(body)
    await userEvent.keyboard('x')
    await settle()

    expect(local).toEqual([])
    expect(Y.encodeStateVector(doc)).toEqual(Y.encodeStateVector(remote))
    expect(fragment.toString()).toBe(remoteFragment.toString())
    expect(fragment.toString()).toContain('futureIndent="2"')
    expect(raisedNotices()).toHaveLength(1)
  })

  // FR-EDITOR-048: the control case.
  it('mounts editable without a notice when the schema knows the text', async () => {
    const doc = new Y.Doc()
    seedPage(doc, false)
    mountPage(doc)
    const body = await screen.findByRole('textbox', { name: 'Page body' })
    await waitFor(() => {
      expect(body).toHaveTextContent('Known text')
      expect(body).toHaveAttribute('contenteditable', 'true')
    })
    await settle()
    expect(screen.queryByText(NOTE)).toBeNull()
    expect(body).not.toHaveAttribute('aria-describedby')
    expect(raisedNotices()).toHaveLength(0)
  })
})
