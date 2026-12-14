import { render, screen, waitFor } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import { floatAnchoredPanel } from '@/lib/utils/actions'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import { documentId, trySectionId } from '@/lib/models/ids'
import type {
  PageSectionEntry,
  ViewBlockConfig,
  ViewTarget,
} from '@/lib/models/types'

const SOURCE = documentId('0190a000-0000-7000-8000-000000000402')

function blockId(suffix: string): PageSectionEntry['id'] {
  return trySectionId(
    `0190a000-0000-7000-8000-0000000004${suffix}`,
  ) as PageSectionEntry['id']
}
const sourceChecklist = blockId('03')
const otherChecklist = blockId('04')
const sourceTable = blockId('13')
const sourceText = blockId('14')
const sourceCanvas = blockId('15')
const sourceBlocks: PageSectionEntry[] = [
  {
    id: sourceChecklist,
    type: 'checklist',
    checklist: { $ref: documentId('0190a000-0000-7000-8000-000000000405') },
  },
  {
    id: otherChecklist,
    type: 'checklist',
    checklist: { $ref: documentId('0190a000-0000-7000-8000-000000000406') },
  },
  {
    id: sourceTable,
    type: 'table',
  },
  { id: sourceText, type: 'text', value: '<p>source text</p>' },
  { id: sourceCanvas, type: 'canvas' },
]

function resolveView(target: ViewBlockConfig): ViewTarget {
  const block = sourceBlocks.find((entry) => entry.id === target.block)
  if (!block) {
    return {
      status: 'error',
      message: 'The block this view shows was removed from Source.',
    }
  }
  return {
    status: 'ready',
    block,
    content:
      block.type === 'text' ? { kind: 'text', doc: block.value ?? '' } : null,
  }
}

const view: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000401',
  ) as PageSectionEntry['id'],
  type: 'view',
  view: { $ref: SOURCE, block: sourceChecklist },
}

