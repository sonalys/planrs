import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, userEvent } from 'vitest/browser'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { activeSelectionReport } from '@/lib/collab/textSelectionState'
import {
  CHECKLIST_CLIPBOARD_MIME,
  serializeChecklistClipboard,
} from '@/lib/editor/checklistClipboard'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import {
  documentId,
  newColumnId,
  newRowId,
  type SectionId,
  trySectionId,
  userId,
} from '@/lib/models/ids'
import type { PageSectionEntry, TableSectionConfig } from '@/lib/models/types'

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
  onCutChecklistSelection?: (removed: ChecklistItemState[]) => void,
) {
  const result = render(PageSectionsHarness, {
    sections,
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
    const container = setup(undefined, onCut)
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
    const [removed] = onCut.mock.calls[0] ?? []
    expect(removed.map((entry: ChecklistItemState) => entry.key)).toEqual([
      'checklist:0',
    ])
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
    const container = setup()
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
    const tableConfig: TableSectionConfig = {
      columns: [{ id: newColumnId(), name: 'Name', type: 'string' }],
      rows: [{ id: newRowId(), cells: {} }],
    }
    const tableSections: PageSectionEntry[] = [
      section(textA, { type: 'text', value: '<p>alpha beta gamma delta</p>' }),
      section(tableId, { type: 'table' }),
    ]
    const { container } = render(PageSectionsHarness, {
      sections: tableSections,
      tableConfigFor: () => tableConfig,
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
    // FR-SECTION-063: the labels arrive as the editor schema holds them, one
    // line of inline content each, not as the clipboard spelled them.
    expect(onPasteChecklistSection).toHaveBeenCalledWith(textA, [
      { html: 'Buy milk', text: 'Buy milk' },
      { html: 'Ship release', text: 'Ship release' },
    ])
    expect(flow.textContent).toContain('alpha beta gamma delta')
    expect(flow.textContent).not.toContain('Buy milk')
  })
})

describe('PageSections keyboard selection from a checklist', () => {
  const selected = (): string =>
    (window.getSelection()?.toString() ?? '').replace(/\s+/g, ' ').trim()

  function focusBlock(): Element | null {
    const node = window.getSelection()?.focusNode ?? null
    const element = node instanceof Element ? node : node?.parentElement
    return (
      element?.closest('.check-row .rich-text-content') ??
      element?.closest('p') ??
      null
    )
  }

  async function caretAtEnd(label: HTMLElement): Promise<void> {
    await userEvent.click(label)
    await userEvent.keyboard('{End}')
    await waitFor(() => {
      expect(window.getSelection()?.isCollapsed).toBe(true)
      expect(label.contains(window.getSelection()?.focusNode ?? null)).toBe(
        true,
      )
    })
  }

  // FR-CHECK-051
  it('extends a selection out of an entry with Shift+ArrowUp and back', async () => {
    const container = setup()
    const { flow, labels } = await flowAndLabels(container)
    const [first, second] = labels
    if (!first || !second) throw new Error('labels missing')
    await caretAtEnd(second)

    // Inside the entry it is an ordinary keyboard selection. The entry ends
    // with a reference, which is taken as one character.
    await userEvent.keyboard('{Shift>}{ArrowLeft}')
    await waitFor(() => expect(selected()).toBe('Related page'))
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}')
    await waitFor(() => expect(selected()).toBe('l Related page'))

    // One line up: the entry above.
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() => expect(focusBlock()).toBe(first))
    expect(selected()).toContain('second checklist label')
    expect(selected()).not.toContain('alpha')

    // Another line up: the page text above the checklist.
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() =>
      expect(focusBlock()?.textContent).toBe('alpha beta gamma delta'),
    )
    expect(selected()).toContain('first checklist label')
    expect(selected()).toContain('second checklist label')

    // And back down the same way, entry by entry.
    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() => expect(focusBlock()).toBe(first))
    expect(selected()).not.toContain('alpha')
    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() => expect(focusBlock()).toBe(second))
    expect(selected()).not.toContain('first checklist label')

    await userEvent.keyboard('{/Shift}')
    // The page text was never edited by the selection keys.
    expect(flow.textContent).toContain('alpha beta gamma delta')
    expect(first.textContent).toContain('first checklist label')
  })

  // FR-CHECK-051
  it('extends a selection past the last entry with Shift+ArrowRight and Shift+ArrowDown', async () => {
    const container = setup()
    const { labels } = await flowAndLabels(container)
    const [first, second] = labels
    if (!first || !second) throw new Error('labels missing')
    await caretAtEnd(first)

    // The first step takes the line break, the next ones the entry below.
    await userEvent.keyboard('{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}')
    await waitFor(() => expect(selected()).toBe('se'))
    expect(focusBlock()).toBe(second)

    // One line down from the last entry: the text after the checklist.
    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() =>
      expect(focusBlock()?.textContent).toBe('tail text after checklist'),
    )
    expect(selected()).toContain('second checklist label')

    // Shrinking it back to nothing returns the caret to the entry, where the
    // next key is an ordinary selection key again.
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() => expect(focusBlock()).toBe(second))
    // Step back over what is left of the entry below and the line break.
    for (
      let step = 0;
      step < 8 && !window.getSelection()?.isCollapsed;
      step += 1
    ) {
      await userEvent.keyboard('{ArrowLeft}')
    }
    expect(window.getSelection()?.isCollapsed).toBe(true)
    expect(focusBlock()).toBe(first)
    await userEvent.keyboard('{ArrowLeft}{/Shift}')
    await waitFor(() => expect(selected()).toBe('l'))
    expect(document.activeElement).toBe(first)
  })
})

describe('PageSections ending a selection that spans editors', () => {
  const selected = (): string =>
    (window.getSelection()?.toString() ?? '').replace(/\s+/g, ' ').trim()

  async function selectUpIntoText(container: HTMLElement) {
    const { flow, labels } = await flowAndLabels(container)
    const [first] = labels
    if (!first) throw new Error('label missing')
    await userEvent.click(first)
    await userEvent.keyboard('{End}')
    await userEvent.keyboard('{Shift>}{ArrowUp}{ArrowUp}{/Shift}')
    await waitFor(() => {
      expect(selected()).toContain('first checklist label')
      expect(selected()).toMatch(/^[a-z ]+ first checklist label$/)
    })
    return { flow, first }
  }

  // FR-CHECK-052
  it('puts the caret at the end of the selection with ArrowRight', async () => {
    const { first } = await selectUpIntoText(setup())

    await userEvent.keyboard('{ArrowRight}')
    await waitFor(() => expect(window.getSelection()?.isCollapsed).toBe(true))
    expect(document.activeElement).toBe(first)

    // The entry has the caret again: a key typed now lands at its end.
    await userEvent.keyboard('!')
    await waitFor(() =>
      expect(first.textContent).toBe('first checklist label!'),
    )
  })

  // FR-CHECK-052
  it('puts the caret at the start of the selection with ArrowLeft', async () => {
    const { flow } = await selectUpIntoText(setup())
    const before = selected()

    await userEvent.keyboard('{ArrowLeft}')
    await waitFor(() => expect(window.getSelection()?.isCollapsed).toBe(true))
    expect(document.activeElement).toBe(flow)

    // The page text has the caret: a key typed now lands where the
    // selection started, in front of what was selected there.
    await userEvent.keyboard('!')
    const kept = before.replace(' first checklist label', '')
    await waitFor(() =>
      expect(flow.querySelector('p')?.textContent).toContain(`!${kept}`),
    )
  })
})

