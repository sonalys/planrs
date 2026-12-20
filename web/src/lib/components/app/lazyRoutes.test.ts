import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/components/common/EmojiPicker.svelte', () => ({
  default: {},
  preloadEmojiData: vi.fn(),
}))

import {
  lazyAutomationsPage,
  lazyEmojiPicker,
  lazyEmptyWorkspace,
  lazyFolderView,
  lazyNotificationsView,
  lazySettingsPage,
  lazyShareDialog,
  lazyTrashView,
  lazyUserProfile,
  lazyViewSourceEditorPanel,
  prefetchOfflineViews,
} from './lazyRoutes'

describe('lazyRoutes offline prefetch', () => {
  it('preloads lazyAutomationsPage when prefetchOfflineViews runs online', () => {
    const otherRoutes = [
      lazyUserProfile,
      lazySettingsPage,
      lazyFolderView,
      lazyTrashView,
      lazyNotificationsView,
      lazyEmptyWorkspace,
      lazyShareDialog,
      lazyEmojiPicker,
      lazyViewSourceEditorPanel,
    ]
    const otherSpies = otherRoutes.map((route) =>
      vi.spyOn(route, 'preload').mockResolvedValue(undefined),
    )
    const automationsSpy = vi
      .spyOn(lazyAutomationsPage, 'preload')
      .mockResolvedValue(undefined)
    try {
      expect(lazyAutomationsPage.loaded).toBe(false)
      prefetchOfflineViews()
      expect(automationsSpy).toHaveBeenCalledTimes(1)
    } finally {
      automationsSpy.mockRestore()
      for (const spy of otherSpies) spy.mockRestore()
    }
  })
})
