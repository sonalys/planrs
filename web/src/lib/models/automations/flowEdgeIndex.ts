import type { FlowEdge } from './flowTypes'

export const EMPTY_FLOW_EDGES: readonly FlowEdge[] = Object.freeze([])

export interface FlowEdgeIndex {
  readonly length: number
  readonly edgeById: ReadonlyMap<string, FlowEdge>
  readonly inByNode: ReadonlyMap<string, readonly FlowEdge[]>
  readonly outByNode: ReadonlyMap<string, readonly FlowEdge[]>
  readonly inBoolByNode: ReadonlyMap<string, readonly FlowEdge[]>
  readonly outBoolByNode: ReadonlyMap<string, readonly FlowEdge[]>
  readonly inDataByNode: ReadonlyMap<string, readonly FlowEdge[]>
  readonly outDataByNode: ReadonlyMap<string, readonly FlowEdge[]>
  readonly inDataByNodePort: ReadonlyMap<
    string,
    ReadonlyMap<string, readonly FlowEdge[]>
  >
}

const edgeIndexCache = new WeakMap<readonly FlowEdge[], FlowEdgeIndex>()

function pushMapList(
  map: Map<string, FlowEdge[]>,
  key: string,
  edge: FlowEdge,
): void {
  const list = map.get(key)
  if (list) list.push(edge)
  else map.set(key, [edge])
}

export function getFlowEdgeIndex(edges: readonly FlowEdge[]): FlowEdgeIndex {
  const cached = edgeIndexCache.get(edges)
  if (cached && cached.length === edges.length) {
    return cached
  }
  const edgeById = new Map<string, FlowEdge>()
  const inByNode = new Map<string, FlowEdge[]>()
  const outByNode = new Map<string, FlowEdge[]>()
  const inBoolByNode = new Map<string, FlowEdge[]>()
  const outBoolByNode = new Map<string, FlowEdge[]>()
  const inDataByNode = new Map<string, FlowEdge[]>()
  const outDataByNode = new Map<string, FlowEdge[]>()
  const inDataByNodePort = new Map<string, Map<string, FlowEdge[]>>()

  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i]
    if (!edgeById.has(edge.id)) edgeById.set(edge.id, edge)
    pushMapList(inByNode, edge.toNodeId, edge)
    pushMapList(outByNode, edge.fromNodeId, edge)
    if (edge.kind === 'bool') {
      pushMapList(inBoolByNode, edge.toNodeId, edge)
      pushMapList(outBoolByNode, edge.fromNodeId, edge)
    } else if (edge.kind === 'data') {
      pushMapList(inDataByNode, edge.toNodeId, edge)
      pushMapList(outDataByNode, edge.fromNodeId, edge)
      let byPort = inDataByNodePort.get(edge.toNodeId)
      if (!byPort) {
        byPort = new Map<string, FlowEdge[]>()
        inDataByNodePort.set(edge.toNodeId, byPort)
      }
      pushMapList(byPort, edge.toPortId, edge)
    }
  }

  const index: FlowEdgeIndex = {
    length: edges.length,
    edgeById,
    inByNode,
    outByNode,
    inBoolByNode,
    outBoolByNode,
    inDataByNode,
    outDataByNode,
    inDataByNodePort,
  }
  edgeIndexCache.set(edges, index)
  return index
}
