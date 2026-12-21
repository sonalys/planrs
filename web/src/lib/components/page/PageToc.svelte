<script lang="ts">
  import { tick, untrack } from "svelte";
  import {
    popOverlayHistory,
    pushOverlayHistory,
  } from "@/lib/navigation/overlayHistory";
  import { cubicOut } from "svelte/easing";
  import { fade, fly } from "svelte/transition";
  import { cacheJson, readJson } from "@/lib/storage/jsonCache";
  import {
    captureFocus,
    type FocusReturn,
    isCtrlBracket,
    listKeyTarget,
    restoreFocus,
  } from "@/lib/navigation/keyboardPanels";
  import { createTocScanner, type TocHeading } from "./tocScanner";

  interface Props {
    pageId?: string | null;

    sidebarOpen?: boolean;

    open?: boolean;
    onopenchange?: (open: boolean) => void;
    onstatechange?: (state: { open: boolean; available: boolean }) => void;
    onopen?: (blockId: string, element: HTMLElement) => void;
  }

  let {
    pageId = null,
    sidebarOpen = false,
    open: controlledOpen,
    onopenchange,
    onstatechange,
    onopen,
  }: Props = $props();

  let headings = $state.raw<TocHeading[]>([]);
  let localOpen = $state(initialOpen());
  const open = $derived(controlledOpen ?? localOpen);
  let activeIndex = $state(-1);
  let scrollbarWidth = $state(0);
  let overlayScrollbar = $state(false);
  let root = $state<HTMLDivElement | null>(null);
  let list = $state<HTMLElement | null>(null);
  let returnFocus: FocusReturn | null = null;

  const scanner = createTocScanner({
    getHeadings: () => headings,
    setHeadings: (next) => {
      headings = next;
    },
    getActiveIndex: () => activeIndex,
    setActiveIndex: (next) => {
      activeIndex = next;
    },
    setScrollbarWidth: (next) => {
      scrollbarWidth = next;
    },
    setOverlayScrollbar: (next) => {
      overlayScrollbar = next;
    },
  });

  function topbarToggle(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(
      'button[aria-controls="page-toc-panel"]',
    );
  }

  function returnFromPanel(): void {
    const saved = returnFocus;
    returnFocus = null;
    if (!restoreFocus(saved)) topbarToggle()?.focus({ preventScroll: true });
  }

  async function focusMarkedEntry(): Promise<void> {
    scanner.markCurrent();
    await tick();
    const entries = list?.querySelectorAll<HTMLButtonElement>("button");
    if (!entries || entries.length === 0) return;
    (entries[activeIndex] ?? entries[0])?.focus({ preventScroll: true });
  }

  function toggleFromKeyboard(): void {
    if (!open) {
      scanner.captureCaretPlaceInView();
      returnFocus = captureFocus(root);
      setOpen(true);
      void focusMarkedEntry();
      return;
    }
    const inside =
      document.activeElement instanceof Node &&
      root?.contains(document.activeElement);
    setOpen(false);
    if (inside) returnFromPanel();
    else returnFocus = null;
  }
  function handleListKeydown(event: KeyboardEvent): void {
    if (!list) return;
    const entries = [...list.querySelectorAll<HTMLButtonElement>("button")];
    const next = listKeyTarget(entries, document.activeElement, event.key);
    if (!next) return;
    event.preventDefault();
    next.focus();
  }
  const topLevel = $derived(
    headings.reduce((top, heading) => Math.min(top, heading.level), 3),
  );
  function rank(heading: TocHeading): number {
    return heading.level - topLevel + 1;
  }
  $effect(() => {
    const index = activeIndex;
    if (!list || index < 0) return;
    const entry = list.querySelectorAll<HTMLElement>("button")[index];
    if (!entry) return;
    const box = list.getBoundingClientRect();
    const rect = entry.getBoundingClientRect();
    if (rect.top < box.top) list.scrollTop -= box.top - rect.top;
    else if (rect.bottom > box.bottom)
      list.scrollTop += rect.bottom - box.bottom;
  });

  function initialOpen(): boolean {
    if (typeof window === "undefined") return false;
    if (isMobileToc()) return false;
    return readJson<boolean>("tocOpen", false);
  }

  $effect(() => {
    if (!open || !isMobileToc()) return;
    const token = pushOverlayHistory(() => setOpen(false));
    return () => {
      popOverlayHistory(token);
    };
  });

  $effect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!isMobileToc()) return;
      const target = event.target;
      if (target instanceof Node && root?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest('button[aria-controls="page-toc-panel"]')
      ) {
        return;
      }
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () =>
      document.removeEventListener("pointerdown", onPointerDown, true);
  });

  function isMobileToc(): boolean {
    return window.matchMedia("(max-width: 860px)").matches;
  }

  function prefersReducedMotion(): boolean {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  }

  function tocPanelTransition(node: HTMLElement) {
    if (prefersReducedMotion() || typeof node.animate !== "function") {
      return { duration: 0, tick() {} };
    }
    if (!isMobileToc()) {
      return fade(node, { duration: 160, easing: cubicOut });
    }
    const width = node.getBoundingClientRect().width || 300;
    return fly(node, { x: width, duration: 240, opacity: 1, easing: cubicOut });
  }

  function tocBackdropTransition(node: HTMLElement) {
    if (
      prefersReducedMotion() ||
      !isMobileToc() ||
      typeof node.animate !== "function"
    ) {
      return { duration: 0, tick() {} };
    }
    return fade(node, { duration: 220, easing: cubicOut });
  }
  $effect(() => {
    if (!sidebarOpen) return;
    untrack(() => {
      if (open && isMobileToc()) setOpen(false);
    });
  });

  function handleFocusOut(event: FocusEvent): void {
    if (!open || !isMobileToc()) return;
    const next = event.relatedTarget;
    if (next === null) return;
    if (next instanceof Node && root?.contains(next)) return;
    if (
      next instanceof Element &&
      next.closest('button[aria-controls="page-toc-panel"]')
    ) {
      return;
    }
    setOpen(false);
  }

  function setOpen(value: boolean): void {
    if (controlledOpen === undefined) {
      localOpen = value;
      if (!isMobileToc()) cacheJson("tocOpen", value);
    }
    onopenchange?.(value);
  }

  function goTo(index: number): void {
    if (!headings[index]) return;
    returnFocus = null;
    if (!scanner.goTo(index, onopen)) return;
    if (isMobileToc()) setOpen(false);
  }

  $effect(() => {
    if (typeof window === "undefined") return;
    const query = window.matchMedia("(max-width: 860px)");
    const onChange = () => {
      if (query.matches) setOpen(false);
    };
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  });

  $effect(() => {
    onstatechange?.({ open, available: headings.length > 0 });
  });

  $effect(() => {
    return () => {
      onstatechange?.({ open: untrack(() => open), available: false });
    };
  });

  $effect(() => {
    void pageId;
    return scanner.observePage(tick);
  });
  $effect(() => scanner.observeSelection());

  $effect(() => scanner.observeScrollAndResize());
