import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import FolderView from '@/lib/components/page/FolderView.svelte'
import type { ResolvedFolder } from '@/lib/models/folders'
import { documentId, type DocumentId } from '@/lib/models/ids'

/*
 * Requirements: the folder landing view shows the folder's subfolders and
 * documents, disables "New page" when the folder key is not writable, and
 * falls back to the empty-workspace message when no folder resolved. The dev
 * tools entry only appears with `?devtools`.
 */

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
    name: 'Workspace',
    icon: '🏠',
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
  const onopenpage = vi.fn()
  const onkeydown = vi.fn()
  const onopendevtools = vi.fn()
  const pageTitle = (id: DocumentId) => `Title ${id.slice(-4)}`
  render(FolderView, {
    folder: folderValue,
    showNewPage: true,
    creatingPage: false,
    canCreatePage: true,
    indexError: '',
    treeError: '',
    devToolsEnabled: false,
    pageTitle,
    onnewpage,
    onopenfolder,
    onopenpage,
    onkeydown,
    onopendevtools,
    ...overrides,
  })
  return {
    onnewpage,
    onopenfolder,
    onopenpage,
    onkeydown,
    onopendevtools,
    pageTitle,
  }
}

const firstPage = summary('0190a000-0000-7000-8000-000000000001')
const secondPage = summary('0190a000-0000-7000-8000-000000000002')
const childFolder = folder({
  id: 'workspace/projects',
  name: 'Projects',
  icon: '🚀',
  depth: 1,
  filter: { folder: 'projects' },
  pages: [secondPage],
})

describe('FolderView', () => {
  it('lists subfolders and documents and opens them', async () => {
    const { onopenfolder, onopenpage } = setup(
      folder({ pages: [firstPage], children: [childFolder] }),
    )

    expect(screen.getByRole('heading', { name: 'Workspace' })).toBeVisible()
    expect(screen.getAllByText('1 document')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Edit page index' })).toBeNull()
    expect(screen.getByText('Projects')).toBeVisible()
    expect(screen.getByText('Title 0001')).toBeVisible()

    await fireEvent.click(screen.getByRole('button', { name: /Projects/ }))
    expect(onopenfolder).toHaveBeenCalledWith(childFolder)

    await fireEvent.click(screen.getByRole('button', { name: /Title 0001/ }))
    expect(onopenpage).toHaveBeenCalledWith(firstPage.id)
  })

  it('keeps the new-page action available but disabled for read-only folders', async () => {
    setup(folder(), { canCreatePage: false })
    expect(screen.getByRole('button', { name: '+ New page' })).toBeDisabled()
  })

  it('shows the empty workspace when no folder resolved', () => {
    setup(null)
    expect(
      screen.getByRole('heading', { name: 'No folders yet' }),
    ).toBeVisible()
    expect(screen.queryByRole('button', { name: '+ New page' })).toBeNull()
  })

  it('exposes the page index editor when dev tools are enabled', async () => {
    const { onopendevtools } = setup(folder(), { devToolsEnabled: true })
    await fireEvent.click(
      screen.getByRole('button', { name: 'Edit page index' }),
    )
    expect(onopendevtools).toHaveBeenCalledOnce()
  })
})
