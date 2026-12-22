import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import {
  checklist,
  coord,
  firstItem,
  flowAndLabels,
  items,
  pngBlob,
  resetDragSelection,
  secondItem,
  section,
  setup,
  textA,
  textC,
} from '@/test/pageSelectionBrowserHelpers'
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
} from '@/lib/models/ids'
import type { PageSectionEntry, TableSectionConfig } from '@/lib/models/types'

describe('PageSections selection bridge', () => {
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
      reportSizes.push(activeSelectionReport()?.parts.length ?? 0)
      samples.push(window.getSelection()?.toString() ?? '')
    }
    const endTarget = document.elementFromPoint(endX, end.top) ?? container
    endTarget.dispatchEvent(pointer('pointerup', endX, end.top, 0))

    const firstSpanning = samples.findIndex((text) => text.includes('alpha'))
    expect(firstSpanning).toBeGreaterThanOrEqual(0)
    for (const text of samples.slice(firstSpanning)) {
      expect(text).toContain('alpha')
    }
    expect(samples.at(-1)).toContain('first checklist label')
    expect(reportSizes.some((size) => size > 1)).toBe(true)
  })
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
  it('keeps an upward drag anchored in the checklist with the toolbar above the entire range', async () => {
    const container = setup()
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
    expect(
      container.querySelector('.page-selection-bridge'),
    ).not.toHaveAttribute('contenteditable')

    await userEvent.pointer([{ keys: '[/MouseLeft]' }])
  })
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
    expect(
      container.querySelector('.page-selection-bridge'),
    ).not.toHaveAttribute('contenteditable')
    expect(document.activeElement).toBe(cell)

    await userEvent.pointer([{ keys: '[/MouseLeft]' }])
    expect(document.activeElement).toBe(cell)
  })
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
    Object.defineProperty(paste, 'clipboardData', { value: data })
    flow.dispatchEvent(paste)

    expect(onPasteChecklistSection).toHaveBeenCalledOnce()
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
  it('extends a selection out of an entry with Shift+ArrowUp and back', async () => {
    const container = setup()
    const { flow, labels } = await flowAndLabels(container)
    const [first, second] = labels
    if (!first || !second) throw new Error('labels missing')
    await caretAtEnd(second)
    await userEvent.keyboard('{Shift>}{ArrowLeft}')
    await waitFor(() => expect(selected()).toBe('Related page'))
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}')
    await waitFor(() => expect(selected()).toBe('l Related page'))
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() => expect(focusBlock()).toBe(first))
    expect(selected()).toContain('second checklist label')
    expect(selected()).not.toContain('alpha')
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() =>
      expect(focusBlock()?.textContent).toBe('alpha beta gamma delta'),
    )
    expect(selected()).toContain('first checklist label')
    expect(selected()).toContain('second checklist label')
    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() => expect(focusBlock()).toBe(first))
    expect(selected()).not.toContain('alpha')
    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() => expect(focusBlock()).toBe(second))
    expect(selected()).not.toContain('first checklist label')

    await userEvent.keyboard('{/Shift}')
    expect(flow.textContent).toContain('alpha beta gamma delta')
    expect(first.textContent).toContain('first checklist label')
  })
  it('extends a selection past the last entry with Shift+ArrowRight and Shift+ArrowDown', async () => {
    const container = setup()
    const { labels } = await flowAndLabels(container)
    const [first, second] = labels
    if (!first || !second) throw new Error('labels missing')
    await caretAtEnd(first)
    await userEvent.keyboard('{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}')
    await waitFor(() => expect(selected()).toBe('se'))
    expect(focusBlock()).toBe(second)
    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() =>
      expect(focusBlock()?.textContent).toBe('tail text after checklist'),
    )
    expect(selected()).toContain('second checklist label')
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() => expect(focusBlock()).toBe(second))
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
  it('puts the caret at the end of the selection with ArrowRight', async () => {
    const { first } = await selectUpIntoText(setup())

    await userEvent.keyboard('{ArrowRight}')
    await waitFor(() => expect(window.getSelection()?.isCollapsed).toBe(true))
    expect(document.activeElement).toBe(first)
    await userEvent.keyboard('!')
    await waitFor(() =>
      expect(first.textContent).toBe('first checklist label!'),
    )
  })
  it('puts the caret at the start of the selection with ArrowLeft', async () => {
    const { flow } = await selectUpIntoText(setup())
    const before = selected()

    await userEvent.keyboard('{ArrowLeft}')
    await waitFor(() => expect(window.getSelection()?.isCollapsed).toBe(true))
    expect(document.activeElement).toBe(flow)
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
      beside(second, 12),
    ])
    lengths.push(selected().length)
    await userEvent.pointer([beside(first, 12)])
    lengths.push(selected().length)
    expect(selected()).toContain('first checklist label')
    expect(selected()).not.toContain('alpha')

    await userEvent.pointer([beside(top, 12)])
    lengths.push(selected().length)
    expect(selected()).toContain('alpha beta gamma delta')
    expect(selected()).toContain('first checklist label')
    for (const x of [8, 20, 5, 30]) {
      await userEvent.pointer([beside(top, x)])
      lengths.push(selected().length)
    }
    await userEvent.pointer([{ keys: '[/MouseLeft]' }])

    expect(lengths.slice(3)).toEqual(lengths.slice(3).map(() => lengths[2]))
    expect(lengths).toEqual([...lengths].sort((left, right) => left - right))
    expect(lengths[0]).toBeGreaterThan(0)
  })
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
    await waitFor(() => expect(selected()).toContain('second checklist label'))
    expect(selected()).not.toContain('first checklist label')

    await userEvent.pointer([beside(top, right), { keys: '[/MouseLeft]' }])
    await waitFor(() => expect(selected()).toContain('first checklist label'))
    expect(selected()).not.toContain('alpha')
  })
  it('puts the caret at the start of the entry beside a press in the left margin', async () => {
    const { labels, paragraph, beside } = await withMargins()
    const [first] = labels
    if (!first) throw new Error('label missing')
    await userEvent.click(first)
    await userEvent.keyboard('{End}')
    await userEvent.click(paragraph('alpha beta gamma delta'))

    await userEvent.pointer([{ ...beside(first, 12), keys: '[MouseLeft]' }])

    await waitFor(() => expect(document.activeElement).toBe(first))
    const selection = window.getSelection()
    expect(selection?.isCollapsed).toBe(true)
    expect(first.contains(selection?.anchorNode ?? null)).toBe(true)
    await userEvent.keyboard('A')
    await waitFor(() =>
      expect(first.textContent).toBe('Afirst checklist label'),
    )
  })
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
    await waitFor(() => expect(selected()).toMatch(/checklist label secon/))
    expect(heights()).toEqual(before)
    await userEvent.pointer([{ ...beside(second, 12), keys: '[MouseLeft>]' }])
    expect(heights()).toEqual(before)
    await userEvent.pointer([{ keys: '[/MouseLeft]' }])
    await waitFor(() => expect(document.activeElement).toBe(second))
    expect(window.getSelection()?.isCollapsed).toBe(true)
    expect(heights()).toEqual(before)
    await userEvent.keyboard('A')
    await waitFor(() =>
      expect(second.textContent).toMatch(/^Asecond checklist label/),
    )
  })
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
  it('puts the caret in the entry of a row pressed between its controls', async () => {
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 414,
      height: 896,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await session.send('Emulation.setTouchEmulationEnabled', {
      enabled: false,
    })
    try {
      const { labels, paragraph } = await withMargins()
      const [first] = labels
      const row = first?.closest<HTMLElement>('.check-row')
      const box = row?.querySelector('input[type="checkbox"]')
      if (!first || !row || !box) throw new Error('row missing')
      await userEvent.click(first)
      await userEvent.keyboard('{End}')
      await userEvent.click(paragraph('alpha beta gamma delta'))
      const rowBox = row.getBoundingClientRect()
      const gap =
        (box.getBoundingClientRect().right +
          first.getBoundingClientRect().left) /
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
    } finally {
      await session.send('Emulation.setTouchEmulationEnabled', {
        enabled: true,
      })
      await session.send('Emulation.clearDeviceMetricsOverride', {})
      await page.viewport(413, 896)
      await page.viewport(414, 896)
    }
  })
  it('keeps the selection out of the checkbox label for a press that moves', async () => {
    const { labels, paragraph } = await withMargins()
    const [first] = labels
    const row = first?.closest<HTMLElement>('.check-row')
    const boxLabel = row?.querySelector<HTMLElement>(':scope > label')
    if (!first || !row || !boxLabel) throw new Error('row missing')
    const top = paragraph('alpha beta gamma delta')
    await userEvent.click(top)
    await userEvent.pointer([
      { target: boxLabel, coords: { x: 6, y: 1 }, keys: '[MouseLeft>]' },
      { target: boxLabel, coords: { x: 8, y: 1 } },
      { keys: '[/MouseLeft]' },
    ])

    const selection = window.getSelection()
    expect(boxLabel.contains(selection?.anchorNode ?? null)).toBe(false)
    expect(row.contains(selection?.anchorNode ?? null)).toBe(false)
    expect(top.contains(selection?.anchorNode ?? null)).toBe(true)
  })
  it('keeps a press in the gap above a checklist from the browser', async () => {
    const { container, labels, paragraph } = await withMargins()
    const [first] = labels
    const frame = first?.closest<HTMLElement>('[data-section-widget-frame]')
    if (!first || !frame) throw new Error('checklist missing')
    await userEvent.click(paragraph('alpha beta gamma delta'))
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
      expect(prevented).toBe(true)
      expect(frame.contains(window.getSelection()?.anchorNode ?? null)).toBe(
        false,
      )
      await userEvent.pointer([{ keys: '[/MouseLeft]' }])
    } finally {
      window.removeEventListener('mousedown', watch)
    }
    await waitFor(() => {
      const anchor = window.getSelection()?.anchorNode ?? null
      expect(flow.contains(anchor)).toBe(true)
      expect(frame.contains(anchor)).toBe(false)
    })
  })
  it('leaves a press above the content alone', async () => {
    const { container, labels } = await withMargins()
    const [first] = labels
    if (!first) throw new Error('label missing')
    await userEvent.click(first)
    await userEvent.keyboard('{End}')
    await userEvent.pointer([
      { target: container, coords: { x: 12, y: 6 }, keys: '[MouseLeft]' },
    ])
    await userEvent.keyboard('Z')
    expect(container.textContent).not.toContain('Zalpha')
    expect(container.textContent).not.toContain('Zfirst')
  })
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
    await waitFor(() => expect(selected()).toBe('alpha beta'))
  })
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
    await waitFor(() => expect(selected()).toContain('first checklist label'))
    expect(selected()).toContain('alpha beta gamma delta')
    expect(selected()).not.toContain('second checklist label')
  })
  it('ends at the pointer under a bar that covers the text', async () => {
    const { labels, paragraph } = await withMargins()
    const [first] = labels
    if (!first) throw new Error('label missing')
    const top = paragraph('alpha beta gamma delta')
    const rect = top.getBoundingClientRect()
    const bar = document.createElement('div')
    bar.style.cssText = `position:fixed;left:0;right:0;top:${rect.top - 4}px;height:${rect.height + 8}px;background:#888;z-index:50`
    document.body.append(bar)
    try {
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
      expect(selected()).toContain('gamma delta')
      expect(selected()).not.toContain('beta')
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
    container.style.padding = '40px 30px'
    const { labels } = await flowAndLabels(container)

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
      await userEvent.keyboard('{Backspace}')
      expect(onRemoveBlockEnd).toHaveBeenLastCalledWith(id)
    }
    expect(onRemoveBlockEnd).toHaveBeenCalledTimes(ids.length)
  })
  it('shows the caret after a block from the press itself, near the block and far from it', async () => {
    const { container, block, caretOf, press } = await setupBlocks()
    container.style.paddingRight = '320px'
    const ids = [tableBlock, viewBlock, canvasBlock, imageBlock, emptyChecklist]
    for (const id of ids) {
      for (const far of [false, true]) {
        const caret = caretOf(id)
        const box = block(id).getBoundingClientRect()
        const x = far
          ? container.getBoundingClientRect().right - 10
          : box.right + 16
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
  it('puts the caret just right of a narrow image from a press beside it in its frame', async () => {
    const { block, caretOf, picture, press, onRemoveBlockEnd } =
      await setupBlocks()
    const element = block(imageBlock)
    const frame = element.closest<HTMLElement>('[data-section-widget-frame]')
    const image = picture()
    const x = image.right + 30
    const y = image.top + image.height / 2
    const hit = document.elementFromPoint(x, y)
    expect(frame?.contains(hit)).toBe(true)
    expect(element.contains(hit)).toBe(false)

    await press(x, y)

    const caret = caretOf(imageBlock)
    await expectCaretAfter(element, caret)
    await waitFor(() => {
      const shown = picture()
      const bar = caret.getBoundingClientRect()
      expect(bar.left).toBeGreaterThanOrEqual(shown.right)
      expect(bar.left).toBeLessThanOrEqual(shown.right + 6)
      expect(Math.abs(bar.top - shown.top)).toBeLessThanOrEqual(1)
      expect(Math.abs(bar.bottom - shown.bottom)).toBeLessThanOrEqual(1)
      expect(bar.width).toBeGreaterThan(0)
    })
    await userEvent.keyboard('{Delete}')
    expect(onRemoveBlockEnd).toHaveBeenCalledWith(imageBlock)
  })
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
    const session = cdp() as unknown as {
      send: (method: string, params: object) => Promise<unknown>
    }
    const emulate = (features: Array<{ name: string; value: string }>) =>
      session.send('Emulation.setEmulatedMedia', { features })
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
      await emulate([{ name: 'forced-colors', value: 'active' }])
      await waitFor(() =>
        expect(matchMedia('(forced-colors: active)').matches).toBe(true),
      )
      expect(caretColor()).toBe(colorOf('CanvasText'))
      expect(caret.getBoundingClientRect().width).toBeCloseTo(2, 0)
    } finally {
      await emulate([{ name: 'prefers-reduced-motion', value: 'reduce' }])
      swatch.remove()
    }
  })
  it('puts the caret at the end of a checklist entry from a press right of it', async () => {
    const { container, labels, caretOf, press } = await setupBlocks()
    const [first] = labels
    if (!first) throw new Error('label missing')
    const row = first
      .closest<HTMLElement>('.check-row')
      ?.getBoundingClientRect()
    if (!row) throw new Error('row missing')

    await press(
      container.getBoundingClientRect().right - 10,
      row.top + row.height / 2,
    )
    await waitFor(() => expect(document.activeElement).toBe(first))
    expect(document.activeElement).not.toBe(caretOf(checklist))
    await userEvent.keyboard('Z')
    await waitFor(() =>
      expect(first.textContent).toBe('first checklist labelZ'),
    )
  })
  it('puts the caret before a table, a canvas, an image, or an empty checklist from a press in the left margin', async () => {
    const { container, block, startOf, press, onRemoveBlockEnd } =
      await setupBlocks()
    block(tableBlock).style.minBlockSize = '240px'
    const left = container.getBoundingClientRect().left + 12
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
      expect(prevented, id).toBe(true)
      await expectCaretAfter(element, startOf(id))
      await userEvent.keyboard('{Delete}')
      expect(onRemoveBlockEnd).toHaveBeenLastCalledWith(id)
    }
    expect(onRemoveBlockEnd).toHaveBeenCalledTimes(ids.length)
  })
  it('puts the caret at the start of a checklist entry from a press left of it', async () => {
    const { container, labels, startOf, press } = await setupBlocks()
    const [first] = labels
    if (!first) throw new Error('label missing')
    const row = first
      .closest<HTMLElement>('.check-row')
      ?.getBoundingClientRect()
    if (!row) throw new Error('row missing')

    await press(
      container.getBoundingClientRect().left + 10,
      row.top + row.height / 2,
    )
    await waitFor(() => expect(document.activeElement).toBe(first))
    expect(document.activeElement).not.toBe(startOf(checklist))
  })
})

