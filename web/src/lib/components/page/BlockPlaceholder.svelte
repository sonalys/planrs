<script module lang="ts">
  /** Blocks whose drawing error has been logged in this page session. */
  const loggedBlocks = new Set<string>()

  /**
   * FR-SECTION-119, FR-CHECK-075: log the error of a block that could not be
   * drawn, once per block, however often its placeholder is drawn again.
   */
  export function reportBlockError(
    blockId: string,
    type: string,
    error: unknown,
  ): void {
    if (loggedBlocks.has(blockId)) return
    loggedBlocks.add(blockId)
    console.error(
      `The block ${blockId} of type "${type}" could not be shown.`,
      error,
    )
  }
</script>

<script lang="ts">
  /**
   * DR-0067: what stands in for a block the page cannot draw. It names the
   * block's type, as stored and only as text, and offers Remove to a writer;
   * the block itself is kept as it is.
   *
   * - `failed`: a block of a type the app draws threw while drawing
   *   (FR-SECTION-119, FR-CHECK-075).
   * - `unknown`: a block of a type the app does not know (FR-SECTION-118).
   * - `foreign`: a block inside a checklist that is no entry (FR-CHECK-074).
   */
  interface Props {
    type: string
    reason: 'failed' | 'unknown' | 'foreign'
    /** Shown only when given: a reader cannot remove a block. */
    onRemove?: () => void
  }

  let { type, reason, onRemove }: Props = $props()

  const message = $derived.by(() => {
    if (type === '') return 'A block with no type'
    if (reason === 'failed') return `This ${type} block can't be shown`
    if (reason === 'foreign') {
      return `A “${type}” block can't be shown in a checklist`
    }
    return `A block of a type this app doesn't know (“${type}”)`
  })
  const removeLabel = $derived(
    type === '' ? 'Remove block with no type' : `Remove ${type} block`,
  )
</script>

<div
  class="block-placeholder"
  data-block-placeholder={reason}
  data-block-type={type}
>
  <p class="block-placeholder-text">{message}</p>
  {#if onRemove}
    <button
      type="button"
      class="secondary block-placeholder-remove"
      aria-label={removeLabel}
      onclick={() => onRemove?.()}
    >
      Remove
    </button>
  {/if}
</div>
