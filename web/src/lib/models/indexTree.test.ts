import { describe, expect, it } from 'vitest'
import {
  DEFAULT_INDEX_TREE_TEXT,
  nextFolderKey,
  PROJECTS_FOLDER_KEY,
  RESOURCES_FOLDER_KEY,
} from '@/lib/models/indexTree'
import {
  accessObjectId,
  folderKey,
  isUuidFolderPath,
  tryFolderKey,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'

/*
 * Requirements: the index document holds a JSON tree of folders. Each folder
 * node has a filter, a display name, an optional icon, and children. Folder
 * keys are UUID paths under the fixed workspace root, so renaming a folder
 * never changes its permission path and moving a folder writes one update to
 * the index document.
 */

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
