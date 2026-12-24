import {
  type AndroidNotificationDismissedPayload,
  type AndroidNotificationOpenPayload,
  type AndroidPushReceivedPayload,
  consumePendingAndroidNotificationOpen,
  dismissAndroidNotifications,
  getAndroidPushStatus,
  isAndroidNative,
  listenAndroidEvent,
  registerAndroidUnifiedPush,
  requestAndroidNotificationPermission,
  showAndroidNotification,
  syncAndroidRecurringSchedule,
  unregisterAndroidUnifiedPush,
} from '@/lib/utils/androidBridge'
import {
  clearPushMetaDb,
  markTagNotified,
  type PendingTaskCompletionRef,
  type PushReadFallbackMeta,
  readNotifiedTags,
  readRecurringSchedule,
  writeVapidPublicKey,
} from './pushMetaDb'
import { pwaState } from './pwa.svelte'

const PERIODIC_SYNC_TAG = 'planrs-recurring-check'
const PERIODIC_SYNC_MIN_INTERVAL_MS = 3 * 60 * 60 * 1000
const VERIFY_DUE_TIMEOUT_MS = 5000
export const PUSH_PROMPT_SEEN_KEY = 'planrs:push-prompt-seen'
export const PUSH_PROMPT_MESSAGE =
  'Enable notifications for mentions, replies, and due tasks?'

interface PeriodicSyncManagerLike {
  register(tag: string, options?: { minInterval?: number }): Promise<void>
  unregister?(tag: string): Promise<void>
}

interface RegistrationWithPeriodicSync extends ServiceWorkerRegistration {
  periodicSync?: PeriodicSyncManagerLike
}

export interface PushConfigPayload {
  enabled: boolean
  vapid_public_key: string | null
}

export interface UserRecurringTaskItem {
  document_id: string
  document_title: string
  task_id: string
  title: string
  status: string
  due: boolean
  due_at_ms: number
  occurrence_key: string
  dedup_key: string
  completed_count: number
  last_completion_id: string | null
  schedule_summary?: string
  schedule_mode?: string
  rotation_mode?: string
  assignee_name?: string | null
  next_assignee_name?: string | null
  rotates_to_other?: boolean
  assignee_pool?: string[]
  assignee_pool_count?: number
  notification_title: string
  notification_body: string
  url: string
}

export interface MobileNotificationInput {
  title: string
  body: string
  tag: string
  url: string
  id?: string | null
  kind?: string
  documentId?: string | null
  blockId?: string | null
  occurrenceKey?: string | null
  createdAt?: string | null
}

const RECURRING_TASK_DUE_KIND = 'recurring_task_due'

function extractRecurringOccurrenceKey(
  tag: string | null | undefined,
): string | null {
  if (typeof tag !== 'string') return null
  const trimmed = tag.trim()
  if (!trimmed.startsWith('recurring:')) return null
  const idx = trimmed.lastIndexOf(':count:')
  if (idx < 0) return null
  const candidate = trimmed.slice(idx + 1)
  const rest = candidate.slice('count:'.length)
  const at = rest.indexOf('@')
  if (at <= 0 || at >= rest.length - 1) return null
  const countPart = rest.slice(0, at)
  const duePart = rest.slice(at + 1)
  if (!/^\d+$/.test(countPart) || !/^\d+$/.test(duePart)) return null
  return candidate
}

function resolveOccurrenceKey(
  occurrenceKey: string | null | undefined,
  tag: string | null | undefined,
): string | null {
  if (typeof occurrenceKey === 'string' && occurrenceKey.trim() !== '') {
    return occurrenceKey.trim()
  }
  return extractRecurringOccurrenceKey(tag)
}

function buildTaskReminderActions(
  kind: string | undefined,
  documentId: string | null | undefined,
  blockId: string | null | undefined,
): Array<{ action: string; title: string }> | undefined {
  if (kind !== RECURRING_TASK_DUE_KIND) return undefined
  const actions: Array<{ action: string; title: string }> = []
  if (
    typeof documentId === 'string' &&
    documentId.trim() !== '' &&
    typeof blockId === 'string' &&
    blockId.trim() !== ''
  ) {
    actions.push({ action: 'complete', title: 'Complete' })
  }
  actions.push({ action: 'dismiss', title: 'Dismiss' })
  return actions
}

class PushNotificationsState {
  supported = $state(false)
  permission = $state<NotificationPermission | 'unsupported'>('unsupported')
  serverEnabled = $state<boolean | null>(null)
  subscribed = $state(false)
  busy = $state(false)
  testBusy = $state(false)
  error = $state('')
  notice = $state('')
  iosRequiresInstall = $state(false)
  firstOpenPromptVisible = $state(false)
}

export const pushState = new PushNotificationsState()

const inMemoryNotifiedTags = new Set<string>()
const inFlightNotifiedTags = new Set<string>()
let cachedVapidPublicKey: string | null = null
let promptSeenThisSession = false
let inFlightSync: Promise<void> | null = null

function hasSeenPushPrompt(): boolean {
  if (promptSeenThisSession) return true
  try {
    return localStorage.getItem(PUSH_PROMPT_SEEN_KEY) === '1'
  } catch {
    return false
  }
}

