import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DocumentId } from '@/lib/models/ids'
import { createEmojiDrawer } from './emojiDrawer.svelte'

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

  // FR-ASSISTIVE-017
  it('restores focus to the opener on close and take', () => {
    const drawer = createEmojiDrawer()
    const opener = document.createElement('button')
    const other = document.createElement('button')
    document.body.append(opener, other)

    drawer.openFor(opener, { kind: 'page', pageId: 'page-1' as DocumentId })
    other.focus()
    expect(document.activeElement).toBe(other)

    drawer.close()
    expect(document.activeElement).toBe(opener)

    // openAt captures the currently focused element as its opener.
    opener.focus()
    drawer.openAt(40, 50, { kind: 'page', pageId: 'page-1' as DocumentId })
    other.focus()
    drawer.take()
    expect(document.activeElement).toBe(opener)

    opener.remove()
    other.remove()
  })

  // FR-ASSISTIVE-021
  it('restores focus to fallbackOpener when removing an emoji unmounts the original trigger', () => {
    const drawer = createEmojiDrawer()
    const emojiTrigger = document.createElement('button')
    const titleInput = document.createElement('input')
    const pickerButton = document.createElement('button')
    document.body.append(emojiTrigger, titleInput, pickerButton)

    drawer.openFor(
      emojiTrigger,
      { kind: 'page', pageId: 'page-1' as DocumentId, mode: 'leading' },
      titleInput,
    )
    pickerButton.focus()
    drawer.take()
    expect(document.activeElement).toBe(emojiTrigger)

    // Simulate removing the leading emoji, which unmounts emojiTrigger.
    emojiTrigger.remove()
    drawer.ensureFocusRestored()
    expect(document.activeElement).toBe(titleInput)

    titleInput.remove()
    pickerButton.remove()
  })
})
