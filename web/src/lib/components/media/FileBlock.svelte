<script lang="ts">
  import { untrack } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { rememberShownImage } from '@/lib/editor/shownImages'
  import { type DocumentId, isDocumentId } from '@/lib/models/ids'
  import {
    type FileBlockConfig,
    fileCategory,
    fileCategoryLabel,
    fileExtension,
    formatFileSize,
    isImageFile,
    parseFileConfig,
  } from '@/lib/models/page/file'
  import {
    type BlobQueueEvent,
    type QueuedImageStatus,
    defaultBlobUrl,
    imageDimension,
  } from '@/lib/models/page/image'
  import { REDACTED_REFERENCE } from '@/lib/models/page/references'
  import {
    type ImageView,
    createImageLoader,
    observeNearViewport,
  } from './imageLoader'

  interface Props {
    file: FileBlockConfig | null | undefined
    /** Load image thumbnails immediately when near the top of the page (FR-FILE-008). */
    eager?: boolean
    /** Whether the member can write the page; gates write-only blob restoration (FR-FILE-014). */
    canWrite?: boolean
    /** Whether the app currently considers the network reachable. */
    networkOnline?: boolean
    /** Resolve a blob id to its download URL. */
    blobUrl?: (id: DocumentId) => string
    /** Check whether a blob is queued on this device without reading its bytes (FR-FILE-011). */
    hasQueuedUpload?: (id: DocumentId) => Promise<boolean>
    /** Read bytes for a blob queued on this device (FR-FILE-008, FR-FILE-012). */
    readQueuedImage?: (id: DocumentId) => Promise<Blob | null>
    /** Read locally cached bytes offline for blobs owned by the device owner (FR-FILE-019). */
    readOfflineOwnedBlob?: (id: DocumentId) => Promise<Blob | null>
    /** Read current upload status of a queued blob (FR-FILE-011). */
    queuedImageStatus?: (id: DocumentId) => QueuedImageStatus | null
    /** Observe queued blob status transitions (FR-FILE-011). */
    watchBlobQueue?: (
      listener: (blob: DocumentId, event: BlobQueueEvent) => void,
    ) => () => void
    /** Persist downloaded bytes locally for offline resync (FR-FILE-008, FR-FILE-012). */
    onBlobDownloaded?: (id: DocumentId, data: Blob) => void
    /** Attempt one-shot restoration of a server-cleaned blob from local cache (FR-FILE-009, FR-FILE-013). */
    restoreMissingBlob?: (id: DocumentId) => Promise<boolean>
  }

  let {
    file,
    eager = false,
    canWrite = false,
    networkOnline = true,
    blobUrl = defaultBlobUrl,
    hasQueuedUpload,
    readQueuedImage,
    readOfflineOwnedBlob,
    queuedImageStatus,
    watchBlobQueue,
    onBlobDownloaded,
    restoreMissingBlob,
  }: Props = $props()

  const OFFLINE_ERROR = 'This file is not available offline.'
  const UPLOADING_ERROR = 'This file is still being uploaded from another device.'
  const REDACTED_ERROR =
    'This file was removed, or you do not have access to it.'
  const GENERIC_DOWNLOAD_ERROR = 'Could not download this file. Try again.'

  interface StatusBadge {
    tone: 'uploading' | 'waiting' | 'offline' | 'redacted' | 'failed'
    text: string
    icon?: 'cloud-off' | 'alert-circle'
  }

  const uid = $props.id()
  const parsed = $derived(parseFileConfig(file))
  const blob = $derived(parsed && isDocumentId(parsed.blob) ? parsed.blob : null)
  const fileName = $derived(parsed?.name ?? 'Untitled file')
  const mediaType = $derived(parsed?.mediaType ?? 'application/octet-stream')
  const formattedSize = $derived(formatFileSize(parsed?.size ?? 0))
  const category = $derived(fileCategory(mediaType, fileName))
  const categoryLabel = $derived(fileCategoryLabel(category))
  const extension = $derived(fileExtension(fileName, mediaType))
  const isImage = $derived(parsed ? isImageFile(parsed) : false)
  const width = $derived(imageDimension(parsed?.width))
  const height = $derived(imageDimension(parsed?.height))
  const sized = $derived(width !== undefined && height !== undefined)
  const typeLabel = $derived(
    category === 'file' && mediaType !== 'application/octet-stream'
      ? mediaType
      : categoryLabel,
  )

  let card = $state<HTMLElement | null>(null)
  let downloadButton = $state<HTMLButtonElement | null>(null)
  let view = $state<ImageView>({ state: 'idle' })
  let queued = $state<QueuedImageStatus | null>(null)
  let started = $state(false)
  let downloading = $state(false)
  let downloadError = $state<string | null>(null)
  let browserOnline = $state(
    typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  )

  let downloadController: AbortController | null = null
  const pendingRevokes = new Map<ReturnType<typeof setTimeout>, string>()

  const isOnline = $derived(networkOnline && browserOnline)
  const activeImage = $derived(isImage && (eager || started))

  const statusBadge = $derived.by((): StatusBadge | null => {
    if (queued === 'uploading') {
      return { tone: 'uploading', text: 'Uploading…' }
    }
    if (queued === 'waiting') {
      return { tone: 'waiting', text: 'Waiting to upload' }
    }
    if (!blob) {
      return {
        tone: 'redacted',
        icon: 'alert-circle',
        text: `${REDACTED_REFERENCE} · ${REDACTED_ERROR}`,
      }
    }
    if (isImage) {
      if (view.state === 'uploading') {
        return { tone: 'uploading', text: UPLOADING_ERROR }
      }
      if (view.state === 'redacted') {
        return {
          tone: 'redacted',
          icon: 'alert-circle',
          text: `${REDACTED_REFERENCE} · ${REDACTED_ERROR}`,
        }
      }
      if (view.state === 'failed') {
        return {
          tone: 'failed',
          icon: 'alert-circle',
          text: 'Preview could not be loaded.',
        }
      }
      if (view.state === 'offline') {
        return { tone: 'offline', icon: 'cloud-off', text: 'Offline' }
      }
    }
    if (!isOnline && !(isImage && view.state === 'shown')) {
      return { tone: 'offline', icon: 'cloud-off', text: 'Offline' }
    }
    return null
  })

  const loader = createImageLoader({
    getBlob: () => (isImage ? blob : null),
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
      view = next
    },
    getQueued: () => queued,
    setQueued: (status) => {
      queued = status
    },
    isStarted: () => isImage && started,
    hasFocus: () => false,
    restoreFocus: async () => {},
  })

  function isOfflineNow(): boolean {
    return (
      !networkOnline ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    )
  }

  function triggerAnchorDownload(url: string, filename: string): void {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.rel = 'noopener'
    anchor.style.display = 'none'
    document.body.append(anchor)
    anchor.click()
    anchor.remove()
  }

  function saveBlob(data: Blob, filename: string): void {
    let url: string
    try {
      url = URL.createObjectURL(data)
    } catch {
      downloadError = GENERIC_DOWNLOAD_ERROR
      return
    }
    triggerAnchorDownload(url, filename)
    const timer = setTimeout(() => {
      pendingRevokes.delete(timer)
      URL.revokeObjectURL(url)
    }, 60_000)
    pendingRevokes.set(timer, url)
  }

  function revokePendingDownloads(): void {
    for (const [timer, url] of pendingRevokes) {
      clearTimeout(timer)
      URL.revokeObjectURL(url)
    }
    pendingRevokes.clear()
  }

  function retryPreview(): void {
    downloadButton?.focus({ preventScroll: true })
    loader.retryNow()
  }

  /**
   * FR-FILE-012, FR-FILE-013: save the file under its original filename from
   * already-loaded preview bytes, locally queued bytes (works offline), or by
   * fetching `/api/blobs/{id}` online with one-shot writable 404 restoration.
   */
  async function downloadFile(): Promise<void> {
    const id = blob
    if (!id || downloading) return
    const filename = fileName
    downloadError = null

    if (isImage && view.state === 'shown') {
      triggerAnchorDownload(view.url, filename)
      return
    }

    if (readQueuedImage) {
      const local = await readQueuedImage(id).catch(() => null)
      if (local) {
        saveBlob(local, filename)
        return
      }
    }

    if (isOfflineNow()) {
      if (readOfflineOwnedBlob) {
        const owned = await readOfflineOwnedBlob(id).catch(() => null)
        if (owned) {
          saveBlob(owned, filename)
          return
        }
      }
      downloadError = OFFLINE_ERROR
      return
    }

    downloading = true
    const abort = new AbortController()
    downloadController?.abort()
    downloadController = abort

    try {
      let response = await fetch(blobUrl(id), {
        credentials: 'include',
        signal: abort.signal,
      })

      if (response.status === 404 && canWrite && restoreMissingBlob) {
        const restored = await restoreMissingBlob(id).catch(() => false)
        if (abort.signal.aborted) return
        if (restored) {
          response = await fetch(blobUrl(id), {
            credentials: 'include',
            signal: abort.signal,
          })
        }
      }

      if (abort.signal.aborted) return

      if (response.status === 409) {
        downloadError = UPLOADING_ERROR
        return
      }
      if (response.status === 404) {
        downloadError = REDACTED_ERROR
        return
      }
      if (!response.ok) {
        downloadError = GENERIC_DOWNLOAD_ERROR
        return
      }

      const data = await response.blob()
      if (abort.signal.aborted) return
      onBlobDownloaded?.(id, data)
      saveBlob(data, filename)
    } catch {
      if (abort.signal.aborted) return
      downloadError = isOfflineNow() ? OFFLINE_ERROR : GENERIC_DOWNLOAD_ERROR
    } finally {
      if (downloadController === abort) downloadController = null
      downloading = false
    }
  }

  function handleWindowOnline(): void {
    browserOnline = true
    if (downloadError === OFFLINE_ERROR) downloadError = null
    if (isImage) loader.reconnect()
  }

  function handleWindowOffline(): void {
    browserOnline = false
  }

  $effect(() => {
    if (networkOnline) {
      untrack(() => {
        if (downloadError === OFFLINE_ERROR) downloadError = null
        if (isImage) loader.reconnect()
      })
    }
  })

  // FR-FILE-008: load non-eager image thumbnails when scrolled near viewport.
  $effect(() => {
    if (!isImage || eager || started || !card) return
    return observeNearViewport(card, () => {
      started = true
    })
  })

  // FR-FILE-008, FR-FILE-009: drive imageLoader only for image/* files.
  $effect(() => {
    if (!isImage) {
      untrack(() => {
        loader.stop()
        loader.revoke()
        view = { state: 'idle' }
      })
      return
    }
    const id = blob
    if (!activeImage) return
    untrack(() => {
      started = true
      loader.activateBlob(id)
    })
    return () => loader.stop()
  })

  // FR-FILE-010, FR-FILE-011: probe local queue status for non-image files
  // using a key-only lookup when provided (never loading up to 50 MiB bytes
  // from IndexedDB on mount) and without issuing any network fetch until
  // Download is activated.
  $effect(() => {
    if (isImage) return
    const id = blob
    const probe = hasQueuedUpload
    const readQueued = readQueuedImage
    if (!id || (!probe && !readQueued)) {
      untrack(() => {
        queued = null
      })
      return
    }
    let cancelled = false
    const presentPromise = probe
      ? probe(id)
      : readQueued
        ? readQueued(id).then((local) => local !== null)
        : Promise.resolve(false)
    void presentPromise
      .then((present) => {
        if (cancelled) return
        queued = present ? (queuedImageStatus?.(id) ?? 'waiting') : null
      })
      .catch(() => {
        if (!cancelled) queued = null
      })
    return () => {
      cancelled = true
    }
  })

  // Reset inline download error when the block points to a different blob.
  $effect(() => {
    void blob
    untrack(() => {
      downloadError = null
    })
  })

  // FR-FILE-011: keep queued status live across upload transitions.
  $effect(() => {
    const id = blob
    if (!id || !watchBlobQueue) return
    return watchBlobQueue((changed, event) => {
      if (changed !== id) return
      if (isImage) {
        loader.handleQueueEvent(event)
        return
      }
      if (event === 'sent') {
        queued = null
        downloadError = null
      } else if (event === 'dropped') {
        queued = null
      } else if (event === 'uploading') {
        queued = 'uploading'
      } else if (queued !== null) {
        queued = 'waiting'
      }
    })
  })

  // Never leave object URLs or in-flight requests behind.
  $effect(() => () => {
    loader.revoke()
    downloadController?.abort()
    downloadController = null
    revokePendingDownloads()
  })
