import { render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
import { trySectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { fieldCaretX } from '@/lib/navigation/caretColumn'
import { focusAdjacentPageSection } from '@/lib/navigation/pageSectionFocus'

/*
 * Requirements: arrow navigation between page sections keeps the caret's
 * horizontal position, whether the neighbor is a checklist label, a heading
 * field, or a virtual section inside the shared flow editor. Crossing a
 * boundary must also never leave the flow editor's gap cursor (the black
 * horizontal line) behind.
 */

const checklistId = '0190a000-0000-7000-8000-000000000701'
const headingId = '0190a000-0000-7000-8000-000000000702'
const textId = '0190a000-0000-7000-8000-000000000703'

function section(id: string): PageSectionEntry {
  return {
    id: trySectionId(id) as PageSectionEntry['id'],
    type: 'text',
  }
}

function plainSection(
  id: string,
  options: { text: string; heading?: boolean },
): HTMLElement {
  const wrapper = document.createElement('div')
  wrapper.dataset.pageSection = id
  const content = document.createElement('div')
  content.className = 'page-block-content'
  if (options.heading) {
    const input = document.createElement('input')
    input.className = 'heading-input'
    input.value = options.text
    input.style.cssText = 'font:16px monospace;width:400px;'
    content.append(input)
  } else {
    const editor = document.createElement('div')
    editor.className = 'rich-text-content'
    editor.contentEditable = 'true'
    editor.textContent = options.text
    editor.style.cssText =
      'font:16px monospace;line-height:24px;white-space:pre;width:400px;'
    content.append(editor)
  }
  wrapper.append(content)
  document.body.append(wrapper)
  return wrapper
}

function caretAt(node: Node, offset: number): void {
  const range = document.createRange()
  range.setStart(node, offset)
  range.collapse(true)
  const selection = window.getSelection()
  if (!selection) throw new Error('selection missing')
  selection.removeAllRanges()
  selection.addRange(range)
}

function caretX(): number {
  const range = window.getSelection()?.getRangeAt(0)
  if (!range) throw new Error('caret missing')
  return range.getBoundingClientRect().left
}

function renderFlow() {
  const result = render(RichTextEditor, {
    value: '',
    flowSections: [
      {
        id: headingId,
        type: 'heading',
        level: 2,
        value: 'Flow heading text',
      },
      { id: textId, type: 'text', value: '<p>the first flow section text</p>' },
    ],
    onFlowSectionsChange: () => {},
    onchange: () => {},
  })
  const editor =
    result.container.querySelector<HTMLElement>('[data-flow-editor]')
  if (!editor) throw new Error('flow editor missing')
  return editor
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('page section caret navigation', () => {
  it('keeps the caret column moving into a standalone heading field', () => {
    const source = plainSection(checklistId, {
      text: 'a checklist label with some text',
    })
    plainSection(headingId, {
      text: 'A standalone heading with words',
      heading: true,
    })
    const editor = source.querySelector<HTMLElement>('.rich-text-content')
    const input = document.querySelector<HTMLInputElement>('.heading-input')
    if (!editor || !input) throw new Error('targets missing')

    editor.focus()
    caretAt(editor.firstChild as Text, 14)
    const before = caretX()

    expect(
      focusAdjacentPageSection(
        [section(checklistId), section(headingId)],
        checklistId,
        1,
      ),
    ).toBe(true)

    expect(document.activeElement).toBe(input)
    const offset = input.selectionStart ?? 0
    expect(offset).toBeGreaterThan(2)
    expect(Math.abs((fieldCaretX(input, offset) ?? 0) - before)).toBeLessThan(7)
  })

  it('keeps the caret column moving out of a heading field', () => {
    plainSection(headingId, {
      text: 'A standalone heading with words',
      heading: true,
    })
    const target = plainSection(checklistId, {
      text: 'a checklist label with some text',
    })
    const input = document.querySelector<HTMLInputElement>('.heading-input')
    const editor = target.querySelector<HTMLElement>('.rich-text-content')
    if (!input || !editor) throw new Error('targets missing')

    input.focus()
    input.setSelectionRange(13, 13)
    const before = fieldCaretX(input, 13) ?? 0

    expect(
      focusAdjacentPageSection(
        [section(headingId), section(checklistId)],
        headingId,
        1,
      ),
    ).toBe(true)

    expect(document.activeElement).toBe(editor)
    expect(Math.abs(caretX() - before)).toBeLessThan(7)
  })

  it('keeps the caret column entering a flow heading without a gap cursor', async () => {
    plainSection(checklistId, {
      text: 'a checklist label with some text',
    })
    const flow = renderFlow()
    const checklist = document.querySelector<HTMLElement>(
      `[data-page-section="${checklistId}"] .rich-text-content`,
    )
    if (!checklist) throw new Error('checklist missing')
    await waitFor(() =>
      expect(flow.textContent).toContain('the first flow section text'),
    )

    checklist.focus()
    caretAt(checklist.firstChild as Text, 16)
    const before = caretX()

    expect(
      focusAdjacentPageSection(
        [section(checklistId), section(headingId), section(textId)],
        checklistId,
        1,
      ),
    ).toBe(true)

    await waitFor(() => {
      const selection = window.getSelection()
      expect(selection?.anchorNode?.textContent).toContain('Flow heading text')
    })
    expect(Math.abs(caretX() - before)).toBeLessThan(8)
    expect(flow.querySelector('.ProseMirror-gapcursor')).toBeNull()
    expect(flow.querySelector('.ProseMirror-selectednode')).toBeNull()
  })

  it('keeps the caret column leaving the flow for a checklist label', async () => {
    const flow = renderFlow()
    const target = plainSection(checklistId, {
      text: 'a checklist label with some text',
    })
    const editor = target.querySelector<HTMLElement>('.rich-text-content')
    const textNode = flow.querySelector<HTMLElement>(
      `[data-page-section="${textId}"] p`,
    )?.firstChild
    if (!editor || !textNode) throw new Error('targets missing')
    await waitFor(() => expect(flow.textContent).toContain('Flow heading text'))

    flow.focus()
    caretAt(textNode as Text, 5)
    const before = caretX()

    expect(
      focusAdjacentPageSection(
        [section(headingId), section(textId), section(checklistId)],
        textId,
        1,
      ),
    ).toBe(true)

    expect(document.activeElement).toBe(editor)
    expect(Math.abs(caretX() - before)).toBeLessThan(7)
    expect(flow.querySelector('.ProseMirror-gapcursor')).toBeNull()
  })
})
