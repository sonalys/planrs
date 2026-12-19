import { flushSync } from 'svelte'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  initWasm,
  WasmCrdtDocument,
  WasmEditorBridge,
} from '@/lib/api/wasm'
import { emitCrdtLocalUpdate } from '@/lib/collab/crdtBus'
import { newDocumentId, userId } from '@/lib/models/ids'
import type { DocumentResetMessage } from '@/lib/api/socket'

const pages = vi.hoisted(() => {
  type FakeHandlers = {
    onInitial?: (state: Uint8Array) => void
    onReset?: (state: Uint8Array, event?: DocumentResetMessage | null) => void
  }
  const state = {
    initial: new Uint8Array() as Uint8Array,
    sent: [] as Uint8Array[],
    closed: [] as string[],
    nextWait: null as (() => Promise<Uint8Array>) | null,
    lastHandlers: null as FakeHandlers | null,
  }
  class FakeSocket {
    constructor(
      readonly documentId: string,
      _mode: unknown,
      readonly handlers: FakeHandlers,
    ) {
      state.lastHandlers = handlers
    }
    connect(): void {}
    close(): void {
      state.closed.push(this.documentId)
    }
    waitForInitial(): Promise<Uint8Array> {
      const custom = state.nextWait
      state.nextWait = null
      return custom ? custom() : Promise.resolve(state.initial)
    }
    sendUpdate(update: Uint8Array): string {
      state.sent.push(update)
      return `key-${state.sent.length}`
    }
    sendAwareness(): void {}
    requestAwareness(): void {}
  }
  return { state, FakeSocket }
})

vi.mock('@/lib/api/socket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/socket')>()),
  DocumentSocket: pages.FakeSocket,
}))

const {
  closeSelectedPage,
  connectDocument,
  MENTION_RECONCILE_DELAY,
  pageDocumentState,
  sendPageUpdate,
  writePageBlocksOutcome,
} = await import('./pageDocument.svelte')
const { documentsState } = await import('@/lib/app/core/documents.svelte')
const { noticesState } = await import('@/lib/app/core/notices.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')
const { pagePropertiesState } = await import('./pageProperties.svelte')

beforeAll(async () => {
  await initWasm()
})

afterEach(() => {
  closeSelectedPage()
  pages.state.sent = []
  pages.state.closed = []
  pages.state.nextWait = null
  pages.state.lastHandlers = null
})

describe('sendPageUpdate', () => {
  it('sends the typing the editor still batches first', async () => {
    pages.state.initial = new WasmCrdtDocument().encodeState()
    await connectDocument(newDocumentId())
    const crdt = pageDocumentState.crdt
    if (!crdt) throw new Error('the page was not opened')
    const bridge = crdt.createEditorBridge('text:body', false)
    const typedUpdate = bridge.replaceChildren(
      [],
      0,
      0,
      JSON.stringify([
        { type: 'paragraph', content: [{ type: 'text', text: 'hello' }] },
      ]),
    )
    emitCrdtLocalUpdate(crdt, typedUpdate, {
      origin: 'local',
      fromBridge: true,
    })
    bridge.free()
    expect(pages.state.sent).toHaveLength(0)

    const update = crdt.setProperty('status', JSON.stringify('done'))
    sendPageUpdate(update)

    expect(pages.state.sent).toHaveLength(2)
    const [typed, sent] = pages.state.sent
    expect([...(sent ?? [])]).toEqual([...update])
    const received = WasmEditorBridge.fromState(
      typed ?? new Uint8Array(),
      'text:body',
    )
    expect(JSON.parse(received.toPmDocJson())).toMatchObject({
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }],
    })
    received.free()
  })
})

