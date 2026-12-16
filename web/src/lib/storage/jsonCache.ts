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

let deviceWritesStopped = false

export function areDeviceWritesStopped(): boolean {
  return deviceWritesStopped
}

export function markDeviceWritesStopped(): boolean {
  if (deviceWritesStopped) return false
  deviceWritesStopped = true
  return true
}

export function jsonStorageKey(key: string): string {
  return `${JSON_PREFIX}${key}`
}

export function cacheJson(key: string, value: unknown): void {
  if (deviceWritesStopped) return
  try {
    const storageKey = `${JSON_PREFIX}${key}`
    const serialized = JSON.stringify(value)
    if (localStorage.getItem(storageKey) === serialized) return
    localStorage.setItem(storageKey, serialized)
  } catch {}
}

export function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`${JSON_PREFIX}${key}`)
    return raw === null ? fallback : (JSON.parse(raw) as T)
  } catch {
    return fallback
  }
}

export function readJsonArray<T>(key: string, fallback: T[] = []): T[] {
  const value = readJson<unknown>(key, fallback)
  return Array.isArray(value) ? (value as T[]) : fallback
}

export function removeJson(key: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(`${JSON_PREFIX}${key}`)
  } catch {}
}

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

export function normalizeOfflinePagePolicy(value: unknown): OfflinePagePolicy {
  return value === 'pinned' || value === 'excluded' ? value : 'auto'
}
