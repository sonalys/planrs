import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearPushMetaDb,
  readNotifiedTags,
  writeRecurringSchedule,
} from './pushMetaDb'
import {
  cleanupPushOnSignOut,
  disablePushNotifications,
  dismissFirstOpenPushPrompt,
  enablePushNotifications,
  fetchUserRecurringTasks,
  installServiceWorkerNotificationBridge,
  markPushNotificationReadOnServer,
  PUSH_PROMPT_SEEN_KEY,
  pushState,
  resetPushStateForTests,
  sendTestPushNotification,
  showMobileNotification,
  syncExistingPushSubscription,
  syncPeriodicRecurringCheck,
} from './pushNotifications.svelte'

const originalFetch = globalThis.fetch
const originalNotification = globalThis.Notification
const originalPushManager = (window as unknown as Record<string, unknown>)
  .PushManager
const originalServiceWorker = Object.getOwnPropertyDescriptor(
  navigator,
  'serviceWorker',
)

function installMockPushBrowser(options: {
  permission?: NotificationPermission
  requestResult?: NotificationPermission
} = {}) {
  let currentPermission: NotificationPermission = options.permission ?? 'default'
  const showNotification = vi.fn(async () => {})
  const unsubscribe = vi.fn(async () => true)
  const periodicRegister = vi.fn(async () => {})
  const periodicUnregister = vi.fn(async () => {})
  let activeSub: PushSubscription | null = null

  const subscribe = vi.fn(async () => {
    activeSub = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub-1',
      toJSON: () => ({
        endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub-1',
        keys: {
          p256dh: 'B'.repeat(87),
          auth: 'A'.repeat(22),
        },
      }),
      getKey: () => null,
      unsubscribe,
    } as unknown as PushSubscription
    return activeSub
  })

  const registration = {
    showNotification,
    pushManager: {
      getSubscription: vi.fn(async () => activeSub),
      subscribe,
    },
    periodicSync: {
      register: periodicRegister,
      unregister: periodicUnregister,
    },
  }

  const swListeners = new Set<(event: MessageEvent) => void>()
  const serviceWorker = {
    getRegistration: vi.fn(async () => registration),
    ready: Promise.resolve(registration),
    addEventListener: vi.fn((type: string, cb: (event: MessageEvent) => void) => {
      if (type === 'message') swListeners.add(cb)
    }),
    removeEventListener: vi.fn(
      (type: string, cb: (event: MessageEvent) => void) => {
        if (type === 'message') swListeners.delete(cb)
      },
    ),
  }

  const FakeNotification = Object.assign(
    vi.fn(function FakeNotificationImpl() {}),
    {
      requestPermission: vi.fn(async () => {
        currentPermission = options.requestResult ?? 'granted'
        return currentPermission
      }),
    },
  )
  Object.defineProperty(FakeNotification, 'permission', {
    configurable: true,
    get: () => currentPermission,
  })

  Object.defineProperty(globalThis, 'Notification', {
    configurable: true,
    value: FakeNotification,
  })
  Object.defineProperty(window, 'PushManager', {
    configurable: true,
    value: function PushManager() {},
  })
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: serviceWorker,
  })

  return {
    requestPermission: FakeNotification.requestPermission,
    showNotification,
    subscribe,
    unsubscribe,
    periodicRegister,
    periodicUnregister,
    emitSwMessage(data: unknown) {
      for (const listener of swListeners) {
        listener({ data } as MessageEvent)
      }
    },
  }
}

beforeEach(async () => {
  resetPushStateForTests()
  await clearPushMetaDb()
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  Object.defineProperty(globalThis, 'Notification', {
    configurable: true,
    value: originalNotification,
  })
  if (originalPushManager !== undefined) {
    Object.defineProperty(window, 'PushManager', {
      configurable: true,
      value: originalPushManager,
    })
  } else {
    Reflect.deleteProperty(window, 'PushManager')
  }
  if (originalServiceWorker) {
    Object.defineProperty(navigator, 'serviceWorker', originalServiceWorker)
  } else {
    Reflect.deleteProperty(navigator, 'serviceWorker')
  }
  resetPushStateForTests()
  await clearPushMetaDb()
})

