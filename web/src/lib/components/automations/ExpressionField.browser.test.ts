import type { Editor } from '@tiptap/core'
import { cleanup, render, screen, waitFor, within } from '@testing-library/svelte'
import { tick } from 'svelte'
import { userEvent } from 'vitest/browser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Checked, Completion, Diagnostic, DslType } from '@/lib/models/automations'
import { userCall } from '@/lib/models/expressionDocument'
import { userId } from '@/lib/models/ids'
import type { MentionUser } from '@/lib/models/users'
import ExpressionField from './ExpressionField.svelte'

/*
 * FR-AUTO-049, FR-AUTO-109, FR-AUTO-110 (DR-0069) in Chromium: what jsdom
 * cannot do. `@` lists the users, typing narrows them, the arrows move and
 * Enter writes a mention and `user("<id>")`; a mention is deleted whole and
 * the arrows never stop inside it; a suggestion and a problem after a
 * mention land on the right text; Escape closes the list and nothing else;
 * Enter at the end shows a new line; a pasted `user("<id>")` becomes a
 * mention and a copied mention is its id; HTML whose id is no user's id
 * stays text; pasted and dropped line breaks are kept; undo and redo.
 */

const ADA = userId('0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b')
const BOB = userId('1c8f4a5b-0d3e-4f2a-9b7c-6d5e4f3a2b1c')
const ada: MentionUser = { id: ADA, username: 'ada_l', first_name: 'Ada', last_name: 'Lovelace' }
const bob: MentionUser = { id: BOB, username: 'bob' }
const env: Record<string, DslType> = { status: { type: 'string' }, owner: { type: 'user' } }

function check(expression: string): Checked {
  const diagnostics: Diagnostic[] = []
  const nope = expression.indexOf('nope')
  if (nope >= 0) {
    diagnostics.push({ from: nope, to: nope + 4, severity: 'error', message: '‘nope’ is not a value of this automation' })
  }
  return { type: { type: 'boolean' }, type_name: 'a boolean', understood: true, diagnostics }
}

/** `status` for a word it starts with. */
function complete(expression: string, cursor: number): Completion[] {
  const word = /[A-Za-z_]+$/.exec(expression.slice(0, cursor))?.[0] ?? ''
  if (word === '' || !'status'.startsWith(word)) return []
  return [
    { label: 'status', kind: 'value', detail: 'text', info: 'The page’s status.', insert: 'status', from: cursor - word.length, to: cursor },
  ]
}

async function setup(value = '') {
  const onchange = vi.fn()
  const view = render(ExpressionField, {
    value,
    env,
    expected: { type: 'boolean' },
    ariaLabel: 'If 1',
    users: [ada, bob],
    currentUser: bob,
    check,
    complete,
    onchange: (next: string) => {
      onchange(next)
      // The owner keeps the value; hand it back as the page does.
      void view.rerender({ value: next })
    },
  })
  const field = await waitFor(() => {
    const element = screen.getByRole('textbox', { name: 'If 1' }) as HTMLElement & { editor?: Editor }
    if (!element.editor) throw new Error('not loaded')
    return element as HTMLElement & { editor: Editor }
  })
  return { ...view, field, onchange }
}

/** Puts the caret at the end of the field. */
async function toEnd(field: HTMLElement): Promise<void> {
  await userEvent.click(field)
  await userEvent.keyboard('{Control>}{End}{/Control}')
}

