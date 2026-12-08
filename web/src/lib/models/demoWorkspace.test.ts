import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  declarePage,
  initWasm,
  pagesById,
  parseSnapshot,
  projectPropertiesByName,
  propertiesById,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import {
  addDemoContent,
  findDemoFolders,
  isWorkspaceEmpty,
  planDemoWorkspace,
} from './demoWorkspace'
import { CANVAS_INKS } from './canvas'
import { linkHref, parseLinkValue } from './link'
import { createDocumentAccessControl, documentMeta } from './documentAccess'
import { folderKey, userId, WORKSPACE_FOLDER_KEY, type DocumentId } from './ids'
import { readIndexTree } from './indexTree'
import { tableFromBlocks } from './tableView'
import type { AccessRelation, Snapshot } from './types'
import * as Y from 'yjs'
import { entryLabelElement, entryLabelReader } from '@/lib/collab/entryLabels.svelte'

const OWNER = userId('0190a000-0000-7000-8000-0000000000aa')

/** The demo's folders: generated keys, found in the index. */
const FOLDERS = {
  projects: folderKey(
    `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-0000000000c2`,
  ),
  resources: folderKey(
    `${WORKSPACE_FOLDER_KEY}/0190a000-0000-7000-8000-0000000000c3`,
  ),
}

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

