<script lang="ts">
  import type { AwarenessBlockSelection } from "@/lib/collab/awareness";
  import { resolveTextSelection } from "@/lib/collab/awareness";

  interface Props {
    text: string;
    selections: AwarenessBlockSelection[];

    fallback?: "none" | "chip";

    mode?: "both" | "chip";

    chipLayout?: "overlay" | "inline";
  }

  let {
    text,
    selections,
    fallback = "none",
    mode = "both",
    chipLayout = "overlay",
  }: Props = $props();

  interface RangeLayer {
    key: string;
    selection: AwarenessBlockSelection;
    start: number;
    end: number;
    showLabel: boolean;
  }

  interface ChipLayer {
    key: string;
    selection: AwarenessBlockSelection;
    label: string;
    showName: boolean;
  }

  let layers = $derived.by(() => {
    const ranges: RangeLayer[] = [];
    const chips: ChipLayer[] = [];
    for (const selection of selections) {
      if (selection.editorOwned) continue;
      let labeled = false;
      const nextLabel = (): boolean => {
        if (selection.topmost === false || labeled) return false;
        labeled = true;
        return true;
      };
      const rangesForSelection = selection.ranges.filter(
        (range) => range.payload === undefined,
      );
      for (const [index, range] of rangesForSelection.entries()) {
        const resolved =
          mode === "chip" ? null : resolveTextSelection(text, range);
        if (resolved) {
          ranges.push({
            key: `${selection.clientId}-${index}`,
            selection,
            ...resolved,
            showLabel: nextLabel(),
          });
        } else if (fallback === "chip") {
          const showName = nextLabel();
          if (showName) {
            chips.push({
              key: `${selection.clientId}-${index}`,
              selection,
              label: range.text || "selecting",
              showName,
            });
          }
        }
      }
    }
    return { ranges, chips };
  });
</script>

{#if layers.ranges.length > 0}
  <div class="remote-text-selections" aria-hidden="true">
    {#each layers.ranges as layer, index (layer.key)}
      <div
        class="remote-text-selection"
        style={`--remote-selection-color: ${layer.selection.color}; --remote-selection-index: ${index}`}
      >
        {#if layer.start > 0}{text.slice(
            0,
            layer.start,
          )}{/if}{#if layer.end > layer.start}<span
            class="remote-selection-highlight"
          >
            {text.slice(layer.start, layer.end)}{#if layer.showLabel}<span
                class="remote-selection-label"
              >
                {layer.selection.name}
              </span>{/if}
          </span>{:else}<span class="remote-selection-caret">
            {#if layer.showLabel}<span class="remote-selection-label">
                {layer.selection.name}
              </span>{/if}
          </span>{/if}{#if layer.end < text.length}{text.slice(layer.end)}{/if}
      </div>
    {/each}
  </div>
{/if}

{#if layers.chips.length > 0}
  <div
    class="remote-selection-chips"
    class:inline={chipLayout === "inline"}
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
          {#if layer.label === "selecting"}
            {layer.label}
          {:else}
            “{layer.label}”
          {/if}
        </span>
      </span>
    {/each}
  </div>
{/if}
