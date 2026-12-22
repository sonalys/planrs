<script lang="ts">
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import {
    CANVAS_ARROW_STYLES,
    type CanvasArrowStyle,
  } from "@/lib/models/canvas/canvas";
  import type { CanvasBlockKind } from "@/lib/models/canvas/canvasBlock";
  import type { Tool } from "./canvasGestures";
  import {
    getAddPageKey,
    getInsertKey,
    getTools,
    type TOOLS,
  } from "./canvasKeyboard";
  import CanvasInsertMenu from "./CanvasInsertMenu.svelte";

  interface Props {
    uid: string;
    canWrite: boolean;
    tool: Tool;
    arrowStyle: CanvasArrowStyle;
    nextPanelOpen: boolean;
    addPageOpen?: boolean;
    hasInsert: boolean;
    hasPin?: boolean;
    onChooseTool: (tool: Tool) => void;
    onAddFromPage: () => void;
    onInsert: (kind: CanvasBlockKind) => void;
    onPasteImage?: () => void;
    onOpenInsertMenu?: () => void;
    onOpenCompactMenu?: () => void;
    onFocusSurface: () => void;
  }

  let {
    uid,
    canWrite,
    tool,
    arrowStyle,
    nextPanelOpen,
    addPageOpen = false,
    hasInsert,
    hasPin = false,
    onChooseTool,
    onAddFromPage,
    onInsert,
    onPasteImage,
    onOpenInsertMenu,
    onOpenCompactMenu,
    onFocusSurface,
  }: Props = $props();

  const anchorPrefix = $derived(
    `--canvas-tool-${uid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
  );
  const compactMenuId = $derived(`${uid}-compact-add-menu`);
  const activeArrowMeta = $derived(
    CANVAS_ARROW_STYLES.find((entry) => entry.value === arrowStyle) ??
      CANVAS_ARROW_STYLES[2],
  );
  const toolsList = $derived(getTools(hasPin));
  const addPageKey = $derived(getAddPageKey(hasPin));
  const insertKey = $derived(getInsertKey(hasPin));
  const creationTools = $derived(
    toolsList.filter(
      (entry) => entry.tool !== "hand" && entry.tool !== "select",
    ),
  );
  const activeCreationEntry = $derived(
    creationTools.find((entry) => entry.tool === tool) ?? null,
  );

  let toolbarEl = $state<HTMLDivElement | null>(null);
  let insertMenuRef = $state<CanvasInsertMenu | null>(null);
  let compactTriggerEl = $state<HTMLButtonElement | null>(null);
  let compactMenuOpen = $state(false);
  let compactMenuEnter = $state(false);

  const hasNativeFocusgroup =
    typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype;

  $effect(() => {
    const bar = toolbarEl;
    if (!bar || hasNativeFocusgroup) return;
    const getItems = () =>
      [...bar.querySelectorAll<HTMLButtonElement>("button")].filter(
        (button) =>
          !button.disabled &&
          button.getAttribute("aria-hidden") !== "true" &&
          button.closest("[data-floating-menu-root]") === null &&
          (button.offsetParent !== null ||
            getComputedStyle(button).display !== "none"),
      );
    const syncInitial = () => {
      const list = getItems();
      if (!list.some((button) => button.tabIndex === 0)) {
        list.forEach((button, index) => {
          button.tabIndex = index === 0 ? 0 : -1;
        });
      }
    };
    syncInitial();

    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLButtonElement)) return;
      const list = getItems();
      if (!list.includes(target)) return;
      for (const button of list) {
        button.tabIndex = button === target ? 0 : -1;
      }
    };

    const handleKeydown = (event: KeyboardEvent) => {
      const list = getItems();
      if (list.length === 0) return;
      const current = list.indexOf(document.activeElement as HTMLButtonElement);
      if (current < 0) return;
      const rtl =
        typeof getComputedStyle === "function" &&
        getComputedStyle(bar).direction === "rtl";
      let next = -1;
      if (event.key === "ArrowRight") {
        next = (current + (rtl ? -1 : 1) + list.length) % list.length;
      } else if (event.key === "ArrowLeft") {
        next = (current + (rtl ? 1 : -1) + list.length) % list.length;
      } else if (event.key === "Home") {
        next = 0;
      } else if (event.key === "End") {
        next = list.length - 1;
      }
      if (next < 0) return;
      event.preventDefault();
      event.stopPropagation();
      const target = list[next];
      if (!target) return;
      for (const button of list) {
        button.tabIndex = button === target ? 0 : -1;
      }
      target.focus({ preventScroll: true });
    };

    bar.addEventListener("focusin", handleFocusIn);
    bar.addEventListener("keydown", handleKeydown);
    return () => {
      bar.removeEventListener("focusin", handleFocusIn);
      bar.removeEventListener("keydown", handleKeydown);
    };
  });

  export function openInsertMenu(fromKey: boolean): void {
    compactMenuOpen = false;
    insertMenuRef?.openFromKeyboard(fromKey);
  }

  function hasPresetPopup(candidate: Tool): boolean {
    return (
      candidate === "pin" ||
      candidate === "rectangle" ||
      candidate === "ellipse" ||
      candidate === "diamond" ||
      candidate === "arrow" ||
      candidate === "text"
    );
  }
  function toolIcon(entry: (typeof TOOLS)[number]) {
    if (entry.tool === "select") return "pointer";
    if (entry.tool === "pin") return "map-pin";
    if (entry.tool === "arrow") return activeArrowMeta.icon;
    return entry.tool;
  }
  function toolTitle(entry: (typeof TOOLS)[number]): string {
    const base =
      entry.tool === "arrow"
        ? `Arrow (${activeArrowMeta.shortLabel})`
        : entry.label;
    if (!hasPresetPopup(entry.tool) || tool !== entry.tool) return base;
    return `${base} · Click again ${nextPanelOpen ? "to close style" : "for style"}`;
  }

  function toolKeyShortcuts(entry: (typeof TOOLS)[number]): string {
    return entry.digit ? `${entry.key} ${entry.digit}` : entry.key;
  }

  function toggleCompactMenu(event: MouseEvent): void {
    compactMenuEnter = event.detail === 0;
    const nextOpen = !compactMenuOpen;
    compactMenuOpen = nextOpen;
    if (nextOpen) onOpenCompactMenu?.();
  }

  function chooseCompactTool(nextTool: Tool): void {
    compactMenuOpen = false;
    onChooseTool(nextTool);
  }

  function chooseCompactAddPage(): void {
    compactMenuOpen = false;
    onAddFromPage();
  }

  function chooseCompactInsert(event: MouseEvent): void {
    compactMenuOpen = false;
    insertMenuRef?.openFromAnchor(compactTriggerEl, event.detail === 0);
  }
</script>

<div
  bind:this={toolbarEl}
  class="canvas-toolbar"
  role="toolbar"
  aria-label={hasPin ? "Map tools" : "Canvas tools"}
  {...{ focusgroup: "toolbar wrap" } as Record<string, string>}
>
  {#each toolsList as entry (entry.tool)}
    {#if canWrite || entry.tool === "hand" || entry.tool === "select"}
      {@const supportsPreset = hasPresetPopup(entry.tool)}
      {@const isActive = !addPageOpen && tool === entry.tool}
      {@const isCollapsible = entry.tool !== "hand" && entry.tool !== "select"}
      <button
        type="button"
        class="canvas-tool"
        class:canvas-toolbar-collapsible={isCollapsible}
        class:canvas-tool-arrow={entry.tool === "arrow"}
        class:active={isActive}
        aria-pressed={isActive}
        aria-expanded={supportsPreset && isActive ? nextPanelOpen : undefined}
        aria-label={entry.label}
        aria-keyshortcuts={toolKeyShortcuts(entry)}
        title={toolTitle(entry)}
        data-canvas-tool={entry.tool}
        style:anchor-name={supportsPreset
          ? `${anchorPrefix}-${entry.tool}`
          : undefined}
        onclick={() => onChooseTool(entry.tool)}
      >
        <Icon name={toolIcon(entry)} />
        <span class="canvas-tool-key" aria-hidden="true">
          {entry.digit ?? entry.key.toUpperCase()}
        </span>
      </button>
    {/if}
  {/each}
  {#if canWrite}
    <span
      class="canvas-toolbar-divider canvas-toolbar-collapsible"
      aria-hidden="true"
    ></span>
    <button
      type="button"
      class="canvas-tool canvas-toolbar-collapsible"
      class:active={addPageOpen}
      aria-expanded={addPageOpen}
      aria-label="Add an object from a page"
      aria-keyshortcuts={addPageKey}
      title="Add an object from a page"
      data-canvas-add-page
      onclick={onAddFromPage}
    >
      <Icon name="page" size={16} />
      <span class="canvas-tool-key" aria-hidden="true">{addPageKey}</span>
    </button>
    {#if hasInsert}
      <CanvasInsertMenu
        bind:this={insertMenuRef}
        class="canvas-toolbar-collapsible"
        shortcutKey={insertKey}
        fallbackAnchor={compactTriggerEl}
        {uid}
        onChoose={onInsert}
        {onPasteImage}
        onOpen={onOpenInsertMenu}
        {onFocusSurface}
      />
    {/if}
    <div class="canvas-toolbar-compact-wrap">
      {#if activeCreationEntry}
        {@const activePreset = activeCreationEntry}
        {@const isActive = !addPageOpen && tool === activePreset.tool}
        <button
          type="button"
          class="canvas-tool canvas-toolbar-compact-active"
          class:canvas-tool-arrow={activePreset.tool === "arrow"}
          class:active={isActive}
          aria-pressed={isActive}
          aria-expanded={isActive ? nextPanelOpen : undefined}
          aria-label={`${activePreset.label} style`}
          title={toolTitle(activePreset)}
          data-canvas-tool={activePreset.tool}
          style:anchor-name={`${anchorPrefix}-${activePreset.tool}`}
          onclick={() => onChooseTool(activePreset.tool)}
        >
          <Icon name={toolIcon(activePreset)} />
          <span class="canvas-tool-key" aria-hidden="true">
            {activePreset.digit ?? activePreset.key.toUpperCase()}
          </span>
        </button>
      {/if}
      <span class="canvas-toolbar-divider" aria-hidden="true"></span>
      <button
        bind:this={compactTriggerEl}
        type="button"
        class="canvas-tool canvas-toolbar-compact-trigger"
        class:active={compactMenuOpen || addPageOpen}
        aria-label={hasPin ? "Add to map" : "Add to canvas"}
        aria-haspopup="menu"
        aria-expanded={compactMenuOpen}
        aria-controls={compactMenuOpen ? compactMenuId : undefined}
        title={hasPin ? "Add to map" : "Add to canvas"}
        data-canvas-compact-add
        onclick={toggleCompactMenu}
      >
        <Icon name="plus" size={14} />
        <span class="canvas-toolbar-compact-label">Add</span>
      </button>
      {#if compactMenuOpen}
        <FloatingMenu
          id={compactMenuId}
          class="canvas-compact-add-popover"
          anchor={compactTriggerEl}
          placement="bottom-start"
          gap={6}
          mode="menu"
          initialFocus={compactMenuEnter ? "first" : "container"}
          restoreFocus="escape"
          ariaLabel={hasPin ? "Add to map" : "Add to canvas"}
          onclose={() => {
            compactMenuOpen = false;
          }}
        >
          {#each creationTools as entry (entry.tool)}
            <button
              type="button"
              role="menuitem"
              class="canvas-compact-add-item"
              class:active={!addPageOpen && tool === entry.tool}
              data-canvas-compact-tool={entry.tool}
              onclick={() => chooseCompactTool(entry.tool)}
            >
              <Icon name={toolIcon(entry)} size={15} />
              <span>{entry.label}</span>
              <span class="canvas-compact-add-key" aria-hidden="true">
                {entry.digit ?? entry.key.toUpperCase()}
              </span>
            </button>
          {/each}
          <hr aria-hidden="true" />
          <button
            type="button"
            role="menuitem"
            class="canvas-compact-add-item"
            class:active={addPageOpen}
            data-canvas-compact-add-page
            onclick={chooseCompactAddPage}
          >
            <Icon name="page" size={15} />
            <span>Add from page</span>
            <span class="canvas-compact-add-key" aria-hidden="true">
              {addPageKey}
            </span>
          </button>
          {#if hasInsert}
            <button
              type="button"
              role="menuitem"
              class="canvas-compact-add-item"
              data-canvas-compact-insert
              onclick={chooseCompactInsert}
            >
              <Icon name="insert" size={15} />
              <span>Insert block…</span>
              <span class="canvas-compact-add-key" aria-hidden="true">
                {insertKey}
              </span>
            </button>
          {/if}
        </FloatingMenu>
      {/if}
    </div>
  {/if}
</div>
