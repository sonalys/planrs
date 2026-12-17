export interface AndroidCapabilities {
  bridgeVersion: number
  versionCode: number
  versionName: string
  serverOrigin: string
  unifiedPush: boolean
  workManager: boolean
  widgets: boolean
  oidcCustomTab: boolean
  apkUpdater: boolean
}

export interface AndroidReleaseInfo {
  version_code: number
  version_name: string
  sha256: string
  size: number
  min_sdk?: number
  published_at?: string
  download_url: string
}

export interface AndroidUpdateProgress {
  status:
    | 'idle'
    | 'downloading'
    | 'verifying'
    | 'installing'
    | 'permission_required'
    | 'error'
  percent?: number
  message?: string
}

export interface AndroidPushStatus {
  permission: 'granted' | 'denied' | 'default'
  subscribed: boolean
  endpoint: string | null
  distributorAvailable: boolean
}

export interface AndroidPushSubscription {
  endpoint: string
  p256dh: string
  auth: string
}

export interface AndroidRecurringTaskItem {
  docId: string
  taskId: string
  title: string
  dueAtMs: number
  occurrenceKey: string
  dedupKey: string
  url: string
  documentTitle?: string
  status?: string
  completedCount?: number
  lastCompletionId?: string
  scheduleSummary?: string
  scheduleMode?: string
  rotationMode?: string
  assigneeName?: string
  nextAssigneeName?: string
  rotatesToOther?: boolean
  assigneePool?: string[]
  assigneePoolCount?: number
  syncedAtMs?: number
}

export interface AndroidRecurringSchedulePayload {
  userId: string
  updatedAt: number
  items: AndroidRecurringTaskItem[]
}

export interface AndroidWidgetDueTask {
  docId: string
  taskId: string
  title: string
  dueAtMs: number
  occurrenceKey?: string
  dedupKey?: string
  url: string
  documentTitle?: string
  status?: string
  completedCount?: number
  lastCompletionId?: string
  scheduleSummary?: string
  scheduleMode?: string
  rotationMode?: string
  assigneeName?: string
  nextAssigneeName?: string
  rotatesToOther?: boolean
  assigneePool?: string[]
  assigneePoolCount?: number
  syncedAtMs?: number
}

export interface AndroidWidgetPinnedPage {
  docId: string
  title: string
  icon: string | null
  url: string
}

export interface AndroidWidgetNotification {
  id: string
  title: string
  body: string
  url: string
}

export interface AndroidWidgetThemeColors {
  surface: string
  rowSurface: string
  text: string
  muted: string
  border: string
  accent: string
  accentBg: string
  good: string
  goodBg: string
  warn: string
  warnBg: string
  bad: string
  badBg: string
}

export interface AndroidWidgetTheme {
  name: string
  preference: 'system' | 'light' | 'dark'
  lockedScheme: 'light' | 'dark' | null
  light: AndroidWidgetThemeColors
  dark: AndroidWidgetThemeColors
}

export interface AndroidWidgetSnapshot {
  updatedAtMs: number
  dueTasksUpdatedAtMs?: number
  unreadCount: number
  dueTasks: AndroidWidgetDueTask[]
  pinnedPages: AndroidWidgetPinnedPage[]
  recentNotifications: AndroidWidgetNotification[]
  theme?: AndroidWidgetTheme
}

export interface AndroidNotificationInput {
  title: string
  body: string
  tag: string
  url: string
  id?: string | null
  kind?: string
  documentId?: string | null
  blockId?: string | null
  createdAt?: string | null
}

export interface AndroidOidcCallbackPayload {
  code?: string | null
  verifier?: string | null
  returnRoute?: string | null
  ssoError?: string | null
}

export interface AndroidNotificationOpenPayload {
  url: string
  id?: string | null
  tag?: string | null
}

export interface AndroidPushReceivedPayload {
  tag?: string | null
}

interface PluginListenerHandle {
  remove: () => Promise<void> | void
}

