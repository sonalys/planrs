import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/plugins', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/plugins')>()
  return {
    ...actual,
    pluginsApi: {
      ...actual.pluginsApi,
      installations: vi.fn(),
      indexes: vi.fn(),
      addIndex: vi.fn(),
      removeIndex: vi.fn(),
      store: vi.fn(),
      logs: vi.fn(),
      install: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      restartBackground: vi.fn(),
    },
  }
})
vi.mock('./pluginCatalog.svelte', () => ({ refreshPluginCatalog: vi.fn(async () => {}) }))

import {
  type Installation,
  type InstallRequest,
  type LogLine,
  PluginProblemsError,
  type StoreResponse,
  pluginsApi,
} from '@/lib/api/plugins'
import { connectionState } from '@/lib/app/core/connection.svelte'
import { dialogsState, runConfirm } from '@/lib/app/core/dialogs.svelte'
import { refreshPluginCatalog } from './pluginCatalog.svelte'
import {
  LOG_POLL_MS,
  MAX_PLUGIN_NAME_CHARS,
  PluginLogFeed,
  addIndex,
  backgroundStatusLabel,
  capabilityLabel,
  installPlugin,
  installationStatus,
  isSafeBundledIcon,
  loadPlugins,
  loadStore,
  pluginsState,
  removeIndex,
  removeInstallation,
  renameInstallation,
  requestedDestinations,
  requestedLimits,
  restartBackground,
  saveInstallation,
  setEnabled,
  settingsPayload,
  validatePluginName,
} from './plugins.svelte'

/*
 * Requirements: an installation's state reads as on, turned off by an
 * administrator, or failed to load with its step, reason, and time
 * (FR-PLUGIN-023); its log shows the newest page, earlier pages on request,
 * and new lines every 3 seconds while it is open and the document visible
 * (FR-PLUGIN-064); the install form starts from the manifest's request,
 * capped at the server's maxima (FR-PLUGIN-016).
 */

const logs = vi.mocked(pluginsApi.logs)

function line(id: number, level = 'info'): LogLine {
  return { id, at: '2026-12-04T10:00:00Z', level, source: 'plugin', message: `line ${id}` }
}

function lines(from: number, to: number): LogLine[] {
  return Array.from({ length: to - from + 1 }, (_, index) => line(from + index))
}

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('the log feed', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    logs.mockReset()
    setVisibility('visible')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // FR-PLUGIN-064
  it('shows the newest page, then asks for the lines after the last one every 3 s', async () => {
    logs.mockResolvedValueOnce(lines(1, 3))
    const feed = new PluginLogFeed('inst')
    await feed.start()
    expect(logs).toHaveBeenLastCalledWith('inst', { limit: 200 })
    expect(feed.lines.map((entry) => entry.id)).toEqual([1, 2, 3])
    expect(feed.hasEarlier).toBe(false)

    logs.mockResolvedValueOnce([line(4), line(5)])
    await vi.advanceTimersByTimeAsync(LOG_POLL_MS)
    expect(logs).toHaveBeenLastCalledWith('inst', { after: 3, limit: 200 })
    expect(feed.lines.map((entry) => entry.id)).toEqual([1, 2, 3, 4, 5])
    expect(feed.added).toBe(2)

    logs.mockResolvedValueOnce([])
    await vi.advanceTimersByTimeAsync(LOG_POLL_MS)
    expect(logs).toHaveBeenLastCalledWith('inst', { after: 5, limit: 200 })
    feed.stop()
  })

  // FR-PLUGIN-064
  it('loads earlier lines before the first one shown', async () => {
    logs.mockResolvedValueOnce(lines(201, 400))
    const feed = new PluginLogFeed('inst')
    await feed.start()
    expect(feed.hasEarlier).toBe(true)
    logs.mockResolvedValueOnce(lines(150, 200))
    await feed.loadEarlier()
    expect(logs).toHaveBeenLastCalledWith('inst', { before: 201, limit: 200 })
    expect(feed.lines[0].id).toBe(150)
    expect(feed.lines).toHaveLength(251)
    expect(feed.hasEarlier).toBe(false)
    feed.stop()
  })

  // FR-PLUGIN-064
  it('filters by level, reading the newest page again', async () => {
    logs.mockResolvedValue([])
    const feed = new PluginLogFeed('inst')
    await feed.start()
    logs.mockResolvedValueOnce([line(9, 'error')])
    await feed.setLevel('error')
    expect(logs).toHaveBeenLastCalledWith('inst', { limit: 200, level: 'error' })
    expect(feed.lines.map((entry) => entry.id)).toEqual([9])
    feed.stop()
  })

  // efficient-background-processing: nothing is asked of a hidden document.
  it('does not poll while the document is hidden, and catches up when it is shown', async () => {
    logs.mockResolvedValue([])
    const feed = new PluginLogFeed('inst')
    await feed.start()
    expect(logs).toHaveBeenCalledTimes(1)

    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(LOG_POLL_MS * 5)
    expect(logs).toHaveBeenCalledTimes(1)

    setVisibility('visible')
    await vi.advanceTimersByTimeAsync(0)
    expect(logs).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(LOG_POLL_MS)
    expect(logs).toHaveBeenCalledTimes(3)
    feed.stop()
  })

  it('stops polling once stopped', async () => {
    logs.mockResolvedValue([])
    const feed = new PluginLogFeed('inst')
    await feed.start()
    feed.stop()
    await vi.advanceTimersByTimeAsync(LOG_POLL_MS * 3)
    setVisibility('visible')
    await vi.advanceTimersByTimeAsync(LOG_POLL_MS)
    expect(logs).toHaveBeenCalledTimes(1)
  })
})

