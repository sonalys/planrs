import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import {
  BlockType,
  VIEWABLE_BLOCK_TYPES,
} from '@/lib/models/page/blockType'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import { documentId } from '@/lib/models/ids'
import type {
  PageSectionEntry,
  ViewBlockConfig,
  ViewTarget,
} from '@/lib/models/types'
import { measureCaretRect } from '@/lib/navigation/caretScroll'
import {
  blockFields,
  focusSectionTarget,
} from '@/lib/navigation/focusNavigation'
import { moveFromPageHeader } from '@/lib/navigation/pageSectionFocus'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import PageStructureHarness from '@/test/PageStructureHarness.svelte'
import {
  type ArrowKey,
  BLOCKS,
  buildTableMaps,
  caretBeside,
  entries,
  fieldEdge,
  fieldsOf,
  type Fixture,
  isReady,
  label,
  nextBlockId,
  offsetIn,
  offsetInText,
  placeInElementAt,
  placeInText,
  placeInTextAt,
  press,
  settle,
  SOURCE,
  tableCell,
} from '@/test/pageArrowKeysBrowserHelpers'

describe('single arrow steps between checklist entries and their neighbors', () => {
  async function renderPage(
    blocks: PageSectionEntry[],
    views?: Map<string, PageSectionEntry>,
    items: ChecklistItemState[] = entries,
  ) {
    const { container } = render(PageSectionsHarness, {
      sections: blocks,
      newSectionAfterKey: null,
      checklistItems: items,
      checklistSupported: true,
      resolveView: (view: ViewBlockConfig): ViewTarget => {
        const block = views?.get(view.block)
        if (!block) return { status: 'loading' }
        return {
          status: 'ready',
          block,
          content:
            block.type === 'text'
              ? { kind: 'text', doc: block.value ?? '' }
              : block.type === 'heading'
                ? {
                    kind: 'heading',
                    level: block.level ?? 2,
                    text: block.value ?? '',
                  }
                : null,
        }
      },
    })
    await waitFor(
      () => {
        for (const block of blocks) {
          const shown = block.view ? views?.get(block.view.block) : undefined
          const expectedFields =
            block.type === 'checklist' ||
            (block.type === 'view' && shown?.type === 'checklist')
              ? items.length
              : fieldsOf(block, shown)
          const wrapper = document.querySelector(
            `[data-page-section="${block.id}"]`,
          )
          if (!wrapper) throw new Error(`${block.type} wrapper missing`)
          if (blockFields(block.id).length < expectedFields) {
            throw new Error(`${block.type} fields not ready`)
          }
        }
      },
      { timeout: 5000 },
    )
    await settle()
    return container
  }
  it('moves Left from the start of an entry to the end of the one above, and back', async () => {
    const checklist = BLOCKS[BlockType.Checklist]()
    await renderPage([BLOCKS[BlockType.Text](), checklist])
    focusSectionTarget(label(checklist.id, 1), 1)
    await settle()

    await press('ArrowLeft')
    expect(offsetIn(label(checklist.id, 0))).toBe('first entry'.length)

    await press('ArrowRight')
    expect(offsetIn(label(checklist.id, 1))).toBe(0)
  })
  it('moves Right from the last entry after the checklist, then to the start of the heading below', async () => {
    const checklist = BLOCKS[BlockType.Checklist]()
    const heading = BLOCKS[BlockType.Heading]()
    await renderPage([checklist, heading])
    focusSectionTarget(label(checklist.id, 1), -1)
    await settle()

    await press('ArrowRight')
    expect(document.activeElement).toBe(caretBeside('end', checklist.id))

    await press('ArrowRight')
    expect(offsetInText(heading.id)).toBe(0)
    await press('ArrowLeft')
    expect(document.activeElement).toBe(caretBeside('end', checklist.id))
    await press('ArrowLeft')
    expect(offsetIn(label(checklist.id, 1))).toBe('second entry'.length)
  })
  it('moves Left from the first entry before the checklist, then to the end of the text above', async () => {
    const text = BLOCKS[BlockType.Text]()
    const checklist = BLOCKS[BlockType.Checklist]()
    await renderPage([text, checklist])
    focusSectionTarget(label(checklist.id, 0), 1)
    await settle()

    await press('ArrowLeft')
    expect(document.activeElement).toBe(caretBeside('start', checklist.id))

    await press('ArrowLeft')
    expect(offsetInText(text.id)).toBe('plain text words'.length)
    await press('ArrowRight')
    expect(document.activeElement).toBe(caretBeside('start', checklist.id))
    await press('ArrowRight')
    expect(offsetIn(label(checklist.id, 0))).toBe(0)
  })
  it('moves Right from after a block to before the opaque block below, and Left across a fieldless block', async () => {
    const first = BLOCKS[BlockType.Checklist]()
    const second = BLOCKS[BlockType.Link]()
    await renderPage([first, second])
    caretBeside('end', first.id).focus()

    await press('ArrowRight')
    expect(document.activeElement).toBe(caretBeside('start', second.id))

    await press('ArrowRight')
    expect(document.activeElement).toBe(caretBeside('end', second.id))

    await press('ArrowLeft')
    expect(document.activeElement).toBe(caretBeside('start', second.id))
  })
  it('moves a read-only caret through a checklist view as through a checklist', async () => {
    const above = BLOCKS[BlockType.Text]()
    const shown = BLOCKS[BlockType.Checklist]()
    const view: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: shown.id },
    }
    const below = BLOCKS[BlockType.Text]()
    await renderPage([above, view, below], new Map([[shown.id, shown]]))
    placeInText(above, true)
    await settle()
    await press('ArrowDown')
    expect(offsetIn(label(view.id, 0))).not.toBeNull()
    await press('ArrowDown')
    expect(offsetIn(label(view.id, 1))).not.toBeNull()
    await press('ArrowDown')
    expect(offsetInText(below.id)).not.toBeNull()
    focusSectionTarget(label(view.id, 1), 1)
    await press('ArrowRight')
    expect(offsetIn(label(view.id, 1))).toBe(1)
    focusSectionTarget(label(view.id, 1), 1)
    await press('ArrowLeft')
    expect(offsetIn(label(view.id, 0))).toBe('first entry'.length)
    await settle()
    expect(label(view.id, 0).hasAttribute('data-read-only-caret')).toBe(true)

    focusSectionTarget(label(view.id, 0), 1)
    await press('ArrowLeft')
    expect(document.activeElement).toBe(caretBeside('start', view.id))
  })
  it('moves the caret through before/after carets of a view of text and a view of a code-block and creates new blocks around it', async () => {
    const above = BLOCKS[BlockType.Text]()
    const shown = BLOCKS[BlockType.Text]()
    const view: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: shown.id },
    }
    const below = BLOCKS[BlockType.Text]()
    const { unmount } = render(PageSectionsHarness, {
      sections: [above, view, below],
      newSectionAfterKey: null,
      checklistItems: [],
      checklistSupported: true,
      resolveView: (config: ViewBlockConfig): ViewTarget =>
        config.block === shown.id
          ? {
              status: 'ready',
              block: shown,
              content: { kind: 'text', doc: shown.value ?? '' },
            }
          : { status: 'loading' },
    })
    await waitFor(() => {
      expect(blockFields(view.id).length).toBeGreaterThan(0)
    })
    const viewed = blockFields(view.id)[0]
    if (!viewed) throw new Error('viewed text missing')
    expect(caretBeside('start', view.id)).toBeTruthy()
    expect(caretBeside('end', view.id)).toBeTruthy()
    placeInText(above, true)
    await settle()
    await press('ArrowRight')
    expect(document.activeElement).toBe(caretBeside('start', view.id))
    await press('ArrowRight')
    expect(offsetIn(viewed)).toBe(0)
    await press('ArrowRight')
    expect(offsetIn(viewed)).toBe(1)
    fieldEdge(view.id, 'last')
    await settle()
    await press('ArrowRight')
    expect(document.activeElement).toBe(caretBeside('end', view.id))
    await press('ArrowRight')
    expect(offsetInText(below.id)).toBe(0)
    placeInText(below, false)
    await settle()
    await press('ArrowLeft')
    expect(document.activeElement).toBe(caretBeside('end', view.id))
    await press('ArrowLeft')
    expect(offsetIn(viewed)).toBe('plain text words'.length)
    unmount()

    const codeShown: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<pre><code>const a = 1\nconst b = 2</code></pre>',
    }
    const codeView: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: codeShown.id },
    }
    const addedBefore = vi.fn()
    const addedAfter = vi.fn()
    render(PageSectionsHarness, {
      sections: [codeView],
      newSectionAfterKey: null,
      checklistItems: [],
      checklistSupported: true,
      onAddSectionBefore: addedBefore,
      onAddSectionAfter: addedAfter,
      resolveView: (config: ViewBlockConfig): ViewTarget =>
        config.block === codeShown.id
          ? {
              status: 'ready',
              block: codeShown,
              content: { kind: 'text', doc: codeShown.value ?? '' },
            }
          : { status: 'loading' },
    })
    await waitFor(() => {
      expect(
        document.querySelector(`[data-page-section="${codeView.id}"] pre code`),
      ).not.toBeNull()
    })
    const startCaret = caretBeside('start', codeView.id)
    const endCaret = caretBeside('end', codeView.id)
    expect(startCaret).toBeTruthy()
    expect(endCaret).toBeTruthy()

    startCaret.focus()
    await settle()
    startCaret.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    )
    expect(addedBefore).toHaveBeenCalledWith(codeView.id)

    fieldEdge(codeView.id, 'last')
    await settle()
    await press('ArrowRight')
    expect(document.activeElement).toBe(endCaret)
    endCaret.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    )
    expect(addedAfter).toHaveBeenCalledWith(codeView.id)

    fieldEdge(codeView.id, 'last')
    await settle()
    await press('ArrowDown')
    expect(document.activeElement).toBe(endCaret)

    fieldEdge(codeView.id, 'first')
    await settle()
    await press('ArrowLeft')
    expect(document.activeElement).toBe(startCaret)
  })
  it('moves from heading Canvas into checklist entry without transiently jumping to pos 0 or snapping back', async () => {
    const checklist = BLOCKS[BlockType.Checklist]()
    const heading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Canvas',
    }
    const items: ChecklistItemState[] = [
      'Review the table view above',
      'Check the redacted private reference',
    ].map((text, index) => ({
      key: `checklist:flicker:${index}`,
      index,
      indent: 0,
      targetId: documentId(`0190a000-0000-7000-8000-00000000f10${index}`),
      mapping: { label: 'label', done: 'checked' },
      values: { label: text, checked: false },
      labelIsProperty: true,
      label: text,
      done: false,
      loaded: true,
      status: 'live',
    }))
    await renderPage([checklist, heading], undefined, items)
    const targetLabel = label(checklist.id, 1)
    placeInElementAt(targetLabel, 18)
    await settle()
    expect(offsetIn(targetLabel)).toBe(18)

    for (const startOffset of [0, 1, 3, 5, 6]) {
      placeInTextAt(heading.id, startOffset)
      await settle()
      expect(offsetInText(heading.id)).toBe(startOffset)

      const observedOffsets: number[] = []
      const recordIfInside = (): void => {
        const selection = window.getSelection()
        if (
          !selection?.focusNode ||
          !targetLabel.contains(selection.focusNode)
        ) {
          return
        }
        const range = document.createRange()
        range.setStart(targetLabel, 0)
        range.setEnd(selection.focusNode, selection.focusOffset)
        observedOffsets.push(range.toString().length)
      }
      const onFocusIn = (event: FocusEvent): void => {
        if (event.target === targetLabel) recordIfInside()
      }
      const onSelectionChange = (): void => recordIfInside()
      document.addEventListener('focusin', onFocusIn, true)
      document.addEventListener('selectionchange', onSelectionChange)

      await userEvent.keyboard('{ArrowUp}')
      for (let frame = 0; frame < 4; frame += 1) {
        recordIfInside()
        await settle()
      }
      await new Promise((resolve) => setTimeout(resolve, 45))
      recordIfInside()

      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('selectionchange', onSelectionChange)

      const finalOffset = offsetIn(targetLabel)
      expect(finalOffset).not.toBeNull()
      if (finalOffset !== 0) {
        expect(observedOffsets).not.toContain(0)
      }
      expect(new Set(observedOffsets)).toEqual(new Set([finalOffset]))
      await press('ArrowDown')
      expect(offsetInText(heading.id)).toBe(startOffset)
    }
    placeInElementAt(targetLabel, 1)
    await settle()
    expect(offsetIn(targetLabel)).toBe(1)
    await press('ArrowLeft')
    expect(offsetIn(targetLabel)).toBe(0)
  })
  it('preserves exact caret position on Up/Down, Down/Up, Left/Right, and Right/Left between textual blocks', async () => {
    const para: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>First paragraph line</p>',
    }
    const heading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Canvas',
    }
    const checklist = BLOCKS[BlockType.Checklist]()
    const shownText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>Viewed paragraph text</p>',
    }
    const viewText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: shownText.id },
    }
    await renderPage(
      [para, heading, checklist, viewText],
      new Map([[shownText.id, shownText]]),
    )
    const viewed = blockFields(viewText.id)[0]
    if (!viewed) throw new Error('viewed text missing')
    for (const pos of [0, 3, 10, 'First paragraph line'.length]) {
      placeInTextAt(para.id, pos)
      await settle()
      await press('ArrowDown')
      expect(offsetInText(heading.id)).not.toBeNull()
      await press('ArrowUp')
      expect(offsetInText(para.id)).toBe(pos)
    }
    for (const pos of [0, 2, 6]) {
      placeInTextAt(heading.id, pos)
      await settle()
      await press('ArrowUp')
      expect(offsetInText(para.id)).not.toBeNull()
      await press('ArrowDown')
      expect(offsetInText(heading.id)).toBe(pos)
    }
    for (const pos of [0, 3, 6]) {
      placeInTextAt(heading.id, pos)
      await settle()
      await press('ArrowDown')
      expect(offsetIn(label(checklist.id, 0))).not.toBeNull()
      await press('ArrowUp')
      expect(offsetInText(heading.id)).toBe(pos)
    }
    for (const pos of [0, 4, 'first entry'.length]) {
      placeInElementAt(label(checklist.id, 0), pos)
      await settle()
      await press('ArrowDown')
      expect(offsetIn(label(checklist.id, 1))).not.toBeNull()
      await press('ArrowUp')
      expect(offsetIn(label(checklist.id, 0))).toBe(pos)
    }
    for (const pos of [0, 5, 'second entry'.length]) {
      placeInElementAt(label(checklist.id, 1), pos)
      await settle()
      await press('ArrowDown')
      expect(offsetIn(viewed)).not.toBeNull()
      await press('ArrowUp')
      expect(offsetIn(label(checklist.id, 1))).toBe(pos)
    }
    placeInTextAt(para.id, 'First paragraph line'.length)
    await settle()
    await press('ArrowRight')
    expect(offsetInText(heading.id)).toBe(0)
    await press('ArrowLeft')
    expect(offsetInText(para.id)).toBe('First paragraph line'.length)

    placeInTextAt(heading.id, 0)
    await settle()
    await press('ArrowLeft')
    expect(offsetInText(para.id)).toBe('First paragraph line'.length)
    await press('ArrowRight')
    expect(offsetInText(heading.id)).toBe(0)
  })
  it('preserves shifted horizontal column on Up/Right/Down across headings, paragraphs, checklists, and views', async () => {
    const abovePara: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>First paragraph line above the heading</p>',
    }
    const heading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Table view',
    }
    const belowPara: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>Second paragraph line below the heading</p>',
    }
    const checklist = BLOCKS[BlockType.Checklist]()
    const headingBelowChecklist: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Local table',
    }
    const shownText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>Viewed paragraph text with enough width</p>',
    }
    const viewText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: shownText.id },
    }
    const headingBelowView: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Canvas view',
    }
    const items: ChecklistItemState[] = [
      'Review the table view above carefully',
      'Check the redacted private reference',
    ].map((text, index) => ({
      key: `checklist:col:${index}`,
      index,
      indent: 0,
      targetId: documentId(`0190a000-0000-7000-8000-00000000f20${index}`),
      mapping: { label: 'label', done: 'checked' },
      values: { label: text, checked: false },
      labelIsProperty: true,
      label: text,
      done: false,
      loaded: true,
      status: 'live',
    }))
    await renderPage(
      [
        abovePara,
        heading,
        belowPara,
        checklist,
        headingBelowChecklist,
        viewText,
        headingBelowView,
      ],
      new Map([[shownText.id, shownText]]),
      items,
    )
    for (const h2 of document.querySelectorAll<HTMLElement>(
      '[data-flow-editor] h2',
    )) {
      h2.style.lineHeight = '1.2'
      h2.style.fontSize = '1.4375rem'
    }
    for (const startPos of [3, 6, 8]) {
      placeInTextAt(heading.id, startPos)
      await settle()
      await press('ArrowUp')
      expect(offsetInText(abovePara.id)).not.toBeNull()
      await press('ArrowRight')
      await press('ArrowDown')
      const landed = offsetInText(heading.id)
      expect(landed).not.toBeNull()
      expect(landed).toBeGreaterThanOrEqual(startPos)
    }
    for (const startPos of [4, 10]) {
      placeInTextAt(belowPara.id, startPos)
      await settle()
      await press('ArrowUp')
      const inHeading = offsetInText(heading.id)
      expect(inHeading).not.toBeNull()
      expect(inHeading).toBeGreaterThan(0)
      expect(inHeading).toBeLessThan('Table view'.length)
      await press('ArrowRight')
      await press('ArrowDown')
      const landed = offsetInText(belowPara.id)
      expect(landed).not.toBeNull()
      expect(landed).toBeGreaterThan(startPos - 1)
    }
    for (const startPos of [3, 6, 9]) {
      placeInTextAt(headingBelowChecklist.id, startPos)
      await settle()
      await press('ArrowUp')
      expect(offsetIn(label(checklist.id, 1))).not.toBeNull()
      await press('ArrowRight')
      await press('ArrowDown')
      const landed = offsetInText(headingBelowChecklist.id)
      expect(landed).not.toBeNull()
      expect(landed).toBeGreaterThan(0)
    }
    for (const startPos of [3, 6, 9]) {
      placeInTextAt(headingBelowView.id, startPos)
      await settle()
      await press('ArrowUp')
      const viewed = blockFields(viewText.id)[0]
      if (!viewed) throw new Error('viewed text missing')
      expect(offsetIn(viewed)).not.toBeNull()
      await press('ArrowRight')
      await press('ArrowDown')
      const landed = offsetInText(headingBelowView.id)
      expect(landed).not.toBeNull()
      expect(landed).toBeGreaterThan(0)
    }
    const flow = document.querySelector<HTMLElement>('[data-flow-editor]')
    const canvasHeadingEl = document.querySelector<HTMLElement>(
      `[data-page-section="${headingBelowView.id}"] h2`,
    )
    if (!flow || !canvasHeadingEl) throw new Error('flow or heading missing')
    const h2Left = canvasHeadingEl.getBoundingClientRect().left
    const spacer = document.createElement('div')
    spacer.style.height = '4000px'
    document.body.prepend(spacer)
    try {
      expect(canvasHeadingEl.getBoundingClientRect().top).toBeGreaterThan(
        window.innerHeight,
      )
      flow.dispatchEvent(
        new CustomEvent('planrs-focus-section', {
          bubbles: true,
          detail: {
            id: headingBelowView.id,
            atEnd: false,
            columnX: h2Left + 65,
          },
        }),
      )
      await settle()
      const landed = offsetInText(headingBelowView.id)
      expect(landed).not.toBeNull()
      expect(landed).toBeGreaterThan(0)
      expect(landed).toBeLessThan('Canvas view'.length)
    } finally {
      spacer.remove()
    }
  })
  it('keeps arrow trail and column across inline atoms, mark boundaries, horizontal detours, and soft wraps', async () => {
    const topPara: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>Top paragraph with plenty of words across the full line</p>',
    }
    const atomAndMarkPara: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value:
        '<p>Rich text <span data-user-id="0190a000-0000-7000-8000-000000000001">@admin</span> and <code>inline code</code> right here</p>',
    }
    const headingBelow: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Checklist view heading text',
    }
    const wrappedPara: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value:
        '<p>alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau</p>',
    }
    const headingAfterWrap: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'After wrapped paragraph',
    }
    const container = await renderPage([
      topPara,
      atomAndMarkPara,
      headingBelow,
      wrappedPara,
      headingAfterWrap,
    ])
    const atomEl = document.querySelector<HTMLElement>(
      `[data-page-section="${atomAndMarkPara.id}"] [data-user-id]`,
    )
    if (!atomEl) throw new Error('mention atom missing')
    const atomLeft = atomEl.getBoundingClientRect().left
    const headingEl = document.querySelector<HTMLElement>(
      `[data-page-section="${headingBelow.id}"] h2`,
    )
    if (!headingEl) throw new Error('heading below missing')
    const startRange = document.createRange()
    const hText = headingEl.firstChild as Text
    let nearAtomOffset = 0
    let bestDist = Number.POSITIVE_INFINITY
    for (let i = 0; i <= hText.length; i += 1) {
      startRange.setStart(hText, i)
      startRange.setEnd(hText, i)
      const dist = Math.abs(
        startRange.getBoundingClientRect().left - (atomLeft - 4),
      )
      if (dist < bestDist) {
        bestDist = dist
        nearAtomOffset = i
      }
    }
    placeInTextAt(headingBelow.id, nearAtomOffset)
    await settle()
    await press('ArrowUp')
    let rightSteps = 0
    while (
      !document.querySelector('.ProseMirror-selectednode') &&
      rightSteps < 6
    ) {
      await press('ArrowRight')
      rightSteps += 1
    }
    expect(document.querySelector('.ProseMirror-selectednode')).toBe(atomEl)
    for (let i = 0; i < rightSteps; i += 1) {
      await press('ArrowLeft')
    }
    await press('ArrowDown')
    expect(offsetInText(headingBelow.id)).toBe(nearAtomOffset)
    const codeEl = document.querySelector<HTMLElement>(
      `[data-page-section="${atomAndMarkPara.id}"] code`,
    )
    if (!codeEl) throw new Error('code mark missing')
    const codeLeft = codeEl.getBoundingClientRect().left
    let nearCodeOffset = 0
    bestDist = Number.POSITIVE_INFINITY
    for (let i = 0; i <= hText.length; i += 1) {
      startRange.setStart(hText, i)
      startRange.setEnd(hText, i)
      const dist = Math.abs(startRange.getBoundingClientRect().left - codeLeft)
      if (dist < bestDist) {
        bestDist = dist
        nearCodeOffset = i
      }
    }
    placeInTextAt(headingBelow.id, nearCodeOffset)
    await settle()
    const startSel = window.getSelection()
    if (!startSel || startSel.rangeCount === 0)
      throw new Error('selection missing')
    const startX = startSel.getRangeAt(0).getBoundingClientRect().left
    await press('ArrowUp')
    await press('ArrowRight')
    await press('ArrowLeft')
    await press('ArrowUp')
    expect(offsetInText(topPara.id)).not.toBeNull()
    const topSel = window.getSelection()
    if (!topSel || topSel.rangeCount === 0)
      throw new Error('top selection missing')
    const topX = topSel.getRangeAt(0).getBoundingClientRect().left
    expect(Math.abs(topX - startX)).toBeLessThan(20)
    container.style.maxWidth = '240px'
    await settle()
    const wrapP = document.querySelector<HTMLElement>(
      `[data-page-section="${wrappedPara.id}"] p`,
    )
    if (!wrapP?.firstChild || wrapP.firstChild.nodeType !== Node.TEXT_NODE) {
      throw new Error('wrapped paragraph missing')
    }
    const wrapText = wrapP.firstChild as Text
    const charRange = document.createRange()
    charRange.setStart(wrapText, 0)
    charRange.setEnd(wrapText, 1)
    const firstLineTop = charRange.getBoundingClientRect().top
    let lastLineStartOffset = -1
    let maxTop = firstLineTop
    for (let i = 0; i < wrapText.length; i += 1) {
      charRange.setStart(wrapText, i)
      charRange.setEnd(wrapText, i + 1)
      const rect = charRange.getBoundingClientRect()
      if (rect.top > maxTop + 4) {
        maxTop = rect.top
        lastLineStartOffset = i
      }
    }
    expect(lastLineStartOffset).toBeGreaterThan(0)
    expect(wrapText.data.charAt(lastLineStartOffset - 1)).toBe(' ')
    placeInTextAt(wrappedPara.id, lastLineStartOffset)
    await settle()
    await press('ArrowDown')
    expect(offsetInText(headingAfterWrap.id)).toBe(0)
  })
  it('retraces ArrowDown/ArrowUp across PageTitle, PageProperties, and the first block without changing caret offset', async () => {
    const first = BLOCKS[BlockType.Text]()
    const blocks = [first]
    const pageArticle = document.createElement('article')
    pageArticle.className = 'page'
    const title = document.createElement('input')
    title.className = 'page-title-input'
    title.value = 'All features'
    title.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown') return
      if (moveFromPageHeader(blocks, title, 1)) event.preventDefault()
    })
    const table = document.createElement('table')
    table.id = 'page-properties-table'
    const row = document.createElement('tr')
    row.tabIndex = 0
    row.setAttribute('data-property-stop', '')
    row.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      if (moveFromPageHeader(blocks, row, event.key === 'ArrowDown' ? 1 : -1)) {
        event.preventDefault()
      }
    })
    const cell = document.createElement('td')
    cell.textContent = 'Status: Open'
    row.append(cell)
    table.append(row)
    const body = document.createElement('div')
    pageArticle.append(title, table, body)
    document.body.append(pageArticle)

    try {
      render(PageSectionsHarness, {
        target: body,
        props: {
          sections: blocks,
          newSectionAfterKey: null,
        },
      })
      await waitFor(() => {
        if (!isReady(first)) throw new Error('first block not ready')
      })
      await settle()

      title.focus()
      title.setSelectionRange(5, 5)
      await settle()

      await press('ArrowDown')
      expect(document.activeElement).toBe(row)

      await press('ArrowUp')
      expect(document.activeElement).toBe(title)
      expect(title.selectionStart).toBe(5)
      expect(title.selectionEnd).toBe(5)

      await press('ArrowDown')
      expect(document.activeElement).toBe(row)
      await press('ArrowDown')
      expect(offsetInText(first.id)).not.toBeNull()
      await press('ArrowUp')
      expect(document.activeElement).toBe(row)
    } finally {
      pageArticle.remove()
    }
  })
  it('synchronously keeps the caret below the overlaying topbar across text blocks, views, and headings without reversing scroll direction', async () => {
    await page.viewport(900, 700)
    const topHeading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Top section heading',
    }
    const topText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value:
        '<p>First multi-line paragraph with enough words to wrap across multiple visual lines inside the constrained page column so line-to-line movement exercises native scrolling.</p>',
    }
    const viewedHeadingSource: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Viewed source heading',
    }
    const headingView: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: viewedHeadingSource.id },
    }
    const midHeading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Text view section',
    }
    const midText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value:
        '<p>A view can show any block of another page, not just tables and checklists. Below is a text block from the source page introduction; edit the text there and the view follows.</p>',
    }
    const viewedTextSource: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value:
        '<p>This shared source text block spans multiple wrapped lines inside the read-only view so pressing ArrowUp and ArrowDown inside the view itself must synchronously scroll the page scroller without letting the caret pass behind the top bar.</p>',
    }
    const textView: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: viewedTextSource.id },
    }
    const lowerHeading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Local table heading',
    }
    const lowerText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value:
        '<p>Paragraph below the text view and heading with plenty of words so it wraps to multiple lines and sits in the lower half of the scroll container.</p>',
    }
    const viewedChecklistSource: PageSectionEntry = {
      id: nextBlockId(),
      type: 'checklist',
    }
    const checklistView: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: viewedChecklistSource.id },
    }
    const viewedTableSource: PageSectionEntry = {
      id: nextBlockId(),
      type: 'table',
    }
    const tableView: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: viewedTableSource.id },
    }
    const viewedCanvasSource: PageSectionEntry = {
      id: nextBlockId(),
      type: 'canvas',
    }
    const canvasView: PageSectionEntry = {
      id: nextBlockId(),
      type: 'view',
      view: { $ref: SOURCE, block: viewedCanvasSource.id },
    }
    const tailHeading: PageSectionEntry = {
      id: nextBlockId(),
      type: 'heading',
      level: 2,
      value: 'Final section heading',
    }
    const tailText: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>Trailing paragraph at the bottom of the scrolled page.</p>',
    }

    const blocks: PageSectionEntry[] = [
      topHeading,
      topText,
      headingView,
      midHeading,
      midText,
      textView,
      lowerHeading,
      lowerText,
      checklistView,
      tableView,
      canvasView,
      tailHeading,
      tailText,
    ]
    const shownBySection = new Map<string, PageSectionEntry>([
      [headingView.id, viewedHeadingSource],
      [textView.id, viewedTextSource],
      [checklistView.id, viewedChecklistSource],
      [tableView.id, viewedTableSource],
      [canvasView.id, viewedCanvasSource],
    ])
    const viewsByBlock = new Map<string, PageSectionEntry>([
      [viewedHeadingSource.id, viewedHeadingSource],
      [viewedTextSource.id, viewedTextSource],
      [viewedChecklistSource.id, viewedChecklistSource],
      [viewedTableSource.id, viewedTableSource],
      [viewedCanvasSource.id, viewedCanvasSource],
    ])
    const tables = buildTableMaps(blocks, shownBySection)

    const shell = document.createElement('div')
    shell.className = 'app-shell'
    shell.style.cssText =
      'position: fixed; inset: 0 auto auto 0; display: grid; grid-template-columns: 520px; grid-template-rows: 340px; width: 520px; height: 340px; overflow: hidden;'
    const topbar = document.createElement('header')
    topbar.className = 'topbar'
    topbar.style.cssText =
      'grid-column: 1; grid-row: 1; align-self: start; height: 44px; z-index: 5;'
    const main = document.createElement('main')
    main.className = 'main'
    main.style.cssText =
      'grid-column: 1; grid-row: 1; padding-top: 44px; overflow-y: auto; height: 340px; box-sizing: border-box; scroll-padding-top: 52px; scroll-padding-bottom: 16px;'
    const pageArticle = document.createElement('article')
    pageArticle.className = 'page'
    pageArticle.style.cssText =
      'width: 440px; margin: 0 auto; padding: 36px 24px 80px;'
    main.append(pageArticle)
    shell.append(topbar, main)
    document.body.append(shell)

    const activeCaretRect = () => {
      const active = document.activeElement
      return active instanceof HTMLElement ? measureCaretRect(active) : null
    }

    try {
      const { unmount } = render(PageSectionsHarness, {
        target: pageArticle,
        props: {
          sections: blocks,
          newSectionAfterKey: null,
          checklistItems: entries,
          checklistSupported: true,
          realCanvas: true,
          ...tables,
          resolveView: (view: ViewBlockConfig): ViewTarget => {
            const block = viewsByBlock.get(view.block)
            if (!block) return { status: 'loading' }
            return {
              status: 'ready',
              block,
              content:
                block.type === 'text'
                  ? { kind: 'text', doc: block.value ?? '' }
                  : block.type === 'heading'
                    ? {
                        kind: 'heading',
                        level: block.level ?? 2,
                        text: block.value ?? '',
                      }
                    : null,
            }
          },
          tableCellSnippet: tableCell(() => blocks) as never,
          viewTableCellSnippet: tableCell(() => blocks) as never,
        },
      })

      await waitFor(
        () => {
          for (const block of blocks) {
            const viewed = block.view
              ? viewsByBlock.get(block.view.block)
              : undefined
            if (!isReady(block, viewed)) throw new Error('not ready')
          }
        },
        { timeout: 5000 },
      )
      await settle()

      const topbarBottom = topbar.getBoundingClientRect().bottom
      const mainBottom = main.getBoundingClientRect().bottom
      expect(topbarBottom).toBe(44)
      expect(main.scrollHeight).toBeGreaterThan(main.clientHeight + 250)
      main.scrollTop = main.scrollHeight - main.clientHeight
      placeInTextAt(tailText.id, 10)
      await settle()

      const visitedIds = new Set<string>()
      for (let step = 0; step < 44; step += 1) {
        const prevScroll = main.scrollTop
        await userEvent.keyboard('{ArrowUp}')
        await settle()
        const afterScroll = main.scrollTop
        expect(afterScroll).toBeLessThanOrEqual(prevScroll + 1)

        const rect = activeCaretRect()
        expect(rect).not.toBeNull()
        if (rect) {
          const visibleBand = mainBottom - topbarBottom
          if (rect.bottom - rect.top <= visibleBand) {
            expect(rect.top).toBeGreaterThanOrEqual(topbarBottom - 1)
            expect(rect.bottom).toBeLessThanOrEqual(mainBottom + 1)
          } else {
            expect(rect.bottom).toBeGreaterThan(topbarBottom)
            expect(rect.top).toBeLessThan(mainBottom)
          }
        }
        const active = document.activeElement
        const selectionNode = window.getSelection()?.focusNode ?? null
        const probe =
          active?.matches('[data-flow-editor]') && selectionNode
            ? selectionNode instanceof Element
              ? selectionNode
              : selectionNode.parentElement
            : active
        const secId = probe?.closest<HTMLElement>('[data-page-section]')
          ?.dataset.pageSection
        if (secId) visitedIds.add(secId)
        if (secId === topHeading.id) break
      }
      expect(visitedIds.has(tailHeading.id)).toBe(true)
      expect(visitedIds.has(canvasView.id)).toBe(true)
      expect(visitedIds.has(tableView.id)).toBe(true)
      expect(visitedIds.has(checklistView.id)).toBe(true)
      expect(visitedIds.has(lowerHeading.id)).toBe(true)
      expect(visitedIds.has(textView.id)).toBe(true)
      expect(visitedIds.has(midHeading.id)).toBe(true)
      expect(visitedIds.has(headingView.id)).toBe(true)
      expect(visitedIds.has(topHeading.id)).toBe(true)
      let downSteps = 0
      for (let step = 0; step < 26; step += 1) {
        const prevScroll = main.scrollTop
        await userEvent.keyboard('{ArrowDown}')
        await settle()
        const afterScroll = main.scrollTop
        expect(afterScroll).toBeGreaterThanOrEqual(prevScroll - 1)
        const rect = activeCaretRect()
        expect(rect).not.toBeNull()
        if (rect) {
          expect(rect.top).toBeGreaterThanOrEqual(topbarBottom - 1)
          expect(rect.bottom).toBeLessThanOrEqual(mainBottom + 1)
        }
        downSteps += 1
        const selectionNode = window.getSelection()?.focusNode ?? null
        const active = document.activeElement
        const probe =
          active?.matches('[data-flow-editor]') && selectionNode
            ? selectionNode instanceof Element
              ? selectionNode
              : selectionNode.parentElement
            : active
        const secId = probe?.closest<HTMLElement>('[data-page-section]')
          ?.dataset.pageSection
        if (secId === lowerText.id) break
      }
      expect(downSteps).toBeGreaterThan(6)
      for (let step = 0; step < downSteps; step += 1) {
        const prevScroll = main.scrollTop
        await userEvent.keyboard('{ArrowUp}')
        await settle()
        const afterScroll = main.scrollTop
        expect(afterScroll).toBeLessThanOrEqual(prevScroll + 1)
        const rect = activeCaretRect()
        expect(rect).not.toBeNull()
        if (rect) {
          expect(rect.top).toBeGreaterThanOrEqual(topbarBottom - 1)
          expect(rect.bottom).toBeLessThanOrEqual(mainBottom + 1)
        }
      }

      unmount()
    } finally {
      shell.remove()
    }
  })
})

