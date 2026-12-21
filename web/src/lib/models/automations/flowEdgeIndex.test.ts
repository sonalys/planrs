import { describe, expect, it } from 'vitest'
import {
  computeFlowLayout,
  computeFlowLayoutStructure,
  computeFlowLayoutWithStructure,
} from './flowAutoLayout'
import { graphProblems } from './flowDiagnostics'
import { getFlowEdgeIndex } from './flowEdgeIndex'
import { cubicBezierPath } from './flowGeometry'
import {
  addNode,
  createEmptyFlowGraph,
  isStructurallySameFlowGraph,
  setNodePosition,
  tidyFlowLayout,
  updateNode,
} from './flowGraphMutations'
import {
  flowPositionsSignature,
  serializeFlowGraph,
  withFlowPositions,
} from './flowSerialization'
import type { FlowEdge } from './flowTypes'

describe('getFlowEdgeIndex', () => {
  it('caches adjacency maps by edge array identity and rebuilds if mutated in place', () => {
    const edges: FlowEdge[] = [
      {
        id: 'e1',
        kind: 'bool',
        fromNodeId: 'n1',
        fromPortId: 'out',
        toNodeId: 'n2',
        toPortId: 'gate',
      },
      {
        id: 'e2',
        kind: 'data',
        fromNodeId: 'n3',
        fromPortId: 'out',
        toNodeId: 'n2',
        toPortId: 'left',
      },
    ]

    const first = getFlowEdgeIndex(edges)
    expect(getFlowEdgeIndex(edges)).toBe(first)
    expect(first.edgeById.get('e1')?.toNodeId).toBe('n2')
    expect(first.inBoolByNode.get('n2')?.map((e) => e.id)).toEqual(['e1'])
    expect(first.outBoolByNode.get('n1')?.map((e) => e.id)).toEqual(['e1'])
    expect(
      first.inDataByNodePort.get('n2')?.get('left')?.map((e) => e.id),
    ).toEqual(['e2'])

    edges.push({
      id: 'e3',
      kind: 'data',
      fromNodeId: 'n4',
      fromPortId: 'out',
      toNodeId: 'n2',
      toPortId: 'right',
    })

    const rebuilt = getFlowEdgeIndex(edges)
    expect(rebuilt).not.toBe(first)
    expect(rebuilt.edgeById.get('e3')?.fromNodeId).toBe('n4')
    expect(
      rebuilt.inDataByNodePort.get('n2')?.get('right')?.map((e) => e.id),
    ).toEqual(['e3'])
  })

  it('produces identical paths when excluding endpoint rects by reference vs pre-filtering', () => {
    const fromRect = { x: 40, y: 80, width: 264, height: 96 }
    const midObstacle = { x: 380, y: 60, width: 264, height: 120 }
    const farObstacle = { x: 1800, y: 1200, width: 264, height: 96 }
    const toRect = { x: 760, y: 80, width: 264, height: 96 }
    const from = { x: fromRect.x + fromRect.width, y: 128 }
    const to = { x: toRect.x, y: 128 }

    const prefiltered = cubicBezierPath(from, to, [midObstacle, farObstacle])
    const excluded = cubicBezierPath(
      from,
      to,
      [fromRect, midObstacle, farObstacle, toRect],
      undefined,
      [fromRect, toRect],
    )
    expect(excluded).toEqual(prefiltered)
  })

  it('treats position-only mutations and cloned graphs as structurally equal while detecting semantic edits', () => {
    let graph = createEmptyFlowGraph('struct-eq')
    const added = addNode(graph, 'condition', { afterNodeId: 'n1' })
    if (!added) throw new Error('expected added condition')
    graph = added.graph

    const moved = setNodePosition(graph, added.nodeId, { x: 640, y: 220 })
    expect(isStructurallySameFlowGraph(graph, moved)).toBe(true)

    const clonedMoved = structuredClone(moved)
    expect(isStructurallySameFlowGraph(graph, clonedMoved)).toBe(true)

    const tidied = tidyFlowLayout(moved)
    expect(isStructurallySameFlowGraph(graph, tidied)).toBe(true)

    const renamed = updateNode(moved, added.nodeId, (n) => ({
      ...n,
      label: 'Updated check',
    }))
    expect(isStructurallySameFlowGraph(moved, renamed)).toBe(false)

    const serialized = serializeFlowGraph(graph)
    const patched = withFlowPositions(serialized, moved)
    expect(patched?.nodes.find((n) => n.id === added.nodeId)?.pos).toEqual({
      x: 640,
      y: 220,
    })
    expect(flowPositionsSignature(graph)).not.toBe(
      flowPositionsSignature(moved),
    )

    const structure = computeFlowLayoutStructure(graph)
    const firstLayout = computeFlowLayoutWithStructure(structure, graph)
    const secondLayout = computeFlowLayoutWithStructure(
      structure,
      moved,
      firstLayout,
    )
    expect(secondLayout.nodes.n1).toBe(firstLayout.nodes.n1)
    expect(secondLayout.nodes[added.nodeId]).not.toBe(
      firstLayout.nodes[added.nodeId],
    )
    expect(secondLayout).toEqual(computeFlowLayout(moved))
  })

  it('reuses distant edge routes on single-node move and reroutes edges obstructed by the moved node', () => {
    let graph = createEmptyFlowGraph('route-cache')
    const cond = addNode(graph, 'condition', {
      afterNodeId: 'n1',
      pos: { x: 760, y: 40 },
    })
    if (!cond) throw new Error('expected condition')
    const blocker = addNode(cond.graph, 'set', {
      pos: { x: 1400, y: 800 },
    })
    if (!blocker) throw new Error('expected set node')
    graph = blocker.graph

    const structure = computeFlowLayoutStructure(graph)
    const initial = computeFlowLayoutWithStructure(structure, graph)
    const farMove = setNodePosition(graph, blocker.nodeId, { x: 1420, y: 820 })
    const afterFarMove = computeFlowLayoutWithStructure(
      structure,
      farMove,
      initial,
    )
    expect(afterFarMove.edges[0]).toBe(initial.edges[0])
    expect(afterFarMove).toEqual(computeFlowLayout(farMove))

    const obstructingMove = setNodePosition(farMove, blocker.nodeId, {
      x: 400,
      y: 40,
    })
    const afterObstruct = computeFlowLayoutWithStructure(
      structure,
      obstructingMove,
      afterFarMove,
    )
    expect(afterObstruct.edges[0]).not.toBe(afterFarMove.edges[0])
    expect(afterObstruct).toEqual(computeFlowLayout(obstructingMove))

    const probsA = graphProblems(obstructingMove)
    const probsB = graphProblems(obstructingMove)
    expect(probsB).toEqual(probsA)
    expect(probsB).not.toBe(probsA)
  })

  it('matches computeFlowLayout when freeing a detour lane or unblocking an alternate detour side', () => {
    let graph = createEmptyFlowGraph('detour-lane-free')
    graph = setNodePosition(graph, 'n1', { x: 40, y: 120 })
    const cond1 = addNode(graph, 'condition', {
      afterNodeId: 'n1',
      pos: { x: 800, y: 120 },
    })
    if (!cond1) throw new Error('expected cond1')
    const cond2 = addNode(cond1.graph, 'condition', {
      afterNodeId: 'n1',
      pos: { x: 800, y: 140 },
    })
    if (!cond2) throw new Error('expected cond2')
    const blocker = addNode(cond2.graph, 'set', {
      pos: { x: 420, y: 120 },
    })
    if (!blocker) throw new Error('expected blocker')
    graph = blocker.graph

    const structure = computeFlowLayoutStructure(graph)
    const initial = computeFlowLayoutWithStructure(structure, graph)
    expect(initial).toEqual(computeFlowLayout(graph))

    const freedLane = setNodePosition(graph, cond1.nodeId, { x: 800, y: 520 })
    const afterFreedLane = computeFlowLayoutWithStructure(
      structure,
      freedLane,
      initial,
    )
    expect(afterFreedLane).toEqual(computeFlowLayout(freedLane))

    const topBlocker = addNode(graph, 'set', {
      pos: { x: 420, y: 0 },
    })
    if (!topBlocker) throw new Error('expected topBlocker')
    const sideGraph = setNodePosition(topBlocker.graph, 'n1', { x: 40, y: 140 })
    const sideGraph2 = setNodePosition(sideGraph, cond1.nodeId, {
      x: 800,
      y: 140,
    })
    const sideGraph3 = setNodePosition(sideGraph2, cond2.nodeId, {
      x: 800,
      y: 520,
    })
    const sideGraph4 = setNodePosition(sideGraph3, blocker.nodeId, {
      x: 420,
      y: 120,
    })

    const sideStructure = computeFlowLayoutStructure(sideGraph4)
    const blockedSide = computeFlowLayoutWithStructure(
      sideStructure,
      sideGraph4,
    )
    expect(blockedSide).toEqual(computeFlowLayout(sideGraph4))

    const unblockedSideGraph = setNodePosition(
      sideGraph4,
      topBlocker.nodeId,
      { x: 1600, y: 1000 },
    )
    const afterUnblock = computeFlowLayoutWithStructure(
      sideStructure,
      unblockedSideGraph,
      blockedSide,
    )
    expect(afterUnblock).toEqual(computeFlowLayout(unblockedSideGraph))
  })
})
