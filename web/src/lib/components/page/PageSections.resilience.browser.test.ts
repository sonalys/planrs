import { render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import { trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

function blockId(suffix: string): PageSectionEntry['id'] {
  return trySectionId(
    `0190a000-0000-7000-8000-0000000067${suffix}`,
  ) as PageSectionEntry['id']
}

function text(suffix: string, value: string): PageSectionEntry {
  return { id: blockId(suffix), type: 'text', value }
}

function unknown(suffix: string, type: string): PageSectionEntry {
  return {
    id: blockId(suffix),
    type,
    gadget: { size: 3 },
  } as unknown as PageSectionEntry
}

function tableBlock(suffix: string): PageSectionEntry {
  return { id: blockId(suffix), type: 'table' }
}

function placeholderOf(container: HTMLElement, id: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(
    `[data-page-section="${id}"] .block-placeholder`,
  )
}

function pageText(container: HTMLElement): string {
  return (
    container.querySelector('[data-flow-editor]')?.textContent ?? ''
  ).replace(/\s+/g, ' ')
}

describe('PageSections resilience', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })
  it('shows a block of an unknown type as a placeholder that removes it', async () => {
    const onRemoveBlockEnd = vi.fn()
    const sections = [
      text('01', '<p>Before the gadget</p>'),
      unknown('02', 'gadget'),
      text('03', '<p>After the gadget</p>'),
    ]
    const { container } = render(PageSectionsHarness, {
      sections,
      newSectionAfterKey: null,
      onRemoveBlockEnd,
    })

    const placeholder = await waitFor(() => {
      const found = placeholderOf(container, blockId('02'))
      expect(found).not.toBeNull()
      return found as HTMLElement
    })
    expect(placeholder.textContent).toContain(
      "A block of a type this app doesn't know (“gadget”)",
    )
    const section = placeholder.closest<HTMLElement>('[data-page-section]')
    expect(section?.classList.contains('unknown-block')).toBe(true)
    expect(
      section?.querySelector(
        '.checklist, table, [contenteditable="true"].ProseMirror',
      ),
    ).toBeNull()
    expect(pageText(container)).toContain('Before the gadget')
    expect(pageText(container)).toContain('After the gadget')
    expect(
      container.querySelector(`[data-block-end="${blockId('02')}"]`),
    ).not.toBeNull()
    expect(
      container.querySelector(`[data-block-start="${blockId('02')}"]`),
    ).not.toBeNull()

    const remove = placeholder.querySelector<HTMLButtonElement>('button')
    expect(remove?.type).toBe('button')
    expect(remove?.textContent?.trim()).toBe('Remove')
    expect(remove?.getAttribute('aria-label')).toBe('Remove gadget block')
    await userEvent.click(remove as HTMLButtonElement)
    expect(onRemoveBlockEnd).toHaveBeenCalledWith(blockId('02'))
  })
  it('moves a block of an unknown type with the page and arranges it', async () => {
    const before = [
      text('11', '<p>First text</p>'),
      unknown('12', 'gadget'),
      text('13', '<p>Last text</p>'),
    ]
    const { container, rerender } = render(PageSectionsHarness, {
      sections: before,
      newSectionAfterKey: null,
    })
    await waitFor(() =>
      expect(placeholderOf(container, blockId('12'))).not.toBeNull(),
    )
    const order = (): string[] =>
      [...container.querySelectorAll<HTMLElement>('[data-section-id]')]
        .map((node) => node.dataset.sectionId ?? '')
        .filter((id) => id !== '')
    await rerender({ sections: [before[1], before[0], before[2]] })
    await waitFor(() =>
      expect(order().indexOf(blockId('12'))).toBeLessThan(
        order().indexOf(blockId('11')),
      ),
    )
    expect(placeholderOf(container, blockId('12'))).not.toBeNull()
    const arranged = render(PageSectionsHarness, {
      sections: before,
      newSectionAfterKey: null,
      pageReorderMode: true,
    })
    const section = await waitFor(() => {
      const found = arranged.container.querySelector<HTMLElement>(
        `[data-page-section="${blockId('12')}"]`,
      )
      expect(found?.classList.contains('unknown-block')).toBe(true)
      return found as HTMLElement
    })
    expect(section.dataset.touchDrag).toBe('hold')
    expect(section.querySelector('.block-placeholder')).not.toBeNull()
  })
  it('offers no Remove to a reader of the page', async () => {
    const { container } = render(PageSectionsHarness, {
      sections: [text('21', '<p>Read only</p>'), unknown('22', '')],
      newSectionAfterKey: null,
      pageCanWrite: false,
    })
    const placeholder = await waitFor(() => {
      const found = placeholderOf(container, blockId('22'))
      expect(found).not.toBeNull()
      return found as HTMLElement
    })
    expect(placeholder.textContent).toContain('A block with no type')
    expect(placeholder.querySelector('button')).toBeNull()
  })
  it('draws every other block when one throws, and logs it once', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onRemoveBlockEnd = vi.fn()
    const brokenId = blockId('32')
    const sections = [
      text('31', '<p>Above the broken table</p>'),
      tableBlock('32'),
      text('33', '<p>Below the broken table</p>'),
    ]
    const tableConfigFor = (sectionId: string) => {
      if (sectionId === brokenId) {
        throw new Error('this table cannot be read')
      }
      return { columns: [], rows: [] }
    }
    const first = render(PageSectionsHarness, {
      sections,
      newSectionAfterKey: null,
      onRemoveBlockEnd,
      tableConfigFor,
    })
    const placeholder = await waitFor(() => {
      const found = placeholderOf(first.container, brokenId)
      expect(found).not.toBeNull()
      return found as HTMLElement
    })
    expect(placeholder.textContent).toContain("This table block can't be shown")
    expect(pageText(first.container)).toContain('Above the broken table')
    expect(pageText(first.container)).toContain('Below the broken table')
    await userEvent.click(
      placeholder.querySelector('button') as HTMLButtonElement,
    )
    expect(onRemoveBlockEnd).toHaveBeenCalledWith(brokenId)
    first.unmount()
    const second = render(PageSectionsHarness, {
      sections,
      newSectionAfterKey: null,
      tableConfigFor,
    })
    await waitFor(() =>
      expect(placeholderOf(second.container, brokenId)).not.toBeNull(),
    )
    const aboutBlock = logged.mock.calls.filter((call) =>
      String(call[0]).includes(brokenId),
    )
    expect(aboutBlock).toHaveLength(1)
  })
})
