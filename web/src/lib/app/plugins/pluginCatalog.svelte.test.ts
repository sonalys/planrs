import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/wasm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/wasm')>()
  return { ...actual, initWasm: vi.fn(async () => {}), setPluginCatalog: vi.fn() }
})
vi.mock('@/lib/api/plugins', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/plugins')>()
  return { ...actual, pluginsApi: { ...actual.pluginsApi, catalog: vi.fn() } }
})

import { NetworkError } from '@/lib/api/client'
import type { PluginCatalog } from '@/lib/api/plugins'
import { pluginsApi } from '@/lib/api/plugins'
import { setPluginCatalog } from '@/lib/api/wasm'
import { userId } from '@/lib/models/ids'
import type { WhoAmI } from '@/lib/models/types'
import { authState } from '@/lib/app/core/auth.svelte'
import {
  hasPluginCommands,
  pluginCatalogState,
  refreshPluginCatalog,
  storedCatalog,
} from './pluginCatalog.svelte'

/*
 * Requirements: after sign-in and on reconnect the device fetches the
 * plugins' catalog, keeps the last one per account, and hands it to the
 * core so expressions that call plugins are checked and completed; offline,
 * the stored one is used (FR-AUTO-130, FR-AUTO-134).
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

const fetchCatalog = vi.mocked(pluginsApi.catalog)
const apply = vi.mocked(setPluginCatalog)

function signIn(id: string): void {
  authState.session = { user_id: userId(id), username: 'ada' } as unknown as WhoAmI
}

describe('the plugins catalog on the device', () => {
  beforeEach(() => {
    localStorage.clear()
    fetchCatalog.mockReset()
    apply.mockReset()
    pluginCatalogState.catalog = null
  })

  // FR-AUTO-130, FR-AUTO-134
  it('fetches the catalog, keeps it for the account, and hands it to the core', async () => {
    signIn('0190f5c2-0000-7000-8000-000000000001')
    fetchCatalog.mockResolvedValueOnce(catalog)
    await refreshPluginCatalog()
    expect(apply).toHaveBeenCalledWith(JSON.stringify(catalog))
    expect(storedCatalog('0190f5c2-0000-7000-8000-000000000001')).toEqual(catalog)
    expect(storedCatalog('0190f5c2-0000-7000-8000-000000000002')).toBeNull()
    expect(pluginCatalogState.catalog).toEqual(catalog)
    expect(hasPluginCommands()).toBe(false)
  })

  // FR-AUTO-134
  it('applies the stored catalog offline', async () => {
    signIn('0190f5c2-0000-7000-8000-000000000001')
    fetchCatalog.mockResolvedValueOnce(catalog)
    await refreshPluginCatalog()
    apply.mockReset()
    pluginCatalogState.catalog = null

    fetchCatalog.mockRejectedValueOnce(new NetworkError(new TypeError('Failed to fetch')))
    await refreshPluginCatalog()
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply).toHaveBeenCalledWith(JSON.stringify(catalog))
    expect(pluginCatalogState.catalog).toEqual(catalog)
  })

  // FR-AUTO-134
  it('applies the stored catalog before the fresh one arrives', async () => {
    signIn('0190f5c2-0000-7000-8000-000000000001')
    fetchCatalog.mockResolvedValueOnce(catalog)
    await refreshPluginCatalog()
    apply.mockReset()
    const next: PluginCatalog = { plugins: [] }
    fetchCatalog.mockResolvedValueOnce(next)
    await refreshPluginCatalog()
    expect(apply.mock.calls.map(([json]) => json)).toEqual([
      JSON.stringify(catalog),
      JSON.stringify(next),
    ])
    expect(storedCatalog('0190f5c2-0000-7000-8000-000000000001')).toEqual(next)
  })

  it('does nothing signed out', async () => {
    authState.session = null
    await refreshPluginCatalog()
    expect(fetchCatalog).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
  })
})
