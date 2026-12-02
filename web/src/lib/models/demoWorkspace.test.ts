import { beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import {
  addDemoContent,
  isWorkspaceEmpty,
  planDemoWorkspace,
  withDemoFolders,
} from './demoWorkspace'
import { CANVAS_INKS } from './canvas'
import { linkHref, parseLinkValue } from './link'
import { createDocumentAccessControl, documentMeta } from './documentAccess'
import { userId, WORKSPACE_FOLDER_KEY, type DocumentId } from './ids'
import {
  collectFolderKeys,
  DEFAULT_INDEX_TREE_TEXT,
  PROJECTS_FOLDER_KEY,
  RESOURCES_FOLDER_KEY,
  type IndexTree,
} from './indexTree'
import type { AccessRelation, Snapshot } from './types'

const OWNER = userId('0190a000-0000-7000-8000-0000000000aa')

const PAGE_NAMES = [
  '👋 Welcome to planrs',
  '🧭 Feature tour',
  '📚 Project hub',
  '🚀 Launch checklist',
  '📊 Release tracker',
  '🌐 Shared resources',
  '🔒 Read-only checklist',
  '🔒 Read-only table entry',
  '🔐 Private notes',
  '🧪 All features',
]

/** A stored property value: `{ type, value }`, and `item_type` for lists. */
type StoredProperties = Record<
  string,
  { type?: string; item_type?: string; value?: unknown } | undefined
>

interface Planned {
  operation: DocumentBatchOperation
  snapshot: Snapshot
}

function plan() {
  const planned = planDemoWorkspace({
    owner: { id: OWNER, username: 'admin' },
    pageContentType: 'page',
    pageShape: { checklist: 'array', scratch: 'string' },
  })
  const documents = planned.operations.map((operation): Planned => {
    const document = new WasmCrdtDocument()
    try {
      if (operation.update) document.applyUpdate(operation.update)
      return { operation, snapshot: parseSnapshot(document) }
    } finally {
      document.free()
    }
  })
  const pages = documents.filter(
    ({ operation }) => typeof operation.properties.folder === 'string',
  )
  const byTitle = new Map(
    pages.map((page) => [page.snapshot.properties.title as string, page]),
  )
  const page = (title: string): Planned => {
    const found = byTitle.get(title)
    if (!found) throw new Error(`missing page ${title}`)
    return found
  }
  return { ...planned, documents, pages, page }
}

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) strings(item, out)
  else if (value && typeof value === 'object')
    for (const item of Object.values(value)) strings(item, out)
  return out
}

function references(html: string): Array<{ id: string; property: string }> {
  return [
    ...html.matchAll(
      /data-doc-ref="([^"]+)"[^>]*?data-doc-property="([^"]+)"/g,
    ),
  ].map(([, id, property]) => ({ id, property }))
}

function blocks(page: Planned): Array<Record<string, unknown>> {
  return (page.snapshot.blocks ?? []) as unknown as Array<
    Record<string, unknown>
  >
}

