import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'svelte'
import { documentId } from '@/lib/models/ids'
import type { DocumentSummary } from '@/lib/models/types'
import TrashView from './TrashView.svelte'

const DOC_ALPHA = documentId('0190a000-0000-7000-8000-000000003001')
const DOC_BETA = documentId('0190a000-0000-7000-8000-000000003002')
const DOC_GAMMA = documentId('0190a000-0000-7000-8000-000000003003')

const SAMPLE_DOCS: DocumentSummary[] = [
  {
    id: DOC_ALPHA,
    created_at: '2026-12-01T09:00:00Z',
    updated_at: '2026-12-03T10:00:00Z',
    deleted_at: '2026-12-10T10:00:00Z',
    deleted_by: null,
    properties: {
      content_type: 'page',
      title: 'Alpha Notes',
      folder: 'workspace/projects',
      Status: { type: 'string', value: 'Draft' },
    },
  },
  {
    id: DOC_BETA,
    created_at: '2026-12-02T09:00:00Z',
    updated_at: '2026-12-05T10:00:00Z',
    deleted_at: '2026-12-14T15:00:00Z',
    deleted_by: null,
    properties: {
      content_type: 'page',
      title: 'Beta Spec',
      folder: 'workspace/resources',
      Status: { type: 'string', value: 'Done' },
    },
  },
  {
    id: DOC_GAMMA,
    created_at: '2026-12-03T09:00:00Z',
    updated_at: '2026-12-04T10:00:00Z',
    deleted_at: '2026-12-12T12:00:00Z',
    deleted_by: null,
    properties: {
      content_type: 'page',
      title: 'Gamma Checklist',
      folder: 'workspace/projects',
      Status: { type: 'string', value: 'Done' },
    },
  },
]

const FOLDER_LABELS: Record<string, string> = {
  'workspace/projects': 'Projects',
  'workspace/resources': 'Resources',
  root: 'Workspace',
}

function props(
  overrides: Partial<ComponentProps<typeof TrashView>> = {},
): ComponentProps<typeof TrashView> {
  return {
    documents: SAMPLE_DOCS,
    loading: false,
    error: '',
    restorableIds: new Set([DOC_ALPHA, DOC_BETA]),
    isAdmin: false,
    canWriteReference: () => false,
    networkOnline: true,
    retentionDays: 30,
    documentTitle: (doc) =>
      typeof doc.properties.title === 'string' ? doc.properties.title : 'Page',
    folderLabel: (key) => FOLDER_LABELS[key ?? 'root'] ?? key ?? 'Workspace',
    folderOptions: [
      { key: 'workspace/projects', label: 'Projects' },
      { key: 'workspace/resources', label: 'Resources' },
    ],
    userOptions: [],
    documentOptions: [],
    onOpenPage: vi.fn(),
    onRestorePage: vi.fn(async () => {}),
    onkeydown: vi.fn(),
    ...overrides,
  }
}

beforeEach(() => {
  localStorage.clear()
})

