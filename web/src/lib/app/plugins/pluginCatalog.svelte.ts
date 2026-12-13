/**
 * The plugins' catalog on this device (FR-AUTO-130, FR-AUTO-134, FR-PLUGIN-108,
 * FR-REL-045, DR-0073, DR-0111): fetched through `WorkspaceClient` after
 * sign-in and on reconnect, cached in `WorkspaceCore`, and handed to the core
 * so expressions that call plugins are checked and completed, offline too.
 */
import { initWasm, setPluginCatalog } from '@/lib/api/wasm'
import type { PluginCatalog } from '@/lib/models/automations/automations'
import { authState } from '@/lib/app/core/auth.svelte'
import { workspace } from '@/lib/app/core/connection.svelte'

/** The catalog the core reads now, for what the editor offers. */
export const pluginCatalogState = $state<{ catalog: PluginCatalog | null }>({
  catalog: null,
})

/** Whether any installation offers a command, which a Call action calls. */
export function hasPluginCommands(): boolean {
  return (pluginCatalogState.catalog?.plugins ?? []).some((plugin) =>
    plugin.functions.some((fn) => fn.kind === 'command'),
  )
}

/** Whether any installation exposes a background trigger event (FR-AUTO-275). */
export function hasPluginTriggers(): boolean {
  return (pluginCatalogState.catalog?.plugins ?? []).some(
    (plugin) => plugin.triggers.length > 0,
  )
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
 * FR-AUTO-134, FR-REL-045: asks `WorkspaceClient` for the current plugin
 * catalog (serving the server's catalog online and the `WorkspaceCore` cache
 * offline) and applies it to the expression engine.
 */
export function refreshPluginCatalog(): Promise<void> {
  const userId = authState.session?.user_id
  if (!userId) return Promise.resolve()
  refreshing ??= (async () => {
    try {
      const catalog = await workspace.pluginCatalog()
      // The account may have changed while the request was out.
      if (authState.session?.user_id !== userId) return
      await applyCatalog(catalog)
    } catch {
      if (!pluginCatalogState.catalog) {
        await applyCatalog({ plugins: [] })
      }
    }
  })().finally(() => {
    refreshing = null
  })
  return refreshing
}
