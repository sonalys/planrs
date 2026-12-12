import { render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page as browserPage, userEvent } from 'vitest/browser'

vi.mock('@/lib/api/plugins', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/plugins')>()
  return {
    ...actual,
    pluginsApi: {
      ...actual.pluginsApi,
      installations: vi.fn(),
      indexes: vi.fn(),
      store: vi.fn(),
      removeIndex: vi.fn(),
    },
  }
})

import { pluginsApi } from '@/lib/api/plugins'
import { closeConfirm } from '@/lib/app/core/dialogs.svelte'
import { pluginsState } from '@/lib/app/plugins/plugins.svelte'
import PluginsTabConfirmHarness from '@/test/PluginsTabConfirmHarness.svelte'

/*
 * Requirements (FR-PLUGIN-107): in a real browser with native modal `<dialog>`
 * inertness (`ConfirmDialog` + `modalDialog.ts` mounted after `PluginsTab` just
 * like `App.svelte`), hiding `Refresh` keeps the Plugins header height stable,
 * confirming removal of the last store source hides `Refresh` and moves focus
 * to `Store index URL` once the modal closes, and hiding a focused `Refresh`
 * moves focus to the active tab rather than `document.body`.
 */

beforeEach(async () => {
  await browserPage.viewport(1280, 800)
  pluginsState.off = false
  pluginsState.error = ''
  pluginsState.notice = ''
  pluginsState.loading = false
  pluginsState.loaded = true
  pluginsState.storeLoading = false
  pluginsState.storeError = ''
  pluginsState.lastCheckedAt = null
  pluginsState.installations = []
  pluginsState.indexes = []
  pluginsState.store = []
  pluginsState.updates = []
  vi.mocked(pluginsApi.installations).mockReset()
  vi.mocked(pluginsApi.indexes).mockReset()
  vi.mocked(pluginsApi.store).mockReset()
  vi.mocked(pluginsApi.removeIndex).mockReset()
  vi.mocked(pluginsApi.store).mockResolvedValue({ indexes: [], updates: [] })
})

afterEach(() => {
  closeConfirm()
})

describe('PluginsTab Refresh gating and real-browser focus handoff', () => {
  // FR-PLUGIN-107
  it('keeps header height stable and restores focus after ConfirmDialog closes on last-source removal', async () => {
    pluginsState.indexes = [
      {
        id: 'idx-1',
        url: 'https://plugins.example.com/index.json',
        name: 'Examples',
        last_error: null,
      },
    ]
    pluginsState.store = [
      {
        id: 'idx-1',
        url: 'https://plugins.example.com/index.json',
        name: 'Examples',
        error: null,
        plugins: [],
      },
    ]
    vi.mocked(pluginsApi.removeIndex).mockResolvedValueOnce(undefined)
    vi.mocked(pluginsApi.store).mockResolvedValueOnce({ indexes: [], updates: [] })

    render(PluginsTabConfirmHarness, {})

    const toolbar = document.querySelector<HTMLElement>('.plugins-toolbar')
    const refreshBtn = screen.getByRole('button', { name: 'Refresh' })
    if (!toolbar) throw new Error('plugins-toolbar missing')

    const withSourceHeight = toolbar.getBoundingClientRect().height
    const refreshRect = refreshBtn.getBoundingClientRect()
    expect(refreshRect.height).toBeGreaterThanOrEqual(24)
    expect(refreshRect.width).toBeGreaterThanOrEqual(24)

    // Switch to Sources tab, open ConfirmDialog via keyboard on the sole Remove button, and confirm.
    await userEvent.click(screen.getByRole('tab', { name: /^Sources/ }))
    const removeBtn = screen.getByRole('button', { name: /Remove the index Examples/ })
    removeBtn.focus()
    expect(document.activeElement).toBe(removeBtn)

    await userEvent.keyboard('{Enter}')
    const cancelBtn = await screen.findByRole('button', { name: 'Cancel' })
    const confirmBtn = screen.getByRole('button', { name: 'Remove source' })
    expect(document.querySelector('dialog.confirm-dialog')).toBeInTheDocument()
    expect(document.activeElement).toBe(cancelBtn)

    await userEvent.tab()
    expect(document.activeElement).toBe(confirmBtn)
    await userEvent.keyboard('{Enter}')

    // Wait for modal dialog teardown, Refresh unmount, and focus restoration past dialog inertness.
    await waitFor(() => {
      expect(document.querySelector('dialog.confirm-dialog')).toBeNull()
      expect(screen.queryByRole('button', { name: /Refresh/i })).toBeNull()
    })
    const urlInput = screen.getByLabelText('Store index URL')
    await waitFor(() => {
      expect(document.activeElement).toBe(urlInput)
    })

    // Header height stays identical when Refresh disappears.
    expect(Math.abs(toolbar.getBoundingClientRect().height - withSourceHeight)).toBeLessThanOrEqual(
      1,
    )
  })

  // FR-PLUGIN-107
  it('moves real-browser focus to the active tab when a focused Refresh button unmounts', async () => {
    pluginsState.indexes = [
      {
        id: 'idx-1',
        url: 'https://plugins.example.com/index.json',
        name: 'Examples',
        last_error: null,
      },
    ]
    pluginsState.store = [
      {
        id: 'idx-1',
        url: 'https://plugins.example.com/index.json',
        name: 'Examples',
        error: null,
        plugins: [],
      },
    ]
    vi.mocked(pluginsApi.installations).mockResolvedValueOnce({
      secret_key: false,
      installations: [],
    })
    vi.mocked(pluginsApi.indexes).mockResolvedValueOnce([])
    vi.mocked(pluginsApi.store).mockResolvedValueOnce({ indexes: [], updates: [] })

    render(PluginsTabConfirmHarness, {})

    const refreshBtn = screen.getByRole('button', { name: 'Refresh' })
    refreshBtn.focus()
    expect(document.activeElement).toBe(refreshBtn)

    // Press Enter on Refresh; server responds with zero sources so Refresh unmounts.
    await userEvent.keyboard('{Enter}')
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Refresh|Checking indexes and updates/i })).toBeNull()
    })
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: /^Installed/ }))
  })
})