function markPushPromptSeen(): void {
  promptSeenThisSession = true
  try {
    localStorage.setItem(PUSH_PROMPT_SEEN_KEY, '1')
  } catch {}
}

export function maybeShowFirstOpenPushPrompt(): boolean {
  if (hasSeenPushPrompt()) return false
  if (
    !pushState.supported ||
    pushState.serverEnabled !== true ||
    pushState.permission !== 'default' ||
    pushState.subscribed
  ) {
    return false
  }
  markPushPromptSeen()
  pushState.firstOpenPromptVisible = true
  return true
}

export function dismissFirstOpenPushPrompt(): void {
  markPushPromptSeen()
  pushState.firstOpenPromptVisible = false
}

function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  const isClassicIos = /iPhone|iPad|iPod/i.test(ua)
  const isIpadOs =
    navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1
  return isClassicIos || isIpadOs
}

function hasPushApis(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false
  }
  if (isAndroidNative()) return true
  const hasPush =
    'PushManager' in window ||
    (typeof ServiceWorkerRegistration !== 'undefined' &&
      'pushManager' in ServiceWorkerRegistration.prototype)
  return typeof Notification !== 'undefined' && 'serviceWorker' in navigator && hasPush
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding)
    .replaceAll('-', '+')
    .replaceAll('_', '/')
  const raw = atob(base64)
  const buffer = new ArrayBuffer(raw.length)
  const bytes = new Uint8Array(buffer)
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i)
  }
  return bytes
}

function encodeKeyBytes(buffer: ArrayBuffer | null): string {
  if (!buffer) return ''
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

function extractSubscriptionKeys(
  subscription: PushSubscription,
): { endpoint: string; p256dh: string; auth: string } | null {
  const json =
    typeof subscription.toJSON === 'function' ? subscription.toJSON() : null
  const endpoint = json?.endpoint ?? subscription.endpoint
  const p256dh =
    json?.keys?.p256dh ??
    (typeof subscription.getKey === 'function'
      ? encodeKeyBytes(subscription.getKey('p256dh'))
      : '')
  const auth =
    json?.keys?.auth ??
    (typeof subscription.getKey === 'function'
      ? encodeKeyBytes(subscription.getKey('auth'))
      : '')
  if (!endpoint || !p256dh || !auth) return null
  return { endpoint, p256dh, auth }
}

function isActiveRegistration(
  registration: ServiceWorkerRegistration | undefined | null,
): registration is RegistrationWithPeriodicSync {
  if (!registration) return false
  if (registration.active) return true
  return (
    registration.active !== null &&
    !registration.installing &&
    !registration.waiting
  )
}

function subscriptionMatchesVapidKey(
  subscription: PushSubscription,
  expectedVapidKey: string,
): boolean {
  const existingKey = subscription.options?.applicationServerKey
  if (!existingKey) return true
  return encodeKeyBytes(existingKey) === expectedVapidKey.trim()
}

function describePushError(error: unknown, fallback: string): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') {
      return 'Notifications are blocked in your browser settings.'
    }
    if (error.message.trim() !== '') {
      return `${fallback} (${error.name}: ${error.message.trim()})`
    }
    return `${fallback} (${error.name})`
  }
  if (error instanceof Error && error.message.trim() !== '') {
    return `${fallback} (${error.message.trim()})`
  }
  return fallback
}

interface ActiveRegistrationResult {
  registration: RegistrationWithPeriodicSync | null
  error: string | null
}

function isDevServerMode(): boolean {
  return Boolean(import.meta.env.DEV) && import.meta.env.MODE !== 'test'
}

function nudgeWaitingWorker(
  registration: ServiceWorkerRegistration | undefined | null,
): void {
  if (
    registration?.waiting &&
    !registration.active &&
    typeof registration.waiting.postMessage === 'function'
  ) {
    try {
      registration.waiting.postMessage({ type: 'SKIP_WAITING' })
    } catch {}
  }
}

