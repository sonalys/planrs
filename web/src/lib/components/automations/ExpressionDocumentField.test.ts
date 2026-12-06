import { undo } from '@tiptap/pm/history'
import { TextSelection } from '@tiptap/pm/state'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { expressionXmlFromPm, initWasm } from '@/lib/api/wasm'
import { noticesState } from '@/lib/app/notices.svelte'
import { userId } from '@/lib/models/ids'
import type { MentionUser } from '@/lib/models/users'
import type { LoadedExpressionField } from '@/test/expressionField'
import ExpressionDocumentField from './ExpressionDocumentField.svelte'
import type { ExpressionValue, ExpressionValues } from './expressionValues'

/*
 * DR-0074 decision 7 (package E3): the field bound to the expression's
 * document, through the real core. It draws nodes with their current
 * names and writes the stored XML; once the writer pauses, each problem is
 * said below the field and in the page's one polite region (FR-NOTICE-019),
 * a moment later when the writer leaves, and the field is
 * invalid (FR-AUTO-210); a paste holding a character XML forbids is
 * refused and said (FR-AUTO-220); `@` lists the users in code and Enter
 * picks one, never while an input method composes (FR-AUTO-109); Escape
 * closes the list and nothing else; a stored expression this version does
 * not read is said, not edited. The editor's own behaviour (lifting, copy
 * and paste, canonical documents): `expressionDocumentEditor.test.ts`; in
 * Chromium: `ExpressionDocumentField.browser.test.ts`.
 */

const DOC = '0190a000-0000-7000-8000-00000000d0c1'
const STATUS = '0190a000-0000-7000-8000-00000000a001'
const NAME = `v_${DOC.replaceAll('-', '_')}_prop_${STATUS.replaceAll('-', '_')}`
const VALUE = `<value doc="${DOC}" property="${STATUS}"/>`
const ADA = userId('0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b')
const BOB = userId('1c8f4a5b-0d3e-4f2a-9b7c-6d5e4f3a2b1c')
const ada: MentionUser = { id: ADA, username: 'ada_l', first_name: 'Ada', last_name: 'Lovelace' }
const bob: MentionUser = { id: BOB, username: 'bob' }

const xml = (inner: string): string => `<expression v="1">${inner}</expression>`

function setup(value = '', props: Record<string, unknown> = {}) {
  const onchange = vi.fn()
  const view = render(ExpressionDocumentField, {
    value,
    env: { [NAME]: { type: 'string' } },
    expected: null,
    labels: { [NAME]: 'Status' },
    names: { value: (attrs: Record<string, unknown>) => (attrs.property === STATUS ? 'Status' : null) },
    users: [ada, bob],
    currentUser: bob,
    ariaLabel: 'If 1',
    onchange,
    ...props,
  })
  return { onchange, ...view }
}

/** The field named `name`, once its editor is loaded (no textbox before). */
async function loadedExpressionField(name: string): Promise<LoadedExpressionField> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const field = screen.queryByRole('textbox', { name }) as (HTMLElement & Partial<LoadedExpressionField>) | null
    if (field?.editor) return field as LoadedExpressionField
    await vi.dynamicImportSettled()
    await tick()
  }
  throw new Error(`the expression field “${name}” has no editor`)
}

/**
 * The Enter that confirms an input method's text: composing, or Safari's
 * 229 (jsdom drops both from an event's init, so they are set on it).
 */
function composingEnter(composing: { isComposing?: boolean; keyCode?: number }): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  for (const [name, value] of Object.entries(composing)) Object.defineProperty(event, name, { value })
  return event
}

/** Writes `text` at `at`, as typing does, the caret after it. */
async function write(field: LoadedExpressionField, text: string, at?: number) {
  const { state, view } = field.editor
  const pos = at ?? state.doc.content.size - 1
  view.dispatch(state.tr.insertText(text, pos))
  await vi.advanceTimersByTimeAsync(0)
  await tick()
}

beforeAll(async () => {
  await initWasm()
})

