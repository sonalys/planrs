import { flushSync } from 'svelte'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { writePageProperty } from '@/lib/api/pagePropertyWrites'
import { declarePage, initWasm, propertiesById, WasmCrdtDocument } from '@/lib/api/wasm'
import type { Automation } from '@/lib/models/automations'
import { type DocumentId, newDocumentId } from '@/lib/models/ids'

/*
 * FR-AUTO-222 (DR-0074 package P2d): Svelte 5 reactivity safety for
 * `automationValuesFor` / `readOtherPages` — calling `automationValuesFor`
 * inside `$derived` must never trigger `state_unsafe_mutation`, must update
 * reactively once background reads finish, must not invalidate subscribers on
 * unchanged `again = true` refreshes, and must not enter an infinite fetch
 * loop when failing or exceeding `OTHER_PAGES_KEPT`.
 */

const elsewhere = vi.hoisted(() => ({
  documents: new Map<string, WasmCrdtDocument>(),
  fail: new Set<string>(),
}))

vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  withDocumentSocket: vi.fn(async (id: string, action: (document: WasmCrdtDocument) => void) => {
    if (elsewhere.fail.has(id)) throw new Error('socket offline')
    const document = elsewhere.documents.get(id)
    if (!document) throw new Error(`missing document ${id}`)
    action(document)
  }),
}))

vi.mock('./access.svelte', () => ({
  accessState: {
    pageCanWrite: true,
    pageSchemaBlocked: false,
    accessRelations: [],
    accessControl: null,
    hydratedDocuments: {},
    deniedReferenceIds: {},
    pageAccessCache: {},
  },
  failedDocumentRequests: new Map(),
  canReadReference: () => true,
  canWriteLocally: () => true,
  canWriteReference: () => true,
  cachedWriteAccess: () => true,
  requireLocalWrite: () => true,
  requirePageWrite: () => true,
  createAccessControl: () => null,
  rebuildAccessControl: () => {},
  refreshAccessRelations: async () => {},
  syncReferenceTargets: () => {},
  ensureReferenceMetadata: () => {},
  referenceAccess: () => 'readable',
  referenceVisible: () => ({ visible: true, request: false, offline: false }),
  referenceOfflineUnavailable: () => false,
  referenceReadState: () => 'readable',
  filterReadableDocuments: <T,>(docs: T[]) => docs,
}))

const { withDocumentSocket } = await import('@/lib/api/documentSockets')
const { pageDocumentState, refreshSnapshot } = await import('./pageDocument.svelte')
const { routingState } = await import('./routing.svelte')
const { automationValuesFor, forgetOtherPages, OTHER_PAGES_KEPT, readOtherPages } = await import(
  './automationHandles'
)

const boolean = (value: boolean) => ({ type: 'boolean', value })

function makeOtherPage(name = 'Ready'): { id: DocumentId; propId: string } {
  const id = newDocumentId()
  const doc = new WasmCrdtDocument()
  declarePage(doc, id)
  writePageProperty(doc, id, name, boolean(true))
  doc.takeLocalChanges()
  elsewhere.documents.set(id, doc)
  const propId = propertiesById(doc).find((held) => held.name === name)?.id ?? ''
  return { id, propId }
}

function makeRule(
  page: WasmCrdtDocument,
  pageId: DocumentId,
  otherId: DocumentId,
  otherPropId: string,
): Automation {
  const goId = propertiesById(page).find((held) => held.name === 'Go')?.id ?? ''
  const noteId = propertiesById(page).find((held) => held.name === 'Note')?.id ?? ''
  return {
    name: 'Go when ready',
    enabled: true,
    rules: [
      {
        on: `<expression v="1"><value doc="${pageId}" property="${goId}"/>.changed</expression>`,
        if: [`<expression v="1"><value doc="${otherId}" property="${otherPropId}"/> == true</expression>`],
        // biome-ignore lint/suspicious/noThenProperty: a rule's stored THEN list (DR-0071); an array is no thenable.
        then: [
          {
            kind: 'set',
            target: { value: { doc: pageId, property: noteId } },
            value: '<expression v="1">&quot;go&quot;</expression>',
          },
        ],
      },
    ],
  } as unknown as Automation
}

function openDeclaredPage(): { page: WasmCrdtDocument; pageId: DocumentId } {
  const pageId = newDocumentId()
  const page = new WasmCrdtDocument()
  declarePage(page, pageId)
  writePageProperty(page, pageId, 'Go', boolean(false))
  writePageProperty(page, pageId, 'Note', { type: 'string', value: '' })
  page.takeLocalChanges()
  routingState.selectedId = pageId
  pageDocumentState.crdt = page
  refreshSnapshot()
  return { page, pageId }
}

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