const tableView: PageSectionEntry = {
  id: trySectionId(
    '0190a000-0000-7000-8000-000000000411',
  ) as PageSectionEntry['id'],
  type: 'view',
  view: { $ref: SOURCE, block: sourceTable },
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

function framePoint(x: number, y: number): { x: number; y: number } {
  const frame = window.frameElement?.getBoundingClientRect()
  const scale =
    frame && window.innerWidth > 0 ? frame.width / window.innerWidth : 1
  return {
    x: (frame?.left ?? 0) + x * scale,
    y: (frame?.top ?? 0) + y * scale,
  }
}

async function tap(x: number, y: number): Promise<void> {
  const point = framePoint(x, y)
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
  it('renders no reorder slots or grips for the mirrored checklist', async () => {
    const { container } = render(PageSectionsHarness, {
      resolveView,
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
  it('is read-only for a writer of both the page and the source', async () => {
    const toggled: string[] = []
    const { container } = render(PageSectionsHarness, {
      resolveView,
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
    if (checkbox) await userEvent.click(checkbox, { force: true })
    if (label) await userEvent.click(label)
    await userEvent.keyboard('typed')
    expect(toggled).toEqual([])
    expect(checkbox?.checked).toBe(false)
    expect(first.textContent).toContain('first entry')
    expect(first.textContent).not.toContain('typed')
  })
  it('lets a reader select the text of a view entry', async () => {
    const { container } = render(PageSectionsHarness, {
      resolveView,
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
  it('keeps a checklist the page owns editable', async () => {
    const owned: PageSectionEntry = {
      id: view.id,
      type: 'checklist',
      checklist: { $ref: documentId('0190a000-0000-7000-8000-000000000403') },
    }
    const { container } = render(PageSectionsHarness, {
      resolveView,
      sections: [owned],
      newSectionAfterKey: null,
      pageCanWrite: true,
      checklistItems: items,
      checklistSupported: true,
    })
    const [first] = await rows(container)

    expect(container.querySelector('.view-block')).toBeNull()
    expect(
      first?.querySelector<HTMLInputElement>('input[type="checkbox"]')
        ?.disabled,
    ).toBe(false)
    expect(
      first
        ?.querySelector('.rich-text-content')
        ?.getAttribute('contenteditable'),
    ).toBe('true')
    expect(
      container.querySelector('[aria-label="Change view source"]'),
    ).toBeNull()
  })
  it('places the remap chain icon inline in the source banner without a left-gutter chain button', async () => {
    await page.viewport(1024, 768)
    try {
      const { container } = render(PageSectionsHarness, {
        resolveView,
        sections: [view],
        newSectionAfterKey: null,
        pageCanWrite: true,
        checklistItems: items,
        checklistSupported: true,
      })

      const button = await waitFor(() => {
        const element = container.querySelector<HTMLElement>(
          '[aria-label="Change view source"]',
        )
        if (!element) throw new Error('source control missing')
        return element
      })
      const block = button.closest<HTMLElement>('.checklist-block')
      const content = block?.querySelector<HTMLElement>(
        ':scope > .page-block-content',
      )
      const banner = button.closest<HTMLElement>('.view-block-source')
      const openSource =
        banner?.querySelector<HTMLButtonElement>('.view-open-source')
      if (!block || !content || !banner || !openSource) {
        throw new Error('view banner missing')
      }

      expect(button.dataset.viewRemap).toBe(view.id)
      expect(button.querySelector('svg')).not.toBeNull()
      expect(button.textContent?.trim()).toBe('')
      expect(openSource.querySelector('svg')).toBeNull()
      expect(block.querySelectorAll('.view-source-link')).toHaveLength(1)
      const btnRect = button.getBoundingClientRect()
      const openSourceRect = openSource.getBoundingClientRect()
      expect(btnRect.width).toBeGreaterThanOrEqual(24)
      expect(btnRect.height).toBeGreaterThanOrEqual(24)
      expect(openSourceRect.height).toBeGreaterThanOrEqual(24)
      expect(btnRect.left).toBeGreaterThanOrEqual(
        block.getBoundingClientRect().left,
      )
      expect(btnRect.right).toBeLessThanOrEqual(openSourceRect.left + 1)
      button.focus()
      expect(getComputedStyle(content).outlineStyle).toBe('none')
      const rowFocusTarget = (
        await rows(container)
      )[0]?.querySelector<HTMLElement>('.rich-text-content')
      if (!rowFocusTarget) throw new Error('checklist row missing')
      rowFocusTarget.setAttribute('tabindex', '0')
      rowFocusTarget.focus()
      expect(getComputedStyle(content).outlineStyle).toBe('solid')
    } finally {
      await page.viewport(414, 896)
    }
  })
  it('keeps view source controls inside narrow mobile viewports and exposes resting source navigation without interactive read-only chrome', async () => {
    await page.viewport(390, 844)
    try {
      const { container } = render(PageSectionsHarness, {
        resolveView,
        sections: [view],
        newSectionAfterKey: null,
        pageCanWrite: true,
        checklistItems: items,
        checklistSupported: true,
      })

      const button = await waitFor(() => {
        const element = container.querySelector<HTMLElement>(
          '[aria-label="Change view source"]',
        )
        if (!element) throw new Error('source control missing')
        return element
      })
      const block = button.closest<HTMLElement>('.view-block')
      if (!block) throw new Error('view block missing')
      const btnRect = button.getBoundingClientRect()
      const blockRect = block.getBoundingClientRect()
      expect(btnRect.left).toBeGreaterThanOrEqual(Math.max(0, blockRect.left))
      expect(btnRect.right).toBeLessThanOrEqual(blockRect.right + 1)
      const openSource =
        block.querySelector<HTMLButtonElement>('.view-open-source')
      expect(openSource).not.toBeNull()
      expect(
        Number.parseFloat(getComputedStyle(button).opacity),
      ).toBeGreaterThan(0)
      const resizer = document.createElement('span')
      resizer.className = 'table-column-resizer'
      block.appendChild(resizer)
      expect(getComputedStyle(resizer).display).toBe('none')
    } finally {
      await page.viewport(414, 896)
    }
  })
  it('opens the source picker for the view from the inline banner chain button', async () => {
    const opened: string[] = []
    const { container } = render(PageSectionsHarness, {
      resolveView,
      sections: [view, tableView],
      newSectionAfterKey: null,
      pageCanWrite: true,
      onOpenViewSource: (id) => opened.push(id),
    })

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
      expect(button.closest('.view-block-source')).not.toBeNull()
      const block = button.closest<HTMLElement>('[data-view-link]')
      expect(block?.classList.contains('view-block')).toBe(true)
      const sectionId = button.dataset.viewRemap
      expect(sectionId).toBe(block?.dataset.viewLink)
      const panel = document.createElement('div')
      panel.style.position = 'fixed'
      panel.style.width = '220px'
      panel.style.height = '120px'
      document.body.append(panel)
      const floated = floatAnchoredPanel(
        panel,
        `[data-view-remap="${sectionId}"], [data-view-draft="${sectionId}"]`,
      )
      try {
        await new Promise((resolve) => requestAnimationFrame(resolve))
        const btnRect = button.getBoundingClientRect()
        const panelTop = Number.parseFloat(panel.style.top)
        const panelLeft = Number.parseFloat(panel.style.left)
        expect(Math.abs(panelTop - (btnRect.bottom + 6))).toBeLessThanOrEqual(2)
        expect(Math.abs(panelLeft - btnRect.left)).toBeLessThanOrEqual(2)
      } finally {
        floated.destroy()
        panel.remove()
      }

      await userEvent.click(button)
    }

    expect(opened).toEqual([view.id, tableView.id])
  })
  it('offers no source remap button to a reader of the page and shows a static chain icon', async () => {
    const { container } = render(PageSectionsHarness, {
      resolveView,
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
    expect(container.querySelectorAll('.view-source-icon')).toHaveLength(2)
  })
  it('leaves the page caret where it is when a view is pressed', async () => {
    const text = (suffix: string, value: string): PageSectionEntry => ({
      id: trySectionId(
        `0190a000-0000-7000-8000-0000000004${suffix}`,
      ) as PageSectionEntry['id'],
      type: 'text',
      value,
    })
    const { container } = render(PageSectionsHarness, {
      resolveView,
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
    await userEvent.click(below)
    await waitFor(() =>
      expect(below.contains(window.getSelection()?.focusNode ?? null)).toBe(
        true,
      ),
    )
    const label = first?.querySelector<HTMLElement>('.rich-text-content')
    if (!label) throw new Error('label missing')
    const box = label.getBoundingClientRect()
    await tap(box.left + 40, box.top + box.height / 2)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(above.contains(window.getSelection()?.focusNode ?? null)).toBe(false)
    await userEvent.keyboard('x')
    expect(above.textContent).toBe('text above the view')
    expect(first?.textContent).toContain('first entry')
    expect(first?.textContent).not.toContain('x')
  })
  it('shows the block the view names among the blocks of its page', async () => {
    const other: PageSectionEntry = {
      id: blockId('21'),
      type: 'view',
      view: { $ref: SOURCE, block: otherChecklist },
    }
    const textView: PageSectionEntry = {
      id: blockId('22'),
      type: 'view',
      view: { $ref: SOURCE, block: sourceText },
    }
    const { container } = render(PageSectionsHarness, {
      resolveView,
      sections: [view, other, tableView, textView],
      newSectionAfterKey: null,
      pageCanWrite: true,
      checklistSupported: true,
      checklistItemsFor: (sectionId: string) =>
        sectionId === view.id ? items : [],
    })
    await rows(container)
    const block = (id: string): HTMLElement => {
      const found = container.querySelector<HTMLElement>(
        `[data-page-section="${id}"]`,
      )
      if (!found) throw new Error(`block ${id} missing`)
      return found
    }

    expect(block(view.id).textContent).toContain('first entry')
    expect(block(other.id).classList.contains('checklist-block')).toBe(true)
    expect(block(other.id).textContent).not.toContain('first entry')
    expect(block(tableView.id).classList.contains('checklist-block')).toBe(
      false,
    )
    await waitFor(() =>
      expect(block(textView.id).textContent).toContain('source text'),
    )
    for (const id of [view.id, other.id, tableView.id, textView.id]) {
      expect(block(id).classList.contains('view-block')).toBe(true)
      expect(
        block(id).querySelector('[aria-label="Change view source"]'),
      ).not.toBeNull()
    }
  })
  it('says in its place that its block is gone and keeps the source control', async () => {
    const gone: PageSectionEntry = {
      id: blockId('23'),
      type: 'view',
      view: { $ref: SOURCE, block: blockId('99') },
    }
    const { container, unmount } = render(PageSectionsHarness, {
      resolveView,
      sections: [gone],
      newSectionAfterKey: null,
      pageCanWrite: true,
    })

    const message = await waitFor(() => {
      const found = container.querySelector('.view-block-message')
      if (!found) throw new Error('message missing')
      return found
    })
    expect(message.textContent).toBe(
      'The block this view shows was removed from Source.',
    )
    const block = message.closest<HTMLElement>('[data-view-link]')
    expect(block?.classList.contains('view-block')).toBe(true)
    expect(
      block?.querySelector('[aria-label="Change view source"]'),
    ).not.toBeNull()
    const staticLabel = block?.querySelector('.view-source-static')
    expect(staticLabel).not.toBeNull()
    expect(staticLabel?.querySelector('svg')).toBeNull()
    unmount()

    const reader = render(PageSectionsHarness, {
      resolveView,
      sections: [gone],
      newSectionAfterKey: null,
      pageCanWrite: false,
    })
    await waitFor(() => {
      if (!reader.container.querySelector('.view-block-message')) {
        throw new Error('reader message missing')
      }
    })
    expect(
      reader.container.querySelector('[aria-label="Change view source"]'),
    ).toBeNull()
    expect(reader.container.querySelector('.view-source-icon')).not.toBeNull()
    expect(reader.container.querySelector('.view-source-static svg')).toBeNull()
  })
})