describe('planDemoWorkspace', () => {
  beforeAll(() => initWasm())

  // FR-SEED-001, FR-SEED-002, FR-SEED-017, NFR-SEED-001: ten pages, six
  // checklist lists, twenty entries, and seven canvas objects.
  it('plans every demo page and its parts as one batch, parents first', () => {
    const { operations, documents, pages, page, welcomeId } = plan()

    expect(operations).toHaveLength(43)
    expect(
      operations.every(({ properties }) => properties.content_type === 'page'),
    ).toBe(true)
    expect(new Set(operations.map(({ id }) => id)).size).toBe(operations.length)
    expect(
      pages.map(({ snapshot }) => snapshot.properties.title).sort(),
    ).toEqual([...PAGE_NAMES].sort())
    for (const { snapshot } of pages) {
      expect(snapshot.shape?.name).toBe('page')
    }

    const position = new Map(operations.map(({ id }, index) => [id, index]))
    for (const [index, { operation }] of documents.entries()) {
      const parent = operation.properties.parent
      if (typeof parent !== 'string') continue
      expect(position.get(parent as DocumentId)).toBeLessThan(index)
    }

    const welcome = page('👋 Welcome to planrs')
    expect(welcome.operation.id).toBe(welcomeId)
    expect(welcome.operation.properties.folder).toBe(WORKSPACE_FOLDER_KEY)
    expect(welcome.snapshot.properties.Status).toEqual({
      type: 'string',
      value: 'Ready',
    })
    for (const title of ['🧭 Feature tour', '🔐 Private notes']) {
      expect(page(title).operation.properties.folder).toBe(PROJECTS_FOLDER_KEY)
    }
    for (const title of ['🌐 Shared resources', '🧪 All features']) {
      expect(page(title).operation.properties.folder).toBe(RESOURCES_FOLDER_KEY)
    }
  })

  // FR-SEED-002, FR-SEED-017
  it('gives every checklist block its own list, whose entries are its parts', () => {
    const { documents, pages, page } = plan()
    const byId = new Map(documents.map((entry) => [entry.operation.id, entry]))
    type Entries = Array<{
      $ref: DocumentId
      properties: Record<string, string>
    }>
    const lists = new Set<string>()
    for (const current of pages) {
      expect(current.snapshot.sections.checklist ?? []).toEqual([])
      for (const block of blocks(current)) {
        if (block.type !== 'checklist') continue
        expect(Object.keys(block).sort()).toEqual(['checklist', 'id', 'type'])
        const { $ref } = block.checklist as { $ref: DocumentId }
        expect(lists.has($ref)).toBe(false)
        lists.add($ref)
        const list = byId.get($ref)
        expect(list?.operation.properties.parent).toBe(current.operation.id)
        expect(list?.operation.properties.folder).toBeUndefined()
        expect(list?.snapshot.shape?.name).toBe('page')
        expect(list?.snapshot.properties.title).toBe('📋 Checklist')
        const entries = list?.snapshot.sections.checklist as Entries
        expect(entries.length).toBeGreaterThan(0)
        for (const entry of entries) {
          expect(entry.properties).toEqual({ label: 'title', done: 'done' })
          expect(byId.get(entry.$ref)?.operation.properties.parent).toBe($ref)
        }
      }
    }
    expect(lists.size).toBe(6)

    const launch = blocks(page('🚀 Launch checklist')).find(
      (block) => block.type === 'checklist',
    ) as { checklist: { $ref: DocumentId } }
    const entries = byId.get(launch.checklist.$ref)?.snapshot.sections
      .checklist as Entries
    const items = entries.map((entry) => byId.get(entry.$ref))
    expect(items.map((item) => item?.snapshot.properties.title)).toEqual([
      'Ship the generic page-section model',
      'Verify offline edits replay',
      'Review sharing rules',
      'Publish the demo workspace',
    ])
    expect(items.map((item) => item?.snapshot.properties.done)).toEqual(
      [true, true, false, false].map((value) => ({ type: 'boolean', value })),
    )
  })

  // FR-SEED-004, FR-SEED-018
  it('names an existing, non-view block of the source page in every view', () => {
    const { pages, page } = plan()
    const byId = new Map(
      pages.map((current) => [current.operation.id, current]),
    )
    const views = (title: string) =>
      blocks(page(title))
        .filter((block) => block.type === 'view')
        .map((block) => block.view as { $ref: DocumentId; block: string })
    const target = (view: { $ref: DocumentId; block: string }) => {
      const source = byId.get(view.$ref)
      if (!source) throw new Error(`view of an unplanned page ${view.$ref}`)
      return blocks(source).find((block) => block.id === view.block)
    }

    let count = 0
    for (const current of pages) {
      for (const block of blocks(current)) {
        if (block.type !== 'view') continue
        count += 1
        const view = block.view as { $ref: DocumentId; block: string }
        expect(Object.keys(view).sort()).toEqual(['$ref', 'block'])
        expect(view.$ref).not.toBe(current.operation.id)
        expect(['text', 'checklist', 'table', 'canvas']).toContain(
          target(view)?.type,
        )
      }
    }
    expect(count).toBe(5)

    const launch = page('🚀 Launch checklist')
    const hub = views('📚 Project hub')
    expect(hub).toHaveLength(1)
    expect(hub[0].$ref).toBe(launch.operation.id)
    expect(target(hub[0])?.type).toBe('checklist')

    const source = page('🔒 Read-only checklist')
    const gallery = views('🧪 All features')
    expect(gallery.map((view) => view.$ref)).toEqual(
      Array(3).fill(source.operation.id),
    )
    expect(gallery.map((view) => target(view)?.type)).toEqual([
      'checklist',
      'table',
      'text',
    ])
    expect(gallery[2].block).toBe(blocks(source)[0].id)

    const tour = views('🧭 Feature tour')
    expect(tour).toHaveLength(1)
    expect(tour[0].$ref).toBe(page('🧪 All features').operation.id)
    expect(target(tour[0])?.type).toBe('canvas')
  })

  // FR-SEED-003
  it('shares the Resources folder publicly and the fixtures with members', () => {
    const { relations, page } = plan()
    const fixtures = [
      page('🔒 Read-only checklist').operation.id,
      page('🔒 Read-only table entry').operation.id,
    ]
    expect(relations).toEqual([
      {
        kind: 'set_relation',
        subject_id: '*',
        object_type: 'folder',
        object_id: RESOURCES_FOLDER_KEY,
        relation: 'viewer',
      },
      ...fixtures.flatMap((id) =>
        ['*', 'role:member'].map((subject) => ({
          kind: 'set_relation',
          subject_id: subject,
          object_type: 'document',
          object_id: id,
          relation: 'viewer',
        })),
      ),
    ])
  })

  // FR-SEED-004, FR-SEED-005, FR-SEED-006, FR-SEED-007
  it('links the pages and fills the gallery with views, tables, and checklists', () => {
    const { operations, pages, page } = plan()
    const known = new Set(operations.map(({ id }) => id as string))
    const id = (title: string) => page(title).operation.id

    for (const current of pages) {
      const ids = blocks(current).map((block) => block.id)
      expect(new Set(ids).size).toBe(ids.length)
      for (const block of blocks(current)) {
        expect(['text', 'checklist', 'view', 'table', 'canvas']).toContain(
          block.type,
        )
      }
      for (const value of strings([
        blocks(current),
        current.snapshot.sections,
      ])) {
        for (const reference of references(value)) {
          expect(known.has(reference.id)).toBe(true)
        }
      }
    }

    for (const [source, target, property] of [
      ['👋 Welcome to planrs', '🧭 Feature tour', 'title'],
      ['👋 Welcome to planrs', '📚 Project hub', 'title'],
      ['👋 Welcome to planrs', '🚀 Launch checklist', 'title'],
      ['👋 Welcome to planrs', '📊 Release tracker', 'title'],
      ['👋 Welcome to planrs', '🌐 Shared resources', 'title'],
      ['👋 Welcome to planrs', '🧪 All features', 'title'],
      ['👋 Welcome to planrs', '📚 Project hub', 'Status'],
      ['🧭 Feature tour', '🚀 Launch checklist', 'title'],
      ['🧭 Feature tour', '🧪 All features', 'title'],
      ['📚 Project hub', '🧭 Feature tour', 'title'],
      ['🧪 All features', '🔒 Read-only checklist', 'title'],
      ['🧪 All features', '🔐 Private notes', 'title'],
    ]) {
      const found = strings(blocks(page(source)))
        .flatMap(references)
        .some((entry) => entry.id === id(target) && entry.property === property)
      expect(found, `${source} → ${target} (${property})`).toBe(true)
    }

    const welcome = page('👋 Welcome to planrs').snapshot.properties
    expect(welcome['Related page']).toEqual({
      type: 'reference',
      value: { $ref: id('📚 Project hub') },
    })
    expect(welcome.Owner).toEqual({ type: 'user', value: { $user: OWNER } })
    expect(
      strings(blocks(page('🧪 All features'))).some((value) =>
        value.includes(`data-user-id="${OWNER}"`),
      ),
    ).toBe(true)

    const tracker = blocks(page('📊 Release tracker')).find(
      (block) => block.type === 'table',
    ) as { table: { cells: Record<string, { $ref: string }> } }
    expect(Object.keys(tracker.table.cells)).not.toHaveLength(0)
    for (const cell of Object.values(tracker.table.cells)) {
      expect(known.has(cell.$ref)).toBe(true)
    }

    const gallery = page('🧪 All features')
    expect(
      blocks(gallery).filter((block) => block.type === 'view'),
    ).toHaveLength(3)
    const table = blocks(gallery).find((block) => block.type === 'table') as {
      table: { rows: Array<{ $ref: string }> }
    }
    const rows = table.table.rows.map((row) => row.$ref)
    expect(rows).toContain(id('🔒 Read-only table entry'))
    expect(rows).toContain(id('🔐 Private notes'))
    expect(
      blocks(gallery).filter((block) => block.type === 'checklist'),
    ).toHaveLength(1)
    expect(gallery.snapshot.properties.Tags).toEqual({
      type: 'list',
      item_type: 'string',
      value: ['views', 'tags', 'tables', 'checklists', 'read-only'],
    })
    expect(gallery.snapshot.properties['Related pages']).toEqual({
      type: 'list',
      item_type: 'reference',
      value: [
        { $ref: id('🔒 Read-only checklist') },
        { $ref: id('🔒 Read-only table entry') },
      ],
    })
  })

  // FR-SEED-008
  it('gives the gallery one canvas whose objects and arrows are its parts', () => {
    const { documents, page } = plan()
    const gallery = page('🧪 All features')
    const canvases = blocks(gallery).filter((block) => block.type === 'canvas')
    expect(canvases).toHaveLength(1)
    const canvas = canvases[0] as {
      id: string
      canvas: { objects: Array<{ $ref: DocumentId }>; height: number }
    }
    expect(blocks(gallery).at(-1)).toBe(canvases[0])
    expect(canvas.canvas.height).toBe(420)
    expect(canvas.canvas.objects).toHaveLength(7)

    const byId = new Map(documents.map((entry) => [entry.operation.id, entry]))
    const inks: string[] = CANVAS_INKS.map((ink) => ink.name)
    const shapes = new Set<string>()
    const shapeIds = new Set<string>()
    const referencedTexts: unknown[] = []
    const arrows: StoredProperties[] = []
    let dashedSharpBoxes = 0
    for (const { $ref } of canvas.canvas.objects) {
      const object = byId.get($ref)
      expect(object?.operation.properties.parent).toBe(gallery.operation.id)
      const raw = object?.snapshot.properties ?? {}
      expect(raw.source).toBe(canvas.id)
      expect(raw.title).toBe('')
      const properties = raw as StoredProperties
      expect(properties.stroke_width?.type).toBe('integer')
      // FR-CANVAS-144: every stroke and background is an ink's name.
      expect(properties.stroke).toEqual({ type: 'string', value: 'ink' })
      if (properties.fill) {
        expect(properties.fill.type).toBe('string')
        expect([...inks, 'transparent']).toContain(properties.fill.value)
      }
      if (properties.shape?.value === 'arrow') {
        arrows.push(properties)
        continue
      }
      shapeIds.add($ref)
      if (
        properties.stroke_style?.value === 'dashed' &&
        properties.corner?.value === 'sharp'
      )
        dashedSharpBoxes += 1
      for (const key of ['x', 'y', 'width', 'height']) {
        expect(properties[key]?.type).toBe('float')
      }
      shapes.add(String(properties.shape?.value))
      if (properties.text?.type === 'reference')
        referencedTexts.push(properties.text.value)
    }
    expect(dashedSharpBoxes).toBe(1)
    expect(arrows).toHaveLength(2)
    let bent = 0
    for (const arrow of arrows) {
      for (const key of ['start', 'end']) {
        expect(arrow[key]?.type).toBe('reference')
        const end = arrow[key]?.value as { $ref: string }
        expect(shapeIds.has(end.$ref)).toBe(true)
      }
      expect(arrow.start?.value).not.toEqual(arrow.end?.value)
      expect(arrow.points?.type).toBe('list')
      expect(arrow.points?.item_type).toBe('float')
      const points = arrow.points?.value as number[]
      expect(points.length % 2).toBe(0)
      if (points.length > 0) bent += 1
    }
    expect(bent).toBe(1)
    expect([...shapes].sort()).toEqual([
      'diamond',
      'ellipse',
      'rectangle',
      'text',
    ])
    expect(referencedTexts).toEqual([
      { $ref: page('🔒 Read-only checklist').operation.id, property: 'title' },
    ])
  })
})