async function waitForPendingWorker(
  registration: ServiceWorkerRegistration | undefined | null,
  timeoutMs: number,
): Promise<ActiveRegistrationResult> {
  const pending = registration?.installing ?? registration?.waiting ?? null
  if (pending?.state === 'redundant') {
    return {
      registration: null,
      error:
        'Service worker installation failed. Reload and check your connection.',
    }
  }
  nudgeWaitingWorker(registration)

  return new Promise<ActiveRegistrationResult>((resolveResult) => {
    let settled = false
    const finish = (result: ActiveRegistrationResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (pending && typeof pending.removeEventListener === 'function') {
        pending.removeEventListener('statechange', onStateChange)
      }
      resolveResult(result)
    }

    const onStateChange = () => {
      if (!pending) return
      if (pending.state === 'installed') {
        nudgeWaitingWorker(registration)
        if (
          !registration?.active &&
          typeof pending.postMessage === 'function'
        ) {
          try {
            pending.postMessage({ type: 'SKIP_WAITING' })
          } catch {}
        }
      } else if (pending.state === 'activated') {
        if (isActiveRegistration(registration)) {
          finish({ registration, error: null })
        } else {
          void navigator.serviceWorker
            .getRegistration()
            .then((rechecked) => {
              if (isActiveRegistration(rechecked)) {
                finish({ registration: rechecked, error: null })
              }
            })
            .catch(() => {})
        }
      } else if (pending.state === 'redundant') {
        if (isActiveRegistration(registration)) {
          finish({ registration, error: null })
          return
        }
        finish({
          registration: null,
          error:
            'Service worker installation failed. Reload and check your connection.',
        })
      }
    }

    if (pending && typeof pending.addEventListener === 'function') {
      pending.addEventListener('statechange', onStateChange)
    }

    if (navigator.serviceWorker.ready) {
      void navigator.serviceWorker.ready
        .then((ready) => {
          if (isActiveRegistration(ready)) {
            finish({ registration: ready, error: null })
          }
        })
        .catch((error) => {
          finish({
            registration: null,
            error: describePushError(
              error,
              'Service worker failed to become ready.',
            ),
          })
        })
    }

    const timer = setTimeout(() => {
      void navigator.serviceWorker
        .getRegistration()
        .then((rechecked) => {
          if (isActiveRegistration(rechecked)) {
            finish({ registration: rechecked, error: null })
          } else {
            finish({ registration: null, error: null })
          }
        })
        .catch(() => finish({ registration: null, error: null }))
    }, timeoutMs)
  })
}

async function resolveActiveRegistration(options?: {
  ensureRegistered?: boolean
  timeoutMs?: number
}): Promise<ActiveRegistrationResult> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return {
      registration: null,
      error: 'Service workers are not available in this browser.',
    }
  }
  try {
    let registration = await navigator.serviceWorker.getRegistration()
    if (isActiveRegistration(registration)) {
      return { registration, error: null }
    }
    const hasPendingWorker = Boolean(
      registration?.installing || registration?.waiting,
    )
    if (!hasPendingWorker && options?.ensureRegistered) {
      if (isDevServerMode()) {
        return {
          registration: null,
          error:
            'Service worker is disabled in development mode. Use a production build for push notifications.',
        }
      }
      if (typeof navigator.serviceWorker.register === 'function') {
        try {
          registration = await navigator.serviceWorker.register('/sw.js', {
            scope: '/',
            updateViaCache: 'none',
          })
        } catch (error) {
          return {
            registration: null,
            error: describePushError(
              error,
              'Could not register the service worker.',
            ),
          }
        }
        if (isActiveRegistration(registration)) {
          return { registration, error: null }
        }
      }
    }
    const activeInstall = Boolean(
      registration?.installing || registration?.waiting,
    )
    const timeoutMs = options?.timeoutMs ?? (activeInstall ? 25_000 : 4_000)
    const waited = await waitForPendingWorker(registration, timeoutMs)
    if (waited.registration || waited.error) {
      return waited
    }
    const rechecked = await navigator.serviceWorker.getRegistration()
    if (isActiveRegistration(rechecked)) {
      return { registration: rechecked, error: null }
    }
  } catch (error) {
    return {
      registration: null,
      error: describePushError(
        error,
        'Could not check the service worker status.',
      ),
    }
  }
  return { registration: null, error: null }
}

async function getActiveRegistration(options?: {
  ensureRegistered?: boolean
  timeoutMs?: number
}): Promise<RegistrationWithPeriodicSync | null> {
  const { registration } = await resolveActiveRegistration(options)
  return registration
}

async function ensurePushSubscription(
  registration: RegistrationWithPeriodicSync,
  vapidPublicKey: string,
): Promise<PushSubscription> {
  let subscription = await registration.pushManager.getSubscription()
  if (
    subscription &&
    !subscriptionMatchesVapidKey(subscription, vapidPublicKey)
  ) {
    await removeSubscriptionFromServer(subscription.endpoint)
    await subscription.unsubscribe().catch(() => {})
    subscription = null
  }
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    })
  }
  return subscription
}

async function fetchPushConfig(): Promise<PushConfigPayload | null> {
  try {
    const response = await fetch('/api/push/config', {
      credentials: 'include',
      cache: 'no-store',
    })
    if (!response.ok) return null
    const data = (await response.json()) as Partial<PushConfigPayload>
    return {
      enabled: data.enabled === true,
      vapid_public_key:
        typeof data.vapid_public_key === 'string' && data.vapid_public_key
          ? data.vapid_public_key
          : null,
    }
  } catch {
    return null
  }
}

async function sendSubscriptionKeysToServer(keys: {
  endpoint: string
  p256dh: string
  auth: string
}): Promise<boolean> {
  try {
    const response = await fetch('/api/push/subscriptions', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(keys),
    })
    return response.ok
  } catch {
    return false
  }
}

async function sendSubscriptionToServer(
  subscription: PushSubscription,
): Promise<boolean> {
  const keys = extractSubscriptionKeys(subscription)
  if (!keys) return false
  return sendSubscriptionKeysToServer(keys)
}

async function removeSubscriptionFromServer(endpoint: string): Promise<void> {
  try {
    await fetch('/api/push/subscriptions', {
      method: 'DELETE',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint }),
    })
  } catch {}
}

