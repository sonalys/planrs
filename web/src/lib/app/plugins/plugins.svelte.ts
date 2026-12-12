/**
 * The administrator's plugins store and manager (`src/controller/plugins.spec.md`,
 * DR-0072, DR-0084): installations, store sources (URL-only), auto-loaded store
 * & update checks, pre-update breaking-change inspection, in-place upgrades,
 * and installation logs.
 */
import { ApiError, NetworkError } from '@/lib/api/client'
import {
  type AvailableUpdate,
  type BackgroundStatus,
  type FieldProblem,
  type Grant,
  type Installation,
  type InstallationPatch,
  type InstallRequest,
  type Inspection,
  LIMIT_DEFAULTS,
  LIMIT_MAXIMA,
  LIMIT_MINIMA,
  type Limits,
  type LogLine,
  type PluginIndex,
  type PluginManifest,
  type PluginSetting,
  PluginProblemsError,
  PluginsOffError,
  type SandboxRequest,
  type SettingValue,
  type StoreIndex,
  type UpdateInspection,
  type UpgradeRequest,
  pluginsApi,
} from '@/lib/api/plugins'
import { connectionState } from '@/lib/app/core/connection.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
import { refreshPluginCatalog } from './pluginCatalog.svelte'

const PLUGINS_OFFLINE_MESSAGE = 'Plugins need a connection.'

function pluginsOnline(): boolean {
  return (
    connectionState.networkOnline &&
    (typeof navigator === 'undefined' || navigator.onLine)
  )
}

function messageOf(error: unknown): string {
  if (error instanceof NetworkError) return 'No connection to the server.'
  if (error instanceof Error) return error.message
  return String(error)
}

class PluginsState {
  loading = $state(false)
  loaded = $state(false)
  /** Plugins are turned off on the server (FR-PLUGIN-001). */
  off = $state(false)
  error = $state('')
  notice = $state('')
  /** Whether secrets can be saved (FR-PLUGIN-032). */
  secretKey = $state(false)
  installations = $state<Installation[]>([])
  indexes = $state<PluginIndex[]>([])
  store = $state<StoreIndex[] | null>(null)
  updates = $state<AvailableUpdate[]>([])
  storeLoading = $state(false)
  storeError = $state('')
  /** Timestamp (epoch ms) of the last completed store/update check. */
  lastCheckedAt = $state<number | null>(null)
  /** What is being done now: an installation's or index's id. */
  busy = $state<string | null>(null)
}

export const pluginsState = new PluginsState()

/** Monotonic generation counter guarding `loadStore()` against stale out-of-order responses. */
let storeGeneration = 0

function failed(error: unknown): void {
  if (error instanceof PluginsOffError) {
    pluginsState.off = true
    return
  }
  pluginsState.error = messageOf(error)
}

/** FR-PLUGIN-023, FR-PLUGIN-105: installations and indexes, read again. */
export async function loadPlugins(): Promise<void> {
  if (!pluginsOnline()) {
    pluginsState.error = PLUGINS_OFFLINE_MESSAGE
    return
  }
  pluginsState.loading = true
  pluginsState.error = ''
  try {
    const [list, indexes] = await Promise.all([
      pluginsApi.installations(),
      pluginsApi.indexes(),
    ])
    pluginsState.off = false
    pluginsState.secretKey = list.secret_key
    pluginsState.installations = list.installations
    pluginsState.indexes = indexes
    pluginsState.loaded = true
  } catch (error) {
    failed(error)
  } finally {
    pluginsState.loading = false
  }
}

