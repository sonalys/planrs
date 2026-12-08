import { writePageProperty } from '@/lib/api/pagePropertyWrites'
import {
  declarePage,
  pagesById,
  propertiesById,
  readsPropertiesById,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { RelationMutation } from '@/lib/api/workspaceQueue'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import {
  type AutomationHandle,
  type PageVariable,
  type ScheduleBlock,
  variableDescription,
  variableKey,
} from '@/lib/models/automations/automations'
import type { CanvasValues } from '@/lib/models/canvas/canvas'
import { compileFlowWithMap } from '@/lib/models/automations/flowCompile'
import {
  addNode,
  connectPorts,
  createEmptyFlowGraph,
  type FlowGraph,
  findLoopEndNode,
  findLoopStartNode,
  spawnConstantForPort,
  tidyFlowLayout,
  updateNode,
} from '@/lib/models/automations/flowGraph'
import {
  type DocumentId,
  type FolderKey,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
  roleSubject,
  type UserId,
  uuidv7,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import { type IndexTree, workspaceChildKey } from '@/lib/models/workspace/indexTree'
import { pageNameWithIcon } from '@/lib/models/page/pageModel'
import { type PropertyType, propertyEntry } from '@/lib/models/page/properties'
import { automationFromRulesDraft } from '@/lib/models/automations/rulesDraft'
import type { SectionType } from '@/lib/models/types'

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
  /**
   * Whether a page is declared and its properties written by id, as the
   * server reads them once it declares pages (DR-0068 6a-3b); the core's
   * `pagesById()` when not given.
   */
  pagesById?: boolean
}

/**
 * The folders the demo places pages in: the Projects and Resources folders
 * directly inside the Workspace folder, by key. Their ids and keys are
 * generated, so they are found in the index, not known up front.
 */
export interface DemoFolders {
  projects: FolderKey
  resources: FolderKey
}

/**
 * The demo's folders in `tree`: the folders named Projects and Resources
 * directly inside the Workspace folder; null while either is missing.
 */
export function findDemoFolders(tree: IndexTree): DemoFolders | null {
  const projects = workspaceChildKey(tree, 'Projects')
  const resources = workspaceChildKey(tree, 'Resources')
  return projects && resources ? { projects, resources } : null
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

/** A checklist's entries: label (plain text) and checked state, in order. */
type ChecklistItems = ReadonlyArray<readonly [string, boolean]>

/**
 * A checklist block and its entries. The planner writes each entry as an
 * entry block inside the checklist block, with the page (FR-SEED-017,
 * DR-0060).
 */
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

/**
 * FR-SEED-024 (DR-0060 stage 3): a table block and its columns and plain rows,
 * written as `column` and `row` blocks inside the `table` block with typed
 * cell fields and zero separate row documents.
 */
class TableBlockSpec {
  constructor(
    readonly id: string,
    readonly columns: readonly SeedTableColumn[],
    readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
  ) {}
}

type BlockSpec = Block | ChecklistBlockSpec | TableBlockSpec

interface PageSpec {
  id: DocumentId
  folder: string
  title: string
  icon: string
  blocks: BlockSpec[]
  properties?: Properties
  /** Optional hook run after the page's properties and blocks are written. */
  afterWrite?: (document: WasmCrdtDocument) => void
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

/**
 * A checklist entry held by the page (DR-0060, FR-CHECK-070): its label,
 * plain text the core's add writes into the page's `text:labels` as the
 * rich-text format and in no field (FR-SEED-019, FR-CHECK-085), and its
 * checked state; no indent, as no seeded entry has one.
 */
function entryBlock(label: string, checked: boolean): Block {
  return {
    id: newSectionId(),
    type: 'entry',
    checked,
    label,
  }
}

/** A view of the block `block` of the page `source` (DR-0037). */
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
          writePageProperty(document, id, name, value)
        }
      },
    )
    return id
  }

  /**
   * A page and its blocks; each checklist block holds its entries as entry
   * blocks inside it (FR-SEED-017) and each table block holds its columns and
   * plain rows as `column` and `row` blocks inside it (FR-SEED-024), with no
   * separate row documents (DR-0060).
   */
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
        writePageProperty(
          document,
          spec.id,
          'title',
          pageNameWithIcon(spec.title, spec.icon),
        )
        for (const [name, value] of Object.entries(spec.properties ?? {})) {
          writePageProperty(document, spec.id, name, value)
        }
        document.setPageBlocks(JSON.stringify(blocks))
        if (inside.length > 0) document.addBlocks(JSON.stringify(inside))
        spec.afterWrite?.(document)
      },
    )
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

