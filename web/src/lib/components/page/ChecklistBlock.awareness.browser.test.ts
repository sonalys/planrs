import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import type {
  AwarenessBlockSelection,
  AwarenessTextSelectionPart,
} from '@/lib/collab/awareness'
import { activeSelectionReport } from '@/lib/collab/textSelectionState'
import type { ChecklistItemState } from '@/lib/models/checklist'
import { documentId } from '@/lib/models/ids'
import { REDACTED_REFERENCE } from '@/lib/models/references'
import ChecklistBlock from './ChecklistBlock.svelte'

/*
 * Requirements: a reader without label write access can select a checklist
 * label, and that caret or selection must reach the awareness relay under the
 * same section key as a writer's editor. Opaque labels publish offsets only;
 * a redacted label never draws another client's range.
 */

const firstItem = '0190a000-0000-7000-8000-000000000b01'

function item(targetId: string, label: string): ChecklistItemState {
  return {
    key: `checklist:${targetId}`,
    index: 0,
    indent: 0,
    targetId: documentId(targetId),
    mapping: { label: 'title', done: 'done' },
    values: {},
    labelIsProperty: false,
    label: `<p>${label}</p>`,
    done: false,
    loaded: true,
    status: 'live',
  }
}

function remoteSelection(
  targetId: string,
  options: Partial<AwarenessTextSelectionPart> = {},
): Record<string, AwarenessBlockSelection[]> {
  return {
    [`checklist:${targetId}`]: [
      {
        clientId: 7,
        name: 'Alice',
        color: '#123456',
        ranges: [
          {
            block: `checklist:${targetId}`,
            kind: 'text',
            anchor: 0,
            head: 5,
            text: '',
            prefix: '',
            suffix: '',
            ...options,
          },
        ],
        references: [],
      },
    ],
  }
}

function setup(options: {
  items?: ChecklistItemState[]
  canWriteSource?: boolean
  itemCanWrite?: boolean
  remoteSelections?: Record<string, AwarenessBlockSelection[]>
}) {
  return render(ChecklistBlock, {
    items: options.items ?? [item(firstItem, 'alpha beta gamma')],
    draft: null,
    supported: true,
    labelName: 'Label',
    editor: null,
    dragKey: null,
    drop: null,
    dropActive: false,
    canWriteSource: () => options.canWriteSource ?? false,
    itemCanWrite: () => options.itemCanWrite ?? false,
    onPasteEntries: () => {},
    onIndent: () => {},
    collaborationFor: () => null,
    remoteSelections: options.remoteSelections ?? {},
    linkOptions: [],
    currentUser: null,
    users: [],
    referenceValues: {},
    resolveReferenceValue: async () => '',
    resolveReferencePropertyValue: async () => '',
    openDocumentReference: () => {},
    openUser: () => {},
    loadReferenceTarget: async () => ({
      properties: [],
      sections: [],
    }),
    onToggle: () => {},
    onSaveLabel: () => {},
    onEdit: () => {},
    onRemove: () => {},
    onEnterItem: () => {},
    onDraftEnter: () => {},
    onDraftLabel: () => {},
    onDraftBlur: () => {},
    onDraftIndent: () => {},
    onDraftNavigate: () => {},
    onReferencesChange: () => {},
    onFocusAdjacent: () => {},
    onDragStart: () => {},
    onDragEnd: () => {},
    onSlotDragOver: () => {},
    onSlotDrop: () => {},
    onReorderKeydown: () => {},
    editorPanel: undefined as never,
  })
}

async function labelText(): Promise<Text> {
  const editor = await waitFor(() => {
    const element = document.querySelector<HTMLElement>(
      '.check-label-editor .rich-text-content',
    )
    if (!element) throw new Error('label missing')
    return element
  })
  const text = editor.querySelector('p')?.firstChild
  if (!(text instanceof Text)) throw new Error('label text missing')
  return text
}

describe('checklist label awareness', () => {
  // FR-PRESENCE-003
  it('publishes offsets for a reader selection in a plain label', async () => {
    setup({ canWriteSource: false, itemCanWrite: false })
    const text = await labelText()
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 5)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    const part = activeSelectionReport()?.parts[0]

    expect(part).toMatchObject({
      block: `checklist:${firstItem}`,
      kind: 'text',
      anchor: 0,
      head: 5,
    })
    // The label can belong to a source page the receiver sees as redacted.
    if (part?.kind === 'text') {
      expect(part.text).toBe('')
      expect(part.prefix).toBe('')
      expect(part.suffix).toBe('')
    }
  })

  // FR-PRESENCE-003
  it('publishes a reader caret in a plain label', async () => {
    setup({ canWriteSource: false, itemCanWrite: false })
    const text = await labelText()
    const range = document.createRange()
    range.setStart(text, 4)
    range.collapse(true)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    expect(activeSelectionReport()?.parts[0]).toMatchObject({
      block: `checklist:${firstItem}`,
      kind: 'text',
      anchor: 4,
      head: 4,
    })
  })

  // FR-PRESENCE-007
  it('draws a remote range on a readable label', async () => {
    setup({
      items: [item(firstItem, 'alpha beta gamma')],
      remoteSelections: remoteSelection(firstItem),
    })

    await waitFor(() => {
      expect(
        document.querySelector('.remote-selection-label'),
      ).not.toBeNull()
    })
    expect(document.querySelector('.remote-selection-label')?.textContent).toBe(
      'Alice',
    )
  })

  // FR-PRESENCE-007
  it('does not draw a remote range on a redacted label', async () => {
    setup({
      items: [{ ...item(firstItem, ''), label: REDACTED_REFERENCE }],
      remoteSelections: remoteSelection(firstItem),
    })

    await waitFor(() => {
      expect(document.querySelector('.redacted-checklist-label')).not.toBeNull()
    })
    expect(document.querySelector('.remote-selection-label')).toBeNull()
  })
})
