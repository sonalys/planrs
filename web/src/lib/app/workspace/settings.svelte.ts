import {
  type AppearanceRoute,
  type PluginsRoute,
  settingsRouteHash,
  type SettingsTab,
} from '@/lib/navigation/router'
import { accessState } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { coreLifecycle } from '@/lib/app/core/lifecycle'
import { setMobileSidebarOpen } from '@/lib/app/core/layout.svelte'
import { pushHistoryRoute } from '@/lib/navigation/overlayHistory'
import type { LifecycleBreadcrumb } from '@/lib/app/core/lifecycle'
import { loadMembers, membersState } from './members.svelte'
import { loadOfflineStorage, offlineState } from '@/lib/app/core/offline.svelte'
import { loadPluginsPage, pluginsState } from '@/lib/app/plugins/plugins.svelte'
import {
  loadRepositoriesPage,
  repositoriesState,
} from '@/lib/app/repositories/repositories.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  clearThemePreview,
  loadThemes,
  themeState,
} from '@/lib/app/core/theme.svelte'
import {
  loadThemesAdminPage,
  themesAdminState,
} from '@/lib/app/themes/themes.svelte'
import { trashState } from './trash.svelte'

class SettingsState {
  settingsOpen = $state(false)
  settingsTab = $state<SettingsTab>('account')
  pluginsRoute = $state<PluginsRoute>({ tab: 'installed' })
  appearanceRoute = $state<AppearanceRoute>({ tab: 'themes' })
}

export const settingsState = new SettingsState()

function normalizeAppearanceRoute(
  route?: AppearanceRoute | null,
): AppearanceRoute {
  const next: AppearanceRoute = route ?? { tab: 'themes' }
  if (!authState.isAdmin) {
    if (next.tab === 'store') {
      return { tab: 'themes' }
    }
    if (next.tab === 'themes' && (next.id || next.update)) {
      return { tab: 'themes' }
    }
  }
  return next
}

export function setSettingsTab(
  tab: SettingsTab,
  plugins?: PluginsRoute | null,
  appearance?: AppearanceRoute | null,
  pushHistory = true,
): void {
  const prevTab = settingsState.settingsTab
  if (prevTab === 'appearance' && tab !== 'appearance') {
    clearThemePreview()
  }
  settingsState.settingsTab =
    (tab === 'users' || tab === 'plugins' || tab === 'repositories') &&
    !authState.isAdmin
      ? 'account'
      : tab
  offlineState.offlineStorageError = ''
  offlineState.offlineStorageNotice = ''
  if (settingsState.settingsTab === 'offline') {
    void loadOfflineStorage()
  } else if (settingsState.settingsTab === 'users') {
    loadMembers()
  } else if (settingsState.settingsTab === 'repositories') {
    if (prevTab !== 'repositories' || !repositoriesState.loaded) {
      void loadRepositoriesPage()
    }
  } else if (settingsState.settingsTab === 'plugins') {
    settingsState.pluginsRoute = plugins ?? { tab: 'installed' }
    if (prevTab !== 'plugins' || !pluginsState.loaded) {
      void loadPluginsPage()
    }
  } else if (settingsState.settingsTab === 'appearance') {
    settingsState.appearanceRoute = normalizeAppearanceRoute(appearance)
    if (prevTab !== 'appearance' || !themeState.loaded) {
      void loadThemes({ signedIn: Boolean(authState.session) })
    }
    if (
      authState.isAdmin &&
      (prevTab !== 'appearance' || !themesAdminState.loaded)
    ) {
      void loadThemesAdminPage()
    }
  }
  const hash = settingsRouteHash(
    settingsState.settingsTab,
    settingsState.settingsTab === 'plugins' ? settingsState.pluginsRoute : null,
    settingsState.settingsTab === 'appearance'
      ? settingsState.appearanceRoute
      : null,
  )
  if (pushHistory && settingsState.settingsOpen && location.hash !== hash) {
    pushHistoryRoute(hash)
  }
  routingState.lastAppliedHash = hash
}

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

export function setAppearanceRoute(
  route: AppearanceRoute,
  options?: { replace?: boolean },
): void {
  const next = normalizeAppearanceRoute(route)
  settingsState.appearanceRoute = next
  if (
    !settingsState.settingsOpen ||
    settingsState.settingsTab !== 'appearance'
  ) {
    return
  }
  const hash = settingsRouteHash('appearance', null, next)
  if (location.hash !== hash) {
    if (options?.replace) {
      window.history.replaceState(null, '', hash)
    } else {
      window.history.pushState(null, '', hash)
    }
  }
  routingState.lastAppliedHash = hash
}

