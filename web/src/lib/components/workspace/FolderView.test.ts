import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import FolderView from './FolderView.svelte'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'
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
    expect(screen.queryByRole('button', { name: '+ New page' })).toBeNull()
  })

  it('shows the empty workspace when no folder resolved', () => {
    setup(null)
    expect(
      screen.getByRole('heading', { level: 1, name: 'No folders yet' }),
    ).toBeVisible()
    expect(screen.queryByRole('button', { name: '+ New page' })).toBeNull()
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

    expect(screen.queryByRole('button', { name: '+ New page' })).toBeNull()
    expect(
      screen.getByText(
        /Add a property filter rule above to dynamically include matching documents/i,
      ),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: '+ Add rule' })).toBeVisible()
  })
})
