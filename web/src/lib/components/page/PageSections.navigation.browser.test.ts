import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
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

describe('PageSections caret moves around a real canvas', () => {
  const before = '0190a000-0000-7000-8000-000000000d01'
  const canvas = '0190a000-0000-7000-8000-000000000d02'
  const after = '0190a000-0000-7000-8000-000000000d03'

  /** A real canvas between two paragraphs, or the page's last block. */
  async function setup(options: { last?: boolean; pageCanWrite?: boolean } = {}) {
    const onAddSectionAfter = vi.fn()
    const { container } = render(PageSectionsHarness, {
      sections: [
        section(before, { type: 'text', value: '<p>before the canvas</p>' }),
        section(canvas, { type: 'canvas', canvas: { objects: [] } }),
        ...(options.last
          ? []
          : [section(after, { type: 'text', value: '<p>after the canvas</p>' })]),
      ],
      newSectionAfterKey: null,
      pageCanWrite: options.pageCanWrite ?? true,
      realCanvas: true,
      onAddSectionAfter,
    })
    // Margins beside the text column, as the app's page has.
    container.style.padding = '40px 30px'
    const surface = await waitFor(() => {
      const found = container.querySelector<HTMLElement>(
        `[data-page-section="${canvas}"] .canvas-surface`,
      )
      if (!found) throw new Error('canvas surface missing')
      return found
    })
    await waitFor(() =>
      expect(
        container.querySelector(`[data-flow-editor] [data-page-section="${before}"] p`),
      ).not.toBeNull(),
    )
    return { container, surface, onAddSectionAfter }
  }

  function caretAfterCanvas(): HTMLElement | null {
    return document.querySelector<HTMLElement>(`[data-block-end="${canvas}"]`)
  }

  /** The text of the section before the caret, inside that section. */
  function textBeforeCaret(id: string): string | null {
    const selection = window.getSelection()
    const paragraph = document.querySelector(
      `[data-flow-editor] [data-page-section="${id}"] p`,
    )
    if (!selection?.anchorNode || !paragraph?.contains(selection.anchorNode)) {
      return null
    }
    const range = document.createRange()
    range.setStart(paragraph, 0)
    range.setEnd(selection.anchorNode, selection.anchorOffset)
    return range.toString()
  }

  // FR-CANVAS-155, FR-SECTION-028
  it('moves the caret right of a canvas, back into it, to the block above, and adds a line on Enter', async () => {
    const { surface, onAddSectionAfter } = await setup()

    surface.focus()
    await userEvent.keyboard('{ArrowRight}')
    await waitFor(() =>
      expect(document.activeElement).toBe(caretAfterCanvas()),
    )
    // From the caret after it, left and up give the canvas the focus again.
    for (const key of ['{ArrowLeft}', '{ArrowUp}']) {
      caretAfterCanvas()?.focus()
      await userEvent.keyboard(key)
      await waitFor(() => expect(document.activeElement, key).toBe(surface))
    }

    // Left is the end of the block above.
    await userEvent.keyboard('{ArrowLeft}')
    await waitFor(() =>
      expect(textBeforeCaret(before)).toBe('before the canvas'),
    )
    expect(document.activeElement).not.toBe(surface)

    // Down from a canvas that is not the last block is the next block.
    surface.focus()
    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() => expect(textBeforeCaret(after)).not.toBeNull())

    // A writer's Enter starts a new line below the canvas.
    surface.focus()
    await userEvent.keyboard('{Enter}')
    expect(onAddSectionAfter).toHaveBeenCalledTimes(1)
    expect(onAddSectionAfter).toHaveBeenLastCalledWith(canvas)
  })

  // FR-CANVAS-155, FR-SECTION-029
  it('stops after a canvas that is the last block of the page', async () => {
    const { surface } = await setup({ last: true })
    surface.focus()
    await userEvent.keyboard('{ArrowDown}')
    await waitFor(() =>
      expect(document.activeElement).toBe(caretAfterCanvas()),
    )
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() => expect(document.activeElement).toBe(surface))
  })

  // FR-CANVAS-155
  it('moves a reader with the arrows but adds nothing on Enter', async () => {
    const { surface, onAddSectionAfter } = await setup({ pageCanWrite: false })
    expect(caretAfterCanvas()).toBeNull()
    surface.focus()
    // A reader has no caret after the block: the canvas keeps the focus.
    await userEvent.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(surface)
    await userEvent.keyboard('{Enter}')
    expect(onAddSectionAfter).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(surface)
  })

  // FR-CANVAS-155, FR-SECTION-083
  it('puts the caret after a real canvas from a press in the right margin', async () => {
    const { container } = await setup()
    const block = container.querySelector<HTMLElement>(
      `[data-page-section="${canvas}"]`,
    )
    if (!block) throw new Error('canvas block missing')
    const right = container.getBoundingClientRect().right - 10
    const box = block.getBoundingClientRect()
    expect(box.height).toBeGreaterThan(0)
    expect(box.right).toBeLessThan(right)
    const frame = container.getBoundingClientRect()
    await userEvent.pointer([
      {
        target: container,
        coords: {
          x: right - frame.left,
          y: box.top + box.height / 2 - frame.top,
        },
        keys: '[MouseLeft]',
      },
    ])
    await waitFor(() =>
      expect(document.activeElement).toBe(caretAfterCanvas()),
    )
    const widget = block.closest('[data-section-widget-frame]')
    expect(widget).not.toBeNull()
    // FR-SECTION-097: no text caret is left in the canvas; the only
    // selection is the browser's caret inside the caret position.
    const selection = window.getSelection()
    expect(selection?.isCollapsed).toBe(true)
    expect(caretAfterCanvas()?.contains(selection?.anchorNode ?? null)).toBe(
      true,
    )
  })
})
