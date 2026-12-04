<script lang="ts">
  import {
    subscribeWasmDownload,
    type WasmDownload,
  } from '@/lib/api/wasmDownload'
  import { formatBytes } from '@/lib/utils/format'

  /*
   * The startup screen (FR-LOADING-003–FR-LOADING-007): while the app's WASM
   * core downloads, a progress bar, how much has arrived, and the percentage;
   * after that, the workspace loading.
   */
  const uid = $props.id()

  let download = $state.raw<WasmDownload>({
    loaded: 0,
    total: null,
    done: false,
  })

  $effect(() => subscribeWasmDownload((next) => (download = next)))

  const size = $derived.by(() => {
    const { loaded, total } = download
    if (total === null) {
      return loaded > 0 ? `${formatBytes(loaded)} downloaded` : ''
    }
    return `${formatBytes(loaded)} of ${formatBytes(total)} · ${percent(loaded, total)}%`
  })

  /** FR-LOADING-007: whole percent, rounded down, so 100 means all of it. */
  function percent(loaded: number, total: number): number {
    return Math.min(100, Math.floor((loaded / total) * 100))
  }
</script>

<div class="splash">
  <div class="splash-mark">p</div>
  {#if download.done}
    <p>Loading your workspace…</p>
  {:else}
    <label for="{uid}-progress">Downloading planrs…</label>
    <!-- No `value` while the size is unknown: the bar is indeterminate. -->
    <progress
      id="{uid}-progress"
      class="splash-progress"
      max={download.total ?? undefined}
      value={download.total === null ? undefined : download.loaded}
    ></progress>
    <p class="splash-progress-size">{size}</p>
  {/if}
</div>
