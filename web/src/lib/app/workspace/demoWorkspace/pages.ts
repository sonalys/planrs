import { writePageProperty } from '@/lib/api/pagePropertyWrites'
import { declarePage, pagesById, WasmCrdtDocument } from '@/lib/api/wasm'
import type { RelationMutation } from '@/lib/api/workspaceQueue'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import {
  type CanvasValues,
  objectRefStoredValue,
} from '@/lib/models/canvas/canvas'
import {
  type CanvasObjectId,
  type DocumentId,
  type FolderKey,
  groupSubject,
  newCanvasObjectId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
  type UserId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import type { PropertyType } from '@/lib/models/page/properties'
import type { SectionType } from '@/lib/models/types'
import { seedGalleryAutomations } from './automations'

export interface DemoWorkspaceOptions {
  owner: { id: UserId; username: string }

  pageContentType: string

  pageShape: Record<string, SectionType>

  pagesById?: boolean
}

export interface DemoFolders {
  projects: FolderKey
  resources: FolderKey
}

export interface DemoWorkspacePlan {
  operations: DocumentBatchOperation[]

  relations: RelationMutation[]

  welcomeId: DocumentId
}

type Block = Record<string, unknown>
type Properties = Record<string, unknown>

type ChecklistItems = ReadonlyArray<readonly [string, boolean]>

class ChecklistBlockSpec {
  constructor(
    readonly id: string,
    readonly items: ChecklistItems,
  ) {}
}

interface SeedTableColumn {
  key: string
  name: string
  type: PropertyType
}

class TableBlockSpec {
  constructor(
    readonly id: string,
    readonly columns: readonly SeedTableColumn[],
    readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
  ) {}
}

class CanvasBlockSpec {
  constructor(
    readonly id: string,
    readonly height: number,
    readonly objects: readonly Block[],
  ) {}
}

type BlockSpec = Block | ChecklistBlockSpec | TableBlockSpec | CanvasBlockSpec

interface PageSpec {
  id: DocumentId
  folder: string
  title: string
  blocks: BlockSpec[]
  properties?: Properties

  afterWrite?: (document: WasmCrdtDocument) => void
}

interface CanvasObjectSpec {
  shape: string
  x: number
  y: number
  width: number
  height: number
  text: unknown

  fill: CanvasValues['fill']
  style?: Record<string, string>
}

const DOCS_URL = 'https://github.com/sonalys/planrs'

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function reference(id: DocumentId, label: string, property = 'title'): string {
  return `<span data-doc-ref="${id}" data-doc-property="${property}" class="document-reference">${label}</span>`
}

function mention(user: UserId, label: string): string {
  return `<span data-user-id="${user}" class="user-mention">@${escapeHtml(label)}</span>`
}

function text(value: string, id = newSectionId()): Block {
  return { id, type: 'text', value }
}

function heading(level: number, value: string): Block {
  return text(`<h${level}>${value}</h${level}>`)
}

function checklistBlock(
  items: ChecklistItems,
  id = newSectionId(),
): ChecklistBlockSpec {
  return new ChecklistBlockSpec(id, items)
}

function entryBlock(label: string, checked: boolean): Block {
  return {
    id: newSectionId(),
    type: 'entry',
    checked,
    label,
  }
}

function viewBlock(source: DocumentId, block: string): Block {
  return { id: newSectionId(), type: 'view', view: { $ref: source, block } }
}

function tableBlock(
  columns: readonly SeedTableColumn[],
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
  id = newSectionId(),
): TableBlockSpec {
  return new TableBlockSpec(id, columns, rows)
}

function stringValue(value: string) {
  return { type: 'string', value }
}

function floatValue(value: number) {
  return { type: 'float', value }
}

function referenceValue(id: DocumentId) {
  return { type: 'reference', value: { $ref: id } }
}

function urlValue(href: string) {
  return { type: 'url', value: { href } }
}

function stringList(value: string[]) {
  return { type: 'list', item_type: 'string', value }
}

function canvasObjectBlock(id: CanvasObjectId, spec: CanvasObjectSpec): Block {
  return {
    id,
    type: 'canvas_object',
    shape: stringValue(spec.shape),
    x: floatValue(spec.x),
    y: floatValue(spec.y),
    width: floatValue(spec.width),
    height: floatValue(spec.height),
    text: spec.text,
    fill: stringValue(spec.fill),
    stroke: stringValue('ink'),
    stroke_width: { type: 'integer', value: 2 },
    ...Object.fromEntries(
      Object.entries(spec.style ?? {}).map(([name, value]) => [
        name,
        stringValue(value),
      ]),
    ),
  }
}

function canvasArrowBlock(
  start: CanvasObjectId,
  end: CanvasObjectId,
  points: ReadonlyArray<readonly [number, number]>,
  strokeStyle: string,
): Block {
  return {
    id: newCanvasObjectId(),
    type: 'canvas_object',
    shape: stringValue('arrow'),
    start: objectRefStoredValue(start),
    end: objectRefStoredValue(end),
    points: {
      type: 'list',
      item_type: 'float',
      value: points.flat(),
    },
    stroke: stringValue('ink'),
    stroke_width: { type: 'integer', value: 2 },
    stroke_style: stringValue(strokeStyle),
  }
}

class DemoPlanner {
  readonly operations: DocumentBatchOperation[] = []

  constructor(private readonly options: DemoWorkspaceOptions) {}

  private add(
    id: DocumentId,
    properties: Properties,
    write: (document: WasmCrdtDocument) => void,
  ): void {
    const document = new WasmCrdtDocument()
    try {
      write(document)
      this.operations.push({ id, properties, update: document.encodeState() })
    } finally {
      document.free()
    }
  }

  page(spec: PageSpec): void {
    const blocks: Block[] = []
    const inside: Array<{ block: Block; parent: string }> = []
    for (const block of spec.blocks) {
      if (block instanceof ChecklistBlockSpec) {
        blocks.push({ id: block.id, type: 'checklist' })
        for (const [label, checked] of block.items) {
          inside.push({ block: entryBlock(label, checked), parent: block.id })
        }
        continue
      }
      if (block instanceof TableBlockSpec) {
        blocks.push({ id: block.id, type: 'table' })
        const columnIds = new Map<string, string>()
        for (const column of block.columns) {
          const columnId = newColumnId()
          columnIds.set(column.key, columnId)
          inside.push({
            block: {
              id: columnId,
              type: 'column',
              name: column.name,
              columnType: column.type,
            },
            parent: block.id,
          })
        }
        for (const row of block.rows) {
          const cells: Record<string, unknown> = {}
          for (const [key, value] of Object.entries(row)) {
            const columnId = columnIds.get(key)
            if (columnId && value !== undefined) cells[columnId] = value
          }
          inside.push({
            block: { id: newRowId(), type: 'row', ...cells },
            parent: block.id,
          })
        }
        continue
      }
      if (block instanceof CanvasBlockSpec) {
        blocks.push({ id: block.id, type: 'canvas', height: block.height })
        for (const object of block.objects) {
          inside.push({ block: object, parent: block.id })
        }
        continue
      }
      blocks.push(block)
    }
    this.add(
      spec.id,
      { content_type: this.options.pageContentType, folder: spec.folder },
      (document) => {
        if (this.options.pagesById ?? pagesById()) {
          declarePage(document, spec.id)
        }
        document.defineShape('page', JSON.stringify(this.options.pageShape))
        writePageProperty(document, spec.id, 'title', spec.title)
        for (const [name, value] of Object.entries(spec.properties ?? {})) {
          writePageProperty(document, spec.id, name, value)
        }
        document.setPageBlocks(JSON.stringify(blocks))
        if (inside.length > 0) document.addBlocks(JSON.stringify(inside))
        spec.afterWrite?.(document)
      },
    )
  }
}

export function planDemoWorkspace(
  options: DemoWorkspaceOptions,
  folders: DemoFolders,
): DemoWorkspacePlan {
  const planner = new DemoPlanner(options)
  const ownerId = options.owner.id
  const owner = options.owner.username.trim() || 'Workspace admin'
  const launch = newDocumentId()
  const tour = newDocumentId()
  const project = newDocumentId()
  const tracker = newDocumentId()
  const shared = newDocumentId()
  const readOnlyChecklist = newDocumentId()
  const readOnlyEntry = newDocumentId()
  const privateNotes = newDocumentId()
  const gallery = newDocumentId()
  const welcome = newDocumentId()
  const publicLink = urlValue(
    new URL(
      `#/p/${shared}`,
      globalThis.location?.origin ?? 'http://localhost',
    ).toString(),
  )
  const launchChecklistId = newSectionId()
  const sourceIntroId = newSectionId()
  const sourceChecklistId = newSectionId()
  const sourceTableId = newSectionId()
  const galleryChecklistId = newSectionId()
  const canvasId = newSectionId()

  planner.page({
    id: launch,
    folder: folders.projects,
    title: '🚀 Launch checklist',
    blocks: [
      text(
        '<p>This page owns the checklist that the <strong>Project hub</strong> renders as a live view. Toggle an item here and the hub follows; the view on the hub is read-only.</p>',
      ),
      checklistBlock(
        [
          ['Ship the generic page-section model', true],
          ['Verify offline edits replay', true],
          ['Review sharing rules', false],
          ['Publish the demo workspace', false],
        ],
        launchChecklistId,
      ),
    ],
    properties: {
      Status: stringValue('In progress'),
      Due: { type: 'date', value: '2026-12-15' },
    },
  })

  planner.page({
    id: tour,
    folder: folders.projects,
    title: '🧭 Feature tour',
    blocks: [
      heading(2, 'A tour of the page model'),
      text(
        `<p>Every block is an opaque entry of the <code>map:blocks</code> map, placed by the <code>list:display-order</code> list. This page links to the ${reference(launch, '🚀 Launch checklist')}.</p>`,
      ),
      heading(2, 'Views and checklists'),
      text(
        "<p>The Project hub does not own its checklist. It renders a <strong>view</strong> of the Launch checklist page's checklist block, so both stay in sync. Add one with <code>/view</code> at the start of a new block, choose a page, then pick one of its blocks: text, a heading, a checklist, a table, or a canvas.</p>",
      ),
      heading(2, 'References and mentions'),
      text(
        '<p>Type <code>#</code> in a text block to insert a reference to a page, a section, or a property. Type <code>@</code> to mention a workspace member, or <code>@me</code> to tag yourself. Labels resolve live and redact when the target is not readable.</p>',
      ),
      heading(2, 'Offline first'),
      text(
        '<p>Disconnect the network, type an edit, then reconnect. The pending Yrs update replays over the shared WebSocket and the server acknowledges it.</p>',
      ),
      checklistBlock([
        ['Read the opaque block model', true],
        ['Insert a reference with #', false],
        ['Edit an opaque block in place', false],
      ]),
      heading(2, 'Views of any block'),
      text(
        `<p>A view can show any block of another page: text, a heading, a checklist, a table, or a canvas. The canvas below is a view of the one on the ${reference(gallery, '🧪 All features')} page; its shapes are read-only here.</p>`,
      ),
      viewBlock(gallery, canvasId),
    ],
    properties: {
      'Related page': referenceValue(launch),
      Status: stringValue('Draft'),
      Confidence: { type: 'float', value: 0.85 },
      Components: stringList(['text', 'checklist', 'view']),
      Meta: { type: 'dict', value: { stage: 'beta', owner } },
      Region: {
        type: 'coordinates',
        value: { lat: -23.5505, lng: -46.6333 },
      },
    },
  })

  planner.page({
    id: project,
    folder: folders.projects,
    title: '📚 Project hub',
    blocks: [
      text(
        `<p>This page lives in a sub-folder and links back to the ${reference(tour, '🧭 Feature tour')}. Its checklist is a live view of the Launch checklist, not a local copy.</p>`,
      ),
      viewBlock(launch, launchChecklistId),
    ],
    properties: {
      'Related page': referenceValue(tour),
      Status: stringValue('Active'),
      Teams: stringList(['Design', 'Engineering']),
      'Launch date': { type: 'date', value: '2026-12-15' },
      Docs: urlValue(DOCS_URL),
    },
  })
  planner.page({
    id: tracker,
    folder: folders.projects,
    title: '📊 Release tracker',
    blocks: [
      text(
        '<p>Each row lives right inside the page as a plain table block, with typed columns for page references, status text, and target dates. Click any cell to edit it in place, or open a reference cell to jump straight to that page.</p>',
      ),
      heading(2, 'Tracked releases'),
      tableBlock(
        [
          { key: 'title', name: 'Title', type: 'reference' },
          { key: 'status', name: 'Status', type: 'string' },
          { key: 'due', name: 'Due', type: 'date' },
        ],
        [
          {
            title: referenceValue(launch),
            status: stringValue('In progress'),
            due: { type: 'date', value: '2026-12-15' },
          },
          {
            title: referenceValue(project),
            status: stringValue('Active'),
            due: { type: 'date', value: '2026-12-15' },
          },
        ],
      ),
    ],
  })

  planner.page({
    id: shared,
    folder: folders.resources,
    title: '🌐 Shared resources',
    blocks: [
      text(
        '<p>This page lives in a folder shared with <strong>anyone who has the link</strong>.</p>',
      ),
      checklistBlock([
        ['Open this page through its public link', false],
        ['Compare it with the workspace-only pages as a guest', false],
      ]),
    ],
    properties: {
      Visibility: stringValue('Anyone with the link'),
      'Public link': publicLink,
    },
  })
  const featureColumns: readonly SeedTableColumn[] = [
    { key: 'title', name: 'Title', type: 'reference' },
    { key: 'status', name: 'Status', type: 'string' },
    { key: 'due', name: 'Due', type: 'date' },
    { key: 'tags', name: 'Tags', type: 'list' },
  ]
  const featureRows: ReadonlyArray<Readonly<Record<string, unknown>>> = [
    {
      title: referenceValue(readOnlyChecklist),
      status: stringValue('Viewer access'),
      due: { type: 'date', value: '2026-12-20' },
      tags: stringList(['checklist', 'read-only', 'shared']),
    },
    {
      title: referenceValue(readOnlyEntry),
      status: stringValue('Blocked'),
      due: { type: 'date', value: '2026-12-31' },
      tags: stringList(['table', 'read-only', 'shared']),
    },
    {
      title: referenceValue(privateNotes),
      status: stringValue('Private'),
    },
  ]
  planner.page({
    id: readOnlyChecklist,
    folder: folders.resources,
    title: '🔒 Read-only checklist',
    blocks: [
      text(
        "<p>This page is the shared source for the gallery's checklist, table, and text views.</p>",
        sourceIntroId,
      ),
      checklistBlock(
        [
          ['Open this page through the public link', true],
          ['Try to toggle this item as a guest', false],
          ['Confirm the checkbox stays read-only', false],
        ],
        sourceChecklistId,
      ),
      heading(2, 'Shared table'),
      tableBlock(featureColumns, featureRows, sourceTableId),
    ],
    properties: {
      Status: stringValue('Viewer access'),
      Due: { type: 'date', value: '2026-12-20' },
      Tags: stringList(['checklist', 'read-only', 'shared']),
    },
  })

  planner.page({
    id: readOnlyEntry,
    folder: folders.resources,
    title: '🔒 Read-only table entry',
    blocks: [
      text(
        "<p>This page is a <strong>viewer-only</strong> target referenced from the feature table. Readers with access can open it, while edits stay restricted to the owner's session.</p>",
      ),
    ],
    properties: {
      Status: stringValue('Blocked'),
      Due: { type: 'date', value: '2026-12-31' },
      Tags: stringList(['table', 'read-only', 'shared']),
    },
  })

  planner.page({
    id: privateNotes,
    folder: folders.projects,
    title: '🔐 Private notes',
    blocks: [
      text(
        '<p>This page is workspace-only. Guests never learn its title, so references to it render as <strong>Redacted</strong>.</p>',
      ),
    ],
    properties: { Status: stringValue('Private') },
  })
  const shapeSpecs: CanvasObjectSpec[] = [
    {
      shape: 'rectangle',
      x: 32,
      y: 100,
      width: 148,
      height: 80,
      text: stringValue('Plan'),
      fill: 'blue',
      style: { text_align: 'left', text_valign: 'top' },
    },
    {
      shape: 'diamond',
      x: 240,
      y: 80,
      width: 172,
      height: 120,
      text: stringValue('Review?'),
      fill: 'yellow',
    },
    {
      shape: 'ellipse',
      x: 472,
      y: 100,
      width: 148,
      height: 80,
      text: stringValue('Ship'),
      fill: 'green',
    },
    {
      shape: 'text',
      x: 32,
      y: 270,
      width: 256,
      height: 40,
      text: stringValue('Every shape is a block'),
      fill: 'transparent',
    },
    {
      shape: 'rectangle',
      x: 360,
      y: 250,
      width: 260,
      height: 80,
      text: {
        type: 'reference',
        value: { $ref: readOnlyChecklist, property: 'title' },
      },
      fill: 'red',
      style: { stroke_style: 'dashed', corner: 'sharp' },
    },
  ]
  const shapeIds = shapeSpecs.map(() => newCanvasObjectId())
  const shapeBlocks = shapeSpecs.map((spec, index) =>
    canvasObjectBlock(shapeIds[index] as CanvasObjectId, spec),
  )
  const [plan, review, ship] = shapeIds as [
    CanvasObjectId,
    CanvasObjectId,
    CanvasObjectId,
  ]
  const arrowBlocks = [
    canvasArrowBlock(plan, review, [], 'solid'),
    canvasArrowBlock(review, ship, [[436, 90]], 'dotted'),
  ]

  planner.page({
    id: gallery,
    folder: folders.resources,
    title: '🧪 All features',
    blocks: [
      heading(2, 'Views, tags, tables, and checklists'),
      text(
        `<p>One page for every page feature. The checklist, table, and text below are <strong>views</strong>: each one shows a block of the ${reference(readOnlyChecklist, '🔒 Read-only checklist')} page and stays in sync with it. The local table and checklist beneath them are owned by this page. <strong>Tags</strong> are the list property in the page properties.</p><p>Open this page through its public link as a guest to try a read-only checklist, a read-only table entry, and one redacted reference. The ${reference(privateNotes, '🔐 Private notes')} is workspace-only, so guests see it redacted. Ask ${mention(ownerId, owner)} or type <code>@</code> to mention a teammate.</p>`,
      ),
      heading(2, 'Checklist view'),
      text(
        "<p>This block is a view of the read-only checklist page's checklist. Editing the source updates this block, and the block never owns a second copy.</p>",
      ),
      viewBlock(readOnlyChecklist, sourceChecklistId),
      heading(2, 'Table view'),
      text(
        "<p>This block is a view of the source page's table. Its columns and rows stream live from the source page and stay read-only here; edit them on the source page.</p>",
      ),
      viewBlock(readOnlyChecklist, sourceTableId),
      heading(2, 'Text view'),
      text(
        "<p>A view can show any block of another page, not only a checklist or a table. This one shows the source page's introduction; edit the text there and the view follows.</p>",
      ),
      viewBlock(readOnlyChecklist, sourceIntroId),
      heading(2, 'Local table'),
      text(
        '<p>The local table stores its columns and rows right inside this page. Its reference column links to the read-only page for anyone with access and redacts the private notes reference for guests.</p>',
      ),
      tableBlock(featureColumns, featureRows),
      heading(2, 'Local checklist'),
      text(
        '<p>This checklist belongs to the gallery itself. The owner can edit it; a public or member reader sees it read-only.</p>',
      ),
      checklistBlock(
        [
          ['Open the public link as a guest', false],
          ['Confirm the checklist is read-only', false],
          ['Check the redacted private reference', false],
        ],
        galleryChecklistId,
      ),
      heading(2, 'Canvas'),
      text(
        "<p>Every shape on this canvas is stored as a block inside the page. The red box takes its label from the read-only checklist page's title, so renaming that page renames the box.</p>",
      ),
      new CanvasBlockSpec(canvasId, 420, [...shapeBlocks, ...arrowBlocks]),
    ],
    properties: {
      Status: stringValue('Showcase'),
      Tags: stringList(['views', 'tags', 'tables', 'checklists', 'read-only']),
      'Related pages': {
        type: 'list',
        item_type: 'reference',
        value: [{ $ref: readOnlyChecklist }, { $ref: readOnlyEntry }],
      },
      Owner: { type: 'user', value: { $user: ownerId } },
      Visibility: stringValue('Public read-only'),
      Score: { type: 'integer', value: 85 },
      Multiplier: floatValue(1.5),
      Approved: { type: 'boolean', value: true },
      Summary: stringValue(''),
      'Normalized tags': stringList([]),
      Location: { type: 'coordinates', value: { lat: 52.37, lng: 4.9 } },
      Meta: { type: 'dict', value: {} },
    },
    afterWrite: (document) =>
      seedGalleryAutomations(document, gallery, galleryChecklistId),
  })

  planner.page({
    id: welcome,
    folder: WORKSPACE_FOLDER_KEY,
    title: '👋 Welcome to planrs',
    blocks: [
      heading(2, 'Welcome to the planrs demo'),
      text(
        `<p>This workspace shows the full page model: opaque page blocks, live views, typed properties, references, offline editing, and ReBAC sharing. Start with the ${reference(tour, '🧭 Feature tour')} or open the ${reference(project, '📚 Project hub')}.</p><p>The ${reference(gallery, '🧪 All features')} collects views, tags, tables, checklists, read-only sharing, and redaction on one page. The Project hub is currently ${reference(project, 'Active', 'Status')} and its checklist is a live view of the ${reference(launch, '🚀 Launch checklist')}.</p>`,
      ),
      heading(2, 'Try these features'),
      text(
        `<ul><li>Type <code>#</code> at the start of a line for a heading, or <code>/</code> for a checklist or table.</li><li>Type <code>@</code> to mention a teammate, or <code>@me</code> to tag yourself.</li><li>Select text to format it or insert a link.</li><li>Toggle a checklist item and watch the linked view update.</li><li>Open the ${reference(gallery, '🧪 All features')} to see views, tags, tables, checklists, read-only sharing, and redaction in one place.</li><li>Open the ${reference(tracker, '📊 Release tracker')} to see a local table with reference, status, and date columns.</li><li>Open the ${reference(shared, '🌐 Shared resources')} page through its public link.</li><li>Share a page with a teammate from the Share dialog.</li></ul>`,
      ),
      heading(2, 'Sharing model'),
      text(
        '<p>The <strong>Resources</strong> folder is shared with anyone who has the link. Everything else is workspace-only. Authors always keep write access, and access checks run in the WASM ReBAC core offline and on the server online.</p>',
      ),
      checklistBlock([
        ['Open the Feature tour from the sidebar', false],
        ['Toggle a checklist item', false],
        ['Open the Related page property', false],
        ['Insert a reference with #', false],
        ['Select text to format it', true],
      ]),
    ],
    properties: {
      'Related page': referenceValue(project),
      Status: stringValue('Ready'),
      Docs: urlValue(DOCS_URL),
      Release: { type: 'date', value: '2026-12-15' },
      Priority: { type: 'integer', value: 1 },
      Tags: stringList(['CRDT', 'offline', 'ReBAC']),
      Owner: { type: 'user', value: { $user: ownerId } },
      Visibility: stringValue('Workspace members'),
      'Public demo': publicLink,
    },
  })

  const relations: RelationMutation[] = [
    {
      kind: 'set_relation',
      subject_id: '*',
      object_type: 'folder',
      object_id: folders.resources,
      relation: 'viewer',
    },
  ]
  for (const id of [readOnlyChecklist, readOnlyEntry]) {
    for (const subject of ['*', groupSubject('member')] as const) {
      relations.push({
        kind: 'set_relation',
        subject_id: subject,
        object_type: 'document',
        object_id: id,
        relation: 'viewer',
      })
    }
  }

  return { operations: planner.operations, relations, welcomeId: welcome }
}
