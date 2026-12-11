import { render, screen, waitFor, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/plugins', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/plugins')>()
  return {
    ...actual,
    pluginsApi: {
      ...actual.pluginsApi,
      inspect: vi.fn(),
      inspectUpdate: vi.fn(),
      install: vi.fn(),
      upgrade: vi.fn(),
    },
  }
})
vi.mock('@/lib/app/plugins/pluginCatalog.svelte', () => ({
  refreshPluginCatalog: vi.fn(async () => {}),
}))

import {
  type AvailableUpdate,
  type Inspection,
  type Installation,
  type PluginSetting,
  type UpdateInspection,
  PluginProblemsError,
  pluginsApi,
} from '@/lib/api/plugins'
import PluginInstallView from './PluginInstallView.svelte'

/*
 * Requirements:
 * - FR-PLUGIN-100: installs and update reviews render on a full-page inline
 *   screen (no modal <dialog>) matching the installed plugin detail page, with
 *   a Hero card, inline Configuration & Permissions/Sandbox cards, floating
 *   Developer signature popover and collapsible Resource limits section, and
 *   the unified Automation API explorer.
 * - FR-PLUGIN-010, FR-PLUGIN-013: inspects a version and shows its automation
 *   API with automation-language types, or every problem stopping install.
 * - FR-PLUGIN-015: server-refused field problems show at their control and
 *   clear once edited (auto-expanding collapsed sections when needed).
 * - FR-PLUGIN-016, FR-PLUGIN-048: network destination grants, added hosts,
 *   wildcard hosts (`*`, `*.domain`), and limits are submitted with install/update.
 * - FR-PLUGIN-030, FR-PLUGIN-031, FR-PLUGIN-032: settings controls in groups,
 *   post-interaction validation, secret set/replace/clear without echo, and
 *   disabled secret inputs when the server has no secret key.
 * - FR-PLUGIN-080: developer signature verification, fingerprint visibility in
 *   an anchored floating popover, and optional expected public key matching.
 * - FR-PLUGIN-083, FR-PLUGIN-084: pre-update breaking-change alerts and
 *   explicit confirmation before upgrading.
 * - FR-PLUGIN-090, FR-PLUGIN-092: transparent background activity summary,
 *   triggers, permission toggle, and rolling rate budgets.
 */

const DEV_KEY = 'Un4lRyYh1lzMznsIjsxfSdPGgTKPN65NlK6vogh8nrk='
const DEV_FP = '93e4:015a:ae89:02ad'

const settings: PluginSetting[] = [
  {
    key: 'name',
    kind: 'text',
    label: 'Name',
    required: true,
    max_length: 20,
    help: 'Shown in posts.',
  },
  { key: 'server', kind: 'link', label: 'Server', group: 'Connection' },
  {
    key: 'minutes',
    kind: 'integer',
    label: 'Minutes',
    min: 0,
    max: 120,
    default: 10,
  },
  { key: 'ratio', kind: 'number', label: 'Ratio' },
  { key: 'verbose', kind: 'boolean', label: 'Verbose', default: true },
  {
    key: 'units',
    kind: 'choice',
    label: 'Units',
    required: true,
    default: 'metric',
    options: [
      { value: 'metric', label: 'Metric' },
      { value: 'imperial', label: 'Imperial' },
    ],
  },
  { key: 'hosts', kind: 'texts', label: 'Hosts' },
  { key: 'api_key', kind: 'secret', label: 'API key', group: 'Connection' },
]

function installation(overrides: Partial<Installation> = {}): Installation {
  return {
    id: 'inst-1',
    plugin_id: 'planrs-examples.weather',
    plugin_name: 'Weather',
    name: 'Weather',
    summary: 'Forecasts from Open-Meteo.',
    version: '0.1.0',
    sha256: 'abc',
    public_key: DEV_KEY,
    public_key_fingerprint: DEV_FP,
    enabled: true,
    disabled_reason: null,
    load_error: null,
    revision: 1,
    settings: {
      name: 'Bot',
      minutes: 15,
      units: 'imperial',
      hosts: ['a', 'b'],
    },
    secrets: { api_key: true },
    grants: [
      {
        scheme: 'https',
        host: 'api.open-meteo.com',
        port: null,
        allow_private: false,
      },
    ],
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
    storage: { used: 0, limit: 16384 },
    manifest: {
      plugin: {
        id: 'planrs-examples.weather',
        name: 'Weather',
        version: '0.1.0',
        summary: 'Forecasts from Open-Meteo.',
        host: 'planrs:plugin@0.1.0',
      },
      config: settings,
      sandbox: {
        network: [
          { url: 'https://api.open-meteo.com' },
          { url: 'https://customer-api.open-meteo.com' },
        ],
      },
    },
    functions: [],
    triggers: [],
    background: null,
    created_at: '2026-12-04T10:00:00Z',
    updated_at: '2026-12-04T10:00:00Z',
    ...overrides,
  }
}

function defaultUpdate(current: Installation): AvailableUpdate {
  return {
    installation_id: current.id,
    name: current.name,
    plugin_id: current.plugin_id,
    current_version: current.version,
    latest_version: '0.2.0',
    index_id: 'idx',
    index_name: 'Examples',
    major_bump: false,
    host_changed: false,
    host_unsupported: false,
    key_mismatch: false,
  }
}

