import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId } from '@/lib/models/ids'
import { newUpdateKey, putQueuedBlob, removeQueuedBlob } from '@/lib/api/offline'
import {
  connectionState,
  syncProgress as appSyncProgress,
  watchSyncProgress,
} from './connection.svelte'
import {
  SYNC_RING_DELAY_MS,
  SYNC_RING_FULL_MS,
  SyncProgress,
} from './syncProgress.svelte'

/*
 * Requirements (Sidebar.spec.md, "Sync indicator"): the sidebar's connection
 * dot becomes a hollow ring, one and a half times as wide, once unsent
 * changes have waited 400 ms while connected. The ring fills as they reach
 * the server, fills completely when the last one does, and then shrinks back
 * into the filled dot. Offline or connecting, the dot stays a dot.
 */

describe('the sync indicator', () => {
  let indicator: SyncProgress

  beforeEach(() => {
    vi.useFakeTimers()
    indicator = new SyncProgress()
    indicator.setOnline(true)
  })

  afterEach(() => {
    indicator.dispose()
    vi.useRealTimers()
  })

  // FR-SIDEBAR-066
  it('is a dot while nothing waits', () => {
    indicator.record(0)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS * 2)
    expect(indicator.ring).toBe(false)
  })

  // FR-SIDEBAR-067
  it('becomes a ring once changes have waited 400 ms', () => {
    indicator.record(2)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS - 1)
    expect(indicator.ring).toBe(false)
    vi.advanceTimersByTime(1)
    expect(indicator.ring).toBe(true)
    expect(indicator.progress).toBe(0)
  })

  // FR-SIDEBAR-070
  it('stays a dot when the changes are sent within 400 ms', () => {
    indicator.record(3)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS / 2)
    indicator.record(1)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS / 2 - 1)
    indicator.record(0)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS * 2)
    expect(indicator.ring).toBe(false)
  })

  // FR-SIDEBAR-068
  it('fills with the share of the changes sent, counting those queued meanwhile', () => {
    indicator.record(4)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS)
    indicator.record(3)
    expect(indicator.progress).toBe(1 / 4)
    // Two more queued: six in this run, one of them sent.
    indicator.record(5)
    expect(indicator.progress).toBe(1 / 6)
    indicator.record(2)
    expect(indicator.progress).toBe(4 / 6)
    expect(indicator.ring).toBe(true)
  })

  // FR-SIDEBAR-069
  it('fills completely when the last change is sent, then shrinks into the dot', () => {
    indicator.record(2)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS)
    indicator.record(1)
    indicator.record(0)
    expect(indicator.progress).toBe(1)
    expect(indicator.ring).toBe(true)
    vi.advanceTimersByTime(SYNC_RING_FULL_MS - 1)
    expect(indicator.ring).toBe(true)
    vi.advanceTimersByTime(1)
    expect(indicator.ring).toBe(false)
  })

  // FR-SIDEBAR-068, FR-SIDEBAR-069
  it('goes on filling when a change is queued while the full ring shows', () => {
    indicator.record(1)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS)
    indicator.record(0)
    vi.advanceTimersByTime(SYNC_RING_FULL_MS / 2)
    indicator.record(1)
    expect(indicator.progress).toBe(1 / 2)
    vi.advanceTimersByTime(SYNC_RING_FULL_MS)
    expect(indicator.ring).toBe(true)
    indicator.record(0)
    vi.advanceTimersByTime(SYNC_RING_FULL_MS)
    expect(indicator.ring).toBe(false)
  })

  // FR-SIDEBAR-068: a new run starts from an empty ring.
  it('starts the next run from empty', () => {
    indicator.record(1)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS)
    indicator.record(0)
    vi.advanceTimersByTime(SYNC_RING_FULL_MS)
    indicator.record(3)
    expect(indicator.progress).toBe(0)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS)
    indicator.record(2)
    expect(indicator.progress).toBe(1 / 3)
  })

  // FR-SIDEBAR-071
  it('is a dot while offline, and counts from what waits when the connection returns', () => {
    indicator.record(4)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS)
    indicator.record(3)
    expect(indicator.ring).toBe(true)

    indicator.setOnline(false)
    expect(indicator.ring).toBe(false)
    indicator.record(5)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS * 2)
    expect(indicator.ring).toBe(false)

    indicator.setOnline(true)
    indicator.record(5)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS)
    expect(indicator.ring).toBe(true)
    indicator.record(4)
    expect(indicator.progress).toBe(1 / 5)
  })
})

describe('the app sync indicator', () => {
  const transportStatus = connectionState.transportStatus
  const networkOnline = connectionState.networkOnline

  afterEach(() => {
    connectionState.transportStatus = transportStatus
    connectionState.networkOnline = networkOnline
  })

  // FR-SIDEBAR-067, FR-SIDEBAR-069, FR-SIDEBAR-073: an image upload queued
  // while connected is counted without the popover open, shows the ring
  // while it waits, and the dot once it is sent.
  it('follows a queued image upload until it is sent', async () => {
    connectionState.transportStatus = 'open'
    connectionState.networkOnline = true
    const stop = watchSyncProgress()
    try {
      await vi.waitFor(() =>
        expect(connectionState.pendingSyncLabel).toBe('Everything is synced.'),
      )
      const key = newUpdateKey()
      await putQueuedBlob({
        key,
        kind: 'upload',
        blob: documentId('0190a000-0000-7000-8000-000000000261'),
        document: documentId('0190a000-0000-7000-8000-000000000260'),
        name: 'Floor plan.png',
        media_type: 'image/png',
        size: 1,
        bytes: new Uint8Array([1]).buffer,
        owner: null,
        queuedAt: Date.now(),
      })
      await vi.waitFor(() =>
        expect(connectionState.pendingSyncLabel).toBe('1 change queued to sync.'),
      )
      await vi.waitFor(() => expect(appSyncProgress.ring).toBe(true), {
        timeout: SYNC_RING_DELAY_MS * 4,
      })
      expect(appSyncProgress.progress).toBe(0)

      await removeQueuedBlob(key)
      await vi.waitFor(() => expect(appSyncProgress.progress).toBe(1))
      expect(connectionState.pendingSyncLabel).toBe('Everything is synced.')
      await vi.waitFor(() => expect(appSyncProgress.ring).toBe(false), {
        timeout: SYNC_RING_FULL_MS * 4,
      })
    } finally {
      stop()
    }
  })
})
