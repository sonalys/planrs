<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte'
  import { blobUrl } from '@/lib/api/client'
  import {
    canvasLinkAddress,
    canvasLinkAwaitingPreview,
    canvasLinkLoading,
    requestCanvasLinkPreview,
    setCanvasLinkAddress,
    setCanvasLinkLayout,
  } from '@/lib/app/canvas/canvasMediaObjects'
  import { connectionState } from '@/lib/app/core/connection.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import LinkBlock from '@/lib/components/media/LinkBlock.svelte'
  import { type CanvasEmbedContext, canvasLinkLayout } from '@/lib/models/canvas/canvasBlock'
  import { type LinkCardLayout, linkHref } from '@/lib/models/page/link'
  import type { LinkBlockConfig } from '@/lib/models/types'

  /**
   * The content of a link block object on a canvas (FR-CANVAS-180,
   * DR-0057): the link block's preview card, filling the content box, with
   * its own actions (open, copy) for everyone and its layout choices for a
   * writer (FR-LINK-024–FR-LINK-027, FR-LINK-040). An object without a link
   * yet asks a writer for its address and tells a reader there is none; a
   * writer changes the address of one with a link in the same field
   * (FR-CANVAS-192). Where the viewer cannot change the object, nothing here
   * changes it (FR-CANVAS-188).
   */
  let { ctx }: { ctx: CanvasEmbedContext } = $props()

  const uid = $props.id()
  const link = $derived(ctx.block.type === 'link' ? ctx.block.link : null)
  const canWrite = $derived(ctx.canWrite && !ctx.inView)
  // FR-CANVAS-180: the stored layout, or the one that suits the box.
  const layout = $derived<LinkCardLayout>(
    canvasLinkLayout(link, ctx.width, ctx.height),
  )
  // The card reads `stacked` and nothing else (DR-0048).
  const shown = $derived<LinkBlockConfig | null>(
    link
      ? {
          href: link.href,
          ...(link.preview ? { preview: link.preview } : {}),
          ...(layout === 'stacked' ? { layout: 'stacked' as const } : {}),
        }
      : null,
  )
  const href = $derived(linkHref(link?.href))
  const online = $derived(connectionState.networkOnline)
  const loading = $derived(canvasLinkLoading(ctx.objectId))

  /** FR-LINK-022: a writer asks again for the preview. */
  function loadPreview(): void {
    if (canWrite && href) void requestCanvasLinkPreview(ctx.objectId, href)
  }

  /** FR-LINK-040: kept in the object, so every reader sees it. */
  function chooseLayout(next: LinkCardLayout): void {
    if (canWrite && link) void setCanvasLinkLayout(ctx.objectId, link, next)
  }

  // FR-CANVAS-180: a link given offline gets its preview once the
  // connection is back.
  $effect(() => {
    if (!canWrite || !online || !href || link?.preview) return
    if (!canvasLinkAwaitingPreview(ctx.objectId)) return
    untrack(loadPreview)
  })

  let address = $state('')
  let error = $state('')
  let input = $state<HTMLInputElement | null>(null)
  let editButton = $state<HTMLButtonElement | null>(null)
  let saving = false
  let destroyed = false
  onDestroy(() => {
    destroyed = true
  })

  /** FR-CANVAS-192: a writer is changing the address of the object's link. */
  let editing = $state(false)
  const changing = $derived(editing && canWrite && link !== null)
  /** The address field: for an object without a link, or one being changed. */
  const asking = $derived(canWrite && (!link || changing))

  /**
   * FR-CANVAS-192: Edit link shows the field holding the current address,
   * selected, so typing replaces it.
   */
  async function edit(): Promise<void> {
    if (!canWrite || !link) return
    address = link.href
    error = ''
    editing = true
    await tick()
    if (destroyed) return
    input?.focus()
    input?.select()
  }

  /** FR-CANVAS-192: back to the card, with the focus on Edit link. */
  async function stopEditing(): Promise<void> {
    editing = false
    address = ''
    error = ''
    await tick()
    if (destroyed) return
    editButton?.focus()
  }

  /**
   * FR-CANVAS-180, FR-CANVAS-192: Enter, Add, or Save stores the link; the
   * address the object already holds changes nothing. An address that is
   * not a link keeps the field, says why, and keeps focus there, so the
   * error is read with it.
   */
  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (saving || !canWrite) return
    if (changing && href && canvasLinkAddress(address) === href) {
      await stopEditing()
      return
    }
    saving = true
    let stored = false
    try {
      const problem = await setCanvasLinkAddress(ctx.objectId, address)
      if (destroyed) return
      error = problem ?? ''
      stored = !problem
      if (problem) input?.focus()
    } finally {
      saving = false
    }
    if (!destroyed && stored && editing) await stopEditing()
  }

  /** The error goes as soon as the field holds a link. */
  function typed(): void {
    if (error && canvasLinkAddress(address)) error = ''
  }

  /**
   * FR-CANVAS-192, FR-CANVAS-189: Escape while changing the address cancels
   * it, and is prevented so the canvas does not take it too. Without a link
   * there is nothing to cancel: the canvas takes the Escape back.
   */
  function cancelKey(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !changing) return
    event.preventDefault()
    void stopEditing()
  }

  /** Keys in the field are the field's own, not the canvas's (but Escape). */
  function fieldKey(event: KeyboardEvent): void {
    if (event.key === 'Escape') cancelKey(event)
    else event.stopPropagation()
  }

  /** Pastes in the field are the field's own, not the canvas's. */
  function ownEvent(event: Event): void {
    event.stopPropagation()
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
      onLoadPreview={canWrite ? loadPreview : undefined}
      onLayoutChange={canWrite ? chooseLayout : undefined}
    />
    {#if canWrite}
      <!-- FR-CANVAS-192: a writer's way to change the address, shown with
           the card's own actions: while it is hovered or holds focus. -->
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
        aria-invalid={error ? 'true' : 'false'}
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
            onclick={stopEditing}>Cancel</button
          >
        {:else}
          <button type="submit">Add</button>
        {/if}
      </div>
    </div>
    <!-- One polite live region that is always there: its text changes, so
         a new error is read out; the field lists it only while it shows. -->
    <p class="canvas-link-error" id={`${uid}-error`} aria-live="polite">{error}</p>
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
  /* FR-CANVAS-180: the content fills its box with no space around it. */
  .canvas-link-embed {
    position: relative;
    box-sizing: border-box;
    inline-size: 100%;
    block-size: 100%;
    margin: 0;
    overflow: hidden;
    /* The card's width decides where its image goes (FR-LINK-019), and its
       width and height together how large its text is (FR-CANVAS-198). */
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

  /* FR-CANVAS-198: the card's text and spacing grow and shrink with the
     object, so a smaller link object shows the same text smaller rather
     than cut. One size drives them all, in proportion to the narrower of
     the box's width and height, between 10 and 20 pixels (no more than
     2.5 times apart, so the browser's text zoom still works); 14 pixels,
     the page card's, at the object's starting size. */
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

  /* The box clips what lies outside it: the focus ring goes inside. */
  .canvas-link-embed :global(.link-card:has(.card-link:focus-visible)) {
    outline-offset: -2px;
  }

  /* The image on top takes the height the text leaves. */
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

  /* Beside the text, the image reaches from the card's top to its bottom. */
  @container (min-width: 20rem) {
    .canvas-link-embed :global(.link-card:not([data-layout='stacked']):has(> img)) {
      grid-template-rows: auto auto minmax(0, 1fr);
    }
  }

  /* FR-CANVAS-192: Edit link, in a bar like the card's actions, in the top
     corner the card's own actions leave free; shown, and taking the
     pointer, while the card is hovered or holds focus. */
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

  /* Where nothing can hover, it always shows, as the card's More does. */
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

  /* FR-CANVAS-213: stack the address field above its buttons at narrow frame
     widths down to the smallest block object size without clipping. */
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

  .canvas-link-field input[aria-invalid='true'] {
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
