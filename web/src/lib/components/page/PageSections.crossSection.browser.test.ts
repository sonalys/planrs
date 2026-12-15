import { cleanup, render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import type { SerializedFlowSection } from '@/lib/editor/virtualSections'
import { trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import PageStructureHarness from '@/test/PageStructureHarness.svelte'
import { useTestClipboard } from '@/test/clipboard'

const textA = '0190a000-0000-7000-8000-000000000a01'
const heading = '0190a000-0000-7000-8000-000000000a02'
const textB = '0190a000-0000-7000-8000-000000000a03'
const textC = '0190a000-0000-7000-8000-000000000a04'

afterEach(() => {
  cleanup()
})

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

function focusFlowSection(
  container: HTMLElement,
  id: string,
  atEnd = false,
): void {
  const editor = container.querySelector<HTMLElement>('[data-flow-editor]')
  if (!editor) throw new Error('flow editor missing')
  editor.dispatchEvent(
    new CustomEvent('planrs-focus-section', {
      bubbles: true,
      detail: { id, atEnd },
    }),
  )
}

function setCaretInText(element: HTMLElement, offset: number): void {
  const textNode = element.firstChild
  if (!textNode) throw new Error('text node missing')
  const range = document.createRange()
  range.setStart(textNode, offset)
  range.collapse(true)
  const selection = window.getSelection()
  if (!selection) throw new Error('selection missing')
  selection.removeAllRanges()
  selection.addRange(range)
}

function sectionParagraphs(
  container: HTMLElement,
  id: string,
): HTMLElement[] {
  return [
    ...container.querySelectorAll<HTMLElement>(
      `[data-page-section="${id}"] [data-selection-key] > p`,
    ),
  ]
}

describe('PageSections Delete at end of text block', () => {
  it('removes a leading empty line in the next text block while keeping remaining lines and caret', async () => {
    const { container } = render(PageStructureHarness, {
      sections: [
        section(textA, { type: 'text', value: '<p>Line 1</p><p>Line 2</p>' }),
        section(textB, { type: 'text', value: '<p></p><p>Next</p>' }),
      ],
      lists: {},
    })

    await waitFor(() => {
      expect(sectionParagraphs(container, textA)).toHaveLength(2)
      expect(sectionParagraphs(container, textB)).toHaveLength(2)
    })

    focusFlowSection(container, textA, true)
    await waitFor(() => {
      const line2 = sectionParagraphs(container, textA)[1]
      const selection = window.getSelection()
      expect(selection?.isCollapsed).toBe(true)
      expect(line2?.contains(selection?.anchorNode ?? null)).toBe(true)
    })

    await userEvent.keyboard('{Delete}')

    await waitFor(() => {
      const nextParagraphs = sectionParagraphs(container, textB)
      expect(nextParagraphs).toHaveLength(1)
      expect(nextParagraphs[0]).toHaveTextContent('Next')
    })
    expect(sectionIds(container)).toEqual([textA, textB])
    const line2 = sectionParagraphs(container, textA)[1]
    const selection = window.getSelection()
    expect(selection?.isCollapsed).toBe(true)
    expect(line2?.contains(selection?.anchorNode ?? null)).toBe(true)
    expect(selection?.anchorOffset).toBe('Line 2'.length)

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => {
      expect(sectionParagraphs(container, textB)).toHaveLength(2)
    })
  })

  it('removes the next text block when deleting its only empty line would leave it empty, and restores it on undo', async () => {
    let blocks: PageSectionEntry[] = []
    const { container } = render(PageStructureHarness, {
      sections: [
        section(textA, { type: 'text', value: '<p>First</p>' }),
        section(textB, { type: 'text', value: '<p></p>' }),
        section(textC, { type: 'text', value: '<p>Third</p>' }),
      ],
      lists: {},
      onBlocks: (next) => {
        blocks = next
      },
    })

    await waitFor(() => {
      expect(sectionIds(container)).toEqual([textA, textB, textC])
    })

    focusFlowSection(container, textA, true)
    await waitFor(() => {
      const firstP = sectionParagraphs(container, textA)[0]
      expect(firstP?.contains(window.getSelection()?.anchorNode ?? null)).toBe(
        true,
      )
    })

    await userEvent.keyboard('{Delete}')

    await waitFor(() => {
      expect(sectionIds(container)).toEqual([textA, textC])
      expect(blocks.map((block) => block.id)).toEqual([textA, textC])
    })
    const firstP = sectionParagraphs(container, textA)[0]
    const selection = window.getSelection()
    expect(selection?.isCollapsed).toBe(true)
    expect(firstP?.contains(selection?.anchorNode ?? null)).toBe(true)
    expect(selection?.anchorOffset).toBe('First'.length)

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => {
      expect(sectionIds(container)).toEqual([textA, textB, textC])
      expect(blocks.map((block) => block.id)).toEqual([textA, textB, textC])
    })
  })

  it('removes one empty line per Delete press before removing the block once empty', async () => {
    let blocks: PageSectionEntry[] = []
    const { container } = render(PageStructureHarness, {
      sections: [
        section(textA, { type: 'text', value: '<p>First</p>' }),
        section(textB, { type: 'text', value: '<p></p><p></p>' }),
        section(textC, { type: 'text', value: '<p>Third</p>' }),
      ],
      lists: {},
      onBlocks: (next) => {
        blocks = next
      },
    })

    await waitFor(() => {
      expect(sectionParagraphs(container, textB)).toHaveLength(2)
    })

    focusFlowSection(container, textA, true)
    await waitFor(() => {
      const firstP = sectionParagraphs(container, textA)[0]
      expect(firstP?.contains(window.getSelection()?.anchorNode ?? null)).toBe(
        true,
      )
    })

    await userEvent.keyboard('{Delete}')
    await waitFor(() => {
      expect(sectionParagraphs(container, textB)).toHaveLength(1)
    })
    expect(sectionIds(container)).toEqual([textA, textB, textC])

    await userEvent.keyboard('{Delete}')
    await waitFor(() => {
      expect(sectionIds(container)).toEqual([textA, textC])
      expect(blocks.map((block) => block.id)).toEqual([textA, textC])
    })
  })

  it('removes a leading hard break empty line in the next text block', async () => {
    const { container } = render(PageStructureHarness, {
      sections: [
        section(textA, { type: 'text', value: '<p>First</p>' }),
        section(textB, { type: 'text', value: '<p><br>Next</p>' }),
      ],
      lists: {},
    })

    await waitFor(() => {
      const nextP = sectionParagraphs(container, textB)[0]
      expect(nextP?.querySelectorAll('br')).toHaveLength(1)
    })

    focusFlowSection(container, textA, true)
    await waitFor(() => {
      const firstP = sectionParagraphs(container, textA)[0]
      expect(firstP?.contains(window.getSelection()?.anchorNode ?? null)).toBe(
        true,
      )
    })

    await userEvent.keyboard('{Delete}')
    await waitFor(() => {
      const nextP = sectionParagraphs(container, textB)[0]
      expect(nextP?.querySelectorAll('br')).toHaveLength(0)
      expect(nextP).toHaveTextContent('Next')
    })
    expect(sectionIds(container)).toEqual([textA, textB])
  })

  it('does not alter the next block when not at the last line and position or when next block has no leading empty line', async () => {
    const { container } = render(PageStructureHarness, {
      sections: [
        section(textA, { type: 'text', value: '<p>Line 1</p><p>Line 2</p>' }),
        section(textB, { type: 'text', value: '<p></p>' }),
      ],
      lists: {},
    })

    await waitFor(() => {
      expect(sectionParagraphs(container, textA)).toHaveLength(2)
    })

    const editor = container.querySelector<HTMLElement>('[data-flow-editor]')
    if (!editor) throw new Error('flow editor missing')
    editor.focus()
    setCaretInText(sectionParagraphs(container, textA)[0], 'Line 1'.length)
    await userEvent.keyboard('{Delete}')

    await waitFor(() => {
      const paragraphs = sectionParagraphs(container, textA)
      expect(paragraphs).toHaveLength(1)
      expect(paragraphs[0]).toHaveTextContent('Line 1Line 2')
    })
    expect(sectionIds(container)).toEqual([textA, textB])

    setCaretInText(sectionParagraphs(container, textA)[0], 3)
    await userEvent.keyboard('{Delete}')
    await waitFor(() => {
      expect(sectionParagraphs(container, textA)[0]).toHaveTextContent(
        'Lin 1Line 2',
      )
    })
    expect(sectionIds(container)).toEqual([textA, textB])

    cleanup()

    const nonEmptyNext = render(PageStructureHarness, {
      sections: [
        section(textA, { type: 'text', value: '<p>First</p>' }),
        section(textB, { type: 'text', value: '<p>Next</p>' }),
      ],
      lists: {},
    }).container

    await waitFor(() => {
      expect(sectionIds(nonEmptyNext)).toEqual([textA, textB])
    })
    focusFlowSection(nonEmptyNext, textA, true)
    await waitFor(() => {
      const firstP = sectionParagraphs(nonEmptyNext, textA)[0]
      expect(firstP?.contains(window.getSelection()?.anchorNode ?? null)).toBe(
        true,
      )
    })
    await userEvent.keyboard('{Delete}')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sectionIds(nonEmptyNext)).toEqual([textA, textB])
    expect(sectionParagraphs(nonEmptyNext, textB)[0]).toHaveTextContent('Next')

    cleanup()

    const emptyHeadingNext = render(PageStructureHarness, {
      sections: [
        section(textA, { type: 'text', value: '<p>First</p>' }),
        section(heading, { type: 'heading', value: '', level: 2 }),
      ],
      lists: {},
    }).container

    await waitFor(() => {
      expect(sectionIds(emptyHeadingNext)).toEqual([textA, heading])
    })
    focusFlowSection(emptyHeadingNext, textA, true)
    await waitFor(() => {
      const firstP = sectionParagraphs(emptyHeadingNext, textA)[0]
      expect(firstP?.contains(window.getSelection()?.anchorNode ?? null)).toBe(
        true,
      )
    })
    await userEvent.keyboard('{Delete}')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sectionIds(emptyHeadingNext)).toEqual([textA, heading])
  })
})

