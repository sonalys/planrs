import {
  listCachedDocumentIds,
  readRecentOfflineDocuments,
  unsyncedDocumentIds,
} from '@/lib/api/offline'
import { errorText } from '@/lib/api/wasm'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { documentsState, pageTitle } from '@/lib/app/core/documents.svelte'
import {
  openDocumentReference,
  openUserProfile,
  routingState,
} from '@/lib/app/core/routing.svelte'
import {
  loadThemes,
  setThemePreference,
  themeState,
} from '@/lib/app/core/theme.svelte'
import {
  pluginCatalogState,
  refreshPluginCatalog,
} from '@/lib/app/plugins/pluginCatalog.svelte'
import { loadPlugins, pluginsState } from '@/lib/app/plugins/plugins.svelte'
import {
  loadThemesAdmin,
  themesAdminState,
} from '@/lib/app/themes/themes.svelte'
import type { DocumentSearchHit, DocumentSummary } from '@/lib/models/types'
import { closeAllFloatingMenus } from '@/lib/utils/floatingMenus'
import { flattenFolders } from '@/lib/models/workspace/folders'
import {
  buildSearchableExtensions,
  buildSearchableFolders,
  buildSearchableSettings,
  buildSearchableThemes,
  rankSearchItems,
  resolveSearchHighlightTerms,
  rewriteOfflineSearchQuery,
  type GlobalSearchCategory,
  type GlobalSearchGroup,
  type GlobalSearchItem,
} from '@/lib/models/workspace/globalSearch'
import { isCollectionNode } from '@/lib/models/workspace/indexTree'
import { membersState } from './members.svelte'
import {
  closeSettings,
  openSettings,
  settingsState,
} from './settings.svelte'
import { openFolder } from './sidebarSelection.svelte'
import {
  closeNotifications,
  notificationsState,
} from './notifications.svelte'
import { closeTrash, openTrash, trashState } from './trash.svelte'
import { workspaceIndexState } from './workspaceIndex.svelte'

const SEARCH_DEBOUNCE_MS = 120
const DOCUMENT_SEARCH_LIMIT = 30

class GlobalSearchState {
  open = $state(false)
  query = $state('')
  category = $state<GlobalSearchCategory>('all')
  documentHits = $state<DocumentSearchHit[]>([])
  loading = $state(false)
  error = $state('')
  offlineCachedIds = $state<Set<string> | null>(null)
}

export const globalSearchState = new GlobalSearchState()

let searchSeq = 0
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let activeController: AbortController | null = null

function cancelPendingSearch(): void {
  searchSeq += 1
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  activeController?.abort()
  activeController = null
}

function isStandalonePage(document: DocumentSummary): boolean {
  if (document.deleted_at) return false
  if (document.properties?.content_type !== 'page') return false
  const parent = document.properties?.parent
  if (typeof parent === 'string' && parent !== '') return false
  const folder = document.properties?.folder
  return typeof folder === 'string' && folder !== ''
}

async function refreshOfflineAvailableIds(): Promise<void> {
  try {
    const cached = await listCachedDocumentIds()
    globalSearchState.offlineCachedIds = new Set([
      ...cached,
      ...unsyncedDocumentIds(),
    ])
  } catch {
    globalSearchState.offlineCachedIds = new Set(unsyncedDocumentIds())
  }
}

function warmSearchCatalogs(): void {
  if (!connectionState.networkOnline) return
  const signedIn = authState.session !== null
  if (!themeState.loaded) {
    void loadThemes({ signedIn })
  }
  if (!signedIn) return
  if (!pluginCatalogState.catalog) {
    void refreshPluginCatalog()
  }
  if (authState.isAdmin) {
    if (!pluginsState.loaded && !pluginsState.loading) {
      void loadPlugins()
    }
    if (!themesAdminState.loaded && !themesAdminState.loading) {
      void loadThemesAdmin()
    }
  }
}

export function openGlobalSearch(): void {
  closeAllFloatingMenus()
  cancelPendingSearch()
  globalSearchState.open = true
  globalSearchState.query = ''
  globalSearchState.category = 'all'
  globalSearchState.documentHits = []
  globalSearchState.loading = false
  globalSearchState.error = ''
  if (!connectionState.networkOnline) {
    void refreshOfflineAvailableIds()
  } else {
    globalSearchState.offlineCachedIds = null
    warmSearchCatalogs()
  }
}