</script>

<svelte:window ononline={handleWindowOnline} onoffline={handleWindowOffline} />

<article
  class="file-card"
  bind:this={card}
  data-blob={blob ?? undefined}
  data-category={category}
  data-media-type={mediaType}
  data-state={isImage ? view.state : blob ? 'ready' : 'redacted'}
  data-queued={queued ?? undefined}
>
  {#if isImage && view.state === 'shown'}
    {@const url = view.url}
    <img
      class="file-card-thumb"
      src={url}
      alt={fileName}
      width={sized ? width : undefined}
      height={sized ? height : undefined}
      decoding="async"
      draggable="false"
      onerror={() => loader.undrawable(url)}
    />
  {:else if isImage}
    <div
      class="file-card-media file-card-thumb-placeholder"
      class:skeleton={view.state === 'idle' || view.state === 'loading'}
      role="img"
      aria-label={fileName}
      aria-describedby={statusBadge ? `${uid}-status` : undefined}
    >
      {#if view.state === 'loading' && view.total !== null}
        <progress
          class="file-card-progress"
          max={view.total}
          value={view.loaded}
          aria-label={`Loading ${fileName}`}
        ></progress>
      {:else if view.state === 'loading' || view.state === 'uploading'}
        <progress
          class="image-upload-spinner"
          aria-label={view.state === 'loading'
            ? `Loading ${fileName}`
            : `${fileName} is being uploaded`}
        ></progress>
      {:else if view.state === 'offline'}
        <Icon name="cloud-off" size={20} />
      {:else}
        <Icon name="alert-circle" size={20} />
      {/if}
    </div>
  {:else}
    <div class="file-card-media" aria-hidden="true">
      <Icon name="file" size={20} />
      {#if extension}
        <span class="file-card-ext">{extension}</span>
      {/if}
    </div>
  {/if}

  <div class="file-card-body">
    <p class="file-card-name">{fileName}</p>
    <p class="file-card-meta">
      <span>{formattedSize}</span>
      <span class="file-card-sep" aria-hidden="true">·</span>
      <span title={mediaType}>{typeLabel}</span>
      {#if isImage && sized}
        <span class="file-card-sep" aria-hidden="true">·</span>
        <span>{width} × {height}</span>
      {/if}
    </p>
    {#if statusBadge}
      <p
        class="file-card-status"
        id={`${uid}-status`}
        data-tone={statusBadge.tone}
      >
        {#if statusBadge.icon}
          <Icon name={statusBadge.icon} size={13} />
        {/if}
        <span>{statusBadge.text}</span>
      </p>
    {/if}
    <div class:visually-hidden={!downloadError} role="status">
      {#if downloadError}
        <p class="file-card-error">
          <Icon name="alert-circle" size={14} />
          <span>{downloadError}</span>
        </p>
      {/if}
    </div>
  </div>

  {#if blob}
    <footer class="file-card-actions">
      {#if isImage && view.state === 'failed'}
        <button
          type="button"
          class="secondary small button-with-icon file-card-retry"
          aria-label={`Retry ${fileName}`}
          draggable="false"
          onclick={(event) => {
            event.stopPropagation()
            retryPreview()
          }}
        >
          <Icon name="refresh" size={14} />
          <span>Retry</span>
        </button>
      {/if}
      <button
        type="button"
        class="secondary small button-with-icon file-card-download"
        bind:this={downloadButton}
        aria-label={downloading
          ? `Downloading… ${fileName}`
          : `Download ${fileName}`}
        aria-busy={downloading ? 'true' : undefined}
        aria-disabled={downloading ? 'true' : undefined}
        draggable="false"
        onclick={(event) => {
          event.stopPropagation()
          void downloadFile()
        }}
      >
        <Icon name="download" size={14} />
        <span>{downloading ? 'Downloading…' : 'Download'}</span>
      </button>
    </footer>
  {/if}
</article>