describe('ExpressionDocumentField (DR-0074 E3)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('draws a stored document with current names, and writes its XML on a change', async () => {
    const { onchange } = setup(xml(`${VALUE} == &quot;a&quot;`))
    const field = await loadedExpressionField('If 1')
    expect(field.textContent).toBe('#Status == "a"')
    await write(field, 'b', 8)
    expect(onchange).toHaveBeenLastCalledWith(xml(`${VALUE} == &quot;ab&quot;`))
  })

  it('says problems after a pause, on the node, in one polite region (FR-AUTO-210)', async () => {
    const { container } = setup(xml(`${VALUE} * 2`), { expected: { type: 'integer' } })
    const field = await loadedExpressionField('If 1')
    await write(field, ' ')
    const list = container.querySelector('.expression-findings')
    expect(list?.children).toHaveLength(0)
    expect(field).toHaveAttribute('aria-invalid', 'false')
    await vi.advanceTimersByTimeAsync(500)
    await tick()
    expect(list?.textContent).toContain('‘*’ takes a number')
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(field.getAttribute('aria-describedby')).toContain(list?.id)
    expect(field.querySelector('[data-expression="value"]')).toHaveClass('expression-mark-error')
    // Said through the page's one polite region, the field having none of its own.
    expect(noticesState.announcement?.message).toMatch(/^1 problem: ‘\*’ takes a number/)
    expect(container.querySelectorAll('[aria-live], [role="status"]')).toHaveLength(0)
  })

  it('says problems a moment after leaving, and withdraws them once fixed (P3a)', async () => {
    noticesState.announcement = null
    // Read afresh each time (an assignment would narrow it to null).
    const said = (): string | undefined => noticesState.announcement?.message
    setup(xml('1 +'))
    const field = await loadedExpressionField('If 1')
    await fireEvent.blur(field)
    // Not over what is said of the field focused next.
    expect(said()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(500)
    expect(said()).toMatch(/^1 problem: /)
    await write(field, ' 2')
    await vi.advanceTimersByTimeAsync(500)
    expect(said()).toBeUndefined()
  })

  it('says the list opening, once (P3a)', async () => {
    setup(xml(`${VALUE}.le`))
    const field = await loadedExpressionField('If 1')
    await fireEvent.keyDown(field, { key: ' ', ctrlKey: true })
    const count = screen.getAllByRole('option').length
    expect(noticesState.announcement?.message).toBe(`${count} suggestion${count === 1 ? '' : 's'}`)
    const said = noticesState.announcement?.id
    await fireEvent.keyDown(field, { key: 'ArrowDown' })
    expect(noticesState.announcement?.id).toBe(said)
  })

  it('refuses a paste holding a character XML forbids, and says why (FR-AUTO-220)', async () => {
    const { container, onchange } = setup(xml('1'))
    const field = await loadedExpressionField('If 1')
    const event = {
      clipboardData: { getData: (type: string) => (type === 'text/plain' ? '+\u0001 2' : '') },
      preventDefault: () => {},
    } as unknown as ClipboardEvent
    field.editor.view.pasteText('+\u0001 2', event)
    await tick()
    await tick()
    expect(field.textContent).toBe('1')
    expect(onchange).not.toHaveBeenCalled()
    const said = 'the text holds a character an expression cannot hold (U+0001): nothing was pasted'
    expect(container.querySelector('.expression-findings')?.textContent).toContain(said)
    expect(noticesState.announcement?.message).toBe(said)
    expect(field).toHaveAttribute('aria-invalid', 'true')
  })

  it('lists the users after `@` in code; Enter picks one, never while composing (FR-AUTO-109)', async () => {
    const { onchange } = setup()
    const field = await loadedExpressionField('If 1')
    await write(field, '@b', 1)
    const list = screen.getByRole('listbox', { name: 'Users' })
    expect(within(list).getAllByRole('option')[0]).toHaveTextContent('@bob')
    expect(field).toHaveAttribute('aria-activedescendant')
    // The Enter that confirms an input method's text picks nothing (jsdom
    // has no composition to keep it from the editor, which writes a line).
    await fireEvent(field, composingEnter({ isComposing: true }))
    await fireEvent(field, composingEnter({ keyCode: 229 }))
    expect(field.querySelector('[data-expression="user"]')).toBeNull()
    await write(field, '@b')
    expect(screen.getByRole('listbox', { name: 'Users' })).toBeInTheDocument()
    await fireEvent.keyDown(field, { key: 'Enter' })
    expect(onchange).toHaveBeenLastCalledWith(expect.stringMatching(new RegExp(`<user id="${BOB}"/></expression>$`)))
    expect(field.querySelector('[data-expression="user"]')).toHaveTextContent('@bob')
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('lists completions on Ctrl+Space; Escape closes the list and nothing else', async () => {
    setup(xml(`${VALUE}.le`))
    const field = await loadedExpressionField('If 1')
    const outside = vi.fn()
    document.addEventListener('keydown', outside)
    await fireEvent.keyDown(field, { key: ' ', ctrlKey: true })
    const list = screen.getByRole('listbox', { name: 'Suggestions' })
    expect(within(list).getAllByRole('option').some((option) => option.textContent?.includes('length'))).toBe(true)
    await fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(outside).toHaveBeenCalledTimes(1)
    document.removeEventListener('keydown', outside)
  })

  it('shows a text value handed by the owner in an editor of its kind (P3a)', async () => {
    const converted = expressionXmlFromPm({
      type: 'doc',
      content: [{ type: 'template', content: [{ type: 'text', text: 'hi' }] }],
    })
    if (!('xml' in converted)) throw new Error('no XML')
    const { rerender } = setup(xml('1'))
    const before = await loadedExpressionField('If 1')
    await rerender({ value: converted.xml })
    const field = await loadedExpressionField('If 1')
    expect(field).not.toBe(before)
    expect(field.editor.state.doc.firstChild?.type.name).toBe('template')
    expect(field.textContent).toBe('hi')
  })

  it('keeps typing, and storing, when the core cannot read the context (P3a)', async () => {
    const { onchange } = setup(xml('1'), { labels: { [NAME]: 'x'.repeat(300 * 1024) } })
    const field = await loadedExpressionField('If 1')
    await write(field, ' + 2')
    expect(onchange).toHaveBeenLastCalledWith(xml('1 + 2'))
    expect(field.textContent).toBe('1 + 2')
  })

  it('says a stored expression it does not read, and opens no editor', async () => {
    setup('<expression v="2"/>')
    await vi.dynamicImportSettled()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByRole('status')).not.toBeEmptyDOMElement()
  })
})

