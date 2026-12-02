import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, userEvent } from 'vitest/browser'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import { routingState } from '@/lib/app/routing.svelte'
import { activeSelectionReport } from '@/lib/collab/textSelectionState'
import {
  CHECKLIST_CLIPBOARD_MIME,
  serializeChecklistClipboard,
} from '@/lib/editor/checklistClipboard'
import type { ChecklistItemState } from '@/lib/models/checklist'
import {
  documentId,
  newColumnId,
  type SectionId,
  trySectionId,
} from '@/lib/models/ids'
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

  const blocks: PageSectionEntry[] = [
    section(textA, { type: 'text', value: '<p>alpha beta gamma delta</p>' }),
    section(checklist, { type: 'checklist' }),
    section(tableBlock, {
      type: 'table',
      table: {
        columns: [{ id: newColumnId(), name: 'Name', type: 'string' as const }],
        rows: [{ $ref: documentId('0190a000-0000-7000-8000-000000000a11') }],
        cells: {},
      },
    }),
    section(viewBlock, {
      type: 'view',
      view: {
        $ref: documentId('0190a000-0000-7000-8000-000000000a12'),
        block: trySectionId(textA) as SectionId,
      },
    }),
    section(canvasBlock, { type: 'canvas', canvas: { objects: [] } }),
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
      singlePageRoot: true,
      newSectionAfterKey: null,
      checklistItems: items,
      checklistItemsFor: (id: string) => (id === checklist ? items : []),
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
    return { container, labels, picture, block, caretOf, press, onRemoveBlockEnd }
  }

  /** The caret is after the block, and no text caret is left inside it. */
  async function expectCaretAfter(
    block: HTMLElement,
    caret: HTMLElement,
  ): Promise<void> {
    await waitFor(() => expect(document.activeElement).toBe(caret))
    const frame = block.closest('[data-section-widget-frame]')
    expect(frame).not.toBeNull()
    const selection = window.getSelection()
    expect(frame?.contains(selection?.anchorNode ?? null)).toBe(false)
    expect(frame?.contains(selection?.focusNode ?? null)).toBe(false)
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

  // FR-SECTION-050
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
    try {
      const light = colorOf('var(--text)')
      expect(getComputedStyle(caret).backgroundColor).toBe(light)

      await emulate([{ name: 'prefers-color-scheme', value: 'dark' }])
      await waitFor(() => expect(colorOf('var(--text)')).not.toBe(light))
      expect(getComputedStyle(caret).backgroundColor).toBe(
        colorOf('var(--text)'),
      )

      // Forced colors repaint backgrounds: the bar is a border in the
      // system text color, still 2px wide.
      await emulate([{ name: 'forced-colors', value: 'active' }])
      await waitFor(() =>
        expect(matchMedia('(forced-colors: active)').matches).toBe(true),
      )
      const style = getComputedStyle(caret)
      expect(style.borderLeftStyle).toBe('solid')
      expect(style.borderLeftWidth).toBe('2px')
      expect(style.borderLeftColor).toBe(colorOf('CanvasText'))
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

  // FR-SECTION-073, FR-SECTION-083
  it('leaves a press left of a table to the browser', async () => {
    const { container, block, caretOf, press } = await setupBlocks()
    // As tall as a table of several rows: no line of text is near the
    // middle of it.
    block(tableBlock).style.minBlockSize = '240px'
    const box = block(tableBlock).getBoundingClientRect()
    let prevented: boolean | null = null
    const watch = (event: MouseEvent): void => {
      prevented = event.defaultPrevented
    }
    window.addEventListener('mousedown', watch)
    try {
      await press(
        container.getBoundingClientRect().left + 12,
        box.top + box.height / 2,
      )
    } finally {
      window.removeEventListener('mousedown', watch)
    }
    expect(prevented).toBe(false)
    expect(document.activeElement).not.toBe(caretOf(tableBlock))
  })
})

