import { flushSync } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId } from '@/lib/models/ids'
import {
  cacheJson,
  newUpdateKey,
  putQueuedBlob,
  queuePropertyPatch,
  readPropertyPatches,
  removePropertyPatch,
  removeQueuedBlob,
  stopDeviceWrites,
} from '@/lib/api/offline'
import {
  connectionState,
  SYNC_RECOUNT_MS,
  SYNC_STATUS_SETTLE_MS,
  syncProgress as appSyncProgress,
  watchSyncProgress,
} from './connection.svelte'
import {
  SYNC_RING_DELAY_MS,
  SYNC_RING_FULL_MS,
  SyncProgress,
} from './syncProgress.svelte'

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
  it('is a dot while nothing waits', () => {
    indicator.record(0)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS * 2)
    expect(indicator.ring).toBe(false)
  })
  it('becomes a ring once changes have waited 400 ms', () => {
    indicator.record(2)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS - 1)
    expect(indicator.ring).toBe(false)
    vi.advanceTimersByTime(1)
    expect(indicator.ring).toBe(true)
    expect(indicator.progress).toBe(0)
  })
  it('stays a dot when the changes are sent within 400 ms', () => {
    indicator.record(3)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS / 2)
    indicator.record(1)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS / 2 - 1)
    indicator.record(0)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS * 2)
    expect(indicator.ring).toBe(false)
  })
  it('fills with the share of the changes sent, counting those queued meanwhile', () => {
    indicator.record(4)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS)
    indicator.record(3)
    expect(indicator.progress).toBe(1 / 4)
    indicator.record(5)
    expect(indicator.progress).toBe(1 / 6)
    indicator.record(2)
    expect(indicator.progress).toBe(4 / 6)
    expect(indicator.ring).toBe(true)
  })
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
  it('takes a count that is not a number for none', () => {
    indicator.record(2)
    vi.advanceTimersByTime(SYNC_RING_DELAY_MS)
    indicator.record(Number.NaN)
    expect(indicator.progress).toBe(1)
    indicator.record(2)
    expect(indicator.progress).toBe(2 / 4)
  })
})

