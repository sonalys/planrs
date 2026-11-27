import { describe, expect, it } from 'vitest'
import {
  DEFAULT_INDEX_TREE_TEXT,
  nextFolderKey,
  PROJECTS_FOLDER_KEY,
  RESOURCES_FOLDER_KEY,
} from './indexTree'
import {
  accessObjectId,
  folderKey,
  isUuidFolderPath,
  tryFolderKey,
  WORKSPACE_FOLDER_KEY,
} from './ids'

describe('folder keys', () => {
  it('roots generated folders at the fixed workspace UUID', () => {
    const key = nextFolderKey({ folder: WORKSPACE_FOLDER_KEY })
    expect(isUuidFolderPath(key)).toBe(true)
    expect(key.startsWith(`${WORKSPACE_FOLDER_KEY}/`)).toBe(true)
  })

  it('creates a UUID path for a top-level folder under the workspace root', () => {
    const key = nextFolderKey({})
    expect(isUuidFolderPath(key)).toBe(true)
    expect(key.startsWith(`${WORKSPACE_FOLDER_KEY}/`)).toBe(true)
  })

  it('does not carry a legacy name parent into a new key', () => {
    const key = nextFolderKey({ folder: 'workspace/projects' })
    expect(isUuidFolderPath(key)).toBe(true)
    expect(key.startsWith(`${WORKSPACE_FOLDER_KEY}/`)).toBe(true)
  })

  it('uses UUID paths in the default index tree', () => {
    const tree = JSON.parse(DEFAULT_INDEX_TREE_TEXT) as {
      nodes: Array<{ filter: Record<string, string>; children: unknown[] }>
    }
    const root = tree.nodes[0]
    expect(root.filter.folder).toBe(WORKSPACE_FOLDER_KEY)
    expect(root.children).toHaveLength(2)
    expect([PROJECTS_FOLDER_KEY, RESOURCES_FOLDER_KEY]).toContain(
      (root.children[0] as { filter: Record<string, string> }).filter.folder,
    )
  })

  it('rejects folder names and partial UUID paths', () => {
    expect(() => folderKey('workspace')).toThrow('Invalid folder key')
    expect(() => folderKey(`${WORKSPACE_FOLDER_KEY}/projects`)).toThrow(
      'Invalid folder key',
    )
    expect(folderKey(`/${WORKSPACE_FOLDER_KEY}/`)).toBe(WORKSPACE_FOLDER_KEY)
    expect(tryFolderKey(`/${WORKSPACE_FOLDER_KEY}/`)).toBe(
      WORKSPACE_FOLDER_KEY,
    )
  })

  it('passes system relation ids through without treating them as folders', () => {
    expect(accessObjectId('workspace')).toBe('workspace')
    expect(accessObjectId(WORKSPACE_FOLDER_KEY)).toBe(WORKSPACE_FOLDER_KEY)
  })
})