async function registerPeriodicRecurringSync(
  registration: RegistrationWithPeriodicSync,
  minIntervalMs: number,
): Promise<void> {
  try {
    if (registration.periodicSync?.register) {
      await registration.periodicSync.register(PERIODIC_SYNC_TAG, {
        minInterval: minIntervalMs,
      })
    }
  } catch {}
}

async function unregisterPeriodicRecurringSync(
  registration: RegistrationWithPeriodicSync | null,
): Promise<void> {
  try {
    if (registration?.periodicSync?.unregister) {
      await registration.periodicSync.unregister(PERIODIC_SYNC_TAG)
    }
  } catch {}
}

export async function syncPeriodicRecurringCheck(
  hasScheduledTasksOrEnabled: boolean | number | null,
): Promise<void> {
  const registration = await getActiveRegistration()
  if (!registration) return
  const shouldRegister =
    typeof Notification !== 'undefined' &&
    Notification.permission === 'granted' &&
    (pushState.subscribed ||
      (typeof hasScheduledTasksOrEnabled === 'number'
        ? Number.isFinite(hasScheduledTasksOrEnabled)
        : Boolean(hasScheduledTasksOrEnabled)))
  if (shouldRegister) {
    await registerPeriodicRecurringSync(
      registration,
      PERIODIC_SYNC_MIN_INTERVAL_MS,
    )
  } else {
    await unregisterPeriodicRecurringSync(registration)
  }
}

export async function refreshPushState(): Promise<void> {
  if (isAndroidNative()) {
    pushState.supported = true
    pushState.iosRequiresInstall = false
    const status = await getAndroidPushStatus()
    if (!status) {
      pushState.permission = 'default'
      pushState.subscribed = false
      return
    }
    pushState.permission = status.permission
    pushState.subscribed = status.subscribed && status.permission === 'granted'
    return
  }
  const supported = hasPushApis()
  pushState.supported = supported
  pushState.iosRequiresInstall = !supported && isIosDevice() && !pwaState.installed
  if (!supported) {
    pushState.permission = 'unsupported'
    pushState.subscribed = false
    return
  }
  pushState.permission = Notification.permission
  const registration = await getActiveRegistration()
  if (registration?.pushManager?.getSubscription) {
    try {
      const sub = await registration.pushManager.getSubscription()
      pushState.subscribed = Boolean(sub) && pushState.permission === 'granted'
    } catch {
      pushState.subscribed = false
    }
  } else {
    pushState.subscribed = false
  }
}

export async function syncExistingPushSubscription(): Promise<void> {
  if (inFlightSync) return inFlightSync
  const run = (async () => {
    await refreshPushState()
    if (!pushState.supported) return
    const config = await fetchPushConfig()
    if (!config) return
    pushState.serverEnabled = config.enabled
    cachedVapidPublicKey = config.vapid_public_key
    if (!config.enabled || !config.vapid_public_key) {
      pushState.subscribed = false
      return
    }
    await writeVapidPublicKey(config.vapid_public_key)
    if (isAndroidNative()) {
      if (pushState.permission !== 'granted') {
        if (pushState.permission === 'default') {
          maybeShowFirstOpenPushPrompt()
        } else {
          pushState.firstOpenPromptVisible = false
        }
        return
      }
      pushState.firstOpenPromptVisible = false
      const status = await getAndroidPushStatus()
      if (!status?.distributorAvailable) {
        pushState.subscribed = false
        return
      }
      try {
        const sub = await registerAndroidUnifiedPush(config.vapid_public_key)
        const ok = await sendSubscriptionKeysToServer(sub)
        pushState.subscribed = ok
      } catch {
        pushState.subscribed = false
      }
      return
    }
    if (Notification.permission !== 'granted') {
      if (Notification.permission === 'default') {
        maybeShowFirstOpenPushPrompt()
      } else {
        pushState.firstOpenPromptVisible = false
      }
      return
    }
    pushState.firstOpenPromptVisible = false
    const registration = await getActiveRegistration({ timeoutMs: 4_000 })
    if (!registration?.pushManager) return
    try {
      const sub = await ensurePushSubscription(
        registration,
        config.vapid_public_key,
      )
      const ok = await sendSubscriptionToServer(sub)
      pushState.subscribed = ok
      if (ok) {
        await syncPeriodicRecurringCheck(true)
      }
    } catch {
      pushState.subscribed = false
    }
  })().finally(() => {
    if (inFlightSync === run) inFlightSync = null
  })
  inFlightSync = run
  return run
}