describe('the app sync indicator', () => {
  const transportStatus = connectionState.transportStatus
  const networkOnline = connectionState.networkOnline

  afterEach(() => {
    connectionState.transportStatus = transportStatus
    connectionState.networkOnline = networkOnline
  })
  it('follows a queued image upload until it is sent', async () => {
    const stop = await startWatch()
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
        expect(connectionState.pendingSyncLabel).toBe(
          '1 change queued to sync.',
        ),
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
  it('starts a fresh run when the connection returns', async () => {
    connectionState.transportStatus = 'open'
    connectionState.networkOnline = true
    const destroy = $effect.root(() => {
      $effect(watchSyncProgress)
    })
    try {
      await waitForLabel('Everything is synced.')
      queuePropertyPatch(FIRST, { title: 'Plan' })
      queuePropertyPatch(SECOND, { title: 'Plan' })
      await waitForLabel('2 changes queued to sync.')
      await vi.waitFor(() => expect(appSyncProgress.ring).toBe(true), {
        timeout: SYNC_RING_DELAY_MS * 4,
      })

      connectionState.networkOnline = false
      flushSync()
      expect(appSyncProgress.ring).toBe(false)
      dropPatch(FIRST)
      await waitForLabel('1 change queued to sync.')
      await new Promise((resolve) =>
        setTimeout(resolve, SYNC_RING_DELAY_MS * 2),
      )
      expect(appSyncProgress.ring).toBe(false)

      connectionState.networkOnline = true
      flushSync()
      await vi.waitFor(() => expect(appSyncProgress.ring).toBe(true), {
        timeout: SYNC_RING_DELAY_MS * 4,
      })
      expect(appSyncProgress.progress).toBe(0)
      dropPatch(SECOND)
      await vi.waitFor(() => expect(appSyncProgress.progress).toBe(1))
    } finally {
      destroy()
      clearPatches()
    }
  })
  it('stops counting once the watch is cleaned up', async () => {
    const stop = await startWatch()
    await waitForLabel('Everything is synced.')
    stop()
    queuePropertyPatch(FIRST, { title: 'Plan' })
    await ticks(50)
    expect(connectionState.pendingSyncLabel).toBe('Everything is synced.')
    clearPatches()
  })
  it('counts every change heard while a count runs', async () => {
    const stop = await startWatch()
    try {
      await waitForLabel('Everything is synced.')
      queuePropertyPatch(FIRST, { title: 'Plan' })
      queuePropertyPatch(SECOND, { title: 'Plan' })
      queuePropertyPatch(THIRD, { title: 'Plan' })
      await waitForLabel('3 changes queued to sync.')
      clearPatches()
      await waitForLabel('Everything is synced.')
    } finally {
      stop()
      clearPatches()
    }
  })

  describe('with timers under test control', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    })

    afterEach(() => {
      vi.useRealTimers()
    })
    it('counts again less often while the count stays the same', async () => {
      const stop = await startWatch()
      try {
        await waitForLabel('Everything is synced.')
        queuePropertyPatch(FIRST, { title: 'Plan' })
        await waitForLabel('1 change queued to sync.')

        addPatchUnheard(SECOND)
        await advance(SYNC_RECOUNT_MS - 1)
        expect(connectionState.pendingSyncLabel).toBe(
          '1 change queued to sync.',
        )
        await advance(1)
        await waitForLabel('2 changes queued to sync.')
        await advance(SYNC_RECOUNT_MS)
        addPatchUnheard(THIRD)
        await advance(SYNC_RECOUNT_MS * 2 - 1)
        expect(connectionState.pendingSyncLabel).toBe(
          '2 changes queued to sync.',
        )
        await advance(1)
        await waitForLabel('3 changes queued to sync.')
      } finally {
        stop()
        clearPatches()
      }
    })
    it('lets the popover status settle before it changes', async () => {
      const stop = await startWatch()
      try {
        await waitForLabel('Everything is synced.')
        await advance(SYNC_STATUS_SETTLE_MS)
        expect(connectionState.pendingSyncStatus).toBe('Everything is synced.')

        queuePropertyPatch(FIRST, { title: 'Plan' })
        await waitForLabel('1 change queued to sync.')
        expect(connectionState.pendingSyncStatus).toBe('Everything is synced.')
        await advance(SYNC_STATUS_SETTLE_MS - 1)
        expect(connectionState.pendingSyncStatus).toBe('Everything is synced.')
        await advance(1)
        expect(connectionState.pendingSyncStatus).toBe(
          '1 change queued to sync.',
        )
      } finally {
        stop()
        clearPatches()
      }
    })
  })
  it('keeps what it showed when the device storage cannot be read', async () => {
    const stop = await startWatch()
    try {
      await waitForLabel('Everything is synced.')
      queuePropertyPatch(FIRST, { title: 'Plan' })
      await waitForLabel('1 change queued to sync.')
      stopDeviceWrites()
      queuePropertyPatch(SECOND, { title: 'Plan' })
      await ticks(50)
      expect(connectionState.pendingSyncLabel).toBe('1 change queued to sync.')
    } finally {
      stop()
    }
  })
})

const FIRST = documentId('0190a000-0000-7000-8000-000000000262')
const SECOND = documentId('0190a000-0000-7000-8000-000000000263')
const THIRD = documentId('0190a000-0000-7000-8000-000000000264')
const DEMO = [FIRST, SECOND, THIRD] as const

async function startWatch(): Promise<() => void> {
  connectionState.transportStatus = 'open'
  connectionState.networkOnline = true
  const stop = watchSyncProgress()
  await ticks(50)
  return stop
}

async function ticks(count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function waitForLabel(label: string): Promise<void> {
  for (let index = 0; index < 500; index += 1) {
    if (connectionState.pendingSyncLabel === label) return
    await ticks(1)
  }
  expect(connectionState.pendingSyncLabel).toBe(label)
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  await ticks(20)
}

function addPatchUnheard(id: (typeof DEMO)[number]): void {
  cacheJson('propertyPatches', [
    ...readPropertyPatches(),
    { id, properties: { title: 'Plan' }, queuedAt: Date.now() },
  ])
}

function dropPatch(id: (typeof DEMO)[number]): void {
  const patch = readPropertyPatches().find((entry) => entry.id === id)
  if (patch) removePropertyPatch(patch)
}

function clearPatches(): void {
  for (const patch of readPropertyPatches()) {
    if ((DEMO as readonly string[]).includes(patch.id))
      removePropertyPatch(patch)
  }
}
