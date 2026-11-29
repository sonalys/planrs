import { render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { installCaretActivationGuard } from '@/lib/collab/caretActivation'
import RichTextEditor from './RichTextEditor.svelte'

/*
 * Requirements: a touch swipe across an editor must not publish a remote caret,
 * while a deliberate tap publishes one and keeps it after the editor loses
 * focus. FR-PRESENCE-004, FR-PRESENCE-005.
 */

const section = 'flow:0190a000-0000-7000-8000-000000000101'
const cursorField = `cursor:${section}`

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

function renderCollaborativeEditor() {
  const doc = new Y.Doc()
  const awareness = new Awareness(doc)
  const result = render(RichTextEditor, {
    value: '',
    flowSections: [
      {
        id: '0190a000-0000-7000-8000-000000000101',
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
      move(20, 120)
      release(20, 120)

      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(awareness.getLocalState()?.[cursorField] ?? null).toBeNull()
    } finally {
      cleanup()
    }
  })

  // FR-PRESENCE-004, FR-PRESENCE-005
  it('keeps a tapped caret after the editor loses focus', async () => {
    const { editor, awareness, cleanup } = renderCollaborativeEditor()
    stopGuard = installCaretActivationGuard()
    try {
      await waitFor(() => expect(editor).toHaveTextContent('Selectable text'))

      press(20, 20)
      editor.focus()
      placeCaret(editor, 3)
      release(20, 20)

      await waitFor(() =>
        expect(awareness.getLocalState()?.[cursorField]).toBeTruthy(),
      )
      const published = awareness.getLocalState()?.[cursorField]

      // Moving the caret must publish a different relative position.
      placeCaret(editor, 8)
      await waitFor(() =>
        expect(awareness.getLocalState()?.[cursorField]).not.toEqual(published),
      )
      const moved = awareness.getLocalState()?.[cursorField]

      // The awareness protocol renews idle local state; the caret rides along.
      awareness.setLocalState(awareness.getLocalState())
      await Promise.resolve()
      expect(awareness.getLocalState()?.[cursorField]).toEqual(moved)

      editor.blur()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(awareness.getLocalState()?.[cursorField]).toEqual(moved)
    } finally {
      cleanup()
    }
  })
})
