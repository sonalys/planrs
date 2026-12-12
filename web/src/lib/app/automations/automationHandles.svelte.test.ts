import { flushSync } from 'svelte'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { writePageProperty } from '@/lib/api/pagePropertyWrites'
import {
  automationColumnName,
  declarePage,
  initWasm,
  propertiesById,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { Automation } from '@/lib/models/automations/automations'
import {
  type DocumentId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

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

vi.mock('@/lib/app/core/access.svelte', () => ({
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
const { pageDocumentState, refreshSnapshot } = await import('@/lib/app/page/pageDocument.svelte')
const { pageSectionsState } = await import('@/lib/app/page/pageSections.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')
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

describe('native own-page table handles and labels (FR-AUTO-223, FR-AUTO-225)', () => {
  beforeAll(() => initWasm())

  beforeEach(() => {
    forgetOtherPages()
    pageSectionsState.pageSections = []
  })

  it('resolves own-page table handles with table kind and column display labels, never UUIDs', () => {
    const pageId = newDocumentId()
    const headingId = newSectionId()
    const tableId = newSectionId()
    const colAmount = newColumnId()
    const colStatus = newColumnId()
    const colUnnamed = newColumnId()
    const rowId = newRowId()

    const page = new WasmCrdtDocument()
    declarePage(page, pageId)
    writePageProperty(page, pageId, 'Total', { type: 'integer', value: 0 })
    page.setPageBlocks(
      JSON.stringify([
        { id: headingId, type: 'heading', level: 2, value: '<p>Budget</p>' },
        { id: tableId, type: 'table' },
      ]),
    )
    page.addBlocks(
      JSON.stringify([
        { block: { id: colAmount, type: 'column', name: 'Amount', columnType: 'integer' }, parent: tableId },
        { block: { id: colStatus, type: 'column', name: 'Status', columnType: 'string' }, parent: tableId },
        { block: { id: colUnnamed, type: 'column', name: '', columnType: 'string' }, parent: tableId },
        {
          block: {
            id: rowId,
            type: 'row',
            [colAmount]: { type: 'integer', value: 15 },
            [colStatus]: { type: 'string', value: 'Open' },
          },
          parent: tableId,
        },
      ]),
    )
    page.takeLocalChanges()

    routingState.selectedId = pageId
    pageDocumentState.crdt = page
    refreshSnapshot()
    pageSectionsState.pageSections = [
      { id: headingId, type: 'heading', level: 2, value: '<p>Budget</p>' },
      { id: tableId, type: 'table' },
    ] as PageSectionEntry[]

    const totalId = propertiesById(page).find((held) => held.name === 'Total')?.id ?? ''
    const rule = {
      name: 'Budget summary',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${pageId}" block="${tableId}"/>.<column id="${colAmount}"/>.changed</expression>`,
          if: [
            `<expression v="1"><value doc="${pageId}" block="${tableId}" row="${rowId}" column="${colAmount}"/> &gt; 0 &amp;&amp; <value doc="${pageId}" block="${tableId}" row="${rowId}"/>.<column id="${colStatus}"/> == &quot;Open&quot;</expression>`,
          ],
          // biome-ignore lint/suspicious/noThenProperty: a rule's stored THEN list (DR-0071).
          then: [
            {
              kind: 'set',
              target: { value: { doc: pageId, property: totalId } },
              value: `<expression v="1"><value doc="${pageId}" block="${tableId}"/>.<column id="${colAmount}"/>.sum()</expression>`,
            },
          ],
        },
      ],
    } as unknown as Automation

    const amountKey = automationColumnName(colAmount)
    const statusKey = automationColumnName(colStatus)
    const unnamedKey = automationColumnName(colUnnamed)
    const resolved = automationValuesFor(rule, pageId, false)

    const listHandle = Object.values(resolved.handles).find((handle) => handle.kind === 'list')
    expect(listHandle).toMatchObject({
      kind: 'list',
      block: tableId,
      in_page: true,
      source: {
        kind: 'table',
        label: 'Table: Budget',
        block: tableId,
        fields: { [amountKey]: 'Amount', [statusKey]: 'Status', [unnamedKey]: 'Column' },
        columns: { [amountKey]: colAmount, [statusKey]: colStatus, [unnamedKey]: colUnnamed },
      },
    })
    const rowHandle = Object.values(resolved.handles).find((handle) => handle.kind === 'object')
    expect(rowHandle?.source).toMatchObject({
      kind: 'row',
      label: 'Budget › Row 1',
      fields: { [amountKey]: 'Amount', [statusKey]: 'Status', [unnamedKey]: 'Column' },
    })
    const cellHandle = Object.values(resolved.handles).find(
      (handle) => handle.kind === 'property' && handle.block === rowId,
    )
    expect(cellHandle?.source).toMatchObject({
      kind: 'cell',
      label: 'Budget › Row 1 › Amount',
    })

    expect(resolved.labels[amountKey]).toBe('Amount')
    expect(resolved.labels[statusKey]).toBe('Status')
    expect(resolved.labels[unnamedKey]).toBe('Column')
    for (const label of Object.values(resolved.labels)) {
      expect(label).not.toContain(colAmount)
      expect(label).not.toContain(colStatus)
      expect(label).not.toContain(colUnnamed)
      expect(label).not.toContain('v_col_')
    }

    // Even before pageSectionsState hydrates, table handles never fall back to 'checklist'.
    pageSectionsState.pageSections = []
    const crdtOnly = automationValuesFor(rule, pageId, false)
    const crdtList = Object.values(crdtOnly.handles).find((handle) => handle.kind === 'list')
    expect(crdtList?.source?.kind).toBe('table')
    expect(crdtOnly.labels[amountKey]).toBe('Amount')
    expect(crdtOnly.labels[unnamedKey]).toBe('Column')
  })

  // FR-AUTO-300, FR-AUTO-303: comments, poll, and poll_field handles preserve their
  // exact source kinds and display labels (never mislabeled as checklists).
  it('resolves own-page comments, poll, and poll_field handles with their display labels', () => {
    const pageId = newDocumentId()
    const commentsId = newSectionId()
    const pollId = newSectionId()
    const page = new WasmCrdtDocument()
    declarePage(page, pageId)
    page.setPageBlocks(
      JSON.stringify([
        { id: commentsId, type: 'comments', comments: { title: 'Review Notes' } },
        {
          id: pollId,
          type: 'poll',
          poll: { question: 'Release Friday?', multiple: false, closed: false },
        },
      ]),
    )
    routingState.selectedId = pageId
    pageDocumentState.crdt = page
    refreshSnapshot()
    pageSectionsState.pageSections = [
      { id: commentsId, type: 'comments', comments: { title: 'Review Notes' } },
      {
        id: pollId,
        type: 'poll',
        poll: { question: 'Release Friday?', multiple: false, closed: false },
      },
    ] as PageSectionEntry[]

    const rule = {
      name: 'Poll close note',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${pageId}" block="${pollId}"/>.closed</expression>`,
          if: [],
          // biome-ignore lint/suspicious/noThenProperty: stored rule THEN list (DR-0071).
          then: [
            {
              kind: 'append',
              target: { value: { doc: pageId, block: commentsId } },
              value: '<expression v="1">"Poll closed"</expression>',
            },
            {
              kind: 'set',
              target: { value: { doc: pageId, block: pollId, field: 'closed' } },
              value: '<expression v="1">true</expression>',
            },
          ],
        },
      ],
    } as unknown as Automation

    const resolved = automationValuesFor(rule, pageId, false)
    const commentsHandle = Object.values(resolved.handles).find(
      (handle) => handle.kind === 'list' && handle.block === commentsId,
    )
    const pollHandle = Object.values(resolved.handles).find(
      (handle) => handle.kind === 'object' && handle.source?.kind === 'poll',
    )
    const closedHandle = Object.values(resolved.handles).find(
      (handle) => handle.kind === 'property' && handle.source?.kind === 'poll_field',
    )
    expect(commentsHandle?.source).toMatchObject({
      kind: 'comments',
      label: 'Comments: Review Notes',
      block: commentsId,
    })
    expect(pollHandle?.source).toMatchObject({
      kind: 'poll',
      label: 'Release Friday?',
      block: pollId,
    })
    expect(closedHandle?.source).toMatchObject({
      kind: 'poll_field',
      label: 'Release Friday? › Closed',
      block: pollId,
    })

    // Even before pageSectionsState hydrates, comments handles never fall back to 'checklist'.
    pageSectionsState.pageSections = []
    const crdtOnly = automationValuesFor(rule, pageId, false)
    const crdtComments = Object.values(crdtOnly.handles).find(
      (handle) => handle.kind === 'list' && handle.block === commentsId,
    )
    expect(crdtComments?.source?.kind).toBe('comments')
  })
})
