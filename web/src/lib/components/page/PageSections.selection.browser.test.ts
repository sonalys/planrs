import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import {
  CHECKLIST_CLIPBOARD_MIME,
  serializeChecklistClipboard,
} from '@/lib/editor/checklistClipboard'
import type { ChecklistItemState } from '@/lib/models/checklist'
import { documentId, trySectionId } from '@/lib/models/ids'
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
  item('checklist:1', secondItem, 'second checklist label'),
]

function setup(
  onPasteChecklistSection?: (
    sectionId: string,
    entries: Array<{ html: string; text: string }>,
  ) => void,
) {
  const result = render(PageSectionsHarness, {
    sections,
    newSectionAfterKey: null,
    checklistItems: items,
    checklistSupported: true,
    onPasteChecklistSection,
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
  // FR-CHECK-002
  it('selects from a text section into checklist labels', async () => {
    const container = setup()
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
    if (!flow || !secondLabel) throw new Error('target missing')
    const flowRect = flow.getBoundingClientRect()
    const paragraphRect = paragraph.getBoundingClientRect()
    const labelRect = secondLabel.getBoundingClientRect()

    await userEvent.pointer([
      {
        target: flow,
        coords: {
          x: paragraphRect.left - flowRect.left + 4,
          y: paragraphRect.top - flowRect.top + paragraphRect.height / 2,
        },
        keys: '[MouseLeft>]',
      },
      {
        target: secondLabel,
        coords: {
          x: labelRect.width - 4,
          y: labelRect.height / 2,
        },
      },
      { keys: '[/MouseLeft]' },
    ])

    const selected = window.getSelection()?.toString() ?? ''
    expect(selected).toContain('alpha beta')
    expect(selected).toContain('first checklist label')
    expect(selected).toContain('second checklist label')
  })

  // FR-CHECK-002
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
    const labelRect = secondLabel.getBoundingClientRect()
    const flowRect = tailFlow.getBoundingClientRect()
    const paragraphRect = tailParagraph.getBoundingClientRect()

    await userEvent.pointer([
      {
        target: secondLabel,
        coords: { x: 2, y: labelRect.height / 2 },
        keys: '[MouseLeft>]',
      },
      {
        target: tailFlow,
        coords: {
          x: paragraphRect.left - flowRect.left + paragraphRect.width - 4,
          y: paragraphRect.top - flowRect.top + paragraphRect.height / 2,
        },
      },
      { keys: '[/MouseLeft]' },
    ])

    const selected = window.getSelection()?.toString() ?? ''
    expect(selected).toContain('second checklist label')
    expect(selected).toContain('tail text')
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
    flow.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      }),
    )

    expect(onPasteChecklistSection).toHaveBeenCalledOnce()
    expect(onPasteChecklistSection).toHaveBeenCalledWith(textA, entries)
    expect(flow.textContent).toContain('alpha beta gamma delta')
    expect(flow.textContent).not.toContain('Buy milk')
  })
})
