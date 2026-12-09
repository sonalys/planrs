import {
  propertiesById,
  readsPropertiesById,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import {
  type AutomationHandle,
  type PageVariable,
  type ScheduleBlock,
  variableDescription,
  variableKey,
} from '@/lib/models/automations/automations'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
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
import { automationFromRulesDraft } from '@/lib/models/automations/rulesDraft'
import { type DocumentId, uuidv7 } from '@/lib/models/ids'
import { propertyEntry } from '@/lib/models/page/properties'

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

  const vSummary = mustStep(
    addNode(composeNode.graph, 'value_source', {
      ref: {
        kind: 'page_value',
        attrs: { doc: galleryId, property: summaryId },
      },
      values,
    }),
    'vSummary',
  )
  const vMeta = mustStep(
    addNode(vSummary.graph, 'value_source', {
      ref: {
        kind: 'page_value',
        attrs: { doc: galleryId, property: metaId },
      },
      values,
    }),
    'vMeta',
  )

  const setSummary = mustStep(
    addNode(vMeta.graph, 'set', { afterNodeId: 'n1', values }),
    'setSummary',
  )
  const setMeta = mustStep(
    addNode(setSummary.graph, 'set', {
      afterNodeId: setSummary.nodeId,
      values,
    }),
    'setMeta',
  )

  graph = connectPorts(
    setMeta.graph,
    vSummary.nodeId,
    'out',
    setSummary.nodeId,
    'target',
    values,
  )
  graph = connectPorts(
    graph,
    vMeta.nodeId,
    'out',
    setMeta.nodeId,
    'target',
    values,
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

  const vNormalizedTags = mustStep(
    addNode(graph, 'value_source', {
      ref: {
        kind: 'page_value',
        attrs: { doc: galleryId, property: normalizedTagsId },
      },
      values,
    }),
    'vNormalizedTags',
  )
  const setNormalized = mustStep(
    addNode(vNormalizedTags.graph, 'set', { afterNodeId: 'n1', values }),
    'setNormalized',
  )
  graph = connectPorts(
    setNormalized.graph,
    vNormalizedTags.nodeId,
    'out',
    setNormalized.nodeId,
    'target',
    values,
  )
  graph = connectPorts(
    graph,
    mapNode.nodeId,
    'out',
    setNormalized.nodeId,
    'value',
    values,
  )

  graph = tidyFlowLayout(graph, values, undefined, mapNode.nodeId)
  return tidyFlowLayout(graph, values)
}

/**
 * FR-SEED-025 (Automation 3): `#Status` changed -> `#Status == "Complete"` ->
 * Pure Replace-Only `Map List` over the gallery's local checklist (`Each item`
 * -> `Update Object (checked: true)` -> `Mapped item`) -> `Set Value` replacing
 * the local checklist (`DR-0087`).
 */
function buildChecklistMapReplaceFlow(
  galleryId: DocumentId,
  checklistId: string,
  values: ExpressionValues,
  propId: (name: string) => string,
): FlowGraph {
  const statusId = propId('Status')

  let graph = createEmptyFlowGraph(uuidv7(), 'rules')
  graph.name = 'All features · Complete Checklist via Map List'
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
  const mapNode = mustStep(
    addNode(vChecklist.graph, 'map_list', { values }),
    'checklistMap',
  )
  graph = connectPorts(
    mapNode.graph,
    vChecklist.nodeId,
    'out',
    mapNode.nodeId,
    'list',
    values,
  )

  const mapStart = mustStep(
    findLoopStartNode(graph, mapNode.nodeId),
    'checklistMapStart',
  )
  const mapEnd = mustStep(
    findLoopEndNode(graph, mapNode.nodeId),
    'checklistMapEnd',
  )
  const updateEntry = mustStep(
    addNode(graph, 'compose', {
      parentLoopId: mapNode.nodeId,
      transformConfig: {
        kind: 'object_transform',
        source: null,
        itemName: 'entry',
        mode: 'merge',
        fields: [
          {
            id: 'f1',
            key: 'checked',
            value: { kind: 'empty' },
          },
        ],
      },
      values,
    }),
    'updateChecklistEntry',
  )
  graph = connectPorts(
    updateEntry.graph,
    mapStart.id,
    'item',
    updateEntry.nodeId,
    'source',
    values,
  )
  const checkedTrue = mustStep(
    spawnConstantForPort(
      graph,
      updateEntry.nodeId,
      'field:f1',
      { kind: 'literal', valueType: 'boolean', value: true },
      { values },
    ),
    'checkedTrue',
  )
  graph = connectPorts(
    checkedTrue.graph,
    updateEntry.nodeId,
    'out',
    mapEnd.id,
    'result',
    values,
  )

  const setChecklist = mustStep(
    addNode(graph, 'set', { afterNodeId: 'n1', values }),
    'setChecklist',
  )
  graph = connectPorts(
    setChecklist.graph,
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
    setChecklist.nodeId,
    'gate',
    values,
  )
  graph = connectPorts(
    graph,
    vChecklist.nodeId,
    'out',
    setChecklist.nodeId,
    'target',
    values,
  )
  graph = connectPorts(
    graph,
    mapNode.nodeId,
    'out',
    setChecklist.nodeId,
    'value',
    values,
  )

  graph = tidyFlowLayout(graph, values, undefined, mapNode.nodeId)
  return tidyFlowLayout(graph, values)
}

/**
 * Seeds the three non-conflicting shape-2 visual flow automations on the
 * **All features** gallery page (`FR-SEED-025`). Shape-2 rules reference
 * page properties by DR-0068 UUID (`FR-SEED-022`), so seeding runs whenever
 * the page is declared with properties by id (the default).
 */
export function seedGalleryAutomations(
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
    buildChecklistMapReplaceFlow(galleryId, checklistId, values, propId),
  ]
  for (const flow of flows) {
    const { draft } = compileFlowWithMap(flow, values)
    const automation = automationFromRulesDraft(draft)
    document.setAutomation(flow.id, JSON.stringify(automation))
  }
}
