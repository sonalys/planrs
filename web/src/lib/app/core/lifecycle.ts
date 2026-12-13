import type { RejectedBlob } from '@/lib/api/blobQueue'
import type { DocumentId } from '@/lib/models/ids'
import type { PageReference } from '@/lib/models/page/references'
import type {
  ActivityPerson,
  Snapshot,
  TableSectionConfig,
  UserDirectoryEntry,
  WhoAmI,
} from '@/lib/models/types'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'
import type { IndexTree } from '@/lib/models/workspace/indexTree'
import type {
  AppearanceRoute,
  AutomationsRoute,
  PluginsRoute,
  SettingsTab,
} from '@/lib/navigation/router'

/**
 * Reactive page inputs consumed by `core/offline.svelte.ts` to track
 * cross-document offline dependencies without importing `lib/app/page/*`.
 */
export interface OfflinePageInputs {
  snapshot: Snapshot
  richTextReferences: PageReference[][]
  blockLinks: Array<{ $ref: DocumentId }>
  tableConfigs: TableSectionConfig[]
  viewTableConfigs: Record<string, TableSectionConfig>
}

/** Pure breadcrumb entry returned by domain hooks into `routing.svelte.ts` (DR-0109, FR-NAV-023). */
export interface LifecycleBreadcrumb {
  id: string
  label: string
  icon?: string
  onSelect?: () => void
}

/**
 * Downward lifecycle and state-reader hooks registered by `lib/app/boot.ts`
 * so `lib/app/core/**` stays strictly acyclic with respect to feature domains
 * (`workspace/`, `page/`, `canvas/`, `automations/`, `plugins/`).
 *
 * Every hook has a safe no-op or empty default so core modules can load and
 * run in isolated unit tests without pulling in feature domains.
 */
export interface CoreLifecycleHooks {
  // Workspace index & folder tree
  isIndexReady: () => boolean
  getIndexId: () => DocumentId | null
  getIndexTitle: () => string
  getIndexTree: () => IndexTree | null
  getPageTree: () => ResolvedFolder[]
  getPageFolderMap: () => Record<DocumentId, string>
  getSelectedFolder: () => ResolvedFolder | null
  getFolderDocuments: (
    folder: ResolvedFolder,
  ) => Array<{ id: DocumentId; label: string }>
  openFolder: (folder: ResolvedFolder) => void
  resolvePageTree: (force?: boolean) => Promise<void>

  // Workspace session, auth, members, settings & trash
  loadWorkspace: () => Promise<void>
  loadPublicWorkspace: () => Promise<void>
  finishSignIn: (user: WhoAmI, password?: string) => Promise<void>
  leavePublicModeWithoutReturn: () => void
  onSessionClear: () => void
  isSettingsOpen: () => boolean
  getSettingsTab: () => SettingsTab
  getPluginsRoute: () => PluginsRoute | null
  getAppearanceRoute: () => AppearanceRoute | null
  getSettingsBreadcrumbs: () => ReadonlyArray<LifecycleBreadcrumb>
  openSettings: (
    tab: SettingsTab,
    plugins?: PluginsRoute | null,
    appearance?: AppearanceRoute | null,
  ) => void
  closeSettings: () => void
  getUserDirectory: () => UserDirectoryEntry[]
  mergeKnownActivityPeople: (
    people: ReadonlyArray<ActivityPerson | null | undefined>,
  ) => void
  saveProfileName: (username: string) => Promise<string | null>
  saveProfilePassword: (password: string) => Promise<string | null>

  // Page document, collaboration, references, properties, tables & media
  isPageInitialLoaded: () => boolean
  hasPageBlocks: () => boolean
  connectDocument: (id: DocumentId) => Promise<void>
  closeSelectedPage: () => void
  flushCollabUpdates: () => void
  refreshCollaborationIdentity: () => void
  syncReferenceTargets: () => void
  flushQueuedProperties: () => Promise<boolean>
  syncPageTitleDraft: (title: string) => void
  reportRejectedImages: (rejected: readonly RejectedBlob[]) => void
  getOfflinePageInputs: () => OfflinePageInputs | null
  onRouteApplyStart: () => void
  onBeforeSelectPage: () => void
  isFocusKeyAllowed: (focusKey: string) => boolean
  restoreFocusKey: (
    focusKey: string | null,
    attempt?: number,
    focusEditor?: boolean,
    targetElement?: HTMLElement | null,
  ) => void
  pageSectionFocusKey: (section: string) => string | null
  openPageProperties: () => void
  getPagePropertyKey: (name: string) => string