describe('ExpressionField in a browser', () => {
  afterEach(() => cleanup())

  // FR-AUTO-109
  it('picks a user after @ with the keys and writes their id', async () => {
    const { field, onchange } = await setup()
    await userEvent.click(field)
    await userEvent.keyboard('owner == @')
    const list = await screen.findByRole('listbox', { name: 'Users' })
    expect(within(list).getAllByRole('option')).toHaveLength(2)
    // The writer first.
    expect(within(list).getAllByRole('option')[0]).toHaveAccessibleName('@bob you')
    // Narrowed by name: `a` is in Ada's, not in Bob's.
    await userEvent.keyboard('a')
    await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(1))
    await userEvent.keyboard('{Backspace}')
    await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(2))
    await userEvent.keyboard('{ArrowDown}')
    expect(within(screen.getByRole('listbox')).getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true')
    expect(field.getAttribute('aria-activedescendant')).toBe(within(screen.getByRole('listbox')).getAllByRole('option')[1].id)
    await userEvent.keyboard('{Enter}')

    expect(onchange).toHaveBeenLastCalledWith(`owner == ${userCall(ADA)}`)
    expect(screen.queryByRole('listbox')).toBeNull()
    const mention = field.querySelector('.user-mention')
    expect(mention).toHaveTextContent('@ada_l')
    expect(mention).toHaveAttribute('contenteditable', 'false')
    // The caret is after the mention: typing goes on from there.
    await userEvent.keyboard(' ')
    expect(onchange).toHaveBeenLastCalledWith(`owner == ${userCall(ADA)} `)
  })

  // FR-AUTO-110
  it('deletes a mention whole and steps over it with the arrows', async () => {
    const { field, onchange } = await setup(`(${userCall(ADA)})`)
    await toEnd(field)
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}')
    // Next to it, the mention is taken whole, never entered.
    expect(field.querySelector('.user-mention')).toHaveClass('ProseMirror-selectednode')
    await userEvent.keyboard('{ArrowLeft} ')
    expect(onchange).toHaveBeenLastCalledWith(`( ${userCall(ADA)})`)

    await toEnd(field)
    await userEvent.keyboard('{Backspace}{Backspace}')
    expect(onchange).toHaveBeenLastCalledWith('( ')
    expect(field.querySelector('.user-mention')).toBeNull()
  })

  // FR-AUTO-110: offsets in the text cross the mention as its id's length.
  it('writes a suggestion after a mention over the word being written', async () => {
    const { field, onchange } = await setup(`${userCall(ADA)} == sta`)
    await toEnd(field)
    await userEvent.keyboard('t')
    await screen.findByRole('listbox', { name: 'Suggestions' })
    await userEvent.keyboard('{Enter}')
    expect(onchange).toHaveBeenLastCalledWith(`${userCall(ADA)} == status`)
    expect(field).toHaveTextContent('@ada_l == status')
  })

  // FR-AUTO-049, FR-AUTO-110
  it('underlines a problem after a mention at its own text', async () => {
    const { field } = await setup(`owner == ${userCall(ADA)} && nope`)
    const mark = await waitFor(() => {
      const found = field.querySelector('.expression-mark.error')
      if (!found) throw new Error('not marked')
      return found
    })
    expect(mark.textContent).toBe('nope')
    expect(getComputedStyle(mark).textDecorationStyle).toBe('wavy')
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('‘nope’ is not a value of this automation')).toBeInTheDocument()
  })

  // FR-AUTO-049
  it('closes only the list with Escape', async () => {
    const { field } = await setup()
    const reached: KeyboardEvent[] = []
    const listen = (event: KeyboardEvent) => {
      if (event.key === 'Escape') reached.push(event)
    }
    document.addEventListener('keydown', listen)
    try {
      await userEvent.click(field)
      await userEvent.keyboard('sta')
      await screen.findByRole('listbox')
      await userEvent.keyboard('{Escape}')
      expect(screen.queryByRole('listbox')).toBeNull()
      expect(reached).toHaveLength(0)
      // With no list open, Escape is the page's or the dialog's.
      await userEvent.keyboard('{Escape}')
      expect(reached).toHaveLength(1)
      expect(reached[0].defaultPrevented).toBe(false)
    } finally {
      document.removeEventListener('keydown', listen)
    }
  })

  // FR-AUTO-049: an expression may run over lines.
  it('shows a new line written at the end', async () => {
    const { field, onchange } = await setup()
    await userEvent.click(field)
    await userEvent.keyboard('x')
    const oneLine = field.getBoundingClientRect().height
    await userEvent.keyboard('{Enter}')
    expect(onchange).toHaveBeenLastCalledWith('x\n')
    await tick()
    expect(field.getBoundingClientRect().height).toBeGreaterThan(oneLine)
    await userEvent.keyboard('y')
    expect(onchange).toHaveBeenLastCalledWith('x\ny')
  })

  // FR-AUTO-110: the clipboard's text holds the id.
  it('reads a pasted user as a mention and copies a mention as its id', async () => {
    const { field, onchange } = await setup()
    await userEvent.click(field)
    const pasted = new DataTransfer()
    pasted.setData('text/plain', `x == ${userCall(BOB)}`)
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: pasted, bubbles: true, cancelable: true }))
    await tick()
    expect(onchange).toHaveBeenLastCalledWith(`x == ${userCall(BOB)}`)
    expect(field.querySelector('.user-mention')).toHaveTextContent('@bob')

    await userEvent.keyboard('{Control>}a{/Control}')
    const copied = new DataTransfer()
    field.dispatchEvent(new ClipboardEvent('copy', { clipboardData: copied, bubbles: true, cancelable: true }))
    expect(copied.getData('text/plain')).toBe(`x == ${userCall(BOB)}`)
  })

  // FR-AUTO-110: HTML with no plain text is read by the schema, which
  // takes a mention only with a user's id.
  it('reads a pasted HTML mention as one only with a user\'s id', async () => {
    const { field, onchange } = await setup()
    await userEvent.click(field)
    const paste = (html: string) => {
      const data = new DataTransfer()
      data.setData('text/html', html)
      field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    }
    paste('<span data-user-id="not-an-id">@someone</span>')
    await tick()
    expect(onchange).toHaveBeenLastCalledWith('@someone')
    expect(field.querySelector('.user-mention')).toBeNull()
    await userEvent.keyboard('{Control>}a{/Control}{Backspace}')
    paste(`<span data-user-id="${ADA}">@ada_l</span>`)
    await tick()
    expect(onchange).toHaveBeenLastCalledWith(userCall(ADA))
    expect(field.querySelector('.user-mention')).toHaveTextContent('@ada_l')
  })

  // FR-AUTO-110: text from elsewhere, pasted or dropped, keeps its line
  // breaks as the field writes them and its users as mentions.
  it('keeps the line breaks of pasted and dropped text', async () => {
    const { field, onchange } = await setup()
    await userEvent.click(field)
    const pasted = new DataTransfer()
    pasted.setData('text/plain', 'a\r\nb\rc')
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: pasted, bubbles: true, cancelable: true }))
    await tick()
    expect(onchange).toHaveBeenLastCalledWith('a\nb\nc')

    await userEvent.keyboard('{Control>}a{/Control}{Backspace}')
    const dropped = new DataTransfer()
    dropped.setData('text/plain', `x == ${userCall(BOB)}\r\ny`)
    const box = field.getBoundingClientRect()
    field.dispatchEvent(
      new DragEvent('drop', {
        dataTransfer: dropped,
        clientX: box.left + 12,
        clientY: box.top + box.height / 2,
        bubbles: true,
        cancelable: true,
      }),
    )
    await tick()
    expect(onchange).toHaveBeenLastCalledWith(`x == ${userCall(BOB)}\ny`)
    expect(field.querySelector('.user-mention')).toHaveTextContent('@bob')
  })

  // FR-AUTO-110: a mention dragged inside the field moves, whole and once.
  it('moves a dragged mention without copying it', async () => {
    const { field, onchange } = await setup(`(${userCall(ADA)}) == y `)
    const { editor } = field
    editor.commands.setTextSelection({ from: 2, to: 3 })
    const mention = field.querySelector('.user-mention') as HTMLElement
    const from = mention.getBoundingClientRect()
    const data = new DataTransfer()
    const at = (box: DOMRect | { left: number; top: number; height: number; width: number }) => ({
      clientX: box.left + box.width / 2,
      clientY: box.top + box.height / 2,
    })
    mention.dispatchEvent(new DragEvent('dragstart', { dataTransfer: data, bubbles: true, cancelable: true, ...at(from) }))
    const end = editor.view.coordsAtPos(editor.state.doc.content.size - 1)
    field.dispatchEvent(
      new DragEvent('drop', {
        dataTransfer: data,
        bubbles: true,
        cancelable: true,
        clientX: end.right + 2,
        clientY: (end.top + end.bottom) / 2,
      }),
    )
    await tick()
    expect(onchange).toHaveBeenLastCalledWith(`() == y ${userCall(ADA)}`)
    expect(field.querySelectorAll('.user-mention')).toHaveLength(1)
    // What was dropped ends where the field does.
    expect(editor.state.selection.to).toBe(editor.state.doc.content.size - 1)
  })

  // FR-AUTO-109: undo takes back a pick that wrote over `user(`, apart
  // from what was typed some time before it.
  it('undoes a pick that wrote over user(', async () => {
    const { field, onchange } = await setup()
    await userEvent.click(field)
    await userEvent.keyboard('user(@')
    await screen.findByRole('listbox', { name: 'Users' })
    // Past the history's grouping of edits close in time.
    await new Promise((resolve) => setTimeout(resolve, 600))
    await userEvent.keyboard('{Enter}')
    expect(onchange).toHaveBeenLastCalledWith(userCall(BOB))
    await userEvent.keyboard('{Control>}z{/Control}')
    expect(onchange).toHaveBeenLastCalledWith('user(@')
    expect(field.querySelector('.user-mention')).toBeNull()
  })

  it('undoes and redoes a picked user', async () => {
    const { field, onchange } = await setup()
    await userEvent.click(field)
    await userEvent.keyboard('@ad')
    await screen.findByRole('listbox', { name: 'Users' })
    await userEvent.keyboard('{Enter}')
    expect(onchange).toHaveBeenLastCalledWith(userCall(ADA))
    await userEvent.keyboard('{Control>}z{/Control}')
    // Back to before the pick (with what was typed just before it, one step).
    expect(onchange.mock.lastCall?.[0]).not.toContain('user(')
    expect(field.querySelector('.user-mention')).toBeNull()
    await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}')
    expect(onchange).toHaveBeenLastCalledWith(userCall(ADA))
    expect(field.querySelector('.user-mention')).toHaveTextContent('@ada_l')
  })
})
