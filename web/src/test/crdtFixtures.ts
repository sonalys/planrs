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

export async function indexStateWithFolder(
  before: string,
  after: string,
): Promise<{ initial: Uint8Array; update: Uint8Array; renamed: Uint8Array }> {
  await initWasm()
  const document = new WasmCrdtDocument()
  seedIndex(document)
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

export function indexTreeOf(snapshot: Snapshot): IndexTree {
  return indexTreeOfSnapshot(snapshot)
}
