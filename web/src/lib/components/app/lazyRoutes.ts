import { createLazyComponent } from '@/lib/utils/lazyComponent.svelte'

export const lazyAutomationsPage = createLazyComponent(
  () => import('@/lib/components/app/automations/AutomationsPage.svelte'),
)

export const lazySettingsPage = createLazyComponent(
  () => import('./SettingsPage.svelte'),
)

export const lazyUserProfile = createLazyComponent(
  () => import('@/lib/components/auth/UserProfile.svelte'),
)

export const lazySetupScreen = createLazyComponent(
  () => import('@/lib/components/auth/SetupScreen.svelte'),
)

export const lazyInvitationScreen = createLazyComponent(
  () => import('@/lib/components/auth/InvitationScreen.svelte'),
)

export const lazyOtherAccountScreen = createLazyComponent(
  () => import('@/lib/components/auth/OtherAccountScreen.svelte'),
)

export const lazyFolderView = createLazyComponent(
  () => import('@/lib/components/workspace/FolderView.svelte'),
)

export const lazyEmptyWorkspace = createLazyComponent(
  () => import('@/lib/components/workspace/EmptyWorkspace.svelte'),
)

export const lazyShareDialog = createLazyComponent(
  () => import('@/lib/components/auth/ShareDialog.svelte'),
)

/**
 * Warm the lazy emoji picker chunk while idle so the first open is instant
 * and the service worker has it cached for offline use.
 */
export function prefetchEmojiPicker(): void {
  void import('@/lib/components/common/EmojiPicker.svelte').catch(() => {})
}
