// FR-AUTO-258, FR-AUTO-259: Single continuous ProseMirror rich-text template
// editor with inline atomic `#Reference` chips, IME-safe `#` autocomplete over
// plugged inputs (or inline pills), live chip label updates on rename,
// Backspace/Delete + button chip removal, legacy ref/expr compatibility, and
// read-only mode.
import { TextSelection } from '@tiptap/pm/state'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import {
  createEmptyFlowGraph,
  type DataPill,
  type TemplateSegment,
} from '@/lib/models/automations/flowGraph'
import TemplatePillInput, {
  normalizeTemplateSegments,
  type TemplateInputItem,
} from './TemplatePillInput.svelte'
import { templateRichEditorFor } from './templateRichEditor'

const DOC = '0190a000-0000-7000-8000-000000000001'
const PROP_STATUS = '0190a000-0000-7000-8000-000000000010'
const PROP_TITLE = '0190a000-0000-7000-8000-000000000011'

const VALUES: ExpressionValues = {
  values: [
    {
      key: 'status',
      name: 'Status',
      path: ['Properties'],
      type: 'string',
      node: 'value',
      attrs: { doc: DOC, property: PROP_STATUS },
    },
    {
      key: 'title',
      name: 'Title',
      path: ['Properties'],
      type: 'string',
      node: 'value',
      attrs: { doc: DOC, property: PROP_TITLE },
    },
  ],
  columns: [],
  variables: [],
}

const GRAPH = createEmptyFlowGraph('tpl-test', 'rules')

const SAMPLE_INPUTS: TemplateInputItem[] = [
  {
    id: 'i1',
    key: 'status',
    type: { type: 'string' },
    wired: true,
    sourceLabel: '#Status',
  },
  {
    id: 'i2',
    key: 'count',
    type: { type: 'integer' },
    wired: true,
    sourceLabel: '#Count',
  },
]

const SAMPLE_PILLS: DataPill[] = [
  {
    id: 'pill-status',
    label: '#Status',
    detail: 'Properties',
    typeLabel: 'string',
    type: { type: 'string' },
    group: 'page',
    ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
  },
  {
    id: 'pill-title',
    label: '#Title',
    detail: 'Properties',
    typeLabel: 'string',
    type: { type: 'string' },
    group: 'page',
    ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TITLE } },
  },
]

async function typeInto(textbox: HTMLElement, text: string): Promise<void> {
  const ed = templateRichEditorFor(textbox)
  if (!ed) throw new Error('expected mounted TemplateRichEditor on textbox')
  const { state, dispatch } = ed.view
  dispatch(state.tr.insertText(text, state.selection.from, state.selection.to))
  await tick()
}

function composingEnter(opts: {
  isComposing?: boolean
  keyCode?: number
}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  })
  for (const [k, v] of Object.entries(opts)) {
    Object.defineProperty(event, k, { value: v })
  }
  return event
}

afterEach(() => {
  cleanup()
})

