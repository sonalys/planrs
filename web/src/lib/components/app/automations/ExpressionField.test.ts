import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Checked, Completion, Diagnostic, DslType } from '@/lib/models/automations/automations'
import { userCall } from '@/lib/models/automations/expressionDocument'
import { userId } from '@/lib/models/ids'
import type { MentionUser } from '@/lib/models/workspace/users'
import { loadedExpressionField, writeExpression } from '@/test/expressionField'
import ExpressionField from './ExpressionField.svelte'
import { loadExpressionEditor } from './expressionEditorLoader'

// Loads the real editor; a test makes one load fail.
vi.mock('./expressionEditorLoader', async (importOriginal) => {
  const original = await importOriginal<typeof import('./expressionEditorLoader')>()
  return { loadExpressionEditor: vi.fn(original.loadExpressionEditor) }
})

/*
 * Requirements (DR-0063, FR-AUTO-049): while a writer types an expression,
 * what can be written is listed (arrow keys move, Enter or Tab writes,
 * Escape closes the list and nothing else); once the writer pauses or
 * leaves the field, each problem is marked where it is and said below the
 * field, and the type the expression gives is shown.
 *
 * DR-0069: `@` lists the users, the writer first, and picking one writes
 * `user("<id>")` (FR-AUTO-109); a stored `user("<id>")` shows as a mention
 * with the user's current name, or `@unknown user`, and a rename changes the
 * mention and not the expression; a problem on a mention marks the mention
 * (FR-AUTO-110). An editor that does not load is said, with Retry.
 * Caret, keys, paste, drop, and undo in Chromium:
 * `ExpressionField.browser.test.ts`.
 */

const env: Record<string, DslType> = { status: { type: 'string' } }

const ADA = userId('0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b')
const BOB = userId('1c8f4a5b-0d3e-4f2a-9b7c-6d5e4f3a2b1c')
const ada: MentionUser = { id: ADA, username: 'ada_l', first_name: 'Ada', last_name: 'Lovelace' }
const bob: MentionUser = { id: BOB, username: 'bob' }

const completions: Completion[] = [
  { label: 'contains', kind: 'function', detail: 'text → a boolean', info: 'Whether it holds the text.', insert: 'contains(', from: 7, to: 7 },
  { label: 'lower', kind: 'function', detail: '→ text', info: 'In small letters.', insert: 'lower()', from: 7, to: 7 },
]

function checked(expression: string): Checked {
  const diagnostics: Diagnostic[] = []
  const nope = expression.indexOf('nope')
  if (nope >= 0) {
    diagnostics.push({ from: nope, to: nope + 4, severity: 'error', message: '‘nope’ is not a value of this automation' })
  }
  const at = expression.indexOf('@')
  if (at >= 0) diagnostics.push({ from: at, to: at + 1, severity: 'error', message: '‘@’ is no expression' })
  const user = expression.indexOf('user(')
  if (user >= 0 && expression.includes('owner + ')) {
    diagnostics.push({ from: user, to: user + userCall(ADA).length, severity: 'error', message: 'a user cannot be added' })
  }
  return diagnostics.length > 0
    ? { type: { type: 'any' }, type_name: 'anything', understood: true, diagnostics }
    : { type: { type: 'boolean' }, type_name: 'a boolean', understood: true, diagnostics: [] }
}

function setup(value = '', props: Record<string, unknown> = {}) {
  const onchange = vi.fn()
  const check = vi.fn((expression: string) => checked(expression))
  const complete = vi.fn((expression: string) => (expression.endsWith('.') ? completions : []))
  const view = render(ExpressionField, {
    value,
    env,
    expected: { type: 'boolean' },
    ariaLabel: 'If 1',
    check,
    complete,
    onchange,
    ...props,
  })
  return { onchange, check, complete, ...view }
}

async function loaded(view: ReturnType<typeof setup>) {
  const field = await loadedExpressionField('If 1')
  return { ...view, field }
}

type Loaded = Awaited<ReturnType<typeof loaded>>

async function type(view: Loaded, value: string): Promise<void> {
  await writeExpression(view.field, value)
  // The owner keeps the value; hand it back as the page does.
  await view.rerender({ value })
  await vi.advanceTimersByTimeAsync(0)
}

