<script lang="ts">
  import type { CanvasEmbedContext } from '@/lib/models/canvasBlock'

  /**
   * The content of a list or dictionary block object on a canvas
   * (FR-CANVAS-184, FR-CANVAS-185, DR-0056). Stub: the view and value work
   * fills it in.
   */
  let { ctx }: { ctx: CanvasEmbedContext } = $props()
</script>

<div class="canvas-embed-stub" data-canvas-embed={ctx.block.type}></div>
