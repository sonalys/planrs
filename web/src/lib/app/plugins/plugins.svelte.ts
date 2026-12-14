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

  off = $state(false)
  error = $state('')
  notice = $state('')

  secretKey = $state(false)
  installations = $state<Installation[]>([])
  indexes = $state<PluginIndex[]>([])
  store = $state<StoreIndex[] | null>(null)
  updates = $state<AvailableUpdate[]>([])
  storeLoading = $state(false)
  storeError = $state('')

  lastCheckedAt = $state<number | null>(null)

  busy = $state<string | null>(null)
}

export const pluginsState = new PluginsState()

let storeGeneration = 0

function failed(error: unknown): void {
  if (error instanceof PluginsOffError) {
    pluginsState.off = true
    return
  }
  pluginsState.error = messageOf(error)
}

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

export async function loadPluginsPage(): Promise<void> {
  await Promise.all([loadPlugins(), loadStore()])
}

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
        pluginsState.indexes = pluginsState.indexes.filter(
          (entry) => entry.id !== index.id,
        )
        if (pluginsState.store) {
          pluginsState.store = pluginsState.store.filter(
            (entry) => entry.id !== index.id,
          )
        }
        pluginsState.updates = pluginsState.updates.filter(
          (entry) => entry.index_id !== index.id,
        )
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
  const index = pluginsState.installations.findIndex(
    (entry) => entry.id === installation.id,
  )
  if (index === -1)
    pluginsState.installations = [...pluginsState.installations, installation]
  else pluginsState.installations[index] = installation
}

export async function setEnabled(
  installation: Installation,
  enabled: boolean,
): Promise<void> {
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

export async function restartBackground(
  installation: Installation,
): Promise<void> {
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

export function emptyStorage(installation: Installation): void {
  requestConfirm({
    title: `Empty ${installation.name}'s storage?`,
    message: `Everything ${installation.name} stored is deleted. It cannot be undone.`,
    confirmLabel: 'Empty storage',
    action: async () => {
      try {
        await pluginsApi.emptyStorage(installation.id)
        replace({
          ...installation,
          storage: { ...installation.storage, used: 0 },
        })
        pluginsState.notice = `Emptied ${installation.name}'s storage.`
      } catch (error) {
        failed(error)
      }
    },
  })
}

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

export type SaveOutcome =
  | { ok: true; installation: Installation }
  | { ok: false; problems: FieldProblem[]; message: string }

async function saving(
  action: () => Promise<Installation>,
): Promise<SaveOutcome> {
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

export function installPlugin(request: InstallRequest): Promise<SaveOutcome> {
  return saving(async () => {
    const installation = await pluginsApi.install(request)
    if (pluginsState.store) void loadStore()
    return installation
  })
}

export function upgradePlugin(
  id: string,
  request: UpgradeRequest,
): Promise<SaveOutcome> {
  return saving(async () => {
    const installation = await pluginsApi.upgrade(id, request)
    pluginsState.updates = pluginsState.updates.filter(
      (entry) => entry.installation_id !== id,
    )
    if (pluginsState.store) void loadStore()
    return installation
  })
}

export function saveInstallation(
  id: string,
  patch: InstallationPatch,
): Promise<SaveOutcome> {
  return saving(() => pluginsApi.update(id, patch))
}

export async function renameInstallation(
  id: string,
  name: string,
): Promise<SaveOutcome> {
  const outcome = await saving(() =>
    pluginsApi.update(id, { name: name.trim() }),
  )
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

const SAFE_BUNDLED_ICON =
  /^data:image\/(?:svg\+xml|png|webp|jpeg);base64,[A-Za-z0-9+/=\s]+$/

export function isSafeBundledIcon(
  icon: string | null | undefined,
): icon is string {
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

export function capabilityLabel(capability: string): string {
  const known = KNOWN_CAPABILITY_LABELS[capability]
  if (known) return known
  return capability
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

export type InstallationStatus =
  | { kind: 'on' }
  | { kind: 'off' }
  | { kind: 'failed'; step: string; message: string; at: string | null }

export function installationStatus(
  installation: Installation,
): InstallationStatus {
  if (installation.enabled) return { kind: 'on' }
  if (
    installation.disabled_reason === 'load_failed' ||
    installation.load_error
  ) {
    return {
      kind: 'failed',
      step: installation.load_error?.step ?? 'load',
      message: installation.load_error?.message ?? 'It failed to load.',
      at: installation.load_error?.at ?? null,
    }
  }
  return { kind: 'off' }
}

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
      const texts = value
        .map((text) => text.trim())
        .filter((text) => text !== '')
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
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535)
      return null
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

export interface RequestedDestination {
  source: string
  grant: Grant | null
}

export function requestedDestinations(
  manifest: PluginManifest | null,
  values: Record<string, SettingValue>,
): RequestedDestination[] {
  return (manifest?.sandbox?.network ?? []).map((request) => {
    if (request.url)
      return { source: request.url, grant: grantFromUrl(request.url) }
    const key = request.from_config ?? ''
    const label =
      manifest?.config?.find((setting) => setting.key === key)?.label ?? key
    const value = values[key]
    return {
      source: `the origin of “${label}”`,
      grant:
        typeof value === 'string' && value !== '' ? grantFromUrl(value) : null,
    }
  })
}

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

export const MAX_PLUGIN_NAME_CHARS = 80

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

export const LOG_POLL_MS = 3000
const LOG_PAGE = 200

export class PluginLogFeed {
  lines = $state<LogLine[]>([])
  level = $state('')
  loading = $state(false)
  loadingEarlier = $state(false)

  hasEarlier = $state(false)
  error = $state('')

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

  async setLevel(level: string): Promise<void> {
    this.level = level
    await this.#reload()
  }

  async #reload(): Promise<void> {
    const generation = ++this.#generation
    this.loading = true
    this.error = ''
    try {
      const lines = await pluginsApi.logs(
        this.#id,
        this.#query({ limit: LOG_PAGE }),
      )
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
      if (
        generation === this.#generation &&
        !(error instanceof ApiError && error.status === 404)
      ) {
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
      void this.poll().finally(() => this.#schedule())
    } else if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
  }
}
