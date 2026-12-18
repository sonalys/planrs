import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { userId } from '@/lib/models/ids'
import type { DocumentSnapshotSummary } from '@/lib/models/types'
import PageSnapshotBanner from './PageSnapshotBanner.svelte'

const ALICE = userId('0190a000-0000-7000-8000-00000000a002')

const SNAPSHOT: DocumentSnapshotSummary = {
  id: '7',
  counter: 3,
  actor: { id: ALICE, username: 'alice' },
  created_at: '2026-12-18T16:00:00Z',
  size_bytes: 1536,
}

describe('PageSnapshotBanner', () => {
  it('shows read-only snapshot metadata and triggers actions', async () => {
    const onOpenUser = vi.fn()
    const onOpenSnapshots = vi.fn()
    const onRestore = vi.fn()
    const onExit = vi.fn()

    render(PageSnapshotBanner, {
      snapshot: SNAPSHOT,
      canWrite: true,
      networkOnline: true,
      restoring: false,
      activityName: (person) => person?.username ?? 'Unknown',
      onOpenUser,
      onOpenSnapshots,
      onRestore,
      onExit,
    })

    expect(screen.getByText('Snapshot #3')).toBeTruthy()
    expect(screen.getByText('Read-only')).toBeTruthy()
    expect(screen.getByText(/1\.5 KB/)).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: 'alice' }))
    expect(onOpenUser).toHaveBeenCalledWith(ALICE)

    await userEvent.click(screen.getByRole('button', { name: 'Snapshots' }))
    expect(onOpenSnapshots).toHaveBeenCalledOnce()

    await userEvent.click(
      screen.getByRole('button', { name: 'Restore snapshot #3' }),
    )
    expect(onRestore).toHaveBeenCalledOnce()

    await userEvent.click(screen.getByRole('button', { name: 'Back to live' }))
    expect(onExit).toHaveBeenCalledOnce()
  })

  it('hides restore button when user cannot write', () => {
    render(PageSnapshotBanner, {
      snapshot: SNAPSHOT,
      canWrite: false,
      networkOnline: true,
      restoring: false,
      activityName: (person) => person?.username ?? 'Unknown',
      onOpenUser: vi.fn(),
      onOpenSnapshots: vi.fn(),
      onRestore: vi.fn(),
      onExit: vi.fn(),
    })

    expect(
      screen.queryByRole('button', { name: 'Restore snapshot #3' }),
    ).toBeNull()
    expect(screen.getByRole('button', { name: 'Back to live' })).toBeEnabled()
  })
})
