import { describe, expect, it, vi } from 'vitest'
import { documentId } from '@/lib/models/ids'
import type {
  ChecklistDraft,
  ChecklistItemState,
} from '@/lib/models/page/checklist'
import type { ChecklistRowState } from './checklistRowState.svelte'

const mountedStates = new Map<string, ChecklistRowState>()

vi.mock('./ChecklistRowContent.svelte', () => ({
  default: (anchor: unknown, props: { row: ChecklistRowState }) => {
    mountedStates.set(props.row.item.key, props.row)
    const target = anchor as Node | null
    if (target?.parentNode) {
      const content = document.createElement('div')
      content.className = 'rich-text-content'
      content.tabIndex = 0
      content.textContent = props.row.item.label
      target.parentNode.appendChild(content)
    }
    return {}
  },
}))

vi.mock('./ChecklistDraftContent.svelte', () => ({
  default: (anchor: unknown) => {
    const target = anchor as Node | null
    if (target?.parentNode) {
      const content = document.createElement('div')
      content.className = 'rich-text-content'
      target.parentNode.appendChild(content)
    }
    return {}
  },
}))

import { createChecklistDomPool } from './checklistDomPool'

function makeItem(
  index: number,
  overrides: Partial<ChecklistItemState> = {},
): ChecklistItemState {
  const suffix = String(index + 1).padStart(12, '0')
  return {
    key: `row-${index}`,
    index,
    indent: 0,
    targetId: documentId(`0190a000-0000-7000-8000-${suffix}`),
    mapping: { label: 'label', done: 'checked' },
    values: { label: `Item ${index}`, checked: false },
    labelIsProperty: true,
    label: `Item ${index}`,
    done: false,
    loaded: true,
    status: 'live',
    ...overrides,
  }
}

function makePool() {
  mountedStates.clear()
  const onToggle = vi.fn()
  const onIndent = vi.fn()
  const onRemove = vi.fn()
  const onReorderKeydown = vi.fn()
  const onDraftBackspace = vi.fn()
  const pool = createChecklistDomPool({
    rowConfig: {
      labelName: 'Task',
      collaborationFor: () => null,
      linkOptions: [],
      currentUser: null,
      users: [],
      resolveReferenceValue: async () => '',
      resolveReferencePropertyValue: async () => '',
      openDocumentReference: () => {},
      openUser: () => {},
      loadReferenceTarget: async () => ({ properties: [], sections: [] }),
    },
    canWriteSource: () => true,
    onToggle,
    onIndent,
    onRemove,
    onEnterItem: vi.fn(),
    onDraftEnter: vi.fn(),
    onDraftLabel: vi.fn(),
    onDraftBlur: vi.fn(),
    onDraftNavigate: vi.fn(),
    onDraftIndent: vi.fn(),
    onBackspaceEmptyItem: vi.fn(),
    onDraftBackspace,
    onReferencesChange: vi.fn(),
    onPasteEntries: vi.fn(),
    onFocusAdjacent: vi.fn(),
    onDragStart: vi.fn(),
    onDragEnd: vi.fn(),
    onSlotDragOver: vi.fn(),
    onSlotDrop: vi.fn(),
    onReorderKeydown,
    onRegisterSelectionHandle: vi.fn(),
  })
  return { pool, onToggle, onIndent, onRemove, onReorderKeydown, onDraftBackspace }
}

function snapshotOf(
  items: ChecklistItemState[],
  draft: ChecklistDraft | null = null,
) {
  return {
    items,
    draft,
    labelName: 'Task',
    canWriteSource: true,
    itemCanWrite: () => true,
    remoteSelections: {},
    referenceValues: {},
    dragKey: null,
    drop: null,
    dropActive: false,
    reorderable: true,
  }
}