function mustStep<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Failed to construct seeded demo flow: ${label}`)
  }
  return value
}

/**
 * Builds the `ExpressionValues` catalog for the seeded gallery page directly
 * from the written CRDT document so every `<value>` chip uses the actual
 * DR-0068 property IDs and local block IDs (`FR-SEED-022`, `FR-SEED-025`).
 */
function buildGalleryExpressionValues(
  document: WasmCrdtDocument,
  galleryId: DocumentId,
  checklistId: string,
): { values: ExpressionValues; propId: (name: string) => string } {
  const propIds = new Map<string, string>()
  const variables: PageVariable[] = []
  const exprValues: Array<ExpressionValues['values'][number]> = []

  for (const prop of propertiesById(document)) {
    propIds.set(prop.name, prop.id)
    const entry = propertyEntry(prop.value)
    const handle: AutomationHandle = {
      kind: 'property',
      name: prop.name,
      type: entry.type,
      ...(entry.type === 'list' ? { item_type: entry.itemType } : {}),
      source: { kind: 'property', label: prop.name },
    }
    const key = variableKey(handle)
    variables.push({
      key,
      label: prop.name,
      description: variableDescription(handle),
      path: ['Properties'],
      name: prop.name,
      handle,
    })
    exprValues.push({
      node: 'value',
      attrs: { doc: galleryId, property: prop.id },
      name: prop.name,
      path: ['Properties'],
      type: entry.type,
      key,
    })
  }

  const checklistHandle: AutomationHandle = {
    kind: 'list',
    block: checklistId,
    in_page: true,
    fields: {
      checked: { name: 'checked', type: 'boolean' },
      label: { name: 'label', type: 'string' },
    },
    source: {
      kind: 'checklist',
      label: 'Local checklist',
      block: checklistId,
      fields: { checked: 'checked', label: 'label' },
    },
  }
  const checklistKey = variableKey(checklistHandle)
  variables.push({
    key: checklistKey,
    label: 'Local checklist',
    description: variableDescription(checklistHandle),
    path: [],
    name: 'Checklist: Local checklist',
    place: { block: checklistId },
    handle: checklistHandle,
  })
  exprValues.push({
    node: 'value',
    attrs: { doc: galleryId, block: checklistId },
    name: 'Checklist: Local checklist',
    path: [],
    type: 'checklist',
    key: checklistKey,
  })

  return {
    values: { variables, values: exprValues, columns: [] },
    propId(name: string): string {
      const id = propIds.get(name)
      if (!id) throw new Error(`Missing seeded gallery property: ${name}`)
      return id
    },
  }
}

/**
 * FR-SEED-025 (Automation 1): `#Score` changed -> `#Score >= 80 && #Approved`
 * -> `Math` (`#Score * #Multiplier`, `round`), `Template`, and `Compose Object`
 * -> `Set #Summary` and `Set #Meta`.
 */