async function renderUpdateReview(
  overrides: Partial<Installation> = {},
  secretKey = true,
  inspectionOverrides: Partial<UpdateInspection> = {},
) {
  const current = installation(overrides)
  const update = defaultUpdate(current)
  vi.mocked(pluginsApi.inspectUpdate).mockResolvedValueOnce({
    sha256: 'def',
    public_key: DEV_KEY,
    public_key_fingerprint: DEV_FP,
    signature_verified: true,
    capabilities: ['automations'],
    manifest: {
      ...current.manifest,
      plugin: { ...current.manifest.plugin, version: update.latest_version },
    },
    functions: [],
    triggers: [],
    compatibility: {
      from_version: current.version,
      to_version: update.latest_version,
      has_breaking: false,
      changes: [],
    },
    problems: [],
    ...inspectionOverrides,
  })
  const ondone = vi.fn()
  const oncancel = vi.fn()
  render(PluginInstallView, {
    props: {
      target: { kind: 'update', installation: current, update },
      secretKey,
      ondone,
      oncancel,
    },
  })
  await screen.findByRole('button', { name: /Update/ })
  return { ondone, oncancel, current, update }
}

const upgrade = vi.mocked(pluginsApi.upgrade)

describe('the full-page settings, secrets, and sandbox form', () => {
  beforeEach(() => {
    upgrade.mockReset()
    vi.mocked(pluginsApi.inspect).mockReset()
    vi.mocked(pluginsApi.inspectUpdate).mockReset()
    vi.mocked(pluginsApi.install).mockReset()
  })

  // FR-PLUGIN-030, FR-PLUGIN-100
  it('renders inline without a modal dialog and draws each setting kind in its group with current values', async () => {
    await renderUpdateReview()
    expect(screen.queryByRole('dialog')).toBeNull()

    const general = screen.getByRole('group', { name: 'Settings' })
    const connection = screen.getByRole('group', { name: 'Connection' })

    const name = within(general).getByLabelText(/^Name/)
    expect(name).toHaveAttribute('type', 'text')
    expect(name).toHaveValue('Bot')
    expect(name).toBeRequired()
    expect(name).toHaveAttribute('maxlength', '20')
    expect(name).toHaveAccessibleDescription('Shown in posts.')

    expect(within(connection).getByLabelText('Server')).toHaveAttribute('type', 'url')

    const minutes = within(general).getByLabelText('Minutes')
    expect(minutes).toHaveAttribute('type', 'number')
    expect(minutes).toHaveAttribute('step', '1')
    expect(minutes).toHaveAttribute('min', '0')
    expect(minutes).toHaveAttribute('max', '120')
    expect(minutes).toHaveValue(15)

    expect(within(general).getByLabelText('Ratio')).toHaveAttribute('step', 'any')
    expect(within(general).getByLabelText('Verbose')).toBeChecked()
    expect(within(general).getByRole('checkbox', { name: 'Verbose' })).toBeInTheDocument()
    const unitsSelect = within(general).getByRole('combobox', { name: /^Units/ })
    expect(unitsSelect).toHaveValue('imperial')
    expect(unitsSelect.closest('.select-control')).not.toBeNull()
    expect(within(general).getByLabelText('Hosts')).toHaveValue('a\nb')
  })

  // FR-PLUGIN-030: errors only after interaction.
  it('shows an error once a changed field is left, and drops it once fixed', async () => {
    const user = userEvent.setup()
    await renderUpdateReview()
    const minutes = screen.getByLabelText('Minutes')
    expect(minutes).toHaveAttribute('aria-invalid', 'false')

    await user.clear(minutes)
    await user.type(minutes, '500')
    expect(screen.queryByText(/from 0 to 120/)).toBeNull()

    await user.tab()
    expect(minutes).toHaveAttribute('aria-invalid', 'true')
    expect(minutes).toHaveAccessibleDescription(/Enter a number from 0 to 120 for Minutes/)

    await user.clear(minutes)
    await user.type(minutes, '30')
    expect(minutes).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByText(/from 0 to 120/)).toBeNull()
  })

  // FR-PLUGIN-030
  it('does not submit a form that fails its constraints, and focuses the first invalid field', async () => {
    const user = userEvent.setup()
    await renderUpdateReview()
    await user.clear(screen.getByLabelText(/^Name/))
    await user.click(screen.getByRole('button', { name: 'Update plugin' }))
    expect(upgrade).not.toHaveBeenCalled()
    expect(screen.getByLabelText(/^Name/)).toHaveFocus()
    expect(screen.getByLabelText(/^Name/)).toHaveAttribute('aria-invalid', 'true')
  })

  // FR-PLUGIN-031, FR-PLUGIN-016
  it('shows a set secret only as set, replaces it, and submits grants and limits', async () => {
    const user = userEvent.setup()
    await renderUpdateReview()
    expect(screen.getByText('Set')).toBeInTheDocument()
    expect(screen.queryByLabelText('API key')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Replace API key' }))
    const field = screen.getByLabelText('API key')
    expect(field).toHaveAttribute('type', 'password')
    expect(field).toHaveValue('')
    const show = screen.getByRole('button', { name: 'Show API key' })
    expect(show).toHaveAttribute('aria-pressed', 'false')
    await user.click(show)
    expect(show).toHaveAttribute('aria-pressed', 'true')
    expect(field).toHaveAttribute('type', 'text')

    await user.type(field, 'new-key')
    upgrade.mockResolvedValueOnce(installation({ version: '0.2.0', revision: 2 }))
    await user.click(screen.getByRole('button', { name: 'Update plugin' }))
    expect(upgrade).toHaveBeenCalledTimes(1)
    const [, patch] = upgrade.mock.calls[0]
    expect(patch.secrets).toEqual({ api_key: 'new-key' })
    expect(patch.settings).not.toHaveProperty('api_key')
    expect(patch.settings).toEqual({
      name: 'Bot',
      minutes: 15,
      verbose: true,
      units: 'imperial',
      hosts: ['a', 'b'],
    })
    expect(patch.grants).toEqual([
      {
        scheme: 'https',
        host: 'api.open-meteo.com',
        port: null,
        allow_private: false,
      },
    ])
    expect(patch.limits).toEqual({
      memory_mib: 16,
      call_timeout_ms: 10000,
      request_timeout_ms: 5000,
      requests_per_call: 2,
      storage_bytes: 16384,
      background_allowed: false,
      background_requests_per_minute: 30,
      background_events_per_minute: 30,
    })
  })

  // FR-PLUGIN-031
  it('clears a secret with null, and leaves an untouched one out', async () => {
    const user = userEvent.setup()
    await renderUpdateReview()
    upgrade.mockResolvedValue(installation({ version: '0.2.0', revision: 2 }))
    await user.click(screen.getByRole('button', { name: 'Update plugin' }))
    expect(upgrade.mock.calls[0][1].secrets).toEqual({})

    await user.click(screen.getByRole('button', { name: 'Clear API key' }))
    expect(screen.getByText('Cleared when you save')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Update plugin' }))
    expect(upgrade.mock.calls[1][1].secrets).toEqual({ api_key: null })
  })

  // FR-PLUGIN-032
  it('cannot take a secret when the server has no secret key', async () => {
    await renderUpdateReview({ secrets: { api_key: false } }, false)
    expect(screen.getByLabelText('API key')).toBeDisabled()
    expect(screen.getByText(/no secret key/)).toBeInTheDocument()
  })

  // FR-PLUGIN-015
  it('shows server-refused field problems, auto-expands Resource limits on limit errors, and clears them once edited', async () => {
    const user = userEvent.setup()
    await renderUpdateReview()
    const limitsToggle = screen.getByRole('button', { name: /Resource limits/ })
    expect(limitsToggle).toHaveAttribute('aria-expanded', 'false')

    upgrade.mockRejectedValueOnce(
      new PluginProblemsError([
        { field: 'settings.units', message: 'not one of its choices' },
        { field: 'limits.memory_mib', message: 'too much memory' },
        { field: 'grants', message: 'too many' },
      ]),
    )
    await user.click(screen.getByRole('button', { name: 'Update plugin' }))
    expect(limitsToggle).toHaveAttribute('aria-expanded', 'true')

    const units = screen.getByRole('combobox', { name: /^Units/ })
    const memory = screen.getByLabelText('Memory per call (MiB)')
    expect(units).toHaveAttribute('aria-invalid', 'true')
    expect(units).toHaveAccessibleDescription(/not one of its choices/)
    expect(units).toHaveFocus()
    expect(memory).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('grants: too many')).toBeInTheDocument()

    await user.selectOptions(units, 'metric')
    expect(units).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByText(/not one of its choices/)).toBeNull()
    expect(memory).toHaveAttribute('aria-invalid', 'true')

    await user.clear(memory)
    await user.type(memory, '8')
    expect(memory).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByText(/too much memory/)).toBeNull()
  })

  // FR-PLUGIN-016
  it('asks for a lower-case host and says an empty port means the default', async () => {
    const user = userEvent.setup()
    await renderUpdateReview()
    await user.click(screen.getByRole('button', { name: 'Add destination' }))
    const host = screen.getByLabelText('Host')
    const port = screen.getByLabelText('Port')
    expect(port).toHaveAttribute('placeholder', 'default')
    expect(port).toHaveAccessibleDescription(/443 for https, 80 for http/)

    await user.type(host, 'API.Example.com')
    await user.tab()
    expect(host).toHaveAttribute('aria-invalid', 'true')
    expect(host).toHaveAccessibleDescription(/lower-case host/)
    await user.click(screen.getByRole('button', { name: 'Update plugin' }))
    expect(upgrade).not.toHaveBeenCalled()
    expect(host).toHaveFocus()

    await user.clear(host)
    await user.type(host, 'api.example.com')
    expect(host).toHaveAttribute('aria-invalid', 'false')
    upgrade.mockResolvedValueOnce(installation({ version: '0.2.0', revision: 2 }))
    await user.click(screen.getByRole('button', { name: 'Update plugin' }))
    expect(upgrade.mock.calls[0][1].grants).toContainEqual({
      scheme: 'https',
      host: 'api.example.com',
      port: null,
      allow_private: false,
    })
  })

  // FR-PLUGIN-048
  it('accepts wildcard hosts (* and *.domain) and full wildcard URLs with transparent disclosure', async () => {
    const user = userEvent.setup()
    await renderUpdateReview({
      manifest: {
        ...installation().manifest,
        sandbox: {
          ...installation().manifest.sandbox,
          network: [{ url: 'https://*' }],
        },
      },
      grants: [{ scheme: 'https', host: '*', port: null, allow_private: false }],
    })
    expect(screen.getByText(/Matches any public domain and subdomain/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Add destination' }))
    const host = screen.getByLabelText('Host')
    await user.type(host, 'https://*.example.com:8443')
    await user.tab()
    expect(host).toHaveValue('*.example.com')
    expect(screen.getByLabelText('Port')).toHaveValue(8443)

    upgrade.mockResolvedValueOnce(installation({ version: '0.2.0', revision: 2 }))
    await user.click(screen.getByRole('button', { name: 'Update plugin' }))
    expect(upgrade.mock.calls[0][1].grants).toEqual(
      expect.arrayContaining([
        { scheme: 'https', host: '*', port: null, allow_private: false },
        { scheme: 'https', host: '*.example.com', port: 8443, allow_private: false },
      ]),
    )
  })

  // FR-PLUGIN-031
  it('asks password managers for a new secret, and takes a pasted one', async () => {
    const user = userEvent.setup()
    await renderUpdateReview({ secrets: { api_key: false } })
    const field = screen.getByLabelText('API key')
    expect(field).toHaveAttribute('type', 'password')
    expect(field).toHaveAttribute('autocomplete', 'new-password')
    await user.click(field)
    await user.paste('pasted-key')
    expect(field).toHaveValue('pasted-key')
  })

  // FR-PLUGIN-100: asks before discarding unsaved edits when leaving the screen.
  it('asks before discarding unsaved changes on Cancel', async () => {
    const user = userEvent.setup()
    const { oncancel } = await renderUpdateReview()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(oncancel).toHaveBeenCalledTimes(1)

    await user.type(screen.getByLabelText(/^Name/), 'x')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(oncancel).toHaveBeenCalledTimes(1)
    const discard = screen.getByRole('button', { name: 'Discard changes' })
    expect(discard).toHaveFocus()
    expect(discard).toHaveAccessibleDescription(/changes that are not saved/)
    await user.click(discard)
    expect(oncancel).toHaveBeenCalledTimes(2)
  })
})

