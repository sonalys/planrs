<script lang="ts">
  import { untrack } from 'svelte'
  import {
    canvasLinkAddress,
    canvasLinkAwaitingPreview,
    canvasLinkLoading,
    requestCanvasLinkPreview,
    setCanvasLinkAddress,
    setCanvasLinkLayout,
  } from '@/lib/app/canvasMediaObjects.svelte'
  import { connectionState } from '@/lib/app/connection.svelte'
  import LinkBlock from '@/lib/components/page/LinkBlock.svelte'
  import type { CanvasEmbedContext } from '@/lib/models/canvasBlock'
  import { type LinkCardLayout, linkHref } from '@/lib/models/link'
  import type { LinkBlockConfig } from '@/lib/models/types'

  /**
   * The content of a link block object on a canvas (FR-CANVAS-180,
   * DR-0056): the link block's preview card, filling the content box, with
   * its own actions (open, copy) for everyone and its layout choices for a
   * writer (FR-LINK-024–FR-LINK-027, FR-LINK-040). An object without a link
   * yet asks a writer for its address and tells a reader there is none.
   * Where the viewer cannot change the object, nothing here changes it
   * (FR-CANVAS-188).
   */
  let { ctx }: { ctx: CanvasEmbedContext } = $props()

  /**
   * FR-CANVAS-180: without a stored layout, a box at least this tall for its
   * width shows the image on top; a wider one shows it beside the text.
   */
  const STACKED_RATIO = 0.7

  const uid = $props.id()
  const link = $derived(ctx.block.type === 'link' ? ctx.block.link : null)
  const canWrite = $derived(ctx.canWrite && !ctx.inView)
  const layout = $derived<LinkCardLayout>(
    link?.layout === 'side' || link?.layout === 'stacked'
      ? link.layout
      : ctx.height >= ctx.width * STACKED_RATIO
        ? 'stacked'
        : 'side',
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
  let saving = false

  /**
   * FR-CANVAS-180: Enter or Add stores the link. An address that is not a
   * link keeps the field, says why, and keeps focus there, so the error is
   * read with it.
   */
  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (saving || !canWrite) return
    saving = true
    try {
      const problem = await setCanvasLinkAddress(ctx.objectId, address)
      error = problem ?? ''
      if (problem) input?.focus()
    } finally {
      saving = false
    }
  }

  /** The error goes as soon as the field holds a link. */
  function typed(): void {
    if (error && canvasLinkAddress(address)) error = ''
  }

  /** Keys and pastes in the field are the field's own, not the canvas's. */
  function ownEvent(event: Event): void {
    event.stopPropagation()
  }
</script>

{#if link}
  <div class="canvas-link-embed" data-canvas-embed="link">
    <LinkBlock
      link={shown}
      {loading}
      {canWrite}
      {online}
      onLoadPreview={canWrite ? loadPreview : undefined}
      onLayoutChange={canWrite ? chooseLayout : undefined}
    />
  </div>
{:else if canWrite}
  <form
    class="canvas-link-embed canvas-link-form"
    data-canvas-embed="link"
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
        onkeydown={ownEvent}
        onpaste={ownEvent}
      />
      <button type="submit">Add</button>
    </div>
    <!-- One polite live region that is always there: its text changes, so
         a new error is read out; the field lists it only while it shows. -->
    <p class="canvas-link-error" id={`${uid}-error`} aria-live="polite">{error}</p>
  </form>
{:else}
  <p class="canvas-link-embed canvas-link-empty" data-canvas-embed="link">
    No link yet
  </p>
{/if}

<style>
  /* FR-CANVAS-180: the content fills its box with no space around it. */
  .canvas-link-embed {
    box-sizing: border-box;
    inline-size: 100%;
    block-size: 100%;
    margin: 0;
    overflow: hidden;
    /* The card's width decides where its image goes (FR-LINK-019). */
    container-type: inline-size;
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
    gap: 6px;
    min-inline-size: 0;
  }

  .canvas-link-field input {
    flex: 1 1 auto;
    min-inline-size: 0;
  }

  .canvas-link-field :is(input, button) {
    box-sizing: border-box;
    min-block-size: 28px;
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
  }
</style>