function buildConditionsGatesTransformsFlow(
  galleryId: DocumentId,
  values: ExpressionValues,
  propId: (name: string) => string,
): FlowGraph {
  const scoreId = propId('Score')
  const multiplierId = propId('Multiplier')
  const approvedId = propId('Approved')
  const summaryId = propId('Summary')
  const metaId = propId('Meta')

  let graph = createEmptyFlowGraph(uuidv7(), 'rules')
  graph.name = 'All features · Conditions, Gates & Transforms'
  graph = updateNode(graph, 'n1', (node) =>
    node.kind === 'trigger'
      ? {
          ...node,
          events: [
            {
              kind: 'value_change',
              attrs: { doc: galleryId, property: scoreId },
              event: 'changed',
            },
          ],
        }
      : node,
  )

  const vScore = mustStep(
    addNode(graph, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: galleryId, property: scoreId } },
      values,
    }),
    'vScore',
  )
  const vMultiplier = mustStep(
    addNode(vScore.graph, 'value_source', {
      ref: {
        kind: 'page_value',
        attrs: { doc: galleryId, property: multiplierId },
      },
      values,
    }),
    'vMultiplier',
  )
  const vApproved = mustStep(
    addNode(vMultiplier.graph, 'value_source', {
      ref: {
        kind: 'page_value',
        attrs: { doc: galleryId, property: approvedId },
      },
      values,
    }),
    'vApproved',
  )

  const cScore = mustStep(
    addNode(vApproved.graph, 'condition', {
      row: {
        kind: 'compare',
        id: 'row-0',
        left: { kind: 'empty' },
        operator: 'gte',
        right: { kind: 'literal', valueType: 'integer', value: 80 },
      },
      values,
    }),
    'cScore',
  )
  const cApproved = mustStep(
    addNode(cScore.graph, 'condition', {
      row: {
        kind: 'compare',
        id: 'row-0',
        left: { kind: 'empty' },
        operator: 'is_true',
        right: { kind: 'empty' },
      },
      values,
    }),
    'cApproved',
  )
  const andGate = mustStep(
    addNode(cApproved.graph, 'logic_gate', { gateOp: 'and', values }),
    'andGate',
  )

  const mulNode = mustStep(
    addNode(andGate.graph, 'math', {
      transformConfig: {
        kind: 'math',
        op: 'mul',
        left: { kind: 'empty' },
        right: { kind: 'empty' },
      },
      values,
    }),
    'mulNode',
  )
  const roundNode = mustStep(
    addNode(mulNode.graph, 'math', {
      transformConfig: {
        kind: 'math',
        op: 'round',
        left: { kind: 'empty' },
      },
      values,
    }),
    'roundNode',
  )
  const tplNode = mustStep(
    addNode(roundNode.graph, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: galleryId, property: scoreId } },
      value: {
        kind: 'template',
        segments: [
          { kind: 'text', text: 'Score ' },
          {
            kind: 'ref',
            ref: { kind: 'transform_output', nodeId: roundNode.nodeId },
          },
        ],
      },
      values,
    }),
    'tplNode',
  )
  const composeNode = mustStep(
    addNode(tplNode.graph, 'compose', {
      transformConfig: {
        kind: 'object_transform',
        source: null,
        itemName: 'entry',
        mode: 'object',
        fields: [
          { id: 'f1', key: 'score', value: { kind: 'empty' } },
          { id: 'f2', key: 'approved', value: { kind: 'empty' } },
        ],
      },
      values,
    }),
    'composeNode',
  )

  const setSummary = mustStep(
    addNode(composeNode.graph, 'set', { afterNodeId: 'n1', values }),
    'setSummary',
  )
  const setMeta = mustStep(
    addNode(setSummary.graph, 'set', {
      afterNodeId: setSummary.nodeId,
      values,
    }),
    'setMeta',
  )

  graph = updateNode(setMeta.graph, setSummary.nodeId, (node) =>
    node.kind === 'set'
      ? { ...node, target: { doc: galleryId, property: summaryId } }
      : node,
  )
  graph = updateNode(graph, setMeta.nodeId, (node) =>
    node.kind === 'set'
      ? { ...node, target: { doc: galleryId, property: metaId } }
      : node,
  )

  graph = connectPorts(
    graph,
    vScore.nodeId,
    'out',
    cScore.nodeId,
    'left',
    values,
  )
  graph = connectPorts(
    graph,
    vApproved.nodeId,
    'out',
    cApproved.nodeId,
    'left',
    values,
  )
  graph = connectPorts(
    graph,
    cScore.nodeId,
    'out',
    andGate.nodeId,
    'in:0',
    values,
  )
  graph = connectPorts(
    graph,
    cApproved.nodeId,
    'out',
    andGate.nodeId,
    'in:1',
    values,
  )
  graph = connectPorts(
    graph,
    andGate.nodeId,
    'out',
    setSummary.nodeId,
    'gate',
    values,
  )
  graph = connectPorts(
    graph,
    vScore.nodeId,
    'out',
    mulNode.nodeId,
    'left',
    values,
  )
  graph = connectPorts(
    graph,
    vMultiplier.nodeId,
    'out',
    mulNode.nodeId,
    'right',
    values,
  )
  graph = connectPorts(
    graph,
    mulNode.nodeId,
    'out',
    roundNode.nodeId,
    'left',
    values,
  )
  graph = connectPorts(
    graph,
    roundNode.nodeId,
    'out',
    composeNode.nodeId,
    'field:f1',
    values,
  )
  graph = connectPorts(
    graph,
    vApproved.nodeId,
    'out',
    composeNode.nodeId,
    'field:f2',
    values,
  )
  graph = connectPorts(
    graph,
    tplNode.nodeId,
    'out',
    setSummary.nodeId,
    'value',
    values,
  )
  graph = connectPorts(
    graph,
    composeNode.nodeId,
    'out',
    setMeta.nodeId,
    'value',
    values,
  )

  return tidyFlowLayout(graph, values)
}

/**
 * FR-SEED-025 (Automation 2): Daily schedule (`0 9 * * *`, `Europe/Berlin`) ->
 * `Map List` over `#Tags` with `Map Start` -> `Uppercase` -> `Map End` ->
 * `Set #Normalized tags`.
 */