function pagePlace(blocks: PageSectionEntry[]): string {
  const active = document.activeElement
  if (!active) return 'nowhere'
  const index = blocks.findIndex((block) =>
    document
      .querySelector(`[data-page-section="${block.id}"]`)
      ?.contains(
        active.matches('[data-flow-editor]')
          ? (window.getSelection()?.focusNode ?? null)
          : active,
      ),
  )
  const block = blocks[index]
  if (!block) return 'outside'
  if (active.matches('[data-block-start]')) return `${index} before`
  if (active.matches('[data-block-end]')) return `${index} after`
  const fields = blockFields(block.id)
  const field = active.matches('[data-flow-editor]')
    ? 0
    : fields.findIndex((entry) => entry === active || entry.contains(active))
  const host = active.matches('[data-flow-editor]')
    ? document.querySelector<HTMLElement>(
        `[data-flow-editor] [data-page-section="${block.id}"] :is(p, h1, h2, h3)`,
      )
    : (fields[field] ?? null)
  const selection = window.getSelection()
  let offset = '-'
  if (host && selection?.focusNode && host.contains(selection.focusNode)) {
    const range = document.createRange()
    range.setStart(host, 0)
    range.setEnd(selection.focusNode, selection.focusOffset)
    offset = String(range.toString().length)
  }
  return `${index} field ${field}:${offset}`
}

