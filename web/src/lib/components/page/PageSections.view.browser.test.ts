import { render, screen, waitFor } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import { cdp, userEvent } from 'vitest/browser'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import type { ChecklistItemState } from '@/lib/models/checklist'
import { documentId, trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

/*
 * Requirements: a view presents another page's content and is read-only for
 * everyone, including a writer of the source. It exposes no reorder slots or
 * grips, and a writer of the page re-binds it to another source from a chain
 * icon in the page gutter, outside the view's content. A pasted checklist is
 * stored like a view but belongs to the page and stays editable.
 */

const view: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000401',
  ) as PageSectionEntry['id'],
  type: 'view',
  view: {
    $ref: documentId('0190a000-0000-7000-8000-000000000402'),
    section: 'checklist',
  },
}

const tableView: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000411',
  ) as PageSectionEntry['id'],
  type: 'view',
  view: {
    $ref: documentId('0190a000-0000-7000-8000-000000000412'),
    section: 'table',
  },
}

const items: ChecklistItemState[] = ['first entry', 'second entry'].map(
  (label, index) => ({
    key: `block:${view.id}:${index}`,
    index,
    indent: 0,
    targetId: documentId(`0190a000-0000-7000-8000-00000000042${index}`),
    mapping: { label: 'title', done: 'done' },
    values: {},
    labelIsProperty: false,
    label: `<p>${label}</p>`,
    done: false,
    loaded: true,
    status: 'live',
  }),
)

/** Viewport point of the test frame as the browser's input pipeline sees it. */
function framePoint(x: number, y: number): { x: number; y: number } {
  const frame = window.frameElement?.getBoundingClientRect()
  const scale =
    frame && window.innerWidth > 0 ? frame.width / window.innerWidth : 1
  return {
    x: (frame?.left ?? 0) + x * scale,
    y: (frame?.top ?? 0) + y * scale,
  }
}

/** One finger down and up at a point, through the browser's touch input. */
async function tap(x: number, y: number): Promise<void> {
  const point = framePoint(x, y)
  // The provider's session type is only declared for its own test context.
  const session = cdp() as unknown as {
    send: (method: string, params: object) => Promise<unknown>
  }
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: point.x, y: point.y, id: 1 }],
  })
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  })
}

async function rows(container: HTMLElement): Promise<HTMLElement[]> {
  return waitFor(() => {
    const found = [...container.querySelectorAll<HTMLElement>('.check-row')]
    if (found.length !== items.length) throw new Error('rows missing')
    for (const row of found) {
      if (!row.querySelector('.rich-text-content')) {
        throw new Error('label editor missing')
      }
    }
    return found
  })
}

