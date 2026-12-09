import { settingsRouteHash, type SettingsTab } from '@/lib/navigation/router'
import { authState } from '@/lib/app/core/auth.svelte'
import { layoutState } from '@/lib/app/core/layout.svelte'
import { loadMembers, membersState } from './members.svelte'
import { loadOfflineStorage, offlineState } from '@/lib/app/core/offline.svelte'
import { loadPluginsPage } from '@/lib/app/plugins/plugins.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { trashState } from './trash.svelte'

class SettingsState {
  settingsOpen = $state(false)
  settingsTab = $state<SettingsTab>('user')
}

export const settingsState = new SettingsState()

export function setSettingsTab(tab: SettingsTab): void {
  // The Members and Plugins tabs are an administrator's (FR-PLUGIN-063).
  settingsState.settingsTab =
    (tab === 'users' || tab === 'plugins') && !authState.isAdmin ? 'user' : tab
  offlineState.offlineStorageError = ''
  offlineState.offlineStorageNotice = ''
  if (settingsState.settingsTab === 'offline') {
    void loadOfflineStorage()
  } else if (settingsState.settingsTab === 'users') {
    loadMembers()
  } else if (settingsState.settingsTab === 'plugins') {
    void loadPluginsPage()
  }
  // Tabs are deep links: keep the address bar in sync without adding a
  // history entry per tab when settings is embedded in a larger navigation.
  const hash = settingsRouteHash(settingsState.settingsTab)
  if (settingsState.settingsOpen && location.hash !== hash) {
    window.history.pushState(null, '', hash)
  }
  routingState.lastAppliedHash = hash
}

export function openSettings(tab: SettingsTab = 'user'): void {
  if (!authState.session) return
  layoutState.mobileSidebarOpen = false
  trashState.trashOpen = false
  settingsState.settingsOpen = true
  setSettingsTab(tab)
}

export function closeSettings(): void {
  settingsState.settingsOpen = false
  membersState.editingUser = null
  membersState.usersError = ''
}
