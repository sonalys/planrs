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

export const lazyTrashView = createLazyComponent(
  () => import('@/lib/components/workspace/TrashView.svelte'),
)

export const lazyNotificationsView = createLazyComponent(
  () => import('@/lib/components/workspace/NotificationsView.svelte'),
)

export const lazyEmptyWorkspace = createLazyComponent(
  () => import('@/lib/components/workspace/EmptyWorkspace.svelte'),
)

export const lazyShareDialog = createLazyComponent(
  () => import('@/lib/components/auth/ShareDialog.svelte'),
)

export const lazyIncomingShareDialog = createLazyComponent(
  () => import('@/lib/components/media/IncomingShareDialog.svelte'),
)

export const lazyEmojiPicker = createLazyComponent(
  () => import('@/lib/components/common/EmojiPicker.svelte'),
)

export const lazyViewSourceEditorPanel = createLazyComponent(
  () => import('@/lib/components/app/view/ViewSourceEditorPanel.svelte'),
)

const OFFLINE_PREFETCH_ROUTES: ReadonlyArray<LazyComponent<unknown>> = [
  lazyUserProfile,
  lazySettingsPage,
  lazyFolderView,
  lazyTrashView,
  lazyNotificationsView,
  lazyEmptyWorkspace,
  lazyShareDialog,
  lazyIncomingShareDialog,
  lazyEmojiPicker,
  lazyViewSourceEditorPanel,
  lazyAutomationsPage,
]

const ALL_LAZY_ROUTES: ReadonlyArray<LazyComponent<unknown>> = [
  lazySettingsPage,
  lazyUserProfile,
  lazyFolderView,
  lazyTrashView,
  lazyNotificationsView,
  lazyEmptyWorkspace,
  lazyShareDialog,
  lazyIncomingShareDialog,
  lazyEmojiPicker,
  lazyViewSourceEditorPanel,
  lazyAutomationsPage,
  lazySetupScreen,
  lazyInvitationScreen,
  lazyOtherAccountScreen,
]

export function prefetchOfflineViews(): void {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  for (const route of OFFLINE_PREFETCH_ROUTES) {
    if (!route.loaded) void route.preload()
  }
  void import('@/lib/components/common/EmojiPicker.svelte')
    .then((mod) => mod.preloadEmojiData?.())
    .catch(() => {})
}

export function retryFailedLazyRoutes(): void {
  for (const route of ALL_LAZY_ROUTES) {
    if (route.failed) void route.retry()
  }
}
