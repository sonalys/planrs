import { render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import { WasmCrdtDocument } from '@/lib/api/wasm'
import { Awareness } from '@/lib/collab/collabAwareness'
import { disposeCrdtChannel } from '@/lib/collab/crdtBus'
import {
  SELECTION_FIELD,
  type AwarenessSelectionReport,
} from '@/lib/collab/awareness'
import {
  caretPublishingAllowed,
  installCaretActivationGuard,
} from '@/lib/collab/caretActivation'
import { buildSelectionReport } from '@/lib/collab/selectionReport'
import { richTextRoot } from '@/lib/collab/pageBody'
import RichTextEditor from './RichTextEditor.svelte'

const section = 'flow:0190a000-0000-7000-8000-000000000101'
const block = '0190a000-0000-7000-8000-000000000101'

function pointerEvent(type: string, x: number, y: number): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerType: 'touch',
    pointerId: 1,
    clientX: x,
    clientY: y,
  })
}

function press(x: number, y: number): void {
  document.dispatchEvent(pointerEvent('pointerdown', x, y))
}

function move(x: number, y: number): void {
  document.dispatchEvent(pointerEvent('pointermove', x, y))
}

function release(x: number, y: number): void {
  document.dispatchEvent(pointerEvent('pointerup', x, y))
}

function publish(awareness: Awareness): void {
  if (!caretPublishingAllowed()) return
  const report = buildSelectionReport(window.getSelection())
  if (report) awareness.setLocalStateField(SELECTION_FIELD, report)
}

function renderCollaborativeEditor() {
  const doc = new WasmCrdtDocument()
  const awareness = new Awareness(doc)
  const result = render(RichTextEditor, {
    value: '',
    flowSections: [
      {
        id: block,
        type: 'text',
        value: '<p>Selectable text</p>',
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
  const editor = result.container.querySelector<HTMLElement>(
    '[role="textbox"][aria-label="Rich text"]',
  )
  if (!editor) throw new Error('editor missing')
  return {
    doc,
    editor,
    awareness,
    cleanup: () => {
      result.unmount()
      awareness.destroy()
      disposeCrdtChannel(doc)
      doc.free()
    },
  }
}

function placeCaret(editor: HTMLElement, offset: number): void {
  const text = editor.querySelector('p')?.firstChild
  if (!text) throw new Error('editor text missing')
  const range = document.createRange()
  range.setStart(text, offset)
  range.collapse(true)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  document.dispatchEvent(new Event('selectionchange'))
}

let stopGuard: (() => void) | null = null

afterEach(() => {
  stopGuard?.()
  stopGuard = null
  window.getSelection()?.removeAllRanges()
})

describe('RichTextEditor caret awareness on touch', () => {
  it('does not publish a caret while a touch gesture scrolls', async () => {
    const { doc, editor, awareness, cleanup } = renderCollaborativeEditor()
    stopGuard = installCaretActivationGuard()
    try {
      await waitFor(
        () => {
          expect(editor).toHaveTextContent('Selectable text')
          expect(doc.rootHasContent(richTextRoot(section))).toBe(true)
        },
        { timeout: 2000 },
      )

      press(20, 20)
      editor.focus()
      placeCaret(editor, 3)
      publish(awareness)
      move(20, 120)
      release(20, 120)
      publish(awareness)

      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(awareness.getLocalState()?.[SELECTION_FIELD] ?? null).toBeNull()
    } finally {
      cleanup()
    }
  })
  it('keeps a tapped editor caret after the editor loses focus', async () => {
    const { doc, editor, awareness, cleanup } = renderCollaborativeEditor()
    stopGuard = installCaretActivationGuard()
    try {
      await waitFor(
        () => {
          expect(editor).toHaveTextContent('Selectable text')
          expect(doc.rootHasContent(richTextRoot(section))).toBe(true)
        },
        { timeout: 2000 },
      )

      press(20, 20)
      editor.focus()
      placeCaret(editor, 3)
      release(20, 20)
      publish(awareness)

      await waitFor(() =>
        expect(awareness.getLocalState()?.[SELECTION_FIELD]).toBeTruthy(),
      )
      const published = awareness.getLocalState()?.[
        SELECTION_FIELD
      ] as AwarenessSelectionReport
      expect(published.parts[0]).toMatchObject({
        block,
        kind: 'text',
        payload: { scope: section },
      })
      const payload = published.parts[0]?.payload
      expect(payload?.anchor).toBeTruthy()
      expect(payload?.head).toBeTruthy()
      placeCaret(editor, 8)
      publish(awareness)
      await waitFor(() =>
        expect(awareness.getLocalState()?.[SELECTION_FIELD]).not.toEqual(
          published,
        ),
      )
      const moved = awareness.getLocalState()?.[SELECTION_FIELD]
      awareness.setLocalState(awareness.getLocalState())
      await Promise.resolve()
      expect(awareness.getLocalState()?.[SELECTION_FIELD]).toEqual(moved)

      editor.blur()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(awareness.getLocalState()?.[SELECTION_FIELD]).toEqual(moved)
    } finally {
      cleanup()
    }
  })
})