describe('installation state and the install form', () => {
  const base = {
    enabled: true,
    disabled_reason: null,
    load_error: null,
  } as unknown as Installation

  // FR-PLUGIN-023
  it('reads on, turned off by an administrator, and failed to load', () => {
    expect(installationStatus(base)).toEqual({ kind: 'on' })
    expect(installationStatus({ ...base, enabled: false, disabled_reason: 'admin' })).toEqual({
      kind: 'off',
    })
    expect(
      installationStatus({
        ...base,
        enabled: false,
        disabled_reason: 'load_failed',
        load_error: { step: 'compile', message: 'bad magic', at: '2026-12-04T10:00:00Z' },
      }),
    ).toEqual({ kind: 'failed', step: 'compile', message: 'bad magic', at: '2026-12-04T10:00:00Z' })
  })

  // FR-PLUGIN-016, FR-PLUGIN-092, FR-PLUGIN-103
  it('starts the limits from the request, capped at the maxima', () => {
    expect(
      requestedLimits({
        memory_mib: 512,
        call_timeout_ms: 5000,
        request_timeout_ms: 90_000,
        requests_per_call: 99,
      }),
    ).toEqual({
      memory_mib: 256,
      call_timeout_ms: 5000,
      request_timeout_ms: 30_000,
      requests_per_call: 32,
      storage_bytes: 64 * 1024,
      background_allowed: false,
      background_requests_per_minute: 30,
      background_events_per_minute: 30,
    })
    expect(
      requestedLimits({
        background: {
          summary: 'Monitors HTTP endpoints.',
          requests_per_minute: 500,
          events_per_minute: 12,
        },
      }),
    ).toEqual({
      memory_mib: 32,
      call_timeout_ms: 10_000,
      request_timeout_ms: 5_000,
      requests_per_call: 4,
      storage_bytes: 64 * 1024,
      background_allowed: true,
      background_requests_per_minute: 300,
      background_events_per_minute: 12,
    })
  })

  // FR-PLUGIN-016
  it('reads each requested destination, a link setting by its value', () => {
    const manifest = {
      plugin: { id: 'x', name: 'X', version: '1', host: 'h' },
      config: [{ key: 'server', kind: 'link' as const, label: 'Server' }],
      sandbox: { network: [{ url: 'https://api.example.com:8443' }, { from_config: 'server' }] },
    }
    expect(requestedDestinations(manifest, {})).toEqual([
      {
        source: 'https://api.example.com:8443',
        grant: { scheme: 'https', host: 'api.example.com', port: 8443, allow_private: false },
      },
      { source: 'the origin of “Server”', grant: null },
    ])
    expect(requestedDestinations(manifest, { server: 'http://10.0.0.2/x' })[1].grant).toEqual({
      scheme: 'http',
      host: '10.0.0.2',
      port: null,
      allow_private: false,
    })
  })

  // FR-PLUGIN-048
  it('parses wildcard domain and subdomain URLs as network grants', () => {
    const manifest = {
      plugin: { id: 'x', name: 'X', version: '1', host: 'h' },
      config: [],
      sandbox: {
        network: [
          { url: 'https://*' },
          { url: 'https://*.example.com' },
          { url: 'http://*.internal.example:8080' },
        ],
      },
    }
    expect(requestedDestinations(manifest, {})).toEqual([
      {
        source: 'https://*',
        grant: { scheme: 'https', host: '*', port: null, allow_private: false },
      },
      {
        source: 'https://*.example.com',
        grant: { scheme: 'https', host: '*.example.com', port: null, allow_private: false },
      },
      {
        source: 'http://*.internal.example:8080',
        grant: { scheme: 'http', host: '*.internal.example', port: 8080, allow_private: false },
      },
    ])
  })

  // FR-PLUGIN-101, FR-PLUGIN-102
  it('validates human-readable installation display names', () => {
    expect(validatePluginName('Weather')).toBeNull()
    expect(validatePluginName('Office Weather (HQ) — Floor 3')).toBeNull()
    expect(validatePluginName('   ')).toMatch(/display name/i)
    expect(validatePluginName('a'.repeat(MAX_PLUGIN_NAME_CHARS + 1))).toMatch(/at most 80/i)
    expect(validatePluginName('Bad\nName')).toMatch(/control characters/i)
  })

  // FR-PLUGIN-030, FR-PLUGIN-031
  it('sends numbers as numbers, drops empty optional values, and never a secret', () => {
    const settings = [
      { key: 'units', kind: 'choice' as const, label: 'Units' },
      { key: 'minutes', kind: 'integer' as const, label: 'Minutes' },
      { key: 'note', kind: 'text' as const, label: 'Note' },
      { key: 'hosts', kind: 'texts' as const, label: 'Hosts' },
      { key: 'api_key', kind: 'secret' as const, label: 'Key' },
    ]
    expect(
      settingsPayload(settings, {
        units: 'metric',
        minutes: 10,
        note: '',
        hosts: [' a ', '', 'b'],
        api_key: 'leak',
      }),
    ).toEqual({ units: 'metric', minutes: 10, hosts: ['a', 'b'] })
  })
})

