<script lang="ts">
  import type { UserId } from './ids'
  import type { UserSummary } from './types'

  interface Props {
    publicRelation: string
    users: UserSummary[]
    relations: Record<string, string>
    currentUserId?: UserId | null
    saving: boolean
    loading: boolean
    error: string
    onPublicChange: (relation: string) => void
    onUserChange: (id: UserId, relation: string) => void
    onOpenUser: (id: UserId) => void
  }

  let {
    publicRelation,
    users,
    relations,
    currentUserId = null,
    saving,
    loading,
    error,
    onPublicChange,
    onUserChange,
    onOpenUser,
  }: Props = $props()
</script>

{#if error}
  <p class="error small">{error}</p>
{/if}
<ul class="share-list">
  <li class="share-row public-share-row">
    <div class="user-identity">
      <strong>Anyone with the link</strong>
      <span class="muted small">Public access</span>
    </div>
    <select
      aria-label="Public access"
      value={publicRelation}
      disabled={saving}
      onchange={(event) => onPublicChange(event.currentTarget.value)}
    >
      <option value="">No public access</option>
      <option value="viewer">Can view</option>
      <option value="editor">Can edit</option>
      <option value="blocked">Blocked</option>
    </select>
  </li>
  {#if loading}
    <li class="share-row share-loading">
      <span class="muted small">Loading members…</span>
    </li>
  {/if}
  {#each users as user (user.id)}
    <li class="share-row">
      <div class="user-identity">
        <button
          type="button"
          class="inline-user-link user-name-link"
          onclick={() => onOpenUser(user.id)}
        >
          {user.username}
        </button>
        <span class="muted small">
          {user.role}{user.id === currentUserId ? ' · you' : ''}
        </span>
      </div>
      <select
        aria-label={`Access for ${user.username}`}
        value={relations[user.id] ?? ''}
        disabled={saving}
        onchange={(event) => onUserChange(user.id, event.currentTarget.value)}
      >
        <option value="">Inherited / no direct access</option>
        <option value="viewer">Can view</option>
        <option value="editor">Can edit</option>
        <option value="blocked">Blocked</option>
      </select>
    </li>
  {/each}
</ul>
