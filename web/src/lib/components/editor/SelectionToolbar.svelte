<script lang="ts">
  interface Props {
    countLabel: string
    folderSelection: boolean
    busy: boolean
    ondelete: () => void
    onclear: () => void
  }

  let {
    countLabel,
    folderSelection,
    busy,
    ondelete,
    onclear,
  }: Props = $props()
</script>

<div class="selection-toolbar" role="toolbar" aria-label="Selected items">
  <span class="selection-count">{countLabel}</span>
  <button class="danger" onclick={ondelete} disabled={busy}>
    {busy ? 'Working…' : folderSelection ? 'Delete' : 'Move to trash'}
  </button>
  <button class="secondary" onclick={onclear} disabled={busy}>Clear</button>
</div>
