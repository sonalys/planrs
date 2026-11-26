<script lang="ts">
  import ShareOptions from './ShareOptions.svelte'
  import type { UserId } from './ids'
  import type { UserSummary } from './types'

  interface ShareTarget {
    kind: 'document' | 'folder'
    id: string
    label: string
  }

  interface Props {
    shareTarget: ShareTarget
    users: UserSummary[]
    relations: Record<string, string>
    currentUserId?: UserId | null
    saving: boolean
    dirty: boolean
    loading: boolean
    error: string
    membersError: string
    notice: string
    onPublicChange: (relation: string) => void
    onUserChange: (id: UserId, relation: string) => void
    onOpenUser: (id: UserId) => void
    onReloadUsers: () => void
    onClose: () => void
    onSave: () => void
  }

  let {
    shareTarget,
    users,
    relations,
    currentUserId = null,
    saving,
    dirty,
    loading,
    error,
    membersError,
    notice,
    onPublicChange,
    onUserChange,
    onOpenUser,
    onReloadUsers,
    onClose,
    onSave,
  }: Props = $props()
</script>

<button
  type="button"
  class="modal-backdrop"
  aria-label="Close sharing"
  onclick={onClose}
></button>
<div
  class="share-dialog"
  role="dialog"
  aria-modal="true"
  aria-label={`Share ${shareTarget.label}`}
>
  <div class="share-header">
    <div>
      <h2>Share “{shareTarget.label}”</h2>
      <p class="muted small">
        {shareTarget.kind === 'folder'
          ? 'Folder access is inherited by subfolders and pages. Blocked entries stop inheritance.'
          : 'Document access overrides inherited folder access.'}
      </p>
    </div>
    <button
      class="drawer-close"
      aria-label="Close share dialog"
      onclick={onClose}
    >
      ×
    </button>
  </div>
  {#if error}
    <p class="error">{error}</p>
  {/if}
  {#if notice}
    <p class="muted small">{notice}</p>
  {/if}
  <ShareOptions
    {users}
    {relations}
    {currentUserId}
    {saving}
    {loading}
    error={membersError}
    publicRelation={relations['*'] ?? ''}
    {onPublicChange}
    {onUserChange}
    {onOpenUser}
  />
  {#if !loading && users.length === 0}
    <div class="share-empty">
      <span class="muted small">No members loaded.</span>
      <button
        type="button"
        class="secondary small"
        disabled={saving}
        onclick={onReloadUsers}
      >
        Reload members
      </button>
    </div>
  {/if}
  <div class="share-footer">
    <span class="muted small">
      Unsaved changes are discarded when you close this dialog.
    </span>
    <button class="secondary" disabled={saving} onclick={onSave}>
      {saving ? 'Saving…' : dirty ? 'Save changes' : 'Done'}
    </button>
  </div>
</div>
