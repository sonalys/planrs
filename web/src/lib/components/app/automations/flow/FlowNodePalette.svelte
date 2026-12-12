<!--
  @component
  Searchable Step Palette popover supporting two modes (DR-0076 v2, FR-AUTO-230,
  FR-AUTO-236):
  1. Add mode: context-filtered block catalog backed by `canAddNodeKind`
     (with optional kind filter for `+ Transform` / `+ Action` in the bottom bar).
  2. Bidirectional wire-splice mode (`spliceSteps` from `insertableStepsBetween`):
     offers ONLY steps compatible with both the left upstream output type and
     the right downstream input port type, splicing cleanly via `insertStepOnEdge`.
-->
<script module lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { newScheduleBlock } from '@/lib/models/automations/automations'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type AddableNodeKind,
    canAddNodeKind,
    compactTypeLabel,
    type DroppableStep,
    exprValueDisplayName,
    type FlowGraph,
    type FlowPaletteGroup,
    flowTypeLabel,
    type InsertableStep,
    type SlotValue,
    type TransformConfig,
    type TriggerEvent,
    type ValueRef,
    valueRefToRuleTarget,
  } from '@/lib/models/automations/flowGraph'
  import type { FlowIconName } from './FlowIcon.svelte'

  export const PALETTE_GROUP_ORDER: readonly FlowPaletteGroup[] = [
    'Triggers',
    'Values',
    'Inputs & Logic',
    'Lists & Tables',
    'Objects & Composition',
    'Math & Branching',
    'Text & Dates',
    'Write Page Value',
    'Plugin Triggers',
    'Plugin Queries',
    'Plugin Calls',
  ]

  export interface FlowPaletteOption {
    id: string
    kind: AddableNodeKind
    group: FlowPaletteGroup
    /** Optional per-plugin section heading when grouping plugin blocks by plugin (`FR-AUTO-281`). */
    section?: string
    category:
      | 'trigger'
      | 'value_source'
      | 'condition'
      | 'logic_gate'
      | 'transform'
      | 'action'
      | 'plugin'
    icon: FlowIconName
    title: string
    description: string
    disabledReason: string | null
    /** Optional preset when spawning a direct writable page reference, schedule, or installed plugin block (`FR-AUTO-268`, `FR-AUTO-271`, `FR-AUTO-278`, `FR-AUTO-281`). */
    preset?: {
      ref?: ValueRef
      value?: SlotValue
      transformConfig?: TransformConfig
      connectGate?: boolean
      pluginInstallationId?: string
      functionName?: string
      triggerName?: string
      events?: TriggerEvent[]
    }
  }

  function pluginSectionTitle(
    plugin: { id: string; name: string },
    catalog: PluginCatalog | null,
  ): string {
    const dup =
      (catalog?.plugins.filter((p) => p.name === plugin.name).length ?? 0) > 1
    return dup ? `${plugin.name} (${plugin.id.slice(0, 8)})` : plugin.name
  }

  function groupItemsIntoSections<T extends { group: FlowPaletteGroup; section?: string }>(
    items: readonly T[],
  ): Array<{ key: string; label: string; items: T[] }> {
    const pluginGroupsPresent = new Set<FlowPaletteGroup>()
    for (const item of items) {
      if (
        item.group === 'Plugin Triggers' ||
        item.group === 'Plugin Queries' ||
        item.group === 'Plugin Calls'
      ) {
        pluginGroupsPresent.add(item.group)
      }
    }
    const disambiguatePluginKinds = pluginGroupsPresent.size > 1
    const kindSuffix = (group: FlowPaletteGroup): string =>
      group === 'Plugin Triggers'
        ? 'Triggers'
        : group === 'Plugin Queries'
          ? 'Queries'
          : 'Actions'

    const sections: Array<{ key: string; label: string; items: T[] }> = []
    for (const group of PALETTE_GROUP_ORDER) {
      const groupItems = items.filter((item) => item.group === group)
      if (groupItems.length === 0) continue
      const hasCustomSections = groupItems.some((item) => Boolean(item.section))
      if (!hasCustomSections) {
        sections.push({ key: group, label: group, items: groupItems })
        continue
      }
      const bySection = new Map<string, T[]>()
      for (const item of groupItems) {
        const sec = item.section ?? group
        const bucket = bySection.get(sec)
        if (bucket) bucket.push(item)
        else bySection.set(sec, [item])
      }
      for (const [sec, secItems] of bySection.entries()) {
        const label = disambiguatePluginKinds
          ? `${sec} · ${kindSuffix(group)}`
          : sec
        sections.push({ key: `${group}::${sec}`, label, items: secItems })
      }
    }
    return sections
  }

  const CATALOG_SPECS: ReadonlyArray<
    Omit<FlowPaletteOption, 'id' | 'disabledReason'> & { id?: string }
  > = [
    {
      kind: 'condition',
      group: 'Inputs & Logic',
      category: 'condition',
      icon: 'condition',
      title: 'Condition',
      description: 'Atomic single comparison outputting a bool.',
    },
    {
      kind: 'logic_gate',
      group: 'Inputs & Logic',
      category: 'logic_gate',
      icon: 'gate',
      title: 'Logic Gate (AND / OR / NOT)',
      description: 'Combine or invert bool checks with AND, OR, or NOT.',
    },
    {
      kind: 'value_source',
      group: 'Values',
      category: 'value_source',
      icon: 'value',
      title: 'Page Value',
      description: 'Read a page property, checklist, table, or clock value on the canvas.',
    },
    {
      id: 'value_constant',
      kind: 'value_source',
      group: 'Values',
      category: 'value_source',
      icon: 'value',
      title: 'Constant',
      description: 'Place a literal text, URL, number, boolean, date, or user value block.',
      preset: {
        value: { kind: 'literal', valueType: 'string', value: '' },
      },
    },
    {
      id: 'value_record',
      kind: 'value_source',
      group: 'Values',
      category: 'value_source',
      icon: 'value',
      title: 'Object',
      description: 'Build a structured object value block with typed or wired fields.',
      preset: {
        value: { kind: 'record', fields: {} },
      },
    },
    {
      id: 'value_clear',
      kind: 'value_source',
      group: 'Values',
      category: 'value_source',
      icon: 'value',
      title: 'Clear ()',
      description: 'Output empty () to clear a page property or cell when wired to Set.',
      preset: {
        value: { kind: 'clear' },
      },
    },
    {
      kind: 'column_aggregate',
      group: 'Lists & Tables',
      category: 'transform',
      icon: 'transform',
      title: 'Column Aggregate',
      description: 'Sum, average, min, max, median, percentile, count, unique, or join.',
    },
    {
      kind: 'filter_list',
      group: 'Lists & Tables',
      category: 'transform',
      icon: 'transform',
      title: 'Filter List',
      description: 'Keep or discard items in a list inside an expandable sub-canvas.',
    },
    {
      kind: 'list_item',
      group: 'Lists & Tables',
      category: 'transform',
      icon: 'transform',
      title: 'Get List Item',
      description: 'Read the first, last, or 0-based indexed item/object from any list.',
    },
    {
      kind: 'map_list',
      group: 'Lists & Tables',
      category: 'transform',
      icon: 'transform',
      title: 'Map List',
      description: 'Transform every item in a list inside an expandable sub-canvas.',
    },
    {
      kind: 'compose',
      group: 'Objects & Composition',
      category: 'transform',
      icon: 'transform',
      title: 'Compose Object',
      description: 'Drop values into the top input to add named fields and output one object.',
    },
    {
      id: 'compose_list',
      kind: 'compose',
      group: 'Objects & Composition',
      category: 'transform',
      icon: 'transform',
      title: 'Compose List',
      description: 'Combine wired values into a single list output.',
      preset: {
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'list',
          fields: [],
        },
      },
    },
    {
      id: 'compose_merge',
      kind: 'compose',
      group: 'Objects & Composition',
      category: 'transform',
      icon: 'transform',
      title: 'Update Object',
      description: 'Copy an existing object or table row and override specific fields.',
      preset: {
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'merge',
          fields: [],
        },
      },
    },
    {
      kind: 'object_transform',
      group: 'Objects & Composition',
      category: 'transform',
      icon: 'transform',
      title: 'Unpack Fields',
      description: 'Expose an output port for each field or column of an object or list.',
    },
    {
      kind: 'conditional',
      group: 'Math & Branching',
      category: 'transform',
      icon: 'condition',
      title: 'If / Else',
      description: 'Return Then when a condition holds, or Else otherwise.',
    },
    {
      kind: 'math',
      group: 'Math & Branching',
      category: 'transform',
      icon: 'transform',
      title: 'Math',
      description: 'Add, subtract, multiply, divide, round, floor, ceil, abs, or clamp.',
    },
    {
      kind: 'date_calc',
      group: 'Text & Dates',
      category: 'transform',
      icon: 'schedule',
      title: 'Date / Time',
      description: 'Offset a date by days or hours, measure elapsed time, or format.',
    },
    {
      id: 'text_template',
      kind: 'value_source',
      group: 'Text & Dates',
      category: 'value_source',
      icon: 'text',
      title: 'Text Template',
      description: 'Build formatted text by dropping wired values into a rich-text template.',
      preset: {
        value: {
          kind: 'template',
          segments: [{ kind: 'text', text: '' }],
          inputs: [],
        },
      },
    },
    {
      kind: 'string_op',
      group: 'Text & Dates',
      category: 'transform',
      icon: 'text',
      title: 'Text Transform',
      description: 'Trim whitespace, lowercase, uppercase, or measure text length.',
    },
  ]

  /**
   * Builds sorted, categorized palette options backed directly by `canAddNodeKind`,
   * including direct writable page reference blocks (`FR-AUTO-268`) and installed
   * plugin queries/commands (`FR-AUTO-271`).
   */
  export function buildPaletteOptions(
    graph: FlowGraph,
    opts: {
      parentLoopId?: string
      afterNodeId?: string
      values?: ExpressionValues
      catalog: PluginCatalog | null
      filterGroups?: readonly FlowPaletteGroup[]
      filterKinds?: readonly AddableNodeKind[]
    },
  ): FlowPaletteOption[] {
    const allowGroup = (group: FlowPaletteGroup): boolean =>
      !opts.filterGroups || opts.filterGroups.includes(group)
    const allowKind = (kind: AddableNodeKind): boolean =>
      !opts.filterKinds || opts.filterKinds.includes(kind)

    const out: FlowPaletteOption[] = []

    // Triggers: built-in page value watch and recurring schedule triggers (FR-AUTO-281)
    if (allowGroup('Triggers') && allowKind('trigger') && !opts.parentLoopId) {
      const triggerCheck = canAddNodeKind(graph, 'trigger', {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      })
      const disabledReason = triggerCheck.allowed ? null : triggerCheck.reason
      out.push(
        {
          id: 'trigger:value',
          kind: 'trigger',
          group: 'Triggers',
          category: 'trigger',
          icon: 'trigger',
          title: 'Watch a value',
          description: 'Run when a page property, checklist, or table value changes.',
          disabledReason,
        },
        {
          id: 'trigger:schedule',
          kind: 'trigger',
          group: 'Triggers',
          category: 'trigger',
          icon: 'schedule',
          title: 'Schedule',
          description: 'Run on a recurring interval, cron schedule, or specific date.',
          disabledReason,
          preset: {
            events: [{ kind: 'schedule', schedule: newScheduleBlock() }],
          },
        },
      )
    }

    for (const spec of CATALOG_SPECS) {
      // Offer Text Template inside `Values` when `+ Value` is opened directly, while keeping it in `Text & Dates` for `+ Transform` and unfiltered menus without duplication.
      const effectiveGroup: FlowPaletteGroup =
        spec.id === 'text_template' &&
        allowGroup('Values') &&
        !allowGroup('Text & Dates')
          ? 'Values'
          : spec.group
      if (!allowGroup(effectiveGroup) || !allowKind(spec.kind)) continue
      const result = canAddNodeKind(graph, spec.kind, {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      })
      out.push({
        ...spec,
        group: effectiveGroup,
        id: spec.id ?? spec.kind,
        disabledReason: result.allowed ? null : result.reason,
      })
    }

    // Write Page Value: direct writable page reference blocks with When / Set (+ Add item) / Then (FR-AUTO-268, FR-AUTO-271)
    if (allowGroup('Write Page Value') && allowKind('value_source') && !opts.parentLoopId) {
      const valCheck = canAddNodeKind(graph, 'value_source', {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      })
      const writableRefs = (opts.values?.values ?? [])
        .filter((v) => v.node === 'value')
        .filter((v) => {
          const ref: ValueRef = { kind: 'page_value', attrs: { ...v.attrs } }
          return (
            valueRefToRuleTarget(ref, 'set', opts.values) !== null ||
            (graph.mode === 'rules' &&
              valueRefToRuleTarget(ref, 'append', opts.values) !== null)
          )
        })
        .sort((a, b) =>
          exprValueDisplayName(a).localeCompare(exprValueDisplayName(b)),
        )
      if (writableRefs.length > 0) {
        for (const v of writableRefs) {
          const ref: ValueRef = { kind: 'page_value', attrs: { ...v.attrs } }
          const canSet = valueRefToRuleTarget(ref, 'set', opts.values) !== null
          const canAppend =
            graph.mode === 'rules' &&
            valueRefToRuleTarget(ref, 'append', opts.values) !== null
          const name = exprValueDisplayName(v)
          out.push({
            id: `write-ref:${v.key}`,
            kind: 'value_source',
            group: 'Write Page Value',
            category: 'action',
            icon: canSet ? 'set' : 'append',
            title: canSet ? `Write #${name}` : `Add to #${name}`,
            description: !canSet
              ? `Append reference gate for #${name} (When, Add item, Then).`
              : canAppend
                ? `Writable reference gate for #${name} (When, Set, Add item, Then).`
                : `Writable reference gate for #${name} (When, Set, Then).`,
            disabledReason: valCheck.allowed ? null : valCheck.reason,
            preset: { ref, connectGate: true },
          })
        }
      } else if (opts.filterGroups?.includes('Write Page Value')) {
        out.push({
          id: 'write-ref:empty',
          kind: 'value_source',
          group: 'Write Page Value',
          category: 'action',
          icon: 'set',
          title: 'Write Page Value',
          description: 'Add a writable property, checklist, or table column on this page first.',
          disabledReason: 'No writable page values on this page yet',
        })
      }
    }

    // Plugin Triggers: installed background triggers grouped per plugin (FR-AUTO-278, FR-AUTO-281)
    if (allowGroup('Plugin Triggers') && allowKind('trigger') && !opts.parentLoopId) {
      const triggerCheck = canAddNodeKind(graph, 'trigger', {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      })
      const triggers = (opts.catalog?.plugins ?? [])
        .flatMap((plugin) => plugin.triggers.map((trigger) => ({ plugin, trigger })))
        .sort(
          (a, b) =>
            a.plugin.name.localeCompare(b.plugin.name) ||
            a.plugin.id.localeCompare(b.plugin.id) ||
            a.trigger.name.localeCompare(b.trigger.name),
        )
      for (const { plugin, trigger } of triggers) {
        const paramList = trigger.params.map((p) => p.name).join(', ')
        out.push({
          id: `plugin-trigger:${plugin.id}:${trigger.name}`,
          kind: 'trigger',
          group: 'Plugin Triggers',
          section: pluginSectionTitle(plugin, opts.catalog),
          category: 'trigger',
          icon: 'plugin',
          title: paramList
            ? `${plugin.name}.${trigger.name}(${paramList})`
            : `${plugin.name}.${trigger.name}`,
          description:
            trigger.about?.trim() || `Trigger when ${plugin.name} emits ${trigger.name}`,
          disabledReason: triggerCheck.allowed ? null : triggerCheck.reason,
          preset: { pluginInstallationId: plugin.id, triggerName: trigger.name },
        })
      }
    }

    // Plugin Queries: installed queries grouped per plugin under + Value (FR-AUTO-271, FR-AUTO-281)
    if (allowGroup('Plugin Queries') && allowKind('plugin_query')) {
      const queryCheck = canAddNodeKind(graph, 'plugin_query', {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      })
      const queries = (opts.catalog?.plugins ?? [])
        .flatMap((plugin) =>
          plugin.functions
            .filter((fn) => fn.kind === 'query')
            .map((fn) => ({ plugin, fn })),
        )
        .sort(
          (a, b) =>
            a.plugin.name.localeCompare(b.plugin.name) ||
            a.plugin.id.localeCompare(b.plugin.id) ||
            a.fn.name.localeCompare(b.fn.name),
        )
      for (const { plugin, fn } of queries) {
        out.push({
          id: `plugin-query:${plugin.id}:${fn.name}`,
          kind: 'plugin_query',
          group: 'Plugin Queries',
          section: pluginSectionTitle(plugin, opts.catalog),
          category: 'plugin',
          icon: 'plugin',
          title: `${plugin.name}.${fn.name}`,
          description:
            fn.about?.trim() ||
            `Query ${plugin.name} → ${flowTypeLabel(fn.returns)}`,
          disabledReason: queryCheck.allowed ? null : queryCheck.reason,
          preset: { pluginInstallationId: plugin.id, functionName: fn.name },
        })
      }
    }

    // Plugin Calls: installed commands grouped per plugin under + Action (FR-AUTO-271, FR-AUTO-281)
    if (allowGroup('Plugin Calls') && allowKind('call')) {
      const callCheck = canAddNodeKind(graph, 'call', {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      })
      const commands = (opts.catalog?.plugins ?? [])
        .flatMap((plugin) =>
          plugin.functions
            .filter((fn) => fn.kind === 'command')
            .map((fn) => ({ plugin, fn })),
        )
        .sort(
          (a, b) =>
            a.plugin.name.localeCompare(b.plugin.name) ||
            a.plugin.id.localeCompare(b.plugin.id) ||
            a.fn.name.localeCompare(b.fn.name),
        )
      for (const { plugin, fn } of commands) {
        out.push({
          id: `plugin-call:${plugin.id}:${fn.name}`,
          kind: 'call',
          group: 'Plugin Calls',
          section: pluginSectionTitle(plugin, opts.catalog),
          category: 'plugin',
          icon: 'plugin',
          title: `${plugin.name}.${fn.name}`,
          description:
            fn.about?.trim() ||
            `Run ${plugin.name} command → ${flowTypeLabel(fn.returns)}`,
          disabledReason: callCheck.allowed ? null : callCheck.reason,
          preset: { pluginInstallationId: plugin.id, functionName: fn.name },
        })
      }
    }

    return out
  }

  function iconForSpliceStep(step: InsertableStep): FlowIconName {
    switch (step.kind) {
      case 'value_source':
        return step.preset?.writeOp === 'append' ? 'append' : 'set'
      case 'condition':
      case 'conditional':
        return 'condition'
      case 'logic_gate':
        return 'gate'
      case 'string_op':
        return 'text'
      case 'date_calc':
        return 'schedule'
      case 'map_list':
      case 'filter_list':
      case 'filter_rows':
      case 'column_aggregate':
      case 'list_item':
      case 'object_transform':
      case 'compose':
      case 'math':
        return 'transform'
      case 'set':
        return 'set'
      case 'append':
        return 'append'
      case 'plugin_query':
      case 'call':
        return 'plugin'
    }
  }

  function iconForDropStep(step: DroppableStep): FlowIconName {
    switch (step.kind) {
      case 'trigger':
        return 'trigger'
      case 'value_source':
        return step.category === 'action'
          ? step.connectPortId === 'append'
            ? 'append'
            : 'set'
          : 'value'
      case 'condition':
      case 'conditional':
        return 'condition'
      case 'logic_gate':
        return 'gate'
      case 'string_op':
        return 'text'
      case 'date_calc':
        return 'schedule'
      case 'map_list':
      case 'filter_list':
      case 'filter_rows':
      case 'column_aggregate':
      case 'list_item':
      case 'object_transform':
      case 'compose':
      case 'math':
        return 'transform'
      case 'set':
        return 'set'
      case 'append':
        return 'append'
      case 'plugin_query':
      case 'call':
        return 'plugin'
    }
  }

  function categoryVarForSpliceStep(step: InsertableStep): string {
    return step.category
  }