export async function enablePushNotifications(): Promise<boolean> {
  if (pushState.busy) return false
  pushState.error = ''
  pushState.notice = ''
  pushState.firstOpenPromptVisible = false
  markPushPromptSeen()
  if (!hasPushApis()) {
    pushState.supported = false
    pushState.iosRequiresInstall = isIosDevice() && !pwaState.installed
    pushState.error = pushState.iosRequiresInstall
      ? 'Add planrs to your Home Screen first to enable notifications.'
      : 'This browser does not support push notifications.'
    return false
  }
  pushState.busy = true
  try {
    if (isAndroidNative()) {
      const permission = await requestAndroidNotificationPermission()
      pushState.permission = permission
      if (permission !== 'granted') {
        pushState.subscribed = false
        pushState.error =
          permission === 'denied'
            ? 'Notifications are blocked in Android settings.'
            : ''
        return false
      }
      const config = await fetchPushConfig()
      if (!config) {
        pushState.error = 'Could not reach the server to set up notifications.'
        return false
      }
      pushState.serverEnabled = config.enabled
      cachedVapidPublicKey = config.vapid_public_key
      if (!config.enabled || !config.vapid_public_key) {
        pushState.error = 'Push notifications are disabled on this server.'
        return false
      }
      await writeVapidPublicKey(config.vapid_public_key)
      const sub = await registerAndroidUnifiedPush(config.vapid_public_key)
      const saved = await sendSubscriptionKeysToServer(sub)
      if (!saved) {
        pushState.error = 'Failed to register this device for notifications.'
        return false
      }
      pushState.subscribed = true
      const schedule = await readRecurringSchedule()
      await syncAndroidRecurringSchedule(schedule)
      return true
    }
    let permission = Notification.permission
    if (permission === 'default') {
      permission = await Notification.requestPermission()
    }
    pushState.permission = permission
    if (permission !== 'granted') {
      pushState.subscribed = false
      pushState.error =
        permission === 'denied'
          ? 'Notifications are blocked in your browser settings.'
          : ''
      return false
    }
    const config = await fetchPushConfig()
    if (!config) {
      pushState.error = 'Could not reach the server to set up notifications.'
      return false
    }
    pushState.serverEnabled = config.enabled
    cachedVapidPublicKey = config.vapid_public_key
    if (!config.enabled || !config.vapid_public_key) {
      pushState.error = 'Push notifications are disabled on this server.'
      return false
    }
    await writeVapidPublicKey(config.vapid_public_key)
    const { registration, error: swError } = await resolveActiveRegistration({
      ensureRegistered: true,
      timeoutMs: 25_000,
    })
    if (!registration?.pushManager) {
      pushState.error =
        swError ||
        'Service worker is not ready yet. Reload once and try again.'
      return false
    }
    const subscription = await ensurePushSubscription(
      registration,
      config.vapid_public_key,
    )
    const saved = await sendSubscriptionToServer(subscription)
    if (!saved) {
      pushState.error = 'Failed to register this device for notifications.'
      return false
    }
    pushState.subscribed = true
    const schedule = await readRecurringSchedule()
    const earliest = schedule?.items.reduce<number | null>(
      (min, item) =>
        typeof item.dueAtMs === 'number' && (min === null || item.dueAtMs < min)
          ? item.dueAtMs
          : min,
      null,
    )
    await syncPeriodicRecurringCheck(earliest ?? null)
    return true
  } catch (error) {
    pushState.error = describePushError(
      error,
      'Could not enable notifications on this device.',
    )
    return false
  } finally {
    pushState.busy = false
  }
}

export async function disablePushNotifications(): Promise<void> {
  if (pushState.busy) return
  pushState.busy = true
  pushState.error = ''
  pushState.notice = ''
  try {
    if (isAndroidNative()) {
      const endpoint = await unregisterAndroidUnifiedPush()
      if (endpoint) {
        await removeSubscriptionFromServer(endpoint)
      }
      await syncAndroidRecurringSchedule(null)
      await writeVapidPublicKey(null)
      pushState.subscribed = false
      return
    }
    const registration = await getActiveRegistration()
    if (registration?.pushManager?.getSubscription) {
      const sub = await registration.pushManager.getSubscription()
      if (sub) {
        await removeSubscriptionFromServer(sub.endpoint)
        await sub.unsubscribe().catch(() => {})
      }
    }
    await unregisterPeriodicRecurringSync(registration)
    await writeVapidPublicKey(null)
    pushState.subscribed = false
  } finally {
    pushState.busy = false
  }
}

