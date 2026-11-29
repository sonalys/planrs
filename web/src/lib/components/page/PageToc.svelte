<script lang="ts">
  import { tick } from 'svelte'
  import { cacheJson, readJson } from '@/lib/api/offline'
  import Icon from '@/lib/components/common/Icon.svelte'

  interface Props {
    pageId?: string | null
    pageName?: string
    onstatechange?: (state: { open: boolean; available: boolean }) => void
    onopen?: (focusKey: string) => void
  }

  interface TocHeading {
    element: HTMLElement
    text: string
    level: number
    focusKey: string
  }

  let {
    pageId = null,
    pageName = '',
    onstatechange,
    onopen,
  }: Props = $props()

  let headings = $state.raw<TocHeading[]>([])
  let open = $state(initialOpen())
  let activeIndex = $state(-1)
  let scrollbarWidth = $state(0)
  let root = $state<HTMLDivElement | null>(null)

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
  let inputTarget: HTMLElement | null = null
  let inputHandler: ((event: Event) => void) | null = null
  let focusTarget: HTMLElement | null = null
  let focusHandler: ((event: FocusEvent) => void) | null = null
  let scanTimer: ReturnType<typeof setTimeout> | null = null
  let frame = 0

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
    const next: TocHeading[] = []
    const headingIndex = new Map<string, number>()
    for (const element of page.querySelectorAll<HTMLElement>(
      '.page-block.heading-block .heading-input, .page-block.flow-section .rich-text-content h1, .page-block.flow-section .rich-text-content h2, .page-block.flow-section .rich-text-content h3',
    )) {
      const text = (
        element instanceof HTMLInputElement
          ? element.value
          : (element.textContent ?? '')
      )
        .replace(/\s+/g, ' ')
        .trim()
      if (text === '') continue
      const sectionId =
        element.closest<HTMLElement>('[data-page-section]')?.dataset
          .pageSection ?? ''
      const tag = element.tagName
      const level =
        tag === 'H1'
          ? 1
          : tag === 'H3'
            ? 3
            : tag === 'H2'
              ? 2
              : Number(element.dataset.headingLevel) || 2
      const index = headingIndex.get(sectionId) ?? 0
      headingIndex.set(sectionId, index + 1)
      next.push({
        element,
        text,
        level,
        focusKey: sectionId ? `toc:${sectionId}:${index}` : '',
      })
    }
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

  function updateActive(): void {
    if (frame !== 0) return
    frame = requestAnimationFrame(() => {
      frame = 0
      const host = document.querySelector<HTMLElement>('.main')
      if (!host) return
      const list = headings
      if (list.length === 0) {
        activeIndex = -1
        return
      }
      const threshold = host.getBoundingClientRect().top + 90
      const atBottom =
        host.scrollTop + host.clientHeight >= host.scrollHeight - 2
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
    })
  }

  function updateActiveFromFocus(target: EventTarget | null): void {
    if (!(target instanceof Element)) return
    const section = target.closest<HTMLElement>('[data-page-section]')
    if (!section) return
    const list = headings
    let next = -1
    for (let index = 0; index < list.length; index += 1) {
      const heading = list[index]
      if (!heading?.element.isConnected) continue
      const relation = section.compareDocumentPosition(heading.element)
      if (
        relation &
        (Node.DOCUMENT_POSITION_PRECEDING |
          Node.DOCUMENT_POSITION_CONTAINED_BY)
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
    void tick().then(() => {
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
      const onInput = (event: Event) => {
        const target = event.target
        if (
          target instanceof HTMLInputElement &&
          target.classList.contains('heading-input')
        ) {
          scheduleScan()
        }
      }
      const onFocusIn = (event: FocusEvent) => {
        updateActiveFromFocus(event.target)
      }
      page.addEventListener('input', onInput)
      page.addEventListener('focusin', onFocusIn)
      inputTarget = page
      inputHandler = onInput
      focusTarget = page
      focusHandler = onFocusIn
    })
    return () => {
      if (inputTarget && inputHandler) {
        inputTarget.removeEventListener('input', inputHandler)
      }
      if (focusTarget && focusHandler) {
        focusTarget.removeEventListener('focusin', focusHandler)
      }
      inputTarget = null
      inputHandler = null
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

  $effect(() => {
    const host = document.querySelector<HTMLElement>('.main')
    const onScroll = () => updateActive()
    const onResize = () => measureScrollbar()
    measureScrollbar()
    host?.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onResize)
    const resize =
      typeof ResizeObserver === 'function' && host
        ? new ResizeObserver(() => measureScrollbar())
        : null
    if (host) resize?.observe(host)
    return () => {
      host?.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onResize)
      resize?.disconnect()
    }
  })
</script>

<svelte:window
  onkeydown={(event) => {
    if (event.key !== 'Escape' || !open) return
    const active = document.activeElement
    if (!(active instanceof Node) || !root?.contains(active)) return
    event.preventDefault()
    setOpen(false)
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
      aria-expanded={open}
      aria-controls="page-toc-panel"
      aria-label={open ? 'Collapse contents' : 'Open contents'}
      title={open ? 'Collapse contents' : 'Open contents'}
      onclick={() => setOpen(!open)}
    >
      <Icon name="list" />
      <span class="page-toc-tab-label">Contents</span>
    </button>
    {#if open}
      <aside class="page-toc-panel" id="page-toc-panel" aria-label="Table of contents">
        <header class="page-toc-header">
          <span class="page-toc-title" title={pageName}>{pageName}</span>
        </header>
        <nav class="page-toc-list" aria-label="Page headings">
          <ul>
            {#each headings as heading, index (heading.element)}
              <li>
                <button
                  type="button"
                  class:active={index === activeIndex}
                  class:level-1={heading.level === 1}
                  class:level-2={heading.level === 2}
                  class:level-3={heading.level === 3}
                  style={`padding-left: ${8 + (heading.level - 1) * 12}px`}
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
  .page-toc {
    --toc-panel-width: min(260px, calc(100vw - 48px));
    --toc-tab-radius: 8px;
    --toc-tab-height: 96px;
    position: fixed;
    top: 44px;
    right: var(--toc-scrollbar, 0px);
    z-index: 32;
    display: flex;
    align-items: flex-start;
    width: 28px;
    height: calc(100vh - 44px);
    overflow: hidden;
    transition: width 160ms ease;
  }

  .page-toc.open {
    width: calc(28px + var(--toc-panel-width));
  }

  .page-toc-backdrop {
    display: none;
  }

  .page-toc-tab {
    position: relative;
    flex: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    width: 28px;
    height: var(--toc-tab-height);
    padding: 11px 3px;
    border: 1px solid var(--border);
    border-right: 0;
    border-radius: var(--toc-tab-radius) 0 0 var(--toc-tab-radius);
    background: transparent;
    color: var(--muted);
    font: inherit;
    cursor: pointer;
    box-shadow: none;
  }

  .page-toc-tab:hover {
    background: var(--hover);
    color: var(--text);
  }

  .page-toc.open .page-toc-tab {
    background: var(--sidebar);
    color: var(--text);
  }

  .page-toc-tab-label {
    writing-mode: vertical-rl;
    font-size: 11px;
    font-weight: 500;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  .page-toc-panel {
    position: relative;
    display: flex;
    flex: 0 0 var(--toc-panel-width);
    flex-direction: column;
    align-self: stretch;
    width: var(--toc-panel-width);
    height: calc(100vh - 44px);
    max-height: none;
    padding: 14px 12px;
    border: 0;
    border-top: 1px solid var(--border);
    border-left: 1px solid var(--border);
    border-radius: 0;
    background: var(--sidebar);
    box-shadow: none;
    animation: page-toc-fade 160ms ease-out;
  }

  /* Cover the panel's left border behind the tab so the open tab appears to
     flow into the sidebar without a seam. */
  .page-toc.open .page-toc-panel::after {
    content: '';
    position: absolute;
    top: 0;
    left: -1px;
    z-index: 1;
    width: 1px;
    height: var(--toc-tab-height);
    background: var(--sidebar);
    pointer-events: none;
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
    padding: 4px 6px 10px;
    min-width: 0;
  }

  .page-toc-title {
    display: block;
    overflow: hidden;
    color: var(--text);
    font-size: 13px;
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
    padding: 6px 8px;
    overflow: hidden;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 12.5px;
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;
  }

  .page-toc-list button:hover {
    background: var(--hover);
  }

  /* Font color carries the heading level: H1 is strongest, then h2/h3 fade
     towards the muted text, so the active entry still shows its depth. */
  .page-toc-list button.level-1 {
    color: var(--text);
    font-weight: 600;
  }

  .page-toc-list button.level-2 {
    color: var(--muted);
  }

  .page-toc-list button.level-3 {
    color: color-mix(in srgb, var(--muted) 78%, transparent);
  }

  .page-toc-list button.active {
    background: var(--accent-soft);
    box-shadow: inset 2px 0 0 var(--accent);
  }

  @media (max-width: 860px) {
    .page-toc {
      z-index: 40;
    }

    .page-toc {
      --toc-panel-width: min(300px, 85vw);
    }

    .page-toc-backdrop {
      display: block;
      position: fixed;
      inset: 44px 0 0;
      z-index: 39;
      padding: 0;
      border: 0;
      background: rgba(15, 15, 15, 0.35);
      cursor: default;
    }
  }
</style>
