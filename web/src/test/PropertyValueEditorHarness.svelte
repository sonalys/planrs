<script lang="ts">
  import { untrack } from 'svelte'
  import PropertyValueEditor from '@/lib/components/properties/PropertyValueEditor.svelte'

  interface Props {
    initial: unknown
    readOnly?: boolean
    /**
     * Apply an emitted value late, after first handing the editor the old
     * value again under a new identity, as a save that takes a round trip
     * does.
     */
    delayed?: boolean
    onchange?: (value: unknown) => void
    ondone?: () => void
    oninvalid?: (field: HTMLElement, message: string) => void
  }

  let {
    initial,
    readOnly = false,
    delayed = false,
    onchange,
    ondone,
    oninvalid,
  }: Props = $props()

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
    onchange?.(next)
    if (!delayed) {
      value = next
      return
    }
    value = structuredClone($state.snapshot(value))
    setTimeout(() => {
      value = next
    }, 20)
  }}
/>
