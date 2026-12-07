import { createLazyComponent } from '@/lib/utils/lazyComponent.svelte'

export const lazyAutomationsPage = createLazyComponent(
  () => import('@/lib/components/automations/AutomationsPage.svelte'),
)

export const lazySettingsPage = createLazyComponent(
  () => import('@/lib/components/auth/SettingsPage.svelte'),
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
  () => import('@/lib/components/page/FolderView.svelte'),
)

export const lazyEmptyWorkspace = createLazyComponent(
  () => import('@/lib/components/page/EmptyWorkspace.svelte'),
)

export const lazyShareDialog = createLazyComponent(
  () => import('@/lib/components/auth/ShareDialog.svelte'),
)
