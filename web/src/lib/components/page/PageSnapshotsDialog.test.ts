import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { userId } from '@/lib/models/ids'
import type { DocumentSnapshotSummary } from '@/lib/models/types'
import PageSnapshotsDialog from './PageSnapshotsDialog.svelte'

const ALICE = userId('0190a000-0000-7000-8000-00000000a001')

const SAMPLE_ITEMS: DocumentSnapshotSummary[] = [
  {
    id: '20',
    counter: 2,
    actor: { id: ALICE, username: 'alice' },
    created_at: '2026-12-18T14:30:00Z',
    size_bytes: 2048,
  },
  {
    id: '10',
    counter: 1,
    actor: null,
    created_at: '2026-12-17T09:15:00Z',
    size_bytes: 512,
  },
]

function setup(overrides: Partial<Parameters<typeof render<typeof PageSnapshotsDialog>>[1]> = {}) {
  const onOpenUser = vi.fn()
  const onTake = vi.fn()
  const onView = vi.fn()
  const onRestore = vi.fn()
  const onLoadMore = vi.fn()
  const onClose = vi.fn()

  const result = render(PageSnapshotsDialog, {
    pageTitle: 'Architecture Spec',
    items: SAMPLE_ITEMS,
    nextCursor: null,
    loading: false,
    loadingMore: false,
    taking: false,
    openingId: null,
    restoringId: null,
    viewingId: null,
    canWrite: true,
    networkOnline: true,
    error: '',
    activityName: (person) => person?.username ?? 'Unknown',
    onOpenUser,
    onTake,
    onView,
    onRestore,
    onLoadMore,
    onClose,
    ...overrides,
  })

  return {
    ...result,
    onOpenUser,
    onTake,
    onView,
    onRestore,
    onLoadMore,
    onClose,
  }
}

describe('PageSnapshotsDialog', () => {
  it('displays counter, timestamp, formatted size, actor, and writer actions', async () => {
    const { onTake, onView, onRestore, onOpenUser } = setup()

    expect(screen.getByRole('heading', { name: 'Snapshots' })).toBeTruthy()
    expect(screen.getByText('#2')).toBeTruthy()
    expect(screen.getByText('#1')).toBeTruthy()
    expect(screen.getByText('2 KB')).toBeTruthy()
    expect(screen.getByText('512 B')).toBeTruthy()
    expect(screen.getByText('Unknown')).toBeTruthy()

    const actorBtn = screen.getByRole('button', { name: 'alice' })
    await userEvent.click(actorBtn)
    expect(onOpenUser).toHaveBeenCalledWith(ALICE)

    await userEvent.click(screen.getByRole('button', { name: 'Take snapshot' }))
    expect(onTake).toHaveBeenCalledOnce()

    await userEvent.click(
      screen.getByRole('button', { name: 'View snapshot #2' }),
    )
    expect(onView).toHaveBeenCalledWith(SAMPLE_ITEMS[0])

    await userEvent.click(
      screen.getByRole('button', { name: 'Restore snapshot #1' }),
    )
    expect(onRestore).toHaveBeenCalledWith(SAMPLE_ITEMS[1])
  })

  it('hides take and restore actions for read-only users while keeping view available', () => {
    setup({ canWrite: false })

    expect(
      screen.queryByRole('button', { name: 'Take snapshot' }),
    ).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Restore snapshot #2' }),
    ).toBeNull()
    expect(
      screen.getByRole('button', { name: 'View snapshot #2' }),
    ).toBeEnabled()
  })

  it('marks the active snapshot as Viewing and supports loading older pages', async () => {
    const { onLoadMore } = setup({ viewingId: '20', nextCursor: '1' })

    const view2 = screen.getByRole('button', { name: 'View snapshot #2' })
    expect(view2).toBeDisabled()
    expect(view2).toHaveTextContent('Viewing')

    const moreBtn = screen.getByRole('button', { name: 'Load older snapshots' })
    await userEvent.click(moreBtn)
    expect(onLoadMore).toHaveBeenCalledOnce()
  })
})