describe('PageSections checklist view', () => {
  // FR-CHECK-020
  it('renders no reorder slots or grips for the mirrored checklist', async () => {
    const { container } = render(PageSectionsHarness, {
      sections: [view],
      newSectionAfterKey: null,
      pageCanWrite: true,
    })

    await waitFor(() => {
      expect(
        container.querySelector('[aria-label="Change view source"]'),
      ).toBeTruthy()
    })
    expect(container.querySelectorAll('.check-slot')).toHaveLength(0)
    expect(
      screen.queryByRole('button', { name: 'Reorder checklist item' }),
    ).toBeNull()
  })

  // FR-CHECK-046
  it('is read-only for a writer of both the page and the source', async () => {
    const toggled: string[] = []
    const { container } = render(PageSectionsHarness, {
      sections: [view],
      newSectionAfterKey: null,
      pageCanWrite: true,
      checklistItems: items,
      checklistSupported: true,
      onToggleChecklist: (item) => toggled.push(item.key),
    })
    const [first] = await rows(container)
    if (!first) throw new Error('row missing')

    expect(container.querySelector('.view-block')).not.toBeNull()
    const checkbox = first.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    )
    expect(checkbox?.disabled).toBe(true)
    const label = first.querySelector<HTMLElement>('.rich-text-content')
    expect(label?.getAttribute('contenteditable')).toBe('false')
    expect(container.querySelector('[aria-label="Edit entry"]')).toBeNull()
    expect(
      container.querySelector('[aria-label="Remove checklist item"]'),
    ).toBeNull()
    expect(first.dataset.touchDrag).toBeUndefined()

    // A real press on the checkbox and typing into the label change nothing.
    if (checkbox) await userEvent.click(checkbox, { force: true })
    if (label) await userEvent.click(label)
    await userEvent.keyboard('typed')
    expect(toggled).toEqual([])
    expect(checkbox?.checked).toBe(false)
    expect(first.textContent).toContain('first entry')
    expect(first.textContent).not.toContain('typed')
  })

  // FR-CHECK-046
  it('lets a reader select the text of a view entry', async () => {
    const { container } = render(PageSectionsHarness, {
      sections: [view],
      newSectionAfterKey: null,
      pageCanWrite: true,
      checklistItems: items,
      checklistSupported: true,
    })
    const [first] = await rows(container)
    const text = first?.querySelector('.rich-text-content p')?.firstChild
    if (!text) throw new Error('label text missing')

    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 5)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    expect(selection?.toString()).toBe('first')
    expect(
      getComputedStyle(text.parentElement as HTMLElement).userSelect,
    ).not.toBe('none')
  })

  // FR-CHECK-041
  it('keeps a checklist the page owns editable', async () => {
    const { container } = render(PageSectionsHarness, {
      sections: [view],
      newSectionAfterKey: null,
      pageCanWrite: true,
      checklistItems: items,
      checklistSupported: true,
      ownsChecklistView: () => true,
    })
    const [first] = await rows(container)

    expect(container.querySelector('.view-block')).toBeNull()
    expect(
      first?.querySelector<HTMLInputElement>('input[type="checkbox"]')
        ?.disabled,
    ).toBe(false)
    expect(
      first?.querySelector('.rich-text-content')?.getAttribute(
        'contenteditable',
      ),
    ).toBe('true')
    expect(
      container.querySelector('[aria-label="Change view source"]'),
    ).toBeNull()
  })

  // FR-SECTION-020
  it('keeps the source control in the gutter as a chain icon', async () => {
    const { container } = render(PageSectionsHarness, {
      sections: [view],
      newSectionAfterKey: null,
      pageCanWrite: true,
    })

    const button = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(
        '[aria-label="Change view source"]',
      )
      if (!element) throw new Error('source control missing')
      return element
    })
    const block = button.closest<HTMLElement>('.checklist-block')
    if (!block) throw new Error('checklist block missing')

    expect(button.querySelector('svg')).not.toBeNull()
    expect(button.textContent?.trim()).toBe('')
    expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(
      block.getBoundingClientRect().left,
    )
  })

  // FR-SECTION-054
  it('opens the source picker for the view from the gutter control', async () => {
    const opened: string[] = []
    const { container } = render(PageSectionsHarness, {
      sections: [view, tableView],
      newSectionAfterKey: null,
      pageCanWrite: true,
      onOpenViewSource: (id) => opened.push(id),
    })
    // The harness has no page padding; give the gutter room to be pressed.
    container.style.paddingLeft = '48px'

    const buttons = await waitFor(() => {
      const found = [
        ...container.querySelectorAll<HTMLElement>(
          '[aria-label="Change view source"]',
        ),
      ]
      if (found.length !== 2) throw new Error('source controls missing')
      return found
    })
    for (const button of buttons) {
      // The picker anchors to the block that owns the control.
      const block = button.closest<HTMLElement>('[data-view-link]')
      expect(block?.classList.contains('view-block')).toBe(true)
      await userEvent.click(button)
    }

    expect(opened).toEqual([view.id, tableView.id])
  })

  // FR-SECTION-054
  it('offers no source control to a reader of the page', async () => {
    const { container } = render(PageSectionsHarness, {
      sections: [view, tableView],
      newSectionAfterKey: null,
      pageCanWrite: false,
      checklistItems: items,
      checklistSupported: true,
    })
    await rows(container)

    expect(
      container.querySelector('[aria-label="Change view source"]'),
    ).toBeNull()
  })

  // FR-SECTION-062
  it('leaves the page caret where it is when a view is pressed', async () => {
    const text = (suffix: string, value: string): PageSectionEntry => ({
      id: trySectionId(
        `0190a000-0000-7000-8000-0000000004${suffix}`,
      ) as PageSectionEntry['id'],
      type: 'text',
      value,
    })
    const { container } = render(PageSectionsHarness, {
      sections: [
        text('31', '<p>text above the view</p>'),
        view,
        text('32', '<p>text below the view</p>'),
      ],
      newSectionAfterKey: null,
      pageCanWrite: true,
      checklistItems: items,
      checklistSupported: true,
    })
    const [first] = await rows(container)
    const paragraph = (value: string): HTMLElement => {
      const found = [...container.querySelectorAll<HTMLElement>('p')].find(
        (entry) => entry.textContent === value,
      )
      if (!found) throw new Error(`paragraph "${value}" missing`)
      return found
    }
    const above = paragraph('text above the view')
    const below = paragraph('text below the view')

    // The page caret is in the text below the view.
    await userEvent.click(below)
    await waitFor(() =>
      expect(below.contains(window.getSelection()?.focusNode ?? null)).toBe(
        true,
      ),
    )

    // A real touch on a read-only entry of the view.
    const label = first?.querySelector<HTMLElement>('.rich-text-content')
    if (!label) throw new Error('label missing')
    const box = label.getBoundingClientRect()
    await tap(box.left + 40, box.top + box.height / 2)
    await new Promise((resolve) => setTimeout(resolve, 300))

    // The caret did not jump to the text above the view, and no key typed
    // now lands there.
    expect(above.contains(window.getSelection()?.focusNode ?? null)).toBe(
      false,
    )
    await userEvent.keyboard('x')
    expect(above.textContent).toBe('text above the view')
    expect(first?.textContent).toContain('first entry')
    expect(first?.textContent).not.toContain('x')
  })
})
