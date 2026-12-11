/**
 * The plugins' REST surface (`src/controller/plugins.spec.md`, DR-0072, DR-0084):
 * the administrator's store sources (URL-only), auto-loaded store and update
 * checks, per-plugin developer signature inspection, pre-update breaking-change
 * diffing, in-place upgrades, installations, logs, and the member catalog
 * (FR-PLUGIN-070).
 */
import {
  ApiError,
  httpErrorMessage,
  NetworkError,
  UnexpectedResponseError,
} from './client'
import type {
  PluginCatalog,
  PluginFunction,
  PluginTrigger,
} from '@/lib/models/automations/automations'

export type { PluginCatalog, PluginFunction, PluginTrigger }

// ---------------------------------------------------------------------------
// The manifest (`crates/planrs-plugins/src/manifest.rs`)
// ---------------------------------------------------------------------------

type SettingKind =
  | 'text'
  | 'secret'
  | 'link'
  | 'integer'
  | 'number'
  | 'boolean'
  | 'choice'
  | 'texts'

/** One setting a plugin asks for (FR-PLUGIN-030). */
export interface PluginSetting {
  key: string
  kind: SettingKind
  label: string
  help?: string
  required?: boolean
  default?: unknown
  min?: number
  max?: number
  max_length?: number
  pattern?: string
  options?: Array<{ value: string; label: string }>
  group?: string
}

/** A destination a plugin asks to reach: a URL, or the origin of a link setting. */
interface NetworkRequest {
  url?: string
  from_config?: string
}

/** Singular persistent background activity declaration (`[sandbox.background]`, FR-PLUGIN-090). */
interface BackgroundRequest {
  summary: string
  requests_per_minute?: number
  events_per_minute?: number
}

export interface SandboxRequest {
  network?: NetworkRequest[]
  storage_bytes?: number
  memory_mib?: number
  call_timeout_ms?: number
  request_timeout_ms?: number
  requests_per_call?: number
  background?: BackgroundRequest | null
}

export interface PluginManifest {
  plugin: {
    id: string
    name: string
    version: string
    summary?: string
    publisher?: string
    homepage?: string
    license?: string
    public_key?: string
    icon?: string | null
    capabilities?: string[]
    host: string
  }
  config?: PluginSetting[]
  sandbox?: SandboxRequest
  docs?: unknown
}

// ---------------------------------------------------------------------------
// Installations, store, updates, and compatibility diffs
// ---------------------------------------------------------------------------

/** A destination an installation may send web requests to (FR-PLUGIN-040). */
export interface Grant {
  scheme: string
  host: string
  port: number | null
  allow_private: boolean
}

export interface Limits {
  memory_mib: number
  call_timeout_ms: number
  request_timeout_ms: number
  requests_per_call: number
  storage_bytes: number
  background_allowed: boolean
  background_requests_per_minute: number
  background_events_per_minute: number
}

export type NumericLimitKey = Exclude<keyof Limits, 'background_allowed'>

/** The server's minima (FR-PLUGIN-103). */
export const LIMIT_MINIMA: Record<NumericLimitKey, number> = {
  memory_mib: 1,
  call_timeout_ms: 100,
  request_timeout_ms: 100,
  requests_per_call: 0,
  storage_bytes: 0,
  background_requests_per_minute: 0,
  background_events_per_minute: 0,
}

/** The server's maxima (FR-PLUGIN-052–056, FR-PLUGIN-092, FR-PLUGIN-103). */
export const LIMIT_MAXIMA: Limits = {
  memory_mib: 256,
  call_timeout_ms: 60_000,
  request_timeout_ms: 30_000,
  requests_per_call: 32,
  storage_bytes: 10 * 1024 * 1024,
  background_allowed: true,
  background_requests_per_minute: 300,
  background_events_per_minute: 300,
}

/** What a limit is when neither the plugin nor the administrator sets it (FR-PLUGIN-103). */
export const LIMIT_DEFAULTS: Limits = {
  memory_mib: 32,
  call_timeout_ms: 10_000,
  request_timeout_ms: 5_000,
  requests_per_call: 4,
  storage_bytes: 64 * 1024,
  background_allowed: false,
  background_requests_per_minute: 30,
  background_events_per_minute: 30,
}

/** Live operational state of an installation's persistent background activity (FR-PLUGIN-097). */
export type BackgroundStatus =
  | 'running'
  | 'restarting'
  | 'stopped'
  | 'failed'
  | 'disabled'
  | 'not_granted'