describe('pushNotifications', () => {
  it('enables, disables, and cleans up push subscriptions while sizing periodicSync to known due dates', async () => {
    const browser = installMockPushBrowser({
      permission: 'default',
      requestResult: 'granted',
    })
    const vapidPublicKey = btoa(String.fromCharCode(...new Uint8Array(65).fill(4)))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '')

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === '/api/push/config') {
        return new Response(
          JSON.stringify({ enabled: true, vapid_public_key: vapidPublicKey }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url === '/api/push/subscriptions' && init?.method === 'POST') {
        return new Response(null, { status: 204 })
      }
      if (url === '/api/push/subscriptions' && init?.method === 'DELETE') {
        return new Response(null, { status: 204 })
      }
      return new Response(null, { status: 404 })
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const nowMs = Date.now()
    await writeRecurringSchedule({
      userId: 'user-1',
      updatedAt: nowMs,
      items: [
        {
          docId: 'doc-1',
          taskId: 'task-1',
          title: 'Water plants',
          dueAtMs: nowMs + 3 * 60 * 60 * 1000,
          occurrenceKey: 'count:1@123',
          dedupKey: 'recurring:doc-1:Task due: Water plants:count:1@123',
          url: '/#/p/doc-1/b/task-1',
        },
      ],
    })

    expect(await enablePushNotifications()).toBe(true)
    expect(pushState.subscribed).toBe(true)
    expect(browser.subscribe).toHaveBeenCalledOnce()
    expect(browser.periodicRegister).toHaveBeenCalledWith(
      'planrs-recurring-check',
      expect.objectContaining({
        minInterval: expect.any(Number),
      }),
    )

    pushState.subscribed = false
    await syncPeriodicRecurringCheck(null)
    expect(browser.periodicUnregister).toHaveBeenCalledWith(
      'planrs-recurring-check',
    )

    await disablePushNotifications()
    expect(pushState.subscribed).toBe(false)
    expect(browser.unsubscribe).toHaveBeenCalledOnce()

    expect(await enablePushNotifications()).toBe(true)
    await cleanupPushOnSignOut()
    expect(pushState.subscribed).toBe(false)
  })

  it('deduplicates mobile OS notifications by tag and bridges SW notification click events', async () => {
    const browser = installMockPushBrowser({ permission: 'granted' })
    const input = {
      title: 'Task due: Water plants',
      body: 'Water plants is due.',
      tag: 'recurring:doc-1:Task due: Water plants:count:1@1000',
      url: '/#/p/doc-1/b/task-1',
      id: 'notif-1',
      kind: 'recurring_task_due',
    }

    expect(await showMobileNotification(input)).toBe(true)
    expect(await showMobileNotification(input)).toBe(false)
    expect(browser.showNotification).toHaveBeenCalledOnce()
    const tags = await readNotifiedTags()
    expect(tags[input.tag]).toBeTypeOf('number')

    const onOpen = vi.fn()
    const onPush = vi.fn()
    const stop = installServiceWorkerNotificationBridge(onOpen, onPush)
    browser.emitSwMessage({
      type: 'OPEN_NOTIFICATION',
      url: '/#/p/doc-1/b/task-1',
      id: 'notif-1',
      tag: input.tag,
    })
    browser.emitSwMessage({ type: 'PUSH_RECEIVED' })
    expect(onOpen).toHaveBeenCalledWith(
      '/#/p/doc-1/b/task-1',
      'notif-1',
      input.tag,
    )
    expect(onPush).toHaveBeenCalledOnce()
    stop()
  })

  it('classifies recurring-tasks responses into ok, unauthorized, and unreachable', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          checked_at_ms: 5000,
          tasks: [
            {
              document_id: 'doc-1',
              document_title: 'Chores',
              task_id: 'task-1',
              title: 'A',
              status: 'overdue',
              due: true,
              due_at_ms: 4000,
              occurrence_key: 'count:1@4000',
              dedup_key: 'recurring:doc-1:Task due: A:count:1@4000',
              completed_count: 0,
              last_completion_id: null,
              notification_title: 'Task due: A',
              notification_body: 'A is due.',
              url: '/#/p/doc-1/b/task-1',
            },
          ],
          unread_notifications: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch

    const ok = await fetchUserRecurringTasks()
    expect(ok.status).toBe('ok')
    if (ok.status === 'ok') {
      expect(ok.tasks[0]?.due).toBe(true)
      expect(ok.tasks[0]?.document_title).toBe('Chores')
    }

    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          planrs_error: true,
          code: 'UNAUTHENTICATED',
          error: 'Authentication required',
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch
    expect(await fetchUserRecurringTasks()).toEqual({ status: 'unauthorized' })

    globalThis.fetch = vi.fn(async () =>
      new Response('<!doctype html><html><body>Proxy Auth</body></html>', {
        status: 401,
        headers: { 'Content-Type': 'text/html' },
      }),
    ) as unknown as typeof fetch
    expect(await fetchUserRecurringTasks()).toEqual({ status: 'unreachable' })

    globalThis.fetch = vi.fn(async () =>
      new Response(null, { status: 403 }),
    ) as unknown as typeof fetch
    expect(await fetchUserRecurringTasks()).toEqual({ status: 'unreachable' })

    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('offline')
    }) as unknown as typeof fetch
    expect(await fetchUserRecurringTasks()).toEqual({ status: 'unreachable' })
  })

  it('shows the first-open notification prompt automatically once and requests permission synchronously before network calls', async () => {
    localStorage.removeItem(PUSH_PROMPT_SEEN_KEY)
    const callOrder: string[] = []
    const browser = installMockPushBrowser({
      permission: 'default',
      requestResult: 'granted',
    })
    const originalRequest = browser.requestPermission.getMockImplementation()
    browser.requestPermission.mockImplementation(async () => {
      callOrder.push('requestPermission')
      return originalRequest ? originalRequest() : 'granted'
    })
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      callOrder.push(`fetch:${url}`)
      if (url === '/api/push/config') {
        return new Response(
          JSON.stringify({
            enabled: true,
            vapid_public_key: 'B'.repeat(87),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(null, { status: 204 })
    }) as unknown as typeof fetch

    await syncExistingPushSubscription()
    expect(pushState.firstOpenPromptVisible).toBe(true)
    expect(localStorage.getItem(PUSH_PROMPT_SEEN_KEY)).toBe('1')

    dismissFirstOpenPushPrompt()
    expect(pushState.firstOpenPromptVisible).toBe(false)

    resetPushStateForTests()
    await syncExistingPushSubscription()
    expect(pushState.firstOpenPromptVisible).toBe(false)

    callOrder.length = 0
    localStorage.removeItem(PUSH_PROMPT_SEEN_KEY)
    resetPushStateForTests()
    await syncExistingPushSubscription()
    expect(pushState.firstOpenPromptVisible).toBe(true)

    callOrder.length = 0
    const enabled = await enablePushNotifications()
    expect(enabled).toBe(true)
    expect(pushState.firstOpenPromptVisible).toBe(false)
    expect(callOrder[0]).toBe('requestPermission')
    expect(callOrder[1]).toBe('fetch:/api/push/config')

    localStorage.removeItem(PUSH_PROMPT_SEEN_KEY)
  })

  it('waits for an active service worker when getRegistration returns an installing worker and rotates stale VAPID subscriptions', async () => {
    const oldKeyBytes = new Uint8Array(65).fill(1)
    const newKeyBytes = new Uint8Array(65).fill(2)
    const newVapidKey = btoa(String.fromCharCode(...newKeyBytes))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '')

    const oldUnsubscribe = vi.fn(async () => true)
    let currentSub: PushSubscription | null = {
      endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/stale',
      options: { applicationServerKey: oldKeyBytes.buffer },
      toJSON: () => ({
        endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/stale',
        keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) },
      }),
      getKey: () => null,
      unsubscribe: oldUnsubscribe,
    } as unknown as PushSubscription

    const subscribe = vi.fn(async () => {
      currentSub = {
        endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/fresh',
        options: { applicationServerKey: newKeyBytes.buffer },
        toJSON: () => ({
          endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/fresh',
          keys: { p256dh: 'C'.repeat(87), auth: 'D'.repeat(22) },
        }),
        getKey: () => null,
        unsubscribe: vi.fn(async () => true),
      } as unknown as PushSubscription
      return currentSub
    })

    const installingReg = {
      active: null,
      installing: { state: 'installing' },
      waiting: null,
      pushManager: {
        getSubscription: vi.fn(async () => currentSub),
        subscribe: vi.fn(async () => {
          throw new DOMException('No active Service Worker', 'AbortError')
        }),
      },
    }
    const activeReg = {
      active: { state: 'activated' },
      installing: null,
      waiting: null,
      pushManager: {
        getSubscription: vi.fn(async () => currentSub),
        subscribe,
      },
    }

    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      value: Object.assign(vi.fn(), {
        permission: 'granted' as NotificationPermission,
        requestPermission: vi.fn(async () => 'granted' as NotificationPermission),
      }),
    })
    Object.defineProperty(window, 'PushManager', {
      configurable: true,
      value: function PushManager() {},
    })
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistration: vi.fn(async () => installingReg),
        ready: Promise.resolve(activeReg),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    })

    const deletedEndpoints: string[] = []
    const postedEndpoints: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/push/config') {
        return new Response(
          JSON.stringify({ enabled: true, vapid_public_key: newVapidKey }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url === '/api/push/subscriptions' && init?.method === 'DELETE') {
        const parsed = JSON.parse(String(init.body)) as { endpoint: string }
        deletedEndpoints.push(parsed.endpoint)
        return new Response(null, { status: 204 })
      }
      if (url === '/api/push/subscriptions' && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body)) as { endpoint: string }
        postedEndpoints.push(parsed.endpoint)
        return new Response(null, { status: 204 })
      }
      if (url === '/api/push/test' && init?.method === 'POST') {
        return new Response(
          JSON.stringify({ delivered: 1, gone: 0, failed: 0, detail: null }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch

    await syncExistingPushSubscription()
    expect(pushState.subscribed).toBe(true)
    expect(installingReg.pushManager.subscribe).not.toHaveBeenCalled()
    expect(oldUnsubscribe).toHaveBeenCalledOnce()
    expect(subscribe).toHaveBeenCalledOnce()
    expect(deletedEndpoints).toEqual([
      'https://updates.push.services.mozilla.com/wpush/v2/stale',
    ])
    expect(postedEndpoints).toEqual([
      'https://updates.push.services.mozilla.com/wpush/v2/fresh',
    ])

    expect(await sendTestPushNotification()).toBe(true)
    expect(pushState.notice).toContain('Test notification sent')
    expect(pushState.error).toBe('')

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/push/subscriptions') {
        return new Response(null, { status: 204 })
      }
      if (url === '/api/push/test') {
        return new Response(
          JSON.stringify({
            delivered: 0,
            gone: 0,
            failed: 1,
            detail: 'Push service rejected delivery (HTTP 401): Bad JWT',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch

    expect(await sendTestPushNotification()).toBe(false)
    expect(pushState.error).toContain('HTTP 401')
  })

  it('surfaces service worker registration errors, fails fast on redundant installs, and nudges waiting workers', async () => {
    const vapidKey = 'B'.repeat(87)
    const mockConfigFetch = () => {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === '/api/push/config') {
          return new Response(
            JSON.stringify({ enabled: true, vapid_public_key: vapidKey }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url === '/api/push/subscriptions') {
          return new Response(null, { status: 204 })
        }
        return new Response(null, { status: 404 })
      }) as unknown as typeof fetch
    }

    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      value: Object.assign(vi.fn(), {
        permission: 'granted' as NotificationPermission,
        requestPermission: vi.fn(async () => 'granted' as NotificationPermission),
      }),
    })
    Object.defineProperty(window, 'PushManager', {
      configurable: true,
      value: function PushManager() {},
    })

    mockConfigFetch()
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistration: vi.fn(async () => undefined),
        register: vi.fn(async () => {
          throw new DOMException('The operation is insecure.', 'SecurityError')
        }),
        ready: new Promise(() => {}),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    })
    expect(await enablePushNotifications()).toBe(false)
    expect(pushState.error).toContain('SecurityError')
    expect(pushState.error).toContain('insecure')

    const stateListeners = new Set<() => void>()
    const failingWorker = {
      state: 'installing',
      addEventListener: vi.fn((type: string, cb: () => void) => {
        if (type === 'statechange') stateListeners.add(cb)
      }),
      removeEventListener: vi.fn((type: string, cb: () => void) => {
        if (type === 'statechange') stateListeners.delete(cb)
      }),
    }
    const failingReg = {
      active: null,
      waiting: null,
      installing: failingWorker,
      pushManager: {
        getSubscription: vi.fn(async () => null),
        subscribe: vi.fn(),
      },
    }
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistration: vi.fn(async () => failingReg),
        register: vi.fn(async () => failingReg),
        ready: new Promise(() => {}),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    })
    const enablePromise = enablePushNotifications()
    await new Promise((resolve) => setTimeout(resolve, 10))
    failingWorker.state = 'redundant'
    for (const cb of stateListeners) cb()
    expect(await enablePromise).toBe(false)
    expect(pushState.error).toContain('Service worker installation failed')

    const postMessage = vi.fn()
    const waitingListeners = new Set<() => void>()
    const waitingWorker = {
      state: 'installed',
      postMessage,
      addEventListener: vi.fn((type: string, cb: () => void) => {
        if (type === 'statechange') waitingListeners.add(cb)
      }),
      removeEventListener: vi.fn((type: string, cb: () => void) => {
        if (type === 'statechange') waitingListeners.delete(cb)
      }),
    }
    const subscribe = vi.fn(
      async () =>
        ({
          endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/ok',
          toJSON: () => ({
            endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/ok',
            keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) },
          }),
          getKey: () => null,
          unsubscribe: vi.fn(async () => true),
        }) as unknown as PushSubscription,
    )
    const waitingReg: {
      active: unknown
      waiting: unknown
      installing: unknown
      pushManager: {
        getSubscription: ReturnType<typeof vi.fn>
        subscribe: ReturnType<typeof vi.fn>
      }
    } = {
      active: null,
      waiting: waitingWorker,
      installing: null,
      pushManager: {
        getSubscription: vi.fn(async () => null),
        subscribe,
      },
    }
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistration: vi.fn(async () => waitingReg),
        register: vi.fn(async () => waitingReg),
        ready: new Promise(() => {}),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    })
    const recoverPromise = enablePushNotifications()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' })
    waitingReg.active = waitingWorker
    waitingReg.waiting = null
    waitingWorker.state = 'activated'
    for (const cb of waitingListeners) cb()
    expect(await recoverPromise).toBe(true)
    expect(pushState.subscribed).toBe(true)
    expect(subscribe).toHaveBeenCalledOnce()
  })

  it('forwards fallback metadata to /api/push/read when provided', async () => {
    const calls: Array<{ url: string; body: string }> = []
    globalThis.fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), body: String(init?.body ?? '') })
        return new Response(null, { status: 204 })
      },
    ) as unknown as typeof fetch

    expect(
      await markPushNotificationReadOnServer(
        null,
        'recurring:doc-1:Task due: Pay bills:count:1@1000',
        {
          kind: 'recurring_task_due',
          title: 'Task due: Pay bills',
          body: 'Pay bills is due.',
          documentId: 'doc-1',
          blockId: 'task-1',
          createdAt: '2026-12-16T10:00:00.000Z',
        },
      ),
    ).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/push/read')
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      id: null,
      dedup_key: 'recurring:doc-1:Task due: Pay bills:count:1@1000',
      kind: 'recurring_task_due',
      title: 'Task due: Pay bills',
      body: 'Pay bills is due.',
      document_id: 'doc-1',
      block_id: 'task-1',
      created_at: '2026-12-16T10:00:00.000Z',
    })
  })

  it('prevents concurrent duplicate notifications, respects tray display, and remembers PUSH_RECEIVED tags', async () => {
    const browser = installMockPushBrowser({ permission: 'granted' })
    const concurrentInput = {
      title: 'Task due: Take vitamins',
      body: 'Take vitamins is due.',
      tag: 'recurring:doc-1:Task due: Take vitamins:count:1@2000',
      url: '/#/p/doc-1/b/task-1',
      id: 'notif-2',
      kind: 'recurring_task_due',
    }

    const [first, second] = await Promise.all([
      showMobileNotification(concurrentInput),
      showMobileNotification(concurrentInput),
    ])
    expect(first).toBe(true)
    expect(second).toBe(false)
    expect(browser.showNotification).toHaveBeenCalledOnce()
    expect(browser.showNotification).toHaveBeenCalledWith(
      'Task due: Take vitamins',
      expect.objectContaining({
        tag: concurrentInput.tag,
        renotify: false,
      }),
    )

    const trayTag = 'recurring:doc-1:Task due: Already in tray:count:1@3000'
    const getNotifications = vi.fn(async () => [{ tag: trayTag, data: { tag: trayTag } }])
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ...(navigator.serviceWorker as unknown as Record<string, unknown>),
        getRegistration: vi.fn(async () => ({
          active: { state: 'activated' },
          showNotification: browser.showNotification,
          getNotifications,
        })),
      },
    })
    expect(
      await showMobileNotification({
        ...concurrentInput,
        tag: trayTag,
      }),
    ).toBe(false)
    expect(getNotifications).toHaveBeenCalledWith({ tag: trayTag })
    expect(browser.showNotification).toHaveBeenCalledOnce()

    const pushTag = 'recurring:doc-1:Task due: Pushed by SW:count:1@4000'
    const stop = installServiceWorkerNotificationBridge(vi.fn(), vi.fn())
    browser.emitSwMessage({
      type: 'PUSH_RECEIVED',
      notification: { tag: pushTag },
    })
    expect(
      await showMobileNotification({
        ...concurrentInput,
        tag: pushTag,
      }),
    ).toBe(false)
    expect(browser.showNotification).toHaveBeenCalledOnce()
    stop()
  })

  it('resolves cleanupPushOnSignOut immediately without waiting when no service worker is active', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const getRegistration = vi.fn(async () => undefined)
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
          getRegistration,
          ready: new Promise(() => {}),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      })
      pushState.subscribed = true
      pushState.firstOpenPromptVisible = true
      pushState.error = 'stale'
      pushState.notice = 'stale'

      await cleanupPushOnSignOut()

      expect(getRegistration).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
      expect(pushState.subscribed).toBe(false)
      expect(pushState.firstOpenPromptVisible).toBe(false)
      expect(pushState.error).toBe('')
      expect(pushState.notice).toBe('')

      const getSubscription = vi.fn(async () => null)
      const pendingGetRegistration = vi.fn(async () => ({
        active: null,
        installing: { state: 'installing' },
        waiting: null,
        pushManager: { getSubscription },
      }))
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
          getRegistration: pendingGetRegistration,
          ready: new Promise(() => {}),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      })
      pushState.subscribed = true

      await cleanupPushOnSignOut()

      expect(pendingGetRegistration).toHaveBeenCalledOnce()
      expect(getSubscription).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      expect(pushState.subscribed).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
