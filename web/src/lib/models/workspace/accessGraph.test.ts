import { describe, expect, it } from 'vitest'
import {
  folderKey,
  INHERIT_SUBJECT,
  userId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import type { GroupSummary, UserDirectoryEntry } from '@/lib/models/types'
import { buildAccessGraph } from './accessGraph'

const alice = userId('0190a000-0000-7000-8000-000000000901')
const bob = userId('0190a000-0000-7000-8000-000000000902')
const carol = userId('0190a000-0000-7000-8000-000000000903')
const dave = userId('0190a000-0000-7000-8000-000000000904')

const PROJECTS = folderKey(
  `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-000000000911`,
)

const USERS: UserDirectoryEntry[] = [
  { id: alice, username: 'alice', first_name: 'Alice', groups: ['admin', 'member'] },
  { id: bob, username: 'bob', first_name: 'Bob', groups: ['member', 'engineering'] },
  { id: carol, username: 'carol', first_name: 'Carol', groups: ['member'] },
  { id: dave, username: 'dave', first_name: 'Dave', groups: ['member'] },
]

const GROUPS: GroupSummary[] = [
  { name: 'admin', builtin: true },
  { name: 'member', builtin: true },
  { name: 'engineering', builtin: false },
]

describe('buildAccessGraph', () => {
  it('merges owner, granular users, groups, and public access into subjects with only effective edges', () => {
    const graph = buildAccessGraph({
      target: { kind: 'document', id: 'doc-1', label: 'Roadmap' },
      ancestors: [
        { key: WORKSPACE_FOLDER_KEY, label: 'Workspace' },
        { key: PROJECTS, label: 'Projects' },
      ],
      users: USERS,
      groups: GROUPS,
      ownerId: alice,
      currentUserId: alice,
      relations: {
        [bob]: 'none',
        'group:engineering': 'editor',
        [carol]: 'viewer',
      },
      inherited: [
        {
          subject_id: 'group:admin',
          relation: 'editor',
          folder: WORKSPACE_FOLDER_KEY,
          folderLabel: 'Workspace',
        },
        {
          subject_id: 'group:member',
          relation: 'editor',
          folder: PROJECTS,
          folderLabel: 'Projects',
        },
      ],
    })

    const byId = new Map(graph.subjects.map((s) => [s.id, s]))
    expect(byId.get(`user:${alice}`)?.effectiveLevel).toBe('owner')
    expect(byId.get(`user:${bob}`)?.effectiveLevel).toBe('none')
    expect(byId.get(`user:${bob}`)?.explicitlyBlocked).toBe(true)
    expect(byId.get(`user:${carol}`)?.effectiveLevel).toBe('viewer')
    expect(byId.has(`user:${dave}`)).toBe(false)
    expect(byId.get('group:member')?.effectiveLevel).toBe('editor')
    expect(byId.get('group:member')?.representedNames).toEqual(['Dave'])
    expect(byId.get('public:*')?.effectiveLevel).toBe('none')
    expect(byId.get('public:*')?.label).toBe('Anyone with link')
    expect(graph.stats).toEqual({
      withAccess: 3,
      blocked: 1,
      noAccess: 0,
      publicAccess: false,
    })

    expect(
      graph.edges.every(
        (edge) =>
          edge.status === 'effective' ||
          edge.status === 'blocked' ||
          edge.status === 'restricted',
      ),
    ).toBe(true)
    const relationLabels = graph.edges.map((edge) => edge.relationLabel)
    expect(relationLabels).toContain('Owner')
    expect(relationLabels).toContain('Can view')
    expect(relationLabels).toContain('Can edit')
    expect(relationLabels).toContain('Restricted')
    expect(relationLabels).not.toContain('No access')
  })

  it('omits irrelevant ancestor folders when Private and groups non-granular restricted users under Members', () => {
    const graph = buildAccessGraph({
      target: { kind: 'folder', id: PROJECTS, label: 'Projects' },
      ancestors: [{ key: WORKSPACE_FOLDER_KEY, label: 'Workspace' }],
      users: USERS,
      groups: GROUPS,
      ownerId: null,
      currentUserId: bob,
      relations: {
        [INHERIT_SUBJECT]: 'none',
        [carol]: 'viewer',
      },
      inherited: [
        {
          subject_id: 'group:admin',
          relation: 'editor',
          folder: WORKSPACE_FOLDER_KEY,
          folderLabel: 'Workspace',
        },
        {
          subject_id: 'group:member',
          relation: 'viewer',
          folder: WORKSPACE_FOLDER_KEY,
          folderLabel: 'Workspace',
        },
      ],
    })

    const byId = new Map(graph.subjects.map((s) => [s.id, s]))
    expect(graph.isolated).toBe(true)
    expect(graph.scopes.map((s) => s.label)).toEqual(['Projects'])
    expect(byId.get(`user:${bob}`)?.effectiveLevel).toBe('owner')
    expect(byId.get(`user:${bob}`)?.isPendingOwner).toBe(true)
    expect(byId.get(`user:${carol}`)?.effectiveLevel).toBe('viewer')
    expect(byId.has(`user:${alice}`)).toBe(false)
    expect(byId.has(`user:${dave}`)).toBe(false)
    const membersGroup = byId.get('group:member')
    expect(membersGroup?.representedNames).toEqual(['Alice', 'Dave'])
    expect(membersGroup?.effectiveLevel).toBe('none')
    expect(byId.get('public:*')?.effectiveLevel).toBe('none')
    expect(graph.stats).toEqual({
      withAccess: 2,
      blocked: 0,
      noAccess: 2,
      publicAccess: false,
    })
  })

  it('models inherited owner on parent folder, Workspace root without owner, and default workspace viewer grouping', () => {
    const rootGraph = buildAccessGraph({
      target: { kind: 'folder', id: WORKSPACE_FOLDER_KEY, label: 'Workspace' },
      ancestors: [],
      users: [USERS[0], USERS[2]],
      groups: GROUPS,
      ownerId: null,
      relations: { '*': 'viewer' },
      inherited: [],
    })
    const rootById = new Map(rootGraph.subjects.map((s) => [s.id, s]))
    expect(rootGraph.hasOwner).toBe(false)
    expect(rootById.has(`user:${alice}`)).toBe(false)
    expect(rootById.get('group:admin')?.effectiveLevel).toBe('editor')
    expect(rootById.get('group:admin')?.representedNames).toEqual(['Alice'])
    expect(rootById.get('public:*')?.effectiveLevel).toBe('viewer')
    expect(rootGraph.stats.publicAccess).toBe(true)

    const inheritedOwnerGraph = buildAccessGraph({
      target: { kind: 'document', id: 'doc-2', label: 'Internal' },
      ancestors: [
        { key: WORKSPACE_FOLDER_KEY, label: 'Workspace' },
        { key: PROJECTS, label: 'Projects' },
      ],
      users: [USERS[0], USERS[2]],
      groups: GROUPS,
      ownerId: null,
      relations: { '*': 'none' },
      inherited: [
        {
          subject_id: alice,
          relation: 'owner',
          folder: PROJECTS,
          folderLabel: 'Projects',
        },
        {
          subject_id: '*',
          relation: 'viewer',
          folder: WORKSPACE_FOLDER_KEY,
          folderLabel: 'Workspace',
        },
        {
          subject_id: carol,
          relation: 'viewer',
          folder: WORKSPACE_FOLDER_KEY,
          folderLabel: 'Workspace',
        },
      ],
    })
    const inheritedById = new Map(
      inheritedOwnerGraph.subjects.map((s) => [s.id, s]),
    )
    expect(inheritedById.get(`user:${alice}`)?.effectiveLevel).toBe('owner')
    expect(inheritedById.get(`user:${alice}`)?.isInheritedOwner).toBe(true)
    expect(inheritedById.get(`user:${alice}`)?.paths[0]?.scopeLabel).toBe(
      'Projects',
    )
    const pubNode = inheritedById.get('public:*')
    expect(pubNode?.effectiveLevel).toBe('none')
    expect(pubNode?.explicitlyBlocked).toBe(true)
    expect(inheritedById.has(`user:${carol}`)).toBe(false)
    expect(inheritedById.get('group:member')?.effectiveLevel).toBe('viewer')
    expect(inheritedById.get('group:member')?.representedNames).toEqual([
      'Carol',
    ])
  })
})