interface PlanrsAndroidPlugin {
  getCapabilities?: () => Promise<AndroidCapabilities>
  openServerSwitcher?: () => Promise<void>
  setSystemBars?: (options: { color: string; isDark: boolean }) => Promise<void>
  clearSessionData?: (options: { forgetDevice: boolean }) => Promise<void>
  startOidcLogin?: (options: { returnRoute: string }) => Promise<void>
  consumePendingOidcCallback?: () => Promise<AndroidOidcCallbackPayload | null>
  getPushStatus?: () => Promise<AndroidPushStatus>
  requestNotificationPermission?: () => Promise<{
    permission: 'granted' | 'denied' | 'default'
  }>
  registerUnifiedPush?: (options: {
    vapidPublicKey: string
  }) => Promise<AndroidPushSubscription>
  unregisterUnifiedPush?: () => Promise<{ endpoint?: string | null }>
  showNotification?: (options: AndroidNotificationInput) => Promise<{ shown: boolean }>
  dismissNotifications?: (options: {
    ids?: string[]
    tags?: string[]
    all?: boolean
  }) => Promise<void>
  syncRecurringSchedule?: (options: {
    schedule: AndroidRecurringSchedulePayload | null
  }) => Promise<void>
  consumePendingNotificationOpen?: () => Promise<AndroidNotificationOpenPayload | null>
  updateWidgetSnapshot?: (options: {
    snapshot: AndroidWidgetSnapshot | null
    preserveDueTasks?: boolean
  }) => Promise<void>
  downloadAndInstallApk?: (options: {
    versionCode: number
    versionName: string
    sha256: string
    size: number
    downloadUrl: string
  }) => Promise<void>
  saveDownloadedFile?: (options: {
    filename: string
    mimeType: string
    base64Data: string
  }) => Promise<{ saved: boolean }>
  addListener?: (
    eventName: string,
    listenerFunc: (payload: unknown) => void,
  ) => Promise<PluginListenerHandle> | PluginListenerHandle
}

interface CapacitorWindow {
  Capacitor?: {
    isNativePlatform?: () => boolean
    getPlatform?: () => string
    Plugins?: {
      PlanrsAndroid?: PlanrsAndroidPlugin
    }
  }
}

function getPlugin(): PlanrsAndroidPlugin | null {
  if (typeof window === 'undefined') return null
  const cap = (window as unknown as CapacitorWindow).Capacitor
  if (!cap?.isNativePlatform?.() || cap.getPlatform?.() !== 'android') {
    return null
  }
  return cap.Plugins?.PlanrsAndroid ?? null
}

export function isAndroidNative(): boolean {
  return getPlugin() !== null
}

export async function getAndroidCapabilities(): Promise<AndroidCapabilities | null> {
  const plugin = getPlugin()
  if (!plugin?.getCapabilities) return null
  try {
    return await plugin.getCapabilities()
  } catch {
    return null
  }
}

export async function openAndroidServerSwitcher(): Promise<void> {
  const plugin = getPlugin()
  if (!plugin?.openServerSwitcher) return
  await plugin.openServerSwitcher()
}

export async function setAndroidSystemBars(
  color: string,
  isDark: boolean,
): Promise<void> {
  const plugin = getPlugin()
  if (!plugin?.setSystemBars) return
  try {
    await plugin.setSystemBars({ color, isDark })
  } catch {}
}

export async function clearAndroidSessionData(
  forgetDevice: boolean,
): Promise<void> {
  const plugin = getPlugin()
  if (!plugin?.clearSessionData) return
  try {
    await plugin.clearSessionData({ forgetDevice })
  } catch {}
}

export async function startAndroidOidcLogin(
  returnRoute: string,
): Promise<boolean> {
  const plugin = getPlugin()
  if (!plugin?.startOidcLogin) return false
  await plugin.startOidcLogin({ returnRoute })
  return true
}

export async function consumePendingAndroidOidcCallback(): Promise<AndroidOidcCallbackPayload | null> {
  const plugin = getPlugin()
  if (!plugin?.consumePendingOidcCallback) return null
  try {
    const result = await plugin.consumePendingOidcCallback()
    if (!result || (!result.code && !result.ssoError)) return null
    return result
  } catch {
    return null
  }
}

export async function getAndroidPushStatus(): Promise<AndroidPushStatus | null> {
  const plugin = getPlugin()
  if (!plugin?.getPushStatus) return null
  try {
    return await plugin.getPushStatus()
  } catch {
    return null
  }
}

export async function requestAndroidNotificationPermission(): Promise<
  'granted' | 'denied' | 'default'
