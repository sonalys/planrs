import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import FolderView from './FolderView.svelte'
import FolderViewChromeHarness from '@/test/FolderViewChromeHarness.svelte'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'
import { resolveFolderPropertySchema } from '@/lib/models/workspace/propertySchemas'
import { documentId, type DocumentId } from '@/lib/models/ids'

function summary(id: string) {
  return {
    id: documentId(id),
    created_at: '2026-11-27T09:00:00Z',
    updated_at: '2026-11-27T10:00:00Z',
    deleted_at: null,
    properties: { title: 'Page' },
  }
}

function folder(overrides: Partial<ResolvedFolder> = {}): ResolvedFolder {
  return {
    id: 'workspace',
    blockId: 'workspace',
    name: '🏠 Workspace',
    depth: 0,
    filter: { folder: 'workspace' },
    pages: [],
    children: [],
    ...overrides,
  }
}

function setup(
  folderValue: ResolvedFolder | null,
  overrides: Record<string, unknown> = {},
) {
  const onnewpage = vi.fn()
  const onopenfolder = vi.fn()
  const onopenfoldericonpicker = vi.fn()
  const onopenpage = vi.fn()
  const onkeydown = vi.fn()
  const pageTitle = (id: DocumentId) => `Title ${id.slice(-4)}`
  const result = render(FolderView, {
    folder: folderValue,
    showNewPage: true,
    creatingPage: false,
    canCreatePage: true,
    canEditFolder: false,
    indexError: '',
    treeError: '',
    pageTitle,
    onnewpage,
    onopenfolder,
    onopenfoldericonpicker,
    onopenpage,
    onkeydown,
    ...overrides,
  })
  return {
    ...result,
    onnewpage,
    onopenfolder,
    onopenfoldericonpicker,
    onopenpage,
    onkeydown,
    pageTitle,
  }
}

const firstPage = summary('0190a000-0000-7000-8000-000000000001')
const secondPage = summary('0190a000-0000-7000-8000-000000000002')
const childFolder = folder({
  id: 'workspace/projects',
  name: '🚀 Projects',
  depth: 1,
  filter: { folder: 'projects' },
  pages: [secondPage],
})

