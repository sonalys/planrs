import { describe, expect, it, vi } from 'vitest'
import {
  createEmptyFlowGraph,
  type FlowGraph,
} from '@/lib/models/automations/flowGraph'
import { createFlowUndoHistory } from './flowUndoHistory.svelte'

function withName(graph: FlowGraph, name: string): FlowGraph {
  return { ...graph, name }
}

describe('createFlowUndoHistory', () => {
  it('coalesces rapid commits with the same coalesceKey within the window into one undo snapshot', () => {
    let graph = withName(createEmptyFlowGraph('g1'), 'v0')
    let clock = 1_000
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone')

    try {
      const history = createFlowUndoHistory({
        getGraph: () => graph,
        setGraph: (next) => {
          graph = next
        },
        canEdit: () => true,
        now: () => clock,
      })

      cloneSpy.mockClear()
      history.commit(withName(graph, 'v1'), { coalesceKey: 'update-node:n1' })
      const clonesAfterFirst = cloneSpy.mock.calls.length
      clock += 100
      history.commit(withName(graph, 'v2'), { coalesceKey: 'update-node:n1' })
      clock += 150
      history.commit(withName(graph, 'v3'), { coalesceKey: 'update-node:n1' })
      const clonesAfterCoalesced = cloneSpy.mock.calls.length

      expect(graph.name).toBe('v3')
      expect(clonesAfterFirst).toBeGreaterThan(0)
      expect(clonesAfterCoalesced).toBe(clonesAfterFirst)

      history.undo()
      expect(graph.name).toBe('v0')
      expect(history.canUndo).toBe(false)

      history.redo()
      expect(graph.name).toBe('v3')
    } finally {
      cloneSpy.mockRestore()
    }
  })

  it('starts a new undo entry after the coalesce window expires or when coalesceKey changes', () => {
    let graph = withName(createEmptyFlowGraph('g2'), 'v0')
    let clock = 1_000

    const history = createFlowUndoHistory({
      getGraph: () => graph,
      setGraph: (next) => {
        graph = next
      },
      canEdit: () => true,
      now: () => clock,
    })

    history.commit(withName(graph, 'v1'), { coalesceKey: 'update-node:n1' })
    clock += 600
    history.commit(withName(graph, 'v2'), { coalesceKey: 'update-node:n1' })
    clock += 50
    history.commit(withName(graph, 'v3'), { coalesceKey: 'update-node:n2' })
    clock += 50
    history.commit(withName(graph, 'v4'))

    expect(graph.name).toBe('v4')
    history.undo()
    expect(graph.name).toBe('v3')
    history.undo()
    expect(graph.name).toBe('v2')
    history.undo()
    expect(graph.name).toBe('v1')
    history.undo()
    expect(graph.name).toBe('v0')
  })
})
