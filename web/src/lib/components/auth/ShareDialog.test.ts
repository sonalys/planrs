import { fireEvent, render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import ShareDialog from './ShareDialog.svelte'
import { folderKey, userId, WORKSPACE_FOLDER_KEY } from '@/lib/models/ids'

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
    onInheritChange: vi.fn(),
    onPublicChange: vi.fn(),
    onGroupChange: vi.fn(),
    onUserChange: vi.fn(),
    onOwnerChange: vi.fn(),
    onOpenUser: vi.fn(),
    onReloadUsers: vi.fn(),
    onCopyLink: vi.fn(),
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
  it('labels folder editors as able to create and edit pages and hides inheritance on workspace root', () => {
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
      screen.getByText(/Owners and editors can create new pages and edit existing ones/),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('group', { name: 'Folder inheritance' }),
    ).not.toBeInTheDocument()
  })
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
  it('finds non-owner members with no direct grant through search and excludes the document owner', async () => {
    const { onUserChange } = setup({ relations: {} })

    expect(
      screen.getByText(
        'No one has direct access yet. Search below to add someone.',
      ),
    ).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Search people' }))
    const searchInput = screen.getByRole('combobox', { name: 'Search people' })
    await userEvent.type(searchInput, 'ali')
    expect(await screen.findByText('No matching people.')).toBeInTheDocument()

    await userEvent.clear(searchInput)
    await userEvent.type(searchInput, 'bob')
    const result = await screen.findByRole('option', { name: /bob/ })
    expect(within(result).getByText('bob')).toBeInTheDocument()
    await userEvent.click(result)
    expect(onUserChange).toHaveBeenCalledWith(bob, 'viewer')
  })
  it('keeps the member search available while refreshing', async () => {
    setup({ loading: true })

    expect(screen.getByText('Loading members…')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Search people' }))
    await userEvent.type(
      screen.getByRole('combobox', { name: 'Search people' }),
      'bob',
    )
    expect(
      await screen.findByRole('option', { name: /bob/ }),
    ).toBeInTheDocument()
  })
  it('offers a reload instead of rendering an empty member list', async () => {
    const { onReloadUsers } = setup({ users: [] })

    expect(screen.getByText('No members loaded.')).toBeInTheDocument()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Reload members' }),
    )
    expect(onReloadUsers).toHaveBeenCalled()
  })
  it('renders safely when cached directory data is malformed', () => {
    setup({ users: null })

    expect(screen.getByText('No members loaded.')).toBeInTheDocument()
    expect(screen.getByText('Owner')).toBeInTheDocument()
  })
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
  it('edits inherited folder access in place without duplicating subjects or listing the document owner', async () => {
    const { onUserChange, onGroupChange } = setup({
      relations: { [bob]: 'none' },
      inherited: [
        {
          subject_id: alice,
          relation: 'editor',
          folder: WORKSPACE,
          folderLabel: 'Workspace',
        },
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
    expect(
      screen.queryByRole('combobox', { name: 'Access for alice' }),
    ).not.toBeInTheDocument()
    const bobSelects = screen.getAllByRole('combobox', {
      name: 'Access for bob',
    })
    expect(bobSelects).toHaveLength(1)
    expect(bobSelects[0]).toHaveValue('none')
    expect(screen.getByText('From Workspace · Revoked')).toBeInTheDocument()
    expect(screen.queryByText(`From ${WORKSPACE}`)).not.toBeInTheDocument()
    expect(
      screen.getByText(
        'No one has direct access yet. Search below to add someone.',
      ),
    ).toBeInTheDocument()

    await fireEvent.change(bobSelects[0], { target: { value: '' } })
    expect(onUserChange).toHaveBeenCalledWith(bob, '')

    const memberSelect = screen.getByRole('combobox', {
      name: 'Access for member',
    })
    expect(memberSelect).toHaveValue('')
    expect(screen.getByText('From Projects')).toBeInTheDocument()
    await fireEvent.change(memberSelect, { target: { value: 'none' } })
    expect(onGroupChange).toHaveBeenCalledWith('member', 'none')
  })
  it('hides default workspace-membership inherited viewer rows unless granularly selected', async () => {
    setup({
      relations: {},
      inherited: [
        {
          subject_id: bob,
          relation: 'viewer',
          folder: WORKSPACE,
          folderLabel: 'Workspace',
        },
        {
          subject_id: 'group:admin',
          relation: 'editor',
          folder: WORKSPACE,
          folderLabel: 'Workspace',
        },
      ],
    })

    expect(
      screen.queryByRole('combobox', { name: 'Access for bob' }),
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole('combobox', { name: 'Access for admin' }),
    ).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Search people' }))
    await userEvent.type(
      screen.getByRole('combobox', { name: 'Search people' }),
      'bob',
    )
    expect(
      await screen.findByRole('option', { name: /bob/ }),
    ).toBeInTheDocument()

    setup({
      relations: { [bob]: 'editor' },
      inherited: [
        {
          subject_id: bob,
          relation: 'viewer',
          folder: WORKSPACE,
          folderLabel: 'Workspace',
        },
        {
          subject_id: 'group:admin',
          relation: 'editor',
          folder: WORKSPACE,
          folderLabel: 'Workspace',
        },
      ],
    })
    const dialogs = screen.getAllByRole('dialog')
    const directDialog = dialogs.at(-1) as HTMLElement
    expect(
      within(directDialog).getByText('From Workspace · Overridden'),
    ).toBeInTheDocument()
    expect(
      within(directDialog).getByRole('combobox', { name: 'Access for bob' }),
    ).toHaveValue('editor')
  })
  it('controls inherited public link access inside General access', async () => {
    const { onPublicChange } = setup({
      inherited: [
        {
          subject_id: '*',
          relation: 'viewer',
          folder: PROJECTS,
          folderLabel: 'Projects',
        },
      ],
    })
    expect(screen.queryByText('Inherited from folders')).not.toBeInTheDocument()
    const publicSelect = screen.getByRole('combobox', {
      name: 'General access',
    })
    expect(publicSelect).toHaveValue('')
    expect(
      within(publicSelect).getByRole('option', {
        name: 'Inherited (Can view)',
      }),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Inherited from Projects; public links are read-only'),
    ).toBeInTheDocument()

    await fireEvent.change(publicSelect, { target: { value: 'none' } })
    expect(onPublicChange).toHaveBeenCalledWith('none')
  })
  it('toggles parent-folder inheritance to Private, hiding inherited rows and warning on empty private subfolders', async () => {
    const { onInheritChange } = setup({
      shareTarget: { kind: 'folder', id: PROJECTS, label: 'Projects' },
      relations: {},
      inherited: [
        {
          subject_id: bob,
          relation: 'editor',
          folder: PARENT,
          folderLabel: 'Parent',
        },
      ],
    })

    const inheritanceGroup = screen.getByRole('group', {
      name: 'Folder inheritance',
    })
    expect(
      within(inheritanceGroup).getByRole('button', { name: 'Inherit' }),
    ).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(
      within(inheritanceGroup).getByRole('button', { name: 'Private' }),
    )
    expect(onInheritChange).toHaveBeenCalledWith(false)
    setup({
      shareTarget: { kind: 'folder', id: PROJECTS, label: 'Projects' },
      ownerId: null,
      currentUserId: null,
      relations: { inherit: 'none' },
      inherited: [
        {
          subject_id: bob,
          relation: 'editor',
          folder: PARENT,
          folderLabel: 'Parent',
        },
      ],
    })
    expect(
      screen.getByText(
        /Add at least one person or group below so someone retains access/,
      ),
    ).toBeInTheDocument()
    const dialogs = screen.getAllByRole('dialog')
    const privateDialog = dialogs.at(-1) as HTMLElement
    expect(
      within(privateDialog).queryByText('Inherited from folders'),
    ).not.toBeInTheDocument()
    await userEvent.click(
      within(privateDialog).getByRole('button', { name: 'Search people' }),
    )
    await userEvent.type(
      within(privateDialog).getByRole('combobox', { name: 'Search people' }),
      'bob',
    )
    expect(
      await within(privateDialog).findByRole('option', { name: /bob/ }),
    ).toBeInTheDocument()
  })
  it('edits inherited parent folder grants on subfolders with folder role labels and preserves keyboard focus', async () => {
    const props = {
      shareTarget: { kind: 'folder' as const, id: PROJECTS, label: 'Projects' },
      users,
      relations: {} as Record<string, string>,
      ownerId: null,
      currentUserId: alice,
      inherited: [
        {
          subject_id: bob,
          relation: 'editor' as const,
          folder: PARENT,
          folderLabel: 'Parent',
        },
      ],
      saving: false,
      dirty: false,
      loading: false,
      error: '',
      membersError: '',
      notice: '',
      onInheritChange: vi.fn(),
      onPublicChange: vi.fn(),
      onGroupChange: vi.fn(),
      onUserChange: vi.fn(),
      onOwnerChange: vi.fn(),
      onOpenUser: vi.fn(),
      onReloadUsers: vi.fn(),
      onClose: vi.fn(),
      onSave: vi.fn(),
    }
    const { rerender } = render(ShareDialog, props)

    expect(screen.getByText('Inherited from folders')).toBeInTheDocument()
    const bobSelect = screen.getByRole('combobox', { name: 'Access for bob' })
    bobSelect.focus()
    expect(document.activeElement).toBe(bobSelect)
    expect(
      within(bobSelect).getByRole('option', {
        name: 'Inherited (Can create and edit)',
      }),
    ).toBeInTheDocument()
    expect(
      within(bobSelect).getByRole('option', { name: 'No access' }),
    ).toBeInTheDocument()
    await fireEvent.change(bobSelect, { target: { value: 'viewer' } })
    await rerender({ ...props, relations: { [bob]: 'viewer' }, dirty: true })
    expect(screen.getByText('From Parent · Overridden')).toBeInTheDocument()
    expect(bobSelect).toHaveValue('viewer')
    expect(document.activeElement).toBe(bobSelect)

    await rerender({ ...props, relations: { [bob]: 'none' }, dirty: true })
    expect(screen.getByText('From Parent · Revoked')).toBeInTheDocument()
    expect(bobSelect).toHaveValue('none')
    expect(document.activeElement).toBe(bobSelect)
    await rerender({ ...props, relations: { inherit: 'none' }, dirty: true })
    expect(
      screen.getByText('Only direct access grants apply while private'),
    ).toBeInTheDocument()
  })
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
      screen.getByText(
        'Unsaved changes are discarded when you close this dialog.',
      ),
    ).toBeInTheDocument()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Close share dialog' }),
    )
    expect(onClose).toHaveBeenCalledTimes(1)
    await fireEvent(
      screen.getByRole('dialog'),
      new Event('cancel', { cancelable: true }),
    )
    expect(onClose).toHaveBeenCalledTimes(2)
  })
  it('shows a Copy link button only when public link access is active', async () => {
    setup({ relations: {} })
    expect(
      screen.queryByRole('button', { name: 'Copy link' }),
    ).not.toBeInTheDocument()

    const { onCopyLink } = setup({ relations: { '*': 'viewer' } })
    const copyButtons = screen.getAllByRole('button', { name: 'Copy link' })
    expect(copyButtons).toHaveLength(1)
    await fireEvent.click(copyButtons[0] as HTMLElement)
    expect(onCopyLink).toHaveBeenCalledTimes(1)
  })
  it('resolves soft-deleted owner and grant usernames while excluding them from pickers', async () => {
    const former = userId('0190a000-0000-7000-8000-000000000603')
    const formerGrant = userId('0190a000-0000-7000-8000-000000000604')
    setup({
      users: [
        ...users,
        {
          id: former,
          username: 'former_owner',
          groups: [],
          deleted_at: '2026-12-20T10:00:00Z',
        },
        {
          id: formerGrant,
          username: 'former_editor',
          groups: [],
          deleted_at: '2026-12-20T10:00:00Z',
        },
      ],
      ownerId: former,
      relations: { [formerGrant]: 'editor' },
    })

    expect(screen.getByText('former_owner')).toBeInTheDocument()
    expect(
      screen.getByRole('combobox', { name: 'Access for former_editor' }),
    ).toBeInTheDocument()

    await userEvent.click(
      screen.getByRole('button', { name: 'Transfer owner' }),
    )
    await userEvent.type(
      screen.getByRole('combobox', { name: 'Transfer owner' }),
      'former',
    )
    expect(await screen.findByText('No matching people.')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Search people' }))
    await userEvent.type(
      screen.getByRole('combobox', { name: 'Search people' }),
      'former',
    )
    expect(await screen.findAllByText('No matching people.')).toBeTruthy()
  })
  it('shows owner section and hides owner from grants and warnings for non-root folders, while hiding owner on workspace root', async () => {
    const { onOwnerChange } = setup({
      shareTarget: { kind: 'folder', id: PROJECTS, label: 'Projects' },
      ownerId: alice,
      relations: { inherit: 'none' },
      inherited: [
        {
          subject_id: alice,
          relation: 'editor',
          folder: PARENT,
          folderLabel: 'Parent',
        },
      ],
    })
    expect(
      screen.getByRole('heading', { level: 3, name: 'Owner' }),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Always can create and edit. Transfer ownership to another member.',
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Only the owner and people or groups listed below can open this folder.',
      ),
    ).toBeInTheDocument()
    expect(
      screen.queryByText(
        /Add at least one person or group below so someone retains access/,
      ),
    ).not.toBeInTheDocument()

    await userEvent.click(
      screen.getByRole('button', { name: 'Transfer owner' }),
    )
    await userEvent.click(
      await screen.findByRole('option', { name: /bob/ }),
    )
    expect(onOwnerChange).toHaveBeenCalledWith(bob)

    setup({
      shareTarget: {
        kind: 'folder',
        id: WORKSPACE_FOLDER_KEY,
        label: 'Workspace',
      },
      ownerId: null,
      relations: {},
    })
    const dialogs = screen.getAllByRole('dialog')
    const rootDialog = dialogs.at(-1) as HTMLElement
    expect(
      within(rootDialog).queryByRole('heading', { level: 3, name: 'Owner' }),
    ).not.toBeInTheDocument()
  })

  it('displays inherited folder ownership and previews actor ownership when marking an ownerless folder private', () => {
    setup({
      shareTarget: { kind: 'folder', id: PROJECTS, label: 'Projects' },
      ownerId: null,
      currentUserId: bob,
      relations: {},
      inherited: [
        {
          subject_id: alice,
          relation: 'owner',
          folder: PARENT,
          folderLabel: 'Parent',
        },
      ],
    })
    expect(
      screen.getByText('Inherited from Parent. Assign an owner to override.'),
    ).toBeInTheDocument()
    const aliceInheritedSelect = screen.getByRole('combobox', {
      name: 'Access for alice',
    })
    expect(
      within(aliceInheritedSelect).getByRole('option', {
        name: 'Inherited (Owner)',
      }),
    ).toBeInTheDocument()

    setup({
      shareTarget: { kind: 'folder', id: PROJECTS, label: 'Projects' },
      ownerId: null,
      currentUserId: bob,
      relations: { inherit: 'none' },
      inherited: [],
    })
    const dialogs = screen.getAllByRole('dialog')
    const privateDialog = dialogs.at(-1) as HTMLElement
    expect(
      within(privateDialog).getByText('Will become owner when saved as private.'),
    ).toBeInTheDocument()
    expect(
      within(privateDialog).getByText(
        'Only the owner and people or groups listed below can open this folder.',
      ),
    ).toBeInTheDocument()
    expect(
      within(privateDialog).queryByText(
        /Add at least one person or group below so someone retains access/,
      ),
    ).not.toBeInTheDocument()
  })
})