/** FR-PLUGIN-004, FR-PLUGIN-082, FR-PLUGIN-105, FR-PLUGIN-106: every index's plugins and available updates. */
export async function loadStore(): Promise<void> {
  if (!pluginsOnline()) {
    pluginsState.storeError = PLUGINS_OFFLINE_MESSAGE
    return
  }
  const generation = ++storeGeneration
  pluginsState.storeLoading = true
  pluginsState.storeError = ''
  try {
    const response = await pluginsApi.store()
    if (generation !== storeGeneration) return
    pluginsState.store = response.indexes
    pluginsState.updates = response.updates
    pluginsState.lastCheckedAt = Date.now()
    // Keep index status cards in sync with the latest fetch results.
    const byId = new Map(response.indexes.map((entry) => [entry.id, entry]))
    pluginsState.indexes = pluginsState.indexes.map((index) => {
      const fresh = byId.get(index.id)
      if (!fresh) return index
      return {
        ...index,
        name: fresh.name || index.name,
        last_error: fresh.error,
      }
    })
  } catch (error) {
    if (generation !== storeGeneration) return
    if (error instanceof PluginsOffError) pluginsState.off = true
    else pluginsState.storeError = messageOf(error)
  } finally {
    if (generation === storeGeneration) {
      pluginsState.storeLoading = false
    }
  }
}

/**
 * FR-PLUGIN-004, FR-PLUGIN-082: opening the Plugins page loads installations,
 * refreshes every store index, and checks every installation for updates.
 */
export async function loadPluginsPage(): Promise<void> {
  await Promise.all([loadPlugins(), loadStore()])
}

/** FR-PLUGIN-002, FR-PLUGIN-106: adds a store index by URL only; returns error text or `null`. */
export async function addIndex(url: string): Promise<string | null> {
  pluginsState.busy = 'index'
  try {
    const index = await pluginsApi.addIndex(url.trim())
    storeGeneration += 1
    pluginsState.indexes = [...pluginsState.indexes, index]
    if (pluginsState.store?.length === 0) {
      pluginsState.store = null
    }
    pluginsState.notice = `Added store source ${index.name || index.url}.`
    void loadStore()
    return null
  } catch (error) {
    if (error instanceof PluginProblemsError) return error.message
    return messageOf(error)
  } finally {
    pluginsState.busy = null
  }
}

/** FR-PLUGIN-005, FR-PLUGIN-106, FR-PLUGIN-107: its installations stay, and removed sources clear store state immediately. */
export function removeIndex(index: PluginIndex, onRemoved?: () => void): void {
  requestConfirm({
    title: 'Remove this store source?',
    message: `The store stops listing the plugins of ${index.name || index.url}. Plugins installed from it stay installed.`,
    confirmLabel: 'Remove source',
    action: async () => {
      try {
        await pluginsApi.removeIndex(index.id)
        storeGeneration += 1
        pluginsState.storeLoading = false
        pluginsState.indexes = pluginsState.indexes.filter((entry) => entry.id !== index.id)
        if (pluginsState.store) {
          pluginsState.store = pluginsState.store.filter((entry) => entry.id !== index.id)
        }
        pluginsState.updates = pluginsState.updates.filter((entry) => entry.index_id !== index.id)
        pluginsState.notice = `Removed store source ${index.name || index.url}.`
        onRemoved?.()
        void loadStore()
      } catch (error) {
        failed(error)
      }
    },
  })
}

function replace(installation: Installation): void {
  const index = pluginsState.installations.findIndex((entry) => entry.id === installation.id)
  if (index === -1) pluginsState.installations = [...pluginsState.installations, installation]
  else pluginsState.installations[index] = installation
}

/** FR-PLUGIN-022: turning one on loads it; it stays off with why when that fails. */
export async function setEnabled(installation: Installation, enabled: boolean): Promise<void> {
  pluginsState.busy = installation.id
  pluginsState.error = ''
  try {
    const next = await pluginsApi.update(installation.id, { enabled })
    replace(next)
    pluginsState.notice =
      enabled && !next.enabled
        ? `${next.name} could not be turned on: it failed to load.`
        : `${next.name} is ${next.enabled ? 'on' : 'off'}.`
    void refreshPluginCatalog()
  } catch (error) {
    failed(error)
  } finally {
    pluginsState.busy = null
  }
}

