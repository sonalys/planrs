import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm } from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import { documentId, newSectionId } from '@/lib/models/ids'
import { newChecklistBlock } from './checklistPaste'
import { workspace } from './connection.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import { routingState } from './routing.svelte'

/*
 * FR-CHECK-054, FR-CHECK-070, DR-0060: every checklist block made from the
 * block menu or a slash command holds entries of its own: as blocks inside
 * it, in the page, so the block alone is the new checklist. On a page made
 * before FR-CHECK-054 whose own checklist section still holds entries, it
 * names an empty list of its own, a part of the page, as before.
 */

const PAGE = documentId('0190a000-0000-7000-8000-000000000c01')
const LEGACY_ENTRY = documentId('0190a000-0000-7000-8000-000000000c02')

function spyBatches(): DocumentBatchOperation[][] {
  const batches: DocumentBatchOperation[][] = []
  vi.spyOn(workspace, 'applyDocumentBatch').mockImplementation(
    async (operations) => {
      batches.push([...operations])
      return []
    },
  )
  return batches
}

afterEach(() => {
  vi.restoreAllMocks()
  routingState.selectedId = null
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks: null,
  }
})

describe('newChecklistBlock', () => {
  beforeAll(() => initWasm())

  // FR-CHECK-054, FR-CHECK-070
  it('makes each new checklist block alone, holding its entries inside it', async () => {
    routingState.selectedId = PAGE
    const batches = spyBatches()

    const first = newChecklistBlock(newSectionId())
    const second = newChecklistBlock(newSectionId())

    expect(first).toEqual({ id: first.id, type: 'checklist' })
    expect(second).toEqual({ id: second.id, type: 'checklist' })
    expect(first.id).not.toBe(second.id)
    // No list document, and no document for its entries.
    await Promise.resolve()
    expect(batches).toEqual([])
  })

  // FR-CHECK-054: a page that still shows its own checklist section.
  it('gives each new checklist block a list of its own on a page whose own checklist holds entries', async () => {
    routingState.selectedId = PAGE
    pageDocumentState.snapshot = {
      shape: null,
      sections: {
        checklist: [
          { $ref: LEGACY_ENTRY, properties: { label: 'title', done: 'done' } },
        ],
      },
      properties: {},
      blocks: null,
    }
    const batches = spyBatches()

    const first = newChecklistBlock(newSectionId())
    const second = newChecklistBlock(newSectionId())

    const firstList = first.checklist?.$ref
    const secondList = second.checklist?.$ref
    expect(firstList).toBeTruthy()
    expect(secondList).toBeTruthy()
    expect(firstList).not.toBe(secondList)

    await vi.waitFor(() => expect(batches).toHaveLength(2))
    // Each list is made with no entries, as a part of the open page.
    for (const [index, list] of [firstList, secondList].entries()) {
      const operations = batches[index] ?? []
      expect(operations).toHaveLength(1)
      expect(operations[0]?.id).toBe(list)
      expect(operations[0]?.properties).toMatchObject({ parent: PAGE })
    }
  })
})