describe('PageSections drag selection beside the content', () => {
  const selected = (): string =>
    (window.getSelection()?.toString() ?? '').replace(/\s+/g, ' ').trim()

  /** Give the page margins, as the app's page has beside its text column. */
  async function withMargins() {
    const container = setup()
    container.style.padding = '40px 70px'
    const { labels } = await flowAndLabels(container)
    const paragraph = (text: string): HTMLElement => {
      const found = [...container.querySelectorAll<HTMLElement>('p')].find(
        (entry) => entry.textContent === text,
      )
      if (!found) throw new Error(`paragraph "${text}" missing`)
      return found
    }
    /** A point in the container's own box, at the height of `element`. */
    const beside = (element: HTMLElement, x: number) => {
      const box = container.getBoundingClientRect()
      const rect = element.getBoundingClientRect()
      return {
        target: container,
        coords: { x, y: rect.top - box.top + rect.height / 2 },
      }
    }
    return { container, labels, paragraph, beside }
  }

  // FR-SECTION-061
  it('follows the pointer up the left margin from a checklist entry', async () => {
    const { labels, paragraph, beside } = await withMargins()
    const [first, second] = labels
    if (!first || !second) throw new Error('labels missing')
    const top = paragraph('alpha beta gamma delta')
    const lengths: number[] = []

    await userEvent.pointer([
      {
        target: second,
        coords: { x: 60, y: second.getBoundingClientRect().height / 2 },
        keys: '[MouseLeft>]',
      },
      // Leave the content sideways first, at the same height.
      beside(second, 12),
    ])
    lengths.push(selected().length)
    await userEvent.pointer([beside(first, 12)])
    lengths.push(selected().length)
    // Beside the first entry the selection ends at the start of its line.
    expect(selected()).toContain('first checklist label')
    expect(selected()).not.toContain('alpha')

    await userEvent.pointer([beside(top, 12)])
    lengths.push(selected().length)
    expect(selected()).toContain('alpha beta gamma delta')
    expect(selected()).toContain('first checklist label')

    // Wiggling in the margin at one height changes nothing: no blinking.
    for (const x of [8, 20, 5, 30]) {
      await userEvent.pointer([beside(top, x)])
      lengths.push(selected().length)
    }
    await userEvent.pointer([{ keys: '[/MouseLeft]' }])

    expect(lengths.slice(3)).toEqual(lengths.slice(3).map(() => lengths[2]))
    // It only ever grew on the way up.
    expect(lengths).toEqual([...lengths].sort((left, right) => left - right))
    expect(lengths[0]).toBeGreaterThan(0)
  })

  // FR-SECTION-061
  it('follows the pointer up the right margin from page text', async () => {
    const { container, labels, paragraph, beside } = await withMargins()
    const [first] = labels
    if (!first) throw new Error('label missing')
    const tail = paragraph('tail text after checklist')
    const top = paragraph('alpha beta gamma delta')
    const right = container.getBoundingClientRect().width - 12

    await userEvent.pointer([
      {
        target: tail,
        coords: { x: 60, y: tail.getBoundingClientRect().height / 2 },
        keys: '[MouseLeft>]',
      },
      beside(tail, right),
      beside(first, right),
    ])
    // Right of the entry the selection ends after its text, so the entry
    // above is not in it yet but everything below is.
    await waitFor(() => expect(selected()).toContain('second checklist label'))
    expect(selected()).not.toContain('first checklist label')

    await userEvent.pointer([beside(top, right), { keys: '[/MouseLeft]' }])
    await waitFor(() => expect(selected()).toContain('first checklist label'))
    expect(selected()).not.toContain('alpha')
  })

  // FR-SECTION-070
  it('puts the caret at the start of the entry beside a press in the left margin', async () => {
    const { labels, paragraph, beside } = await withMargins()
    const [first] = labels
    if (!first) throw new Error('label missing')
    // The entry's editor last had its caret at its end, and the caret is
    // in the page text now.
    await userEvent.click(first)
    await userEvent.keyboard('{End}')
    await userEvent.click(paragraph('alpha beta gamma delta'))

    await userEvent.pointer([{ ...beside(first, 12), keys: '[MouseLeft]' }])

    await waitFor(() => expect(document.activeElement).toBe(first))
    const selection = window.getSelection()
    expect(selection?.isCollapsed).toBe(true)
    expect(first.contains(selection?.anchorNode ?? null)).toBe(true)
    // A key typed now lands in front of the entry's text.
    await userEvent.keyboard('A')
    await waitFor(() =>
      expect(first.textContent).toBe('Afirst checklist label'),
    )
  })

  // FR-CHECK-059, FR-CHECK-060, FR-SECTION-070
  it('keeps the rows their height and puts the caret in the entry beside a press after a selection across entries', async () => {
    const { container, labels, beside } = await withMargins()
    const [first, second] = labels
    if (!first || !second) throw new Error('labels missing')
    const rows = [...container.querySelectorAll<HTMLElement>('.check-row')]
    const heights = () => rows.map((row) => row.getBoundingClientRect().height)
    const before = heights()

    await userEvent.pointer([
      {
        target: first,
        coords: { x: 4, y: first.getBoundingClientRect().height / 2 },
        keys: '[MouseLeft>]',
      },
      {
        target: second,
        coords: { x: 40, y: second.getBoundingClientRect().height / 2 },
      },
      { keys: '[/MouseLeft]' },
    ])
    // The selection crosses from the first entry into the second.
    await waitFor(() => expect(selected()).toMatch(/checklist label secon/))
    expect(heights()).toEqual(before)

    // The press in the left margin ends the selection; while it is held
    // and after it lifts, no row grows.
    await userEvent.pointer([{ ...beside(second, 12), keys: '[MouseLeft>]' }])
    expect(heights()).toEqual(before)
    await userEvent.pointer([{ keys: '[/MouseLeft]' }])
    await waitFor(() => expect(document.activeElement).toBe(second))
    expect(window.getSelection()?.isCollapsed).toBe(true)
    expect(heights()).toEqual(before)

    // The entry has the caret at the start of its line.
    await userEvent.keyboard('A')
    await waitFor(() =>
      expect(second.textContent).toMatch(/^Asecond checklist label/),
    )
  })

  // FR-CHECK-061
  it('selects no text while a row is dragged by its grip across the labels', async () => {
    const { labels } = await withMargins()
    const [first, second] = labels
    const row = first?.closest<HTMLElement>('.check-row')
    const grip = row?.querySelector<HTMLElement>('.check-drag')
    if (!first || !second || !row || !grip) throw new Error('grip missing')
    const mouse = (type: string, target: Element, x: number, y: number) =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: 'mouse',
          button: 0,
          buttons: 1,
          clientX: x,
          clientY: y,
        }),
      )
    // The suite runs a touch profile, where the grip is hidden; a mouse
    // presses it in the gutter right of the row.
    const rowBox = row.getBoundingClientRect()
    const box = second.getBoundingClientRect()
    mouse('pointerdown', grip, rowBox.right + 8, rowBox.top + rowBox.height / 2)
    for (const x of [box.left + 4, box.left + 30, box.right - 4]) {
      mouse('pointermove', second, x, box.top + box.height / 2)
    }

    expect(window.getSelection()?.toString()).toBe('')
    expect(row.closest('.checklist')?.hasAttribute('contenteditable')).toBe(
      false,
    )
    mouse('pointerup', second, box.right - 4, box.top + box.height / 2)
  })

  // FR-SECTION-070
  it('puts the caret at the end of the entry beside a press in the right margin', async () => {
    const { container, labels, beside } = await withMargins()
    const [first] = labels
    if (!first) throw new Error('label missing')
    const right = container.getBoundingClientRect().width - 12

    await userEvent.pointer([{ ...beside(first, right), keys: '[MouseLeft]' }])

    await waitFor(() => expect(document.activeElement).toBe(first))
    await userEvent.keyboard('Z')
    await waitFor(() =>
      expect(first.textContent).toBe('first checklist labelZ'),
    )
  })

  // FR-SECTION-070
  it('puts the caret at the start of the text line beside a press in the left margin', async () => {
    const { labels, paragraph, beside } = await withMargins()
    const [first] = labels
    if (!first) throw new Error('label missing')
    const top = paragraph('alpha beta gamma delta')
    await userEvent.click(first)

    await userEvent.pointer([{ ...beside(top, 12), keys: '[MouseLeft]' }])

    await waitFor(() =>
      expect(top.contains(window.getSelection()?.anchorNode ?? null)).toBe(
        true,
      ),
    )
    await userEvent.keyboard('Q')
    await waitFor(() => expect(top.textContent).toBe('Qalpha beta gamma delta'))
  })

  // FR-SECTION-070
  it('puts the caret in the entry of a row pressed between its controls', async () => {
    const { labels, paragraph } = await withMargins()
    const [first] = labels
    const row = first?.closest<HTMLElement>('.check-row')
    const box = row?.querySelector('input[type="checkbox"]')
    if (!first || !row || !box) throw new Error('row missing')
    await userEvent.click(first)
    await userEvent.keyboard('{End}')
    await userEvent.click(paragraph('alpha beta gamma delta'))

    // The strip between the checkbox and the label is the row's own box.
    const rowBox = row.getBoundingClientRect()
    const gap =
      (box.getBoundingClientRect().right + first.getBoundingClientRect().left) /
      2
    const x = gap - rowBox.left
    const y = rowBox.height / 2
    expect(
      document
        .elementFromPoint(rowBox.left + x, rowBox.top + y)
        ?.matches('.check-row, .check-row-content, .check-row-actions'),
    ).toBe(true)
    await userEvent.pointer([
      { target: row, coords: { x, y }, keys: '[MouseLeft]' },
    ])

    await waitFor(() => expect(document.activeElement).toBe(first))
    await userEvent.keyboard('A')
    await waitFor(() =>
      expect(first.textContent).toBe('Afirst checklist label'),
    )
  })

  // FR-CHECK-053
  it('keeps the selection out of the checkbox label for a press that moves', async () => {
    const { labels, paragraph } = await withMargins()
    const [first] = labels
    const row = first?.closest<HTMLElement>('.check-row')
    const boxLabel = row?.querySelector<HTMLElement>(':scope > label')
    if (!first || !row || !boxLabel) throw new Error('row missing')
    const top = paragraph('alpha beta gamma delta')
    await userEvent.click(top)

    // The top edge of the label, above the checkbox; the hand moves a
    // little before it lifts.
    await userEvent.pointer([
      { target: boxLabel, coords: { x: 6, y: 1 }, keys: '[MouseLeft>]' },
      { target: boxLabel, coords: { x: 8, y: 1 } },
      { keys: '[/MouseLeft]' },
    ])

    const selection = window.getSelection()
    expect(boxLabel.contains(selection?.anchorNode ?? null)).toBe(false)
    expect(row.contains(selection?.anchorNode ?? null)).toBe(false)
    // The selection is where it was, in the text.
    expect(top.contains(selection?.anchorNode ?? null)).toBe(true)
  })

  // FR-SECTION-074
  it('keeps a press in the gap above a checklist from the browser', async () => {
    const { container, labels, paragraph } = await withMargins()
    const [first] = labels
    const frame = first?.closest<HTMLElement>('[data-section-widget-frame]')
    if (!first || !frame) throw new Error('checklist missing')
    await userEvent.click(paragraph('alpha beta gamma delta'))

    // A point of the page editor's own box, just above the checklist.
    const flow = container.querySelector<HTMLElement>('[data-flow-editor]')
    if (!flow) throw new Error('page editor missing')
    const box = frame.getBoundingClientRect()
    const origin = flow.getBoundingClientRect()
    const x = box.left + box.width / 2
    let y = box.top - 1
    while (y > box.top - 12 && document.elementFromPoint(x, y) !== flow) y -= 1
    expect(document.elementFromPoint(x, y)).toBe(flow)

    let prevented: boolean | null = null
    const watch = (event: MouseEvent): void => {
      prevented = event.defaultPrevented
    }
    window.addEventListener('mousedown', watch)
    try {
      await userEvent.pointer([
        {
          target: flow,
          coords: { x: x - origin.left, y: y - origin.top },
          keys: '[MouseLeft>]',
        },
      ])
      // The browser is not left to answer the press: held, the selection is
      // not in the checklist below.
      expect(prevented).toBe(true)
      expect(frame.contains(window.getSelection()?.anchorNode ?? null)).toBe(
        false,
      )
      await userEvent.pointer([{ keys: '[/MouseLeft]' }])
    } finally {
      window.removeEventListener('mousedown', watch)
    }
    // Released, the caret is in the text above, not in the checklist.
    await waitFor(() => {
      const anchor = window.getSelection()?.anchorNode ?? null
      expect(flow.contains(anchor)).toBe(true)
      expect(frame.contains(anchor)).toBe(false)
    })
  })

  // FR-SECTION-070
  it('leaves a press above the content alone', async () => {
    const { container, labels } = await withMargins()
    const [first] = labels
    if (!first) throw new Error('label missing')
    await userEvent.click(first)
    await userEvent.keyboard('{End}')

    // The container's top padding: beside no line of the page.
    await userEvent.pointer([
      { target: container, coords: { x: 12, y: 6 }, keys: '[MouseLeft]' },
    ])
    await userEvent.keyboard('Z')

    // No caret was placed in the text below, so the key changed nothing
    // there.
    expect(container.textContent).not.toContain('Zalpha')
    expect(container.textContent).not.toContain('Zfirst')
  })

  // FR-SECTION-071
  it('follows a drag from the left margin into the text', async () => {
    const { container, paragraph, beside } = await withMargins()
    const top = paragraph('alpha beta gamma delta')
    const word = document.createRange()
    const text = top.firstChild
    if (!text) throw new Error('text missing')
    word.setStart(text, 'alpha beta '.length)
    word.setEnd(text, 'alpha beta gamma'.length)
    const gamma = word.getBoundingClientRect()
    const box = container.getBoundingClientRect()

    await userEvent.pointer([
      { ...beside(top, 12), keys: '[MouseLeft>]' },
      beside(top, 30),
      beside(top, gamma.left - box.left - 1),
      { keys: '[/MouseLeft]' },
    ])

    // From the start of the line to the pointer, inside the text.
    await waitFor(() => expect(selected()).toBe('alpha beta'))
  })

  // FR-SECTION-071
  it('selects whole lines for a drag that starts in the left margin', async () => {
    const { labels, paragraph, beside } = await withMargins()
    const [first, second] = labels
    if (!first || !second) throw new Error('labels missing')
    const top = paragraph('alpha beta gamma delta')

    await userEvent.pointer([
      { ...beside(top, 12), keys: '[MouseLeft>]' },
      beside(first, 12),
      beside(second, 12),
      { keys: '[/MouseLeft]' },
    ])

    // From the start of the first line to the start of the second entry.
    await waitFor(() => expect(selected()).toContain('first checklist label'))
    expect(selected()).toContain('alpha beta gamma delta')
    expect(selected()).not.toContain('second checklist label')
  })

  // FR-SECTION-069
  it('ends at the pointer under a bar that covers the text', async () => {
    const { labels, paragraph } = await withMargins()
    const [first] = labels
    if (!first) throw new Error('label missing')
    const top = paragraph('alpha beta gamma delta')
    // A bar over the first paragraph, as the app's top bar is over the text
    // that has scrolled under it.
    const rect = top.getBoundingClientRect()
    const bar = document.createElement('div')
    bar.style.cssText = `position:fixed;left:0;right:0;top:${rect.top - 4}px;height:${rect.height + 8}px;background:#888;z-index:50`
    document.body.append(bar)
    try {
      // The pointer's place in the covered line: between "beta" and "gamma".
      const word = document.createRange()
      const text = top.firstChild
      if (!text) throw new Error('text missing')
      word.setStart(text, 'alpha beta '.length)
      word.setEnd(text, 'alpha beta gamma'.length)
      const gamma = word.getBoundingClientRect()
      const lengths: number[] = []

      await userEvent.pointer([
        {
          target: first,
          coords: { x: 60, y: first.getBoundingClientRect().height / 2 },
          keys: '[MouseLeft>]',
        },
        { target: bar, coords: { x: gamma.left - 1, y: rect.height / 2 + 4 } },
      ])
      lengths.push(selected().length)
      // It ends where the pointer is, not at an end of the paragraph.
      expect(selected()).toContain('gamma delta')
      expect(selected()).not.toContain('beta')

      // Moving along the bar moves the end along the line under it.
      for (const x of [gamma.left + 2, gamma.left - 1]) {
        await userEvent.pointer([
          { target: bar, coords: { x, y: rect.height / 2 + 4 } },
        ])
        lengths.push(selected().length)
      }
      await userEvent.pointer([{ keys: '[/MouseLeft]' }])
      expect(lengths[2]).toBe(lengths[0])
      expect(Math.abs(lengths[0] - lengths[1])).toBeLessThanOrEqual(1)
      expect(selected()).toContain('gamma delta')
      expect(selected()).not.toContain('beta')
    } finally {
      bar.remove()
    }
  })
})

describe('PageSections caret after a block from a press beside it', () => {
  const tableBlock = '0190a000-0000-7000-8000-000000000a01'
  const viewBlock = '0190a000-0000-7000-8000-000000000a02'
  const canvasBlock = '0190a000-0000-7000-8000-000000000a03'
  const imageBlock = '0190a000-0000-7000-8000-000000000a04'
  const emptyChecklist = '0190a000-0000-7000-8000-000000000a05'
  const tailText = '0190a000-0000-7000-8000-000000000a06'

  const blockTableConfig: TableSectionConfig = {
    columns: [{ id: newColumnId(), name: 'Name', type: 'string' }],
    rows: [{ id: newRowId(), cells: {} }],
  }

  const blocks: PageSectionEntry[] = [
    section(textA, { type: 'text', value: '<p>alpha beta gamma delta</p>' }),
    section(checklist, { type: 'checklist' }),
    section(tableBlock, { type: 'table' }),
    section(viewBlock, {
      type: 'view',
      view: {
        $ref: documentId('0190a000-0000-7000-8000-000000000a12'),
        block: trySectionId(textA) as SectionId,
      },
    }),
    section(canvasBlock, { type: 'canvas' }),
    // Narrower than the page: the block hugs the image (FR-IMAGE-010).
    // Nothing serves the blob, so its message stands in the image's box.
    section(imageBlock, {
      type: 'image',
      image: {
        blob: documentId('0190a000-0000-7000-8000-000000000a13'),
        alt: 'Plan',
        width: 200,
        height: 100,
      },
    }),
    section(emptyChecklist, { type: 'checklist' }),
    section(tailText, {
      type: 'text',
      value: '<p>tail text after the blocks</p>',
    }),
  ]

  async function setupBlocks() {
    const onRemoveBlockEnd = vi.fn()
    const { container } = render(PageSectionsHarness, {
      sections: blocks,
      newSectionAfterKey: null,
      checklistItems: items,
      checklistItemsFor: (id: string) => (id === checklist ? items : []),
      tableConfigFor: () => blockTableConfig,
      checklistSupported: true,
      onRemoveBlockEnd,
    })
    // Margins beside the text column, as the app's page has.
    container.style.padding = '40px 30px'
    const { labels } = await flowAndLabels(container)
    /** The image's box; the element showing it changes once it settles. */
    const picture = (): DOMRect => {
      const found = container.querySelector<HTMLElement>(
        '.image-section .image-block-focus',
      )
      if (!found) throw new Error('image missing')
      return found.getBoundingClientRect()
    }
    await waitFor(() => expect(picture().height).toBeGreaterThan(0))
    const block = (id: string): HTMLElement => {
      const found = container.querySelector<HTMLElement>(
        `[data-page-section="${id}"]`,
      )
      if (!found) throw new Error(`block ${id} missing`)
      return found
    }
    const caretOf = (id: string): HTMLElement => {
      const found = block(id).querySelector<HTMLElement>(
        `[data-block-end="${id}"]`,
      )
      if (!found) throw new Error(`caret after ${id} missing`)
      return found
    }
    const startOf = (id: string): HTMLElement => {
      const found = block(id).querySelector<HTMLElement>(
        `[data-block-start="${id}"]`,
      )
      if (!found) throw new Error(`caret before ${id} missing`)
      return found
    }
    /** A real mouse press at a point of the viewport. */
    const press = async (x: number, y: number): Promise<void> => {
      const box = container.getBoundingClientRect()
      await userEvent.pointer([
        {
          target: container,
          coords: { x: x - box.left, y: y - box.top },
          keys: '[MouseLeft]',
        },
      ])
    }
    return {
      container,
      labels,
      picture,
      block,
      caretOf,
      startOf,
      press,
      onRemoveBlockEnd,
    }
  }

  /**
   * The caret is beside the block, and no text caret is left inside the
   * block: the only selection is the collapsed one inside the caret itself,
   * where the browser draws its caret (FR-SECTION-097).
   */
  async function expectCaretAfter(
    block: HTMLElement,
    caret: HTMLElement,
  ): Promise<void> {
    await waitFor(() => expect(document.activeElement).toBe(caret))
    const frame = block.closest('[data-section-widget-frame]')
    expect(frame).not.toBeNull()
    const selection = window.getSelection()
    expect(selection?.isCollapsed).toBe(true)
    expect(caret.contains(selection?.anchorNode ?? null)).toBe(true)
    expect(caret.contains(selection?.focusNode ?? null)).toBe(true)
  }

  // FR-SECTION-083, FR-SECTION-010
  it('puts the caret after a table, a view, a canvas, an image, or an empty checklist from a press in the right margin', async () => {
    const { container, block, caretOf, press, onRemoveBlockEnd } =
      await setupBlocks()
    const right = container.getBoundingClientRect().right - 10
    const ids = [tableBlock, viewBlock, canvasBlock, imageBlock, emptyChecklist]
    for (const id of ids) {
      const element = block(id)
      const box = element.getBoundingClientRect()
      expect(box.height, id).toBeGreaterThan(0)
      expect(box.right, id).toBeLessThan(right)

      await press(right, box.top + box.height / 2)

      await expectCaretAfter(element, caretOf(id))
      // FR-SECTION-010: Backspace there removes the block.
      await userEvent.keyboard('{Backspace}')
      expect(onRemoveBlockEnd).toHaveBeenLastCalledWith(id)
    }
    expect(onRemoveBlockEnd).toHaveBeenCalledTimes(ids.length)
  })

  // FR-SECTION-115, FR-SECTION-097
  it('shows the caret after a block from the press itself, near the block and far from it', async () => {
    const { container, block, caretOf, press } = await setupBlocks()
    // The wide margin a wide window leaves beside the page column.
    container.style.paddingRight = '320px'
    const ids = [tableBlock, viewBlock, canvasBlock, imageBlock, emptyChecklist]
    for (const id of ids) {
      for (const far of [false, true]) {
        const caret = caretOf(id)
        const box = block(id).getBoundingClientRect()
        const x = far
          ? container.getBoundingClientRect().right - 10
          : box.right + 16
        // What the press leaves once the page has handled it, before the
        // browser does anything more: a browser that does not put a cleared
        // selection back would show no caret at all from here.
        let shown: boolean | null = null
        const watch = (): void => {
          const selection = window.getSelection()
          shown =
            document.activeElement === caret &&
            selection?.rangeCount === 1 &&
            selection.isCollapsed &&
            caret.contains(selection.anchorNode)
        }
        window.addEventListener('mousedown', watch)
        try {
          await press(x, box.top + box.height / 2)
        } finally {
          window.removeEventListener('mousedown', watch)
        }
        expect(shown, `${id} ${far ? 'far from' : 'near'} the block`).toBe(true)
        await expectCaretAfter(block(id), caret)
      }
    }
  })

  // FR-SECTION-083, FR-SECTION-050
  it('puts the caret just right of a narrow image from a press beside it in its frame', async () => {
    const { block, caretOf, picture, press, onRemoveBlockEnd } =
      await setupBlocks()
    const element = block(imageBlock)
    const frame = element.closest<HTMLElement>('[data-section-widget-frame]')
    const image = picture()
    const x = image.right + 30
    const y = image.top + image.height / 2
    // The blank space beside the image is the block's frame, not the margin.
    const hit = document.elementFromPoint(x, y)
    expect(frame?.contains(hit)).toBe(true)
    expect(element.contains(hit)).toBe(false)

    await press(x, y)

    const caret = caretOf(imageBlock)
    await expectCaretAfter(element, caret)
    // FR-SECTION-050: a bar just right of the image, as tall as the image.
    await waitFor(() => {
      const shown = picture()
      const bar = caret.getBoundingClientRect()
      expect(bar.left).toBeGreaterThanOrEqual(shown.right)
      expect(bar.left).toBeLessThanOrEqual(shown.right + 6)
      expect(Math.abs(bar.top - shown.top)).toBeLessThanOrEqual(1)
      expect(Math.abs(bar.bottom - shown.bottom)).toBeLessThanOrEqual(1)
      expect(bar.width).toBeGreaterThan(0)
    })
    // FR-SECTION-010: Delete there removes the block as Backspace does.
    await userEvent.keyboard('{Delete}')
    expect(onRemoveBlockEnd).toHaveBeenCalledWith(imageBlock)
  })

  // FR-SECTION-050, FR-SECTION-097
  it('draws the caret after an image in the page text color in light, dark, and forced colors', async () => {
    const { container, caretOf, picture, press } = await setupBlocks()
    const image = picture()
    await press(image.right + 30, image.top + image.height / 2)
    const caret = caretOf(imageBlock)
    await waitFor(() => expect(document.activeElement).toBe(caret))
    const swatch = document.createElement('span')
    container.append(swatch)
    const colorOf = (value: string): string => {
      swatch.style.color = value
      return getComputedStyle(swatch).color
    }
    // The provider's session type is only declared for its own test context.
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    const emulate = (features: Array<{ name: string; value: string }>) =>
      session.send('Emulation.setEmulatedMedia', { features })
    // The browser's caret takes the caret position's text color (its
    // caret-color is left at auto), as the caret in the page's text does.
    const caretColor = (): string => {
      const style = getComputedStyle(caret)
      return style.caretColor === 'auto' ? style.color : style.caretColor
    }
    try {
      const light = colorOf('var(--text)')
      expect(caretColor()).toBe(light)

      await emulate([{ name: 'prefers-color-scheme', value: 'dark' }])
      await waitFor(() => expect(colorOf('var(--text)')).not.toBe(light))
      expect(caretColor()).toBe(colorOf('var(--text)'))

      // Forced colors: the system text color, as for any text caret, and
      // still no more than 2px of it.
      await emulate([{ name: 'forced-colors', value: 'active' }])
      await waitFor(() =>
        expect(matchMedia('(forced-colors: active)').matches).toBe(true),
      )
      expect(caretColor()).toBe(colorOf('CanvasText'))
      expect(caret.getBoundingClientRect().width).toBeCloseTo(2, 0)
    } finally {
      await emulate([])
      swatch.remove()
    }
  })

  // FR-SECTION-083, FR-SECTION-070
  it('puts the caret at the end of a checklist entry from a press right of it', async () => {
    const { container, labels, caretOf, press } = await setupBlocks()
    const [first] = labels
    if (!first) throw new Error('label missing')
    const row = first.closest<HTMLElement>('.check-row')?.getBoundingClientRect()
    if (!row) throw new Error('row missing')

    await press(container.getBoundingClientRect().right - 10, row.top + row.height / 2)

    // A line of text at the press's height keeps the caret on that line.
    await waitFor(() => expect(document.activeElement).toBe(first))
    expect(document.activeElement).not.toBe(caretOf(checklist))
    await userEvent.keyboard('Z')
    await waitFor(() =>
      expect(first.textContent).toBe('first checklist labelZ'),
    )
  })

  // FR-SECTION-090, FR-SECTION-073, FR-SECTION-094
  it('puts the caret before a table, a canvas, an image, or an empty checklist from a press in the left margin', async () => {
    const { container, block, startOf, press, onRemoveBlockEnd } =
      await setupBlocks()
    // As tall as a table of several rows: no line of text is near the
    // middle of it.
    block(tableBlock).style.minBlockSize = '240px'
    const left = container.getBoundingClientRect().left + 12
    // A view's gutter holds its source control (FR-SECTION-020), which
    // takes its own presses: that is no blank space.
    const ids = [tableBlock, canvasBlock, imageBlock, emptyChecklist]
    for (const id of ids) {
      const element = block(id)
      const box = element.getBoundingClientRect()
      expect(box.height, id).toBeGreaterThan(0)
      expect(box.left, id).toBeGreaterThan(left)
      let prevented: boolean | null = null
      const watch = (event: MouseEvent): void => {
        prevented = event.defaultPrevented
      }
      window.addEventListener('mousedown', watch)
      try {
        await press(left, box.top + box.height / 2)
      } finally {
        window.removeEventListener('mousedown', watch)
      }
      // The browser puts no caret of its own there.
      expect(prevented, id).toBe(true)
      await expectCaretAfter(element, startOf(id))
      // FR-SECTION-094: Delete there removes the block.
      await userEvent.keyboard('{Delete}')
      expect(onRemoveBlockEnd).toHaveBeenLastCalledWith(id)
    }
    expect(onRemoveBlockEnd).toHaveBeenCalledTimes(ids.length)
  })

  // FR-SECTION-090, FR-SECTION-070
  it('puts the caret at the start of a checklist entry from a press left of it', async () => {
    const { container, labels, startOf, press } = await setupBlocks()
    const [first] = labels
    if (!first) throw new Error('label missing')
    const row = first.closest<HTMLElement>('.check-row')?.getBoundingClientRect()
    if (!row) throw new Error('row missing')

    await press(container.getBoundingClientRect().left + 10, row.top + row.height / 2)

    // A line of text at the press's height keeps the caret on that line.
    await waitFor(() => expect(document.activeElement).toBe(first))
    expect(document.activeElement).not.toBe(startOf(checklist))
  })
})