describe('isWorkspaceEmpty', () => {
  const loaded = {
    signedIn: true,
    publicMode: false,
    online: true,
    indexMissing: false,
    indexReady: true,
    documentsComplete: true,
    pageCount: 0,
  }

  // FR-SEED-009
  it('is empty once a complete online listing has no pages', () => {
    expect(isWorkspaceEmpty(loaded)).toBe(true)
    expect(isWorkspaceEmpty({ ...loaded, pageCount: 1 })).toBe(false)
  })

  // FR-SEED-009
  it('does not decide before the listing is complete or while offline', () => {
    expect(isWorkspaceEmpty({ ...loaded, documentsComplete: false })).toBe(
      false,
    )
    expect(isWorkspaceEmpty({ ...loaded, indexReady: false })).toBe(false)
    expect(isWorkspaceEmpty({ ...loaded, online: false })).toBe(false)
  })

  // FR-SEED-009
  it('never shows the empty state to a guest or a signed-out visitor', () => {
    expect(isWorkspaceEmpty({ ...loaded, publicMode: true })).toBe(false)
    expect(isWorkspaceEmpty({ ...loaded, signedIn: false })).toBe(false)
  })

  // FR-SEED-012
  it('is empty when there is no index this session may create', () => {
    expect(
      isWorkspaceEmpty({
        ...loaded,
        indexMissing: true,
        indexReady: false,
        documentsComplete: false,
      }),
    ).toBe(true)
  })
})