describe('other-page handles in Svelte 5 reactivity (FR-AUTO-222)', () => {
  beforeAll(() => initWasm())

  beforeEach(() => {
    elsewhere.documents.clear()
    elsewhere.fail.clear()
    forgetOtherPages()
    vi.mocked(withDocumentSocket).mockClear()
  })

  it('resolves reactively inside $derived without unsafe state mutation or no-op churn', async () => {
    const { page, pageId } = openDeclaredPage()
    const other = makeOtherPage()
    const rule = makeRule(page, pageId, other.id, other.propId)
    const seen: number[] = []

    const destroy = $effect.root(() => {
      const resolved = $derived(automationValuesFor(rule, pageId))
      $effect(() => {
        const count = Object.values(resolved.handles).filter(
          (handle) => handle.kind === 'property' && handle.document === other.id,
        ).length
        seen.push(count)
      })
    })
    try {
      flushSync()
      expect(seen).toEqual([0])

      // Let the background read scheduled by `fromOtherPages` settle and flush Svelte.
      await drainMicrotasks()
      flushSync()
      expect(seen).toEqual([0, 1])
      expect(withDocumentSocket).toHaveBeenCalledTimes(1)

      // Refreshing with `again = true` when nothing changed on `other` must not
      // trigger redundant reactive re-evaluations.
      await readOtherPages([rule], pageId, true)
      flushSync()
      expect(seen).toEqual([0, 1])
      expect(withDocumentSocket).toHaveBeenCalledTimes(2)
    } finally {
      destroy()
    }
  })

  it('does not enter an LRU thrashing loop when a page references more than OTHER_PAGES_KEPT pages', async () => {
    const { page, pageId } = openDeclaredPage()
    const total = OTHER_PAGES_KEPT + 2
    const rules = Array.from({ length: total }, () => {
      const other = makeOtherPage()
      return makeRule(page, pageId, other.id, other.propId)
    })

    const destroy = $effect.root(() => {
      const all = $derived(rules.map((rule) => automationValuesFor(rule, pageId)))
      $effect(() => {
        void all.length
      })
    })
    try {
      flushSync()
      for (let i = 0; i < 20; i += 1) {
        await drainMicrotasks()
        flushSync()
      }
      // Every other page is read at most once despite eviction of the oldest entries.
      expect(withDocumentSocket).toHaveBeenCalledTimes(total)
    } finally {
      destroy()
    }
  })

  it('backs off failed background reads inside $derived instead of storming on re-renders', async () => {
    const { page, pageId } = openDeclaredPage()
    const other = makeOtherPage()
    const rule = makeRule(page, pageId, other.id, other.propId)
    elsewhere.fail.add(other.id)

    let bump = $state(0)
    const destroy = $effect.root(() => {
      const resolved = $derived.by(() => {
        void bump
        return automationValuesFor(rule, pageId)
      })
      $effect(() => {
        void resolved.checked.length
      })
    })
    try {
      flushSync()
      await drainMicrotasks()
      expect(withDocumentSocket).toHaveBeenCalledTimes(1)

      // Subsequent reactive updates during backoff must not re-fire background fetches.
      bump += 1
      flushSync()
      bump += 1
      flushSync()
      await drainMicrotasks()
      expect(withDocumentSocket).toHaveBeenCalledTimes(1)
    } finally {
      destroy()
    }
  })

  it('resolves sibling properties from two rules reading the same other page inside $derived', async () => {
    const { page, pageId } = openDeclaredPage()
    const otherId = newDocumentId()
    const otherDoc = new WasmCrdtDocument()
    declarePage(otherDoc, otherId)
    writePageProperty(otherDoc, otherId, 'Ready', boolean(true))
    writePageProperty(otherDoc, otherId, 'Count', { type: 'integer', value: 4 })
    otherDoc.takeLocalChanges()
    elsewhere.documents.set(otherId, otherDoc)
    const readyId = propertiesById(otherDoc).find((held) => held.name === 'Ready')?.id ?? ''
    const countId = propertiesById(otherDoc).find((held) => held.name === 'Count')?.id ?? ''
    const ruleA = makeRule(page, pageId, otherId, readyId)
    const ruleB = makeRule(page, pageId, otherId, countId)

    let namesA: string[] = []
    let namesB: string[] = []
    const destroy = $effect.root(() => {
      const a = $derived(automationValuesFor(ruleA, pageId))
      const b = $derived(automationValuesFor(ruleB, pageId))
      $effect(() => {
        namesA = Object.values(a.handles)
          .filter((handle) => handle.kind === 'property' && handle.document === otherId)
          .map((handle) => (handle.kind === 'property' ? handle.name : ''))
        namesB = Object.values(b.handles)
          .filter((handle) => handle.kind === 'property' && handle.document === otherId)
          .map((handle) => (handle.kind === 'property' ? handle.name : ''))
      })
    })
    try {
      flushSync()
      expect(namesA).toEqual([])
      expect(namesB).toEqual([])

      for (let i = 0; i < 6; i += 1) {
        await drainMicrotasks()
        flushSync()
      }
      expect(namesA).toEqual(['Ready'])
      expect(namesB).toEqual(['Count'])
      expect(withDocumentSocket).toHaveBeenCalledTimes(2)
    } finally {
      destroy()
    }
  })
})
