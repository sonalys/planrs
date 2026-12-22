<script lang="ts">
  import "@/styles/image-block.css";
  import { tick, untrack } from "svelte";
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import {
    blockSelectionState,
    watchSelection,
  } from "@/lib/editor/blockSelection";
  import { rememberShownImage } from "@/lib/editor/shownImages";
  import {
    type BlobQueueEvent,
    type ImageLayout,
    type QueuedImageStatus,
    defaultBlobUrl,
    imageAlign,
    imageDimension,
    imageDisplayWidth,
  } from "@/lib/models/page/image";
  import { type DocumentId, isDocumentId } from "@/lib/models/ids";
  import { REDACTED_REFERENCE } from "@/lib/models/page/references";
  import { isAndroidNative, saveAndroidBlobFile } from "@/lib/utils/androidBridge";
  import type { ImageBlockConfig } from "@/lib/models/types";
  import {
    type ImageView,
    createImageLoader,
    downloadName,
    imageViewMessage,
    observeNearViewport,
  } from "./imageLoader";
  import {
    IMAGE_ALIGNMENTS,
    MAX_WIDTH_PERCENT,
    computeMinWidthPercent,
    computeWidthPercent,
    createImageResizeController,
    measureImageColumnWidth,
  } from "./imageResize";

  interface Props {
    image: ImageBlockConfig | null | undefined;

    eager?: boolean;

    deferred?: boolean;

    canWrite?: boolean;

    onlayout?: (layout: ImageLayout) => unknown;

    networkOnline?: boolean;

    blobUrl?: (id: DocumentId) => string;

    readQueuedImage?: (id: DocumentId) => Promise<Blob | null>;

    readOfflineOwnedBlob?: (id: DocumentId) => Promise<Blob | null>;

    queuedImageStatus?: (id: DocumentId) => QueuedImageStatus | null;

    watchBlobQueue?: (
      listener: (blob: DocumentId, event: BlobQueueEvent) => void,
    ) => () => void;

    onBlobDownloaded?: (id: DocumentId, data: Blob) => void;

    restoreMissingBlob?: (id: DocumentId) => Promise<boolean>;

    onNaturalSize?: (width: number, height: number) => void;

    showDownload?: boolean;

    onDownloadChange?: (
      download: { url: string; filename: string; alt: string } | null,
    ) => void;
  }

  let {
    image,
    eager = false,
    deferred = false,
    canWrite = false,
    onlayout,
    networkOnline = true,
    blobUrl = defaultBlobUrl,
    readQueuedImage,
    readOfflineOwnedBlob,
    queuedImageStatus,
    watchBlobQueue,
    onBlobDownloaded,
    restoreMissingBlob,
    onNaturalSize,
    showDownload = true,
    onDownloadChange,
  }: Props = $props();

  const uid = $props.id();
  const blob = $derived(image && isDocumentId(image.blob) ? image.blob : null);
  const width = $derived(imageDimension(image?.width));
  const height = $derived(imageDimension(image?.height));
  const sized = $derived(width !== undefined && height !== undefined);
  const alt = $derived(
    typeof image?.alt === "string" && image.alt.trim() !== ""
      ? image.alt
      : "Image",
  );
  const storedWidth = $derived(imageDisplayWidth(image?.displayWidth));
  const align = $derived(imageAlign(image?.align) ?? "left");

  let draftWidth = $state<number | null>(null);
  const shownWidth = $derived(draftWidth ?? storedWidth);
  const editable = $derived(canWrite && onlayout !== undefined);

  let view = $state<ImageView>({ state: "idle" });

  let queued = $state<QueuedImageStatus | null>(null);

  let started = $state(false);
  let figure = $state<HTMLElement | null>(null);
  let selected = $state(false);

  let inSelection = $state(false);

  const message = $derived(imageViewMessage(view));

  const active = $derived(!deferred && (eager || started));

  let sliderColumn = $state(0);
  const minPercent = $derived(computeMinWidthPercent(sliderColumn));
  const widthPercent = $derived(
    computeWidthPercent(sliderColumn, shownWidth ?? width, minPercent),
  );

  let layoutOpen = $state(false);
  let layoutToggle = $state<HTMLButtonElement | null>(null);

  function focusTarget(): HTMLElement | null {
    return figure?.querySelector<HTMLElement>(".image-block-focus") ?? null;
  }

  function emitNaturalSize(node: HTMLImageElement): void {
    if (node.naturalWidth > 0 && node.naturalHeight > 0) {
      onNaturalSize?.(node.naturalWidth, node.naturalHeight);
    }
  }

  function trackNaturalSize(node: HTMLImageElement): void {
    if (node.complete) emitNaturalSize(node);
  }

  const loader = createImageLoader({
    getBlob: () => blob,
    isNetworkOnline: () => networkOnline,
    blobUrl: (id) => blobUrl(id),
    readQueuedImage: () => readQueuedImage,
    readOfflineOwnedBlob: () => readOfflineOwnedBlob,
    queuedImageStatus: () => queuedImageStatus,
    onBlobDownloaded: () => onBlobDownloaded,
    restoreMissingBlob: () => (canWrite ? restoreMissingBlob : undefined),
    rememberShownImage,
    getView: () => view,
    setView: (next) => {
      view = next;
    },
    getQueued: () => queued,
    setQueued: (status) => {
      queued = status;
    },
    isStarted: () => !deferred && started,
    hasFocus: () => focusTarget() === document.activeElement,
    restoreFocus: async () => {
      await tick();
      focusTarget()?.focus({ preventScroll: true });
    },
  });

  const resize = createImageResizeController({
    isEditable: () => editable,
    getAlign: () => align,
    getFigure: () => figure,
    getFallbackWidth: () => shownWidth ?? width,
    getDraftWidth: () => draftWidth,
    setDraftWidth: (next) => {
      draftWidth = next;
    },
    onLayout: () => onlayout,
  });

  function retryPressed(): void {
    focusTarget()?.focus({ preventScroll: true });
    loader.retryNow();
  }

  function measureColumn(): void {
    sliderColumn = measureImageColumnWidth(figure);
  }

  function slideWidth(event: Event): void {
    const percent = Number((event.currentTarget as HTMLInputElement).value);
    measureColumn();
    resize.slideWidth(percent, sliderColumn);
  }

  function toggleLayout(): void {
    layoutOpen = !layoutOpen;
    if (layoutOpen) measureColumn();
  }

  $effect(() => {
    if (networkOnline) untrack(loader.reconnect);
  });
  $effect(() => {
    if (deferred || eager || started || !figure) return;
    return observeNearViewport(figure, () => {
      started = true;
    });
  });

  $effect(() => {
    const id = blob;
    if (!active) {
      untrack(() => loader.deferBlob(id));
      return;
    }
    untrack(() => {
      started = true;
      loader.activateBlob(id);
    });
    return () => loader.stop();
  });
  $effect(() => () => loader.revoke());
  $effect(() => {
    const id = blob;
    if (!id || !watchBlobQueue) return;
    return watchBlobQueue((changed, event) => {
      if (changed === id) loader.handleQueueEvent(event);
    });
  });
  $effect(() =>
    watchSelection((selection) => {
      const state = blockSelectionState(figure, selection);
      if (state.selected !== selected) selected = state.selected;
      if (state.inSelection !== inSelection) inSelection = state.inSelection;
    }),
  );
  $effect(() => {
    if (!editable) untrack(resize.cancelResize);
  });
  $effect(() => {
    const callback = onDownloadChange;
    if (!callback) return;
    if (view.state === "shown") {
      callback({
        url: view.url,
        filename: downloadName(alt, view.type),
        alt,
      });
    } else {
      callback(null);
    }
  });
  $effect(() => () => {
    onDownloadChange?.(null);
  });
