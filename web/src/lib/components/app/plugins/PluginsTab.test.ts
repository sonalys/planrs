import { render, screen, waitFor, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/plugins', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/plugins')>()
  return {
    ...actual,
    pluginsApi: {
      ...actual.pluginsApi,
      installations: vi.fn(),
      indexes: vi.fn(),
      update: vi.fn(),
      logs: vi.fn(),
      store: vi.fn(),
      addIndex: vi.fn(),
      removeIndex: vi.fn(),
      inspect: vi.fn(),
      install: vi.fn(),
      inspectUpdate: vi.fn(),
      upgrade: vi.fn(),
      restartBackground: vi.fn(),
    },
  }
})
vi.mock('@/lib/app/plugins/pluginCatalog.svelte', () => ({
  refreshPluginCatalog: vi.fn(async () => {}),
}))

import { ApiError } from '@/lib/api/client'
import { type Installation, type StoreResponse, pluginsApi } from '@/lib/api/plugins'
import { closeConfirm, runConfirm } from '@/lib/app/core/dialogs.svelte'
import { LOG_POLL_MS, pluginsState } from '@/lib/app/plugins/plugins.svelte'
import PluginsTab from './PluginsTab.svelte'

/*
 * Requirements:
 * - FR-PLUGIN-001: says when plugins are turned off on the server.
 * - FR-PLUGIN-002: adds a store index by URL only (no index public key input).
 * - FR-PLUGIN-004, FR-PLUGIN-082: automatically fetches every index and checks
 *   for available updates when opened.
 * - FR-PLUGIN-022, FR-PLUGIN-023: installation state and on/off switch.
 * - FR-PLUGIN-058: storage used of limit.
 * - FR-PLUGIN-064: installation log lives on the extension's detail page,
 *   collapsed by default, uses the shared Select component for level filtering,
 *   and polls live while expanded.
 * - FR-PLUGIN-081: bundled data-URI plugin icons with generic default fallback.
 * - FR-PLUGIN-085: capability pills and capability filtering.
 * - FR-PLUGIN-086: filtering store plugins by install status (including hiding
 *   already-installed plugins) and filtering installed plugins by text, status,
 *   and updates available.
 * - FR-PLUGIN-087: clear update status across the page (up to date, checking,
 *   or updates available with direct Review update and Manage actions).
 * - FR-PLUGIN-106: Installed empty state hides Browse store when no store
 *   source is available (and during loading), showing Add store source instead.
 * - FR-PLUGIN-107: Header Refresh control and store-checking strip stay hidden
 *   while loading or when no store source is available, appear once a source
 *   exists, and preserve focus when Refresh or a removed source disappears.
 */

const SAMPLE_SVG_ICON =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI+PGNpcmNsZSBjeD0iOCIgY3k9IjgiIHI9IjYiLz48L3N2Zz4='

function installation(overrides: Partial<Installation>): Installation {
  return {
    id: 'inst',
    plugin_id: 'planrs-examples.weather',
    plugin_name: 'Weather',
    name: 'Weather',
    summary: '',
    version: '0.1.0',
    sha256: 'abc',
    public_key: 'Un4lRyYh1lzMznsIjsxfSdPGgTKPN65NlK6vogh8nrk=',
    public_key_fingerprint: '93e4:015a:ae89:02ad',
    icon: null,
    capabilities: ['automations'],
    enabled: true,
    disabled_reason: null,
    load_error: null,
    revision: 1,
    settings: {},
    secrets: {},
    grants: [],
    limits: {
      memory_mib: 16,
      call_timeout_ms: 10000,
      request_timeout_ms: 5000,
      requests_per_call: 2,
      storage_bytes: 16384,
      background_allowed: false,
      background_requests_per_minute: 30,
      background_events_per_minute: 30,
    },
    storage: { used: 2048, limit: 16384 },
    manifest: { plugin: { id: 'x', name: 'Weather', version: '0.1.0', host: 'h' } },
    functions: [],
    triggers: [],
    background: null,
    created_at: '2026-12-04T10:00:00Z',
    updated_at: '2026-12-04T10:00:00Z',
    ...overrides,
  }
}

function row(name: string): HTMLElement {
  const list = screen.getByRole('list', { name: 'Installed plugins' })
  const item = within(list)
    .getAllByRole('listitem')
    .find((entry) => within(entry).queryByText(name, { selector: 'strong' }))
  if (!item) throw new Error(`No row for ${name}`)
  return item
}

