/**
 * The plugins' GraphQL surface (`src/controller/plugins.spec.md`,
 * `FR-GRAPHQL-064`, DR-0072, DR-0084, DR-0111): the administrator's store
 * sources (URL-only), auto-loaded store and update checks, per-plugin
 * developer signature inspection, pre-update breaking-change diffing, in-place
 * upgrades, installations, and logs. The member catalog lives on
 * `WorkspaceClient` (`Query.pluginCatalog`, FR-PLUGIN-070).
 */
import {
  ApiError,
  graphqlErrorStatus,
  NetworkError,
  UnexpectedResponseError,
} from './errors'
import { graphqlRequest } from './graphql'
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

async function pluginGraphql<T>(
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  try {
    return await graphqlRequest<T>(query, variables)
  } catch (error) {
    if (error instanceof UnexpectedResponseError) throw error
    if (error instanceof ApiError) {
      if (error.code === 'PLUGINS_OFF') throw new PluginsOffError()
      if (error.problems && error.problems.length > 0) {
        throw new PluginProblemsError(
          error.problems.map((problem) => ({
            field: problem.field,
            message: problem.message,
          })),
        )
      }
      const status = graphqlErrorStatus(
        error.code,
        error.message,
        error.status,
      )
      throw new ApiError(status, error.message, error.code, error.problems)
    }
    throw new NetworkError(error)
  }
}

function parsePluginJson<T>(raw: unknown): T {
  if (typeof raw !== 'string') {
    throw new UnexpectedResponseError('The server did not answer with JSON')
  }
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new UnexpectedResponseError('The server did not answer with JSON')
  }
}

// ---------------------------------------------------------------------------
// Endpoints (`FR-GRAPHQL-064`, DR-0111)
// ---------------------------------------------------------------------------