describe('PageSections drag from beside a block', () => {
  const tableBlock = '0190a000-0000-7000-8000-000000000b01'
  const below = '0190a000-0000-7000-8000-000000000b02'

  // FR-SECTION-071, FR-SECTION-083
  it('selects from after a table to the pointer for a drag that starts beside it', async () => {
    const onRemoveBlockEnd = vi.fn()
    const { container } = render(PageSectionsHarness, {
      sections: [
        section(textA, { type: 'text', value: '<p>alpha beta gamma delta</p>' }),
        section(checklist, { type: 'checklist' }),
        section(tableBlock, {
          type: 'table',
          table: {
            columns: [{ id: newColumnId(), name: 'Name', type: 'string' as const }],
            rows: [{ $ref: documentId('0190a000-0000-7000-8000-000000000b11') }],
            cells: {},
          },
        }),
        section(below, { type: 'text', value: '<p>below the table text</p>' }),
      ],
      singlePageRoot: true,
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
        section(tableBlock, {
          type: 'table',
          table: {
            columns: [{ id: newColumnId(), name: 'Name', type: 'string' as const }],
            rows: [{ $ref: documentId('0190a000-0000-7000-8000-000000000c12') }],
            cells: {},
          },
        }),
        section(tailText, { type: 'text', value: '<p>tail text after the blocks</p>' }),
      ],
      singlePageRoot: true,
      newSectionAfterKey: null,
      checklistItems: items,
      checklistItemsFor: (id: string) => (id === checklist ? items : []),
      checklistSupported: true,
    })
    container.style.padding = '40px 30px'
    const { flow } = await flowAndLabels(container)
    const picture = (): DOMRect => {
      const found = container.querySelector<HTMLElement>(
        '.image-section .image-block-focus',
      )
      if (!found) throw new Error('image missing')
      return found.getBoundingClientRect()
    }
    await waitFor(() => expect(picture().height).toBeGreaterThan(0))
    await waitFor(() =>
      expect(container.querySelector('.image-section img')).not.toBeNull(),
    )
    const frameOf = (id: string): HTMLElement => {
      const found = container
        .querySelector(`[data-page-section="${id}"]`)
        ?.closest<HTMLElement>('[data-section-widget-frame]')
      if (!found) throw new Error(`frame of ${id} missing`)
      return found
    }
    const paragraph = [...container.querySelectorAll<HTMLElement>('p')].find(
      (entry) => entry.textContent === 'alpha beta gamma delta',
    )
    if (!paragraph) throw new Error('paragraph missing')
    /** Press in the paragraph above, then move to each point in turn. */
    const drag = async (...points: Array<{ x: number; y: number }>) => {
      const box = container.getBoundingClientRect()
      const at = ({ x, y }: { x: number; y: number }) => ({
        target: container,
        coords: { x: x - box.left, y: y - box.top },
      })
      const line = paragraph.getBoundingClientRect()
      await userEvent.pointer([
        { ...at({ x: line.left + 30, y: line.top + line.height / 2 }), keys: '[MouseLeft>]' },
        ...points.map(at),
      ])
    }
    const release = () => userEvent.pointer([{ keys: '[/MouseLeft]' }])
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
    return { container, flow, picture, frameOf, drag, release, endAt }
  }

  type Column = 'over' | 'beside' | 'edge' | 'margin'
  type Row = 'upper' | 'lower'

  /**
   * Drag from the paragraph above to a point at the image's height: over
   * the image, in the blank space right of it, or at the right edge of the
   * page content; in the image's upper or lower half. Reports, while the
   * button is held and after release, where the selection ends and whether
   * the image shows as selected.
   */
  async function dragBesideImage(column: Column, row: Row) {
    cleanup()
    const { container, picture, frameOf, drag, release, endAt } =
      await setupDrag()
    const frame = frameOf(imageBlock)
    const figure = container.querySelector<HTMLElement>(
      `[data-page-section="${imageBlock}"] figure`,
    )
    if (!figure) throw new Error('image missing')
    const shown = picture()
    const content = frame.getBoundingClientRect()
    // The block hugs the image; its frame is as wide as the page.
    expect(content.right - shown.right).toBeGreaterThan(80)
    const x = {
      over: shown.left + shown.width / 2,
      beside: shown.right + 60,
      edge: content.right - 4,
      // FR-SECTION-061: in the page margin, outside the content.
      margin: container.getBoundingClientRect().right - 10,
    }[column]
    const y = shown.top + shown.height * (row === 'upper' ? 0.25 : 0.75)
    if (column !== 'over') {
      // The blank space beside the image is not the image.
      expect(figure.contains(document.elementFromPoint(x, y))).toBe(false)
    }
    const state = () => ({
      end: endAt(frame),
      selected: figure.hasAttribute('data-selected'),
      text: (window.getSelection()?.toString() ?? '').includes('beta gamma delta'),
    })
    await drag({ x: x - 4, y: y - 4 }, { x, y })
    const held = await waitFor(() => {
      const now = state()
      expect(now.end).not.toBe('inside')
      return now
    })
    await release()
    // Release settles a frame later (`releasePageSelectionBridge`).
    await new Promise((done) =>
      requestAnimationFrame(() => requestAnimationFrame(done)),
    )
    return { held, released: state() }
  }

  // FR-SECTION-084, FR-SECTION-004
  it('ends a drag before a narrow image in its upper half and after it in its lower half, beside it as over it', async () => {
    const results: Record<string, unknown> = {}
    for (const row of ['upper', 'lower'] as const) {
      for (const column of ['over', 'beside', 'edge', 'margin'] as const) {
        results[`${column} ${row}`] = await dragBesideImage(column, row)
      }
    }
    const before = { end: 'before', selected: false, text: true }
    const after = { end: 'after', selected: true, text: true }
    // One height, one answer, wherever the pointer is across the page.
    expect(results).toEqual({
      'over upper': { held: before, released: before },
      'beside upper': { held: before, released: before },
      'edge upper': { held: before, released: before },
      'margin upper': { held: before, released: before },
      'over lower': { held: after, released: after },
      'beside lower': { held: after, released: after },
      'edge lower': { held: after, released: after },
      'margin lower': { held: after, released: after },
    })
  })

  // FR-SECTION-084, FR-SECTION-019
  it('ends a drag at a table by its height alone, across the page', async () => {
    const ends: string[] = []
    for (const side of ['left', 'right'] as const) {
      cleanup()
      const { container, frameOf, drag, release, endAt } = await setupDrag()
      const frame = frameOf(tableBlock)
      const table = container.querySelector<HTMLElement>(
        `[data-page-section="${tableBlock}"]`,
      )
      const figure = container.querySelector<HTMLElement>(
        `[data-page-section="${imageBlock}"] figure`,
      )
      if (!table || !figure) throw new Error('blocks missing')
      const box = table.getBoundingClientRect()
      // A table is as wide as the page: no blank space beside it.
      expect(
        Math.abs(box.width - frame.getBoundingClientRect().width),
      ).toBeLessThan(2)
      const x = side === 'left' ? box.left + 12 : box.right - 12
      const y = box.top + box.height / 2
      await drag({ x: x - 4, y: y - 4 }, { x, y })
      // The end is in the table, and the image above it is wholly selected.
      await waitFor(() => expect(endAt(frame), side).toBe('inside'))
      expect(figure.hasAttribute('data-selected'), side).toBe(true)
      ends.push(endAt(frame))
      await release()
    }
    expect(ends).toEqual(['inside', 'inside'])
  })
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
      singlePageRoot: true,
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
        section(tableBlock, {
          type: 'table',
          table: {
            columns: [{ id: newColumnId(), name: 'Name', type: 'string' as const }],
            rows: [{ $ref: documentId('0190a000-0000-7000-8000-000000000e11') }],
            cells: {},
          },
        }),
        section(tailText, { type: 'text', value: '<p>tail one</p><p>tail two</p>' }),
      ],
      singlePageRoot: true,
      newSectionAfterKey: null,
      checklistItems: items,
      checklistItemsFor: (id: string) => (id === checklist ? items : []),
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
    const lengths = moved.map((state) => state.text.length)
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
