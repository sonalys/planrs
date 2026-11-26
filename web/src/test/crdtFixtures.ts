import { parseIndexTree, type IndexTree } from '../lib/indexTree'
import { initWasm, WasmCrdtDocument } from '../lib/wasm'

const INDEX_SHAPE = { title: 'string', tree: 'string', scratch: 'string' }

export function indexTree(name: string): IndexTree {
  return {
    nodes: [
      {
        name: 'Workspace',
        icon: '🏠',
        filter: { folder: 'workspace' },
        children: [
          {
            name,
            icon: '🚀',
            filter: { folder: 'workspace/projects' },
            children: [],
          },
        ],
      },
    ],
  }
}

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
  document.defineShape('workspace-index', JSON.stringify(INDEX_SHAPE))
  document.setSection('title', JSON.stringify('planrs'))
  document.setSection(
    'tree',
    JSON.stringify(JSON.stringify(indexTree(before), null, 2)),
  )
  document.setSection('scratch', JSON.stringify(''))
  const initial = document.encodeState()
  const update = document.setSection(
    'tree',
    JSON.stringify(JSON.stringify(indexTree(after), null, 2)),
  )
  return { initial, update, renamed: document.encodeState() }
}

export function indexTreeOf(value: unknown): IndexTree {
  return parseIndexTree(JSON.stringify(value))
}
