<script lang="ts">
  import type { AwarenessSelection } from './awareness'
  import { resolveTextSelection } from './awareness'

  interface Props {
    text: string
    selections: AwarenessSelection[]
    /**
     * Show a compact chip for selections whose range no longer maps onto the
     * rendered text. Complex table cells use this instead of a broken
     * highlight.
     */
    fallback?: 'none' | 'chip'
    /** `chip` skips range rendering for offset-only selections. */
    mode?: 'both' | 'chip'
    /** Place chips in flow instead of overlaying the content. */
    chipLayout?: 'overlay' | 'inline'
  }

  let {
    text,
    selections,
    fallback = 'none',
    mode = 'both',
    chipLayout = 'overlay',
  }: Props = $props()

  interface RangeLayer {
    selection: AwarenessSelection
    start: number
    end: number
  }

  interface ChipLayer {
    selection: AwarenessSelection
  }

  let layers = $derived.by(() => {
    const ranges: RangeLayer[] = []
    const chips: ChipLayer[] = []
    for (const selection of selections) {
      const range =
        mode === 'chip' ? null : resolveTextSelection(text, selection)
      if (range) ranges.push({ selection, ...range })
      else if (fallback === 'chip') chips.push({ selection })
    }
    return { ranges, chips }
  })
</script>

{#if layers.ranges.length > 0}
  <div class="remote-text-selections" aria-hidden="true">
    {#each layers.ranges as layer, index (layer.selection.clientId)}
      <div
        class="remote-text-selection"
        style={`--remote-selection-color: ${layer.selection.color}; --remote-selection-index: ${index}`}
      >
        {#if layer.start > 0}{text.slice(0, layer.start)}{/if}
        {#if layer.end > layer.start}
          <span class="remote-selection-highlight">
            {text.slice(layer.start, layer.end)}
            <span class="remote-selection-label">
              {layer.selection.name}
            </span>
          </span>
        {:else}
          <span class="remote-selection-caret">
            <span class="remote-selection-label">
              {layer.selection.name}
            </span>
          </span>
        {/if}
        {#if layer.end < text.length}{text.slice(layer.end)}{/if}
      </div>
    {/each}
  </div>
{/if}

{#if layers.chips.length > 0}
  <div
    class="remote-selection-chips"
    class:inline={chipLayout === 'inline'}
    aria-hidden="true"
  >
    {#each layers.chips as layer, index (layer.selection.clientId)}
      <span
        class="remote-selection-chip"
        style={`--remote-selection-color: ${layer.selection.color}; --remote-selection-index: ${index}`}
        title={layer.selection.text || layer.selection.name}
      >
        <strong>{layer.selection.name}</strong>
        <span class="remote-selection-quote">
          {layer.selection.text
            ? `“${layer.selection.text}”`
            : layer.selection.anchor === layer.selection.head
              ? 'caret'
              : 'selecting'}
        </span>
      </span>
    {/each}
  </div>
{/if}