function plan(pagesById = false) {
  const planned = planDemoWorkspace(
    {
      owner: { id: OWNER, username: 'admin' },
      pageContentType: 'page',
      pageShape: { checklist: 'array', scratch: 'string' },
      pagesById,
    },
    FOLDERS,
  )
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

  // FR-SEED-001, FR-SEED-002, FR-SEED-017, NFR-SEED-001: ten pages and
  // seven canvas objects; checklist entries are blocks of their pages.
  it('plans every demo page and its parts as one batch, parents first', () => {
    const { operations, documents, pages, page, welcomeId } = plan()

    expect(operations).toHaveLength(17)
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
      expect(page(title).operation.properties.folder).toBe(FOLDERS.projects)
    }
    for (const title of ['🌐 Shared resources', '🧪 All features']) {
      expect(page(title).operation.properties.folder).toBe(FOLDERS.resources)
    }
  })

  // DR-0068 6a-3b, FR-PROP-094: with pages read by id, a demo page is
  // declared and its properties written by id, so the server, declaring
  // it, reads what the demo wrote by name before.
  it('writes a page by id when pages are read by id', () => {
    const byName = plan()
    const byId = plan(true)
    let statuses = 0
    for (const { operation } of byId.pages) {
      const document = new WasmCrdtDocument()
      try {
        if (operation.update) document.applyUpdate(operation.update)
        declarePage(document, operation.id)
        // Each plan draws ids of its own, which references hold: the
        // names are compared, and the values that hold no id.
        const projected = projectPropertiesByName(document)
        const expected = byName.page(projected.title as string).snapshot
        expect(Object.keys(projected).toSorted()).toEqual(
          Object.keys(expected.properties).toSorted(),
        )
        expect(projected.Status).toEqual(expected.properties.Status)
        const names = propertiesById(document).map(({ name }) => name)
        expect(names.toSorted()).toEqual(
          Object.keys(expected.properties)
            .filter((name) => name !== 'title')
            .toSorted(),
        )
        if (names.includes('Status')) statuses += 1
      } finally {
        document.free()
      }
    }
    expect(statuses).toBeGreaterThan(0)
  })

  // FR-SEED-022 (DR-0068 6a-3c): pages are read by id, so the demo writes
  // a page's user properties by id by default, and its parts by name.
  it('writes its pages by id by default and its parts by name', () => {
    expect(pagesById()).toBe(true)
    const planned = planDemoWorkspace(
      {
        owner: { id: OWNER, username: 'admin' },
        pageContentType: 'page',
        pageShape: { checklist: 'array', scratch: 'string' },
      },
      FOLDERS,
    )
    const welcome = planned.operations.find(
      ({ id }) => id === planned.welcomeId,
    )
    const document = new WasmCrdtDocument()
    try {
      if (welcome?.update) document.applyUpdate(welcome.update)
      // Undeclared, the copy reads the stored keys: no user property by name.
      expect(parseSnapshot(document).properties.Status).toBeUndefined()
      declarePage(document, planned.welcomeId)
      expect(
        propertiesById(document).find(({ name }) => name === 'Status')?.value,
      ).toEqual({ type: 'string', value: 'Ready' })
    } finally {
      document.free()
    }
    const parts = planned.operations.filter(
      ({ properties }) => typeof properties.parent === 'string',
    )
    expect(parts.length).toBeGreaterThan(0)
    for (const part of parts) {
      const copy = new WasmCrdtDocument()
      try {
        if (part.update) copy.applyUpdate(part.update)
        expect(propertiesById(copy)).toEqual([])
        expect(parseSnapshot(copy).properties.source).toEqual(expect.any(String))
      } finally {
        copy.free()
      }
    }
  })

  // FR-SEED-002, FR-SEED-017
  it('gives every checklist block entry blocks of its own, written with its page', () => {
    const { documents, pages, page } = plan()
    // Only canvas objects are parts: no checklist has a list or entry
    // document.
    for (const { snapshot, operation } of documents) {
      if (typeof operation.properties.parent !== 'string') continue
      expect(typeof snapshot.properties.source).toBe('string')
    }
    const entryIds = new Set<string>()
    let checklists = 0
    for (const current of pages) {
      expect(current.snapshot.sections.checklist ?? []).toEqual([])
      for (const block of blocks(current)) {
        if (block.type !== 'checklist') continue
        checklists += 1
        expect(Object.keys(block).sort()).toEqual(['id', 'type'])
        const entries = current.snapshot.inside?.[block.id as string] ?? []
        expect(entries.length).toBeGreaterThan(0)
        for (const entry of entries) {
          expect(entry.parent).toBe(block.id)
          // FR-COLLAB-040: a whole read gives every declared field, the
          // indent the demo leaves out as 0.
          expect(Object.keys(entry).sort()).toEqual([
            'checked',
            'id',
            'indent',
            'label',
            'parent',
            'type',
          ])
          expect(entry.indent).toBe(0)
          expect(entry.type).toBe('entry')
          expect(typeof entry.checked).toBe('boolean')
          expect(typeof entry.label).toBe('string')
          expect(entryIds.has(entry.id)).toBe(false)
          entryIds.add(entry.id)
        }
      }
    }
    expect(checklists).toBe(6)
    expect(entryIds.size).toBe(20)

    const launchPage = page('🚀 Launch checklist')
    const launch = blocks(launchPage).find(
      (block) => block.type === 'checklist',
    ) as { id: string }
    const entries = launchPage.snapshot.inside?.[launch.id] ?? []
    expect(entries.map((entry) => entry.label)).toEqual([
      'Ship the generic page-section model',
      'Verify offline edits replay',
      'Review sharing rules',
      'Publish the demo workspace',
    ])
    expect(entries.map((entry) => entry.checked)).toEqual([
      true,
      true,
      false,
      false,
    ])
  })

  // FR-SEED-019 (DR-0068 5d-2): each entry's label lies in its page's
  // `text:labels` as the rich-text format, and in no field.
  it('stores each checklist entry\'s label in its page\'s labels root, and in no field', () => {
    const { documents } = plan()
    let labelled = 0
    for (const { operation, snapshot } of documents) {
      if (!operation.update) continue
      const doc = new Y.Doc()
      Y.applyUpdate(doc, operation.update)
      const fields = [...doc.getMap('map:fields').keys()]
      expect(fields.filter((key) => key.endsWith('|label'))).toEqual([])
      for (const entries of Object.values(snapshot.inside ?? {})) {
        for (const entry of entries) {
          if (entry.type !== 'entry') continue
          const label = entryLabelElement(doc, entry.id as string)
          expect(label, `${entry.id}`).not.toBeNull()
          expect(entryLabelReader(doc)(entry.id as string)).toBe(entry.label)
          labelled += 1
        }
      }
    }
    expect(labelled).toBe(20)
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
        object_id: FOLDERS.resources,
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
        current.snapshot.inside,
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

    // FR-SEED-024: every seeded table stores its columns and plain rows inside
    // the page document, with zero legacy `block.table` payloads and zero row docs.
    const trackerPage = page('📊 Release tracker')
    const trackerBlock = blocks(trackerPage).find(
      (block) => block.type === 'table',
    ) as { id: string }
    expect(Object.keys(trackerBlock).sort()).toEqual(['id', 'type'])
    const trackerTable = tableFromBlocks(
      trackerPage.snapshot.inside?.[trackerBlock.id] ?? [],
    )
    expect(trackerTable.columns.map((c) => [c.name, c.type])).toEqual([
      ['Title', 'reference'],
      ['Status', 'string'],
      ['Due', 'date'],
    ])
    expect(trackerTable.rows).toHaveLength(2)
    const trackerTitleCol = trackerTable.columns[0]?.id as string
    expect(
      trackerTable.rows.map(
        (row) =>
          (row.cells[trackerTitleCol] as { value?: { $ref?: string } })?.value
            ?.$ref,
      ),
    ).toEqual([id('🚀 Launch checklist'), id('📚 Project hub')])

    const gallery = page('🧪 All features')
    expect(
      blocks(gallery).filter((block) => block.type === 'view'),
    ).toHaveLength(3)
    const galleryTableBlock = blocks(gallery).find(
      (block) => block.type === 'table',
    ) as { id: string }
    expect(Object.keys(galleryTableBlock).sort()).toEqual(['id', 'type'])
    const galleryTable = tableFromBlocks(
      gallery.snapshot.inside?.[galleryTableBlock.id] ?? [],
    )
    const galleryTitleCol = galleryTable.columns[0]?.id as string
    const galleryRefs = galleryTable.rows.map(
      (row) =>
        (row.cells[galleryTitleCol] as { value?: { $ref?: string } })?.value
          ?.$ref,
    )
    expect(galleryRefs).toContain(id('🔒 Read-only table entry'))
    expect(galleryRefs).toContain(id('🔐 Private notes'))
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

  // FR-SEED-023
  it('frames every seeded canvas shape and arrow bend clear of the floating toolbar and bottom zoom', () => {
    const { documents, page } = plan()
    const gallery = page('🧪 All features')
    const canvas = blocks(gallery).find((block) => block.type === 'canvas') as {
      canvas: { objects: Array<{ $ref: DocumentId }>; height: number }
    }
    const byId = new Map(documents.map((entry) => [entry.operation.id, entry]))
    for (const { $ref } of canvas.canvas.objects) {
      const properties = (byId.get($ref)?.snapshot.properties ??
        {}) as StoredProperties
      if (properties.shape?.value === 'arrow') {
        const points = (properties.points?.value as number[] | undefined) ?? []
        for (let index = 1; index < points.length; index += 2) {
          const y = points[index] as number
          expect(y).toBeGreaterThanOrEqual(72)
          expect(y).toBeLessThanOrEqual(360)
        }
        continue
      }
      const y = Number(properties.y?.value)
      const height = Number(properties.height?.value)
      expect(y).toBeGreaterThanOrEqual(72)
      expect(y + height).toBeLessThanOrEqual(360)
    }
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

describe('findDemoFolders', () => {
  // FR-SEED-001: the demo's folders are found by name directly inside the
  // Workspace folder, as their ids and keys are generated.
  it('finds Projects and Resources inside the Workspace folder, or null', () => {
    const folder = (id: string, name: string, key: string) => ({
      id,
      type: 'folder',
      name,
      filter: { folder: key },
    })
    const blocks = [
      folder('w', 'Workspace', WORKSPACE_FOLDER_KEY),
      folder('p', 'Projects', FOLDERS.projects),
      folder('r', 'Resources', FOLDERS.resources),
    ]
    expect(
      findDemoFolders(readIndexTree(blocks, { p: 'w', r: 'w' }, [])),
    ).toEqual(FOLDERS)
    // Resources is not directly inside the Workspace folder.
    expect(
      findDemoFolders(readIndexTree(blocks, { p: 'w', r: 'p' }, [])),
    ).toBeNull()
    expect(findDemoFolders(readIndexTree([], {}, []))).toBeNull()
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
        return FOLDERS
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
    expect(operations).toHaveLength(17)
    // The pages go in the folders the port found.
    const folders = new Set(
      operations.map(({ properties }) => properties.folder).filter(Boolean),
    )
    expect(folders).toEqual(
      new Set([WORKSPACE_FOLDER_KEY, FOLDERS.projects, FOLDERS.resources]),
    )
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