describe('ExpressionField', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  // FR-AUTO-049
  it('lists what can be written and writes the chosen one', async () => {
    const view = await loaded(setup())
    await type(view, 'status.')
    const list = screen.getByRole('listbox', { name: 'Suggestions' })
    const options = within(list).getAllByRole('option')
    expect(options.map((option) => option.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'contains function text → a boolean',
      'lower function → text',
    ])
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    expect(view.field).toHaveAttribute('aria-activedescendant', options[0].id)
    expect(view.field).toHaveAttribute('aria-controls', list.id)
    expect(screen.getByText('Whether it holds the text.')).toBeInTheDocument()

    await fireEvent.keyDown(view.field, { key: 'ArrowDown' })
    expect(within(list).getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true')
    await fireEvent.keyDown(view.field, { key: 'Enter' })
    expect(view.onchange).toHaveBeenLastCalledWith('status.lower()')
  })

  // FR-AUTO-049
  // FR-AUTO-048, FR-AUTO-189: a condition takes any value, checked for
  // none, while its suggestions offer what gives a boolean first.
  it('ranks by the preferred type without asking for it', async () => {
    const view = await loaded(setup('', { expected: null, prefer: { type: 'boolean' } }))
    await type(view, 'status.')
    expect(view.complete).toHaveBeenLastCalledWith('status.', 7, env, { type: 'boolean' })
    await vi.advanceTimersByTimeAsync(600)
    expect(view.check).toHaveBeenLastCalledWith('status.', env, null)
  })

  it('closes the list with Escape and keeps the key from the dialog', async () => {
    const view = await loaded(setup())
    await type(view, 'status.')
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    // A prevented Escape is no request to close the dialog around it.
    expect(await fireEvent.keyDown(view.field, { key: 'Escape' })).toBe(false)
    expect(screen.queryByRole('listbox')).toBeNull()
    // With no list open, Escape is the dialog's.
    expect(await fireEvent.keyDown(view.field, { key: 'Escape' })).toBe(true)
  })

  // FR-AUTO-049
  it('marks and says a problem once the writer pauses, not at every key', async () => {
    const view = await loaded(setup())
    await type(view, 'nope == 1')
    expect(view.field).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByText(/is not a value/)).toBeNull()
    expect(view.field.getAttribute('aria-describedby')).not.toContain('findings')
    await vi.advanceTimersByTimeAsync(600)
    expect(view.field).toHaveAttribute('aria-invalid', 'true')
    const finding = screen.getByText('‘nope’ is not a value of this automation')
    expect(view.field.getAttribute('aria-describedby')).toContain(finding.closest('ul')?.id)
    // Where it is: the name, underlined in the field.
    const mark = view.field.querySelector('.expression-mark-error')
    expect(mark).toHaveTextContent('nope')
  })

  // FR-AUTO-049: the list opens on a word or after a `.`, never on an
  // empty place, where Enter and Tab stay the field's own.
  it('opens no list where nothing is being written', async () => {
    const view = await loaded(setup())
    view.complete.mockImplementation(() => completions.map((entry) => ({ ...entry, from: 18, to: 18 })))
    await fireEvent.focus(view.field)
    expect(screen.queryByRole('listbox')).toBeNull()
    await type(view, 'status == "Done" ')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(await fireEvent.keyDown(view.field, { key: 'Tab' })).toBe(true)
    expect(view.onchange).toHaveBeenLastCalledWith('status == "Done" ')
    // Ctrl+Space asks for it.
    await fireEvent.keyDown(view.field, { key: ' ', ctrlKey: true })
    expect(screen.getByRole('listbox')).toBeInTheDocument()
  })

  // FR-AUTO-049
  it('says nothing of a sound expression, and shows a save\'s problems', async () => {
    const view = await loaded(setup('status.contains("x")'))
    expect(view.container.querySelector('.expression-findings')?.textContent?.trim()).toBe('')
    expect(view.container.querySelector('.expression-type')?.textContent?.trim()).toBe('')
    expect(view.field).toHaveAttribute('aria-invalid', 'false')
    await view.rerender({ problems: ['is empty'] })
    expect(view.field).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('is empty')).toBeInTheDocument()
  })

  // FR-AUTO-049
  it('shows problems at once on leaving the field', async () => {
    const view = await loaded(setup())
    await type(view, 'nope')
    await fireEvent.blur(view.field)
    expect(screen.getByText('‘nope’ is not a value of this automation')).toBeInTheDocument()
  })

  // FR-AUTO-110
  it('shows a stored user as a mention with their current name, and a rename changes only the mention', async () => {
    const value = `owner == ${userCall(ADA)}`
    const view = setup(value, { users: [ada] })
    // The static line, before the editor is loaded, already draws it.
    expect(screen.getByRole('textbox', { name: 'If 1' })).toHaveTextContent('owner == @ada_l')
    const { field } = await loaded(view)
    expect(field).toHaveTextContent('owner == @ada_l')
    expect(field.querySelector('.user-mention')).toHaveAttribute('data-user-id', ADA)

    await view.rerender({ users: [{ ...ada, username: 'ada' }] })
    expect(field).toHaveTextContent('owner == @ada')
    expect(field).not.toHaveTextContent('@ada_l')
    expect(view.onchange).not.toHaveBeenCalled()
  })

  // FR-AUTO-110
  it('shows an id no user has as an unknown user, to a reader too', async () => {
    const value = `owner == ${userCall(BOB)}`
    const reader = setup(value, { users: [ada], disabled: true })
    const line = screen.getByRole('textbox', { name: 'If 1' })
    expect(line).toHaveTextContent('owner == @unknown user')
    expect(line).toHaveAttribute('aria-disabled', 'true')
    expect(reader.container.querySelector('.ProseMirror')).toBeNull()
    reader.unmount()

    const { field } = await loaded(setup(value, { users: [ada] }))
    expect(field).toHaveTextContent('owner == @unknown user')
  })

  // FR-AUTO-049, FR-AUTO-110: a problem over `user("<id>")` marks the
  // mention, and one after it marks the right text.
  it('marks a problem on a mention and after it', async () => {
    const value = `owner + ${userCall(ADA)} && nope`
    const { field } = await loaded(setup(value, { users: [ada] }))
    const mention = field.querySelector('.user-mention')
    expect(mention).toHaveClass('expression-mark', 'expression-mark-error')
    // The field's own classes, never the page's `.error` utility.
    expect(field.querySelectorAll('.error, .warning')).toHaveLength(0)
    const marks = [...field.querySelectorAll('.expression-mark-error')].filter((mark) => mark !== mention)
    expect(marks.map((mark) => mark.textContent)).toEqual(['nope'])
  })

  // FR-AUTO-109
  it('lists the users after @, the writer first, and writes the one picked by their id', async () => {
    const view = await loaded(setup('', { users: [ada, bob], currentUser: bob }))
    await type(view, 'owner == @')
    const list = screen.getByRole('listbox', { name: 'Users' })
    expect(within(list).getAllByRole('option')).toEqual([
      within(list).getByRole('option', { name: '@bob you' }),
      within(list).getByRole('option', { name: 'Ada Lovelace @ada_l' }),
    ])
    // What is typed after the @ narrows it.
    await type(view, 'owner == @lov')
    const options = within(screen.getByRole('listbox', { name: 'Users' })).getAllByRole('option')
    expect(options).toHaveLength(1)
    // While a user is picked, `@lov` is no problem.
    await vi.advanceTimersByTimeAsync(600)
    expect(screen.queryByText('‘@’ is no expression')).toBeNull()
    expect(view.field).toHaveAttribute('aria-invalid', 'false')

    await fireEvent.keyDown(view.field, { key: 'Enter' })
    expect(view.onchange).toHaveBeenLastCalledWith(`owner == ${userCall(ADA)}`)
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(view.field).toHaveTextContent('owner == @ada_l')
  })

  // FR-AUTO-109: `user(` takes an id nobody knows; its suggestion picks
  // the user instead, and a `user(` typed before `@` is not written twice.
  it('picks a user for the suggestion user( and after a typed user(', async () => {
    const view = await loaded(setup('', { users: [ada, bob], currentUser: bob }))
    view.complete.mockImplementation((expression: string) =>
      expression.endsWith(' us')
        ? [{ label: 'user', kind: 'function', detail: '(text) → a user', info: 'A user by their id.', insert: 'user(', from: expression.length - 2, to: expression.length }]
        : [],
    )
    await type(view, 'owner == us')
    await fireEvent.keyDown(view.field, { key: 'Enter' })
    expect(view.onchange).toHaveBeenLastCalledWith('owner == @')
    expect(screen.getByRole('listbox', { name: 'Users' })).toBeInTheDocument()
    await fireEvent.keyDown(view.field, { key: 'Enter' })
    expect(view.onchange).toHaveBeenLastCalledWith(`owner == ${userCall(BOB)}`)

    await type(view, 'owner == user(@')
    expect(screen.getByRole('listbox', { name: 'Users' })).toBeInTheDocument()
    await fireEvent.keyDown(view.field, { key: 'ArrowDown' })
    await fireEvent.keyDown(view.field, { key: 'Enter' })
    expect(view.onchange).toHaveBeenLastCalledWith(`owner == ${userCall(ADA)}`)
    expect(view.field.querySelectorAll('.user-mention')).toHaveLength(1)
  })

  // FR-AUTO-109: names are searched, not ids; with nothing found, the
  // arrows are the caret's.
  it('finds users by name only, and leaves the arrows to the caret when none is found', async () => {
    const view = await loaded(setup('', { users: [ada, bob], currentUser: bob }))
    // The start of Ada's id: ids are not searched.
    await type(view, `owner == @${ADA.slice(0, 4)}`)
    // Said by the field's one status, which stays in the page.
    expect(view.container.querySelector('.expression-input > [role="status"]')).toHaveTextContent('No users found')
    expect(view.container.querySelector('.expression-popup')).toHaveTextContent('No users found')
    expect(await fireEvent.keyDown(view.field, { key: 'ArrowDown' })).toBe(true)
    expect(await fireEvent.keyDown(view.field, { key: 'ArrowUp' })).toBe(true)
  })

  // FR-AUTO-049: the owner's value (a renamed variable, a removed row) is
  // shown, and is no change of the writer's.
  it('shows a value the owner hands it without telling it back', async () => {
    const view = await loaded(setup('status == "a"'))
    await view.rerender({ value: `owner == ${userCall(ADA)}`, users: [ada] })
    expect(view.field).toHaveTextContent('owner == @ada_l')
    await view.rerender({ value: '' })
    expect(view.field.textContent).toBe('')
    expect(view.onchange).not.toHaveBeenCalled()
  })

  // FR-AUTO-033: a reader's field has no editor; one the writer may
  // change again gets it back.
  it('loads the editor when the field is enabled and drops it when disabled', async () => {
    const view = setup('status', { disabled: true })
    expect(screen.getByRole('textbox', { name: 'If 1' })).toHaveAttribute('aria-disabled', 'true')
    await view.rerender({ disabled: false })
    const field = await loadedExpressionField('If 1')
    expect(field).toHaveTextContent('status')
    expect(field).not.toHaveAttribute('aria-disabled')
    await view.rerender({ disabled: true })
    expect(view.container.querySelector('.ProseMirror')).toBeNull()
    expect(screen.getByRole('textbox', { name: 'If 1' })).toHaveAttribute('aria-disabled', 'true')
  })

  // FR-AUTO-109: only a `user(` of its own is the call the mention
  // writes, with the `)` that closes it.
  it('writes a picked user over a user( just before the @, and its )', async () => {
    const pick = async (text: string, caret = text.length) => {
      await type(view, text)
      view.field.editor.commands.setTextSelection(1 + caret)
      await fireEvent.keyDown(view.field, { key: ' ', ctrlKey: true })
      expect(screen.getByRole('listbox', { name: 'Users' })).toBeInTheDocument()
      await fireEvent.keyDown(view.field, { key: 'Enter' })
    }
    const view = await loaded(setup('', { users: [ada, bob], currentUser: bob }))
    await pick('owner == user(@)', 'owner == user(@'.length)
    expect(view.onchange).toHaveBeenLastCalledWith(`owner == ${userCall(BOB)}`)
    await pick('myuser(@')
    expect(view.onchange).toHaveBeenLastCalledWith(`myuser(${userCall(BOB)}`)
    await pick('x.user(@')
    expect(view.onchange).toHaveBeenLastCalledWith(`x.user(${userCall(BOB)}`)
  })

  // FR-AUTO-111: a load that fails is said below the expression, which
  // stays shown, and Retry loads the editor, which takes the focus.
  it('says when the editor does not load, keeps the expression, and loads it on Retry', async () => {
    vi.mocked(loadExpressionEditor).mockRejectedValueOnce(new Error('offline'))
    const view = setup(`owner == ${userCall(ADA)}`, { users: [ada] })
    await vi.advanceTimersByTimeAsync(0)
    expect(view.container.querySelector('.expression-load [role="status"]')).toHaveTextContent("The editor didn't load.")
    expect(screen.getByRole('textbox', { name: 'If 1' })).toHaveTextContent('owner == @ada_l')
    expect(view.container.querySelector('.ProseMirror')).toBeNull()
    const retry = screen.getByRole('button', { name: 'Retry' })
    retry.focus()
    await fireEvent.click(retry)
    const field = await loadedExpressionField('If 1')
    await vi.advanceTimersByTimeAsync(0)
    expect(document.activeElement).toBe(field)
    expect(field).toHaveTextContent('owner == @ada_l')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(view.container.querySelector('.expression-load [role="status"]')?.textContent).toBe('')
  })

  // FR-AUTO-111: a browser may keep a module that failed to load, so a
  // retry that fails too is answered with a reload; no hint meanwhile.
  it('offers to reload the page when a retry fails too', async () => {
    vi.mocked(loadExpressionEditor)
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
    const view = setup()
    await vi.advanceTimersByTimeAsync(0)
    expect(view.container.querySelector('.expression-type')?.textContent?.trim()).toBe('')
    const button = screen.getByRole('button', { name: 'Retry' })
    button.focus()
    await fireEvent.click(button)
    await vi.advanceTimersByTimeAsync(0)
    expect(view.container.querySelector('.expression-load [role="status"]')).toHaveTextContent(
      "The editor didn't load. Reload the page to edit.",
    )
    // The same button, now Reload, keeps the focus.
    expect(button).toHaveAccessibleName('Reload')
    expect(document.activeElement).toBe(button)
    expect(view.container.querySelector('.ProseMirror')).toBeNull()
  })

  // FR-AUTO-111
  it('loads it again when the device is back online', async () => {
    vi.mocked(loadExpressionEditor).mockRejectedValueOnce(new Error('offline'))
    setup()
    await vi.advanceTimersByTimeAsync(0)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    window.dispatchEvent(new Event('online'))
    await loadedExpressionField('If 1')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  // FR-AUTO-111, FR-AUTO-033: a reader's field loads nothing and says
  // nothing of a load; enabled again, it loads its editor.
  it('says nothing of a failed load once the field is disabled', async () => {
    let fail: (reason: Error) => void = () => {}
    vi.mocked(loadExpressionEditor).mockImplementationOnce(
      () => new Promise((_, reject) => (fail = reject)),
    )
    const view = setup('status')
    await view.rerender({ disabled: true })
    fail(new Error('offline'))
    await vi.advanceTimersByTimeAsync(0)
    expect(screen.queryByRole('button', { name: /Retry|Reload/ })).toBeNull()
    expect(view.container.querySelector('.expression-load [role="status"]')?.textContent).toBe('')
    await view.rerender({ disabled: false })
    expect((await loadedExpressionField('If 1')).editor).toBeDefined()

    view.unmount()
    vi.mocked(loadExpressionEditor).mockRejectedValueOnce(new Error('offline'))
    const failed = setup('status')
    await vi.advanceTimersByTimeAsync(0)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    await failed.rerender({ disabled: true })
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(failed.container.querySelector('.expression-load [role="status"]')?.textContent).toBe('')
    await failed.rerender({ disabled: false })
    expect((await loadedExpressionField('If 1')).editor).toBeDefined()
  })
})
