<script lang="ts">
  import { tick, untrack } from 'svelte'
  import { cacheJson, readJson } from '@/lib/storage/jsonCache'
  import {
    captureFocus,
    type FocusReturn,
    isCtrlBracket,
    listKeyTarget,
    restoreFocus,
  } from '@/lib/navigation/keyboardPanels'
  import { createTocScanner, type TocHeading } from './tocScanner'

  interface Props {
    pageId?: string | null
    /** Whether the sidebar is open as a drawer on a narrow screen. */
    sidebarOpen?: boolean
    /** Optional controlled open state (e.g. synced with topbar toggle). */
    open?: boolean
    onopenchange?: (open: boolean) => void
    onstatechange?: (state: { open: boolean; available: boolean }) => void
    onopen?: (blockId: string, element: HTMLElement) => void
  }

  let {
    pageId = null,
    sidebarOpen = false,
    open: controlledOpen,
    onopenchange,
    onstatechange,
    onopen,
  }: Props = $props()

  let headings = $state.raw<TocHeading[]>([])
  let localOpen = $state(initialOpen())
  const open = $derived(controlledOpen ?? localOpen)
  let activeIndex = $state(-1)
  let scrollbarWidth = $state(0)
  let overlayScrollbar = $state(false)
  let root = $state<HTMLDivElement | null>(null)
  let list = $state<HTMLElement | null>(null)

  // FR-SECTION-106: where focus and the caret were before the shortcut
  // opened the panel, to go back to when it collapses.
  let returnFocus: FocusReturn | null = null

  const scanner = createTocScanner({
    getHeadings: () => headings,
    setHeadings: (next) => {
      headings = next
    },
    getActiveIndex: () => activeIndex,
    setActiveIndex: (next) => {
      activeIndex = next
    },
    setScrollbarWidth: (next) => {
      scrollbarWidth = next
    },
    setOverlayScrollbar: (next) => {
      overlayScrollbar = next
    },
  })

  function topbarToggle(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(
      'button[aria-controls="page-toc-panel"]',
    )
  }

  /** Focus where the member was, or else the topbar Contents toggle. */
  function returnFromPanel(): void {
    const saved = returnFocus
    returnFocus = null
    if (!restoreFocus(saved)) topbarToggle()?.focus({ preventScroll: true })
  }

  /** Focus the entry marked for the current section, or the first entry. */
  async function focusMarkedEntry(): Promise<void> {
    scanner.markCurrent()
    await tick()
    const entries = list?.querySelectorAll<HTMLButtonElement>('button')
    if (!entries || entries.length === 0) return
    ;(entries[activeIndex] ?? entries[0])?.focus({ preventScroll: true })
  }

  function toggleFromKeyboard(): void {
    if (!open) {
      // FR-SECTION-106: the section that holds the caret while it is in
      // view; otherwise the section at the reading line.
      scanner.captureCaretPlaceInView()
      returnFocus = captureFocus(root)
      setOpen(true)
      void focusMarkedEntry()
      return
    }
    const inside =
      document.activeElement instanceof Node &&
      root?.contains(document.activeElement)
    setOpen(false)
    if (inside) returnFromPanel()
    else returnFocus = null
  }

  // FR-SECTION-107: the arrow keys, Home, and End move between entries.
  function handleListKeydown(event: KeyboardEvent): void {
    if (!list) return
    const entries = [...list.querySelectorAll<HTMLButtonElement>('button')]
    const next = listKeyTarget(entries, document.activeElement, event.key)
    if (!next) return
    event.preventDefault()
    next.focus()
  }

  // Entries rank from the page's highest heading level, so a page whose
  // headings start at h2 lists them flush and in the strongest style.
  const topLevel = $derived(
    headings.reduce((top, heading) => Math.min(top, heading.level), 3),
  )
  function rank(heading: TocHeading): number {
    return heading.level - topLevel + 1
  }

  // A long contents list scrolls on its own: keep the marked entry in it.
  $effect(() => {
    const index = activeIndex
    if (!list || index < 0) return
    const entry = list.querySelectorAll<HTMLElement>('button')[index]
    if (!entry) return
    const box = list.getBoundingClientRect()
    const rect = entry.getBoundingClientRect()
    if (rect.top < box.top) list.scrollTop -= box.top - rect.top
    else if (rect.bottom > box.bottom) list.scrollTop += rect.bottom - box.bottom
  })

  function initialOpen(): boolean {
    if (typeof window === 'undefined') return false
    // The desktop open/closed preference should not force the overlay open on
    // mobile.
    if (isMobileToc()) return false
    return readJson<boolean>('tocOpen', false)
  }

  $effect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      // Desktop keeps the contents sidebar open until toggled.
      if (!isMobileToc()) return
      const target = event.target
      if (target instanceof Node && root?.contains(target)) return
      if (
        target instanceof Element &&
        target.closest('button[aria-controls="page-toc-panel"]')
      ) {
        return
      }
      setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  })

  function isMobileToc(): boolean {
    return window.matchMedia('(max-width: 860px)').matches
  }

  // FR-SECTION-104: on a narrow screen the sidebar and the contents are both
  // drawers, and the one opened last stays: the sidebar opening closes the
  // contents. (Opening the contents closes the sidebar through
  // `noteContentsState`.) Only the sidebar's change runs this.
  $effect(() => {
    if (!sidebarOpen) return
    untrack(() => {
      if (open && isMobileToc()) setOpen(false)
    })
  })

  function handleFocusOut(event: FocusEvent): void {
    if (!open || !isMobileToc()) return
    const next = event.relatedTarget
    // Clicking inside on a non-focusable spot reports a null related target;
    // leave that case to the pointer handler.
    if (next === null) return
    if (next instanceof Node && root?.contains(next)) return
    if (
      next instanceof Element &&
      next.closest('button[aria-controls="page-toc-panel"]')
    ) {
      return
    }
    setOpen(false)
  }

  function setOpen(value: boolean): void {
    if (controlledOpen === undefined) {
      localOpen = value
      // Keep mobile dismissal local to the current visit instead of overwriting
      // the desktop preference.
      if (!isMobileToc()) cacheJson('tocOpen', value)
    }
    onopenchange?.(value)
  }

  function goTo(index: number): void {
    if (!headings[index]) return
    // Once the member jumps to a heading, closing the contents panel must not
    // teleport focus/caret back to where it was before the panel opened.
    returnFocus = null
    if (!scanner.goTo(index, onopen)) return
    if (isMobileToc()) setOpen(false)
  }

  $effect(() => {
    if (typeof window === 'undefined') return
    const query = window.matchMedia('(max-width: 860px)')
    const onChange = () => {
      if (query.matches) setOpen(false)
    }
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  })

  $effect(() => {
    onstatechange?.({ open, available: headings.length > 0 })
  })

  $effect(() => {
    return () => {
      onstatechange?.({ open: untrack(() => open), available: false })
    }
  })

  $effect(() => {
    void pageId
    return scanner.observePage(tick)
  })

  // The page text is one editor, so moving the caret from block to block
  // fires no focus event: follow the caret through the selection instead.
  $effect(() => scanner.observeSelection())

  $effect(() => scanner.observeScrollAndResize())
