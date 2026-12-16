<script lang="ts">
  import "@/styles/automations.css";
  import { type ComponentProps, tick, type Snippet } from "svelte";
  import type { PageBlock } from "@/lib/app/automations/automationValues";
  import Icon from "@/lib/components/common/Icon.svelte";
  import { modalDialog } from "@/lib/components/common/modalDialog";
  import PropertyValueDisplay from "@/lib/components/properties/PropertyValueDisplay.svelte";
  import ViewBlockPreview from "@/lib/components/app/view/ViewBlockPreview.svelte";
  import type { PreviewLimits, PreviewMark } from "@/lib/app/page/viewPreviews";
  import type { PageVariable } from "@/lib/models/automations/automations";
  import {
    nodeLook,
    pathTo,
    ROOT_ID,
    searchTree,
    shownNodes,
    typeAhead,
    type ValueNode,
    valueTree,
  } from "@/lib/models/automations/valueTree";

  interface Props {
    variables: readonly PageVariable[];

    label?: string;
    ariaLabel?: string;

    children?: Snippet;
    disabled?: boolean;

    triggerClass?: string;

    current?: string;

    blockOf?: (blockId: string) => PageBlock | null;

    valueLook?: ValueLook;

    buttonless?: boolean;

    onclose?: () => void;
    onpick: (key: string) => void;
  }

  type ValueLook = Pick<
    ComponentProps<typeof PropertyValueDisplay>,
    "documents" | "users" | "referenceValues" | "referenceAccess"
  >;

  let {
    variables,
    label = "Add a value…",
    ariaLabel,
    children,
    disabled = false,
    triggerClass = "secondary small",
    current,
    blockOf,
    valueLook,
    buttonless = false,
    onclose,
    onpick,
  }: Props = $props();

  export function show(): Promise<void> {
    return openPicker();
  }
  const uid = $props.id();

  const DRAWN_LIMITS: PreviewLimits = { entries: 50, rows: 50, columns: 8 };

  let open = $state(false);
  let trigger = $state<HTMLButtonElement | null>(null);
  let treeElement = $state<HTMLElement | null>(null);
  let searchField = $state<HTMLInputElement | null>(null);

  let expanded = $state<Set<string>>(new Set([ROOT_ID]));

  let searchExpanded = $state<Set<string>>(new Set());

  let active = $state<string>(ROOT_ID);
  let query = $state("");

  const tree = $derived(valueTree(variables));
  const found = $derived(query.trim() === "" ? null : searchTree(tree, query));
  const shownExpanded = $derived(found ? searchExpanded : expanded);
  const shown = $derived(shownNodes(found?.root ?? tree, shownExpanded));
  const activeIndex = $derived(
    Math.max(
      0,
      shown.findIndex((entry) => entry.node.id === active),
    ),
  );
  const activeEntry = $derived(shown[activeIndex]);

  const previewPath = $derived(
    pathTo(tree, (node) => node.id === activeEntry?.node.id) ?? [tree],
  );
  const previewNode = $derived(previewPath[previewPath.length - 1]);

  const place = $derived(
    previewPath.findLast((node) => node.variable?.place)?.variable?.place ??
      null,
  );
  const drawnId = $derived(place?.block ?? null);
  const drawn = $derived(drawnId && blockOf ? blockOf(drawnId) : null);
  const mark = $derived.by((): PreviewMark | undefined => {
    if (!place) return undefined;
    const { block: _, field, ...rest } = place;
    return {
      ...rest,
      ...(field === "checked" || field === "label" ? { field } : {}),
    };
  });

  const drawnValue = $derived(previewNode.variable?.drawn ?? null);

  function shift(
    start: number,
    end: number,
    from: number,
    size: number,
  ): number {
    if (start < from) return start - from;
    if (end > from + size) return Math.min(end - (from + size), start - from);
    return 0;
  }

  function markInSight(container: HTMLElement) {
    const bring = () => {
      const part = container.querySelector<HTMLElement>("[data-marked]");
      if (!part) return;
      const view = container.getBoundingClientRect();
      const box = part.getBoundingClientRect();
      const ring = 4;
      const top = shift(
        box.top - ring,
        box.bottom + ring,
        view.top + container.clientTop,
        container.clientHeight,
      );
      const left = shift(
        box.left - ring,
        box.right + ring,
        view.left + container.clientLeft,
        container.clientWidth,
      );
      if (top !== 0 || left !== 0)
        container.scrollBy({ top, left, behavior: "instant" });
    };
    bring();
    const observer = new MutationObserver(bring);
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-marked"],
    });
    return { destroy: () => observer.disconnect() };
  }

  async function openPicker(): Promise<void> {
    query = "";
    const path = current
      ? pathTo(tree, (node) => node.variable?.key === current)
      : null;
    if (path) {
      expanded = new Set([
        ROOT_ID,
        ...path.slice(0, -1).map((node) => node.id),
      ]);
      active = path[path.length - 1].id;
    } else {
      expanded = new Set([ROOT_ID]);
      active = ROOT_ID;
    }
    open = true;
    await tick();
    if (path) focusItem(active);
    else searchField?.focus();
  }

  async function close(): Promise<void> {
    open = false;
    await tick();
    if (!buttonless) trigger?.focus();
    onclose?.();
  }

  function pick(variable: PageVariable): void {
    onpick(variable.key);
    void close();
  }

  function itemFor(id: string): HTMLElement | undefined {
    return [
      ...(treeElement?.querySelectorAll<HTMLElement>('[role="treeitem"]') ??
        []),
    ].find((item) => item.dataset.id === id);
  }

  function focusItem(id: string): void {
    const item = itemFor(id);
    item?.focus({ preventScroll: true });
    item?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  async function moveTo(id: string): Promise<void> {
    active = id;
    await tick();
    focusItem(id);
  }

  function setExpanded(id: string, value: boolean): void {
    const next = new Set(shownExpanded);
    if (value) next.add(id);
    else next.delete(id);
    if (found) searchExpanded = next;
    else expanded = next;
  }

  function search(value: string): void {
    const searching = query.trim() !== "";
    query = value;
    if (value.trim() !== "") {
      const result = searchTree(tree, value);
      searchExpanded = result.expanded;
      active = result.first ?? ROOT_ID;
    } else if (searching) {
      const visible = new Set(
        shownNodes(tree, expanded).map((entry) => entry.node.id),
      );
      const path = pathTo(tree, (node) => node.id === active) ?? [];
      active =
        path.filter((node) => visible.has(node.id)).at(-1)?.id ?? ROOT_ID;
    }
  }

  function handleSearchKeydown(event: KeyboardEvent): void {
    if (event.key !== "ArrowDown" && event.key !== "Enter") return;
    event.preventDefault();
    focusItem(activeEntry?.node.id ?? ROOT_ID);
  }

  let typed = "";
  let typedAt = 0;

  function handleTreeKeydown(event: KeyboardEvent): void {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.defaultPrevented ||
      !activeEntry
    )
      return;
    const { node, parent } = activeEntry;
    const holds = node.children.length > 0;
    const isOpen = holds && shownExpanded.has(node.id);
    let next: number | null = null;
    switch (event.key) {
      case "ArrowDown":
        next = activeIndex + 1 < shown.length ? activeIndex + 1 : null;
        break;
      case "ArrowUp":
        next = activeIndex > 0 ? activeIndex - 1 : null;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = shown.length - 1;
        break;
      case "ArrowRight":
        if (!holds) return;
        if (!isOpen) {
          event.preventDefault();
          setExpanded(node.id, true);
          return;
        }
        next = activeIndex + 1;
        break;
      case "ArrowLeft":
        if (isOpen) {
          event.preventDefault();
          setExpanded(node.id, false);
          return;
        }
        next =
          parent === null
            ? null
            : shown.findIndex((entry) => entry.node.id === parent);
        break;
      case "Enter":
        event.preventDefault();
        if (node.variable) pick(node.variable);
        else if (holds) setExpanded(node.id, !isOpen);
        return;
      default: {
        if (event.key.length !== 1 || event.key === " ") return;
        const now = Date.now();
        typed = now - typedAt > 500 ? event.key : typed + event.key;
        typedAt = now;
        next = typeAhead(shown, activeIndex, typed);
      }
    }
    if (next === null || next < 0 || next === activeIndex) return;
    event.preventDefault();
    void moveTo(shown[next].node.id);
  }

  function handleTreeClick(event: MouseEvent): void {
    const item =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('[role="treeitem"]')
        : null;
    const id = item?.dataset.id;
    if (!id) return;
    if (
      event.target instanceof Element &&
      event.target.closest(".value-tree-toggle")
    )
      setExpanded(id, !shownExpanded.has(id));
    void moveTo(id);
  }
