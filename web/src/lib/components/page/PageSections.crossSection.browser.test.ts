import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import type { SerializedFlowSection } from '@/lib/editor/virtualSections'
import { trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import { useTestClipboard } from '@/test/clipboard'

/*
 * Requirements: typing or deleting over a selection that starts in one text or
 * heading section and ends in a later one edits both sections in place, keeps
 * each as its own section, and hands wholly covered sections to the app.
 */

const textA = '0190a000-0000-7000-8000-000000000a01'
const heading = '0190a000-0000-7000-8000-000000000a02'
const textB = '0190a000-0000-7000-8000-000000000a03'

function section(
  id: string,
  entry: Omit<PageSectionEntry, 'id'>,
): PageSectionEntry {
  return { id: trySectionId(id) as PageSectionEntry['id'], ...entry }
}

const first = section(textA, {
  type: 'text',
  value: '<p>alpha beta gamma delta</p>',
})
const middle = section(heading, {
  type: 'heading',
  value: 'Middle heading',
  level: 2,
})
const last = section(textB, {
  type: 'text',
  value: '<p>epsilon zeta eta theta</p>',
})

function setup(
  sections: PageSectionEntry[],
  onRemoveCoveredSections?: (
    covered: SerializedFlowSection[],
  ) => (() => void) | undefined,
): HTMLElement {
  return render(PageSectionsHarness, {
    sections,
    newSectionAfterKey: null,
    onRemoveCoveredSections,
  }).container
}

async function textBlock(
  container: HTMLElement,
  id: string,
): Promise<HTMLElement> {
  return waitFor(() => {
    const element = container.querySelector<HTMLElement>(
      `[data-page-section="${id}"] [data-selection-key] > *`,
    )
    if (!element) throw new Error('text block missing')
    return element
  })
}

/** Pointer coordinates, relative to `block`, of one edge of `word`. */
function wordEdge(
  block: HTMLElement,
  word: string,
  edge: 'start' | 'end',
): { x: number; y: number } {
  const node = block.firstChild
  const index = node?.textContent?.indexOf(word) ?? -1
  if (!node || index < 0) throw new Error(`missing ${word}`)
  const range = document.createRange()
  range.setStart(node, index)
  range.setEnd(node, index + word.length)
  const rect = range.getBoundingClientRect()
  const origin = block.getBoundingClientRect()
  return {
    x: (edge === 'start' ? rect.left : rect.right) - origin.left,
    y: rect.top + rect.height / 2 - origin.top,
  }
}

/** Drag a real pointer selection from before one word to after another. */
async function dragSelect(
  from: HTMLElement,
  fromWord: string,
  to: HTMLElement,
  toWord: string,
  selected: string[],
): Promise<void> {
  const end = wordEdge(to, toWord, 'end')
  await userEvent.pointer([
    {
      target: from,
      coords: wordEdge(from, fromWord, 'start'),
      keys: '[MouseLeft>]',
    },
    { target: to, coords: end },
    { target: to, coords: end, keys: '[/MouseLeft]' },
  ])
  await waitFor(() => {
    const text = window.getSelection()?.toString() ?? ''
    for (const part of selected) expect(text).toContain(part)
  })
}

function sectionIds(container: HTMLElement): string[] {
  return [
    ...container.querySelectorAll<HTMLElement>(
      '[data-flow-editor] > [data-section-id]',
    ),
  ].map((element) => element.dataset.sectionId ?? '')
}

describe('PageSections cross-section replace', () => {
  // FR-EDITOR-023, FR-EDITOR-024, FR-EDITOR-026, FR-EDITOR-028, FR-EDITOR-029
  it('types over a selection that spans two text sections', async () => {
    const container = setup([first, last])
    const a = await textBlock(container, textA)
    const b = await textBlock(container, textB)
    await dragSelect(a, 'gamma', b, 'zeta', ['gamma delta', 'epsilon zeta'])

    await userEvent.keyboard('X')

    await waitFor(() => {
      expect(a.textContent).toBe('alpha beta X')
      expect(b.textContent).toBe(' eta theta')
    })
    expect(sectionIds(container)).toEqual([textA, textB])
    const selection = window.getSelection()
    expect(selection?.isCollapsed).toBe(true)
    expect(a.contains(selection?.anchorNode ?? null)).toBe(true)
    expect(selection?.anchorOffset).toBe('alpha beta X'.length)

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => {
      expect(a).toHaveTextContent('alpha beta gamma delta')
      expect(b).toHaveTextContent('epsilon zeta eta theta')
    })
  })

  // FR-EDITOR-023, FR-EDITOR-026, FR-EDITOR-028, FR-EDITOR-029
  it('deletes a selection that spans two text sections with Backspace', async () => {
    const container = setup([first, last])
    const a = await textBlock(container, textA)
    const b = await textBlock(container, textB)
    await dragSelect(a, 'gamma', b, 'zeta', ['gamma delta', 'epsilon zeta'])

    await userEvent.keyboard('{Backspace}')

    await waitFor(() => {
      expect(a.textContent).toBe('alpha beta ')
      expect(b.textContent).toBe(' eta theta')
    })
    expect(sectionIds(container)).toEqual([textA, textB])
    const selection = window.getSelection()
    expect(selection?.isCollapsed).toBe(true)
    expect(a.contains(selection?.anchorNode ?? null)).toBe(true)

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => {
      expect(a).toHaveTextContent('alpha beta gamma delta')
      expect(b).toHaveTextContent('epsilon zeta eta theta')
    })
  })

  // FR-EDITOR-025, FR-EDITOR-028
  it('hands a wholly covered section to the app and restores it on undo', async () => {
    const restore = vi.fn()
    const remove = vi.fn(() => restore)
    const container = setup([first, middle, last], remove)
    const a = await textBlock(container, textA)
    const b = await textBlock(container, textB)
    await dragSelect(a, 'delta', b, 'epsilon', ['Middle heading'])

    await userEvent.keyboard('{Delete}')

    await waitFor(() => {
      expect(a.textContent).toBe('alpha beta gamma ')
      expect(b.textContent).toBe(' zeta eta theta')
    })
    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith([
      { id: heading, type: 'heading', value: 'Middle heading', level: 2 },
    ])
    expect(restore).not.toHaveBeenCalled()

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => {
      expect(restore).toHaveBeenCalledTimes(1)
      expect(a).toHaveTextContent('alpha beta gamma delta')
      expect(b).toHaveTextContent('epsilon zeta eta theta')
    })
  })

  // FR-EDITOR-040
  it('cuts a selection that spans two text sections', async () => {
    const container = setup([first, last])
    const a = await textBlock(container, textA)
    const b = await textBlock(container, textB)
    await dragSelect(a, 'gamma', b, 'zeta', ['gamma delta', 'epsilon zeta'])
    const testClipboard = useTestClipboard()
    let clipboard = ''
    try {
      await userEvent.keyboard('{Control>}x{/Control}')
      await waitFor(() => {
        expect(a.textContent).toBe('alpha beta ')
        expect(b.textContent).toBe(' eta theta')
      })
      clipboard = testClipboard.written()?.getData('text/plain') ?? ''
    } finally {
      testClipboard.restore()
    }
    expect(clipboard).toContain('gamma delta')
    expect(clipboard).toContain('epsilon zeta')
    expect(sectionIds(container)).toEqual([textA, textB])
    const selection = window.getSelection()
    expect(selection?.isCollapsed).toBe(true)
    expect(a.contains(selection?.anchorNode ?? null)).toBe(true)

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => {
      expect(a).toHaveTextContent('alpha beta gamma delta')
      expect(b).toHaveTextContent('epsilon zeta eta theta')
    })
  })
})
