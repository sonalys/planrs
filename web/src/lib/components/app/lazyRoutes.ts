import {
  createLazyComponent,
  type LazyComponent,
} from '@/lib/utils/lazyComponent.svelte'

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

const OFFLINE_PREFETCH_ROUTES: ReadonlyArray<LazyComponent<unknown>> = [
  lazyUserProfile,
  lazySettingsPage,
  lazyFolderView,
  lazyEmptyWorkspace,
  lazyShareDialog,
]

const ALL_LAZY_ROUTES: ReadonlyArray<LazyComponent<unknown>> = [
  lazySettingsPage,
  lazyUserProfile,
  lazyFolderView,
  lazyEmptyWorkspace,
  lazyShareDialog,
  lazyAutomationsPage,
  lazySetupScreen,
  lazyInvitationScreen,
  lazyOtherAccountScreen,
]

/**
 * Warm core offline workspace views (Settings, Profile, Folder, Empty
 * workspace, Share dialog) and the emoji picker while idle or on reconnect so
 * opening them offline succeeds immediately from memory or SW cache
 * (FR-SYNC-047).
 */
export function prefetchOfflineViews(): void {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  for (const route of OFFLINE_PREFETCH_ROUTES) {
    if (!route.loaded) void route.preload()
  }
  void import('@/lib/components/common/EmojiPicker.svelte').catch(() => {})
}

/**
 * Retries any lazy route that previously failed to load (for example when a
 * member navigated to Settings or Profile while offline before chunks were
 * cached, and has now reconnected) (FR-SYNC-047).
 */
export function retryFailedLazyRoutes(): void {
  for (const route of ALL_LAZY_ROUTES) {
    if (route.failed) void route.retry()
  }
}
