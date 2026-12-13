<!--
  @component
  Searchable `Connect a value` popover for `FlowCanvas` (DR-0077, FR-AUTO-231):
  Opened when pulling a data input wire into empty canvas space or clicking a
  data input port / inspector "Connect a value" trigger. Viewport-clamped to
  the canvas surface, IME-safe search, keyboard arrow navigation, and light
  dismiss on outside click or Escape.
-->
<script lang="ts">
  import { tick } from 'svelte'
  import type { PluginCatalog } from '@/lib/api/plugins'
  import FloatingMenu from '@/lib/components/common/FloatingMenu.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    compactTypeLabel,
    compatibleDataPillsForPort,
    type DataPill,
    type FlowGraph,
    type NodePosition,
    resolvePortExpectedType,
    type ValuePortCreateOption,
    valueCreateOptionsForPort,
  } from '@/lib/models/automations/flowGraph'
  import type { Point } from '@/lib/models/canvas/canvas'
  import FlowIcon from './FlowIcon.svelte'
  import { dataTypeAccentVars } from './flowCanvasPresentation'

  export interface FlowAnchorBox {
    left: number
    top: number
    bottom: number
    right: number
  }

  export interface FlowValuePickerState {
    nodeId: string
    portId: string
    dropPos: NodePosition
    anchorRect: FlowAnchorBox
    /** Present when opened by pulling a wire into empty space (keeps ghost preview wire visible). */
    ghostWire?: {
      anchorCanvas: Point
      dropCanvas: Point
      valueTypeName?: string
    }
  }

  interface Props {
    picker: FlowValuePickerState | null
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
    surface: HTMLDivElement | null
    canSpawnConstant: boolean
    allowBlockDrop: boolean
    onselectpill: (pill: DataPill) => void
    onselectcreate: (opt: ValuePortCreateOption) => void
    onclose: (restoreFocus: boolean) => void
  }

  let {
    picker,
    graph,
    values,
    catalog,
    surface,
    canSpawnConstant,
    allowBlockDrop,
    onselectpill,
    onselectcreate,
    onclose,
  }: Props = $props()

  let query = $state('')
  let panel = $state<HTMLDivElement | null>(null)
  let input = $state<HTMLInputElement | null>(null)

  const targetNode = $derived(picker ? (graph.nodes[picker.nodeId] ?? null) : null)

  const isTargetPort = $derived(
    Boolean(
      picker &&
        targetNode &&
        (targetNode.kind === 'set' || targetNode.kind === 'append') &&
        picker.portId === 'target',
    ),
  )

  const expectedType = $derived.by((): DslType | null => {
    if (!picker || !targetNode) return null
    return resolvePortExpectedType(targetNode, picker.portId, graph, values, catalog)
  })

  const createOptions = $derived.by((): ValuePortCreateOption[] => {
    if (!picker || !targetNode || isTargetPort || !canSpawnConstant) {
      return []
    }
    const options = valueCreateOptionsForPort(graph, picker.nodeId, picker.portId, values, catalog, {
      allowBlockDrop,
    })
    const q = query.trim().toLowerCase()
    if (!q) return options
    return options.filter(
      (opt) =>
        opt.title.toLowerCase().includes(q) ||
        opt.detail.toLowerCase().includes(q) ||
        opt.typeLabel.toLowerCase().includes(q) ||
        opt.keywords.includes(q),
    )
  })

  const pills = $derived.by((): DataPill[] => {
    if (!picker || !targetNode) return []
    const compatible = compatibleDataPillsForPort(
      graph,
      picker.nodeId,
      picker.portId,
      values,
      catalog,
    )
    const q = query.trim().toLowerCase()
    if (!q) return compatible
    return compatible.filter(
      (pill) =>
        pill.label.toLowerCase().includes(q) ||
        pill.detail.toLowerCase().includes(q) ||
        pill.typeLabel.toLowerCase().includes(q) ||
        compactTypeLabel(pill.type).toLowerCase().includes(q),
    )
  })

  const VALUE_PICKER_GROUPS: ReadonlyArray<{ id: DataPill['group']; title: string }> = [
    { id: 'trigger', title: 'Trigger Outputs' },
    { id: 'upstream', title: 'Upstream Transforms & Plugins' },
    { id: 'loop', title: 'Loop Item Fields' },
    { id: 'page', title: 'Page Values' },
    { id: 'time', title: 'Time' },
  ]

  const grouped = $derived(
    VALUE_PICKER_GROUPS.map((g) => ({
      ...g,
      items: pills.filter((pill) => pill.group === g.id),
    })).filter((section) => section.items.length > 0),
  )

  $effect(() => {
    if (!picker) {
      query = ''
      return
    }
    void tick().then(() => input?.focus({ preventScroll: true }))
  })

  function handleSearchKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      if (event.isComposing || event.keyCode === 229) return
      if (pills[0]) {
        event.preventDefault()
        onselectpill(pills[0])
      } else if (createOptions[0]) {
        event.preventDefault()
        onselectcreate(createOptions[0])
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
      input?.focus()
    } else {
      buttons[current - 1]?.focus()
    }
  }
