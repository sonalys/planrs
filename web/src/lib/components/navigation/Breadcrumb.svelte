<script lang="ts">
  import { tryDocumentId } from "@/lib/models/ids";
  import type { DocumentId } from "@/lib/models/ids";
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import type { IconName } from "@/lib/components/common/icons";

  export interface BreadcrumbDocument {
    id: DocumentId;
    label: string;
  }

  export interface BreadcrumbItem {
    id: string;
    label: string;
    icon?: string;
    iconName?: IconName;
    documents?: BreadcrumbDocument[];

    onSelect?: () => void;
  }

  interface Props {
    items: BreadcrumbItem[];
    onselect?: (item: BreadcrumbItem) => void;
    onopenpage?: (pageId: DocumentId) => void;
  }

  let { items, onselect, onopenpage }: Props = $props();

  let menu = $state<{
    item: BreadcrumbItem;
    anchor: HTMLElement;
    enter: boolean;
    leaf: boolean;
  } | null>(null);
  let pathMenu = $state<{
    anchor: HTMLElement;
    enter: boolean;
  } | null>(null);
  let root = $state<HTMLElement | null>(null);
  let measure = $state<HTMLElement | null>(null);
  let visibleCount = $state(0);
  let itemsKey = $derived(items.map((item) => item.id).join("\u0000"));
  let itemsMeasureKey = $derived(
    items
      .map((item) => `${item.id}:${item.label}:${item.iconName ?? item.icon ?? ""}`)
      .join("\u0000"),
  );

  type Segment =
    | { kind: "item"; key: string; item: BreadcrumbItem; leaf: boolean }
    | {
        kind: "ellipsis";
        key: string;
        hidden: BreadcrumbItem[];
      };

  let segments = $derived.by<Segment[]>(() => {
    const count = Math.min(Math.max(visibleCount, 0), items.length);
    if (count >= items.length || count <= 0) {
      return items.map((item, index) => ({
        kind: "item",
        key: `${item.id}:${index}`,
        item,
        leaf: index === items.length - 1,
      }));
    }
    const tail = items.slice(items.length - count);
    return [
      {
        kind: "ellipsis",
        key: "ellipsis",
        hidden: items.slice(0, items.length - count),
      },
      ...tail.map((item, index) => {
        const absoluteIndex = items.length - count + index;
        return {
          kind: "item" as const,
          key: `${item.id}:${absoluteIndex}`,
          item,
          leaf: index === tail.length - 1,
        };
      }),
    ];
  });

  function togglePathMenu(event: MouseEvent): void {
    event.stopPropagation();
    if (pathMenu) {
      pathMenu = null;
      return;
    }
    menu = null;
    pathMenu = {
      anchor: event.currentTarget as HTMLElement,
      enter: event.detail === 0,
    };
  }

  function activateItem(item: BreadcrumbItem): void {
    if (item.onSelect) {
      item.onSelect();
    } else {
      onselect?.(item);
    }
  }

  function openPathItem(item: BreadcrumbItem): void {
    activateItem(item);
    pathMenu = null;
  }

  function toggleMenu(
    event: MouseEvent,
    item: BreadcrumbItem,
    leaf: boolean,
  ): void {
    event.stopPropagation();
    if (menu?.item.id === item.id) {
      menu = null;
      return;
    }
    pathMenu = null;
    menu = {
      item,
      anchor: event.currentTarget as HTMLElement,
      enter: event.detail === 0,
      leaf,
    };
  }

  function openMenuItem(item: BreadcrumbItem): void {
    activateItem(item);
    menu = null;
  }

  function openPage(pageId: string): void {
    const id = tryDocumentId(pageId);
    if (id) onopenpage?.(id);
    menu = null;
  }

  $effect(() => {
    itemsKey;
    menu = null;
    pathMenu = null;
  });
  $effect(() => {
    itemsMeasureKey;
    const nav = root;
    const mirror = measure;
    if (!nav || !mirror) return;
    if (items.length === 0) {
      visibleCount = 0;
      return;
    }
    const update = () => {
      if (items.length === 0) {
        visibleCount = 0;
        return;
      }
      const navWidth = nav.clientWidth;
      if (mirror.scrollWidth <= navWidth) {
        visibleCount = items.length;
        return;
      }
      const nodes = mirror.querySelectorAll<HTMLElement>(
        "[data-breadcrumb-item]",
      );
      const list = mirror.querySelector<HTMLElement>(".breadcrumb-list");
      const gap = list
        ? Number.parseFloat(
            getComputedStyle(list).columnGap || getComputedStyle(list).gap,
          ) || 4
        : 4;
      let used = 20 + gap;
      let count = 0;
      for (let index = nodes.length - 1; index >= 1; index -= 1) {
        const node = nodes[index];
        if (!node) break;
        const addition = gap + node.getBoundingClientRect().width;
        if (used + addition > navWidth) break;
        used += addition;
        count += 1;
      }
      visibleCount = Math.max(1, count);
    };
    if (typeof ResizeObserver === "undefined") {
      update();
      return;
    }
    let frame = 0;
    const schedule = () => {
      if (frame !== 0) return;
      if (typeof requestAnimationFrame === "function") {
        frame = requestAnimationFrame(() => {
          frame = 0;
          update();
        });
      } else {
        update();
      }
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(nav);
    return () => {
      if (frame !== 0 && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(frame);
      }
      observer.disconnect();
    };
  });
</script>

{#snippet crumbIcon(item: BreadcrumbItem)}
  {#if item.iconName}
    <span class="breadcrumb-icon" aria-hidden="true">
      <Icon name={item.iconName} size={14} />
    </span>
  {:else if item.icon}
    <span class="breadcrumb-icon" aria-hidden="true">
      {item.icon}
    </span>
  {/if}
{/snippet}

<nav class="breadcrumb" aria-label="Breadcrumb" bind:this={root}>
  <ol class="breadcrumb-list">
    {#each segments as segment, index (segment.key)}
      <li class="breadcrumb-node">
        {#if index > 0}
          <span class="breadcrumb-separator" aria-hidden="true">/</span>
        {/if}
        {#if segment.kind === "ellipsis"}
          <button
            type="button"
            class="breadcrumb-ellipsis"
            title="Show full path"
            aria-label={`Show full path (${segment.hidden.length} hidden ${
              segment.hidden.length === 1 ? "item" : "items"
            })`}
            aria-haspopup="menu"
            aria-expanded={pathMenu !== null}
            onclick={togglePathMenu}
          >
            …
          </button>
        {:else}
          <span class="breadcrumb-entry">
            {#if segment.item.documents}
              <button
                type="button"
                class="breadcrumb-trigger"
                class:breadcrumb-root={index === 0}
                class:breadcrumb-leaf={segment.leaf}
                aria-current={segment.leaf ? "page" : undefined}
                aria-haspopup="menu"
                aria-expanded={menu?.item.id === segment.item.id}
                onclick={(event) => toggleMenu(event, segment.item, segment.leaf)}
              >
                {@render crumbIcon(segment.item)}
                <span class="breadcrumb-label">{segment.item.label}</span>
                <span class="breadcrumb-chevron" aria-hidden="true">
                  <Icon name="chevron-down" size={10} />
                </span>
              </button>
            {:else if segment.leaf}
              <span
                class="breadcrumb-leaf"
                aria-current="page"
              >
                {@render crumbIcon(segment.item)}
                <span class="breadcrumb-label">{segment.item.label}</span>
              </span>
            {:else if segment.item.onSelect || onselect}
              <button
                type="button"
                class="breadcrumb-link"
                class:breadcrumb-root={index === 0}
                onclick={() => activateItem(segment.item)}
              >
                {@render crumbIcon(segment.item)}
                <span class="breadcrumb-label">{segment.item.label}</span>
              </button>
            {:else}
              <span
                class="breadcrumb-folder"
                class:breadcrumb-root={index === 0}
              >
                {@render crumbIcon(segment.item)}
                <span class="breadcrumb-label">{segment.item.label}</span>
              </span>
            {/if}
          </span>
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
          <span class="breadcrumb-entry">
            {#if item.documents}
              <span
                class="breadcrumb-trigger"
                class:breadcrumb-root={index === 0}
                class:breadcrumb-leaf={index === items.length - 1}
              >
                {@render crumbIcon(item)}
                <span class="breadcrumb-label">{item.label}</span>
                <span class="breadcrumb-chevron"></span>
              </span>
            {:else}
              <span
                class="breadcrumb-folder"
                class:breadcrumb-root={index === 0}
                class:breadcrumb-leaf={index === items.length - 1}
              >
                {@render crumbIcon(item)}
                <span class="breadcrumb-label">{item.label}</span>
              </span>
            {/if}
          </span>
        </li>
      {/each}
    </ol>
  </div>
  {#if menu}
    <FloatingMenu
      class="breadcrumb-menu"
      anchor={menu.anchor}
      placement="bottom-start"
      gap={6}
      mode="menu"
      initialFocus={menu.enter ? "first" : "container"}
      restoreFocus="escape"
      ariaLabel={menu.item.label}
      onclose={() => {
        menu = null;
      }}
    >
      {#if !menu.leaf && (menu.item.onSelect || onselect)}
        {@const currentMenuItem = menu.item}
        <ul class="breadcrumb-menu-list">
          <li>
            <button
              type="button"
              role="menuitem"
              class="breadcrumb-menu-document breadcrumb-menu-action"
              onclick={() => openMenuItem(currentMenuItem)}
            >
              {@render crumbIcon(currentMenuItem)}
              <span class="breadcrumb-label">{currentMenuItem.label}</span>
            </button>
          </li>
        </ul>
        <div class="breadcrumb-menu-divider" role="separator"></div>
      {:else}
        <p class="breadcrumb-menu-heading">{menu.item.label}</p>
        <div class="breadcrumb-menu-divider" role="separator"></div>
      {/if}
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
                <span class="breadcrumb-menu-document-title">
                  {document.label}
                </span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </FloatingMenu>
  {/if}
  {#if pathMenu}
    <FloatingMenu
      class="breadcrumb-menu breadcrumb-path-menu"
      anchor={pathMenu.anchor}
      placement="bottom-start"
      gap={6}
      mode="menu"
      initialFocus={pathMenu.enter ? "first" : "container"}
      restoreFocus="escape"
      ariaLabel="Full path"
      onclose={() => {
        pathMenu = null;
      }}
    >
      <p class="breadcrumb-menu-heading">Full path</p>
      <div class="breadcrumb-menu-divider" role="separator"></div>
      <ul class="breadcrumb-menu-list">
        {#each items as item, index (item.id)}
          <li>
            <button
              type="button"
              role="menuitem"
              class="breadcrumb-menu-document breadcrumb-path-option"
              class:current={index === items.length - 1}
              aria-current={index === items.length - 1 ? "page" : undefined}
              onclick={() => openPathItem(item)}
            >
              {@render crumbIcon(item)}
              <span class="breadcrumb-label">{item.label}</span>
            </button>
          </li>
        {/each}
      </ul>
    </FloatingMenu>
  {/if}
</nav>

<style>
  .breadcrumb {
    position: relative;
    flex: 1 1 auto;
    min-width: 0;
    padding: 4px 5px;
    margin: -4px -5px;
    overflow: hidden;
    color: var(--text);
    font-size: 13px;
  }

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
    gap: 4px;
    min-width: 0;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .breadcrumb-node {
    display: flex;
    align-items: center;
    gap: 4px;
    flex: 0 1 auto;
    min-width: 0;
  }

  .breadcrumb-entry {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
  }

  .breadcrumb-separator {
    flex: none;
    color: var(--muted);
    opacity: 0.55;
  }

  .breadcrumb-folder,
  .breadcrumb-leaf {
    display: inline-flex;
    align-items: center;
    min-width: 0;
    white-space: nowrap;
  }

  .breadcrumb-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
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

  .breadcrumb-link:focus-visible {
    position: relative;
    z-index: 1;
    border-radius: 3px;
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    color: var(--text);
    filter: none;
  }

  @media (hover: hover) {
    .breadcrumb-link:hover {
      background: transparent;
      color: var(--text);
      filter: none;
    }

    .breadcrumb-link:hover .breadcrumb-label {
      text-decoration: underline;
      text-underline-offset: 3px;
    }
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
    display: inline-flex;
    align-items: center;
    flex: none;
    margin-right: 4px;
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

  .breadcrumb-ellipsis:focus-visible {
    color: var(--text);
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  @media (hover: hover) {
    .breadcrumb-ellipsis:hover {
      background: transparent;
      color: var(--text);
      text-decoration: underline;
      text-underline-offset: 3px;
    }
  }

  .breadcrumb-trigger {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 3px;
    min-width: 0;
    max-width: 196px;
    padding: 2px 5px;
    margin: -2px 0;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: inherit;
    font: inherit;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color 120ms ease, color 120ms ease;
  }

  .breadcrumb-trigger.breadcrumb-leaf {
    max-width: 376px;
  }

  .breadcrumb-trigger.breadcrumb-root {
    max-width: 176px;
  }

  .breadcrumb-chevron {
    display: inline-grid;
    place-items: center;
    flex: none;
    width: 12px;
    height: 12px;
    color: var(--muted);
  }

  @media (pointer: coarse) {
    .breadcrumb-trigger {
      min-height: 28px;
    }

    .breadcrumb-trigger::after {
      content: "";
      position: absolute;
      inset: -4px -2px;
    }
  }

  @media (max-width: 560px) {
    .breadcrumb-list,
    .breadcrumb-node {
      gap: 3px;
    }

    .breadcrumb-entry {
      gap: 1px;
    }
  }

  .breadcrumb-trigger:focus-visible,
  .breadcrumb-trigger[aria-expanded="true"] {
    background: transparent;
    color: var(--text);
  }

  .breadcrumb-trigger[aria-expanded="true"] .breadcrumb-label {
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .breadcrumb-trigger:focus-visible {
    position: relative;
    z-index: 1;
    outline: 2px solid var(--accent);
    outline-offset: 0;
  }

  .breadcrumb-trigger[aria-expanded="true"] .breadcrumb-chevron {
    color: var(--text);
  }

  @media (hover: hover) {
    .breadcrumb-trigger:hover {
      background: transparent;
      color: var(--text);
    }

    .breadcrumb-trigger:hover .breadcrumb-label {
      text-decoration: underline;
      text-underline-offset: 3px;
    }

    .breadcrumb-trigger:hover .breadcrumb-chevron {
      color: var(--text);
    }
  }

  .breadcrumb-chevron :global(svg) {
    transition: transform 150ms ease;
  }

  .breadcrumb-trigger[aria-expanded="true"] .breadcrumb-chevron :global(svg) {
    transform: rotate(180deg);
  }

  :global(.floating-menu.breadcrumb-menu) {
    width: min(280px, calc(100vw - 16px));
    max-width: min(280px, calc(100vw - 16px));
    max-height: 320px;
    padding: 4px;
  }

  .breadcrumb-menu-heading {
    margin: 5px 10px 6px;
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
    gap: 0;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .breadcrumb-menu-document {
    display: block;
    width: 100%;
    padding: 7px 10px;
    overflow: hidden;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;
  }

  .breadcrumb-menu-list:first-child > li:first-child > .breadcrumb-menu-document {
    border-start-start-radius: var(--radius-menu-end);
    border-start-end-radius: var(--radius-menu-end);
  }

  .breadcrumb-menu-list:last-child > li:last-child > .breadcrumb-menu-document {
    border-end-start-radius: var(--radius-menu-end);
    border-end-end-radius: var(--radius-menu-end);
  }

  .breadcrumb-menu-document:focus-visible {
    background: var(--hover);
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: calc(-1 * var(--focus-ring-width));
  }

  @media (hover: hover) {
    .breadcrumb-menu-document:hover {
      background: var(--hover);

    }
  }

  .breadcrumb-path-option,
  .breadcrumb-menu-action {
    display: flex;
    align-items: center;
  }

  .breadcrumb-menu-action {
    font-weight: 500;
  }

  .breadcrumb-menu-divider {
    height: 1px;
    margin: 3px 6px;
    background: var(--border);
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
    .breadcrumb-trigger,
    .breadcrumb-chevron :global(svg) {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .breadcrumb-leaf[aria-current="page"] {
      text-decoration: underline;
      text-underline-offset: 3px;
    }
  }
</style>