describe('PageSections caret at the end of a wrapped line', () => {
  const wrapped = '0190a000-0000-7000-8000-000000000b01'
  const words =
    'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega'

  interface VisualLine {
    /** The offset after the line's last character, before any space. */
    end: number
    middle: number
    height: number
  }

  /** The lines `text` is laid out in, from the boxes of its characters. */
  function visualLines(text: Text): VisualLine[] {
    const lines: Array<VisualLine & { top: number; bottom: number }> = []
    const range = document.createRange()
    for (let index = 0; index < text.length; index += 1) {
      range.setStart(text, index)
      range.setEnd(text, index + 1)
      const box = range.getClientRects()[0]
      if (!box || box.height <= 0) continue
      const middle = (box.top + box.bottom) / 2
      let line = lines.at(-1)
      if (!line || middle > line.bottom) {
        line = { end: index, middle, height: box.height, top: box.top, bottom: box.bottom }
        lines.push(line)
      }
      if (text.data.charAt(index) !== ' ') line.end = index + 1
    }
    return lines.map(({ end, middle, height }) => ({ end, middle, height }))
  }

  // FR-SECTION-116, FR-SECTION-070
  it('shows the caret at the end of the line pressed beside, not at the start of the next', async () => {
    const { container } = render(PageSectionsHarness, {
      sections: [section(wrapped, { type: 'text', value: `<p>${words}</p>` })],
      newSectionAfterKey: null,
      checklistItems: [],
      checklistSupported: true,
    })
    // A narrow column with margins beside it, so the paragraph wraps.
    container.style.padding = '40px 120px'
    container.style.inlineSize = '520px'
    const paragraph = await waitFor(() => {
      const found = container.querySelector<HTMLElement>(
        `[data-page-section="${wrapped}"] p`,
      )
      if (!(found?.firstChild instanceof Text)) throw new Error('text missing')
      return found
    })
    const text = paragraph.firstChild as Text
    const lines = visualLines(text)
    expect(lines.length).toBeGreaterThan(2)

    // Every line but the last wraps at a space.
    for (const line of lines.slice(0, -1)) {
      const box = container.getBoundingClientRect()
      await userEvent.pointer([
        {
          target: container,
          coords: { x: box.width - 12, y: line.middle - box.top },
          keys: '[MouseLeft]',
        },
      ])
      await waitFor(() =>
        expect(window.getSelection()?.anchorNode).toBe(text),
      )
      const selection = window.getSelection()
      expect(selection?.isCollapsed).toBe(true)
      // After the line's last word, before the space it wraps at: after that
      // space is also the start of the next line.
      expect(selection?.anchorOffset).toBe(line.end)
      const drawn = [...(selection?.getRangeAt(0).getClientRects() ?? [])]
      expect(drawn.length).toBeGreaterThan(0)
      for (const rect of drawn) {
        expect(
          Math.abs((rect.top + rect.bottom) / 2 - line.middle),
        ).toBeLessThan(line.height / 2)
      }
    }

    // A key typed there goes on the line's last word.
    const [first] = lines
    if (!first) throw new Error('line missing')
    const box = container.getBoundingClientRect()
    await userEvent.pointer([
      {
        target: container,
        coords: { x: box.width - 12, y: first.middle - box.top },
        keys: '[MouseLeft]',
      },
    ])
    const lastWord = text.data.slice(0, first.end).split(' ').at(-1) ?? ''
    await userEvent.keyboard('Z')
    await waitFor(() =>
      expect(paragraph.textContent).toContain(`${lastWord}Z `),
    )
  })
})

describe('PageSections caret before a block', () => {
  const above = '0190a000-0000-7000-8000-000000000c01'
  const emptyAbove = '0190a000-0000-7000-8000-000000000c02'
  const picture = '0190a000-0000-7000-8000-000000000c03'
  const below = '0190a000-0000-7000-8000-000000000c04'
  const canvasAbove = '0190a000-0000-7000-8000-000000000c05'

  function centredImage(id: string): PageSectionEntry {
    // Nothing serves the blob, so its message stands in the image's box.
    return section(id, {
      type: 'image',
      image: {
        blob: documentId('0190a000-0000-7000-8000-000000000c13'),
        alt: 'Plan',
        width: 200,
        height: 100,
        align: 'center',
      },
    })
  }

  async function setupBefore(
    sections: PageSectionEntry[],
    { realCanvas = false } = {},
  ) {
    const onRemoveBlockEnd = vi.fn()
    const onRemoveEmptyTextSection = vi.fn()
    const onAddSectionBefore = vi.fn()
    const { container } = render(PageSectionsHarness, {
      sections,
      realCanvas,
      newSectionAfterKey: null,
      onRemoveBlockEnd,
      onRemoveEmptyTextSection,
      onAddSectionBefore,
    })
    container.style.padding = '40px 30px'
    const shown = (): HTMLElement => {
      const found = container.querySelector<HTMLElement>(
        '.image-section .image-block-focus',
      )
      if (!found) throw new Error('image missing')
      return found
    }
    await waitFor(() => expect(shown().getBoundingClientRect().height).toBeGreaterThan(0))
    const caret = (side: 'start' | 'end', id: string): HTMLElement => {
      const found = container.querySelector<HTMLElement>(
        `[data-block-${side}="${id}"]`,
      )
      if (!found) throw new Error(`caret ${side} of ${id} missing`)
      return found
    }
    const press = async (x: number, y: number): Promise<void> => {
      const box = container.getBoundingClientRect()
      await userEvent.pointer([
        {
          target: container,
          coords: { x: x - box.left, y: y - box.top },
          keys: '[MouseLeft]',
        },
      ])
    }
    const text = (content: string): HTMLElement => {
      const found = [...container.querySelectorAll<HTMLElement>('p')].find(
        (entry) => entry.textContent === content,
      )
      if (!found) throw new Error(`paragraph ${content} missing`)
      return found
    }
    return {
      container,
      shown,
      caret,
      press,
      text,
      onRemoveBlockEnd,
      onRemoveEmptyTextSection,
      onAddSectionBefore,
    }
  }

  /** The caret is in the page text, in `content`, at `offset`. */
  function caretInText(content: string, offset: number): void {
    const selection = window.getSelection()
    expect(selection?.anchorNode?.textContent).toBe(content)
    expect(selection?.anchorOffset).toBe(offset)
    expect(document.activeElement?.matches('[data-flow-editor]')).toBe(true)
  }

  // FR-SECTION-089, FR-SECTION-090, FR-SECTION-091, FR-SECTION-092, FR-SECTION-096
  it('puts the caret just left of a centred image from a press beside it, and moves it as a text caret', async () => {
    const { shown, caret, press, onAddSectionBefore, onRemoveBlockEnd } =
      await setupBefore([
        section(above, { type: 'text', value: '<p>text above</p>' }),
        centredImage(picture),
        section(below, { type: 'text', value: '<p>text below</p>' }),
      ])
    const image = shown().getBoundingClientRect()
    const frame = shown().closest<HTMLElement>('[data-section-widget-frame]')
    // Centred: the blank space left of the image is the block's frame.
    expect(image.left - (frame?.getBoundingClientRect().left ?? 0)).toBeGreaterThan(40)

    await press(image.left - 20, image.top + image.height / 2)

    const before = caret('start', picture)
    await waitFor(() => expect(document.activeElement).toBe(before))
    // FR-SECTION-097: the only selection is the browser's caret inside it.
    expect(window.getSelection()?.isCollapsed).toBe(true)
    expect(before.contains(window.getSelection()?.anchorNode ?? null)).toBe(true)
    // FR-SECTION-089: a bar just left of the image, as tall as the image.
    await waitFor(() => {
      const bar = before.getBoundingClientRect()
      const box = shown().getBoundingClientRect()
      expect(bar.right).toBeLessThanOrEqual(box.left)
      expect(bar.right).toBeGreaterThanOrEqual(box.left - 6)
      expect(Math.abs(bar.top - box.top)).toBeLessThanOrEqual(1)
      expect(Math.abs(bar.bottom - box.bottom)).toBeLessThanOrEqual(1)
      expect(bar.width).toBeGreaterThan(0)
    })
    expect(before.getAttribute('tabindex')).toBe('-1')

    // FR-SECTION-091: End and Home, as at the ends of a line.
    const scroller = document.scrollingElement
    const scrolled = scroller?.scrollTop
    await userEvent.keyboard('{End}')
    expect(document.activeElement).toBe(caret('end', picture))
    await userEvent.keyboard('{End}')
    expect(document.activeElement).toBe(caret('end', picture))
    await userEvent.keyboard('{Home}')
    expect(document.activeElement).toBe(before)
    await userEvent.keyboard('{Home}')
    expect(document.activeElement).toBe(before)
    expect(scroller?.scrollTop).toBe(scrolled)

    // FR-SECTION-092: Right is the image; Left from there is back before it.
    await userEvent.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(shown())
    await userEvent.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(before)
    // Left from before the image is the end of the text above.
    await userEvent.keyboard('{ArrowLeft}')
    await waitFor(() => caretInText('text above', 'text above'.length))

    // FR-SECTION-093: Right at the end of that text is before the image.
    await userEvent.keyboard('{ArrowRight}')
    await waitFor(() => expect(document.activeElement).toBe(before))
    // FR-SECTION-096: Enter starts a line above the block.
    await userEvent.keyboard('{Enter}')
    expect(onAddSectionBefore).toHaveBeenCalledWith(picture)
    // No key moved or removed anything else.
    expect(onRemoveBlockEnd).not.toHaveBeenCalled()
  })

  // FR-SECTION-095
  it('acts on the block above with Backspace before a block', async () => {
    const { caret, text, onRemoveEmptyTextSection, onRemoveBlockEnd } =
      await setupBefore([
        section(above, { type: 'text', value: '<p>text above</p>' }),
        section(emptyAbove, { type: 'text', value: '' }),
        centredImage(picture),
        section(below, { type: 'text', value: '<p>text below</p>' }),
      ])
    // An empty text block above goes; the caret stays before the image.
    const before = caret('start', picture)
    before.focus()
    await userEvent.keyboard('{Backspace}')
    expect(onRemoveEmptyTextSection).toHaveBeenCalledWith(emptyAbove)
    expect(document.activeElement).toBe(before)
    expect(onRemoveBlockEnd).not.toHaveBeenCalled()
    expect(text('text above')).toBeDefined()
  })

  // FR-SECTION-095, FR-SECTION-092
  it('steps after an opaque block above with Backspace or Left, and keeps still before the first block', async () => {
    const { caret, onRemoveBlockEnd } = await setupBefore([
      section(canvasAbove, { type: 'canvas' }),
      centredImage(picture),
      section(below, { type: 'text', value: '<p>text below</p>' }),
    ])
    const before = caret('start', picture)
    before.focus()
    await userEvent.keyboard('{Backspace}')
    expect(document.activeElement).toBe(caret('end', canvasAbove))
    expect(onRemoveBlockEnd).not.toHaveBeenCalled()

    before.focus()
    await userEvent.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(caret('end', canvasAbove))

    // Before the page's first block, Left and Backspace keep still.
    const first = caret('start', canvasAbove)
    first.focus()
    await userEvent.keyboard('{ArrowLeft}{Backspace}')
    expect(document.activeElement).toBe(first)
    expect(onRemoveBlockEnd).not.toHaveBeenCalled()

    // Up goes on above the page's blocks, to the page title (FR-SECTION-109).
    const title = document.createElement('input')
    title.className = 'page-title-input'
    title.value = 'Page title'
    document.body.prepend(title)
    try {
      first.focus()
      await userEvent.keyboard('{ArrowUp}')
      expect(document.activeElement).toBe(title)
      expect(onRemoveBlockEnd).not.toHaveBeenCalled()
    } finally {
      title.remove()
    }
  })

  // FR-SECTION-109, FR-SECTION-111, FR-CANVAS-155
  it('takes a first canvas up to the title with ArrowUp, never with ArrowLeft', async () => {
    const { caret, container } = await setupBefore(
      [
        section(canvasAbove, { type: 'canvas' }),
        centredImage(picture),
        section(below, { type: 'text', value: '<p>text below</p>' }),
      ],
      { realCanvas: true },
    )
    const title = document.createElement('input')
    title.className = 'page-title-input'
    document.body.prepend(title)
    try {
      const surface = container.querySelector<HTMLElement>(
        `[data-page-section="${canvasAbove}"] .canvas-surface`,
      )
      if (!surface) throw new Error('canvas surface missing')
      surface.focus()
      await userEvent.keyboard('{ArrowLeft}')
      expect(document.activeElement).toBe(surface)

      // From the caret after it, Left goes back into the canvas.
      caret('end', canvasAbove).focus()
      await userEvent.keyboard('{ArrowLeft}')
      expect(document.activeElement).toBe(surface)

      await userEvent.keyboard('{ArrowUp}')
      expect(document.activeElement).toBe(title)
    } finally {
      title.remove()
    }
  })

  // FR-SECTION-110, FR-SECTION-094
  it('never lands in the title when Delete removes the only block', async () => {
    const { caret, onRemoveBlockEnd } = await setupBefore([
      centredImage(picture),
    ])
    const title = document.createElement('input')
    title.className = 'page-title-input'
    document.body.prepend(title)
    try {
      caret('start', picture).focus()
      await userEvent.keyboard('{Delete}')
      expect(onRemoveBlockEnd).toHaveBeenCalledWith(picture)
      expect(document.activeElement).not.toBe(title)
    } finally {
      title.remove()
    }
  })

  // FR-SECTION-109
  it('goes up from the first line of the first block into the page title', async () => {
    const { text } = await setupBefore([
      section(above, { type: 'text', value: '<p>first line of the page</p>' }),
      centredImage(picture),
    ])
    const title = document.createElement('input')
    title.className = 'page-title-input'
    title.value = 'A page title with words'
    title.style.cssText = 'font:16px monospace;width:400px;'
    document.body.prepend(title)
    try {
      await userEvent.click(text('first line of the page'))
      await userEvent.keyboard('{Home}{ArrowUp}')
      // The caret column is kept (pageSectionFocus.browser.test.ts).
      await waitFor(() => expect(document.activeElement).toBe(title))
    } finally {
      title.remove()
    }
  })

  // FR-SECTION-093, FR-SECTION-094
  it('steps before the block below with Delete at the end of the text, where Delete removes it', async () => {
    const { caret, text, onRemoveBlockEnd } = await setupBefore([
      section(above, { type: 'text', value: '<p>text above</p>' }),
      centredImage(picture),
      section(below, { type: 'text', value: '<p>text below</p>' }),
    ])
    await userEvent.click(text('text above'))
    await userEvent.keyboard('{End}{Delete}')
    const before = caret('start', picture)
    await waitFor(() => expect(document.activeElement).toBe(before))
    expect(text('text above')).toBeDefined()

    await userEvent.keyboard('{Delete}')
    expect(onRemoveBlockEnd).toHaveBeenCalledWith(picture)
    // The caret goes on at the start of what followed the block.
    await waitFor(() => caretInText('text below', 0))
  })
})