interface FlowSectionSnapshot {
  id: string
  kind: string
  lines: Array<{ tag: string; text: string; breaks: number }>
}

interface CaretSnapshot {
  collapsed: boolean
  sectionId: string | null
  lineIndex: number
  offset: number
}

interface BoundarySnapshot {
  domIds: string[]
  blockIds: string[]
  sections: FlowSectionSnapshot[]
  caret: CaretSnapshot
}

function caretSnapshot(container: HTMLElement): CaretSnapshot {
  const selection = window.getSelection()
  const anchor = selection?.anchorNode ?? null
  if (!selection || !anchor) {
    return { collapsed: false, sectionId: null, lineIndex: -1, offset: -1 }
  }
  const anchorEl =
    anchor instanceof Element ? anchor : (anchor.parentElement ?? null)
  const sectionEl = anchorEl?.closest<HTMLElement>(
    '[data-flow-editor] > [data-section-id]',
  )
  if (!sectionEl || !container.contains(sectionEl)) {
    return {
      collapsed: selection.isCollapsed,
      sectionId: null,
      lineIndex: -1,
      offset: -1,
    }
  }
  const lines = [
    ...sectionEl.querySelectorAll<HTMLElement>('[data-selection-key] > *'),
  ]
  const lineIndex = lines.findIndex((line) => line.contains(anchor))
  let offset = -1
  if (lineIndex >= 0) {
    const line = lines[lineIndex]
    const range = document.createRange()
    range.selectNodeContents(line)
    range.setEnd(anchor, selection.anchorOffset)
    offset = range.toString().length
  }
  return {
    collapsed: selection.isCollapsed,
    sectionId: sectionEl.dataset.sectionId ?? null,
    lineIndex,
    offset,
  }
}

