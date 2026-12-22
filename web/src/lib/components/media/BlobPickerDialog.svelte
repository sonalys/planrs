<script lang="ts">
  import "@/styles/blob-picker.css";
  import Icon from "@/lib/components/common/Icon.svelte";
  import { modalDialog } from "@/lib/components/common/modalDialog";
  import {
    clipboardImageFiles,
    clipboardTextAccompaniesImages,
    readClipboardImages,
  } from "@/lib/editor/imageFiles";
  import { type DocumentId } from "@/lib/models/ids";
  import {
    fileCategory,
    fileCategoryLabel,
    fileExtension,
    formatFileSize,
    isImageFile,
  } from "@/lib/models/page/file";
  import {
    defaultBlobUrl,
    imageDimension,
    type QueuedImageStatus,
  } from "@/lib/models/page/image";

  export type BlobPickerMode = "image" | "file";

  export interface BlobPickerOption {
    id: DocumentId;
    name: string | null;
    media_type: string;
    size: number;
    created_at: string;
    width?: number;
    height?: number;
    queued: boolean;
    queueStatus: QueuedImageStatus | null;
  }

  interface Props {
    mode: BlobPickerMode;
    items: readonly BlobPickerOption[];
    query: string;
    loading: boolean;
    loadingMore: boolean;
    hasMore: boolean;
    offlineMode: boolean;
    error: string | null;
    uploadError?: string | null;
    onDismissUploadError?: () => void;
    blobUrl?: (id: DocumentId) => string;
    readLocalPreview?: (
      id: DocumentId,
      queued: boolean,
    ) => Promise<Blob | null>;
    onQueryChange: (query: string, immediate?: boolean) => void;
    onLoadMore: () => void;
    onRetry: () => void;
    onSelect: (
      item: BlobPickerOption,
      dimensions: { width: number; height: number } | null,
    ) => void;
    onUploadFiles: (files: File[]) => void;
    onClose: () => void;
  }

  let {
    mode,
    items,
    query,
    loading,
    loadingMore,
    hasMore,
    offlineMode,
    error,
    uploadError = null,
    onDismissUploadError,
    blobUrl = defaultBlobUrl,
    readLocalPreview,
    onQueryChange,
    onLoadMore,
    onRetry,
    onSelect,
    onUploadFiles,
    onClose,
  }: Props = $props();

  const uid = $props.id();
  const isImageMode = $derived(mode === "image");
  const heading = $derived(isImageMode ? "Insert image" : "Insert file");
  const searchLabel = $derived(
    isImageMode ? "Search uploaded images" : "Search uploaded files",
  );
  const searchPlaceholder = $derived(
    isImageMode ? "Search your images…" : "Search your files…",
  );
  const trimmedQuery = $derived(query.trim());

  let fileInput = $state<HTMLInputElement | null>(null);
  let resultsContainer = $state<HTMLElement | null>(null);
  let sentinel = $state<HTMLElement | null>(null);
  let dragDepth = $state(0);
  let failedThumbs = $state<Record<string, boolean>>({});
  let localPreviews = $state<Record<string, string>>({});
  let announcement = $state("");
  let activeIndex = $state(0);
  let clipboardError = $state<string | null>(null);
  let readingClipboard = $state(false);
  const shownUploadError = $derived(uploadError ?? clipboardError);

  const loadedDimensions = new Map<
    DocumentId,
    { width: number; height: number }
  >();
  const previewPending = new Set<string>();
  const previewUrls = new Map<string, string>();
  let currentActiveKeys = new Set<string>();
  let unmounted = false;

  const dropActive = $derived(dragDepth > 0);

  const currentYear = new Date().getFullYear();

  function formatUploadDate(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    try {
      return new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
        ...(date.getFullYear() !== currentYear ? { year: "numeric" } : {}),
      }).format(date);
    } catch {
      return "";
    }
  }

  function displayName(item: BlobPickerOption): string {
    const trimmed = item.name?.trim() ?? "";
    if (trimmed !== "") return trimmed;
    return isImageFile({ mediaType: item.media_type })
      ? "Untitled image"
      : "Untitled file";
  }

  function queueLabel(status: QueuedImageStatus | null): string {
    return status === "uploading" ? "Uploading…" : "Waiting to upload";
  }

  function isImageItem(item: BlobPickerOption): boolean {
    return isImageFile({ mediaType: item.media_type });
  }

  function previewKey(item: BlobPickerOption): string {
    return `${item.id}:${item.queued ? "q" : "c"}`;
  }

  function thumbSrc(item: BlobPickerOption): string | null {
    if (!isImageItem(item)) return null;
    const candidate =
      item.queued || offlineMode
        ? (localPreviews[previewKey(item)] ?? null)
        : blobUrl(item.id);
    if (!candidate || failedThumbs[candidate]) return null;
    return candidate;
  }

  function noteImageLoad(id: DocumentId, event: Event): void {
    const img = event.currentTarget;
    if (!(img instanceof HTMLImageElement)) return;
    const width = imageDimension(img.naturalWidth);
    const height = imageDimension(img.naturalHeight);
    if (width !== undefined && height !== undefined) {
      loadedDimensions.set(id, { width, height });
    }
  }

  function noteImageError(src: string): void {
    failedThumbs = { ...failedThumbs, [src]: true };
  }

  function chooseItem(item: BlobPickerOption): void {
    const loaded = loadedDimensions.get(item.id) ?? null;
    onSelect(item, loaded);
  }

  function openSystemPicker(): void {
    fileInput?.click();
  }

  function handleFileInputChange(event: Event): void {
    const input = event.currentTarget;
    if (!(input instanceof HTMLInputElement)) return;
    const files = input.files ? Array.from(input.files) : [];
    input.value = "";
    if (files.length > 0) onUploadFiles(files);
  }

  function hasDroppedFiles(event: DragEvent): boolean {
    const types = event.dataTransfer?.types;
    return types ? Array.from(types).includes("Files") : false;
  }

  function handleDragEnter(event: DragEvent): void {
    if (!hasDroppedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepth += 1;
  }

  function handleDragOver(event: DragEvent): void {
    if (!hasDroppedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  }

  function handleDragLeave(event: DragEvent): void {
    if (dragDepth <= 0) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepth = Math.max(0, dragDepth - 1);
  }

  function dismissUploadError(): void {
    clipboardError = null;
    onDismissUploadError?.();
  }

  function handlePaste(event: ClipboardEvent): void {
    if (!isImageMode) return;
    const files = clipboardImageFiles(event.clipboardData);
    if (files.length === 0) return;
    const text = event.clipboardData?.getData("text/plain") ?? "";
    const html = event.clipboardData?.getData("text/html") ?? "";
    if (!clipboardTextAccompaniesImages(files, text, html)) return;
    event.preventDefault();
    event.stopPropagation();
    clipboardError = null;
    onUploadFiles(files);
  }

  async function pasteFromClipboard(): Promise<void> {
    if (!isImageMode || readingClipboard) return;
    readingClipboard = true;
    clipboardError = null;
    try {
      const result = await readClipboardImages();
      if (unmounted) return;
      if (result.status === "ok") {
        onUploadFiles(result.files);
      } else if (result.status === "empty") {
        clipboardError = "No image found on the clipboard.";
      } else if (result.status === "denied") {
        clipboardError =
          "Clipboard access was denied. Press Ctrl+V to paste an image instead.";
      } else {
        clipboardError =
          "Clipboard access is not available here. Press Ctrl+V to paste an image instead.";
      }
    } finally {
      readingClipboard = false;
    }
  }

  function handleDrop(event: DragEvent): void {
    if (!hasDroppedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepth = 0;
    const files = event.dataTransfer?.files
      ? Array.from(event.dataTransfer.files)
      : [];
    if (files.length > 0) {
      clipboardError = null;
      onUploadFiles(files);
    }
  }

  function handleSearchKeydown(event: KeyboardEvent): void {
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.isComposing || event.keyCode === 229) return;
      onQueryChange(query, true);
      return;
    }
    if (event.key === "ArrowDown") {
      const target =
        resultsContainer?.querySelector<HTMLButtonElement>(
          '.blob-picker-item[tabindex="0"]',
        ) ??
        resultsContainer?.querySelector<HTMLButtonElement>(".blob-picker-item");
      if (target) {
        event.preventDefault();
        target.focus();
        target.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }
  }

  function handleResultsKeydown(event: KeyboardEvent): void {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }
    const direction =
      event.key === "ArrowUp" ||
      event.key === "ArrowDown" ||
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight"
        ? event.key
        : null;
    if (!direction || !resultsContainer) return;
    const target = event.composedPath()[0];
    if (
      !(target instanceof HTMLButtonElement) ||
      !target.classList.contains("blob-picker-item")
    ) {
      return;
    }
    if (
      target.matches(
        ':read-write, select, input[type="range"], [role="slider"]',
      )
    ) {
      return;
    }

    const candidates = Array.from(
      resultsContainer.querySelectorAll<HTMLButtonElement>(".blob-picker-item"),
    ).filter(
      (element) =>
        element !== target &&
        (typeof element.checkVisibility !== "function" ||
          element.checkVisibility()),
    );
    if (candidates.length === 0) return;

    const current = target.getBoundingClientRect();
    const currentCenterX = current.left + current.width / 2;
    const currentCenterY = current.top + current.height / 2;
    const tolerance = 2;

    let bestAligned: {
      element: HTMLButtonElement;
      gap: number;
      offset: number;
    } | null = null;
    let bestFallback: { element: HTMLButtonElement; score: number } | null =
      null;

    for (const candidate of candidates) {
      const rect = candidate.getBoundingClientRect();
      let gap: number;
      let overlaps: boolean;
      let perpOffset: number;

      if (direction === "ArrowRight") {
        if (rect.left < current.right - tolerance) continue;
        gap = Math.max(0, rect.left - current.right);
        overlaps = rect.bottom > current.top && rect.top < current.bottom;
        perpOffset = Math.abs(rect.top + rect.height / 2 - currentCenterY);
      } else if (direction === "ArrowLeft") {
        if (rect.right > current.left + tolerance) continue;
        gap = Math.max(0, current.left - rect.right);
        overlaps = rect.bottom > current.top && rect.top < current.bottom;
        perpOffset = Math.abs(rect.top + rect.height / 2 - currentCenterY);
      } else if (direction === "ArrowDown") {
        if (rect.top < current.bottom - tolerance) continue;
        gap = Math.max(0, rect.top - current.bottom);
        overlaps = rect.right > current.left && rect.left < current.right;
        perpOffset = Math.abs(rect.left + rect.width / 2 - currentCenterX);
      } else {
        if (rect.bottom > current.top + tolerance) continue;
        gap = Math.max(0, current.top - rect.bottom);
        overlaps = rect.right > current.left && rect.left < current.right;
        perpOffset = Math.abs(rect.left + rect.width / 2 - currentCenterX);
      }

      if (overlaps) {
        if (
          !bestAligned ||
          gap < bestAligned.gap ||
          (gap === bestAligned.gap && perpOffset < bestAligned.offset)
        ) {
          bestAligned = { element: candidate, gap, offset: perpOffset };
        }
      } else {
        const score = gap + 2.5 * perpOffset;
        if (!bestFallback || score < bestFallback.score) {
          bestFallback = { element: candidate, score };
        }
      }
    }

    const next = bestAligned?.element ?? bestFallback?.element ?? null;
    if (!next) return;
    event.preventDefault();
    const nextIndex = Number(next.dataset.index);
    if (Number.isInteger(nextIndex) && nextIndex >= 0) {
      activeIndex = nextIndex;
    }
    next.focus();
    next.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  $effect(() => {
    if (items.length === 0) {
      activeIndex = 0;
    } else if (activeIndex >= items.length) {
      activeIndex = items.length - 1;
    }
  });
  $effect(() => {
    const reader = readLocalPreview;
    const needed = items.filter(
      (item) => isImageItem(item) && (item.queued || offlineMode),
    );
    const activeKeys = new Set(needed.map(previewKey));
    currentActiveKeys = activeKeys;

    let changed = false;
    for (const [key, url] of [...previewUrls.entries()]) {
      if (!activeKeys.has(key)) {
        URL.revokeObjectURL(url);
        previewUrls.delete(key);
        changed = true;
      }
    }
    if (changed) {
      localPreviews = Object.fromEntries(previewUrls);
    }

    if (!reader) return;
    for (const item of needed) {
      const key = previewKey(item);
      if (previewUrls.has(key) || previewPending.has(key)) continue;
      previewPending.add(key);
      void reader(item.id, item.queued)
        .then((blob) => {
          previewPending.delete(key);
          if (unmounted || !blob || !currentActiveKeys.has(key)) return;
          if (previewUrls.has(key)) return;
          const url = URL.createObjectURL(blob);
          previewUrls.set(key, url);
          localPreviews = Object.fromEntries(previewUrls);
        })
        .catch(() => {
          previewPending.delete(key);
        });
    }
  });
  $effect(() => () => {
    unmounted = true;
    currentActiveKeys = new Set();
    for (const url of previewUrls.values()) URL.revokeObjectURL(url);
    previewUrls.clear();
    previewPending.clear();
  });
  $effect(() => {
    if (
      !sentinel ||
      !resultsContainer ||
      !hasMore ||
      loading ||
      loadingMore ||
      error ||
      typeof IntersectionObserver !== "function"
    ) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoadMore();
        }
      },
      { root: resultsContainer, rootMargin: "120px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  });
  $effect(() => {
    if (loading || error) return;
    const count = items.length;
    const activeQuery = trimmedQuery;
    const noun = isImageMode
      ? count === 1
        ? "image"
        : "images"
      : count === 1
        ? "file"
        : "files";
    const message =
      count === 0
        ? activeQuery
          ? `No uploads match ${activeQuery}.`
          : `No uploaded ${noun} yet.`
        : activeQuery
          ? `${count} matching ${noun} shown.`
          : `${count} uploaded ${noun} shown.`;
    const timer = setTimeout(() => {
      announcement = message;
    }, 250);
    return () => clearTimeout(timer);
  });
</script>

<dialog
  class="blob-picker-dialog"
  class:drop-active={dropActive}
  data-mode={mode}
  aria-labelledby={`${uid}-title`}
  use:modalDialog={onClose}
  onpaste={handlePaste}
  ondragenter={handleDragEnter}
  ondragover={handleDragOver}
  ondragleave={handleDragLeave}
  ondrop={handleDrop}
>
  <header class="blob-picker-header">
    <h1 id={`${uid}-title`} class="blob-picker-title">{heading}</h1>
    <button
      type="button"
      class="drawer-close"
      aria-label={`Close ${heading.toLowerCase()} dialog`}
      onclick={onClose}
    >
      <Icon name="close" size={18} />
    </button>
  </header>

  <div class="blob-picker-toolbar">
    <div class="blob-picker-search-wrap">
      <label class="visually-hidden" for={`${uid}-search`}>
        {searchLabel}
      </label>
      <span class="blob-picker-search-icon" aria-hidden="true">
        <Icon name="search" size={15} />
      </span>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id={`${uid}-search`}
        class="blob-picker-search"
        type="search"
        value={query}
        maxlength={200}
        placeholder={searchPlaceholder}
        autocomplete="off"
        spellcheck="false"
        autofocus
        oninput={(event) =>
          onQueryChange((event.currentTarget as HTMLInputElement).value)}
        onkeydown={handleSearchKeydown}
      />
    </div>
    <div class="blob-picker-toolbar-actions">
      {#if isImageMode}
        <button
          type="button"
          class="secondary button-with-icon blob-picker-paste-btn"
          disabled={readingClipboard}
          aria-busy={readingClipboard ? "true" : undefined}
          onclick={() => void pasteFromClipboard()}
        >
          <Icon name="clipboard" size={15} />
          <span>Paste</span>
        </button>
      {/if}
      <button
        type="button"
        class="primary button-with-icon blob-picker-upload-btn"
        onclick={openSystemPicker}
      >
        <Icon name="upload" size={15} />
        <span>Upload new</span>
      </button>
    </div>
    <input
      bind:this={fileInput}
      type="file"
      hidden
      multiple
      accept={isImageMode ? "image/*" : undefined}
      data-image-picker={isImageMode ? "" : undefined}
      data-file-picker={!isImageMode ? "" : undefined}
      onchange={handleFileInputChange}
    />
  </div>

  {#if offlineMode}
    <div class="blob-picker-offline" role="status">
      <Icon name="cloud-off" size={14} />
      <span>
        Offline · Showing uploads saved on this device. New uploads sync when
        you reconnect.
      </span>
    </div>
  {/if}

  {#if shownUploadError}
    <div class="blob-picker-error" role="alert">
      <Icon name="alert-circle" size={15} />
      <span>{shownUploadError}</span>
      {#if onDismissUploadError || clipboardError}
        <button
          type="button"
          class="secondary small"
          onclick={dismissUploadError}
        >
          Dismiss
        </button>
      {/if}
    </div>
  {/if}

  {#if error}
    <div class="blob-picker-error" role="alert">
      <Icon name="alert-circle" size={15} />
      <span>{error}</span>
      <button type="button" class="secondary small" onclick={onRetry}>
        Retry
      </button>
    </div>
  {/if}

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="blob-picker-results"
    bind:this={resultsContainer}
    onkeydown={handleResultsKeydown}
  >
    {#if loading && items.length === 0}
      <div class="blob-picker-loading">
        <progress
          class="image-upload-spinner"
          aria-label={isImageMode
            ? "Loading uploaded images"
            : "Loading uploaded files"}
        ></progress>
      </div>
    {:else if items.length === 0}
      <div class="blob-picker-empty">
        <div class="blob-picker-empty-icon" aria-hidden="true">
          <Icon name={isImageMode ? "image" : "file"} size={28} />
        </div>
        {#if trimmedQuery}
          <p class="blob-picker-empty-title">
            No uploads match “{trimmedQuery}”
          </p>
          <button
            type="button"
            class="secondary small"
            onclick={() => onQueryChange("", true)}
          >
            Clear search
          </button>
        {:else}
          <p class="blob-picker-empty-title">
            {isImageMode ? "No uploaded images yet" : "No uploaded files yet"}
          </p>
          <p class="blob-picker-empty-hint">
            {isImageMode
              ? "Upload, drop, or paste an image here to reuse it across pages."
              : "Upload a file or drop one here to reuse it across pages."}
          </p>
        {/if}
      </div>
    {:else if isImageMode}
      <ul class="blob-picker-grid" role="listbox" aria-label="Uploaded images">
        {#each items as item, index (item.id)}
          {@const label = displayName(item)}
          {@const src = thumbSrc(item)}
          {@const date = formatUploadDate(item.created_at)}
          <li role="presentation">
            <button
              type="button"
              role="option"
              aria-selected="false"
              tabindex={index === activeIndex ? 0 : -1}
              class="blob-picker-item blob-picker-tile"
              data-blob={item.id}
              data-index={index}
              data-queued={item.queued
                ? (item.queueStatus ?? "waiting")
                : undefined}
              onfocus={() => {
                activeIndex = index;
              }}
              onclick={() => chooseItem(item)}
            >
              <span class="blob-picker-tile-media">
                {#if src}
                  <img
                    class="blob-picker-tile-img"
                    {src}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    draggable="false"
                    onload={(event) => noteImageLoad(item.id, event)}
                    onerror={() => noteImageError(src)}
                  />
                {:else}
                  <span class="blob-picker-tile-placeholder" aria-hidden="true">
                    <Icon name="image" size={24} />
                  </span>
                {/if}
                {#if item.queued}
                  <span class="blob-picker-tile-badge">
                    {queueLabel(item.queueStatus)}
                  </span>
                {/if}
              </span>
              <span class="blob-picker-tile-info">
                <span class="blob-picker-item-name">{label}</span>
                <span class="blob-picker-item-meta">
                  {formatFileSize(item.size)}{date ? ` · ${date}` : ""}
                </span>
              </span>
            </button>
          </li>
        {/each}
      </ul>
    {:else}
      <ul class="blob-picker-list" role="listbox" aria-label="Uploaded files">
        {#each items as item, index (item.id)}
          {@const label = displayName(item)}
          {@const imageItem = isImageItem(item)}
          {@const src = thumbSrc(item)}
          {@const category = fileCategory(item.media_type, label)}
          {@const categoryLabel = fileCategoryLabel(category)}
          {@const ext = fileExtension(label, item.media_type)}
          {@const date = formatUploadDate(item.created_at)}
          <li role="presentation">
            <button
              type="button"
              role="option"
              aria-selected="false"
              tabindex={index === activeIndex ? 0 : -1}
              class="blob-picker-item blob-picker-row"
              data-blob={item.id}
              data-index={index}
              data-category={category}
              data-queued={item.queued
                ? (item.queueStatus ?? "waiting")
                : undefined}
              onfocus={() => {
                activeIndex = index;
              }}
              onclick={() => chooseItem(item)}
            >
              {#if imageItem && src}
                <img
                  class="blob-picker-row-thumb"
                  {src}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  draggable="false"
                  onload={(event) => noteImageLoad(item.id, event)}
                  onerror={() => noteImageError(src)}
                />
              {:else}
                <span class="blob-picker-row-icon" aria-hidden="true">
                  <Icon name={imageItem ? "image" : "file"} size={18} />
                  {#if ext}
                    <span class="blob-picker-row-ext">{ext}</span>
                  {/if}
                </span>
              {/if}
              <span class="blob-picker-row-body">
                <span class="blob-picker-item-name">{label}</span>
                <span class="blob-picker-item-meta">
                  <span>{formatFileSize(item.size)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{categoryLabel}</span>
                  {#if date}
                    <span aria-hidden="true">·</span>
                    <span>{date}</span>
                  {/if}
                </span>
              </span>
              {#if item.queued}
                <span class="blob-picker-row-badge">
                  {queueLabel(item.queueStatus)}
                </span>
              {/if}
            </button>
          </li>
        {/each}
      </ul>
    {/if}

    {#if hasMore}
      <div class="blob-picker-more" bind:this={sentinel}>
        <button
          type="button"
          class="secondary small"
          disabled={loadingMore}
          aria-busy={loadingMore ? "true" : undefined}
          onclick={onLoadMore}
        >
          {loadingMore ? "Loading…" : "Load more"}
        </button>
      </div>
    {/if}
  </div>

  <div class="visually-hidden" aria-live="polite" aria-atomic="true">
    {announcement}
  </div>
</dialog>
