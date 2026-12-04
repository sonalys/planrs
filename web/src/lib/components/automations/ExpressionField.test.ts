import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Checked, Completion, DslType } from '@/lib/models/automations'
import ExpressionField from './ExpressionField.svelte'

/*
 * Requirements (DR-0063, FR-AUTO-049): while a writer types an expression,
 * what can be written is listed (arrow keys move, Enter or Tab writes,
 * Escape closes the list and nothing else); once the writer pauses or
 * leaves the field, each problem is marked where it is and said below the
 * field, and the type the expression gives is shown.
 */

const env: Record<string, DslType> = { status: { type: 'string' } }

const completions: Completion[] = [
  { label: 'contains', kind: 'function', detail: 'text → true or false', info: 'Whether it holds the text.', insert: 'contains(', from: 7, to: 7 },
  { label: 'lower', kind: 'function', detail: '→ text', info: 'In small letters.', insert: 'lower()', from: 7, to: 7 },
]

function checked(expression: string): Checked {
  return expression.includes('nope')
    ? {
        type: { type: 'any' },
        type_name: 'anything',
        understood: true,
        diagnostics: [
          { from: 0, to: 4, severity: 'error', message: '‘nope’ is not a value of this automation' },
        ],
      }
    : { type: { type: 'boolean' }, type_name: 'true or false', understood: true, diagnostics: [] }
}

function setup(value = '') {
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
  })
  const field = screen.getByRole('textbox', { name: 'If 1' }) as HTMLTextAreaElement
  return { onchange, check, complete, field, ...view }
}

async function type(view: ReturnType<typeof setup>, value: string): Promise<void> {
  await fireEvent.input(view.field, { target: { value } })
  // The owner keeps the value; hand it back as the page does.
  await view.rerender({ value })
  view.field.setSelectionRange(value.length, value.length)
  await Promise.resolve()
}

describe('ExpressionField', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('lists what can be written and writes the chosen one', async () => {
    const view = setup()
    await type(view, 'status.')
    await vi.advanceTimersByTimeAsync(0)
    const list = screen.getByRole('listbox', { name: 'Suggestions' })
    const options = within(list).getAllByRole('option')
    expect(options.map((option) => option.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'contains function text → true or false',
      'lower function → text',
    ])
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    expect(view.field).toHaveAttribute('aria-activedescendant', options[0].id)
    expect(screen.getByText('Whether it holds the text.')).toBeInTheDocument()

    await fireEvent.keyDown(view.field, { key: 'ArrowDown' })
    expect(within(list).getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true')
    await fireEvent.keyDown(view.field, { key: 'Enter' })
    expect(view.onchange).toHaveBeenLastCalledWith('status.lower()')
  })

  it('closes the list with Escape and keeps the key from the dialog', async () => {
    const view = setup()
    await type(view, 'status.')
    await vi.advanceTimersByTimeAsync(0)
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    // A prevented Escape is no request to close the dialog around it.
    expect(await fireEvent.keyDown(view.field, { key: 'Escape' })).toBe(false)
    expect(screen.queryByRole('listbox')).toBeNull()
    // With no list open, Escape is the dialog's.
    expect(await fireEvent.keyDown(view.field, { key: 'Escape' })).toBe(true)
  })

  it('marks and says a problem once the writer pauses, not at every key', async () => {
    const view = setup()
    await type(view, 'nope == 1')
    expect(view.field).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByText(/is not a value/)).toBeNull()
    await vi.advanceTimersByTimeAsync(600)
    expect(view.field).toHaveAttribute('aria-invalid', 'true')
    const finding = screen.getByText('‘nope’ is not a value of this automation')
    expect(view.field.getAttribute('aria-describedby')).toContain(finding.closest('ul')?.id)
    // Where it is: the name, underlined on the layer behind the field.
    const mark = view.container.querySelector('mark.expression-mark.error')
    expect(mark).toHaveTextContent('nope')
  })

  // The list opens on a word or after a `.`, never on an empty place,
  // where Enter and Tab stay the field's own.
  it('opens no list where nothing is being written', async () => {
    const view = setup()
    view.complete.mockImplementation(() => completions.map((entry) => ({ ...entry, from: 18, to: 18 })))
    await fireEvent.focus(view.field)
    expect(screen.queryByRole('listbox')).toBeNull()
    await type(view, 'status == "Done" ')
    await vi.advanceTimersByTimeAsync(0)
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(await fireEvent.keyDown(view.field, { key: 'Tab' })).toBe(true)
    expect(view.onchange).toHaveBeenLastCalledWith('status == "Done" ')
    // Ctrl+Space asks for it.
    await fireEvent.keyDown(view.field, { key: ' ', ctrlKey: true })
    expect(screen.getByRole('listbox')).toBeInTheDocument()
  })

  it('says nothing of a sound expression, and shows a save\'s problems', async () => {
    const view = setup('status.contains("x")')
    expect(view.container.querySelector('.expression-findings')?.textContent?.trim()).toBe('')
    expect(view.container.querySelector('.expression-type')?.textContent?.trim()).toBe('')
    expect(view.field).toHaveAttribute('aria-invalid', 'false')
    await view.rerender({ problems: ['is empty'] })
    expect(view.field).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('is empty')).toBeInTheDocument()
  })

  it('shows problems at once on leaving the field', async () => {
    const view = setup()
    await type(view, 'nope')
    await fireEvent.blur(view.field)
    expect(screen.getByText('‘nope’ is not a value of this automation')).toBeInTheDocument()
  })
})
