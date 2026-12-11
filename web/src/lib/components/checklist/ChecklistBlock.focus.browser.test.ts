import { render, waitFor } from '@testing-library/svelte'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { initWasm } from '@/lib/api/wasm'
import { LABELS_ROOT } from '@/lib/collab/entryLabels.svelte'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import { newDocumentId } from '@/lib/models/ids'
import {
  checklistDocument,
  checklistLabelProps,
  entryRow,
  fromPeer,
  labelsPage,
  labelsXml,
  ownUpdates,
} from '@/test/checklistLabels'
import ChecklistBlock from './ChecklistBlock.svelte'

/*
 * Requirements: Firefox focuses the checklist row itself while the pointer is
 * down over a label. That row focus must not paint the accent focus outline
 * around the entry.
 */

function item(label: string, key: string): ChecklistItemState {
  return {
    key,
    index: 0,
    indent: 0,
    targetId: newDocumentId(),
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
  return {
    container: result.container,
    editors: () =>
      [
        ...result.container.querySelectorAll<HTMLElement>(
          '.check-row .rich-text-content',
        ),
      ],
  }
}

describe('ChecklistBlock row focus', () => {
  // FR-CHECK-009
  it('draws no accent outline when a pointer focuses an entry', async () => {
    const { editors } = setup()
    await waitFor(() => expect(editors()).toHaveLength(2))
    const [first] = editors()
    if (!first) throw new Error('missing editor')
    const row = first.closest<HTMLElement>('.check-row')
    if (!row) throw new Error('row missing')

    // Firefox focuses the row itself while the pointer is down.
    row.focus()

    expect(getComputedStyle(row).outlineStyle).toBe('none')
  })

  // FR-CHECK-103
  it('indents and outdents with Alt+ArrowRight and Alt+ArrowLeft while keeping label focus and preventing browser navigation at indent 0', async () => {
    const items = [
      item('first checklist row', 'checklist:a'),
      item('second checklist row', 'checklist:b'),
    ]
    const onIndent = vi.fn((target: ChecklistItemState, direction: -1 | 1) => {
      const entry = items.find((candidate) => candidate.key === target.key)
      if (!entry) return
      entry.indent = Math.max(0, entry.indent + direction)
    })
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
      onIndent,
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
      ...result.container.querySelectorAll<HTMLElement>(
        '.check-row .rich-text-content',
      ),
    ]
    await waitFor(() => expect(editors()).toHaveLength(2))
    const second = editors()[1]
    if (!second) throw new Error('missing second editor')
    await userEvent.click(second)
    expect(second.contains(document.activeElement)).toBe(true)

    // Alt+ArrowLeft at indent 0 prevents browser Back navigation and leaves indent unchanged.
    const clampedEvents: KeyboardEvent[] = []
    const recordKeydown = (event: KeyboardEvent) => clampedEvents.push(event)
    window.addEventListener('keydown', recordKeydown)
    try {
      await userEvent.keyboard('{Alt>}{ArrowLeft}{/Alt}')
      expect(onIndent).not.toHaveBeenCalled()
      expect(second.contains(document.activeElement)).toBe(true)
      // Stopped at the checklist before bubbling to window.
      expect(
        clampedEvents.filter((event) => event.key === 'ArrowLeft'),
      ).toHaveLength(0)

      await userEvent.keyboard('{Alt>}{ArrowRight}{/Alt}')
      expect(onIndent).toHaveBeenCalledWith(items[1], 1)
      expect(items[1]?.indent).toBe(1)
      expect(second.contains(document.activeElement)).toBe(true)

      await userEvent.keyboard('{Alt>}{ArrowLeft}{/Alt}')
      expect(onIndent).toHaveBeenCalledWith(items[1], -1)
      expect(items[1]?.indent).toBe(0)
      expect(second.contains(document.activeElement)).toBe(true)
    } finally {
      window.removeEventListener('keydown', recordKeydown)
    }
  })
})

/*
 * DR-0068 5d-1, with the switch on: a label editor bound to its label in
 * `text:labels` writes each edit as it is typed and nothing on blur
 * (FR-CHECK-087), and closes, writing nothing, when another person removes
 * the label while it is being typed in (FR-CHECK-082).
 */