/** FR-PLUGIN-097: clears circuit-breaker failure state and restarts the background activity. */
export async function restartBackground(installation: Installation): Promise<void> {
  pluginsState.busy = installation.id
  pluginsState.error = ''
  try {
    const next = await pluginsApi.restartBackground(installation.id)
    replace(next)
    pluginsState.notice = `Restarted background activity for ${next.name}.`
  } catch (error) {
    failed(error)
  } finally {
    pluginsState.busy = null
  }
}

/** FR-PLUGIN-058. */
export function emptyStorage(installation: Installation): void {
  requestConfirm({
    title: `Empty ${installation.name}'s storage?`,
    message: `Everything ${installation.name} stored is deleted. It cannot be undone.`,
    confirmLabel: 'Empty storage',
    action: async () => {
      try {
        await pluginsApi.emptyStorage(installation.id)
        replace({ ...installation, storage: { ...installation.storage, used: 0 } })
        pluginsState.notice = `Emptied ${installation.name}'s storage.`
      } catch (error) {
        failed(error)
      }
    },
  })
}

/** FR-PLUGIN-017. */
export function removeInstallation(installation: Installation): void {
  requestConfirm({
    title: `Remove ${installation.name}?`,
    message: `Its settings, secrets, storage, and log are deleted. Automations that call ${installation.name} stop working.`,
    confirmLabel: 'Remove plugin',
    action: async () => {
      try {
        await pluginsApi.remove(installation.id)
        pluginsState.installations = pluginsState.installations.filter(
          (entry) => entry.id !== installation.id,
        )
        pluginsState.updates = pluginsState.updates.filter(
          (entry) => entry.installation_id !== installation.id,
        )
        pluginsState.notice = `Removed ${installation.name}.`
        void refreshPluginCatalog()
        if (pluginsState.store) void loadStore()
      } catch (error) {
        failed(error)
      }
    },
  })
}

/** What saving, installing, or upgrading answered: the installation, or why not. */
export type SaveOutcome =
  | { ok: true; installation: Installation }
  | { ok: false; problems: FieldProblem[]; message: string }

async function saving(action: () => Promise<Installation>): Promise<SaveOutcome> {
  try {
    const installation = await action()
    replace(installation)
    void refreshPluginCatalog()
    return { ok: true, installation }
  } catch (error) {
    if (error instanceof PluginProblemsError) {
      return { ok: false, problems: error.problems, message: error.message }
    }
    if (error instanceof PluginsOffError) pluginsState.off = true
    return { ok: false, problems: [], message: messageOf(error) }
  }
}

/** FR-PLUGIN-016, FR-PLUGIN-080: installs a verified plugin version. */
export function installPlugin(request: InstallRequest): Promise<SaveOutcome> {
  return saving(async () => {
    const installation = await pluginsApi.install(request)
    if (pluginsState.store) void loadStore()
    return installation
  })
}

/** FR-PLUGIN-083, FR-PLUGIN-084: upgrades an installation in place. */
export function upgradePlugin(id: string, request: UpgradeRequest): Promise<SaveOutcome> {
  return saving(async () => {
    const installation = await pluginsApi.upgrade(id, request)
    pluginsState.updates = pluginsState.updates.filter((entry) => entry.installation_id !== id)
    if (pluginsState.store) void loadStore()
    return installation
  })
}

/** FR-PLUGIN-018. */
export function saveInstallation(id: string, patch: InstallationPatch): Promise<SaveOutcome> {
  return saving(() => pluginsApi.update(id, patch))
}

