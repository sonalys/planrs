<script module lang="ts">
  const loggedBlocks = new Set<string>();

  export function reportBlockError(
    blockId: string,
    type: string,
    error: unknown,
  ): void {
    if (loggedBlocks.has(blockId)) return;
    loggedBlocks.add(blockId);
    console.error(
      `The block ${blockId} of type "${type}" could not be shown.`,
      error,
    );
  }
</script>

<script lang="ts">
  interface Props {
    type: string;
    reason: "failed" | "unknown" | "foreign";

    onRemove?: () => void;
  }

  let { type, reason, onRemove }: Props = $props();

  const message = $derived.by(() => {
    if (type === "") return "A block with no type";
    if (reason === "failed") return `This ${type} block can't be shown`;
    if (reason === "foreign") {
      return `A “${type}” block can't be shown in a checklist`;
    }
    return `A block of a type this app doesn't know (“${type}”)`;
  });
  const removeLabel = $derived(
    type === "" ? "Remove block with no type" : `Remove ${type} block`,
  );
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
