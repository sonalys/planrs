import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearAndroidIncomingShare,
  getAndroidCapabilities,
  getPendingAndroidIncomingShare,
  isAndroidNative,
  listenAndroidEvent,
  parseAndroidIncomingShare,
  readAndroidIncomingShareFile,
  readAndroidIncomingSharePreview,
  saveAndroidBlobFile,
} from './androidBridge'

function setCapacitor(value: unknown): void {
  Object.defineProperty(window, 'Capacitor', {
    value,
    configurable: true,
    writable: true,
  })
}

afterEach(() => {
  setCapacitor(undefined)
})

describe('androidBridge', () => {
  it('returns false on standard web browsers without Capacitor', () => {
    expect(isAndroidNative()).toBe(false)
  })

  it('detects Capacitor Android with PlanrsAndroid plugin', async () => {
    const getCapabilities = vi.fn().mockResolvedValue({
      bridgeVersion: 1,
      versionCode: 3,
      versionName: '0.3.0',
      serverOrigin: 'https://notes.example.com',
      unifiedPush: true,
      workManager: true,
      widgets: true,
      oidcCustomTab: true,
      apkUpdater: true,
    })
    setCapacitor({
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        PlanrsAndroid: { getCapabilities },
      },
    })

    expect(isAndroidNative()).toBe(true)
    const caps = await getAndroidCapabilities()
    expect(caps?.versionCode).toBe(3)
    expect(caps?.serverOrigin).toBe('https://notes.example.com')
  })

  it('registers and disposes plugin listeners cleanly', async () => {
    const remove = vi.fn()
    const listeners: Array<(payload: unknown) => void> = []
    setCapacitor({
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        PlanrsAndroid: {
          addListener: vi.fn((_name, fn: (payload: unknown) => void) => {
            listeners.push(fn)
            return Promise.resolve({ remove })
          }),
        },
      },
    })

    const received: unknown[] = []
    const stop = listenAndroidEvent('updateProgress', (payload) => {
      received.push(payload)
    })
    await Promise.resolve()
    listeners[0]?.({ status: 'downloading', percent: 45 })
    expect(received).toEqual([{ status: 'downloading', percent: 45 }])

    stop()
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it('encodes blob files to base64 when saving natively', async () => {
    const saveDownloadedFile = vi.fn().mockResolvedValue({ saved: true })
    setCapacitor({
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        PlanrsAndroid: { saveDownloadedFile },
      },
    })

    const saved = await saveAndroidBlobFile(
      new Blob(['hello planrs'], { type: 'text/plain' }),
      'note.txt',
    )
    expect(saved).toBe(true)
    expect(saveDownloadedFile).toHaveBeenCalledWith({
      filename: 'note.txt',
      mimeType: 'text/plain',
      base64Data: btoa('hello planrs'),
    })
  })

  it('parses, previews, streams chunks, and clears incoming Android shares', async () => {
    const chunk1 = btoa('hello ')
    const chunk2 = btoa('planrs!')
    const getPendingIncomingShare = vi.fn().mockResolvedValue({
      share: {
        id: 'share-1',
        createdAtMs: 1_700_000_000_000,
        items: [
          {
            id: 'item_0',
            name: 'photo.png',
            mimeType: 'image/png',
            size: 13,
            isImage: true,
            coordinates: { lat: 48.8583704, lng: 2.2944813 },
          },
        ],
        skippedCount: 1,
      },
    })
    const readIncomingSharePreview = vi.fn().mockResolvedValue({
      dataUrl: 'data:image/jpeg;base64,abc',
      width: 800,
      height: 600,
    })
    const readIncomingShareChunk = vi
      .fn()
      .mockResolvedValueOnce({
        base64Data: chunk1,
        bytesRead: 6,
        totalSize: 13,
        eof: false,
      })
      .mockResolvedValueOnce({
        base64Data: chunk2,
        bytesRead: 7,
        totalSize: 13,
        eof: true,
      })
    const clearIncomingShare = vi.fn().mockResolvedValue(undefined)

    setCapacitor({
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        PlanrsAndroid: {
          getPendingIncomingShare,
          readIncomingSharePreview,
          readIncomingShareChunk,
          clearIncomingShare,
        },
      },
    })

    const pending = await getPendingAndroidIncomingShare()
    expect(pending).toEqual({
      id: 'share-1',
      createdAtMs: 1_700_000_000_000,
      items: [
        {
          id: 'item_0',
          name: 'photo.png',
          mimeType: 'image/png',
          size: 13,
          isImage: true,
          coordinates: { lat: 48.85837, lng: 2.294481 },
        },
      ],
      skippedCount: 1,
    })

    const preview = await readAndroidIncomingSharePreview('share-1', 'item_0', 200)
    expect(preview).toEqual({
      dataUrl: 'data:image/jpeg;base64,abc',
      width: 800,
      height: 600,
    })

    const file = await readAndroidIncomingShareFile('share-1', pending!.items[0])
    expect(file.name).toBe('photo.png')
    expect(file.type).toBe('image/png')
    expect(await file.text()).toBe('hello planrs!')
    expect(readIncomingShareChunk).toHaveBeenCalledTimes(2)
    expect(readIncomingShareChunk).toHaveBeenNthCalledWith(1, {
      shareId: 'share-1',
      itemId: 'item_0',
      offset: 0,
      length: 512 * 1024,
    })
    expect(readIncomingShareChunk).toHaveBeenNthCalledWith(2, {
      shareId: 'share-1',
      itemId: 'item_0',
      offset: 6,
      length: 512 * 1024,
    })

    await clearAndroidIncomingShare('share-1')
    expect(clearIncomingShare).toHaveBeenCalledWith({ shareId: 'share-1' })

    expect(parseAndroidIncomingShare({ id: 'empty', items: [] })).toBeNull()
    expect(
      parseAndroidIncomingShare({
        id: 'text-only',
        createdAtMs: 100,
        items: [],
        error: 'Only images and files can be shared to planrs.',
      }),
    ).toEqual({
      id: 'text-only',
      createdAtMs: 100,
      items: [],
      error: 'Only images and files can be shared to planrs.',
    })
    expect(
      parseAndroidIncomingShare({
        id: 'invalid-gps',
        createdAtMs: 200,
        items: [
          {
            id: 'item_0',
            name: 'null-island.jpg',
            mimeType: 'image/jpeg',
            size: 50,
            isImage: true,
            coordinates: { lat: 0, lng: 0 },
          },
          {
            id: 'item_1',
            name: 'out-of-range.jpg',
            mimeType: 'image/jpeg',
            size: 50,
            isImage: true,
            coordinates: { lat: 95, lng: 10 },
          },
        ],
      }),
    ).toEqual({
      id: 'invalid-gps',
      createdAtMs: 200,
      items: [
        {
          id: 'item_0',
          name: 'null-island.jpg',
          mimeType: 'image/jpeg',
          size: 50,
          isImage: true,
        },
        {
          id: 'item_1',
          name: 'out-of-range.jpg',
          mimeType: 'image/jpeg',
          size: 50,
          isImage: true,
        },
      ],
    })
  })
})
