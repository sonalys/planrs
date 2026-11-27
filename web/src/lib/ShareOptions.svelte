<script lang="ts">
  import { isRoleSubject, roleSubject, tryUserId } from './ids'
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
    onRoleChange: (role: 'admin' | 'member', relation: string) => void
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
    onRoleChange,
    onUserChange,
    onOpenUser,
  }: Props = $props()

  let query = $state('')
  let newRole = $state('viewer')

  const usersById = $derived(
    new Map(users.map((user) => [user.id, user] as const)),
  )

  interface DirectGrant {
    id: UserId
    relation: string
    username: string
    workspaceRole: string
    isCurrent: boolean
  }

  // Iterate the relations rather than the member list: a grant stays visible
  // even when the cached member list is stale or a user was renamed elsewhere.
  const grants = $derived(
    Object.entries(relations)
      .filter(([subject]) => subject !== '*' && !isRoleSubject(subject))
      .flatMap(([subject, relation]): DirectGrant[] => {
        const id = tryUserId(subject)
        if (!id) return []
        const user = usersById.get(id)
        return [
          {
            id,
            relation,
            username: user?.username ?? `Unknown user ${id.slice(0, 8)}`,
            workspaceRole: user?.role ?? '',
            isCurrent: id === currentUserId,
          },
        ]
      })
      .sort((left, right) => {
        if (left.isCurrent !== right.isCurrent) return left.isCurrent ? -1 : 1
        return left.username.localeCompare(right.username)
      }),
  )

  const grantedIds = $derived(new Set(grants.map((grant) => grant.id)))

  const results = $derived.by(() => {
    const term = query.trim().toLowerCase()
    if (term === '') return []
    return users
      .filter((user) => !grantedIds.has(user.id))
      .filter((user) => user.username.toLowerCase().includes(term))
      .sort((left, right) => left.username.localeCompare(right.username))
      .slice(0, 6)
  })

  const memberRole = $derived(relations[roleSubject('member')] ?? '')

  const publicTitle = $derived(
    publicRelation === ''
      ? 'Restricted'
      : publicRelation === 'blocked'
        ? 'Blocked'
        : 'Anyone with the link',
  )

  const publicHint = $derived(
    publicRelation === ''
      ? 'Only people with direct access can open this'
      : publicRelation === 'blocked'
        ? 'Link access is denied'
        : 'Public link access',
  )

  function addUser(user: UserSummary): void {
    onUserChange(user.id, newRole)
    query = ''
  }
</script>

{#if error}
  <p class="error small">{error}</p>
{/if}

<section class="share-section" aria-labelledby="share-general-title">
  <h3 id="share-general-title">General access</h3>
  <div class="share-row">
    <div class="user-identity">
      <strong>{publicTitle}</strong>
      <span class="muted small">{publicHint}</span>
    </div>
    <select
      aria-label="General access"
      value={publicRelation}
      disabled={saving}
      onchange={(event) => onPublicChange(event.currentTarget.value)}
    >
      <option value="">Restricted</option>
      <option value="viewer">Anyone with link can view</option>
      <option value="editor">Anyone with link can edit</option>
      <option value="blocked">Blocked</option>
    </select>
  </div>
</section>

<section class="share-section" aria-labelledby="share-roles-title">
  <h3 id="share-roles-title">Role permissions</h3>
  <ul class="share-list">
    <li class="share-row">
      <div class="user-identity">
        <strong>Admins</strong>
        <span class="muted small">Always have full access</span>
      </div>
      <span class="share-role-fixed">Full access</span>
    </li>
    <li class="share-row">
      <div class="user-identity">
        <strong>Members</strong>
        <span class="muted small">Everyone with the member role</span>
      </div>
      <select
        aria-label="Access for members"
        value={memberRole}
        disabled={saving}
        onchange={(event) =>
          onRoleChange('member', event.currentTarget.value)}
      >
        <option value="">No role access</option>
        <option value="viewer">Can view</option>
        <option value="editor">Can edit</option>
        <option value="blocked">Blocked</option>
      </select>
    </li>
  </ul>
</section>

<section class="share-section" aria-labelledby="share-people-title">
  <h3 id="share-people-title">People with direct access</h3>
  {#if grants.length === 0}
    <p class="muted small share-hint">
      No one has direct access yet. Search below to add someone.
    </p>
  {:else}
    <ul class="share-list">
      {#each grants as grant (grant.id)}
        <li class="share-row">
          <div class="user-identity">
            <button
              type="button"
              class="inline-user-link user-name-link"
              onclick={() => onOpenUser(grant.id)}
            >
              {grant.username}
            </button>
            <span class="muted small">
              {grant.workspaceRole}{grant.isCurrent ? ' · you' : ''}
            </span>
          </div>
          <select
            aria-label={`Role for ${grant.username}`}
            value={grant.relation}
            disabled={saving}
            onchange={(event) =>
              onUserChange(grant.id, event.currentTarget.value)}
          >
            <option value="">Remove access</option>
            <option value="viewer">Can view</option>
            <option value="editor">Can edit</option>
            <option value="blocked">Blocked</option>
          </select>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<section class="share-section" aria-labelledby="share-add-title">
  <h3 id="share-add-title">Add people</h3>
  <div class="share-add-controls">
    <input
      class="share-search"
      type="search"
      aria-label="Search people"
      placeholder="Search by name"
      autocomplete="off"
      bind:value={query}
      disabled={saving}
    />
    <select
      aria-label="Role for new people"
      bind:value={newRole}
      disabled={saving}
    >
      <option value="viewer">Can view</option>
      <option value="editor">Can edit</option>
      <option value="blocked">Blocked</option>
    </select>
  </div>
  {#if loading}
    <p class="muted small share-hint">Loading members…</p>
  {/if}
  {#if query.trim() !== ''}
    {#if results.length === 0}
      <p class="muted small share-hint">No matching people.</p>
    {:else}
      <ul class="share-search-results">
        {#each results as user (user.id)}
          <li>
            <button
              type="button"
              class="share-search-result"
              onclick={() => addUser(user)}
            >
              <span>{user.username}</span>
              <span class="muted small">{user.role}</span>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</section>
