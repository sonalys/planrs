<script lang="ts">
  import type { Snippet } from "svelte";
  import Breadcrumb, { type BreadcrumbItem } from "./Breadcrumb.svelte";
  import { getViewChrome } from "./viewChrome.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import type { DocumentId } from "@/lib/models/ids";

  interface Props {
    mobileSidebarOpen: boolean;
    breadcrumbItems: BreadcrumbItem[];
    onmobiletoggle: () => void;
    onnavigatebreadcrumb?: (item: BreadcrumbItem) => void;
    onopenbreadcrumbpage: (pageId: DocumentId) => void;
    onopensearch?: () => void;

    presence?: Snippet;

    actions?: Snippet;
  }

  let {
    mobileSidebarOpen,
    breadcrumbItems,
    onmobiletoggle,
    onnavigatebreadcrumb,
    onopenbreadcrumbpage,
    onopensearch,
    presence,
    actions,
  }: Props = $props();

  const viewChrome = getViewChrome();
  const activePresence = $derived(
    presence ?? viewChrome?.topbarPresence ?? null,
  );
  const activeActions = $derived(actions ?? viewChrome?.topbarActions ?? null);
  const isApplePlatform =
    typeof navigator !== "undefined" &&
    /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
  const searchShortcutHint = isApplePlatform ? "⌘K" : "Ctrl K";
</script>

<header class="topbar">
  <div class="topbar-left">
    <button
      type="button"
      class="icon-button borderless mobile-sidebar-toggle"
      aria-label={mobileSidebarOpen ? "Close sidebar" : "Open sidebar"}
      aria-expanded={mobileSidebarOpen}
      aria-controls="primary-sidebar"
      aria-keyshortcuts="Control+["
      title={`${mobileSidebarOpen ? "Close sidebar" : "Open sidebar"} (Ctrl+[)`}
      onclick={onmobiletoggle}
    >
      <Icon name="menu" />
    </button>
    <Breadcrumb
      items={breadcrumbItems}
      onselect={onnavigatebreadcrumb}
      onopenpage={onopenbreadcrumbpage}
    />
    {#if activePresence}
      {@render activePresence()}
    {/if}
  </div>
  <div class="topbar-actions">
    {#if onopensearch}
      <button
        type="button"
        class="topbar-search-trigger"
        aria-label="Search workspace"
        aria-keyshortcuts="Control+K Meta+K"
        title={`Search workspace (${searchShortcutHint})`}
        onclick={onopensearch}
      >
        <Icon name="search" size={14} />
        <span class="topbar-search-label">Search</span>
        <kbd class="topbar-search-kbd" aria-hidden="true">{searchShortcutHint}</kbd>
      </button>
    {/if}
    {#if activeActions}
      {@render activeActions()}
    {/if}
  </div>
</header>