describe('the Plugins tab', () => {
  beforeEach(() => {
    pluginsState.off = false
    pluginsState.error = ''
    pluginsState.notice = ''
    pluginsState.loading = false
    pluginsState.storeLoading = false
    pluginsState.storeError = ''
    pluginsState.lastCheckedAt = null
    pluginsState.indexes = []
    pluginsState.store = null
    pluginsState.updates = []
    pluginsState.installations = [
      installation({ id: 'a', plugin_name: 'Weather', name: 'Weather', icon: SAMPLE_SVG_ICON }),
      installation({
        id: 'b',
        plugin_id: 'acme.chat',
        plugin_name: 'Chat',
        name: 'Chat',
        enabled: false,
        disabled_reason: 'admin',
      }),
      installation({
        id: 'c',
        plugin_id: 'acme.broken',
        plugin_name: 'Broken',
        name: 'Broken',
        enabled: false,
        disabled_reason: 'load_failed',
        load_error: { step: 'compile', message: 'not a component', at: '2026-12-04T10:00:00Z' },
      }),
    ]
    vi.mocked(pluginsApi.installations).mockReset()
    vi.mocked(pluginsApi.indexes).mockReset()
    vi.mocked(pluginsApi.update).mockReset()
    vi.mocked(pluginsApi.logs).mockReset()
    vi.mocked(pluginsApi.logs).mockResolvedValue([])
    vi.mocked(pluginsApi.store).mockReset()
    vi.mocked(pluginsApi.addIndex).mockReset()
    vi.mocked(pluginsApi.removeIndex).mockReset()
    vi.mocked(pluginsApi.inspect).mockReset()
    vi.mocked(pluginsApi.install).mockReset()
    vi.mocked(pluginsApi.inspectUpdate).mockReset()
    vi.mocked(pluginsApi.upgrade).mockReset()
    vi.mocked(pluginsApi.restartBackground).mockReset()
    vi.mocked(pluginsApi.store).mockResolvedValue({ indexes: [], updates: [] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // FR-PLUGIN-023, FR-PLUGIN-081
  it('shows each installation with bundled or default icon and on/off/failed state', () => {
    render(PluginsTab, {})
    const weatherRow = row('Weather')
    const on = within(weatherRow).getByRole('checkbox', { name: /^On/ })
    expect(on).toBeChecked()
    expect(on).toHaveAccessibleDescription('On')
    expect(on).toHaveAttribute('switch')
    // Weather carries a bundled SVG data-URI icon.
    const img = weatherRow.querySelector('img')
    expect(img).toHaveAttribute('src', SAMPLE_SVG_ICON)

    // Chat has no icon and falls back to the default generic plugin icon SVG.
    const chatRow = row('Chat')
    expect(chatRow.querySelector('img')).toBeNull()
    expect(chatRow.querySelector('[data-fallback="true"] svg')).not.toBeNull()
    expect(within(chatRow).getByRole('checkbox', { name: /^On/ })).not.toBeChecked()
    expect(within(chatRow).getByText('Turned off by an administrator')).toBeInTheDocument()

    const failed = within(row('Broken'))
    expect(failed.getByText(/Failed to load \(compile\): not a component/)).toBeInTheDocument()
    expect(failed.getByText((_, element) => element?.tagName === 'TIME')).toHaveAttribute(
      'datetime',
      '2026-12-04T10:00:00Z',
    )
  })

  // FR-PLUGIN-058
  it('shows how many bytes each stores of its limit', () => {
    render(PluginsTab, {})
    expect(within(row('Weather')).getByText(/Storage: 2(\.0)? KB of 16(\.0)? KB/i)).toBeInTheDocument()
  })

  // FR-PLUGIN-022
  it('turns an installation on, and keeps it off with why when it fails to load', async () => {
    const user = userEvent.setup()
    vi.mocked(pluginsApi.update).mockResolvedValueOnce(
      installation({
        id: 'b',
        plugin_id: 'acme.chat',
        plugin_name: 'Chat',
        name: 'Chat',
        enabled: false,
        disabled_reason: 'load_failed',
        load_error: { step: 'link', message: 'missing import', at: '2026-12-04T11:00:00Z' },
      }),
    )
    render(PluginsTab, {})
    await user.click(within(row('Chat')).getByRole('checkbox', { name: /^On/ }))
    expect(pluginsApi.update).toHaveBeenCalledWith('b', { enabled: true })
    expect(await within(row('Chat')).findByText(/Failed to load \(link\): missing import/)).toBeInTheDocument()
    expect(within(row('Chat')).getByRole('checkbox', { name: /^On/ })).not.toBeChecked()
    expect(screen.getByRole('status')).toHaveTextContent('Chat could not be turned on')
  })

  // FR-PLUGIN-064: when Activity only contains logs, show them directly with shared Select and live polling;
  // when a persistent background activity is present, keep Logs collapsed by default until expanded.
  it('shows logs directly when Activity has no background section, uses shared Select, and polls live', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    vi.mocked(pluginsApi.logs)
      .mockResolvedValueOnce([
        { id: 1, at: '2026-12-04T10:00:00Z', level: 'info', source: 'host', message: 'loaded' },
        { id: 2, at: '2026-12-04T10:00:01Z', level: 'error', source: 'plugin', message: 'boom' },
      ])
      .mockResolvedValueOnce([
        { id: 3, at: '2026-12-04T10:00:05Z', level: 'info', source: 'plugin', message: 'later' },
      ])
      .mockResolvedValue([])
    render(PluginsTab, {})

    // Logs are not shown inline on the Installed list.
    expect(within(row('Weather')).queryByRole('button', { name: /Logs of Weather/ })).toBeNull()

    // Open Weather's extension detail page (no background activity -> logs shown straight away).
    await user.click(within(row('Weather')).getByRole('button', { name: 'Manage Weather' }))
    expect(screen.getByRole('button', { name: /Back to plugins/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Logs of Weather/ })).toBeNull()

    const log = await screen.findByRole('region', { name: "Lines of Weather's log" })
    expect(await within(log).findByText('boom')).toBeInTheDocument()

    // Shared Select component wraps the Level dropdown in `.select-control`.
    const levelSelect = screen.getByRole('combobox', { name: 'Level' })
    expect(levelSelect.closest('.select-control')).not.toBeNull()

    const items = within(log).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringMatching(/info.*server.*loaded/),
      expect.stringMatching(/error.*plugin.*boom/),
    ])
    expect(items[0].querySelector('time')).toHaveAttribute('datetime', '2026-12-04T10:00:00Z')

    await vi.advanceTimersByTimeAsync(LOG_POLL_MS)
    expect(pluginsApi.logs).toHaveBeenLastCalledWith('a', { after: 2, limit: 200 })
    expect(await within(log).findByText('later')).toBeInTheDocument()
    // One polite status for new lines, said once they settle.
    await vi.advanceTimersByTimeAsync(2000)
    expect(screen.getByText('1 new line')).toHaveAttribute('role', 'status')

    // Leaving the detail page stops polling.
    await user.click(screen.getByRole('button', { name: /Back to plugins/ }))
    const calls = vi.mocked(pluginsApi.logs).mock.calls.length
    await vi.advanceTimersByTimeAsync(LOG_POLL_MS * 3)
    expect(vi.mocked(pluginsApi.logs).mock.calls.length).toBe(calls)
  })

  // FR-PLUGIN-004, FR-PLUGIN-082, FR-PLUGIN-085, FR-PLUGIN-086, FR-PLUGIN-087
  it('auto-loads indexes, surfaces updates clearly, filters installed and store apps, and replaces Install another with Manage/Review update', async () => {
    const user = userEvent.setup()
    pluginsState.indexes = [
      { id: 'idx', url: 'https://plugins.example.com/index.json', name: 'Examples', last_error: null },
    ]
    vi.mocked(pluginsApi.store).mockResolvedValueOnce({
      indexes: [
        {
          id: 'idx',
          url: 'https://plugins.example.com/index.json',
          name: 'Examples',
          error: null,
          plugins: [
            {
              id: 'planrs-examples.weather',
              name: 'Weather',
              summary: 'Forecasts from Open-Meteo.',
              publisher: 'planrs examples',
              public_key: 'Un4lRyYh1lzMznsIjsxfSdPGgTKPN65NlK6vogh8nrk=',
              public_key_fingerprint: '93e4:015a:ae89:02ad',
              icon: SAMPLE_SVG_ICON,
              capabilities: ['automations'],
              versions: [
                { version: '0.1.0', sha256: 'a', size: 1000, host: 'h' },
                { version: '2.0.0', sha256: 'b', size: 2000, host: 'h' },
              ],
              installed: [{ id: 'a', name: 'Weather' }],
            },
            {
              id: 'acme.grammar',
              name: 'Grammar Helper',
              summary: 'Check spelling and tone.',
              publisher: 'Acme',
              public_key: 'pub2',
              public_key_fingerprint: 'aaaa:bbbb:cccc:dddd',
              icon: null,
              capabilities: ['grammar'],
              versions: [
                { version: '1.0.0', sha256: 'c', size: 1500, host: 'h' },
                { version: '1.1.0', sha256: 'd', size: 1600, host: 'h' },
              ],
              installed: [],
            },
          ],
        },
        {
          id: 'bad',
          url: 'https://bad.example.com/index.json',
          error: 'the index cannot be read: 404',
          plugins: [],
        },
      ],
      updates: [
        {
          installation_id: 'a',
          name: 'Weather',
          plugin_id: 'planrs-examples.weather',
          current_version: '0.1.0',
          latest_version: '2.0.0',
          index_id: 'idx',
          index_name: 'Examples',
          major_bump: true,
          host_changed: false,
          host_unsupported: false,
          key_mismatch: false,
        },
      ],
    })
    render(PluginsTab, {})

    // Store fetched automatically on mount without clicking a button.
    await waitFor(() => expect(pluginsApi.store).toHaveBeenCalledTimes(1))
    expect(await screen.findByText(/1 plugin update available/)).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /Installed.*1 update/ })).toBeInTheDocument()
    expect(within(row('Weather')).getByText(/Update available: v0\.1\.0 → v2\.0\.0/)).toBeInTheDocument()
    expect(within(row('Weather')).getByText(/v2\.0\.0 major update/)).toBeInTheDocument()
    expect(
      within(row('Weather')).getByRole('button', { name: /Review update/ }),
    ).toBeEnabled()

    // Installed tab filter isolates plugins with updates available (FR-PLUGIN-086).
    const installedFilterGroup = screen.getByRole('group', {
      name: 'Filter installed plugins by status',
    })
    await user.click(within(installedFilterGroup).getByRole('button', { name: /Updates available/ }))
    const installedList = screen.getByRole('list', { name: 'Installed plugins' })
    expect(within(installedList).getByText('Weather', { selector: 'strong' })).toBeInTheDocument()
    expect(within(installedList).queryByText('Chat', { selector: 'strong' })).toBeNull()
    await user.click(within(installedFilterGroup).getByRole('button', { name: /Failed/ }))
    expect(within(installedList).getByText('Broken', { selector: 'strong' })).toBeInTheDocument()
    expect(within(installedList).queryByText('Weather', { selector: 'strong' })).toBeNull()
    await user.click(within(installedFilterGroup).getByRole('button', { name: /^All/ }))

    // Switch to Store tab.
    await user.click(screen.getByRole('tab', { name: /Store/ }))
    expect(await screen.findByText('Installed as Weather')).toBeInTheDocument()
    // Store card clearly flags the update and offers Review update + Manage instead of Install another.
    expect(screen.getByText(/Major update v0\.1\.0 → v2\.0\.0/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Install another/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Review update for Weather/ })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Manage Weather/ })).toBeEnabled()
    // Multi-version uninstalled plugin uses shared Select component for version choice.
    const versionSelect = screen.getByRole('combobox', { name: 'Version' })
    expect(versionSelect).toHaveValue('1.1.0')
    expect(versionSelect.closest('.select-control')).not.toBeNull()
    expect(screen.getByText(/could not be read: the index cannot be read: 404/)).toBeInTheDocument()

    // Filter Store to hide already-installed plugins (FR-PLUGIN-086).
    const storeStatusGroup = screen.getByRole('group', {
      name: 'Filter store plugins by install status',
    })
    await user.click(within(storeStatusGroup).getByRole('button', { name: /Not installed/ }))
    expect(screen.getByText('Grammar Helper', { selector: 'strong' })).toBeInTheDocument()
    expect(screen.queryByText('Forecasts from Open-Meteo.')).toBeNull()

    // Filter Store to installed plugins with updates available (FR-PLUGIN-086, FR-PLUGIN-087).
    await user.click(within(storeStatusGroup).getByRole('button', { name: /Updates available/ }))
    expect(screen.getByText('Forecasts from Open-Meteo.')).toBeInTheDocument()
    expect(screen.queryByText('Grammar Helper', { selector: 'strong' })).toBeNull()

    // Reset to All and check capability filter (FR-PLUGIN-085).
    await user.click(within(storeStatusGroup).getByRole('button', { name: /^All/ }))
    await user.click(screen.getByRole('button', { name: 'Grammar' }))
    expect(screen.getByText('Grammar Helper', { selector: 'strong' })).toBeInTheDocument()
    expect(screen.queryByText('Forecasts from Open-Meteo.')).toBeNull()

    // Manage button on an installed Store card opens its dedicated extension page with direct logs.
    await user.click(screen.getByRole('button', { name: 'All capabilities' }))
    await user.click(screen.getByRole('button', { name: /Manage Weather/ }))
    expect(screen.getByRole('button', { name: /Back to plugins/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Logs of Weather/ })).toBeNull()
    expect(
      await screen.findByRole('region', { name: "Lines of Weather's log" }),
    ).toBeInTheDocument()
  })

  // FR-PLUGIN-087: shows Latest chips without a redundant all-up-to-date banner.
  it('shows Latest chips without an all-up-to-date banner once store indexes are checked with zero updates', async () => {
    const user = userEvent.setup()
    pluginsState.indexes = [
      { id: 'idx', url: 'https://plugins.example.com/index.json', name: 'Examples', last_error: null },
    ]
    vi.mocked(pluginsApi.store).mockResolvedValueOnce({
      indexes: [
        {
          id: 'idx',
          url: 'https://plugins.example.com/index.json',
          name: 'Examples',
          error: null,
          plugins: [],
        },
      ],
      updates: [],
    })
    render(PluginsTab, {})
    const weatherRow = row('Weather')
    expect(await within(weatherRow).findByText('Latest')).toBeInTheDocument()
    expect(screen.queryByText(/All installed plugins are up to date/)).toBeNull()
    // When enabled, the pill switch itself indicates On without a duplicate visible On status line.
    expect(within(weatherRow).queryByText('Turned off by an administrator')).toBeNull()

    await user.click(within(weatherRow).getByRole('button', { name: 'Manage Weather' }))
    const hero = screen.getByRole('region', { name: 'Weather' })
    expect(within(hero).getByText('Latest')).toBeInTheDocument()
    expect(within(hero).getByText('planrs-examples.weather')).toBeInTheDocument()
    // Healthy developer keys and internal revision counters stay out of everyday cards and detail views.
    expect(within(hero).queryByText('93e4:015a:ae89:02ad')).toBeNull()
    expect(within(hero).queryByText(/Revision/i)).toBeNull()
  })

  // FR-PLUGIN-002: adding an index takes URL only (no public key field).
  it('adds a store index using only its URL and shows source read errors', async () => {
    const user = userEvent.setup()
    pluginsState.indexes = [
      {
        id: 'idx',
        url: 'https://plugins.example.com/index.json',
        name: 'Examples',
        added_at: '2026-12-04T10:00:00Z',
        last_error: 'the index cannot be read: 500',
      },
    ]
    vi.mocked(pluginsApi.addIndex).mockResolvedValueOnce({
      id: 'idx-new',
      url: 'https://store.example.com/index.json',
      name: 'Community Store',
      last_error: null,
    })

    render(PluginsTab, {})
    await user.click(screen.getByRole('tab', { name: /Sources/ }))

    // No index public key field exists.
    expect(screen.queryByLabelText(/Public key/i)).toBeNull()
    const urlInput = screen.getByLabelText('Store index URL')
    await user.type(urlInput, 'https://store.example.com/index.json')
    await user.click(screen.getByRole('button', { name: 'Add index' }))

    expect(pluginsApi.addIndex).toHaveBeenCalledWith('https://store.example.com/index.json')
    expect(
      screen.getByText('It could not be read: the index cannot be read: 500'),
    ).toBeInTheDocument()
  })

  // FR-PLUGIN-001
  it('says when plugins are turned off on the server', () => {
    pluginsState.off = true
    render(PluginsTab, {})
    expect(screen.getByText(/Plugins are turned off on this server/)).toBeInTheDocument()
    expect(screen.queryByRole('tablist')).toBeNull()
  })

  // FR-PLUGIN-090, FR-PLUGIN-092, FR-PLUGIN-097
  it('displays live background activity status, triggers, telemetry, and restarts a failed worker', async () => {
    const user = userEvent.setup()
    const failedHealthcheck = installation({
      id: 'hc-1',
      plugin_id: 'planrs-examples.healthcheck',
      plugin_name: 'Healthcheck Monitor',
      name: 'Healthcheck Monitor',
      capabilities: ['automations', 'background', 'triggers'],
      limits: {
        memory_mib: 16,
        call_timeout_ms: 10_000,
        request_timeout_ms: 5_000,
        requests_per_call: 4,
        storage_bytes: 65_536,
        background_allowed: true,
        background_requests_per_minute: 20,
        background_events_per_minute: 10,
      },
      manifest: {
        plugin: {
          id: 'planrs-examples.healthcheck',
          name: 'Healthcheck Monitor',
          version: '0.1.0',
          host: 'planrs:plugin@0.1.0',
          capabilities: ['automations', 'background', 'triggers'],
        },
        config: [
          {
            key: 'expected_status',
            kind: 'text',
            label: 'Expected HTTP status codes',
            default: '200',
            required: false,
            help: 'Comma-separated HTTP status codes considered healthy.',
          },
        ],
        sandbox: {
          background: {
            summary: 'Polls HTTP endpoints and emits healthiness transition triggers.',
            requests_per_minute: 20,
            events_per_minute: 10,
          },
        },
      },
      triggers: [
        {
          name: 'health_changed',
          wit_name: 'health-changed',
          about: 'Emitted when an endpoint changes health status.',
          params: [
            { name: 'target', type: { type: 'url' }, about: 'Endpoint URL to monitor.' },
          ],
          payload: {
            type: 'record',
            fields: {
              target: { type: 'url' },
              healthy: { type: 'boolean' },
            },
          },
          fields: {
            healthy: 'True when the endpoint responded 2xx.',
          },
        },
      ],
      functions: [
        {
          name: 'check_now',
          wit_name: 'check-now',
          kind: 'query',
          about: 'Sends an immediate HTTP GET health check.',
          params: [{ name: 'target', type: { type: 'url' } }],
          returns: {
            type: 'record',
            fields: {
              target: { type: 'url' },
              healthy: { type: 'boolean' },
              latency_ms: { type: 'integer' },
            },
          },
          fields: {
            target: 'The monitored URL.',
          },
        },
        {
          name: 'acknowledge',
          wit_name: 'acknowledge',
          kind: 'command',
          about: 'Clears the active alert for an endpoint.',
          params: [{ name: 'target', type: { type: 'url' } }],
          returns: { type: 'boolean' },
        },
      ],
      background: {
        status: 'failed',
        started_at: '2026-12-10T08:00:00Z',
        last_heartbeat_at: '2026-12-10T08:04:00Z',
        last_event_at: '2026-12-10T08:03:00Z',
        events_emitted: 7,
        restarts: 5,
        last_error: 'background activity panicked',
      },
    })
    pluginsState.installations = [failedHealthcheck]
    render(PluginsTab, {})

    const hcRow = row('Healthcheck Monitor')
    expect(within(hcRow).getByText('Background: Failed')).toBeInTheDocument()
    expect(within(hcRow).getByText('Background activity')).toBeInTheDocument()
    expect(within(hcRow).getByText('Triggers')).toBeInTheDocument()

    await user.click(within(hcRow).getByRole('button', { name: 'Manage Healthcheck Monitor' }))
    expect(screen.getByRole('heading', { name: 'Activity' })).toBeInTheDocument()
    // FR-PLUGIN-064: When a persistent background activity is present, Logs stay collapsed by default until expanded.
    const logsToggle = screen.getByRole('button', { name: /Logs of Healthcheck Monitor/ })
    expect(logsToggle).toHaveAttribute('aria-expanded', 'false')
    expect(pluginsApi.logs).not.toHaveBeenCalled()
    await user.click(logsToggle)
    expect(logsToggle).toHaveAttribute('aria-expanded', 'true')
    expect(
      await screen.findByRole('region', { name: "Lines of Healthcheck Monitor's log" }),
    ).toBeInTheDocument()
    await user.click(logsToggle)
    expect(logsToggle).toHaveAttribute('aria-expanded', 'false')
    expect(
      screen.getByText('Polls HTTP endpoints and emits healthiness transition triggers.'),
    ).toBeInTheDocument()
    expect(screen.getByText(/Last error: background activity panicked/)).toBeInTheDocument()

    // Unified Automation API explorer: triggers, queries, and actions in one sortable/filterable expandable card list.
    const apiList = screen.getByRole('list', { name: 'Plugin automation API items' })
    const apiCardHeadings = () =>
      within(apiList)
        .getAllByRole('button')
        .map((button) => button.querySelector('code')?.textContent?.trim())

    // Default sort is "By type" (Triggers → Queries → Actions).
    expect(apiCardHeadings()).toEqual([
      'Healthcheck Monitor.health_changed(target: url)',
      'Healthcheck Monitor.check_now(target: url)',
      'Healthcheck Monitor.acknowledge(target: url)',
    ])

    // Expand the trigger card to reveal Inputs and pretty-formatted schema with comments above fields.
    const triggerCardBtn = within(apiList).getByRole('button', {
      name: /Healthcheck Monitor\.health_changed/,
    })
    expect(triggerCardBtn).toHaveAttribute('aria-expanded', 'false')
    await user.click(triggerCardBtn)
    expect(triggerCardBtn).toHaveAttribute('aria-expanded', 'true')
    const outputsSchema = screen.getByLabelText('Outputs schema of health_changed')
    expect(outputsSchema.textContent).toBe(
      '{\n  target: url,\n  // True when the endpoint responded 2xx.\n  healthy: bool\n}',
    )

    // Filter by kind (Triggers / Queries / Actions / All).
    const kindGroup = screen.getByRole('group', { name: 'Filter API by kind' })
    await user.click(within(kindGroup).getByRole('button', { name: /Queries/ }))
    expect(apiCardHeadings()).toEqual(['Healthcheck Monitor.check_now(target: url)'])
    const queryCardBtn = within(apiList).getByRole('button', {
      name: /Healthcheck Monitor\.check_now/,
    })
    await user.click(queryCardBtn)
    expect(screen.getByLabelText('Outputs schema of check_now').textContent).toBe(
      '{\n  // The monitored URL.\n  target: url,\n  healthy: bool,\n  latency_ms: int\n}',
    )
    await user.click(within(kindGroup).getByRole('button', { name: /Actions/ }))
    expect(apiCardHeadings()).toEqual(['Healthcheck Monitor.acknowledge(target: url)'])
    await user.click(within(kindGroup).getByRole('button', { name: /^All/ }))

    // Sort by name A–Z and Z–A across all types in the unified list.
    const sortSelect = screen.getByRole('combobox', { name: 'Sort automation API' })
    await user.selectOptions(sortSelect, 'name-asc')
    expect(apiCardHeadings()).toEqual([
      'Healthcheck Monitor.acknowledge(target: url)',
      'Healthcheck Monitor.check_now(target: url)',
      'Healthcheck Monitor.health_changed(target: url)',
    ])
    await user.selectOptions(sortSelect, 'name-desc')
    expect(apiCardHeadings()).toEqual([
      'Healthcheck Monitor.health_changed(target: url)',
      'Healthcheck Monitor.check_now(target: url)',
      'Healthcheck Monitor.acknowledge(target: url)',
    ])

    // Filter by field name across payload/return schemas.
    const apiSearch = screen.getByRole('searchbox', { name: /Filter triggers, queries, and actions/ })
    await user.type(apiSearch, 'latency_ms')
    expect(apiCardHeadings()).toEqual(['Healthcheck Monitor.check_now(target: url)'])
    await user.clear(apiSearch)

    // Separate collapsible Settings (plugin config) and Sandbox (background, network, limits, storage) sections.
    const settingsBtn = screen.getByRole('button', { name: /Settings of Healthcheck Monitor/ })
    expect(settingsBtn).toHaveAttribute('aria-expanded', 'false')
    await user.click(settingsBtn)
    expect(settingsBtn).toHaveAttribute('aria-expanded', 'true')
    const settingsForm = screen.getByRole('form', { name: 'Settings of Healthcheck Monitor' })
    expect(within(settingsForm).getByLabelText('Expected HTTP status codes')).toBeInTheDocument()
    expect(within(settingsForm).queryByText('Network & limits')).toBeNull()
    expect(within(settingsForm).queryByText('Storage')).toBeNull()
    expect(within(settingsForm).getByRole('button', { name: 'Save settings' })).toBeInTheDocument()

    const sandboxBtn = screen.getByRole('button', { name: /Sandbox of Healthcheck Monitor/ })
    expect(sandboxBtn).toHaveAttribute('aria-expanded', 'false')
    await user.click(sandboxBtn)
    expect(sandboxBtn).toHaveAttribute('aria-expanded', 'true')
    const sandboxForm = screen.getByRole('form', { name: 'Sandbox of Healthcheck Monitor' })
    expect(within(sandboxForm).getByText('Background activity')).toBeInTheDocument()
    expect(within(sandboxForm).getByText('Network & limits')).toBeInTheDocument()
    expect(within(sandboxForm).getByText('Storage')).toBeInTheDocument()
    expect(within(sandboxForm).getByRole('button', { name: 'Save sandbox' })).toBeInTheDocument()

    const failedBg = failedHealthcheck.background
    if (!failedBg) throw new Error('expected background state')
    vi.mocked(pluginsApi.restartBackground).mockResolvedValueOnce({
      ...failedHealthcheck,
      background: {
        ...failedBg,
        status: 'running',
        restarts: 0,
        last_error: null,
      },
    })
    await user.click(
      screen.getByRole('button', { name: /Restart background of Healthcheck Monitor/ }),
    )
    expect(pluginsApi.restartBackground).toHaveBeenCalledWith('hc-1')
    expect(await screen.findByText('Running')).toBeInTheDocument()
    expect(screen.queryByText(/Last error:/)).toBeNull()
  })

  // FR-PLUGIN-102, DR-0095: inline rename updates display name live while keeping the installation UUID route intact.
  it('renames an installed plugin inline on its detail page and updates hero, API explorer, and logs live', async () => {
    const user = userEvent.setup()
    const weatherWithApi = installation({
      id: '0190f5c2-0000-7000-8000-0000000000aa',
      plugin_id: 'planrs-examples.weather',
      plugin_name: 'Weather',
      name: 'Weather',
      functions: [
        {
          name: 'current',
          wit_name: 'current',
          kind: 'query',
          params: [{ name: 'place', type: { type: 'string' } }],
          returns: { type: 'float' },
        },
      ],
    })
    pluginsState.installations = [weatherWithApi]
    pluginsState.loaded = true
    const onSelectPluginsRoute = vi.fn()
    render(PluginsTab, {
      pluginsRoute: { tab: 'installed', id: weatherWithApi.id },
      onSelectPluginsRoute,
    })

    expect(screen.getByRole('heading', { name: 'Weather' })).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /Weather\.current\(place: string\)/ }),
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Rename Weather/ }))
    const input = screen.getByLabelText('Display name')
    expect(input).toHaveValue('Weather')
    expect(input).toHaveFocus()

    // Blank names are refused inline without hitting the API.
    await user.clear(input)
    await user.type(input, '   ')
    await user.click(screen.getByRole('button', { name: 'Save name' }))
    expect(pluginsApi.update).not.toHaveBeenCalled()
    expect(input).toHaveAttribute('aria-invalid', 'true')

    await user.clear(input)
    await user.type(input, 'Office Weather')
    vi.mocked(pluginsApi.update).mockResolvedValueOnce({
      ...weatherWithApi,
      name: 'Office Weather',
    })
    await user.click(screen.getByRole('button', { name: 'Save name' }))

    expect(pluginsApi.update).toHaveBeenCalledWith(weatherWithApi.id, { name: 'Office Weather' })
    expect(await screen.findByRole('heading', { name: 'Office Weather' })).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /Office Weather\.current\(place: string\)/ }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('region', { name: "Lines of Office Weather's log" }),
    ).toBeInTheDocument()
    // Route stays on the immutable UUID without redirecting.
    expect(onSelectPluginsRoute).not.toHaveBeenCalled()
  })

  // FR-NAV-012: deep-path route synchronization and unknown-id canonical fallback.
  it('syncs controlled Plugins deep-path routes and canonicalizes unknown installation ids once loaded', async () => {
    const user = userEvent.setup()
    pluginsState.loaded = true
    const onSelectPluginsRoute = vi.fn()
    const { rerender } = render(PluginsTab, {
      pluginsRoute: { tab: 'installed', id: 'missing-id' },
      onSelectPluginsRoute,
    })

    await waitFor(() => {
      expect(onSelectPluginsRoute).toHaveBeenCalledWith(
        { tab: 'installed' },
        { replace: true },
      )
    })

    onSelectPluginsRoute.mockClear()
    await rerender({
      pluginsRoute: { tab: 'installed' },
      onSelectPluginsRoute,
    })
    await user.click(screen.getByRole('tab', { name: /Store/ }))
    expect(onSelectPluginsRoute).toHaveBeenCalledWith({ tab: 'store' }, undefined)

    // Installed cards expose a single Manage entry point without a redundant Settings button.
    expect(within(row('Weather')).queryByRole('button', { name: 'Settings of Weather' })).toBeNull()
    await user.click(within(row('Weather')).getByRole('button', { name: 'Manage Weather' }))
    expect(onSelectPluginsRoute).toHaveBeenCalledWith(
      { tab: 'installed', id: 'a' },
      undefined,
    )

    // Deep-path settings route toggles cleanly from inside the detail view when a plugin has config.
    pluginsState.installations = [
      installation({
        id: 'a',
        plugin_name: 'Weather',
        name: 'Weather',
        manifest: {
          plugin: { id: 'x', name: 'Weather', version: '0.1.0', host: 'h' },
          config: [
            {
              key: 'unit',
              kind: 'text',
              label: 'Temperature unit',
              default: 'C',
              required: false,
            },
          ],
        },
      }),
    ]
    await rerender({
      pluginsRoute: { tab: 'installed', id: 'a' },
      onSelectPluginsRoute,
    })
    onSelectPluginsRoute.mockClear()
    await user.click(screen.getByRole('button', { name: /Settings of Weather/ }))
    expect(onSelectPluginsRoute).toHaveBeenCalledWith(
      { tab: 'installed', id: 'a', settings: true },
      undefined,
    )
  })

  // FR-PLUGIN-100, FR-NAV-013: full-page install & update screens, route sync, detail navigation on completion, and canonical fallback.
  it('opens install and update review as full-page screens, navigates to detail on install, and canonicalizes unavailable targets', async () => {
    const user = userEvent.setup()
    pluginsState.loaded = true
    pluginsState.indexes = [
      { id: 'idx', url: 'https://plugins.example.com/index.json', name: 'Examples', last_error: null },
    ]
    const storeResponse = {
      indexes: [
        {
          id: 'idx',
          url: 'https://plugins.example.com/index.json',
          name: 'Examples',
          error: null,
          plugins: [
            {
              id: 'acme.grammar',
              name: 'Grammar Helper',
              summary: 'Check spelling and tone.',
              publisher: 'Acme',
              public_key: 'Un4lRyYh1lzMznsIjsxfSdPGgTKPN65NlK6vogh8nrk=',
              public_key_fingerprint: '93e4:015a:ae89:02ad',
              icon: null,
              capabilities: ['grammar'],
              versions: [{ version: '1.0.0', sha256: 'c', size: 1500, host: 'h' }],
              installed: [],
            },
          ],
        },
      ],
      updates: [],
    }
    vi.mocked(pluginsApi.store).mockResolvedValue(storeResponse)
    vi.mocked(pluginsApi.inspect).mockResolvedValueOnce({
      sha256: 'c',
      public_key: 'Un4lRyYh1lzMznsIjsxfSdPGgTKPN65NlK6vogh8nrk=',
      public_key_fingerprint: '93e4:015a:ae89:02ad',
      signature_verified: true,
      capabilities: ['grammar'],
      manifest: {
        plugin: {
          id: 'acme.grammar',
          name: 'Grammar Helper',
          version: '1.0.0',
          summary: 'Check spelling and tone.',
          host: 'planrs:plugin@0.1.0',
          capabilities: ['grammar'],
        },
      },
      functions: [],
      triggers: [],
      problems: [],
    })
    const installedGrammar = installation({
      id: 'g-1',
      plugin_id: 'acme.grammar',
      plugin_name: 'Grammar Helper',
      name: 'Grammar Helper',
      version: '1.0.0',
      capabilities: ['grammar'],
      manifest: {
        plugin: {
          id: 'acme.grammar',
          name: 'Grammar Helper',
          version: '1.0.0',
          host: 'planrs:plugin@0.1.0',
        },
      },
    })
    vi.mocked(pluginsApi.install).mockResolvedValueOnce(installedGrammar)

    render(PluginsTab, {})
    await waitFor(() => expect(pluginsApi.store).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('tab', { name: /Store/ }))
    await user.click(screen.getByRole('button', { name: /Install Grammar Helper/ }))

    // Full-page install screen replaces tabs inline with no floating <dialog>.
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Install Grammar Helper' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back to store' })).toBeInTheDocument()

    // Completing installation navigates directly to the new installation's detail page.
    const installBtn = await screen.findByRole('button', { name: 'Install' })
    await user.click(installBtn)
    expect(await screen.findByRole('heading', { name: 'Grammar Helper' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Logs of Grammar Helper/ })).toBeNull()
    expect(
      await screen.findByRole('region', { name: "Lines of Grammar Helper's log" }),
    ).toBeInTheDocument()
    expect(screen.getByText('Installed Grammar Helper.')).toHaveAttribute(
      'role',
      'status',
    )
  })

  // FR-NAV-013: canonical fallback when deep-linked install or update target is unavailable.
  it('canonicalizes missing install and update deep-path routes once store data has loaded', async () => {
    pluginsState.loaded = true
    pluginsState.store = [
      {
        id: 'idx',
        url: 'https://plugins.example.com/index.json',
        name: 'Examples',
        error: null,
        plugins: [],
      },
    ]
    pluginsState.updates = []
    const onSelectPluginsRoute = vi.fn()
    const { rerender } = render(PluginsTab, {
      pluginsRoute: {
        tab: 'store',
        install: { indexId: 'idx', pluginId: 'missing.plugin', version: '1.0.0' },
      },
      onSelectPluginsRoute,
    })
    await waitFor(() => {
      expect(onSelectPluginsRoute).toHaveBeenCalledWith({ tab: 'store' }, { replace: true })
    })

    onSelectPluginsRoute.mockClear()
    await rerender({
      pluginsRoute: { tab: 'installed', id: 'a', update: true },
      onSelectPluginsRoute,
    })
    await waitFor(() => {
      expect(onSelectPluginsRoute).toHaveBeenCalledWith(
        { tab: 'installed', id: 'a' },
        { replace: true },
      )
    })
  })

  // FR-PLUGIN-105: offline and unreachable states show clean connection/retry cards
  // instead of misreporting "No plugins installed yet" or dumping raw HTML.
  it('shows a calm offline state instead of "No plugins installed yet" when offline or unreachable', async () => {
    pluginsState.loaded = false
    pluginsState.installations = []
    pluginsState.store = null
    pluginsState.error = 'Plugins need a connection.'
    pluginsState.storeError = 'Plugins need a connection.'

    const { rerender } = render(PluginsTab, { online: false })
    expect(screen.getByRole('heading', { name: 'Plugins need a connection' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'No plugins installed yet' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeDisabled()
    expect(pluginsApi.store).not.toHaveBeenCalled()

    // Reconnecting while the server/proxy answers HTTP 502 auto-retries and surfaces
    // the plain error message + enabled Try again (never "No plugins installed yet" or raw HTML).
    vi.mocked(pluginsApi.installations).mockRejectedValueOnce(
      new ApiError(502, 'Could not reach the server (HTTP 502).'),
    )
    vi.mocked(pluginsApi.indexes).mockResolvedValueOnce([])
    vi.mocked(pluginsApi.store).mockRejectedValueOnce(
      new ApiError(502, 'Could not reach the server (HTTP 502).'),
    )
    await rerender({ online: true })
    expect(
      await screen.findByRole('heading', { name: 'Could not load plugins' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'No plugins installed yet' })).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent('Could not reach the server (HTTP 502).')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()

    // Store and Sources tabs also show calm offline/unreachable cards rather than empty-catalog copy.
    await rerender({ online: false, pluginsRoute: { tab: 'store' } })
    expect(
      screen.getByRole('heading', { name: 'Plugin store needs a connection' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeDisabled()

    await rerender({ online: false, pluginsRoute: { tab: 'sources' } })
    expect(
      screen.getByRole('heading', { name: 'Plugin sources need a connection' }),
    ).toBeInTheDocument()
    expect(screen.queryByText('No store indexes added yet.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeDisabled()

    await rerender({ online: true, pluginsRoute: { tab: 'sources' } })
    expect(
      await screen.findByRole('heading', { name: 'Could not load plugin sources' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
  })

  // FR-PLUGIN-106: hide Browse store on the Installed empty state while loading or when no store source exists.
  it('omits Browse store while loading and when no store source is available, keeping direct Store navigation intact', async () => {
    const user = userEvent.setup()
    pluginsState.installations = []
    pluginsState.indexes = []
    pluginsState.store = null
    pluginsState.loaded = false
    pluginsState.loading = true
    const onSelectPluginsRoute = vi.fn()

    const { rerender } = render(PluginsTab, {
      pluginsRoute: { tab: 'installed' },
      onSelectPluginsRoute,
    })

    // Initial loading must not flash Browse store or empty-state actions before data arrives.
    const installedPanel = () => screen.getByRole('tabpanel', { name: /^Installed/ })
    expect(within(installedPanel()).getByText('Loading installed plugins')).toBeInTheDocument()
    expect(within(installedPanel()).queryByRole('button', { name: /Browse store/i })).toBeNull()
    expect(within(installedPanel()).queryByRole('button', { name: /Add.*store source/i })).toBeNull()

    // Even if loading cleared before loaded flipped while storeLoading is in flight, avoid flashing actions.
    pluginsState.loading = false
    pluginsState.storeLoading = true
    await waitFor(() => {
      expect(within(installedPanel()).getByText('Loading installed plugins')).toBeInTheDocument()
    })
    expect(within(installedPanel()).queryByRole('button', { name: /Browse store/i })).toBeNull()

    // Once loaded with zero store sources, omit Browse store and promote Add store source to primary.
    pluginsState.loaded = true
    pluginsState.storeLoading = false
    pluginsState.store = []
    const addSourceBtn = await within(installedPanel()).findByRole('button', {
      name: 'Add store source',
    })
    expect(addSourceBtn).not.toHaveClass('secondary')
    expect(within(installedPanel()).queryByRole('button', { name: /Browse store/i })).toBeNull()
    expect(
      within(installedPanel()).getByText(
        'Add a store index URL in Sources to browse and install signed plugins.',
      ),
    ).toBeInTheDocument()

    await user.click(addSourceBtn)
    expect(onSelectPluginsRoute).toHaveBeenCalledWith({ tab: 'sources' }, undefined)

    // Direct navigation to #/settings/plugins/store with no sources still renders the Store empty state.
    await rerender({
      pluginsRoute: { tab: 'store' },
      onSelectPluginsRoute,
    })
    const storePanel = screen.getByRole('tabpanel', { name: /^Store/ })
    expect(
      within(storePanel).getByRole('heading', { name: 'No plugin store sources added' }),
    ).toBeInTheDocument()
    expect(within(storePanel).getByRole('button', { name: 'Add store source' })).toBeInTheDocument()
  })

  // FR-PLUGIN-106: adding a store source reveals Browse store; removing the last source hides it again.
  it('shows Browse store once a store source is added and hides it again when the last source is removed', async () => {
    const user = userEvent.setup()
    pluginsState.installations = []
    pluginsState.indexes = []
    pluginsState.store = []
    pluginsState.loaded = true
    pluginsState.loading = false

    const pendingStore: { resolve: (value: StoreResponse) => void } = {
      resolve: () => {},
    }
    vi.mocked(pluginsApi.addIndex).mockResolvedValueOnce({
      id: 'idx-1',
      url: 'https://plugins.example.com/index.json',
      name: 'Examples',
      last_error: null,
    })
    vi.mocked(pluginsApi.store).mockImplementationOnce(
      () =>
        new Promise<StoreResponse>((resolve) => {
          pendingStore.resolve = resolve
        }),
    )

    render(PluginsTab, {})
    const installedPanel = () => screen.getByRole('tabpanel', { name: /^Installed/ })
    expect(within(installedPanel()).queryByRole('button', { name: /Browse store/i })).toBeNull()

    // Navigate to Sources via the primary empty-state CTA and add a store source.
    await user.click(
      await within(installedPanel()).findByRole('button', { name: 'Add store source' }),
    )
    await user.type(screen.getByLabelText('Store index URL'), 'https://plugins.example.com/index.json')
    await user.click(screen.getByRole('button', { name: 'Add index' }))
    await waitFor(() => expect(pluginsApi.addIndex).toHaveBeenCalledTimes(1))

    // Back on Installed, Browse store now appears as the sole primary action.
    await user.click(screen.getByRole('tab', { name: /Installed/ }))
    const browseBtn = await within(installedPanel()).findByRole('button', {
      name: 'Browse store',
    })
    expect(browseBtn).not.toHaveClass('secondary')
    expect(within(installedPanel()).queryByRole('button', { name: /Add.*store source/i })).toBeNull()
    expect(
      within(installedPanel()).getByText('Browse the store to install a signed plugin.'),
    ).toBeInTheDocument()

    // Clicking Browse store while the new source is still fetching shows loading rather than empty state.
    await user.click(browseBtn)
    const storePanel = screen.getByRole('tabpanel', { name: /^Store/ })
    expect(within(storePanel).getByText('Loading plugin store indexes')).toBeInTheDocument()
    expect(
      within(storePanel).queryByRole('heading', { name: 'No plugin store sources added' }),
    ).toBeNull()

    // Finish store fetch with the new source present.
    pendingStore.resolve({
      indexes: [
        {
          id: 'idx-1',
          url: 'https://plugins.example.com/index.json',
          name: 'Examples',
          error: null,
          plugins: [],
        },
      ],
      updates: [],
    })
    expect(await within(storePanel).findByText('This index lists no plugins.')).toBeInTheDocument()

    // Remove the last source; Installed immediately hides Browse store and shows Add store source again.
    vi.mocked(pluginsApi.removeIndex).mockResolvedValueOnce(undefined)
    vi.mocked(pluginsApi.store).mockResolvedValueOnce({ indexes: [], updates: [] })
    await user.click(screen.getByRole('tab', { name: /Sources/ }))
    await user.click(screen.getByRole('button', { name: /Remove the index Examples/ }))
    await runConfirm()

    await user.click(screen.getByRole('tab', { name: /Installed/ }))
    expect(
      await within(installedPanel()).findByRole('button', { name: 'Add store source' }),
    ).toBeInTheDocument()
    expect(within(installedPanel()).queryByRole('button', { name: /Browse store/i })).toBeNull()
  })

  // FR-PLUGIN-105, FR-PLUGIN-106: post-add store fetch failure shows Store retry card (never "No plugin store sources added"),
  // and an initial plugins fetch error renders the retry card even while storeLoading is still in flight.
  it('shows retry cards instead of empty-source or loading states when fetches fail', async () => {
    const user = userEvent.setup()
    pluginsState.installations = []
    pluginsState.indexes = []
    pluginsState.store = null
    pluginsState.loaded = false
    pluginsState.loading = false
    pluginsState.storeLoading = true
    pluginsState.error = 'Could not reach the server (HTTP 502).'

    render(PluginsTab, {})
    const installedPanel = () => screen.getByRole('tabpanel', { name: /^Installed/ })
    expect(
      within(installedPanel()).getByRole('heading', { name: 'Could not load plugins' }),
    ).toBeInTheDocument()
    expect(within(installedPanel()).queryByText('Loading installed plugins')).toBeNull()
    expect(within(installedPanel()).getByRole('button', { name: 'Try again' })).toBeEnabled()

    // Now start cleanly loaded with 0 sources (`store = []`), add the first source, and fail the post-add store load.
    pluginsState.loaded = true
    pluginsState.error = ''
    pluginsState.storeLoading = false
    pluginsState.store = []
    vi.mocked(pluginsApi.addIndex).mockResolvedValueOnce({
      id: 'idx-err',
      url: 'https://plugins.example.com/index.json',
      name: 'Examples',
      last_error: null,
    })
    vi.mocked(pluginsApi.store).mockRejectedValueOnce(
      new ApiError(502, 'Could not reach the server (HTTP 502).'),
    )

    await user.click(
      await within(installedPanel()).findByRole('button', { name: 'Add store source' }),
    )
    await user.type(screen.getByLabelText('Store index URL'), 'https://plugins.example.com/index.json')
    await user.click(screen.getByRole('button', { name: 'Add index' }))
    await waitFor(() => expect(pluginsApi.addIndex).toHaveBeenCalledTimes(1))

    await user.click(screen.getByRole('tab', { name: /Installed/ }))
    const browseBtn = await within(installedPanel()).findByRole('button', { name: 'Browse store' })
    await user.click(browseBtn)

    const storePanel = screen.getByRole('tabpanel', { name: /^Store/ })
    expect(
      await within(storePanel).findByRole('heading', { name: 'Could not load the plugin store' }),
    ).toBeInTheDocument()
    expect(
      within(storePanel).queryByRole('heading', { name: 'No plugin store sources added' }),
    ).toBeNull()
    expect(within(storePanel).getByRole('button', { name: 'Try again' })).toBeEnabled()
  })

  // FR-PLUGIN-107: hide Refresh and the store-checking strip while loading or when no store source is available
  // (whether or not plugins are already installed), across all tabs.
  it('hides Refresh and the store-checking strip while loading and whenever no store source is available', async () => {
    pluginsState.indexes = []
    pluginsState.store = null
    pluginsState.loaded = false
    pluginsState.loading = true
    pluginsState.storeLoading = true

    const { rerender } = render(PluginsTab, {
      pluginsRoute: { tab: 'installed' },
    })

    // Initial loading before store sources are known must not render Refresh or the checking strip.
    expect(
      screen.queryByRole('button', { name: /Refresh|Checking indexes and updates/i }),
    ).toBeNull()
    expect(screen.queryByText('Checking store indexes for plugin updates')).toBeNull()

    // Loaded with 0 sources and existing installed plugins still omits Refresh on every tab.
    pluginsState.loaded = true
    pluginsState.loading = false
    pluginsState.storeLoading = false
    pluginsState.store = []
    await waitFor(() => {
      expect(screen.getByRole('list', { name: 'Installed plugins' })).toBeInTheDocument()
    })
    expect(screen.queryByRole('button', { name: /Refresh/i })).toBeNull()

    await rerender({ pluginsRoute: { tab: 'store' } })
    expect(screen.queryByRole('button', { name: /Refresh/i })).toBeNull()

    await rerender({ pluginsRoute: { tab: 'sources' } })
    expect(screen.queryByRole('button', { name: /Refresh/i })).toBeNull()

    // Loaded with 0 sources and 0 installed plugins also omits Refresh.
    pluginsState.installations = []
    await rerender({ pluginsRoute: { tab: 'installed' } })
    expect(screen.queryByRole('button', { name: /Refresh/i })).toBeNull()
  })

  // FR-PLUGIN-107: Refresh appears once a store source is added, stays focusable via aria-disabled
  // while busy/offline, disappears when the last source is removed, and restores focus cleanly.
  it('shows Refresh once a store source exists, hides it after removing the last source, and restores focus', async () => {
    const user = userEvent.setup()
    pluginsState.installations = []
    pluginsState.indexes = []
    pluginsState.store = []
    pluginsState.loaded = true
    pluginsState.loading = false

    const pendingFirstStore: { resolve: (value: StoreResponse) => void } = {
      resolve: () => {},
    }
    vi.mocked(pluginsApi.addIndex)
      .mockResolvedValueOnce({
        id: 'idx-1',
        url: 'https://plugins.example.com/index.json',
        name: 'Examples',
        last_error: null,
      })
      .mockResolvedValueOnce({
        id: 'idx-2',
        url: 'https://extra.example.com/index.json',
        name: 'Extra',
        last_error: null,
      })
      .mockResolvedValueOnce({
        id: 'idx-3',
        url: 'https://third.example.com/index.json',
        name: 'Third',
        last_error: null,
      })
    vi.mocked(pluginsApi.store).mockImplementationOnce(
      () =>
        new Promise<StoreResponse>((resolve) => {
          pendingFirstStore.resolve = resolve
        }),
    )

    const { rerender } = render(PluginsTab, {})
    expect(screen.queryByRole('button', { name: /Refresh/i })).toBeNull()

    // Add first store source; Refresh appears immediately in busy aria-disabled state.
    await user.click(screen.getByRole('tab', { name: /Sources/ }))
    const urlInput = screen.getByLabelText('Store index URL')
    await user.type(urlInput, 'https://plugins.example.com/index.json')
    await user.click(screen.getByRole('button', { name: 'Add index' }))

    const checkingBtn = await screen.findByRole('button', { name: 'Checking indexes and updates' })
    expect(checkingBtn).toHaveAttribute('aria-disabled', 'true')
    expect(checkingBtn).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByText('Checking store indexes for plugin updates')).toBeInTheDocument()

    // Clicking or pressing Enter/Space while busy keeps focus on Refresh without extra fetches.
    const storeCallsWhileBusy = vi.mocked(pluginsApi.store).mock.calls.length
    checkingBtn.focus()
    expect(checkingBtn).toHaveFocus()
    await user.click(checkingBtn)
    await user.keyboard('{Enter} ')
    expect(checkingBtn).toHaveFocus()
    expect(vi.mocked(pluginsApi.store).mock.calls.length).toBe(storeCallsWhileBusy)

    pendingFirstStore.resolve({
      indexes: [
        {
          id: 'idx-1',
          url: 'https://plugins.example.com/index.json',
          name: 'Examples',
          error: null,
          plugins: [],
        },
      ],
      updates: [],
    })
    const refreshBtn = await screen.findByRole('button', { name: 'Refresh' })
    expect(refreshBtn).not.toHaveAttribute('aria-disabled')

    // Offline keeps Refresh visible & focusable with aria-disabled="true" while ignoring click/Enter/Space.
    await rerender({ online: false })
    expect(refreshBtn).toHaveAttribute('aria-disabled', 'true')
    refreshBtn.focus()
    expect(refreshBtn).toHaveFocus()
    await user.click(refreshBtn)
    await user.keyboard('{Enter} ')
    expect(pluginsApi.installations).not.toHaveBeenCalled()
    await rerender({ online: true })

    // Clicking Refresh retains focus during an in-flight reload and reloads installations, indexes, and store.
    const pendingRefreshStore: { resolve: (value: StoreResponse) => void } = {
      resolve: () => {},
    }
    vi.mocked(pluginsApi.installations).mockResolvedValueOnce({ secret_key: false, installations: [] })
    vi.mocked(pluginsApi.indexes).mockResolvedValueOnce([
      {
        id: 'idx-1',
        url: 'https://plugins.example.com/index.json',
        name: 'Examples',
        last_error: null,
      },
    ])
    vi.mocked(pluginsApi.store).mockImplementationOnce(
      () =>
        new Promise<StoreResponse>((resolve) => {
          pendingRefreshStore.resolve = resolve
        }),
    )
    refreshBtn.focus()
    await user.click(refreshBtn)
    await waitFor(() => expect(pluginsApi.installations).toHaveBeenCalledTimes(1))
    expect(pluginsApi.indexes).toHaveBeenCalledTimes(1)
    const inFlightRefreshBtn = screen.getByRole('button', { name: 'Checking indexes and updates' })
    expect(inFlightRefreshBtn).toHaveFocus()
    expect(inFlightRefreshBtn).toHaveAttribute('aria-disabled', 'true')
    expect(inFlightRefreshBtn).toHaveAttribute('aria-busy', 'true')
    await user.keyboard('{Enter} ')
    expect(pluginsApi.installations).toHaveBeenCalledTimes(1)
    pendingRefreshStore.resolve({
      indexes: [
        {
          id: 'idx-1',
          url: 'https://plugins.example.com/index.json',
          name: 'Examples',
          error: null,
          plugins: [],
        },
      ],
      updates: [],
    })
    await screen.findByRole('button', { name: 'Refresh' })
    expect(refreshBtn).toHaveFocus()

    // Add a second and third store source so we can test removing middle/last rows and the final source.
    vi.mocked(pluginsApi.store).mockResolvedValueOnce({
      indexes: [
        {
          id: 'idx-1',
          url: 'https://plugins.example.com/index.json',
          name: 'Examples',
          error: null,
          plugins: [],
        },
        {
          id: 'idx-2',
          url: 'https://extra.example.com/index.json',
          name: 'Extra',
          error: null,
          plugins: [],
        },
      ],
      updates: [],
    })
    await user.type(urlInput, 'https://extra.example.com/index.json')
    await user.click(screen.getByRole('button', { name: 'Add index' }))
    expect(await screen.findByRole('button', { name: /Remove the index Extra/ })).toBeInTheDocument()

    vi.mocked(pluginsApi.store).mockResolvedValueOnce({
      indexes: [
        {
          id: 'idx-1',
          url: 'https://plugins.example.com/index.json',
          name: 'Examples',
          error: null,
          plugins: [],
        },
        {
          id: 'idx-2',
          url: 'https://extra.example.com/index.json',
          name: 'Extra',
          error: null,
          plugins: [],
        },
        {
          id: 'idx-3',
          url: 'https://third.example.com/index.json',
          name: 'Third',
          error: null,
          plugins: [],
        },
      ],
      updates: [],
    })
    await user.type(urlInput, 'https://third.example.com/index.json')
    await user.click(screen.getByRole('button', { name: 'Add index' }))
    expect(await screen.findByRole('button', { name: /Remove the index Third/ })).toBeInTheDocument()

    // Cancelling removal keeps Refresh visible and all sources intact.
    await user.click(screen.getByRole('button', { name: /Remove the index Examples/ }))
    closeConfirm()
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument()

    // Removing the trailing row (index 2 of 3) focuses the previous row's Remove button (Extra).
    vi.mocked(pluginsApi.removeIndex).mockResolvedValueOnce(undefined)
    vi.mocked(pluginsApi.store).mockResolvedValueOnce({
      indexes: [
        {
          id: 'idx-1',
          url: 'https://plugins.example.com/index.json',
          name: 'Examples',
          error: null,
          plugins: [],
        },
        {
          id: 'idx-2',
          url: 'https://extra.example.com/index.json',
          name: 'Extra',
          error: null,
          plugins: [],
        },
      ],
      updates: [],
    })
    await user.click(screen.getByRole('button', { name: /Remove the index Third/ }))
    await runConfirm()
    const extraRemoveBtn = screen.getByRole('button', { name: /Remove the index Extra/ })
    await waitFor(() => expect(extraRemoveBtn).toHaveFocus())
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument()

    // Removing the first of two remaining sources focuses the next source's Remove button (Extra).
    vi.mocked(pluginsApi.removeIndex).mockResolvedValueOnce(undefined)
    vi.mocked(pluginsApi.store).mockResolvedValueOnce({
      indexes: [
        {
          id: 'idx-2',
          url: 'https://extra.example.com/index.json',
          name: 'Extra',
          error: null,
          plugins: [],
        },
      ],
      updates: [],
    })
    await user.click(screen.getByRole('button', { name: /Remove the index Examples/ }))
    await runConfirm()
    const remainingRemoveBtn = screen.getByRole('button', { name: /Remove the index Extra/ })
    await waitFor(() => expect(remainingRemoveBtn).toHaveFocus())
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument()

    // Removing the last store source hides Refresh immediately and focuses the Store index URL input.
    vi.mocked(pluginsApi.removeIndex).mockResolvedValueOnce(undefined)
    vi.mocked(pluginsApi.store).mockResolvedValueOnce({ indexes: [], updates: [] })
    await user.click(remainingRemoveBtn)
    await runConfirm()

    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /Refresh|Checking indexes and updates/i }),
      ).toBeNull()
    })
    expect(screen.queryByText('Checking store indexes for plugin updates')).toBeNull()
    await waitFor(() => expect(urlInput).toHaveFocus())
  })

  // FR-PLUGIN-107: if Refresh itself holds focus when store sources vanish, focus moves cleanly inside Plugins.
  it('moves focus to the active tab or Plugins heading when a focused Refresh button disappears', async () => {
    const user = userEvent.setup()
    pluginsState.loaded = true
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

    const { rerender } = render(PluginsTab, {
      pluginsRoute: { tab: 'installed' },
    })

    // Focus and activate Refresh; server reports all store sources were removed elsewhere.
    const refreshBtn = screen.getByRole('button', { name: 'Refresh' })
    refreshBtn.focus()
    expect(refreshBtn).toHaveFocus()

    vi.mocked(pluginsApi.installations).mockResolvedValueOnce({
      secret_key: false,
      installations: pluginsState.installations,
    })
    vi.mocked(pluginsApi.indexes).mockResolvedValueOnce([])
    vi.mocked(pluginsApi.store).mockResolvedValueOnce({ indexes: [], updates: [] })

    await user.click(refreshBtn)
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Refresh/i })).toBeNull()
    })
    expect(screen.getByRole('tab', { name: /^Installed/ })).toHaveFocus()

    // On a nested plugin detail view (no TabList), focus falls back to the Plugins heading.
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
    await rerender({
      pluginsRoute: { tab: 'installed', id: 'a' },
    })
    const detailRefreshBtn = screen.getByRole('button', { name: 'Refresh' })
    detailRefreshBtn.focus()
    expect(detailRefreshBtn).toHaveFocus()

    pluginsState.indexes = []
    pluginsState.store = []
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Refresh/i })).toBeNull()
    })
    expect(screen.getByRole('heading', { name: 'Plugins', level: 3 })).toHaveFocus()
  })
})