interface BackgroundStatusView {
  status: BackgroundStatus
  started_at: string | null
  last_heartbeat_at: string | null
  last_event_at: string | null
  events_emitted: number
  restarts: number
  last_error: string | null
}

export type SettingValue = string | number | boolean | string[]

interface LoadError {
  step: string
  message: string
  at: string
}

export interface Installation {
  id: string
  index_id?: string | null
  plugin_id: string
  /** Editable human-readable display name for this installation (FR-PLUGIN-101, FR-PLUGIN-102). */
  name: string
  /** Original plugin name declared in the manifest (FR-PLUGIN-101). */
  plugin_name: string
  summary: string
  version: string
  sha256: string
  public_key?: string
  public_key_fingerprint?: string
  icon?: string | null
  capabilities?: string[]
  enabled: boolean
  disabled_reason: null | 'admin' | 'load_failed'
  load_error: LoadError | null
  revision: number
  settings: Record<string, SettingValue>
  /** Whether each secret is set; never its value (FR-PLUGIN-033). */
  secrets: Record<string, boolean>
  grants: Grant[]
  limits: Limits
  storage: { used: number; limit: number }
  manifest: PluginManifest
  functions: PluginFunction[]
  triggers: PluginTrigger[]
  background: BackgroundStatusView | null
  created_at: string
  updated_at: string
}

/** A store index added by URL (FR-PLUGIN-002). */
export interface PluginIndex {
  id: string
  url: string
  name?: string | null
  added_at?: string
  /** Why it could not be read the last time it was (FR-PLUGIN-004). */
  last_error?: string | null
}

interface StoreVersion {
  version: string
  sha256: string
  size: number
  host: string
  signature?: string
}

/** One installed instance listed on a store plugin card (FR-PLUGIN-004, DR-0095). */
interface StoreInstalledPlugin {
  id: string
  name: string
}

export interface StorePlugin {
  id: string
  name: string
  summary?: string
  publisher?: string
  homepage?: string
  license?: string
  public_key?: string
  public_key_fingerprint?: string
  icon?: string | null
  capabilities?: string[]
  versions: StoreVersion[]
  /** The installations of this plugin already present in the workspace (FR-PLUGIN-004, DR-0095). */
  installed: StoreInstalledPlugin[]
}

/** One index in the store (`StoreIndexView`, FR-PLUGIN-004). */
export interface StoreIndex {
  id: string
  url: string
  name?: string | null
  description?: string
  /** Why it cannot be read now. */
  error: string | null
  plugins: StorePlugin[]
}

/** An available update detected for an installed plugin (FR-PLUGIN-082, DR-0095). */
export interface AvailableUpdate {
  installation_id: string
  name: string
  plugin_id: string
  current_version: string
  latest_version: string
  index_id: string
  index_name: string
  major_bump: boolean
  host_changed: boolean
  host_unsupported: boolean
  key_mismatch: boolean
}

export interface StoreResponse {
  indexes: StoreIndex[]
  updates: AvailableUpdate[]
}

type ChangeSeverity = 'breaking' | 'warning' | 'info'
type ChangeCategory = 'version' | 'host' | 'capability' | 'api' | 'config' | 'sandbox'

export interface CompatibilityChange {
  severity: ChangeSeverity
  category: ChangeCategory
  code: string
  subject?: string | null
  message: string
}

interface CompatibilityReport {
  from_version: string
  to_version: string
  has_breaking: boolean
  changes: CompatibilityChange[]
}

/** What inspecting a version found (FR-PLUGIN-010, FR-PLUGIN-080). */
export interface Inspection {
  sha256: string
  public_key: string
  public_key_fingerprint: string
  signature_verified: boolean
  manifest: PluginManifest | null
  functions: PluginFunction[]
  triggers: PluginTrigger[]
  capabilities: string[]
  problems: string[]
}

/** What inspecting a candidate update found (FR-PLUGIN-083). */
export interface UpdateInspection extends Inspection {
  compatibility: CompatibilityReport | null
}

export interface InstallRequest {
  index_id: string
  plugin_id: string
  version: string
  /** Optional custom display name; defaults to the manifest's plugin name (FR-PLUGIN-101). */
  name?: string
  expected_public_key?: string
  settings: Record<string, SettingValue>
  secrets: Record<string, string>
  grants: Grant[]
  limits: Limits
  enabled: boolean
}

/** A secret's `null` clears it; one left out stays (FR-PLUGIN-031, FR-PLUGIN-102). */
export interface InstallationPatch {
  name?: string
  settings?: Record<string, SettingValue>
  secrets?: Record<string, string | null>
  grants?: Grant[]
  limits?: Limits
  enabled?: boolean
}

