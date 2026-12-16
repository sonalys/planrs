import { render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import {
  cacheDocumentInitial,
  cacheJson,
  forgetDocument,
} from '@/lib/api/offline'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { LocalWorkspaceSocket } from '@/lib/api/workspaceCache'
import {
  applyWorkspaceCoreUpdate,
  seedWorkspaceCore,
} from '@/lib/api/workspaceCore'
import {
  documentId,
  groupSubject,
  userId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import type { AccessRelation, DocumentSummary } from '@/lib/models/types'
import type {
  GlobalSearchGroup,
  GlobalSearchItem,
} from '@/lib/models/workspace/globalSearch'
import GlobalSearchDialog from './GlobalSearchDialog.svelte'

const PAGE_ITEM: GlobalSearchItem = {
  id: 'page:1',
  kind: 'page',
  category: 'pages',
  title: 'Quarterly Budget',
  subtitle: 'Finance',
  snippet: 'Review quarterly budget projections for Q4.',
  icon: 'page',
  score: 120,
  action: {
    kind: 'page',
    id: documentId('0190a000-0000-7000-8000-000000000091'),
  },
}

const SETTING_ITEM: GlobalSearchItem = {
  id: 'setting:appearance',
  kind: 'setting',
  category: 'settings',
  title: 'Appearance & themes',
  subtitle: 'Select installed themes and visual preferences',
  icon: 'palette',
  score: 80,
  action: {
    kind: 'settings',
    tab: 'appearance',
    appearance: { tab: 'themes' },
  },
}

const GROUPS: GlobalSearchGroup[] = [
  { key: 'pages', label: 'Pages', items: [PAGE_ITEM] },
  { key: 'settings', label: 'Settings', items: [SETTING_ITEM] },
]

describe('GlobalSearchDialog in a real browser', () => {
  it('opens as a native modal dialog, highlights fuzzy matches, navigates with keyboard, and dismisses on backdrop click', async () => {
    await page.viewport(1280, 800)
    await vi.waitFor(() => expect(window.innerWidth).toBe(1280))
    const onSelect = vi.fn()
    const onClose = vi.fn()
    const onQueryChange = vi.fn()
    const onCategoryChange = vi.fn()

    const { container } = render(GlobalSearchDialog, {
      query: 'quaterly budgt',
      category: 'all',
      groups: GROUPS,
      loading: false,
      error: '',
      networkOnline: false,
      signedIn: true,
      isAdmin: true,
      onQueryChange,
      onCategoryChange,
      onSelect,
      onClose,
    })

    const dialog = container.querySelector('dialog')
    expect(dialog).not.toBeNull()
    expect(dialog?.open).toBe(true)
    expect(dialog?.getAttribute('closedby')).toBe('any')

    const input = screen.getByRole('combobox')
    expect(document.activeElement).toBe(input)
    expect(
      screen.getByText(/Offline · Searching saved pages on this device only/),
    ).toBeVisible()

    const marks = Array.from(container.querySelectorAll('mark')).map((el) =>
      el.textContent?.toLowerCase(),
    )
    expect(marks).toContain('quarterly')
    expect(marks).toContain('budget')

    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(SETTING_ITEM)

    const rect = dialog?.getBoundingClientRect()
    expect(rect).toBeDefined()
    if (dialog && rect) {
      dialog.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 4,
          clientY: 4,
        }),
      )
      dialog.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          clientX: 4,
          clientY: 4,
        }),
      )
      dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    }
    await userEvent.click(screen.getByRole('button', { name: 'Close search' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('indexes and searches only offline-available pages in real IndexedDB + WASM with partial block updates', async () => {
    await initWasm()
    const adminId = userId('0190a000-0000-7000-8000-000000000801')
    const offlineDocId = documentId('0190a000-0000-7000-8000-000000000811')
    const remoteOnlyDocId = documentId('0190a000-0000-7000-8000-000000000812')
    const now = '2026-12-14T12:00:00Z'

    const offlineDoc: DocumentSummary = {
      id: offlineDocId,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      properties: {
        content_type: 'page',
        title: 'Offline Field Notes',
        folder: WORKSPACE_FOLDER_KEY,
      },
    }
    const remoteOnlyDoc: DocumentSummary = {
      id: remoteOnlyDocId,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      properties: {
        content_type: 'page',
        title: 'Remote Uncached Spec',
        folder: WORKSPACE_FOLDER_KEY,
      },
    }
    const systemAdmin: AccessRelation = {
      subject_id: groupSubject('admin'),
      object_type: 'system',
      object_id: 'workspace',
      relation: 'admin',
    }
    const folderGrant: AccessRelation = {
      subject_id: adminId,
      object_type: 'folder',
      object_id: WORKSPACE_FOLDER_KEY,
      relation: 'editor',
    }

    cacheJson('session', {
      user_id: adminId,
      username: 'admin',
      groups: ['admin'],
    })
    cacheJson('documents', [offlineDoc, remoteOnlyDoc])
    cacheJson('accessRelations', [systemAdmin, folderGrant])
    cacheJson('offlineAccess', {
      userId: adminId,
      groups: ['admin'],
      relations: [systemAdmin, folderGrant],
      documents: [],
      savedAt: Date.now(),
    })
    await seedWorkspaceCore(
      [offlineDoc, remoteOnlyDoc],
      [systemAdmin, folderGrant],
      true,
      ['admin'],
    )

    const crdt = new WasmCrdtDocument()
    crdt.setProperty('title', JSON.stringify('Offline Field Notes'))
    crdt.addBlock(
      JSON.stringify({
        id: 'blk-edit',
        type: 'text',
        value: 'Initial zephyrite telemetry marker',
      }),
      null,
      null,
    )
    crdt.addBlock(
      JSON.stringify({
        id: 'blk-keep',
        type: 'text',
        value: 'Preserved sapphire anchor paragraph',
      }),
      null,
      null,
    )
    const initialState = crdt.encodeState()
    await cacheDocumentInitial(offlineDocId, initialState)
    await applyWorkspaceCoreUpdate(offlineDocId, initialState)

    const socket = new LocalWorkspaceSocket()
    const firstHits = await socket.searchDocuments({ query: 'zephyrit' })
    expect(firstHits.map((hit) => hit.document.id)).toEqual([offlineDocId])
    expect(firstHits[0]?.snippet).toContain('zephyrite')

    const remoteHits = await socket.searchDocuments({
      query: 'Remote Uncached',
    })
    expect(remoteHits).toEqual([])

    const dirRemote = await socket.queryDocuments({
      folder: WORKSPACE_FOLDER_KEY,
      search: 'Remote Uncached',
    })
    expect(dirRemote.items).toEqual([])

    const update = crdt.patchBlock(
      'blk-edit',
      JSON.stringify({ value: 'Updated amberstone calibration note' }),
    )
    crdt.free()
    await applyWorkspaceCoreUpdate(offlineDocId, update)

    const staleHits = await socket.searchDocuments({ query: 'zephyrit' })
    expect(staleHits).toEqual([])

    const updatedHits = await socket.searchDocuments({ query: 'amberston' })
    expect(updatedHits.map((hit) => hit.document.id)).toEqual([offlineDocId])
    expect(updatedHits[0]?.snippet).toContain('amberstone')

    const untouchedHits = await socket.searchDocuments({ query: 'saphire' })
    expect(untouchedHits.map((hit) => hit.document.id)).toEqual([offlineDocId])

    await forgetDocument(offlineDocId)
    const clearedHits = await socket.searchDocuments({ query: 'amberston' })
    expect(clearedHits).toEqual([])
  })
})
