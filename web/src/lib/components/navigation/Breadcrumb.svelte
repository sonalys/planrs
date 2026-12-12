<script lang="ts">
  import { tryDocumentId } from '@/lib/models/ids'
  import type { DocumentId } from '@/lib/models/ids'
  import Icon from '@/lib/components/common/Icon.svelte'

  export interface BreadcrumbDocument {
    id: DocumentId
    label: string
  }

  export interface BreadcrumbItem {
    id: string
    label: string
    icon?: string
    documents?: BreadcrumbDocument[]
  }

  interface Props {
    items: BreadcrumbItem[]
    onselect?: (item: BreadcrumbItem) => void
    onopenpage?: (pageId: DocumentId) => void
  }

  let { items, onselect, onopenpage }: Props = $props()

  let menu = $state<{
    item: BreadcrumbItem
    x: number
    y: number
    maxHeight: number
  } | null>(null)
  let pathMenu = $state<{
    x: number
    y: number
    maxHeight: number
  } | null>(null)
  let root = $state<HTMLElement | null>(null)
  let measure = $state<HTMLElement | null>(null)
  let visibleCount = $state(0)
  let itemsKey = $derived(items.map((item) => item.id).join('\u0000'))
  let itemsMeasureKey = $derived(
    items.map((item) => `${item.id}:${item.label}`).join('\u0000'),
  )

  type Segment =
    | { kind: 'item'; key: string; item: BreadcrumbItem; leaf: boolean }
    | {
        kind: 'ellipsis'
        key: string
        hidden: BreadcrumbItem[]
      }

  let segments = $derived.by<Segment[]>(() => {
    const count = Math.min(Math.max(visibleCount, 0), items.length)
    if (count >= items.length || count <= 0) {
      return items.map((item, index) => ({
        kind: 'item',
        key: `${item.id}:${index}`,
        item,
        leaf: index === items.length - 1,
      }))
    }
    const tail = items.slice(items.length - count)
    return [
      {
        kind: 'ellipsis',
        key: 'ellipsis',
        hidden: items.slice(0, items.length - count),
      },
      ...tail.map((item, index) => {
        const absoluteIndex = items.length - count + index
        return {
          kind: 'item' as const,
          key: `${item.id}:${absoluteIndex}`,
          item,
          leaf: index === tail.length - 1,
        }
      }),
    ]
  })

  function menuPosition(event: MouseEvent): {
    x: number
    y: number
    maxHeight: number
  } {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const width = 280
    const y = rect.bottom + 6
    return {
      x: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
      y,
      maxHeight: Math.max(80, Math.min(320, window.innerHeight - y - 12)),
    }
  }

  function togglePathMenu(event: MouseEvent): void {
    event.stopPropagation()
    if (pathMenu) {
      pathMenu = null
      return
    }
    menu = null
    pathMenu = menuPosition(event)
  }

  function openPathItem(item: BreadcrumbItem): void {
    onselect?.(item)
    pathMenu = null
  }

  function toggleMenu(event: MouseEvent, item: BreadcrumbItem): void {
    event.stopPropagation()
    if (menu?.item.id === item.id) {
      menu = null
      return
    }
    pathMenu = null
    menu = {
      item,
      ...menuPosition(event),
    }
  }

  function openPage(pageId: string): void {
    const id = tryDocumentId(pageId)
    if (id) onopenpage?.(id)
    menu = null
  }

  function portal(node: HTMLElement): { destroy: () => void } {
    document.body.appendChild(node)
    return {
      destroy() {
        node.remove()
      },
    }
  }

  function handleWindowClick(event: MouseEvent): void {
    if (!menu && !pathMenu) return
    const target = event.target
    if (
      target instanceof Element &&
      target.closest(
        '.breadcrumb-menu, .breadcrumb-menu-trigger, .breadcrumb-path-menu, .breadcrumb-ellipsis',
      )
    ) {
      return
    }
    menu = null
    pathMenu = null
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || (!menu && !pathMenu)) return
    event.preventDefault()
    menu = null
    pathMenu = null
  }

  $effect(() => {
    itemsKey
    menu = null
    pathMenu = null
  })

  // Collapse only when the full path does not fit. The hidden mirror always
  // lays out every crumb, so a resize can expand the breadcrumb again. When
  // space is tight, keep the deepest crumbs and hide the shallow ancestors.
  $effect(() => {
    itemsMeasureKey
    const nav = root
    const mirror = measure
    if (!nav || !mirror) return
    const update = () => {
      if (items.length === 0) {
        visibleCount = 0
        return
      }
      if (mirror.scrollWidth <= nav.clientWidth) {
        visibleCount = items.length
        return
      }
      const nodes = mirror.querySelectorAll<HTMLElement>(
        '[data-breadcrumb-item]',
      )
      const gap = 6
      // Ellipsis button plus the gap before the first visible crumb.
      let used = 30
      let count = 0
      for (let index = nodes.length - 1; index >= 1; index -= 1) {
        const node = nodes[index]
        if (!node) break
        const addition = gap + node.getBoundingClientRect().width
        if (used + addition > nav.clientWidth) break
        used += addition
        count += 1
      }
      visibleCount = Math.max(1, count)
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    let frame = 0
    const schedule = () => {
      if (frame !== 0) return
      if (typeof requestAnimationFrame === 'function') {
        frame = requestAnimationFrame(() => {
          frame = 0
          update()
        })
      } else {
        update()
      }
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(nav)
    return () => {
      if (frame !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame)
      }
      observer.disconnect()
    }
  })
</script>

<svelte:window
  onclick={handleWindowClick}
  onkeydown={handleWindowKeydown}
  onresize={() => {
    menu = null
    pathMenu = null
  }}
/>

<nav class="breadcrumb" aria-label="Breadcrumb" bind:this={root}>
  <ol class="breadcrumb-list">
    {#each segments as segment, index (segment.key)}
      <li class="breadcrumb-node">
        {#if index > 0}
          <span class="breadcrumb-separator" aria-hidden="true">/</span>
        {/if}
        {#if segment.kind === 'ellipsis'}
          <button
            type="button"
            class="breadcrumb-ellipsis"
            title="Show full path"
            aria-label={`Show full path (${segment.hidden.length} hidden ${
              segment.hidden.length === 1 ? 'item' : 'items'
            })`}
            aria-haspopup="menu"
            aria-expanded={pathMenu !== null}
            onclick={togglePathMenu}
          >
            …
          </button>
        {:else if segment.leaf}
          <span
            class="breadcrumb-leaf"
            aria-current="page"
            title={segment.item.label}
          >
            {#if segment.item.icon}
              <span class="breadcrumb-icon" aria-hidden="true"
                >{segment.item.icon}</span
              >
            {/if}
            {segment.item.label}
          </span>
        {:else if onselect}
          <button
            type="button"
            class="breadcrumb-link"
            class:breadcrumb-root={index === 0}
            title={`Go to ${segment.item.label}`}
            onclick={() => onselect?.(segment.item)}
          >
            {#if segment.item.icon}
              <span class="breadcrumb-icon" aria-hidden="true"
                >{segment.item.icon}</span
              >
            {/if}
            <span class="breadcrumb-label">{segment.item.label}</span>
          </button>
        {:else}
          <span
            class="breadcrumb-folder"
            class:breadcrumb-root={index === 0}
            title={segment.item.label}
          >
            {#if segment.item.icon}
              <span class="breadcrumb-icon" aria-hidden="true"
                >{segment.item.icon}</span
              >
            {/if}
            {segment.item.label}
          </span>
        {/if}
        {#if segment.kind !== 'ellipsis' && segment.item.documents}
          <button
            type="button"
            class="breadcrumb-menu-trigger"
            title={`List documents in ${segment.item.label}`}
            aria-label={`List documents in ${segment.item.label}`}
            aria-haspopup="menu"
            aria-expanded={menu?.item.id === segment.item.id}
            onclick={(event) => toggleMenu(event, segment.item)}
          >
            <Icon name="chevron-down" size={10} />
          </button>
        {/if}
      </li>
    {/each}
  </ol>
  <div class="breadcrumb-measure" aria-hidden="true" bind:this={measure}>
    <ol class="breadcrumb-list">
      {#each items as item, index (item.id)}
        <li class="breadcrumb-node" data-breadcrumb-item={index}>
          {#if index > 0}
            <span class="breadcrumb-separator">/</span>
          {/if}
          <span
            class="breadcrumb-folder"
            class:breadcrumb-root={index === 0}
            class:breadcrumb-leaf={index === items.length - 1}
          >
            {#if item.icon}
              <span class="breadcrumb-icon">{item.icon}</span>
            {/if}
            {item.label}
          </span>
          {#if item.documents}
            <span class="breadcrumb-menu-trigger"></span>
          {/if}
        </li>
      {/each}
    </ol>
  </div>
  {#if menu}
    <div
      class="breadcrumb-menu"
      role="menu"
      aria-label={`Documents in ${menu.item.label}`}
      style={`left: ${menu.x}px; top: ${menu.y}px; max-height: ${menu.maxHeight}px`}
      use:portal
    >
      <p class="breadcrumb-menu-heading">{menu.item.label}</p>
      {#if (menu.item.documents ?? []).length === 0}
        <p class="breadcrumb-menu-empty">No documents</p>
      {:else}
        <ul class="breadcrumb-menu-list">
          {#each menu.item.documents ?? [] as document (document.id)}
            <li>
              <button
                type="button"
                role="menuitem"
                class="breadcrumb-menu-document"
                onclick={() => openPage(document.id)}
              >
                <span class="breadcrumb-menu-document-title"
                  >{document.label}</span
                >
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
  {#if pathMenu}
    <div
      class="breadcrumb-menu breadcrumb-path-menu"
      role="menu"
      aria-label="Full path"
      style={`left: ${pathMenu.x}px; top: ${pathMenu.y}px; max-height: ${pathMenu.maxHeight}px`}
      use:portal
    >
      <p class="breadcrumb-menu-heading">Full path</p>
      <ul class="breadcrumb-menu-list">
        {#each items as item, index (item.id)}
          <li>
            <button
              type="button"
              role="menuitem"
              class="breadcrumb-menu-document breadcrumb-path-option"
              class:current={index === items.length - 1}
              aria-current={index === items.length - 1 ? 'page' : undefined}
              title={`Go to ${item.label}`}
              onclick={() => openPathItem(item)}
            >
              {#if item.icon}
                <span class="breadcrumb-icon" aria-hidden="true"
                  >{item.icon}</span
                >
              {/if}
              {item.label}
            </button>
          </li>
        {/each}
      </ul>
    </div>
  {/if}
</nav>

<style>
  .breadcrumb {
    position: relative;
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    color: var(--text);
    font-size: 13px;
  }

  /* Invisible copy of the full path used to decide whether it fits. */
  .breadcrumb-measure {
    position: absolute;
    top: 0;
    left: 0;
    width: max-content;
    visibility: hidden;
    pointer-events: none;
  }

  .breadcrumb-list {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .breadcrumb-node {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 0 1 auto;
    min-width: 0;
  }

  .breadcrumb-separator {
    flex: none;
    color: var(--muted);
    opacity: 0.55;
  }

  .breadcrumb-folder,
  .breadcrumb-leaf {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .breadcrumb-link {
    display: inline-flex;
    align-items: center;
    min-width: 0;
    max-width: 180px;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    white-space: nowrap;
    cursor: pointer;
    transition: color 120ms ease;
  }

  .breadcrumb-link .breadcrumb-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .breadcrumb-link:hover,
  .breadcrumb-link:focus-visible {
    color: var(--accent);
    filter: none;
  }

  .breadcrumb-link:hover .breadcrumb-label {
    text-decoration: underline;
  }

  .breadcrumb-link:focus-visible {
    position: relative;
    z-index: 1;
    border-radius: 3px;
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .breadcrumb-folder {
    max-width: 180px;
  }

  .breadcrumb-leaf {
    max-width: 360px;
  }

  .breadcrumb-root {
    max-width: 160px;
    color: var(--text);
    font-weight: 500;
  }

  .breadcrumb-icon {
    flex: none;
    margin-right: 3px;
  }

  .breadcrumb-ellipsis {
    display: grid;
    place-items: center;
    min-width: 20px;
    height: 20px;
    padding: 0 4px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--muted);
    font: inherit;
    line-height: 1;
    cursor: pointer;
  }

  .breadcrumb-ellipsis:hover,
  .breadcrumb-ellipsis:focus-visible {
    background: var(--hover);
    color: var(--text);
  }

  .breadcrumb-menu-trigger {
    display: grid;
    place-items: center;
    flex: none;
    width: 18px;
    height: 18px;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
  }

  .breadcrumb-menu-trigger:hover,
  .breadcrumb-menu-trigger:focus-visible,
  .breadcrumb-menu-trigger[aria-expanded='true'] {
    background: var(--hover);
    color: var(--text);
  }

  .breadcrumb-menu-trigger :global(svg) {
    transition: transform 150ms ease;
  }

  .breadcrumb-menu-trigger[aria-expanded='true'] :global(svg) {
    transform: rotate(180deg);
  }

  .breadcrumb-menu {
    position: fixed;
    z-index: 50;
    width: min(280px, calc(100vw - 16px));
    max-height: 320px;
    overflow: auto;
    padding: 6px;
    border: 1px solid var(--popover-border);
    border-radius: var(--radius-lg);
    background: var(--popover-bg);
    backdrop-filter: var(--popover-backdrop);
    -webkit-backdrop-filter: var(--popover-backdrop);
    box-shadow: var(--popover-shadow);
  }

  .breadcrumb-menu-heading {
    margin: 4px 8px 6px;
    overflow: hidden;
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-overflow: ellipsis;
    text-transform: uppercase;
    white-space: nowrap;
  }

  .breadcrumb-menu-list {
    display: flex;
    flex-direction: column;
    gap: 1px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .breadcrumb-menu-document {
    display: block;
    width: 100%;
    padding: 7px 8px;
    overflow: hidden;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;
  }

  .breadcrumb-menu-document:hover,
  .breadcrumb-menu-document:focus-visible {
    background: var(--hover);
  }

  .breadcrumb-path-option.current {
    color: var(--muted);
  }

  .breadcrumb-menu-empty {
    margin: 4px 8px 8px;
    color: var(--muted);
    font-size: 12px;
  }

  @media (prefers-reduced-motion: reduce) {
    .breadcrumb-link,
    .breadcrumb-menu-trigger :global(svg) {
      transition: none;
    }
  }
</style>