export interface UpgradeRequest {
  index_id: string
  version: string
  settings?: Record<string, SettingValue>
  secrets?: Record<string, string | null>
  grants?: Grant[]
  limits?: Limits
  acknowledge_breaking: boolean
}

type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error'

export interface LogLine {
  id: number
  at: string
  level: LogLevel | string
  source: 'plugin' | 'host'
  message: string
  call_id?: string | null
  automation_id?: string | null
  document_id?: string | null
}

export interface LogQuery {
  after?: number
  before?: number
  level?: string
  limit?: number
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** One thing the server refused, at the field it is about (FR-PLUGIN-015). */
export interface FieldProblem {
  field: string
  message: string
}

/** A 422 that names what is wrong, field by field. */
export class PluginProblemsError extends ApiError {
  readonly problems: FieldProblem[]

  constructor(problems: FieldProblem[]) {
    super(422, problems.map((problem) => problem.message).join('; '))
    this.name = 'PluginProblemsError'
    this.problems = problems
  }
}

/** Plugins are turned off on the server (FR-PLUGIN-001): every endpoint is 404. */
export class PluginsOffError extends ApiError {
  constructor() {
    super(404, 'Plugins are turned off on this server.')
    this.name = 'PluginsOffError'
  }
}

function isFieldProblem(value: unknown): value is FieldProblem {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as FieldProblem).field === 'string' &&
    typeof (value as FieldProblem).message === 'string'
  )
}

/** The error an answer that is not `ok` stands for. */
async function pluginFailure(response: Response): Promise<ApiError> {
  const text = await response.text().catch(() => '')
  if (response.status === 422) {
    try {
      const body = JSON.parse(text) as { problems?: unknown }
      if (Array.isArray(body.problems)) {
        return new PluginProblemsError(body.problems.filter(isFieldProblem))
      }
    } catch {
      // Not the problems shape: a plain 422.
    }
  }
  if (response.status === 404 && text.trim() === '') return new PluginsOffError()
  let message = httpErrorMessage(response, text)
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown }
    if (typeof body.error === 'string') message = body.error
    else if (typeof body.message === 'string') message = body.message
  } catch {
    // Plain text or sanitized HTML error fallback from `httpErrorMessage`.
  }
  return new ApiError(response.status, message)
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (init.body !== undefined) headers.set('Content-Type', 'application/json')
  let response: Response
  try {
    response = await fetch(path, { ...init, credentials: 'include', headers })
  } catch (error) {
    throw new NetworkError(error)
  }
  if (!response.ok) throw await pluginFailure(response)
  const text = await response.text()
  if (!text) return null as T
  try {
    return JSON.parse(text) as T
  } catch {
    throw new UnexpectedResponseError('The server did not answer with JSON')
  }
}

function json(method: string, body?: unknown): RequestInit {
  return body === undefined ? { method } : { method, body: JSON.stringify(body) }
}

const ADMIN = '/api/admin/plugins'

