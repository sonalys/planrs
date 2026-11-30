<script lang="ts">
  import type { ColumnResize } from '@/lib/table/columnResize.svelte'

  interface Props {
    resize: ColumnResize
    columnId: string
    /** Column name, for the control's accessible name. */
    name: string
  }

  let { resize, columnId, name }: Props = $props()

  // A handle that leaves the page mid-drag never sees the pointer released.
  $effect(() => {
    const id = columnId
    return () => resize.cancel(id)
  })
</script>

<!-- A pointer affordance only. It is not a Tab stop, like the other header
     grips (FR-TABLE-031), it is hidden from the accessibility tree so it does
     not become part of every column header's name, and a press does not move
     focus to it; the keyboard resizes a column from its cells and its header
     instead (FR-TABLE-044). -->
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
    resize.reset(columnId, event.currentTarget.closest('tr'))}
  onclick={(event) => event.stopPropagation()}
></button>
