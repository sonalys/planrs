import { render, waitFor } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'

vi.mock('emoji-picker-element/picker', () => {
  class FakePicker extends HTMLElement {}
  if (!customElements.get('fake-emoji-picker-host')) {
    customElements.define('fake-emoji-picker-host', FakePicker)
  }
  return { default: FakePicker }
})

vi.mock('emoji-picker-element-data/en/emojibase/data.json?url', () => ({
  default: 'data:application/json,{}',
}))

import { createEmojiDrawer } from '@/lib/app/core/emojiDrawer.svelte'
import EmojiPickerHost from './EmojiPickerHost.svelte'
import { lazyEmojiPicker } from './lazyRoutes'

describe('EmojiPickerHost (R2-1)', () => {
  it('opens and closes without null anchor dereference errors', async () => {
    await lazyEmojiPicker.preload()
    const drawer = createEmojiDrawer()
    const anchor = document.createElement('button')
    document.body.append(anchor)
    const onpick = vi.fn()

    const { unmount } = render(EmojiPickerHost, {
      drawer,
      showRemove: true,
      onpick,
    })

    drawer.openFor(anchor, { kind: 'folder', folderId: 'folder-1' })

    await waitFor(() => {
      expect(document.querySelector('.emoji-picker-popover')).not.toBeNull()
    })

    expect(() => {
      drawer.close()
    }).not.toThrow()

    await waitFor(() => {
      expect(document.querySelector('.emoji-picker-popover')).toBeNull()
    })

    unmount()
    anchor.remove()
  })
})
