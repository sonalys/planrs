import { render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/plugins', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/plugins')>()
  return {
    ...actual,
    pluginsApi: { ...actual.pluginsApi, update: vi.fn(), logs: vi.fn(), store: vi.fn() },
  }
})
vi.mock('@/lib/app/plugins/pluginCatalog.svelte', () => ({ refreshPluginCatalog: vi.fn(async () => {}) }))

import { type Installation, pluginsApi } from '@/lib/api/plugins'
import { LOG_POLL_MS, pluginsState } from '@/lib/app/plugins/plugins.svelte'
import PluginsTab from './PluginsTab.svelte'

/*
 * Requirements: administrators see each installation's state — on, turned
 * off by an administrator, or failed to load with the step, the reason, and
 * when (FR-PLUGIN-023) — turn it on and off (FR-PLUGIN-022), see how many
 * bytes it stores of its limit (FR-PLUGIN-058), and read its log, which adds
 * new lines while it is open (FR-PLUGIN-064); the store lists each plugin's
 * versions and the aliases that install it (FR-PLUGIN-004).
 */

function installation(overrides: Partial<Installation>): Installation {
  return {
    id: 'inst',
    alias: 'weather',
    plugin_id: 'planrs-examples.weather',
    name: 'Weather',
    summary: '',
    version: '0.1.0',
    sha256: 'abc',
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
  const item = screen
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
    pluginsState.indexes = []
    pluginsState.store = null
    pluginsState.installations = [
      installation({ id: 'a', alias: 'weather' }),
      installation({ id: 'b', alias: 'chat', name: 'Chat', enabled: false, disabled_reason: 'admin' }),
      installation({
        id: 'c',
        alias: 'broken',
        name: 'Broken',
        enabled: false,
        disabled_reason: 'load_failed',
        load_error: { step: 'compile', message: 'not a component', at: '2026-12-04T10:00:00Z' },
      }),
    ]
    vi.mocked(pluginsApi.update).mockReset()
    vi.mocked(pluginsApi.logs).mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // FR-PLUGIN-023
  it('shows each installation as on, turned off, or failed to load with step, reason, and when', () => {
    render(PluginsTab, {})
    const on = within(row('weather')).getByRole('checkbox', { name: /^On/ })
    expect(on).toBeChecked()
    expect(on).toHaveAccessibleDescription('On')
    expect(on).toHaveAttribute('switch')

    expect(within(row('chat')).getByRole('checkbox', { name: /^On/ })).not.toBeChecked()
    expect(within(row('chat')).getByText('Turned off by an administrator')).toBeInTheDocument()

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

  // FR-PLUGIN-064
  it('opens the log, newest last, and adds new lines while it is open', async () => {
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
    const toggle = within(row('weather')).getByRole('button', { name: 'Log of weather' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const log = await screen.findByRole('region', { name: "Lines of weather's log" })
    expect(await within(log).findByText('boom')).toBeInTheDocument()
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

  // FR-PLUGIN-004
  it('lists the store with versions and the aliases that install each plugin', async () => {
    const user = userEvent.setup()
    vi.mocked(pluginsApi.store).mockResolvedValueOnce([
      {
        id: 'idx',
        url: 'https://plugins.example.com/index.json',
        name: 'Examples',
        error: null,
        plugins: [
          {
            id: 'planrs-examples.weather',
            name: 'Weather',
            versions: [
              { version: '0.1.0', sha256: 'a', size: 1000, host: 'h' },
              { version: '0.2.0', sha256: 'b', size: 2000, host: 'h' },
            ],
            installed: ['weather'],
          },
        ],
      },
      { id: 'bad', url: 'https://bad.example.com/index.json', error: 'the signature does not verify', plugins: [] },
    ])
    render(PluginsTab, {})
    await user.click(screen.getByRole('button', { name: 'Open the store' }))
    expect(await screen.findByText('Installed as weather')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Version' })).toHaveValue('0.2.0')
    expect(screen.getByText(/could not be read: the signature does not verify/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Install… Weather' })).toBeEnabled()
  })

  // FR-PLUGIN-002, FR-PLUGIN-004: the index list reads the server's `last_error`.
  it('shows why an added index could not be read the last time', () => {
    pluginsState.indexes = [
      {
        id: 'idx',
        url: 'https://plugins.example.com/index.json',
        name: 'Examples',
        added_at: '2026-12-04T10:00:00Z',
        last_error: 'the signature does not verify',
      },
      { id: 'ok', url: 'https://ok.example.com/index.json', name: 'Fine', last_error: null },
    ]
    render(PluginsTab, {})
    const indexes = screen.getByRole('region', { name: 'Indexes' })
    expect(
      within(indexes).getByText('It could not be read: the signature does not verify'),
    ).toBeInTheDocument()
    expect(within(indexes).getAllByText(/could not be read/)).toHaveLength(1)
  })

  // FR-PLUGIN-001
  it('says when plugins are turned off on the server', () => {
    pluginsState.off = true
    render(PluginsTab, {})
    expect(screen.getByText(/Plugins are turned off on this server/)).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /Installed plugins/ })).toBeNull()
  })
})