describe('PageSections caret at the end of a wrapped line', () => {
  const wrapped = '0190a000-0000-7000-8000-000000000b01'
  const words =
    'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega'

  interface VisualLine {
    end: number
    middle: number
    height: number
  }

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
        line = {
          end: index,
          middle,
          height: box.height,
          top: box.top,
          bottom: box.bottom,
        }
        lines.push(line)
      }
      if (text.data.charAt(index) !== ' ') line.end = index + 1
    }
    return lines.map(({ end, middle, height }) => ({ end, middle, height }))
  }
  it('shows the caret at the end of the line pressed beside, not at the start of the next', async () => {
    const { container } = render(PageSectionsHarness, {
      sections: [section(wrapped, { type: 'text', value: `<p>${words}</p>` })],
      newSectionAfterKey: null,
      checklistItems: [],
      checklistSupported: true,
    })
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
    for (const line of lines.slice(0, -1)) {
      const box = container.getBoundingClientRect()
      await userEvent.pointer([
        {
          target: container,
          coords: { x: box.width - 12, y: line.middle - box.top },
          keys: '[MouseLeft]',
        },
      ])
      await waitFor(() => expect(window.getSelection()?.anchorNode).toBe(text))
      const selection = window.getSelection()
      expect(selection?.isCollapsed).toBe(true)
      expect(selection?.anchorOffset).toBe(line.end)
      const drawn = [...(selection?.getRangeAt(0).getClientRects() ?? [])]
      expect(drawn.length).toBeGreaterThan(0)
      for (const rect of drawn) {
        expect(
          Math.abs((rect.top + rect.bottom) / 2 - line.middle),
        ).toBeLessThan(line.height / 2)
      }
    }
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
    await waitFor(() =>
      expect(shown().getBoundingClientRect().height).toBeGreaterThan(0),
    )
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

  function caretInText(content: string, offset: number): void {
    const selection = window.getSelection()
    expect(selection?.anchorNode?.textContent).toBe(content)
    expect(selection?.anchorOffset).toBe(offset)
    expect(document.activeElement?.matches('[data-flow-editor]')).toBe(true)
  }
  it('puts the caret just left of a centred image from a press beside it, and moves it as a text caret', async () => {
    const { shown, caret, press, onAddSectionBefore, onRemoveBlockEnd } =
      await setupBefore([
        section(above, { type: 'text', value: '<p>text above</p>' }),
        centredImage(picture),
        section(below, { type: 'text', value: '<p>text below</p>' }),
      ])
    const image = shown().getBoundingClientRect()
    const frame = shown().closest<HTMLElement>('[data-section-widget-frame]')
    expect(
      image.left - (frame?.getBoundingClientRect().left ?? 0),
    ).toBeGreaterThan(40)

    await press(image.left - 20, image.top + image.height / 2)

    const before = caret('start', picture)
    await waitFor(() => expect(document.activeElement).toBe(before))
    expect(window.getSelection()?.isCollapsed).toBe(true)
    expect(before.contains(window.getSelection()?.anchorNode ?? null)).toBe(
      true,
    )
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
    await userEvent.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(shown())
    await userEvent.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(before)
    await userEvent.keyboard('{ArrowLeft}')
    await waitFor(() => caretInText('text above', 'text above'.length))
    await userEvent.keyboard('{ArrowRight}')
    await waitFor(() => expect(document.activeElement).toBe(before))
    await userEvent.keyboard('{Enter}')
    expect(onAddSectionBefore).toHaveBeenCalledWith(picture)
    expect(onRemoveBlockEnd).not.toHaveBeenCalled()
  })
  it('acts on the block above with Backspace before a block', async () => {
    const { caret, text, onRemoveEmptyTextSection, onRemoveBlockEnd } =
      await setupBefore([
        section(above, { type: 'text', value: '<p>text above</p>' }),
        section(emptyAbove, { type: 'text', value: '' }),
        centredImage(picture),
        section(below, { type: 'text', value: '<p>text below</p>' }),
      ])
    const before = caret('start', picture)
    before.focus()
    await userEvent.keyboard('{Backspace}')
    expect(onRemoveEmptyTextSection).toHaveBeenCalledWith(emptyAbove)
    expect(document.activeElement).toBe(before)
    expect(onRemoveBlockEnd).not.toHaveBeenCalled()
    expect(text('text above')).toBeDefined()
  })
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
    const first = caret('start', canvasAbove)
    first.focus()
    await userEvent.keyboard('{ArrowLeft}{Backspace}')
    expect(document.activeElement).toBe(first)
    expect(onRemoveBlockEnd).not.toHaveBeenCalled()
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
      caret('end', canvasAbove).focus()
      await userEvent.keyboard('{ArrowLeft}')
      expect(document.activeElement).toBe(surface)

      await userEvent.keyboard('{ArrowUp}')
      expect(document.activeElement).toBe(title)
    } finally {
      title.remove()
    }
  })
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
      await waitFor(() => expect(document.activeElement).toBe(title))
    } finally {
      title.remove()
    }
  })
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
    await waitFor(() => caretInText('text below', 0))
  })
})

