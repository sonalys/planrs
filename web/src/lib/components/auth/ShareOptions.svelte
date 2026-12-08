<script lang="ts">
  import Select from '@/lib/components/forms/Select.svelte'
  import SearchPicker from '@/lib/components/common/SearchPicker.svelte'
  import { isRoleSubject, roleSubject, tryUserId } from '@/lib/models/ids'
  import type { UserId } from '@/lib/models/ids'
  import type { UserSummary } from '@/lib/models/types'
  import {
    hasFullName,
    memberDisplayName,
    memberSearchOption,
  } from '@/lib/models/workspace/users'

  const PUBLIC_OPTIONS = [
    { value: '', label: 'Restricted' },
    { value: 'viewer', label: 'Anyone with link can view' },
  ]

  const FOLDER_PUBLIC_OPTIONS = [
    { value: '', label: 'Restricted' },
    { value: 'viewer', label: 'Anyone with link can view' },
  ]

  const ROLE_OPTIONS = [
    { value: '', label: 'No role access' },
    { value: 'viewer', label: 'Can view' },
    { value: 'editor', label: 'Can edit' },
  ]

  const FOLDER_ROLE_OPTIONS = [
    { value: '', label: 'No role access' },
    { value: 'viewer', label: 'Can view' },
    { value: 'editor', label: 'Can create and edit' },
  ]

  const USER_OPTIONS = [
    { value: '', label: 'Remove access' },
    { value: 'viewer', label: 'Can view' },
    { value: 'editor', label: 'Can edit' },
  ]

  const FOLDER_USER_OPTIONS = [
    { value: '', label: 'Remove access' },
    { value: 'viewer', label: 'Can view' },
    { value: 'editor', label: 'Can create and edit' },
  ]

  const NEW_USER_OPTIONS = [
    { value: 'viewer', label: 'Can view' },
    { value: 'editor', label: 'Can edit' },
  ]

  const FOLDER_NEW_USER_OPTIONS = [
    { value: 'viewer', label: 'Can view' },
    { value: 'editor', label: 'Can create and edit' },
  ]

  interface Props {
    publicRelation: string
    users: UserSummary[]
    relations: Record<string, string>
    targetKind?: 'document' | 'folder'
    roles?: string[]
    currentUserId?: UserId | null
    saving: boolean
    loading: boolean
    error: string
    onPublicChange: (relation: string) => void
    onRoleChange: (role: string, relation: string) => void
    onUserChange: (id: UserId, relation: string) => void
    onOpenUser: (id: UserId) => void
  }

  let {
    publicRelation,
    users,
    relations,
    targetKind = 'document',
    roles = [],
    currentUserId = null,
    saving,
    loading,
    error,
    onPublicChange,
    onRoleChange,
    onUserChange,
    onOpenUser,
  }: Props = $props()

  const publicOptions = $derived(
    targetKind === 'folder' ? FOLDER_PUBLIC_OPTIONS : PUBLIC_OPTIONS,
  )
  // A legacy public editor grant is read-only now, so the dialog shows it as
  // viewer instead of offering an option the server rejects.
  const publicValue = $derived(
    publicRelation === 'editor' ? 'viewer' : publicRelation,
  )
  const roleOptions = $derived(
    targetKind === 'folder' ? FOLDER_ROLE_OPTIONS : ROLE_OPTIONS,
  )
  const userOptions = $derived(
    targetKind === 'folder' ? FOLDER_USER_OPTIONS : USER_OPTIONS,
  )
  const newUserOptions = $derived(
    targetKind === 'folder' ? FOLDER_NEW_USER_OPTIONS : NEW_USER_OPTIONS,
  )

  let newRole = $state('viewer')
  let newRoleGrant = $state('viewer')

  const usersById = $derived(
    new Map(users.map((user) => [user.id, user] as const)),
  )

  interface DirectGrant {
    id: UserId
    relation: string
    /** The member's shown name (FR-PROFILE-060). */
    name: string
    /** The username beside a full name, the role, and whether it is you. */
    detail: string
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
        const isCurrent = id === currentUserId
        const handle = user && hasFullName(user) ? `@${user.username.trim()}` : ''
        return [
          {
            id,
            relation,
            name: user
              ? memberDisplayName(user) || user.username
              : `Unknown user ${id.slice(0, 8)}`,
            detail: [handle, user?.role ?? '', isCurrent ? 'you' : '']
              .filter((part) => part.trim() !== '')
              .join(' · '),
            isCurrent,
          },
        ]
      })
      .sort((left, right) => {
        if (left.isCurrent !== right.isCurrent) return left.isCurrent ? -1 : 1
        return left.name.localeCompare(right.name)
      }),
  )

  const grantedIds = $derived(new Set(grants.map((grant) => grant.id)))

  const peopleOptions = $derived(
    users
      .filter((user) => !grantedIds.has(user.id))
      .map(memberSearchOption)
      .sort((left, right) => left.title.localeCompare(right.title)),
  )

  const roleList = $derived.by(() => {
    const available =
      roles.length > 0
        ? roles
        : users.map((user) => user.role).filter((role) => role.trim() !== '')
    return [...new Set(available)].sort((left, right) => {
      if (left === right) return 0
      if (left === 'admin') return -1
      if (right === 'admin') return 1
      return left.localeCompare(right)
    })
  })

  const roleGrants = $derived(
    Object.entries(relations)
      .filter(([subject]) => isRoleSubject(subject))
      .map(([subject, relation]) => ({
        subject,
        role: subject.slice('role:'.length),
        relation,
      }))
      .sort((left, right) => roleLabel(left.role).localeCompare(roleLabel(right.role))),
  )

  const availableRoleOptions = $derived(
    roleList
      .filter((role) => !(roleSubject(role) in relations))
      .map((role) => ({
        id: role,
        title: roleLabel(role),
        description: `Everyone with the ${role} role`,
      })),
  )

  function roleLabel(role: string): string {
    if (role === 'admin') return 'Admins'
    if (role === 'member') return 'Members'
    return role.charAt(0).toUpperCase() + role.slice(1)
  }

  const publicTitle = $derived(
    publicValue === '' ? 'Restricted' : 'Anyone with the link',
  )

  const publicHint = $derived(
    publicValue === ''
      ? 'Only people with direct or folder access can open this'
      : 'Anyone with the link can read; public links are read-only',
  )
