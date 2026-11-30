<script lang="ts">
  import type { ColumnResize } from '@/lib/table/columnResize.svelte'

  interface Props {
    resize: ColumnResize
    columnId: string
    /** Column name, for the control's accessible name. */
    name: string
  }

  let { resize, columnId, name }: Props = $props()

  let width = $derived(resize.widths[columnId])
</script>

<!-- A pointer affordance only. It is not a Tab stop, like the other header
     grips (FR-TABLE-031), and it is hidden from the accessibility tree so its
     label does not become part of every column header's name; the keyboard
     resizes a column from its cells and its header instead (FR-TABLE-044). -->
<button
  type="button"
  class="table-column-resizer"
  class:active={resize.active === columnId}
  tabindex="-1"
  aria-hidden="true"
  data-touch-drag-ignore
  draggable="false"
  aria-label={width === undefined
    ? `Resize column ${name}`
    : `Resize column ${name} (${width}px)`}
  title="Drag to resize; double-click to reset (Alt+Shift+←/→)"
  onpointerdown={(event) => resize.begin(event, columnId)}
  onpointermove={(event) => resize.move(event)}
  onpointerup={(event) => resize.end(event)}
  onpointercancel={(event) => resize.end(event)}
  onlostpointercapture={(event) => resize.end(event)}
  ondblclick={(event) =>
    resize.reset(columnId, event.currentTarget.closest('tr'))}
  onclick={(event) => event.stopPropagation()}
></button>
