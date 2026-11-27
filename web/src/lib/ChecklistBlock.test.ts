import { fireEvent, render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import ChecklistBlock from './ChecklistBlock.svelte'
import type { AwarenessSelection } from './awareness'
import type { ChecklistDraft, ChecklistItemState } from './checklist'
import { newDocumentId } from './ids'
import { REDACTED_REASON, REDACTED_REFERENCE } from './references'

function item(
  overrides: Partial<ChecklistItemState> = {},
): ChecklistItemState {
  const targetId = newDocumentId()
  return {
    key: `checklist:${targetId}`,
    index: 0,
    targetId,
    mapping: { label: 'label', done: 'done' },
    labelIsProperty: false,
    label: 'Write tests',
    done: false,
    loaded: false,
    status: 'live',
    ...overrides,
  }
}

function setup(
  options: {
    items?: ChecklistItemState[]
    draft?: ChecklistDraft | null
    supported?: boolean
    canWriteSource?: boolean
    itemCanWrite?: boolean
    remoteSelections?: Record<string, AwarenessSelection[]>
  } = {},
) {
  const items = options.items ?? [item()]
  const onToggle = vi.fn()
  const onSaveLabel = vi.fn()
  const onEdit = vi.fn()
  const onRemove = vi.fn()
  const onAdd = vi.fn()
  const onOpenNewEntry = vi.fn()
  const onEnterItem = vi.fn()
  const onDraftEnter = vi.fn()
  const onDraftBlur = vi.fn()
  const onHandleKeydown = vi.fn()
  const editorPanel = vi.fn()

  render(ChecklistBlock, {
    items,
    draft: options.draft ?? null,
    supported: options.supported ?? true,
    labelName: 'Checklist item',
    editor: null,
    dragKey: null,
    drop: null,
    canWriteSource: () => options.canWriteSource ?? true,
    itemCanWrite: () => options.itemCanWrite ?? true,
    collaborationFor: () => null,
    remoteSelections: options.remoteSelections ?? {},
    linkOptions: [],
    currentUser: null,
    users: [],
    referenceValues: {},
    resolveReferenceValue: async () => '',
    resolveReferencePropertyValue: async () => '',
    openDocumentReference: vi.fn(),
    openUser: vi.fn(),
    loadReferenceTarget: async () => ({ properties: [], sections: [] }),
    onToggle,
    onSaveLabel,
    onEdit,
    onRemove,
    onAdd,
    onOpenNewEntry,
    onEnterItem,
    onDraftEnter,
    onDraftLabel: vi.fn(),
    onDraftBlur,
    onReferencesChange: vi.fn(),
    onFocusAdjacent: vi.fn(),
    onDragStart: vi.fn(),
    onDragEnd: vi.fn(),
    onDragOver: vi.fn(),
    onDrop: vi.fn(),
    onHandleKeydown,
    editorPanel,
  })

  return {
    items,
    onToggle,
    onSaveLabel,
    onEdit,
    onRemove,
    onAdd,
    onOpenNewEntry,
    onEnterItem,
    onDraftEnter,
    onDraftBlur,
    onHandleKeydown,
    editorPanel,
  }
}

describe('ChecklistBlock', () => {
  it('mounts a range overlay for linked property labels', () => {
    const linked = item({ labelIsProperty: true })
    setup({
      items: [linked],
      remoteSelections: {
        [`checklist:${linked.targetId}`]: [
          {
            clientId: 7,
            name: 'Alice',
            color: '#123456',
            anchor: 0,
            head: 4,
            text: '',
            prefix: '',
            suffix: '',
          },
        ],
      },
    })

    expect(
      document.querySelector('.check-label-editor .remote-selection-rects'),
    ).toBeInTheDocument()
  })

  it('renders items with their checked state and plain-text labels', () => {
    const items = [
      item({ label: 'First task', done: false }),
      item({ label: '<p>Second task</p>', done: true }),
    ]
    setup({ items })

    expect(
      screen.getByRole('checkbox', { name: 'Mark First task complete' }),
    ).not.toBeChecked()
    expect(
      screen.getByRole('checkbox', { name: 'Mark Second task complete' }),
    ).toBeChecked()
  })

  it('toggles an item through its checkbox', async () => {
    const { items, onToggle } = setup()
    await userEvent.click(
      screen.getByRole('checkbox', { name: 'Mark Write tests complete' }),
    )
    expect(onToggle).toHaveBeenCalledOnce()
    expect(onToggle).toHaveBeenCalledWith(items[0])
  })

  it('opens the entry editor and removes a row', async () => {
    const { items, onEdit, onRemove } = setup()

    await userEvent.click(screen.getByRole('button', { name: 'Edit entry' }))
    expect(onEdit).toHaveBeenCalledWith(items[0])

    await userEvent.click(
      screen.getByRole('button', { name: 'Remove checklist item' }),
    )
    expect(onRemove).toHaveBeenCalledWith(items[0])
  })

  it('adds blank and existing-page entries', async () => {
    const { onAdd, onOpenNewEntry } = setup()

    await userEvent.click(screen.getByRole('button', { name: '+ Add' }))
    expect(onAdd).toHaveBeenCalledOnce()

    await userEvent.click(
      screen.getByRole('button', { name: 'Add from an existing page' }),
    )
    expect(onOpenNewEntry).toHaveBeenCalledOnce()
  })

  it('submits the label on blur and adds the next entry on Enter', async () => {
    const { items, onEnterItem, onSaveLabel } = setup({
      items: [item({ loaded: true })],
    })
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })

    await userEvent.click(editor)
    await userEvent.keyboard('{Enter}')

    await vi.waitFor(() => expect(onSaveLabel).toHaveBeenCalled())
    expect(onSaveLabel.mock.calls.at(-1)?.[0]).toBe(items[0])
    expect(onEnterItem).toHaveBeenCalledWith(items[0])
  })

  it('discards an empty draft on blur', async () => {
    const { onDraftBlur } = setup({
      items: [],
      draft: {
        key: 'draft:1',
        label: '',
        creating: false,
        afterTargetId: null,
      },
    })
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })

    await userEvent.click(editor)
    editor.blur()

    await vi.waitFor(() => expect(onDraftBlur).toHaveBeenCalled())
  })

  it('exits the checklist from an empty draft on Enter', async () => {
    const items = [item()]
    const { onDraftEnter, onDraftBlur } = setup({
      items,
      draft: {
        key: 'draft:1',
        label: '',
        creating: false,
        afterTargetId: items[0]!.targetId,
      },
    })
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })

    await userEvent.click(editor)
    await userEvent.keyboard('{Enter}')

    await vi.waitFor(() => expect(onDraftEnter).toHaveBeenCalled())
    expect(onDraftEnter).toHaveBeenCalledWith(expect.any(String))
    expect(onDraftBlur).toHaveBeenCalled()
  })

  it('sends reorder keyboard shortcuts from the drag handle', async () => {
    const { items, onHandleKeydown } = setup()
    const handle = screen.getByRole('button', {
      name: 'Reorder checklist item',
    })

    await fireEvent.keyDown(handle, { key: 'ArrowDown', altKey: true })

    expect(onHandleKeydown).toHaveBeenCalledOnce()
    expect(onHandleKeydown).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'ArrowDown', altKey: true }),
      items[0].key,
    )
  })

  it('disables row controls when an item is read-only', () => {
    setup({ itemCanWrite: false })

    expect(
      screen.getByRole('checkbox', { name: 'Mark Write tests complete' }),
    ).toBeDisabled()
    expect(
      screen.queryByRole('button', { name: 'Edit entry' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Remove checklist item' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Reorder checklist item' }),
    ).not.toBeInTheDocument()
  })

  it('keeps the label read-only when the target document cannot be written', async () => {
    const { onToggle } = setup({
      items: [item({ loaded: true })],
      itemCanWrite: false,
    })
    const checkbox = screen.getByRole('checkbox', {
      name: 'Mark Write tests complete',
    })
    expect(checkbox).toBeDisabled()
    await userEvent.click(checkbox)
    expect(onToggle).not.toHaveBeenCalled()

    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })
    expect(editor).toHaveAttribute('contenteditable', 'false')
  })

  it('hides add actions when the source cannot be written', () => {
    setup({ canWriteSource: false })

    expect(
      screen.queryByRole('button', { name: '+ Add' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Add from an existing page' }),
    ).not.toBeInTheDocument()
  })

  it('renders unreadable references as redacted checklist labels', () => {
    setup({
      items: [item({ label: REDACTED_REFERENCE })],
      itemCanWrite: false,
    })

    const redacted = screen.getByText(REDACTED_REFERENCE)
    expect(redacted).toHaveAttribute('title', REDACTED_REASON)
    expect(
      screen.getByRole('checkbox', {
        name: `Mark ${REDACTED_REFERENCE} complete`,
      }),
    ).toBeDisabled()
    expect(
      screen.queryByRole('button', { name: 'Edit entry' }),
    ).not.toBeInTheDocument()
  })

  it('explains unsupported checklist formats', () => {
    setup({ supported: false })

    expect(
      screen.getByText(/uses an older checklist format/i),
    ).toBeInTheDocument()
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument()
  })
})
