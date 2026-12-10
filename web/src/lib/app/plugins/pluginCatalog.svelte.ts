/**
 * The plugins' catalog on this device (FR-AUTO-130, FR-AUTO-134, DR-0073):
 * fetched after sign-in and on reconnect, kept per account, and handed to
 * the core so expressions that call plugins are checked and completed,
 * offline too.
 */
import { cacheJson, isNetworkError, readJson } from '@/lib/api/offline'
import { NetworkError } from '@/lib/api/client'
import { type PluginCatalog, pluginsApi } from '@/lib/api/plugins'
import { initWasm, setPluginCatalog } from '@/lib/api/wasm'
import { authState } from '@/lib/app/core/auth.svelte'

/** The catalog the core reads now, for what the editor offers. */
export const pluginCatalogState = $state<{ catalog: PluginCatalog | null }>({ catalog: null })

/** Whether any installation offers a command, which a Call action calls. */
export function hasPluginCommands(): boolean {
  return (pluginCatalogState.catalog?.plugins ?? []).some((plugin) =>
    plugin.functions.some((fn) => fn.kind === 'command'),
  )
}

/** Whether any installation exposes a background trigger event (FR-AUTO-275). */
export function hasPluginTriggers(): boolean {
  return (pluginCatalogState.catalog?.plugins ?? []).some((plugin) => plugin.triggers.length > 0)
}

/** The local-storage key the account's last catalog is kept under. */
export function catalogKey(userId: string): string {
  return `pluginCatalog:${userId}`
}

function isCatalog(value: unknown): value is PluginCatalog {
  return (
    !!value &&
    typeof value === 'object' &&
    Array.isArray((value as PluginCatalog).plugins)
  )
}

/** The catalog the account last received on this device, if any. */
export function storedCatalog(userId: string): PluginCatalog | null {
  const value = readJson<unknown>(catalogKey(userId), null)
  return isCatalog(value) ? value : null
}

/** Hands `catalog` to the core; one it refuses leaves the last one. */
async function applyCatalog(catalog: PluginCatalog): Promise<void> {
  await initWasm()
  try {
    setPluginCatalog(JSON.stringify(catalog))
    pluginCatalogState.catalog = catalog
  } catch {
    // A catalog the core cannot read checks nothing differently.
  }
}

let refreshing: Promise<void> | null = null

/**
 * FR-AUTO-134: applies the stored catalog at once, then asks the server for
 * the current one and keeps it. Offline (or with plugins off), the stored
 * one stands.
 */
export function refreshPluginCatalog(): Promise<void> {
  const userId = authState.session?.user_id
  if (!userId) return Promise.resolve()
  refreshing ??= (async () => {
    const stored = storedCatalog(userId)
    if (stored) await applyCatalog(stored)
    try {
      const catalog = await pluginsApi.catalog()
      // The account may have changed while the request was out.
      if (authState.session?.user_id !== userId) return
      cacheJson(catalogKey(userId), catalog)
      await applyCatalog(catalog)
    } catch (error) {
      const offline = error instanceof NetworkError || isNetworkError(error)
      if (!offline && !stored) await applyCatalog({ plugins: [] })
    }
  })().finally(() => {
    refreshing = null
  })
  return refreshing
}