describe("the members' catalog after an administrator's change", () => {
  const refresh = vi.mocked(refreshPluginCatalog)
  const installation = {
    id: '0190f5c2-0000-7000-8000-000000000011',
    plugin_id: 'planrs-examples.weather',
    plugin_name: 'Weather',
    name: 'Weather',
    enabled: true,
    disabled_reason: null,
    load_error: null,
    storage: { used: 0, limit: 1024 },
  } as unknown as Installation
  const request = {
    index_id: 'idx',
    plugin_id: 'planrs-examples.weather',
    version: '1',
    name: 'Weather',
  } as InstallRequest

  beforeEach(() => {
    refresh.mockClear()
    pluginsState.installations = []
    pluginsState.updates = []
    pluginsState.store = null
    pluginsState.notice = ''
    vi.mocked(pluginsApi.install).mockReset()
    vi.mocked(pluginsApi.update).mockReset()
    vi.mocked(pluginsApi.remove).mockReset()
  })

  // FR-AUTO-134, FR-PLUGIN-070, FR-PLUGIN-102: this tab's catalog follows what was done in it.
  it('reads the catalog again once an install, a rename, a save, a switch, or a removal succeeds', async () => {
    vi.mocked(pluginsApi.install).mockResolvedValueOnce(installation)
    expect((await installPlugin(request)).ok).toBe(true)
    expect(refresh).toHaveBeenCalledTimes(1)

    vi.mocked(pluginsApi.update).mockResolvedValueOnce({
      ...installation,
      name: 'Office Weather',
    })
    const renamed = await renameInstallation(installation.id, '  Office Weather  ')
    expect(renamed.ok).toBe(true)
    expect(pluginsApi.update).toHaveBeenCalledWith(installation.id, { name: 'Office Weather' })
    expect(pluginsState.installations[0]?.name).toBe('Office Weather')
    expect(pluginsState.notice).toBe('Renamed plugin to Office Weather.')
    expect(refresh).toHaveBeenCalledTimes(2)

    vi.mocked(pluginsApi.update).mockResolvedValueOnce(installation)
    expect((await saveInstallation(installation.id, { settings: {} })).ok).toBe(true)
    expect(refresh).toHaveBeenCalledTimes(3)

    vi.mocked(pluginsApi.update).mockResolvedValueOnce({ ...installation, enabled: false })
    await setEnabled(installation, false)
    expect(refresh).toHaveBeenCalledTimes(4)

    vi.mocked(pluginsApi.remove).mockResolvedValueOnce(undefined)
    removeInstallation(installation)
    expect(dialogsState.confirmDialog).not.toBeNull()
    await runConfirm()
    expect(pluginsApi.remove).toHaveBeenCalledWith(installation.id)
    expect(refresh).toHaveBeenCalledTimes(5)
  })

  // FR-AUTO-134
  it('keeps the catalog when the server refuses the change', async () => {
    vi.mocked(pluginsApi.install).mockRejectedValueOnce(
      new PluginProblemsError([{ field: 'name', message: 'cannot be blank' }]),
    )
    expect((await installPlugin(request)).ok).toBe(false)
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('bundled icons and capabilities', () => {
  // FR-PLUGIN-081
  it('accepts only bundled base64 image data URIs and rejects external URLs', () => {
    expect(isSafeBundledIcon('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toBe(true)
    expect(isSafeBundledIcon('data:image/png;base64,iVBORw0KGgo=')).toBe(true)
    expect(isSafeBundledIcon('https://example.com/icon.png')).toBe(false)
    expect(isSafeBundledIcon('javascript:alert(1)')).toBe(false)
    expect(isSafeBundledIcon(null)).toBe(false)
  })

  // FR-PLUGIN-085, FR-PLUGIN-097
  it('formats known, background, trigger, and future capability labels cleanly', () => {
    expect(capabilityLabel('automations')).toBe('Automations')
    expect(capabilityLabel('background')).toBe('Background activity')
    expect(capabilityLabel('triggers')).toBe('Triggers')
    expect(capabilityLabel('grammar')).toBe('Grammar')
    expect(capabilityLabel('image-generation')).toBe('Image generation')
    expect(capabilityLabel('assistant')).toBe('Assistant')
    expect(capabilityLabel('custom-ocr-tool')).toBe('Custom Ocr Tool')
    expect(backgroundStatusLabel('running')).toBe('Running')
    expect(backgroundStatusLabel('not_granted')).toBe('Not granted')
    expect(backgroundStatusLabel('failed')).toBe('Failed')
  })

  // FR-PLUGIN-097
  it('calls restartBackground and updates the installation in state', async () => {
    const inst = {
      id: 'hc-1',
      plugin_name: 'Healthcheck',
      name: 'Healthcheck',
      enabled: true,
      disabled_reason: null,
      load_error: null,
      storage: { used: 0, limit: 1024 },
    } as unknown as Installation
    vi.mocked(pluginsApi.restartBackground).mockResolvedValueOnce(inst)
    await restartBackground(inst)
    expect(pluginsApi.restartBackground).toHaveBeenCalledWith('hc-1')
  })

  // FR-PLUGIN-105
  it('skips plugin and store fetches while offline and reports a plain connection message', async () => {
    vi.mocked(pluginsApi.installations).mockReset()
    vi.mocked(pluginsApi.indexes).mockReset()
    vi.mocked(pluginsApi.store).mockReset()
    const prevOnline = connectionState.networkOnline
    connectionState.networkOnline = false
    pluginsState.error = ''
    pluginsState.storeError = ''
    try {
      await loadPlugins()
      await loadStore()
      expect(pluginsApi.installations).not.toHaveBeenCalled()
      expect(pluginsApi.indexes).not.toHaveBeenCalled()
      expect(pluginsApi.store).not.toHaveBeenCalled()
      expect(pluginsState.error).toBe('Plugins need a connection.')
      expect(pluginsState.storeError).toBe('Plugins need a connection.')
    } finally {
      connectionState.networkOnline = prevOnline
      pluginsState.error = ''
      pluginsState.storeError = ''
    }
  })

  // FR-PLUGIN-005, FR-PLUGIN-106
  it('prunes removed store source from indexes, store, and updates immediately on removeIndex', async () => {
    vi.mocked(pluginsApi.removeIndex).mockResolvedValueOnce(undefined)
    vi.mocked(pluginsApi.store).mockImplementationOnce(() => new Promise(() => {}))
    pluginsState.indexes = [
      { id: 'idx-1', url: 'https://plugins.example.com/index.json', name: 'Examples', last_error: null },
    ]
    pluginsState.store = [
      {
        id: 'idx-1',
        url: 'https://plugins.example.com/index.json',
        name: 'Examples',
        error: null,
        plugins: [],
      },
    ]
    pluginsState.updates = [
      {
        installation_id: 'a',
        name: 'Weather',
        plugin_id: 'planrs-examples.weather',
        current_version: '0.1.0',
        latest_version: '0.2.0',
        index_id: 'idx-1',
        index_name: 'Examples',
        major_bump: false,
        host_changed: false,
        host_unsupported: false,
        key_mismatch: false,
      },
    ]

    try {
      removeIndex(pluginsState.indexes[0])
      expect(dialogsState.confirmDialog).not.toBeNull()
      await runConfirm()
      expect(pluginsApi.removeIndex).toHaveBeenCalledWith('idx-1')
      expect(pluginsState.indexes).toEqual([])
      expect(pluginsState.store).toEqual([])
      expect(pluginsState.updates).toEqual([])
    } finally {
      pluginsState.indexes = []
      pluginsState.store = null
      pluginsState.updates = []
      pluginsState.storeLoading = false
    }
  })

  // FR-PLUGIN-005, FR-PLUGIN-106: an earlier slow loadStore() resolving after removeIndex() or addIndex() must not overwrite newer state.
  it('ignores stale out-of-order loadStore responses after removing or adding a store source', async () => {
    const staleBeforeRemove: { resolve: (value: StoreResponse) => void } = { resolve: () => {} }
    const freshAfterRemove: { resolve: (value: StoreResponse) => void } = { resolve: () => {} }
    vi.mocked(pluginsApi.store)
      .mockReset()
      .mockImplementationOnce(
        () =>
          new Promise<StoreResponse>((resolve) => {
            staleBeforeRemove.resolve = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<StoreResponse>((resolve) => {
            freshAfterRemove.resolve = resolve
          }),
      )
    vi.mocked(pluginsApi.removeIndex).mockResolvedValueOnce(undefined)

    const removedIdx = {
      id: 'idx-1',
      url: 'https://plugins.example.com/index.json',
      name: 'Examples',
      last_error: null,
    }
    pluginsState.indexes = [removedIdx]
    pluginsState.store = [
      { id: 'idx-1', url: removedIdx.url, name: 'Examples', error: null, plugins: [] },
    ]
    pluginsState.updates = []

    try {
      const slowLoad = loadStore()
      expect(pluginsState.storeLoading).toBe(true)

      removeIndex(removedIdx)
      await runConfirm()
      expect(pluginsState.indexes).toEqual([])
      expect(pluginsState.store).toEqual([])

      // Even if the newer empty refresh resolves first and the older slow load finishes last,
      // the removed source never reappears and storeLoading stays accurate.
      freshAfterRemove.resolve({ indexes: [], updates: [] })
      await Promise.resolve()
      await Promise.resolve()
      expect(pluginsState.storeLoading).toBe(false)

      staleBeforeRemove.resolve({
        indexes: [{ id: 'idx-1', url: removedIdx.url, name: 'Examples', error: null, plugins: [] }],
        updates: [
          {
            installation_id: 'a',
            name: 'Weather',
            plugin_id: 'planrs-examples.weather',
            current_version: '0.1.0',
            latest_version: '0.2.0',
            index_id: 'idx-1',
            index_name: 'Examples',
            major_bump: false,
            host_changed: false,
            host_unsupported: false,
            key_mismatch: false,
          },
        ],
      })
      await slowLoad
      expect(pluginsState.store).toEqual([])
      expect(pluginsState.updates).toEqual([])
      expect(pluginsState.storeLoading).toBe(false)

      // Adding the first source from an empty store resets stale `[]` to `null` until the fresh load finishes.
      const freshAfterAdd: { resolve: (value: StoreResponse) => void } = { resolve: () => {} }
      vi.mocked(pluginsApi.addIndex).mockResolvedValueOnce(removedIdx)
      vi.mocked(pluginsApi.store).mockImplementationOnce(
        () =>
          new Promise<StoreResponse>((resolve) => {
            freshAfterAdd.resolve = resolve
          }),
      )
      expect(await addIndex(removedIdx.url)).toBeNull()
      expect(pluginsState.indexes).toEqual([removedIdx])
      expect(pluginsState.store).toBeNull()
      expect(pluginsState.storeLoading).toBe(true)

      freshAfterAdd.resolve({
        indexes: [{ id: 'idx-1', url: removedIdx.url, name: 'Examples', error: null, plugins: [] }],
        updates: [],
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(pluginsState.store).toHaveLength(1)
      expect(pluginsState.storeLoading).toBe(false)
    } finally {
      pluginsState.indexes = []
      pluginsState.store = null
      pluginsState.updates = []
      pluginsState.storeLoading = false
    }
  })

  // FR-PLUGIN-107: removeIndex invokes onRemoved only when deletion succeeds.
  it('invokes onRemoved callback on removeIndex success and skips it on failure', async () => {
    const idx = {
      id: 'idx-cb',
      url: 'https://plugins.example.com/index.json',
      name: 'Examples',
      last_error: null,
    }
    pluginsState.indexes = [idx]
    pluginsState.store = [{ id: 'idx-cb', url: idx.url, name: 'Examples', error: null, plugins: [] }]
    pluginsState.error = ''
    const onRemoved = vi.fn()

    try {
      vi.mocked(pluginsApi.removeIndex).mockRejectedValueOnce(new Error('server error'))
      removeIndex(idx, onRemoved)
      await runConfirm()
      expect(onRemoved).not.toHaveBeenCalled()
      expect(pluginsState.indexes).toEqual([idx])

      vi.mocked(pluginsApi.removeIndex).mockResolvedValueOnce(undefined)
      vi.mocked(pluginsApi.store).mockResolvedValueOnce({ indexes: [], updates: [] })
      removeIndex(idx, onRemoved)
      await runConfirm()
      expect(onRemoved).toHaveBeenCalledTimes(1)
      expect(pluginsState.indexes).toEqual([])
    } finally {
      pluginsState.indexes = []
      pluginsState.store = null
      pluginsState.error = ''
      pluginsState.storeLoading = false
    }
  })
})
