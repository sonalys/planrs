<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import { blobUrl } from "@/lib/api/client";
  import {
    canvasLinkAddress,
    canvasLinkAwaitingPreview,
    canvasLinkLoading,
    requestCanvasLinkPreview,
    setCanvasLinkAddress,
    setCanvasLinkLayout,
  } from "@/lib/app/canvas/canvasMediaObjects";
  import { connectionState } from "@/lib/app/core/connection.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import LinkBlock from "@/lib/components/media/LinkBlock.svelte";
  import {
    type CanvasEmbedContext,
    canvasLinkLayout,
  } from "@/lib/models/canvas/canvasBlock";
  import { type LinkCardLayout, linkHref } from "@/lib/models/page/link";
  import type { LinkBlockConfig } from "@/lib/models/types";

  let { ctx }: { ctx: CanvasEmbedContext } = $props();

  const uid = $props.id();
  const link = $derived(ctx.block.type === "link" ? ctx.block.link : null);
  const canWrite = $derived(ctx.canWrite && !ctx.inView);
  const layout = $derived<LinkCardLayout>(
    canvasLinkLayout(link, ctx.width, ctx.height),
  );
  const shown = $derived<LinkBlockConfig | null>(
    link
      ? {
          href: link.href,
          ...(link.preview ? { preview: link.preview } : {}),
          ...(layout === "stacked" ? { layout: "stacked" as const } : {}),
        }
      : null,
  );
  const href = $derived(linkHref(link?.href));
  const online = $derived(connectionState.networkOnline);
  const loading = $derived(canvasLinkLoading(ctx.objectId));
  const inViewport = $derived(ctx.inViewport !== false);

  function loadPreview(): void {
    if (canWrite && href) void requestCanvasLinkPreview(ctx.objectId, href);
  }

  function chooseLayout(next: LinkCardLayout): void {
    if (canWrite && link) void setCanvasLinkLayout(ctx.objectId, link, next);
  }
  $effect(() => {
    if (!canWrite || !online || !href || link?.preview || !inViewport) return;
    if (!canvasLinkAwaitingPreview(ctx.objectId)) return;
    untrack(loadPreview);
  });

  let address = $state("");
  let error = $state("");
  let input = $state<HTMLInputElement | null>(null);
  let editButton = $state<HTMLButtonElement | null>(null);
  let saving = false;
  let destroyed = false;
  onDestroy(() => {
    destroyed = true;
  });

  let editing = $state(false);
  const changing = $derived(editing && canWrite && link !== null);

  const asking = $derived(canWrite && (!link || changing));

  async function edit(): Promise<void> {
    if (!canWrite || !link) return;
    address = link.href;
    error = "";
    editing = true;
    await tick();
    if (destroyed) return;
    input?.focus();
    input?.select();
  }

  async function stopEditing(): Promise<void> {
    editing = false;
    address = "";
    error = "";
    await tick();
    if (destroyed) return;
    editButton?.focus();
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving || !canWrite) return;
    if (changing && href && canvasLinkAddress(address) === href) {
      await stopEditing();
      return;
    }
    saving = true;
    let stored = false;
    try {
      const problem = await setCanvasLinkAddress(ctx.objectId, address);
      if (destroyed) return;
      error = problem ?? "";
      stored = !problem;
      if (problem) input?.focus();
    } finally {
      saving = false;
    }
    if (!destroyed && stored && editing) await stopEditing();
  }

  function typed(): void {
    if (error && canvasLinkAddress(address)) error = "";
  }

  function cancelKey(event: KeyboardEvent): void {
    if (event.key !== "Escape" || !changing) return;
    event.preventDefault();
    void stopEditing();
  }

  function fieldKey(event: KeyboardEvent): void {
    if (event.key === "Escape") cancelKey(event);
    else event.stopPropagation();
  }

  function ownEvent(event: Event): void {
    event.stopPropagation();
  }
</script>