describe('installing a version on the full-page screen', () => {
  beforeEach(() => {
    vi.mocked(pluginsApi.inspect).mockReset()
    vi.mocked(pluginsApi.install).mockReset()
  })

  // FR-PLUGIN-010, FR-PLUGIN-100, FR-PLUGIN-101
  it('shows the unified Automation API explorer live-keyed to display name and grants requested destinations by default', async () => {
    const user = userEvent.setup()
    vi.mocked(pluginsApi.inspect).mockResolvedValueOnce({
      sha256: 'abc',
      public_key: DEV_KEY,
      public_key_fingerprint: DEV_FP,
      signature_verified: true,
      capabilities: ['automations'],
      manifest: installation().manifest,
      functions: [
        {
          name: 'forecast',
          wit_name: 'forecast',
          kind: 'query',
          params: [
            { name: 'place', type: { type: 'string' } },
            { name: 'days', type: { type: 'integer' } },
          ],
          returns: {
            type: 'list',
            item: {
              type: 'record',
              fields: { temperature: { type: 'float' } },
            },
          },
          fields: { temperature: 'Forecast temperature.' },
        },
      ],
      triggers: [],
      problems: [],
    })
    render(PluginInstallView, {
      props: {
        target: {
          kind: 'install',
          indexId: 'idx',
          plugin: {
            id: 'planrs-examples.weather',
            name: 'Weather',
            versions: [],
            installed: [],
          },
          version: '0.1.0',
        },
        secretKey: true,
        oncancel: vi.fn(),
        ondone: vi.fn(),
      },
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    const apiBtn = await screen.findByRole('button', {
      name: /Weather\.forecast\(place: string, days: int\)/,
    })
    await user.click(apiBtn)
    expect(screen.getByLabelText('Outputs schema of forecast').textContent).toBe(
      '[]{\n  // Forecast temperature.\n  temperature: float\n}',
    )
    // Verified badge uses the filled shield icon (`fill="currentColor"`).
    const verifiedChip = screen.getByText('Verified').closest('.chip')
    expect(verifiedChip?.querySelector('svg')).toHaveAttribute('fill', 'currentColor')
    // Automation API search input and "By type" sort select share one horizontal row.
    const searchInput = screen.getByRole('searchbox', {
      name: /Filter triggers, queries, and actions/,
    })
    const sortSelect = screen.getByRole('combobox', { name: 'Sort automation API' })
    expect(searchInput.closest('.api-search-row')).toBe(sortSelect.closest('.api-search-row'))

    const nameInput = screen.getByLabelText(/^Display name/)
    expect(nameInput).toHaveValue('Weather')
    // Updating Display name updates the Automation API preview live and allows spaces/punctuation.
    await user.clear(nameInput)
    await user.type(nameInput, 'Office Weather (HQ)')
    expect(
      screen.getByRole('button', { name: /Office Weather \(HQ\)\.forecast\(place: string, days: int\)/ }),
    ).toBeInTheDocument()
    // Requested destinations are granted by default.
    expect(screen.getByLabelText('https://api.open-meteo.com')).toBeChecked()
    expect(screen.getByLabelText('https://customer-api.open-meteo.com')).toBeChecked()
    // Turn on pill switch uses native `switch` attribute and defaults on.
    const turnOnSwitch = screen.getByRole('checkbox', { name: /Turn on/ })
    expect(turnOnSwitch).toHaveAttribute('switch')
    expect(turnOnSwitch).toBeChecked()
    // FR-PLUGIN-104: primary Install button lives in the top detail hero card.
    const installBtn = screen.getByRole('button', { name: 'Install' })
    expect(installBtn.closest('.detail-hero')).not.toBeNull()
    // Resource limits start collapsed with a concise live summary including HTTP timeout (FR-PLUGIN-103).
    const limitsToggle = screen.getByRole('button', { name: /Resource limits/ })
    expect(limitsToggle).toHaveAttribute('aria-expanded', 'false')
    expect(limitsToggle.textContent).toMatch(/32 MiB · 10 s call · 5 s HTTP · 4 req\/call · 64/)
    await user.click(limitsToggle)
    expect(screen.getByLabelText('HTTP request timeout (milliseconds)')).toHaveValue(5000)
  })

  // FR-PLUGIN-010, FR-PLUGIN-013
  it('says why a version cannot be installed', async () => {
    vi.mocked(pluginsApi.inspect).mockResolvedValueOnce({
      sha256: 'abc',
      public_key: '',
      public_key_fingerprint: '',
      signature_verified: false,
      capabilities: [],
      manifest: null,
      functions: [],
      triggers: [],
      problems: ['it imports wasi:sockets, which the server does not provide'],
    })
    render(PluginInstallView, {
      props: {
        target: {
          kind: 'install',
          indexId: 'idx',
          plugin: { id: 'x.y', name: 'Y', versions: [], installed: [] },
          version: '1.0.0',
        },
        secretKey: true,
        oncancel: vi.fn(),
        ondone: vi.fn(),
      },
    })
    expect(await screen.findByText(/imports wasi:sockets/)).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('cannot be installed')
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
  })

  // FR-PLUGIN-010, FR-PLUGIN-100, FR-PLUGIN-101: shows status while checking, then focuses the Display name input.
  it('says it is checking the version, then focuses the display name', async () => {
    let answer!: (inspection: Inspection) => void
    vi.mocked(pluginsApi.inspect).mockReturnValueOnce(
      new Promise<Inspection>((resolve) => {
        answer = resolve
      }),
    )
    render(PluginInstallView, {
      props: {
        target: {
          kind: 'install',
          indexId: 'idx',
          plugin: { id: 'planrs-examples.weather', name: 'Weather', versions: [], installed: [] },
          version: '0.1.0',
        },
        secretKey: true,
        oncancel: vi.fn(),
        ondone: vi.fn(),
      },
    })
    expect(screen.getByRole('status')).toHaveTextContent('Downloading and checking the plugin')

    answer({
      sha256: 'abc',
      public_key: DEV_KEY,
      public_key_fingerprint: DEV_FP,
      signature_verified: true,
      capabilities: ['automations'],
      manifest: installation().manifest,
      functions: [],
      triggers: [],
      problems: [],
    })
    const displayName = await screen.findByLabelText(/^Display name/)
    await waitFor(() => expect(displayName).toHaveFocus())
  })

  // FR-PLUGIN-080: shows developer key fingerprint in an anchored floating popover and verifies optional expected key without shifting layout.
  it('shows the verified developer key in a floating popover and blocks install when optional expected key mismatches', async () => {
    const user = userEvent.setup()
    vi.mocked(pluginsApi.inspect).mockResolvedValueOnce({
      sha256: 'abc',
      public_key: DEV_KEY,
      public_key_fingerprint: DEV_FP,
      signature_verified: true,
      capabilities: ['automations'],
      manifest: installation().manifest,
      functions: [],
      triggers: [],
      problems: [],
    })
    render(PluginInstallView, {
      props: {
        target: {
          kind: 'install',
          indexId: 'idx',
          plugin: {
            id: 'planrs-examples.weather',
            name: 'Weather',
            public_key: DEV_KEY,
            public_key_fingerprint: DEV_FP,
            versions: [],
            installed: [],
          },
          version: '0.1.0',
        },
        secretKey: true,
        oncancel: vi.fn(),
        ondone: vi.fn(),
      },
    })
    // No redundant "Developer signature verified" row; the Verified badge toggles a floating popover directly.
    expect(screen.queryByRole('button', { name: /Developer signature verified/ })).toBeNull()
    const sigToggle = await screen.findByRole('button', { name: 'Verified' })
    const panelId = sigToggle.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    if (!panelId) throw new Error('Expected aria-controls on Verified button')
    expect(sigToggle).toHaveAttribute('popovertarget', panelId)
    expect(sigToggle).toHaveAttribute('aria-expanded', 'false')
    expect(sigToggle).not.toHaveAttribute('aria-haspopup')

    const sigPopover = document.getElementById(panelId)
    expect(sigPopover).not.toBeNull()
    expect(sigPopover).toHaveAttribute('popover', 'auto')
    expect(sigPopover).toHaveAttribute('hidden')
    expect(sigToggle.style.getPropertyValue('--sig-anchor')).toBeTruthy()
    expect(sigPopover?.style.getPropertyValue('--sig-anchor')).toBe(
      sigToggle.style.getPropertyValue('--sig-anchor'),
    )

    // Opening the popover reveals the key & fingerprint; Escape light-dismisses back to trigger
    // without bubbling to window-level Escape handlers (e.g. closing Settings).
    const windowEscape = vi.fn()
    const onWindowKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') windowEscape()
    }
    window.addEventListener('keydown', onWindowKeydown)
    try {
      await user.click(sigToggle)
      expect(sigToggle).toHaveAttribute('aria-expanded', 'true')
      expect(sigPopover).not.toHaveAttribute('hidden')
      expect(screen.getByText(DEV_FP)).toBeInTheDocument()
      expect(screen.getByText(DEV_KEY)).toBeInTheDocument()

      await user.keyboard('{Escape}')
      expect(sigToggle).toHaveAttribute('aria-expanded', 'false')
      expect(sigPopover).toHaveAttribute('hidden')
      expect(sigToggle).toHaveFocus()
      expect(windowEscape).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', onWindowKeydown)
    }

    // Re-open, type a mismatched key, then click Name outside (light-dismiss) and submit:
    // submit must block install, re-open the popover, and focus expected_public_key.
    await user.click(sigToggle)
    const expectedInput = screen.getByLabelText(
      'Verify developer public key (optional)',
    ) as HTMLInputElement
    const installForm = screen.getByLabelText(/^Name/).closest('form')
    expect(expectedInput.form).toBe(installForm)
    await user.type(expectedInput, 'wrong-key')
    expect(screen.getByText(/Does not match this plugin's signing key/)).toBeInTheDocument()

    await user.type(screen.getByLabelText(/^Name/), 'Bot')
    expect(sigToggle).toHaveAttribute('aria-expanded', 'false')
    expect(sigPopover).toHaveAttribute('hidden')

    await user.click(screen.getByRole('button', { name: 'Install' }))
    expect(pluginsApi.install).not.toHaveBeenCalled()
    expect(sigToggle).toHaveAttribute('aria-expanded', 'true')
    expect(sigPopover).not.toHaveAttribute('hidden')
    expect(expectedInput).toHaveFocus()
    expect(expectedInput).toHaveAttribute('aria-invalid', 'true')

    // Fix the expected key, close the popover via its close button, and verify the value still submits.
    await user.clear(expectedInput)
    await user.type(expectedInput, DEV_KEY)
    expect(screen.getByText(/Matches the developer's signing key/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Close developer signing key' }))
    expect(sigToggle).toHaveAttribute('aria-expanded', 'false')
    expect(sigPopover).toHaveAttribute('hidden')

    vi.mocked(pluginsApi.install).mockResolvedValueOnce(installation())
    await user.click(screen.getByRole('button', { name: 'Install' }))
    expect(pluginsApi.install).toHaveBeenCalledWith(
      expect.objectContaining({ expected_public_key: DEV_KEY }),
    )
  })

  // FR-PLUGIN-080, FR-PLUGIN-015: native Popover API toggle sync and showPopover() on mismatch or server error.
  it('syncs aria-expanded from native toggle events and calls showPopover on expected_public_key errors', async () => {
    const user = userEvent.setup()
    const origPopoverDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'popover')
    const origShow = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'showPopover')
    const origHide = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hidePopover')

    const showSpy = vi.fn(function (this: HTMLElement) {
      this.classList.add(':popover-open')
      this.style.display = 'block'
      const ev = new Event('toggle')
      Object.defineProperty(ev, 'newState', { value: 'open' })
      this.dispatchEvent(ev)
    })
    const hideSpy = vi.fn(function (this: HTMLElement) {
      this.classList.remove(':popover-open')
      this.style.display = ''
      const ev = new Event('toggle')
      Object.defineProperty(ev, 'newState', { value: 'closed' })
      this.dispatchEvent(ev)
    })

    Object.defineProperty(HTMLElement.prototype, 'popover', {
      configurable: true,
      get() {
        return this.getAttribute('popover')
      },
      set(val: string | null) {
        if (val === null) this.removeAttribute('popover')
        else this.setAttribute('popover', val)
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'showPopover', {
      configurable: true,
      value: showSpy,
    })
    Object.defineProperty(HTMLElement.prototype, 'hidePopover', {
      configurable: true,
      value: hideSpy,
    })

    try {
      vi.mocked(pluginsApi.inspect).mockResolvedValueOnce({
        sha256: 'abc',
        public_key: DEV_KEY,
        public_key_fingerprint: DEV_FP,
        signature_verified: true,
        capabilities: ['automations'],
        manifest: installation().manifest,
        functions: [],
        triggers: [],
        problems: [],
      })
      render(PluginInstallView, {
        props: {
          target: {
            kind: 'install',
            indexId: 'idx',
            plugin: {
              id: 'planrs-examples.weather',
              name: 'Weather',
              public_key: DEV_KEY,
              public_key_fingerprint: DEV_FP,
              versions: [],
              installed: [],
            },
            version: '0.1.0',
          },
          secretKey: true,
          oncancel: vi.fn(),
          ondone: vi.fn(),
        },
      })

      const sigToggle = await screen.findByRole('button', { name: 'Verified' })
      const panelId = sigToggle.getAttribute('aria-controls')
      if (!panelId) throw new Error('Expected aria-controls on Verified button')
      const sigPopover = document.getElementById(panelId)
      if (!sigPopover) throw new Error('Expected signature popover element')
      expect(sigPopover).not.toHaveAttribute('hidden')
      expect(sigToggle).toHaveAttribute('aria-expanded', 'false')

      // Native toggle events keep aria-expanded synced both ways.
      const openEvent = new Event('toggle')
      Object.defineProperty(openEvent, 'newState', { value: 'open' })
      sigPopover.dispatchEvent(openEvent)
      await waitFor(() => expect(sigToggle).toHaveAttribute('aria-expanded', 'true'))

      const closeEvent = new Event('toggle')
      Object.defineProperty(closeEvent, 'newState', { value: 'closed' })
      sigPopover.dispatchEvent(closeEvent)
      await waitFor(() => expect(sigToggle).toHaveAttribute('aria-expanded', 'false'))

      // Server problem on expected_public_key calls showPopover() and focuses the input.
      await user.type(screen.getByLabelText(/^Name/), 'Bot')
      vi.mocked(pluginsApi.install).mockRejectedValueOnce(
        new PluginProblemsError([
          { field: 'expected_public_key', message: 'Signing key changed on index' },
        ]),
      )
      await user.click(screen.getByRole('button', { name: 'Install' }))

      await waitFor(() => expect(showSpy).toHaveBeenCalledTimes(1))
      expect(sigToggle).toHaveAttribute('aria-expanded', 'true')
      const expectedInput = screen.getByLabelText('Verify developer public key (optional)')
      await waitFor(() => expect(expectedInput).toHaveFocus())
      expect(expectedInput).toHaveAttribute('aria-invalid', 'true')
      expect(screen.getByText(/Signing key changed on index/)).toBeInTheDocument()
    } finally {
      if (origPopoverDesc) Object.defineProperty(HTMLElement.prototype, 'popover', origPopoverDesc)
      else Reflect.deleteProperty(HTMLElement.prototype, 'popover')
      if (origShow) Object.defineProperty(HTMLElement.prototype, 'showPopover', origShow)
      else Reflect.deleteProperty(HTMLElement.prototype, 'showPopover')
      if (origHide) Object.defineProperty(HTMLElement.prototype, 'hidePopover', origHide)
      else Reflect.deleteProperty(HTMLElement.prototype, 'hidePopover')
    }
  })
})

describe('updating an installation on the full-page screen', () => {
  beforeEach(() => {
    vi.mocked(pluginsApi.inspectUpdate).mockReset()
    vi.mocked(pluginsApi.upgrade).mockReset()
  })

  // FR-PLUGIN-083, FR-PLUGIN-084, FR-PLUGIN-100
  it('alerts on breaking API/manifest changes and requires explicit confirmation before updating', async () => {
    const user = userEvent.setup()
    const current = installation()
    const nextManifest = {
      ...current.manifest,
      plugin: { ...current.manifest.plugin, version: '2.0.0' },
    }
    vi.mocked(pluginsApi.inspectUpdate).mockResolvedValueOnce({
      sha256: 'def',
      public_key: DEV_KEY,
      public_key_fingerprint: DEV_FP,
      signature_verified: true,
      capabilities: ['automations'],
      manifest: nextManifest,
      functions: [],
      triggers: [],
      compatibility: {
        from_version: '0.1.0',
        to_version: '2.0.0',
        has_breaking: true,
        changes: [
          {
            severity: 'breaking',
            category: 'api',
            code: 'function_removed',
            subject: 'forecast',
            message: 'Removed function `forecast`. Automations calling it will fail.',
          },
        ],
      },
      problems: [],
    })
    const ondone = vi.fn()
    render(PluginInstallView, {
      props: {
        target: {
          kind: 'update',
          installation: current,
          update: {
            installation_id: current.id,
            name: current.name,
            plugin_id: current.plugin_id,
            current_version: '0.1.0',
            latest_version: '2.0.0',
            index_id: 'idx',
            index_name: 'Examples',
            major_bump: true,
            host_changed: false,
            host_unsupported: false,
            key_mismatch: false,
          },
        },
        secretKey: true,
        oncancel: vi.fn(),
        ondone,
      },
    })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Breaking changes detected')
    expect(alert).toHaveTextContent('Removed function `forecast`')

    // Submitting without acknowledging breaking changes is blocked.
    await user.click(screen.getByRole('button', { name: 'Update with breaking changes' }))
    expect(pluginsApi.upgrade).not.toHaveBeenCalled()

    await user.click(screen.getByLabelText(/I have reviewed these breaking changes/))
    vi.mocked(pluginsApi.upgrade).mockResolvedValueOnce(
      installation({ version: '2.0.0', revision: 2 }),
    )
    await user.click(screen.getByRole('button', { name: 'Update with breaking changes' }))
    expect(pluginsApi.upgrade).toHaveBeenCalledWith(
      current.id,
      expect.objectContaining({
        index_id: 'idx',
        version: '2.0.0',
        acknowledge_breaking: true,
      }),
    )
    expect(ondone).toHaveBeenCalledTimes(1)
  })
})

describe('persistent background activity transparency on the install screen', () => {
  beforeEach(() => {
    vi.mocked(pluginsApi.inspect).mockReset()
    vi.mocked(pluginsApi.install).mockReset()
  })

  // FR-PLUGIN-090, FR-PLUGIN-092, FR-PLUGIN-100
  it('discloses background summary, triggers in Automation API, permission switch, and rate limits on install', async () => {
    const user = userEvent.setup()
    const hcManifest = {
      plugin: {
        id: 'planrs-examples.healthcheck',
        name: 'Healthcheck Monitor',
        version: '0.1.0',
        host: 'planrs:plugin@0.1.0',
        capabilities: ['automations', 'background', 'triggers'],
      },
      config: [
        {
          key: 'target_url',
          kind: 'link' as const,
          label: 'Target URL',
          required: true,
        },
      ],
      sandbox: {
        network: [{ from_config: 'target_url' }],
        background: {
          summary: 'Polls configured HTTP endpoints and emits healthiness transition triggers.',
          requests_per_minute: 20,
          events_per_minute: 15,
        },
      },
    }
    vi.mocked(pluginsApi.inspect).mockResolvedValueOnce({
      sha256: 'hc-sha',
      public_key: DEV_KEY,
      public_key_fingerprint: DEV_FP,
      signature_verified: true,
      capabilities: ['automations', 'background', 'triggers'],
      manifest: hcManifest,
      functions: [],
      triggers: [
        {
          name: 'health_changed',
          wit_name: 'health-changed',
          about: 'Emitted when an endpoint transitions between healthy and unhealthy.',
          params: [{ name: 'target', type: { type: 'url' } }],
          payload: {
            type: 'record',
            fields: {
              target: { type: 'url' },
              healthy: { type: 'boolean' },
            },
          },
        },
      ],
      problems: [],
    })

    render(PluginInstallView, {
      props: {
        target: {
          kind: 'install',
          indexId: 'idx',
          plugin: {
            id: 'planrs-examples.healthcheck',
            name: 'Healthcheck Monitor',
            capabilities: ['automations', 'background', 'triggers'],
            versions: [],
            installed: [],
          },
          version: '0.1.0',
        },
        secretKey: true,
        oncancel: vi.fn(),
        ondone: vi.fn(),
      },
    })

    expect(
      await screen.findByText(/Polls configured HTTP endpoints and emits healthiness transition/),
    ).toBeInTheDocument()
    const triggerCard = screen.getByRole('button', {
      name: /Healthcheck Monitor\.health_changed/,
    })
    await user.click(triggerCard)
    expect(screen.getByLabelText('Outputs schema of health_changed').textContent).toBe(
      '{\n  target: url,\n  healthy: bool\n}',
    )
    expect(screen.getByText('Background activity', { selector: 'span' })).toBeInTheDocument()
    expect(screen.getByText('Triggers')).toBeInTheDocument()

    const bgGroup = screen.getByRole('group', { name: 'Persistent background activity' })
    const allowSwitch = within(bgGroup).getByRole('checkbox', {
      name: /Allow persistent background activity/,
    })
    expect(allowSwitch).toHaveAttribute('switch')
    expect(allowSwitch).toBeChecked()

    const reqBudget = within(bgGroup).getByLabelText('Background web requests per minute')
    const evtBudget = within(bgGroup).getByLabelText('Background trigger events per minute')
    expect(reqBudget).toHaveValue(20)
    expect(evtBudget).toHaveValue(15)

    // Administrator denies background activity while still installing on-demand functions.
    await user.click(allowSwitch)
    expect(allowSwitch).not.toBeChecked()
    await user.clear(reqBudget)
    await user.type(reqBudget, '10')
    await user.type(screen.getByLabelText(/^Target URL/), 'https://status.example.com/health')

    vi.mocked(pluginsApi.install).mockResolvedValueOnce(
      installation({ name: 'Healthcheck Monitor', plugin_name: 'Healthcheck Monitor' }),
    )
    await user.click(screen.getByRole('button', { name: 'Install' }))
    expect(pluginsApi.install).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Healthcheck Monitor',
        limits: expect.objectContaining({
          background_allowed: false,
          background_requests_per_minute: 10,
          background_events_per_minute: 15,
        }),
      }),
    )
  })
})
