import { render, screen, waitFor, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/plugins', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/plugins')>()
  return {
    ...actual,
    pluginsApi: {
      ...actual.pluginsApi,
      update: vi.fn(),
      logs: vi.fn(),
      store: vi.fn(),
      addIndex: vi.fn(),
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

import { type Installation, pluginsApi } from '@/lib/api/plugins'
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
 */

const SAMPLE_SVG_ICON =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI+PGNpcmNsZSBjeD0iOCIgY3k9IjgiIHI9IjYiLz48L3N2Zz4='

function installation(overrides: Partial<Installation>): Installation {
  return {
    id: 'inst',
    alias: 'weather',
    plugin_id: 'planrs-examples.weather',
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

function row(alias: string): HTMLElement {
  const list = screen.getByRole('list', { name: 'Installed plugins' })
  const item = within(list)
    .getAllByRole('listitem')
    .find((entry) => within(entry).queryByText(alias, { selector: 'code' }))
  if (!item) throw new Error(`No row for ${alias}`)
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
      installation({ id: 'a', alias: 'weather', icon: SAMPLE_SVG_ICON }),
      installation({
        id: 'b',
        alias: 'chat',
        plugin_id: 'acme.chat',
        name: 'Chat',
        enabled: false,
        disabled_reason: 'admin',
      }),
      installation({
        id: 'c',
        alias: 'broken',
        plugin_id: 'acme.broken',
        name: 'Broken',
        enabled: false,
        disabled_reason: 'load_failed',
        load_error: { step: 'compile', message: 'not a component', at: '2026-12-04T10:00:00Z' },
      }),
    ]
    vi.mocked(pluginsApi.update).mockReset()
    vi.mocked(pluginsApi.logs).mockReset()
    vi.mocked(pluginsApi.logs).mockResolvedValue([])
    vi.mocked(pluginsApi.store).mockReset()
    vi.mocked(pluginsApi.addIndex).mockReset()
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
    const weatherRow = row('weather')
    const on = within(weatherRow).getByRole('checkbox', { name: /^On/ })
    expect(on).toBeChecked()
    expect(on).toHaveAccessibleDescription('On')
    expect(on).toHaveAttribute('switch')
    // Weather carries a bundled SVG data-URI icon.
    const img = weatherRow.querySelector('img')
    expect(img).toHaveAttribute('src', SAMPLE_SVG_ICON)

    // Chat has no icon and falls back to the default generic plugin icon SVG.
    const chatRow = row('chat')
    expect(chatRow.querySelector('img')).toBeNull()
    expect(chatRow.querySelector('[data-fallback="true"] svg')).not.toBeNull()
    expect(within(chatRow).getByRole('checkbox', { name: /^On/ })).not.toBeChecked()
    expect(within(chatRow).getByText('Turned off by an administrator')).toBeInTheDocument()

    const failed = within(row('broken'))
    expect(failed.getByText(/Failed to load \(compile\): not a component/)).toBeInTheDocument()
    expect(failed.getByText((_, element) => element?.tagName === 'TIME')).toHaveAttribute(
      'datetime',
      '2026-12-04T10:00:00Z',
    )
  })

  // FR-PLUGIN-058
  it('shows how many bytes each stores of its limit', () => {
    render(PluginsTab, {})
    expect(within(row('weather')).getByText(/Storage: 2(\.0)? KB of 16(\.0)? KB/i)).toBeInTheDocument()
  })

  // FR-PLUGIN-022
  it('turns an installation on, and keeps it off with why when it fails to load', async () => {
    const user = userEvent.setup()
    vi.mocked(pluginsApi.update).mockResolvedValueOnce(
      installation({
        id: 'b',
        alias: 'chat',
        plugin_id: 'acme.chat',
        name: 'Chat',
        enabled: false,
        disabled_reason: 'load_failed',
        load_error: { step: 'link', message: 'missing import', at: '2026-12-04T11:00:00Z' },
      }),
    )
    render(PluginsTab, {})
    await user.click(within(row('chat')).getByRole('checkbox', { name: /^On/ }))
    expect(pluginsApi.update).toHaveBeenCalledWith('b', { enabled: true })
    expect(await within(row('chat')).findByText(/Failed to load \(link\): missing import/)).toBeInTheDocument()
    expect(within(row('chat')).getByRole('checkbox', { name: /^On/ })).not.toBeChecked()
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
    expect(within(row('weather')).queryByRole('button', { name: /Logs of weather/ })).toBeNull()

    // Open Weather's extension detail page (no background activity -> logs shown straight away).
    await user.click(within(row('weather')).getByRole('button', { name: 'Manage weather' }))
    expect(screen.getByRole('button', { name: /Back to plugins/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Logs of weather/ })).toBeNull()

    const log = await screen.findByRole('region', { name: "Lines of weather's log" })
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
              installed: ['weather'],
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
          alias: 'weather',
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
    expect(within(row('weather')).getByText(/Update available: v0\.1\.0 → v2\.0\.0/)).toBeInTheDocument()
    expect(within(row('weather')).getByText(/v2\.0\.0 major update/)).toBeInTheDocument()
    expect(
      within(row('weather')).getByRole('button', { name: /Review update/ }),
    ).toBeEnabled()

    // Installed tab filter isolates plugins with updates available (FR-PLUGIN-086).
    const installedFilterGroup = screen.getByRole('group', {
      name: 'Filter installed plugins by status',
    })
    await user.click(within(installedFilterGroup).getByRole('button', { name: /Updates available/ }))
    const installedList = screen.getByRole('list', { name: 'Installed plugins' })
    expect(within(installedList).getByText('weather', { selector: 'code' })).toBeInTheDocument()
    expect(within(installedList).queryByText('chat', { selector: 'code' })).toBeNull()
    await user.click(within(installedFilterGroup).getByRole('button', { name: /Failed/ }))
    expect(within(installedList).getByText('broken', { selector: 'code' })).toBeInTheDocument()
    expect(within(installedList).queryByText('weather', { selector: 'code' })).toBeNull()
    await user.click(within(installedFilterGroup).getByRole('button', { name: /^All/ }))

    // Switch to Store tab.
    await user.click(screen.getByRole('tab', { name: /Store/ }))
    expect(await screen.findByText('Installed as weather')).toBeInTheDocument()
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
    expect(screen.queryByRole('button', { name: /Logs of weather/ })).toBeNull()
    expect(
      await screen.findByRole('region', { name: "Lines of weather's log" }),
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
    const weatherRow = row('weather')
    expect(await within(weatherRow).findByText('Latest')).toBeInTheDocument()
    expect(screen.queryByText(/All installed plugins are up to date/)).toBeNull()
    // When enabled, the pill switch itself indicates On without a duplicate visible On status line.
    expect(within(weatherRow).queryByText('Turned off by an administrator')).toBeNull()

    await user.click(within(weatherRow).getByRole('button', { name: 'Manage weather' }))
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
      alias: 'healthcheck',
      plugin_id: 'planrs-examples.healthcheck',
      name: 'Healthcheck Monitor',
      capabilities: ['automations', 'background', 'triggers'],
      limits: {
        memory_mib: 16,
        call_timeout_ms: 10_000,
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

    const hcRow = row('healthcheck')
    expect(within(hcRow).getByText('Background: Failed')).toBeInTheDocument()
    expect(within(hcRow).getByText('Background activity')).toBeInTheDocument()
    expect(within(hcRow).getByText('Triggers')).toBeInTheDocument()

    await user.click(within(hcRow).getByRole('button', { name: 'Manage healthcheck' }))
    expect(screen.getByRole('heading', { name: 'Activity' })).toBeInTheDocument()
    // FR-PLUGIN-064: When a persistent background activity is present, Logs stay collapsed by default until expanded.
    const logsToggle = screen.getByRole('button', { name: /Logs of healthcheck/ })
    expect(logsToggle).toHaveAttribute('aria-expanded', 'false')
    expect(pluginsApi.logs).not.toHaveBeenCalled()
    await user.click(logsToggle)
    expect(logsToggle).toHaveAttribute('aria-expanded', 'true')
    expect(
      await screen.findByRole('region', { name: "Lines of healthcheck's log" }),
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
      'healthcheck.health_changed(target: url)',
      'healthcheck.check_now(target: url)',
      'healthcheck.acknowledge(target: url)',
    ])

    // Expand the trigger card to reveal Inputs and pretty-formatted schema with comments above fields.
    const triggerCardBtn = within(apiList).getByRole('button', {
      name: /healthcheck\.health_changed/,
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
    expect(apiCardHeadings()).toEqual(['healthcheck.check_now(target: url)'])
    const queryCardBtn = within(apiList).getByRole('button', { name: /healthcheck\.check_now/ })
    await user.click(queryCardBtn)
    expect(screen.getByLabelText('Outputs schema of check_now').textContent).toBe(
      '{\n  // The monitored URL.\n  target: url,\n  healthy: bool,\n  latency_ms: int\n}',
    )
    await user.click(within(kindGroup).getByRole('button', { name: /Actions/ }))
    expect(apiCardHeadings()).toEqual(['healthcheck.acknowledge(target: url)'])
    await user.click(within(kindGroup).getByRole('button', { name: /^All/ }))

    // Sort by name A–Z and Z–A across all types in the unified list.
    const sortSelect = screen.getByRole('combobox', { name: 'Sort automation API' })
    await user.selectOptions(sortSelect, 'name-asc')
    expect(apiCardHeadings()).toEqual([
      'healthcheck.acknowledge(target: url)',
      'healthcheck.check_now(target: url)',
      'healthcheck.health_changed(target: url)',
    ])
    await user.selectOptions(sortSelect, 'name-desc')
    expect(apiCardHeadings()).toEqual([
      'healthcheck.health_changed(target: url)',
      'healthcheck.check_now(target: url)',
      'healthcheck.acknowledge(target: url)',
    ])

    // Filter by field name across payload/return schemas.
    const apiSearch = screen.getByRole('searchbox', { name: /Filter triggers, queries, and actions/ })
    await user.type(apiSearch, 'latency_ms')
    expect(apiCardHeadings()).toEqual(['healthcheck.check_now(target: url)'])
    await user.clear(apiSearch)

    // Separate collapsible Settings (plugin config) and Sandbox (background, network, limits, storage) sections.
    const settingsBtn = screen.getByRole('button', { name: /Settings of healthcheck/ })
    expect(settingsBtn).toHaveAttribute('aria-expanded', 'false')
    await user.click(settingsBtn)
    expect(settingsBtn).toHaveAttribute('aria-expanded', 'true')
    const settingsForm = screen.getByRole('form', { name: 'Settings of healthcheck' })
    expect(within(settingsForm).getByLabelText('Expected HTTP status codes')).toBeInTheDocument()
    expect(within(settingsForm).queryByText('Network & limits')).toBeNull()
    expect(within(settingsForm).queryByText('Storage')).toBeNull()
    expect(within(settingsForm).getByRole('button', { name: 'Save settings' })).toBeInTheDocument()

    const sandboxBtn = screen.getByRole('button', { name: /Sandbox of healthcheck/ })
    expect(sandboxBtn).toHaveAttribute('aria-expanded', 'false')
    await user.click(sandboxBtn)
    expect(sandboxBtn).toHaveAttribute('aria-expanded', 'true')
    const sandboxForm = screen.getByRole('form', { name: 'Sandbox of healthcheck' })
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
    await user.click(screen.getByRole('button', { name: /Restart background of healthcheck/ }))
    expect(pluginsApi.restartBackground).toHaveBeenCalledWith('hc-1')
    expect(await screen.findByText('Running')).toBeInTheDocument()
    expect(screen.queryByText(/Last error:/)).toBeNull()
  })

  // FR-NAV-012: deep-path route synchronization and unknown-alias canonical fallback.
  it('syncs controlled Plugins deep-path routes and canonicalizes unknown aliases once loaded', async () => {
    const user = userEvent.setup()
    pluginsState.loaded = true
    const onSelectPluginsRoute = vi.fn()
    const { rerender } = render(PluginsTab, {
      pluginsRoute: { tab: 'installed', alias: 'missing-alias' },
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
    expect(within(row('weather')).queryByRole('button', { name: 'Settings of weather' })).toBeNull()
    await user.click(within(row('weather')).getByRole('button', { name: 'Manage weather' }))
    expect(onSelectPluginsRoute).toHaveBeenCalledWith(
      { tab: 'installed', alias: 'weather' },
      undefined,
    )

    // Deep-path settings route toggles cleanly from inside the detail view when a plugin has config.
    pluginsState.installations = [
      installation({
        id: 'a',
        alias: 'weather',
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
      pluginsRoute: { tab: 'installed', alias: 'weather' },
      onSelectPluginsRoute,
    })
    onSelectPluginsRoute.mockClear()
    await user.click(screen.getByRole('button', { name: /Settings of weather/ }))
    expect(onSelectPluginsRoute).toHaveBeenCalledWith(
      { tab: 'installed', alias: 'weather', settings: true },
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
      alias: 'grammar',
      plugin_id: 'acme.grammar',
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
    expect(screen.queryByRole('button', { name: /Logs of grammar/ })).toBeNull()
    expect(
      await screen.findByRole('region', { name: "Lines of grammar's log" }),
    ).toBeInTheDocument()
    expect(screen.getByText('Installed Grammar Helper as grammar.')).toHaveAttribute(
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
      pluginsRoute: { tab: 'installed', alias: 'weather', update: true },
      onSelectPluginsRoute,
    })
    await waitFor(() => {
      expect(onSelectPluginsRoute).toHaveBeenCalledWith(
        { tab: 'installed', alias: 'weather' },
        { replace: true },
      )
    })
  })
})