{#if link && !asking}
  <div class="canvas-link-embed" data-canvas-embed="link" tabindex="-1">
    <LinkBlock
      link={shown}
      {loading}
      {canWrite}
      {online}
      {blobUrl}
      loadImage={inViewport}
      onLoadPreview={canWrite ? loadPreview : undefined}
      onLayoutChange={canWrite ? chooseLayout : undefined}
    />
    {#if canWrite}
      <div class="canvas-link-actions">
        <button
          bind:this={editButton}
          type="button"
          class="canvas-link-edit"
          aria-label="Edit link"
          title="Edit link"
          onclick={edit}
        >
          <Icon name="pencil" size={16} />
        </button>
      </div>
    {/if}
  </div>
{:else if asking}
  <form
    class="canvas-link-embed canvas-link-form"
    data-canvas-embed="link"
    tabindex="-1"
    novalidate
    onsubmit={submit}
  >
    <label class="canvas-link-label" for={`${uid}-address`}>Link address</label>
    <div class="canvas-link-field">
      <input
        bind:this={input}
        bind:value={address}
        id={`${uid}-address`}
        type="url"
        inputmode="url"
        autocomplete="url"
        spellcheck="false"
        placeholder="https://example.com"
        aria-invalid={error ? "true" : "false"}
        aria-describedby={error ? `${uid}-error` : undefined}
        oninput={typed}
        onkeydown={fieldKey}
        onpaste={ownEvent}
      />
      <div class="canvas-link-form-actions">
        {#if changing}
          <button type="submit" onkeydown={cancelKey}>Save</button>
          <button
            type="button"
            class="secondary"
            onkeydown={cancelKey}
            onclick={stopEditing}
          >
            Cancel
          </button>
        {:else}
          <button type="submit">Add</button>
        {/if}
      </div>
    </div>
    <p class="canvas-link-error" id={`${uid}-error`} aria-live="polite">
      {error}
    </p>
  </form>
{:else}
  <p
    class="canvas-link-embed canvas-link-empty"
    data-canvas-embed="link"
    tabindex="-1"
  >
    No link yet
  </p>
{/if}

<style>
  .canvas-link-embed {
    position: relative;
    box-sizing: border-box;
    inline-size: 100%;
    block-size: 100%;
    margin: 0;
    overflow: hidden;

    container-type: size;
  }

  .canvas-link-embed:focus {
    outline: none;
  }

  .canvas-link-embed:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  @media (forced-colors: active) {
    .canvas-link-embed:focus-visible {
      outline-color: Highlight;
    }
  }

  .canvas-link-embed :global(.link-card) {
    --link-card-pad-block: 0.7em;
    --link-card-pad-inline: 0.85em;
    column-gap: 0.85em;
    row-gap: 0.15em;
    font-size: clamp(0.625rem, min(3.9cqi, 10cqb), 1.25rem);
  }

  .canvas-link-embed :global(.link-card-site) {
    font-size: 0.93em;
  }

  .canvas-link-embed :global(.link-section) {
    block-size: 100%;
    padding: 0;
  }

  .canvas-link-embed :global(.link-card) {
    box-sizing: border-box;
    block-size: 100%;
    max-inline-size: none;
    border: 0;
    border-radius: 0;
    overflow: hidden;
  }

  .canvas-link-embed :global(.link-card:has(.card-link:focus-visible)) {
    outline-offset: -2px;
  }

  .canvas-link-embed :global(.link-card:has(> img)) {
    grid-template-rows: minmax(0, 1fr);
  }

  .canvas-link-embed :global(.link-card > img) {
    align-self: stretch;
    contain: size;
    block-size: auto;
    max-block-size: none;
    aspect-ratio: auto;
    border-radius: 0;
  }

  @container (min-width: 20rem) {
    .canvas-link-embed
      :global(.link-card:not([data-layout="stacked"]):has(> img)) {
      grid-template-rows: auto auto minmax(0, 1fr);
    }
  }

  .canvas-link-actions {
    position: absolute;
    z-index: 1;
    inset-block-start: 6px;
    inset-inline-end: 6px;
    display: flex;
    padding: 2px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--page);
    box-shadow: 0 1px 4px rgb(0 0 0 / 0.14);
    opacity: 0;
    pointer-events: none;
    transition: opacity 120ms ease;
  }

  .canvas-link-embed:is(:hover, :focus-within) > .canvas-link-actions {
    opacity: 1;
  }

  .canvas-link-embed:is(:hover, :focus-within) > .canvas-link-actions button {
    pointer-events: auto;
  }

  .canvas-link-edit {
    display: inline-grid;
    place-items: center;
    min-inline-size: 26px;
    min-block-size: 26px;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
  }

  @media (hover: hover) {
    .canvas-link-edit:hover {
      background: var(--hover);
      color: var(--text);
    }
  }

  .canvas-link-edit:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  @media (hover: none) {
    .canvas-link-actions {
      opacity: 1;
    }

    .canvas-link-actions button {
      pointer-events: auto;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .canvas-link-actions {
      transition: none;
    }
  }

  .canvas-link-form {
    display: grid;
    align-content: center;
    gap: 4px;
    padding: 8px 10px;
    background: var(--page);
    color: var(--text);
    font-size: 0.875rem;
  }

  .canvas-link-label {
    font-weight: 600;
  }

  .canvas-link-field {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-inline-size: 0;
  }

  .canvas-link-field input {
    flex: 1 1 120px;
    min-inline-size: 0;
  }

  .canvas-link-form-actions {
    display: flex;
    flex: none;
    gap: 6px;
    min-inline-size: 0;
  }

  .canvas-link-field :is(input, button) {
    box-sizing: border-box;
    min-block-size: 28px;
  }

  @container (max-width: 240px) {
    .canvas-link-form {
      align-content: start;
      gap: 4px;
      padding: 6px;
      overflow-y: auto;
    }

    .canvas-link-field {
      flex-direction: column;
      align-items: stretch;
      gap: 4px;
    }

    .canvas-link-field input {
      flex: none;
      inline-size: 100%;
      padding-inline: 6px;
      font-size: 0.75rem;
    }

    .canvas-link-form-actions {
      inline-size: 100%;
      gap: 4px;
    }

    .canvas-link-form-actions button {
      flex: 1 1 0;
      min-inline-size: 0;
      padding-inline: 4px;
      font-size: 0.75rem;
    }
  }

  @container (max-height: 96px) {
    .canvas-link-form {
      gap: 2px;
      padding: 4px 6px;
      font-size: 0.75rem;
    }

    .canvas-link-label {
      font-size: 0.75rem;
      line-height: 1.1;
    }

    .canvas-link-field :is(input, button) {
      min-block-size: 22px;
      padding-block: 2px;
    }
  }

  .canvas-link-field input[aria-invalid="true"] {
    border-color: var(--bad);
    background: var(--bad-bg);
  }

  .canvas-link-error {
    margin: 0;
    color: var(--bad);
    font-size: 0.8125rem;
  }

  .canvas-link-empty {
    display: grid;
    place-items: center;
    background: var(--page);
    color: var(--muted);
    font-size: 0.875rem;
  }

  @media (pointer: coarse) {
    .canvas-link-field :is(input, button) {
      min-block-size: 44px;
    }

    .canvas-link-edit {
      min-inline-size: 32px;
      min-block-size: 32px;
    }
  }
</style>
