<script lang="ts">
  import type { ConfirmOptions } from '@/lib/utils/confirm'

  interface Props {
    dialog: ConfirmOptions
    busy: boolean
    onclose: () => void
    onconfirm: () => void
  }

  let { dialog, busy, onclose, onconfirm }: Props = $props()

  function focusOnMount(node: HTMLElement): void {
    node.focus()
  }
</script>

<button
  type="button"
  class="modal-backdrop"
  aria-label="Cancel"
  onclick={onclose}
></button>
<div
  class="confirm-dialog"
  role="dialog"
  aria-modal="true"
  aria-labelledby="confirm-dialog-title"
>
  <h2 id="confirm-dialog-title" class="confirm-title">{dialog.title}</h2>
  <p class="confirm-message">{dialog.message}</p>
  <div class="confirm-actions">
    <button
      type="button"
      class="secondary"
      onclick={onclose}
      disabled={busy}
      use:focusOnMount
    >
      Cancel
    </button>
    <button type="button" class="danger" onclick={onconfirm} disabled={busy}>
      {busy ? 'Working…' : dialog.confirmLabel}
    </button>
  </div>
</div>
