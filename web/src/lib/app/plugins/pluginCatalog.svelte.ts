import { initWasm, setPluginCatalog } from '@/lib/api/wasm'
import type { PluginCatalog } from '@/lib/models/automations/automations'
import { authState } from '@/lib/app/core/auth.svelte'
import { workspace } from '@/lib/app/core/connection.svelte'

export const pluginCatalogState = $state<{ catalog: PluginCatalog | null }>({
  catalog: null,
})

export function hasPluginCommands(): boolean {
  return (pluginCatalogState.catalog?.plugins ?? []).some((plugin) =>
    plugin.functions.some((fn) => fn.kind === 'command'),
  )
}

export function hasPluginTriggers(): boolean {
  return (pluginCatalogState.catalog?.plugins ?? []).some(
    (plugin) => plugin.triggers.length > 0,
  )
}

async function applyCatalog(catalog: PluginCatalog): Promise<void> {
  await initWasm()
  try {
    setPluginCatalog(JSON.stringify(catalog))
    pluginCatalogState.catalog = catalog
  } catch {}
}

let refreshing: Promise<void> | null = null

export function refreshPluginCatalog(): Promise<void> {
  const userId = authState.session?.user_id
  if (!userId) return Promise.resolve()
  refreshing ??= (async () => {
    try {
      const catalog = await workspace.pluginCatalog()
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
