import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import PropertyValueEditorHarness from '@/test/PropertyValueEditorHarness.svelte'

function list(itemType: string, value: unknown[]) {
  return { type: 'list', item_type: itemType, value }
}

function setup(initial: unknown, props: Record<string, unknown> = {}) {
  const onchange = vi.fn()
  const user = userEvent.setup()
  render(PropertyValueEditorHarness, { initial, onchange, ...props })
  return { onchange, user }
}

const draft = () => screen.getByRole('textbox', { name: 'New list item' })
const item = (position: number) =>
  screen.getByRole('textbox', { name: `List item ${position}` })

describe('ListValueEditor', () => {
  // FR-PROP-035
  it('shows one field per item and one for the next item', () => {
    setup(list('string', ['alpha', 'beta']))

    expect(item(1)).toHaveValue('alpha')
    expect(item(2)).toHaveValue('beta')
    expect(draft()).toHaveValue('')
    expect(screen.queryByRole('textbox', { name: 'List item 3' })).toBeNull()
  })

  // FR-PROP-036
  it('appends the draft on Enter and keeps focus in the emptied field', async () => {
    const { onchange, user } = setup(list('string', ['alpha']))

    await user.click(draft())
    await user.keyboard('beta{Enter}gamma{Enter}')

    expect(onchange).toHaveBeenLastCalledWith(
      list('string', ['alpha', 'beta', 'gamma']),
    )
    expect(draft()).toHaveValue('')
    expect(draft()).toHaveFocus()
    expect(item(3)).toHaveValue('gamma')
  })

  // FR-PROP-036
  it('appends the draft from the add control', async () => {
    const { onchange, user } = setup(list('integer', [1]))

    await user.type(draft(), '2')
    await user.click(screen.getByRole('button', { name: 'Add item' }))

    expect(onchange).toHaveBeenCalledOnce()
    expect(onchange).toHaveBeenCalledWith(list('integer', [1, 2]))
    expect(draft()).toHaveFocus()
  })

  // FR-PROP-036
  it('keeps a draft the item type cannot read, with the reason', async () => {
    const oninvalid = vi.fn()
    const { onchange, user } = setup(list('integer', [1]), { oninvalid })

    await user.click(draft())
    await user.keyboard('two{Enter}')

    expect(onchange).not.toHaveBeenCalled()
    expect(draft()).toHaveValue('two')
    expect(draft()).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a number')
    expect(oninvalid).toHaveBeenCalledWith(draft(), 'Enter a number')

    await user.keyboard('{Backspace}{Backspace}{Backspace}2{Enter}')
    expect(onchange).toHaveBeenCalledWith(list('integer', [1, 2]))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  // FR-PROP-037
  it('appends one item per pasted line', async () => {
    const { onchange, user } = setup(list('string', ['alpha']))

    await user.click(draft())
    await user.paste('beta\n\n gamma \r\ndelta\n')

    expect(onchange).toHaveBeenCalledOnce()
    expect(onchange).toHaveBeenCalledWith(
      list('string', ['alpha', 'beta', 'gamma', 'delta']),
    )
    expect(draft()).toHaveValue('')
  })

  // FR-PROP-037
  it('appends nothing when a pasted line is not valid', async () => {
    const { onchange, user } = setup(list('integer', [1]))

    await user.click(draft())
    await user.paste('2\nthree\n4')

    expect(onchange).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a number: three')
  })

  // FR-PROP-038
  it('appends the draft when the field is left', async () => {
    const { onchange, user } = setup(list('string', []))

    await user.type(draft(), 'alpha')
    await user.tab()

    expect(onchange).toHaveBeenCalledWith(list('string', ['alpha']))
  })

  // FR-PROP-039
  it('removes an item whose text was cleared', async () => {
    const { onchange, user } = setup(list('string', ['alpha', 'beta', 'gamma']))

    await user.clear(item(2))
    await user.click(item(3))

    expect(onchange).toHaveBeenCalledWith(list('string', ['alpha', 'gamma']))
    // The field the writer moved to is still theirs.
    expect(screen.getByRole('textbox', { name: 'List item 2' })).toHaveFocus()
    expect(item(2)).toHaveValue('gamma')
  })

  // FR-PROP-039
  it('removes an empty item on Backspace and keeps focus in the list', async () => {
    const { onchange, user } = setup(list('string', ['alpha', '']))

    await user.click(item(2))
    await user.keyboard('{Backspace}')

    expect(onchange).toHaveBeenCalledOnce()
    expect(onchange).toHaveBeenCalledWith(list('string', ['alpha']))
    expect(item(1)).toHaveFocus()
  })

  // FR-PROP-039
  it('saves once and keeps focus when Enter removes a cleared item', async () => {
    const { onchange, user } = setup(list('string', ['alpha', 'beta']))

    await user.clear(item(2))
    await user.keyboard('{Enter}')

    expect(onchange).toHaveBeenCalledOnce()
    expect(onchange).toHaveBeenCalledWith(list('string', ['alpha']))
    expect(item(1)).toHaveFocus()
  })

  // FR-PROP-039
  it('keeps focus in the list when a cleared item is left for its own remove control', async () => {
    const { onchange, user } = setup(list('string', ['alpha', 'beta', 'gamma']))

    await user.clear(item(2))
    await user.click(screen.getByRole('button', { name: 'Remove item 2' }))

    expect(onchange).toHaveBeenCalledOnce()
    expect(onchange).toHaveBeenCalledWith(list('string', ['alpha', 'gamma']))
    expect(document.activeElement).not.toBe(document.body)
    expect(
      screen.getByRole('group', { name: 'List items' }),
    ).toContainElement(document.activeElement as HTMLElement)
  })

  // FR-PROP-039
  it('keeps the field a writer moved to when the save takes a round trip', async () => {
    const { user } = setup(list('string', ['alpha', 'beta']), { delayed: true })

    await user.click(item(2))
    await user.click(screen.getByRole('button', { name: 'Remove item 1' }))
    const kept = document.activeElement
    expect(kept).toHaveValue('beta')

    await vi.waitFor(() =>
      expect(screen.queryByRole('textbox', { name: 'List item 2' })).toBeNull(),
    )
    expect(kept).toBeInTheDocument()
    expect(kept).toHaveFocus()
    expect(item(1)).toBe(kept)
  })

  // FR-PROP-036
  it('keeps the reason for a refused item while another item is saved', async () => {
    const { onchange, user } = setup(list('integer', [1, 2]))

    await user.clear(item(1))
    await user.type(item(1), 'one')
    await user.click(item(2))
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a number')

    await user.keyboard('{End}5')
    await user.click(draft())

    expect(onchange).toHaveBeenLastCalledWith(list('integer', [1, 25]))
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a number')
    expect(item(1)).toHaveAttribute('aria-invalid', 'true')
  })

  // FR-PROP-034
  it('saves nothing for text that reads as the stored item', async () => {
    const { onchange, user } = setup(
      list('coordinates', [{ lat: 1, lng: 2 }]),
    )

    await user.clear(item(1))
    await user.type(item(1), '1,2')
    await user.tab()

    expect(onchange).not.toHaveBeenCalled()
    expect(item(1)).toHaveValue('1, 2')
  })

  // FR-PROP-041
  it('leaves Alt and an arrow to move by a word where they do that', async () => {
    const platform = vi
      .spyOn(navigator, 'platform', 'get')
      .mockReturnValue('MacIntel')
    const { onchange, user } = setup(list('string', ['two words', 'beta']))

    await user.click(item(1))
    await user.keyboard('{Home}{Alt>}{ArrowRight}{/Alt}')
    expect(onchange).not.toHaveBeenCalled()

    await user.keyboard('{End}{Alt>}{ArrowRight}{/Alt}')
    expect(onchange).toHaveBeenCalledWith(list('string', ['beta', 'two words']))
    platform.mockRestore()
  })

  // FR-PROP-039
  it('removes an item from its remove control', async () => {
    const { onchange, user } = setup(list('string', ['alpha', 'beta']))

    await user.click(screen.getByRole('button', { name: 'Remove item 1' }))

    expect(onchange).toHaveBeenCalledWith(list('string', ['beta']))
    expect(item(1)).toHaveValue('beta')
  })

  // FR-PROP-040
  it('moves focus to the last item on Backspace in the empty draft', async () => {
    const { onchange, user } = setup(list('string', ['alpha', 'beta']))

    await user.click(draft())
    await user.keyboard('{Backspace}')

    expect(item(2)).toHaveFocus()
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-PROP-040
  it('moves between item fields with the arrows at the ends of the text', async () => {
    const { onchange, user } = setup(list('string', ['ab', 'cd']))

    await user.click(item(2))
    await user.keyboard('{Home}{ArrowLeft}')
    expect(item(1)).toHaveFocus()

    // The caret arrives at the end, so the first Right arrow already leaves.
    await user.keyboard('{ArrowRight}')
    expect(item(2)).toHaveFocus()
    await user.keyboard('{End}{ArrowRight}')
    expect(draft()).toHaveFocus()
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-PROP-040
  it('keeps the arrows inside the text until the caret reaches its end', async () => {
    const { user } = setup(list('string', ['ab', 'cd']))

    await user.click(item(2))
    await user.keyboard('{End}{ArrowLeft}')

    expect(item(2)).toHaveFocus()
  })

  // FR-PROP-041
  it('moves an item with Alt and an arrow and keeps focus on it', async () => {
    const { onchange, user } = setup(list('string', ['alpha', 'beta', 'gamma']))

    await user.click(item(1))
    await user.keyboard('{Alt>}{ArrowRight}{/Alt}')

    expect(onchange).toHaveBeenLastCalledWith(
      list('string', ['beta', 'alpha', 'gamma']),
    )
    expect(item(2)).toHaveFocus()
    expect(item(2)).toHaveValue('alpha')

    await user.keyboard('{Alt>}{ArrowRight}{/Alt}')
    expect(onchange).toHaveBeenLastCalledWith(
      list('string', ['beta', 'gamma', 'alpha']),
    )
    expect(item(3)).toHaveFocus()

    await user.keyboard('{Alt>}{ArrowRight}{/Alt}')
    expect(onchange).toHaveBeenCalledTimes(2)
  })

  // FR-PROP-047
  it('reports done on Enter in the empty draft', async () => {
    const ondone = vi.fn()
    const { onchange, user } = setup(list('string', ['alpha']), { ondone })

    await user.click(draft())
    await user.keyboard('{Enter}')

    expect(ondone).toHaveBeenCalledOnce()
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-PROP-036
  it('drops the draft on Escape', async () => {
    const { onchange, user } = setup(list('string', ['alpha']))

    await user.type(draft(), 'beta')
    await user.keyboard('{Escape}')
    await user.tab()

    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-PROP-007
  it('adds an unchecked item to a list of booleans', async () => {
    const { onchange, user } = setup(list('boolean', [true]))

    expect(screen.queryByRole('textbox', { name: 'New list item' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Add item' }))

    expect(onchange).toHaveBeenCalledWith(list('boolean', [true, false]))
    expect(screen.getByRole('checkbox', { name: 'List item 2' })).toHaveFocus()
  })

  // FR-PROP-005
  it('offers nothing to add or remove to a reader', () => {
    setup(list('string', ['alpha']), { readOnly: true })

    expect(item(1)).toHaveAttribute('readonly')
    expect(screen.queryByRole('textbox', { name: 'New list item' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add item' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove item 1' })).toBeNull()
  })

  // FR-PROP-108
  it('renders only one remove control per reference chip without a duplicate clear button', () => {
    setup(list('reference', [{ $ref: 'doc-1' }]), {
      documents: [{ id: 'doc-1', title: 'Roadmap' }],
    })

    expect(
      screen.getByRole('button', { name: 'Remove item 1' }),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Clear reference' }),
    ).toBeNull()
  })
})