</script>

{#if picker}
  <FloatingMenu
    bind:element={panel}
    class="flow-palette-popover"
    anchorRect={{
      left: picker.anchorRect.left,
      right: picker.anchorRect.right,
      top: picker.anchorRect.top,
      bottom: picker.anchorRect.bottom,
      width: picker.anchorRect.right - picker.anchorRect.left,
      height: picker.anchorRect.bottom - picker.anchorRect.top,
    }}
    bounds={surface ? () => surface.getBoundingClientRect() : undefined}
    placement="bottom-start"
    gap={6}
    margin={12}
    mode="dialog"
    initialFocus="none"
    restoreFocus="none"
    ariaLabel={isTargetPort
      ? targetNode?.kind === 'append'
        ? 'Connect list or checklist'
        : 'Connect target'
      : 'Connect a value'}
    onclose={(reason) => onclose(reason === 'escape')}
  >
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="flow-palette-search"
      onpointerdown={(event) => event.stopPropagation()}
    >
      <Icon name="search" size={14} />
      <input
        type="search"
        bind:this={input}
        bind:value={query}
        placeholder={isTargetPort
          ? targetNode?.kind === 'append'
            ? 'Search lists or checklists…'
            : 'Search writable targets…'
          : expectedType && expectedType.type !== 'any'
            ? `Search ${compactTypeLabel(expectedType)} values or create…`
            : 'Search values or create inline value…'}
        aria-label="Search values to connect"
        autocomplete="off"
        autocorrect="off"
        autocapitalize="none"
        spellcheck="false"
        onkeydown={handleSearchKeydown}
      />
      <button
        type="button"
        class="flow-node-action-btn"
        aria-label="Close value picker"
        onclick={() => onclose(true)}
      >
        <Icon name="close" size={13} />
      </button>
    </div>
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="flow-palette-list"
      onpointerdown={(event) => event.stopPropagation()}
      onkeydown={handleListKeydown}
    >
      {#if createOptions.length > 0}
        <div>
          <div class="flow-palette-group-label">Create inline value block</div>
          <ul class="flow-palette-items">
            {#each createOptions as opt (opt.id)}
              {@const optColors = dataTypeAccentVars(opt.valueTypeName)}
              <li>
                <button
                  type="button"
                  class="flow-palette-item"
                  title={opt.detail}
                  onclick={() => onselectcreate(opt)}
                >
                  <span
                    class="flow-node-icon"
                    style:--node-accent={optColors.fg}
                    style:--node-accent-bg={optColors.bg}
                  >
                    <Icon name="plus" size={13} />
                  </span>
                  <span class="flow-palette-item-body">
                    <span class="flow-palette-item-head">
                      <span class="flow-palette-item-title">{opt.title}</span>
                      <span class="flow-type-badge" title={opt.fullTypeLabel}>{opt.typeLabel}</span>
                    </span>
                    <span class="flow-palette-item-desc">{opt.detail}</span>
                  </span>
                </button>
              </li>
            {/each}
          </ul>
        </div>
      {/if}
      {#if grouped.length === 0 && createOptions.length === 0}
        <p class="muted small" style="margin: 8px 10px;">
          {isTargetPort
            ? targetNode?.kind === 'append'
              ? 'No list properties or checklists available on this page.'
              : 'No writable page values available.'
            : expectedType && expectedType.type !== 'any'
              ? `No matching ${compactTypeLabel(expectedType)} values available.`
              : 'No matching values available.'}
        </p>
      {:else}
        {#each grouped as section (section.id)}
          <div>
            <div class="flow-palette-group-label">{section.title}</div>
            <ul class="flow-palette-items">
              {#each section.items as pill (pill.id)}
                {@const pillColors = dataTypeAccentVars(pill.type.type)}
                {@const pillCompactType = compactTypeLabel(pill.type)}
                <li>
                  <button
                    type="button"
                    class="flow-palette-item"
                    title={`${pill.detail} (${pill.typeLabel})`}
                    onclick={() => onselectpill(pill)}
                  >
                    <span
                      class="flow-node-icon"
                      style:--node-accent={pillColors.fg}
                      style:--node-accent-bg={pillColors.bg}
                    >
                      <FlowIcon name="value" size={14} />
                    </span>
                    <span class="flow-palette-item-body">
                      <span class="flow-palette-item-head">
                        <span class="flow-palette-item-title">{pill.label}</span>
                        <span class="flow-type-badge" title={pill.typeLabel}>{pillCompactType}</span>
                      </span>
                      <span class="flow-palette-item-desc">
                        {pill.detail}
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
  </FloatingMenu>
{/if}