function buildMapListFlow(
  galleryId: DocumentId,
  values: ExpressionValues,
  propId: (name: string) => string,
): FlowGraph {
  const tagsId = propId('Tags')
  const normalizedTagsId = propId('Normalized tags')
  const schedule: ScheduleBlock = {
    kind: 'schedule',
    mode: 'daily',
    time: '09:00',
    time_zone: 'Europe/Berlin',
  }

  let graph = createEmptyFlowGraph(uuidv7(), 'rules')
  graph.name = 'All features · Map List & List Transforms'
  graph = updateNode(graph, 'n1', (node) =>
    node.kind === 'trigger'
      ? { ...node, events: [{ kind: 'schedule', schedule }] }
      : node,
  )

  const vTags = mustStep(
    addNode(graph, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: galleryId, property: tagsId } },
      values,
    }),
    'vTags',
  )
  const mapNode = mustStep(
    addNode(vTags.graph, 'map_list', { values }),
    'mapNode',
  )
  graph = connectPorts(
    mapNode.graph,
    vTags.nodeId,
    'out',
    mapNode.nodeId,
    'list',
    values,
  )

  const mapStart = mustStep(
    findLoopStartNode(graph, mapNode.nodeId),
    'mapStart',
  )
  const mapEnd = mustStep(findLoopEndNode(graph, mapNode.nodeId), 'mapEnd')
  const upperNode = mustStep(
    addNode(graph, 'string_op', {
      parentLoopId: mapNode.nodeId,
      transformConfig: {
        kind: 'string_op',
        op: 'upper',
        input: { kind: 'empty' },
      },
      values,
    }),
    'upperNode',
  )
  graph = connectPorts(
    upperNode.graph,
    mapStart.id,
    'item',
    upperNode.nodeId,
    'input',
    values,
  )
  graph = connectPorts(
    graph,
    upperNode.nodeId,
    'out',
    mapEnd.id,
    'result',
    values,
  )

  const setNormalized = mustStep(
    addNode(graph, 'set', { afterNodeId: 'n1', values }),
    'setNormalized',
  )
  graph = updateNode(setNormalized.graph, setNormalized.nodeId, (node) =>
    node.kind === 'set'
      ? { ...node, target: { doc: galleryId, property: normalizedTagsId } }
      : node,
  )
  graph = connectPorts(
    graph,
    mapNode.nodeId,
    'out',
    setNormalized.nodeId,
    'value',
    values,
  )

  return tidyFlowLayout(graph, values)
}

/**
 * FR-SEED-025 (Automation 3): `#Status` changed -> `#Status == "Complete"` ->
 * `For Each` over the gallery's local checklist (`Loop Start` ->
 * `Set Value (item.checked = true)` -> `Loop End`).
 */
function buildChecklistForEachFlow(
  galleryId: DocumentId,
  checklistId: string,
  values: ExpressionValues,
  propId: (name: string) => string,
): FlowGraph {
  const statusId = propId('Status')

  let graph = createEmptyFlowGraph(uuidv7(), 'rules')
  graph.name = 'All features · Checklist For Each Loop'
  graph = updateNode(graph, 'n1', (node) =>
    node.kind === 'trigger'
      ? {
          ...node,
          events: [
            {
              kind: 'value_change',
              attrs: { doc: galleryId, property: statusId },
              event: 'changed',
            },
          ],
        }
      : node,
  )

  const vStatus = mustStep(
    addNode(graph, 'value_source', {
      ref: {
        kind: 'page_value',
        attrs: { doc: galleryId, property: statusId },
      },
      values,
    }),
    'vStatus',
  )
  const cStatus = mustStep(
    addNode(vStatus.graph, 'condition', {
      row: {
        kind: 'compare',
        id: 'row-0',
        left: { kind: 'empty' },
        operator: 'eq',
        right: { kind: 'literal', valueType: 'string', value: 'Complete' },
      },
      values,
    }),
    'cStatus',
  )
  const vChecklist = mustStep(
    addNode(cStatus.graph, 'value_source', {
      ref: {
        kind: 'page_value',
        attrs: { doc: galleryId, block: checklistId },
      },
      values,
    }),
    'vChecklist',
  )
  const forEach = mustStep(
    addNode(vChecklist.graph, 'for_each', { afterNodeId: 'n1', values }),
    'forEach',
  )

  graph = connectPorts(
    forEach.graph,
    vStatus.nodeId,
    'out',
    cStatus.nodeId,
    'left',
    values,
  )
  graph = connectPorts(
    graph,
    cStatus.nodeId,
    'out',
    forEach.nodeId,
    'gate',
    values,
  )
  graph = connectPorts(
    graph,
    vChecklist.nodeId,
    'out',
    forEach.nodeId,
    'list',
    values,
  )

  const loopStart = mustStep(
    findLoopStartNode(graph, forEach.nodeId),
    'loopStart',
  )
  const innerSet = mustStep(
    addNode(graph, 'set', { parentLoopId: forEach.nodeId, values }),
    'innerSet',
  )
  graph = connectPorts(
    innerSet.graph,
    loopStart.id,
    'field_out:checked',
    innerSet.nodeId,
    'target',
    values,
  )
  graph = mustStep(
    spawnConstantForPort(
      graph,
      innerSet.nodeId,
      'value',
      { kind: 'literal', valueType: 'boolean', value: true },
      { values },
    ),
    'constTrue',
  ).graph

  return tidyFlowLayout(graph, values)
}

