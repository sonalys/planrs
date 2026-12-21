<script lang="ts">
  import {
    BLOCK_WIDTH_STEP,
    blockContainerMaxWidth,
    clampBlockWidth,
    type BlockAlign,
  } from "@/lib/table/blockLayout";

  interface Props {
    align: BlockAlign;
    side?: "start" | "end";
    variant?: "accent" | "edge";
    active?: boolean;
    focusable?: boolean;
    ariaLabel?: string;
    title?: string;
    getHost: () => HTMLElement | null;
    onResize: (width: number) => void;
    onCommit: (width: number) => void;
    onReset?: () => void;
  }

  let {
    align,
    side,
    variant = "accent",
    active = false,
    focusable = true,
    ariaLabel = "Resize table width",
    title,
    getHost,
    onResize,
    onCommit,
    onReset,
  }: Props = $props();

  let dragging = $state(false);
  let activePointerId: number | null = null;
  let startX = 0;
  let startWidth = 0;
  let maxWidth = 0;
  let lastWidth = 0;
  let didResize = false;

  const resolvedSide = $derived(
    side ?? (align === "right" ? "start" : "end"),
  );
  const resolvedTitle = $derived(
    title ??
      (focusable
        ? "Drag or use arrow keys to resize (double-click to reset)"
        : "Drag to resize width (double-click to reset)"),
  );

  function beginDrag(event: PointerEvent): void {
    if (event.button !== 0) return;
    const host = getHost();
    if (!host) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget as HTMLElement;
    try {
      target.setPointerCapture?.(event.pointerId);
    } catch {}
    activePointerId = event.pointerId;
    startX = event.clientX;
    startWidth = host.getBoundingClientRect().width;
    maxWidth = blockContainerMaxWidth(host);
    lastWidth = clampBlockWidth(startWidth, maxWidth);
    didResize = false;
    dragging = true;
  }

  function moveDrag(event: PointerEvent): void {
    if (!dragging || event.pointerId !== activePointerId) return;
    event.preventDefault();
    const direction = resolvedSide === "start" ? -1 : 1;
    const factor = align === "center" ? direction * 2 : direction;
    const next = clampBlockWidth(
      startWidth + (event.clientX - startX) * factor,
      maxWidth,
    );
    if (next !== lastWidth) {
      lastWidth = next;
      didResize = true;
      onResize(next);
    }
  }

  function endDrag(event: PointerEvent): void {
    if (!dragging || event.pointerId !== activePointerId) return;
    const target = event.currentTarget as HTMLElement;
    try {
      if (target.hasPointerCapture?.(event.pointerId)) {
        target.releasePointerCapture?.(event.pointerId);
      }
    } catch {}
    const shouldCommit = didResize;
    dragging = false;
    activePointerId = null;
    didResize = false;
    if (shouldCommit) onCommit(lastWidth);
  }

  function handleKeydown(event: KeyboardEvent): void {
    const host = getHost();
    if (!host) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    const max = blockContainerMaxWidth(host);
    const current = host.getBoundingClientRect().width;
    const dir = event.key === "ArrowRight" ? 1 : -1;
    const sign = resolvedSide === "start" ? -dir : dir;
    const next = clampBlockWidth(current + sign * BLOCK_WIDTH_STEP, max);
    onResize(next);
    onCommit(next);
  }
</script>

<button
  type="button"
  class="block-resize-handle"
  class:is-edge={variant === "edge"}
  class:is-active={active}
  class:dragging
  data-side={resolvedSide}
  tabindex={focusable ? 0 : -1}
  aria-label={ariaLabel}
  title={resolvedTitle}
  onpointerdown={beginDrag}
  onpointermove={moveDrag}
  onpointerup={endDrag}
  onpointercancel={endDrag}
  onkeydown={handleKeydown}
  ondblclick={() => onReset?.()}
>
  <span class="block-resize-grip" aria-hidden="true"></span>
</button>

<style>
  .block-resize-handle {
    position: absolute;
    inset-block: 4px;
    z-index: 3;
    display: grid;
    place-items: center;
    inline-size: 14px;
    padding: 0;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    cursor: ew-resize;
    touch-action: none;
  }

  .block-resize-handle[data-side="end"] {
    inset-inline-end: -7px;
  }

  .block-resize-handle[data-side="start"] {
    inset-inline-start: -7px;
  }

  .block-resize-grip {
    inline-size: 4px;
    block-size: min(44px, 60%);
    border-radius: var(--radius-pill);
    background: var(--accent);
    opacity: 0.72;
    transition: opacity 120ms ease, transform 120ms ease;
  }

  @media (hover: hover) {
    .block-resize-handle:hover .block-resize-grip {
      opacity: 1;
      transform: scaleX(1.25);
    }
  }

  .block-resize-handle.dragging .block-resize-grip,
  .block-resize-handle:focus-visible .block-resize-grip {
    opacity: 1;
    transform: scaleX(1.3);
  }

  .block-resize-handle:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 0;
  }

  .block-resize-handle.is-edge {
    inset-block: 8px;
    z-index: 2;
    inline-size: 8px;
    border-radius: 0;
  }

  .block-resize-handle.is-edge[data-side="end"] {
    inset-inline-end: 0;
  }

  .block-resize-handle.is-edge[data-side="start"] {
    inset-inline-start: 0;
  }

  .block-resize-handle.is-edge .block-resize-grip {
    inline-size: 3px;
    block-size: 32px;
    border-radius: 2px;
    background: var(--canvas-line, var(--border));
    opacity: 1;
  }

  @media (hover: hover) {
    .block-resize-handle.is-edge:hover .block-resize-grip {
      background: var(--canvas-accent, var(--accent));
      transform: none;
    }
  }

  .block-resize-handle.is-edge.dragging .block-resize-grip,
  .block-resize-handle.is-edge.is-active .block-resize-grip,
  .block-resize-handle.is-edge:focus-visible .block-resize-grip {
    background: var(--canvas-accent, var(--accent));
    transform: none;
  }

  .block-resize-handle.is-edge:focus-visible {
    outline: 2px solid var(--canvas-accent, var(--accent));
    outline-offset: -2px;
  }

  @media (prefers-reduced-motion: reduce) {
    .block-resize-grip {
      transition: none;
    }
  }
</style>
