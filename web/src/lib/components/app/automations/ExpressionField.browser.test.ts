import type { Editor } from '@tiptap/core'
import { cleanup, render, screen, waitFor, within } from '@testing-library/svelte'
import { tick } from 'svelte'
import { userEvent } from 'vitest/browser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Checked, Completion, Diagnostic, DslType } from '@/lib/models/automations/automations'
import { userCall } from '@/lib/models/automations/expressionDocument'
import { userId } from '@/lib/models/ids'
import type { MentionUser } from '@/lib/models/workspace/users'
import ExpressionField from './ExpressionField.svelte'

/*
 * FR-AUTO-049, FR-AUTO-109, FR-AUTO-110 (DR-0069) in Chromium: what jsdom
 * cannot do. `@` lists the users, typing narrows them, the arrows move and
 * Enter writes a mention and `user("<id>")`; a mention is deleted whole and
 * the arrows never stop inside it; a suggestion and a problem after a
 * mention land on the right text; a problem's mark, on text or a mention,
 * is only an underline that stays within its line on an expression of
 * several lines; Escape closes the list and nothing else;
 * Enter at the end shows a new line; a pasted `user("<id>")` becomes a
 * mention and a copied mention is its id; HTML whose id is no user's id
 * stays text; pasted and dropped line breaks are kept; undo and redo.
 */

const ADA = userId('0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b')
const BOB = userId('1c8f4a5b-0d3e-4f2a-9b7c-6d5e4f3a2b1c')
const ada: MentionUser = { id: ADA, username: 'ada_l', first_name: 'Ada', last_name: 'Lovelace' }
const bob: MentionUser = { id: BOB, username: 'bob' }
const env: Record<string, DslType> = { status: { type: 'string' }, owner: { type: 'user' } }

/** Names that are a problem wherever they are written. */
const UNKNOWN = /\b(?:nope|foo|bar)\b/g

function check(expression: string): Checked {
  const diagnostics: Diagnostic[] = []
  for (const match of expression.matchAll(UNKNOWN)) {
    const [name] = match
    diagnostics.push({
      from: match.index,
      to: match.index + name.length,
      severity: 'error',
      message: `‘${name}’ is not a value of this automation`,
    })
  }
  // A user added to something: the problem is the whole `user("<id>")`.
  const added = expression.indexOf(`owner + ${userCall(ADA)}`)
  if (added >= 0) {
    const from = added + 'owner + '.length
    diagnostics.push({ from, to: from + userCall(ADA).length, severity: 'error', message: 'a user cannot be added' })
  }
  return { type: { type: 'boolean' }, type_name: 'a boolean', understood: true, diagnostics }
}

/** The box of the `nth` place `text` is written inside one of the field's text nodes. */
function textBox(field: HTMLElement, text: string, nth = 0): DOMRect {
  const walker = document.createTreeWalker(field, NodeFilter.SHOW_TEXT)
  let seen = 0
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const content = node.textContent ?? ''
    for (let at = content.indexOf(text); at >= 0; at = content.indexOf(text, at + 1)) {
      if (seen === nth) {
        const range = document.createRange()
        range.setStart(node, at)
        range.setEnd(node, at + text.length)
        return range.getBoundingClientRect()
      }
      seen += 1
    }
  }
  throw new Error(`‘${text}’ is not in the field`)
}

/** Whether two boxes share any height: on lines of their own, one covers the other. */
function overlapping(above: DOMRect, below: DOMRect): boolean {
  return above.top < below.bottom && below.top < above.bottom
}

/** A mark is only a line under its text: none of the page's boxes, and no taller than its line. */
function expectOnlyUnderlined(mark: Element, lineHeight: number): void {
  expect(mark).not.toHaveClass('error')
  expect(mark).not.toHaveClass('warning')
  const style = getComputedStyle(mark)
  expect(style.paddingTop).toBe('0px')
  expect(style.paddingBottom).toBe('0px')
  expect(style.textDecorationLine).toBe('underline')
  expect(style.textDecorationStyle).toBe('wavy')
  expect(mark.getBoundingClientRect().height).toBeLessThanOrEqual(lineHeight)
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
      const found = field.querySelector('.expression-mark-error')
      if (!found) throw new Error('not marked')
      return found
    })
    expect(mark.textContent).toBe('nope')
    expect(getComputedStyle(mark).textDecorationStyle).toBe('wavy')
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('‘nope’ is not a value of this automation')).toBeInTheDocument()
  })

  // FR-AUTO-049: a mark is only the line under what is wrong. It takes none
  // of the page's utility rules (a padded `.error` box), so on an expression
  // of several lines it never covers the text of the lines around it.
  it('marks a problem on each line without covering the lines around it', async () => {
    const { field } = await setup('nope == "Done"\n|| foo > 3\n|| bar')
    const marks = await waitFor(() => {
      const found = [...field.querySelectorAll('.expression-mark')]
      if (found.length < 3) throw new Error('not marked')
      return found
    })
    expect(marks.map((mark) => mark.textContent)).toEqual(['nope', 'foo', 'bar'])
    const lineHeight = parseFloat(getComputedStyle(field).lineHeight)
    for (const mark of marks) {
      expect(mark).toHaveClass('expression-mark-error')
      expectOnlyUnderlined(mark, lineHeight)
      const style = getComputedStyle(mark)
      expect(style.padding).toBe('0px')
      expect(style.backgroundColor).toBe('rgba(0, 0, 0, 0)')
      expect(style.borderRadius).toBe('0px')
    }
    const [nope, foo, bar] = marks.map((mark) => mark.getBoundingClientRect())
    const first = [textBox(field, ' == "Done"')]
    const second = [textBox(field, '||', 0), textBox(field, ' > 3')]
    const third = [textBox(field, '||', 1)]
    for (const text of second) {
      expect(overlapping(nope, text)).toBe(false)
      expect(overlapping(bar, text)).toBe(false)
    }
    for (const text of [...first, ...third]) expect(overlapping(foo, text)).toBe(false)
  })

  // FR-AUTO-049, FR-AUTO-110: a mention with a problem keeps its own chip,
  // underlined, within its line.
  it('marks a problem on a mention without covering the lines around it', async () => {
    const { field } = await setup(`owner == ${userCall(BOB)}\n|| owner + ${userCall(ADA)}\n|| x`)
    const marked = await waitFor(() => {
      const found = field.querySelector(`.user-mention[data-user-id="${ADA}"]`)
      if (!found?.classList.contains('expression-mark-error')) throw new Error('not marked')
      return found
    })
    const unmarked = field.querySelector(`.user-mention[data-user-id="${BOB}"]`) as Element
    expect(unmarked).not.toHaveClass('expression-mark')
    expectOnlyUnderlined(marked, parseFloat(getComputedStyle(field).lineHeight))
    // The chip as it is unmarked: its own padding, corners, and colours.
    const chip = getComputedStyle(unmarked)
    const style = getComputedStyle(marked)
    for (const property of ['padding', 'borderRadius', 'backgroundColor', 'color'] as const) {
      expect(style[property]).toBe(chip[property])
    }
    const box = marked.getBoundingClientRect()
    for (const text of [textBox(field, 'owner =='), unmarked.getBoundingClientRect(), textBox(field, '|| x')]) {
      expect(overlapping(box, text)).toBe(false)
    }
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
