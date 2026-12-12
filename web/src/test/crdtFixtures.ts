import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  indexTreeOfSnapshot,
  readIndex,
  seedIndex,
  updateFolder,
} from '@/lib/collab/indexDocument'
import {
  type IndexTree,
  workspaceFolderOf,
} from '@/lib/models/workspace/indexTree'
import { stripLeadingEmoji } from '@/lib/models/page/pageModel'
import type { Snapshot } from '@/lib/models/types'

/**
 * Builds the index document before and after a folder rename. `update` is the
 * incremental Yrs update emitted by the rename, matching what the app sends.
 */
export async function indexStateWithFolder(
  before: string,
  after: string,
): Promise<{ initial: Uint8Array; update: Uint8Array; renamed: Uint8Array }> {
  await initWasm()
  const document = new WasmCrdtDocument()
  seedIndex(document)
  // The Projects folder, by name: its id is generated.
  const projects = workspaceFolderOf(readIndex(document).nodes)?.children?.find(
    (node) => stripLeadingEmoji(node.name) === 'Projects',
  )?.id
  if (!projects) throw new Error('the seeded index has no Projects folder')
  updateFolder(document, projects, { name: before })
  const initial = document.encodeState()
  const [update] = updateFolder(document, projects, { name: after })
  if (!update) throw new Error('the rename changed nothing')
  return { initial, update, renamed: document.encodeState() }
}

/** The folder tree a snapshot of the index document holds. */
export function indexTreeOf(snapshot: Snapshot): IndexTree {
  return indexTreeOfSnapshot(snapshot)
}
