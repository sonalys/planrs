import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import type { ChecklistItemState } from '@/lib/models/checklist'
import { newDocumentId } from '@/lib/models/ids'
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
  const result = render(ChecklistBlock, {
    items: [
      item('alpha beta gamma', 'checklist:a'),
      item('second entry text', 'checklist:b'),
    ],
    draft: null,
    supported: true,
    labelName: 'Checklist item',
    editor: null,
    dragKey: null,
    drop: null,
    dropActive: false,
    canWriteSource: () => true,
    itemCanWrite: () => true,
    collaborationFor: () => null,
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
    onSaveLabel: vi.fn(),
    onEdit: vi.fn(),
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
    editorPanel: vi.fn(),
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
})
