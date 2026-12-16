import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  initWasm,
  WasmCrdtDocument,
  WasmYrsDoc,
} from '@/lib/api/wasm'
import {
  clearNotices,
  noticesState,
  showError,
} from '@/lib/app/core/notices.svelte'
import { Awareness } from '@/lib/collab/collabAwareness'
import {
  applyRemoteCrdtUpdate,
  onCrdtLocalUpdate,
} from '@/lib/collab/crdtBus'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import RichTextEditor from './RichTextEditor.svelte'

const SECTION = '0190a000-0000-7000-8000-000000000401'
const NOTICE =
  'This page was edited with a newer version of the app. Reload to update.'
const NOTE =
  'Read only: edited with a newer version of the app. Reload to update.'

function stateVector(doc: WasmCrdtDocument): Uint8Array {
  const replica = WasmYrsDoc.fromState(doc.encodeState())
  const vector = replica.encodeStateVector()
  replica.free()
  return vector
}

function seedPage(doc: WasmCrdtDocument, unknown: boolean): void {
  const content: unknown[] = [
    {
      type: 'section',
      attrs: { id: SECTION, kind: 'text' },
      content: [
        {
          type: 'p',
          content: [{ type: 'text', text: 'Known text ' }],
        },
        ...(unknown
          ? [
              {
                type: 'p',
                content: [
                  { type: 'text', text: 'Plain, then ' },
                  {
                    type: 'text',
                    text: 'in a future mark',
                    marks: [{ type: 'futureMark', attrs: { tone: 'gold' } }],
                  },
                ],
              },
            ]
          : []),
      ],
    },
    ...(unknown
      ? [
          {
            type: 'futureBlock',
            attrs: { id: '0190a000-0000-7000-8000-000000000402' },
            content: [{ type: 'text', text: 'Future content' }],
          },
        ]
      : []),
  ]
  doc.writeRootPmDocJson(
    richTextRoot(PAGE_BODY_ROOT),
    JSON.stringify({ type: 'doc', content }),
  )
}

const reported = { blocked: 0, blurs: 0, changes: 0 }

function mountPage(doc: WasmCrdtDocument) {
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

async function waitUntil(assertion: () => void): Promise<void> {
  let lastError: unknown
  for (let step = 0; step < 60; step += 1) {
    try {
      assertion()
      return
    } catch (error) {
      lastError = error
    }
    await vi.advanceTimersByTimeAsync(10)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw lastError
}

const settle = async () => {
  await vi.advanceTimersByTimeAsync(500)
  await new Promise<void>((resolve) => setImmediate(resolve))
}

function raisedNotices() {
  return noticesState.notices.filter((notice) => notice.message === NOTICE)
}

describe('RichTextEditor with text from a newer schema', () => {
  beforeAll(() => initWasm())

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    clearNotices()
    Object.assign(reported, { blocked: 0, blurs: 0, changes: 0 })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('leaves an unknown node and mark in place and accepts no edit', async () => {
    const user = userEvent.setup({
      advanceTimers: (ms) => vi.advanceTimersByTime(ms),
    })
    const doc = new WasmCrdtDocument()
    seedPage(doc, true)
    const content = doc.rootRawXmlTreeJson(richTextRoot(PAGE_BODY_ROOT))
    const vector = stateVector(doc)
    const updates: Uint8Array[] = []
    onCrdtLocalUpdate(doc, (update) => updates.push(update))

    const { rerender } = mountPage(doc)
    let body!: HTMLElement
    await waitUntil(() => {
      body = screen.getByRole('textbox', { name: 'Page body' })
      expect(body).toHaveTextContent('Known text')
      expect(body).toHaveAttribute('contenteditable', 'false')
    })
    expect(screen.getByText(NOTE)).toBeInTheDocument()
    expect(body).toHaveAccessibleDescription(NOTE)

    await settle()
    await rerender({ readOnly: true })
    await rerender({ readOnly: false })
    await settle()
    expect(body).toHaveAttribute('contenteditable', 'false')
    await user.click(body)
    await user.keyboard('x')
    body.focus()
    body.blur()
    await user.keyboard('{Control>}z{/Control}')
    await settle()
    expect(reported).toEqual({ blocked: 1, blurs: 0, changes: 0 })

    expect(updates).toEqual([])
    expect(stateVector(doc)).toEqual(vector)
    expect(doc.rootRawXmlTreeJson(richTextRoot(PAGE_BODY_ROOT))).toBe(content)
    expect(content).toContain('"tag":"futureBlock"')
    expect(content).toContain('"futureMark":{"tone":"gold"}')
    expect(raisedNotices()).toHaveLength(1)
    expect(raisedNotices()[0]?.count).toBe(1)
    doc.free()
  })
  it('blocks when a later update brings what the schema cannot represent', async () => {
    const user = userEvent.setup({
      advanceTimers: (ms) => vi.advanceTimersByTime(ms),
    })
    const doc = new WasmCrdtDocument()
    seedPage(doc, false)
    mountPage(doc)
    let body!: HTMLElement
    await waitUntil(() => {
      body = screen.getByRole('textbox', { name: 'Page body' })
      expect(body).toHaveAttribute('contenteditable', 'true')
    })
    await settle()

    const local: Uint8Array[] = []
    onCrdtLocalUpdate(doc, (update) => local.push(update))
    const remote = new WasmCrdtDocument()
    remote.loadSnapshot(doc.encodeState())
    const remoteBridge = remote.createEditorBridge(
      richTextRoot(PAGE_BODY_ROOT),
      false,
    )
    const update = remoteBridge.setElementAttr(
      [0, 0],
      'futureIndent',
      JSON.stringify('2'),
    )
    applyRemoteCrdtUpdate(doc, update)

    await waitUntil(() =>
      expect(body).toHaveAttribute('contenteditable', 'false'),
    )
    expect(screen.getByText(NOTE)).toBeInTheDocument()
    await user.click(body)
    await user.keyboard('x')
    await settle()

    expect(local).toEqual([])
    expect(stateVector(doc)).toEqual(stateVector(remote))
    expect(doc.rootRawXmlTreeJson(richTextRoot(PAGE_BODY_ROOT))).toBe(
      remote.rootRawXmlTreeJson(richTextRoot(PAGE_BODY_ROOT)),
    )
    expect(doc.rootRawXmlTreeJson(richTextRoot(PAGE_BODY_ROOT))).toContain(
      '"futureIndent":"2"',
    )
    expect(raisedNotices()).toHaveLength(1)
    remoteBridge.free()
    remote.free()
    doc.free()
  })
  it('mounts editable without a notice when the schema knows the text', async () => {
    const doc = new WasmCrdtDocument()
    seedPage(doc, false)
    mountPage(doc)
    let body!: HTMLElement
    await waitUntil(() => {
      body = screen.getByRole('textbox', { name: 'Page body' })
      expect(body).toHaveTextContent('Known text')
      expect(body).toHaveAttribute('contenteditable', 'true')
    })
    await settle()
    expect(screen.queryByText(NOTE)).toBeNull()
    expect(body).not.toHaveAttribute('aria-describedby')
    expect(raisedNotices()).toHaveLength(0)
    doc.free()
  })
})