export async function sendTestPushNotification(): Promise<boolean> {
  if (pushState.testBusy || pushState.busy) return false
  pushState.testBusy = true
  pushState.error = ''
  pushState.notice = ''
  try {
    if (isAndroidNative()) {
      const status = await getAndroidPushStatus()
      if (!status?.endpoint) {
        pushState.subscribed = false
        pushState.error =
          'This device does not have an active push subscription yet. Enable notifications first.'
        return false
      }
      const response = await fetch('/api/push/test', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: status.endpoint }),
      })
      if (!response.ok) {
        const text = (await response.text().catch(() => '')).trim()
        pushState.error =
          text || 'Could not send a test notification from this server.'
        return false
      }
      const result = (await response.json()) as {
        delivered?: number
        gone?: number
        failed?: number
        detail?: string | null
      }
      if ((result.delivered ?? 0) > 0) {
        pushState.notice =
          'Test notification sent via UnifiedPush. Check your Android notification shade.'
        return true
      }
      if ((result.gone ?? 0) > 0) {
        await unregisterAndroidUnifiedPush()
        pushState.subscribed = false
        pushState.error =
          'This device subscription expired. Tap Enable to register again.'
        return false
      }
      pushState.error =
        result.detail?.trim() ||
        'Push service rejected the test notification. Check server logs for details.'
      return false
    }
    const { registration, error: swError } = await resolveActiveRegistration({
      ensureRegistered: true,
      timeoutMs: 25_000,
    })
    if (!registration?.pushManager) {
      pushState.error =
        swError ||
        'Service worker is not ready yet. Reload once and try again.'
      return false
    }
    const sub = registration.pushManager.getSubscription
      ? await registration.pushManager.getSubscription()
      : null
    if (!sub) {
      pushState.subscribed = false
      pushState.error =
        'This device does not have an active push subscription yet. Enable notifications first.'
      return false
    }
    const synced = await sendSubscriptionToServer(sub)
    if (!synced) {
      pushState.error = 'Could not reach the server to send a test notification.'
      return false
    }
    const response = await fetch('/api/push/test', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: sub.endpoint }),
    })
    if (!response.ok) {
      const text = (await response.text().catch(() => '')).trim()
      pushState.error =
        text || 'Could not send a test notification from this server.'
      return false
    }
    const result = (await response.json()) as {
      delivered?: number
      gone?: number
      failed?: number
      detail?: string | null
    }
    if ((result.delivered ?? 0) > 0) {
      pushState.notice =
        'Test notification sent. If it does not appear, check Android notification permissions and battery settings for your browser.'
      return true
    }
    if ((result.gone ?? 0) > 0) {
      await sub.unsubscribe().catch(() => {})
      pushState.subscribed = false
      pushState.error =
        'This device subscription expired. Tap Enable to register again.'
      return false
    }
    pushState.error =
      result.detail?.trim() ||
      'Push service rejected the test notification. Check server logs for details.'
    return false
  } catch (error) {
    pushState.error = describePushError(
      error,
      'Could not send a test notification.',
    )
    return false
  } finally {
    pushState.testBusy = false
  }
}

export async function cleanupPushOnSignOut(): Promise<void> {
  try {
    if (isAndroidNative()) {
      const endpoint = await unregisterAndroidUnifiedPush()
      if (endpoint) {
        await removeSubscriptionFromServer(endpoint)
      }
      await syncAndroidRecurringSchedule(null)
      await dismissAndroidNotifications({ all: true })
    } else if (
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      typeof navigator.serviceWorker?.getRegistration === 'function'
    ) {
      const rawRegistration = await navigator.serviceWorker.getRegistration()
      const registration = isActiveRegistration(rawRegistration)
        ? rawRegistration
        : null
      if (registration) {
        if (registration.pushManager?.getSubscription) {
          const sub = await registration.pushManager.getSubscription()
          if (sub) {
            await removeSubscriptionFromServer(sub.endpoint)
            await sub.unsubscribe().catch(() => {})
          }
        }
        await unregisterPeriodicRecurringSync(registration)
      }
    }
  } catch {}
  inMemoryNotifiedTags.clear()
  inFlightNotifiedTags.clear()
  inFlightSync = null
  pushState.subscribed = false
  pushState.firstOpenPromptVisible = false
  pushState.error = ''
  pushState.notice = ''
  await clearPushMetaDb()
}

