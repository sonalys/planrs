import { WasmCrdtDocument } from '@/lib/api/wasm'
import type { RelationMutation } from '@/lib/api/workspaceQueue'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import type { CanvasValues } from './canvas'
import { checklistDoneProperty } from './checklist'
import {
  folderKey,
  newColumnId,
  newDocumentId,
  newSectionId,
  roleSubject,
  WORKSPACE_FOLDER_KEY,
  type DocumentId,
  type UserId,
} from './ids'
import {
  cloneTree,
  collectFolderKeys,
  DEFAULT_INDEX_TREE_TEXT,
  type IndexNode,
  type IndexTree,
  PROJECTS_FOLDER_KEY,
  RESOURCES_FOLDER_KEY,
} from './indexTree'
import { pageNameWithIcon } from './pageModel'
import type { SectionType } from './types'

/*
 * The demo workspace (FR-SEED, DR-0035). Every document is planned here,
 * with its id chosen up front, so the whole demo is one all-or-nothing
 * `applyDocumentBatch` followed by one `applyRelationChanges`.
 */

export interface DemoWorkspaceOptions {
  /** The administrator adding the demo; mentioned and named as owner. */
  owner: { id: UserId; username: string }
  /** The content type of a page document. */
  pageContentType: string
  /** The sections a page document declares. */
  pageShape: Record<string, SectionType>
}

export interface DemoWorkspacePlan {
  /** Every seeded document; each part follows the page it belongs to. */
  operations: DocumentBatchOperation[]
  /** The public and member grants of the access fixtures (FR-SEED-003). */
  relations: RelationMutation[]
  /** The page to open once the demo exists. */
  welcomeId: DocumentId
}

type Block = Record<string, unknown>
type Properties = Record<string, unknown>

/** A checklist's entries: label and checked state, in order. */
type ChecklistItems = ReadonlyArray<readonly [string, boolean]>

/**
 * A checklist block before its list exists. The planner makes the block's
 * own list with the page (FR-SEED-017, DR-0037).
 */
class ChecklistBlockSpec {
  constructor(
    readonly id: string,
    readonly items: ChecklistItems,
  ) {}
}

type BlockSpec = Block | ChecklistBlockSpec

interface PageSpec {
  id: DocumentId
  folder: string
  title: string
  icon: string
  blocks: BlockSpec[]
  properties?: Properties
}

/** One canvas object; `style` holds looks that depart from the default. */
interface CanvasObjectSpec {
  shape: string
  x: number
  y: number
  width: number
  height: number
  text: unknown
  /** An ink's name, or `transparent` (FR-CANVAS-144). */
  fill: CanvasValues['fill']
  style?: Record<string, string>
}

const PROJECTS_FOLDER = folderKey(PROJECTS_FOLDER_KEY)
const RESOURCES_FOLDER = folderKey(RESOURCES_FOLDER_KEY)
const DOCS_URL = 'https://github.com/sonalys/planrs'
/** The title of a seeded checklist block's list document. */
const CHECKLIST_LIST_TITLE = '📋 Checklist'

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

/** `id` is passed when a view on another page names this block. */
function text(value: string, id = newSectionId()): Block {
  return { id, type: 'text', value }
}

/** Headings are authored rich text; there is no separate block kind. */
function heading(level: number, value: string): Block {
  return text(`<h${level}>${value}</h${level}>`)
}

function checklistBlock(
  items: ChecklistItems,
  id = newSectionId(),
): ChecklistBlockSpec {
  return new ChecklistBlockSpec(id, items)
}

/** A view of the block `block` of the page `source` (DR-0037). */
function viewBlock(source: DocumentId, block: string): Block {
  return { id: newSectionId(), type: 'view', view: { $ref: source, block } }
}

