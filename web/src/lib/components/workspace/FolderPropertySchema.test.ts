import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { WORKSPACE_FOLDER_KEY } from '@/lib/models/ids'
import { resolveFolderPropertySchema } from '@/lib/models/workspace/propertySchemas'
import FolderPropertySchema from './FolderPropertySchema.svelte'

const CHILD_FOLDER = `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000002`

describe('FolderPropertySchema', () => {
  it('locks inherited parent and workspace structural properties and prevents overriding them', async () => {
    const onsave = vi.fn()
    const schema = resolveFolderPropertySchema(CHILD_FOLDER, [
      {
        folder_key: WORKSPACE_FOLDER_KEY,
        version: 2,
        updated_at: '2026-12-14T00:00:00Z',
        entries: [
          {
            name: 'Status',
            type: 'enum',
            options: ['todo', 'doing', 'done'],
          },
        ],
      },
    ])

    render(FolderPropertySchema, {
      schema,
      canEdit: true,
      isEmpty: true,
      folderNameByKey: (key) =>
        key === WORKSPACE_FOLDER_KEY ? 'Workspace' : 'Projects',
      onsave,
    })

    await fireEvent.click(
      screen.getByRole('button', { name: /Property schema/i }),
    )

    const statusRow = screen.getByText('Status').closest('tr')
    expect(statusRow).not.toBeNull()
    expect(within(statusRow!).getByText('Enum<String>')).toBeVisible()
    expect(within(statusRow!).getByText('todo')).toBeVisible()
    expect(within(statusRow!).getByText('doing')).toBeVisible()
    expect(within(statusRow!).getByText('done')).toBeVisible()
    expect(
      within(statusRow!).getByText('Inherited from Workspace'),
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Remove property Status' }),
    ).toBeNull()
    expect(
      screen.getByText(/Workspace structural properties \(9 locked\)/i),
    ).toBeVisible()
    const createdRow = screen.getByText('created_at').closest('tr')
    expect(createdRow).not.toBeNull()
    expect(within(createdRow!).getByText('Date')).toBeInTheDocument()
    const updatedRow = screen.getByText('updated_at').closest('tr')
    expect(updatedRow).not.toBeNull()
    expect(within(updatedRow!).getByText('Date')).toBeInTheDocument()
    const widthRow = screen.getByText('width').closest('tr')
    expect(widthRow).not.toBeNull()
    expect(within(widthRow!).getByText('Enum<String>')).toBeInTheDocument()
    expect(within(widthRow!).getByText('thin')).toBeInTheDocument()
    expect(within(widthRow!).getByText('wide')).toBeInTheDocument()
    expect(within(widthRow!).getByText('full')).toBeInTheDocument()

    const nameInput = screen.getByLabelText('Property name')
    const addButton = screen.getByRole('button', { name: 'Add property' })
    expect(addButton).toBeDisabled()
    expect(document.querySelector('.folder-schema-composer .error')).toBeNull()

    await fireEvent.input(nameInput, { target: { value: 'Status' } })
    expect(addButton).toBeDisabled()
    expect(nameInput).toHaveAttribute('aria-invalid', 'true')
    expect(
      screen.getByText(/inherited from Workspace and cannot be overridden/i),
    ).toBeVisible()
    expect(document.querySelector('.folder-schema-composer .error')).toBeNull()

    await fireEvent.input(nameInput, { target: { value: 'title' } })
    expect(addButton).toBeDisabled()
    expect(
      screen.getByText(/Workspace \(structural\) and cannot be overridden/i),
    ).toBeVisible()

    await fireEvent.input(nameInput, { target: { value: 'Tier' } })
    expect(addButton).toBeEnabled()
    expect(nameInput).not.toHaveAttribute('aria-invalid', 'true')
    await fireEvent.change(screen.getByLabelText('Type'), {
      target: { value: 'enum' },
    })
    expect(addButton).toBeDisabled()
    const optionInput = screen.getByLabelText('Options')
    for (const option of ['a', 'b', 'c']) {
      await fireEvent.input(optionInput, { target: { value: option } })
      await fireEvent.click(screen.getByRole('button', { name: 'Add option' }))
    }
    expect(addButton).toBeEnabled()
    await fireEvent.change(screen.getByLabelText('Enum value'), {
      target: { value: 'b' },
    })
    await fireEvent.click(addButton)

    await fireEvent.click(screen.getByRole('button', { name: 'Save schema' }))
    expect(onsave).toHaveBeenCalledWith([
      {
        name: 'Tier',
        type: 'enum',
        options: ['a', 'b', 'c'],
        default_value: { type: 'enum', value: 'b' },
      },
    ])
  })

  it('auto-commits a pending composer property when Save schema is clicked directly', async () => {
    const onsave = vi.fn()
    const schema = resolveFolderPropertySchema(CHILD_FOLDER, [])

    render(FolderPropertySchema, {
      schema,
      canEdit: true,
      isEmpty: true,
      onsave,
    })

    await fireEvent.click(
      screen.getByRole('button', { name: /Property schema/i }),
    )

    const saveBtn = screen.getByRole('button', { name: 'Save schema' })
    expect(saveBtn).toBeDisabled()

    await fireEvent.input(screen.getByLabelText('Property name'), {
      target: { value: 'Count' },
    })
    await fireEvent.change(screen.getByLabelText('Type'), {
      target: { value: 'integer' },
    })
    const defaultInput = screen.getByPlaceholderText('Optional')
    await fireEvent.input(defaultInput, { target: { value: '5' } })
    await fireEvent.blur(defaultInput)

    expect(saveBtn).not.toBeDisabled()
    await fireEvent.click(saveBtn)

    expect(onsave).toHaveBeenCalledWith([
      {
        name: 'Count',
        type: 'integer',
        default_value: { type: 'integer', value: 5 },
      },
    ])
  })

  it('locks editing when directory is not empty', async () => {
    const schema = resolveFolderPropertySchema(CHILD_FOLDER, [
      {
        folder_key: CHILD_FOLDER,
        version: 1,
        updated_at: '2026-12-14T00:00:00Z',
        entries: [{ name: 'Owner', type: 'string' }],
      },
    ])

    render(FolderPropertySchema, {
      schema,
      canEdit: true,
      isEmpty: false,
    })

    await fireEvent.click(
      screen.getByRole('button', { name: /Property schema/i }),
    )
    expect(screen.getByText('Owner')).toBeVisible()
    expect(
      screen.getByText(
        /only be changed when this directory and its subfolders are empty/i,
      ),
    ).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Add property' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save schema' })).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Remove property Owner' }),
    ).toBeNull()
  })

  it('renders read-only view for non-admins', async () => {
    const schema = resolveFolderPropertySchema(CHILD_FOLDER, [
      {
        folder_key: CHILD_FOLDER,
        version: 1,
        updated_at: '2026-12-14T00:00:00Z',
        entries: [{ name: 'Owner', type: 'string' }],
      },
    ])

    render(FolderPropertySchema, {
      schema,
      canEdit: false,
      isEmpty: true,
    })

    await fireEvent.click(
      screen.getByRole('button', { name: /Property schema/i }),
    )
    expect(screen.getByText('Owner')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Add property' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save schema' })).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Remove property Owner' }),
    ).toBeNull()
  })

  it('edits enum options with the shared ListValueEditor chip input and enforces uniqueness and minimum option count', async () => {
    const onsave = vi.fn()
    const schema = resolveFolderPropertySchema(CHILD_FOLDER, [
      {
        folder_key: CHILD_FOLDER,
        version: 1,
        updated_at: '2026-12-14T00:00:00Z',
        entries: [
          {
            name: 'Stage',
            type: 'enum',
            options: ['Todo', 'Done'],
            default_value: { type: 'enum', value: 'Todo' },
          },
        ],
      },
    ])

    const { container } = render(FolderPropertySchema, {
      schema,
      canEdit: true,
      isEmpty: true,
      onsave,
    })

    await fireEvent.click(
      screen.getByRole('button', { name: /Property schema/i }),
    )

    expect(container.querySelector('.list-editor')).not.toBeNull()
    expect(screen.queryByLabelText('List item type')).toBeNull()

    const draftInput = screen.getByLabelText(
      'New option for Stage',
    ) as HTMLInputElement
    await fireEvent.input(draftInput, { target: { value: 'Todo' } })
    await fireEvent.keyDown(draftInput, { key: 'Enter' })
    expect(draftInput.value).toBe('')
    expect(screen.queryByRole('alert')).toBeNull()

    await fireEvent.input(draftInput, { target: { value: 'Doing' } })
    await fireEvent.keyDown(draftInput, { key: 'Enter' })

    await fireEvent.click(screen.getByRole('button', { name: 'Save schema' }))
    expect(onsave).toHaveBeenCalledWith([
      {
        name: 'Stage',
        type: 'enum',
        options: ['Todo', 'Done', 'Doing'],
        default_value: { type: 'enum', value: 'Todo' },
      },
    ])
  })
})
