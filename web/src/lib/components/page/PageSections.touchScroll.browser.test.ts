import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import { cdp, userEvent } from 'vitest/browser'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import { documentId, trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'

/*
 * Requirements: on a touch device a finger that moves is a scroll. It must not
 * start, extend, or collapse a text selection, wherever it starts; a tap still
 * places the caret.
 */

const textA = '0190a000-0000-7000-8000-000000000b01'
const checklist = '0190a000-0000-7000-8000-000000000b02'
const firstItem = '0190a000-0000-7000-8000-000000000b11'
const secondItem = '0190a000-0000-7000-8000-000000000b12'

function section(
  id: string,
  entry: Omit<PageSectionEntry, 'id'>,
): PageSectionEntry {
  return { id: trySectionId(id) as PageSectionEntry['id'], ...entry }
}

// Enough trailing text for the page to scroll in the test viewport.
const filler = Array.from({ length: 30 }, (_, index) =>
  section(`0190a000-0000-7000-8000-000000000c${String(index).padStart(2, '0')}`, {
    type: 'text',
    value: `<p>filler paragraph number ${index}</p>`,
  }),
)

const sections: PageSectionEntry[] = [
  section(textA, { type: 'text', value: '<p>alpha beta gamma delta</p>' }),
  section(checklist, { type: 'checklist' }),
  ...filler,
]

function item(key: string, targetId: string, label: string): ChecklistItemState {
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
  item('checklist:1', secondItem, 'second checklist label'),
]

interface SelectionSnapshot {
  text: string
  anchorNode: Node | null
  anchorOffset: number
  focusNode: Node | null
  focusOffset: number
}

function snapshot(): SelectionSnapshot {
  const selection = window.getSelection()
  return {
    text: selection?.toString() ?? '',
    anchorNode: selection?.anchorNode ?? null,
    anchorOffset: selection?.anchorOffset ?? 0,
    focusNode: selection?.focusNode ?? null,
    focusOffset: selection?.focusOffset ?? 0,
  }
}

/** Top-level viewport coordinates of a point in this test frame. */
function framePoint(x: number, y: number): { x: number; y: number } {
  const frame = window.frameElement?.getBoundingClientRect()
  const scale = frame && window.innerWidth > 0 ? frame.width / window.innerWidth : 1
  return {
    x: (frame?.left ?? 0) + x * scale,
    y: (frame?.top ?? 0) + y * scale,
  }
}

async function touch(
  type: 'touchStart' | 'touchMove' | 'touchEnd',
  x: number,
  y: number,
): Promise<void> {
  const point = framePoint(x, y)
  // The provider's session type is only declared for its own test context.
  const session = cdp() as unknown as {
    send: (method: string, params: object) => Promise<unknown>
  }
  await session.send('Input.dispatchTouchEvent', {
    type,
    touchPoints:
      type === 'touchEnd' ? [] : [{ x: point.x, y: point.y, id: 1 }],
  })
}

/** A real finger swipe: the browser scrolls and cancels the pointer. */
async function swipe(x: number, fromY: number, toY: number): Promise<void> {
  await touch('touchStart', x, fromY)
  const steps = 10
  for (let step = 1; step <= steps; step += 1) {
    await touch('touchMove', x, fromY + ((toY - fromY) * step) / steps)
  }
  await touch('touchEnd', x, toY)
}

async function setup() {
  const { container } = render(PageSectionsHarness, {
    sections,
    newSectionAfterKey: null,
    checklistItems: items,
    checklistSupported: true,
  })
  const paragraph = await waitFor(() => {
    const element = container.querySelector<HTMLElement>(
      `[data-page-section="${textA}"] p`,
    )
    if (!element) throw new Error('text paragraph missing')
    return element
  })
  const labels = await waitFor(() => {
    const found = [
      ...container.querySelectorAll<HTMLElement>(
        '.check-row .rich-text-content',
      ),
    ]
    expect(found).toHaveLength(2)
    return found
  })
  return { container, paragraph, labels }
}

describe('PageSections touch scrolling', () => {
  // FR-SECTION-035
  it('keeps a selection when a swipe starts on a checklist entry', async () => {
    const { paragraph, labels } = await setup()
    await userEvent.dblClick(paragraph)
    const before = await waitFor(() => {
      const current = snapshot()
      expect(current.text.trim()).not.toBe('')
      return current
    })
    const events: string[] = []
    const record = (event: Event): void => {
      events.push(event.type)
    }
    document.addEventListener('pointerdown', record, true)
    document.addEventListener('pointermove', record, true)
    document.addEventListener('selectionchange', record)

    // Upward from the first entry: the finger leaves that entry's editor and
    // passes over the text above it, which is what a mouse drag would select.
    const label = labels[0]?.getBoundingClientRect()
    if (!label) throw new Error('label missing')
    await swipe(label.left + 40, label.top + 3, 8)
    await new Promise((resolve) => setTimeout(resolve, 300))

    document.removeEventListener('pointerdown', record, true)
    document.removeEventListener('pointermove', record, true)
    document.removeEventListener('selectionchange', record)
    // The gesture reached the page as touch pointer input.
    expect(events).toContain('pointerdown')
    expect(events).not.toContain('selectionchange')
    expect(snapshot()).toEqual(before)
  })

  // FR-SECTION-035
  it('keeps a selection inside an entry when a swipe starts on page text', async () => {
    const { paragraph, labels } = await setup()
    const label = labels[1]
    if (!label) throw new Error('label missing')
    label.focus()
    const range = document.createRange()
    range.selectNodeContents(label)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    const before = await waitFor(() => {
      const current = snapshot()
      expect(current.text.trim()).not.toBe('')
      expect(label.contains(current.anchorNode)).toBe(true)
      return current
    })

    const text = paragraph.getBoundingClientRect()
    const target = label.getBoundingClientRect()
    await swipe(text.left + 40, text.top + text.height / 2, target.bottom + 60)
    await new Promise((resolve) => setTimeout(resolve, 300))

    expect(snapshot()).toEqual(before)
  })
})
