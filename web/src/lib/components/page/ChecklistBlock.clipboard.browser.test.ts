import { render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { initWasm, setLabelsInRootForTests } from '@/lib/api/wasm'
import { RICH_TEXT_START } from '@/lib/collab/entryLabels.svelte'
import {
  checklistLabelProps,
  entryRow,
  labelsPage,
  labelsXml,
} from '@/test/checklistLabels'
import {
  CHECKLIST_CLIPBOARD_MIME,
  parseChecklistClipboard,
  serializeChecklistClipboard,
} from '@/lib/editor/checklistClipboard'
import type { ChecklistItemState } from '@/lib/models/checklist'
import { type DocumentId, newDocumentId } from '@/lib/models/ids'
import { copiedContent } from '@/test/clipboard'
import ChecklistBlock from './ChecklistBlock.svelte'

/*
 * Requirements: in write mode one native selection can start in one checklist
 * label and end in another. Copying carries one value per selected entry and
 * keeps references nested inside a label. Cutting removes an entry when its
 * whole label was cut, while a partial cut only removes the selected text. A
 * pasted checklist payload recreates entries instead of flattening them.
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

function setup(options: {
  items?: ChecklistItemState[]
  itemCanWrite?: boolean
  canWriteSource?: boolean
}) {
  const items = options.items ?? [
    item('alpha beta gamma', 'checklist:a'),
    item('second entry text', 'checklist:b'),
  ]
  const onRemove = vi.fn()
  const onPasteEntries = vi.fn()
  const onSaveLabel = vi.fn()
  const result = render(ChecklistBlock, {
    items,
    draft: null,
    supported: true,
    labelName: 'Checklist item',
    dragKey: null,
    drop: null,
    dropActive: false,
    canWriteSource: () => options.canWriteSource ?? true,
    itemCanWrite: () => options.itemCanWrite ?? true,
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
    onSaveLabel,
    onRemove,
    onEnterItem: vi.fn(),
    onDraftEnter: vi.fn(),
    onDraftLabel: vi.fn(),
    onDraftBlur: vi.fn(),
    onDraftNavigate: vi.fn(),
    onDraftIndent: vi.fn(),
    onReferencesChange: vi.fn(),
    onPasteEntries,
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
  return {
    container: result.container,
    items,
    editors,
    onRemove,
    onPasteEntries,
    onSaveLabel,
  }
}

function labelText(editor: HTMLElement): string {
  return editor.textContent ?? ''
}

function labelEnd(editor: HTMLElement): [Node, number] {
  const range = document.createRange()
  range.selectNodeContents(editor)
  return [range.endContainer, range.endOffset]
}

function selectBetween(
  start: Node,
  startOffset: number,
  end: Node,
  endOffset: number,
): void {
  const range = document.createRange()
  range.setStart(start, startOffset)
  range.setEnd(end, endOffset)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  document.dispatchEvent(new Event('selectionchange'))
}

function clipEvent(type: 'copy' | 'cut' | 'paste'): {
  event: ClipboardEvent
  data: DataTransfer
} {
  const data = new DataTransfer()
  const event = new ClipboardEvent(type, { bubbles: true, cancelable: true })
  // Firefox ignores `clipboardData` in the init dictionary.
  Object.defineProperty(event, 'clipboardData', { value: data })
  return { data, event }
}

describe('ChecklistBlock read-only affordance', () => {
  // FR-CHECK-001
  it('does not show a pointer cursor for a disabled checkbox', () => {
    const { container } = setup({ itemCanWrite: false })
    const checkbox = container.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    )
    if (!checkbox) throw new Error('checkbox missing')

    expect(checkbox.disabled).toBe(true)
    expect(getComputedStyle(checkbox).cursor).toBe('default')
  })
})

describe('ChecklistBlock selection bridge', () => {
  // FR-CHECK-002
  it('selects text across checklist labels in write mode', async () => {
    const { editors } = setup({})
    await waitFor(() => expect(editors()).toHaveLength(2))
    const [first, second] = editors()
    if (!first || !second) throw new Error('missing editors')
    const firstRect = first.getBoundingClientRect()
    const secondRect = second.getBoundingClientRect()
    const firstText = first.querySelector('p')?.getBoundingClientRect()
    const secondText = second.querySelector('p')?.getBoundingClientRect()
    if (!firstText || !secondText) throw new Error('missing label text')

    await userEvent.pointer([
      {
        target: first,
        coords: {
          x: firstText.left - firstRect.left + 2,
          y: firstText.top - firstRect.top + firstText.height / 2,
        },
        keys: '[MouseLeft>]',
      },
      {
        target: second,
        coords: {
          x: secondText.left - secondRect.left + secondText.width - 2,
          y: secondText.top - secondRect.top + secondText.height / 2,
        },
      },
      { keys: '[/MouseLeft]' },
    ])

    const selected = window.getSelection()?.toString() ?? ''
    expect(selected).toContain('beta gamma')
    expect(selected).toContain('second')
  })

  // FR-CHECK-002
  it('still accepts typing in a label after a native click', async () => {
    const { editors } = setup({})
    await waitFor(() => expect(editors()).toHaveLength(2))
    const second = editors()[1]
    if (!second) throw new Error('missing editor')

    await userEvent.click(second)
    await userEvent.keyboard('!')

    expect(labelText(second)).toBe('second entry text!')
  })
})

describe('ChecklistBlock copy and cut', () => {
  // FR-CHECK-003
  it('copies one value per entry and keeps a nested reference', async () => {
    const innerReference = newDocumentId()
    const first = item('alpha', 'checklist:a')
    const second = item(
      `<p>beta <span data-doc-ref="${innerReference}">Ref</span></p>`,
      'checklist:b',
    )
    const { editors } = setup({ items: [first, second] })
    await waitFor(() => expect(editors()).toHaveLength(2))
    const [firstEditor, secondEditor] = editors()
    if (!firstEditor || !secondEditor) throw new Error('missing editors')
    const firstText = firstEditor.querySelector('p')?.firstChild
    if (!firstText) throw new Error('missing label text')
    const [endNode, endOffset] = labelEnd(secondEditor)

    selectBetween(firstText, 0, endNode, endOffset)
    const { event, data } = clipEvent('copy')
    firstEditor.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    const entries = parseChecklistClipboard(
      copiedContent(data).getData(CHECKLIST_CLIPBOARD_MIME),
    )
    expect(entries).toHaveLength(2)
    expect(entries?.[0]?.text).toBe('alpha')
    expect(entries?.[1]?.text).toBe('beta Ref')
    expect(entries?.[1]?.html).toContain(`data-doc-ref="${innerReference}"`)
    expect(entries?.[0]?.html).not.toContain('data-doc-ref')
  })

  // FR-CHECK-003
  it('copies a partial label as one value entry', async () => {
    const { editors } = setup({})
    await waitFor(() => expect(editors()).toHaveLength(2))
    const first = editors()[0]
    if (!first) throw new Error('missing editor')
    const text = first.querySelector('p')?.firstChild
    if (!text) throw new Error('missing label text')

    selectBetween(text, 0, text, 5)
    const { event, data } = clipEvent('copy')
    first.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    const entries = parseChecklistClipboard(
      copiedContent(data).getData(CHECKLIST_CLIPBOARD_MIME),
    )
    expect(entries).toHaveLength(1)
    expect(entries?.[0]?.text).toBe('alpha')
  })

  // FR-CHECK-004
  it('removes an entry whose whole label was cut', async () => {
    const { editors, items, onRemove } = setup({})
    await waitFor(() => expect(editors()).toHaveLength(2))
    const [first, second] = editors()
    if (!first || !second) throw new Error('missing editors')
    const firstText = first.querySelector('p')?.firstChild
    const secondText = second.querySelector('p')?.firstChild
    if (!firstText || !secondText) throw new Error('missing label text')

    selectBetween(firstText, 0, secondText, 3)
    const { event } = clipEvent('cut')
    first.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    expect(onRemove).toHaveBeenCalledOnce()
    expect(onRemove).toHaveBeenCalledWith(items[0])
    expect(labelText(second)).toBe('ond entry text')
  })

  // FR-CHECK-004
  it('keeps an entry when only part of its label was cut', async () => {
    const { editors, onRemove } = setup({})
    await waitFor(() => expect(editors()).toHaveLength(2))
    const first = editors()[0]
    if (!first) throw new Error('missing editor')
    const text = first.querySelector('p')?.firstChild
    if (!text) throw new Error('missing label text')

    selectBetween(text, 0, text, 3)
    const { event } = clipEvent('cut')
    first.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    expect(onRemove).not.toHaveBeenCalled()
    expect(labelText(first)).toBe('ha beta gamma')
  })
})

describe('ChecklistBlock paste', () => {
  // FR-CHECK-005
  it('recreates copied entries after the entry that received the paste', async () => {
    const { editors, items, onPasteEntries } = setup({})
    await waitFor(() => expect(editors()).toHaveLength(2))
    const second = editors()[1]
    if (!second) throw new Error('missing editor')
    second.focus()
    const text = second.querySelector('p')?.firstChild
    if (!text) throw new Error('missing label text')
    selectBetween(text, 0, text, 0)

    const entries = [
      { html: '<p>Copied one</p>', text: 'Copied one' },
      { html: '<p>Copied two</p>', text: 'Copied two' },
    ]
    const { event, data } = clipEvent('paste')
    data.setData(CHECKLIST_CLIPBOARD_MIME, serializeChecklistClipboard(entries))
    second.dispatchEvent(event)

    expect(onPasteEntries).toHaveBeenCalledOnce()
    // FR-SECTION-063: the labels arrive as the editor schema holds them, one
    // line of inline content each, not as the clipboard spelled them.
    expect(onPasteEntries).toHaveBeenCalledWith(items[1], [
      { html: 'Copied one', text: 'Copied one' },
      { html: 'Copied two', text: 'Copied two' },
    ])
    expect(labelText(second)).toBe('second entry text')
  })

  // FR-CHECK-004, FR-CHECK-051, FR-CHECK-095
  it('cleans up the selection bridge without stamping contenteditable=false and supports post-drag whole-label cut', async () => {
    const { container, items, editors, onRemove } = setup({})
    await waitFor(() => expect(editors()).toHaveLength(2))
    const [first, second] = editors()
    const checklist = container.querySelector<HTMLElement>('.checklist')
    const list = container.querySelector<HTMLElement>('.checklist-list')
    if (!first || !second || !checklist || !list) {
      throw new Error('checklist elements missing')
    }

    const start = first.getBoundingClientRect()
    const end = second.getBoundingClientRect()
    // Drag across two entries to open the checklist's selection bridge.
    first.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        buttons: 1,
        clientX: start.left + 8,
        clientY: start.top + start.height / 2,
        pointerType: 'mouse',
      }),
    )
    second.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        buttons: 1,
        clientX: end.left + 32,
        clientY: end.top + end.height / 2,
        pointerType: 'mouse',
      }),
    )
    window.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        button: 0,
        clientX: end.left + 32,
        clientY: end.top + end.height / 2,
        pointerType: 'mouse',
      }),
    )

    // While the multi-entry selection stands, focus must not drop to BODY.
    expect(checklist.getAttribute('contenteditable')).toBe('true')
    expect(document.activeElement).not.toBe(document.body)

    // Clicking the second entry closes the bridge cleanly before placing focus
    // and removes transient `contenteditable` attributes instead of setting "false".
    await userEvent.click(second)
    await waitFor(() => {
      expect(checklist.hasAttribute('contenteditable')).toBe(false)
      expect(list.hasAttribute('contenteditable')).toBe(false)
    })
    for (const row of list.querySelectorAll('li')) {
      expect(row.hasAttribute('contenteditable')).toBe(false)
    }

    // Selecting the whole second entry label and cutting removes that entry.
    const secondText = second.querySelector('p')?.firstChild
    if (!secondText) throw new Error('second label text missing')
    selectBetween(secondText, 0, secondText, secondText.textContent?.length ?? 0)
    const { event } = clipEvent('cut')
    second.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(onRemove).toHaveBeenCalledWith(items[1])
  })
})

/*
 * DR-0068 5d-1, the switch on: a cut that wholly covers one entry and part of
 * the next removes the first and trims the second in its label: in its label
 * in `text:labels`, as its editor writes it, or, for a label still in its
 * field, by that label's first edit (FR-CHECK-081, FR-CHECK-087).
 */
describe('ChecklistBlock cut with labels in text:labels', () => {
  afterEach(() => {
    setLabelsInRootForTests(null)
  })

  async function cutAcross(labels: Array<[string, string]>) {
    await initWasm()
    setLabelsInRootForTests(true)
    const first = newDocumentId()
    const second = newDocumentId()
    const doc = labelsPage(
      labels.map(([at, text]) => [at === 'first' ? first : second, text]),
    )
    const onCutSelection = vi.fn()
    const props = checklistLabelProps(
      doc,
      [
        { ...entryRow(first, 'alpha beta gamma'), key: 'checklist:a' },
        { ...entryRow(second as DocumentId, 'second entry text'), key: 'checklist:b', index: 1 },
      ],
      { onCutSelection },
    )
    const { container } = render(ChecklistBlock, props)
    const editors = () => [
      ...container.querySelectorAll<HTMLElement>('.rich-text-content'),
    ]
    await waitFor(() => {
      expect(editors().map((editor) => editor.textContent)).toEqual([
        'alpha beta gamma',
        'second entry text',
      ])
    })
    const [one, two] = editors()
    const oneText = one?.querySelector('p')?.firstChild
    const twoText = two?.querySelector('p')?.firstChild
    if (!one || !oneText || !twoText) throw new Error('missing label text')
    selectBetween(oneText, 0, twoText, 3)
    const { event } = clipEvent('cut')
    one.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    return { doc, props, onCutSelection }
  }

  it('trims a label bound in the root in that label', async () => {
    const { doc, onCutSelection } = await cutAcross([
      ['first', 'alpha beta gamma'],
      ['second', 'second entry text'],
    ])
    expect(onCutSelection).toHaveBeenCalledOnce()
    await waitFor(() => expect(labelsXml(doc)).toContain('>ond entry text<'))
    expect(labelsXml(doc)).not.toContain('second entry text')
  })

  it('trims a label still in its field by its first edit', async () => {
    const { props } = await cutAcross([['first', 'alpha beta gamma']])
    await waitFor(() => expect(props.onSaveLabel).toHaveBeenCalled())
    const [, xml] = props.onSaveLabel.mock.calls.at(-1) as [unknown, string]
    expect(xml.startsWith(RICH_TEXT_START)).toBe(true)
    expect(xml).toContain('>ond entry text<')
  })
})