describe('PageSections drag from beside a block', () => {
  const tableBlock = '0190a000-0000-7000-8000-000000000b01'
  const below = '0190a000-0000-7000-8000-000000000b02'

  // FR-SECTION-071, FR-SECTION-083
  it('selects from after a table to the pointer for a drag that starts beside it', async () => {
    const onRemoveBlockEnd = vi.fn()
    const tableConfig: TableSectionConfig = {
      columns: [{ id: newColumnId(), name: 'Name', type: 'string' }],
      rows: [{ id: newRowId(), cells: {} }],
    }
    const { container } = render(PageSectionsHarness, {
      sections: [
        section(textA, { type: 'text', value: '<p>alpha beta gamma delta</p>' }),
        section(checklist, { type: 'checklist' }),
        section(tableBlock, { type: 'table' }),
        section(below, { type: 'text', value: '<p>below the table text</p>' }),
      ],
      tableConfigFor: () => tableConfig,
      newSectionAfterKey: null,
      checklistItems: items,
      checklistSupported: true,
      onRemoveBlockEnd,
    })
    container.style.padding = '40px 30px'
    const { flow } = await flowAndLabels(container)
    const table = await waitFor(() => {
      const found = container.querySelector<HTMLElement>(
        `[data-page-section="${tableBlock}"]`,
      )
      if (!found) throw new Error('table missing')
      return found
    })
    const frame = table.closest<HTMLElement>('[data-section-widget-frame]')
    const paragraph = [...container.querySelectorAll<HTMLElement>('p')].find(
      (entry) => entry.textContent === 'below the table text',
    )
    const text = paragraph?.firstChild
    if (!frame || !paragraph || !text) throw new Error('blocks missing')
    const word = document.createRange()
    word.setStart(text, 0)
    word.setEnd(text, 'below the'.length)
    const end = word.getBoundingClientRect()
    const box = container.getBoundingClientRect()
    const tableBox = table.getBoundingClientRect()
    const right = box.width - 10
    const at = (x: number, y: number) => ({
      target: container,
      coords: { x, y: y - box.top },
    })

    await userEvent.pointer([
      { ...at(right, tableBox.top + tableBox.height / 2), keys: '[MouseLeft>]' },
      at(right - 10, tableBox.bottom - 4),
      at(end.right - box.left, end.top + end.height / 2),
      { keys: '[/MouseLeft]' },
    ])

    // From the position after the table, between it and the text below, to
    // the pointer in that text.
    const after = Array.prototype.indexOf.call(flow.childNodes, frame) + 1
    await waitFor(() => {
      const selection = window.getSelection()
      expect(selection?.anchorNode).toBe(flow)
      expect(selection?.anchorOffset).toBe(after)
      expect(paragraph.contains(selection?.focusNode ?? null)).toBe(true)
    })
    const selection = window.getSelection()
    const range = selection?.getRangeAt(0)
    expect(range?.intersectsNode(frame)).toBe(false)
    expect(selection?.toString().trim()).toBe('below the')
    // The selection, not the caret after the table, takes the next key.
    const caret = table.querySelector(`[data-block-end="${tableBlock}"]`)
    expect(document.activeElement).not.toBe(caret)
    expect(onRemoveBlockEnd).not.toHaveBeenCalled()
  })
})

describe('PageSections drag selection at the height of a block', () => {
  const imageBlock = '0190a000-0000-7000-8000-000000000c01'
  const tableBlock = '0190a000-0000-7000-8000-000000000c02'
  const tailText = '0190a000-0000-7000-8000-000000000c03'
  const canvasBlock = '0190a000-0000-7000-8000-000000000c04'
  const middleText = '0190a000-0000-7000-8000-000000000c05'
  const fetchFromNetwork = globalThis.fetch

  // The image is shown, as on a page whose blob the server has: every blob
  // download answers with a picture of the block's size.
  beforeEach(() => {
    routingState.selectedId = documentId('0190a000-0000-7000-8000-000000000c21')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.href)
        if (!url.pathname.startsWith('/api/blobs')) {
          return fetchFromNetwork(input, init)
        }
        const canvas = document.createElement('canvas')
        canvas.width = 200
        canvas.height = 100
        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, 'image/png'),
        )
        return new Response(blob, { headers: { 'Content-Type': 'image/png' } })
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    routingState.selectedId = null
  })

  async function setupDrag() {
    cleanup()
    const { container } = render(PageSectionsHarness, {
      sections: [
        section(textA, { type: 'text', value: '<p>alpha beta gamma delta</p>' }),
        section(checklist, { type: 'checklist' }),
        // Narrower than the page: the block hugs the image (FR-IMAGE-010).
        section(imageBlock, {
          type: 'image',
          image: {
            blob: documentId('0190a000-0000-7000-8000-000000000c11'),
            alt: 'Plan',
            width: 200,
            height: 100,
          },
        }),
        section(middleText, {
          type: 'text',
          value: '<p>middle text between the blocks</p>',
        }),
        section(canvasBlock, { type: 'canvas' }),
        section(tableBlock, { type: 'table' }),
        section(tailText, { type: 'text', value: '<p>tail text after the blocks</p>' }),
      ],
      newSectionAfterKey: null,
      checklistItems: items,
      checklistItemsFor: (id: string) => (id === checklist ? items : []),
      tableConfigFor: () => ({
        columns: [{ id: newColumnId(), name: 'Name', type: 'string' }],
        rows: [{ id: newRowId(), cells: {} }],
      }),
      checklistSupported: true,
      realCanvas: true,
    })
    // Margins beside the text column, as the app's page has.
    container.style.padding = '40px 30px'
    await waitFor(
      () => expect(container.querySelector('[data-flow-editor]')).not.toBeNull(),
      { timeout: 5000 },
    )
    const { flow } = await flowAndLabels(container)
    await waitFor(() => {
      expect(container.querySelector('.image-section img')).not.toBeNull()
      expect(
        container.querySelector(`[data-page-section="${canvasBlock}"] .canvas-surface`),
      ).not.toBeNull()
    })
    const frameOf = (id: string): HTMLElement => {
      const found = container
        .querySelector(`[data-page-section="${id}"]`)
        ?.closest<HTMLElement>('[data-section-widget-frame]')
      if (!found) throw new Error(`frame of ${id} missing`)
      return found
    }
    const paragraph = (text: string): HTMLElement => {
      const found = [...container.querySelectorAll<HTMLElement>('p')].find(
        (entry) => entry.textContent === text,
      )
      if (!found) throw new Error(`paragraph "${text}" missing`)
      return found
    }
    // Every point a drag goes to is in view.
    expect(container.getBoundingClientRect().bottom).toBeLessThan(
      window.innerHeight,
    )
    /** Where the selection ends relative to a block: before, after, or in it. */
    const endAt = (frame: HTMLElement): string => {
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0) return 'none'
      const index = Array.prototype.indexOf.call(flow.childNodes, frame)
      const end = document.createRange()
      end.setStart(selection.focusNode as Node, selection.focusOffset)
      const before = document.createRange()
      before.setStart(flow, index)
      const after = document.createRange()
      after.setStart(flow, index + 1)
      if (end.compareBoundaryPoints(Range.START_TO_START, before) <= 0) return 'before'
      if (end.compareBoundaryPoints(Range.START_TO_START, after) >= 0) return 'after'
      return 'inside'
    }
    return { container, flow, frameOf, paragraph, endAt }
  }

  const root = document.documentElement
  /** A real pointer at a point of the viewport, over whatever is there. */
  const at = (x: number, y: number) => ({ target: root, coords: { x, y } })
  const frames = () =>
    new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))

  type Column = 'left margin' | 'left half' | 'right half' | 'beside' | 'right margin'

  /**
   * Press in the paragraph above a block or the one below it and drag to
   * heights above the block, inside it, and below it, in that order away
   * from the start, at one column: in the left margin, over the block's left
   * or right half, in the blank space right of it, or in the right margin.
   * Reports where the selection ends at each height, whether it shows text,
   * and, for the image, whether the image shows as selected.
   */
  async function dragOver(id: string, from: 'above' | 'below', column: Column) {
    const { container, frameOf, paragraph, endAt } = await setupDrag()
    const frame = frameOf(id)
    const block = frame.querySelector<HTMLElement>(`[data-page-section="${id}"]`)
    const figure = frame.querySelector<HTMLElement>('figure')
    if (!block) throw new Error(`block ${id} missing`)
    const box = block.getBoundingClientRect()
    const content = frame.getBoundingClientRect()
    const page = container.getBoundingClientRect()
    const x = {
      'left margin': page.left + 10,
      'left half': box.left + box.width * 0.25,
      'right half': box.left + box.width * 0.75,
      beside: box.right + 60,
      'right margin': page.right - 10,
    }[column]
    if (column === 'beside') {
      // The block hugs its image; the frame is as wide as the page.
      expect(content.right - box.right).toBeGreaterThan(80)
      expect(block.contains(document.elementFromPoint(x, box.top + 10))).toBe(false)
    }
    // The paragraph right above the image is the first one.
    const pressed = paragraph(
      from === 'below'
        ? 'tail text after the blocks'
        : id === imageBlock
          ? 'alpha beta gamma delta'
          : 'middle text between the blocks',
    )
    const line = pressed.getBoundingClientRect()
    const heights: Array<[string, number]> = [
      ['above', content.top - 2],
      ['upper', box.top + box.height * 0.25],
      ['lower', box.top + box.height * 0.75],
      ['below', content.bottom + 2],
    ]
    if (from === 'below') heights.reverse()
    let y = line.top + line.height / 2
    const report: Record<string, { end: string; text: boolean; selected?: boolean }> = {}
    await userEvent.pointer([{ ...at(line.left + 30, y), keys: '[MouseLeft>]' }])
    try {
      for (const [name, target] of heights) {
        while (Math.abs(target - y) > 8) {
          y += Math.sign(target - y) * 8
          await userEvent.pointer([at(x, y)])
        }
        y = target
        await userEvent.pointer([at(x, y)])
        await frames()
        report[name] = {
          end: endAt(frame),
          text: (window.getSelection()?.toString() ?? '').trim().length > 0,
          ...(figure ? { selected: figure.hasAttribute('data-selected') } : {}),
        }
      }
    } finally {
      await userEvent.pointer([{ keys: '[/MouseLeft]' }])
    }
    await frames()
    return report
  }

  /**
   * One unit, as a character: before the block above it and left of its
   * middle, after it below it and right of its middle; in the selection
   * exactly when that end is past it from the start.
   */
  function expected(from: 'above' | 'below', column: Column, image: boolean) {
    const side = column === 'left margin' || column === 'left half' ? 'before' : 'after'
    const state = (end: string) => ({
      end,
      text: true,
      ...(image ? { selected: end === (from === 'above' ? 'after' : 'before') } : {}),
    })
    return {
      above: state('before'),
      upper: state(side),
      lower: state(side),
      below: state('after'),
    }
  }

  // FR-SECTION-084, FR-SECTION-086
  it('ends a drag at an image as at one character, before it from the left and after it from the right', async () => {
    const found: Record<string, unknown> = {}
    const wanted: Record<string, unknown> = {}
    for (const from of ['above', 'below'] as const) {
      for (const column of [
        'left margin',
        'left half',
        'right half',
        'beside',
        'right margin',
      ] as const) {
        found[`${from}, ${column}`] = await dragOver(imageBlock, from, column)
        wanted[`${from}, ${column}`] = expected(from, column, true)
      }
    }
    expect(found).toEqual(wanted)
  }, 120_000)

  // FR-SECTION-084, FR-SECTION-086
  it('ends a drag at a canvas as at one character, before it from the left and after it from the right', async () => {
    const found: Record<string, unknown> = {}
    const wanted: Record<string, unknown> = {}
    for (const from of ['above', 'below'] as const) {
      for (const column of ['left margin', 'left half', 'right half', 'right margin'] as const) {
        found[`${from}, ${column}`] = await dragOver(canvasBlock, from, column)
        wanted[`${from}, ${column}`] = expected(from, column, false)
      }
    }
    expect(found).toEqual(wanted)
  }, 120_000)

  // FR-SECTION-084, FR-SECTION-019
  it('keeps selecting a table up to its row at the pointer, across the page', async () => {
    const ends: string[] = []
    for (const side of ['left', 'right'] as const) {
      const { frameOf, paragraph, endAt } = await setupDrag()
      const frame = frameOf(tableBlock)
      const box = frame.getBoundingClientRect()
      const line = paragraph('middle text between the blocks').getBoundingClientRect()
      const x = side === 'left' ? box.left + 12 : box.right - 12
      const y = box.top + box.height / 2
      let at_y = line.top + line.height / 2
      await userEvent.pointer([{ ...at(line.left + 30, at_y), keys: '[MouseLeft>]' }])
      while (y - at_y > 8) {
        at_y += 8
        await userEvent.pointer([at(x, at_y)])
      }
      await userEvent.pointer([at(x, y)])
      // The end is in the table, at its row there.
      await waitFor(() => expect(endAt(frame), side).toBe('inside'))
      ends.push(endAt(frame))
      await userEvent.pointer([{ keys: '[/MouseLeft]' }])
    }
    expect(ends).toEqual(['inside', 'inside'])
  }, 30_000)
})

