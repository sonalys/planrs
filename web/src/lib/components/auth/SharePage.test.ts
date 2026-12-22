import { fireEvent, render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import SharePage from './SharePage.svelte'
import { folderKey, userId, WORKSPACE_FOLDER_KEY } from '@/lib/models/ids'
import type { GroupSummary, UserDirectoryEntry } from '@/lib/models/types'

const alice = userId('0190a000-0000-7000-8000-000000000601')
const bob = userId('0190a000-0000-7000-8000-000000000602')

const PROJECTS = folderKey(
  `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000002`,
)
const PARENT = folderKey(
  `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-00000000000c`,
)

const users: UserDirectoryEntry[] = [
  { id: alice, username: 'alice', groups: ['admin', 'member'] },
  { id: bob, username: 'bob', groups: ['member'] },
]

const groups: GroupSummary[] = [
  { name: 'admin', builtin: true },
  { name: 'member', builtin: true },
]

function setup(overrides: Record<string, unknown> = {}) {
  const callbacks = {
    onTabChange: vi.fn(),
    onInheritChange: vi.fn(),
    onPublicChange: vi.fn(),
    onSubjectChange: vi.fn(),
    onOwnerChange: vi.fn(),
    onClearOwner: vi.fn(),
    onOpenUser: vi.fn(),
    onReloadUsers: vi.fn(),
    onCopyLink: vi.fn(),
    onDiscard: vi.fn(),
    onClose: vi.fn(),
    onSave: vi.fn(),
  }
  const result = render(SharePage, {
    shareTarget: { kind: 'document', id: 'doc-1', label: 'Roadmap' },
    activeTab: 'permissions',
    ancestors: [{ key: WORKSPACE_FOLDER_KEY, label: 'Workspace' }],
    users,
    groups,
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
  return { ...callbacks, ...result }
}

describe('SharePage', () => {
  it('configures granular people and group permissions via per-level chip inputs', async () => {
    const user = userEvent.setup()
    const { onSubjectChange } = setup({
      relations: { [bob]: 'viewer', 'group:admin': 'editor' },
    })

    expect(
      screen.getByRole('button', { name: 'Remove Admins from Can edit' }),
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Remove bob from Can view' }),
    ).toBeVisible()

    const editInput = screen.getByRole('combobox', { name: 'Can edit' })
    await user.click(editInput)
    const listbox = screen.getByRole('listbox', { name: 'Can edit options' })
    expect(within(listbox).getByText('From Can view')).toBeInTheDocument()
    await user.click(within(listbox).getByRole('option', { name: /bob/ }))
    expect(onSubjectChange).toHaveBeenCalledWith(bob, 'editor')

    onSubjectChange.mockClear()
    const blockInput = screen.getByRole('combobox', { name: 'No access' })
    await user.click(blockInput)
    const blockListbox = screen.getByRole('listbox', {
      name: 'No access options',
    })
    await user.click(
      within(blockListbox).getByRole('option', { name: /Members/ }),
    )
    expect(onSubjectChange).toHaveBeenCalledWith('group:member', 'none')

    onSubjectChange.mockClear()
    await user.click(
      screen.getByRole('button', { name: 'Remove Admins from Can edit' }),
    )
    expect(onSubjectChange).toHaveBeenCalledWith('group:admin', '')
  })

  it('labels folder editors as Can create and edit and hides owner/inheritance on workspace root', () => {
    setup({
      shareTarget: {
        kind: 'folder',
        id: WORKSPACE_FOLDER_KEY,
        label: 'Workspace',
      },
      ownerId: null,
      relations: { [bob]: 'editor' },
    })

    expect(
      screen.getByRole('combobox', { name: 'Can create and edit' }),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('heading', { level: 2, name: 'Owner' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('group', { name: 'Folder inheritance' }),
    ).not.toBeInTheDocument()
  })

  it('supports owner transfer, inherited folder owner display, reverting direct owner to inherited, and pending private owner preview', async () => {
    const user = userEvent.setup()
    const { onOwnerChange } = setup({
      shareTarget: { kind: 'folder', id: PROJECTS, label: 'Projects' },
      ownerId: null,
      currentUserId: bob,
      inherited: [
        {
          subject_id: alice,
          relation: 'owner',
          folder: PARENT,
          folderLabel: 'Parent',
        },
      ],
    })

    expect(screen.getByText('Inherited from Parent')).toBeInTheDocument()
    expect(
      screen.getByText('Inherited from Parent. Assign an owner to override.'),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Use inherited' }),
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Transfer owner' }))
    await user.click(await screen.findByRole('option', { name: /bob/ }))
    expect(onOwnerChange).toHaveBeenCalledWith(bob)

    const onClearOwner = vi.fn()
    const directPage = render(SharePage, {
      shareTarget: { kind: 'document', id: 'doc-2', label: 'Spec' },
      activeTab: 'permissions',
      users,
      groups,
      relations: {},
      ownerId: bob,
      currentUserId: alice,
      inherited: [
        {
          subject_id: alice,
          relation: 'owner',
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
      onTabChange: vi.fn(),
      onInheritChange: vi.fn(),
      onPublicChange: vi.fn(),
      onSubjectChange: vi.fn(),
      onOwnerChange: vi.fn(),
      onClearOwner,
      onOpenUser: vi.fn(),
      onReloadUsers: vi.fn(),
      onDiscard: vi.fn(),
      onClose: vi.fn(),
      onSave: vi.fn(),
    })
    expect(within(directPage.container).getByText('Direct')).toBeInTheDocument()
    await user.click(
      within(directPage.container).getByRole('button', {
        name: 'Use inherited',
      }),
    )
    expect(onClearOwner).toHaveBeenCalledTimes(1)

    const { container } = render(SharePage, {
      shareTarget: { kind: 'folder', id: PROJECTS, label: 'Projects' },
      activeTab: 'permissions',
      users,
      groups,
      relations: { inherit: 'none' },
      ownerId: null,
      currentUserId: bob,
      saving: false,
      dirty: true,
      loading: false,
      error: '',
      membersError: '',
      notice: '',
      onTabChange: vi.fn(),
      onInheritChange: vi.fn(),
      onPublicChange: vi.fn(),
      onSubjectChange: vi.fn(),
      onOwnerChange: vi.fn(),
      onClearOwner: vi.fn(),
      onOpenUser: vi.fn(),
      onReloadUsers: vi.fn(),
      onDiscard: vi.fn(),
      onClose: vi.fn(),
      onSave: vi.fn(),
    })
    expect(
      within(container).getByText('Will become owner when saved as private.'),
    ).toBeInTheDocument()
    expect(
      within(container).queryByRole('button', { name: 'Use inherited' }),
    ).not.toBeInTheDocument()
  })

  it('switches to Access graph tab, handles discard/save/copy link, and edits inherited rows', async () => {
    const user = userEvent.setup()
    const {
      onTabChange,
      onDiscard,
      onSave,
      onCopyLink,
      onSubjectChange,
    } = setup({
      relations: { '*': 'viewer' },
      dirty: true,
      inherited: [
        {
          subject_id: 'group:member',
          relation: 'editor',
          folder: PROJECTS,
          folderLabel: 'Projects',
        },
      ],
    })

    await user.click(
      screen.getByRole('button', { name: 'Copy link to page' }),
    )
    expect(onCopyLink).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(onDiscard).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(onSave).toHaveBeenCalledTimes(1)

    const memberSelect = screen.getByRole('combobox', {
      name: 'Inherited access for member',
    })
    await fireEvent.change(memberSelect, { target: { value: 'none' } })
    expect(onSubjectChange).toHaveBeenCalledWith('group:member', 'none')

    await user.click(screen.getByRole('tab', { name: 'Access graph' }))
    expect(onTabChange).toHaveBeenCalledWith('graph')
  })

  it('renders the interactive AccessGraph when activeTab is graph', () => {
    setup({
      activeTab: 'graph',
      relations: { [bob]: 'viewer' },
    })

    expect(
      screen.getByRole('region', { name: 'Authorization graph' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('searchbox', { name: 'Filter authorization graph' }),
    ).toBeInTheDocument()
  })
})