/** FR-PLUGIN-102, DR-0095: renames an installation without changing its UUID or restarting it. */
export async function renameInstallation(id: string, name: string): Promise<SaveOutcome> {
  const outcome = await saving(() => pluginsApi.update(id, { name: name.trim() }))
  if (outcome.ok) {
    const nextName = outcome.installation.name
    pluginsState.updates = pluginsState.updates.map((entry) =>
      entry.installation_id === id ? { ...entry, name: nextName } : entry,
    )
    if (pluginsState.store) {
      pluginsState.store = pluginsState.store.map((index) => ({
        ...index,
        plugins: index.plugins.map((plugin) => ({
          ...plugin,
          installed: plugin.installed.map((entry) =>
            entry.id === id ? { ...entry, name: nextName } : entry,
          ),
        })),
      }))
    }
    pluginsState.notice = `Renamed plugin to ${nextName}.`
  }
  return outcome
}

export function inspectVersion(
  indexId: string,
  pluginId: string,
  version: string,
  expectedPublicKey?: string,
): Promise<Inspection> {
  return pluginsApi.inspect(indexId, pluginId, version, expectedPublicKey)
}

export function inspectUpdateVersion(
  id: string,
  indexId: string,
  version: string,
): Promise<UpdateInspection> {
  return pluginsApi.inspectUpdate(id, indexId, version)
}

// ---------------------------------------------------------------------------
// Icons, capabilities, state, settings, grants, limits
// ---------------------------------------------------------------------------

const SAFE_BUNDLED_ICON =
  /^data:image\/(?:svg\+xml|png|webp|jpeg);base64,[A-Za-z0-9+/=\s]+$/

/** FR-PLUGIN-081: only bundled base64 image data URIs are rendered; never external URLs. */
export function isSafeBundledIcon(icon: string | null | undefined): icon is string {
  return typeof icon === 'string' && SAFE_BUNDLED_ICON.test(icon.trim())
}

const KNOWN_CAPABILITY_LABELS: Record<string, string> = {
  automations: 'Automations',
  background: 'Background activity',
  triggers: 'Triggers',
  grammar: 'Grammar',
  'image-generation': 'Image generation',
  assistant: 'Assistant',
  editor: 'Editor',
}

/** Human-readable label for a live background activity status (FR-PLUGIN-097). */
export function backgroundStatusLabel(status: BackgroundStatus): string {
  switch (status) {
    case 'running':
      return 'Running'
    case 'restarting':
      return 'Restarting'
    case 'stopped':
      return 'Stopped'
    case 'failed':
      return 'Failed'
    case 'disabled':
      return 'Off'
    case 'not_granted':
      return 'Not granted'
  }
}