function tableBlock(table: unknown, id = newSectionId()): Block {
  return { id, type: 'table', table }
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

/** A `url` value: a compact link without a preview (FR-PROP-064). */
function urlValue(href: string) {
  return { type: 'url', value: { href } }
}

function stringList(value: string[]) {
  return { type: 'list', item_type: 'string', value }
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

  private part(parent: DocumentId, values: Properties): DocumentId {
    const id = newDocumentId()
    this.add(
      id,
      { content_type: this.options.pageContentType, parent },
      (document) => {
        for (const [name, value] of Object.entries(values)) {
          document.setProperty(name, JSON.stringify(value))
        }
      },
    )
    return id
  }

  /**
   * A checklist block's list (FR-SEED-017): a part of `page` whose
   * `checklist` section lists the entries, each a part of the list. The
   * list comes first, then its entries.
   */
  private checklistList(page: DocumentId, items: ChecklistItems): DocumentId {
    const list = newDocumentId()
    const index = this.operations.length
    const entries = items.map(([label, done]) => ({
      $ref: this.part(list, {
        title: label,
        done: checklistDoneProperty(done),
      }),
      properties: { label: 'title', done: 'done' },
    }))
    const parts = this.operations.splice(index)
    this.add(
      list,
      { content_type: this.options.pageContentType, parent: page },
      (document) => {
        document.defineShape('page', JSON.stringify(this.options.pageShape))
        document.setProperty('title', JSON.stringify(CHECKLIST_LIST_TITLE))
        document.setSection('checklist', JSON.stringify(entries))
      },
    )
    this.operations.push(...parts)
    return list
  }

  /** The page first, then each checklist block's list and its entries. */
  page(spec: PageSpec): void {
    const index = this.operations.length
    const blocks = spec.blocks.map(
      (block): Block =>
        block instanceof ChecklistBlockSpec
          ? {
              id: block.id,
              type: 'checklist',
              checklist: { $ref: this.checklistList(spec.id, block.items) },
            }
          : block,
    )
    const parts = this.operations.splice(index)
    this.add(
      spec.id,
      { content_type: this.options.pageContentType, folder: spec.folder },
      (document) => {
        document.defineShape('page', JSON.stringify(this.options.pageShape))
        document.setProperty(
          'title',
          JSON.stringify(pageNameWithIcon(spec.title, spec.icon)),
        )
        for (const [name, value] of Object.entries(spec.properties ?? {})) {
          document.setProperty(name, JSON.stringify(value))
        }
        document.setPageBlocks(JSON.stringify(blocks))
      },
    )
    this.operations.push(...parts)
  }

  /** A canvas object or arrow: a part of the block `source` on `parent`. */
  canvasPart(
    parent: DocumentId,
    source: string,
    values: Properties,
  ): DocumentId {
    return this.part(parent, { title: '', source, ...values })
  }

  canvasObject(
    parent: DocumentId,
    source: string,
    spec: CanvasObjectSpec,
  ): DocumentId {
    return this.canvasPart(parent, source, {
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
    })
  }

  canvasArrow(
    parent: DocumentId,
    source: string,
    start: DocumentId,
    end: DocumentId,
    points: ReadonlyArray<readonly [number, number]>,
    strokeStyle: string,
  ): DocumentId {
    return this.canvasPart(parent, source, {
      shape: stringValue('arrow'),
      start: referenceValue(start),
      end: referenceValue(end),
      points: {
        type: 'list',
        item_type: 'float',
        value: points.flat(),
      },
      stroke: stringValue('ink'),
      stroke_width: { type: 'integer', value: 2 },
      stroke_style: stringValue(strokeStyle),
    })
  }
}

/** Plan the whole demo workspace (FR-SEED-001–FR-SEED-008, FR-SEED-017, FR-SEED-018). */
export function planDemoWorkspace(
  options: DemoWorkspaceOptions,
): DemoWorkspacePlan {
  const planner = new DemoPlanner(options)
  const ownerId = options.owner.id
  const owner = options.owner.username.trim() || 'Workspace admin'

  // Every page id is chosen first, so any page can point at any other.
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
  // FR-PROP-064: a `url` value holds an absolute link, so the shared page's
  // address is written out from the app's own origin.
  const publicLink = urlValue(
    new URL(
      `#/p/${shared}`,
      globalThis.location?.origin ?? 'http://localhost',
    ).toString(),
  )
  // Every block a view names is chosen first too (FR-SEED-018).
  const launchChecklistId = newSectionId()
  const sourceIntroId = newSectionId()
  const sourceChecklistId = newSectionId()
  const sourceTableId = newSectionId()
  const canvasId = newSectionId()

  planner.page({
    id: launch,
    folder: PROJECTS_FOLDER,
    title: 'Launch checklist',
    icon: '🚀',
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
    folder: PROJECTS_FOLDER,
    title: 'Feature tour',
    icon: '🧭',
    blocks: [
      heading(2, 'A tour of the page model'),
      text(
        `<p>Every block is an opaque entry of the <code>map:page-blocks</code> map, placed by the <code>list:page-block-order</code> list. This page links to the ${reference(launch, '🚀 Launch checklist')}.</p>`,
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
      // A view can show any block except another view (FR-SECTION-077).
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
    folder: PROJECTS_FOLDER,
    title: 'Project hub',
    icon: '📚',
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

  // Each cell links the property it shows, so one table combines
  // properties from several pages.
  const trackerColumns = {
    title: newColumnId(),
    status: newColumnId(),
    due: newColumnId(),
  }
  const trackerCells: Record<string, unknown> = {}
  for (const [page, column, path] of [
    [launch, trackerColumns.title, 'title'],
    [launch, trackerColumns.status, 'Status'],
    [launch, trackerColumns.due, 'Due'],
    [project, trackerColumns.title, 'title'],
    [project, trackerColumns.status, 'Status'],
    [project, trackerColumns.due, 'Launch date'],
  ] as const) {
    trackerCells[`${page}|${column}`] = { $ref: page, path }
  }
  planner.page({
    id: tracker,
    folder: PROJECTS_FOLDER,
    title: 'Release tracker',
    icon: '📊',
    blocks: [
      text(
        '<p>Each row is a page and each cell independently links the property it shows. The cells below pull Status and Due from different documents, so one table can combine properties from several pages. Click a cell to edit the linked value. A cell of a reference column, such as Title, can also be relinked to another page with its link action.</p>',
      ),
      heading(2, 'Tracked releases'),
      tableBlock({
        columns: [
          { id: trackerColumns.title, name: 'Title', type: 'reference' },
          { id: trackerColumns.status, name: 'Status', type: 'string' },
          { id: trackerColumns.due, name: 'Due', type: 'date' },
        ],
        rows: [{ $ref: launch }, { $ref: project }],
        cells: trackerCells,
      }),
    ],
  })

  planner.page({
    id: shared,
    folder: RESOURCES_FOLDER,
    title: 'Shared resources',
    icon: '🌐',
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

  // Shared fixtures for the read-only and redaction scenarios. They live in
  // the public folder so a guest can open the gallery through its public
  // link and see the same content without write access.
  const featureColumns = {
    title: newColumnId(),
    status: newColumnId(),
    due: newColumnId(),
    tags: newColumnId(),
  }
  const featureRows = [readOnlyChecklist, readOnlyEntry, privateNotes]
  const featureCells: Record<string, unknown> = {}
  for (const row of featureRows) {
    for (const [column, path] of [
      [featureColumns.title, 'title'],
      [featureColumns.status, 'Status'],
      [featureColumns.due, 'Due'],
      [featureColumns.tags, 'Tags'],
    ] as const) {
      featureCells[`${row}|${column}`] = { $ref: row, path }
    }
  }
  const featureTable = {
    columns: [
      { id: featureColumns.title, name: 'Title', type: 'reference' },
      { id: featureColumns.status, name: 'Status', type: 'string' },
      { id: featureColumns.due, name: 'Due', type: 'date' },
      { id: featureColumns.tags, name: 'Tags', type: 'list' },
    ],
    rows: featureRows.map((row) => ({ $ref: row })),
    cells: featureCells,
  }

  // The gallery views this page's introduction, checklist, and table.
  planner.page({
    id: readOnlyChecklist,
    folder: RESOURCES_FOLDER,
    title: 'Read-only checklist',
    icon: '🔒',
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
      tableBlock(featureTable, sourceTableId),
    ],
    properties: {
      Status: stringValue('Viewer access'),
      Due: { type: 'date', value: '2026-12-20' },
      Tags: stringList(['checklist', 'read-only', 'shared']),
    },
  })

  planner.page({
    id: readOnlyEntry,
    folder: RESOURCES_FOLDER,
    title: 'Read-only table entry',
    icon: '🔒',
    blocks: [
      text(
        "<p>This page is a <strong>viewer-only</strong> row in the feature table. Its cells link back to these properties and cannot be edited outside the owner's session.</p>",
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
    folder: PROJECTS_FOLDER,
    title: 'Private notes',
    icon: '🔐',
    blocks: [
      text(
        '<p>This page is workspace-only. Guests never learn its title, so references to it render as <strong>Redacted</strong>.</p>',
      ),
    ],
    properties: { Status: stringValue('Private') },
  })

  // Canvas objects are parts of the canvas block: each one names the
  // gallery as its parent and the block as its source. They are planned
  // after the gallery page, which the batch must create first.
  const galleryStart = planner.operations.length
  const shapeSpecs: CanvasObjectSpec[] = [
    {
      shape: 'rectangle',
      x: 40,
      y: 60,
      width: 160,
      height: 80,
      text: stringValue('Plan'),
      fill: 'blue',
      style: { text_align: 'left', text_valign: 'top' },
    },
    {
      shape: 'diamond',
      x: 270,
      y: 40,
      width: 180,
      height: 120,
      text: stringValue('Review?'),
      fill: 'yellow',
    },
    {
      shape: 'ellipse',
      x: 520,
      y: 60,
      width: 160,
      height: 80,
      text: stringValue('Ship'),
      fill: 'green',
    },
    {
      shape: 'text',
      x: 40,
      y: 230,
      width: 280,
      height: 40,
      text: stringValue('Every shape is a document'),
      fill: 'transparent',
    },
    {
      shape: 'rectangle',
      x: 400,
      y: 210,
      width: 280,
      height: 80,
      text: {
        type: 'reference',
        value: { $ref: readOnlyChecklist, property: 'title' },
      },
      fill: 'red',
      style: { stroke_style: 'dashed', corner: 'sharp' },
    },
  ]
  const shapes = shapeSpecs.map((spec) =>
    planner.canvasObject(gallery, canvasId, spec),
  )
  // Arrows join the first three shapes and are listed after them, so they
  // stack on top. The second bends through a dot midway between the
  // "Review?" and "Ship" centres (360,100 and 600,100), 50 above.
  const [plan, review, ship] = shapes
  const arrows = [
    planner.canvasArrow(gallery, canvasId, plan, review, [], 'solid'),
    planner.canvasArrow(gallery, canvasId, review, ship, [[480, 50]], 'dotted'),
  ]
  const canvasParts = planner.operations.splice(galleryStart)

  planner.page({
    id: gallery,
    folder: RESOURCES_FOLDER,
    title: 'All features',
    icon: '🧪',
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
        "<p>This block is a view of the source page's table. Its cells link to the source properties and are read-only for everyone; edit them on the source page.</p>",
      ),
      viewBlock(readOnlyChecklist, sourceTableId),
      heading(2, 'Text view'),
      text(
        "<p>A view can show any block of another page, not only a checklist or a table. This one shows the source page's introduction; edit the text there and the view follows.</p>",
      ),
      viewBlock(readOnlyChecklist, sourceIntroId),
      heading(2, 'Local table'),
      text(
        "<p>The local table links each cell to the row page's property. The private row is redacted for guests, and the read-only row cannot be edited by a viewer.</p>",
      ),
      tableBlock(featureTable),
      heading(2, 'Local checklist'),
      text(
        '<p>This checklist belongs to the gallery itself. The owner can edit it; a public or member reader sees it read-only.</p>',
      ),
      checklistBlock([
        ['Open the public link as a guest', false],
        ['Confirm the checklist is read-only', false],
        ['Check the redacted private reference', false],
      ]),
      heading(2, 'Canvas'),
      text(
        "<p>Every shape on this canvas is its own document, owned by the block as one of its parts. The red box takes its label from the read-only checklist page's title, so renaming that page renames the box.</p>",
      ),
      {
        id: canvasId,
        type: 'canvas',
        // The order is the stacking order; the last object is on top.
        canvas: {
          objects: [...shapes, ...arrows].map((id) => ({ $ref: id })),
          height: 420,
        },
      },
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
    },
  })
  planner.operations.push(...canvasParts)

  planner.page({
    id: welcome,
    folder: WORKSPACE_FOLDER_KEY,
    title: 'Welcome to planrs',
    icon: '👋',
    blocks: [
      heading(2, 'Welcome to the planrs demo'),
      text(
        `<p>This workspace shows the full page model: opaque page blocks, live views, typed properties, references, offline editing, and ReBAC sharing. Start with the ${reference(tour, '🧭 Feature tour')} or open the ${reference(project, '📚 Project hub')}.</p><p>The ${reference(gallery, '🧪 All features')} collects views, tags, tables, checklists, read-only sharing, and redaction on one page. The Project hub is currently ${reference(project, 'Active', 'Status')} and its checklist is a live view of the ${reference(launch, '🚀 Launch checklist')}.</p>`,
      ),
      heading(2, 'Try these features'),
      text(
        `<ul><li>Type <code>#</code> at the start of a line for a heading, or <code>/</code> for a checklist or table.</li><li>Type <code>@</code> to mention a teammate, or <code>@me</code> to tag yourself.</li><li>Select text to format it or insert a link.</li><li>Toggle a checklist item and watch the linked view update.</li><li>Open the ${reference(gallery, '🧪 All features')} to see views, tags, tables, checklists, read-only sharing, and redaction in one place.</li><li>Open the ${reference(tracker, '📊 Release tracker')} to see table cells linking properties from different documents.</li><li>Open the ${reference(shared, '🌐 Shared resources')} page through its public link.</li><li>Share a page with a teammate from the Share dialog.</li></ul>`,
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
      object_id: RESOURCES_FOLDER,
      relation: 'viewer',
    },
  ]
  for (const id of [readOnlyChecklist, readOnlyEntry]) {
    for (const subject of ['*', roleSubject('member')] as const) {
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

/** What the client knows when it decides whether the workspace is empty. */
export interface WorkspaceEmptinessInput {
  signedIn: boolean
  publicMode: boolean
  online: boolean
  /** No workspace index exists, and this session may not create one. */
  indexMissing: boolean
  indexReady: boolean
  /** The page list is a complete online listing, not a cached subset. */
  documentsComplete: boolean
  pageCount: number
}

/** FR-SEED-009, FR-SEED-012: whether to show the empty-workspace state. */
export function isWorkspaceEmpty(input: WorkspaceEmptinessInput): boolean {
  if (!input.signedIn || input.publicMode || !input.online) return false
  if (input.indexMissing) return true
  return input.indexReady && input.documentsComplete && input.pageCount === 0
}

/** The workspace operations adding the demo needs. */
export interface DemoSeedPort {
  /** A fresh listing of the live page documents. */
  listPages(): Promise<readonly unknown[]>
  /** Add any demo folder the index lacks (`withDemoFolders`). */
  ensureFolders(): Promise<void>
  applyDocumentBatch(
    operations: readonly DocumentBatchOperation[],
  ): Promise<unknown>
  applyRelationChanges(changes: RelationMutation[]): Promise<void>
}

export type DemoSeedOutcome =
  | {
      kind: 'seeded'
      welcomeId: DocumentId
      /** Set when the pages exist but their grants could not be installed. */
      sharingError: unknown
    }
  | { kind: 'not-empty' }

/**
 * NFR-SEED-001: list the workspace again and stop without writing when a
 * page exists; otherwise make sure the folders exist, then create every
 * document in one batch and install the fixtures' grants. A failure before
 * the batch is stored rejects; a failure of the grants after it is reported
 * in the outcome, because the pages exist by then (FR-SEED-014).
 */
export async function addDemoContent(
  port: DemoSeedPort,
  options: DemoWorkspaceOptions,
): Promise<DemoSeedOutcome> {
  if ((await port.listPages()).length > 0) return { kind: 'not-empty' }
  await port.ensureFolders()
  const plan = planDemoWorkspace(options)
  await port.applyDocumentBatch(plan.operations)
  let sharingError: unknown = null
  try {
    await port.applyRelationChanges(plan.relations)
  } catch (error) {
    sharingError = error
  }
  return { kind: 'seeded', welcomeId: plan.welcomeId, sharingError }
}

function findFolderNode(nodes: IndexNode[], key: string): IndexNode | null {
  for (const node of nodes) {
    if (node.filter.folder === key) return node
    const found = findFolderNode(node.children ?? [], key)
    if (found) return found
  }
  return null
}

/**
 * NFR-SEED-001: the index with the Workspace, Projects, and Resources folders
 * the demo places pages in, adding only the ones that are missing. A seeded
 * page outside the tree would be an orphan.
 */
export function withDemoFolders(tree: IndexTree): {
  tree: IndexTree
  changed: boolean
} {
  const next = cloneTree(tree)
  const present = new Set(collectFolderKeys(next.nodes))
  const [defaultRoot] = (JSON.parse(DEFAULT_INDEX_TREE_TEXT) as IndexTree).nodes
  let changed = false
  let root = findFolderNode(next.nodes, WORKSPACE_FOLDER_KEY)
  if (!root) {
    root = { ...defaultRoot, children: [] }
    next.nodes.unshift(root)
    changed = true
  }
  for (const child of defaultRoot.children ?? []) {
    if (present.has(child.filter.folder)) continue
    root.children = [...(root.children ?? []), { ...child, children: [] }]
    changed = true
  }
  return { tree: next, changed }
}
