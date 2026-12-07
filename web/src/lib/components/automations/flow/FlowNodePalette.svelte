<!--
  @component
  Searchable `+ Add Step` popover filtered by valid flow context (DR-0076,
  FR-AUTO-230): uses `canAddNodeKind` from `flowGraph.ts` so invalid nesting
  (nested For-Each), formula restrictions, and schedule-only Plugin Call rules
  are prevented by construction while explaining disabled reasons accessibly.
-->
<script module lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { type AddableNodeKind, canAddNodeKind, type FlowGraph } from '@/lib/models/flowGraph'
  import type { FlowIconName } from './FlowIcon.svelte'

  export interface FlowPaletteOption {
    kind: AddableNodeKind
    group: 'Logic & Data' | 'Actions & Plugins'
    category: 'condition' | 'transform' | 'loop' | 'action' | 'plugin'
    icon: FlowIconName
    title: string
    description: string
    disabledReason: string | null
  }

  const CATALOG_SPECS: ReadonlyArray<Omit<FlowPaletteOption, 'disabledReason'>> = [
    {
      kind: 'condition',
      group: 'Logic & Data',
      category: 'condition',
      icon: 'condition',
      title: 'Condition',
      description: 'Only continue when type-checked rules hold (AND / OR).',
    },
    {
      kind: 'filter_rows',
      group: 'Logic & Data',
      category: 'transform',
      icon: 'transform',
      title: 'Filter Rows / Entries',
      description: 'Keep table rows or checklist items matching a predicate.',
    },
    {
      kind: 'column_aggregate',
      group: 'Logic & Data',
      category: 'transform',
      icon: 'transform',
      title: 'Column Aggregate',
      description: 'Sum, average, min, max, median, percentile, count, unique, or join.',
    },
    {
      kind: 'math',
      group: 'Logic & Data',
      category: 'transform',
      icon: 'transform',
      title: 'Math',
      description: 'Add, subtract, multiply, divide, round, floor, ceil, or abs.',
    },
    {
      kind: 'date_calc',
      group: 'Logic & Data',
      category: 'transform',
      icon: 'schedule',
      title: 'Date / Time',
      description: 'Offset a date by days or hours, measure elapsed time, or format.',
    },
    {
      kind: 'set',
      group: 'Actions & Plugins',
      category: 'action',
      icon: 'set',
      title: 'Set Value',
      description: 'Write a literal, Data Pill, text template, If/Else value, or clear.',
    },
    {
      kind: 'append',
      group: 'Actions & Plugins',
      category: 'action',
      icon: 'append',
      title: 'Add to List',
      description: 'Append a typed item to a list property or list cell.',
    },
    {
      kind: 'for_each',
      group: 'Actions & Plugins',
      category: 'loop',
      icon: 'loop',
      title: 'For Each Loop',
      description: 'Run actions for every row or entry in a table, checklist, or filter.',
    },
    {
      kind: 'call',
      group: 'Actions & Plugins',
      category: 'plugin',
      icon: 'plugin',
      title: 'Plugin Call',
      description: 'Call an installed plugin command and capture its typed result.',
    },
  ]

  /** Builds context-filtered palette options backed directly by `canAddNodeKind`. */
  export function buildPaletteOptions(
    graph: FlowGraph,
    laneIndex: number,
    parentLoopId: string | undefined,
    catalog: PluginCatalog | null,
  ): FlowPaletteOption[] {
    return CATALOG_SPECS.map((spec) => {
      const result = canAddNodeKind(graph, laneIndex, spec.kind, parentLoopId, catalog)
      return {
        ...spec,
        disabledReason: result.allowed ? null : result.reason,
      }
    })
  }
</script>

<script lang="ts">
  import { tick } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import FlowIcon from './FlowIcon.svelte'

  interface Props {
    open: boolean
    options: readonly FlowPaletteOption[]
    anchorRect: { left: number; top: number; bottom: number; right: number } | null
    onselect: (kind: AddableNodeKind) => void
    onclose: () => void
  }

  let { open, options, anchorRect, onselect, onclose }: Props = $props()

  let query = $state('')
  let panel = $state<HTMLDivElement | null>(null)
  let searchInput = $state<HTMLInputElement | null>(null)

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
    const order: Array<FlowPaletteOption['group']> = ['Logic & Data', 'Actions & Plugins']
    return order
      .map((group) => ({
        group,
        items: filtered.filter((item) => item.group === group),
      }))
      .filter((entry) => entry.items.length > 0)
  })

  const position = $derived.by(() => {
    if (!anchorRect || typeof window === 'undefined') {
      return { left: 24, top: 80 }
    }
    const width = Math.min(320, Math.max(240, window.innerWidth - 24))
    const maxHeight = Math.min(440, Math.max(200, window.innerHeight - 32))
    const left = Math.max(12, Math.min(anchorRect.left, window.innerWidth - width - 12))
    const fitsBelow = anchorRect.bottom + maxHeight + 12 <= window.innerHeight
    const fitsAbove = anchorRect.top - maxHeight - 12 >= 0
    const rawTop = fitsBelow
      ? anchorRect.bottom + 6
      : fitsAbove
        ? anchorRect.top - maxHeight - 6
        : window.innerHeight - maxHeight - 12
    const top = Math.max(12, Math.min(rawTop, window.innerHeight - maxHeight - 12))
    return { left, top }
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

  function handleSearchKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      const firstEnabled = filtered.find((opt) => !opt.disabledReason)
      if (firstEnabled) {
        event.preventDefault()
        choose(firstEnabled)
      }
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
    aria-label="Add step"
    style:left={`${position.left}px`}
    style:top={`${position.top}px`}
    bind:this={panel}
    onpointerdown={(event) => event.stopPropagation()}
  >
    <div class="flow-palette-search">
      <Icon name="search" size={14} />
      <input
        type="search"
        bind:this={searchInput}
        bind:value={query}
        placeholder="Search steps…"
        aria-label="Search steps"
        autocomplete="off"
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
      {#if grouped.length === 0}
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
                    <span>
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
