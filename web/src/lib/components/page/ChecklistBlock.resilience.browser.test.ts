import { render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import * as Y from 'yjs'
import { initWasm, setLabelsInRootForTests } from '@/lib/api/wasm'
import { RICH_TEXT_START } from '@/lib/collab/entryLabels.svelte'
import type { ChecklistItemState } from '@/lib/models/checklist'
import { newDocumentId } from '@/lib/models/ids'
import {
  checklistLabelProps,
  entryRow,
  labelsPage,
} from '@/test/checklistLabels'
import ChecklistBlock from './ChecklistBlock.svelte'

/*
 * Requirements: FR-CHECK-074, FR-CHECK-075, FR-SECTION-121 (DR-0067). A row
 * that cannot be drawn costs only itself. A block inside the checklist that
 * is no entry is a placeholder row naming its type, with Remove and no tick.
 * A row that throws while it is drawn, in the list or in its own label
 * editor, is a placeholder with Remove; the other rows are drawn, and the
 * error is logged once. A label is shown only through the editor's schema,
 * so markup with handlers stored in it never runs.
 */

type Pwned = typeof globalThis & { __pwned?: unknown }

// An element the page defines runs its code when an element of the page's
// document is made from markup; a label parsed inertly makes none.
if (!customElements.get('x-row-probe')) {
  customElements.define(
    'x-row-probe',
    class extends HTMLElement {
      constructor() {
        super()
        ;(globalThis as Pwned).__pwned = 'custom element'
      }
    },
  )
}

function entry(label: string, key: string): ChecklistItemState {
  return {
    key,
    index: 0,
    indent: 0,
    targetId: newDocumentId(),
    mapping: { label: 'label', done: 'checked' },
    values: {},
    labelIsProperty: true,
    label,
    done: false,
    loaded: true,
    status: 'live',
  }
}

/** A block inside the checklist that is no entry (W1's foreign row). */
function foreign(type: string, key: string): ChecklistItemState {
  return {
    ...entry('', key),
    mapping: { label: '', done: '' },
    foreign: { type },
  }
}

/** An entry whose label throws when the list reads it to draw its row. */
function throwing(key: string): ChecklistItemState {
  const item = entry('', key)
  Object.defineProperty(item, 'label', {
    enumerable: true,
    get() {
      throw new Error('this label cannot be read')
    },
  })
  return item
}

function setup(
  items: ChecklistItemState[],
  overrides: Record<string, unknown> = {},
) {
  const props = {
    items,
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
    ...overrides,
  }
  const result = render(ChecklistBlock, props)
  const row = (key: string) =>
    result.container.querySelector<HTMLElement>(
      `[data-checklist-key="${key}"]`,
    )
  const editors = () => [
    ...result.container.querySelectorAll<HTMLElement>('.rich-text-content'),
  ]
  return { ...result, props, row, editors }
}

function loggedAbout(
  logged: ReturnType<typeof vi.spyOn>,
  item: ChecklistItemState,
): unknown[][] {
  return logged.mock.calls.filter((call: unknown[]) =>
    String(call[0]).includes(item.targetId),
  )
}

describe('ChecklistBlock resilience', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete (globalThis as Pwned).__pwned
  })

  // FR-CHECK-074
  it('draws a block that is no entry as a placeholder row with Remove', async () => {
    const odd = foreign('text', 'row:odd')
    const items = [entry('<p>First</p>', 'row:a'), odd, entry('<p>Last</p>', 'row:b')]
    const { row, editors, props } = setup(items)

    await waitFor(() => expect(editors()).toHaveLength(2))
    const placeholder = row('row:odd')
    expect(placeholder?.textContent).toContain(
      "A “text” block can't be shown in a checklist",
    )
    // No tick and no label of its own; it keeps its place among the rows.
    expect(placeholder?.querySelector('input[type="checkbox"]')).toBeNull()
    expect(placeholder?.querySelector('.rich-text-content')).toBeNull()
    const order = [
      ...document.querySelectorAll<HTMLElement>('[data-checklist-key]'),
    ].map((node) => node.dataset.checklistKey)
    expect(order).toEqual(['row:a', 'row:odd', 'row:b'])

    const remove = placeholder?.querySelector<HTMLButtonElement>('button')
    expect(remove?.type).toBe('button')
    expect(remove?.getAttribute('aria-label')).toBe('Remove text block')
    await userEvent.click(remove as HTMLButtonElement)
    expect(props.onRemove).toHaveBeenCalledWith(odd)

    // It moves as a row: Alt+↓ on it reorders it.
    remove?.focus()
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    expect(props.onReorderKeydown).toHaveBeenCalledWith(
      expect.any(KeyboardEvent),
      'row:odd',
    )
  })

  // FR-CHECK-075
  it('draws every other row when one throws in the list, and logs it once', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = throwing('row:broken')
    const items = [entry('<p>Above</p>', 'row:c'), broken, entry('<p>Below</p>', 'row:d')]
    const { row, editors, props, rerender } = setup(items)

    await waitFor(() => expect(editors()).toHaveLength(2))
    expect(row('row:broken')?.textContent).toContain(
      "This entry block can't be shown",
    )
    expect(row('row:c')?.textContent).toContain('Above')
    expect(row('row:d')?.textContent).toContain('Below')
    await userEvent.click(
      row('row:broken')?.querySelector('button') as HTMLButtonElement,
    )
    expect(props.onRemove).toHaveBeenCalledWith(broken)

    // The list changes and is drawn again; the row logs nothing more.
    await rerender({ items: [...items, entry('<p>New</p>', 'row:e')] })
    await waitFor(() => expect(editors()).toHaveLength(3))
    expect(row('row:broken')?.textContent).toContain(
      "This entry block can't be shown",
    )
    expect(loggedAbout(logged, broken)).toHaveLength(1)
  })

  // FR-CHECK-075
  it('draws every other row when one throws in its own label editor', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = { ...entry('<p>Shared label</p>', 'row:shared'), labelIsProperty: false }
    const items = [entry('<p>Kept</p>', 'row:f'), broken]
    const { row, editors } = setup(items, {
      collaborationFor: (key: string) => {
        if (key === `checklist:${broken.targetId}`) {
          throw new Error('no document for this label')
        }
        return null
      },
    })

    await waitFor(() =>
      expect(row('row:shared')?.textContent).toContain(
        "This entry block can't be shown",
      ),
    )
    expect(editors()).toHaveLength(1)
    expect(row('row:f')?.textContent).toContain('Kept')
    // The row's tick is not offered beside its placeholder.
    const tick = row('row:shared')?.querySelector<HTMLElement>(':scope > label')
    if (tick) expect(getComputedStyle(tick).visibility).toBe('hidden')
    expect(loggedAbout(logged, broken)).toHaveLength(1)
  })

  // FR-SECTION-121
  it('never runs handlers stored in an entry label', async () => {
    const hostile = entry(
      '<p>Plan <img src="x" onerror="window.__pwned=1">' +
        '<x-row-probe></x-row-probe>' +
        '<details open ontoggle="window.__pwned=2"></details></p>',
      'row:hostile',
    )
    const { row, editors } = setup([hostile, entry('<p>Other</p>', 'row:g')])

    await waitFor(() => expect(editors()).toHaveLength(2))
    expect(row('row:hostile')?.textContent).toContain('Plan')
    // An image's error and a toggle would fire within a task or two.
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect((globalThis as Pwned).__pwned).toBeUndefined()
    expect(
      row('row:hostile')?.querySelector('[onerror], [ontoggle], x-row-probe'),
    ).toBeNull()
  })
})

