import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/wasm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/wasm')>()
  return { ...actual, initWasm: vi.fn(async () => {}), setPluginCatalog: vi.fn() }
})

import { setPluginCatalog } from '@/lib/api/wasm'
import type { PluginCatalog } from '@/lib/models/automations/automations'
import { userId } from '@/lib/models/ids'
import type { WhoAmI } from '@/lib/models/types'
import { authState } from '@/lib/app/core/auth.svelte'
import { workspace } from '@/lib/app/core/connection.svelte'
import {
  hasPluginCommands,
  pluginCatalogState,
  refreshPluginCatalog,
} from './pluginCatalog.svelte'

/*
 * Requirements: after sign-in and on reconnect the device fetches the
 * plugins' catalog through `WorkspaceClient` (GraphQL online, `WorkspaceCore`
 * cache offline) and hands it to the core so expressions that call plugins are
 * checked and completed (FR-AUTO-130, FR-AUTO-134, FR-PLUGIN-108, FR-REL-045).
 */

const catalog: PluginCatalog = {
  plugins: [
    {
      id: '0190f5c2-0000-7000-8000-0000000000aa',
      name: 'Weather',
      functions: [
        {
          name: 'current',
          wit_name: 'current',
          kind: 'query',
          params: [{ name: 'place', type: { type: 'string' } }],
          returns: { type: 'record', fields: { temperature: { type: 'float' } } },
        },
      ],
      triggers: [],
    },
  ],
}

const apply = vi.mocked(setPluginCatalog)
let fetchCatalog: ReturnType<typeof vi.spyOn>

function signIn(id: string): void {
  authState.session = { user_id: userId(id), username: 'ada' } as unknown as WhoAmI
}

describe('the plugins catalog on the device', () => {
  beforeEach(() => {
    localStorage.clear()
    fetchCatalog = vi.spyOn(workspace, 'pluginCatalog')
    apply.mockReset()
    pluginCatalogState.catalog = null
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  // FR-AUTO-130, FR-AUTO-134, FR-PLUGIN-108, FR-REL-045
  it('fetches the catalog through WorkspaceClient and hands it to the core', async () => {
    signIn('0190f5c2-0000-7000-8000-000000000001')
    fetchCatalog.mockResolvedValueOnce(catalog)
    await refreshPluginCatalog()
    expect(apply).toHaveBeenCalledWith(JSON.stringify(catalog))
    expect(pluginCatalogState.catalog).toEqual(catalog)
    expect(hasPluginCommands()).toBe(false)
    // Retired raw localStorage cache key must not be written (DR-0111).
    expect(
      localStorage.getItem('planrs:json:pluginCatalog:0190f5c2-0000-7000-8000-000000000001'),
    ).toBeNull()
  })

  // FR-AUTO-134, FR-REL-045
  it('keeps the existing catalog if WorkspaceClient rejects after a prior load', async () => {
    signIn('0190f5c2-0000-7000-8000-000000000001')
    fetchCatalog.mockResolvedValueOnce(catalog)
    await refreshPluginCatalog()
    apply.mockReset()

    fetchCatalog.mockRejectedValueOnce(new Error('unexpected failure'))
    await refreshPluginCatalog()
    expect(apply).not.toHaveBeenCalled()
    expect(pluginCatalogState.catalog).toEqual(catalog)
  })

  // FR-AUTO-134, FR-REL-045
  it('updates the applied catalog when WorkspaceClient returns a newer one', async () => {
    signIn('0190f5c2-0000-7000-8000-000000000001')
    fetchCatalog.mockResolvedValueOnce(catalog)
    await refreshPluginCatalog()
    apply.mockReset()
    const next: PluginCatalog = { plugins: [] }
    fetchCatalog.mockResolvedValueOnce(next)
    await refreshPluginCatalog()
    expect(apply).toHaveBeenCalledWith(JSON.stringify(next))
    expect(pluginCatalogState.catalog).toEqual(next)
  })

  it('does nothing signed out', async () => {
    authState.session = null
    await refreshPluginCatalog()
    expect(fetchCatalog).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
  })
})
