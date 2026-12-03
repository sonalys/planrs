<script lang="ts">
  import { tick, untrack } from 'svelte'
  import { cacheJson, readJson } from '@/lib/api/offline'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    type PageHeading as TocHeading,
    pageHeadings,
  } from '@/lib/navigation/pageHeadings'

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
  let root = $state<HTMLDivElement | null>(null)
  let list = $state<HTMLElement | null>(null)
  let tabButton = $state<HTMLButtonElement | null>(null)

  // FR-SECTION-106: where focus and the caret were before the shortcut
  // opened the panel, to go back to when it collapses.
  let returnFocus: { element: HTMLElement; range: Range | null } | null = null

  function rememberFocus(): void {
    returnFocus = null
    const active = document.activeElement
    if (!(active instanceof HTMLElement) || active === document.body) return
    if (root?.contains(active)) return
    const selection = document.getSelection()
    const range =
      selection && selection.rangeCount > 0
        ? selection.getRangeAt(0).cloneRange()
        : null
    returnFocus = {
      element: active,
      range: range && active.contains(range.startContainer) ? range : null,
    }
  }

  /** Focus where the member was, or the tab; false when neither is there. */
  function returnFromPanel(): void {
    const target = returnFocus
    returnFocus = null
    if (target?.element.isConnected) {
      target.element.focus({ preventScroll: true })
      if (target.range) {
        const selection = document.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(target.range)
      }
      return
    }
    tabButton?.focus({ preventScroll: true })
  }

  /** Focus the entry marked for the current section, or the first entry. */
  async function focusMarkedEntry(): Promise<void> {
    markCurrent()
    await tick()
    const entries = list?.querySelectorAll<HTMLButtonElement>('button')
    if (!entries || entries.length === 0) return
    ;(entries[activeIndex] ?? entries[0])?.focus({ preventScroll: true })
  }

  /** The selection's focus as a node in the page: an element's child at the
   * offset, or the text node. */
  function selectionPlace(selection: Selection | null): Node | null {
    const node = selection?.focusNode ?? null
    const page = document.querySelector<HTMLElement>('.page')
    if (!selection || !node || !page?.contains(node)) return null
    // A caret between two elements points at the child after it.
    return node.nodeType === Node.ELEMENT_NODE
      ? (node.childNodes[selection.focusOffset] ?? node.lastChild ?? node)
      : node
  }

  /** The caret's place in the page when it is on screen under the top bar. */
  function caretPlaceInView(): Node | null {
    const caret = selectionPlace(document.getSelection())
    const host = document.querySelector<HTMLElement>('.main')
    if (!caret || !host) return null
    const element =
      caret instanceof Element ? caret : (caret.parentElement ?? null)
    if (!element) return null
    const rect = element.getBoundingClientRect()
    const view = host.getBoundingClientRect()
    return rect.bottom > view.top + 44 && rect.top < view.bottom ? caret : null
  }

  function toggleFromKeyboard(): void {
    if (!open) {
      // FR-SECTION-106: the section that holds the caret while it is in
      // view; otherwise the section at the reading line.
      const caret = caretPlaceInView()
      if (caret) place = caret
      rememberFocus()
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
    const index = entries.indexOf(document.activeElement as HTMLButtonElement)
    if (index < 0) return
    const last = entries.length - 1
    const next =
      event.key === 'ArrowDown'
        ? Math.min(index + 1, last)
        : event.key === 'ArrowUp'
          ? Math.max(index - 1, 0)
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : null
    if (next === null) return
    event.preventDefault()
    entries[next]?.focus()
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

  let observer: MutationObserver | null = null
  let focusTarget: HTMLElement | null = null
  let focusHandler: ((event: FocusEvent) => void) | null = null
  let scanTimer: ReturnType<typeof setTimeout> | null = null
  let frame = 0
  // FR-SECTION-101: the caret or focused control the mark follows until the
  // page scrolls; while it is null the mark follows the reading line.
  let place: Node | null = null
  // While the page scrolls to a chosen entry, that entry stays marked, also
  // where the page cannot bring its heading up to the reading line.
  let choosing = false
  let choosingTimer: ReturnType<typeof setTimeout> | null = null

  function endChoosing(): void {
    choosing = false
    if (choosingTimer !== null) clearTimeout(choosingTimer)
    choosingTimer = null
  }

  function measureScrollbar(): void {
    const host = document.querySelector<HTMLElement>('.main')
    if (!host) return
    // Fixed positioning is relative to the viewport, so dock the contents
    // rail to the main column's content edge instead of covering its scrollbar.
    const next = Math.max(0, host.offsetWidth - host.clientWidth)
    if (next !== scrollbarWidth) scrollbarWidth = next
  }

  function scan(): void {
    measureScrollbar()
    const page = document.querySelector<HTMLElement>('.page')
    if (!page) {
      headings = []
      activeIndex = -1
      return
    }
    // FR-SECTION-013, FR-SECTION-100: the headings of the page document, read
    // from the page editor's text and heading blocks.
    const next = pageHeadings(page)
    const previous = headings
    const unchanged =
      previous.length === next.length &&
      next.every(
        (heading, index) =>
          previous[index]?.element === heading.element &&
          previous[index]?.text === heading.text &&
          previous[index]?.level === heading.level &&
          previous[index]?.focusKey === heading.focusKey,
      )
    if (!unchanged) headings = next
    if (next.length === 0) {
      activeIndex = -1
    } else if (place?.isConnected) {
      // Typing rescans the page; keep the mark on the caret instead of
      // moving it back to the reading line on every keystroke.
      updateActiveFromNode(place)
    } else {
      requestAnimationFrame(updateActive)
    }
  }
  function scheduleScan(): void {
    if (scanTimer !== null) return
    scanTimer = setTimeout(() => {
      scanTimer = null
      scan()
    }, 120)
  }

  /** Mark the entry for the current section now (FR-SECTION-101). */
  function markCurrent(): void {
    if (place?.isConnected) {
      updateActiveFromNode(place)
      return
    }
    const host = document.querySelector<HTMLElement>('.main')
    if (!host) return
    const list = headings
    if (list.length === 0) {
      activeIndex = -1
      return
    }
    // The reading line, below the top bar over the scroller (FR-NAV-005):
    // a little below where `scrollToTarget` puts a chosen heading.
    const threshold = host.getBoundingClientRect().top + 90
    const atBottom = host.scrollTop + host.clientHeight >= host.scrollHeight - 2
    let next = -1
    for (let index = 0; index < list.length; index += 1) {
      const heading = list[index]
      if (!heading?.element.isConnected) continue
      if (heading.element.getBoundingClientRect().top <= threshold) {
        next = index
      } else {
        break
      }
    }
    // Before the first heading reaches the reading line, or when the page
    // cannot scroll any further, keep a nearby entry marked so the contents
    // still shows where the reader is.
    if (next === -1) next = 0
    if (atBottom) next = list.length - 1
    if (next !== activeIndex) activeIndex = next
  }

  /** Mark the current entry on the next frame, once per frame. */
  function updateActive(): void {
    if (frame !== 0) return
    frame = requestAnimationFrame(() => {
      frame = 0
      markCurrent()
    })
  }

  /**
   * FR-SECTION-101: mark the last heading at or before a place on the page:
   * the caret in the page text, or a focused control in a block. A place
   * that contains the headings, such as the page editor itself, marks none.
   */
  function updateActiveFromNode(target: Node | null): void {
    if (!target) return
    const list = headings
    let next = -1
    for (let index = 0; index < list.length; index += 1) {
      const heading = list[index]
      if (!heading?.element.isConnected) continue
      if (
        heading.element === target ||
        target.compareDocumentPosition(heading.element) &
          Node.DOCUMENT_POSITION_PRECEDING
      ) {
        next = index
      } else {
        break
      }
    }
    if (next !== -1 && next !== activeIndex) activeIndex = next
  }

  function goTo(index: number): void {
    const heading = headings[index]
    if (!heading) return
    place = heading.element
    choosing = true
    if (choosingTimer !== null) clearTimeout(choosingTimer)
    // Without a scroll end (no scroll needed, or no `scrollend` support),
    // follow the page again after a smooth scroll's usual length.
    choosingTimer = setTimeout(endChoosing, 1000)
    const mobile = window.matchMedia('(max-width: 860px)').matches
    if (onopen && heading.focusKey !== '') {
      onopen(heading.focusKey)
      activeIndex = index
      if (mobile) open = false
      return
    }
    const host = document.querySelector<HTMLElement>('.main')
    if (!host) return
    const top =
      heading.element.getBoundingClientRect().top -
      host.getBoundingClientRect().top +
      host.scrollTop -
      72
    host.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
    activeIndex = index
    if (mobile) open = false
  }

  $effect(() => {
    pageId
    let disposed = false
    void tick().then(() => {
      // The panel may be gone before the page has rendered.
      if (disposed) return
      scan()
      const page = document.querySelector<HTMLElement>('.page')
      observer?.disconnect()
      observer = null
      if (!page) return
      observer = new MutationObserver(scheduleScan)
      observer.observe(page, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['data-heading-level'],
      })
      const onFocusIn = (event: FocusEvent) => {
        if (!(event.target instanceof Node)) return
        place = event.target
        updateActiveFromNode(place)
      }
      page.addEventListener('focusin', onFocusIn)
      focusTarget = page
      focusHandler = onFocusIn
    })
    return () => {
      disposed = true
      if (focusTarget && focusHandler) {
        focusTarget.removeEventListener('focusin', focusHandler)
      }
      focusTarget = null
      focusHandler = null
      observer?.disconnect()
      observer = null
      if (scanTimer !== null) {
        clearTimeout(scanTimer)
        scanTimer = null
      }
      if (frame !== 0) {
        cancelAnimationFrame(frame)
        frame = 0
      }
    }
  })

  // The page text is one editor, so moving the caret from block to block
  // fires no focus event: follow the caret through the selection instead.
  $effect(() => {
    const onSelectionChange = () => {
      const caret = selectionPlace(document.getSelection())
      if (!caret) return
      place = caret
      updateActiveFromNode(place)
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () =>
      document.removeEventListener('selectionchange', onSelectionChange)
  })

  $effect(() => {
    const host = document.querySelector<HTMLElement>('.main')
    const onScroll = () => {
      if (choosing) {
        // The scroll to a chosen entry is still running; it has ended once
        // no scroll follows for a moment (where `scrollend` is missing).
        if (choosingTimer !== null) clearTimeout(choosingTimer)
        choosingTimer = setTimeout(endChoosing, 250)
        return
      }
      place = null
      updateActive()
    }
    // A wheel or a touch is the member scrolling, not the chosen entry's
    // scroll: the mark follows the page again.
    const onUserScroll = () => {
      if (choosing) endChoosing()
    }
    const onResize = () => measureScrollbar()
    measureScrollbar()
    host?.addEventListener('scroll', onScroll, { passive: true })
    host?.addEventListener('scrollend', endChoosing)
    host?.addEventListener('wheel', onUserScroll, { passive: true })
    host?.addEventListener('touchstart', onUserScroll, { passive: true })
    window.addEventListener('resize', onResize)
    const resize =
      typeof ResizeObserver === 'function' && host
        ? new ResizeObserver(() => measureScrollbar())
        : null
    if (host) resize?.observe(host)
    return () => {
      host?.removeEventListener('scroll', onScroll)
      host?.removeEventListener('scrollend', endChoosing)
      host?.removeEventListener('wheel', onUserScroll)
      host?.removeEventListener('touchstart', onUserScroll)
      window.removeEventListener('resize', onResize)
      resize?.disconnect()
      endChoosing()
    }
  })
</script>

<svelte:window
  onkeydown={(event) => {
    // FR-SECTION-106: Ctrl+] opens the contents on the current section's
    // entry, or collapses it back to where the member was, from anywhere
    // on the page, the page text included.
    if (
      event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      (event.key === ']' || event.code === 'BracketRight') &&
      headings.length > 0
    ) {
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
