import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm } from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import { documentId, newSectionId } from '@/lib/models/ids'
import { newChecklistBlock } from './checklistPaste'
import { workspace } from './connection.svelte'
import { routingState } from './routing.svelte'

/*
 * FR-CHECK-054, DR-0037: every checklist block made from the block menu or a
 * slash command names an empty list of its own, a part of the page.
 */

const PAGE = documentId('0190a000-0000-7000-8000-000000000c01')

afterEach(() => {
  vi.restoreAllMocks()
  routingState.selectedId = null
})

describe('newChecklistBlock', () => {
  beforeAll(() => initWasm())

  // FR-CHECK-054
  it('gives each new checklist block a list of its own under the page', async () => {
    routingState.selectedId = PAGE
    const batches: DocumentBatchOperation[][] = []
    vi.spyOn(workspace, 'applyDocumentBatch').mockImplementation(
      async (operations) => {
        batches.push([...operations])
        return []
      },
    )

    const first = newChecklistBlock(newSectionId())
    const second = newChecklistBlock(newSectionId())

    expect(first.type).toBe('checklist')
    expect(second.type).toBe('checklist')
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