describe('TrashView', () => {
  it('renders deleted documents sorted by deleted date descending and gates Restore by restorableIds', async () => {
    const onOpenPage = vi.fn()
    const onRestorePage = vi.fn(async () => {})
    const { container } = render(
      TrashView,
      props({ onOpenPage, onRestorePage }),
    )

    expect(screen.getByRole('heading', { name: 'Trash' })).toBeVisible()
    expect(
      screen.getByText('3 deleted documents · Permanently removed after 30 days'),
    ).toBeVisible()

    const titles = [
      ...container.querySelectorAll('.folder-document-title'),
    ].map((el) => el.textContent?.trim())
    expect(titles).toEqual(['Beta Spec', 'Gamma Checklist', 'Alpha Notes'])

    const deletedHeader = screen.getByRole('columnheader', { name: /Deleted/i })
    expect(deletedHeader).toHaveAttribute('aria-sort', 'descending')

    expect(
      screen.getByRole('button', { name: 'Restore Alpha Notes' }),
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Restore Beta Spec' }),
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Restore Gamma Checklist' }),
    ).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Beta Spec' }))
    expect(onOpenPage).toHaveBeenCalledWith(SAMPLE_DOCS[1])

    await userEvent.click(
      screen.getByRole('button', { name: 'Restore Alpha Notes' }),
    )
    expect(onRestorePage).toHaveBeenCalledWith(DOC_ALPHA)
  })

  it('filters deleted documents by search query and property filter rules', async () => {
    const { container } = render(TrashView, props())
    const search = screen.getByRole('searchbox', {
      name: 'Search deleted documents',
    })

    await userEvent.type(search, 'resources')
    expect(
      [...container.querySelectorAll('.folder-document-title')].map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual(['Beta Spec'])

    await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(container.querySelectorAll('.folder-document-title')).toHaveLength(3)

    await userEvent.click(screen.getByRole('button', { name: 'Filter' }))
    const propertySelect = screen.getByRole('combobox', {
      name: 'Rule 1 property',
    })
    await fireEvent.change(propertySelect, { target: { value: 'Status' } })
    const valueInput = screen.getByLabelText('Rule 1 value')
    await fireEvent.input(valueInput, { target: { value: 'Done' } })

    await vi.waitFor(() => {
      const titles = [
        ...container.querySelectorAll('.folder-document-title'),
      ].map((el) => el.textContent?.trim())
      expect(titles).toEqual(['Beta Spec', 'Gamma Checklist'])
    })

    await fireEvent.change(propertySelect, { target: { value: 'deleted_at' } })
    const operatorSelect = screen.getByRole('combobox', {
      name: 'Rule 1 operator',
    })
    await fireEvent.change(operatorSelect, { target: { value: 'gte' } })
    const dateInput = screen.getByLabelText('Rule 1 value')
    await fireEvent.change(dateInput, { target: { value: '2026-12-13' } })

    await vi.waitFor(() => {
      const titles = [
        ...container.querySelectorAll('.folder-document-title'),
      ].map((el) => el.textContent?.trim())
      expect(titles).toEqual(['Beta Spec'])
    })
  })

  it('sorts by column headers, groups by folder, and switches between table, grid, and card views', async () => {
    const { container } = render(TrashView, props())

    await userEvent.click(screen.getByRole('button', { name: 'Name' }))
    expect(screen.getByRole('columnheader', { name: /Name/i })).toHaveAttribute(
      'aria-sort',
      'ascending',
    )
    expect(
      [...container.querySelectorAll('.folder-document-title')].map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual(['Alpha Notes', 'Beta Spec', 'Gamma Checklist'])

    await userEvent.click(screen.getByRole('button', { name: 'Name' }))
    expect(screen.getByRole('columnheader', { name: /Name/i })).toHaveAttribute(
      'aria-sort',
      'descending',
    )
    expect(
      [...container.querySelectorAll('.folder-document-title')].map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual(['Gamma Checklist', 'Beta Spec', 'Alpha Notes'])

    const groupSelect = screen.getByRole('combobox', {
      name: 'Group deleted documents by',
    })
    await fireEvent.change(groupSelect, { target: { value: 'folder' } })
    const groupLabels = [
      ...container.querySelectorAll('.folder-group-label'),
    ].map((el) => el.textContent?.trim())
    expect(groupLabels).toEqual(['Projects', 'Resources'])

    await userEvent.click(screen.getByRole('button', { name: 'Grid' }))
    expect(container.querySelectorAll('.folder-doc-tile')).toHaveLength(3)

    await userEvent.click(screen.getByRole('button', { name: 'Card' }))
    expect(container.querySelectorAll('.folder-doc-card')).toHaveLength(3)
    expect(container.textContent).toContain('Status')
    expect(container.textContent).toContain('Draft')
  })

  it('shows empty state with retention notice and disables Restore while offline', () => {
    const { rerender } = render(TrashView, props({ documents: [] }))
    expect(
      screen.getByText(
        'Trash is empty. Deleted pages are permanently removed after 30 days.',
      ),
    ).toBeVisible()

    void rerender(props({ documents: SAMPLE_DOCS, networkOnline: false }))
    expect(
      screen.getByRole('button', { name: 'Restore Alpha Notes' }),
    ).toBeDisabled()
  })
})
