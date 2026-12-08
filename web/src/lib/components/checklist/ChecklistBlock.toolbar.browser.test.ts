import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import { newDocumentId } from '@/lib/models/ids'
import ChecklistBlock from './ChecklistBlock.svelte'
import { checklistDocument } from '@/test/checklistLabels'

/*
 * Requirements: each rich text editor owns a floating formatting toolbar, but
 * a page must show at most one of them. Selecting in one checklist entry while
 * the selection bridge keeps focus outside the previous entry must not leave
 * the previous entry's toolbar on screen.
 */

function item(label: string, key: string): ChecklistItemState {
  const targetId = newDocumentId()
  return {
    key,
    index: 0,
    indent: 0,
    targetId,
    mapping: { label: 'label', done: 'done' },
    labelIsProperty: false,
    label,
    done: false,
    loaded: true,
    status: 'live',
  }
}

function setup() {
  const items = [
    item('alpha beta gamma', 'checklist:a'),
    item('second entry text', 'checklist:b'),
  ]
  const result = render(ChecklistBlock, {
    items,
    draft: null,
    supported: true,
    labelName: 'Checklist item',
    dragKey: null,
    drop: null,
    dropActive: false,
    canWriteSource: () => true,
    itemCanWrite: () => true,
    collaborationFor: checklistDocument(items).collaborationFor,
    remoteSelections: {},
    linkOptions: [],
    currentUser: null,
    users: [],
    referenceValues: {},
    resolveReferenceValue: async () => '',
    resolveReferencePropertyValue: async () => '',
    openDocumentReference: vi.fn(),
    openUser: vi.fn(),
    loadReferenceTarget: async () => ({ properties: [], sections: [] }),
    onToggle: vi.fn(),
    onIndent: vi.fn(),
    onRemove: vi.fn(),
    onEnterItem: vi.fn(),
    onDraftEnter: vi.fn(),
    onDraftLabel: vi.fn(),
    onDraftBlur: vi.fn(),
    onDraftNavigate: vi.fn(),
    onDraftIndent: vi.fn(),
    onReferencesChange: vi.fn(),
    onPasteEntries: vi.fn(),
    onFocusAdjacent: vi.fn(),
    onDragStart: vi.fn(),
    onDragEnd: vi.fn(),
    onSlotDragOver: vi.fn(),
    onSlotDrop: vi.fn(),
    onReorderKeydown: vi.fn(),
  })
  const editors = () => [
    ...result.container.querySelectorAll<HTMLElement>('.rich-text-content'),
  ]
  return { editors }
}

function attachedToolbars(): HTMLElement[] {
  return [
    ...document.querySelectorAll<HTMLElement>('.rich-text-toolbar'),
  ].filter((toolbar) => toolbar.parentElement === document.body)
}

function selectWithin(editor: HTMLElement): void {
  const node = editor.querySelector('p')?.firstChild
  if (!node) throw new Error('label text missing')
  const range = document.createRange()
  range.setStart(node, 0)
  range.setEnd(node, 5)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  document.dispatchEvent(new Event('selectionchange'))
}

function pointer(type: 'pointerdown' | 'pointerup', target: Element): void {
  target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1 }),
  )
}

describe('ChecklistBlock rich text toolbar', () => {
  // FR-EDITOR-004
  it('keeps one toolbar while selecting in different entries', async () => {
    const { editors } = setup()
    await waitFor(() => expect(editors()).toHaveLength(2))
    const [first, second] = editors()
    if (!first || !second) throw new Error('missing editors')

    selectWithin(first)
    pointer('pointerdown', first)
    pointer('pointerup', document.body)
    await waitFor(() => expect(attachedToolbars()).toHaveLength(1))

    selectWithin(second)
    pointer('pointerdown', second)
    pointer('pointerup', document.body)
    await waitFor(() => expect(attachedToolbars()).toHaveLength(1))
  })

  // FR-EDITOR-005
  it('closes the toolbar when the pointer presses outside it', async () => {
    const { editors } = setup()
    await waitFor(() => expect(editors()).toHaveLength(2))
    const [first] = editors()
    if (!first) throw new Error('missing editor')
    const outside = document.createElement('button')
    outside.type = 'button'
    outside.textContent = 'Elsewhere'
    document.body.append(outside)

    selectWithin(first)
    pointer('pointerdown', first)
    pointer('pointerup', document.body)
    await waitFor(() => expect(attachedToolbars()).toHaveLength(1))

    pointer('pointerdown', outside)
    pointer('pointerup', outside)
    await waitFor(() => expect(attachedToolbars()).toHaveLength(0))
    outside.remove()
  })
  // FR-EDITOR-011
  // Firefox extends a double click in a label's empty tail to the whole label,
  // so that gesture never creates an empty selection there.
  it.skipIf(navigator.userAgent.includes('Firefox'))(
    'does not show a toolbar for an empty label selection',
    async () => {
      const { editors } = setup()
      await waitFor(() => expect(editors()).toHaveLength(2))
      for (const toolbar of attachedToolbars()) toolbar.remove()
      const [first] = editors()
      const paragraph = first?.querySelector('p')
      if (!paragraph) throw new Error('missing label paragraph')
      const rect = paragraph.getBoundingClientRect()

      await userEvent.dblClick(paragraph, {
        position: { x: rect.width - 8, y: rect.height / 2 },
      })

      await waitFor(() => expect(attachedToolbars()).toHaveLength(0))
    },
  )
})