export function closeGlobalSearch(): void {
  cancelPendingSearch()
  globalSearchState.open = false
  globalSearchState.loading = false
}

export function setGlobalSearchCategory(category: GlobalSearchCategory): void {
  globalSearchState.category = category
}

async function runGlobalDocumentSearch(query: string): Promise<void> {
  const seq = ++searchSeq
  activeController?.abort()
  const controller = new AbortController()
  activeController = controller
  globalSearchState.loading = true
  globalSearchState.error = ''
  try {
    const effectiveQuery = connectionState.networkOnline
      ? query
      : rewriteOfflineSearchQuery(query, authState.session?.user_id)
    const hits = await workspace.searchDocuments({
      query: effectiveQuery,
      limit: DOCUMENT_SEARCH_LIMIT,
      signal: controller.signal,
    })
    if (seq !== searchSeq) return
    globalSearchState.documentHits = hits
    globalSearchState.loading = false
  } catch (error) {
    if (seq !== searchSeq || controller.signal.aborted) return
    globalSearchState.documentHits = []
    globalSearchState.error = errorText(error)
    globalSearchState.loading = false
  }
}

export function setGlobalSearchQuery(next: string): void {
  globalSearchState.query = next
  cancelPendingSearch()
  const trimmed = next.trim()
  if (trimmed === '') {
    globalSearchState.documentHits = []
    globalSearchState.loading = false
    globalSearchState.error = ''
    return
  }
  globalSearchState.loading = true
  globalSearchState.error = ''
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void runGlobalDocumentSearch(trimmed)
  }, SEARCH_DEBOUNCE_MS)
}

export function triggerImmediateGlobalSearch(): void {
  const trimmed = globalSearchState.query.trim()
  if (trimmed === '') return
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
    void runGlobalDocumentSearch(trimmed)
  }
}