const VIEW_PARITY_STEPS: Partial<Record<BlockType, number>> = {
  [BlockType.Text]: 13,
  [BlockType.Heading]: 11,
  [BlockType.Checklist]: 16,
  [BlockType.Table]: 8,
  [BlockType.Canvas]: 8,
}

const parityEntries: ChecklistItemState[] = ['a1', 'b2'].map(
  (label, index) => ({
    key: `checklist:${index}`,
    index,
    indent: 0,
    targetId: documentId(`0190a000-0000-7000-8000-00000000e10${index}`),
    mapping: { label: 'label', done: 'checked' },
    values: { label, checked: false },
    labelIsProperty: true,
    label,
    done: false,
    loaded: true,
    status: 'live',
  }),
)

describe('a view moves the caret exactly as the block it shows', () => {
  it.each(VIEWABLE_BLOCK_TYPES.map((kind) => [kind]))(
    'a view of %s',
    async (kind) => {
      await page.viewport(1024, 768)
      const LONG = 'a line past every block edge here'
      const walk = async (
        middle: PageSectionEntry,
        shown?: PageSectionEntry,
      ) => {
        const above: PageSectionEntry = {
          ...BLOCKS[BlockType.Text](),
          value: `<p>${LONG}</p>`,
        }
        const below: PageSectionEntry = {
          ...BLOCKS[BlockType.Text](),
          value: `<p>${LONG}</p>`,
        }
        const blocks: PageSectionEntry[] = [above, middle, below]
        const shownBySection = new Map<string, PageSectionEntry>(
          shown ? [[middle.id, shown]] : [],
        )
        const viewsByBlock = new Map<string, PageSectionEntry>(
          shown ? [[shown.id, shown]] : [],
        )
        const tables = buildTableMaps(blocks, shownBySection)
        const { unmount } = render(PageSectionsHarness, {
          sections: blocks,
          newSectionAfterKey: null,
          checklistItems: parityEntries,
          checklistSupported: true,
          realCanvas: true,
          ...tables,
          resolveView: (view: ViewBlockConfig): ViewTarget => {
            const block = viewsByBlock.get(view.block)
            if (!block) return { status: 'loading' }
            return {
              status: 'ready',
              block,
              content:
                block.type === 'text'
                  ? { kind: 'text', doc: block.value ?? '' }
                  : block.type === 'heading'
                    ? {
                        kind: 'heading',
                        level: block.level ?? 2,
                        text: block.value ?? '',
                      }
                    : null,
            }
          },
          tableCellSnippet: tableCell(() => blocks) as never,
          viewTableCellSnippet: tableCell(() => blocks) as never,
        })
        await waitFor(
          () => {
            for (const block of blocks) {
              const viewed = block.view
                ? viewsByBlock.get(block.view.block)
                : undefined
              if (!isReady(block, viewed)) throw new Error('not ready')
            }
          },
          { timeout: 5000 },
        )
        await settle()
        const places: string[] = []
        const run = async (
          start: () => boolean,
          key: ArrowKey,
          times: number,
        ) => {
          start()
          await settle()
          places.push(`start ${pagePlace(blocks)}`)
          for (let step = 0; step < times; step += 1) {
            await press(key)
            places.push(`${key} ${pagePlace(blocks)}`)
          }
        }
        const steps = VIEW_PARITY_STEPS[kind] ?? 40
        await run(
          () => {
            placeInTextAt(above.id, LONG.length - 2)
            return true
          },
          'ArrowRight',
          steps,
        )
        expect(pagePlace(blocks)).toMatch(
          kind === BlockType.Table ? /^1 field 0:/ : /^2 /,
        )
        await run(
          () => {
            placeInTextAt(below.id, 2)
            return true
          },
          'ArrowLeft',
          steps,
        )
        expect(pagePlace(blocks)).toMatch(
          kind === BlockType.Table ? /^1 field 0:/ : /^0 /,
        )
        await run(() => placeInText(above, false), 'ArrowDown', 4)
        await run(() => placeInText(below, true), 'ArrowUp', 4)
        unmount()
        return places
      }

      const base = BLOCKS[kind]()
      const block: PageSectionEntry =
        kind === BlockType.Text
          ? { ...base, value: '<p>ab cd</p>' }
          : kind === BlockType.Heading
            ? { ...base, value: 'Hd' }
            : base
      const fixture: Fixture = {
        name: `view of ${kind}`,
        shows: block,
        create: () => ({
          id: nextBlockId(),
          type: 'view',
          view: { $ref: SOURCE, block: block.id },
        }),
      }
      const plain = await walk(block)
      const viewed = await walk(fixture.create(), fixture.shows)
      if (kind === BlockType.Text || kind === BlockType.Heading) {
        expect(viewed).toContain('ArrowRight 1 before')
        expect(viewed).toContain('ArrowRight 1 after')
        expect(viewed).toContain('ArrowLeft 1 after')
        expect(viewed).toContain('ArrowLeft 1 before')
        const stripEdges = (entries: string[]) =>
          entries.filter(
            (entry) =>
              !entry.endsWith(' 1 before') && !entry.endsWith(' 1 after'),
          )
        const withoutEdges = stripEdges(viewed)
        expect(
          withoutEdges.filter((entry) => entry.startsWith('ArrowDown')),
        ).toEqual(plain.filter((entry) => entry.startsWith('ArrowDown')))
        expect(
          withoutEdges.filter((entry) => entry.startsWith('ArrowUp')),
        ).toEqual(plain.filter((entry) => entry.startsWith('ArrowUp')))
      } else {
        expect(viewed).toEqual(plain)
      }
    },
    120_000,
  )
})

