<script lang="ts">
  import type { CanvasEmbedContext } from '@/lib/models/canvasBlock'

  /**
   * The content of a checklist block object on a canvas (FR-CANVAS-182,
   * DR-0056). Stub: the table and checklist work fills it in.
   */
  let { ctx }: { ctx: CanvasEmbedContext } = $props()
</script>

<div class="canvas-embed-stub" data-canvas-embed={ctx.block.type}></div>
