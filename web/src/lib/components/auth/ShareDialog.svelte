<script lang="ts">
  import ShareOptions from './ShareOptions.svelte'
  import SearchPicker from '@/lib/components/common/SearchPicker.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { modalDialog } from '@/lib/components/common/modalDialog'
  import { isGroupSubject } from '@/lib/models/ids'
  import type { UserId } from '@/lib/models/ids'
  import type { UserSummary } from '@/lib/models/types'
  import type { InheritedAccess } from '@/lib/models/types'
  import { memberDisplayName, memberSearchOption } from '@/lib/models/workspace/users'

  interface ShareTarget {
    kind: 'document' | 'folder'
    id: string
    label: string
  }

  interface Props {
    shareTarget: ShareTarget
    users: UserSummary[]
    relations: Record<string, string>
    groups?: string[]
    ownerId?: UserId | null
    inherited?: InheritedAccess[]
    currentUserId?: UserId | null
    saving: boolean
    dirty: boolean
    loading: boolean
    error: string
    membersError: string
    notice: string
    onPublicChange: (relation: string) => void
    onGroupChange: (group: string, relation: string) => void
    onUserChange: (id: UserId, relation: string) => void
    onOwnerChange: (id: UserId) => void
    onOpenUser: (id: UserId) => void
    onReloadUsers: () => void
    onClose: () => void
    onSave: () => void
  }

  let {
    shareTarget,
    users,
    relations,
    groups = [],
    ownerId = null,
    inherited = [],
    currentUserId = null,
    saving,
    dirty,
    loading,
    error,
    membersError,
    notice,
    onPublicChange,
    onGroupChange,
    onUserChange,
    onOwnerChange,
    onOpenUser,
    onReloadUsers,
    onClose,
    onSave,
  }: Props = $props()

  const safeUsers = $derived(Array.isArray(users) ? users : [])

  const owner = $derived(
    safeUsers.find((user) => user.id === ownerId) ?? null,
  )
  // FR-PROFILE-060: members appear by their shown name.
  const ownerName = $derived(
    (owner ? memberDisplayName(owner) || owner.username : null) ??
      (ownerId ? `Unknown user ${ownerId.slice(0, 8)}` : 'Unassigned'),
  )
  const ownerOptions = $derived(
    safeUsers
      .filter((user) => user.id !== ownerId)
      .map(memberSearchOption),
  )

  function groupName(group: string): string {
    if (group === 'admin') return 'Admins'
    if (group === 'member') return 'Members'
    return group.charAt(0).toUpperCase() + group.slice(1)
  }

  function subjectLabel(subject: string): string {
    if (subject === '*') return 'Anyone with the link'
    if (isGroupSubject(subject)) return groupName(subject.slice('group:'.length))
    const user = safeUsers.find((entry) => entry.id === subject)
    return user
      ? memberDisplayName(user) || user.username
      : `Unknown user ${subject.slice(0, 8)}`
  }

  const inheritedRows = $derived(
    inherited
      // A direct grant on a document overrides inherited access for the same
      // subject, so that subject must not also appear as inherited.
      .filter(
        (entry) =>
          shareTarget.kind !== 'document' ||
          !Object.hasOwn(relations, entry.subject_id),
      )
      .map((entry) => ({
        key: `${entry.folder}|${entry.subject_id}`,
        label: subjectLabel(entry.subject_id),
        folder: entry.folderLabel ?? 'Unknown folder',
        access: entry.relation === 'editor'
          ? shareTarget.kind === 'folder'
            ? 'Can create and edit'
            : 'Can edit'
          : 'Can view',
      }))
      .sort(
        (left, right) =>
          left.folder.localeCompare(right.folder) ||
          left.label.localeCompare(right.label),
      ),
  )
</script>

<dialog
  class="access-dialog"
  aria-label={`Share ${shareTarget.label}`}
  use:modalDialog={onClose}
>
  <div class="access-header">
    <div>
      <h2>Share “{shareTarget.label}”</h2>
      <p class="muted small">
        {shareTarget.kind === 'folder'
          ? 'Folder access is inherited by subfolders and pages. Editors can create new pages and edit existing ones.'
          : 'Access comes from relations. Authors always keep write access.'}
      </p>
    </div>
    <button
      class="drawer-close"
      aria-label="Close share dialog"
      onclick={onClose}
    >
      <Icon name="close" size={18} />
    </button>
  </div>
  <div class="access-body">
    {#if error}
      <p class="error">{error}</p>
    {/if}
    {#if notice}
      <p class="muted small">{notice}</p>
    {/if}
    {#if shareTarget.kind === 'document'}
      <section class="access-section" aria-labelledby="access-owner-title">
        <h3 id="access-owner-title">Owner</h3>
        <div class="access-row">
          <div class="user-identity">
            <strong>{ownerName}</strong>
            <span class="muted small">
              Always can edit. Transfer ownership to another member.
            </span>
          </div>
          <div class="access-owner-picker">
            <SearchPicker
              value={null}
              options={ownerOptions}
              placeholder="Transfer owner…"
              searchPlaceholder="Search by name"
              ariaLabel="Transfer owner"
              emptyLabel="No matching people."
              disabled={saving || safeUsers.length === 0}
              onchange={(id) => onOwnerChange(id as UserId)}
            />
          </div>
        </div>
      </section>
    {/if}
    {#if inheritedRows.length > 0}
      <section class="access-section" aria-labelledby="access-inherited-title">
        <h3 id="access-inherited-title">Inherited from folders</h3>
        <ul class="access-list">
          {#each inheritedRows as row (row.key)}
            <li class="access-row">
              <div class="user-identity">
                <strong>{row.label}</strong>
                <span class="muted small">From {row.folder}</span>
              </div>
              <span class="muted small">{row.access}</span>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
    <ShareOptions
      users={safeUsers}
      {relations}
      targetKind={shareTarget.kind}
      {groups}
      {currentUserId}
      {saving}
      {loading}
      error={membersError}
      publicRelation={relations['*'] ?? ''}
      {onPublicChange}
      {onGroupChange}
      {onUserChange}
      {onOpenUser}
    />
    {#if !loading && safeUsers.length === 0}
      <div class="access-empty">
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
  </div>
  <div class="access-footer">
    <span class="muted small">
      {dirty
        ? 'Unsaved changes are discarded when you close this dialog.'
        : 'No unsaved changes.'}
    </span>
    <button class:secondary={!dirty} disabled={saving} onclick={onSave}>
      {saving ? 'Saving…' : dirty ? 'Save changes' : 'Done'}
    </button>
  </div>
</dialog>
