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
    isPrivate?: boolean
    onPrivateChange?: (value: boolean) => void
    onPublicChange: (relation: string) => void
    onRoleChange: (role: 'admin' | 'member', relation: string) => void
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
    isPrivate = false,
    onPrivateChange = () => {},
    onPublicChange,
    onRoleChange,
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
  {#if shareTarget.kind === 'document'}
    <section class="share-section" aria-labelledby="share-privacy-title">
      <h3 id="share-privacy-title">Privacy</h3>
      <div class="share-row">
        <div class="user-identity">
          <strong>{isPrivate ? 'Private document' : 'Folder access'}</strong>
          <span class="muted small">
            {isPrivate
              ? 'Only you and people you share it with can open it.'
              : 'Make this document private to ignore inherited folder access.'}
          </span>
        </div>
        <label class="share-private-toggle">
          <input
            type="checkbox"
            checked={isPrivate}
            disabled={saving}
            onchange={(event) => onPrivateChange(event.currentTarget.checked)}
          />
          <span>Private</span>
        </label>
      </div>
    </section>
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
    {onRoleChange}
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