describe('TemplatePillInput rich-text #Reference editor (FR-AUTO-258, FR-AUTO-259)', () => {
  it('renders a single continuous ProseMirror textbox (no split text <input> boxes or <select>) with above-editor hint', async () => {
    const onchange = vi.fn()
    const { container } = render(TemplatePillInput, {
      props: {
        segments: [{ kind: 'text', text: 'Hello ' }],
        inputs: [],
        values: VALUES,
        graph: GRAPH,
        ariaLabel: 'Text template',
        onchange,
      },
    })

    // Zero split <input type="text"> elements and zero <select> dropdowns
    expect(container.querySelectorAll('input[type="text"]')).toHaveLength(0)
    expect(container.querySelectorAll('select')).toHaveLength(0)

    const textbox = screen.getByRole('textbox', { name: 'Text template' })
    expect(textbox).toHaveAttribute('aria-multiline', 'true')
    expect(textbox).toHaveAttribute('contenteditable', 'true')

    // Hint sits above the editor and is linked via aria-describedby
    const hintId = textbox.getAttribute('aria-describedby')
    expect(hintId).toBeTruthy()
    const hint = hintId ? document.getElementById(hintId) : null
    expect(hint?.textContent).toContain('+ Drop input')
    expect(
      Boolean(
        hint &&
          hint.compareDocumentPosition(textbox) &
            Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true)

    // Typing `#` with zero inputs shows a helpful empty state instead of failing
    await typeInto(textbox, '#')
    const listbox = screen.getByRole('listbox', {
      name: 'Insert reference into Text template',
    })
    expect(listbox.textContent).toContain('No attached inputs yet')
  })

  it('opens # autocomplete over plugged inputs, filters as you type, respects Arrow/Enter/Tab/Escape & IME guard, and emits TemplateSegment[]', async () => {
    const onchange = vi.fn()
    render(TemplatePillInput, {
      props: {
        segments: [{ kind: 'text', text: '' }],
        inputs: SAMPLE_INPUTS,
        values: VALUES,
        graph: GRAPH,
        ariaLabel: 'Text template',
        onchange,
      },
    })

    const textbox = screen.getByRole('textbox', { name: 'Text template' })
    await typeInto(textbox, 'Status: #')

    const listbox = screen.getByRole('listbox', {
      name: 'Insert reference into Text template',
    })
    const opts = within(listbox).getAllByRole('option')
    expect(opts).toHaveLength(2)
    expect(opts[0]).toHaveAttribute('aria-selected', 'true')
    expect(opts[0].textContent).toContain('#status')
    expect(opts[1].textContent).toContain('#count')

    // IME composition Enter (isComposing / Safari keyCode 229) MUST NOT prematurely pick an option
    textbox.dispatchEvent(composingEnter({ isComposing: true }))
    await tick()
    expect(
      screen.getByRole('listbox', {
        name: 'Insert reference into Text template',
      }),
    ).toBeInTheDocument()
    textbox.dispatchEvent(composingEnter({ keyCode: 229 }))
    await tick()
    expect(
      screen.getByRole('listbox', {
        name: 'Insert reference into Text template',
      }),
    ).toBeInTheDocument()

    // ArrowDown moves highlight to #count, then Enter inserts { kind: 'input', inputId: 'i2' }
    await fireEvent.keyDown(textbox, { key: 'ArrowDown' })
    expect(opts[1]).toHaveAttribute('aria-selected', 'true')
    await fireEvent.keyDown(textbox, { key: 'Enter' })
    await tick()

    expect(
      screen.queryByRole('listbox', {
        name: 'Insert reference into Text template',
      }),
    ).toBeNull()
    expect(onchange).toHaveBeenLastCalledWith([
      { kind: 'text', text: 'Status: ' },
      { kind: 'input', inputId: 'i2' },
      { kind: 'text', text: '' },
    ])

    // Filter-as-you-type `#st` + Tab inserts #status
    await typeInto(textbox, ' (#st')
    const filteredListbox = screen.getByRole('listbox', {
      name: 'Insert reference into Text template',
    })
    const filteredOpts = within(filteredListbox).getAllByRole('option')
    expect(filteredOpts).toHaveLength(1)
    expect(filteredOpts[0].textContent).toContain('#status')
    await fireEvent.keyDown(textbox, { key: 'Tab' })
    await tick()

    expect(onchange).toHaveBeenLastCalledWith([
      { kind: 'text', text: 'Status: ' },
      { kind: 'input', inputId: 'i2' },
      { kind: 'text', text: ' (' },
      { kind: 'input', inputId: 'i1' },
      { kind: 'text', text: '' },
    ])

    // Escape closes the `#` popover without inserting a chip
    await typeInto(textbox, ' #')
    expect(
      screen.getByRole('listbox', {
        name: 'Insert reference into Text template',
      }),
    ).toBeInTheDocument()
    await fireEvent.keyDown(textbox, { key: 'Escape' })
    await tick()
    expect(
      screen.queryByRole('listbox', {
        name: 'Insert reference into Text template',
      }),
    ).toBeNull()
  })

  it('supports quick-insert chips, live chip label updates on rename, chip × removal, and Backspace chip removal', async () => {
    let currentSegments: TemplateSegment[] = [{ kind: 'text', text: 'Hi ' }]
    const onchange = vi.fn((next: TemplateSegment[]) => {
      currentSegments = next
    })
    const { rerender } = render(TemplatePillInput, {
      props: {
        segments: currentSegments,
        inputs: SAMPLE_INPUTS,
        values: VALUES,
        graph: GRAPH,
        ariaLabel: 'Text template',
        onchange,
      },
    })

    const textbox = screen.getByRole('textbox', { name: 'Text template' })
    const ed = templateRichEditorFor(textbox)
    if (!ed) throw new Error('expected editor')
    // Move caret to end of "Hi "
    const endPos = ed.view.state.doc.content.size - 1
    ed.view.dispatch(
      ed.view.state.tr.setSelection(
        TextSelection.create(ed.view.state.doc, endPos),
      ),
    )
    // Click quick-insert chip `#status`
    const quickStatus = screen.getByRole('button', { name: /#status/ })
    await fireEvent.click(quickStatus)
    await tick()
    expect(
      currentSegments.some((s) => s.kind === 'input' && s.inputId === 'i1'),
    ).toBe(true)

    // Live rename `status` -> `phase` updates rendered chip text & aria-label in place
    await rerender({
      segments: currentSegments,
      inputs: [
        { ...SAMPLE_INPUTS[0], key: 'phase' },
        { ...SAMPLE_INPUTS[1], wired: false },
      ],
      values: VALUES,
      graph: GRAPH,
      ariaLabel: 'Text template',
      onchange,
    })
    await tick()
    const removePhaseBtn = screen.getByRole('button', {
      name: 'Remove #phase',
    })
    expect(removePhaseBtn).toBeInTheDocument()

    // Clicking chip `×` removes it cleanly
    await fireEvent.click(removePhaseBtn)
    await tick()
    expect(screen.queryByRole('button', { name: 'Remove #phase' })).toBeNull()
    expect(
      currentSegments.some((s) => s.kind === 'input' && s.inputId === 'i1'),
    ).toBe(false)

    // Unwired input chip renders `.is-missing`, and Backspace removes chip immediately after caret
    await fireEvent.click(screen.getByRole('button', { name: /#count/ }))
    await tick()
    const missingChip = textbox.querySelector('.flow-template-chip.is-missing')
    expect(missingChip).not.toBeNull()
    expect(missingChip?.textContent).toContain('#count')

    await fireEvent.keyDown(textbox, { key: 'Backspace' })
    await tick()
    expect(textbox.querySelector('.flow-template-chip')).toBeNull()
    expect(endPos).toBeGreaterThan(0)
  })

  it('renders legacy { kind: "ref" } and { kind: "expr" } chips, supports inline pills mode, and enforces disabled read-only mode', async () => {
    const onchange = vi.fn()
    const legacySegments: TemplateSegment[] = normalizeTemplateSegments([
      { kind: 'text', text: 'State: ' },
      {
        kind: 'ref',
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
      },
      { kind: 'text', text: ' / ' },
      { kind: 'expr', xml: '<expression v="1">1 + 1</expression>' },
    ])

    const { rerender } = render(TemplatePillInput, {
      props: {
        segments: legacySegments,
        values: VALUES,
        graph: GRAPH,
        pills: SAMPLE_PILLS,
        ariaLabel: 'Inline template',
        onchange,
      },
    })

    const textbox = screen.getByRole('textbox', { name: 'Inline template' })
    expect(screen.getByRole('button', { name: 'Remove #Status' })).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: `Remove $\u007bexpression\u007d` }),
    ).toBeInTheDocument()

    // Inline `pills` mode (no `inputs` prop): typing `#ti` suggests `#Title` and click inserts `{ kind: 'ref' }`
    const ed = templateRichEditorFor(textbox)
    if (!ed) throw new Error('expected editor')
    const endPos = ed.view.state.doc.content.size - 1
    ed.view.dispatch(
      ed.view.state.tr.setSelection(
        TextSelection.create(ed.view.state.doc, endPos),
      ),
    )
    await typeInto(textbox, ' #ti')
    const opt = screen.getByRole('option', { name: /#Title/ })
    await fireEvent.click(opt)
    await tick()
    const emitted = onchange.mock.calls.at(-1)?.[0] as TemplateSegment[]
    expect(emitted).toEqual(
      expect.arrayContaining([
        {
          kind: 'ref',
          ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TITLE } },
        },
        { kind: 'expr', xml: '<expression v="1">1 + 1</expression>' },
      ]),
    )

    // Disabled mode sets contenteditable=false, aria-readonly=true, and hides chip remove buttons
    await rerender({
      segments: emitted,
      values: VALUES,
      graph: GRAPH,
      pills: SAMPLE_PILLS,
      ariaLabel: 'Inline template',
      disabled: true,
      onchange,
    })
    await tick()
    expect(textbox).toHaveAttribute('aria-readonly', 'true')
    expect(textbox).toHaveAttribute('contenteditable', 'false')
    expect(screen.queryByRole('button', { name: 'Remove #Status' })).toBeNull()
  })
})
