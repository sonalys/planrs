<script lang="ts">
  import "@/styles/link-block.css";
  import type { Snippet } from "svelte";
  import type { DocumentId } from "@/lib/models/ids";
  import { defaultBlobUrl } from "@/lib/models/page/image";
  import {
    linkHost,
    linkImageBlob,
    type LinkCardLayout,
    type LinkValue,
  } from "@/lib/models/page/link";

  interface Props {
    link: LinkValue;

    loading?: boolean;

    layout?: LinkCardLayout;

    actions?: Snippet;

    blobUrl?: (id: DocumentId) => string;
  }

  let {
    link,
    loading = false,
    layout = "side",
    actions,
    blobUrl = defaultBlobUrl,
  }: Props = $props();

  const preview = $derived(link.preview);
  const host = $derived(linkHost(link.href));
  const title = $derived(preview?.title ?? host);
  const site = $derived(preview ? (preview.site ?? host) : link.href);
  const description = $derived(preview?.description);
  const imageBlob = $derived(linkImageBlob(link));
  const src = $derived(imageBlob ? blobUrl(imageBlob) : null);
  let failed = $state<string | null>(null);
  function retry(): void {
    if (failed !== null) failed = null;
  }
</script>

<svelte:window ononline={retry} />

<article
  class="link-card"
  data-layout={layout}
  aria-busy={loading || undefined}
>
  {#if src && failed !== src}
    <img
      {src}
      alt=""
      loading="lazy"
      decoding="async"
      draggable="false"
      onerror={() => (failed = src)}
    />
  {/if}
  <p class="link-card-title">
    <a
      class="card-link"
      href={link.href}
      target="_blank"
      rel="noopener noreferrer"
      referrerpolicy="no-referrer"
    >
      {title}
    </a>
  </p>
  {#if loading && !preview}
    <span class="skeleton link-card-skeleton" aria-hidden="true"></span>
  {:else if description}
    <p class="link-card-description">{description}</p>
  {/if}
  <p class="link-card-site">{site}</p>
  {#if actions}
    <footer class="link-card-actions">{@render actions()}</footer>
  {/if}
</article>
