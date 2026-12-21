import { describe, expect, it } from 'vitest'
import { getFlowEdgeIndex } from './flowEdgeIndex'
import { cubicBezierPath } from './flowGeometry'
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
})
