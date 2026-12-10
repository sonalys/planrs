import { fireEvent, render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import ShareDialog from './ShareDialog.svelte'
import { folderKey, userId } from '@/lib/models/ids'

/*
 * Requirements: pages and folders are shared by admins. The dialog separates
 * public and person-level grants:
 * - Owner: the document author always keeps write access and can transfer
 *   ownership to another member; a document always keeps an owner.
 * - General access: Restricted or anyone with the link can view; public links
 *   are read-only.
 * - Role access: list only roles that already have a grant, each editable or
 *   removable; add a role the same way as a person. Admins are ordinary roles
 *   here, not a hardcoded override.
 * - Inherited from folders: read-only grants from the parent folder chain.
 *   A subject with a direct grant is not listed because the direct grant
 *   overrides inheritance.
 * - People with direct access: explicit user grants for this object, including
 *   grants whose user is no longer in the cached member list.
 * - Add people: search the directory, choose access, then add.
 */

const alice = userId('0190a000-0000-7000-8000-000000000601')
const bob = userId('0190a000-0000-7000-8000-000000000602')

const WORKSPACE = folderKey('0190a000-0000-7000-8000-000000000001')
const PROJECTS = folderKey(
  '0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002',
)
const PARENT = folderKey(
  '0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-00000000000c',
)

const users = [
  { id: alice, username: 'alice', groups: ['admin'] },
  { id: bob, username: 'bob', groups: ['member'] },
]

function setup(overrides: Record<string, unknown> = {}) {
  const callbacks = {
    onPublicChange: vi.fn(),
    onGroupChange: vi.fn(),
    onUserChange: vi.fn(),
    onOwnerChange: vi.fn(),
    onOpenUser: vi.fn(),
    onReloadUsers: vi.fn(),
    onClose: vi.fn(),
    onSave: vi.fn(),
  }
  render(ShareDialog, {
    shareTarget: { kind: 'document', id: 'doc-1', label: 'Roadmap' },
    users,
    relations: {},
    ownerId: alice,
    currentUserId: alice,
    saving: false,
    dirty: false,
    loading: false,
    error: '',
    membersError: '',
    notice: '',
    ...callbacks,
    ...overrides,
  })
  return callbacks
}

describe('ShareDialog', () => {
  // FR-SHARE-030
  it('labels folder editors as able to create and edit pages', () => {
    setup({
      shareTarget: {
        kind: 'folder',
        id: WORKSPACE,
        label: 'Workspace',
      },
      relations: { [bob]: 'editor' },
    })

    const bobSelect = screen.getByRole('combobox', {
      name: 'Access for bob',
    })
    expect(
      within(bobSelect).getByRole('option', {
        name: 'Can create and edit',
      }),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Editors can create new pages and edit existing ones/),
    ).toBeInTheDocument()
  })

  // FR-SHARE-030
  it('shows general access and the people with direct grants', () => {
    setup({ relations: { [bob]: 'editor' } })

    expect(
      screen.getByRole('combobox', { name: 'General access' }),
    ).toBeInTheDocument()
    const bobSelect = screen.getByRole('combobox', {
      name: 'Access for bob',
    })
    expect(bobSelect).toHaveValue('editor')
    expect(screen.getByText('bob')).toBeInTheDocument()
  })

  // FR-SHARE-040, FR-SHARE-044
  it('finds members with no direct grant through search', async () => {
    const { onUserChange } = setup({ relations: {} })

    expect(screen.getByText('No one has direct access yet. Search below to add someone.')).toBeInTheDocument()

    await userEvent.click(
      screen.getByRole('button', { name: 'Search people' }),
    )
    await userEvent.type(
      screen.getByRole('combobox', { name: 'Search people' }),
      'ali',
    )
    const result = await screen.findByRole('option', { name: /alice/ })
    expect(within(result).getByText('alice')).toBeInTheDocument()
    await userEvent.click(result)
    expect(onUserChange).toHaveBeenCalledWith(alice, 'viewer')
  })

  // FR-SHARE-044
  it('keeps the member search available while refreshing', async () => {
    setup({ loading: true })

    expect(screen.getByText('Loading members…')).toBeInTheDocument()
    await userEvent.click(
      screen.getByRole('button', { name: 'Search people' }),
    )
    await userEvent.type(
      screen.getByRole('combobox', { name: 'Search people' }),
      'bob',
    )
    expect(
      await screen.findByRole('option', { name: /bob/ }),
    ).toBeInTheDocument()
  })

  // FR-SHARE-044
  it('offers a reload instead of rendering an empty member list', async () => {
    const { onReloadUsers } = setup({ users: [] })

    expect(screen.getByText('No members loaded.')).toBeInTheDocument()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Reload members' }),
    )
    expect(onReloadUsers).toHaveBeenCalled()
  })

  // FR-SHARE-047
  it('renders safely when cached directory data is malformed', () => {
    setup({ users: null })

    expect(screen.getByText('No members loaded.')).toBeInTheDocument()
    expect(screen.getByText('Owner')).toBeInTheDocument()
  })

  // FR-SHARE-037, FR-SHARE-045
  it('shows share and member errors separately', () => {
    setup({
      error: 'Could not save sharing changes.',
      membersError: 'Could not load members.',
    })

    expect(
      screen.getByText('Could not save sharing changes.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Could not load members.')).toBeInTheDocument()
  })

  // FR-SHARE-050
  it('shows the owner and can transfer ownership', async () => {
    const { onOwnerChange } = setup({ ownerId: alice })

    expect(screen.getByText('alice')).toBeInTheDocument()
    await userEvent.click(
      screen.getByRole('button', { name: 'Transfer owner' }),
    )
    await userEvent.type(
      screen.getByRole('combobox', { name: 'Transfer owner' }),
      'bob',
    )
    await userEvent.click(await screen.findByRole('option', { name: /bob/ }))
    expect(onOwnerChange).toHaveBeenCalledWith(bob)
  })

  // FR-SHARE-025, FR-SHARE-026
  it('shows inherited folder access as read-only rows', () => {
    setup({
      inherited: [
        {
          subject_id: bob,
          relation: 'viewer',
          folder: WORKSPACE,
          folderLabel: 'Workspace',
        },
        {
          subject_id: 'group:member',
          relation: 'editor',
          folder: PROJECTS,
          folderLabel: 'Projects',
        },
      ],
    })

    expect(screen.getByText('Inherited from folders')).toBeInTheDocument()
    expect(screen.getByText('bob')).toBeInTheDocument()
    expect(screen.getByText('From Workspace')).toBeInTheDocument()
    expect(screen.getByText('Members')).toBeInTheDocument()
    expect(screen.getByText('From Projects')).toBeInTheDocument()
    expect(screen.queryByText(`From ${WORKSPACE}`)).not.toBeInTheDocument()
  })

  // FR-SHARE-024
  it('hides inherited access overridden by a direct grant', () => {
    setup({
      relations: { [bob]: 'viewer' },
      inherited: [
        {
          subject_id: bob,
          relation: 'editor',
          folder: WORKSPACE,
          folderLabel: 'Workspace',
        },
      ],
    })

    expect(
      screen.queryByText('Inherited from folders'),
    ).not.toBeInTheDocument()
    expect(screen.queryByText('From Workspace')).not.toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Access for bob' })).toHaveValue(
      'viewer',
    )
  })

  // FR-SHARE-022, FR-SHARE-023
  it('keeps inherited parent folder grants on folders', () => {
    setup({
      shareTarget: { kind: 'folder', id: WORKSPACE, label: 'Workspace' },
      relations: { [bob]: 'viewer' },
      inherited: [
        {
          subject_id: bob,
          relation: 'editor',
          folder: PARENT,
          folderLabel: 'Parent',
        },
      ],
    })

    expect(screen.getByText('Inherited from folders')).toBeInTheDocument()
    expect(screen.getByText('From Parent')).toBeInTheDocument()
    const inheritedRow = screen.getByText('From Parent').closest('li')
    expect(inheritedRow).not.toBeNull()
    expect(
      within(inheritedRow as HTMLElement).getByText('Can create and edit'),
    ).toBeInTheDocument()
  })

  // FR-SHARE-034
  it('saves, closes, and reports access changes', async () => {
    const { onPublicChange, onUserChange, onClose, onSave } = setup({
      relations: { [bob]: 'editor' },
      dirty: true,
    })

    await fireEvent.change(
      screen.getByRole('combobox', { name: 'General access' }),
      { target: { value: 'viewer' } },
    )
    expect(onPublicChange).toHaveBeenCalledWith('viewer')

    await fireEvent.change(
      screen.getByRole('combobox', { name: 'Access for bob' }),
      { target: { value: 'viewer' } },
    )
    expect(onUserChange).toHaveBeenCalledWith(bob, 'viewer')

    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(onSave).toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: 'Save changes' }),
    ).not.toHaveClass('secondary')
    expect(
      screen.getByText('Unsaved changes are discarded when you close this dialog.'),
    ).toBeInTheDocument()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Close share dialog' }),
    )
    expect(onClose).toHaveBeenCalledTimes(1)

    // FR-ASSISTIVE-004: Escape reaches the dialog as a cancel request.
    await fireEvent(
      screen.getByRole('dialog'),
      new Event('cancel', { cancelable: true }),
    )
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