describe('checklistDomPool', () => {
  it('enforces MAX_WARM_ROWS LRU eviction while protecting the currently focused row', () => {
    const root = document.createElement('div')
    document.body.append(root)
    const { pool } = makePool()
    const items = [0, 1, 2, 3, 4].map((index) => makeItem(index))
    pool.reconcile(root, snapshotOf(items))

    pool.setActiveRow('row-0')
    pool.setActiveRow('row-1')
    pool.setActiveRow('row-2')
    expect(mountedStates.get('row-0')?.active).toBe(true)
    expect(mountedStates.get('row-1')?.active).toBe(true)
    expect(mountedStates.get('row-2')?.active).toBe(true)

    const row0El = root.querySelector<HTMLElement>(
      '[data-checklist-key="row-0"] .rich-text-content',
    )
    if (!row0El) throw new Error('expected row-0 content element')
    row0El.focus()
    expect(document.activeElement).toBe(row0El)

    pool.setActiveRow('row-3')
    expect(mountedStates.get('row-0')?.active).toBe(true)
    expect(mountedStates.get('row-1')?.active).toBe(false)
    expect(mountedStates.get('row-2')?.active).toBe(true)
    expect(mountedStates.get('row-3')?.active).toBe(true)

    row0El.blur()
    pool.setActiveRow('row-2')
    pool.setActiveRow('row-4')
    expect(mountedStates.get('row-0')?.active).toBe(false)
    expect(mountedStates.get('row-2')?.active).toBe(true)
    expect(mountedStates.get('row-3')?.active).toBe(true)
    expect(mountedStates.get('row-4')?.active).toBe(true)

    pool.destroyRows()
  })

  it('tracks remoteActiveSections across mounted rows', () => {
    const root = document.createElement('div')
    document.body.append(root)
    const { pool } = makePool()
    const items = [makeItem(0), makeItem(1)]
    pool.reconcile(root, snapshotOf(items))

    pool.setRemoteActiveSections(new Set([`checklist:${items[1].targetId}`]))
    expect(mountedStates.get('row-0')?.remoteActive).toBe(false)
    expect(mountedStates.get('row-1')?.remoteActive).toBe(true)

    pool.setRemoteActiveSections(new Set())
    expect(mountedStates.get('row-1')?.remoteActive).toBe(false)
    pool.destroyRows()
  })

  it('reconciles add, reorder, remove, draft placement after nested subtree, and destroyRows', () => {
    const root = document.createElement('div')
    document.body.append(root)
    const { pool } = makePool()
    const a = makeItem(0, { indent: 0 })
    const aChild = makeItem(1, { indent: 1 })
    const b = makeItem(2, { indent: 0 })

    const draft: ChecklistDraft = {
      key: 'draft-1',
      afterTargetId: a.targetId,
      indent: 1,
      label: '',
      creating: false,
      sectionId: 'checklist-1',
    }

    pool.reconcile(root, snapshotOf([a, aChild, b], draft))
    const keysWithDraft = Array.from(
      root.querySelectorAll<HTMLLIElement>(':scope > ul > li'),
    )
      .filter((el) => el.classList.contains('check-row'))
      .map((el) =>
        el.classList.contains('checklist-draft')
          ? 'draft'
          : el.dataset.checklistKey,
      )
    expect(keysWithDraft).toEqual(['row-0', 'row-1', 'draft', 'row-2'])

    pool.syncDraftIndent(2)
    expect(pool.getDraftElement()?.dataset.indent).toBe('2')

    const row0Before = root.querySelector('[data-checklist-key="row-0"]')
    const row2Before = root.querySelector('[data-checklist-key="row-2"]')
    pool.reconcile(root, snapshotOf([b, a], null))
    const keysReordered = Array.from(
      root.querySelectorAll<HTMLLIElement>('.check-row'),
    ).map((el) => el.dataset.checklistKey)
    expect(keysReordered).toEqual(['row-2', 'row-0'])
    expect(root.querySelector('[data-checklist-key="row-0"]')).toBe(row0Before)
    expect(root.querySelector('[data-checklist-key="row-2"]')).toBe(row2Before)
    expect(pool.getDraftElement()).toBeNull()

    pool.destroyRows()
    expect(root.querySelectorAll('.check-row')).toHaveLength(0)
  })

  it('skips Tab indentation while a reference picker is open inside a checklist row', () => {
    const root = document.createElement('div')
    document.body.append(root)
    const { pool, onIndent } = makePool()
    pool.reconcile(root, snapshotOf([makeItem(0), makeItem(1)]))

    const row = root.querySelector<HTMLLIElement>(
      '[data-checklist-key="row-1"]',
    )
    const editor = row?.querySelector<HTMLElement>('.rich-text-content')
    if (!row || !editor) throw new Error('row editor missing')
    const wrapper = document.createElement('div')
    wrapper.className = 'rich-text-editor'
    editor.replaceWith(wrapper)
    wrapper.append(editor)

    const picker = document.createElement('div')
    picker.className = 'reference-picker'
    row.append(picker)

    const tabWithPicker = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(tabWithPicker, 'target', { value: editor })
    pool.handleChecklistKeydown(tabWithPicker)
    expect(onIndent).not.toHaveBeenCalled()
    expect(tabWithPicker.defaultPrevented).toBe(false)

    picker.remove()
    const tabWithoutPicker = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(tabWithoutPicker, 'target', { value: editor })
    pool.handleChecklistKeydown(tabWithoutPicker)
    expect(onIndent).toHaveBeenCalledWith(expect.objectContaining({ key: 'row-1' }), 1)
    expect(tabWithoutPicker.defaultPrevented).toBe(true)

    pool.destroyRows()
    root.remove()
  })

  it('undoes creating an empty draft on Ctrl+Z and leaves non-empty drafts to the editor', () => {
    const root = document.createElement('div')
    document.body.append(root)
    const { pool, onDraftBackspace } = makePool()
    const first = makeItem(0)
    const emptyDraft: ChecklistDraft = {
      key: 'draft-empty',
      afterTargetId: first.targetId,
      indent: 0,
      label: '',
      creating: false,
      sectionId: 'checklist-1',
    }
    pool.reconcile(root, snapshotOf([first], emptyDraft))
    const draftRow = pool.getDraftElement()
    const editor = draftRow?.querySelector<HTMLElement>('.check-label-editor')
    if (!draftRow || !editor) throw new Error('draft missing')

    const undoEmpty = new KeyboardEvent('keydown', {
      key: 'z',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(undoEmpty, 'target', { value: editor })
    pool.handleChecklistKeydown(undoEmpty)
    expect(onDraftBackspace).toHaveBeenCalledTimes(1)
    expect(undoEmpty.defaultPrevented).toBe(true)

    pool.reconcile(
      root,
      snapshotOf([first], { ...emptyDraft, label: '<p>typed</p>' }),
    )
    const undoTyped = new KeyboardEvent('keydown', {
      key: 'z',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(undoTyped, 'target', { value: editor })
    pool.handleChecklistKeydown(undoTyped)
    expect(onDraftBackspace).toHaveBeenCalledTimes(1)
    expect(undoTyped.defaultPrevented).toBe(false)

    pool.destroyRows()
    root.remove()
  })
})
