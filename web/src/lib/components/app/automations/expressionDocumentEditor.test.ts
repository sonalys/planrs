// DR-0074 decision 7 (package E3): the field's editor on documents. One
// check of the core a change; the canonical document replacing the field's
// in the same undo step; problems drawn where they come from (FR-AUTO-210):
// a node whole, the characters of text, the whole field for a limit, the
// field's end for what is missing there.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { undo } from '@tiptap/pm/history'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import * as wasm from '@/lib/api/wasm'
import type { ExpressionContext, ExpressionPmNode } from '@/lib/api/wasm'
import {
  COMPOSE_END_MS,
  createExpressionDocumentEditor,
  type ExpressionDocumentEditor,
} from './expressionDocumentEditor'
import { NO_NAMES } from '@/lib/models/automations/expressionSchema'

vi.mock('@/lib/api/wasm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/wasm')>()
  return { ...actual, checkExpressionDoc: vi.fn(actual.checkExpressionDoc) }
})

const DOC = '0190a000-0000-7000-8000-00000000d0c1'
const STATUS = '0190a000-0000-7000-8000-00000000a001'
const NAME = `v_${DOC.replaceAll('-', '_')}_prop_${STATUS.replaceAll('-', '_')}`
const VALUE: ExpressionPmNode = {
  type: 'value',
  attrs: { block: null, column: null, doc: DOC, field: null, of: null, property: STATUS, row: null },
}

const text = (value: string): ExpressionPmNode => ({ type: 'text', text: value })
const paragraph = (...content: ExpressionPmNode[]): ExpressionPmNode => ({
  type: 'doc',
  content: [content.length ? { type: 'paragraph', content } : { type: 'paragraph' }],
})
const template = (...content: ExpressionPmNode[]): ExpressionPmNode => ({
  type: 'doc',
  content: [{ type: 'template', content }],
})

let context: ExpressionContext
let field: ExpressionDocumentEditor | null = null
let refused: string[] = []

function mount(doc: ExpressionPmNode, onChange = (): void => {}): ExpressionDocumentEditor {
  const element = document.createElement('div')
  document.body.append(element)
  field = createExpressionDocumentEditor({
    element,
    doc,
    context: () => context,
    names: () => NO_NAMES,
    onChange,
    onSelect: () => {},
    onKeyDown: () => false,
    onBlur: () => {},
    onRefused: (message) => refused.push(message),
  })
  return field
}

/** A paste of `data` (type to text) into the field, as the view hands it. */
function paste(editor: ExpressionDocumentEditor, data: Record<string, string>): void {
  const { view } = editor.editor
  const event = {
    clipboardData: { getData: (type: string) => data[type] ?? '' },
    preventDefault: () => {},
  } as unknown as ClipboardEvent
  // As the view pastes: the HTML read by the schema, handed to the
  // field's `handlePaste` first.
  if (data['text/html']) view.pasteHTML(data['text/html'], event)
  else view.pasteText(data['text/plain'] ?? '', event)
}

beforeAll(async () => {
  await wasm.initWasm()
})

afterEach(() => {
  field?.destroy()
  field = null
  document.body.innerHTML = ''
  vi.mocked(wasm.checkExpressionDoc).mockClear()
  refused = []
  context = { env: { [NAME]: { type: 'string' } }, expected: null, item: '', labels: {} }
})

context = { env: { [NAME]: { type: 'string' } }, expected: null, item: '', labels: {} }