</script>

<script lang="ts">
  import { tick } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import FlowIcon from './FlowIcon.svelte'

  interface Props {
    open: boolean
    options: readonly FlowPaletteOption[]
    /** When provided, renders bidirectional type-constrained wire-splice steps instead of `options`. */
    spliceSteps?: readonly InsertableStep[] | null
    /** When provided, renders contextual wire-drop creation blocks anchored to the dropped wire end. */
    dropSteps?: readonly DroppableStep[] | null
    anchorRect: { left: number; top: number; bottom: number; right: number } | null
    /** Optional viewport sub-bounds (e.g. canvas surface) to prevent overlapping the docked inspector. */
    boundsRect?: { left: number; top: number; bottom: number; right: number } | null
    onselect: (option: FlowPaletteOption) => void
    onselectstep?: (step: InsertableStep) => void
    onselectdrop?: (step: DroppableStep) => void
    onclose: () => void
  }

  let {
    open,
    options,
    spliceSteps = null,
    dropSteps = null,
    anchorRect,
    boundsRect = null,
    onselect,
    onselectstep,
    onselectdrop,
    onclose,
  }: Props = $props()

  let query = $state('')
  let panel = $state<HTMLDivElement | null>(null)
  let searchInput = $state<HTMLInputElement | null>(null)

  const isSpliceMode = $derived(spliceSteps !== null)
  const isDropMode = $derived(!isSpliceMode && dropSteps !== null)

  const filteredSplice = $derived.by(() => {
    if (!spliceSteps) return []
    const q = query.trim().toLowerCase()
    if (!q) return spliceSteps
    return spliceSteps.filter(
      (step) =>
        step.label.toLowerCase().includes(q) ||
        step.detail.toLowerCase().includes(q) ||
        step.kind.toLowerCase().includes(q),
    )
  })

  const filteredDrop = $derived.by(() => {
    if (!dropSteps) return []
    const q = query.trim().toLowerCase()
    if (!q) return dropSteps
    return dropSteps.filter(
      (step) =>
        step.title.toLowerCase().includes(q) ||
        step.description.toLowerCase().includes(q) ||
        step.group.toLowerCase().includes(q) ||
        (step.section ?? '').toLowerCase().includes(q) ||
        step.kind.toLowerCase().includes(q),
    )
  })

  const groupedDrop = $derived.by(() => groupItemsIntoSections(filteredDrop))

  const filtered = $derived.by(() => {
    const q = query.trim().toLowerCase()
    if (!q) return options
    return options.filter(
      (opt) =>
        opt.title.toLowerCase().includes(q) ||
        opt.description.toLowerCase().includes(q) ||
        opt.group.toLowerCase().includes(q) ||
        (opt.section ?? '').toLowerCase().includes(q),
    )
  })

  const grouped = $derived.by(() => groupItemsIntoSections(filtered))

  const position = $derived.by(() => {
    if (!anchorRect || typeof window === 'undefined') {
      return {
        left: 24,
        top: 80 as number | null,
        bottom: null as number | null,
        maxHeight: 440,
      }
    }
    const minLeft = boundsRect ? Math.max(12, Math.round(boundsRect.left) + 8) : 12
    const maxRight = boundsRect
      ? Math.min(window.innerWidth - 12, Math.round(boundsRect.right) - 8)
      : window.innerWidth - 12
    const minTop = boundsRect ? Math.max(12, Math.round(boundsRect.top) + 8) : 12
    const maxBottom = boundsRect
      ? Math.min(window.innerHeight - 12, Math.round(boundsRect.bottom) - 8)
      : window.innerHeight - 12
    const width = Math.min(320, Math.max(220, maxRight - minLeft))
    const left = Math.max(minLeft, Math.min(Math.round(anchorRect.left), maxRight - width))
    const spaceBelow = maxBottom - (anchorRect.bottom + 6)
    const spaceAbove = anchorRect.top - 6 - minTop
    if (spaceBelow >= 260 || spaceBelow >= spaceAbove) {
      const top = Math.max(minTop, Math.round(anchorRect.bottom + 6))
      const maxHeight = Math.min(440, Math.max(160, Math.round(maxBottom - top)))
      return { left, top, bottom: null as number | null, maxHeight }
    }
    const minBottom = Math.max(12, Math.round(window.innerHeight - maxBottom))
    const bottom = Math.max(minBottom, Math.round(window.innerHeight - anchorRect.top + 6))
    const maxHeight = Math.min(440, Math.max(160, Math.round(anchorRect.top - 6 - minTop)))
    return { left, top: null as number | null, bottom, maxHeight }
  })

  $effect(() => {
    if (!open) {
      query = ''
      return
    }
    void tick().then(() => searchInput?.focus({ preventScroll: true }))
  })

  $effect(() => {
    if (!open) return
    const handlePointerDown = (event: PointerEvent) => {
      if (panel && !panel.contains(event.target as Node)) onclose()
    }
    const handleKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onclose()
      }
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('keydown', handleKeydown, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('keydown', handleKeydown, true)
    }
  })

  function choose(option: FlowPaletteOption): void {
    if (option.disabledReason) return
    onselect(option)
  }

  function chooseSplice(step: InsertableStep): void {
    onselectstep?.(step)
  }

  function chooseDrop(step: DroppableStep): void {
    if (step.disabledReason) return
    onselectdrop?.(step)
  }

  function handleSearchKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault()
      if (event.isComposing || event.keyCode === 229) return
      if (isSpliceMode) {
        const first = filteredSplice[0]
        if (first) chooseSplice(first)
        return
      }
      if (isDropMode) {
        const firstEnabled = filteredDrop.find((step) => !step.disabledReason)
        if (firstEnabled) chooseDrop(firstEnabled)
        return
      }
      const firstEnabled = filtered.find((opt) => !opt.disabledReason)
      if (firstEnabled) choose(firstEnabled)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      panel?.querySelector<HTMLButtonElement>('.flow-palette-item')?.focus()
    }
  }

  function handleListKeydown(event: KeyboardEvent): void {
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return
    }
    const buttons = [...(panel?.querySelectorAll<HTMLButtonElement>('.flow-palette-item') ?? [])]
    if (buttons.length === 0) return
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (current === -1) return
    event.preventDefault()
    if (event.key === 'Home') {
      buttons[0]?.focus()
    } else if (event.key === 'End') {
      buttons[buttons.length - 1]?.focus()
    } else if (event.key === 'ArrowDown') {
      buttons[(current + 1) % buttons.length]?.focus()
    } else if (current === 0) {
      searchInput?.focus()
    } else {
      buttons[current - 1]?.focus()
    }
  }
