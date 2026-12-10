<!--
  @component
  Floating Bottom Bar for `FlowCanvas`:
  - Canvas Controls Island (`Zoom out`, `Zoom % / Reset`, `Zoom in`, `Fit`,
    single `Tidy` layout button, and `Wire motion` play/pause)
  - Concept-first Block Add Bar (`1`–`6`: Trigger, Value, Condition, AND / OR,
    Transform, Action; `FR-AUTO-281`) with plugin triggers under `+ Trigger`,
    plugin queries under `+ Value`, and plugin commands under `+ Action`
  - Follows the `toolbar` guidance: `role="toolbar"`, `focusgroup="toolbar wrap"`,
    `role="group"`, `role="separator"`, and roving-tabindex fallback only when
    native `focusgroup` is unsupported.
-->
<script module lang="ts">
  import type { FlowPaletteGroup } from '@/lib/models/automations/flowGraph'

  export type ToolbarPaletteMode = 'trigger' | 'value' | 'transform' | 'action'

  export const TRIGGER_PALETTE_GROUPS: readonly FlowPaletteGroup[] = [
    'Triggers',
    'Plugin Triggers',
  ]

  export const VALUE_PALETTE_GROUPS: readonly FlowPaletteGroup[] = [
    'Values',
    'Plugin Queries',
  ]

  export const TRANSFORM_PALETTE_GROUPS: readonly FlowPaletteGroup[] = [
    'Lists & Tables',
    'Objects & Composition',
    'Math & Branching',
    'Text & Dates',
  ]

  export const ACTION_PALETTE_GROUPS: readonly FlowPaletteGroup[] = [
    'Write Page Value',
    'Plugin Calls',
  ]

  export function toolbarPaletteGroupsFor(
    mode: ToolbarPaletteMode,
  ): readonly FlowPaletteGroup[] {
    if (mode === 'trigger') return TRIGGER_PALETTE_GROUPS
    if (mode === 'value') return VALUE_PALETTE_GROUPS
    if (mode === 'transform') return TRANSFORM_PALETTE_GROUPS
    return ACTION_PALETTE_GROUPS
  }
</script>

<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    type AddableNodeKind,
    MAX_FLOW_NODES,
  } from '@/lib/models/automations/flowGraph'
  import FlowIcon from './FlowIcon.svelte'

  interface Props {
    zoom: number
    canEdit: boolean
    isFormula: boolean
    inMapScope?: boolean
    atNodeLimit: boolean
    prefersReducedMotion: boolean
    wireMotionPaused: boolean
    onzoomstep: (direction: 1 | -1) => void
    onresetzoom: () => void
    onfit: () => void
    ontidy: () => void
    ontogglewiremotion: () => void
    onaddstep: (kind: AddableNodeKind) => void
    onopenfilteredpalette: (mode: ToolbarPaletteMode, anchor: HTMLElement) => void
  }

  let {
    zoom,
    canEdit,
    isFormula,
    inMapScope = false,
    atNodeLimit,
    prefersReducedMotion,
    wireMotionPaused,
    onzoomstep,
    onresetzoom,
    onfit,
    ontidy,
    ontogglewiremotion,
    onaddstep,
    onopenfilteredpalette,
  }: Props = $props()

  let containerEl = $state<HTMLDivElement | null>(null)
  let toolbarEl = $state<HTMLDivElement | null>(null)
  let blockBarEl = $state<HTMLDivElement | null>(null)
  let triggerBtnEl = $state<HTMLButtonElement | null>(null)
  let valueBtnEl = $state<HTMLButtonElement | null>(null)
  let transformBtnEl = $state<HTMLButtonElement | null>(null)
  let actionBtnEl = $state<HTMLButtonElement | null>(null)

  const triggerDisabled = $derived(isFormula || inMapScope || atNodeLimit)
  const logicDisabled = $derived((isFormula && !inMapScope) || atNodeLimit)
  const actionDisabled = $derived(inMapScope || atNodeLimit)

  function wireToolbarRoving(bar: HTMLDivElement): () => void {
    const getItems = () =>
      [...bar.querySelectorAll<HTMLButtonElement>('button')].filter(
        (b) => b.getAttribute('aria-hidden') !== 'true',
      )
    const items = getItems()
    items.forEach((btn, idx) => {
      btn.tabIndex = idx === 0 ? 0 : -1
    })
    const onFocusIn = (event: FocusEvent) => {
      const list = getItems()
      const target = event.target as HTMLButtonElement | null
      if (target && list.includes(target)) {
        for (const btn of list) btn.tabIndex = btn === target ? 0 : -1
      }
    }
    const onBarKeyDown = (event: KeyboardEvent) => {
      const list = getItems()
      if (list.length === 0) return
      const idx = list.indexOf(document.activeElement as HTMLButtonElement)
      if (idx === -1) return
      const rtl = getComputedStyle(bar).direction === 'rtl'
      let next = -1
      if (event.key === 'ArrowRight') next = (idx + (rtl ? -1 : 1) + list.length) % list.length
      else if (event.key === 'ArrowLeft')
        next = (idx + (rtl ? 1 : -1) + list.length) % list.length
      else if (event.key === 'Home') next = 0
      else if (event.key === 'End') next = list.length - 1
      if (next >= 0) {
        event.preventDefault()
        list.forEach((btn, i) => {
          btn.tabIndex = i === next ? 0 : -1
        })
        list[next]?.focus()
      }
    }
    bar.addEventListener('focusin', onFocusIn)
    bar.addEventListener('keydown', onBarKeyDown)
    return () => {
      bar.removeEventListener('focusin', onFocusIn)
      bar.removeEventListener('keydown', onBarKeyDown)
    }
  }

  // toolbar guide: roving-tabindex fallback only when native focusgroup is unsupported.
  $effect(() => {
    if (typeof HTMLElement === 'undefined' || 'focusGroup' in HTMLElement.prototype) return
    const bar = toolbarEl
    if (!bar) return
    return wireToolbarRoving(bar)
  })

  $effect(() => {
    if (typeof HTMLElement === 'undefined' || 'focusGroup' in HTMLElement.prototype) return
    const bar = blockBarEl
    if (!bar) return
    return wireToolbarRoving(bar)
  })

  export function getClearance(): number {
    if (!containerEl) return 76
    const rect = containerEl.getBoundingClientRect()
    return rect.height > 0 ? Math.ceil(rect.height) + 28 : 76
  }

  export function getButtonAnchor(
    kind: ToolbarPaletteMode,
  ): HTMLButtonElement | null {
    if (kind === 'trigger') return triggerBtnEl
    if (kind === 'value') return valueBtnEl
    if (kind === 'transform') return transformBtnEl
    return actionBtnEl
  }
