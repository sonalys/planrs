<script lang="ts" module>
  import type { IconName } from "@/lib/components/common/icons";
  import type { CanvasBlockKind } from "@/lib/models/canvas/canvasBlock";

  export const BLOCK_ICONS: Record<CanvasBlockKind, IconName> = {
    image: "image",
    file: "file",
    link: "link",
    table: "table",
    checklist: "checklist",
    view: "block-view",
    list: "list",
    dict: "dict",
  };
</script>

<script lang="ts">
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import {
    CANVAS_BLOCK_KINDS,
    CANVAS_BLOCK_LABELS,
  } from "@/lib/models/canvas/canvasBlock";
  import { INSERT_KEY } from "./canvasKeyboard";

  interface Props {
    uid: string;
    class?: string;
    shortcutKey?: string;
    fallbackAnchor?: HTMLElement | null;
    onChoose: (kind: CanvasBlockKind) => void;
    onPasteImage?: () => void;
    onFocusSurface: () => void;
    onOpen?: () => void;
  }

  let {
    uid,
    class: className = "",
    shortcutKey = INSERT_KEY,
    fallbackAnchor = null,
    onChoose,
    onPasteImage,
    onFocusSurface,
    onOpen,
  }: Props = $props();

  const insertTriggerId = $derived(`${uid}-insert`);
  const insertMenuId = $derived(`${uid}-insert-menu`);

  let insertTrigger = $state<HTMLButtonElement | null>(null);
  let activeAnchor = $state<HTMLElement | null>(null);
  let insertMenuEl = $state<HTMLDivElement | null>(null);
  let insertOpen = $state(false);
  let insertEnter = $state(false);
  let insertFromKey = $state(false);

  function resolveVisibleAnchor(preferred?: HTMLElement | null): HTMLElement | null {
    if (preferred && preferred.offsetParent !== null) return preferred;
    if (insertTrigger && insertTrigger.offsetParent !== null) return insertTrigger;
    if (fallbackAnchor && fallbackAnchor.offsetParent !== null) return fallbackAnchor;
    return preferred ?? insertTrigger ?? fallbackAnchor;
  }

  export function openFromKeyboard(fromKey: boolean): void {
    activeAnchor = resolveVisibleAnchor();
    insertEnter = true;
    insertFromKey = fromKey;
    if (!insertOpen) {
      insertOpen = true;
      onOpen?.();
    } else {
      insertMenuEl
        ?.querySelector<HTMLButtonElement>("[data-canvas-insert-kind]")
        ?.focus({ preventScroll: true });
    }
  }

  export function openFromAnchor(
    anchor: HTMLElement | null,
    fromKeyboard: boolean,
  ): void {
    activeAnchor = resolveVisibleAnchor(anchor);
    insertEnter = fromKeyboard;
    insertFromKey = false;
    if (!insertOpen) {
      insertOpen = true;
      onOpen?.();
    } else {
      insertMenuEl
        ?.querySelector<HTMLButtonElement>("[data-canvas-insert-kind]")
        ?.focus({ preventScroll: true });
    }
  }

  function toggleMenu(fromKeyboard: boolean): void {
    if (insertOpen) {
      insertOpen = false;
      return;
    }
    activeAnchor = resolveVisibleAnchor(insertTrigger);
    insertEnter = fromKeyboard;
    insertFromKey = false;
    insertOpen = true;
    onOpen?.();
  }

  function chooseInsert(kind: CanvasBlockKind): void {
    insertOpen = false;
    onFocusSurface();
    onChoose(kind);
  }

  function choosePasteImage(): void {
    insertOpen = false;
    onFocusSurface();
    onPasteImage?.();
  }

  function handleTriggerKeydown(event: KeyboardEvent): void {
    if (event.key === "Enter" || event.key === " ") {
      insertEnter = true;
      insertFromKey = false;
      return;
    }
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    event.stopPropagation();
    if (insertOpen) {
      insertMenuEl
        ?.querySelector<HTMLButtonElement>("[data-canvas-insert-kind]")
        ?.focus({ preventScroll: true });
      return;
    }
    toggleMenu(true);
  }
</script>

<button
  bind:this={insertTrigger}
  id={insertTriggerId}
  type="button"
  class={`canvas-tool ${className}`.trim()}
  class:active={insertOpen}
  aria-label="Insert"
  aria-keyshortcuts={shortcutKey}
  aria-haspopup="menu"
  aria-expanded={insertOpen}
  aria-controls={insertOpen ? insertMenuId : undefined}
  title="Insert"
  data-canvas-insert
  onpointerdown={() => {
    insertEnter = false;
    insertFromKey = false;
  }}
  onkeydown={handleTriggerKeydown}
  onclick={(event) => toggleMenu(event.detail === 0)}
>
  <Icon name="insert" size={16} />
  <span class="canvas-tool-key" aria-hidden="true">{shortcutKey}</span>
</button>
{#if insertOpen}
  <FloatingMenu
    bind:element={insertMenuEl}
    id={insertMenuId}
    class="canvas-insert-menu"
    anchor={activeAnchor ?? insertTrigger}
    placement="bottom-start"
    gap={6}
    mode="menu"
    initialFocus={insertEnter ? "first" : "none"}
    restoreFocus={insertFromKey ? "none" : "escape"}
    ariaLabelledBy={insertTriggerId}
    onclose={(reason) => {
      insertOpen = false;
      if (reason === "escape" && insertFromKey) {
        onFocusSurface();
      }
    }}
  >
    <div class="canvas-insert-items">
      {#each CANVAS_BLOCK_KINDS as kind (kind)}
        <button
          type="button"
          role="menuitem"
          data-canvas-insert-kind={kind}
          onclick={() => chooseInsert(kind)}
        >
          <Icon name={BLOCK_ICONS[kind]} size={16} />
          <span>{CANVAS_BLOCK_LABELS[kind]}</span>
        </button>
      {/each}
      {#if onPasteImage}
        <span class="canvas-menu-divider" role="separator"></span>
        <button
          type="button"
          role="menuitem"
          data-canvas-paste-image
          onclick={choosePasteImage}
        >
          <Icon name="clipboard" size={16} />
          <span>Paste image</span>
        </button>
      {/if}
    </div>
  </FloatingMenu>
{/if}