export function getSettingsBreadcrumbs(): ReadonlyArray<LifecycleBreadcrumb> {
  const effectiveTab: SettingsTab =
    accessState.accessControl !== null &&
    !authState.isAdmin &&
    (settingsState.settingsTab === 'users' ||
      settingsState.settingsTab === 'plugins' ||
      settingsState.settingsTab === 'repositories')
      ? 'account'
      : settingsState.settingsTab
  if (effectiveTab === 'account') {
    return [
      {
        id: 'settings:account',
        label: 'Account',
        onSelect: () => setSettingsTab('account'),
      },
    ]
  }
  if (effectiveTab === 'offline') {
    return [
      {
        id: 'settings:offline',
        label: 'Offline',
        onSelect: () => setSettingsTab('offline'),
      },
    ]
  }
  if (effectiveTab === 'users') {
    return [
      {
        id: 'settings:users',
        label: 'Members',
        onSelect: () => setSettingsTab('users'),
      },
    ]
  }
  if (effectiveTab === 'repositories') {
    return [
      {
        id: 'settings:repositories',
        label: 'Repositories',
        onSelect: () => setSettingsTab('repositories'),
      },
    ]
  }
  if (effectiveTab === 'appearance') {
    const crumbs: LifecycleBreadcrumb[] = [
      {
        id: 'settings:appearance',
        label: 'Appearance',
        onSelect: () => setAppearanceRoute({ tab: 'themes' }),
      },
    ]
    const route = settingsState.appearanceRoute
    if (route.tab === 'customize') {
      crumbs.push({
        id: 'settings:appearance:customize',
        label: 'Customize',
        onSelect: () => setAppearanceRoute({ tab: 'customize' }),
      })
    } else if (route.tab === 'store') {
      crumbs.push({
        id: 'settings:appearance:store',
        label: 'Store',
        onSelect: () => setAppearanceRoute({ tab: 'store' }),
      })
      if (route.install) {
        const storeRepo = themesAdminState.store?.find(
          (entry) => entry.id === route.install?.repositoryId,
        )
        const storeTheme = storeRepo?.themes.find(
          (entry) => entry.id === route.install?.themeId,
        )
        crumbs.push({
          id: 'settings:appearance:store:install',
          label: `Install ${storeTheme?.name ?? route.install.themeId}`,
        })
      }
    } else if (route.id) {
      const themeId = route.id
      const match = themesAdminState.installations.find(
        (entry) => entry.id === themeId,
      )
      const themeLabel = match?.name ?? themeId
      crumbs.push({
        id: `settings:appearance:installed:${themeId}`,
        label: themeLabel,
        onSelect: () => setAppearanceRoute({ tab: 'themes', id: themeId }),
      })
      if (route.update) {
        crumbs.push({
          id: 'settings:appearance:update',
          label: `Update ${themeLabel}`,
        })
      }
    }
    return crumbs
  }

  if (effectiveTab !== 'plugins') return []
  const crumbs: LifecycleBreadcrumb[] = [
    {
      id: 'settings:plugins',
      label: 'Plugins',
      onSelect: () => setPluginsRoute({ tab: 'installed' }),
    },
  ]
  const route = settingsState.pluginsRoute
  if (route.tab === 'store') {
    crumbs.push({
      id: 'settings:plugins:store',
      label: 'Store',
      onSelect: () => setPluginsRoute({ tab: 'store' }),
    })
    if (route.install) {
      const storeRepo = pluginsState.store?.find(
        (entry) => entry.id === route.install?.repositoryId,
      )
      const storePlugin = storeRepo?.plugins.find(
        (entry) => entry.id === route.install?.pluginId,
      )
      crumbs.push({
        id: 'settings:plugins:store:install',
        label: `Install ${storePlugin?.name ?? route.install.pluginId}`,
      })
    }
  } else if (route.id) {
    const installationId = route.id
    const match = pluginsState.installations.find(
      (entry) => entry.id === installationId,
    )
    const pluginLabel = match?.name ?? installationId
    crumbs.push({
      id: `settings:plugins:installed:${installationId}`,
      label: pluginLabel,
      onSelect: () => setPluginsRoute({ tab: 'installed', id: installationId }),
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
  tab: SettingsTab = 'account',
  plugins?: PluginsRoute | null,
  appearance?: AppearanceRoute | null,
  pushHistory = true,
): void {
  if (!authState.session) return
  trashState.trashOpen = false
  coreLifecycle.closeNotifications()
  settingsState.settingsOpen = true
  setSettingsTab(tab, plugins, appearance, pushHistory)
  if (pushHistory) setMobileSidebarOpen(false)
}

export function closeSettings(): void {
  clearThemePreview()
  settingsState.settingsOpen = false
  membersState.editingUser = null
  membersState.usersError = ''
}