describe('PageSections double-click beside the content', () => {
  const firstImage = '0190a000-0000-7000-8000-000000000d01'
  const textB = '0190a000-0000-7000-8000-000000000d02'
  const secondImage = '0190a000-0000-7000-8000-000000000d03'
  const tailText = '0190a000-0000-7000-8000-000000000d04'
  const fetchFromNetwork = globalThis.fetch

  beforeEach(() => {
    routingState.selectedId = documentId('0190a000-0000-7000-8000-000000000d21')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.href)
        if (!url.pathname.startsWith('/api/blobs')) {
          return fetchFromNetwork(input, init)
        }
        const canvas = document.createElement('canvas')
        canvas.width = 200
        canvas.height = 100
        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, 'image/png'),
        )
        return new Response(blob, { headers: { 'Content-Type': 'image/png' } })
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    routingState.selectedId = null
  })

  const image = (blob: string) => ({
    type: 'image' as const,
    image: { blob: documentId(blob), alt: 'Plan', width: 200, height: 100 },
  })

  async function setupPage() {
    const { container } = render(PageSectionsHarness, {
      sections: [
        section(firstImage, image('0190a000-0000-7000-8000-000000000d11')),
        section(textB, { type: 'text', value: '<p>alpha beta gamma delta</p>' }),
        section(secondImage, image('0190a000-0000-7000-8000-000000000d12')),
        section(tailText, {
          type: 'text',
          value: '<p>tail text after the blocks</p>',
        }),
      ],
      newSectionAfterKey: null,
      checklistItems: [],
      checklistSupported: true,
    })
    // As the app's page: margins beside the text column, in the box that
    // scrolls the page.
    Object.assign(container.style, {
      display: 'flex',
      flexDirection: 'column',
      blockSize: '300px',
      overflowY: 'auto',
    })
    for (const child of container.children) {
      Object.assign((child as HTMLElement).style, {
        inlineSize: 'min(300px, 100%)',
        marginInline: 'auto',
        padding: '40px 0',
        flex: 'none',
      })
    }
    await waitFor(() =>
      expect(container.querySelectorAll('.image-section img')).toHaveLength(2),
    )
    expect(container.scrollHeight).toBeGreaterThan(container.clientHeight)
    const paragraph = [...container.querySelectorAll<HTMLElement>('p')].find(
      (entry) => entry.textContent === 'alpha beta gamma delta',
    )
    const figures = [...container.querySelectorAll<HTMLElement>('figure')]
    if (!paragraph || figures.length !== 2) throw new Error('blocks missing')
    /** A real double-click at a height, `x` from the container's left. */
    const doubleClick = async (x: number, y: number) => {
      window.getSelection()?.removeAllRanges()
      const box = container.getBoundingClientRect()
      await userEvent.dblClick(container, { position: { x, y: y - box.top } })
      // The page settles a press a frame later at most.
      await new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      )
    }
    const selected = () => (window.getSelection()?.toString() ?? '').trim()
    const marked = () => figures.map((entry) => entry.hasAttribute('data-selected'))
    return { container, paragraph, figures, doubleClick, selected, marked }
  }

  // FR-SECTION-085, FR-SECTION-070
  it('selects the word at the start or end of the line beside a double-click in the margin', async () => {
    const { container, paragraph, doubleClick, selected, marked } =
      await setupPage()
    const line = paragraph.getBoundingClientRect()
    const y = line.top + line.height / 2

    await doubleClick(10, y)
    expect(selected()).toBe('alpha')
    expect(marked()).toEqual([false, false])

    await doubleClick(container.clientWidth - 10, y)
    expect(selected()).toBe('delta')
    expect(marked()).toEqual([false, false])
  })

  // FR-SECTION-085, FR-SECTION-083, FR-SECTION-073
  it('selects no block and no text at another height for a double-click beside an image or blank space', async () => {
    const { container, figures, doubleClick, selected, marked } =
      await setupPage()
    const [first, second] = figures.map((entry) => entry.getBoundingClientRect())
    if (!first || !second) throw new Error('images missing')
    const right = container.clientWidth - 10

    for (const [name, x, y] of [
      ['left of the first image', 10, first.top + first.height / 2],
      ['left of the second image', 10, second.top + second.height / 2],
      ['above the first image', 10, container.getBoundingClientRect().top + 12],
    ] as const) {
      await doubleClick(x, y)
      expect(selected(), name).toBe('')
      expect(marked(), name).toEqual([false, false])
    }

    // Right of an image: the caret after it, nothing selected.
    await doubleClick(right, second.top + second.height / 2)
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('data-block-end')).toBe(
        secondImage,
      ),
    )
    expect(selected()).toBe('')
    expect(marked()).toEqual([false, false])

    // Below the last block, once the page is scrolled to its end.
    container.scrollTop = container.scrollHeight
    await doubleClick(10, container.getBoundingClientRect().bottom - 12)
    expect(selected()).toBe('')
    expect(marked()).toEqual([false, false])
  })
})

describe('PageSections drag from the margin without blinking', () => {
  const tableBlock = '0190a000-0000-7000-8000-000000000e01'
  const middleText = '0190a000-0000-7000-8000-000000000e02'
  const tailText = '0190a000-0000-7000-8000-000000000e03'

  // FR-SECTION-086, FR-SECTION-061, FR-SECTION-071
  it('moves the end of a drag from the margin in place, never collapsing or re-anchoring it', async () => {
    const { container } = render(PageSectionsHarness, {
      sections: [
        section(textA, { type: 'text', value: '<p>alpha beta gamma delta</p>' }),
        section(checklist, { type: 'checklist' }),
        section(middleText, {
          type: 'text',
          value: '<p>middle one</p><p>middle two</p>',
        }),
        section(tableBlock, { type: 'table' }),
        section(tailText, { type: 'text', value: '<p>tail one</p><p>tail two</p>' }),
      ],
      newSectionAfterKey: null,
      checklistItems: items,
      checklistItemsFor: (id: string) => (id === checklist ? items : []),
      tableConfigFor: () => ({
        columns: [{ id: newColumnId(), name: 'Name', type: 'string' }],
        rows: [{ id: newRowId(), cells: {} }],
      }),
      checklistSupported: true,
    })
    await flowAndLabels(container)
    // As the app's page: a column narrower than the box that scrolls it, so
    // the margin beside it is that box.
    Object.assign(container.style, {
      display: 'flex',
      flexDirection: 'column',
      overflowY: 'auto',
    })
    for (const child of container.children) {
      Object.assign((child as HTMLElement).style, {
        inlineSize: 'min(300px, 100%)',
        marginInline: 'auto',
        padding: '40px 0',
        flex: 'none',
      })
    }
    // The page scrolls, a little, and every line passed is in view.
    container.style.blockSize = `${container.scrollHeight - 16}px`
    expect(container.scrollHeight).toBeGreaterThan(container.clientHeight)
    const paragraph = (text: string): HTMLElement => {
      const found = [...container.querySelectorAll<HTMLElement>('p')].find(
        (entry) => entry.textContent === text,
      )
      if (!found) throw new Error(`paragraph "${text}" missing`)
      return found
    }
    const box = container.getBoundingClientRect()
    const x = box.width - 10
    const middleOf = (element: HTMLElement): number => {
      const rect = element.getBoundingClientRect()
      return rect.top + rect.height / 2
    }
    const startY = middleOf(paragraph('tail one'))
    const endY = middleOf(paragraph('alpha beta gamma delta'))
    // Every state the selection shows, at every change and every frame.
    const seen: Array<{
      ranges: number
      collapsed: boolean
      anchor: Node | null
      anchorOffset: number
      text: string
    }> = []
    const record = (): void => {
      const selection = window.getSelection()
      seen.push({
        ranges: selection?.rangeCount ?? 0,
        collapsed: selection?.isCollapsed ?? true,
        anchor: selection?.anchorNode ?? null,
        anchorOffset: selection?.anchorOffset ?? 0,
        text: selection?.toString() ?? '',
      })
    }
    let frame = 0
    const everyFrame = (): void => {
      record()
      frame = requestAnimationFrame(everyFrame)
    }
    await userEvent.pointer([
      { target: container, coords: { x, y: startY - box.top }, keys: '[MouseLeft>]' },
    ])
    // FR-SECTION-070: the press put the caret at the end of its line.
    const anchor = window.getSelection()?.anchorNode
    expect(paragraph('tail one').contains(anchor ?? null)).toBe(true)
    const anchorOffset = window.getSelection()?.anchorOffset
    document.addEventListener('selectionchange', record)
    frame = requestAnimationFrame(everyFrame)
    try {
      const steps = 24
      for (let step = 1; step <= steps; step += 1) {
        const y = startY + ((endY - startY) * step) / steps
        await userEvent.pointer([{ target: container, coords: { x, y: y - box.top } }])
      }
      await userEvent.pointer([{ keys: '[/MouseLeft]' }])
      await new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      )
    } finally {
      cancelAnimationFrame(frame)
      document.removeEventListener('selectionchange', record)
    }
    // From the first step on, the selection is one range from the press's
    // caret, never collapsed or gone, and it only grows on the way up.
    const moved = seen.slice(seen.findIndex((state) => !state.collapsed))
    expect(moved.length).toBeGreaterThan(24)
    for (const state of moved) {
      expect(state.ranges).toBe(1)
      expect(state.collapsed).toBe(false)
      expect(state.anchor).toBe(anchor)
      expect(state.anchorOffset).toBe(anchorOffset)
    }
    // What it holds, not how the browser spaces it: an end right before a
    // block and one at the end of the line above it hold the same.
    const lengths = moved.map((state) => state.text.replace(/\s+/g, '').length)
    expect(lengths).toEqual([...lengths].sort((left, right) => left - right))
    // From the end of the top line, right of it: every line below it, past
    // the checklist and the table.
    const last = moved.at(-1)?.text ?? ''
    expect(last).toContain('first checklist label')
    expect(last).toContain('middle one')
    expect(last).toContain('middle two')
    expect(last).not.toContain('alpha')
  })
})

