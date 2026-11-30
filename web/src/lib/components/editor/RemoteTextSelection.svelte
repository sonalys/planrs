<script lang="ts">
  import type { AwarenessBlockSelection } from '@/lib/collab/awareness'
  import { resolveTextSelection } from '@/lib/collab/awareness'

  interface Props {
    text: string
    selections: AwarenessBlockSelection[]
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
    key: string
    selection: AwarenessBlockSelection
    start: number
    end: number
    showLabel: boolean
  }

  interface ChipLayer {
    key: string
    selection: AwarenessBlockSelection
    label: string
    showName: boolean
  }

  let layers = $derived.by(() => {
    const ranges: RangeLayer[] = []
    const chips: ChipLayer[] = []
    for (const selection of selections) {
      // A live collaborative editor owns its block and draws the parts itself.
      // Drawing them here again would show two carets or duplicate references.
      if (selection.editorOwned) continue
      // The name tag belongs to the topmost block of the whole report and is
      // shown at most once, even when one block has several parts.
      let labeled = false
      const nextLabel = (): boolean => {
        if (selection.topmost === false || labeled) return false
        labeled = true
        return true
      }
      const rangesForSelection = selection.ranges.filter(
        (range) => range.payload === undefined,
      )
      for (const [index, range] of rangesForSelection.entries()) {
        const resolved =
          mode === 'chip' ? null : resolveTextSelection(text, range)
        if (resolved) {
          ranges.push({
            key: `${selection.clientId}-${index}`,
            selection,
            ...resolved,
            showLabel: nextLabel(),
          })
        } else if (fallback === 'chip') {
          // A chip is itself a tag. Only the single topmost label may create
          // one; later blocks draw no text tag at all.
          const showName = nextLabel()
          if (showName) {
            chips.push({
              key: `${selection.clientId}-${index}`,
              selection,
              label: range.text || 'selecting',
              showName,
            })
          }
        }
      }
      // Opaque reference parts never render a text chip. Their block already
      // draws the range (or reference rect) and the topmost block carries the
      // only name tag, so a "reference" label would be a second tag.
    }
    return { ranges, chips }
  })
</script>

{#if layers.ranges.length > 0}
  <div class="remote-text-selections" aria-hidden="true">
    {#each layers.ranges as layer, index (layer.key)}
      <div
        class="remote-text-selection"
        style={`--remote-selection-color: ${layer.selection.color}; --remote-selection-index: ${index}`}
      >
        {#if layer.start > 0}{text.slice(0, layer.start)}{/if}{#if layer.end > layer.start}<span class="remote-selection-highlight">{text.slice(layer.start, layer.end)}{#if layer.showLabel}<span class="remote-selection-label">{layer.selection.name}</span>{/if}</span>{:else}<span class="remote-selection-caret">{#if layer.showLabel}<span class="remote-selection-label">{layer.selection.name}</span>{/if}</span>{/if}{#if layer.end < text.length}{text.slice(layer.end)}{/if}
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
    {#each layers.chips as layer, index (layer.key)}
      <span
        class="remote-selection-chip"
        style={`--remote-selection-color: ${layer.selection.color}; --remote-selection-index: ${index}`}
        title={layer.showName ? layer.selection.name : undefined}
      >
        {#if layer.showName}<strong>{layer.selection.name}</strong>{/if}
        <span class="remote-selection-quote">
          {#if layer.label === 'selecting'}
            {layer.label}
          {:else}
            “{layer.label}”
          {/if}
        </span>
      </span>
    {/each}
  </div>
{/if}