</script>

<svelte:window
  onkeydown={(event) => {
    if (isCtrlBracket(event, "]") && headings.length > 0) {
      event.preventDefault();
      toggleFromKeyboard();
      return;
    }
    if (event.key !== "Escape" || !open) return;
    const active = document.activeElement;
    const insideContents =
      active instanceof Node &&
      (root?.contains(active) || active === topbarToggle());
    if (!insideContents && !isMobileToc()) return;
    event.preventDefault();
    setOpen(false);
    returnFromPanel();
  }}
/>

{#if headings.length > 0 && open}
  <button
    type="button"
    class="page-toc-backdrop"
    aria-label="Close contents"
    transition:tocBackdropTransition
    onclick={() => setOpen(false)}
  ></button>
  <div
    class="page-toc open"
    class:overlay-scrollbar={overlayScrollbar}
    bind:this={root}
    onfocusout={handleFocusOut}
    style={`--toc-scrollbar: ${scrollbarWidth}px`}
  >
    <aside
      class="page-toc-panel"
      id="page-toc-panel"
      aria-label="Table of contents"
      transition:tocPanelTransition
    >
      <header class="page-toc-header">
        <span class="page-toc-title">Contents</span>
      </header>
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <nav
        class="page-toc-list"
        aria-label="Page headings"
        bind:this={list}
        onkeydown={handleListKeydown}
      >
        <ul>
          {#each headings as heading, index (heading.element)}
            <li>
                            <button
                type="button"
                class:active={index === activeIndex}
                aria-current={index === activeIndex ? "location" : undefined}
                class:level-1={rank(heading) === 1}
                class:level-2={rank(heading) === 2}
                class:level-3={rank(heading) === 3}
                style={`padding-left: ${8 + (rank(heading) - 1) * 12}px`}
                onclick={() => goTo(index)}
              >
                {heading.text}
              </button>
            </li>
          {/each}
        </ul>
      </nav>
    </aside>
  </div>
{/if}

<style>
  .page-toc {
    --toc-panel-width: min(260px, calc(100vw - 48px));
    position: fixed;
    top: 44px;
    right: var(--toc-scrollbar, 0px);
    z-index: var(--z-toc);
    display: flex;
    align-items: stretch;
    width: var(--toc-panel-width);
    height: calc(100vh - 44px);
    overflow: hidden;
  }

  .page-toc-backdrop {
    display: none;
  }

  .page-toc-panel {
    display: flex;
    flex: 0 0 var(--toc-panel-width);
    flex-direction: column;
    align-self: stretch;
    width: var(--toc-panel-width);
    min-height: 0;
    padding: 12px 10px;
    border-top: 1px solid var(--sidebar-border);
    border-left: 1px solid var(--sidebar-border);
    background: var(--sidebar-bg);
    backdrop-filter: var(--sidebar-backdrop);
  }

  .page-toc.overlay-scrollbar .page-toc-panel {
    border-right: 1px solid var(--border);
  }

  :global(.app-shell.toc-open) .page-toc {
    top: var(--shell-padding);
    right: var(--shell-padding);
    height: calc(100vh - 2 * var(--shell-padding));
    overflow: visible;
  }

  :global(.app-shell.toc-open) .page-toc-panel {
    border: 1px solid var(--sidebar-border);
    border-top-width: min(1px, var(--shell-padding));
    border-right-width: min(1px, var(--shell-padding));
    border-bottom-width: min(1px, var(--shell-padding));
    border-radius: var(--sidebar-radius);
    box-shadow: var(--sidebar-shadow);
  }

  .page-toc-header {
    min-width: 0;
    padding: 4px 8px 10px;
  }

  .page-toc-title {
    display: block;
    overflow: hidden;
    color: var(--text);
    font-size: 14px;
    font-weight: 600;
    line-height: 1.3;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .page-toc-list {
    flex: 1;
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
  }

  .page-toc-list ul {
    display: flex;
    flex-direction: column;
    gap: 1px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .page-toc-list button {
    display: block;
    width: 100%;
    padding: 5px 7px;
    overflow: hidden;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 13px;
    line-height: 1.4;
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;
  }

  @media (hover: hover) {
    .page-toc-list button:hover {
      background: var(--hover);

    }
  }

  .page-toc-list button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .page-toc-list button.level-2,
  .page-toc-list button.level-3 {
    color: var(--muted);
  }

  .page-toc-list button.level-3 {
    font-size: 12px;
  }

  .page-toc-list button.active {
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 500;
  }

  @media (max-width: 860px) {
    .page-toc,
    :global(.app-shell.toc-open) .page-toc {
      --toc-panel-width: min(300px, 85vw);
      top: calc(44px + env(safe-area-inset-top, 0px));
      right: 0;
      height: calc(100dvh - 44px - env(safe-area-inset-top, 0px));
      overflow: hidden;
      z-index: 34;
    }

    .page-toc-panel,
    :global(.app-shell.toc-open) .page-toc-panel {
      padding-bottom: calc(12px + env(safe-area-inset-bottom, 0px));
      border-top: 1px solid var(--border);
      border-right: 0;
      border-bottom: 0;
      border-radius: 0;
      background: var(--sidebar-bg-opaque);
      backdrop-filter: none;
      box-shadow: var(--shadow);
      will-change: transform;
      contain: layout style;
    }

    .page-toc.open {
      right: 0;
    }

    .page-toc-backdrop {
      display: block;
      position: fixed;
      inset: calc(44px + env(safe-area-inset-top, 0px)) 0 0;
      z-index: 33;
      padding: 0;
      border: 0;
      background: var(--scrim);
      touch-action: none;
      overscroll-behavior: none;
      cursor: default;
    }
  }
</style>
