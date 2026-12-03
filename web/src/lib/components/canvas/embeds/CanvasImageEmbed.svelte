<script lang="ts">
  import type { CanvasEmbedContext } from '@/lib/models/canvasBlock'

  /**
   * The content of an image block object on a canvas (FR-CANVAS-179,
   * DR-0056). Stub: the image and link work fills it in.
   */
  let { ctx }: { ctx: CanvasEmbedContext } = $props()
</script>

<div class="canvas-embed-stub" data-canvas-embed={ctx.block.type}></div>