/** Human-readable label for a plugin capability identifier (FR-PLUGIN-085). */
export function capabilityLabel(capability: string): string {
  const known = KNOWN_CAPABILITY_LABELS[capability]
  if (known) return known
  return capability
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/** FR-PLUGIN-023: on, turned off by an administrator, or failed to load. */
export type InstallationStatus =
  | { kind: 'on' }
  | { kind: 'off' }
  | { kind: 'failed'; step: string; message: string; at: string | null }

export function installationStatus(installation: Installation): InstallationStatus {
  if (installation.enabled) return { kind: 'on' }
  if (installation.disabled_reason === 'load_failed' || installation.load_error) {
    return {
      kind: 'failed',
      step: installation.load_error?.step ?? 'load',
      message: installation.load_error?.message ?? 'It failed to load.',
      at: installation.load_error?.at ?? null,
    }
  }
  return { kind: 'off' }
}

/** A setting's value as the form starts with it: the current, else its default. */
export function initialSettingValue(
  setting: PluginSetting,
  current: SettingValue | undefined,
): SettingValue {
  const value = current ?? (setting.default as SettingValue | undefined)
  switch (setting.kind) {
    case 'boolean':
      return value === true
    case 'integer':
    case 'number':
      return typeof value === 'number' ? value : ''
    case 'texts':
      return Array.isArray(value) ? value.map(String) : []
    default:
      return typeof value === 'string' ? value : ''
  }
}

/**
 * The settings as the server takes them: an empty optional value left out,
 * numbers as numbers, and secrets never (they go apart, FR-PLUGIN-031).
 */
export function settingsPayload(
  settings: readonly PluginSetting[],
  values: Record<string, SettingValue>,
): Record<string, SettingValue> {
  const payload: Record<string, SettingValue> = {}
  for (const setting of settings) {
    if (setting.kind === 'secret') continue
    const value = values[setting.key]
    if (value === undefined || value === '') continue
    if (setting.kind === 'texts' && Array.isArray(value)) {
      const texts = value.map((text) => text.trim()).filter((text) => text !== '')
      if (texts.length > 0 || setting.required) payload[setting.key] = texts
      continue
    }
    if (setting.kind === 'integer' || setting.kind === 'number') {
      const number = typeof value === 'number' ? value : Number(value)
      if (Number.isFinite(number)) payload[setting.key] = number
      continue
    }
    payload[setting.key] = value
  }
  return payload
}

const DEFAULT_PORT: Record<string, number> = {
  https: 443,
  http: 80,
}

/**
 * A grant to the origin of `url` (including wildcard domain/subdomain URLs such
 * as `https://*` and `https://*.example.com`, FR-PLUGIN-048), or `null` for
 * invalid or non-`http(s)` URLs.
 */
export function grantFromUrl(url: string): Grant | null {
  const trimmed = url.trim()
  const match = /^(https?):\/\/([^/?#@]+)(\/?.*)$/i.exec(trimmed)
  if (!match) return null
  const scheme = match[1].toLowerCase()
  const authority = match[2]
  const rest = match[3]

  let rawHost = authority
  let rawPort = ''
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']')
    if (close === -1) return null
    rawHost = authority.slice(0, close + 1)
    const tail = authority.slice(close + 1)
    if (tail !== '') {
      if (!tail.startsWith(':')) return null
      rawPort = tail.slice(1)
    }
  } else {
    const colon = authority.lastIndexOf(':')
    if (colon !== -1) {
      rawHost = authority.slice(0, colon)
      rawPort = authority.slice(colon + 1)
    }
  }

  let port: number | null = null
  if (rawPort !== '') {
    if (!/^\d{1,5}$/.test(rawPort)) return null
    const parsedPort = Number(rawPort)
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null
    port = parsedPort === DEFAULT_PORT[scheme] ? null : parsedPort
  }

  let host: string
  if (rawHost === '*') {
    host = '*'
  } else if (rawHost.startsWith('*.')) {
    const trimmedDomain = rawHost.slice(2).replace(/\.+$/, '').toLowerCase()
    if (!trimmedDomain) return null
    host = `*.${trimmedDomain}`
  } else {
    host = rawHost.replace(/\.+$/, '').toLowerCase()
  }
  if (!host) return null

  if (host === '*') {
    return { scheme, host, port, allow_private: false }
  }
  if (host.includes('*') && !host.startsWith('*.')) return null
  const domain = host.startsWith('*.') ? host.slice(2) : host
  if (
    !domain ||
    domain.length > 253 ||
    domain.startsWith('.') ||
    domain.endsWith('.') ||
    domain.includes('..') ||
    !/^[a-z0-9.\-:[\]]+$/.test(domain)
  ) {
    return null
  }
  // Wildcard URLs in manifests/grants are origins only; non-wildcard config links may carry paths.
  if (host.startsWith('*.') && rest !== '' && rest !== '/') {
    return null
  }
  return {
    scheme,
    host,
    port,
    allow_private: false,
  }
}

export function isBroadWildcardGrant(grant: Grant | null | undefined): boolean {
  return grant?.host === '*'
}

export function sameGrant(left: Grant, right: Grant): boolean {
  return (
    left.scheme === right.scheme &&
    left.host.toLowerCase() === right.host.toLowerCase() &&
    (left.port ?? null) === (right.port ?? null)
  )
}

export function grantLabel(grant: Grant): string {
  return `${grant.scheme}://${grant.host}${grant.port === null ? '' : `:${grant.port}`}`
}

/** One destination the manifest asks for (FR-PLUGIN-016). */
export interface RequestedDestination {
  /** How it is asked for: its URL, or the setting it is read from. */
  source: string
  grant: Grant | null
}

/** The destinations the manifest asks for, a link setting's from its value. */
export function requestedDestinations(
  manifest: PluginManifest | null,
  values: Record<string, SettingValue>,
): RequestedDestination[] {
  return (manifest?.sandbox?.network ?? []).map((request) => {
    if (request.url) return { source: request.url, grant: grantFromUrl(request.url) }
    const key = request.from_config ?? ''
    const label = manifest?.config?.find((setting) => setting.key === key)?.label ?? key
    const value = values[key]
    return {
      source: `the origin of “${label}”`,
      grant: typeof value === 'string' && value !== '' ? grantFromUrl(value) : null,
    }
  })
}

/** The limits the manifest asks for, clamped to server bounds (FR-PLUGIN-016, FR-PLUGIN-092, FR-PLUGIN-103). */
export function requestedLimits(sandbox: SandboxRequest | undefined): Limits {
  const bg = sandbox?.background ?? null
  const clamp = (
    value: number | undefined,
    fallback: number,
    min: number,
    max: number,
  ): number =>
    typeof value === 'number' && Number.isFinite(value)
      ? Math.max(min, Math.min(value, max))
      : fallback
  return {
    memory_mib: clamp(
      sandbox?.memory_mib,
      LIMIT_DEFAULTS.memory_mib,
      LIMIT_MINIMA.memory_mib,
      LIMIT_MAXIMA.memory_mib,
    ),
    call_timeout_ms: clamp(
      sandbox?.call_timeout_ms,
      LIMIT_DEFAULTS.call_timeout_ms,
      LIMIT_MINIMA.call_timeout_ms,
      LIMIT_MAXIMA.call_timeout_ms,
    ),
    request_timeout_ms: clamp(
      sandbox?.request_timeout_ms,
      LIMIT_DEFAULTS.request_timeout_ms,
      LIMIT_MINIMA.request_timeout_ms,
      LIMIT_MAXIMA.request_timeout_ms,
    ),
    requests_per_call: clamp(
      sandbox?.requests_per_call,
      LIMIT_DEFAULTS.requests_per_call,
      LIMIT_MINIMA.requests_per_call,
      LIMIT_MAXIMA.requests_per_call,
    ),
    storage_bytes: clamp(
      sandbox?.storage_bytes,
      LIMIT_DEFAULTS.storage_bytes,
      LIMIT_MINIMA.storage_bytes,
      LIMIT_MAXIMA.storage_bytes,
    ),
    background_allowed: bg !== null,
    background_requests_per_minute: clamp(
      bg?.requests_per_minute,
      LIMIT_DEFAULTS.background_requests_per_minute,
      LIMIT_MINIMA.background_requests_per_minute,
      LIMIT_MAXIMA.background_requests_per_minute,
    ),
    background_events_per_minute: clamp(
      bg?.events_per_minute,
      LIMIT_DEFAULTS.background_events_per_minute,
      LIMIT_MINIMA.background_events_per_minute,
      LIMIT_MAXIMA.background_events_per_minute,
    ),
  }
}

/** FR-PLUGIN-101, FR-PLUGIN-102: maximum display name length for a plugin installation. */
export const MAX_PLUGIN_NAME_CHARS = 80

/** Validates an editable human-readable installation display name; returns an error message or null. */
export function validatePluginName(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return 'Enter a display name for this plugin installation.'
  }
  if ([...trimmed].length > MAX_PLUGIN_NAME_CHARS) {
    return `A display name is at most ${MAX_PLUGIN_NAME_CHARS} characters.`
  }
  for (const ch of trimmed) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      return 'A display name cannot contain control characters.'
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// The log (FR-PLUGIN-064)
// ---------------------------------------------------------------------------

/** How often an open log asks for new lines. */
export const LOG_POLL_MS = 3000
const LOG_PAGE = 200

/**
 * An installation's log while it is shown: the newest page, earlier pages
 * on request, and new lines every 3 seconds while the document is visible
 * (efficient background processing: nothing is asked of a hidden tab).
 */
export class PluginLogFeed {
  lines = $state<LogLine[]>([])
  level = $state('')
  loading = $state(false)
  loadingEarlier = $state(false)
  /** Whether earlier lines may be there. */
  hasEarlier = $state(false)
  error = $state('')
  /** How many lines the last polls added; reset by whoever reads it. */
  added = $state(0)

  readonly #id: string
  #timer: ReturnType<typeof setTimeout> | null = null
  #running = false
  #generation = 0
  #polling = false

  constructor(id: string) {
    this.#id = id
  }

  #lastId(): number | undefined {
    return this.lines.at(-1)?.id
  }

  /** Shows the newest page and starts asking for new lines. */
  async start(): Promise<void> {
    this.#running = true
    document.addEventListener('visibilitychange', this.#onVisibility)
    await this.#reload()
    this.#schedule()
  }

  stop(): void {
    this.#running = false
    this.#generation += 1
    document.removeEventListener('visibilitychange', this.#onVisibility)
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#timer = null
  }

  /** Shows only lines of `level` (and above, as the server reads it). */
  async setLevel(level: string): Promise<void> {
    this.level = level
    await this.#reload()
  }

  async #reload(): Promise<void> {
    const generation = ++this.#generation
    this.loading = true
    this.error = ''
    try {
      const lines = await pluginsApi.logs(this.#id, this.#query({ limit: LOG_PAGE }))
      if (generation !== this.#generation) return
      this.lines = lines
      this.hasEarlier = lines.length >= LOG_PAGE
      this.added = 0
    } catch (error) {
      if (generation === this.#generation) this.error = messageOf(error)
    } finally {
      if (generation === this.#generation) this.loading = false
    }
  }

  #query(extra: { after?: number; before?: number; limit?: number }) {
    return this.level ? { ...extra, level: this.level } : extra
  }

  /** The page before the first line shown. */
  async loadEarlier(): Promise<void> {
    const first = this.lines[0]?.id
    if (first === undefined) return
    const generation = this.#generation
    this.loadingEarlier = true
    try {
      const lines = await pluginsApi.logs(
        this.#id,
        this.#query({ before: first, limit: LOG_PAGE }),
      )
      if (generation !== this.#generation) return
      this.lines = [...lines, ...this.lines]
      this.hasEarlier = lines.length >= LOG_PAGE
    } catch (error) {
      this.error = messageOf(error)
    } finally {
      this.loadingEarlier = false
    }
  }

  /** Asks for the lines after the last one shown. */
  async poll(): Promise<void> {
    if (this.#polling || this.loading) return
    const generation = this.#generation
    this.#polling = true
    try {
      const lines = await pluginsApi.logs(
        this.#id,
        this.#query({ after: this.#lastId(), limit: LOG_PAGE }),
      )
      if (generation !== this.#generation || lines.length === 0) return
      const last = this.#lastId() ?? -Infinity
      const fresh = lines.filter((line) => line.id > last)
      this.lines = [...this.lines, ...fresh]
      this.added += fresh.length
      this.error = ''
    } catch (error) {
      if (generation === this.#generation && !(error instanceof ApiError && error.status === 404)) {
        this.error = messageOf(error)
      }
    } finally {
      this.#polling = false
    }
  }

  #schedule(): void {
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#timer = null
    if (!this.#running || document.visibilityState !== 'visible') return
    this.#timer = setTimeout(() => {
      this.#timer = null
      void this.poll().finally(() => this.#schedule())
    }, LOG_POLL_MS)
  }

  #onVisibility = (): void => {
    if (!this.#running) return
    if (document.visibilityState === 'visible') {
      // Back in view: catch up at once, then every 3 seconds.
      void this.poll().finally(() => this.#schedule())
    } else if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
  }
}
