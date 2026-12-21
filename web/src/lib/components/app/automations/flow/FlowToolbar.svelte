<script module lang="ts">
  import type { FlowPaletteGroup } from "@/lib/models/automations/flowGraph";

  export type ToolbarPaletteMode = "trigger" | "value" | "transform" | "action";

  export const TRIGGER_PALETTE_GROUPS: readonly FlowPaletteGroup[] = [
    "Triggers",
    "Plugin Triggers",
  ];

  export const VALUE_PALETTE_GROUPS: readonly FlowPaletteGroup[] = [
    "Values",
    "Plugin Queries",
  ];

  export const TRANSFORM_PALETTE_GROUPS: readonly FlowPaletteGroup[] = [
    "Lists & Tables",
    "Objects & Composition",
    "Math & Branching",
    "Text & Dates",
  ];

  export const ACTION_PALETTE_GROUPS: readonly FlowPaletteGroup[] = [
    "Write Page Value",
    "Plugin Calls",
  ];

  export function toolbarPaletteGroupsFor(
    mode: ToolbarPaletteMode,
  ): readonly FlowPaletteGroup[] {
    if (mode === "trigger") return TRIGGER_PALETTE_GROUPS;
    if (mode === "value") return VALUE_PALETTE_GROUPS;
    if (mode === "transform") return TRANSFORM_PALETTE_GROUPS;
    return ACTION_PALETTE_GROUPS;
  }
</script>

