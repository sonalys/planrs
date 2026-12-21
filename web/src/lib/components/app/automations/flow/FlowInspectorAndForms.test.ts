import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import {
  addNode,
  connectPorts,
  createEmptyFlowGraph,
  type MapListNode,
  type TransformNode,
  type TriggerNode,
  type ValueSourceNode,
} from '@/lib/models/automations/flowGraph'
import { computeFlowLayout } from '@/lib/models/automations/flowLayout'
import ScheduleField from '@/lib/components/app/automations/ScheduleField.svelte'
import FlowInspector from './FlowInspector.svelte'
import FlowNodePalette, { buildPaletteOptions } from './FlowNodePalette.svelte'
import FlowObjectFieldsEditor from './FlowObjectFieldsEditor.svelte'
import TransformListForm from './TransformListForm.svelte'
import TransformMathForm from './TransformMathForm.svelte'
import TransformObjectForm from './TransformObjectForm.svelte'
import TriggerNodeForm from './TriggerNodeForm.svelte'
import ValueSourceNodeForm from './ValueSourceNodeForm.svelte'

const EMPTY_VALUES: ExpressionValues = {
  values: [],
  columns: [],
  variables: [],
}

describe('Wave 2A automation UI fixes', () => {
  it('sets aria-invalid on schedule inputs and clears stale preview immediately on mode/timezone changes and stale async replies', async () => {
    vi.useFakeTimers()
    try {
      const resolvers: Array<(res: { next: string[] }) => void> = []
      const preview = vi.fn(
        () =>
          new Promise<{ next: string[] }>((resolve) => {
            resolvers.push(resolve)
          }),
      )
      const { rerender } = render(ScheduleField, {
        schedule: {
          kind: 'schedule',
          mode: 'cron',
          cron: '*/15 * * * *',
          time_zone: 'UTC',
        },
        index: 0,
        invalid: false,
        preview,
        onchange: vi.fn(),
      })

      await vi.advanceTimersByTimeAsync(300)
      expect(preview).toHaveBeenCalledTimes(1)
      resolvers[0]?.({ next: ['2026-12-01T09:15:00.000Z'] })
      await vi.advanceTimersByTimeAsync(0)
      expect(screen.getByRole('list', { name: /Next runs/ })).toBeInTheDocument()

      await rerender({
        schedule: {
          kind: 'schedule',
          mode: 'cron',
          cron: 'bad cron',
          time_zone: 'UTC',
        },
        index: 0,
        invalid: true,
        describedby: 'sched-err',
        preview,
        onchange: vi.fn(),
      })
      const cronInput = screen.getByRole('textbox', { name: 'When 1: pattern' })
      expect(cronInput).toHaveAttribute('aria-invalid', 'true')
      expect(cronInput.getAttribute('aria-describedby')).toContain('sched-err')
      expect(screen.queryByRole('list', { name: /Next runs/ })).toBeNull()

      await rerender({
        schedule: {
          kind: 'schedule',
          mode: 'daily',
          time: '09:00',
          time_zone: 'Europe/Berlin',
        },
        index: 0,
        invalid: false,
        preview,
        onchange: vi.fn(),
      })
      expect(screen.queryByRole('list', { name: /Next runs/ })).toBeNull()
      await vi.advanceTimersByTimeAsync(300)
      expect(preview).toHaveBeenCalledTimes(2)
      await rerender({
        schedule: {
          kind: 'schedule',
          mode: 'daily',
          time: '10:00',
          time_zone: 'America/New_York',
        },
        index: 0,
        invalid: false,
        preview,
        onchange: vi.fn(),
      })
      await vi.advanceTimersByTimeAsync(300)
      expect(preview).toHaveBeenCalledTimes(3)
      resolvers[1]?.({ next: ['2026-12-01T08:00:00.000Z'] })
      await vi.advanceTimersByTimeAsync(0)
      expect(screen.queryByRole('list', { name: /Next runs/ })).toBeNull()
      resolvers[2]?.({ next: ['2026-12-02T15:00:00.000Z'] })
      await vi.advanceTimersByTimeAsync(0)
      expect(screen.getByRole('list', { name: /Next runs/ })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('wires invalid and describedby from TriggerNodeForm into ScheduleField', () => {
    const graph = createEmptyFlowGraph('rules')
    const triggerNode: TriggerNode = {
      id: 't1',
      category: 'trigger',
      pos: { x: 0, y: 0 },
      kind: 'trigger',
      events: [
        {
          kind: 'schedule',
          schedule: {
            kind: 'schedule',
            mode: 'cron',
            cron: 'bad',
            time_zone: 'UTC',
          },
        },
      ],
    }
    graph.nodes.t1 = triggerNode
    render(TriggerNodeForm, {
      node: triggerNode,
      graph,
      values: EMPTY_VALUES,
      hasPluginCall: false,
      problems: [{ part: 'trigger', index: 0, message: 'Invalid cron' }],
      describedby: 'trig-problems',
      onchange: vi.fn(),
    })

    const cronInput = screen.getByRole('textbox', { name: 'When 1: pattern' })
    expect(cronInput).toHaveAttribute('aria-invalid', 'true')
    expect(cronInput.getAttribute('aria-describedby')).toContain('trig-problems')
  })

  it('keeps recovery controls for orphaned TransformObjectForm rows and confirms Checklist shape overwrite', async () => {
    const graph = createEmptyFlowGraph('rules')
    const node: TransformNode = {
      id: 'tx1',
      category: 'transform',
      pos: { x: 0, y: 0 },
      kind: 'transform',
      config: {
        kind: 'object_transform',
        source: null,
        itemName: 'entry',
        mode: 'object',
        fields: [
          {
            id: 'f1',
            key: 'title',
            fromField: 'legacy_field',
            value: { kind: 'empty' },
          },
        ],
      },
    }
    graph.nodes.tx1 = node
    const onchange = vi.fn()
    render(TransformObjectForm, {
      node,
      config: node.config as Extract<TransformNode['config'], { kind: 'object_transform' }>,
      graph,
      values: EMPTY_VALUES,
      catalog: null,
      onchange,
    })

    expect(screen.getByRole('combobox', { name: 'Value source' })).toBeInTheDocument()
    await fireEvent.click(screen.getByRole('button', { name: 'Reset source' }))
    expect(onchange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        fields: [
          expect.objectContaining({
            id: 'f1',
            fromField: undefined,
            fromColumn: undefined,
          }),
        ],
      }),
    )

    onchange.mockClear()
    await fireEvent.click(screen.getByRole('button', { name: 'Checklist shape' }))
    expect(onchange).not.toHaveBeenCalled()
    const dialog = screen.getByRole('dialog', {
      name: 'Replace fields with checklist shape?',
    })
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Replace fields' }))
    expect(onchange).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: [
          expect.objectContaining({ key: 'label' }),
          expect.objectContaining({ key: 'checked' }),
        ],
      }),
    )
  })

  it('filters TransformMathForm operations when left input resolves to duration', () => {
    let graph = createEmptyFlowGraph('rules')
    const dateCalc: TransformNode = {
      id: 'dc1',
      category: 'transform',
      pos: { x: 0, y: 0 },
      kind: 'transform',
      config: {
        kind: 'date_calc',
        op: 'since_now',
        base: { kind: 'empty' },
      },
      outputType: { type: 'duration' },
    }
    graph.nodes.dc1 = dateCalc
    const mathRes = addNode(graph, 'math', {
      transformConfig: {
        kind: 'math',
        op: 'abs',
        left: { kind: 'empty' },
        right: { kind: 'empty' },
      },
    })
    if (!mathRes) throw new Error('expected math node')
    graph = mathRes.graph
    graph = connectPorts(
      graph,
      'dc1',
      'out',
      mathRes.nodeId,
      'left',
      EMPTY_VALUES,
      null,
    )
    const mathNode = graph.nodes[mathRes.nodeId] as TransformNode

    render(TransformMathForm, {
      nodeId: mathNode.id,
      config: mathNode.config as Extract<TransformNode['config'], { kind: 'math' }>,
      graph,
      values: EMPTY_VALUES,
      catalog: null,
      onchange: vi.fn(),
    })

    const opSelect = screen.getByRole('combobox', { name: 'Math operation' })
    const options = within(opSelect)
      .getAllByRole('option')
      .map((opt) => (opt as HTMLOptionElement).value)
    expect(options).toEqual(['abs'])
  })

  it('avoids turning empty TransformListForm numeric param into zero and disambiguates palette entries', async () => {
    const graph = createEmptyFlowGraph('rules')
    const numListValues: ExpressionValues = {
      values: [
        {
          node: 'value',
          attrs: { doc: 'd1', property: 'nums' },
          name: 'Scores',
          path: ['Properties'],
          type: 'list<integer>',
          key: 'scores',
        },
      ],
      columns: [],
      variables: [
        {
          key: 'scores',
          label: 'Scores',
          description: '',
          path: ['Properties'],
          name: 'Scores',
          handle: {
            kind: 'property',
            name: 'Scores',
            type: 'list',
            item_type: 'integer',
            source: { kind: 'property', label: 'Scores' },
          },
        },
      ],
    }
    const aggNode: TransformNode = {
      id: 'agg1',
      category: 'transform',
      pos: { x: 0, y: 0 },
      kind: 'transform',
      config: {
        kind: 'column_aggregate',
        source: { kind: 'page_value', attrs: { doc: 'd1', property: 'nums' } },
        op: 'percentile',
        param: 90,
      },
    }
    graph.nodes.agg1 = aggNode
    const onchange = vi.fn()
    render(TransformListForm, {
      node: aggNode,
      config: aggNode.config as Extract<TransformNode['config'], { kind: 'column_aggregate' }>,
      graph,
      values: numListValues,
      catalog: null,
      onchange,
    })

    const paramInput = screen.getByLabelText('Percentile')
    expect(paramInput).toHaveAttribute('min', '0')
    expect(paramInput).toHaveAttribute('max', '100')
    await fireEvent.input(paramInput, { target: { value: '' } })
    expect(onchange).toHaveBeenLastCalledWith(
      expect.objectContaining({ param: undefined }),
    )

    const dupValues: ExpressionValues = {
      values: [
        {
          node: 'value',
          attrs: { doc: 'd1', block: 't1', column: 'c1' },
          name: 'Status',
          path: ['Table: Tasks'],
          type: 'string',
          key: 'v1',
        },
        {
          node: 'value',
          attrs: { doc: 'd1', block: 't2', column: 'c2' },
          name: 'Status',
          path: ['Table: Projects'],
          type: 'string',
          key: 'v2',
        },
      ],
      columns: [],
      variables: [
        {
          key: 'v1',
          label: 'Status',
          description: '',
          path: ['Table: Tasks'],
          name: 'Status',
          handle: {
            kind: 'property',
            name: 'Status',
            type: 'string',
            source: { kind: 'property', label: 'Status' },
          },
        },
        {
          key: 'v2',
          label: 'Status',
          description: '',
          path: ['Table: Projects'],
          name: 'Status',
          handle: {
            kind: 'property',
            name: 'Status',
            type: 'string',
            source: { kind: 'property', label: 'Status' },
          },
        },
      ],
    }
    const opts = buildPaletteOptions(graph, {
      values: dupValues,
      catalog: null,
    })
    const aggOpt = opts.find((o) => o.id === 'column_aggregate')
    expect(aggOpt?.description).toContain('based on column type')
    const writeOpts = opts.filter((o) => o.id.startsWith('write-ref:'))
    expect(writeOpts.map((o) => o.title).sort()).toEqual([
      'Write #Status (Table: Projects)',
      'Write #Status (Table: Tasks)',
    ])
  })

  it('traps Tab focus inside narrow FlowInspector dialog, keeps inspector open on toolbar clicks, and focuses offending control from problem button', async () => {
    const origMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('max-width: 639px'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
    try {
      const graph = createEmptyFlowGraph('rules')
      const triggerNode: TriggerNode = {
        id: 't1',
        category: 'trigger',
        pos: { x: 0, y: 0 },
        kind: 'trigger',
        events: [
          {
            kind: 'schedule',
            schedule: {
              kind: 'schedule',
              mode: 'cron',
              cron: 'bad',
              time_zone: 'UTC',
            },
          },
        ],
      }
      graph.nodes.t1 = triggerNode
      const onclose = vi.fn()
      render(FlowInspector, {
        node: triggerNode,
        graph,
        values: EMPTY_VALUES,
        catalog: null,
        problems: [{ part: 'trigger', index: 0, message: 'Invalid cron pattern' }],
        canEdit: true,
        onupdate: vi.fn(),
        onremove: vi.fn(),
        onmoveaction: vi.fn(),
        onrebindvalue: vi.fn(),
        onsetgateop: vi.fn(),
        ondisconnectedge: vi.fn(),
        onaddconditiontogate: vi.fn(),
        onsplittrigger: vi.fn(),
        onselectnode: vi.fn(),
        onclose,
      })

      const dialog = screen.getByRole('dialog', { name: 'Inspector: Trigger' })
      const problemBtn = within(dialog).getByRole('button', {
        name: 'Invalid cron pattern',
      })
      await fireEvent.click(problemBtn)
      const cronInput = within(dialog).getByRole('textbox', {
        name: 'When 1: pattern',
      })
      expect(document.activeElement).toBe(cronInput)
      expect(cronInput).toHaveAttribute('aria-invalid', 'true')

      const closeBtn = within(dialog).getByRole('button', {
        name: 'Close inspector',
      })
      closeBtn.focus()
      await fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
      expect(dialog.contains(document.activeElement)).toBe(true)
    } finally {
      window.matchMedia = origMatchMedia
    }

    const toolbarHost = document.createElement('div')
    toolbarHost.className = 'flow-toolbar'
    const zoomBtn = document.createElement('button')
    toolbarHost.appendChild(zoomBtn)
    document.body.appendChild(toolbarHost)
    const edgeActionsHost = document.createElement('div')
    edgeActionsHost.className = 'flow-edge-actions visible'
    const edgeInsertBtn = document.createElement('button')
    edgeActionsHost.appendChild(edgeInsertBtn)
    document.body.appendChild(edgeActionsHost)
    const workspace = document.createElement('div')
    workspace.className = 'flow-workspace'
    document.body.appendChild(workspace)
    try {
      const graph = createEmptyFlowGraph('rules')
      const triggerNode: TriggerNode = {
        id: 't2',
        category: 'trigger',
        pos: { x: 0, y: 0 },
        kind: 'trigger',
        events: [],
      }
      graph.nodes.t2 = triggerNode
      const onclose = vi.fn()
      render(FlowInspector, {
        getWorkspace: () => workspace,
        node: triggerNode,
        graph,
        values: EMPTY_VALUES,
        catalog: null,
        problems: [],
        canEdit: true,
        onupdate: vi.fn(),
        onremove: vi.fn(),
        onmoveaction: vi.fn(),
        onrebindvalue: vi.fn(),
        onsetgateop: vi.fn(),
        ondisconnectedge: vi.fn(),
        onaddconditiontogate: vi.fn(),
        onsplittrigger: vi.fn(),
        onselectnode: vi.fn(),
        onclose,
      })

      await fireEvent.pointerDown(zoomBtn)
      expect(onclose).not.toHaveBeenCalled()

      await fireEvent.pointerDown(edgeInsertBtn, { pointerType: 'touch' })
      edgeInsertBtn.focus()
      await Promise.resolve()
      expect(onclose).not.toHaveBeenCalled()
    } finally {
      toolbarHost.remove()
      edgeActionsHost.remove()
      workspace.remove()
    }
  })

  it('keeps input focus while typing in narrow FlowInspector, avoids stealing focus on narrow-to-wide resize, and restores opener on real close', async () => {
    const origMatchMedia = window.matchMedia
    let matchesNarrow = true
    const listeners = new Set<(event: MediaQueryListEvent) => void>()
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      get matches() {
        return query.includes('max-width: 639px') ? matchesNarrow : false
      },
      media: query,
      onchange: null,
      addEventListener: (_: string, cb: (event: MediaQueryListEvent) => void) => {
        if (query.includes('max-width: 639px')) listeners.add(cb)
      },
      removeEventListener: (_: string, cb: (event: MediaQueryListEvent) => void) => {
        listeners.delete(cb)
      },
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
    const openerBtn = document.createElement('button')
    openerBtn.textContent = 'Open node'
    document.body.appendChild(openerBtn)
    openerBtn.focus()
    try {
      const makeTriggerNode = (cron: string): TriggerNode => ({
        id: 't1',
        category: 'trigger',
        pos: { x: 0, y: 0 },
        kind: 'trigger',
        events: [
          {
            kind: 'schedule',
            schedule: {
              kind: 'schedule',
              mode: 'cron',
              cron,
              time_zone: 'UTC',
            },
          },
        ],
      })
      const graph = createEmptyFlowGraph('rules')
      const initialNode = makeTriggerNode('0 9 * * *')
      graph.nodes.t1 = initialNode
      const baseProps = {
        graph,
        values: EMPTY_VALUES,
        catalog: null,
        problems: [],
        canEdit: true,
        onupdate: vi.fn(),
        onremove: vi.fn(),
        onmoveaction: vi.fn(),
        onrebindvalue: vi.fn(),
        onsetgateop: vi.fn(),
        ondisconnectedge: vi.fn(),
        onaddconditiontogate: vi.fn(),
        onsplittrigger: vi.fn(),
        onselectnode: vi.fn(),
        onclose: vi.fn(),
      }
      const { rerender } = render(FlowInspector, {
        ...baseProps,
        node: initialNode,
      })

      const cronInput = screen.getByRole('textbox', { name: 'When 1: pattern' })
      cronInput.focus()
      expect(document.activeElement).toBe(cronInput)

      const updatedNode = makeTriggerNode('0 10 * * *')
      graph.nodes.t1 = updatedNode
      await rerender({ ...baseProps, node: updatedNode })
      expect(document.activeElement).toBe(cronInput)

      matchesNarrow = false
      for (const cb of listeners) {
        cb({ matches: false } as MediaQueryListEvent)
      }
      await vi.waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull()
      })
      expect(document.activeElement).toBe(cronInput)

      matchesNarrow = true
      for (const cb of listeners) {
        cb({ matches: true } as MediaQueryListEvent)
      }
      await vi.waitFor(() => {
        expect(screen.getByRole('dialog')).toBeInTheDocument()
      })
      await rerender({ ...baseProps, node: null })
      expect(document.activeElement).not.toBe(openerBtn)

      openerBtn.focus()
      expect(document.activeElement).toBe(openerBtn)
      await rerender({ ...baseProps, node: updatedNode })
      const reopenedInput = screen.getByRole('textbox', { name: 'When 1: pattern' })
      reopenedInput.focus()
      expect(document.activeElement).toBe(reopenedInput)
      await rerender({ ...baseProps, node: null })
      expect(document.activeElement).toBe(openerBtn)
    } finally {
      openerBtn.remove()
      window.matchMedia = origMatchMedia
    }
  })

  it('handles Shift+Tab from asideEl, skips disabled fieldset controls, includes aria-disabled buttons, and yields to open popovers', async () => {
    const origMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('max-width: 639px'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
    try {
      const graph = createEmptyFlowGraph('rules')
      const triggerNode: TriggerNode = {
        id: 't1',
        category: 'trigger',
        pos: { x: 0, y: 0 },
        kind: 'trigger',
        events: [
          {
            kind: 'schedule',
            schedule: {
              kind: 'schedule',
              mode: 'cron',
              cron: '0 9 * * *',
              time_zone: 'UTC',
            },
          },
        ],
      }
      graph.nodes.t1 = triggerNode
      const onclose = vi.fn()
      const { unmount } = render(FlowInspector, {
        node: triggerNode,
        graph,
        values: EMPTY_VALUES,
        catalog: null,
        problems: [],
        canEdit: false,
        onupdate: vi.fn(),
        onremove: vi.fn(),
        onmoveaction: vi.fn(),
        onrebindvalue: vi.fn(),
        onsetgateop: vi.fn(),
        ondisconnectedge: vi.fn(),
        onaddconditiontogate: vi.fn(),
        onsplittrigger: vi.fn(),
        onselectnode: vi.fn(),
        onclose,
      })

      const dialog = screen.getByRole('dialog', { name: 'Inspector: Trigger' })
      const closeBtn = within(dialog).getByRole('button', {
        name: 'Close inspector',
      })
      dialog.focus()
      await fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
      expect(document.activeElement).toBe(closeBtn)

      const popover = document.createElement('div')
      popover.setAttribute('popover', 'auto')
      popover.classList.add(':popover-open')
      popover.style.display = 'block'
      const popBtn = document.createElement('button')
      popBtn.textContent = 'Popover action'
      popover.appendChild(popBtn)
      document.body.appendChild(popover)
      try {
        popBtn.focus()
        expect(document.activeElement).toBe(popBtn)
        await fireEvent.keyDown(document, { key: 'Escape' })
        expect(onclose).not.toHaveBeenCalled()
        await fireEvent.keyDown(document, { key: 'Tab' })
        expect(document.activeElement).toBe(popBtn)
      } finally {
        popover.remove()
      }
      unmount()

      const mapGraph = createEmptyFlowGraph('rules')
      const mapNode: MapListNode = {
        id: 'm1',
        category: 'transform',
        pos: { x: 0, y: 0 },
        kind: 'map_list',
        list: { kind: 'empty' },
        itemName: 'item',
        passInputs: [],
        bodyNodeIds: [],
      }
      mapGraph.nodes.m1 = mapNode
      render(FlowInspector, {
        node: mapNode,
        graph: mapGraph,
        values: EMPTY_VALUES,
        catalog: null,
        problems: [],
        canEdit: false,
        onopenmap: vi.fn(),
        onupdate: vi.fn(),
        onremove: vi.fn(),
        onmoveaction: vi.fn(),
        onrebindvalue: vi.fn(),
        onsetgateop: vi.fn(),
        ondisconnectedge: vi.fn(),
        onaddconditiontogate: vi.fn(),
        onsplittrigger: vi.fn(),
        onselectnode: vi.fn(),
        onclose: vi.fn(),
      })

      const mapDialog = screen.getByRole('dialog', { name: 'Inspector: Map List' })
      const openCanvasBtn = within(mapDialog).getByRole('button', {
        name: 'Open Map Canvas',
      })
      expect(openCanvasBtn).toHaveAttribute('aria-disabled', 'true')
      const mapCloseBtn = within(mapDialog).getByRole('button', {
        name: 'Close inspector',
      })
      mapDialog.focus()
      await fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
      expect(document.activeElement).toBe(openCanvasBtn)
      await fireEvent.keyDown(document, { key: 'Tab' })
      expect(document.activeElement).toBe(mapCloseBtn)
    } finally {
      window.matchMedia = origMatchMedia
    }
  })

  it('shows disconnected option for fromField $self in TransformObjectForm when source is disconnected', () => {
    const graph = createEmptyFlowGraph('rules')
    const node: TransformNode = {
      id: 'tx-self',
      category: 'transform',
      pos: { x: 0, y: 0 },
      kind: 'transform',
      config: {
        kind: 'object_transform',
        source: null,
        itemName: 'entry',
        mode: 'object',
        fields: [
          {
            id: 'f1',
            key: 'whole',
            fromField: '$self',
            value: { kind: 'empty' },
          },
        ],
      },
    }
    graph.nodes['tx-self'] = node
    render(TransformObjectForm, {
      node,
      config: node.config as Extract<TransformNode['config'], { kind: 'object_transform' }>,
      graph,
      values: EMPTY_VALUES,
      catalog: null,
      onchange: vi.fn(),
    })

    const select = screen.getByRole('combobox', {
      name: 'Value source',
    }) as HTMLSelectElement
    expect(select.value).toBe('fld:$self')
    expect(
      within(select).getByRole('option', { name: 'Whole input (disconnected)' }),
    ).toBeInTheDocument()
  })

  it('keeps incompatible saved TransformMathForm op visible on duration input and repairs it on selecting abs', async () => {
    let graph = createEmptyFlowGraph('rules')
    const dateCalc: TransformNode = {
      id: 'dc2',
      category: 'transform',
      pos: { x: 0, y: 0 },
      kind: 'transform',
      config: {
        kind: 'date_calc',
        op: 'since_now',
        base: { kind: 'empty' },
      },
      outputType: { type: 'duration' },
    }
    graph.nodes.dc2 = dateCalc
    const mathRes = addNode(graph, 'math', {
      transformConfig: {
        kind: 'math',
        op: 'add',
        left: { kind: 'empty' },
        right: { kind: 'empty' },
      },
    })
    if (!mathRes) throw new Error('expected math node')
    graph = {
      ...mathRes.graph,
      edges: [
        ...mathRes.graph.edges,
        {
          id: 'e-dur-add',
          kind: 'data',
          fromNodeId: 'dc2',
          fromPortId: 'out',
          toNodeId: mathRes.nodeId,
          toPortId: 'left',
        },
      ],
    }
    const mathNode = graph.nodes[mathRes.nodeId] as TransformNode
    const onchange = vi.fn()

    render(TransformMathForm, {
      nodeId: mathNode.id,
      config: mathNode.config as Extract<TransformNode['config'], { kind: 'math' }>,
      graph,
      values: EMPTY_VALUES,
      catalog: null,
      onchange,
    })

    const opSelect = screen.getByRole('combobox', {
      name: 'Math operation',
    }) as HTMLSelectElement
    expect(opSelect.value).toBe('add')
    expect(
      within(opSelect).getByRole('option', {
        name: 'Add (+) (incompatible with duration)',
      }),
    ).toBeInTheDocument()
    expect(screen.getByText('Right number')).toBeInTheDocument()

    await fireEvent.change(opSelect, { target: { value: 'abs' } })
    expect(onchange).toHaveBeenCalledWith(expect.objectContaining({ op: 'abs' }))
  })

  it('rejects out-of-range and fractional TransformListForm params, filters TriggerNodeForm non-schedule problems, and disambiguates same-table palette columns by suffix', async () => {
    const graph = createEmptyFlowGraph('rules')
    const numListValues: ExpressionValues = {
      values: [
        {
          node: 'value',
          attrs: { doc: 'd1', property: 'nums' },
          name: 'Scores',
          path: ['Properties'],
          type: 'list<string>',
          key: 'scores',
        },
      ],
      columns: [],
      variables: [
        {
          key: 'scores',
          label: 'Scores',
          description: '',
          path: ['Properties'],
          name: 'Scores',
          handle: {
            kind: 'property',
            name: 'Scores',
            type: 'list',
            item_type: 'string',
            source: { kind: 'property', label: 'Scores' },
          },
        },
      ],
    }
    const takeNode: TransformNode = {
      id: 'agg-take',
      category: 'transform',
      pos: { x: 0, y: 0 },
      kind: 'transform',
      config: {
        kind: 'column_aggregate',
        source: { kind: 'page_value', attrs: { doc: 'd1', property: 'nums' } },
        op: 'take',
        param: 5,
      },
    }
    graph.nodes['agg-take'] = takeNode
    const onchange = vi.fn()
    const { unmount } = render(TransformListForm, {
      node: takeNode,
      config: takeNode.config as Extract<TransformNode['config'], { kind: 'column_aggregate' }>,
      graph,
      values: numListValues,
      catalog: null,
      onchange,
    })

    const countInput = screen.getByLabelText('Count')
    await fireEvent.input(countInput, { target: { value: '2.5' } })
    expect(onchange).not.toHaveBeenCalled()
    expect(countInput).toHaveAttribute('aria-invalid', 'true')
    await fireEvent.input(countInput, { target: { value: '-1' } })
    expect(onchange).not.toHaveBeenCalled()
    expect(countInput).toHaveAttribute('aria-invalid', 'true')
    await fireEvent.input(countInput, { target: { value: '3' } })
    expect(onchange).toHaveBeenCalledWith(expect.objectContaining({ param: 3 }))
    expect(countInput).not.toHaveAttribute('aria-invalid')
    unmount()

    const pctNode: TransformNode = {
      id: 'agg-pct',
      category: 'transform',
      pos: { x: 0, y: 0 },
      kind: 'transform',
      config: {
        kind: 'column_aggregate',
        source: { kind: 'page_value', attrs: { doc: 'd1', property: 'nums' } },
        op: 'percentile',
        param: 90,
      },
    }
    const floatListValues: ExpressionValues = {
      ...numListValues,
      values: [{ ...numListValues.values[0], type: 'list<float>' }],
      variables: [
        {
          ...numListValues.variables[0],
          handle: {
            kind: 'property',
            name: 'Scores',
            type: 'list',
            item_type: 'float',
            source: { kind: 'property', label: 'Scores' },
          },
        },
      ],
    }
    graph.nodes['agg-pct'] = pctNode
    onchange.mockClear()
    const pctView = render(TransformListForm, {
      node: pctNode,
      config: pctNode.config as Extract<TransformNode['config'], { kind: 'column_aggregate' }>,
      graph,
      values: floatListValues,
      catalog: null,
      onchange,
    })
    const pctInput = screen.getByLabelText('Percentile')
    await fireEvent.input(pctInput, { target: { value: '150' } })
    expect(onchange).not.toHaveBeenCalled()
    expect(pctInput).toHaveAttribute('aria-invalid', 'true')
    pctView.unmount()

    const triggerNode: TriggerNode = {
      id: 't-ok',
      category: 'trigger',
      pos: { x: 0, y: 0 },
      kind: 'trigger',
      events: [
        {
          kind: 'schedule',
          schedule: {
            kind: 'schedule',
            mode: 'cron',
            cron: '0 9 * * *',
            time_zone: 'UTC',
          },
        },
      ],
    }
    graph.nodes['t-ok'] = triggerNode
    const trigView = render(TriggerNodeForm, {
      node: triggerNode,
      graph,
      values: EMPTY_VALUES,
      hasPluginCall: false,
      problems: [{ part: 'definition', message: 'Connect this trigger to an action' }],
      describedby: 'trig-problems',
      onchange: vi.fn(),
    })
    const cronInput = screen.getByRole('textbox', { name: 'When 1: pattern' })
    expect(cronInput).toHaveAttribute('aria-invalid', 'false')
    trigView.unmount()

    const sameTableValues: ExpressionValues = {
      values: [
        {
          node: 'value',
          attrs: {
            doc: 'd1',
            block: '0190a000-0000-7000-8000-00000000t001',
            column: '0190a000-0000-7000-8000-00000000aaa1',
          },
          name: 'Status',
          path: ['Table: Tasks'],
          type: 'string',
          key: 'v1',
        },
        {
          node: 'value',
          attrs: {
            doc: 'd1',
            block: '0190a000-0000-7000-8000-00000000t001',
            column: '0190a000-0000-7000-8000-00000000bbb2',
          },
          name: 'Status',
          path: ['Table: Tasks'],
          type: 'string',
          key: 'v2',
        },
      ],
      columns: [],
      variables: [
        {
          key: 'v1',
          label: 'Status',
          description: '',
          path: ['Table: Tasks'],
          name: 'Status',
          handle: {
            kind: 'property',
            name: 'Status',
            type: 'string',
            source: { kind: 'property', label: 'Status' },
          },
        },
        {
          key: 'v2',
          label: 'Status',
          description: '',
          path: ['Table: Tasks'],
          name: 'Status',
          handle: {
            kind: 'property',
            name: 'Status',
            type: 'string',
            source: { kind: 'property', label: 'Status' },
          },
        },
      ],
    }
    const opts = buildPaletteOptions(graph, {
      values: sameTableValues,
      catalog: null,
    })
    const writeOpts = opts.filter((o) => o.id.startsWith('write-ref:'))
    expect(writeOpts.map((o) => o.title).sort()).toEqual([
      'Write #Status (Table: Tasks · 00aaa1)',
      'Write #Status (Table: Tasks · 00bbb2)',
    ])

    render(FlowNodePalette, {
      open: true,
      options: writeOpts,
      anchorRect: null,
      onselect: vi.fn(),
      onclose: vi.fn(),
    })
    expect(
      screen.getByTitle('Write #Status (Table: Tasks · 00aaa1)'),
    ).toBeInTheDocument()
  })

  it('preserves fractional and unsafe integer inputs untruncated in ValueSourceNodeForm instead of parseInt truncation', async () => {
    const empty = createEmptyFlowGraph('int-lit-qa', 'rules')
    const added = addNode(empty, 'value_source', {
      value: { kind: 'literal', valueType: 'integer', value: 1 },
      values: EMPTY_VALUES,
      catalog: null,
    })
    if (!added) throw new Error('expected value_source node')
    const baseNode = added.graph.nodes[added.nodeId] as ValueSourceNode
    const emitted: ValueSourceNode[] = []
    const { rerender } = render(ValueSourceNodeForm, {
      node: baseNode,
      graph: added.graph,
      values: EMPTY_VALUES,
      catalog: null,
      disabled: false,
      onrebind: vi.fn(),
      onchange: (next: ValueSourceNode) => {
        emitted.push(next)
      },
    })

    const input = screen.getByLabelText('int value') as HTMLInputElement
    await fireEvent.input(input, { target: { value: '3.14' } })
    expect(emitted.at(-1)?.value).toEqual({
      kind: 'literal',
      valueType: 'integer',
      value: '3.14',
    })
    await rerender({
      node: emitted.at(-1) as ValueSourceNode,
      graph: {
        ...added.graph,
        nodes: {
          ...added.graph.nodes,
          [added.nodeId]: emitted.at(-1) as ValueSourceNode,
        },
      },
      values: EMPTY_VALUES,
      catalog: null,
      disabled: false,
      onrebind: vi.fn(),
      onchange: (next: ValueSourceNode) => {
        emitted.push(next)
      },
    })
    expect(screen.getByLabelText('int value')).toHaveAttribute(
      'aria-invalid',
      'true',
    )

    await fireEvent.input(input, { target: { value: '99999999999999999999' } })
    expect(emitted.at(-1)?.value).toEqual({
      kind: 'literal',
      valueType: 'integer',
      value: '99999999999999999999',
    })

    await fireEvent.input(input, { target: { value: '-0' } })
    const negZeroValue = emitted.at(-1)?.value
    expect(negZeroValue).toEqual({
      kind: 'literal',
      valueType: 'integer',
      value: 0,
    })
    expect(
      negZeroValue?.kind === 'literal' && Object.is(negZeroValue.value, 0),
    ).toBe(true)

    await fireEvent.input(input, { target: { value: '42' } })
    expect(emitted.at(-1)?.value).toEqual({
      kind: 'literal',
      valueType: 'integer',
      value: 42,
    })
  })

  it('preserves invalid numeric literals with aria-invalid in FlowObjectFieldsEditor and normalizes -0 to 0', async () => {
    let currentFields: Record<
      string,
      { kind: 'literal'; valueType: 'integer' | 'float'; value: string | number }
    > = {
      count: { kind: 'literal', valueType: 'integer', value: 1 },
      ratio: { kind: 'literal', valueType: 'float', value: 1.5 },
    }
    const { rerender } = render(FlowObjectFieldsEditor, {
      fields: currentFields,
      personOptions: [],
      onchange: (next) => {
        currentFields = next as typeof currentFields
      },
    })

    const syncRender = async () => {
      await rerender({
        fields: currentFields,
        personOptions: [],
        onchange: (next) => {
          currentFields = next as typeof currentFields
        },
      })
    }

    const intInput = screen.getByLabelText('count value') as HTMLInputElement
    expect(intInput).not.toHaveAttribute('aria-invalid')

    for (const bad of ['3.14', '99999999999999999999', '1e5', '']) {
      await fireEvent.input(intInput, { target: { value: bad } })
      expect(currentFields.count).toEqual({
        kind: 'literal',
        valueType: 'integer',
        value: bad,
      })
      await syncRender()
      expect(screen.getByLabelText('count value')).toHaveAttribute(
        'aria-invalid',
        'true',
      )
    }

    await fireEvent.input(intInput, { target: { value: '-0' } })
    expect(currentFields.count).toEqual({
      kind: 'literal',
      valueType: 'integer',
      value: 0,
    })
    expect(Object.is(currentFields.count?.value, 0)).toBe(true)
    await syncRender()
    expect(screen.getByLabelText('count value')).not.toHaveAttribute(
      'aria-invalid',
    )

    const floatInput = screen.getByLabelText('ratio value') as HTMLInputElement
    await fireEvent.input(floatInput, { target: { value: '' } })
    expect(currentFields.ratio).toEqual({
      kind: 'literal',
      valueType: 'float',
      value: '',
    })
    await syncRender()
    expect(screen.getByLabelText('ratio value')).toHaveAttribute(
      'aria-invalid',
      'true',
    )

    await fireEvent.input(floatInput, { target: { value: '-0' } })
    expect(Object.is(currentFields.ratio?.value, 0)).toBe(true)
    await syncRender()
    expect(screen.getByLabelText('ratio value')).not.toHaveAttribute(
      'aria-invalid',
    )
  })

  it('positions floating FlowInspector from layout and viewport without scanning card DOM rects on switch', async () => {
    let graph = createEmptyFlowGraph('inspector-math-place', 'rules')
    const trigId = Object.keys(graph.nodes)[0]
    const setRes = addNode(graph, 'set', {
      pos: { x: 460, y: 240 },
      values: EMPTY_VALUES,
    })
    if (!setRes) throw new Error('expected set node')
    graph = setRes.graph
    const layout = computeFlowLayout(graph, EMPTY_VALUES, null)

    const workspace = document.createElement('div')
    workspace.className = 'flow-workspace'
    const surface = document.createElement('div')
    surface.className = 'flow-canvas-surface'
    const cardA = document.createElement('div')
    cardA.dataset.nodeId = trigId
    const cardB = document.createElement('div')
    cardB.dataset.nodeId = setRes.nodeId
    surface.append(cardA, cardB)
    workspace.append(surface)
    document.body.append(workspace)

    const wsBox = {
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1280,
      bottom: 800,
      width: 1280,
      height: 800,
      toJSON: () => ({}),
    } as DOMRect
    const wsRectSpy = vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue(wsBox)
    vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(wsBox)
    const cardARectSpy = vi.spyOn(cardA, 'getBoundingClientRect')
    const cardBRectSpy = vi.spyOn(cardB, 'getBoundingClientRect')
    const qsaSpy = vi.spyOn(workspace, 'querySelectorAll')

    const rafQueue: FrameRequestCallback[] = []
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    globalThis.cancelAnimationFrame = vi.fn()
    const flushRaf = async () => {
      while (rafQueue.length > 0) {
        const cb = rafQueue.shift()
        cb?.(16)
      }
      await Promise.resolve()
    }

    const baseProps = {
      getWorkspace: () => workspace,
      getViewport: () => ({ x: 20, y: 30, zoom: 1 }),
      layout,
      graph,
      values: EMPTY_VALUES,
      catalog: null,
      problems: [],
      canEdit: true,
      onupdate: vi.fn(),
      onremove: vi.fn(),
      onmoveaction: vi.fn(),
      onrebindvalue: vi.fn(),
      onsetgateop: vi.fn(),
      ondisconnectedge: vi.fn(),
      onaddconditiontogate: vi.fn(),
      onsplittrigger: vi.fn(),
      onselectnode: vi.fn(),
      onclose: vi.fn(),
    }

    try {
      const { container, rerender, unmount } = render(FlowInspector, {
        target: workspace,
        props: {
          ...baseProps,
          node: graph.nodes[trigId],
        },
      })

      const aside = container.querySelector<HTMLElement>('.flow-inspector')
      if (!aside) throw new Error('expected flow-inspector')
      expect(aside.style.left).not.toBe('')
      expect(aside.style.top).not.toBe('')
      await flushRaf()
      const trigRect = layout.nodes[trigId]
      const trigLeft = 20 + trigRect.x
      const trigRight = trigLeft + trigRect.width
      const trigBottom = 30 + trigRect.y + trigRect.height
      const inspLeft = Number.parseFloat(aside.style.left)
      const inspTop = Number.parseFloat(aside.style.top)
      expect(inspLeft >= trigRight || inspTop >= trigBottom).toBe(true)
      expect(inspTop).toBeGreaterThanOrEqual(trigBottom)
      expect(cardARectSpy).not.toHaveBeenCalled()
      expect(cardBRectSpy).not.toHaveBeenCalled()
      expect(qsaSpy).not.toHaveBeenCalled()

      wsRectSpy.mockClear()
      await rerender({
        ...baseProps,
        node: graph.nodes[setRes.nodeId],
      })
      await flushRaf()

      const setRect = layout.nodes[setRes.nodeId]
      expect(Number.parseFloat(aside.style.left)).toBeGreaterThanOrEqual(
        20 + setRect.x + setRect.width,
      )
      expect(cardARectSpy).not.toHaveBeenCalled()
      expect(cardBRectSpy).not.toHaveBeenCalled()
      expect(qsaSpy).not.toHaveBeenCalled()
      expect(wsRectSpy).not.toHaveBeenCalled()
      unmount()
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
      workspace.remove()
    }
  })
})