function snapshotFlowState(
  container: HTMLElement,
  blocks: readonly PageSectionEntry[],
): BoundarySnapshot {
  const sections = [
    ...container.querySelectorAll<HTMLElement>(
      '[data-flow-editor] > [data-section-id]',
    ),
  ].map((sectionEl) => ({
    id: sectionEl.dataset.sectionId ?? '',
    kind: sectionEl.dataset.sectionKind ?? '',
    lines: [
      ...sectionEl.querySelectorAll<HTMLElement>('[data-selection-key] > *'),
    ].map((line) => ({
      tag: line.tagName.toLowerCase(),
      text: line.textContent ?? '',
      breaks: line.querySelectorAll('br:not(.ProseMirror-trailingBreak)')
        .length,
    })),
  }))
  return {
    domIds: sectionIds(container),
    blockIds: blocks.map((block) => block.id),
    sections,
    caret: caretSnapshot(container),
  }
}

async function runBoundarySequence(
  initialSections: PageSectionEntry[],
  startSectionId: string,
  keys: readonly string[],
  undoSteps = 0,
): Promise<{ after: BoundarySnapshot; afterUndo?: BoundarySnapshot }> {
  let blocks = [...initialSections]
  const { container } = render(PageStructureHarness, {
    sections: initialSections,
    lists: {},
    onBlocks: (next) => {
      blocks = next
    },
  })

  await waitFor(() => {
    expect(sectionIds(container)).toEqual(initialSections.map((s) => s.id))
  })

  focusFlowSection(container, startSectionId, true)
  await waitFor(() => {
    const snap = caretSnapshot(container)
    expect(snap.collapsed).toBe(true)
    expect(snap.sectionId).toBe(startSectionId)
  })

  for (const key of keys) {
    await userEvent.keyboard(key)
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  const after = snapshotFlowState(container, blocks)

  let afterUndo: BoundarySnapshot | undefined
  if (undoSteps > 0) {
    for (let step = 0; step < undoSteps; step += 1) {
      await userEvent.keyboard('{Control>}z{/Control}')
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    afterUndo = snapshotFlowState(container, blocks)
  }

  cleanup()
  return { after, afterUndo }
}

describe('PageSections Delete vs ArrowRight+Backspace parity across text boundaries', () => {
  it('produces identical DOM, blocks, caret, and undo for a leading empty paragraph in the next text block', async () => {
    const initial = [
      section(textA, { type: 'text', value: '<p>Line 1</p><p>Line 2</p>' }),
      section(textB, { type: 'text', value: '<p></p><p>Next</p>' }),
    ]
    const withDelete = await runBoundarySequence(
      initial,
      textA,
      ['{Delete}'],
      1,
    )
    const withRightBackspace = await runBoundarySequence(
      initial,
      textA,
      ['{ArrowRight}', '{Backspace}'],
      1,
    )

    expect(withDelete.after.sections[1]?.lines).toEqual([
      { tag: 'p', text: 'Next', breaks: 0 },
    ])
    expect(withRightBackspace.after).toEqual(withDelete.after)
    expect(withRightBackspace.afterUndo?.sections).toEqual(
      withDelete.afterUndo?.sections,
    )
    expect(withRightBackspace.afterUndo?.blockIds).toEqual([textA, textB])
  })

  it('produces identical DOM, blocks, caret, and undo when removing an empty next text block', async () => {
    const initial = [
      section(textA, { type: 'text', value: '<p>First</p>' }),
      section(textB, { type: 'text', value: '<p></p>' }),
      section(textC, { type: 'text', value: '<p>Third</p>' }),
    ]
    const withDelete = await runBoundarySequence(
      initial,
      textA,
      ['{Delete}'],
      1,
    )
    const withRightBackspace = await runBoundarySequence(
      initial,
      textA,
      ['{ArrowRight}', '{Backspace}'],
      1,
    )

    expect(withDelete.after.blockIds).toEqual([textA, textC])
    expect(withRightBackspace.after).toEqual(withDelete.after)
    expect(withRightBackspace.afterUndo?.blockIds).toEqual([
      textA,
      textB,
      textC,
    ])
    expect(withRightBackspace.afterUndo?.sections).toEqual(
      withDelete.afterUndo?.sections,
    )
  })

  it('produces identical results across repeated empty lines until the next block is removed', async () => {
    const initial = [
      section(textA, { type: 'text', value: '<p>First</p>' }),
      section(textB, { type: 'text', value: '<p></p><p></p>' }),
      section(textC, { type: 'text', value: '<p>Third</p>' }),
    ]
    const step1Delete = await runBoundarySequence(initial, textA, ['{Delete}'])
    const step1RightBackspace = await runBoundarySequence(initial, textA, [
      '{ArrowRight}',
      '{Backspace}',
    ])
    expect(step1Delete.after.sections[1]?.lines).toHaveLength(1)
    expect(step1RightBackspace.after).toEqual(step1Delete.after)

    const step2Delete = await runBoundarySequence(initial, textA, [
      '{Delete}',
      '{Delete}',
    ])
    const step2RightBackspace = await runBoundarySequence(initial, textA, [
      '{ArrowRight}',
      '{Backspace}',
      '{ArrowRight}',
      '{Backspace}',
    ])
    expect(step2Delete.after.blockIds).toEqual([textA, textC])
    expect(step2RightBackspace.after).toEqual(step2Delete.after)
  })

  it('produces identical DOM, blocks, caret, and undo for a leading hard break empty line', async () => {
    const initial = [
      section(textA, { type: 'text', value: '<p>First</p>' }),
      section(textB, { type: 'text', value: '<p><br>Next</p>' }),
    ]
    const withDelete = await runBoundarySequence(
      initial,
      textA,
      ['{Delete}'],
      1,
    )
    const withRightBackspace = await runBoundarySequence(
      initial,
      textA,
      ['{ArrowRight}', '{Backspace}'],
      1,
    )

    expect(withDelete.after.sections[1]?.lines).toEqual([
      { tag: 'p', text: 'Next', breaks: 0 },
    ])
    expect(withRightBackspace.after).toEqual(withDelete.after)
    expect(withRightBackspace.afterUndo?.sections).toEqual(
      withDelete.afterUndo?.sections,
    )
  })

  it('produces identical DOM, blocks, caret, and undo between two empty text blocks', async () => {
    const initial = [
      section(textA, { type: 'text', value: '<p></p>' }),
      section(textB, { type: 'text', value: '<p></p>' }),
      section(textC, { type: 'text', value: '<p>Third</p>' }),
    ]
    const withDelete = await runBoundarySequence(
      initial,
      textA,
      ['{Delete}'],
      1,
    )
    const withRightBackspace = await runBoundarySequence(
      initial,
      textA,
      ['{ArrowRight}', '{Backspace}'],
      1,
    )

    expect(withDelete.after.blockIds).toEqual([textA, textC])
    expect(withRightBackspace.after).toEqual(withDelete.after)
    expect(withRightBackspace.afterUndo?.blockIds).toEqual([
      textA,
      textB,
      textC,
    ])
    expect(withRightBackspace.afterUndo?.sections).toEqual(
      withDelete.afterUndo?.sections,
    )
  })

  it('leaves document content identically unchanged when the next block starts with text or is an empty heading', async () => {
    const nonEmpty = [
      section(textA, { type: 'text', value: '<p>First</p>' }),
      section(textB, { type: 'text', value: '<p>Next</p>' }),
    ]
    const nonEmptyDelete = await runBoundarySequence(nonEmpty, textA, [
      '{Delete}',
    ])
    const nonEmptyRightBackspace = await runBoundarySequence(nonEmpty, textA, [
      '{ArrowRight}',
      '{Backspace}',
    ])
    expect(nonEmptyRightBackspace.after.domIds).toEqual(
      nonEmptyDelete.after.domIds,
    )
    expect(nonEmptyRightBackspace.after.blockIds).toEqual(
      nonEmptyDelete.after.blockIds,
    )
    expect(nonEmptyRightBackspace.after.sections).toEqual(
      nonEmptyDelete.after.sections,
    )

    const emptyHeading = [
      section(textA, { type: 'text', value: '<p>First</p>' }),
      section(heading, { type: 'heading', value: '', level: 2 }),
    ]
    const headingDelete = await runBoundarySequence(emptyHeading, textA, [
      '{Delete}',
    ])
    const headingRightBackspace = await runBoundarySequence(
      emptyHeading,
      textA,
      ['{ArrowRight}', '{Backspace}'],
    )
    expect(headingRightBackspace.after.domIds).toEqual(
      headingDelete.after.domIds,
    )
    expect(headingRightBackspace.after.blockIds).toEqual(
      headingDelete.after.blockIds,
    )
    expect(headingRightBackspace.after.sections).toEqual(
      headingDelete.after.sections,
    )
  })
})
