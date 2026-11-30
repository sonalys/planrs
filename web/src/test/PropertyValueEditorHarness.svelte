<script lang="ts">
  import { untrack } from 'svelte'
  import PropertyValueEditor from '@/lib/components/page/PropertyValueEditor.svelte'

  interface Props {
    initial: unknown
    readOnly?: boolean
    onchange?: (value: unknown) => void
    ondone?: () => void
    oninvalid?: (field: HTMLElement, message: string) => void
  }

  let { initial, readOnly = false, onchange, ondone, oninvalid }: Props =
    $props()

  // Keeps the emitted value, as a page or a table cell does, so a test can
  // follow an edit through the rerender it causes.
  let value = $state(untrack(() => initial))
</script>

<PropertyValueEditor
  {value}
  documents={[]}
  {readOnly}
  showType={false}
  commitInPlace
  {ondone}
  {oninvalid}
  onchange={(next) => {
    value = next
    onchange?.(next)
  }}
/>