/*
 * FR-AUTO-116 (DR-0070 package 3, decision 9): `#` in code or a text
 * value's text lists the page's values, a For each's item fields first,
 * narrowed by the words typed after it, the first 8, then "Browse all
 * values…" (opened in Chromium: `ExpressionDocumentField.browser.test.ts`);
 * picking one writes its node, never text: a `value`, an `item`, or after
 * a `.` in code a `column`; an `old(` before the `#` is taken in. Enter
 * picks nothing while an input method composes; a pick is undone in one
 * step; Escape closes the list and nothing else.
 */
describe('ExpressionDocumentField: `#` picks a value (FR-AUTO-116)', () => {
  const PRIORITY = '0190a000-0000-7000-8000-00000000a002'
  const TASKS = '0190a000-0000-7000-8000-00000000b001'
  const ROW = '0190a000-0000-7000-8000-00000000b002'
  const DONE = '0190a000-0000-7000-8000-00000000c001'
  const property = (id: string, name: string, key: string): ExpressionValue => ({
    node: 'value',
    attrs: { doc: DOC, property: id },
    name,
    path: ['Properties'],
    type: 'string',
    key,
  })
  const VALUES: ExpressionValues = {
    values: [
      property(STATUS, 'Status', 'status'),
      property(PRIORITY, 'Priority', 'priority'),
      { node: 'value', attrs: { doc: DOC, block: TASKS, row: ROW }, name: 'Row 1', path: ['Table: Tasks'], type: 'row', key: 'row' },
      ...Array.from({ length: 8 }, (_, index) => property(STATUS, `Extra ${index}`, `extra${index}`)),
    ],
    columns: [{ node: 'column', attrs: { id: DONE }, name: 'Done', path: ['Table: Tasks'], type: 'boolean', table: TASKS }],
    variables: [],
  }
  const ITEM_DONE: ExpressionValue = { node: 'item', attrs: { column: DONE }, name: 'Done', path: ['Table: Tasks'], type: 'boolean' }
  const options = (): string[] =>
    within(screen.getByRole('listbox', { name: 'Values' }))
      .getAllByRole('option')
      .map((option) => option.querySelector('.expression-suggestion-label')?.textContent ?? '')

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('lists the first 8 values, then Browse all values…, narrowed as typed; Enter writes a value node', async () => {
    const { onchange } = setup('', { values: VALUES })
    const field = await loadedExpressionField('If 1')
    await write(field, '#', 1)
    expect(options()).toHaveLength(9)
    expect(options()[0]).toBe('#Status')
    expect(options()[8]).toBe('Browse all values…')
    expect(noticesState.announcement?.message).toBe('8 values')
    expect(field).toHaveAttribute('aria-activedescendant')
    await write(field, 'pri')
    expect(options()).toEqual(['#Priority', 'Browse all values…'])
    await fireEvent.keyDown(field, { key: 'Enter' })
    expect(onchange).toHaveBeenLastCalledWith(xml(`<value doc="${DOC}" property="${PRIORITY}"/>`))
    expect(field.querySelector('[data-expression="value"]')).not.toBeNull()
    expect(field.textContent).not.toContain('#pri')
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('picks nothing while an input method composes, and Escape closes only the list', async () => {
    setup('', { values: VALUES })
    const field = await loadedExpressionField('If 1')
    await write(field, '#Sta', 1)
    await fireEvent(field, composingEnter({ isComposing: true }))
    await fireEvent(field, composingEnter({ keyCode: 229 }))
    expect(field.querySelector('[data-expression="value"]')).toBeNull()
    await write(field, '#Sta')
    const outside = vi.fn()
    document.addEventListener('keydown', outside)
    await fireEvent.keyDown(field, { key: 'Escape' })
    document.removeEventListener('keydown', outside)
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(outside).not.toHaveBeenCalled()
    expect(field.textContent).toContain('#Sta')
  })

  it('undoes a pick in one step, back to the `#` and the words typed', async () => {
    setup('', { values: VALUES })
    const field = await loadedExpressionField('If 1')
    await write(field, '#Sta', 1)
    await fireEvent.keyDown(field, { key: 'Enter' })
    expect(field.textContent).toBe('#Status')
    undo(field.editor.state, field.editor.view.dispatch)
    await tick()
    expect(field.editor.state.doc.textContent).toBe('#Sta')
  })

  it('lists a For each’s item fields first, and writes an item node', async () => {
    const { onchange } = setup('', { item: 't', values: { ...VALUES, values: [ITEM_DONE, ...VALUES.values] } })
    const field = await loadedExpressionField('If 1')
    await write(field, '#', 1)
    expect(options()[0]).toBe('t.Done')
    await fireEvent.keyDown(field, { key: 'Enter' })
    expect(onchange).toHaveBeenLastCalledWith(xml(`<item column="${DONE}"/>`))
  })

  it('lists the columns of the table before a `.`, and writes a column node', async () => {
    const { onchange } = setup('', { values: VALUES })
    const field = await loadedExpressionField('If 1')
    await write(field, '#Row', 1)
    await fireEvent.keyDown(field, { key: 'Enter' })
    await write(field, '.#')
    expect(options()).toEqual(['#Done'])
    await fireEvent.keyDown(field, { key: 'Enter' })
    expect(onchange.mock.lastCall?.[0]).toMatch(
      new RegExp(`^<expression v="1"><value [^>]*row="${ROW}"/>\\.<column id="${DONE}"/></expression>$`),
    )
  })

  it('takes in an `old(` written before the `#`, and the `)` after it', async () => {
    const { onchange } = setup('', { values: VALUES })
    const field = await loadedExpressionField('If 1')
    await write(field, 'old()', 1)
    field.editor.view.dispatch(
      field.editor.state.tr.setSelection(TextSelection.create(field.editor.state.doc, 5)),
    )
    await write(field, '#Sta', 5)
    await fireEvent.keyDown(field, { key: 'Enter' })
    expect(field.textContent).toBe('old(#Status)')
    expect(onchange.mock.lastCall?.[0]).toMatch(/^<expression v="1"><value [^>]*of="old"[^>]*\/><\/expression>$/)
  })

  it('writes the node in a text value’s text, and lists nothing in a string of code', async () => {
    const { onchange } = setup(xml('<template>Hi </template>'), { values: VALUES })
    const field = await loadedExpressionField('If 1')
    // The caret after `Hi `, where the writer types.
    field.editor.view.dispatch(field.editor.state.tr.setSelection(TextSelection.create(field.editor.state.doc, 4)))
    await write(field, '#Sta', 4)
    expect(options()[0]).toBe('#Status')
    await fireEvent.keyDown(field, { key: 'Enter' })
    expect(onchange).toHaveBeenLastCalledWith(
      xml(`<template>Hi <value doc="${DOC}" property="${STATUS}"/></template>`),
    )
    cleanup()
    setup(xml('&quot;a &quot;'), { values: VALUES })
    const code = await loadedExpressionField('If 1')
    code.editor.view.dispatch(code.editor.state.tr.setSelection(TextSelection.create(code.editor.state.doc, 4)))
    await write(code, '#', 4)
    expect(code.editor.state.selection.head).toBe(5)
    expect(screen.queryByRole('listbox')).toBeNull()
    // Past the closing quote, `#` is code again.
    code.editor.view.dispatch(code.editor.state.tr.setSelection(TextSelection.create(code.editor.state.doc, 6)))
    await write(code, ' + #', 6)
    expect(options()[0]).toBe('#Status')
  })
})