</script>

{#if error}
  <p class="error small">{error}</p>
{/if}

<section class="access-section" aria-labelledby="access-general-title">
  <h3 id="access-general-title">General access</h3>
  <div class="access-row">
    <div class="user-identity">
      <strong>{publicTitle}</strong>
      <span class="muted small">{publicHint}</span>
    </div>
    <Select
      ariaLabel="General access"
      value={publicValue}
      options={publicOptions}
      disabled={saving}
      onchange={onPublicChange}
    />
  </div>
</section>

<section class="access-section" aria-labelledby="access-roles-title">
  <h3 id="access-roles-title">Role access</h3>
  {#if roleGrants.length === 0}
    <p class="muted small access-hint">
      No roles have direct access yet. Add one below.
    </p>
  {:else}
    <ul class="access-list">
      {#each roleGrants as grant (grant.subject)}
        <li class="access-row">
          <div class="user-identity">
            <strong>{roleLabel(grant.role)}</strong>
            <span class="muted small">
              Everyone with the {grant.role} role
            </span>
          </div>
          <Select
            ariaLabel={`Access for ${grant.role}`}
            value={grant.relation}
            options={roleOptions}
            disabled={saving}
            onchange={(value) => onRoleChange(grant.role, value)}
          />
        </li>
      {/each}
    </ul>
  {/if}
</section>

<section class="access-section" aria-labelledby="access-add-role-title">
  <h3 id="access-add-role-title">Add role access</h3>
  <div class="access-add-controls">
    <SearchPicker
      value={null}
      options={availableRoleOptions}
      placeholder="Add a role…"
      searchPlaceholder="Search roles"
      ariaLabel="Add role"
      emptyLabel="No roles available."
      disabled={saving}
      onchange={(role) => onRoleChange(role, newRoleGrant)}
    />
    <Select
      ariaLabel="Access for new role"
      value={newRoleGrant}
      options={newUserOptions}
      disabled={saving}
      onchange={(value) => (newRoleGrant = value)}
    />
  </div>
</section>

<section class="access-section" aria-labelledby="access-people-title">
  <h3 id="access-people-title">People with direct access</h3>
  {#if grants.length === 0}
    <p class="muted small access-hint">
      No one has direct access yet. Search below to add someone.
    </p>
  {:else}
    <ul class="access-list">
      {#each grants as grant (grant.id)}
        <li class="access-row">
          <div class="user-identity">
            <button
              type="button"
              class="inline-user-link user-name-link"
              onclick={() => onOpenUser(grant.id)}
            >
              {grant.name}
            </button>
            <span class="muted small">{grant.detail}</span>
          </div>
          <Select
            ariaLabel={`Role for ${grant.name}`}
            value={grant.relation}
            options={userOptions}
            disabled={saving}
            onchange={(value) => onUserChange(grant.id, value)}
          />
        </li>
      {/each}
    </ul>
  {/if}
</section>

<section class="access-section" aria-labelledby="access-add-title">
  <h3 id="access-add-title">Add people</h3>
  <div class="access-add-controls">
    <SearchPicker
      value={null}
      options={peopleOptions}
      placeholder="Add a person…"
      searchPlaceholder="Search by name"
      ariaLabel="Search people"
      emptyLabel="No matching people."
      disabled={saving}
      onchange={(id) => onUserChange(id as UserId, newRole)}
    />
    <Select
      ariaLabel="Role for new people"
      value={newRole}
      options={newUserOptions}
      disabled={saving}
      onchange={(value) => (newRole = value)}
    />
  </div>
  {#if loading}
    <p class="muted small access-hint">Loading members…</p>
  {/if}
</section>