describe('FolderView', () => {
  it('lists subfolders and documents in unified headings and cards without separate icon boxes', async () => {
    const { container, onopenfolder, onopenpage } = setup(
      folder({ pages: [firstPage], children: [childFolder] }),
    )

    expect(container.querySelector('.folder-view-icon')).toBeNull()
    expect(container.querySelector('.folder-card-icon')).toBeNull()
    expect(
      screen.getByRole('heading', { level: 1, name: '🏠 Workspace' }),
    ).toBeVisible()
    expect(
      screen.getByRole('heading', { level: 2, name: 'Subfolders' }),
    ).toBeVisible()
    expect(
      screen.getByRole('heading', { level: 2, name: 'Documents' }),
    ).toBeVisible()
    expect(screen.getAllByText('1 document')).toHaveLength(2)
    expect(screen.getByText('🚀 Projects')).toBeVisible()
    expect(screen.getByText('Title 0001')).toBeVisible()

    await fireEvent.click(screen.getByRole('button', { name: /🚀 Projects/ }))
    expect(onopenfolder).toHaveBeenCalledWith(childFolder)

    await fireEvent.click(screen.getByRole('button', { name: /Title 0001/ }))
    expect(onopenpage).toHaveBeenCalledWith(firstPage.id)
  })
  it('renders a clickable leading emoji button in the folder heading for admins only', async () => {
    const { onopenfoldericonpicker, unmount } = setup(folder(), {
      canEditFolder: true,
    })

    const heading = screen.getByRole('heading', {
      level: 1,
      name: '🏠 Workspace',
    })
    const trigger = screen.getByRole('button', {
      name: 'Change emoji for 🏠 Workspace',
    })
    expect(trigger).toHaveTextContent('🏠')
    await fireEvent.click(trigger)
    expect(onopenfoldericonpicker).toHaveBeenCalledExactlyOnceWith(
      trigger,
      'workspace',
      heading,
    )
    unmount()
    setup(folder(), { canEditFolder: false })
    expect(
      screen.queryByRole('button', { name: /Change emoji for/ }),
    ).toBeNull()
  })
  it('renders no emoji trigger or placeholder when the folder name has no leading emoji', () => {
    setup(folder({ name: 'Plain folder' }), { canEditFolder: true })
    expect(
      screen.queryByRole('button', { name: /Change emoji for/ }),
    ).toBeNull()
    expect(screen.getByRole('heading', { name: 'Plain folder' })).toBeVisible()
  })
  it('hides the new-page action for read-only folders', () => {
    setup(folder(), { canCreatePage: false })
    expect(screen.queryByRole('button', { name: 'New page' })).toBeNull()
  })

  it('shows the empty workspace when no folder resolved', () => {
    setup(null)
    expect(
      screen.getByRole('heading', { level: 1, name: 'No folders yet' }),
    ).toBeVisible()
    expect(screen.queryByRole('button', { name: 'New page' })).toBeNull()
  })

  it('switches between Table, Grid, and Card views, sorts columns with aria-sort, groups in collapsible details, announces changes, and toggles favorites', async () => {
    const onToggleFolderFavorite = vi.fn()
    const onTogglePageFavorite = vi.fn()
    const alpha = {
      ...firstPage,
      created_at: '2026-12-01T08:00:00Z',
      updated_at: '2026-12-10T08:00:00Z',
      properties: { title: 'Alpha', Status: 'Active' },
    }
    const beta = {
      ...secondPage,
      created_at: '2026-12-05T08:00:00Z',
      updated_at: '2026-12-02T08:00:00Z',
      properties: { title: 'Beta', Status: 'Draft' },
    }

    const { container } = setup(folder({ pages: [beta, alpha] }), {
      pageTitle: (id: DocumentId) => (id === alpha.id ? 'Alpha' : 'Beta'),
      canFavorite: true,
      folderFavorited: false,
      onToggleFolderFavorite,
      isPageFavorited: () => false,
      onTogglePageFavorite,
    })

    expect(container.querySelector('table.folder-table')).not.toBeNull()
    const nameSortBtn = screen.getByRole('button', { name: 'Name' })
    expect(nameSortBtn.getAttribute('aria-description')).toBe('Sortable')
    expect(nameSortBtn.closest('th')?.getAttribute('aria-sort')).toBeNull()

    await fireEvent.click(nameSortBtn)
    expect(nameSortBtn.closest('th')?.getAttribute('aria-sort')).toBe(
      'ascending',
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      'Sorted by Name, ascending.',
    )

    const gridBtn = screen.getByRole('button', { name: 'Grid' })
    await fireEvent.click(gridBtn)
    expect(gridBtn).toHaveAttribute('aria-pressed', 'true')
    expect(container.querySelector('.folder-doc-grid')).not.toBeNull()

    const cardBtn = screen.getByRole('button', { name: 'Card' })
    await fireEvent.click(cardBtn)
    expect(cardBtn).toHaveAttribute('aria-pressed', 'true')
    expect(container.querySelector('.folder-doc-cards')).not.toBeNull()
    expect(screen.getByText('Active')).toBeVisible()

    await fireEvent.change(screen.getByLabelText('Group documents by'), {
      target: { value: 'name' },
    })
    const summaries = container.querySelectorAll(
      'details.folder-group > summary',
    )
    expect(summaries.length).toBe(2)
    expect(summaries[0].querySelector('h1,h2,h3,h4,h5,h6')).toBeNull()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Add Alpha to Favorites' }),
    )
    expect(onTogglePageFavorite).toHaveBeenCalledWith(alpha.id)
  })

  it('renders a Collection with empty-rule prompt and hides New page', () => {
    const collection = folder({
      id: 'col-path',
      blockId: '0190a000-0000-7000-8000-00000000c001',
      kind: 'collection',
      name: '✨ Active',
      filter: {},
      collectionFilter: { match: 'all', rules: [] },
      pages: [],
    })
    setup(collection, { canEditFolder: true })

    expect(screen.queryByRole('button', { name: 'New page' })).toBeNull()
    expect(
      screen.getByText(
        /Add a property filter rule above to dynamically include matching documents/i,
      ),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: '+ Add rule' })).toBeVisible()
  })

  it('searches and filters documents and subfolders, focuses search when opened via Show more, and paginates >100 manual documents', async () => {
    const onSearchFocused = vi.fn()
    const alpha = {
      ...firstPage,
      properties: { title: 'Roadmap Q4', Status: 'Active' },
    }
    const beta = {
      ...secondPage,
      properties: { title: 'Billing Notes', Status: 'Archived' },
    }

    const { container, unmount } = setup(
      folder({
        blockId: 'ws-block',
        pages: [alpha, beta],
        children: [childFolder],
      }),
      {
        pageTitle: (id: DocumentId) =>
          id === alpha.id ? 'Roadmap Q4' : 'Billing Notes',
        discoveredProperties: [
          { name: 'Status', kind: 'string', samples: ['Active', 'Archived'] },
        ],
        focusSearchTargetBlockId: 'ws-block',
        focusSearchNonce: 1,
        onSearchFocused,
      },
    )

    const searchInput = screen.getByRole('searchbox')
    expect(container.querySelector('search')).not.toBeNull()
    await vi.waitFor(() => {
      expect(searchInput).toHaveFocus()
      expect(onSearchFocused).toHaveBeenCalledWith('ws-block')
    })

    await fireEvent.input(searchInput, { target: { value: 'billing' } })
    expect(screen.getByText('Billing Notes')).toBeVisible()
    expect(screen.queryByText('Roadmap Q4')).toBeNull()
    expect(screen.queryByText('🚀 Projects')).toBeNull()

    await fireEvent.keyDown(searchInput, { key: 'Escape' })
    expect(screen.getByText('Roadmap Q4')).toBeVisible()
    expect(screen.getByText('🚀 Projects')).toBeVisible()

    const filterBtn = screen.getByRole('button', { name: /^Filter(?:\s+\d+)?$/ })
    await fireEvent.click(filterBtn)
    expect(filterBtn).toHaveAttribute('aria-expanded', 'true')
    const valueInput = screen.getByLabelText('Rule 1 value')
    await fireEvent.input(valueInput, { target: { value: 'Active' } })
    await vi.waitFor(() => {
      expect(screen.getByText('Roadmap Q4')).toBeVisible()
      expect(screen.queryByText('Billing Notes')).toBeNull()
    })

    unmount()

    const manyDocs = Array.from({ length: 125 }, (_, i) =>
      summary(
        `0190a000-0000-7000-8000-000000002${String(i).padStart(3, '0')}`,
      ),
    )
    const paged = setup(folder({ blockId: 'big-folder', pages: manyDocs }), {
      pageTitle: (id: DocumentId) => `Doc ${id.slice(-3)}`,
    })
    expect(
      paged.container.querySelectorAll('table.folder-table tbody tr'),
    ).toHaveLength(100)
    const loadMoreBtn = screen.getByRole('button', {
      name: 'Load more (100 of 125)',
    })
    await fireEvent.click(loadMoreBtn)
    expect(
      paged.container.querySelectorAll('table.folder-table tbody tr'),
    ).toHaveLength(125)
    expect(screen.queryByRole('button', { name: /Load more/ })).toBeNull()
  })

  it('targets the folder property schema in quick filters, shows removable active filter chips, and supports keyboard search navigation', async () => {
    const taskA = {
      ...firstPage,
      properties: {
        content_type: 'page',
        title: 'Ship API',
        Status: { type: 'enum', value: 'Doing' },
        Owner: { type: 'user', value: { $user: 'u-alice' } },
      },
    }
    const taskB = {
      ...secondPage,
      properties: {
        content_type: 'page',
        title: 'Write Docs',
        Status: { type: 'enum', value: 'Done' },
        Owner: { type: 'user', value: { $user: 'u-bob' } },
      },
    }
    const schema = resolveFolderPropertySchema('workspace/tasks', [
      {
        folder_key: 'workspace',
        version: 1,
        updated_at: '2026-12-10T00:00:00Z',
        entries: [{ name: 'Owner', type: 'user' }],
      },
      {
        folder_key: 'workspace/tasks',
        version: 2,
        updated_at: '2026-12-11T00:00:00Z',
        entries: [
          { name: 'Status', type: 'enum', options: ['Todo', 'Doing', 'Done'] },
        ],
      },
    ])

    setup(
      folder({
        blockId: 'tasks-block',
        name: '✅ Tasks',
        filter: { folder: 'workspace/tasks' },
        pages: [taskA, taskB],
      }),
      {
        pageTitle: (id: DocumentId) =>
          id === taskA.id ? 'Ship API' : 'Write Docs',
        folderPropertySchema: schema,
        discoveredProperties: [
          { name: 'UnrelatedProp', kind: 'string', samples: ['Noise'] },
        ],
        userOptions: [
          { id: 'u-alice', username: 'alice' },
          { id: 'u-bob', username: 'bob' },
        ],
      },
    )

    const searchInput = screen.getByRole('searchbox')
    expect(searchInput).toHaveAttribute('placeholder', 'Search documents…')

    await fireEvent.keyDown(window, { key: '/' })
    expect(searchInput).toHaveFocus()
    await fireEvent.input(searchInput, { target: { value: '/' } })
    expect((searchInput as HTMLInputElement).value).toBe('')

    await fireEvent.keyDown(searchInput, { key: 'ArrowDown' })
    expect(screen.getByRole('button', { name: 'Ship API' })).toHaveFocus()

    const filterBtn = screen.getByRole('button', { name: /^Filter(?:\s+\d+)?$/ })
    await fireEvent.click(filterBtn)

    const propSelect = screen.getByLabelText(
      'Rule 1 property',
    ) as HTMLSelectElement
    expect(propSelect.tagName).toBe('SELECT')
    expect(propSelect.value).toBe('Owner')
    const optionValues = [...propSelect.options].map((opt) => opt.value)
    expect(optionValues).toContain('Owner')
    expect(optionValues).toContain('Status')
    expect(optionValues).not.toContain('UnrelatedProp')
    expect(optionValues).not.toContain('folder')

    await fireEvent.change(propSelect, { target: { value: 'Status' } })
    const statusSelect = screen.getByLabelText(
      'Rule 1 value',
    ) as HTMLSelectElement
    expect([...statusSelect.options].map((opt) => opt.value)).toEqual([
      '',
      'Todo',
      'Doing',
      'Done',
    ])

    await fireEvent.change(statusSelect, { target: { value: 'Done' } })
    await vi.waitFor(() => {
      expect(screen.getByText('Write Docs')).toBeVisible()
      expect(screen.queryByText('Ship API')).toBeNull()
    })

    await fireEvent.click(filterBtn)
    expect(filterBtn).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('list', { name: 'Active filters' })).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Remove Status filter' }),
    ).toBeVisible()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Remove Status filter' }),
    )
    expect(screen.getByText('Ship API')).toBeVisible()
    expect(screen.getByText('Write Docs')).toBeVisible()

    await fireEvent.click(filterBtn)
    expect(filterBtn).toHaveAttribute('aria-expanded', 'true')
    await fireEvent.keyDown(searchInput, { key: 'Escape' })
    expect(filterBtn).toHaveAttribute('aria-expanded', 'false')
  })

  it('renders highlighted search snippets and an offline notice when searching offline', () => {
    setup(folder({ pages: [firstPage] }), {
      documents: [firstPage],
      serverFiltered: true,
      searchQuery: 'budget',
      searchSnippets: {
        [firstPage.id]: 'Updated quarterly budget target for engineering.',
      },
      networkOnline: false,
    })

    const mark = document.querySelector('.folder-doc-snippet mark')
    expect(mark?.textContent).toBe('budget')
    expect(
      screen.getByText('Offline · Searching saved pages only'),
    ).toBeVisible()
  })

  it('displays inherited and own schema properties as sortable table columns, sort/group options, and prioritized card badges', async () => {
    const taskA = {
      ...firstPage,
      properties: {
        content_type: 'page',
        title: 'Task Alpha',
        Owner: { type: 'user', value: { $user: 'u-bob' } },
        Priority: { type: 'integer', value: 1 },
        Status: { type: 'enum', value: 'Done' },
      },
    }
    const taskB = {
      ...secondPage,
      properties: {
        content_type: 'page',
        title: 'Task Beta',
        Owner: { type: 'user', value: { $user: 'u-alice' } },
        Priority: { type: 'integer', value: 3 },
        Status: { type: 'enum', value: 'Todo' },
      },
    }
    const schema = resolveFolderPropertySchema('workspace/tasks', [
      {
        folder_key: 'workspace',
        version: 1,
        updated_at: '2026-12-10T00:00:00Z',
        entries: [{ name: 'Owner', type: 'user' }],
      },
      {
        folder_key: 'workspace/tasks',
        version: 2,
        updated_at: '2026-12-11T00:00:00Z',
        entries: [
          { name: 'Priority', type: 'integer' },
          { name: 'Status', type: 'enum', options: ['Todo', 'Doing', 'Done'] },
        ],
      },
    ])

    const { container } = setup(
      folder({
        blockId: 'schema-cols',
        name: 'Tasks',
        filter: { folder: 'workspace/tasks' },
        pages: [taskA, taskB],
      }),
      {
        pageTitle: (id: DocumentId) =>
          id === taskA.id ? 'Task Alpha' : 'Task Beta',
        folderPropertySchema: schema,
        userOptions: [
          { id: 'u-alice', username: 'alice' },
          { id: 'u-bob', username: 'bob' },
        ],
      },
    )

    const headers = [...container.querySelectorAll('table.folder-table thead th')].map(
      (th) => th.textContent?.trim(),
    )
    expect(headers).toEqual(['Name', 'Owner', 'Priority', 'Status', 'Updated', 'Created'])
    expect(screen.getByText('@bob')).toBeVisible()
    expect(screen.getByText('@alice')).toBeVisible()

    const priorityHeader = screen.getByRole('button', { name: 'Priority' })
    await fireEvent.click(priorityHeader)
    expect(priorityHeader.closest('th')?.getAttribute('aria-sort')).toBe(
      'descending',
    )
    const rowTitlesDesc = [
      ...container.querySelectorAll('table.folder-table tbody th .folder-document-title'),
    ].map((el) => el.textContent?.trim())
    expect(rowTitlesDesc).toEqual(['Task Beta', 'Task Alpha'])

    const sortSelect = screen.getByLabelText('Sort documents by') as HTMLSelectElement
    expect([...sortSelect.options].map((opt) => opt.value)).toContain('prop:Status')
    await fireEvent.change(sortSelect, { target: { value: 'prop:Status' } })
    const rowTitlesStatus = [
      ...container.querySelectorAll('table.folder-table tbody th .folder-document-title'),
    ].map((el) => el.textContent?.trim())
    expect(rowTitlesStatus).toEqual(['Task Beta', 'Task Alpha'])

    const groupSelect = screen.getByLabelText('Group documents by') as HTMLSelectElement
    expect([...groupSelect.options].map((opt) => opt.value)).toContain('prop:Status')
    await fireEvent.change(groupSelect, { target: { value: 'prop:Status' } })
    const groupLabels = [
      ...container.querySelectorAll('.folder-group-label'),
    ].map((el) => el.textContent?.trim())
    expect(groupLabels).toEqual(['Todo', 'Done'])

    await fireEvent.click(screen.getByRole('button', { name: 'Card' }))
    expect(screen.getAllByText('@alice')[0]).toBeVisible()
    expect(screen.getAllByText('@bob')[0]).toBeVisible()
  })

  it('renders folder and collection action icons in the centered header in document order instead of the topbar, with New page in the Documents bar', async () => {
    const onToggleFolderFavorite = vi.fn()
    const oncopyfolderlink = vi.fn()
    const onsharefolder = vi.fn()
    const ondeletefolder = vi.fn()
    const onnewpage = vi.fn()
    const baseProps = {
      folder: childFolder,
      showNewPage: true,
      creatingPage: false,
      canCreatePage: true,
      canEditFolder: true,
      canShareFolder: true,
      canFavorite: true,
      folderFavorited: false,
      onToggleFolderFavorite,
      oncopyfolderlink,
      onsharefolder,
      ondeletefolder,
      indexError: '',
      treeError: '',
      pageTitle: (id: DocumentId) => `Title ${id.slice(-4)}`,
      onnewpage,
      onopenfolder: vi.fn(),
      onopenfoldericonpicker: vi.fn(),
      onopenpage: vi.fn(),
      onkeydown: vi.fn(),
    }
    const { container, rerender } = render(FolderViewChromeHarness, baseProps)

    expect(screen.queryByTestId('topbar-actions')).toBeNull()

    const header = container.querySelector<HTMLElement>('.view-layout-header')
    expect(header?.dataset.align).toBe('center')
    const heading = screen.getByRole('heading', { level: 1, name: '🚀 Projects' })
    const actionsGroup = screen.getByRole('group', { name: 'Folder actions' })
    expect(header?.contains(actionsGroup)).toBe(true)
    expect(
      heading.compareDocumentPosition(actionsGroup) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()

    const actionLabels = [...actionsGroup.querySelectorAll('button')].map(
      (btn) => btn.getAttribute('aria-label'),
    )
    expect(actionLabels).toEqual([
      'Add to Favorites',
      'Copy link to folder',
      'Share folder',
      'Delete folder',
    ])

    await fireEvent.click(screen.getByRole('button', { name: 'Add to Favorites' }))
    expect(onToggleFolderFavorite).toHaveBeenCalledWith(childFolder)
    await fireEvent.click(screen.getByRole('button', { name: 'Copy link to folder' }))
    expect(oncopyfolderlink).toHaveBeenCalledWith(childFolder)
    await fireEvent.click(screen.getByRole('button', { name: 'Share folder' }))
    expect(onsharefolder).toHaveBeenCalledWith(childFolder)
    await fireEvent.click(screen.getByRole('button', { name: 'Delete folder' }))
    expect(ondeletefolder).toHaveBeenCalledWith(childFolder)

    const newPageBtn = screen.getByRole('button', { name: 'New page' })
    expect(newPageBtn.querySelector('svg')).not.toBeNull()
    expect(header?.contains(newPageBtn)).toBe(false)
    expect(newPageBtn.closest('.folder-documents-bar')).not.toBeNull()
    expect(newPageBtn.closest('.folder-toolbar')).toBeNull()
    await fireEvent.click(newPageBtn)
    expect(onnewpage).toHaveBeenCalledOnce()

    const collectionFolder = folder({
      id: 'collection:tasks',
      blockId: 'collection:tasks',
      kind: 'collection',
      name: '📌 Tasks',
      filter: {},
      collectionFilter: { match: 'all', rules: [] },
    })
    await rerender({
      ...baseProps,
      folder: collectionFolder,
    })
    expect(screen.queryByTestId('topbar-actions')).toBeNull()
    const collectionActions = screen.getByRole('group', {
      name: 'Collection actions',
    })
    expect(
      [...collectionActions.querySelectorAll('button')].map((btn) =>
        btn.getAttribute('aria-label'),
      ),
    ).toEqual([
      'Add to Favorites',
      'Copy link to collection',
      'Delete collection',
    ])
    expect(screen.queryByRole('button', { name: 'New page' })).toBeNull()
  })

  it('shows the Share folder button based on canShareFolder independently of canEditFolder', async () => {
    const onsharefolder = vi.fn()
    const baseProps = {
      folder: childFolder,
      showNewPage: true,
      creatingPage: false,
      canCreatePage: true,
      canEditFolder: false,
      canShareFolder: true,
      indexError: '',
      treeError: '',
      pageTitle: (id: DocumentId) => `Title ${id.slice(-4)}`,
      onnewpage: vi.fn(),
      onopenfolder: vi.fn(),
      onopenfoldericonpicker: vi.fn(),
      onopenpage: vi.fn(),
      onsharefolder,
      onkeydown: vi.fn(),
    }
    const { rerender } = render(FolderViewChromeHarness, baseProps)

    const shareButton = screen.getByRole('button', { name: 'Share folder' })
    await fireEvent.click(shareButton)
    expect(onsharefolder).toHaveBeenCalledWith(childFolder)

    await rerender({
      ...baseProps,
      canEditFolder: true,
      canShareFolder: false,
    })
    expect(screen.queryByRole('button', { name: 'Share folder' })).toBeNull()
  })
})
