import { render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { initWasm, setLabelsInRootForTests } from '@/lib/api/wasm'
import { LABELS_ROOT } from '@/lib/collab/entryLabels.svelte'
import type { ChecklistItemState } from '@/lib/models/checklist'
import { newDocumentId } from '@/lib/models/ids'
import {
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
  const result = render(ChecklistBlock, {
    items: [
      item('alpha beta gamma', 'checklist:a'),
      item('second entry text', 'checklist:b'),
    ],
    draft: null,
    supported: true,
    labelName: 'Checklist item',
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

  afterEach(() => {
    setLabelsInRootForTests(null)
  })

  async function boundLabel(text: string) {
    setLabelsInRootForTests(true)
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
    const { doc, props, editor } = await boundLabel('Buy milk')

    await userEvent.click(editor)
    await userEvent.keyboard('{End}!')

    await waitFor(() => expect(labelsXml(doc)).toContain('Buy milk!'))
    expect(editor.contains(document.activeElement)).toBe(true)
    editor.blur()
    expect(props.onSaveLabel).not.toHaveBeenCalled()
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