<script lang="ts">
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import HistoryControls from "@/lib/components/common/HistoryControls.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import ZoomControl from "@/lib/components/common/ZoomControl.svelte";
  import {
    type AddableNodeKind,
    MAX_FLOW_NODES,
  } from "@/lib/models/automations/flowGraph";
  import FlowIcon from "./FlowIcon.svelte";

  interface Props {
    zoom: number;
    canEdit: boolean;
    isFormula: boolean;
    inMapScope?: boolean;
    atNodeLimit: boolean;
    prefersReducedMotion: boolean;
    wireMotionPaused: boolean;
    wireAnimationAvailable?: boolean;
    canUndo?: boolean;
    canRedo?: boolean;
    isMacPlatform?: boolean;
    onzoomstep: (direction: 1 | -1) => void;
    onresetzoom: () => void;
    onfit: () => void;
    ontidy: () => void;
    ontogglewiremotion: () => void;
    onundo?: () => void;
    onredo?: () => void;
    onaddstep: (kind: AddableNodeKind) => void;
    onopenfilteredpalette: (
      mode: ToolbarPaletteMode,
      anchor: HTMLElement,
    ) => void;
  }

  let {
    zoom,
    canEdit,
    isFormula,
    inMapScope = false,
    atNodeLimit,
    prefersReducedMotion,
    wireMotionPaused,
    wireAnimationAvailable = true,
    canUndo = false,
    canRedo = false,
    isMacPlatform = false,
    onzoomstep,
    onresetzoom,
    onfit,
    ontidy,
    ontogglewiremotion,
    onundo,
    onredo,
    onaddstep,
    onopenfilteredpalette,
  }: Props = $props();

  const uid = $props.id();
  const compactMenuId = `${uid}-add-block-list`;

  let containerEl = $state<HTMLDivElement | null>(null);
  let toolbarEl = $state<HTMLDivElement | null>(null);
  let blockBarEl = $state<HTMLDivElement | null>(null);
  let triggerBtnEl = $state<HTMLButtonElement | null>(null);
  let valueBtnEl = $state<HTMLButtonElement | null>(null);
  let transformBtnEl = $state<HTMLButtonElement | null>(null);
  let actionBtnEl = $state<HTMLButtonElement | null>(null);
  let compactAddBtnEl = $state<HTMLButtonElement | null>(null);
  let compactMenuOpen = $state(false);
  let compactMenuEnter = $state(false);

  const triggerDisabled = $derived(isFormula || inMapScope || atNodeLimit);
  const logicDisabled = $derived((isFormula && !inMapScope) || atNodeLimit);
  const actionDisabled = $derived(inMapScope || atNodeLimit);

  function closeCompactMenu(): void {
    compactMenuOpen = false;
  }

  function handleCompactTriggerClick(event: MouseEvent): void {
    compactMenuEnter = event.detail === 0;
    compactMenuOpen = !compactMenuOpen;
  }

  function pickCompactPalette(mode: ToolbarPaletteMode): void {
    closeCompactMenu();
    const anchor = compactAddBtnEl ?? containerEl;
    if (anchor) onopenfilteredpalette(mode, anchor);
  }

  function pickCompactStep(kind: AddableNodeKind): void {
    closeCompactMenu();
    onaddstep(kind);
  }

  function wireToolbarRoving(bar: HTMLDivElement): () => void {
    const getItems = () =>
      [...bar.querySelectorAll<HTMLButtonElement>("button")].filter(
        (b) => b.getAttribute("aria-hidden") !== "true",
      );
    const items = getItems();
    items.forEach((btn, idx) => {
      btn.tabIndex = idx === 0 ? 0 : -1;
    });
    const onFocusIn = (event: FocusEvent) => {
      const list = getItems();
      const target = event.target as HTMLButtonElement | null;
      if (target && list.includes(target)) {
        for (const btn of list) btn.tabIndex = btn === target ? 0 : -1;
      }
    };
    const onBarKeyDown = (event: KeyboardEvent) => {
      const list = getItems();
      if (list.length === 0) return;
      const idx = list.indexOf(document.activeElement as HTMLButtonElement);
      if (idx === -1) return;
      const rtl = getComputedStyle(bar).direction === "rtl";
      let next = -1;
      if (event.key === "ArrowRight")
        next = (idx + (rtl ? -1 : 1) + list.length) % list.length;
      else if (event.key === "ArrowLeft")
        next = (idx + (rtl ? 1 : -1) + list.length) % list.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = list.length - 1;
      if (next >= 0) {
        event.preventDefault();
        list.forEach((btn, i) => {
          btn.tabIndex = i === next ? 0 : -1;
        });
        list[next]?.focus();
      }
    };
    bar.addEventListener("focusin", onFocusIn);
    bar.addEventListener("keydown", onBarKeyDown);
    return () => {
      bar.removeEventListener("focusin", onFocusIn);
      bar.removeEventListener("keydown", onBarKeyDown);
    };
  }
  $effect(() => {
    if (
      typeof HTMLElement === "undefined" ||
      "focusGroup" in HTMLElement.prototype
    )
      return;
    const bar = toolbarEl;
    if (!bar) return;
    return wireToolbarRoving(bar);
  });

  $effect(() => {
    if (
      typeof HTMLElement === "undefined" ||
      "focusGroup" in HTMLElement.prototype
    )
      return;
    const bar = blockBarEl;
    if (!bar) return;
    return wireToolbarRoving(bar);
  });

  export function openCompactAddMenu(): boolean {
    if (
      atNodeLimit ||
      !compactAddBtnEl ||
      compactAddBtnEl.offsetParent === null
    ) {
      return false;
    }
    compactMenuOpen = !compactMenuOpen;
    return true;
  }

  export function closeCompactAddMenu(): void {
    closeCompactMenu();
  }

  let cachedClearance = 76;
  let hasMeasuredClearance = false;

  $effect(() => {
    const el = containerEl;
    if (!el) {
      cachedClearance = 76;
      hasMeasuredClearance = false;
      return;
    }
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const box = Array.isArray(entry.borderBoxSize)
          ? entry.borderBoxSize[0]
          : entry.borderBoxSize;
        const h = box?.blockSize || entry.contentRect.height || 0;
        if (h > 0) {
          cachedClearance = Math.ceil(h) + 28;
          hasMeasuredClearance = true;
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  });

  export function getClearance(): number {
    if (!containerEl) return 76;
    if (hasMeasuredClearance) return cachedClearance;
    const rect = containerEl.getBoundingClientRect();
    if (rect.height > 0) {
      cachedClearance = Math.ceil(rect.height) + 28;
      hasMeasuredClearance = true;
      return cachedClearance;
    }
    return 76;
  }

  export function getButtonAnchor(
    kind: ToolbarPaletteMode,
  ): HTMLButtonElement | null {
    const primary =
      kind === "trigger"
        ? triggerBtnEl
        : kind === "value"
          ? valueBtnEl
          : kind === "transform"
            ? transformBtnEl
            : actionBtnEl;
    if (primary && primary.offsetParent !== null) return primary;
    if (compactAddBtnEl && compactAddBtnEl.offsetParent !== null)
      return compactAddBtnEl;
    return primary ?? compactAddBtnEl;
  }
</script>

<div class="flow-canvas-bottom-bar" bind:this={containerEl}>
  {#if canEdit && onundo && onredo}
    <HistoryControls
      class="flow-history-island"
      {canUndo}
      {canRedo}
      {isMacPlatform}
      {onundo}
      {onredo}
    />
  {/if}

  <div class="flow-canvas-bottom-row">
    <div
      class="flow-controls-island flow-toolbar"
      role="toolbar"
      {...{ focusgroup: "toolbar wrap" } as Record<string, string>}
      aria-label="Canvas controls"
      bind:this={toolbarEl}
    >
      <ZoomControl
        variant="inline"
        class="flow-zoom-group"
        {zoom}
        {onzoomstep}
        {onresetzoom}
        zoomOutTitle="Zoom out (-)"
        resetTitle="Reset zoom (0)"
        zoomInTitle="Zoom in (+)"
      />
      <span
        class="flow-controls-separator"
        role="separator"
        aria-orientation="vertical"
      ></span>
      <div class="flow-controls-group" role="group" aria-label="View">
        <button
          type="button"
          class="flow-tool-btn has-key"
          aria-label="Fit flow to view"
          aria-keyshortcuts="f"
          title="Fit to view"
          onclick={onfit}
        >
          <FlowIcon name="fit" size={15} />
          <span class="flow-tool-label">Fit</span>
          <span class="flow-tool-key" aria-hidden="true">F</span>
        </button>
        {#if canEdit}
          <button
            type="button"
            class="flow-tool-btn has-key"
            aria-label="Tidy layout"
            aria-keyshortcuts="t"
            title="Tidy layout"
            onclick={ontidy}
          >
            <FlowIcon name="tidy" size={15} />
            <span class="flow-tool-label">Tidy</span>
            <span class="flow-tool-key" aria-hidden="true">T</span>
          </button>
        {/if}
      </div>
      {#if !prefersReducedMotion && wireAnimationAvailable}
        <span
          class="flow-controls-separator"
          role="separator"
          aria-orientation="vertical"
        ></span>
        <div class="flow-controls-group" role="group" aria-label="Wire motion">
          <button
            type="button"
            class="flow-tool-btn"
            aria-label={wireMotionPaused
              ? "Play wire flow animation"
              : "Pause wire flow animation"}
            title={wireMotionPaused
              ? "Play wire flow animation"
              : "Pause wire flow animation"}
            onclick={ontogglewiremotion}
          >
            <FlowIcon name={wireMotionPaused ? "play" : "pause"} size={14} />
          </button>
        </div>
      {/if}
    </div>

    {#if canEdit}
      <div class="flow-controls-island flow-block-add-compact">
        <button
          bind:this={compactAddBtnEl}
          type="button"
          class="flow-tool-btn has-key flow-block-compact-trigger"
          aria-label="Add block"
          aria-keyshortcuts="a"
          aria-haspopup="menu"
          aria-expanded={compactMenuOpen ? "true" : "false"}
          aria-controls={compactMenuOpen ? compactMenuId : undefined}
          title={atNodeLimit
            ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
            : "Add block"}
          aria-disabled={atNodeLimit ? "true" : undefined}
          onclick={(event) => {
            if (atNodeLimit) return;
            handleCompactTriggerClick(event);
          }}
        >
          <Icon name="plus" size={14} />
          <span>Add</span>
          <span class="flow-tool-key" aria-hidden="true">A</span>
        </button>
        {#if compactMenuOpen}
          <FloatingMenu
            id={compactMenuId}
            class="flow-compact-add-popover"
            anchor={compactAddBtnEl}
            placement="top-start"
            gap={8}
            mode="menu"
            initialFocus={compactMenuEnter ? "first" : "container"}
            restoreFocus="escape"
            ariaLabel="Add block"
            onclose={closeCompactMenu}
          >
            <button
              type="button"
              role="menuitem"
              class="flow-compact-add-item"
              disabled={triggerDisabled}
              onclick={() => {
                if (!triggerDisabled) pickCompactPalette("trigger");
              }}
            >
              <Icon name="plus" size={13} />
              <span>Trigger</span>
              <span class="flow-compact-add-key" aria-hidden="true">1</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="flow-compact-add-item"
              disabled={atNodeLimit}
              onclick={() => {
                if (!atNodeLimit) pickCompactPalette("value");
              }}
            >
              <Icon name="plus" size={13} />
              <span>Value</span>
              <span class="flow-compact-add-key" aria-hidden="true">2</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="flow-compact-add-item"
              disabled={logicDisabled}
              onclick={() => {
                if (!logicDisabled) pickCompactStep("condition");
              }}
            >
              <Icon name="plus" size={13} />
              <span>Condition</span>
              <span class="flow-compact-add-key" aria-hidden="true">3</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="flow-compact-add-item"
              disabled={logicDisabled}
              onclick={() => {
                if (!logicDisabled) pickCompactStep("logic_gate");
              }}
            >
              <Icon name="plus" size={13} />
              <span>AND / OR</span>
              <span class="flow-compact-add-key" aria-hidden="true">4</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="flow-compact-add-item"
              disabled={atNodeLimit}
              onclick={() => {
                if (!atNodeLimit) pickCompactPalette("transform");
              }}
            >
              <Icon name="plus" size={13} />
              <span>Transform</span>
              <span class="flow-compact-add-key" aria-hidden="true">5</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="flow-compact-add-item"
              disabled={actionDisabled}
              onclick={() => {
                if (!actionDisabled) pickCompactPalette("action");
              }}
            >
              <Icon name="plus" size={13} />
              <span>Action</span>
              <span class="flow-compact-add-key" aria-hidden="true">6</span>
            </button>
          </FloatingMenu>
        {/if}
      </div>
      <div
        class="flow-controls-island flow-block-bar"
        role="toolbar"
        {...{ focusgroup: "toolbar wrap" } as Record<string, string>}
        aria-label="Add blocks"
        bind:this={blockBarEl}
      >
        <div
          class="flow-controls-group"
          role="group"
          aria-label="Triggers and inputs"
        >
          <button
            type="button"
            class="flow-tool-btn has-key"
            bind:this={triggerBtnEl}
            aria-label="Add Trigger"
            aria-keyshortcuts="1"
            title={inMapScope
              ? "Triggers run on the outer flow (Each item anchors this Map List)"
              : isFormula
                ? "Convert Formula to Flow to add triggers"
                : atNodeLimit
                  ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
                  : "Add a page, schedule, or plugin Trigger"}
            aria-disabled={triggerDisabled ? "true" : undefined}
            onclick={(event) => {
              if (triggerDisabled) return;
              onopenfilteredpalette("trigger", event.currentTarget);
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
            aria-keyshortcuts="2"
            title={atNodeLimit
              ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
              : "Add a Value block, Text Template, or Plugin Query"}
            aria-disabled={atNodeLimit ? "true" : undefined}
            onclick={(event) => {
              if (atNodeLimit) return;
              onopenfilteredpalette("value", event.currentTarget);
            }}
          >
            <Icon name="plus" size={12} />
            <span>Value</span>
            <span class="flow-tool-key" aria-hidden="true">2</span>
          </button>
        </div>
        <span
          class="flow-controls-separator"
          role="separator"
          aria-orientation="vertical"
        ></span>
        <div class="flow-controls-group" role="group" aria-label="Logic">
          <button
            type="button"
            class="flow-tool-btn has-key"
            aria-label="Add Condition"
            aria-keyshortcuts="3"
            title={isFormula && !inMapScope
              ? "Conditions are not available in Formula mode"
              : atNodeLimit
                ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
                : "Add an atomic Condition block"}
            aria-disabled={logicDisabled ? "true" : undefined}
            onclick={() => {
              if (!logicDisabled) onaddstep("condition");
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
            aria-keyshortcuts="4"
            title={isFormula && !inMapScope
              ? "Logic Gates are not available in Formula mode"
              : atNodeLimit
                ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
                : "Add an AND / OR / NOT Logic Gate"}
            aria-disabled={logicDisabled ? "true" : undefined}
            onclick={() => {
              if (!logicDisabled) onaddstep("logic_gate");
            }}
          >
            <Icon name="plus" size={12} />
            <span>AND / OR</span>
            <span class="flow-tool-key" aria-hidden="true">4</span>
          </button>
        </div>
        <span
          class="flow-controls-separator"
          role="separator"
          aria-orientation="vertical"
        ></span>
        <div
          class="flow-controls-group"
          role="group"
          aria-label="Transforms and actions"
        >
          <button
            type="button"
            class="flow-tool-btn has-key"
            bind:this={transformBtnEl}
            aria-label="Add Transform"
            aria-keyshortcuts="5"
            title={atNodeLimit
              ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
              : "Add a Data Transform block"}
            aria-disabled={atNodeLimit ? "true" : undefined}
            onclick={(event) => {
              if (atNodeLimit) return;
              onopenfilteredpalette("transform", event.currentTarget);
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
            aria-keyshortcuts="6"
            title={inMapScope
              ? "Actions run outside Map List — return mapped items and connect Result to a reference block Set port"
              : atNodeLimit
                ? `Maximum of ${MAX_FLOW_NODES} blocks reached`
                : "Write a page value or run a plugin command"}
            aria-disabled={actionDisabled ? "true" : undefined}
            onclick={(event) => {
              if (actionDisabled) return;
              onopenfilteredpalette("action", event.currentTarget);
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
</div>