export async function markPushNotificationReadOnServer(
  id: string | null,
  dedupKey: string | null,
  meta?: PushReadFallbackMeta | null,
): Promise<boolean> {
  if (!id && !dedupKey) return true
  const controller =
    typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = controller
    ? setTimeout(() => controller.abort(), VERIFY_DUE_TIMEOUT_MS)
    : null
  const payload: Record<string, string | null> = {
    id: id ?? null,
    dedup_key: dedupKey ?? null,
  }
  if (meta?.kind?.trim()) payload.kind = meta.kind.trim()
  if (meta?.title?.trim()) payload.title = meta.title.trim()
  if (meta?.body?.trim()) payload.body = meta.body.trim()
  if (meta?.documentId?.trim()) payload.document_id = meta.documentId.trim()
  if (meta?.blockId?.trim()) payload.block_id = meta.blockId.trim()
  if (meta?.createdAt?.trim()) payload.created_at = meta.createdAt.trim()
  try {
    const response = await fetch('/api/push/read', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller?.signal,
    })
    return response.ok
  } catch {
    return false
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

export async function completeRecurringTaskOnServer(
  ref: PendingTaskCompletionRef,
): Promise<'synced' | 'drop' | 'unauthorized' | 'retry'> {
  const documentId = ref.documentId.trim()
  const taskId = ref.taskId.trim()
  if (!documentId || !taskId) return 'drop'
  const controller =
    typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = controller
    ? setTimeout(() => controller.abort(), VERIFY_DUE_TIMEOUT_MS)
    : null
  const payload: Record<string, string | number> = {
    document_id: documentId,
    task_id: taskId,
    completed_at_ms: Number.isFinite(ref.completedAtMs)
      ? ref.completedAtMs
      : Date.now(),
  }
  if (ref.occurrenceKey?.trim()) {
    payload.occurrence_key = ref.occurrenceKey.trim()
  }
  try {
    const response = await fetch('/api/push/complete-recurring', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller?.signal,
    })
    if (response.ok) return 'synced'
    if (response.status === 401) {
      try {
        const parsed = (await response.json()) as {
          planrs_error?: boolean
          code?: string
        }
        if (
          parsed?.planrs_error === true &&
          (parsed.code === 'SESSION_EXPIRED' ||
            parsed.code === 'UNAUTHENTICATED')
        ) {
          return 'unauthorized'
        }
      } catch {}
    }
    if (
      response.status === 400 ||
      response.status === 403 ||
      response.status === 404
    ) {
      try {
        const parsed = (await response.json()) as {
          planrs_error?: boolean
          code?: string
        }
        if (parsed?.planrs_error === true && typeof parsed.code === 'string') {
          return 'drop'
        }
      } catch {}
    }
    return 'retry'
  } catch {
    return 'retry'
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

export async function showMobileNotification(
  input: MobileNotificationInput,
  onClickFallback?: (url: string, id: string | null, tag: string | null) => void,
): Promise<boolean> {
  if (isAndroidNative()) {
    if (pushState.permission !== 'granted') return false
    const tag = input.tag.trim()
    if (tag) {
      if (inMemoryNotifiedTags.has(tag) || inFlightNotifiedTags.has(tag)) {
        return false
      }
      inFlightNotifiedTags.add(tag)
    }
    try {
      if (tag) {
        const storedTags = await readNotifiedTags()
        if (storedTags[tag]) {
          inMemoryNotifiedTags.add(tag)
          return false
        }
      }
      const occurrenceKey =
        input.kind === RECURRING_TASK_DUE_KIND
          ? resolveOccurrenceKey(input.occurrenceKey, tag)
          : null
      const shown = await showAndroidNotification({
        title: input.title,
        body: input.body,
        tag: tag || `planrs:${Date.now()}`,
        url: input.url,
        id: input.id ?? null,
        kind: input.kind ?? 'automation',
        documentId: input.documentId ?? null,
        blockId: input.blockId ?? null,
        occurrenceKey,
        createdAt: input.createdAt ?? null,
      })
      if (shown && tag) {
        inMemoryNotifiedTags.add(tag)
        await markTagNotified(tag)
      }
      return shown
    } finally {
      if (tag) inFlightNotifiedTags.delete(tag)
    }
  }
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    return false
  }
  const tag = input.tag.trim()
  if (tag) {
    if (inMemoryNotifiedTags.has(tag) || inFlightNotifiedTags.has(tag)) {
      return false
    }
    inFlightNotifiedTags.add(tag)
  }
  try {
    if (tag) {
      const storedTags = await readNotifiedTags()
      if (storedTags[tag]) {
        inMemoryNotifiedTags.add(tag)
        return false
      }
    }
    const registration = await getActiveRegistration()
    if (
      tag &&
      registration &&
      typeof registration.getNotifications === 'function'
    ) {
      try {
        const displayed = await registration.getNotifications({ tag })
        const alreadyDisplayed = displayed.some((item) => {
          const dataTag =
            item.data && typeof item.data === 'object'
              ? (item.data as { tag?: unknown }).tag
              : null
          return item.tag === tag || dataTag === tag
        })
        if (alreadyDisplayed) {
          inMemoryNotifiedTags.add(tag)
          await markTagNotified(tag)
          return false
        }
      } catch {}
    }
    if (registration && typeof registration.showNotification === 'function') {
      const kind = input.kind ?? 'automation'
      const occurrenceKey =
        kind === RECURRING_TASK_DUE_KIND
          ? resolveOccurrenceKey(input.occurrenceKey, tag)
          : null
      const actions = buildTaskReminderActions(
        kind,
        input.documentId,
        input.blockId,
      )
      const options: NotificationOptions & {
        renotify?: boolean
        actions?: Array<{ action: string; title: string }>
      } = {
        body: input.body,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        tag: tag || undefined,
        renotify: false,
        ...(actions ? { actions } : {}),
        data: {
          url: input.url,
          id: input.id ?? null,
          tag: tag || null,
          kind,
          document_id: input.documentId ?? null,
          block_id: input.blockId ?? null,
          ...(occurrenceKey ? { occurrence_key: occurrenceKey } : {}),
          created_at: input.createdAt ?? null,
        },
      }
      await registration.showNotification(input.title, options)
    } else {
      const notif = new Notification(input.title, {
        body: input.body,
        icon: '/icon-192.png',
        tag: tag || undefined,
      })
      notif.onclick = () => {
        if (typeof window !== 'undefined' && typeof window.focus === 'function') {
          window.focus()
        }
        onClickFallback?.(input.url, input.id ?? null, tag || null)
        notif.close()
      }
    }
    if (tag) {
      inMemoryNotifiedTags.add(tag)
      await markTagNotified(tag)
    }
    return true
  } catch {
    return false
  } finally {
    if (tag) {
      inFlightNotifiedTags.delete(tag)
    }
  }
}

export async function dismissDisplayedNotifications(
  matcher: (entry: {
    id: string | null
    tag: string | null
    createdAt: string | null
    kind: string | null
  }) => boolean,
): Promise<void> {
  if (isAndroidNative()) {
    if (
      matcher({
        id: null,
        tag: null,
        createdAt: null,
        kind: null,
      })
    ) {
      await dismissAndroidNotifications({ all: true })
    }
    return
  }
  const registration = await getActiveRegistration()
  if (!registration || typeof registration.getNotifications !== 'function') {
    return
  }
  try {
    const displayed = await registration.getNotifications()
    for (const item of displayed) {
      const data =
        item.data && typeof item.data === 'object'
          ? (item.data as {
              id?: unknown
              tag?: unknown
              created_at?: unknown
              kind?: unknown
            })
          : null
      const id =
        typeof data?.id === 'string' && data.id.trim() !== ''
          ? data.id.trim()
          : null
      const tag =
        typeof data?.tag === 'string' && data.tag.trim() !== ''
          ? data.tag.trim()
          : typeof item.tag === 'string' && item.tag.trim() !== ''
            ? item.tag.trim()
            : null
      const createdAt =
        typeof data?.created_at === 'string' && data.created_at.trim() !== ''
          ? data.created_at.trim()
          : null
      const kind =
        typeof data?.kind === 'string' && data.kind.trim() !== ''
          ? data.kind.trim()
          : null
      if (matcher({ id, tag, createdAt, kind })) {
        item.close()
      }
    }
  } catch {}
}

export function installServiceWorkerNotificationBridge(
  onOpenUrl: (url: string, notificationId: string | null, tag: string | null) => void,
  onPushReceived?: () => void,
  onDismissed?: (notificationId: string | null, tag: string | null) => void,
): () => void {
  if (isAndroidNative()) {
    const stopOpen = listenAndroidEvent<AndroidNotificationOpenPayload>(
      'notificationOpen',
      (payload) => {
        if (!payload?.url) return
        onOpenUrl(payload.url, payload.id ?? null, payload.tag ?? null)
      },
    )
    const stopPush = listenAndroidEvent<AndroidPushReceivedPayload>(
      'pushReceived',
      (payload) => {
        const pushTag =
          typeof payload?.tag === 'string' ? payload.tag.trim() : ''
        if (pushTag) {
          inMemoryNotifiedTags.add(pushTag)
        }
        onPushReceived?.()
      },
    )
    const stopDismissed = listenAndroidEvent<AndroidNotificationDismissedPayload>(
      'notificationDismissed',
      (payload) => {
        const id =
          typeof payload?.id === 'string' && payload.id.trim() !== ''
            ? payload.id.trim()
            : null
        const tag =
          typeof payload?.tag === 'string' && payload.tag.trim() !== ''
            ? payload.tag.trim()
            : null
        if (tag) {
          inMemoryNotifiedTags.add(tag)
        }
        onDismissed?.(id, tag)
      },
    )
    void consumePendingAndroidNotificationOpen().then((pending) => {
      if (pending?.url) {
        onOpenUrl(pending.url, pending.id ?? null, pending.tag ?? null)
      }
    })
    return () => {
      stopOpen()
      stopPush()
      stopDismissed()
    }
  }
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return () => {}
  }
  const listener = (event: MessageEvent) => {
    const data = event.data as
      | {
          type?: string
          url?: unknown
          id?: unknown
          tag?: unknown
          notification?: { tag?: unknown }
        }
      | undefined
    if (!data || typeof data !== 'object') return
    if (data.type === 'OPEN_NOTIFICATION' && typeof data.url === 'string') {
      onOpenUrl(
        data.url,
        typeof data.id === 'string' && data.id.trim() !== '' ? data.id : null,
        typeof data.tag === 'string' && data.tag.trim() !== ''
          ? data.tag
          : null,
      )
    } else if (data.type === 'PUSH_RECEIVED') {
      const pushTag =
        typeof data.notification?.tag === 'string'
          ? data.notification.tag.trim()
          : ''
      if (pushTag) {
        inMemoryNotifiedTags.add(pushTag)
      }
      onPushReceived?.()
    } else if (
      data.type === 'NOTIFICATION_DISMISSED' ||
      data.type === 'NOTIFICATION_TASK_COMPLETED'
    ) {
      const id =
        typeof data.id === 'string' && data.id.trim() !== ''
          ? data.id.trim()
          : null
      const tag =
        typeof data.tag === 'string' && data.tag.trim() !== ''
          ? data.tag.trim()
          : null
      if (tag) {
        inMemoryNotifiedTags.add(tag)
      }
      onDismissed?.(id, tag)
    }
  }
  navigator.serviceWorker.addEventListener('message', listener)
  return () => {
    navigator.serviceWorker.removeEventListener('message', listener)
  }
}

export function resetPushStateForTests(): void {
  inMemoryNotifiedTags.clear()
  inFlightNotifiedTags.clear()
  cachedVapidPublicKey = null
  promptSeenThisSession = false
  inFlightSync = null
  pushState.supported = false
  pushState.permission = 'unsupported'
  pushState.serverEnabled = null
  pushState.subscribed = false
  pushState.busy = false
  pushState.testBusy = false
  pushState.error = ''
  pushState.notice = ''
  pushState.iosRequiresInstall = false
  pushState.firstOpenPromptVisible = false
  void cachedVapidPublicKey
}
