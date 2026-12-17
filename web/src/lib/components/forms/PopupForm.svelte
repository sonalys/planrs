<script lang="ts">
  import { onDestroy, onMount, type Snippet } from "svelte";

  interface PositionCleanup {
    destroy(): void;
  }

  interface Props {
    ariaLabel: string;
    position: (node: HTMLElement) => PositionCleanup | undefined;
    onclose: (reason?: "escape" | "blur") => void;
    keepFocus?: string[];
    unpublished?: boolean;
    class?: string;
    focusPanel?: boolean;
    children: Snippet;
  }

  let {
    ariaLabel,
    position,
    onclose,
    keepFocus = [],
    unpublished = false,
    class: className = "",
    focusPanel = false,
    children,
  }: Props = $props();

  let panel = $state<HTMLDivElement | null>(null);
  let lastFocused: HTMLElement | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  let pointerDismissTimer: ReturnType<typeof setTimeout> | null = null;
  let dismissedByPointer = false;
  let readyForOutsideClose = false;

  function close(reason: "escape" | "blur"): void {
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    onclose(reason);
  }

  function keepsFocus(next: Node | null): boolean {
    if (!next) return false;
    const element = next instanceof Element ? next : next.parentElement;
    if (!element) return false;
    return keepFocus.some(
      (selector) =>
        element.matches(selector) || element.closest(selector) !== null,
    );
  }

  function handleWindowPointerDown(event: PointerEvent): void {
    if (!readyForOutsideClose || !panel) return;
    const target = event.target as Node | null;
    if (!target) return;
    if (panel.contains(target) || keepsFocus(target)) return;
    dismissedByPointer = true;
    if (pointerDismissTimer !== null) clearTimeout(pointerDismissTimer);
    pointerDismissTimer = setTimeout(() => {
      pointerDismissTimer = null;
      dismissedByPointer = false;
    }, 0);
    close("blur");
  }

  function handleDocumentFocusIn(event: FocusEvent): void {
    if (!readyForOutsideClose || dismissedByPointer || !panel) return;
    const target = event.target as Node | null;
    if (!target) return;
    if (panel.contains(target) || keepsFocus(target)) return;
    const previous = event.relatedTarget as Node | null;
    if (previous && panel.contains(previous)) return;
    close("blur");
  }

  onMount(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) readyForOutsideClose = true;
    });
    window.addEventListener("pointerdown", handleWindowPointerDown, true);
    document.addEventListener("focusin", handleDocumentFocusIn, true);
    let frame = 0;
    if (focusPanel) {
      frame = requestAnimationFrame(() => {
        if (cancelled || !panel) return;
        const active = document.activeElement;
        if (active instanceof Node && panel.contains(active)) return;
        panel.focus({ preventScroll: true });
      });
    }
    return () => {
      cancelled = true;
      readyForOutsideClose = false;
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("pointerdown", handleWindowPointerDown, true);
      document.removeEventListener("focusin", handleDocumentFocusIn, true);
    };
  });

  function float(node: HTMLElement): PositionCleanup {
    const cleanup = position(node);
    return {
      destroy() {
        cleanup?.destroy();
      },
    };
  }

  function handleFocusIn(event: FocusEvent): void {
    const target = event.target;
    if (target instanceof HTMLElement) lastFocused = target;
  }

  function handleFocusOut(event: FocusEvent): void {
    if (dismissedByPointer) return;
    const next = event.relatedTarget as Node | null;
    if (next && event.currentTarget instanceof Node) {
      if (event.currentTarget.contains(next)) return;
      if (keepsFocus(next)) return;
      close("blur");
      return;
    }
    const current = event.currentTarget as Node;
    if (closeTimer !== null) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (dismissedByPointer) return;
      const active = document.activeElement;
      if (active instanceof Node && current.contains(active)) return;
      if (keepsFocus(active)) return;
      if (lastFocused && !lastFocused.isConnected) {
        lastFocused = null;
        return;
      }
      close("blur");
    }, 0);
  }

  onDestroy(() => {
    if (closeTimer !== null) clearTimeout(closeTimer);
    if (pointerDismissTimer !== null) clearTimeout(pointerDismissTimer);
  });
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  bind:this={panel}
  class={`popup-form floating ${className}`}
  class:unpublished
  data-unpublished={unpublished}
  role="group"
  aria-label={ariaLabel}
  tabindex="-1"
  use:float
  onfocusin={handleFocusIn}
  onfocusout={handleFocusOut}
  onkeydown={(event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close("escape");
    }
  }}
>
  {@render children()}
</div>
