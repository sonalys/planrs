import {
  clearAutomationTraces,
  mergeUpdatesWasm,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import type { DocumentId } from '@/lib/models/ids'

export interface DeepCloneInput {
  rootId: DocumentId

  state: (id: DocumentId) => Promise<Uint8Array | null>
  newId: () => DocumentId

  rootProperties: Record<string, unknown>

  rootTitle?: string
}

interface DeepClonePlan {
  rootId: DocumentId
  operations: DocumentBatchOperation[]
}

function merged(updates: Uint8Array[]): Uint8Array | undefined {
  const present = updates.filter((update) => update.length > 0)
  if (present.length === 0) return undefined
  return present.length === 1 ? present[0] : mergeUpdatesWasm(present)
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
    updates.push(
      root.rewriteAutomationIds(JSON.stringify({ [input.rootId]: rootCopy })),
    )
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