describe('the expression field on documents (DR-0074 E3)', () => {
  it('checks once a change, and gives the stored XML', () => {
    const changes: string[] = []
    const editor = mount(paragraph(VALUE, text(' == "a"')), () => {
      changes.push(editor.findings().xml ?? '')
    })
    vi.mocked(wasm.checkExpressionDoc).mockClear()
    const { view } = editor.editor
    view.dispatch(view.state.tr.insertText('b', 8))
    expect(wasm.checkExpressionDoc).toHaveBeenCalledTimes(1)
    expect(changes).toEqual([
      `<expression v="1"><value doc="${DOC}" property="${STATUS}"/> == &quot;ab&quot;</expression>`,
    ])
    // The caret moving checks nothing.
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)))
    expect(wasm.checkExpressionDoc).toHaveBeenCalledTimes(1)
  })

  it('replaces the document with the canonical one in the same undo step', () => {
    const editor = mount(template(text('a')))
    const { view } = editor.editor
    const { schema } = view.state
    // A `code` holding one value is that value (decision 2).
    const code = schema.nodes.code.create(null, schema.nodeFromJSON(VALUE))
    vi.mocked(wasm.checkExpressionDoc).mockClear()
    view.dispatch(view.state.tr.insert(2, code))
    expect(wasm.checkExpressionDoc).toHaveBeenCalledTimes(1)
    expect(editor.doc()).toEqual(template(text('a'), VALUE))
    expect(editor.findings().check?.canonical).toBeNull()
    undo(view.state, view.dispatch)
    expect(editor.doc()).toEqual(template(text('a')))
  })

  it('maps the caret and a range through the canonical document (P3a)', () => {
    const editor = mount(template(text('xy')))
    const { view } = editor.editor
    const { schema } = view.state
    const code = schema.nodes.code.create(null, schema.nodeFromJSON(VALUE))
    // The code (1–4) before "xy" (4–6), "xy" selected: the canonical value
    // is one position, and "xy" (2–4) is selected still.
    const tr = view.state.tr.insert(1, code)
    view.dispatch(tr.setSelection(TextSelection.create(tr.doc, 4, 6)))
    expect(editor.doc()).toEqual(template(VALUE, text('xy')))
    expect(view.state.selection).toMatchObject({ from: 2, to: 4 })
    // A caret after a code the canonical document makes a value is after the value.
    const again = view.state.tr.insert(4, code)
    view.dispatch(again.setSelection(TextSelection.create(again.doc, 7)))
    expect(editor.doc()).toEqual(template(VALUE, text('xy'), VALUE))
    expect(view.state.selection.head).toBe(5)
  })

  it('marks a problem on a node whole and on the characters of text (FR-AUTO-210)', () => {
    context = { ...context, expected: { type: 'integer' } }
    const editor = mount(paragraph(VALUE, text(' * 2')))
    // 1–6: the node and " * 2".
    expect(editor.findings().diagnostics).toMatchObject([{ from: 1, to: 6, severity: 'error' }])
    const root = editor.editor.view.dom
    const chip = root.querySelector('[data-expression="value"]')
    expect(chip?.classList.contains('expression-mark-error')).toBe(true)
    const marked = [...root.querySelectorAll('span.expression-mark-error:not([data-expression])')]
    expect(marked.map((span) => span.textContent).join('')).toBe(' * 2')
  })

  it('marks what is missing at the end, and a limit on the whole field', () => {
    const editor = mount(paragraph(text('1 +')))
    expect(editor.findings().diagnostics).toMatchObject([{ from: 4, to: 4 }])
    const end = editor.editor.view.dom.querySelector('.expression-end-mark')
    expect(end?.getAttribute('aria-hidden')).toBe('true')
    editor.destroy()
    const many = Array.from({ length: 65 }, (_, index) => (index ? [text('+'), VALUE] : [VALUE])).flat()
    const over = mount(paragraph(...many))
    expect(over.findings().diagnostics).toMatchObject([{ from: 0, to: 0 }])
    expect(over.findings().check?.values).toEqual([])
    expect(over.editor.view.dom.classList.contains('expression-whole-error')).toBe(true)
    expect(over.editor.view.dom.querySelector('.expression-mark')).toBeNull()
  })

  it('shows a document set from outside without a change or an undo step', () => {
    const changed = vi.fn()
    const editor = mount(paragraph(text('1')), changed)
    editor.setDoc(paragraph(text('2')))
    expect(editor.doc()).toEqual(paragraph(text('2')))
    expect(changed).not.toHaveBeenCalled()
    expect(undo(editor.editor.view.state)).toBe(false)
  })

  describe('a text value never becomes code, nor the reverse (P3a)', () => {
    const ITEM: ExpressionPmNode = { type: 'item', attrs: { column: null, field: 'checked', of: null } }

    it('keeps a template on Backspace at its start, empty or holding only chips', () => {
      for (const doc of [template(), template(VALUE, ITEM)]) {
        const editor = mount(doc)
        const { view } = editor.editor
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)))
        editor.editor.commands.keyboardShortcut('Backspace')
        expect(editor.doc().content?.[0]?.type).toBe('template')
        editor.destroy()
      }
    })

    it('keeps the kind when everything is selected and deleted, typed over, or pasted over', () => {
      const routes: ((editor: ExpressionDocumentEditor) => void)[] = [
        (editor) => editor.editor.commands.keyboardShortcut('Backspace'),
        (editor) => {
          const { view } = editor.editor
          const { from, to } = view.state.selection
          const taken = view.someProp('handleTextInput', (handle) =>
            handle(view, from, to, 'x', () => view.state.tr.insertText('x', from, to)),
          )
          if (!taken) view.dispatch(view.state.tr.insertText('x', from, to))
        },
        (editor) => paste(editor, { 'text/plain': `${NAME} + "x"` }),
      ]
      for (const route of routes) {
        for (const doc of [template(text('a '), VALUE), paragraph(text('1 + '), VALUE)]) {
          const editor = mount(doc)
          editor.editor.commands.selectAll()
          route(editor)
          expect(editor.doc().content?.[0]?.type).toBe(doc.content?.[0]?.type)
          editor.destroy()
        }
      }
      // Pasted over a text value: its text as it is, not code.
      const editor = mount(template(text('a')))
      editor.editor.commands.selectAll()
      paste(editor, { 'text/plain': `${NAME} + "x"` })
      expect(editor.doc()).toEqual(template(text(`${NAME} + "x"`)))
    })

    it('shows a document of the other kind only in a new editor', () => {
      const editor = mount(template(text('a')))
      expect(editor.setDoc(paragraph(text('1')))).toBe(false)
      expect(editor.doc()).toEqual(template(text('a')))
      expect(editor.setDoc(template(text('b')))).toBe(true)
      expect(editor.doc()).toEqual(template(text('b')))
    })
  })

  it('keeps typing when the core throws on a context it cannot read (P3a)', () => {
    // Labels over the core's limit: each call of the core throws.
    context = { ...context, labels: { [NAME]: 'x'.repeat(300 * 1024) } }
    expect(() => wasm.checkExpressionDoc(paragraph(text('1')), context)).toThrow()
    const changes: (string | null)[] = []
    const editor = mount(paragraph(text('1')), () => changes.push(editor.findings().xml))
    expect(editor.findings().diagnostics).toMatchObject([{ from: 0, to: 0, severity: 'error' }])
    const { view } = editor.editor
    view.dispatch(view.state.tr.insertText(' + 2', 2))
    // The writer's document is still stored.
    expect(changes).toEqual(['<expression v="1">1 + 2</expression>'])
    expect(editor.completions()).toBeNull()
    view.dispatch(view.state.tr.insertText(' @a', 6))
    expect(editor.mentionQuery()).toBeNull()
  })

  it('completes at the caret in positions, and writes a completion’s nodes', () => {
    const editor = mount(paragraph(VALUE, text('.le')))
    const { view } = editor.editor
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)))
    const answer = editor.completions()
    expect(answer?.place).toBe('code')
    const length = answer?.completions.find((completion) => completion.label === 'length')
    expect(length).toMatchObject({ from: 3, to: 5 })
    editor.destroy()
    // A value written by its name of ids is written as its node.
    const empty = mount(paragraph())
    empty.acceptCompletion({
      label: 'Status',
      kind: 'value',
      detail: '',
      info: '',
      insert: `${NAME} == `,
      from: 1,
      to: 1,
    })
    expect(empty.doc()).toEqual(paragraph(VALUE, text(' == ')))
    expect(empty.caret()).toBe(6)
  })

  it('draws a composition once ProseMirror’s own compose end is past (P3a)', () => {
    vi.useFakeTimers()
    try {
      const editor = mount(template(text('a')))
      const { view } = editor.editor
      view.dom.dispatchEvent(new CompositionEvent('compositionstart'))
      const code = view.state.schema.nodes.code.create(null, view.state.schema.nodeFromJSON(VALUE))
      view.dispatch(view.state.tr.insert(2, code))
      view.dom.dispatchEvent(new CompositionEvent('compositionend'))
      // Not under ProseMirror's compose end (20 ms), which reads the last text.
      vi.advanceTimersByTime(20)
      expect(editor.doc().content?.[0]?.content?.[1]?.type).toBe('code')
      vi.advanceTimersByTime(COMPOSE_END_MS - 20)
      expect(editor.doc()).toEqual(template(text('a'), VALUE))
      expect(editor.findings().check?.canonical).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('offers nothing on a document that is not canonical (P3a)', () => {
    // A composition holds the canonical replacement back: the document
    // shown is not canonical, and the core's positions are not its.
    const editor = mount(template(text('a')))
    const { view } = editor.editor
    view.dom.dispatchEvent(new CompositionEvent('compositionstart'))
    const code = view.state.schema.nodes.code.create(null, view.state.schema.nodeFromJSON(VALUE))
    view.dispatch(view.state.tr.insert(2, code))
    expect(editor.findings().check?.canonical).not.toBeNull()
    expect(editor.completions()).toBeNull()
  })

  it('lists users after `@` in code only, and writes the user node (FR-AUTO-109)', () => {
    const ANA = '0190a000-0000-7000-8000-0000000000a1'
    const at = (doc: ExpressionPmNode, caret: number) => {
      const editor = mount(doc)
      const { view } = editor.editor
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, caret)))
      return editor
    }
    const code = at(paragraph(text('x == @an')), 9)
    expect(code.mentionQuery()).toEqual({ from: 6, to: 9, query: 'an' })
    code.insertUser(6, 9, ANA)
    expect(code.doc()).toEqual(paragraph(text('x == '), { type: 'user', attrs: { id: ANA } }))
    expect(code.caret()).toBe(7)
    code.destroy()
    // In a string, and in a text value's text, `@` is a character.
    const string = at(paragraph(text('"@an')), 5)
    expect(string.mentionQuery()).toBeNull()
    string.destroy()
    const textValue = at(template(text('@an')), 4)
    expect(textValue.mentionQuery()).toBeNull()
    textValue.destroy()
    // `user(@an)` is the call the node is.
    const call = at(paragraph(text('user(@an)')), 9)
    const query = call.mentionQuery()
    expect(query).toEqual({ from: 6, to: 9, query: 'an' })
    call.insertUser(6, 9, ANA)
    expect(call.doc()).toEqual(paragraph({ type: 'user', attrs: { id: ANA } }))
  })

  describe('lifting as the writer types (FR-AUTO-214)', () => {
    const ANA = '0190a000-0000-7000-8000-0000000000a1'
    const USER: ExpressionPmNode = { type: 'user', attrs: { id: ANA } }

    /** Types `typed` at `at` (the end of the field's one block), as the view does. */
    function type(editor: ExpressionDocumentEditor, typed: string, where?: number): void {
      const { view } = editor.editor
      const at = where ?? view.state.doc.content.size - 1
      const taken = view.someProp('handleTextInput', (handle) =>
        handle(view, at, at, typed, () => view.state.tr.insertText(typed, at, at)),
      )
      if (!taken) view.dispatch(view.state.tr.insertText(typed, at, at))
    }

    it('lifts `user("<id>")` as its bracket is typed, undone in one step', () => {
      const editor = mount(paragraph(text(`x == user("${ANA}"`)))
      type(editor, ')')
      expect(editor.doc()).toEqual(paragraph(text('x == '), USER))
      expect(editor.caret()).toBe(7)
      const { view } = editor.editor
      undo(view.state, view.dispatch)
      expect(editor.doc()).toEqual(paragraph(text(`x == user("${ANA}"`)))
    })

    it('lifts a value’s name of ids at its last character', () => {
      const editor = mount(paragraph(text(NAME.slice(0, -1))))
      type(editor, NAME.slice(-1))
      expect(editor.doc()).toEqual(paragraph(VALUE))
    })

    it('lifts only what is before the caret, which stays right after it (P3a)', () => {
      // A name spelled after the caret stays text; the caret follows the node.
      const before = NAME.slice(0, -1)
      const editor = mount(paragraph(text(`${before} + ${NAME}`)))
      type(editor, NAME.slice(-1), 1 + before.length)
      expect(editor.doc()).toEqual(paragraph(VALUE, text(` + ${NAME}`)))
      expect(editor.caret()).toBe(2)
      editor.destroy()
      // A name's last character typed inside a word, or inside a string, lifts nothing.
      for (const [written, at] of [
        [`${before}x`, 1 + before.length],
        [`"${before}"`, 2 + before.length],
      ] as const) {
        const word = mount(paragraph(text(written)))
        type(word, NAME.slice(-1), at)
        expect(word.doc().content?.[0]?.content?.some((node) => node.type === 'value')).toBe(false)
        word.destroy()
      }
    })

    it('lifts `old(` around a value at its `)`', () => {
      const editor = mount(paragraph(text('1 + old('), VALUE))
      type(editor, ')')
      expect(editor.doc()).toEqual(
        paragraph(text('1 + '), { ...VALUE, attrs: { ...VALUE.attrs, of: 'old' } }),
      )
      const { view } = editor.editor
      undo(view.state, view.dispatch)
      expect(editor.doc()).toEqual(paragraph(text('1 + old('), VALUE))
    })

    it('lifts nothing in a string, after a `.`, or in a text value’s text', () => {
      const string = mount(paragraph(text(`"user("${ANA}"`)))
      type(string, ')')
      expect(string.doc()).toEqual(paragraph(text(`"user("${ANA}")`)))
      string.destroy()
      const method = mount(paragraph(text('x.old('), VALUE))
      type(method, ')')
      expect(method.doc()).toEqual(paragraph(text('x.old('), VALUE, text(')')))
      method.destroy()
      const value = mount(template(text(`user("${ANA}"`)))
      type(value, ')')
      expect(value.doc()).toEqual(template(text(`user("${ANA}")`)))
    })

    it('lifts nothing while an input method composes', () => {
      const editor = mount(paragraph(text(`user("${ANA}"`)))
      editor.editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart'))
      type(editor, ')')
      expect(editor.doc()).toEqual(paragraph(text(`user("${ANA}")`)))
    })
  })

  describe('copy and paste', () => {
    const OTHER = '0190a000-0000-7000-8000-00000000d0c2'

    it('imports pasted Rhai, each spelled node lifted (FR-AUTO-209)', () => {
      const editor = mount(paragraph())
      paste(editor, { 'text/plain': `${NAME} != old(${NAME})\r\n&& x` })
      expect(editor.doc()).toEqual(
        paragraph(VALUE, text(' != '), { ...VALUE, attrs: { ...VALUE.attrs, of: 'old' } }, text('\n&& x')),
      )
    })

    it('pastes text into a text value’s text as it is', () => {
      const editor = mount(template(text('a')))
      const { view } = editor.editor
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)))
      paste(editor, { 'text/plain': `"b" ${NAME}` })
      expect(editor.doc()).toEqual(template(text(`a"b" ${NAME}`)))
    })

    it('refuses text holding a character XML forbids, and says why (FR-AUTO-220)', () => {
      const editor = mount(paragraph(text('1')))
      paste(editor, { 'text/plain': '2 +\u0001 3' })
      expect(editor.doc()).toEqual(paragraph(text('1')))
      expect(refused).toEqual([
        'the text holds a character an expression cannot hold (U+0001): nothing was pasted',
      ])
    })

    /** The clipboard of `from..to` of `doc` copied from a field. */
    function copied(doc: ExpressionPmNode, from: number, to: number): Record<string, string> {
      const source = mount(doc)
      const { view } = source.editor
      // As the view copies and drags: the selection's content, its block taken in.
      const selection = TextSelection.create(view.state.doc, from, to)
      const { dom, text: plain } = view.serializeForClipboard(selection.content())
      source.destroy()
      return { 'text/html': dom.innerHTML, 'text/plain': plain }
    }

    /** A field showing `doc`, the caret at its end. */
    function target(doc: ExpressionPmNode): ExpressionDocumentEditor {
      const editor = mount(doc)
      const { view } = editor.editor
      const end = view.state.doc.content.size - 1
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, end)))
      return editor
    }

    it('holds a pasted fragment to FR-AUTO-220 as it holds text (P3a)', () => {
      // A fragment as a field copies it: its block, and a node of the format.
      const chip = `<span data-expression="value" data-doc="${DOC}" data-property="${STATUS}">#Status</span>`
      const fragment = (inner: string) => `<p data-pm-slice="1 1 []">${chip}${inner}</p>`
      const editor = target(paragraph(text('1')))
      // A character XML forbids in the fragment's text, its plain text clean.
      paste(editor, { 'text/html': fragment('+ 2 &#1;'), 'text/plain': '+ 2' })
      // A fragment past the core's import limit (32 KiB).
      const long = '1'.repeat(33 * 1024)
      paste(editor, { 'text/html': fragment(`+ ${long}`), 'text/plain': `+ ${long}` })
      expect(editor.doc()).toEqual(paragraph(text('1')))
      expect(refused).toEqual([
        'the text holds a character an expression cannot hold (U+0001): nothing was pasted',
        'The text is too long to paste into an expression: nothing was pasted.',
      ])
    })

    it('keeps a fragment of the other kind whole, and what it means (P3a)', () => {
      // A text value's text with a value, into code: a template string.
      const into = target(paragraph(text('x == ')))
      paste(into, copied(template(text('hi '), VALUE), 1, 5))
      expect(into.doc()).toEqual(paragraph(text('x == `hi ${'), VALUE, text('}`')))
      into.destroy()
      // Code, into a text value: an interpolation of it.
      const code: ExpressionPmNode = { type: 'code', content: [VALUE, text(' + 1')] }
      const back = target(template(text('a ')))
      paste(back, copied(paragraph(VALUE, text(' + 1')), 1, 6))
      expect(back.doc()).toEqual(template(text('a '), code))
      back.destroy()
      // A user copied alone (no block around it) is code's: an interpolation of it.
      const USER: ExpressionPmNode = { type: 'user', attrs: { id: '0190a000-0000-7000-8000-0000000000a1' } }
      const source = mount(paragraph(USER))
      const { view } = source.editor
      const { dom, text: plain } = view.serializeForClipboard(NodeSelection.create(view.state.doc, 1).content())
      source.destroy()
      const alone = target(template(text('a ')))
      paste(alone, { 'text/html': dom.innerHTML, 'text/plain': plain })
      expect(alone.doc()).toEqual(template(text('a '), { type: 'code', content: [USER] }))
    })

    it('copies the Rhai of the selection, and its fragment as nodes (FR-AUTO-219)', () => {
      const other: ExpressionPmNode = { ...VALUE, attrs: { ...VALUE.attrs, doc: OTHER } }
      const source = mount(paragraph(other, text(' == 1')))
      const { view } = source.editor
      const slice = view.state.doc.slice(1, 7)
      const { dom, text: plain } = view.serializeForClipboard(slice)
      expect(plain).toBe(`v_${OTHER.replaceAll('-', '_')}_prop_${STATUS.replaceAll('-', '_')} == 1`)
      source.destroy()
      const target = mount(paragraph(text('x && ')))
      const end = target.editor.view.state.doc.content.size - 1
      target.editor.view.dispatch(
        target.editor.view.state.tr.setSelection(TextSelection.create(target.editor.view.state.doc, end)),
      )
      paste(target, { 'text/html': dom.innerHTML, 'text/plain': plain })
      // The value still names the page it was copied from.
      expect(target.doc()).toEqual(paragraph(text('x && '), other, text(' == 1')))
    })
  })

  // FR-AUTO-226, FR-AUTO-228: accepting a column dot-completion (`.v_col_<id>`
  // with `from` at `.`) lifts it into `[Text("."), Column]` and undoes cleanly.
  it('accepts column dot-completion into a column chip and undoes it', () => {
    const TABLE = '0190a000-0000-7000-8000-00000000b0b2'
    const COL = '0190a000-0000-7000-8000-00000000c001'
    const TABLE_VAR = `v_${DOC.replaceAll('-', '_')}_blk_${TABLE.replaceAll('-', '_')}`
    const COL_KEY = wasm.automationColumnName(COL)
    const tableNode: ExpressionPmNode = {
      type: 'value',
      attrs: { block: TABLE, column: null, doc: DOC, field: null, of: null, property: null, row: null },
    }
    context = {
      env: {
        [TABLE_VAR]: {
          type: 'list',
          item: { type: 'record', fields: { [COL_KEY]: { type: 'integer' } } },
        },
      },
      expected: null,
      item: '',
      labels: { [TABLE_VAR]: 'Budget', [COL_KEY]: 'Amount' },
      rule: { formula: true, page: DOC, now: 0 },
    }
    const editor = mount(paragraph(tableNode, text('.am')))
    const { view } = editor.editor
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)))
    const offered = editor.completions()?.completions ?? []
    const amount = offered.find((item) => item.label === 'Amount')
    expect(amount).toMatchObject({ kind: 'field', from: 2, to: 5, insert: `.${COL_KEY}` })
    if (!amount) throw new Error('Amount completion missing')

    editor.acceptCompletion(amount)
    expect(editor.doc()).toEqual(
      paragraph(tableNode, text('.'), { type: 'column', attrs: { id: COL } }),
    )
    expect(editor.caret()).toBe(4)

    undo(editor.editor.state, editor.editor.view.dispatch)
    expect(editor.doc()).toEqual(paragraph(tableNode, text('.am')))
  })
})