</script>

<svelte:window ononline={loader.reconnect} />

<figure
  class="image-block"
  bind:this={figure}
  data-blob={blob ?? undefined}
  data-alt={alt}
  data-state={view.state}
  data-selected={selected ? "" : undefined}
  data-in-selection={inSelection ? "" : undefined}
  data-align={align}
  data-resizing={draftWidth !== null ? "" : undefined}
  data-layout-open={layoutOpen ? "" : undefined}
>
  {#if view.state === "shown"}
    {@const url = view.url}
    <img
      class="image-block-focus"
      src={url}
      {alt}
      width={sized ? width : undefined}
      height={sized ? height : undefined}
      style:inline-size={shownWidth !== undefined
        ? `${shownWidth}px`
        : undefined}
      decoding="async"
      draggable="false"
      tabindex="-1"
      use:trackNaturalSize
      onload={(event) => {
        if (event.currentTarget instanceof HTMLImageElement) {
          emitNaturalSize(event.currentTarget);
        }
      }}
      onerror={() => loader.undrawable(url)}
    />
    {#if queued}
            <span class="image-block-badge" data-queued={queued}>
        {queued === "uploading" ? "Uploading…" : "Waiting to upload"}
      </span>
    {/if}
    {#if showDownload}
      <a
        class="image-block-download"
        href={url}
        download={downloadName(alt, view.type)}
        draggable="false"
        aria-label={`Download ${alt}`}
        onclickcapture={(event) => {
          event.stopPropagation();
          if (!isAndroidNative()) return;
          event.preventDefault();
          const filename = downloadName(
            alt,
            view.state === "shown" ? view.type : "",
          );
          void fetch(url, { credentials: "include" })
            .then((response) => (response.ok ? response.blob() : null))
            .then((data) => {
              if (data) return saveAndroidBlobFile(data, filename);
              return false;
            })
            .catch(() => {});
        }}
      >
        <Icon name="download" />
      </a>
    {/if}
  {:else}
    <div
      class="image-block-placeholder image-block-focus"
      class:sized
      class:skeleton={view.state === "idle" || view.state === "loading"}
      style:inline-size={shownWidth !== undefined
        ? `${shownWidth}px`
        : sized
          ? `${width}px`
          : undefined}
      style:aspect-ratio={sized ? `${width} / ${height}` : undefined}
      role="img"
      aria-label={alt}
      aria-describedby={message ? `${uid}-state` : undefined}
      tabindex="-1"
    ></div>
    <div class="image-block-status" data-state={view.state}>
      {#if view.state === "loading" && view.total !== null}
                <progress
          class="image-block-progress"
          max={view.total}
          value={view.loaded}
          aria-label={`Downloading ${alt}`}
        ></progress>
      {:else if view.state === "loading" || view.state === "uploading"}
        <progress
          class="image-upload-spinner"
          aria-label={view.state === "loading"
            ? `Downloading ${alt}`
            : `${alt} is being uploaded`}
        ></progress>
      {/if}
      {#if view.state === "redacted"}
        <strong class="image-block-redacted" aria-hidden="true">
          {REDACTED_REFERENCE}
        </strong>
      {/if}
      {#if message}
                <span
          class="image-block-message"
          id={`${uid}-state`}
          aria-hidden="true"
        >
          {message}
        </span>
      {/if}
      {#if view.state === "failed"}
                <button
          type="button"
          class="secondary small image-block-retry"
          aria-label={`Retry ${alt}`}
          onclick={retryPressed}
        >
          Retry
        </button>
      {/if}
    </div>
  {/if}
  {#if editable}
    <span
      class="image-block-resize"
      aria-hidden="true"
      data-side={align === "right" ? "start" : "end"}
      onpointerdown={resize.startResize}
      onpointermove={resize.moveResize}
      onpointerup={resize.endResize}
      onpointercancel={resize.cancelResize}
      onlostpointercapture={resize.cancelResize}
    ></span>
    <button
      type="button"
      class="image-block-layout-toggle"
      bind:this={layoutToggle}
      draggable="false"
      aria-label={`Layout of ${alt}`}
      title="Image layout"
      aria-expanded={layoutOpen}
      aria-controls={`${uid}-layout`}
      onclick={toggleLayout}
    >
      <span class="align-glyph" data-align={align} aria-hidden="true"></span>
    </button>
    {#if layoutOpen}
      <FloatingMenu
        id={`${uid}-layout`}
        class="image-block-layout"
        anchor={layoutToggle}
        placement={align === "right" ? "bottom-end" : "bottom-start"}
        gap={6}
        mode="group"
        initialFocus="none"
        restoreFocus="escape"
        keepFocus={[figure]}
        ariaLabel={`Layout of ${alt}`}
        onclose={() => {
          layoutOpen = false;
        }}
      >
        <div class="image-block-layout-field">
          <span class="image-block-layout-name" id={`${uid}-align`}>Align</span>
          <div
            class="image-block-layout-choices"
            role="group"
            aria-labelledby={`${uid}-align`}
          >
            {#each IMAGE_ALIGNMENTS as choice (choice.value)}
              <button
                type="button"
                class="image-block-choice"
                data-choice={`align:${choice.value}`}
                aria-pressed={align === choice.value}
                aria-label={choice.label}
                title={choice.label}
                onclick={() => resize.chooseAlign(choice.value)}
              >
                <span
                  class="align-glyph"
                  data-align={choice.value}
                  aria-hidden="true"
                ></span>
              </button>
            {/each}
          </div>
        </div>
        <div class="image-block-layout-field">
          <label class="image-block-layout-name" for={`${uid}-width`}>
            Width
          </label>
          <input
            id={`${uid}-width`}
            class="image-block-width"
            type="range"
            min={minPercent}
            max={MAX_WIDTH_PERCENT}
            step="1"
            value={widthPercent}
            aria-valuetext={`${widthPercent}% of the page width`}
            onpointerdown={measureColumn}
            oninput={slideWidth}
            onchange={resize.commitSlider}
          />
        </div>
        {#if storedWidth !== undefined}
          <button
            type="button"
            class="image-block-layout-reset"
            onclick={resize.resetSize}
          >
            Original size
          </button>
        {/if}
      </FloatingMenu>
    {/if}
  {/if}
</figure>
