import {
  type PluginsRoute,
  settingsRouteHash,
  type SettingsTab,
} from '@/lib/navigation/router'
import { authState } from '@/lib/app/core/auth.svelte'
import { layoutState } from '@/lib/app/core/layout.svelte'
import { loadMembers, membersState } from './members.svelte'
import { loadOfflineStorage, offlineState } from '@/lib/app/core/offline.svelte'
import { loadPluginsPage, pluginsState } from '@/lib/app/plugins/plugins.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { trashState } from './trash.svelte'

class SettingsState {
  settingsOpen = $state(false)
  settingsTab = $state<SettingsTab>('user')
  pluginsRoute = $state<PluginsRoute>({ tab: 'installed' })
}

export const settingsState = new SettingsState()

export function setSettingsTab(
  tab: SettingsTab,
  plugins?: PluginsRoute | null,
): void {
  const prevTab = settingsState.settingsTab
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
    settingsState.pluginsRoute = plugins ?? { tab: 'installed' }
    if (prevTab !== 'plugins' || !pluginsState.loaded) {
      void loadPluginsPage()
    }
  }
  const hash = settingsRouteHash(
    settingsState.settingsTab,
    settingsState.settingsTab === 'plugins' ? settingsState.pluginsRoute : null,
  )
  if (settingsState.settingsOpen && location.hash !== hash) {
    window.history.pushState(null, '', hash)
  }
  routingState.lastAppliedHash = hash
}

/**
 * Updates the active Plugins sub-route and syncs the browser hash (FR-NAV-012).
 * Pass `{ replace: true }` when canonicalizing an invalid or removed alias.
 */
export function setPluginsRoute(
  route: PluginsRoute,
  options?: { replace?: boolean },
): void {
  settingsState.pluginsRoute = route
  if (!settingsState.settingsOpen || settingsState.settingsTab !== 'plugins') {
    return
  }
  const hash = settingsRouteHash('plugins', route)
  if (location.hash !== hash) {
    if (options?.replace) {
      window.history.replaceState(null, '', hash)
    } else {
      window.history.pushState(null, '', hash)
    }
  }
  routingState.lastAppliedHash = hash
}

/**
 * Topbar breadcrumb segments below `Settings` for Plugins deep paths
 * (FR-NAV-012, FR-NAV-013, FR-NAV-004).
 */
export function getSettingsBreadcrumbs(): ReadonlyArray<{
  id: string
  label: string
}> {
  if (settingsState.settingsTab !== 'plugins') return []
  const crumbs: Array<{ id: string; label: string }> = [
    { id: 'settings:plugins', label: 'Plugins' },
  ]
  const route = settingsState.pluginsRoute
  if (route.tab === 'store') {
    crumbs.push({ id: 'settings:plugins:store', label: 'Store' })
    if (route.install) {
      const storeIndex = pluginsState.store?.find(
        (entry) => entry.id === route.install?.indexId,
      )
      const storePlugin = storeIndex?.plugins.find(
        (entry) => entry.id === route.install?.pluginId,
      )
      crumbs.push({
        id: 'settings:plugins:store:install',
        label: `Install ${storePlugin?.name ?? route.install.pluginId}`,
      })
    }
  } else if (route.tab === 'sources') {
    crumbs.push({ id: 'settings:plugins:sources', label: 'Sources' })
  } else if (route.alias) {
    const match = pluginsState.installations.find(
      (entry) => entry.alias === route.alias,
    )
    const pluginLabel = match?.name ?? route.alias
    crumbs.push({
      id: `settings:plugins:installed:${route.alias}`,
      label: pluginLabel,
    })
    if (route.update) {
      crumbs.push({
        id: 'settings:plugins:update',
        label: `Update ${pluginLabel}`,
      })
    }
  }
  return crumbs
}

export function openSettings(
  tab: SettingsTab = 'user',
  plugins?: PluginsRoute | null,
): void {
  if (!authState.session) return
  layoutState.mobileSidebarOpen = false
  trashState.trashOpen = false
  settingsState.settingsOpen = true
  setSettingsTab(tab, plugins)
}

export function closeSettings(): void {
  settingsState.settingsOpen = false
  membersState.editingUser = null
  membersState.usersError = ''
}
