import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import { activeSelectionReport } from '@/lib/collab/textSelectionState'
import {
  CHECKLIST_CLIPBOARD_MIME,
  serializeChecklistClipboard,
} from '@/lib/editor/checklistClipboard'
import type { ChecklistItemState } from '@/lib/models/checklist'
import { documentId, newColumnId, trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

/*
 * Requirements: one pointer selection can cross between text sections and the
 * checklist in either direction, and pasting a copied checklist into a text
 * section asks the app to create the checklist block that holds the entries.
 */

const textA = '0190a000-0000-7000-8000-000000000801'
const checklist = '0190a000-0000-7000-8000-000000000803'
const textC = '0190a000-0000-7000-8000-000000000806'
const firstItem = '0190a000-0000-7000-8000-000000000901'
const secondItem = '0190a000-0000-7000-8000-000000000902'

function section(
  id: string,
  entry: Omit<PageSectionEntry, 'id'>,
): PageSectionEntry {
  return { id: trySectionId(id) as PageSectionEntry['id'], ...entry }
}

const sections: PageSectionEntry[] = [
  section(textA, { type: 'text', value: '<p>alpha beta gamma delta</p>' }),
  section(checklist, { type: 'checklist' }),
  section(textC, {
    type: 'text',
    value: '<p>tail text after checklist</p>',
  }),
]

function item(
  key: string,
  targetId: string,
  label: string,
): ChecklistItemState {
  return {
    key,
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

const items = [
  item('checklist:0', firstItem, 'first checklist label'),
  item(
    'checklist:1',
    secondItem,
    `second checklist label <span data-doc-ref="${firstItem}" data-doc-property="title">Related page</span>`,
  ),
]

function setup(
  onPasteChecklistSection?: (
    sectionId: string,
    entries: Array<{ html: string; text: string }>,
  ) => void,
  singlePageRoot = true,
  onCutChecklistSelection?: (
    removed: ChecklistItemState[],
    trimmed: Array<{ item: ChecklistItemState; html: string }>,
  ) => void,
) {
  const result = render(PageSectionsHarness, {
    sections,
    singlePageRoot,
    newSectionAfterKey: null,
    checklistItems: items,
    checklistSupported: true,
    onPasteChecklistSection,
    onCutChecklistSelection,
  })
  return result.container
}

async function flowAndLabels(container: HTMLElement) {
  const flow = await waitFor(() => {
    const editor = container.querySelector<HTMLElement>('[data-flow-editor]')
    if (!editor) throw new Error('flow missing')
    return editor
  })
  await waitFor(() => {
    expect(
      container.querySelectorAll('.check-row .rich-text-content'),
    ).toHaveLength(2)
  })
  return {
    flow,
    labels: [
      ...container.querySelectorAll<HTMLElement>(
        '.check-row .rich-text-content',
      ),
    ],
  }
}

describe('PageSections selection bridge', () => {
  // FR-CHECK-002, FR-SECTION-004, FR-SECTION-007, FR-SECTION-030,
  // FR-SECTION-031
  it('selects from a text section into checklist labels', async () => {
    const onCut = vi.fn()
    const container = setup(undefined, true, onCut)
    const { labels } = await flowAndLabels(container)
    const paragraph = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(
        `[data-page-section="${textA}"] p`,
      )
      if (!element) throw new Error('text paragraph missing')
      return element
    })
    const flow = paragraph.closest<HTMLElement>('[data-flow-editor]')
    const secondLabel = labels[1]
    const nestedReference =
      secondLabel?.querySelector<HTMLElement>('[data-doc-ref]')
    if (!flow || !secondLabel || !nestedReference) {
      throw new Error('target missing')
    }

    // Coordinates are resolved against each step's own target, so the gesture
    // keeps pointing at the text even if an editor is still mounting.
    await userEvent.pointer([
      {
        target: paragraph,
        coords: { x: 4, y: paragraph.getBoundingClientRect().height / 2 },
        keys: '[MouseLeft>]',
      },
      {
        target: nestedReference,
        coords: {
          x: nestedReference.getBoundingClientRect().width / 2,
          y: nestedReference.getBoundingClientRect().height / 2,
        },
      },
      {
        target: nestedReference,
        coords: {
          x: nestedReference.getBoundingClientRect().width / 2,
          y: nestedReference.getBoundingClientRect().height / 2,
        },
        keys: '[/MouseLeft]',
      },
    ])

    const selected = await waitFor(() => {
      const text = window.getSelection()?.toString() ?? ''
      expect(text).toContain('alpha beta')
      expect(text).toContain('first checklist label')
      expect(text).toContain('second checklist label')
      return text
    })

    const copied = new DataTransfer()
    const copy = new ClipboardEvent('copy', { bubbles: true, cancelable: true })
    // Firefox ignores `clipboardData` in the init dictionary.
    Object.defineProperty(copy, 'clipboardData', { value: copied })
    flow.dispatchEvent(copy)
    expect(copy.defaultPrevented).toBe(true)
    expect(copied.getData('text/html')).toContain(`data-doc-ref="${firstItem}"`)
    expect(copied.getData('text/html')).toContain('data-doc-property="title"')
    expect(copied.getData('text/html')).not.toContain('data-section-id')

    const data = new DataTransfer()
    const cut = new ClipboardEvent('cut', { bubbles: true, cancelable: true })
    Object.defineProperty(cut, 'clipboardData', { value: data })
    flow.dispatchEvent(cut)
    expect(cut.defaultPrevented).toBe(true)
    expect(data.getData('text/plain')).toBe(selected)
    // Each owner removes its own part: the page editor trims its text, and
    // the checklist hands its whole and partly selected entries to the page.
    await waitFor(() => {
      expect(
        container.querySelector(`[data-page-section="${textA}"] p`),
      ).toHaveTextContent('')
    })
    expect(
      container.querySelector(`[data-page-section="${textC}"] p`),
    ).toHaveTextContent('tail text after checklist')
    expect(onCut).toHaveBeenCalledTimes(1)
    const [removed, trimmed] = onCut.mock.calls[0] ?? []
    expect(removed.map((entry: ChecklistItemState) => entry.key)).toEqual([
      'checklist:0',
    ])
    expect(trimmed).toHaveLength(1)
    expect(trimmed[0].item.key).toBe('checklist:1')
    expect(trimmed[0].html).not.toContain('second checklist label')
  })

  // FR-PRESENCE-010, FR-PRESENCE-012, FR-PRESENCE-013
  it('builds one ordered report across a text section and checklist labels', async () => {
    const container = setup()
    const { labels } = await flowAndLabels(container)
    const paragraph = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(
        `[data-page-section="${textA}"] p`,
      )
      if (!element) throw new Error('text paragraph missing')
      return element
    })
    const secondLabel = labels[1]
    const nestedReference =
      secondLabel?.querySelector<HTMLElement>('[data-doc-ref]')
    if (!paragraph.firstChild || !secondLabel || !nestedReference) {
      throw new Error('target missing')
    }
    const range = document.createRange()
    range.setStart(paragraph.firstChild, 0)
    range.setEndAfter(nestedReference)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    const parts = activeSelectionReport()?.parts ?? []

    expect(parts.map((part) => part.block)).toEqual([
      textA,
      `checklist:${firstItem}`,
      `checklist:${secondItem}`,
      `checklist:${secondItem}`,
    ])
    expect(parts.at(-1)).toMatchObject({
      kind: 'opaque',
      reference: { kind: 'document', index: 0 },
    })
    expect(JSON.stringify(parts)).not.toContain('Related page')
  })

  // FR-SECTION-019
  it('grows a selection into a widget without collapsing it', async () => {
    const container = setup()
    const { labels } = await flowAndLabels(container)
    const paragraph = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(
        `[data-page-section="${textA}"] p`,
      )
      if (!element) throw new Error('text paragraph missing')
      return element
    })
    const firstLabel = labels[0]
    const labelText = firstLabel?.querySelector('p')
    if (!firstLabel || !labelText) throw new Error('checklist label missing')

    const start = paragraph.getBoundingClientRect()
    const end = labelText.getBoundingClientRect()
    const startX = start.left + 4
    const endX = end.left + end.width / 2
    const pointer = (
      type: string,
      x: number,
      y: number,
      buttons: number,
    ): PointerEvent =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 7,
        pointerType: 'mouse',
        button: 0,
        buttons,
        clientX: x,
        clientY: y,
      })
    const frame = (): Promise<void> =>
      new Promise((resolve) => requestAnimationFrame(() => resolve()))

    paragraph.dispatchEvent(
      pointer('pointerdown', startX, start.top + start.height / 2, 1),
    )
    await frame()
    const samples: string[] = []
    const reportSizes: number[] = []
    for (let step = 1; step <= 12; step++) {
      const x = startX + ((endX - startX) * step) / 12
      const y =
        start.top +
        start.height / 2 +
        ((end.top + end.height / 2 - start.top - start.height / 2) * step) / 12
      const target = document.elementFromPoint(x, y) ?? container
      target.dispatchEvent(pointer('pointermove', x, y, 1))
      await frame()
      await frame()
      // Publishing must not re-seat the native range mid-drag (FR-PRESENCE-015).
      reportSizes.push(activeSelectionReport()?.parts.length ?? 0)
      samples.push(window.getSelection()?.toString() ?? '')
    }
    const endTarget =
      document.elementFromPoint(endX, end.top) ?? container
    endTarget.dispatchEvent(pointer('pointerup', endX, end.top, 0))

    const firstSpanning = samples.findIndex((text) => text.includes('alpha'))
    expect(firstSpanning).toBeGreaterThanOrEqual(0)
    // Once the selection reaches the paragraph it must keep growing through
    // the checklist instead of snapping back to the widget's first entry for a
    // frame.
    for (const text of samples.slice(firstSpanning)) {
      expect(text).toContain('alpha')
    }
    expect(samples.at(-1)).toContain('first checklist label')
    expect(reportSizes.some((size) => size > 1)).toBe(true)
  })

  // FR-CHECK-002, FR-SECTION-004
  it('selects from a checklist label into a later text section', async () => {
    const container = setup()
    const { labels } = await flowAndLabels(container)
    const secondLabel = labels[1]
    const tailParagraph = await waitFor(() => {
      const paragraph = container.querySelector<HTMLElement>(
        `[data-page-section="${textC}"] p`,
      )
      if (!paragraph) throw new Error('tail paragraph missing')
      return paragraph
    })
    const tailFlow = tailParagraph.closest<HTMLElement>('[data-flow-editor]')
    if (!secondLabel || !tailFlow) throw new Error('target missing')

    await userEvent.pointer([
      {
        target: secondLabel,
        coords: {
          x: 2,
          y: secondLabel.getBoundingClientRect().height / 2,
        },
        keys: '[MouseLeft>]',
      },
      {
        target: tailParagraph,
        coords: {
          x: tailParagraph.getBoundingClientRect().width - 4,
          y: tailParagraph.getBoundingClientRect().height / 2,
        },
      },
      { keys: '[/MouseLeft]' },
    ])

    await waitFor(() => {
      const selected = window.getSelection()?.toString() ?? ''
      expect(selected).toContain('second checklist label')
      expect(selected).toContain('tail text')
    })
  })

  // FR-SECTION-004, FR-EDITOR-006
  it('keeps an upward drag anchored in the checklist with the toolbar above the entire range', async () => {
    const container = setup()
    // Leave room above the page so the floating toolbar can sit above the
    // whole range. Without it the range starts at the viewport edge and the
    // toolbar correctly flips below.
    container.style.paddingTop = '80px'
    const { labels } = await flowAndLabels(container)
    const label = labels[0]?.querySelector('p')
    const above = container.querySelector(`[data-page-section="${textA}"] p`)
    if (!label || !above) throw new Error('Selection endpoints missing')
    await userEvent.pointer([
      {
        target: label,
        coords: { x: 80, y: label.getBoundingClientRect().height / 2 },
        keys: '[MouseLeft>]',
      },
      {
        target: above,
        coords: { x: 1, y: above.getBoundingClientRect().height / 2 },
      },
      {
        target: above,
        coords: { x: 1, y: above.getBoundingClientRect().height / 2 },
        keys: '[/MouseLeft]',
      },
    ])
    await waitFor(() => {
      const selection = window.getSelection()
      expect(selection?.toString()).toContain('alpha beta')
      expect(selection?.toString()).toContain('first')
      expect(label.contains(selection?.anchorNode ?? null)).toBe(true)
    })
    // The test helper's final step does not emit the pointerup the bridge
    // finishes on, so deliver it after the range has settled.
    window.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        button: 0,
        pointerId: 1,
        pointerType: 'mouse',
      }),
    )
    await waitFor(() => {
      const selection = window.getSelection()
      const toolbar = document.body.querySelector<HTMLElement>(
        ':scope > .rich-text-toolbar',
      )
      expect(toolbar?.style.visibility).toBe('visible')
      const top = selection?.getRangeAt(0).getBoundingClientRect().top ?? 0
      expect(toolbar?.getBoundingClientRect().bottom).toBeLessThan(top)
    })
  })

  // FR-EDITOR-006
  it('keeps a multi-entry checklist selection above its first line', async () => {
    const container = setup()
    const { labels } = await flowAndLabels(container)
    const first = labels[0]?.querySelector('p')
    const last = labels[1]?.querySelector('p')
    if (!first || !last) throw new Error('Selection endpoints missing')
    await userEvent.pointer([
      {
        target: last,
        coords: { x: 80, y: last.getBoundingClientRect().height / 2 },
        keys: '[MouseLeft>]',
      },
      {
        target: first,
        coords: { x: 1, y: first.getBoundingClientRect().height / 2 },
      },
      {
        target: first,
        coords: { x: 1, y: first.getBoundingClientRect().height / 2 },
        keys: '[/MouseLeft]',
      },
    ])
    await waitFor(() => {
      const selected = window.getSelection()?.toString() ?? ''
      expect(selected).toContain('first checklist label')
      expect(selected).toContain('second')
    })
    window.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        button: 0,
        pointerId: 1,
        pointerType: 'mouse',
      }),
    )
    const firstLineTop = labels[0]?.getBoundingClientRect().top ?? 0
    await waitFor(() => {
      const toolbar = document.body.querySelector<HTMLElement>(
        ':scope > .rich-text-toolbar',
      )
      expect(toolbar?.style.visibility).toBe('visible')
      expect(toolbar?.getBoundingClientRect().bottom).toBeLessThan(firstLineTop)
    })
  })

  // FR-EDITOR-012
  it('formats text around a reference without changing the reference', async () => {
    const container = setup()
    const { labels } = await flowAndLabels(container)
    const label = labels[1]
    if (!label) throw new Error('Label missing')
    label.focus()
    const range = document.createRange()
    range.selectNodeContents(label)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))

    const bold = await waitFor(() => {
      const button = document.body.querySelector<HTMLElement>(
        ':scope > .rich-text-toolbar button[aria-label="Bold"]',
      )
      if (!button) throw new Error('bold button missing')
      return button
    })
    await userEvent.click(bold)

    await waitFor(() => {
      const reference = label.querySelector<HTMLElement>('[data-doc-ref]')
      expect(reference?.getAttribute('data-doc-ref')).toBe(firstItem)
      expect(reference?.closest('strong')).toBeNull()
      expect(label.querySelector('strong')?.textContent).toContain(
        'second checklist label',
      )
    })
  })

  // FR-CHECK-013
  it('keeps a clicked checklist entry in place and places its caret', async () => {
    const container = setup()
    const { labels } = await flowAndLabels(container)
    const label = labels[0]
    const row = label?.closest<HTMLElement>('.check-row')
    if (!label || !row) throw new Error('Label missing')
    const before = row.getBoundingClientRect().top

    await userEvent.click(label)
    await waitFor(() => {
      expect(
        container.querySelector('.page-selection-bridge'),
      ).not.toHaveAttribute('contenteditable')
      expect(row.getBoundingClientRect().top).toBeCloseTo(before, 0)
    })
    await userEvent.keyboard('!')
    expect(label.textContent).toContain('!')
  })

  // FR-EDITOR-013
  it('keeps the native page editor editable on a press inside one editor', async () => {
    const container = setup(undefined, false)
    const flow = await waitFor(() => {
      const element = container.querySelector<HTMLElement>('[data-flow-editor]')
      if (!element) throw new Error('flow editor missing')
      return element
    })
    const paragraph = flow.querySelector<HTMLElement>('p')
    if (!paragraph) throw new Error('page paragraph missing')

    await userEvent.pointer([
      {
        target: paragraph,
        coords: { x: 20, y: 8 },
        keys: '[MouseLeft>]',
      },
    ])

    // A press that stays inside one editor must not make an ancestor editable:
    // Firefox then treats the second click as a new caret instead of selecting
    // the word under the pointer.
    expect(
      container.querySelector('.page-selection-bridge'),
    ).not.toHaveAttribute('contenteditable')

    await userEvent.pointer([{ keys: '[/MouseLeft]' }])
  })

  // FR-SECTION-021, FR-TABLE-008
  it('keeps a press inside a table widget out of the page selection bridge', async () => {
    const tableId = '0190a000-0000-7000-8000-000000000807'
    const tableSections: PageSectionEntry[] = [
      section(textA, { type: 'text', value: '<p>alpha beta gamma delta</p>' }),
      section(tableId, {
        type: 'table',
        table: {
          columns: [
            { id: newColumnId(), name: 'Name', type: 'string' as const },
          ],
          rows: [{ $ref: documentId('0190a000-0000-7000-8000-000000000808') }],
          cells: {},
        },
      }),
    ]
    const { container } = render(PageSectionsHarness, {
      sections: tableSections,
      singlePageRoot: true,
      newSectionAfterKey: null,
    })
    const cell = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(
        `[data-page-section="${tableId}"] tbody td`,
      )
      if (!element) throw new Error('table cell missing')
      return element
    })
    cell.textContent = 'cell text'
    // The app's cell is a focusable element inside the widget frame.
    cell.tabIndex = 0
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur()
    }

    await userEvent.pointer([
      {
        target: cell,
        coords: { x: 4, y: cell.getBoundingClientRect().height / 2 },
        keys: '[MouseLeft>]',
      },
    ])

    // A press in the opaque widget must leave the frame and the page editor
    // alone, or releasing the press moves focus and the caret back to the page.
    expect(
      container.querySelector('.page-selection-bridge'),
    ).not.toHaveAttribute('contenteditable')
    expect(document.activeElement).toBe(cell)

    await userEvent.pointer([{ keys: '[/MouseLeft]' }])
    expect(document.activeElement).toBe(cell)
  })

  // FR-CHECK-007
  it('asks for a checklist block when pasting a checklist into text', async () => {
    const onPasteChecklistSection = vi.fn()
    const container = setup(onPasteChecklistSection)
    const { flow } = await flowAndLabels(container)
    flow.focus()
    const paragraph = flow.querySelector<HTMLElement>(
      `[data-page-section="${textA}"] p`,
    )
    const text = paragraph?.firstChild
    if (!text) throw new Error('text missing')
    const range = document.createRange()
    range.setStart(text, 0)
    range.collapse(true)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    const entries = [
      { html: '<p>Buy milk</p>', text: 'Buy milk' },
      { html: '<p>Ship release</p>', text: 'Ship release' },
    ]
    const data = new DataTransfer()
    data.setData(CHECKLIST_CLIPBOARD_MIME, serializeChecklistClipboard(entries))
    const paste = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
    })
    // A synthetic clipboard event has no OS clipboard access in Firefox.
    Object.defineProperty(paste, 'clipboardData', { value: data })
    flow.dispatchEvent(paste)

    expect(onPasteChecklistSection).toHaveBeenCalledOnce()
    expect(onPasteChecklistSection).toHaveBeenCalledWith(textA, entries)
    expect(flow.textContent).toContain('alpha beta gamma delta')
    expect(flow.textContent).not.toContain('Buy milk')
  })
})
