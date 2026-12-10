<script lang="ts">
  import { tick, untrack } from 'svelte'
  import { cacheJson, readJson } from '@/lib/storage/jsonCache'
  import Icon from '@/lib/components/common/Icon.svelte'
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
    pageName?: string
    /** Whether the sidebar is open as a drawer on a narrow screen. */
    sidebarOpen?: boolean
    onstatechange?: (state: { open: boolean; available: boolean }) => void
    onopen?: (focusKey: string) => void
  }

  let {
    pageId = null,
    pageName = '',
    sidebarOpen = false,
    onstatechange,
    onopen,
  }: Props = $props()

  let headings = $state.raw<TocHeading[]>([])
  let open = $state(initialOpen())
  let activeIndex = $state(-1)
  let scrollbarWidth = $state(0)
  let overlayScrollbar = $state(false)
  let root = $state<HTMLDivElement | null>(null)
  let list = $state<HTMLElement | null>(null)
  let tabButton = $state<HTMLButtonElement | null>(null)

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

  /** Focus where the member was, or else the tab. */
  function returnFromPanel(): void {
    const saved = returnFocus
    returnFocus = null
    if (!restoreFocus(saved)) tabButton?.focus({ preventScroll: true })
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
      // Desktop keeps the contents sidebar open until the tab is toggled.
      if (!isMobileToc()) return
      const target = event.target
      if (target instanceof Node && root?.contains(target)) return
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
      if (open && isMobileToc()) open = false
    })
  })

  function handleFocusOut(event: FocusEvent): void {
    if (!open || !isMobileToc()) return
    const next = event.relatedTarget
    // Clicking inside on a non-focusable spot reports a null related target;
    // leave that case to the pointer handler.
    if (next === null) return
    if (next instanceof Node && root?.contains(next)) return
    setOpen(false)
  }

  function setOpen(value: boolean): void {
    open = value
    // Keep mobile dismissal local to the current visit instead of overwriting
    // the desktop preference.
    if (!isMobileToc()) cacheJson('tocOpen', value)
  }

  function goTo(index: number): void {
    if (!headings[index]) return
    // Once the member jumps to a heading, closing the contents panel must not
    // teleport focus/caret back to where it was before the panel opened.
    returnFocus = null
    if (!scanner.goTo(index, onopen)) return
    if (isMobileToc()) open = false
  }

  $effect(() => {
    if (typeof window === 'undefined') return
    const query = window.matchMedia('(max-width: 860px)')
    const onChange = () => {
      if (query.matches) open = false
    }
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  })

  $effect(() => {
    onstatechange?.({ open, available: headings.length > 0 })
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
    if (!(active instanceof Node) || !root?.contains(active)) return
    event.preventDefault()
    setOpen(false)
    returnFromPanel()
  }}
/>

{#if headings.length > 0}
  {#if open}
    <button
      type="button"
      class="page-toc-backdrop"
      aria-label="Close contents"
      onclick={() => setOpen(false)}
    ></button>
  {/if}
  <div
    class="page-toc"
    class:open
    class:overlay-scrollbar={overlayScrollbar}
    bind:this={root}
    onfocusout={handleFocusOut}
    style={`--toc-scrollbar: ${scrollbarWidth}px`}
  >
    <button
      type="button"
      class="page-toc-tab"
      bind:this={tabButton}
      aria-expanded={open}
      aria-controls="page-toc-panel"
      aria-label={open ? 'Collapse contents' : 'Open contents'}
      aria-keyshortcuts="Control+]"
      title={`${open ? 'Collapse contents' : 'Open contents'} (Ctrl+])`}
      onclick={() => setOpen(!open)}
    >
      <Icon name="list" size={14} />
      <span class="page-toc-tab-label">Contents</span>
    </button>
    {#if open}
      <aside class="page-toc-panel" id="page-toc-panel" aria-label="Table of contents">
        <header class="page-toc-header">
          <span class="page-toc-title" title={pageName}>{pageName}</span>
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
    {/if}
  </div>
{/if}

<style>
  /* The contents drawer is page chrome like the sidebar: the sidebar's
     surface and border, its row sizes, hover, selection, and focus ring. */
  .page-toc {
    --toc-panel-width: min(260px, calc(100vw - 48px));
    --toc-tab-width: 28px;
    position: fixed;
    top: 44px;
    right: var(--toc-scrollbar, 0px);
    z-index: 32;
    display: flex;
    align-items: flex-start;
    width: var(--toc-tab-width);
    height: calc(100vh - 44px);
    overflow: hidden;
    /* FR-SECTION-147: pass clicks in the empty rail below the tab through to
       the page and its scrollbar instead of blocking pointer hit-testing. */
    pointer-events: none;
  }

  /* The open tab overlaps the panel's left border by 1px (below). */
  .page-toc.open {
    width: calc(var(--toc-tab-width) - 1px + var(--toc-panel-width));
  }

  .page-toc-backdrop {
    display: none;
  }

  /* One look open or closed; only hover and keyboard focus change it. */
  .page-toc-tab {
    position: relative;
    z-index: 1;
    flex: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    width: var(--toc-tab-width);
    padding: 10px 0 12px;
    /* The tab hangs from the top bar: no top edge, a rounded lower corner. */
    border: 1px solid var(--border);
    border-top: 0;
    border-right: 0;
    border-radius: 0 0 0 8px;
    background: var(--sidebar);
    color: var(--muted);
    font: inherit;
    cursor: pointer;
    pointer-events: auto;
  }

  .page-toc.overlay-scrollbar .page-toc-tab {
    border-right: 1px solid var(--border);
    border-radius: 0 0 8px 8px;
  }

  .page-toc-tab > :global(svg) {
    flex: none;
  }

  .page-toc-tab:hover {
    background-image: linear-gradient(var(--hover), var(--hover));
    color: var(--text);
  }

  .page-toc-tab:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  /* Cover the panel's left border beside the tab, so the open tab and the
     panel read as one surface. */
  .page-toc.open .page-toc-tab {
    margin-right: -1px;
  }

  .page-toc.overlay-scrollbar.open .page-toc-tab {
    border-right: 0;
    border-radius: 0 0 0 8px;
  }

  .page-toc-tab-label {
    writing-mode: vertical-rl;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .page-toc-panel {
    display: flex;
    flex: 0 0 var(--toc-panel-width);
    flex-direction: column;
    align-self: stretch;
    width: var(--toc-panel-width);
    min-height: 0;
    padding: 12px 10px;
    border-top: 1px solid var(--border);
    border-left: 1px solid var(--border);
    background: var(--sidebar);
    pointer-events: auto;
  }

  .page-toc.overlay-scrollbar .page-toc-panel {
    border-right: 1px solid var(--border);
  }

  @media (prefers-reduced-motion: no-preference) {
    .page-toc {
      transition: width 160ms ease;
    }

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
    .page-toc {
      --toc-panel-width: min(300px, 85vw);
      z-index: 34;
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
      background: rgba(15, 15, 15, 0.35);
      cursor: default;
    }
  }
</style>