describe('a checklist label bound in text:labels', () => {
  beforeAll(async () => {
    await initWasm()
  })

  async function boundLabel(text: string) {
    const id = newDocumentId()
    const doc = labelsPage([[id, text]])
    const props = checklistLabelProps(doc, [entryRow(id, text)])
    const { container } = render(ChecklistBlock, props)
    const editor = await waitFor(() => {
      const found = container.querySelector<HTMLElement>('.rich-text-content')
      expect(found?.textContent).toBe(text)
      return found as HTMLElement
    })
    return { doc, props, editor }
  }

  // FR-CHECK-087
  it('writes typing into the label as it is typed, before any blur', async () => {
    const { doc, editor } = await boundLabel('Buy milk')

    await userEvent.click(editor)
    await userEvent.keyboard('{End}!')

    await waitFor(() => expect(labelsXml(doc)).toContain('Buy milk!'))
    expect(editor.contains(document.activeElement)).toBe(true)
    const typed = labelsXml(doc)
    editor.blur()
    expect(labelsXml(doc)).toBe(typed)
  })

  // FR-CHECK-082
  it('closes the editor of a label another person removes while it is typed in, and writes nothing into it', async () => {
    const { doc, editor } = await boundLabel('Buy milk')
    await userEvent.click(editor)
    await userEvent.keyboard('{End}x')
    await waitFor(() => expect(labelsXml(doc)).toContain('Buy milkx'))
    const updates = ownUpdates(doc)

    fromPeer(doc, (peer) => peer.getXmlFragment(LABELS_ROOT).delete(0, 1))

    await waitFor(() => expect(editor.isConnected).toBe(false))
    await userEvent.keyboard('more')
    expect(updates).toEqual([])
    expect(labelsXml(doc)).toBe('')
  })
})

describe('ChecklistBlock below-the-fold containment', () => {
  // FR-CHECK-098
  it('defers rendering only beyond row 40 while keeping off-screen entries keyboard reachable', async () => {
    const items = Array.from({ length: 45 }, (_, index) =>
      item(`Entry number ${index + 1}`, `checklist:row-${index}`),
    )
    const onFocusAdjacent = vi.fn(
      (current: ChecklistItemState, direction: -1 | 1) => {
        const index = items.findIndex((entry) => entry.key === current.key)
        const next = index + direction
        if (next < 0 || next >= items.length) return
        const target = result.container.querySelectorAll<HTMLElement>(
          '.check-row .rich-text-content',
        )[next]
        target?.focus()
      },
    )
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
      onFocusAdjacent,
      onDragStart: vi.fn(),
      onDragEnd: vi.fn(),
      onSlotDragOver: vi.fn(),
      onSlotDrop: vi.fn(),
      onReorderKeydown: vi.fn(),
    })

    const editors = () => [
      ...result.container.querySelectorAll<HTMLElement>(
        '.check-row .rich-text-content',
      ),
    ]
    await waitFor(() => expect(editors()).toHaveLength(45))

    // FR-EDITOR-068: zero idle toolbars mounted across all 45 rows.
    expect(document.querySelectorAll('.rich-text-toolbar')).toHaveLength(0)

    const rows = [
      ...result.container.querySelectorAll<HTMLElement>('.check-row'),
    ]
    expect(rows).toHaveLength(45)
    const row1 = rows[0]
    const row40 = rows[39]
    const row41 = rows[40]
    const row45 = rows[44]
    if (!row1 || !row40 || !row41 || !row45) {
      throw new Error('expected checklist rows missing')
    }
    expect(getComputedStyle(row1).contentVisibility).toBe('visible')
    expect(getComputedStyle(row40).contentVisibility).toBe('visible')
    expect(getComputedStyle(row41).contentVisibility).toBe('auto')
    expect(getComputedStyle(row45).contentVisibility).toBe('auto')
    expect(getComputedStyle(row45).containIntrinsicBlockSize).toContain('28px')

    // Keyboard ArrowDown crosses from row 40 into deferred row 41 and suspends
    // containment on `:focus-within`.
    const row40Editor = editors()[39]
    const row41Editor = editors()[40]
    if (!row40Editor || !row41Editor) throw new Error('boundary editors missing')
    row40Editor.focus()
    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() => expect(onFocusAdjacent).toHaveBeenCalledWith(items[39], 1))
    expect(document.activeElement).toBe(row41Editor)
    expect(getComputedStyle(row41).contentVisibility).toBe('visible')

    // Off-screen row 45 stays reachable and editable by keyboard.
    const row45Editor = editors()[44]
    if (!row45Editor) throw new Error('last editor missing')
    row45Editor.focus()
    expect(document.activeElement).toBe(row45Editor)
    expect(getComputedStyle(row45).contentVisibility).toBe('visible')
    expect(row45.getBoundingClientRect().height).toBeGreaterThan(0)
    await userEvent.keyboard('{End}!')
    await waitFor(() => expect(row45Editor.textContent).toContain('!'))
  })
})