describe('addDemoContent', () => {
  beforeAll(() => initWasm())

  const options = {
    owner: { id: OWNER, username: 'admin' },
    pageContentType: 'page',
    pageShape: { checklist: 'array', scratch: 'string' } as const,
  }

  function port(existing: unknown[]) {
    const calls: string[] = []
    return {
      calls,
      listPages: vi.fn(async () => {
        calls.push('list')
        return existing
      }),
      ensureFolders: vi.fn(async () => {
        calls.push('folders')
      }),
      applyDocumentBatch: vi.fn(async () => {
        calls.push('batch')
      }),
      applyRelationChanges: vi.fn(async () => {
        calls.push('relations')
      }),
    }
  }

  // NFR-SEED-001
  it('writes nothing when the fresh listing has a page', async () => {
    const workspace = port([{ id: 'page' }])
    await expect(addDemoContent(workspace, options)).resolves.toEqual({
      kind: 'not-empty',
    })
    expect(workspace.calls).toEqual(['list'])
  })

  // NFR-SEED-001, FR-SEED-001, FR-SEED-003
  it('adds the folders, then one batch, then the grants', async () => {
    const workspace = port([])
    const outcome = await addDemoContent(workspace, options)
    expect(workspace.calls).toEqual(['list', 'folders', 'batch', 'relations'])
    expect(workspace.applyDocumentBatch).toHaveBeenCalledOnce()
    const [operations] = workspace.applyDocumentBatch.mock
      .calls[0] as unknown as [DocumentBatchOperation[]]
    expect(operations).toHaveLength(43)
    expect(outcome).toEqual({
      kind: 'seeded',
      welcomeId: expect.any(String),
      sharingError: null,
    })
    if (outcome.kind === 'seeded') {
      expect(operations.map(({ id }) => id)).toContain(outcome.welcomeId)
    }
  })

  // FR-SEED-013: nothing is stored when the batch fails, so the action can
  // be offered again.
  it('rejects when the batch is refused', async () => {
    const workspace = port([])
    workspace.applyDocumentBatch.mockRejectedValueOnce(new Error('Forbidden'))
    await expect(addDemoContent(workspace, options)).rejects.toThrow(
      'Forbidden',
    )
    expect(workspace.applyRelationChanges).not.toHaveBeenCalled()
  })

  // FR-SEED-014
  it('reports a failure of the grants once the pages exist', async () => {
    const workspace = port([])
    const refused = new Error('Internal error')
    workspace.applyRelationChanges.mockRejectedValueOnce(refused)
    const outcome = await addDemoContent(workspace, options)
    expect(outcome).toEqual({
      kind: 'seeded',
      welcomeId: expect.any(String),
      sharingError: refused,
    })
  })
})

