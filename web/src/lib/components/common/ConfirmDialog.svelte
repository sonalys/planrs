<script lang="ts">
  import type { ConfirmOptions } from '@/lib/utils/confirm'
  import { modalDialog } from './modalDialog'

  interface Props {
    dialog: ConfirmOptions
    busy: boolean
    onclose: () => void
    onconfirm: () => void
  }

  let { dialog, busy, onclose, onconfirm }: Props = $props()
</script>

<!-- Cancel is the first control, so the modal focuses the safe action. -->
<dialog
  class="confirm-dialog"
  aria-labelledby="confirm-dialog-title"
  use:modalDialog={onclose}
>
  <h2 id="confirm-dialog-title" class="confirm-title">{dialog.title}</h2>
  <p class="confirm-message">{dialog.message}</p>
  <div class="confirm-actions">
    <button
      type="button"
      class="secondary"
      onclick={onclose}
      disabled={busy}
    >
      Cancel
    </button>
    <button type="button" class="danger" onclick={onconfirm} disabled={busy}>
      {busy ? 'Working…' : dialog.confirmLabel}
    </button>
  </div>
</dialog>