describe('PageSections drag selection over the gaps between blocks', () => {
  const middleText = '0190a000-0000-7000-8000-000000000f02'
  const tableBlock = '0190a000-0000-7000-8000-000000000f01'
  const imageBlock = '0190a000-0000-7000-8000-000000000f03'
  const tailText = '0190a000-0000-7000-8000-000000000f04'
  const canvasBlock = '0190a000-0000-7000-8000-000000000f05'
  const fetchFromNetwork = globalThis.fetch

  // The image is shown: every blob download answers with a picture.
  beforeEach(() => {
    routingState.selectedId = documentId('0190a000-0000-7000-8000-000000000f21')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.href)
        if (!url.pathname.startsWith('/api/blobs')) {
          return fetchFromNetwork(input, init)
        }
        const canvas = document.createElement('canvas')
        canvas.width = 200
        canvas.height = 60
        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, 'image/png'),
        )
        return new Response(blob, { headers: { 'Content-Type': 'image/png' } })
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    routingState.selectedId = null
  })

  /** A block of the page as the gaps see it, top to bottom. */
  interface Block {
    name: string
    element: HTMLElement
    /** The end of the block (`after`) or its start, as the selection names it. */
    edge: (after: boolean) => string
  }

  async function setupGaps() {
    cleanup()
    const { container } = render(PageSectionsHarness, {
      sections: [
        section(textA, { type: 'text', value: '<p>alpha beta gamma delta</p>' }),
        section(checklist, { type: 'checklist' }),
        section(middleText, {
          type: 'text',
          value: '<p>middle one</p><p>middle two</p>',
        }),
        section(tableBlock, { type: 'table' }),
        section(imageBlock, {
          type: 'image',
          image: {
            blob: documentId('0190a000-0000-7000-8000-000000000f12'),
            alt: 'Plan',
            width: 200,
            height: 60,
          },
        }),
        section(canvasBlock, { type: 'canvas' }),
        section(tailText, { type: 'text', value: '<p>tail one</p><p>tail two</p>' }),
      ],
      newSectionAfterKey: null,
      checklistItems: items,
      checklistItemsFor: (id: string) => (id === checklist ? items : []),
      tableConfigFor: () => ({
        columns: [{ id: newColumnId(), name: 'Name', type: 'string' }],
        rows: [{ id: newRowId(), cells: {} }],
      }),
      checklistSupported: true,
      realCanvas: true,
    })
    // Margins beside the text column, as the app's page has.
    container.style.padding = '40px 30px'
    // The first page a run renders loads the editor first.
    await waitFor(
      () => expect(container.querySelector('[data-flow-editor]')).not.toBeNull(),
      { timeout: 5000 },
    )
    const { flow } = await flowAndLabels(container)
    await waitFor(() => {
      expect(container.querySelector('.image-section img')).not.toBeNull()
      expect(
        container.querySelector(`[data-page-section="${canvasBlock}"] .canvas-surface`),
      ).not.toBeNull()
    })
    // Every point a drag goes to is in view.
    expect(container.getBoundingClientRect().bottom).toBeLessThan(
      window.innerHeight,
    )
    const paragraph = (text: string): HTMLElement => {
      const found = [...container.querySelectorAll<HTMLElement>('p')].find(
        (entry) => entry.textContent === text,
      )
      if (!found) throw new Error(`paragraph "${text}" missing`)
      return found
    }
    const frame = (id: string): HTMLElement => {
      const found = container
        .querySelector(`[data-page-section="${id}"]`)
        ?.closest<HTMLElement>('[data-section-widget-frame]')
      if (!found) throw new Error(`frame of ${id} missing`)
      return found
    }
    const text = (name: string): Block => ({
      name,
      element: paragraph(name),
      edge: (after) => `${name}@${after ? name.length : 0}`,
    })
    // After a block and before the next one are one place between them.
    const opaque = (name: string, id: string): Block => ({
      name,
      element: frame(id),
      edge: (after) => {
        const index = Array.prototype.indexOf.call(flow.childNodes, frame(id))
        return `between blocks @${after ? index + 1 : index}`
      },
    })
    const blocks = [
      text('alpha beta gamma delta'),
      opaque('checklist', checklist),
      text('middle one'),
      text('middle two'),
      opaque('table', tableBlock),
      opaque('image', imageBlock),
      opaque('canvas', canvasBlock),
      text('tail one'),
      text('tail two'),
    ]
    /** Where the selection ends, named as `Block.edge` names an edge. */
    const end = (): string => {
      const selection = window.getSelection()
      const node = selection?.focusNode
      if (!selection || !node) return 'none'
      const offset = selection.focusOffset
      if (node === flow) return `between blocks @${offset}`
      const block = blocks.find((entry) => entry.element.contains(node))
      if (!block) return 'elsewhere'
      if (block.element.matches('[data-section-widget-frame]')) {
        return `in ${block.name}`
      }
      const range = document.createRange()
      range.setStart(block.element, 0)
      range.setEnd(node, offset)
      return `${block.name}@${range.toString().length}`
    }
    return { container, flow, blocks, end, paragraph, frame }
  }

  const root = document.documentElement
  /** A real pointer at a point of the viewport, over whatever is there. */
  const at = (x: number, y: number) => ({ target: root, coords: { x, y } })

  /**
   * Every state the selection is painted in: at each change and frame, with
   * where it ends and the stop the pointer is at then: `at.next` is the stop
   * of the next move, which the pointer is at once that move is dispatched.
   */
  function recordSelection(
    end: () => string,
    at: { stop: string | null; next: string | null },
  ) {
    const states: Array<{
      stop: string | null
      end: string
      ranges: number
      collapsed: boolean
      shown: boolean
      anchor: Node | null
      anchorOffset: number
    }> = []
    const record = (): void => {
      const selection = window.getSelection()
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null
      states.push({
        stop: at.stop,
        end: end(),
        ranges: selection?.rangeCount ?? 0,
        collapsed: selection?.isCollapsed ?? true,
        // What the browser highlights: its text, and boxes to paint.
        shown:
          (selection?.toString() ?? '').trim().length > 0 &&
          (range?.getClientRects().length ?? 0) > 0,
        anchor: selection?.anchorNode ?? null,
        anchorOffset: selection?.anchorOffset ?? 0,
      })
    }
    // The page puts its end back in a frame callback of the move, after the
    // browser's own drag moved it; a frame of a move is read after the page's
    // callbacks, once the move is handled, so it is what that frame paints.
    // A move the page answers on the window, beside the content, goes no
    // further than the window's capture listeners, the last of which is this
    // one's; any other reaches the window again, after the page's handlers.
    let moved = false
    let bubbled = false
    const readFrame = (): void => {
      moved = false
      record()
    }
    const onMoveCapture = (): void => {
      at.stop = at.next
      moved = true
      bubbled = false
      requestAnimationFrame(() => {
        if (!bubbled) readFrame()
      })
    }
    const onMove = (): void => {
      bubbled = true
      requestAnimationFrame(readFrame)
    }
    let frame = 0
    const everyFrame = (): void => {
      if (!moved) record()
      frame = requestAnimationFrame(everyFrame)
    }
    document.addEventListener('selectionchange', record)
    window.addEventListener('pointermove', onMoveCapture, { capture: true })
    window.addEventListener('pointermove', onMove)
    frame = requestAnimationFrame(everyFrame)
    return {
      states,
      stop: () => {
        cancelAnimationFrame(frame)
        document.removeEventListener('selectionchange', record)
        window.removeEventListener('pointermove', onMoveCapture, {
          capture: true,
        })
        window.removeEventListener('pointermove', onMove)
      },
    }
  }

  const frames = () =>
    new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))

  /**
   * Press at the start (inside a paragraph, or in the margin beside it),
   * drag up or down the page in small steps at one column, in the content or
   * in the margin, and stop just inside every gap between two blocks: one
   * pixel below the block above and one pixel above the block below. At both
   * the selection ends at the gap's near edge, on the side it started from.
   */
  async function dragOverGaps(
    start: 'text' | 'margin',
    direction: 'up' | 'down',
    column: 'content' | 'margin',
  ) {
    const { container, blocks, end, paragraph } = await setupGaps()
    const box = container.getBoundingClientRect()
    // A real pointer goes over whatever is there, the formatting toolbar
    // too: aim at the root, whose box is the viewport's.
    expect(root.getBoundingClientRect().top).toBe(0)
    const first = paragraph(direction === 'up' ? 'tail two' : 'alpha beta gamma delta')
    const line = first.getBoundingClientRect()
    // Upwards from the right margin, downwards from the left: the press's
    // caret is at the far end of its line, so every step selects text.
    const pressX =
      start === 'text'
        ? line.left + 30
        : direction === 'up'
          ? box.right - 10
          : box.left + 10
    const x = column === 'content' ? line.left + 40 : box.right - 10
    const stops: Array<{ y: number; expected: string; where: string }> = []
    for (let index = 0; index + 1 < blocks.length; index += 1) {
      const above = blocks[index]
      const below = blocks[index + 1]
      if (!above || !below) continue
      const top = above.element.getBoundingClientRect().bottom
      const bottom = below.element.getBoundingClientRect().top
      // A gap: the edges are more than two pixels apart.
      expect(bottom - top, `${above.name} | ${below.name}`).toBeGreaterThan(2)
      const where = `${above.name} | ${below.name}`
      // Started above: the end of the block above; below: the start of the
      // block below.
      const near = direction === 'down' ? above.edge(true) : below.edge(false)
      stops.push({ y: top + 1, expected: near, where: `${where}: below` })
      stops.push({ y: bottom - 1, expected: near, where: `${where}: above` })
    }
    if (direction === 'up') stops.reverse()

    await userEvent.pointer([
      { ...at(pressX, line.top + line.height / 2), keys: '[MouseLeft>]' },
    ])
    const anchor = window.getSelection()?.anchorNode ?? null
    const anchorOffset = window.getSelection()?.anchorOffset ?? 0
    expect(first.contains(anchor)).toBe(true)
    const pointer: { stop: string | null; next: string | null } = {
      stop: null,
      next: null,
    }
    const recording = recordSelection(end, pointer)
    const ends: Record<string, string> = {}
    const expected: Record<string, string> = {}
    try {
      let y = line.top + line.height / 2
      for (const stop of stops) {
        // Small steps to the stop, over lines, blocks, and gaps alike.
        const step = Math.sign(stop.y - y) * 6
        pointer.next = null
        while (Math.abs(stop.y - y) > 6) {
          y += step
          await userEvent.pointer([at(x, y)])
        }
        y = stop.y
        pointer.next = stop.where
        await userEvent.pointer([at(x, y)])
        await frames()
        ends[stop.where] = end()
        expected[stop.where] = stop.expected
      }
      pointer.next = null
      await userEvent.pointer([{ keys: '[/MouseLeft]' }])
      await frames()
    } finally {
      recording.stop()
    }
    // FR-SECTION-086: a gap counts for nothing. Anywhere in it the selection
    // ends at its near edge: every block from the start to the gap selected,
    // nothing of the block past it.
    expect(ends).toEqual(expected)
    // And on the way it never collapsed, never showed no highlight, and
    // never lost its anchor.
    const moved = recording.states.slice(
      recording.states.findIndex((state) => !state.collapsed),
    )
    expect(moved.length).toBeGreaterThan(stops.length)
    const broken = moved.filter(
      (state) =>
        state.ranges !== 1 ||
        state.collapsed ||
        !state.shown ||
        state.anchor !== anchor ||
        state.anchorOffset !== anchorOffset,
    )
    expect(broken).toEqual([])
    // No frame painted at a gap showed another end, not even the one the
    // browser's own drag gives the move before the page puts its end back.
    for (const stop of stops) {
      const painted = moved.filter((state) => state.stop === stop.where)
      expect(painted.length, stop.where).toBeGreaterThan(0)
      expect(
        painted.filter((state) => state.end !== stop.expected),
        stop.where,
      ).toEqual([])
    }
  }

  // FR-SECTION-086
  it('ends a drag at one height in a gap at the same place moving up as moving down', async () => {
    for (const from of ['above', 'below'] as const) {
      for (const column of ['content', 'margin'] as const) {
        const { container, flow, end, paragraph, frame } = await setupGaps()
        const box = container.getBoundingClientRect()
        const between = (element: HTMLElement, after: boolean): string => {
          const index = Array.prototype.indexOf.call(flow.childNodes, element)
          return `between blocks @${after ? index + 1 : index}`
        }
        const checklistFrame = frame(checklist)
        const table = frame(tableBlock)
        const image = frame(imageBlock)
        const canvas = frame(canvasBlock)
        // Next to text, a checklist, a table, an image, and a canvas. A
        // section of text reaches as far as its lines do.
        const gaps = [
          {
            name: 'alpha | checklist',
            upper: paragraph('alpha beta gamma delta'),
            lower: checklistFrame,
            end: 'alpha beta gamma delta@22',
            start: between(checklistFrame, false),
          },
          {
            name: 'middle one | middle two',
            upper: paragraph('middle one'),
            lower: paragraph('middle two'),
            end: 'middle one@10',
            start: 'middle two@0',
          },
          {
            name: 'middle two | table',
            upper: paragraph('middle two'),
            lower: table,
            end: 'middle two@10',
            start: between(table, false),
          },
          {
            name: 'table | image',
            upper: table,
            lower: image,
            end: between(table, true),
            start: between(image, false),
          },
          {
            name: 'image | canvas',
            upper: image,
            lower: canvas,
            end: between(image, true),
            start: between(canvas, false),
          },
          {
            name: 'canvas | tail one',
            upper: canvas,
            lower: paragraph('tail one'),
            end: between(canvas, true),
            start: 'tail one@0',
          },
        ]
        if (from === 'below') gaps.reverse()
        const pressed = paragraph(
          from === 'above' ? 'alpha beta gamma delta' : 'tail two',
        ).getBoundingClientRect()
        const x = column === 'content' ? pressed.left + 40 : box.right - 10
        let y = pressed.top + pressed.height / 2
        const moveTo = async (target: number): Promise<void> => {
          while (Math.abs(target - y) > 6) {
            y += Math.sign(target - y) * 6
            await userEvent.pointer([at(x, y)])
          }
          y = target
          await userEvent.pointer([at(x, y)])
          await frames()
        }
        await userEvent.pointer([
          { ...at(pressed.left + 30, y), keys: '[MouseLeft>]' },
        ])
        const found: Record<string, { there: string; back: string }> = {}
        const expected: Record<string, { there: string; back: string }> = {}
        // Away from the start, then past the height and back towards it.
        const away = from === 'above' ? 24 : -24
        try {
          for (const gap of gaps) {
            const top = gap.upper.getBoundingClientRect().bottom
            const bottom = gap.lower.getBoundingClientRect().top
            expect(bottom - top, gap.name).toBeGreaterThan(3)
            const near = from === 'above' ? gap.end : gap.start
            for (const [name, height] of [
              ['near the top', top + 1],
              ['middle', (top + bottom) / 2],
              ['near the bottom', bottom - 1],
            ] as const) {
              await moveTo(height)
              const there = end()
              await moveTo(height + away)
              await moveTo(height)
              found[`${gap.name}, ${name}`] = { there, back: end() }
              expected[`${gap.name}, ${name}`] = { there: near, back: near }
            }
          }
        } finally {
          await userEvent.pointer([{ keys: '[/MouseLeft]' }])
        }
        expect(found, `${from}, ${column}`).toEqual(expected)
      }
    }
  }, 120_000)

  for (const start of ['text', 'margin'] as const) {
    for (const direction of ['up', 'down'] as const) {
      // FR-SECTION-086, FR-SECTION-061, FR-SECTION-071, FR-SECTION-084
      it(`ends a drag from ${start === 'text' ? 'a paragraph' : 'the margin'} ${direction}wards at the nearer edge of the blocks around each gap`, async () => {
        await dragOverGaps(start, direction, 'content')
        await dragOverGaps(start, direction, 'margin')
      }, 60_000)
    }
  }
})

describe('PageSections drag selection of the first and last blocks', () => {
  const firstBlock = '0190a000-0000-7000-8000-000000001001'
  const secondText = '0190a000-0000-7000-8000-000000001002'
  const lastBlock = '0190a000-0000-7000-8000-000000001003'
  const fetchFromNetwork = globalThis.fetch

  beforeEach(() => {
    routingState.selectedId = documentId('0190a000-0000-7000-8000-000000001021')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.href)
        if (!url.pathname.startsWith('/api/blobs')) {
          return fetchFromNetwork(input, init)
        }
        const canvas = document.createElement('canvas')
        canvas.width = 200
        canvas.height = 80
        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, 'image/png'),
        )
        return new Response(blob, { headers: { 'Content-Type': 'image/png' } })
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    routingState.selectedId = null
  })

  type Kind = 'text' | 'image' | 'canvas'

  const entry = (id: string, kind: Kind, text: string): PageSectionEntry =>
    kind === 'text'
      ? section(id, { type: 'text', value: `<p>${text}</p>` })
      : kind === 'image'
        ? section(id, {
            type: 'image',
            image: {
              blob: documentId('0190a000-0000-7000-8000-000000001011'),
              alt: 'Plan',
              width: 200,
              height: 80,
            },
          })
        : section(id, { type: 'canvas' })

  /** A page of a block of `kind` between two paragraphs, at the top or end. */
  async function setupEdge(kind: Kind, at: 'first' | 'last') {
    cleanup()
    const id = at === 'first' ? firstBlock : lastBlock
    const blocks =
      at === 'first'
        ? [
            entry(firstBlock, kind, 'first block words'),
            entry(secondText, 'text', 'second block words'),
          ]
        : [
            entry(secondText, 'text', 'second block words'),
            entry(lastBlock, kind, 'last block words'),
          ]
    const { container } = render(PageSectionsHarness, {
      sections: blocks,
      newSectionAfterKey: null,
      checklistItems: [],
      checklistSupported: true,
      realCanvas: true,
    })
    // Margins beside and above the text column, as the app's page has.
    container.style.padding = '40px 30px'
    const flow = await waitFor(
      () => {
        const found = container.querySelector<HTMLElement>('[data-flow-editor]')
        if (!found) throw new Error('flow missing')
        return found
      },
      { timeout: 5000 },
    )
    const block = await waitFor(() => {
      const found = container.querySelector<HTMLElement>(
        kind === 'text'
          ? `[data-section-id="${id}"] p`
          : `[data-page-section="${id}"]`,
      )
      if (!found) throw new Error('block missing')
      if (kind === 'image' && !found.querySelector('img')) throw new Error('image not shown')
      if (kind === 'canvas' && !found.querySelector('.canvas-surface')) {
        throw new Error('canvas missing')
      }
      return found
    })
    const second = [...container.querySelectorAll<HTMLElement>('p')].find(
      (paragraph) => paragraph.textContent === 'second block words',
    )
    if (!second) throw new Error('second block missing')
    /** Whether the selection holds the block wholly. */
    const wholly = (): boolean => {
      const selection = window.getSelection()
      if (!selection || selection.rangeCount === 0) return false
      if (kind === 'text') {
        return (selection.toString() ?? '').includes(
          at === 'first' ? 'first block words' : 'last block words',
        )
      }
      const range = selection.getRangeAt(0)
      const frame = block.closest('[data-section-widget-frame]')
      if (!frame) return false
      const index = Array.prototype.indexOf.call(flow.childNodes, frame)
      const before = document.createRange()
      before.setStart(flow, index)
      const after = document.createRange()
      after.setStart(flow, index + 1)
      const covered =
        range.compareBoundaryPoints(Range.START_TO_START, before) <= 0 &&
        range.compareBoundaryPoints(Range.START_TO_END, after) >= 0
      const figure = block.querySelector('figure')
      return covered && (!figure || figure.hasAttribute('data-selected'))
    }
    return { container, block, second, wholly }
  }

  const root = document.documentElement
  const at = (x: number, y: number) => ({ target: root, coords: { x, y } })
  const frames = () =>
    new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))

  async function dragTo(
    from: { x: number; y: number },
    x: number,
    target: number,
  ): Promise<void> {
    let y = from.y
    await userEvent.pointer([{ ...at(from.x, y), keys: '[MouseLeft>]' }])
    while (Math.abs(target - y) > 8) {
      y += Math.sign(target - y) * 8
      await userEvent.pointer([at(x, y)])
    }
    await userEvent.pointer([at(x, target)])
    await frames()
  }

  // FR-SECTION-087
  it('selects the first block wholly from above it, from the text or the margin', async () => {
    const found: Record<string, boolean> = {}
    const wanted: Record<string, boolean> = {}
    for (const kind of ['text', 'image', 'canvas'] as const) {
      for (const start of ['text', 'margin'] as const) {
        // Just above the first block, and up in the space above the content.
        for (const height of ['just above', 'top of the page'] as const) {
          const { container, block, second, wholly } = await setupEdge(kind, 'first')
          const page = container.getBoundingClientRect()
          const line = second.getBoundingClientRect()
          const top = block.getBoundingClientRect().top
          const x = start === 'text' ? line.left + 40 : page.right - 10
          await dragTo(
            { x: start === 'text' ? line.left + 30 : page.right - 10, y: line.top + line.height / 2 },
            x,
            height === 'just above' ? top - 3 : page.top + 4,
          )
          const name = `${kind}, from the ${start}, ${height}`
          // The image takes its selected state on the selection's change.
          await frames()
          found[name] = wholly()
          wanted[name] = true
          await userEvent.pointer([{ keys: '[/MouseLeft]' }])
          await frames()
          found[`${name}, released`] = wholly()
          wanted[`${name}, released`] = true
        }
      }
    }
    expect(found).toEqual(wanted)
  }, 120_000)

  // FR-SECTION-087
  it('selects the last block wholly from below it', async () => {
    const found: Record<string, boolean> = {}
    const wanted: Record<string, boolean> = {}
    for (const kind of ['text', 'image', 'canvas'] as const) {
      for (const start of ['text', 'margin'] as const) {
        const { container, block, second, wholly } = await setupEdge(kind, 'last')
        const page = container.getBoundingClientRect()
        const line = second.getBoundingClientRect()
        const bottom = block.getBoundingClientRect().bottom
        await dragTo(
          { x: start === 'text' ? line.left + 2 : page.left + 10, y: line.top + line.height / 2 },
          start === 'text' ? line.left + 40 : page.right - 10,
          Math.min(bottom + 12, page.bottom - 2),
        )
        await frames()
        found[`${kind}, from the ${start}`] = wholly()
        wanted[`${kind}, from the ${start}`] = true
        await userEvent.pointer([{ keys: '[/MouseLeft]' }])
      }
    }
    expect(found).toEqual(wanted)
  }, 120_000)
})

