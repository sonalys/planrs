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
      inspectUpdate: vi.fn(),
      upgrade: vi.fn(),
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
    limits: { memory_mib: 16, call_timeout_ms: 10000, requests_per_call: 2, storage_bytes: 16384 },
    storage: { used: 2048, limit: 16384 },
    manifest: { plugin: { id: 'x', name: 'Weather', version: '0.1.0', host: 'h' } },
    functions: [],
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
    vi.mocked(pluginsApi.store).mockReset()
    vi.mocked(pluginsApi.addIndex).mockReset()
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

  // FR-PLUGIN-064: logs live only on the extension's page, collapsed by default, using shared Select.
  it('keeps logs collapsed on the extension page until expanded, uses shared Select, and polls live', async () => {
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
    expect(within(row('weather')).queryByRole('button', { name: /Log of weather/ })).toBeNull()

    // Open Weather's extension detail page.
    await user.click(within(row('weather')).getByRole('button', { name: 'Manage weather' }))
    expect(screen.getByRole('button', { name: /Back to plugins/ })).toBeInTheDocument()

    // Log disclosure starts collapsed and does not poll until expanded.
    const toggle = screen.getByRole('button', { name: /Log of weather/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(pluginsApi.logs).not.toHaveBeenCalled()

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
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

    await user.click(toggle)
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

    // Manage button on an installed Store card opens its dedicated extension page.
    await user.click(screen.getByRole('button', { name: 'All capabilities' }))
    await user.click(screen.getByRole('button', { name: /Manage Weather/ }))
    expect(screen.getByRole('button', { name: /Back to plugins/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Log of weather/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
  })

  // FR-PLUGIN-087: clearly reports when all installed plugins are up to date.
  it('shows an explicit up-to-date status once store indexes are checked with zero updates', async () => {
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
    expect(await screen.findByText(/All installed plugins are up to date/)).toBeInTheDocument()
    expect(within(row('weather')).getByText('Up to date')).toBeInTheDocument()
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
})
