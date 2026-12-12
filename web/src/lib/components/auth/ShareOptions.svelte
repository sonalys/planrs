<script lang="ts">
  import Select from '@/lib/components/forms/Select.svelte'
  import SearchPicker from '@/lib/components/common/SearchPicker.svelte'
  import {
    groupSubject,
    isGroupSubject,
    isInheritSubject,
    tryUserId,
  } from '@/lib/models/ids'
  import type { UserId } from '@/lib/models/ids'
  import type { InheritedAccess, UserSummary } from '@/lib/models/types'
  import {
    hasFullName,
    memberDisplayName,
    memberSearchOption,
    sortGroups,
  } from '@/lib/models/workspace/users'

  const PUBLIC_OPTIONS = [
    { value: '', label: 'Restricted' },
    { value: 'viewer', label: 'Anyone with link can view' },
  ]

  const INHERITED_PUBLIC_OPTIONS = [
    { value: '', label: 'Inherited (Can view)' },
    { value: 'none', label: 'Restricted' },
  ]

  const GROUP_OPTIONS = [
    { value: '', label: 'Remove access' },
    { value: 'viewer', label: 'Can view' },
    { value: 'editor', label: 'Can edit' },
    { value: 'none', label: 'No access' },
  ]

  const FOLDER_GROUP_OPTIONS = [
    { value: '', label: 'Remove access' },
    { value: 'viewer', label: 'Can view' },
    { value: 'editor', label: 'Can create and edit' },
    { value: 'none', label: 'No access' },
  ]

  const USER_OPTIONS = [
    { value: '', label: 'Remove access' },
    { value: 'viewer', label: 'Can view' },
    { value: 'editor', label: 'Can edit' },
    { value: 'none', label: 'No access' },
  ]

  const FOLDER_USER_OPTIONS = [
    { value: '', label: 'Remove access' },
    { value: 'viewer', label: 'Can view' },
    { value: 'editor', label: 'Can create and edit' },
    { value: 'none', label: 'No access' },
  ]

  const NEW_USER_OPTIONS = [
    { value: 'viewer', label: 'Can view' },
    { value: 'editor', label: 'Can edit' },
    { value: 'none', label: 'No access' },
  ]

  const FOLDER_NEW_USER_OPTIONS = [
    { value: 'viewer', label: 'Can view' },
    { value: 'editor', label: 'Can create and edit' },
    { value: 'none', label: 'No access' },
  ]

  const EMPTY_SET: ReadonlySet<string> = new Set()

  interface Props {
    publicRelation: string
    users: UserSummary[]
    relations: Record<string, string>
    targetKind?: 'document' | 'folder'
    groups?: string[]
    ownerId?: UserId | null
    inheritedDisabled?: boolean
    inheritedPublic?: InheritedAccess | null
    inheritedSubjects?: ReadonlySet<string>
    currentUserId?: UserId | null
    saving: boolean
    loading: boolean
    error: string
    onPublicChange: (relation: string) => void
    onGroupChange: (group: string, relation: string) => void
    onUserChange: (id: UserId, relation: string) => void
    onOpenUser: (id: UserId) => void
  }

  let {
    publicRelation,
    users,
    relations,
    targetKind = 'document',
    groups = [],
    ownerId = null,
    inheritedDisabled = false,
    inheritedPublic = null,
    inheritedSubjects = EMPTY_SET,
    currentUserId = null,
    saving,
    loading,
    error,
    onPublicChange,
    onGroupChange,
    onUserChange,
    onOpenUser,
  }: Props = $props()

  // A legacy public editor grant is read-only now, so the dialog shows it as
  // viewer instead of offering an option the server rejects. When there is no
  // inherited public link, a redundant direct `none` displays as Restricted.
  const publicValue = $derived(
    publicRelation === 'editor'
      ? 'viewer'
      : !inheritedPublic && publicRelation === 'none'
        ? ''
        : publicRelation,
  )
  const publicOptions = $derived(
    inheritedPublic
      ? publicValue === 'viewer'
        ? [
            ...INHERITED_PUBLIC_OPTIONS,
            { value: 'viewer', label: 'Anyone with link can view' },
          ]
        : INHERITED_PUBLIC_OPTIONS
      : PUBLIC_OPTIONS,
  )
  const groupOptions = $derived(
    targetKind === 'folder' ? FOLDER_GROUP_OPTIONS : GROUP_OPTIONS,
  )
  const userOptions = $derived(
    targetKind === 'folder' ? FOLDER_USER_OPTIONS : USER_OPTIONS,
  )
  const newUserOptions = $derived(
    targetKind === 'folder' ? FOLDER_NEW_USER_OPTIONS : NEW_USER_OPTIONS,
  )

  let newAccess = $state('viewer')
  let newGroupGrant = $state('viewer')

  const usersById = $derived(
    new Map(users.map((user) => [user.id, user] as const)),
  )

  interface DirectGrant {
    id: UserId
    relation: string
    /** The member's shown name (FR-PROFILE-060). */
    name: string
    /** The username beside a full name, their groups, and whether it is you. */
    detail: string
    isCurrent: boolean
  }

  // Iterate the relations rather than the member list: a grant stays visible
  // even when the cached member list is stale or a user was renamed elsewhere.
  // Subjects edited in place inside Inherited from folders are omitted here so
  // rows never duplicate (`FR-SHARE-024`).
  const grants = $derived(
    Object.entries(relations)
      .filter(
        ([subject]) =>
          subject !== '*' &&
          !isInheritSubject(subject) &&
          !isGroupSubject(subject) &&
          subject !== ownerId &&
          !inheritedSubjects.has(subject),
      )
      .flatMap(([subject, relation]): DirectGrant[] => {
        const id = tryUserId(subject)
        if (!id) return []
        const user = usersById.get(id)
        const isCurrent = id === currentUserId
        const handle = user && hasFullName(user) ? `@${user.username.trim()}` : ''
        const userGroups = sortGroups(user?.groups ?? []).join(', ')
        return [
          {
            id,
            relation,
            name: user
              ? memberDisplayName(user) || user.username
              : `Unknown user ${id.slice(0, 8)}`,
            detail: [handle, userGroups, isCurrent ? 'you' : '']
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
      .filter(
        (user) =>
          user.id !== ownerId &&
          !grantedIds.has(user.id) &&
          !inheritedSubjects.has(user.id),
      )
      .map(memberSearchOption)
      .sort((left, right) => left.title.localeCompare(right.title)),
  )

  const groupList = $derived.by(() => {
    const available =
      groups.length > 0
        ? groups
        : users.flatMap((user) => user.groups ?? [])
    return sortGroups(available)
  })

  const groupGrants = $derived(
    Object.entries(relations)
      .filter(
        ([subject]) =>
          isGroupSubject(subject) && !inheritedSubjects.has(subject),
      )
      .map(([subject, relation]) => ({
        subject,
        group: subject.slice('group:'.length),
        relation,
      }))
      .sort((left, right) =>
        groupTitle(left.group).localeCompare(groupTitle(right.group)),
      ),
  )

  const availableGroupOptions = $derived(
    groupList
      .filter((group) => {
        const subject = groupSubject(group)
        return !(subject in relations) && !inheritedSubjects.has(subject)
      })
      .map((group) => ({
        id: group,
        title: groupTitle(group),
        description: `Everyone in the ${group} group`,
      })),
  )

  function groupTitle(group: string): string {
    if (group === 'admin') return 'Admins'
    if (group === 'member') return 'Members'
    return group.charAt(0).toUpperCase() + group.slice(1)
  }

  const publicTitle = $derived(
    inheritedPublic
      ? publicValue === 'none'
        ? 'Restricted'
        : 'Anyone with the link'
      : publicValue === ''
        ? 'Restricted'
        : 'Anyone with the link',
  )

  const publicHint = $derived(
    inheritedPublic
      ? publicValue === 'none'
        ? `Blocked for this ${targetKind === 'folder' ? 'folder' : 'page'} (overrides ${inheritedPublic.folderLabel ?? 'Unknown folder'})`
        : publicValue === ''
          ? `Inherited from ${inheritedPublic.folderLabel ?? 'Unknown folder'}; public links are read-only`
          : 'Anyone with the link can read; public links are read-only'
      : publicValue === ''
        ? inheritedDisabled
          ? 'Only direct access grants apply while private'
          : 'Only people with direct or folder access can open this'
        : 'Anyone with the link can read; public links are read-only',
  )
</script>

{#if error}
  <p class="error small" role="alert">{error}</p>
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

<section class="access-section" aria-labelledby="access-groups-title">
  <h3 id="access-groups-title">Group access</h3>
  {#if groupGrants.length === 0}
    <p class="muted small access-hint">
      No groups have direct access yet. Add one below.
    </p>
  {:else}
    <ul class="access-list">
      {#each groupGrants as grant (grant.subject)}
        <li class="access-row">
          <div class="user-identity">
            <strong>{groupTitle(grant.group)}</strong>
            <span class="muted small">
              Everyone in the {grant.group} group
            </span>
          </div>
          <Select
            ariaLabel={`Access for ${grant.group}`}
            value={grant.relation}
            options={groupOptions}
            disabled={saving}
            onchange={(value) => onGroupChange(grant.group, value)}
          />
        </li>
      {/each}
    </ul>
  {/if}
</section>

<section class="access-section" aria-labelledby="access-add-group-title">
  <h3 id="access-add-group-title">Add group access</h3>
  <div class="access-add-controls">
    <SearchPicker
      value={null}
      options={availableGroupOptions}
      placeholder="Add a group…"
      searchPlaceholder="Search groups"
      ariaLabel="Add group"
      emptyLabel="No groups available."
      disabled={saving}
      onchange={(group) => onGroupChange(group, newGroupGrant)}
    />
    <Select
      ariaLabel="Access for new group"
      value={newGroupGrant}
      options={newUserOptions}
      disabled={saving}
      onchange={(value) => (newGroupGrant = value)}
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
            ariaLabel={`Access for ${grant.name}`}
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
      onchange={(id) => onUserChange(id as UserId, newAccess)}
    />
    <Select
      ariaLabel="Access for new people"
      value={newAccess}
      options={newUserOptions}
      disabled={saving}
      onchange={(value) => (newAccess = value)}
    />
  </div>
  {#if loading}
    <p class="muted small access-hint">Loading members…</p>
  {/if}
</section>