</script>

<svelte:window
  onkeydown={(event) => {
    // FR-SECTION-106: Ctrl+] opens the contents on the current section's
    // entry, or collapses it back to where the member was, from anywhere
    // on the page, the page text included.
    if (isCtrlBracket(event, ']') && headings.length > 0) {
      event.preventDefault()
      toggleFromKeyboard()
      return
    }
    if (event.key !== 'Escape' || !open) return
    const active = document.activeElement
    const insideContents =
      active instanceof Node &&
      (root?.contains(active) || active === topbarToggle())
    if (!insideContents && !isMobileToc()) return
    event.preventDefault()
    setOpen(false)
    returnFromPanel()
  }}
/>

{#if headings.length > 0 && open}
  <button
    type="button"
    class="page-toc-backdrop"
    aria-label="Close contents"
    onclick={() => setOpen(false)}
  ></button>
  <div
    class="page-toc open"
    class:overlay-scrollbar={overlayScrollbar}
    bind:this={root}
    onfocusout={handleFocusOut}
    style={`--toc-scrollbar: ${scrollbarWidth}px`}
  >
    <aside class="page-toc-panel" id="page-toc-panel" aria-label="Table of contents">
      <header class="page-toc-header">
        <span class="page-toc-title">Contents</span>
      </header>
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions (arrow keys move between the entry buttons inside) -->
      <nav
        class="page-toc-list"
        aria-label="Page headings"
        bind:this={list}
        onkeydown={handleListKeydown}
      >
        <ul>
          {#each headings as heading, index (heading.element)}
            <li>
              <!-- FR-SECTION-101: the marked entry is announced too. -->
              <button
                type="button"
                class:active={index === activeIndex}
                aria-current={index === activeIndex ? 'location' : undefined}
                class:level-1={rank(heading) === 1}
                class:level-2={rank(heading) === 2}
                class:level-3={rank(heading) === 3}
                style={`padding-left: ${8 + (rank(heading) - 1) * 12}px`}
                title={heading.text}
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
  /* The contents drawer is page chrome like the sidebar: the sidebar's
     surface and border, its row sizes, hover, selection, and focus ring.
     FR-SECTION-148: layered below menus (--z-menu: 30) on desktop; no
     collapsed floating tab is rendered beside the scrollbar. */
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
    -webkit-backdrop-filter: var(--sidebar-backdrop);
  }

  .page-toc.overlay-scrollbar .page-toc-panel {
    border-right: 1px solid var(--border);
  }

  /* FR-SECTION-150: inside the desktop app shell, the open TOC occupies the
     right column beside the pushed topbar and scroller, adopting the same
     floating card geometry (padding, border, radius, shadow) as the sidebar
     under floating-pane themes. */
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

  @media (prefers-reduced-motion: no-preference) {
    .page-toc-panel {
      animation: page-toc-fade 160ms ease-out;
    }
  }

  @keyframes page-toc-fade {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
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

  .page-toc-list button:hover {
    background: var(--hover);
  }

  .page-toc-list button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  /* The entry's rank shows in its indent and text: the page's highest
     heading level is the text colour, as sidebar rows are; the levels below
     are the muted text colour (fainter would fall under 4.5:1), the lowest
     also a little smaller. */
  .page-toc-list button.level-2,
  .page-toc-list button.level-3 {
    color: var(--muted);
  }

  .page-toc-list button.level-3 {
    font-size: 12px;
  }

  /* The marked entry looks like the sidebar's open page. */
  .page-toc-list button.active {
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 500;
  }

  /* Over the page and its popovers (30), under the sidebar drawer and its
     backdrop (35), which cover the contents too. */
  @media (max-width: 860px) {
    .page-toc,
    :global(.app-shell.toc-open) .page-toc {
      --toc-panel-width: min(300px, 85vw);
      top: 44px;
      right: 0;
      height: calc(100vh - 44px);
      overflow: hidden;
      z-index: 34;
    }

    :global(.app-shell.toc-open) .page-toc-panel {
      border-top: 1px solid var(--border);
      border-right: 0;
      border-bottom: 0;
      border-radius: 0;
      box-shadow: none;
    }

    /* FR-SECTION-105: the open drawer covers the page's scrollbar too. */
    .page-toc.open {
      right: 0;
    }

    .page-toc-backdrop {
      display: block;
      position: fixed;
      inset: 44px 0 0;
      z-index: 33;
      padding: 0;
      border: 0;
      background: var(--scrim);
      cursor: default;
    }
  }
</style>
