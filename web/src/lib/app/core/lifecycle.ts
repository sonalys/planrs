import type { RejectedBlob } from '@/lib/api/blobQueue'
import type { DocumentId, FolderKey } from '@/lib/models/ids'
import type { PageReference } from '@/lib/models/page/references'
import type {
  ActivityPerson,
  Snapshot,
  TableSectionConfig,
  UserDirectoryEntry,
  UserFavorite,
  UserViewPreference,
  WhoAmI,
} from '@/lib/models/types'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'
import type { IndexTree } from '@/lib/models/workspace/indexTree'
import type {
  NotificationReadCursor,
  UserNotification,
} from '@/lib/models/workspace/notifications'
import type {
  AppearanceRoute,
  AutomationsRoute,
  PluginsRoute,
  SettingsTab,
  ShareRoute,
} from '@/lib/navigation/router'

export interface OfflinePageInputs {
  snapshot: Snapshot
  richTextReferences: PageReference[][]
  blockLinks: Array<{ $ref: DocumentId }>
  tableConfigs: TableSectionConfig[]
  viewTableConfigs: Record<string, TableSectionConfig>
}

export interface LifecycleBreadcrumb {
  id: string
  label: string
  icon?: string
  onSelect?: () => void
}

export interface CoreLifecycleHooks {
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
  refreshPropertySchemas: () => Promise<void>
  onFavoritesSynced: (favorites: UserFavorite[]) => void
  onViewPreferenceSynced: (preference: UserViewPreference) => void
  onNotificationCursorSynced: (cursor: NotificationReadCursor) => void
  onNotificationSynced: (notification: UserNotification) => void
  refreshNotifications: () => Promise<void>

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
    pushHistory?: boolean,
  ) => void
  closeSettings: () => void
  isTrashOpen: () => boolean
  openTrash: (pushHistory?: boolean) => void
  closeTrash: () => void
  isNotificationsOpen: () => boolean
  openNotifications: (pushHistory?: boolean) => void
  closeNotifications: () => void
  getUserDirectory: () => UserDirectoryEntry[]
  mergeKnownActivityPeople: (
    people: ReadonlyArray<ActivityPerson | null | undefined>,
  ) => void
  saveProfileName: (username: string) => Promise<string | null>
  saveProfilePassword: (password: string) => Promise<string | null>
  saveProfileDisplayName: (name: {
    first_name: string | null
    last_name: string | null
  }) => Promise<string | null>
  saveProfileAvatarUrl: (avatarUrl: string | null) => Promise<string | null>
  uploadProfileAvatar: (file: File) => Promise<string | null>
  removeProfileAvatar: () => Promise<string | null>

  isPageInitialLoaded: () => boolean
  hasPageBlocks: () => boolean
  connectDocument: (id: DocumentId) => Promise<void>
  closeSelectedPage: () => void
  flushCollabUpdates: () => void
  refreshCollaborationIdentity: () => void
  syncReferenceTargets: () => void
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

  getAutomationsRoute: () => AutomationsRoute | null
  getAutomationBreadcrumbs: () => ReadonlyArray<LifecycleBreadcrumb>
  showAutomations: (route: AutomationsRoute | null) => void
  closeAutomations: () => void
  showAutomationList: () => void

  getShareRoute: () => ShareRoute | null
  showShareRoute: (
    target: {
      kind: 'document' | 'folder'
      id: DocumentId | FolderKey
      label: string
    } | null,
    route: ShareRoute | null,
  ) => void
  closeShare: () => void
  exitShare: () => void

  getViewingSnapshotId: () => string | null
  getViewingSnapshotCounter: () => number | null
  openSnapshotById: (
    pageId: DocumentId,
    snapshotId: string,
    pushHistory?: boolean,
  ) => Promise<boolean>
  exitSnapshotView: (pushHistory?: boolean) => Promise<void>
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
  refreshPropertySchemas: async () => {},
  onFavoritesSynced: () => {},
  onViewPreferenceSynced: () => {},
  onNotificationCursorSynced: () => {},
  onNotificationSynced: () => {},
  refreshNotifications: async () => {},

  loadWorkspace: async () => {},
  loadPublicWorkspace: async () => {},
  finishSignIn: async () => {},
  leavePublicModeWithoutReturn: () => {},
  onSessionClear: () => {},
  isSettingsOpen: () => false,
  getSettingsTab: () => 'account',
  getPluginsRoute: () => null,
  getAppearanceRoute: () => null,
  getSettingsBreadcrumbs: () => [],
  openSettings: () => {},
  closeSettings: () => {},
  isTrashOpen: () => false,
  openTrash: () => {},
  closeTrash: () => {},
  isNotificationsOpen: () => false,
  openNotifications: () => {},
  closeNotifications: () => {},
  getUserDirectory: () => [],
  mergeKnownActivityPeople: () => {},
  saveProfileName: async () => null,
  saveProfilePassword: async () => null,
  saveProfileDisplayName: async () => null,
  saveProfileAvatarUrl: async () => null,
  uploadProfileAvatar: async () => null,
  removeProfileAvatar: async () => null,

  isPageInitialLoaded: () => false,
  hasPageBlocks: () => false,
  connectDocument: async () => {},
  closeSelectedPage: () => {},
  flushCollabUpdates: () => {},
  refreshCollaborationIdentity: () => {},
  syncReferenceTargets: () => {},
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

  getShareRoute: () => null,
  showShareRoute: () => {},
  closeShare: () => {},
  exitShare: () => {},

  getViewingSnapshotId: () => null,
  getViewingSnapshotCounter: () => null,
  openSnapshotById: async () => false,
  exitSnapshotView: async () => {},
}

export const coreLifecycle: CoreLifecycleHooks = { ...DEFAULT_CORE_LIFECYCLE }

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
