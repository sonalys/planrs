<script lang="ts">
  import { untrack } from "svelte";
  import PropertyValueEditor from "@/lib/components/properties/PropertyValueEditor.svelte";

  interface Props {
    initial: unknown;
    readOnly?: boolean;

    delayed?: boolean;
    onchange?: (value: unknown) => void;
    ondone?: () => void;
    oninvalid?: (field: HTMLElement, message: string) => void;
  }

  let {
    initial,
    readOnly = false,
    delayed = false,
    onchange,
    ondone,
    oninvalid,
  }: Props = $props();
  let value = $state(untrack(() => initial));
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
    onchange?.(next);
    if (!delayed) {
      value = next;
      return;
    }
    value = structuredClone($state.snapshot(value));
    setTimeout(() => {
      value = next;
    }, 20);
  }}
/>