export function buildGlobalSearchGroups(): GlobalSearchGroup[] {
  const signedIn = authState.session !== null
  const isAdmin = authState.isAdmin
  const online = connectionState.networkOnline
  const query = globalSearchState.query.trim()
  const category = globalSearchState.category

  const flatFolders = flattenFolders(workspaceIndexState.pageTree)
  const folderNameByKey = new Map<string, string>()
  for (const node of flatFolders) {
    if (!isCollectionNode(node) && typeof node.filter.folder === 'string') {
      folderNameByKey.set(node.filter.folder, node.name)
    }
  }

  const allFolders = buildSearchableFolders(workspaceIndexState.pageTree)
  const allSettings = buildSearchableSettings({
    signedIn,
    isAdmin,
    hasProfile: Boolean(authState.session?.user_id),
    activeThemePreference: themeState.preference,
  })
  const allExtensions = buildSearchableExtensions({
    signedIn,
    isAdmin,
    installations: pluginsState.installations,
    catalog: pluginCatalogState.catalog,
    store: pluginsState.store,
  })
  const allThemes = buildSearchableThemes({
    signedIn,
    isAdmin,
    catalog: themeState.catalog,
    installations: themesAdminState.installations,
    activeKey: themeState.activeKey,
    customThemeName: themeState.appearance.custom_theme?.name ?? null,
  })

  let pageItems: GlobalSearchItem[] = []
  if (query === '') {
    const byId = new Map<string, DocumentSummary>()
    for (const doc of documentsState.documents) {
      if (isStandalonePage(doc)) byId.set(doc.id, doc)
    }
    const allowedOffline = !online ? globalSearchState.offlineCachedIds : null
    const ordered: DocumentSummary[] = []
    const seen = new Set<string>()
    for (const recent of readRecentOfflineDocuments().toReversed()) {
      const doc = byId.get(recent.id)
      if (!doc || seen.has(doc.id)) continue
      if (allowedOffline && !allowedOffline.has(doc.id)) continue
      seen.add(doc.id)
      ordered.push(doc)
      if (ordered.length >= 6) break
    }
    if (ordered.length < 6) {
      for (const doc of byId.values()) {
        if (seen.has(doc.id)) continue
        if (allowedOffline && !allowedOffline.has(doc.id)) continue
        seen.add(doc.id)
        ordered.push(doc)
        if (ordered.length >= 6) break
      }
    }
    pageItems = ordered.map((doc) => {
      const folderKey =
        typeof doc.properties.folder === 'string' ? doc.properties.folder : ''
      return {
        id: `page:${doc.id}`,
        kind: 'page',
        category: 'pages',
        title: pageTitle(doc.id),
        subtitle: folderNameByKey.get(folderKey) ?? 'Page',
        icon: 'page',
        score: 0,
        action: { kind: 'page', id: doc.id },
      }
    })
  } else {
    const highlightDocs = documentsState.documents
      .filter(isStandalonePage)
      .map((doc) => ({ id: doc.id, title: pageTitle(doc.id) }))
    const highlightTerms = resolveSearchHighlightTerms(
      query,
      membersState.userDirectory,
      membersState.groups,
      highlightDocs,
      authState.session?.user_id,
    )
    pageItems = globalSearchState.documentHits.map((hit) => {
      const folderKey =
        typeof hit.document.properties.folder === 'string'
          ? hit.document.properties.folder
          : ''
      return {
        id: `page:${hit.document.id}`,
        kind: 'page',
        category: 'pages',
        title: pageTitle(hit.document.id),
        subtitle: folderNameByKey.get(folderKey) ?? 'Page',
        snippet: hit.snippet,
        highlightTerms: highlightTerms.length > 0 ? highlightTerms : undefined,
        icon: 'page',
        score: hit.score,
        action: { kind: 'page', id: hit.document.id },
      }
    })
  }

  const perGroupLimit = category === 'all' ? (query === '' ? 5 : 8) : 25
  const folderItems = rankSearchItems(allFolders, query, perGroupLimit)
  const settingItems = rankSearchItems(allSettings, query, perGroupLimit)
  const extensionItems = rankSearchItems(allExtensions, query, perGroupLimit)
  const themeItems = rankSearchItems(allThemes, query, perGroupLimit)

  const groups: GlobalSearchGroup[] = []
  const pushIf = (
    allowed: boolean,
    key: string,
    label: string,
    items: GlobalSearchItem[],
  ) => {
    if (allowed && items.length > 0) {
      groups.push({ key, label, items })
    }
  }

  pushIf(
    category === 'all' || category === 'pages',
    'pages',
    query === '' ? (online ? 'Recent pages' : 'Saved offline pages') : 'Pages',
    category === 'all' && query !== '' ? pageItems.slice(0, 10) : pageItems,
  )
  pushIf(
    category === 'all' || category === 'folders',
    'folders',
    'Folders & collections',
    folderItems,
  )
  pushIf(
    category === 'all' || category === 'settings',
    'settings',
    query === '' ? 'Quick settings' : 'Settings',
    settingItems,
  )
  pushIf(
    category === 'all' || category === 'extensions',
    'extensions',
    'Extensions & plugins',
    extensionItems,
  )
  pushIf(
    category === 'all' || category === 'themes',
    'themes',
    'Themes',
    themeItems,
  )

  return groups
}

export function activateGlobalSearchItem(item: GlobalSearchItem): void {
  closeAllFloatingMenus()
  closeGlobalSearch()
  const { action } = item
  if (action.kind === 'page') {
    if (settingsState.settingsOpen) closeSettings()
    if (routingState.profileUserId) routingState.profileUserId = null
    if (trashState.trashOpen) closeTrash()
    if (notificationsState.pageOpen) closeNotifications()
    void openDocumentReference(action.id)
    return
  }
  if (action.kind === 'folder') {
    if (settingsState.settingsOpen) closeSettings()
    if (routingState.profileUserId) routingState.profileUserId = null
    if (trashState.trashOpen) closeTrash()
    if (notificationsState.pageOpen) closeNotifications()
    openFolder(action.folder)
    return
  }
  if (action.kind === 'settings') {
    if (routingState.profileUserId) routingState.profileUserId = null
    openSettings(action.tab, action.plugins, action.appearance)
    return
  }
  if (action.kind === 'profile') {
    if (settingsState.settingsOpen) closeSettings()
    if (trashState.trashOpen) closeTrash()
    if (notificationsState.pageOpen) closeNotifications()
    const uid = authState.session?.user_id
    if (uid) openUserProfile(uid)
    return
  }
  if (action.kind === 'trash') {
    openTrash()
    return
  }
  if (action.kind === 'theme-preference') {
    setThemePreference(action.preference)
  }
}
