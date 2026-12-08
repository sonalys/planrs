export const JSON_PREFIX = 'planrs:offline:'

export type ThemePreference = 'system' | 'light' | 'dark'
export type ResolvedTheme = 'light' | 'dark'

const OFFLINE_LIMIT_KEY = 'offlineLimit'
const DEFAULT_OFFLINE_DOCUMENT_LIMIT = 30
export const OFFLINE_DOCUMENT_LIMIT_OPTIONS = [10, 25, 30, 50, 100] as const

export type OfflinePagePolicy = 'auto' | 'pinned' | 'excluded'

export interface OfflineDocumentUsage {
  id: string
  stateBytes: number
  pendingCount: number
  pendingBytes: number
  updatedAt: number
}

/**
 * Set once the device data is cleared, or is about to be by a reload
 * (FR-SESSION-004, FR-SESSION-007): nothing is written to the device again.
 * In memory only, so the next page load starts writing again.
 */
let deviceWritesStopped = false

export function areDeviceWritesStopped(): boolean {
  return deviceWritesStopped
}

/** Stop device writes for the rest of this page load; returns true on first call. */
export function markDeviceWritesStopped(): boolean {
  if (deviceWritesStopped) return false
  deviceWritesStopped = true
  return true
}

/** The local-storage key a JSON cache is stored under. */
export function jsonStorageKey(key: string): string {
  return `${JSON_PREFIX}${key}`
}

export function cacheJson(key: string, value: unknown): void {
  if (deviceWritesStopped) return
  try {
    localStorage.setItem(`${JSON_PREFIX}${key}`, JSON.stringify(value))
  } catch {
    // A full quota or private browsing should not break the app.
  }
}

/**
 * Reads and parses a JSON cache. The generic return value is an unchecked cast:
 * use `readJsonArray` for array-shaped caches or validate the shape before
 * trusting it.
 */
export function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`${JSON_PREFIX}${key}`)
    return raw === null ? fallback : (JSON.parse(raw) as T)
  } catch {
    return fallback
  }
}

/**
 * Reads an array-shaped cache. Versioned/local caches can hold data from an
 * older build or a different browser profile, so the generic `readJson` cast
 * must not be trusted until the value is confirmed to be an array.
 */
export function readJsonArray<T>(key: string, fallback: T[] = []): T[] {
  const value = readJson<unknown>(key, fallback)
  return Array.isArray(value) ? (value as T[]) : fallback
}

export function removeJson(key: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(`${JSON_PREFIX}${key}`)
  } catch {
    // A full quota or private browsing should not break the app.
  }
}

/** Logical (unprefixed) localStorage keys that start with `prefix`. */
export function listJsonKeys(prefix = ''): string[] {
  if (typeof localStorage === 'undefined') return []
  const fullPrefix = `${JSON_PREFIX}${prefix}`
  const keys: string[] = []
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (key?.startsWith(fullPrefix)) {
        keys.push(key.slice(JSON_PREFIX.length))
      }
    }
  } catch {
    return []
  }
  return keys
}

export function clampOfflineDocumentLimit(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) return DEFAULT_OFFLINE_DOCUMENT_LIMIT
  return Math.max(1, Math.min(500, Math.floor(numeric)))
}

export function readOfflineDocumentLimit(): number {
  return clampOfflineDocumentLimit(
    readJson<unknown>(OFFLINE_LIMIT_KEY, DEFAULT_OFFLINE_DOCUMENT_LIMIT),
  )
}

export function normalizeOfflinePagePolicy(
  value: unknown,
): OfflinePagePolicy {
  return value === 'pinned' || value === 'excluded' ? value : 'auto'
}
