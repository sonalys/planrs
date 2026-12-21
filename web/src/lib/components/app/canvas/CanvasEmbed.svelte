<script lang="ts">
  import "@/styles/canvas.css";
  import type { CanvasEmbedContext } from "@/lib/models/canvas/canvasBlock";
  import CanvasChecklistEmbed from "./CanvasChecklistEmbed.svelte";
  import CanvasFileEmbed from "./CanvasFileEmbed.svelte";
  import CanvasImageEmbed from "./CanvasImageEmbed.svelte";
  import CanvasLinkEmbed from "./CanvasLinkEmbed.svelte";
  import CanvasTableEmbed from "./CanvasTableEmbed.svelte";
  import CanvasValueEmbed from "./CanvasValueEmbed.svelte";
  import CanvasViewEmbed from "./CanvasViewEmbed.svelte";

  let { ctx }: { ctx: CanvasEmbedContext } = $props();
</script>

{#if ctx.block.type === "image"}
  <CanvasImageEmbed {ctx} />
{:else if ctx.block.type === "file"}
  <CanvasFileEmbed {ctx} />
{:else if ctx.block.type === "link"}
  <CanvasLinkEmbed {ctx} />
{:else if ctx.block.type === "table"}
  <CanvasTableEmbed {ctx} />
{:else if ctx.block.type === "checklist"}
  <CanvasChecklistEmbed {ctx} />
{:else if ctx.block.type === "view"}
  <CanvasViewEmbed {ctx} />
{:else}
  <CanvasValueEmbed {ctx} />
{/if}