export const pluginsApi = {
  /** FR-PLUGIN-023: every installation with its state. */
  async installations(): Promise<{
    secret_key: boolean
    installations: Installation[]
  }> {
    const data = await pluginGraphql<{ adminPlugins: string }>(
      `query AdminPlugins { adminPlugins }`,
    )
    const answer = parsePluginJson<{
      secret_key?: boolean
      installations?: Installation[]
    } | null>(data.adminPlugins)
    return {
      secret_key: answer?.secret_key === true,
      installations: Array.isArray(answer?.installations)
        ? answer.installations
        : [],
    }
  },

  async indexes(): Promise<PluginIndex[]> {
    const data = await pluginGraphql<{ adminPluginIndexes: string }>(
      `query AdminPluginIndexes { adminPluginIndexes }`,
    )
    const answer = parsePluginJson<
      PluginIndex[] | { indexes?: PluginIndex[] } | null
    >(data.adminPluginIndexes)
    if (Array.isArray(answer)) return answer
    return Array.isArray(answer?.indexes) ? answer.indexes : []
  },

  /** FR-PLUGIN-002: added by URL only (no index public key). */
  async addIndex(url: string): Promise<PluginIndex> {
    const data = await pluginGraphql<{ addPluginIndex: string }>(
      `mutation AddPluginIndex($inputJson: String!) {
        addPluginIndex(inputJson: $inputJson)
      }`,
      { inputJson: JSON.stringify({ url }) },
    )
    return parsePluginJson<PluginIndex>(data.addPluginIndex)
  },

  /** FR-PLUGIN-005: the installations made from it stay. */
  async removeIndex(id: string): Promise<void> {
    await pluginGraphql<{ removePluginIndex: boolean }>(
      `mutation RemovePluginIndex($id: String!) {
        removePluginIndex(id: $id)
      }`,
      { id },
    )
  },

  /** FR-PLUGIN-004, FR-PLUGIN-082: every index read again plus available updates. */
  async store(): Promise<StoreResponse> {
    const data = await pluginGraphql<{ adminPluginStore: string }>(
      `query AdminPluginStore { adminPluginStore }`,
    )
    const answer = parsePluginJson<Partial<StoreResponse> | null>(
      data.adminPluginStore,
    )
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
    const data = await pluginGraphql<{ inspectPlugin: string }>(
      `mutation InspectPlugin($inputJson: String!) {
        inspectPlugin(inputJson: $inputJson)
      }`,
      { inputJson: JSON.stringify(payload) },
    )
    const answer = parsePluginJson<Partial<Inspection>>(data.inspectPlugin)
    return {
      sha256: answer.sha256 ?? '',
      public_key: answer.public_key ?? '',
      public_key_fingerprint: answer.public_key_fingerprint ?? '',
      signature_verified: answer.signature_verified === true,
      manifest: answer.manifest ?? null,
      functions: Array.isArray(answer.functions) ? answer.functions : [],
      triggers: Array.isArray(answer.triggers) ? answer.triggers : [],
      capabilities: Array.isArray(answer.capabilities)
        ? answer.capabilities
        : [],
      problems: Array.isArray(answer.problems) ? answer.problems : [],
    }
  },

  /** FR-PLUGIN-083: verifies candidate update against pinned key & computes breaking diff. */
  async inspectUpdate(
    id: string,
    indexId: string,
    version: string,
  ): Promise<UpdateInspection> {
    const data = await pluginGraphql<{ inspectPluginUpdate: string }>(
      `mutation InspectPluginUpdate($id: String!, $inputJson: String!) {
        inspectPluginUpdate(id: $id, inputJson: $inputJson)
      }`,
      { id, inputJson: JSON.stringify({ index_id: indexId, version }) },
    )
    const answer = parsePluginJson<Partial<UpdateInspection>>(
      data.inspectPluginUpdate,
    )
    return {
      sha256: answer.sha256 ?? '',
      public_key: answer.public_key ?? '',
      public_key_fingerprint: answer.public_key_fingerprint ?? '',
      signature_verified: answer.signature_verified === true,
      manifest: answer.manifest ?? null,
      functions: Array.isArray(answer.functions) ? answer.functions : [],
      triggers: Array.isArray(answer.triggers) ? answer.triggers : [],
      capabilities: Array.isArray(answer.capabilities)
        ? answer.capabilities
        : [],
      compatibility: answer.compatibility ?? null,
      problems: Array.isArray(answer.problems) ? answer.problems : [],
    }
  },

  /** Throws `PluginProblemsError` for settings that do not fit (FR-PLUGIN-015). */
  async install(body: InstallRequest): Promise<Installation> {
    const data = await pluginGraphql<{ installPlugin: string }>(
      `mutation InstallPlugin($inputJson: String!) {
        installPlugin(inputJson: $inputJson)
      }`,
      { inputJson: JSON.stringify(body) },
    )
    return parsePluginJson<Installation>(data.installPlugin)
  },

  /** FR-PLUGIN-083, FR-PLUGIN-084: upgrades an installation in place. */
  async upgrade(id: string, body: UpgradeRequest): Promise<Installation> {
    const data = await pluginGraphql<{ upgradePlugin: string }>(
      `mutation UpgradePlugin($id: String!, $inputJson: String!) {
        upgradePlugin(id: $id, inputJson: $inputJson)
      }`,
      { id, inputJson: JSON.stringify(body) },
    )
    return parsePluginJson<Installation>(data.upgradePlugin)
  },

  /** FR-PLUGIN-018, FR-PLUGIN-022. */
  async update(id: string, patch: InstallationPatch): Promise<Installation> {
    const data = await pluginGraphql<{ updatePlugin: string }>(
      `mutation UpdatePlugin($id: String!, $patchJson: String!) {
        updatePlugin(id: $id, patchJson: $patchJson)
      }`,
      { id, patchJson: JSON.stringify(patch) },
    )
    return parsePluginJson<Installation>(data.updatePlugin)
  },

  /** FR-PLUGIN-017. */
  async remove(id: string): Promise<void> {
    await pluginGraphql<{ removePlugin: boolean }>(
      `mutation RemovePlugin($id: String!) { removePlugin(id: $id) }`,
      { id },
    )
  },

  /** FR-PLUGIN-058. */
  async emptyStorage(id: string): Promise<void> {
    await pluginGraphql<{ clearPluginStorage: boolean }>(
      `mutation ClearPluginStorage($id: String!) {
        clearPluginStorage(id: $id)
      }`,
      { id },
    )
  },

  /** FR-PLUGIN-097: resets failure state and requests immediate restart of the background activity. */
  async restartBackground(id: string): Promise<Installation> {
    const data = await pluginGraphql<{ restartPluginBackground: string }>(
      `mutation RestartPluginBackground($id: String!) {
        restartPluginBackground(id: $id)
      }`,
      { id },
    )
    return parsePluginJson<Installation>(data.restartPluginBackground)
  },

  /** FR-PLUGIN-064: oldest first; without `after`, the newest page. */
  async logs(id: string, query: LogQuery = {}): Promise<LogLine[]> {
    const data = await pluginGraphql<{ adminPluginLogs: string }>(
      `query AdminPluginLogs(
        $id: String!
        $after: String
        $before: String
        $level: String
        $limit: Int
      ) {
        adminPluginLogs(
          id: $id
          after: $after
          before: $before
          level: $level
          limit: $limit
        )
      }`,
      {
        id,
        after: query.after !== undefined ? String(query.after) : null,
        before: query.before !== undefined ? String(query.before) : null,
        level: query.level ?? null,
        limit: query.limit ?? null,
      },
    )
    const answer = parsePluginJson<{ lines?: LogLine[] } | null>(
      data.adminPluginLogs,
    )
    return Array.isArray(answer?.lines) ? answer.lines : []
  },
}
