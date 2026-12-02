import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import type { ChecklistItemState } from '@/lib/models/checklist'
import { documentId, trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

/*
 * Requirements: arrow keys move through the page one section at a time, in
 * both directions, across every section boundary. The caret column follows the
 * move instead of snapping to the start of the next entry, and crossing a flow
 * boundary never leaves the editor's gap cursor (the black horizontal line).
 */

const textA = '0190a000-0000-7000-8000-000000000801'
const headingB = '0190a000-0000-7000-8000-000000000802'
const checklist = '0190a000-0000-7000-8000-000000000803'
const headingC = '0190a000-0000-7000-8000-000000000804'
const textD = '0190a000-0000-7000-8000-000000000805'
const firstItem = '0190a000-0000-7000-8000-000000000901'
const secondItem = '0190a000-0000-7000-8000-000000000902'

function section(
  id: string,
  entry: Omit<PageSectionEntry, 'id'>,
): PageSectionEntry {
  return { id: trySectionId(id) as PageSectionEntry['id'], ...entry }
}

const sections: PageSectionEntry[] = [
  section(textA, {
    type: 'text',
    value: '<p>alpha beta gamma delta</p>',
  }),
  section(headingB, {
    type: 'heading',
    level: 2,
    value: 'Neighbor heading text',
  }),
  section(checklist, { type: 'checklist' }),
  section(headingC, {
    type: 'heading',
    level: 2,
    value: 'Another heading line',
  }),
  section(textD, {
    type: 'text',
    value: '<p>tail text after the heading</p>',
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
  item('checklist:0', firstItem, 'first checklist label with words'),
  item('checklist:1', secondItem, 'second checklist entry with words'),
]

interface CaretPosition {
  sectionId: string | null
  checklistTarget: string | null
  x: number | null
}

function caretPosition(): CaretPosition {
  const selection = window.getSelection()
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null
  const node = selection?.anchorNode
  const element = node instanceof Element ? node : (node?.parentElement ?? null)
  return {
    sectionId:
      element?.closest<HTMLElement>('[data-page-section]')?.dataset
        .pageSection ?? null,
    checklistTarget:
      element?.closest<HTMLElement>('.check-row')?.dataset.checklistTarget ??
      null,
    x: range?.getBoundingClientRect().left ?? null,
  }
}

describe('PageSections arrow navigation', () => {
  // FR-EDITOR-007, FR-EDITOR-009
  it('moves one section per arrow press and keeps the caret column', async () => {
    render(PageSectionsHarness, {
      sections,
      newSectionAfterKey: null,
      checklistItems: items,
      checklistSupported: true,
    })

    // One page root holds every section; the checklist is an opaque widget.
    const flows = await waitFor(() => {
      const editors = [
        ...document.querySelectorAll<HTMLElement>('[data-flow-editor]'),
      ]
      if (editors.length !== 1) throw new Error('flow editors missing')
      return editors
    })
    await waitFor(() => {
      expect(document.querySelectorAll('.check-row').length).toBe(2)
      expect(
        document.querySelectorAll('.check-row .rich-text-content'),
      ).toHaveLength(2)
    })

    const firstFlow = flows[0]
    if (!firstFlow) throw new Error('first flow missing')
    const firstSection = firstFlow.querySelector<HTMLElement>(
      `[data-page-section="${textA}"]`,
    )
    if (!firstSection) throw new Error('first section missing')
    const flowRect = firstFlow.getBoundingClientRect()
    const sectionRect = firstSection.getBoundingClientRect()
    await userEvent.pointer([
      {
        target: firstFlow,
        coords: {
          x: sectionRect.left - flowRect.left + 90,
          y: sectionRect.top - flowRect.top + 12,
        },
        keys: '[MouseLeft]',
      },
    ])

    const start = caretPosition()
    expect(start.sectionId).toBe(textA)
    expect(start.x).not.toBeNull()
    const column = start.x ?? 0
    expect(column).toBeGreaterThan(sectionRect.left + 40)

    const steps: Array<{
      press: 'ArrowDown' | 'ArrowUp'
      sectionId: string
      checklistTarget?: string
      lane: string
    }> = [
      { press: 'ArrowDown', sectionId: headingB, lane: 'text to heading' },
      {
        press: 'ArrowDown',
        sectionId: checklist,
        checklistTarget: firstItem,
        lane: 'heading to checklist',
      },
      {
        press: 'ArrowDown',
        sectionId: checklist,
        checklistTarget: secondItem,
        lane: 'checklist to checklist',
      },
      {
        press: 'ArrowDown',
        sectionId: headingC,
        lane: 'checklist to heading',
      },
      { press: 'ArrowDown', sectionId: textD, lane: 'heading to text' },
      { press: 'ArrowUp', sectionId: headingC, lane: 'text to heading' },
      {
        press: 'ArrowUp',
        sectionId: checklist,
        checklistTarget: secondItem,
        lane: 'heading to checklist',
      },
      {
        press: 'ArrowUp',
        sectionId: checklist,
        checklistTarget: firstItem,
        lane: 'checklist to checklist',
      },
      { press: 'ArrowUp', sectionId: headingB, lane: 'checklist to heading' },
      { press: 'ArrowUp', sectionId: textA, lane: 'heading to text' },
    ]

    for (const step of steps) {
      await userEvent.keyboard(
        step.press === 'ArrowDown' ? '{ArrowDown}' : '{ArrowUp}',
      )
      await waitFor(() => {
        const position = caretPosition()
        expect(position.sectionId, step.lane).toBe(step.sectionId)
        if (step.checklistTarget) {
          expect(position.checklistTarget, step.lane).toBe(step.checklistTarget)
        }
      })
      const position = caretPosition()
      expect(position.x, step.lane).not.toBeNull()
      expect(Math.abs((position.x ?? 0) - column), step.lane).toBeLessThan(14)
      expect(document.querySelector('.ProseMirror-gapcursor')).toBeNull()
      expect(document.querySelector('.ProseMirror-selectednode')).toBeNull()
    }

    expect(caretPosition().sectionId).toBe(textA)
  })

  it('does not create a gap cursor when clicking between a flow and a checklist', async () => {
    render(PageSectionsHarness, {
      sections,
      newSectionAfterKey: null,
      checklistItems: items,
      checklistSupported: true,
    })

    const flows = await waitFor(() => {
      const editors = [
        ...document.querySelectorAll<HTMLElement>('[data-flow-editor]'),
      ]
      if (editors.length !== 1) throw new Error('flow editors missing')
      return editors
    })
    await waitFor(() =>
      expect(document.querySelectorAll('.check-row')).toHaveLength(2),
    )

    const flow = flows[0]
    const lastSection = flow?.querySelector<HTMLElement>(
      `[data-section-id="${headingB}"]`,
    )
    const checklistBlock = document.querySelector<HTMLElement>(
      `[data-page-section="${checklist}"]`,
    )
    if (!flow || !lastSection || !checklistBlock) {
      throw new Error('boundary missing')
    }
    const lastRect = lastSection.getBoundingClientRect()
    const checklistRect = checklistBlock.getBoundingClientRect()
    expect(checklistRect.top).toBeGreaterThan(lastRect.bottom)

    const x = lastRect.left + 40
    // Blank space below the last heading but still inside the flow editor.
    // The gap cursor used to appear on mousedown, before the mouse came up.
    await userEvent.pointer([
      {
        target: document.body,
        coords: { x, y: lastRect.bottom - 1 },
        keys: '[MouseLeft>]',
      },
    ])
    await waitFor(() =>
      expect(document.querySelector('.ProseMirror-gapcursor')).toBeNull(),
    )
    await userEvent.pointer([{ keys: '[/MouseLeft]' }])
    expect(caretPosition().sectionId).toBe(headingB)

    // The visible gap between the flow run and the checklist. A click here
    // belongs to the nearest flow edge; it must not fall into the widget's
    // first entry or the next section.
    await userEvent.pointer([
      {
        target: document.body,
        coords: { x, y: (lastRect.bottom + checklistRect.top) / 2 },
        keys: '[MouseLeft]',
      },
    ])
    await waitFor(() =>
      expect(document.querySelector('.ProseMirror-gapcursor')).toBeNull(),
    )
    expect(document.querySelector('.ProseMirror-selectednode')).toBeNull()
    expect(caretPosition()).toMatchObject({
      sectionId: headingB,
      checklistTarget: null,
    })
  })
})

describe('PageSections caret after a canvas or an image', () => {
  const textBefore = '0190a000-0000-7000-8000-000000000c01'
  const canvas = '0190a000-0000-7000-8000-000000000c02'
  const afterCanvas = '0190a000-0000-7000-8000-000000000c03'
  const image = '0190a000-0000-7000-8000-000000000c04'
  const afterImage = '0190a000-0000-7000-8000-000000000c05'

  /** A text block after a canvas and one after an image. */
  function setup(after: { canvas: string; image: string }) {
    const onRemoveEmptyTextSection = vi.fn()
    const { container } = render(PageSectionsHarness, {
      sections: [
        section(textBefore, { type: 'text', value: '<p>before the blocks</p>' }),
        section(canvas, { type: 'canvas', canvas: { objects: [] } }),
        section(afterCanvas, { type: 'text', value: after.canvas }),
        section(image, {
          type: 'image',
          image: {
            blob: documentId('0190a000-0000-7000-8000-000000000c11'),
            alt: 'Plan',
            width: 200,
            height: 100,
          },
        }),
        section(afterImage, { type: 'text', value: after.image }),
      ],
      newSectionAfterKey: null,
      onRemoveEmptyTextSection,
    })
    return { container, onRemoveEmptyTextSection }
  }

  async function paragraphOf(
    container: HTMLElement,
    id: string,
  ): Promise<HTMLElement> {
    return waitFor(() => {
      const found = container.querySelector<HTMLElement>(
        `[data-flow-editor] [data-page-section="${id}"] p`,
      )
      if (!found) throw new Error(`paragraph of ${id} missing`)
      return found
    })
  }

  function caretAfter(id: string): HTMLElement {
    const found = document.querySelector<HTMLElement>(
      `[data-block-end="${id}"]`,
    )
    if (!found) throw new Error(`caret after ${id} missing`)
    return found
  }

  // FR-SECTION-026
  it('steps from the start of the text after a canvas or an image to the caret after it', async () => {
    const { container } = setup({
      canvas: '<p>after the canvas</p>',
      image: '<p>after the image</p>',
    })
    for (const [block, text, words] of [
      [canvas, afterCanvas, 'after the canvas'],
      [image, afterImage, 'after the image'],
    ] as const) {
      const line = await paragraphOf(container, text)
      for (const key of ['{ArrowLeft}', '{Backspace}']) {
        await userEvent.click(line)
        await userEvent.keyboard('{Home}')
        await userEvent.keyboard(key)
        await waitFor(() =>
          expect(document.activeElement, `${key} after ${block}`).toBe(
            caretAfter(block),
          ),
        )
        // The key moved the caret and changed no text.
        expect(line.textContent).toBe(words)
      }
    }
  })

  // FR-SECTION-027
  it('removes an empty text block after a canvas or an image and puts the caret after the block', async () => {
    const { container, onRemoveEmptyTextSection } = setup({
      canvas: '',
      image: '',
    })
    for (const [block, text] of [
      [canvas, afterCanvas],
      [image, afterImage],
    ] as const) {
      await userEvent.click(await paragraphOf(container, text))
      await userEvent.keyboard('{Backspace}')
      await waitFor(() =>
        expect(onRemoveEmptyTextSection).toHaveBeenLastCalledWith(text),
      )
      expect(document.activeElement).toBe(caretAfter(block))
    }
  })
})