function installationPath(id: string): string {
  return `${ADMIN}/${encodeURIComponent(id)}`
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

export const pluginsApi = {
  /** FR-PLUGIN-023: every installation with its state. */
  async installations(): Promise<{ secret_key: boolean; installations: Installation[] }> {
    const answer = await request<{ secret_key?: boolean; installations?: Installation[] } | null>(
      ADMIN,
    )
    return {
      secret_key: answer?.secret_key === true,
      installations: Array.isArray(answer?.installations) ? answer.installations : [],
    }
  },

  async indexes(): Promise<PluginIndex[]> {
    const answer = await request<PluginIndex[] | { indexes?: PluginIndex[] } | null>(
      `${ADMIN}/indexes`,
    )
    if (Array.isArray(answer)) return answer
    return Array.isArray(answer?.indexes) ? answer.indexes : []
  },

  /** FR-PLUGIN-002: added by URL only (no index public key). */
  async addIndex(url: string): Promise<PluginIndex> {
    return request<PluginIndex>(`${ADMIN}/indexes`, json('POST', { url }))
  },

  /** FR-PLUGIN-005: the installations made from it stay. */
  async removeIndex(id: string): Promise<void> {
    await request<null>(`${ADMIN}/indexes/${encodeURIComponent(id)}`, json('DELETE'))
  },

  /** FR-PLUGIN-004, FR-PLUGIN-082: every index read again plus available updates. */
  async store(): Promise<StoreResponse> {
    const answer = await request<Partial<StoreResponse> | null>(`${ADMIN}/store`)
    return {
      indexes: Array.isArray(answer?.indexes) ? answer.indexes : [],
      updates: Array.isArray(answer?.updates) ? answer.updates : [],
    }
  },

  /** FR-PLUGIN-010, FR-PLUGIN-080. */
  async inspect(
    indexId: string,
    pluginId: string,
    version: string,
    expectedPublicKey?: string,
  ): Promise<Inspection> {
    const payload: Record<string, string> = {
      index_id: indexId,
      plugin_id: pluginId,
      version,
    }
    if (expectedPublicKey && expectedPublicKey.trim() !== '') {
      payload.expected_public_key = expectedPublicKey.trim()
    }
    const answer = await request<Partial<Inspection>>(`${ADMIN}/inspect`, json('POST', payload))
    return {
      sha256: answer.sha256 ?? '',
      public_key: answer.public_key ?? '',
      public_key_fingerprint: answer.public_key_fingerprint ?? '',
      signature_verified: answer.signature_verified === true,
      manifest: answer.manifest ?? null,
      functions: Array.isArray(answer.functions) ? answer.functions : [],
      triggers: Array.isArray(answer.triggers) ? answer.triggers : [],
      capabilities: Array.isArray(answer.capabilities) ? answer.capabilities : [],
      problems: Array.isArray(answer.problems) ? answer.problems : [],
    }
  },

  /** FR-PLUGIN-083: verifies candidate update against pinned key & computes breaking diff. */
  async inspectUpdate(id: string, indexId: string, version: string): Promise<UpdateInspection> {
    const answer = await request<Partial<UpdateInspection>>(
      `${installationPath(id)}/inspect-update`,
      json('POST', { index_id: indexId, version }),
    )
    return {
      sha256: answer.sha256 ?? '',
      public_key: answer.public_key ?? '',
      public_key_fingerprint: answer.public_key_fingerprint ?? '',
      signature_verified: answer.signature_verified === true,
      manifest: answer.manifest ?? null,
      functions: Array.isArray(answer.functions) ? answer.functions : [],
      triggers: Array.isArray(answer.triggers) ? answer.triggers : [],
      capabilities: Array.isArray(answer.capabilities) ? answer.capabilities : [],
      compatibility: answer.compatibility ?? null,
      problems: Array.isArray(answer.problems) ? answer.problems : [],
    }
  },

  /** Throws `PluginProblemsError` for settings that do not fit (FR-PLUGIN-015). */
  async install(body: InstallRequest): Promise<Installation> {
    return request<Installation>(ADMIN, json('POST', body))
  },

  /** FR-PLUGIN-083, FR-PLUGIN-084: upgrades an installation in place. */
  async upgrade(id: string, body: UpgradeRequest): Promise<Installation> {
    return request<Installation>(`${installationPath(id)}/upgrade`, json('POST', body))
  },

  /** FR-PLUGIN-018, FR-PLUGIN-022. */
  async update(id: string, patch: InstallationPatch): Promise<Installation> {
    return request<Installation>(installationPath(id), json('PATCH', patch))
  },

  /** FR-PLUGIN-017. */
  async remove(id: string): Promise<void> {
    await request<null>(installationPath(id), json('DELETE'))
  },

  /** FR-PLUGIN-058. */
  async emptyStorage(id: string): Promise<void> {
    await request<null>(`${installationPath(id)}/storage`, json('DELETE'))
  },

  /** FR-PLUGIN-097: resets failure state and requests immediate restart of the background activity. */
  async restartBackground(id: string): Promise<Installation> {
    return request<Installation>(`${installationPath(id)}/background/restart`, json('POST'))
  },

  /** FR-PLUGIN-064: oldest first; without `after`, the newest page. */
  async logs(id: string, query: LogQuery = {}): Promise<LogLine[]> {
    const params = new URLSearchParams()
    if (query.after !== undefined) params.set('after', String(query.after))
    if (query.before !== undefined) params.set('before', String(query.before))
    if (query.level) params.set('level', query.level)
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    const search = params.size > 0 ? `?${params}` : ''
    const answer = await request<{ lines?: LogLine[] } | null>(
      `${installationPath(id)}/logs${search}`,
    )
    return Array.isArray(answer?.lines) ? answer.lines : []
  },

  /** FR-PLUGIN-070: any signed-in member. */
  async catalog(): Promise<PluginCatalog> {
    const answer = await request<PluginCatalog | null>('/api/plugins/catalog')
    return { plugins: Array.isArray(answer?.plugins) ? answer.plugins : [] }
  },
}
