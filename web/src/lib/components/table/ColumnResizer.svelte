<script lang="ts">
  import type { ColumnResize } from "@/lib/table/columnResize.svelte";

  interface Props {
    resize: ColumnResize;
    columnId: string;

    name: string;
  }

  let { resize, columnId, name }: Props = $props();
  $effect(() => {
    const id = columnId;
    return () => resize.cancel(id);
  });
</script>

<button
  type="button"
  class="table-column-resizer"
  class:active={resize.active === columnId}
  tabindex="-1"
  aria-hidden="true"
  data-touch-drag-ignore
  data-column-resizer={name}
  draggable="false"
  title="Drag to resize; double-click to reset (Alt+Shift+←/→, Alt+Shift+Home)"
  onmousedown={(event) => event.preventDefault()}
  onpointerdown={(event) => resize.begin(event, columnId)}
  onpointermove={(event) => resize.move(event)}
  onpointerup={(event) => resize.end(event)}
  onpointercancel={(event) => resize.end(event)}
  onlostpointercapture={(event) => resize.end(event)}
  ondblclick={(event) =>
    resize.reset(columnId, event.currentTarget.closest("tr"))}
  onclick={(event) => event.stopPropagation()}
></button>