</script>

<div class="flow-canvas-bottom-bar" bind:this={containerEl}>
  <div
    class="flow-controls-island flow-toolbar"
    role="toolbar"
    {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
    aria-label="Canvas controls"
    bind:this={toolbarEl}
  >
    <div class="flow-controls-group" role="group" aria-label="Zoom">
      <button
        type="button"
        class="flow-tool-btn has-key"
        aria-label="Zoom out"
        title="Zoom out (-)"
        onclick={() => onzoomstep(-1)}
      >
        <FlowIcon name="zoom-out" size={15} />
        <span class="flow-tool-key" aria-hidden="true">-</span>
      </button>
      <button
        type="button"
        class="flow-tool-btn flow-zoom-readout"
        aria-label="Reset zoom"
        title="Reset zoom (0)"
        onclick={onresetzoom}
      >
        <span>{Math.round(zoom * 100)}%</span>
      </button>
      <button
        type="button"
        class="flow-tool-btn has-key"
        aria-label="Zoom in"
        title="Zoom in (+)"
        onclick={() => onzoomstep(1)}
      >
        <FlowIcon name="zoom-in" size={15} />
        <span class="flow-tool-key" aria-hidden="true">+</span>
      </button>
      <button
        type="button"
        class="flow-tool-btn has-key"
        aria-label="Fit flow to view"
        title="Fit to view (F)"
        onclick={onfit}
      >
        <FlowIcon name="fit" size={15} />
        <span>Fit</span>
        <span class="flow-tool-key" aria-hidden="true">F</span>
      </button>
    </div>
    {#if canEdit}
      <span class="flow-controls-separator" role="separator" aria-orientation="vertical"></span>
      <div class="flow-controls-group" role="group" aria-label="Layout">
        <button
          type="button"
          class="flow-tool-btn has-key"
          aria-label="Tidy layout"
          title="Tidy layout (T)"
          onclick={ontidy}
        >
          <FlowIcon name="tidy" size={15} />
          <span>Tidy</span>
          <span class="flow-tool-key" aria-hidden="true">T</span>
        </button>
      </div>
    {/if}
    {#if !prefersReducedMotion}
      <span class="flow-controls-separator" role="separator" aria-orientation="vertical"></span>
      <div class="flow-controls-group" role="group" aria-label="Wire motion">
        <button
          type="button"
          class="flow-tool-btn"
          aria-label={wireMotionPaused ? 'Play wire flow animation' : 'Pause wire flow animation'}
          title={wireMotionPaused ? 'Play wire flow animation' : 'Pause wire flow animation'}
          onclick={ontogglewiremotion}
        >
          <FlowIcon name={wireMotionPaused ? 'play' : 'pause'} size={14} />
        </button>
      </div>
    {/if}
  </div>

  {#if canEdit}
    <div
      class="flow-controls-island flow-block-bar"
      role="toolbar"
      {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
      aria-label="Add blocks"
      bind:this={blockBarEl}
    >
      <div class="flow-controls-group" role="group" aria-label="Triggers and inputs">
        <button
          type="button"
          class="flow-tool-btn has-key"
          bind:this={triggerBtnEl}
          aria-label="Add Trigger"
          title={inMapScope
            ? 'Triggers run on the outer flow (Each item anchors this Map List)'
            : isFormula
              ? 'Convert Formula to Flow to add triggers'
              : atNodeLimit
                ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
                : 'Add a page, schedule, or plugin Trigger (1)'}
          aria-disabled={triggerDisabled ? 'true' : undefined}
          onclick={(event) => {
            if (triggerDisabled) return
            onopenfilteredpalette('trigger', event.currentTarget)
          }}
        >
          <Icon name="plus" size={12} />
          <span>Trigger</span>
          <span class="flow-tool-key" aria-hidden="true">1</span>
        </button>
        <button
          type="button"
          class="flow-tool-btn has-key"
          bind:this={valueBtnEl}
          aria-label="Add Value"
          title={atNodeLimit
            ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
            : 'Add a Value block, Text Template, or Plugin Query (2)'}
          aria-disabled={atNodeLimit ? 'true' : undefined}
          onclick={(event) => {
            if (atNodeLimit) return
            onopenfilteredpalette('value', event.currentTarget)
          }}
        >
          <Icon name="plus" size={12} />
          <span>Value</span>
          <span class="flow-tool-key" aria-hidden="true">2</span>
        </button>
      </div>
      <span class="flow-controls-separator" role="separator" aria-orientation="vertical"></span>
      <div class="flow-controls-group" role="group" aria-label="Logic">
        <button
          type="button"
          class="flow-tool-btn has-key"
          aria-label="Add Condition"
          title={isFormula && !inMapScope
            ? 'Conditions are not available in Formula mode'
            : atNodeLimit
              ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
              : 'Add an atomic Condition block (3)'}
          aria-disabled={logicDisabled ? 'true' : undefined}
          onclick={() => {
            if (!logicDisabled) onaddstep('condition')
          }}
        >
          <Icon name="plus" size={12} />
          <span>Condition</span>
          <span class="flow-tool-key" aria-hidden="true">3</span>
        </button>
        <button
          type="button"
          class="flow-tool-btn has-key"
          aria-label="Add Logic Gate (AND / OR)"
          title={isFormula && !inMapScope
            ? 'Logic Gates are not available in Formula mode'
            : atNodeLimit
              ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
              : 'Add an AND / OR / NOT Logic Gate (4)'}
          aria-disabled={logicDisabled ? 'true' : undefined}
          onclick={() => {
            if (!logicDisabled) onaddstep('logic_gate')
          }}
        >
          <Icon name="plus" size={12} />
          <span>AND / OR</span>
          <span class="flow-tool-key" aria-hidden="true">4</span>
        </button>
      </div>
      <span class="flow-controls-separator" role="separator" aria-orientation="vertical"></span>
      <div class="flow-controls-group" role="group" aria-label="Transforms and actions">
        <button
          type="button"
          class="flow-tool-btn has-key"
          bind:this={transformBtnEl}
          aria-label="Add Transform"
          title={atNodeLimit
            ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
            : 'Add a Data Transform block (5)'}
          aria-disabled={atNodeLimit ? 'true' : undefined}
          onclick={(event) => {
            if (atNodeLimit) return
            onopenfilteredpalette('transform', event.currentTarget)
          }}
        >
          <Icon name="plus" size={12} />
          <span>Transform</span>
          <span class="flow-tool-key" aria-hidden="true">5</span>
        </button>
        <button
          type="button"
          class="flow-tool-btn has-key"
          bind:this={actionBtnEl}
          aria-label="Add Action"
          title={inMapScope
            ? 'Actions run outside Map List — return mapped items and connect Result to a reference block Set port'
            : atNodeLimit
              ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
              : 'Write a page value or run a plugin command (6)'}
          aria-disabled={actionDisabled ? 'true' : undefined}
          onclick={(event) => {
            if (actionDisabled) return
            onopenfilteredpalette('action', event.currentTarget)
          }}
        >
          <Icon name="plus" size={12} />
          <span>Action</span>
          <span class="flow-tool-key" aria-hidden="true">6</span>
        </button>
      </div>
    </div>
  {/if}
</div>