describe('the members the page tags', () => {
  function registered(): string[] {
    const copy = new WasmCrdtDocument()
    for (const update of pages.state.sent) copy.applyUpdate(update)
    const members = JSON.parse(copy.mentions()) as string[]
    copy.free()
    return members
  }

  afterEach(() => {
    vi.useRealTimers()
  })
  it('follow the mentions a while after the last edit, and when the page closes', async () => {
    vi.useFakeTimers()
    pages.state.initial = new WasmCrdtDocument().encodeState()
    await connectDocument(newDocumentId())
    const crdt = pageDocumentState.crdt
    if (!crdt) throw new Error('the page was not opened')
    const bridge = crdt.createEditorBridge('text:body', false)
    const addedMention = bridge.replaceChildren(
      [],
      0,
      0,
      JSON.stringify([
        {
          type: 'paragraph',
          content: [{ type: 'mention', attrs: { user: 'ann' } }],
        },
      ]),
    )
    emitCrdtLocalUpdate(crdt, addedMention, {
      origin: 'local',
      fromBridge: true,
    })
    sendPageUpdate(
      crdt.setProperty(
        'owner',
        JSON.stringify({ type: 'user', value: { $user: 'bob' } }),
      ),
    )
    expect(JSON.parse(crdt.mentions())).toEqual([])

    vi.advanceTimersByTime(MENTION_RECONCILE_DELAY)
    expect(JSON.parse(crdt.mentions())).toEqual(['ann', 'bob'])
    expect(registered()).toEqual(['ann', 'bob'])
    const sent = pages.state.sent.length
    vi.advanceTimersByTime(MENTION_RECONCILE_DELAY * 2)
    expect(pages.state.sent).toHaveLength(sent)
    const removedMention = bridge.replaceChildren([], 0, 1, '[]')
    emitCrdtLocalUpdate(crdt, removedMention, {
      origin: 'local',
      fromBridge: true,
    })
    bridge.free()
    closeSelectedPage()
    expect(registered()).toEqual(['bob'])
  })
  it('reconciles commenters on comment writes and flushes on page close', async () => {
    vi.useFakeTimers()
    pages.state.initial = new WasmCrdtDocument().encodeState()
    await connectDocument(newDocumentId())
    const crdt = pageDocumentState.crdt
    if (!crdt) throw new Error('the page was not opened')

    function registeredCommenters(): string[] {
      const copy = new WasmCrdtDocument()
      for (const update of pages.state.sent) copy.applyUpdate(update)
      const members = JSON.parse(copy.commenters()) as string[]
      copy.free()
      return members
    }

    sendPageUpdate(
      crdt.setPageBlocks(
        JSON.stringify([{ id: 'cmts1', type: 'comments', comments: {} }]),
      ),
    )
    sendPageUpdate(
      crdt.addBlocks(
        JSON.stringify([
          {
            block: {
              id: 'c1',
              type: 'comment',
              author: 'ann',
              body: 'Looks good',
              createdAt: '2026-12-12T08:00:00Z',
            },
            parent: 'cmts1',
          },
        ]),
      ),
    )
    expect(JSON.parse(crdt.commenters())).toEqual([])

    vi.advanceTimersByTime(MENTION_RECONCILE_DELAY)
    expect(JSON.parse(crdt.commenters())).toEqual(['ann'])
    expect(registeredCommenters()).toEqual(['ann'])
    sendPageUpdate(crdt.removeBlockTrees(JSON.stringify(['cmts1'])))
    closeSelectedPage()
    expect(registeredCommenters()).toEqual([])
  })
  it('still flushes block updates when reconcileCommenters throws', async () => {
    pages.state.initial = new WasmCrdtDocument().encodeState()
    await connectDocument(newDocumentId())
    const crdt = pageDocumentState.crdt
    if (!crdt) throw new Error('the page was not opened')
    noticesState.editorError = ''
    const spy = vi.spyOn(crdt, 'reconcileCommenters').mockImplementation(() => {
      throw new Error('commenter reconcile failed')
    })
    try {
      const outcome = writePageBlocksOutcome((doc, made) => {
        made(
          doc.setPageBlocks(
            JSON.stringify([{ id: 'cmts1', type: 'comments', comments: {} }]),
          ),
        )
      })
      expect(outcome.sent).toBe(true)
      expect(outcome.refused).toBeInstanceOf(Error)
      expect(pages.state.sent).toHaveLength(1)
      expect(noticesState.editorError).toContain('commenter reconcile failed')
    } finally {
      spy.mockRestore()
      noticesState.editorError = ''
    }
  })
})

