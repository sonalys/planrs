<script lang="ts">
  import { untrack } from 'svelte'
  import PropertyValueDisplay from '@/lib/components/properties/PropertyValueDisplay.svelte'
  import PropertyValueEditor from '@/lib/components/properties/PropertyValueEditor.svelte'
  import { propertyEntry } from '@/lib/models/page/properties'
  import {
    cellEditorMinWidth,
    floatCellEditor,
  } from '@/lib/table/cellEditorSurface'

  interface Props {
    initial: unknown
    /** Index of the column whose cell is edited. */
    column?: number
    columns?: number
    editing?: boolean
  }

  let { initial, column = 1, columns = 6, editing = true }: Props = $props()

  let value = $state(untrack(() => initial))
</script>

<!-- The same structure the page renders: a sideways-scrolling wrapper, a
     table with narrow columns, and the editor inside its cell. -->
<div class="data-table-wrap" data-testid="wrap">
  <table class="data-table">
    <thead>
      <tr>
        {#each { length: columns } as _, index (index)}
          <th>Column {index + 1}</th>
        {/each}
      </tr>
    </thead>
    <tbody>
      <tr>
        {#each { length: columns } as _, index (index)}
          <td>
            <div
              class="table-cell"
              class:is-editing={editing && index === column}
              data-testid={`cell-${index}`}
            >
              {#if index === column}
                <PropertyValueDisplay
                  {value}
                  documents={[]}
                  onOpenDocument={() => {}}
                />
              {:else}
                <span>value</span>
              {/if}
              {#if editing && index === column}
                <div
                  class="table-cell-editor"
                  role="group"
                  aria-label="Edit cell value"
                  tabindex="-1"
                  use:floatCellEditor={cellEditorMinWidth(
                    propertyEntry(value).type,
                  )}
                >
                  <PropertyValueEditor
                    {value}
                    documents={[]}
                    showType={false}
                    multiline
                    commitInPlace
                    onchange={(next) => (value = next)}
                  />
                </div>
              {/if}
            </div>
          </td>
        {/each}
      </tr>
    </tbody>
  </table>
</div>