describe('PageSections caret beside a block is the browser caret', () => {
  /** The height the browser gives a line of text, and so its caret, in `element`'s font. */
  function textHeightIn(element: HTMLElement): number {
    const style = getComputedStyle(element)
    const box = document.createElement('div')
    box.style.cssText = 'position: fixed; inset: 0 auto auto 0; visibility: hidden;'
    const text = document.createElement('span')
    text.style.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
    text.textContent = 'x'
    box.append(text)
    document.body.append(box)
    const height = text.getBoundingClientRect().height
    box.remove()
    return height
  }

  function caretBeside(container: HTMLElement, side: 'start' | 'end'): HTMLElement {
    const found = container.querySelector<HTMLElement>(
      `[data-block-${side}="${checklist}"]`,
    )
    if (!found) throw new Error(`caret ${side} of the checklist missing`)
    return found
  }

  // FR-SECTION-097, FR-SECTION-050, FR-SECTION-089
  it('shows the browser caret, as tall as the block, before and after it', async () => {
    const container = setup()
    await flowAndLabels(container)

    for (const side of ['end', 'start'] as const) {
      const caret = caretBeside(container, side)
      caret.focus()
      await waitFor(() => expect(document.activeElement).toBe(caret))
      const selection = window.getSelection()
      // The browser draws its own caret where the selection is collapsed.
      expect(caret.isContentEditable).toBe(true)
      expect(selection?.isCollapsed).toBe(true)
      expect(caret.contains(selection?.anchorNode ?? null)).toBe(true)
      // One line of the caret's text, and so the caret, spans the block.
      const height = caret.getBoundingClientRect().height
      expect(height).toBeGreaterThan(40)
      await waitFor(() => {
        expect(Number.parseFloat(getComputedStyle(caret).lineHeight)).toBeCloseTo(height, 0)
        expect(Math.abs(textHeightIn(caret) - height)).toBeLessThanOrEqual(1.5)
      })
      // A caret the browser widens with its height (Firefox on Linux) is cut
      // to the 2px box, whatever part of the element it is painted with.
      expect(caret.getBoundingClientRect().width).toBeCloseTo(2, 0)
      expect(getComputedStyle(caret).clipPath).toBe('inset(0px)')
      // No drawn bar blinks on a timer of its own.
      expect(getComputedStyle(caret).animationName).toBe('none')
      expect(getComputedStyle(caret).backgroundColor).toBe('rgba(0, 0, 0, 0)')
      // The caret is no text selection that collaborators would be shown.
      expect(activeSelectionReport()).toBeNull()
    }
  })

  // FR-SECTION-098
  it('puts no caret position after a text block in the page text', async () => {
    const container = setup()
    await flowAndLabels(container)

    expect(caretBeside(container, 'end')).not.toBeNull()
    expect(container.querySelector(`[data-block-end="${textA}"]`)).toBeNull()
    expect(container.querySelector(`[data-block-end="${textC}"]`)).toBeNull()
    expect(container.querySelectorAll('.block-end-caret')).toHaveLength(1)
  })

  // FR-SECTION-097
  it('keeps the caret as tall as the block when the block grows', async () => {
    const container = setup()
    await flowAndLabels(container)
    const caret = caretBeside(container, 'end')
    caret.focus()
    await waitFor(() => expect(document.activeElement).toBe(caret))
    const before = caret.getBoundingClientRect().height
    const block = caret.closest<HTMLElement>('[data-page-section]')
    if (!block) throw new Error('checklist section missing')
    block.style.minHeight = `${before + 60}px`

    await waitFor(() => {
      const height = caret.getBoundingClientRect().height
      expect(height).toBeGreaterThan(before + 30)
      expect(Number.parseFloat(getComputedStyle(caret).lineHeight)).toBeCloseTo(height, 0)
    })
  })

  // FR-SECTION-097
  it('takes no text typed at the caret and leaves no selection behind', async () => {
    const container = setup()
    const { flow, labels } = await flowAndLabels(container)
    const caret = caretBeside(container, 'end')
    const text = flow.textContent
    caret.focus()
    await waitFor(() => expect(document.activeElement).toBe(caret))

    await userEvent.keyboard('xy ')

    expect(caret.textContent).toBe('')
    expect(caret.childNodes).toHaveLength(0)
    expect(flow.textContent).toBe(text)
    expect(document.activeElement).toBe(caret)

    labels[0]?.focus()
    await waitFor(() => expect(document.activeElement).toBe(labels[0]))
    expect(caret.contains(window.getSelection()?.anchorNode ?? null)).toBe(false)
  })

  // FR-SECTION-130
  it('focuses the trailing block-end caret when clicking whitespace below a trailing opaque block', async () => {
    const trailingTable = section('0190a000-0000-7000-8000-000000000899', {
      type: 'table',
    })
    const trailingTableConfig: TableSectionConfig = {
      columns: [{ id: newColumnId(), name: 'Item', type: 'string' }],
      rows: [],
    }
    const result = render(PageSectionsHarness, {
      sections: [trailingTable],
      tableConfigFor: () => trailingTableConfig,
      newSectionAfterKey: null,
      pageCanWrite: true,
    })
    const container = result.container
    const sectionsEl = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('.page-selection-bridge')
      if (!el) throw new Error('page-selection-bridge missing')
      return el
    })
    sectionsEl.style.paddingBottom = '120px'
    const caret = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-block-end="${trailingTable.id}"]`,
      )
      if (!el) throw new Error('trailing block-end caret missing')
      return el
    })
    expect(getComputedStyle(caret).zIndex).toBe('4')

    const bridgeBox = sectionsEl.getBoundingClientRect()
    const blockEl = container.querySelector<HTMLElement>(
      `[data-page-section="${trailingTable.id}"]`,
    )
    if (!blockEl) throw new Error('trailing table section missing')
    const blockBox = blockEl.getBoundingClientRect()
    await userEvent.pointer([
      {
        target: sectionsEl,
        coords: {
          x: blockBox.left - bridgeBox.left + 40,
          y: blockBox.bottom - bridgeBox.top + 40,
        },
        keys: '[MouseLeft>]',
      },
      {
        target: sectionsEl,
        coords: {
          x: blockBox.left - bridgeBox.left + 40,
          y: blockBox.bottom - bridgeBox.top + 40,
        },
        keys: '[/MouseLeft]',
      },
    ])

    await waitFor(() => expect(document.activeElement).toBe(caret))
  })
})

describe('opaque blocks selected tint vs focused outline', () => {
  function expectedTint(container: HTMLElement): string {
    const swatch = document.createElement('div')
    swatch.style.background = 'color-mix(in srgb, Highlight 60%, transparent)'
    swatch.style.forcedColorAdjust = 'none'
    container.append(swatch)
    try {
      return getComputedStyle(swatch).backgroundColor
    } finally {
      swatch.remove()
    }
  }

  function overlayTint(element: HTMLElement): string | null {
    const overlay = getComputedStyle(element, '::after')
    return overlay.content === 'none' ? null : overlay.backgroundColor
  }

  function hasOutline(element: HTMLElement): boolean {
    const style = getComputedStyle(element)
    return (
      style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0
    )
  }

  // FR-SECTION-143, FR-CANVAS-224, FR-CHECK-009
  it('applies translucent Highlight tint when selected and distinct focus outline/border when focused across all opaque block types', async () => {
    const colId = newColumnId()
    const tableCfg: TableSectionConfig = {
      columns: [{ id: colId, name: 'Title', type: 'string' }],
      rows: [{ id: newRowId(), cells: { [colId]: 'Row value' } }],
    }
    const sourcePage = documentId('0190a000-0000-7000-8000-000000000f00')
    const beforeId = '0190a000-0000-7000-8000-000000000f01'
    const canvasId = '0190a000-0000-7000-8000-000000000f02'
    const imageId = '0190a000-0000-7000-8000-000000000f03'
    const linkId = '0190a000-0000-7000-8000-000000000f04'
    const pollId = '0190a000-0000-7000-8000-000000000f10'
    const mapId = '0190a000-0000-7000-8000-000000000f11'
    const fileId = '0190a000-0000-7000-8000-000000000f12'
    const mathId = '0190a000-0000-7000-8000-000000000f13'
    const embedId = '0190a000-0000-7000-8000-000000000f14'
    const commentsId = '0190a000-0000-7000-8000-000000000f15'
    const tableId = '0190a000-0000-7000-8000-000000000f05'
    const checklistId = '0190a000-0000-7000-8000-000000000f06'
    const canvasViewId = '0190a000-0000-7000-8000-000000000f07'
    const tableViewId = '0190a000-0000-7000-8000-000000000f08'
    const checklistViewId = '0190a000-0000-7000-8000-000000000f09'
    const errorViewId = '0190a000-0000-7000-8000-000000000f0a'
    const draftViewId = '0190a000-0000-7000-8000-000000000f0b'
    const textViewId = '0190a000-0000-7000-8000-000000000f0c'
    const unknownId = '0190a000-0000-7000-8000-000000000f0d'
    const afterId = '0190a000-0000-7000-8000-000000000f0e'

    const viewedCanvas = section('0190a000-0000-7000-8000-000000000f21', {
      type: 'canvas',
    })
    const viewedTable = section('0190a000-0000-7000-8000-000000000f22', {
      type: 'table',
    })
    const viewedChecklist = section('0190a000-0000-7000-8000-000000000f23', {
      type: 'checklist',
    })
    const viewedText = section('0190a000-0000-7000-8000-000000000f24', {
      type: 'text',
      value: '<p>Viewed inline paragraph</p>',
    })

    const allSections: PageSectionEntry[] = [
      section(beforeId, { type: 'text', value: '<p>Leading paragraph</p>' }),
      section(canvasId, { type: 'canvas' }),
      section(imageId, {
        type: 'image',
        image: {
          blob: documentId('0190a000-0000-7000-8000-000000000f30'),
          alt: 'Blueprint',
          width: 200,
          height: 100,
        },
      }),
      section(linkId, {
        type: 'link',
        link: {
          href: 'https://example.com/spec',
          preview: { title: 'Spec Card', site: 'Example' },
        },
      }),
      section(pollId, {
        type: 'poll',
        poll: { question: 'Choose a snack' },
      }),
      section(mapId, {
        type: 'map',
      }),
      section(fileId, {
        type: 'file',
        file: {
          blob: documentId('0190a000-0000-7000-8000-000000000f31'),
          name: 'design.pdf',
          mediaType: 'application/pdf',
          size: 4096,
        },
      }),
      section(mathId, {
        type: 'math',
        math: { latex: 'E = mc^2' },
      }),
      section(embedId, {
        type: 'embed',
        embed: {
          url: 'https://example.com/embed',
          embedUrl: 'https://example.com/embed',
          title: 'Embedded spec',
        },
      }),
      section(commentsId, {
        type: 'comments',
        comments: { title: 'Feedback' },
      }),
      section(tableId, { type: 'table' }),
      section(checklistId, { type: 'checklist' }),
      section(canvasViewId, {
        type: 'view',
        view: { $ref: sourcePage, block: viewedCanvas.id },
      }),
      section(tableViewId, {
        type: 'view',
        view: { $ref: sourcePage, block: viewedTable.id },
      }),
      section(checklistViewId, {
        type: 'view',
        view: { $ref: sourcePage, block: viewedChecklist.id },
      }),
      section(errorViewId, {
        type: 'view',
        view: { $ref: sourcePage, block: 'missing-block' as SectionId },
      }),
      section(draftViewId, { type: 'view', draft: true }),
      section(textViewId, {
        type: 'view',
        view: { $ref: sourcePage, block: viewedText.id },
      }),
      section(unknownId, { type: 'mystery' as PageSectionEntry['type'] }),
      section(afterId, { type: 'text', value: '<p>Trailing paragraph</p>' }),
    ]

    const { container } = render(PageSectionsHarness, {
      sections: allSections,
      newSectionAfterKey: null,
      pageCanWrite: true,
      realCanvas: true,
      // Keep map, embed, and file blocks offline so browser tests make zero external requests.
      networkOnline: false,
      pollOptionsFor: () => [
        {
          id: trySectionId('0190a000-0000-7000-8000-000000000f41') as SectionId,
          label: 'Option A',
          voters: [],
        },
        {
          id: trySectionId('0190a000-0000-7000-8000-000000000f42') as SectionId,
          label: 'Option B',
          voters: [],
        },
      ],
      commentsFor: () => [
        {
          id: trySectionId('0190a000-0000-7000-8000-000000000f43') as SectionId,
          author: userId('0190a000-0000-7000-8000-000000000f44'),
          body: 'Ship it!',
          createdAt: '2026-12-11T10:00:00.000Z',
          likes: [],
          dislikes: [],
          reactions: [],
        },
      ],
      checklistItems: items,
      checklistSupported: true,
      tableConfigFor: () => tableCfg,
      viewTableConfigs: { [tableViewId]: tableCfg },
      viewTableStatuses: { [tableViewId]: 'ready' },
      resolveView: (view) => {
        if (view.block === viewedCanvas.id) {
          return { status: 'ready', block: viewedCanvas, content: null }
        }
        if (view.block === viewedTable.id) {
          return { status: 'ready', block: viewedTable, content: null }
        }
        if (view.block === viewedChecklist.id) {
          return { status: 'ready', block: viewedChecklist, content: null }
        }
        if (view.block === viewedText.id) {
          return {
            status: 'ready',
            block: viewedText,
            content: { kind: 'text', doc: '<p>Viewed inline paragraph</p>' },
          }
        }
        return { status: 'error', message: 'Source block removed' }
      },
    })

    const beforeParagraph = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-flow-editor] [data-page-section="${beforeId}"] p`,
      )
      if (!el) throw new Error('before paragraph missing')
      return el
    })
    await waitFor(() =>
      expect(
        container.querySelector(`[data-page-section="${canvasId}"] .canvas-root`),
      ).not.toBeNull(),
    )
    await waitFor(() =>
      expect(
        container.querySelector(
          `[data-page-section="${checklistId}"] .check-row .rich-text-content`,
        ),
      ).not.toBeNull(),
    )

    const contentOf = (id: string): HTMLElement => {
      const el = container.querySelector<HTMLElement>(
        `[data-page-section="${id}"] > .page-block-content`,
      )
      if (!el) throw new Error(`missing content for ${id}`)
      return el
    }

    const opaqueContentIds = [
      canvasId,
      linkId,
      pollId,
      mapId,
      fileId,
      mathId,
      embedId,
      commentsId,
      tableId,
      checklistId,
      canvasViewId,
      tableViewId,
      checklistViewId,
      errorViewId,
      draftViewId,
      unknownId,
    ]
    const imageFigure = container.querySelector<HTMLElement>(
      `[data-page-section="${imageId}"] figure.image-block`,
    )
    if (!imageFigure) throw new Error('image figure missing')

    // Ctrl+A selects the entire page: every opaque block gets the translucent
    // Highlight tint, the text view stays native text, and nothing shows focus outlines.
    await userEvent.click(beforeParagraph)
    await userEvent.keyboard('{Control>}a{/Control}')

    const tint = expectedTint(container)
    await waitFor(() => {
      for (const id of opaqueContentIds) {
        expect(contentOf(id).hasAttribute('data-in-selection'), id).toBe(true)
      }
      expect(imageFigure.hasAttribute('data-in-selection')).toBe(true)
    })

    for (const id of opaqueContentIds) {
      const content = contentOf(id)
      expect(overlayTint(content), id).toBe(tint)
      expect(getComputedStyle(content).isolation, id).toBe('isolate')
      expect(getComputedStyle(content, '::after').forcedColorAdjust, id).toBe(
        'none',
      )
      expect(hasOutline(content), id).toBe(false)
    }
    expect(overlayTint(imageFigure)).toBe(tint)
    // A view of text is not an opaque block; it keeps native inline text selection.
    expect(contentOf(textViewId).hasAttribute('data-in-selection')).toBe(false)

    // Forced colors preserves the Highlight selection tint (Chromium CDP).
    if (/Chrome|Chromium/i.test(navigator.userAgent)) {
      const session = cdp() as unknown as {
        send: (method: string, params: object) => Promise<unknown>
      }
      try {
        await session.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'forced-colors', value: 'active' }],
        })
        await waitFor(() =>
          expect(matchMedia('(forced-colors: active)').matches).toBe(true),
        )
        const forcedTint = expectedTint(container)
        expect(overlayTint(contentOf(canvasId))).toBe(forcedTint)
        expect(overlayTint(contentOf(tableId))).toBe(forcedTint)
        expect(overlayTint(contentOf(checklistId))).toBe(forcedTint)
      } finally {
        await session.send('Emulation.setEmulatedMedia', { features: [] })
      }
    }

    // Collapsing selection clears the tint on every opaque block.
    await userEvent.click(beforeParagraph)
    await waitFor(() => {
      for (const id of opaqueContentIds) {
        expect(contentOf(id).hasAttribute('data-in-selection'), id).toBe(false)
      }
      expect(imageFigure.hasAttribute('data-in-selection')).toBe(false)
    })

    // Focused states show crisp outlines/borders without selection tint:
    // 1. Canvas & Map outer block focus vs entered state
    const canvasSurface = container.querySelector<HTMLElement>(
      `[data-page-section="${canvasId}"] .canvas-surface`,
    )
    const canvasRoot = canvasSurface?.closest<HTMLElement>('.canvas-root')
    if (!canvasSurface || !canvasRoot) throw new Error('canvas missing')
    canvasSurface.focus()
    expect(hasOutline(canvasRoot)).toBe(true)
    expect(overlayTint(contentOf(canvasId))).toBeNull()

    const mapSurface = container.querySelector<HTMLElement>(
      `[data-page-section="${mapId}"] .map-surface`,
    )
    const mapCard = mapSurface?.closest<HTMLElement>('.map-card')
    if (!mapSurface || !mapCard) throw new Error('map missing')
    mapSurface.focus()
    expect(hasOutline(mapCard)).toBe(true)
    expect(overlayTint(contentOf(mapId))).toBeNull()

    // 2. Checklist block focus outlines the block container, keeping row outline none (FR-CHECK-009)
    const checklistLabel = container.querySelector<HTMLElement>(
      `[data-page-section="${checklistId}"] .check-row .rich-text-content`,
    )
    const checklistRow = checklistLabel?.closest<HTMLElement>('.check-row')
    if (!checklistLabel || !checklistRow) throw new Error('checklist missing')
    checklistLabel.focus()
    expect(hasOutline(contentOf(checklistId))).toBe(true)
    expect(getComputedStyle(checklistRow).outlineStyle).toBe('none')
    expect(overlayTint(contentOf(checklistId))).toBeNull()

    // 3. Unknown placeholder focus outlines the placeholder container without tint
    const removeButton = container.querySelector<HTMLElement>(
      `[data-page-section="${unknownId}"] .block-placeholder-remove`,
    )
    const placeholder = removeButton?.closest<HTMLElement>('.block-placeholder')
    if (!removeButton || !placeholder) throw new Error('placeholder missing')
    removeButton.focus()
    expect(hasOutline(placeholder)).toBe(true)
    expect(overlayTint(contentOf(unknownId))).toBeNull()

    // 4. Draft view focus shows a visible focus outline without tint
    const draftButton = container.querySelector<HTMLElement>(
      `[data-page-section="${draftViewId}"] .view-source-draft`,
    )
    if (!draftButton) throw new Error('draft view button missing')
    draftButton.focus()
    await userEvent.keyboard('{Tab}{Shift>}{Tab}{/Shift}')
    expect(overlayTint(contentOf(draftViewId))).toBeNull()

    // 5. DR-0099 rich opaque cards focus their inner control without an outer
    //    card outline or selection tint (DR-0086)
    const richFocusChecks: Array<[string, string, string]> = [
      [pollId, '.poll-card', '.poll-icon-btn'],
      [fileId, '.file-card', '.file-card-download'],
      [mathId, '.math-card', '.math-edit-btn'],
      [embedId, '.embed-card', '.embed-icon-btn'],
      [commentsId, '.comments-card', '.comments-composer :is(.rich-text-content, textarea)'],
    ]
    for (const [id, cardSelector, focusSelector] of richFocusChecks) {
      const target = container.querySelector<HTMLElement>(
        `[data-page-section="${id}"] ${focusSelector}`,
      )
      const card = container.querySelector<HTMLElement>(
        `[data-page-section="${id}"] ${cardSelector}`,
      )
      if (!target || !card) {
        throw new Error(`missing rich block focus target for ${id}`)
      }
      target.focus()
      expect(document.activeElement, id).toBe(target)
      expect(hasOutline(card), id).toBe(false)
      expect(overlayTint(contentOf(id)), id).toBeNull()
    }

    // 5. Table block focus highlights its frame border without tint
    const tableHeader = container.querySelector<HTMLElement>(
      `[data-page-section="${tableId}"] .data-table`,
    )
    expect(tableHeader).not.toBeNull()
    expect(overlayTint(contentOf(tableId))).toBeNull()

    // 6. Link block has no tint when collapsed
    expect(overlayTint(contentOf(linkId))).toBeNull()
  })

  // FR-SECTION-073, FR-SECTION-147
  it('leaves presses on classic and overlay vertical scrollbars to the browser without stealing focus', async () => {
    const main = document.createElement('main')
    main.className = 'main'
    main.style.cssText =
      'position: fixed; inset: 0; overflow-y: auto; overflow-x: hidden; height: 480px;'
    const shell = document.createElement('div')
    shell.className = 'page-shell'
    shell.style.cssText = 'width: 100%; min-height: 1800px; padding: 0 120px;'
    const pageEl = document.createElement('article')
    pageEl.className = 'page'
    shell.append(pageEl)
    main.append(shell)
    document.body.append(main)

    try {
      const paragraphId = '0190a000-0000-7000-8000-000000000f01' as SectionId
      render(PageSectionsHarness, {
        target: pageEl,
        props: {
          sections: [
            {
              id: paragraphId,
              type: 'text',
              value: '<p>Scrollbar press should not focus this paragraph.</p>',
            },
          ],
          newSectionAfterKey: null,
        },
      })
      await waitFor(() =>
        expect(pageEl.querySelector('[data-flow-editor] p')).toHaveTextContent(
          'Scrollbar press should not focus this paragraph.',
        ),
      )

      const paragraph = pageEl.querySelector<HTMLElement>('[data-flow-editor] p')
      if (!paragraph) throw new Error('paragraph missing')
      const lineY =
        paragraph.getBoundingClientRect().top +
        paragraph.getBoundingClientRect().height / 2

      // Simulate overlay scrollbars (`offsetWidth === clientWidth`) while
      // vertically overflowing, matching Firefox GTK / macOS.
      Object.defineProperty(main, 'offsetWidth', {
        configurable: true,
        get: () => main.clientWidth,
      })

      const mainBox = main.getBoundingClientRect()
      const scrollbarX = mainBox.left + main.clientWidth - 6

      for (const pressTarget of [main, shell]) {
        ;(document.activeElement as HTMLElement | null)?.blur?.()
        pressTarget.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerType: 'mouse',
            clientX: scrollbarX,
            clientY: lineY,
          }),
        )
        const down = new MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          clientX: scrollbarX,
          clientY: lineY,
        })
        pressTarget.dispatchEvent(down)
        expect(down.defaultPrevented).toBe(false)
        expect(document.activeElement).not.toBe(
          pageEl.querySelector('[data-flow-editor]'),
        )
      }

      // Pressing further left in the blank margin (outside the 16px overlay
      // scrollbar strip) still places the caret on the line (FR-SECTION-070).
      const marginX = paragraph.getBoundingClientRect().right + 20
      expect(marginX).toBeLessThan(mainBox.left + main.clientWidth - 20)
      shell.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerType: 'mouse',
          clientX: marginX,
          clientY: lineY,
        }),
      )
      const marginDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: marginX,
        clientY: lineY,
      })
      shell.dispatchEvent(marginDown)
      expect(marginDown.defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(
        pageEl.querySelector('[data-flow-editor]'),
      )
    } finally {
      main.remove()
    }
  })

  // FR-EDITOR-073: clicking non-focusable chrome inside opaque widget frames
  // does not focus the outer [data-flow-editor] or paint a stray caret, while
  // keeping native carets on editable controls and preserving text selection.
  it('absorbs clicks on non-focusable opaque widget chrome without focusing the flow editor or painting a stray caret', async () => {
    const beforeId = '0190a000-0000-7000-8000-000000000f81'
    const commentsId = '0190a000-0000-7000-8000-000000000f82'
    const mapId = '0190a000-0000-7000-8000-000000000f83'

    const { container } = render(PageSectionsHarness, {
      sections: [
        section(beforeId, { type: 'text', value: '<p>Lead text</p>' }),
        section(commentsId, {
          type: 'comments',
          comments: { title: 'Comments' },
        }),
        section(mapId, {
          type: 'map',
        }),
      ],
      newSectionAfterKey: null,
      pageCanWrite: true,
      networkOnline: false,
      commentsFor: () => [
        {
          id: trySectionId('0190a000-0000-7000-8000-000000000f84') as SectionId,
          author: userId('0190a000-0000-7000-8000-000000000f85'),
          body: 'Review this thread',
          createdAt: '2026-12-12T08:00:00.000Z',
          likes: [userId('0190a000-0000-7000-8000-000000000f85')],
          dislikes: [],
          reactions: [],
        },
      ],
    })

    const flowEditor = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-flow-editor]')
      if (!el) throw new Error('flow editor missing')
      return el
    })
    const commentsFrame = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-section-widget-frame="${commentsId}"]`,
      )
      if (!el?.querySelector('.comments-card')) {
        throw new Error('comments frame missing')
      }
      return el
    })
    const mapFrame = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        `[data-section-widget-frame="${mapId}"]`,
      )
      if (!el?.querySelector('.map-card')) {
        throw new Error('map frame missing')
      }
      return el
    })

    // Widget frames stay out of Tab order and suppress carets on non-editable chrome.
    expect(commentsFrame.tabIndex).toBe(-1)
    expect(mapFrame.tabIndex).toBe(-1)
    expect(getComputedStyle(commentsFrame).caretColor).toBe('rgba(0, 0, 0, 0)')
    expect(getComputedStyle(mapFrame).caretColor).toBe('rgba(0, 0, 0, 0)')

    // Clicking non-focusable chrome inside CommentsBlock (footer bar) and MapBlock
    // (offline banner) does not focus [data-flow-editor].
    const commentsFooter = commentsFrame.querySelector<HTMLElement>(
      '.comments-footer-bar',
    )
    const mapBanner = mapFrame.querySelector<HTMLElement>(
      '.map-card-offline-banner',
    )
    if (!commentsFooter || !mapBanner) {
      throw new Error('widget chrome missing')
    }
    commentsFooter.scrollIntoView({ block: 'center' })
    await userEvent.click(commentsFooter)
    expect(document.activeElement).not.toBe(flowEditor)

    mapBanner.scrollIntoView({ block: 'center' })
    await userEvent.click(mapBanner)
    expect(document.activeElement).not.toBe(flowEditor)

    // Native text selection inside opaque widget text remains usable.
    const commentTextEl = commentsFrame.querySelector<HTMLElement>(
      '.comments-body-rich p, .comments-body',
    )
    if (!commentTextEl) throw new Error('comment body missing')
    commentTextEl.scrollIntoView({ block: 'center' })
    const box = commentTextEl.getBoundingClientRect()
    const midY = Math.max(2, Math.round(box.height / 2))
    await userEvent.pointer([
      {
        target: commentTextEl,
        coords: { x: 4, y: midY },
        keys: '[MouseLeft>]',
      },
      {
        target: commentTextEl,
        coords: { x: 72, y: midY },
      },
      { keys: '[/MouseLeft]' },
    ])
    expect(window.getSelection()?.toString().trim().length ?? 0).toBeGreaterThan(
      0,
    )

    // Editable controls nested inside opaque widgets (comment composer & block-end
    // caret) restore visible native caret-color.
    const composer = await waitFor(() => {
      const el = commentsFrame.querySelector<HTMLElement>(
        'form.comments-composer :is(.rich-text-content, textarea)',
      )
      if (!el) throw new Error('composer missing')
      return el
    })
    const blockEndCaret = commentsFrame.querySelector<HTMLElement>(
      '.block-end-caret',
    )
    expect(getComputedStyle(composer).caretColor).not.toBe('rgba(0, 0, 0, 0)')
    if (!blockEndCaret) throw new Error('block-end caret missing')
    expect(getComputedStyle(blockEndCaret).caretColor).not.toBe(
      'rgba(0, 0, 0, 0)',
    )
  })
})