/*
 * FR-CHECK-084 (DR-0068 (h), 5d-1, the switch on): an entry whose label was
 * stored in a root of its own (`text:checklist:<id>`, holding names this
 * build's schema does not) opens with no notice: that root is never bound,
 * and the row shows the label's field, editable.
 */
describe('ChecklistBlock with labels stored before text:labels', () => {
  afterEach(() => {
    setLabelsInRootForTests(null)
  })

  it('never binds an entry\'s old label root, and shows the entry with no notice', async () => {
    await initWasm()
    setLabelsInRootForTests(true)
    const id = newDocumentId()
    const oldRoot = `text:checklist:${id}`
    const doc = labelsPage([], (source) => {
      const section = new Y.XmlElement('flowSection')
      const paragraph = new Y.XmlElement('paragraph')
      paragraph.insert(0, [new Y.XmlText('Stored in its own root')])
      section.insert(0, [paragraph])
      source.getXmlFragment(oldRoot).insert(0, [section])
    })
    const before = doc.getXmlFragment(oldRoot).toString()
    const props = checklistLabelProps(doc, [entryRow(id, '<p>Old</p>')])
    const { container } = render(ChecklistBlock, props)

    const editor = await waitFor(() => {
      const found = container.querySelector<HTMLElement>('.rich-text-content')
      expect(found?.textContent).toBe('<p>Old</p>')
      return found as HTMLElement
    })
    expect(editor.getAttribute('contenteditable')).toBe('true')
    expect(editor.hasAttribute('aria-describedby')).toBe(false)
    expect(container.querySelector('.rich-text-schema-note')).toBeNull()

    await userEvent.click(editor)
    await userEvent.keyboard('{End}!')

    await waitFor(() => expect(props.onSaveLabel).toHaveBeenCalled())
    const [, xml] = props.onSaveLabel.mock.calls.at(-1) as [unknown, string]
    expect(xml.startsWith(RICH_TEXT_START)).toBe(true)
    expect(doc.getXmlFragment(oldRoot).toString()).toBe(before)
  })
})