describe('teardown and load recovery', () => {
  it('ignores stale closeSelectedPage(profileId) during Svelte teardown in the same batch as connectDocument(nextId)', async () => {
    const profileId = newDocumentId()
    const welcomeId = newDocumentId()
    const emptyState = new WasmCrdtDocument().encodeState()
    pages.state.initial = emptyState
    await connectDocument(profileId)
    expect(routingState.selectedId).toBe(profileId)
    expect(pageDocumentState.initialLoaded).toBe(true)

    let resolveWelcome!: (bytes: Uint8Array) => void
    pages.state.nextWait = () =>
      new Promise<Uint8Array>((resolve) => {
        resolveWelcome = resolve
      })

    let profileOpen = $state(true)
    const cleanup = $effect.root(() => {
      $effect(() => {
        if (!profileOpen) return
        return () => {
          closeSelectedPage(profileId)
        }
      })
    })
    flushSync()
    pages.state.closed = []

    let welcomePromise!: Promise<void>
    flushSync(() => {
      profileOpen = false
      welcomePromise = connectDocument(welcomeId)
    })

    expect(pages.state.closed).toEqual([profileId])
    expect(routingState.selectedId).toBe(welcomeId)

    resolveWelcome(emptyState)
    await welcomePromise
    expect(routingState.selectedId).toBe(welcomeId)
    expect(pageDocumentState.initialLoaded).toBe(true)
    expect(pageDocumentState.loadError).toBe('')
    cleanup()
  })

  it('does not double-free WASM CRDT or expose disposed CRDT during Svelte teardown', async () => {
    const profileId = newDocumentId()
    pages.state.initial = new WasmCrdtDocument().encodeState()
    await connectDocument(profileId)

    let profileOpen = $state(true)
    let teardownSawCrdt: unknown = 'unread'
    const cleanup = $effect.root(() => {
      $effect(() => {
        if (!profileOpen) return
        return () => {
          teardownSawCrdt = pageDocumentState.crdt
          closeSelectedPage(profileId)
          closeSelectedPage()
        }
      })
    })
    flushSync()

    expect(() => {
      flushSync(() => {
        profileOpen = false
        closeSelectedPage()
      })
    }).not.toThrow()
    expect(teardownSawCrdt).toBeNull()
    expect(routingState.selectedId).toBeNull()
    expect(pageDocumentState.crdt).toBeNull()
    cleanup()
  })

  it('closes the active document when closeSelectedPage(expectedId) matches', async () => {
    const profileId = newDocumentId()
    pages.state.initial = new WasmCrdtDocument().encodeState()
    await connectDocument(profileId)

    closeSelectedPage(profileId)
    expect(routingState.selectedId).toBeNull()
    expect(pageDocumentState.crdt).toBeNull()
    expect(pageDocumentState.initialLoaded).toBe(false)
  })

  it('records loadError on initial timeout and recovers when onInitial later arrives', async () => {
    const pageId = newDocumentId()
    const emptyState = new WasmCrdtDocument().encodeState()
    pages.state.nextWait = () =>
      Promise.reject(new Error('Timed out waiting for the initial document state'))

    await connectDocument(pageId)
    expect(routingState.selectedId).toBe(pageId)
    expect(pageDocumentState.initialLoaded).toBe(false)
    expect(pageDocumentState.loadError).toBe(
      'Timed out waiting for the initial document state',
    )

    pages.state.lastHandlers?.onInitial?.(emptyState)
    await vi.waitFor(() => {
      expect(pageDocumentState.initialLoaded).toBe(true)
    })
    expect(pageDocumentState.loadError).toBe('')
    expect(pageDocumentState.crdt).not.toBeNull()
  })

  it('reprojects page properties, sidebar title, activity, and clears stale drafts on onReset', async () => {
    const pageId = newDocumentId()
    const restorerId = userId('0190a000-0000-7000-8000-00000000a801')
    const restoredAt = '2026-12-19T09:15:00Z'

    const live = new WasmCrdtDocument()
    live.declarePage(pageId)
    live.setProperty('title', JSON.stringify('Live Title'))
    live.createProperty(
      pageId,
      'status',
      JSON.stringify({ type: 'string', value: 'closed' }),
      1,
    )
    pages.state.initial = live.encodeState()
    live.free()

    documentsState.documents = [
      {
        id: pageId,
        created_at: '2026-12-18T00:00:00Z',
        updated_at: '2026-12-18T00:00:00Z',
        deleted_at: null,
        deleted_by: null,
        properties: {
          content_type: 'page',
          folder: 'work',
          title: 'Live Title',
          status: { type: 'string', value: 'closed' },
        },
      },
    ]
    documentsState.pageTitles = { [pageId]: 'Live Title' }

    await connectDocument(pageId)
    pagePropertiesState.propertyDrafts.value = { status: 'unsaved' }
    pagePropertiesState.editingProperty = 'status'

    const snap = new WasmCrdtDocument()
    snap.declarePage(pageId)
    snap.setProperty('title', JSON.stringify('Restored Title'))
    snap.createProperty(
      pageId,
      'status',
      JSON.stringify({ type: 'string', value: 'open' }),
      1,
    )
    const snapBytes = snap.encodeState()
    snap.free()

    pages.state.lastHandlers?.onReset?.(snapBytes, {
      type: 'document_reset',
      document_id: pageId,
      id: 12,
      actor_id: restorerId,
      created_at: restoredAt,
      epoch: 1,
    })

    expect(pageDocumentState.snapshot.properties.title).toBe('Restored Title')
    expect(documentsState.pageTitles[pageId]).toBe('Restored Title')
    expect(documentsState.documents[0]?.properties.title).toBe('Restored Title')
    expect(documentsState.documents[0]?.properties.status).toEqual({
      type: 'string',
      value: 'open',
    })
    expect(documentsState.documents[0]?.updated_at).toBe(restoredAt)
    expect(documentsState.pageActivity?.last_editor?.id).toBe(restorerId)
    expect(documentsState.pageActivity?.last_editor_at).toBe(restoredAt)
    expect(pagePropertiesState.propertyDrafts.value).toEqual({})
    expect(pagePropertiesState.editingProperty).toBeNull()
    documentsState.documents = []
    documentsState.pageTitles = {}
  })
})