describe('demo access fixtures', () => {
  beforeAll(() => initWasm())

  // FR-SEED-003, FR-SEED-007: a guest reads the Resources folder and the
  // fixtures, writes none of them, and never reads workspace-only pages.
  it('gives a guest read-only access to the public pages only', () => {
    const { relations, operations, page } = plan()
    const control = createDocumentAccessControl(
      'public',
      relations.map((change) => ({
        subject_id: change.subject_id,
        object_type: change.object_type,
        object_id: change.object_id,
        relation: change.kind === 'set_relation' ? change.relation : 'viewer',
      })) as AccessRelation[],
      operations.map(({ id, properties }) => documentMeta(id, properties)),
    )
    if (!control) throw new Error('no access control')
    for (const title of [
      '🌐 Shared resources',
      '🧪 All features',
      '🔒 Read-only checklist',
      '🔒 Read-only table entry',
    ]) {
      const id = page(title).operation.id
      expect(control.canReadDocumentById(id), title).toBe(true)
      expect(control.canWriteDocumentById(id), title).toBe(false)
    }
    for (const title of ['🔐 Private notes', '👋 Welcome to planrs']) {
      expect(control.canReadDocumentById(page(title).operation.id), title).toBe(
        false,
      )
    }
    control.free()
  })
})