/**
 * Seeds the three non-conflicting shape-2 visual flow automations on the
 * **All features** gallery page (`FR-SEED-025`). Shape-2 rules reference
 * page properties by DR-0068 UUID (`FR-SEED-022`), so seeding runs whenever
 * the page is declared with properties by id (the default).
 */
function seedGalleryAutomations(
  document: WasmCrdtDocument,
  galleryId: DocumentId,
  checklistId: string,
): void {
  if (!readsPropertiesById(document)) return
  const { values, propId } = buildGalleryExpressionValues(
    document,
    galleryId,
    checklistId,
  )
  const flows = [
    buildConditionsGatesTransformsFlow(galleryId, values, propId),
    buildMapListFlow(galleryId, values, propId),
    buildChecklistForEachFlow(galleryId, checklistId, values, propId),
  ]
  for (const flow of flows) {
    const { draft } = compileFlowWithMap(flow, values)
    const automation = automationFromRulesDraft(draft)
    document.setAutomation(flow.id, JSON.stringify(automation))
  }
}

/** Plan the whole demo workspace (FR-SEED-001–FR-SEED-008, FR-SEED-017, FR-SEED-018, FR-SEED-025). */
export function planDemoWorkspace(
  options: DemoWorkspaceOptions,
  folders: DemoFolders,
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
  const galleryChecklistId = newSectionId()
  const canvasId = newSectionId()

  planner.page({
    id: launch,
    folder: folders.projects,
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
    folder: folders.projects,
    title: 'Feature tour',
    icon: '🧭',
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
    folder: folders.projects,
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

  // FR-SEED-024: each seeded table stores its columns and plain rows as blocks
  // inside the page document, with typed cell values and zero row documents.
  planner.page({
    id: tracker,
    folder: folders.projects,
    title: 'Release tracker',
    icon: '📊',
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

  // Shared fixtures for the read-only and redaction scenarios (FR-SEED-006,
  // FR-SEED-024). Both the source table on `readOnlyChecklist` and the local
  // table on `gallery` use plain `row` blocks whose `Title` reference column
  // points to `readOnlyChecklist`, `readOnlyEntry`, and `privateNotes`.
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

  // The gallery views this page's introduction, checklist, and table.
  planner.page({
    id: readOnlyChecklist,
    folder: folders.resources,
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
    title: 'Read-only table entry',
    icon: '🔒',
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
  // FR-SEED-023: placed below the top canvas toolbar (y = 10..56) and above
  // the bottom zoom controls (y = 376..406) on the 420px canvas.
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
      text: stringValue('Every shape is a document'),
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
  const shapes = shapeSpecs.map((spec) =>
    planner.canvasObject(gallery, canvasId, spec),
  )
  // Arrows join the first three shapes and are listed after them, so they
  // stack on top. The second bends through a dot midway between the
  // "Review?" and "Ship" centres (326,140 and 546,140), 50 above.
  const [plan, review, ship] = shapes
  const arrows = [
    planner.canvasArrow(gallery, canvasId, plan, review, [], 'solid'),
    planner.canvasArrow(gallery, canvasId, review, ship, [[436, 90]], 'dotted'),
  ]
  const canvasParts = planner.operations.splice(galleryStart)

  planner.page({
    id: gallery,
    folder: folders.resources,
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
  /**
   * The folders to place the demo pages in (`findDemoFolders`), adding
   * either one the Workspace folder lacks.
   */
  ensureFolders(): Promise<DemoFolders>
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
  const folders = await port.ensureFolders()
  const plan = planDemoWorkspace(options, folders)
  await port.applyDocumentBatch(plan.operations)
  let sharingError: unknown = null
  try {
    await port.applyRelationChanges(plan.relations)
  } catch (error) {
    sharingError = error
  }
  return { kind: 'seeded', welcomeId: plan.welcomeId, sharingError }
}