describe('PageSections drag from beside a block', () => {
  const tableBlock = '0190a000-0000-7000-8000-000000000b01'
  const below = '0190a000-0000-7000-8000-000000000b02'
  it('selects from after a table to the pointer for a drag that starts beside it', async () => {
    const onRemoveBlockEnd = vi.fn()
    const tableConfig: TableSectionConfig = {
      columns: [{ id: newColumnId(), name: 'Name', type: 'string' }],
      rows: [{ id: newRowId(), cells: {} }],
    }
    const { container } = render(PageSectionsHarness, {
      sections: [
        section(textA, {
          type: 'text',
          value: '<p>alpha beta gamma delta</p>',
        }),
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
      {
        ...at(right, tableBox.top + tableBox.height / 2),
        keys: '[MouseLeft>]',
      },
      at(right - 10, tableBox.bottom - 4),
      at(end.right - box.left, end.top + end.height / 2),
      { keys: '[/MouseLeft]' },
    ])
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
  beforeEach(() => {
    routingState.selectedId = documentId('0190a000-0000-7000-8000-000000000c21')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.href)
        if (!url.pathname.startsWith('/api/blobs')) {
          return fetchFromNetwork(input, init)
        }
        const blob = await pngBlob(200, 100)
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
        section(textA, {
          type: 'text',
          value: '<p>alpha beta gamma delta</p>',
        }),
        section(checklist, { type: 'checklist' }),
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
        section(tailText, {
          type: 'text',
          value: '<p>tail text after the blocks</p>',
        }),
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
    container.style.padding = '40px 30px'
    await waitFor(
      () =>
        expect(container.querySelector('[data-flow-editor]')).not.toBeNull(),
      { timeout: 5000 },
    )
    const { flow } = await flowAndLabels(container)
    await waitFor(() => {
      expect(container.querySelector('.image-section img')).not.toBeNull()
      expect(
        container.querySelector(
          `[data-page-section="${canvasBlock}"] .canvas-surface`,
        ),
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
    expect(container.getBoundingClientRect().bottom).toBeLessThan(
      window.innerHeight,
    )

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
      if (end.compareBoundaryPoints(Range.START_TO_START, before) <= 0)
        return 'before'
      if (end.compareBoundaryPoints(Range.START_TO_START, after) >= 0)
        return 'after'
      return 'inside'
    }
    return { container, flow, frameOf, paragraph, endAt }
  }

  const singleFrame = () =>
    new Promise((done) => requestAnimationFrame(done))

  type Column =
    | 'left margin'
    | 'left half'
    | 'right half'
    | 'beside'
    | 'right margin'

  type DragFixture = Awaited<ReturnType<typeof setupDrag>>

  function dragSteps(x: number, fromY: number, toY: number, fineStep: number) {
    const moves: Array<ReturnType<typeof coord>> = []
    const direction = Math.sign(toY - fromY)
    let y = fromY
    while (Math.abs(toY - y) > fineStep) {
      const remaining = Math.abs(toY - y)
      const step = remaining > 48 ? Math.min(remaining - 18, 48) : fineStep
      y += direction * Math.max(fineStep, step)
      moves.push(coord(x, y))
    }
    moves.push(coord(x, toY))
    return moves
  }

  async function dragOver(
    fixture: DragFixture,
    id: string,
    from: 'above' | 'below',
    column: Column,
  ) {
    await resetDragSelection()
    const { container, frameOf, paragraph, endAt } = fixture
    const frame = frameOf(id)
    const block = frame.querySelector<HTMLElement>(
      `[data-page-section="${id}"]`,
    )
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
      expect(content.right - box.right).toBeGreaterThan(80)
      expect(block.contains(document.elementFromPoint(x, box.top + 10))).toBe(
        false,
      )
    }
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
    const report: Record<
      string,
      { end: string; text: boolean; selected?: boolean }
    > = {}
    await userEvent.pointer([
      { ...coord(line.left + 30, y), keys: '[MouseLeft>]' },
    ])
    try {
      for (const [name, target] of heights) {
        await userEvent.pointer(dragSteps(x, y, target, 8))
        y = target
        await singleFrame()
        report[name] = {
          end: endAt(frame),
          text: (window.getSelection()?.toString() ?? '').trim().length > 0,
          ...(figure ? { selected: figure.hasAttribute('data-selected') } : {}),
        }
      }
    } finally {
      await userEvent.pointer([{ keys: '[/MouseLeft]' }])
    }
    await singleFrame()
    return report
  }

  function expected(from: 'above' | 'below', column: Column, image: boolean) {
    const side =
      column === 'left margin' || column === 'left half' ? 'before' : 'after'
    const state = (end: string) => ({
      end,
      text: true,
      ...(image
        ? { selected: end === (from === 'above' ? 'after' : 'before') }
        : {}),
    })
    return {
      above: state('before'),
      upper: state(side),
      lower: state(side),
      below: state('after'),
    }
  }
  it('ends a drag at an image as at one character, before it from the left and after it from the right', async () => {
    const fixture = await setupDrag()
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
        found[`${from}, ${column}`] = await dragOver(
          fixture,
          imageBlock,
          from,
          column,
        )
        wanted[`${from}, ${column}`] = expected(from, column, true)
      }
    }
    expect(found).toEqual(wanted)
  }, 120_000)
  it('ends a drag at a canvas as at one character, before it from the left and after it from the right', async () => {
    const fixture = await setupDrag()
    const found: Record<string, unknown> = {}
    const wanted: Record<string, unknown> = {}
    for (const from of ['above', 'below'] as const) {
      for (const column of [
        'left margin',
        'left half',
        'right half',
        'right margin',
      ] as const) {
        found[`${from}, ${column}`] = await dragOver(
          fixture,
          canvasBlock,
          from,
          column,
        )
        wanted[`${from}, ${column}`] = expected(from, column, false)
      }
    }
    expect(found).toEqual(wanted)
  }, 120_000)
  it('keeps selecting a table up to its row at the pointer, across the page', async () => {
    const { frameOf, paragraph, endAt } = await setupDrag()
    const ends: string[] = []
    for (const side of ['left', 'right'] as const) {
      await resetDragSelection()
      const frame = frameOf(tableBlock)
      const box = frame.getBoundingClientRect()
      const line = paragraph(
        'middle text between the blocks',
      ).getBoundingClientRect()
      const x = side === 'left' ? box.left + 12 : box.right - 12
      const y = box.top + box.height / 2
      const at_y = line.top + line.height / 2
      await userEvent.pointer([
        { ...coord(line.left + 30, at_y), keys: '[MouseLeft>]' },
        ...dragSteps(x, at_y, y, 8),
      ])
      try {
        await waitFor(() => expect(endAt(frame), side).toBe('inside'))
        ends.push(endAt(frame))
      } finally {
        await userEvent.pointer([{ keys: '[/MouseLeft]' }])
      }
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
        const blob = await pngBlob(200, 100)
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
        section(textB, {
          type: 'text',
          value: '<p>alpha beta gamma delta</p>',
        }),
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

    const doubleClick = async (x: number, y: number) => {
      window.getSelection()?.removeAllRanges()
      const box = container.getBoundingClientRect()
      await userEvent.dblClick(container, { position: { x, y: y - box.top } })
      await new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      )
    }
    const selected = () => (window.getSelection()?.toString() ?? '').trim()
    const marked = () =>
      figures.map((entry) => entry.hasAttribute('data-selected'))
    return { container, paragraph, figures, doubleClick, selected, marked }
  }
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
  it('selects no block and no text at another height for a double-click beside an image or blank space', async () => {
    const { container, figures, doubleClick, selected, marked } =
      await setupPage()
    const [first, second] = figures.map((entry) =>
      entry.getBoundingClientRect(),
    )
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
    await doubleClick(right, second.top + second.height / 2)
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('data-block-end')).toBe(
        secondImage,
      ),
    )
    expect(selected()).toBe('')
    expect(marked()).toEqual([false, false])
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
  it('moves the end of a drag from the margin in place, never collapsing or re-anchoring it', async () => {
    const { container } = render(PageSectionsHarness, {
      sections: [
        section(textA, {
          type: 'text',
          value: '<p>alpha beta gamma delta</p>',
        }),
        section(checklist, { type: 'checklist' }),
        section(middleText, {
          type: 'text',
          value: '<p>middle one</p><p>middle two</p>',
        }),
        section(tableBlock, { type: 'table' }),
        section(tailText, {
          type: 'text',
          value: '<p>tail one</p><p>tail two</p>',
        }),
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
      {
        target: container,
        coords: { x, y: startY - box.top },
        keys: '[MouseLeft>]',
      },
    ])
    const anchor = window.getSelection()?.anchorNode
    expect(paragraph('tail one').contains(anchor ?? null)).toBe(true)
    const anchorOffset = window.getSelection()?.anchorOffset
    document.addEventListener('selectionchange', record)
    frame = requestAnimationFrame(everyFrame)
    try {
      const steps = 24
      for (let step = 1; step <= steps; step += 1) {
        const y = startY + ((endY - startY) * step) / steps
        await userEvent.pointer([
          { target: container, coords: { x, y: y - box.top } },
        ])
      }
      await userEvent.pointer([{ keys: '[/MouseLeft]' }])
      await new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      )
    } finally {
      cancelAnimationFrame(frame)
      document.removeEventListener('selectionchange', record)
    }
    const moved = seen.slice(seen.findIndex((state) => !state.collapsed))
    expect(moved.length).toBeGreaterThan(24)
    for (const state of moved) {
      expect(state.ranges).toBe(1)
      expect(state.collapsed).toBe(false)
      expect(state.anchor).toBe(anchor)
      expect(state.anchorOffset).toBe(anchorOffset)
    }
    const lengths = moved.map((state) => state.text.replace(/\s+/g, '').length)
    expect(lengths).toEqual([...lengths].sort((left, right) => left - right))
    const last = moved.at(-1)?.text ?? ''
    expect(last).toContain('first checklist label')
    expect(last).toContain('middle one')
    expect(last).toContain('middle two')
    expect(last).not.toContain('alpha')
  })
})

describe('PageSections selection bridge cleanup and caret visibility', () => {
  it('clears the selection bridge and widget frame editability once a bridged selection collapses or moves inside one editor', async () => {
    const container = setup()
    const { flow, labels } = await flowAndLabels(container)
    const [first] = labels
    const bridge = container.querySelector<HTMLElement>('.page-selection-bridge')
    const frame = first?.closest<HTMLElement>('[data-section-widget-frame]')
    const paragraph = flow.querySelector<HTMLElement>('p')
    if (!first || !bridge || !frame || !paragraph) {
      throw new Error('selection elements missing')
    }

    await userEvent.click(first)
    await userEvent.keyboard('{End}')
    await userEvent.keyboard('{Shift>}{ArrowUp}{ArrowUp}{/Shift}')
    await waitFor(() => {
      expect(bridge).toHaveAttribute('data-selection-bridge', 'true')
      expect(bridge).toHaveAttribute('contenteditable', 'true')
      expect(frame).toHaveAttribute('contenteditable', 'true')
    })

    const textNode = paragraph.firstChild
    if (!(textNode instanceof Text)) throw new Error('paragraph text missing')
    const selection = window.getSelection()
    selection?.setBaseAndExtent(textNode, 0, textNode, 5)
    document.dispatchEvent(new Event('selectionchange'))

    await waitFor(() => {
      expect(bridge).not.toHaveAttribute('data-selection-bridge')
      expect(bridge).not.toHaveAttribute('contenteditable')
      expect(frame).toHaveAttribute('contenteditable', 'false')
    })

    await userEvent.click(paragraph)
    await waitFor(() => expect(document.activeElement).toBe(flow))
    expect(getComputedStyle(flow).caretColor).not.toBe('rgba(0, 0, 0, 0)')
    expect(bridge).not.toHaveAttribute('contenteditable')
    expect(frame).toHaveAttribute('contenteditable', 'false')

    await userEvent.keyboard('Z')
    await waitFor(() => expect(paragraph.textContent).toContain('Z'))
  })
})

