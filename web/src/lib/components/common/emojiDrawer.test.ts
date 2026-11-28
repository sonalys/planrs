import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DocumentId } from '@/lib/models/ids'
import { createEmojiDrawer } from '@/lib/components/common/emojiDrawer.svelte'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createEmojiDrawer', () => {
  it('opens at a point and returns the chosen target', () => {
    const drawer = createEmojiDrawer()
    drawer.openAt(20, 40, { kind: 'folder', folderId: 'folder-1' })
    expect(drawer.open).toEqual({
      x: 20,
      y: 40,
      target: { kind: 'folder', folderId: 'folder-1' },
    })
    expect(drawer.take()).toEqual({
      x: 20,
      y: 40,
      target: { kind: 'folder', folderId: 'folder-1' },
    })
    expect(drawer.open).toBeNull()
  })

  it('closes the drawer', () => {
    const drawer = createEmojiDrawer()
    drawer.openAt(10, 10, { kind: 'page', pageId: 'page-1' as DocumentId })
    drawer.close()
    expect(drawer.open).toBeNull()
  })

  it('opens below an anchor element', () => {
    const drawer = createEmojiDrawer()
    const anchor = document.createElement('button')
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue({
      left: 30,
      bottom: 60,
      top: 20,
      right: 80,
      width: 50,
      height: 40,
      x: 30,
      y: 20,
      toJSON: () => ({}),
    })
    drawer.openFor(anchor, { kind: 'folder', folderId: 'folder-1' })
    expect(drawer.open?.x).toBe(30)
    expect(drawer.open?.y).toBe(68)
  })

  it('keeps the picker inside the viewport', () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(320)
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(300)
    const drawer = createEmojiDrawer()
    drawer.openAt(10_000, 10_000, { kind: 'folder', folderId: 'folder-1' })
    expect(drawer.open?.x).toBe(8)
    expect(drawer.open?.y).toBe(8)
  })
})
