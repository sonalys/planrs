<script lang="ts">
  import { tryDocumentId } from './ids'
  import type { DocumentId } from './ids'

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
    maxVisible?: number
    onselect?: (item: BreadcrumbItem) => void
    onopenpage?: (pageId: DocumentId) => void
  }

  let { items, maxVisible = 4, onselect, onopenpage }: Props = $props()

  let expandedKey = $state('')
  let menu = $state<{
    item: BreadcrumbItem
    x: number
    y: number
    maxHeight: number
  } | null>(null)
  let itemsKey = $derived(items.map((item) => item.id).join('\u0000'))
  let expanded = $derived(expandedKey === itemsKey)

  type Segment =
    | { kind: 'item'; key: string; item: BreadcrumbItem; leaf: boolean }
    | {
        kind: 'ellipsis'
        key: string
        hidden: BreadcrumbItem[]
      }

  let segments = $derived.by<Segment[]>(() => {
    if (items.length <= maxVisible || expanded) {
      return items.map((item, index) => ({
        kind: 'item',
        key: `${item.id}:${index}`,
        item,
        leaf: index === items.length - 1,
      }))
    }
    const tailCount = Math.max(1, maxVisible - 2)
    const tail = items.slice(items.length - tailCount)
    const hidden = items.slice(1, items.length - tailCount)
    return [
      { kind: 'item', key: `${items[0]!.id}:0`, item: items[0]!, leaf: false },
      { kind: 'ellipsis', key: 'ellipsis', hidden },
      ...tail.map((item, index) => ({
        kind: 'item' as const,
        key: `${item.id}:${items.length - tailCount + index}`,
        item,
        leaf: index === tail.length - 1,
      })),
    ]
  })

  function toggleExpanded(): void {
    expandedKey = expanded ? '' : itemsKey
  }

  function toggleMenu(event: MouseEvent, item: BreadcrumbItem): void {
    event.stopPropagation()
    if (menu?.item.id === item.id) {
      menu = null
      return
    }
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const width = 280
    const y = rect.bottom + 6
    menu = {
      item,
      x: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
      y,
      maxHeight: Math.max(80, Math.min(320, window.innerHeight - y - 12)),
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
    if (!menu) return
    const target = event.target
    if (
      target instanceof Element &&
      target.closest('.breadcrumb-menu, .breadcrumb-menu-trigger')
    ) {
      return
    }
    menu = null
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !menu) return
    event.preventDefault()
    menu = null
  }

  $effect(() => {
    itemsKey
    menu = null
  })
</script>

<svelte:window
  onclick={handleWindowClick}
  onkeydown={handleWindowKeydown}
  onresize={() => (menu = null)}
/>

<nav class="breadcrumb" aria-label="Breadcrumb">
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
            title={`Show full path: ${segment.hidden
              .map((item) => item.label)
              .join(' / ')}`}
            aria-label={`Show ${segment.hidden.length} hidden path ${
              segment.hidden.length === 1 ? 'item' : 'items'
            }`}
            aria-expanded={expanded}
            onclick={toggleExpanded}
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
            <svg
              viewBox="0 0 16 16"
              width="10"
              height="10"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M3 5l5 5 5-5" />
            </svg>
          </button>
        {/if}
      </li>
    {/each}
  </ol>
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
</nav>

<style>
  .breadcrumb {
    min-width: 0;
    overflow: hidden;
    color: var(--muted);
    font-size: 13px;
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
  }

  .breadcrumb-link .breadcrumb-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .breadcrumb-link:hover .breadcrumb-label {
    text-decoration: underline;
  }

  .breadcrumb-link:focus-visible {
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

  .breadcrumb-menu {
    position: fixed;
    z-index: 50;
    width: min(280px, calc(100vw - 16px));
    max-height: 320px;
    overflow: auto;
    padding: 6px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--page);
    box-shadow: var(--shadow);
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

  .breadcrumb-menu-empty {
    margin: 4px 8px 8px;
    color: var(--muted);
    font-size: 12px;
  }
</style>