> {
  const plugin = getPlugin()
  if (!plugin?.requestNotificationPermission) return 'denied'
  try {
    const result = await plugin.requestNotificationPermission()
    return result.permission
  } catch {
    return 'denied'
  }
}

export async function registerAndroidUnifiedPush(
  vapidPublicKey: string,
): Promise<AndroidPushSubscription> {
  const plugin = getPlugin()
  if (!plugin?.registerUnifiedPush) {
    throw new Error('Android push bridge is unavailable.')
  }
  return plugin.registerUnifiedPush({ vapidPublicKey })
}

export async function unregisterAndroidUnifiedPush(): Promise<string | null> {
  const plugin = getPlugin()
  if (!plugin?.unregisterUnifiedPush) return null
  try {
    const result = await plugin.unregisterUnifiedPush()
    return typeof result?.endpoint === 'string' && result.endpoint
      ? result.endpoint
      : null
  } catch {
    return null
  }
}

export async function showAndroidNotification(
  input: AndroidNotificationInput,
): Promise<boolean> {
  const plugin = getPlugin()
  if (!plugin?.showNotification) return false
  try {
    const result = await plugin.showNotification(input)
    return result.shown === true
  } catch {
    return false
  }
}

export async function dismissAndroidNotifications(options: {
  ids?: string[]
  tags?: string[]
  all?: boolean
}): Promise<void> {
  const plugin = getPlugin()
  if (!plugin?.dismissNotifications) return
  try {
    await plugin.dismissNotifications(options)
  } catch {}
}

export async function syncAndroidRecurringSchedule(
  schedule: AndroidRecurringSchedulePayload | null,
): Promise<void> {
  const plugin = getPlugin()
  if (!plugin?.syncRecurringSchedule) return
  try {
    await plugin.syncRecurringSchedule({ schedule })
  } catch {}
}

export async function consumePendingAndroidNotificationOpen(): Promise<AndroidNotificationOpenPayload | null> {
  const plugin = getPlugin()
  if (!plugin?.consumePendingNotificationOpen) return null
  try {
    const result = await plugin.consumePendingNotificationOpen()
    return result?.url ? result : null
  } catch {
    return null
  }
}

export async function updateAndroidWidgetSnapshot(
  snapshot: AndroidWidgetSnapshot | null,
  options?: { preserveDueTasks?: boolean },
): Promise<void> {
  const plugin = getPlugin()
  if (!plugin?.updateWidgetSnapshot) return
  try {
    await plugin.updateWidgetSnapshot({
      snapshot,
      ...(options?.preserveDueTasks ? { preserveDueTasks: true } : {}),
    })
  } catch {}
}

export async function downloadAndInstallAndroidApk(
  release: AndroidReleaseInfo,
): Promise<void> {
  const plugin = getPlugin()
  if (!plugin?.downloadAndInstallApk) {
    throw new Error('Android updater bridge is unavailable.')
  }
  await plugin.downloadAndInstallApk({
    versionCode: release.version_code,
    versionName: release.version_name,
    sha256: release.sha256,
    size: release.size,
    downloadUrl: release.download_url,
  })
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => reject(new Error('Could not encode file'))
    reader.readAsDataURL(blob)
  })
}

export async function saveAndroidBlobFile(
  blob: Blob,
  filename: string,
): Promise<boolean> {
  const plugin = getPlugin()
  if (!plugin?.saveDownloadedFile) return false
  const base64Data = await blobToBase64(blob)
  const result = await plugin.saveDownloadedFile({
    filename,
    mimeType: blob.type || 'application/octet-stream',
    base64Data,
  })
  return result.saved === true
}

export function listenAndroidEvent<T>(
  eventName: string,
  handler: (payload: T) => void,
): () => void {
  const plugin = getPlugin()
  if (!plugin?.addListener) return () => {}
  let disposed = false
  let handle: PluginListenerHandle | null = null
  const pending = Promise.resolve(
    plugin.addListener(eventName, (payload) => {
      if (!disposed) handler(payload as T)
    }),
  )
  void pending
    .then((resolved) => {
      if (disposed) {
        void resolved.remove()
      } else {
        handle = resolved
      }
    })
    .catch(() => {})
  return () => {
    disposed = true
    if (handle) {
      const current = handle
      handle = null
      void current.remove()
    }
  }
}