describe('reference picker transforms text and heading picks into views with block carets', () => {
  it('converts a picked text/code-block or heading reference into a view block with undo and omits self-page text blocks', async () => {
    const currentPage = documentId('0190a000-0000-7000-8000-00000000c001')
    const otherPage = documentId('0190a000-0000-7000-8000-00000000c002')
    const codeSectionId = nextBlockId()
    const headingSectionId = nextBlockId()
    const selfTextId = nextBlockId()
    const checklistItemId = nextBlockId()
    const startParagraph: PageSectionEntry = {
      id: nextBlockId(),
      type: 'text',
      value: '<p>Before </p>',
    }
    const sourceBlocks: PageSectionEntry[] = [
      {
        id: headingSectionId,
        type: 'heading',
        level: 2,
        value: 'Shared Heading',
      },
      {
        id: codeSectionId,
        type: 'text',
        value: '<pre><code>const answer = 42</code></pre>',
      },
    ]
    let currentBlocks: PageSectionEntry[] = [startParagraph]
    const onViewBlockAdded = vi.fn()
    const addedAfter = vi.fn()

    const { container, unmount } = render(PageStructureHarness, {
      sections: [startParagraph],
      lists: {},
      viewSources: { [otherPage]: sourceBlocks },
      currentDocumentId: currentPage,
      onViewBlockAdded,
      onAddSectionAfter: addedAfter,
      onBlocks: (next) => {
        currentBlocks = next
      },
      linkOptions: [
        { id: currentPage, title: 'Current Page' },
        { id: otherPage, title: 'Source Page' },
      ],
      loadReferenceTarget: async (id) => {
        if (id === currentPage) {
          return {
            properties: [{ path: 'title', label: 'title', depth: 0, value: 'Current Page', type: 'string' }],
            sections: [
              {
                key: selfTextId,
                label: 'Text',
                blockType: 'text',
                value: 'Own text block',
              },
              {
                key: checklistItemId,
                label: 'Checklist',
                value: 'Own checklist item',
              },
            ],
          }
        }
        return {
          properties: [{ path: 'title', label: 'title', depth: 0, value: 'Source Page', type: 'string' }],
          sections: [
            {
              key: headingSectionId,
              label: 'Heading',
              blockType: 'heading',
              value: 'Shared Heading',
            },
            {
              key: codeSectionId,
              label: 'Text',
              blockType: 'text',
              value: 'const answer = 42',
            },
          ],
        }
      },
    })

    try {
      const para = await waitFor(() => {
        const el = container.querySelector<HTMLElement>(
          `[data-page-section="${startParagraph.id}"] p`,
        )
        if (!el) throw new Error('start paragraph missing')
        return el
      })
      const flow = container.querySelector<HTMLElement>('[data-flow-editor]')
      if (!flow) throw new Error('flow editor missing')
      await userEvent.click(para)
      await userEvent.keyboard('{End} $Current')
      const currentOption = await waitFor(() => {
        const btn = [
          ...document.querySelectorAll<HTMLButtonElement>(
            '.reference-picker-list button',
          ),
        ].find((entry) => entry.textContent?.includes('Current Page'))
        if (!btn) throw new Error('Current Page option missing')
        return btn
      })
      await userEvent.click(currentOption)
      await waitFor(() => {
        expect(document.body.textContent).toContain('Own checklist item')
      })
      expect(document.body.textContent).not.toContain('Own text block')

      const backButton = document.querySelector<HTMLButtonElement>(
        'button[title="Back to documents"]',
      )
      if (!backButton) throw new Error('back button missing')
      await userEvent.click(backButton)
      await userEvent.keyboard(
        '{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}Source',
      )
      const sourceOption = await waitFor(() => {
        const btn = [
          ...document.querySelectorAll<HTMLButtonElement>(
            '.reference-picker-list button',
          ),
        ].find((entry) => entry.textContent?.includes('Source Page'))
        if (!btn) throw new Error('Source Page option missing')
        return btn
      })
      await userEvent.click(sourceOption)
      const codeRow = await waitFor(() => {
        const btn = [
          ...document.querySelectorAll<HTMLButtonElement>(
            '.reference-picker-row',
          ),
        ].find((entry) => entry.textContent?.includes('const answer = 42'))
        if (!btn) throw new Error('code row missing')
        return btn
      })
      expect(codeRow.textContent).toContain('view')
      await userEvent.click(codeRow)

      await waitFor(() => {
        expect(currentBlocks.some((entry) => entry.type === 'view')).toBe(true)
      })
      const createdView = currentBlocks.find((entry) => entry.type === 'view')
      if (!createdView) throw new Error('view block missing')
      expect(createdView.view).toEqual({ $ref: otherPage, block: codeSectionId })
      expect(onViewBlockAdded).toHaveBeenCalledWith(null)
      expect(container.querySelector('[data-doc-ref]')).toBeNull()

      const viewEndCaret = await waitFor(() => {
        const el = container.querySelector<HTMLElement>(
          `[data-block-end="${createdView.id}"]`,
        )
        if (!el) throw new Error('view end caret missing')
        return el
      })
      expect(
        container.querySelector(`[data-block-start="${createdView.id}"]`),
      ).not.toBeNull()
      await waitFor(() => {
        expect(document.activeElement).toBe(viewEndCaret)
      })
      viewEndCaret.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      )
      expect(addedAfter).toHaveBeenCalledWith(createdView.id)

      flow.focus()
      await userEvent.keyboard('{Control>}z{/Control}')
      await waitFor(() => {
        expect(currentBlocks.some((entry) => entry.type === 'view')).toBe(false)
      })
    } finally {
      unmount()
    }
  })
})

