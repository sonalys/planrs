<script lang="ts">
  import PropertyValueEditor from '@/lib/components/properties/PropertyValueEditor.svelte'

  let values = $state([
    { type: 'date', value: '2026-11-26' },
    { type: 'date', value: '2026-12-01' },
  ])
</script>

<div data-cell="1">
  <PropertyValueEditor
    value={values[0]}
    documents={[]}
    onchange={(next) => {
      values[0] = next as (typeof values)[number]
    }}
  />
</div>
<div data-cell="2">
  <PropertyValueEditor
    value={values[1]}
    documents={[]}
    onchange={(next) => {
      values[1] = next as (typeof values)[number]
    }}
  />
</div>