describe('withDemoFolders', () => {
  const defaults = JSON.parse(DEFAULT_INDEX_TREE_TEXT) as IndexTree

  // NFR-SEED-001
  it('leaves a tree that already has the demo folders alone', () => {
    const result = withDemoFolders(defaults)
    expect(result.changed).toBe(false)
    expect(result.tree).toEqual(defaults)
  })

  // NFR-SEED-001
  it('adds only the missing demo folders and keeps the rest of the tree', () => {
    const custom =
      '0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-0000000000ff'
    const tree: IndexTree = {
      nodes: [
        {
          name: 'Home',
          icon: '🏡',
          filter: { folder: WORKSPACE_FOLDER_KEY },
          children: [
            {
              name: 'Notes',
              icon: '📝',
              filter: { folder: custom },
              children: [],
            },
            {
              name: 'Projects',
              icon: '🚀',
              filter: { folder: PROJECTS_FOLDER_KEY },
              children: [],
            },
          ],
        },
      ],
    }
    const result = withDemoFolders(tree)
    expect(result.changed).toBe(true)
    expect(result.tree.nodes[0].name).toBe('Home')
    expect(result.tree.nodes[0].children?.map((node) => node.name)).toEqual([
      'Notes',
      'Projects',
      'Resources',
    ])
    expect(tree.nodes[0].children).toHaveLength(2)
  })

  // NFR-SEED-001
  it('adds the workspace root when the tree has none', () => {
    const other = '0190a000-0000-7000-8000-0000000000ee'
    const result = withDemoFolders({
      nodes: [{ name: 'Other', filter: { folder: other }, children: [] }],
    })
    expect(result.changed).toBe(true)
    expect(collectFolderKeys(result.tree.nodes)).toEqual([
      WORKSPACE_FOLDER_KEY,
      PROJECTS_FOLDER_KEY,
      RESOURCES_FOLDER_KEY,
      other,
    ])
  })
})

describe('planDemoWorkspace links', () => {
  beforeAll(() => initWasm())

  // FR-PROP-064: every seeded `url` value is a link object with an absolute
  // `http` or `https` address, without a preview.
  it('seeds url values as compact links', () => {
    const { pages } = plan()
    const links = pages.flatMap(({ snapshot }) =>
      Object.entries(snapshot.properties as StoredProperties).filter(
        ([, value]) => value?.type === 'url',
      ),
    )
    expect(links.length).toBeGreaterThanOrEqual(4)
    for (const [name, value] of links) {
      expect(parseLinkValue(value?.value), name).toEqual(value?.value)
      expect(value?.value, name).not.toHaveProperty('preview')
    }
    const shared = links.filter(([name]) => name.startsWith('Public'))
    expect(shared).toHaveLength(2)
    for (const [, value] of shared) {
      expect(linkHref(parseLinkValue(value?.value)?.href)).toMatch(
        /^http:\/\/localhost(:\d+)?\/#\/p\/[0-9a-f-]{36}$/,
      )
    }
  })
})
