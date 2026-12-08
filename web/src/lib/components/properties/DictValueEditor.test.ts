import { fireEvent, render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import PropertyValueEditorHarness from '@/test/PropertyValueEditorHarness.svelte'

function dict(value: Record<string, unknown>) {
  return { type: 'dict', value }
}

const text = (value: string) => ({ type: 'string', value })

function setup(initial: unknown, props: Record<string, unknown> = {}) {
  const onchange = vi.fn()
  const user = userEvent.setup()
  render(PropertyValueEditorHarness, { initial, onchange, ...props })
  return { onchange, user }
}

const keyField = (key: string) =>
  screen.getByRole('textbox', { name: `Key ${key}` })
const newKey = () => screen.getByRole('textbox', { name: 'New dictionary key' })

function valueField(key: string): HTMLInputElement {
  const field = keyField(key)
    .closest('.dict-entry')
    ?.querySelector<HTMLInputElement>('.dict-value input')
  if (!field) throw new Error(`No value field for ${key}`)
  return field
}

describe('DictValueEditor', () => {
  // FR-PROP-042
  it('shows the key, the type, and the value of each entry', () => {
    setup(dict({ owner: text('alice'), size: { type: 'integer', value: 3 } }))

    expect(keyField('owner')).toHaveValue('owner')
    expect(screen.getByRole('combobox', { name: 'Type of owner' })).toHaveValue(
      'string',
    )
    expect(valueField('owner')).toHaveValue('alice')
    expect(screen.getByRole('combobox', { name: 'Type of size' })).toHaveValue(
      'integer',
    )
    expect(valueField('size')).toHaveValue('3')
  })

  // FR-PROP-043
  it('renames an entry in place when its key is left', async () => {
    const { onchange, user } = setup(
      dict({ owner: text('alice'), stage: text('beta') }),
    )

    await user.clear(keyField('owner'))
    await user.type(screen.getByRole('textbox', { name: 'Key owner' }), 'lead')
    await user.tab()

    expect(onchange).toHaveBeenCalledOnce()
    const emitted = onchange.mock.calls[0]?.[0] as ReturnType<typeof dict>
    expect(Object.keys(emitted.value)).toEqual(['lead', 'stage'])
    expect(emitted.value.lead).toEqual(text('alice'))
    expect(keyField('lead')).toHaveValue('lead')
  })

  // FR-PROP-043
  it('renames once on Enter and moves to the value', async () => {
    const oninvalid = vi.fn()
    const { onchange, user } = setup(dict({ owner: text('alice') }), {
      oninvalid,
    })

    await user.click(keyField('owner'))
    await user.keyboard('{End}s{Enter}')

    expect(onchange).toHaveBeenCalledOnce()
    expect(onchange).toHaveBeenCalledWith(dict({ owners: text('alice') }))
    expect(valueField('owners')).toHaveFocus()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(oninvalid).not.toHaveBeenCalled()
  })

  // FR-PROP-043
  it('accepts a key that only an object prototype has', async () => {
    const { onchange, user } = setup(dict({ owner: text('alice') }))

    await user.click(newKey())
    await user.keyboard('constructor{Enter}')

    expect(onchange).toHaveBeenCalledWith(
      dict({ owner: text('alice'), constructor: text('') }),
    )
    expect(screen.queryByRole('alert')).toBeNull()
  })

  // FR-PROP-047
  it('reports done on Enter in the empty new-key field', async () => {
    const ondone = vi.fn()
    const { onchange, user } = setup(dict({ owner: text('alice') }), { ondone })

    await user.click(newKey())
    await user.keyboard('{Enter}')

    expect(ondone).toHaveBeenCalledOnce()
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-PROP-043
  it('keeps the value field focused when Tab renames the key', async () => {
    const { user } = setup(dict({ owner: text('alice') }))

    await user.click(keyField('owner'))
    await user.keyboard('{End}s')
    await user.tab()
    await user.tab()

    expect(valueField('owners')).toHaveFocus()
  })

  // FR-PROP-043
  it('refuses a key another entry uses', async () => {
    const oninvalid = vi.fn()
    const { onchange, user } = setup(
      dict({ owner: text('alice'), stage: text('beta') }),
      { oninvalid },
    )

    const field = keyField('owner')
    await user.clear(field)
    await user.type(field, 'stage{Enter}')

    expect(onchange).not.toHaveBeenCalled()
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent(
      'That key already exists.',
    )
    expect(oninvalid).toHaveBeenCalledWith(field, 'That key already exists.')
  })

  // FR-PROP-043
  it('refuses a blank key and puts the stored key back on Escape', async () => {
    const { onchange, user } = setup(dict({ owner: text('alice') }))

    const field = keyField('owner')
    await user.clear(field)
    await user.keyboard('{Enter}')
    expect(screen.getByRole('alert')).toHaveTextContent('A key cannot be blank.')

    await user.keyboard('{Escape}')
    expect(field).toHaveValue('owner')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(onchange).not.toHaveBeenCalled()
  })

  // FR-PROP-044
  it('moves to the new-key field on Enter in a value', async () => {
    const { onchange, user } = setup(dict({ owner: text('') }))

    await user.click(valueField('owner'))
    await user.keyboard('alice{Enter}')

    expect(onchange).toHaveBeenCalledWith(dict({ owner: text('alice') }))
    expect(newKey()).toHaveFocus()
  })

  // FR-PROP-023, FR-PROP-044
  it('fills several entries from the keyboard alone', async () => {
    const { onchange, user } = setup(dict({}))

    await user.click(newKey())
    await user.keyboard('env{Enter}')
    await vi.waitFor(() => expect(valueField('env')).toHaveFocus())
    await user.keyboard('prod{Enter}region{Enter}')
    await vi.waitFor(() => expect(valueField('region')).toHaveFocus())
    await user.keyboard('eu{Enter}')

    expect(onchange).toHaveBeenLastCalledWith(
      dict({ env: text('prod'), region: text('eu') }),
    )
    expect(newKey()).toHaveFocus()
  })

  // FR-PROP-045
  it('adds one text entry per pasted line', async () => {
    const { onchange, user } = setup(dict({ owner: text('alice') }))

    await user.click(newKey())
    await user.paste('env: prod\nregion = eu\n')

    expect(onchange).toHaveBeenCalledOnce()
    expect(onchange).toHaveBeenCalledWith(
      dict({ owner: text('alice'), env: text('prod'), region: text('eu') }),
    )
  })

  // FR-PROP-045
  it('adds nothing when a pasted key is already used', async () => {
    const { onchange, user } = setup(dict({ owner: text('alice') }))

    await user.click(newKey())
    await user.paste('env: prod\nowner: bob')

    expect(onchange).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(
      'That key already exists. (owner)',
    )
  })

  // FR-PROP-046
  it('keeps a value the new type can read when the type changes', async () => {
    const { onchange } = setup(dict({ size: text('12'), note: text('soon') }))

    await fireEvent.change(screen.getByRole('combobox', { name: 'Type of size' }), {
      target: { value: 'integer' },
    })
    expect(onchange).toHaveBeenLastCalledWith(
      dict({ size: { type: 'integer', value: 12 }, note: text('soon') }),
    )

    await fireEvent.change(screen.getByRole('combobox', { name: 'Type of note' }), {
      target: { value: 'integer' },
    })
    expect(onchange).toHaveBeenLastCalledWith(
      dict({
        size: { type: 'integer', value: 12 },
        note: { type: 'integer', value: null },
      }),
    )
  })

  // FR-PROP-042
  it('edits a list nested in an entry', async () => {
    const { onchange, user } = setup(
      dict({ tags: { type: 'list', item_type: 'string', value: ['red'] } }),
    )

    await user.click(screen.getByRole('textbox', { name: 'New list item' }))
    await user.keyboard('green{Enter}')

    expect(onchange).toHaveBeenCalledWith(
      dict({
        tags: { type: 'list', item_type: 'string', value: ['red', 'green'] },
      }),
    )
  })

  it('removes an entry and keeps focus in the editor', async () => {
    const { onchange, user } = setup(
      dict({ owner: text('alice'), stage: text('beta') }),
    )

    await user.click(screen.getByRole('button', { name: 'Remove entry owner' }))

    expect(onchange).toHaveBeenCalledWith(dict({ stage: text('beta') }))
    expect(newKey()).toHaveFocus()
  })

  // FR-PROP-005
  it('offers a reader no way to add, rename, or remove', () => {
    setup(dict({ owner: text('alice') }), { readOnly: true })

    expect(keyField('owner')).toHaveAttribute('readonly')
    expect(screen.getByRole('combobox', { name: 'Type of owner' })).toBeDisabled()
    expect(screen.queryByRole('textbox', { name: 'New dictionary key' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove entry owner' })).toBeNull()
  })
})
