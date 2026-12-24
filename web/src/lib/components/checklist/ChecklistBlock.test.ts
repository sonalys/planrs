import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm } from '@/lib/api/wasm'
import { placeEditorCaret } from '@/lib/navigation/focusNavigation'
import type { AwarenessBlockSelection } from '@/lib/collab/awareness'
import type {
  ChecklistDraft,
  ChecklistItemState,
} from '@/lib/models/page/checklist'
import { newDocumentId } from '@/lib/models/ids'
import {
  REDACTED_REASON,
  REDACTED_REFERENCE,
} from '@/lib/models/page/references'
import ChecklistBlock from './ChecklistBlock.svelte'
import { checklistDocument } from '@/test/checklistLabels'

const EDITOR_LOAD = { timeout: 10_000 }

beforeAll(() => initWasm())

function item(overrides: Partial<ChecklistItemState> = {}): ChecklistItemState {
  const targetId = newDocumentId()
  return {
    key: `checklist:${targetId}`,
    index: 0,
    indent: 0,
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
    dropActive?: boolean
    reorderable?: boolean
    remoteSelections?: Record<string, AwarenessBlockSelection[]>
    onBackspaceItemStart?: (item: ChecklistItemState) => boolean
    onDraftBackspaceStart?: (html: string) => boolean
  } = {},
) {
  const items = options.items ?? [item()]
  const page = checklistDocument(items)
  const onToggle = vi.fn()
  const onIndent = vi.fn()
  const onRemove = vi.fn()
  const onEnterItem = vi.fn()
  const onDraftEnter = vi.fn()
  const onDraftBlur = vi.fn()
  const onDraftNavigate = vi.fn()
  const onDraftIndent = vi.fn()
  const onBackspaceItemStart = options.onBackspaceItemStart ?? vi.fn(() => false)
  const onBackspaceEmptyItem = vi.fn()
  const onDraftBackspaceStart =
    options.onDraftBackspaceStart ?? vi.fn(() => false)
  const onDraftBackspace = vi.fn()
  const onReorderKeydown = vi.fn()
  const onSlotDragOver = vi.fn()
  const onSlotDrop = vi.fn()
  const onDragStart = vi.fn()

  const result = render(ChecklistBlock, {
    items,
    draft: options.draft ?? null,
    supported: options.supported ?? true,
    labelName: 'Checklist item',
    dragKey: null,
    drop: null,
    dropActive: options.dropActive ?? false,
    reorderable: options.reorderable ?? true,
    canWriteSource: () => options.canWriteSource ?? true,
    itemCanWrite: () => options.itemCanWrite ?? true,
    collaborationFor: page.collaborationFor,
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
    onIndent,
    onRemove,
    onEnterItem,
    onDraftEnter,
    onDraftLabel: vi.fn(),
    onDraftBlur,
    onDraftNavigate,
    onDraftIndent,
    onBackspaceItemStart,
    onBackspaceEmptyItem,
    onDraftBackspaceStart,
    onDraftBackspace,
    onReferencesChange: vi.fn(),
    onPasteEntries: vi.fn(),
    onFocusAdjacent: vi.fn(),
    onDragStart,
    onDragEnd: vi.fn(),
    onSlotDragOver,
    onSlotDrop,
    onReorderKeydown,
  })

  return {
    items,
    rerender: (props: Parameters<typeof result.rerender>[0]) => {
      if (props.items) page.label(props.items)
      return result.rerender(props)
    },
    onToggle,
    onIndent,
    onRemove,
    onEnterItem,
    onDraftEnter,
    onDraftBlur,
    onDraftNavigate,
    onDraftIndent,
    onBackspaceItemStart,
    onBackspaceEmptyItem,
    onDraftBackspaceStart,
    onDraftBackspace,
    onReorderKeydown,
    onSlotDragOver,
    onSlotDrop,
    onDragStart,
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
            ranges: [
              {
                block: `checklist:${linked.targetId}`,
                kind: 'text',
                anchor: 0,
                head: 4,
                text: '',
                prefix: '',
                suffix: '',
              },
            ],
            references: [],
          },
        ],
      },
    })

    expect(
      document.querySelector('.check-label-editor .remote-selection-rects'),
    ).toBeInTheDocument()
  })
  it('draws a non-topmost block range without its name tag', () => {
    const linked = item({ labelIsProperty: true })
    setup({
      items: [linked],
      remoteSelections: {
        [`checklist:${linked.targetId}`]: [
          {
            clientId: 7,
            name: 'Alice',
            color: '#123456',
            topmost: false,
            ranges: [
              {
                block: `checklist:${linked.targetId}`,
                kind: 'text',
                anchor: 0,
                head: 4,
                text: '',
                prefix: '',
                suffix: '',
              },
            ],
            references: [],
          },
        ],
      },
    })

    expect(
      document.querySelector('.check-label-editor .remote-selection-rects'),
    ).toBeInTheDocument()
    expect(
      document.querySelector('.check-label-editor .remote-selection-label'),
    ).toBeNull()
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
  it('renders a native Tiptap task list with one task item per entry', () => {
    setup({
      items: [item({ loaded: true }), item({ loaded: true, done: true })],
    })

    const list = document.querySelector('.checklist-list')
    expect(list).toHaveAttribute('data-type', 'taskList')
    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveAttribute('data-type', 'taskItem')
    expect(rows[0]).toHaveAttribute('data-checked', 'false')
    expect(rows[1]).toHaveAttribute('data-checked', 'true')
  })
  it('places the draft after the entry it follows', () => {
    const items = [
      item({ loaded: true, label: 'First task' }),
      item({ loaded: true, label: 'Second task' }),
      item({ loaded: true, label: 'Third task' }),
    ]
    setup({
      items,
      draft: {
        key: 'draft:1',
        label: '',
        creating: false,
        indent: 0,
        afterTargetId: items[0].targetId,
        sectionId: 'checklist',
      },
    })

    const list = document.querySelector('.checklist-list')
    const children = [...(list?.children ?? [])].filter(
      (child) => !child.classList.contains('check-slot'),
    )
    expect(children[0]).not.toHaveClass('checklist-draft')
    expect(children[1]).toHaveClass('checklist-draft')
    expect(children[2]).not.toHaveClass('checklist-draft')
  })
  it('moves the draft after the entry it just made', async () => {
    const first = item({ loaded: true, label: 'First task' })
    const second = item({ loaded: true, label: 'Second task' })
    const draft = {
      key: 'draft:next',
      label: '',
      creating: false,
      indent: 0,
      afterTargetId: first.targetId,
      sectionId: 'checklist',
    }
    const { rerender } = setup({ items: [first], draft })
    const rows = () =>
      [...(document.querySelector('.checklist-list')?.children ?? [])]
        .filter((child) => !child.classList.contains('check-slot'))
        .map((child) =>
          child.classList.contains('checklist-draft')
            ? 'draft'
            : ((child as HTMLElement).dataset.checklistKey ?? ''),
        )
    expect(rows()).toEqual([first.key, 'draft'])
    await rerender({ items: [first, second], draft })
    expect(rows()).toEqual([first.key, 'draft', second.key])
    await rerender({
      items: [first, second],
      draft: { ...draft, afterTargetId: second.targetId },
    })
    expect(rows()).toEqual([first.key, second.key, 'draft'])
  })

  it('places the draft after the anchor subtree', () => {
    const first = item({ loaded: true, label: 'First task' })
    const child = item({ loaded: true, label: 'Child task', indent: 1 })
    const third = item({ loaded: true, label: 'Third task' })
    setup({
      items: [first, child, third],
      draft: {
        key: 'draft:child',
        label: '',
        creating: false,
        indent: 0,
        afterTargetId: first.targetId,
        sectionId: 'checklist',
      },
    })

    const list = document.querySelector('.checklist-list')
    const rows = [...(list?.children ?? [])].filter(
      (childElement) =>
        childElement.classList.contains('check-row') ||
        childElement.classList.contains('checklist-draft'),
    )
    expect(rows[0]).not.toHaveClass('checklist-draft')
    expect(rows[1]).not.toHaveClass('checklist-draft')
    expect(rows[2]).toHaveClass('checklist-draft')
    expect(rows[3]).not.toHaveClass('checklist-draft')
  })

  it('places an unanchored draft at the end of the checklist', () => {
    const items = [
      item({ loaded: true, label: 'First task' }),
      item({ loaded: true, label: 'Second task' }),
    ]
    setup({
      items,
      draft: {
        key: 'draft:end',
        label: '',
        creating: false,
        indent: 0,
        afterTargetId: null,
        sectionId: 'checklist',
      },
    })

    const list = document.querySelector('.checklist-list')
    const children = [...(list?.children ?? [])].filter(
      (child) => !child.classList.contains('check-slot'),
    )
    expect(children.at(-1)).toHaveClass('checklist-draft')
  })
  it('keeps mounted label editors when another entry is added or removed', {
    timeout: 20_000,
  }, async () => {
    const first = item({ loaded: true, label: 'First task' })
    const second = item({ loaded: true, label: 'Second task', index: 1 })
    const { rerender } = setup({ items: [first, second] })
    await vi.waitFor(() => {
      expect(
        document.querySelectorAll('.check-row .rich-text-content'),
      ).toHaveLength(2)
    }, EDITOR_LOAD)
    const before = [
      ...document.querySelectorAll<HTMLElement>(
        '.check-row .rich-text-content',
      ),
    ]

    const third = item({ loaded: true, label: 'Third task' })
    await rerender({ items: [first, third, second] })
    await vi.waitFor(() => {
      expect(
        document.querySelectorAll('.check-row .rich-text-content'),
      ).toHaveLength(3)
    }, EDITOR_LOAD)
    const added = [
      ...document.querySelectorAll<HTMLElement>(
        '.check-row .rich-text-content',
      ),
    ]
    expect(added).toContain(before[0])
    expect(added).toContain(before[1])
    expect(added[1]).not.toBe(before[0])
    expect(added[2]).toBe(before[1])

    await rerender({ items: [first, second] })
    const removed = [
      ...document.querySelectorAll<HTMLElement>(
        '.check-row .rich-text-content',
      ),
    ]
    expect(removed).toContain(before[0])
    expect(removed).toContain(before[1])
  })

  it('uses the provided label name for the item editor', async () => {
    setup({ items: [item({ loaded: true, label: 'Write tests' })] })

    await vi.waitFor(() => {
      expect(
        screen.getByRole('textbox', { name: 'Checklist item' }),
      ).toBeInTheDocument()
    })
  })
  it('indents the draft row before it is committed', async () => {
    const first = item({ loaded: true, label: 'First task' })
    const { onDraftIndent } = setup({
      items: [first],
      draft: {
        key: 'draft:indent',
        label: '',
        creating: false,
        indent: 0,
        afterTargetId: first.targetId,
        sectionId: 'checklist',
      },
    })
    const draftRow = document.querySelector('.checklist-draft')
    if (!(draftRow instanceof HTMLElement)) {
      throw new Error('draft row missing')
    }
    await fireEvent.keyDown(draftRow, { key: 'Tab' })
    expect(onDraftIndent).toHaveBeenCalledWith(1)
  })

  it('clamps the draft indent to the row before it', async () => {
    const first = item({ loaded: true, label: 'First task' })
    const child = item({ loaded: true, label: 'Child task', indent: 1 })
    const { onDraftIndent } = setup({
      items: [first, child],
      draft: {
        key: 'draft:max',
        label: '',
        creating: false,
        indent: 2,
        afterTargetId: first.targetId,
        sectionId: 'checklist',
      },
    })
    const draftRow = document.querySelector('.checklist-draft')
    if (!(draftRow instanceof HTMLElement)) {
      throw new Error('draft row missing')
    }
    await fireEvent.keyDown(draftRow, { key: 'Tab' })
    expect(onDraftIndent).not.toHaveBeenCalled()
  })
  it('indents the focused row with Tab', async () => {
    const first = item({ loaded: true, label: 'First task' })
    const second = item({ loaded: true, label: 'Second task', index: 1 })
    const { onIndent } = setup({ items: [first, second] })
    await vi.waitFor(() => {
      expect(
        document.querySelectorAll('.check-row .rich-text-content'),
      ).toHaveLength(2)
    })
    const secondLabel = document.querySelectorAll(
      '.check-row .rich-text-content',
    )[1]
    if (!(secondLabel instanceof HTMLElement)) {
      throw new Error('second label missing')
    }
    await fireEvent.keyDown(secondLabel, { key: 'Tab' })
    expect(onIndent).toHaveBeenCalledWith(second, 1)
  })
  it('does not indent a row when Tab is pressed on its checkbox', async () => {
    const first = item({ loaded: true, label: 'First task' })
    const second = item({ loaded: true, label: 'Second task', index: 1 })
    const { onIndent } = setup({ items: [first, second] })
    const checkbox = screen.getAllByRole('checkbox')[1]
    if (!checkbox) throw new Error('second checkbox missing')

    const event = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    checkbox.dispatchEvent(event)

    expect(onIndent).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })
  it('keeps the reorder grip out of the Tab order', () => {
    setup({ items: [item({ loaded: true })] })

    expect(
      screen.getByRole('button', { name: 'Reorder checklist item' }),
    ).toHaveAttribute('tabindex', '-1')
  })
  it('reports Backspace in an entry that holds no text', async () => {
    const empty = item({ loaded: true, label: '' })
    const { onBackspaceEmptyItem } = setup({ items: [empty] })
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })

    await userEvent.click(editor)
    await userEvent.keyboard('{Backspace}')

    await vi.waitFor(() =>
      expect(onBackspaceEmptyItem).toHaveBeenCalledWith(empty),
    )
  })
  it('leaves Backspace to the editor while an entry still has text', async () => {
    const { onBackspaceEmptyItem } = setup({
      items: [item({ loaded: true, label: 'ab' })],
    })
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })

    await userEvent.click(editor)
    await userEvent.keyboard('{Backspace}')

    expect(onBackspaceEmptyItem).not.toHaveBeenCalled()
  })
  it('reports Backspace in the empty new-entry row', async () => {
    const { onDraftBackspace } = setup({
      items: [],
      draft: {
        key: 'draft:backspace',
        label: '',
        creating: false,
        indent: 0,
        afterTargetId: null,
        sectionId: 'section-one',
      },
    })
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })

    await userEvent.click(editor)
    await userEvent.keyboard('{Backspace}')

    await vi.waitFor(() => expect(onDraftBackspace).toHaveBeenCalled())
  })
  it('reports Backspace at position 0 of a non-empty entry and suppresses empty-item fallback when handled', async () => {
    const first = item({ loaded: true, label: 'ab' })
    const onBackspaceItemStart = vi.fn(() => true)
    const { onBackspaceEmptyItem } = setup({
      items: [first],
      onBackspaceItemStart,
    })
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })

    await userEvent.click(editor)
    await vi.waitFor(() =>
      expect(editor.classList.contains('ProseMirror')).toBe(true),
    )
    const textNode = editor.querySelector('p')?.firstChild
    if (!textNode) throw new Error('missing text node')
    expect(placeEditorCaret(textNode, 0)).toBe(true)
    await fireEvent.keyDown(editor, { key: 'Backspace' })

    await vi.waitFor(() =>
      expect(onBackspaceItemStart).toHaveBeenCalledWith(first),
    )
    expect(onBackspaceEmptyItem).not.toHaveBeenCalled()
  })
  it('does not trigger onBackspaceItemStart when caret is not at position 0', async () => {
    const first = item({ loaded: true, label: 'ab' })
    const onBackspaceItemStart = vi.fn(() => true)
    setup({
      items: [first],
      onBackspaceItemStart,
    })
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })

    await userEvent.click(editor)
    await vi.waitFor(() =>
      expect(editor.classList.contains('ProseMirror')).toBe(true),
    )
    const textNode = editor.querySelector('p')?.firstChild as Text | null
    if (!textNode) throw new Error('missing text node')
    expect(placeEditorCaret(textNode, textNode.data.length)).toBe(true)
    await fireEvent.keyDown(editor, { key: 'Backspace' })

    expect(onBackspaceItemStart).not.toHaveBeenCalled()
  })
  it('reports Backspace at position 0 of a draft row with its html', async () => {
    const onDraftBackspaceStart = vi.fn(() => true)
    const { onDraftBackspace } = setup({
      items: [],
      draft: {
        key: 'draft:start',
        label: '<p>hello</p>',
        creating: false,
        indent: 0,
        afterTargetId: null,
        sectionId: 'section-one',
      },
      onDraftBackspaceStart,
    })
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })

    await userEvent.click(editor)
    await vi.waitFor(() =>
      expect(editor.classList.contains('ProseMirror')).toBe(true),
    )
    const textNode = editor.querySelector('p')?.firstChild
    if (!textNode) throw new Error('missing text node')
    expect(placeEditorCaret(textNode, 0)).toBe(true)
    await fireEvent.keyDown(editor, { key: 'Backspace' })

    await vi.waitFor(() =>
      expect(onDraftBackspaceStart).toHaveBeenCalledWith('<p>hello</p>'),
    )
    expect(onDraftBackspace).not.toHaveBeenCalled()
  })

  it('outdents the focused row with Shift+Tab', async () => {
    const first = item({ loaded: true, label: 'First task' })
    const indented = item({
      loaded: true,
      label: 'Indented task',
      index: 1,
      indent: 1,
    })
    const { onIndent } = setup({ items: [first, indented] })
    await vi.waitFor(() => {
      expect(
        document.querySelectorAll('.check-row .rich-text-content'),
      ).toHaveLength(2)
    })
    const indentedLabel = document.querySelectorAll(
      '.check-row .rich-text-content',
    )[1]
    if (!(indentedLabel instanceof HTMLElement)) {
      throw new Error('indented label missing')
    }
    await fireEvent.keyDown(indentedLabel, {
      key: 'Tab',
      shiftKey: true,
    })
    expect(onIndent).toHaveBeenCalledWith(indented, -1)
  })
  it('renders the stored indent on the native task item', () => {
    setup({
      items: [
        item({ loaded: true, label: 'Top level' }),
        item({ loaded: true, label: 'Child', indent: 2 }),
      ],
    })

    const rows = document.querySelectorAll('.check-row')
    expect(rows[0]).toHaveAttribute('data-indent', '0')
    expect(rows[1]).toHaveAttribute('data-indent', '2')
  })
  it('keeps both the checkbox and the label read-only without item write access', async () => {
    setup({ items: [item({ loaded: true })], itemCanWrite: false })

    expect(
      screen.getByRole('checkbox', { name: 'Mark Write tests complete' }),
    ).toBeDisabled()
    await vi.waitFor(() => {
      const editor = document.querySelector(
        '.check-label-editor .rich-text-content',
      )
      expect(editor).toBeInTheDocument()
      expect(editor).toHaveAttribute('contenteditable', 'false')
    })
  })

  it('toggles an item through its checkbox', async () => {
    const { items, onToggle } = setup()
    await userEvent.click(
      screen.getByRole('checkbox', { name: 'Mark Write tests complete' }),
    )
    expect(onToggle).toHaveBeenCalledOnce()
    expect(onToggle).toHaveBeenCalledWith(items[0])
  })
  it('offers neither entry editor nor row delete button', () => {
    setup()

    expect(screen.queryByRole('button', { name: 'Edit entry' })).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Remove checklist item' }),
    ).toBeNull()
  })

  it('does not render footer add actions', () => {
    setup()

    expect(
      screen.queryByRole('button', { name: '+ Add' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Add from an existing page' }),
    ).not.toBeInTheDocument()
  })

  it('adds the next entry on Enter', async () => {
    const { items, onEnterItem } = setup({
      items: [item({ loaded: true })],
    })
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })

    await userEvent.click(editor)
    await userEvent.keyboard('{Enter}')

    await vi.waitFor(() => expect(onEnterItem).toHaveBeenCalledWith(items[0]))
  })

  it('discards an empty draft on blur', async () => {
    const { onDraftBlur } = setup({
      items: [],
      draft: {
        key: 'draft:1',
        label: '',
        creating: false,
        indent: 0,
        afterTargetId: null,
        sectionId: 'section-one',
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
        indent: 0,
        afterTargetId: items[0]?.targetId ?? null,
        sectionId: 'section-one',
      },
    })
    const editor = (
      await screen.findAllByRole('textbox', { name: 'Checklist item' })
    ).at(-1) as HTMLElement

    await userEvent.click(editor)
    await userEvent.keyboard('{Enter}')

    await vi.waitFor(() => expect(onDraftEnter).toHaveBeenCalled())
    expect(onDraftEnter).toHaveBeenCalledWith(expect.any(String))
    expect(onDraftBlur).toHaveBeenCalled()
  })
  it('keeps the caret in an emptied draft row when Enter queues the entry', async () => {
    const { onDraftEnter, onDraftBlur } = setup({
      items: [item()],
      draft: {
        key: 'draft:1',
        label: '',
        creating: false,
        indent: 0,
        afterTargetId: null,
        sectionId: 'section-one',
      },
    })
    onDraftEnter.mockReturnValue('clear')
    const editor = (
      await screen.findAllByRole('textbox', { name: 'Checklist item' })
    ).at(-1) as HTMLElement

    await userEvent.click(editor)
    await userEvent.keyboard('Buy milk{Enter}')

    await vi.waitFor(() => expect(onDraftEnter).toHaveBeenCalled())
    expect(onDraftEnter.mock.calls.at(-1)?.[0]).toContain('Buy milk')
    await vi.waitFor(() => expect(editor).toHaveTextContent(''))
    expect(editor).toHaveFocus()
    expect(onDraftBlur).not.toHaveBeenCalled()
  })
  it('leaves an entry label focused when Enter opens the next entry', async () => {
    const { items, onEnterItem } = setup({
      items: [item({ loaded: true })],
    })
    onEnterItem.mockReturnValue('keep')
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })

    await userEvent.click(editor)
    await userEvent.keyboard('{Enter}')

    await vi.waitFor(() => expect(onEnterItem).toHaveBeenCalledWith(items[0]))
    expect(editor).toHaveFocus()
  })
  it('reports a draft blur and edit with the key of the row that made it', async () => {
    const { onDraftBlur } = setup({
      items: [],
      draft: {
        key: 'draft:7',
        label: '',
        creating: false,
        indent: 0,
        afterTargetId: null,
        sectionId: 'section-one',
      },
    })
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })

    await userEvent.click(editor)
    await userEvent.keyboard('Later')
    await userEvent.tab()

    await vi.waitFor(() => expect(onDraftBlur).toHaveBeenCalled())
    expect(onDraftBlur.mock.calls.at(-1)?.[1]).toBe('draft:7')
  })

  it('leaves an empty draft when an arrow is pressed', async () => {
    const items = [item()]
    const { onDraftNavigate } = setup({
      items,
      draft: {
        key: 'draft:1',
        label: '',
        creating: false,
        indent: 0,
        afterTargetId: items[0]?.targetId ?? null,
        sectionId: 'section-one',
      },
    })
    const editor = (
      await screen.findAllByRole('textbox', { name: 'Checklist item' })
    ).at(-1) as HTMLElement

    await userEvent.click(editor)
    await userEvent.keyboard('{ArrowDown}')

    await vi.waitFor(() => expect(onDraftNavigate).toHaveBeenCalledWith(1))
  })
  it('only starts a reorder drag from the grip or the touch row', async () => {
    const { items, onDragStart } = setup({
      items: [item({ loaded: true })],
    })
    const row = screen.getByRole('listitem')
    const handle = screen.getByRole('button', {
      name: 'Reorder checklist item',
    })
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })

    const labelDrag = await fireEvent.dragStart(editor)
    expect(labelDrag).toBe(false)
    expect(onDragStart).not.toHaveBeenCalled()

    const gripDrag = await fireEvent.dragStart(handle)
    expect(gripDrag).toBe(true)
    expect(onDragStart).toHaveBeenCalledOnce()
    expect(onDragStart).toHaveBeenCalledWith(expect.anything(), items[0].key)

    onDragStart.mockClear()
    const rowDrag = await fireEvent.dragStart(row)
    expect(rowDrag).toBe(true)
    expect(onDragStart).toHaveBeenCalledWith(expect.anything(), items[0].key)
  })
  it('reorders from the gutter grip or the row with Alt+Arrow', async () => {
    const { items, onReorderKeydown } = setup()
    const row = screen.getByRole('listitem')
    const handle = screen.getByRole('button', {
      name: 'Reorder checklist item',
    })

    expect(row).toHaveAttribute('data-touch-drag', 'hold')
    expect(handle).toHaveAttribute('data-touch-drag', 'immediate')
    expect(handle).toHaveAttribute('data-checklist-handle', items[0].targetId)
    expect(handle).not.toHaveAttribute('title')

    await fireEvent.keyDown(handle, { key: 'ArrowDown', altKey: true })

    expect(onReorderKeydown).toHaveBeenCalledOnce()
    expect(onReorderKeydown).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'ArrowDown', altKey: true }),
      items[0].key,
    )
  })

  it('keeps drop slots inert when another checklist is dragging', () => {
    setup()
    const slots = document.querySelectorAll('.check-slot')

    expect(slots).toHaveLength(2)
    expect(document.querySelectorAll('.check-slot.available')).toHaveLength(0)
  })

  it('exposes one drop slot between and around entries', () => {
    setup({ dropActive: true })
    const slots = document.querySelectorAll('.check-slot')

    expect(slots).toHaveLength(2)
    expect(document.querySelectorAll('.check-slot.available')).toHaveLength(2)
  })

  it('routes drops to the adjacent slot, not the row text', async () => {
    const { onSlotDragOver, onSlotDrop } = setup({ dropActive: true })
    const slots = document.querySelectorAll<HTMLElement>('.check-slot')
    const first = slots[0]
    const second = slots[1]
    if (!first || !second) throw new Error('expected two drop slots')
    const row = screen.getByRole('listitem')

    await fireEvent.dragOver(first)
    expect(onSlotDragOver).toHaveBeenCalledWith(expect.anything(), 0)
    await fireEvent.drop(second)
    expect(onSlotDrop).toHaveBeenCalledWith(expect.anything(), 1)

    await fireEvent.dragOver(row)
    await fireEvent.drop(row)
    expect(onSlotDragOver).toHaveBeenCalledOnce()
    expect(onSlotDrop).toHaveBeenCalledOnce()
  })

  it('leaves plain arrow keys to the editor', async () => {
    const { onReorderKeydown } = setup()
    const row = screen.getByRole('listitem')

    await fireEvent.keyDown(row, { key: 'ArrowDown' })

    expect(onReorderKeydown).not.toHaveBeenCalled()
  })
  it('disables row controls when an item is read-only', () => {
    setup({ items: [item({ loaded: true })], itemCanWrite: false })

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
  it('disables checkboxes when the checklist source is read-only', async () => {
    setup({
      items: [item({ loaded: true })],
      canWriteSource: false,
    })

    expect(
      screen.getByRole('checkbox', { name: 'Mark Write tests complete' }),
    ).toBeDisabled()
    await vi.waitFor(() => {
      const editor = document.querySelector(
        '.check-label-editor .rich-text-content',
      )
      expect(editor).toBeInTheDocument()
      expect(editor).toHaveAttribute('contenteditable', 'false')
    })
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

    await vi.waitFor(() => {
      const editor = document.querySelector(
        '.check-label-editor .rich-text-content',
      )
      expect(editor).toBeInTheDocument()
      expect(editor).toHaveAttribute('contenteditable', 'false')
    })
  })
  it('never marks an entry redacted, whatever its label reads', () => {
    setup({ items: [item({ label: REDACTED_REFERENCE })] })

    const row = screen.getByRole('listitem')
    expect(row).not.toHaveClass('redacted')
    expect(row).not.toHaveAttribute('title', REDACTED_REASON)
    expect(document.querySelector('.redacted-checklist-label')).toBeNull()
  })

  it('explains unsupported checklist formats', () => {
    setup({ supported: false })

    expect(
      screen.getByText(/uses an older checklist format/i),
    ).toBeInTheDocument()
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument()
  })
  it('renders a view without reorder slots or drag grips', () => {
    setup({ reorderable: false })

    expect(document.querySelector('.check-slot')).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Reorder checklist item' }),
    ).not.toBeInTheDocument()
    expect(
      document.querySelector<HTMLElement>('.check-row')?.dataset.touchDrag,
    ).toBeUndefined()
  })
  it('does not reorder a view with Alt+Arrow', async () => {
    const { onReorderKeydown } = setup({ reorderable: false })

    const row = document.querySelector<HTMLElement>('.check-row')
    if (!row) throw new Error('row missing')
    await fireEvent.keyDown(row, { key: 'ArrowDown', altKey: true })
    await fireEvent.keyDown(row, { key: 'ArrowUp', altKey: true })

    expect(onReorderKeydown).not.toHaveBeenCalled()
  })
  it('offers no edit or remove action on a read-only view entry', () => {
    setup({
      reorderable: false,
      canWriteSource: false,
      itemCanWrite: false,
    })

    expect(
      screen.queryByRole('button', { name: 'Edit entry' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Remove checklist item' }),
    ).not.toBeInTheDocument()
    for (const checkbox of screen.getAllByRole('checkbox')) {
      expect(checkbox).toBeDisabled()
    }
  })
  it('offers no edit or delete button for any entry', () => {
    setup({
      items: [item({ label: 'Own' }), item({ label: 'Listed', index: 1 })],
    })

    expect(screen.queryByRole('button', { name: 'Edit entry' })).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Remove checklist item' }),
    ).toBeNull()
  })
  it('fires onIndent for every valid rapid Shift+Tab press before items refresh', async () => {
    const parent = item({ label: 'Parent', index: 0, indent: 0 })
    const child = item({ label: 'Child', index: 1, indent: 1 })
    const grand = item({ label: 'Grand', index: 2, indent: 2 })
    const deep = item({ label: 'Deep', index: 3, indent: 3 })
    const { onIndent } = setup({ items: [parent, child, grand, deep] })

    const labels = await screen.findAllByRole('textbox', {
      name: 'Checklist item',
    })
    const deepLabel = labels[3]
    if (!deepLabel) throw new Error('deep label missing')
    await fireEvent.keyDown(deepLabel, { key: 'Tab', shiftKey: true })
    await fireEvent.keyDown(deepLabel, { key: 'Tab', shiftKey: true })
    await fireEvent.keyDown(deepLabel, { key: 'Tab', shiftKey: true })
    await fireEvent.keyDown(deepLabel, { key: 'Tab', shiftKey: true })

    expect(onIndent).toHaveBeenCalledTimes(3)
    expect(onIndent).toHaveBeenNthCalledWith(1, deep, -1)
    expect(onIndent).toHaveBeenNthCalledWith(2, deep, -1)
    expect(onIndent).toHaveBeenNthCalledWith(3, deep, -1)
  })
  it('never renders an + Add item button on writable or read-only checklists', () => {
    const first = item({ label: 'First', index: 0, indent: 0 })
    const nested = item({ label: 'Nested', index: 1, indent: 2 })
    setup({ items: [first, nested] })
    expect(screen.queryByRole('button', { name: 'Add item' })).toBeNull()
    cleanup()

    setup({ items: [] })
    expect(screen.queryByRole('button', { name: 'Add item' })).toBeNull()
  })
  it('avoids mounting idle toolbars across a 30-item writable or read-only checklist', async () => {
    const thirty = Array.from({ length: 30 }, (_, index) =>
      item({ label: `Item ${index + 1}`, index }),
    )
    setup({ items: thirty, canWriteSource: true, itemCanWrite: true })
    const writableLabels = await screen.findAllByRole(
      'textbox',
      { name: 'Checklist item' },
      EDITOR_LOAD,
    )
    expect(writableLabels).toHaveLength(30)
    expect(document.querySelectorAll('.rich-text-toolbar')).toHaveLength(0)
    const countNodes = (root: Element | null) => {
      if (!root) return { elements: 0, nodes: 0 }
      const elements = root.querySelectorAll('*').length
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ALL)
      let nodes = 0
      while (walker.nextNode()) nodes += 1
      return { elements, nodes }
    }
    const writableRoot = document.body.querySelector('.checklist')
    const afterWritable = countNodes(writableRoot)
    expect(afterWritable.elements).toBeLessThan(850)
    expect(afterWritable.nodes).toBeLessThan(2500)

    const firstLabel = writableLabels[0]
    if (!firstLabel) throw new Error('first label missing')
    await userEvent.click(firstLabel)
    expect(document.querySelectorAll('.rich-text-toolbar')).toHaveLength(1)

    const outside = document.createElement('button')
    outside.type = 'button'
    document.body.appendChild(outside)
    try {
      outside.focus()
      await waitFor(() => {
        expect(document.querySelectorAll('.rich-text-toolbar')).toHaveLength(0)
      })
    } finally {
      outside.remove()
    }
    cleanup()

    setup({
      items: thirty,
      canWriteSource: false,
      itemCanWrite: false,
      reorderable: false,
    })
    const readOnlyLabels = await screen.findAllByRole(
      'textbox',
      { name: 'Checklist item' },
      EDITOR_LOAD,
    )
    expect(readOnlyLabels).toHaveLength(30)
    expect(document.querySelectorAll('.rich-text-toolbar')).toHaveLength(0)
    const readOnlyRoot = document.body.querySelector('.checklist')
    const afterReadOnly = countNodes(readOnlyRoot)
    expect(afterReadOnly.elements).toBeLessThan(400)
    expect(afterReadOnly.nodes).toBeLessThan(1200)
  })
  it('marks only checklist entries beyond the fortieth as deferred below the fold', async () => {
    const fortyFive = Array.from({ length: 45 }, (_, index) =>
      item({ label: `Task ${index + 1}`, index }),
    )
    const { rerender } = setup({ items: fortyFive })
    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(45)
    for (let index = 0; index < 40; index += 1) {
      expect(rows[index]).not.toHaveClass('check-row-deferred')
    }
    for (let index = 40; index < 45; index += 1) {
      expect(rows[index]).toHaveClass('check-row-deferred')
    }
    expect(document.querySelector('.checklist')).not.toHaveClass('is-dragging')

    await rerender({
      items: fortyFive,
      draft: null,
      supported: true,
      labelName: 'Checklist item',
      dragKey: fortyFive[0]?.key ?? null,
      drop: null,
      dropActive: true,
      reorderable: true,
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
    expect(document.querySelector('.checklist')).toHaveClass('is-dragging')
  })
  it('indents and outdents writable rows with Alt+ArrowRight and Alt+ArrowLeft from label, checkbox, or action button', async () => {
    const first = item({
      loaded: true,
      label: 'Parent task',
      index: 0,
      indent: 0,
    })
    const second = item({
      loaded: true,
      label: 'Child task',
      index: 1,
      indent: 1,
    })
    const { onIndent } = setup({ items: [first, second] })
    await vi.waitFor(() => {
      expect(
        document.querySelectorAll('.check-row .rich-text-content'),
      ).toHaveLength(2)
    })
    const labels = document.querySelectorAll<HTMLElement>(
      '.check-row .rich-text-content',
    )
    const checkboxes = screen.getAllByRole('checkbox')
    const reorderButtons = screen.getAllByRole('button', {
      name: 'Reorder checklist item',
    })
    const secondLabel = labels[1]
    const secondCheckbox = checkboxes[1]
    const secondHandle = reorderButtons[1]
    if (!secondLabel || !secondCheckbox || !secondHandle) {
      throw new Error('expected second row controls')
    }
    const outdent = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    secondLabel.dispatchEvent(outdent)
    expect(outdent.defaultPrevented).toBe(true)
    expect(onIndent).toHaveBeenLastCalledWith(second, -1)
    const indentFromCheckbox = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    secondCheckbox.dispatchEvent(indentFromCheckbox)
    expect(indentFromCheckbox.defaultPrevented).toBe(true)
    expect(onIndent).toHaveBeenLastCalledWith(second, 1)
    const outdentFromButton = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    secondHandle.dispatchEvent(outdentFromButton)
    expect(outdentFromButton.defaultPrevented).toBe(true)
    expect(onIndent).toHaveBeenLastCalledWith(second, -1)
    expect(onIndent).toHaveBeenCalledTimes(3)
    for (const extra of [
      { shiftKey: true },
      { ctrlKey: true },
      { metaKey: true },
    ]) {
      const ignored = new KeyboardEvent('keydown', {
        key: 'ArrowRight',
        altKey: true,
        ...extra,
        bubbles: true,
        cancelable: true,
      })
      secondLabel.dispatchEvent(ignored)
      expect(ignored.defaultPrevented).toBe(false)
    }
    expect(onIndent).toHaveBeenCalledTimes(3)
  })
  it('suppresses default browser navigation at indent boundaries and handles rapid Alt+Arrow presses', async () => {
    const first = item({ loaded: true, label: 'First', index: 0, indent: 0 })
    const second = item({ loaded: true, label: 'Second', index: 1, indent: 1 })
    const third = item({ loaded: true, label: 'Third', index: 2, indent: 2 })
    const { onIndent } = setup({ items: [first, second, third] })
    await vi.waitFor(() => {
      expect(
        document.querySelectorAll('.check-row .rich-text-content'),
      ).toHaveLength(3)
    })
    const labels = document.querySelectorAll<HTMLElement>(
      '.check-row .rich-text-content',
    )
    const firstLabel = labels[0]
    const thirdLabel = labels[2]
    if (!firstLabel || !thirdLabel) throw new Error('expected labels')
    const clampLeft = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    firstLabel.dispatchEvent(clampLeft)
    expect(clampLeft.defaultPrevented).toBe(true)

    const clampRight = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    firstLabel.dispatchEvent(clampRight)
    expect(clampRight.defaultPrevented).toBe(true)
    expect(onIndent).not.toHaveBeenCalled()
    for (let press = 0; press < 3; press += 1) {
      const ev = new KeyboardEvent('keydown', {
        key: 'ArrowLeft',
        altKey: true,
        bubbles: true,
        cancelable: true,
      })
      thirdLabel.dispatchEvent(ev)
      expect(ev.defaultPrevented).toBe(true)
    }
    expect(onIndent).toHaveBeenCalledTimes(2)
    expect(onIndent).toHaveBeenNthCalledWith(1, third, -1)
    expect(onIndent).toHaveBeenNthCalledWith(2, third, -1)
  })
  it('indents and outdents a new-entry draft with Alt+ArrowRight and Alt+ArrowLeft', async () => {
    const first = item({ loaded: true, label: 'Anchor', index: 0, indent: 0 })
    const { onDraftIndent } = setup({
      items: [first],
      draft: {
        key: 'draft:alt-indent',
        label: '',
        creating: false,
        indent: 0,
        afterTargetId: first.targetId,
        sectionId: 'section-one',
      },
    })
    const draftEditor = await vi.waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '.checklist-draft .rich-text-content',
      )
      if (!el) throw new Error('draft editor missing')
      return el
    })
    const clamped = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    draftEditor.dispatchEvent(clamped)
    expect(clamped.defaultPrevented).toBe(true)
    expect(onDraftIndent).not.toHaveBeenCalled()

    const indent = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    draftEditor.dispatchEvent(indent)
    expect(indent.defaultPrevented).toBe(true)
    expect(onDraftIndent).toHaveBeenCalledWith(1)
  })
  it('ignores Alt+ArrowLeft/Right on read-only rows, views, and foreign placeholder rows', async () => {
    const view = setup({
      items: [
        item({ loaded: true, label: 'One', index: 0, indent: 0 }),
        item({ loaded: true, label: 'Two', index: 1, indent: 1 }),
      ],
      reorderable: false,
    })
    const viewRows = document.querySelectorAll<HTMLElement>('.check-row')
    const viewEvent = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    viewRows[1]?.dispatchEvent(viewEvent)
    expect(view.onIndent).not.toHaveBeenCalled()
    expect(viewEvent.defaultPrevented).toBe(false)
    cleanup()
    const ro = setup({
      items: [
        item({ loaded: true, label: 'One', index: 0, indent: 0 }),
        item({ loaded: true, label: 'Two', index: 1, indent: 1 }),
      ],
      itemCanWrite: false,
    })
    const roRows = document.querySelectorAll<HTMLElement>('.check-row')
    roRows[1]?.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ArrowLeft',
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    expect(ro.onIndent).not.toHaveBeenCalled()
    cleanup()
    const foreign = setup({
      items: [
        item({ loaded: true, label: 'One', index: 0, indent: 0 }),
        item({
          loaded: true,
          label: '',
          index: 1,
          indent: 0,
          foreign: { type: 'gadget' },
        }),
      ],
    })
    const foreignRow = document.querySelector<HTMLElement>(
      '.check-row-placeholder',
    )
    expect(foreignRow).not.toBeNull()
    foreignRow?.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ArrowRight',
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    expect(foreign.onIndent).not.toHaveBeenCalled()
  })
  it('indents and outdents a parent with its indented subtree via Alt+ArrowRight and Alt+ArrowLeft', async () => {
    const anchor = item({ loaded: true, label: 'Anchor', index: 0, indent: 0 })
    const parent = item({ loaded: true, label: 'Parent', index: 1, indent: 0 })
    const child = item({ loaded: true, label: 'Child', index: 2, indent: 1 })
    const { onIndent } = setup({ items: [anchor, parent, child] })
    await vi.waitFor(() => {
      expect(
        document.querySelectorAll('.check-row .rich-text-content'),
      ).toHaveLength(3)
    })
    const parentLabel = document.querySelectorAll<HTMLElement>(
      '.check-row .rich-text-content',
    )[1]
    if (!parentLabel) throw new Error('expected parent label')

    const indentEv = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    parentLabel.dispatchEvent(indentEv)
    expect(indentEv.defaultPrevented).toBe(true)
    expect(onIndent).toHaveBeenNthCalledWith(1, parent, 1)
    const outdentEv = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    parentLabel.dispatchEvent(outdentEv)
    expect(outdentEv.defaultPrevented).toBe(true)
    expect(onIndent).toHaveBeenNthCalledWith(2, parent, -1)
    expect(onIndent).toHaveBeenCalledTimes(2)
  })
  it('ignores Alt+ArrowLeft/Right during IME composition and inside inline mention or reference pickers', async () => {
    const first = item({ loaded: true, label: 'First', index: 0, indent: 0 })
    const second = item({ loaded: true, label: 'Second', index: 1, indent: 1 })
    const { onIndent } = setup({ items: [first, second] })
    await vi.waitFor(() => {
      expect(
        document.querySelectorAll('.check-row .rich-text-content'),
      ).toHaveLength(2)
    })
    const secondRow = document.querySelectorAll<HTMLElement>('.check-row')[1]
    const secondLabel =
      secondRow?.querySelector<HTMLElement>('.rich-text-content')
    if (!secondRow || !secondLabel) throw new Error('expected second row')
    const composingEv = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    })
    secondLabel.dispatchEvent(composingEv)
    expect(composingEv.defaultPrevented).toBe(false)
    const keyCode229Ev = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    })
    secondLabel.dispatchEvent(keyCode229Ev)
    expect(keyCode229Ev.defaultPrevented).toBe(false)
    const picker = document.createElement('div')
    picker.className = 'mention-picker'
    picker.setAttribute('role', 'dialog')
    const search = document.createElement('input')
    picker.append(search)
    secondRow.append(picker)
    try {
      const pickerInputEv = new KeyboardEvent('keydown', {
        key: 'ArrowLeft',
        altKey: true,
        bubbles: true,
        cancelable: true,
      })
      search.dispatchEvent(pickerInputEv)
      expect(pickerInputEv.defaultPrevented).toBe(false)
      const labelWhilePickerOpenEv = new KeyboardEvent('keydown', {
        key: 'ArrowLeft',
        altKey: true,
        bubbles: true,
        cancelable: true,
      })
      secondLabel.dispatchEvent(labelWhilePickerOpenEv)
      expect(labelWhilePickerOpenEv.defaultPrevented).toBe(false)
    } finally {
      picker.remove()
    }

    expect(onIndent).not.toHaveBeenCalled()
  })
})
