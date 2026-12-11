import * as Y from 'yjs'
import { clearAutomationTraces, WasmCrdtDocument } from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import type { DocumentId } from '@/lib/models/ids'

/**
 * Plan a copy of a page (FR-DOC-011, FR-CANVAS-239, DR-0060 stages 2–4).
 *
 * Checklist entries, table columns and plain rows, and canvas objects (with
 * their nested checklist entries and table columns/rows) are all blocks inside
 * the page document, so cloning the page clones all of them in a single
 * document operation with zero part documents created. Pages the original
 * merely links to stay shared.
 */
export interface DeepCloneInput {
  rootId: DocumentId
  /** Current content of the source page, or null when it cannot be read. */
  state: (id: DocumentId) => Promise<Uint8Array | null>
  newId: () => DocumentId
  /** Placement and other properties the copy asks for. */
  rootProperties: Record<string, unknown>
  /** Title of the copy, when it differs from the original's. */
  rootTitle?: string
}

interface DeepClonePlan {
  rootId: DocumentId
  operations: DocumentBatchOperation[]
}

function merged(updates: Uint8Array[]): Uint8Array | undefined {
  const present = updates.filter((update) => update.length > 0)
  if (present.length === 0) return undefined
  return present.length === 1 ? present[0] : Y.mergeUpdates(present)
}

export async function planDeepClone(
  input: DeepCloneInput,
): Promise<DeepClonePlan | null> {
  const rootState = await input.state(input.rootId)
  if (!rootState) return null
  const root = new WasmCrdtDocument()
  let update: Uint8Array | undefined
  const rootCopy = input.newId()
  try {
    root.loadSnapshot(rootState)

    const updates: Uint8Array[] = []
    if (input.rootTitle !== undefined) {
      updates.push(root.setProperty('title', JSON.stringify(input.rootTitle)))
    }
    // FR-AUTO-129: the copy's automations name the copy, never the original.
    updates.push(
      root.rewriteAutomationIds(JSON.stringify({ [input.rootId]: rootCopy })),
    )
    // FR-AUTO-285: cloned pages start with an empty automation trace ledger.
    updates.push(clearAutomationTraces(root))
    update = merged(updates)
  } finally {
    root.free()
  }
  return {
    rootId: rootCopy,
    operations: [
      {
        id: rootCopy,
        sourceId: input.rootId,
        properties: input.rootProperties,
        ...(update ? { update } : {}),
      },
    ],
  }
}
