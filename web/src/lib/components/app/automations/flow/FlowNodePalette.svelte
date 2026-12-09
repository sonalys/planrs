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
  import {
    type AddableNodeKind,
    canAddNodeKind,
    compactTypeLabel,
    type DroppableStep,
    type FlowGraph,
    flowTypeLabel,
    type InsertableStep,
  } from '@/lib/models/automations/flowGraph'
  import type { FlowIconName } from './FlowIcon.svelte'

  export interface FlowPaletteOption {
    kind: AddableNodeKind
    group: 'Inputs & Logic' | 'Transforms' | 'Actions' | 'Plugins'
    category:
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
  }

  const CATALOG_SPECS: ReadonlyArray<Omit<FlowPaletteOption, 'disabledReason'>> = [
    {
      kind: 'value_source',
      group: 'Inputs & Logic',
      category: 'value_source',
      icon: 'value',
      title: 'Value Input',
      description: 'Place a typed page, trigger, or clock value block on the left.',
    },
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
      kind: 'map_list',
      group: 'Transforms',
      category: 'transform',
      icon: 'transform',
      title: 'Map List',
      description: 'Transform every item in a list inside an expandable sub-canvas.',
    },
    {
      kind: 'conditional',
      group: 'Transforms',
      category: 'transform',
      icon: 'condition',
      title: 'If / Else',
      description: 'Return Then when a condition holds, or Else otherwise.',
    },
    {
      kind: 'filter_rows',
      group: 'Transforms',
      category: 'transform',
      icon: 'transform',
      title: 'Filter Rows / Entries',
      description: 'Keep table rows or checklist items matching a predicate.',
    },
    {
      kind: 'column_aggregate',
      group: 'Transforms',
      category: 'transform',
      icon: 'transform',
      title: 'Column Aggregate',
      description: 'Sum, average, min, max, median, percentile, count, unique, or join.',
    },
    {
      kind: 'list_item',
      group: 'Transforms',
      category: 'transform',
      icon: 'transform',
      title: 'Get List Item',
      description: 'Read the first, last, or 0-based indexed item/object from any list.',
    },
    {
      kind: 'object_transform',
      group: 'Transforms',
      category: 'transform',
      icon: 'transform',
      title: 'Unpack Fields',
      description: 'Expose an output port for each field or column of an object or list.',
    },
    {
      kind: 'compose',
      group: 'Transforms',
      category: 'transform',
      icon: 'transform',
      title: 'Compose (Object / List)',
      description: 'Drop any values into the top input to add named fields and output one object or list.',
    },
    {
      kind: 'math',
      group: 'Transforms',
      category: 'transform',
      icon: 'transform',
      title: 'Math',
      description: 'Add, subtract, multiply, divide, round, floor, ceil, abs, or clamp.',
    },
    {
      kind: 'date_calc',
      group: 'Transforms',
      category: 'transform',
      icon: 'schedule',
      title: 'Date / Time',
      description: 'Offset a date by days or hours, measure elapsed time, or format.',
    },
    {
      kind: 'string_op',
      group: 'Transforms',
      category: 'transform',
      icon: 'text',
      title: 'Text Transform',
      description: 'Trim whitespace, lowercase, uppercase, or measure text length.',
    },
    {
      kind: 'set',
      group: 'Actions',
      category: 'action',
      icon: 'set',
      title: 'Set Value',
      description: 'Write a wired Value block into a wired Target block.',
    },
    {
      kind: 'append',
      group: 'Actions',
      category: 'action',
      icon: 'append',
      title: 'Add to List',
      description: 'Append a wired Item block onto a wired list property, cell, or checklist.',
    },
    {
      kind: 'plugin_query',
      group: 'Plugins',
      category: 'plugin',
      icon: 'plugin',
      title: 'Plugin Query',
      description: 'Read typed data from an installed plugin query (scheduled flows).',
    },
    {
      kind: 'call',
      group: 'Plugins',
      category: 'plugin',
      icon: 'plugin',
      title: 'Plugin Call',
      description: 'Run an installed plugin command and capture its typed result (scheduled flows).',
    },
  ]

  /** Builds context-filtered palette options backed directly by `canAddNodeKind`. */
  export function buildPaletteOptions(
    graph: FlowGraph,
    opts: {
      parentLoopId?: string
      afterNodeId?: string
      catalog: PluginCatalog | null
      filterKinds?: readonly AddableNodeKind[]
    },
  ): FlowPaletteOption[] {
    const specs = opts.filterKinds
      ? CATALOG_SPECS.filter((spec) => opts.filterKinds?.includes(spec.kind))
      : CATALOG_SPECS
    return specs.map((spec) => {
      const result = canAddNodeKind(graph, spec.kind, {
        parentLoopId: opts.parentLoopId,
        afterNodeId: opts.afterNodeId,
        catalog: opts.catalog,
      })
      return {
        ...spec,
        disabledReason: result.allowed ? null : result.reason,
      }
    })
  }

  function iconForSpliceStep(step: InsertableStep): FlowIconName {
    switch (step.kind) {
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
        return 'value'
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
    onselect: (kind: AddableNodeKind) => void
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
        step.kind.toLowerCase().includes(q),
    )
  })

  const groupedDrop = $derived.by(() => {
    const order: Array<DroppableStep['group']> = [
      'Inputs & Logic',
      'Transforms',
      'Actions',
      'Plugins',
    ]
    return order
      .map((group) => ({
        group,
        items: filteredDrop.filter((item) => item.group === group),
      }))
      .filter((entry) => entry.items.length > 0)
  })

  const filtered = $derived.by(() => {
    const q = query.trim().toLowerCase()
    if (!q) return options
    return options.filter(
      (opt) =>
        opt.title.toLowerCase().includes(q) ||
        opt.description.toLowerCase().includes(q) ||
        opt.group.toLowerCase().includes(q),
    )
  })

  const grouped = $derived.by(() => {
    const order: Array<FlowPaletteOption['group']> = [
      'Inputs & Logic',
      'Transforms',
      'Actions',
      'Plugins',
    ]
    return order
      .map((group) => ({
        group,
        items: filtered.filter((item) => item.group === group),
      }))
      .filter((entry) => entry.items.length > 0)
  })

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
    onselect(option.kind)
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
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const buttons = [...(panel?.querySelectorAll<HTMLButtonElement>('.flow-palette-item') ?? [])]
    if (buttons.length === 0) return
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (current === -1) return
    event.preventDefault()
    if (event.key === 'ArrowDown') {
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
          {#each groupedDrop as section (section.group)}
            <div>
              <div class="flow-palette-group-label">{section.group}</div>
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
        {#each grouped as section (section.group)}
          <div>
            <div class="flow-palette-group-label">{section.group}</div>
            <ul class="flow-palette-items">
              {#each section.items as option (option.kind)}
                <li>
                  <button
                    type="button"
                    class="flow-palette-item"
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
