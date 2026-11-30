import { render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import {
  SELECTION_FIELD,
  type AwarenessSelectionReport,
} from '@/lib/collab/awareness'
import {
  caretPublishingAllowed,
  installCaretActivationGuard,
} from '@/lib/collab/caretActivation'
import { buildSelectionReport } from '@/lib/collab/selectionReport'
import RichTextEditor from './RichTextEditor.svelte'

/*
 * Requirements: an editor contributes its own block part to the app's single
 * selection report. A touch swipe must not publish one, a deliberate tap keeps
 * it after blur, and the part carries the editor-owned relative-position
 * payload. FR-PRESENCE-004, FR-PRESENCE-005, FR-PRESENCE-011.
 */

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

/**
 * Stand in for the app publisher: the app is the only awareness writer, and
 * the touch activation guard is applied at that boundary.
 */
function publish(awareness: Awareness): void {
  if (!caretPublishingAllowed()) return
  const report = buildSelectionReport(window.getSelection())
  if (report) awareness.setLocalStateField(SELECTION_FIELD, report)
}

function renderCollaborativeEditor() {
  const doc = new Y.Doc()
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
    editor,
    awareness,
    cleanup: () => {
      result.unmount()
      doc.destroy()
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
  // FR-PRESENCE-004
  it('does not publish a caret while a touch gesture scrolls', async () => {
    const { editor, awareness, cleanup } = renderCollaborativeEditor()
    stopGuard = installCaretActivationGuard()
    try {
      await waitFor(() => expect(editor).toHaveTextContent('Selectable text'))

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

  // FR-PRESENCE-004, FR-PRESENCE-005, FR-PRESENCE-011
  it('keeps a tapped editor caret after the editor loses focus', async () => {
    const { editor, awareness, cleanup } = renderCollaborativeEditor()
    stopGuard = installCaretActivationGuard()
    try {
      await waitFor(() => expect(editor).toHaveTextContent('Selectable text'))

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

      // Moving the caret must publish a different part payload.
      placeCaret(editor, 8)
      publish(awareness)
      await waitFor(() =>
        expect(awareness.getLocalState()?.[SELECTION_FIELD]).not.toEqual(
          published,
        ),
      )
      const moved = awareness.getLocalState()?.[SELECTION_FIELD]

      // The awareness protocol renews idle local state; the report rides along.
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