  // Automations route state & breadcrumb trail (FR-NAV-007, FR-NAV-010, FR-NAV-011)
  getAutomationsRoute: () => AutomationsRoute | null
  getAutomationBreadcrumbs: () => ReadonlyArray<LifecycleBreadcrumb>
  showAutomations: (route: AutomationsRoute | null) => void
  closeAutomations: () => void
  showAutomationList: () => void
}

const DEFAULT_CORE_LIFECYCLE: CoreLifecycleHooks = {
  isIndexReady: () => false,
  getIndexId: () => null,
  getIndexTitle: () => '',
  getIndexTree: () => null,
  getPageTree: () => [],
  getPageFolderMap: () => ({}),
  getSelectedFolder: () => null,
  getFolderDocuments: () => [],
  openFolder: () => {},
  resolvePageTree: async () => {},

  loadWorkspace: async () => {},
  loadPublicWorkspace: async () => {},
  finishSignIn: async () => {},
  leavePublicModeWithoutReturn: () => {},
  onSessionClear: () => {},
  isSettingsOpen: () => false,
  getSettingsTab: () => 'user',
  getPluginsRoute: () => null,
  getAppearanceRoute: () => null,
  getSettingsBreadcrumbs: () => [],
  openSettings: () => {},
  closeSettings: () => {},
  getUserDirectory: () => [],
  mergeKnownActivityPeople: () => {},
  saveProfileName: async () => null,
  saveProfilePassword: async () => null,

  isPageInitialLoaded: () => false,
  hasPageBlocks: () => false,
  connectDocument: async () => {},
  closeSelectedPage: () => {},
  flushCollabUpdates: () => {},
  refreshCollaborationIdentity: () => {},
  syncReferenceTargets: () => {},
  flushQueuedProperties: async () => true,
  syncPageTitleDraft: () => {},
  reportRejectedImages: () => {},
  getOfflinePageInputs: () => null,
  onRouteApplyStart: () => {},
  onBeforeSelectPage: () => {},
  isFocusKeyAllowed: () => true,
  restoreFocusKey: () => {},
  pageSectionFocusKey: (section) => section,
  openPageProperties: () => {},
  getPagePropertyKey: (name) => name,

  getAutomationsRoute: () => null,
  getAutomationBreadcrumbs: () => [],
  showAutomations: () => {},
  closeAutomations: () => {},
  showAutomationList: () => {},
}

/** Active core lifecycle hook table, wired once by `lib/app/boot.ts`. */
export const coreLifecycle: CoreLifecycleHooks = { ...DEFAULT_CORE_LIFECYCLE }

/**
 * Register one or more downward lifecycle hooks. Returns a disposer that
 * restores the previously installed handlers for those keys.
 */
export function registerCoreLifecycle(
  hooks: Partial<CoreLifecycleHooks>,
): () => void {
  const previous: Partial<CoreLifecycleHooks> = {}
  const keys = Object.keys(hooks) as Array<keyof CoreLifecycleHooks>
  for (const key of keys) {
    const next = hooks[key]
    if (next === undefined) continue
    ;(previous as Record<keyof CoreLifecycleHooks, unknown>)[key] =
      coreLifecycle[key]
    ;(coreLifecycle as Record<keyof CoreLifecycleHooks, unknown>)[key] = next
  }
  return () => {
    for (const key of Object.keys(previous) as Array<
      keyof CoreLifecycleHooks
    >) {
      ;(coreLifecycle as Record<keyof CoreLifecycleHooks, unknown>)[key] =
        previous[key]
    }
  }
}
