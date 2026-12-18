import { render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { userId } from '@/lib/models/ids'
import type { DocumentSnapshotSummary } from '@/lib/models/types'
import '@/app.css'
import PageSnapshotBanner from './PageSnapshotBanner.svelte'
import PageSnapshotsDialog from './PageSnapshotsDialog.svelte'

const ALICE = userId('0190a000-0000-7000-8000-00000000b001')

const ITEMS: DocumentSnapshotSummary[] = [
  {
    id: '2',
    counter: 2,
    actor: { id: ALICE, username: 'alice' },
    created_at: '2026-12-18T14:30:00Z',
    size_bytes: 4096,
  },
  {
    id: '1',
    counter: 1,
    actor: { id: ALICE, username: 'alice' },
    created_at: '2026-12-17T09:15:00Z',
    size_bytes: 1024,
  },
]

describe('PageSnapshots browser modal and banner geometry', () => {
  it('opens as a native top-layer modal with closedby=any and scroll containment', () => {
    const onClose = vi.fn()
    const { container } = render(PageSnapshotsDialog, {
      pageTitle: 'Release Plan',
      items: ITEMS,
      nextCursor: null,
      loading: false,
      loadingMore: false,
      taking: false,
      openingId: null,
      restoringId: null,
      viewingId: '2',
      canWrite: true,
      networkOnline: true,
      error: '',
      activityName: (person) => person?.username ?? 'Unknown',
      onOpenUser: vi.fn(),
      onTake: vi.fn(),
      onView: vi.fn(),
      onRestore: vi.fn(),
      onLoadMore: vi.fn(),
      onClose,
    })

    const dialog = container.querySelector('dialog')
    expect(dialog).not.toBeNull()
    expect(dialog?.open).toBe(true)
    expect(dialog?.matches(':modal')).toBe(true)
    expect(dialog?.getAttribute('closedby')).toBe('any')
    expect(dialog?.getAttribute('aria-labelledby')).toBe(
      'snapshots-dialog-title',
    )
    expect(dialog?.getAttribute('role')).toBeNull()
    expect(dialog?.getAttribute('aria-modal')).toBeNull()

    const dialogStyle = getComputedStyle(dialog as HTMLDialogElement)
    expect(dialogStyle.overscrollBehavior).toBe('contain')
    expect(dialogStyle.display).toBe('flex')

    const rect = dialog?.getBoundingClientRect()
    expect(rect?.width ?? 0).toBeGreaterThan(280)
    expect(rect?.height ?? 0).toBeGreaterThan(120)

    const restoreBtn = screen.getByRole('button', {
      name: 'Restore snapshot #1',
    })
    const btnRect = restoreBtn.getBoundingClientRect()
    expect(btnRect.width).toBeGreaterThanOrEqual(24)
    expect(btnRect.height).toBeGreaterThanOrEqual(24)
  })

  it('renders the read-only snapshot banner without overflowing its container', () => {
    const host = document.createElement('div')
    host.style.width = '760px'
    document.body.append(host)
    try {
      render(PageSnapshotBanner, {
        target: host,
        props: {
          snapshot: ITEMS[0],
          canWrite: true,
          networkOnline: true,
          restoring: false,
          activityName: (person) => person?.username ?? 'Unknown',
          onOpenUser: vi.fn(),
          onOpenSnapshots: vi.fn(),
          onRestore: vi.fn(),
          onExit: vi.fn(),
        },
      })

      const banner = host.querySelector('.snapshot-banner')
      expect(banner).not.toBeNull()
      const rect = banner?.getBoundingClientRect()
      expect(rect?.width ?? 0).toBeLessThanOrEqual(760.5)
      expect(rect?.height ?? 0).toBeGreaterThan(40)
    } finally {
      host.remove()
    }
  })
})