</script>

{#if open}
  <div
    class="flow-palette-popover"
    role="dialog"
    tabindex="-1"
    aria-label={isSpliceMode ? 'Insert step on wire' : isDropMode ? 'Connect new block' : 'Add step'}
    style:left={`${position.left}px`}
    style:top={position.top !== null ? `${position.top}px` : undefined}
    style:bottom={position.bottom !== null ? `${position.bottom}px` : undefined}
    style:max-height={`${position.maxHeight}px`}
    bind:this={panel}
    onpointerdown={(event) => event.stopPropagation()}
  >
    <div class="flow-palette-search">
      <Icon name="search" size={14} />
      <input
        type="search"
        bind:this={searchInput}
        bind:value={query}
        placeholder={isSpliceMode
          ? 'Filter compatible steps…'
          : isDropMode
            ? 'Search blocks to connect…'
            : 'Search steps…'}
        aria-label={isSpliceMode
          ? 'Filter compatible steps'
          : isDropMode
            ? 'Search blocks to connect'
            : 'Search steps'}
        autocomplete="off"
        autocorrect="off"
        autocapitalize="none"
        spellcheck="false"
        onkeydown={handleSearchKeydown}
      />
      <button
        type="button"
        class="flow-node-action-btn"
        aria-label="Close step palette"
        onclick={onclose}
      >
        <Icon name="close" size={13} />
      </button>
    </div>
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="flow-palette-list" onkeydown={handleListKeydown}>
      {#if isSpliceMode}
        {#if filteredSplice.length === 0}
          <p class="muted small" style="margin: 8px 10px;">
            No type-compatible steps can be inserted on this wire.
          </p>
        {:else}
          <div>
            <div class="flow-palette-group-label">Compatible Steps</div>
            <ul class="flow-palette-items">
              {#each filteredSplice as step (step.id)}
                {@const cat = categoryVarForSpliceStep(step)}
                <li>
                  <button
                    type="button"
                    class="flow-palette-item"
                    data-step-id={step.id}
                    onclick={() => chooseSplice(step)}
                  >
                    <span
                      class="flow-node-icon"
                      style:--node-accent={`var(--flow-cat-${cat})`}
                      style:--node-accent-bg={`var(--flow-cat-${cat}-bg)`}
                    >
                      <FlowIcon name={iconForSpliceStep(step)} size={15} />
                    </span>
                    <span class="flow-palette-item-body">
                      <span class="flow-palette-item-head">
                        <span class="flow-palette-item-title">{step.label}</span>
                        {#if step.outputType}
                          <span class="flow-type-badge" title={flowTypeLabel(step.outputType)}>
                            → {compactTypeLabel(step.outputType)}
                          </span>
                        {/if}
                      </span>
                      <span class="flow-palette-item-desc">{step.detail}</span>
                    </span>
                  </button>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
      {:else if isDropMode}
        {#if groupedDrop.length === 0}
          <p class="muted small" style="margin: 8px 10px;">No compatible blocks to connect.</p>
        {:else}
          {#each groupedDrop as section, sectionIdx (section.key)}
            {#if sectionIdx > 0}
              <hr class="flow-palette-separator" aria-hidden="true" />
            {/if}
            <div role="group" aria-label={section.label}>
              <div class="flow-palette-group-label">{section.label}</div>
              <ul class="flow-palette-items">
                {#each section.items as step (step.id)}
                  <li>
                    <button
                      type="button"
                      class="flow-palette-item"
                      data-drop-step-id={step.id}
                      aria-disabled={step.disabledReason ? 'true' : undefined}
                      onclick={() => chooseDrop(step)}
                    >
                      <span
                        class="flow-node-icon"
                        style:--node-accent={`var(--flow-cat-${step.category})`}
                        style:--node-accent-bg={`var(--flow-cat-${step.category}-bg)`}
                      >
                        <FlowIcon name={iconForDropStep(step)} size={15} />
                      </span>
                      <span class="flow-palette-item-body">
                        <span class="flow-palette-item-title">{step.title}</span>
                        <span class="flow-palette-item-desc">
                          {step.disabledReason ?? step.description}
                        </span>
                      </span>
                    </button>
                  </li>
                {/each}
              </ul>
            </div>
          {/each}
        {/if}
      {:else if grouped.length === 0}
        <p class="muted small" style="margin: 8px 10px;">No matching steps.</p>
      {:else}
        {#each grouped as section, sectionIdx (section.key)}
          {#if sectionIdx > 0}
            <hr class="flow-palette-separator" aria-hidden="true" />
          {/if}
          <div role="group" aria-label={section.label}>
            <div class="flow-palette-group-label">{section.label}</div>
            <ul class="flow-palette-items">
              {#each section.items as option (option.id)}
                <li>
                  <button
                    type="button"
                    class="flow-palette-item"
                    data-palette-id={option.id}
                    aria-disabled={option.disabledReason ? 'true' : undefined}
                    onclick={() => choose(option)}
                  >
                    <span
                      class="flow-node-icon"
                      style:--node-accent={`var(--flow-cat-${option.category})`}
                      style:--node-accent-bg={`var(--flow-cat-${option.category}-bg)`}
                    >
                      <FlowIcon name={option.icon} size={15} />
                    </span>
                    <span class="flow-palette-item-body">
                      <span class="flow-palette-item-title">{option.title}</span>
                      <span class="flow-palette-item-desc">
                        {option.disabledReason ?? option.description}
                      </span>
                    </span>
                  </button>
                </li>
              {/each}
            </ul>
          </div>
        {/each}
      {/if}
    </div>
  </div>
{/if}
