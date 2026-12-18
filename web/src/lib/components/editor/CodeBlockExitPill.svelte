<script lang="ts">
  import { untrack } from "svelte";
  import {
    type FloatingPanelHandle,
    positionFloatingPanel,
  } from "@/lib/utils/floatingPanel";

  interface Props {
    anchor: HTMLElement;
    version: number;
    element?: HTMLDivElement | null;
    onexit: () => void;
  }

  let {
    anchor,
    version,
    element = $bindable<HTMLDivElement | null>(null),
    onexit,
  }: Props = $props();

  let handle: FloatingPanelHandle | null = null;

  function portal(node: HTMLElement): { destroy: () => void } {
    document.body.appendChild(node);
    return {
      destroy() {
        node.remove();
      },
    };
  }

  $effect(() => {
    const node = element;
    const target = anchor;
    if (!node || !target) return;
    return untrack(() => {
      const positioned = positionFloatingPanel(node, () => target, {
        width: "auto",
        placement: "bottom-end",
        gap: 6,
        margin: 8,
        avoidTopbar: true,
        sync: true,
      });
      handle = positioned;
      const observer =
        typeof ResizeObserver !== "undefined"
          ? new ResizeObserver(() => positioned.refresh())
          : null;
      observer?.observe(target);
      return () => {
        observer?.disconnect();
        positioned.destroy();
        if (handle === positioned) handle = null;
      };
    });
  });

  $effect(() => {
    version;
    handle?.refresh();
  });
</script>

<div class="code-block-exit-pill" bind:this={element} use:portal>
  <button
    type="button"
    class="code-block-exit-btn"
    title="Exit code block (Shift+Enter, 3× Enter, or ```)"
    aria-label="Exit code block"
    onmousedown={(event) => event.preventDefault()}
    onclick={onexit}
  >
    <span>Exit code</span>
    <span class="code-block-exit-key" aria-hidden="true">↵</span>
  </button>
</div>