</script>

<div class="value-picker">
  {#if !buttonless}
    <button
      type="button"
      class={children ? "value-picker-field" : triggerClass}
      bind:this={trigger}
      aria-haspopup="dialog"
      aria-label={ariaLabel}
      {disabled}
      onclick={() => void openPicker()}
    >
      {#if children}
        {@render children()}
        <Icon name="chevron-down" size={14} />
      {:else}
        <Icon name="plus" size={12} />
        {label}
      {/if}
    </button>
  {/if}
  {#if open}
    <dialog
      class="value-tree-dialog"
      aria-labelledby={`${uid}-title`}
      use:modalDialog={close}
    >
      <header class="value-tree-header">
        <h1 id={`${uid}-title`} class="value-tree-title">
          {current ? "Change the value" : "Pick a value"}
        </h1>
        <button
          type="button"
          class="icon-button borderless"
          aria-label="Close"
          onclick={() => void close()}
        >
          <Icon name="close" size={16} />
        </button>
      </header>
      <input
        bind:this={searchField}
        class="value-tree-search"
        type="search"
        aria-label="Search the page's values"
        placeholder="Search the page's values…"
        autocomplete="off"
        value={query}
        oninput={(event) => search(event.currentTarget.value)}
        onkeydown={handleSearchKeydown}
      />
      <div class="value-tree-body">
        <div class="value-tree-panes">
          <div class="value-tree-pane">
                                    <ul
              class="value-tree"
              role="tree"
              aria-label="Values of this page"
              bind:this={treeElement}
              onkeydown={handleTreeKeydown}
              onclick={handleTreeClick}
            >
              {#each shown as entry (entry.node.id)}
                {@const node = entry.node}
                {@const holds = node.children.length > 0}
                {@const inFocus = node.id === activeEntry?.node.id}
                <li
                  class="value-tree-item"
                  role="treeitem"
                  data-id={node.id}
                  style:--level={entry.level}
                  aria-level={entry.level}
                  aria-setsize={entry.setsize}
                  aria-posinset={entry.posinset}
                  aria-expanded={holds ? shownExpanded.has(node.id) : undefined}
                  aria-selected={inFocus}
                  aria-describedby={inFocus ? `${uid}-facts` : undefined}
                  tabindex={inFocus ? 0 : -1}
                  onfocus={() => (active = node.id)}
                >
                  <span class="value-tree-toggle" aria-hidden="true">
                    {#if holds}<Icon name="chevron-right" size={14} />{/if}
                  </span>
                  <span class="value-tree-label">{node.label}</span>
                  {#if node.hint}<span class="value-tree-hint">
                      {node.hint}
                    </span>{/if}
                </li>
              {/each}
            </ul>
            <p class="value-tree-status muted small" role="status">
              {found && found.first === null
                ? `No value matches “${query.trim()}”.`
                : ""}
            </p>
          </div>
          <div class="value-tree-preview">
            <div class="value-tree-details">
              {#if previewPath.length > 1}
                <p class="value-tree-where muted small">
                  {previewPath
                    .slice(0, -1)
                    .map((node) => node.label)
                    .join(" › ")}
                </p>
              {/if}
              <h2 class="value-tree-name">{previewNode.label}</h2>
              <dl class="value-tree-facts" id={`${uid}-facts`}>
                {#if previewNode.type}
                  <div>
                    <dt>Type</dt>
                    <dd>{previewNode.type}</dd>
                  </div>
                {/if}
                {#if previewNode.value !== undefined}
                  <div>
                    <dt>Now</dt>
                    <dd>
                      {previewNode.value === "" ? "empty" : previewNode.value}
                    </dd>
                  </div>
                {:else if previewNode.children.length > 0}
                  <div>
                    <dt>Holds</dt>
                    <dd>{nodeLook({ ...previewNode, hint: undefined })}</dd>
                  </div>
                {/if}
              </dl>
              {#if previewNode.children.length > 0}
                <ul
                  class="value-tree-inside"
                  aria-label={`In ${previewNode.label}`}
                >
                  {#each previewNode.children as child (child.id)}
                    {@render inside(child)}
                  {/each}
                </ul>
              {/if}
            </div>
                        <div class="value-tree-actions">
              {#if previewNode.variable}
                {@const variable = previewNode.variable}
                <button
                  type="button"
                  class="small value-tree-pick"
                  onclick={() => pick(variable)}
                >
                  Pick <span class="visually-hidden">{previewNode.label}</span>
                </button>
              {:else}
                <p class="muted small">Expand it to pick a value inside it.</p>
              {/if}
            </div>
            {#if drawnValue && valueLook}
              <div
                class="value-tree-value"
                inert
                aria-hidden="true"
                use:markInSight
              >
                <PropertyValueDisplay
                  value={drawnValue.value}
                  markKey={drawnValue.key}
                  {...valueLook}
                  booleanLabel={previewNode.label}
                  compactLinks
                  onOpenDocument={() => {}}
                />
              </div>
            {/if}
            {#if drawn}
              {#key drawn.block.id}
                <div
                  class="value-tree-drawn"
                  inert
                  aria-hidden="true"
                  use:markInSight
                >
                  <ViewBlockPreview
                    pageId={drawn.pageId}
                    block={drawn.block}
                    inside={drawn.inside}
                    limits={DRAWN_LIMITS}
                    {mark}
                  />
                </div>
              {/key}
            {/if}
          </div>
        </div>
      </div>
    </dialog>
  {/if}
</div>

{#snippet inside(child: ValueNode)}
  <li>
    <span class="value-tree-inside-name">{child.label}</span>
    <span class="value-tree-inside-look">
      {child.value === "" ? "empty" : nodeLook(child)}
    </span>
  </li>
{/snippet}
