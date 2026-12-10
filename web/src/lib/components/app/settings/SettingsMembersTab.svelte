<script lang="ts">
  import Chip from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import GroupManager from '@/lib/components/auth/GroupManager.svelte'
  import {
    createGroup,
    deleteGroup,
    groupMemberCounts,
    membersState,
  } from '@/lib/app/workspace/members.svelte'
  import { avatarColor } from '@/lib/utils/avatar'
  import type { GroupSummary, UserSummary, WhoAmI } from '@/lib/models/types'
  import {
    ADMIN_GROUP,
    groupLabel,
    hasAdminGroup,
    hasFullName,
    isAdminGroup,
    memberDisplayName,
    sortGroups,
    type UserEditState,
  } from '@/lib/models/workspace/users'

  interface Props {
    session: WhoAmI | null
    networkOnline: boolean
    groupOptions: GroupSummary[]
    invitedGroups: ReadonlySet<string>
    managedUsers: UserSummary[]
    usersLoading: boolean
    usersError: string
    editingUser?: UserEditState | null
    savingUser: boolean
    onOpenUserProfile: (id: UserSummary['id']) => void
    onStartUserEdit: (user: UserSummary) => void
    onCancelUserEdit: () => void
    onSaveUserEdit: () => void
    onRemoveUser: (user: UserSummary) => void
  }

  let {
    session,
    networkOnline,
    groupOptions,
    invitedGroups,
    managedUsers,
    usersLoading,
    usersError,
    editingUser = $bindable<UserEditState | null>(null),
    savingUser,
    onOpenUserProfile,
    onStartUserEdit,
    onCancelUserEdit,
    onSaveUserEdit,
    onRemoveUser,
  }: Props = $props()

  const uid = $props.id()

  const settingsUsers = $derived(
    managedUsers.toSorted((left, right) => {
      const leftSelf = left.id === session?.user_id
      const rightSelf = right.id === session?.user_id
      if (leftSelf !== rightSelf) return leftSelf ? -1 : 1
      return left.username.localeCompare(right.username)
    }),
  )

  // FR-MEMBER-011: how many loaded members belong to each group.
  const memberCounts = $derived(groupMemberCounts(managedUsers))
  const adminCount = $derived(memberCounts.get(ADMIN_GROUP) ?? 0)

  function toggleEditingGroup(groupName: string, checked: boolean): void {
    if (!editingUser) return
    const next = checked
      ? sortGroups([...editingUser.groups, groupName])
      : editingUser.groups.filter((entry) => entry !== groupName)
    editingUser = { ...editingUser, groups: next }
  }
</script>

<section class="card settings-card settings-members">
  <div class="settings-card-head">
    <h3>
      Members
      <Chip size="sm" tabular>{managedUsers.length}</Chip>
    </h3>
    {#if usersLoading}
      <span class="muted small">Loading…</span>
    {/if}
  </div>
  {#if usersError}
    <p class="error small">{usersError}</p>
  {/if}
  {#if !usersLoading && managedUsers.length === 0}
    <p class="settings-empty">No members yet.</p>
  {:else}
    <ul class="user-list">
      {#each settingsUsers as user (user.id)}
        {@const isSelf = user.id === session?.user_id}
        {@const userGroups = sortGroups(user.groups)}
        {@const isLastAdmin = hasAdminGroup(user.groups) && adminCount <= 1}
        <li class="user-row" class:editing={editingUser?.id === user.id}>
          <div class="user-main">
            <span
              class="user-avatar"
              style={`--avatar-color: ${avatarColor(user.id)}`}
              aria-hidden="true"
            >
              <MemberAvatar
                name={memberDisplayName(user)}
                avatarUrl={user.avatar_url}
              />
            </span>
            <div class="user-identity">
              <div class="user-name-line">
                <button
                  type="button"
                  class="inline-user-link user-name-link"
                  onclick={() => onOpenUserProfile(user.id)}
                >
                  {memberDisplayName(user)}
                </button>
                {#if isSelf}
                  <Chip size="sm" uppercase>You</Chip>
                {/if}
                {#each userGroups as group (group)}
                  <Chip
                    tone={isAdminGroup(group) ? 'accent' : 'neutral'}
                    size="sm"
                    uppercase
                    class={isAdminGroup(group) ? 'group-badge admin' : 'group-badge'}
                  >
                    {groupLabel(group)}
                  </Chip>
                {/each}
              </div>
              {#if hasFullName(user)}
                <span class="muted small">@{user.username}</span>
              {/if}
            </div>
            {#if editingUser?.id !== user.id}
              <div class="user-actions">
                <button
                  type="button"
                  class="secondary small button-with-icon"
                  onclick={() => onStartUserEdit(user)}
                >
                  <Icon name="pencil" />
                  Edit
                </button>
                <button
                  type="button"
                  class="secondary small danger-text"
                  onclick={() => onRemoveUser(user)}
                  disabled={isSelf || managedUsers.length <= 1 || isLastAdmin}
                >
                  Remove
                </button>
              </div>
            {/if}
          </div>
          {#if editingUser && editingUser.id === user.id}
            {@const adminLocked =
              (isSelf || isLastAdmin) &&
              editingUser.groups.includes(ADMIN_GROUP)}
            <div class="user-edit">
              <div class="settings-form-grid">
                <label for={`${uid}-edit-username-${user.id}`}>
                  Username
                  <input
                    id={`${uid}-edit-username-${user.id}`}
                    value={editingUser.username}
                    oninput={(event) => {
                      if (editingUser) {
                        editingUser = {
                          ...editingUser,
                          username: event.currentTarget.value,
                        }
                      }
                    }}
                  />
                </label>
                <label for={`${uid}-edit-password-${user.id}`}>
                  New password
                  <input
                    id={`${uid}-edit-password-${user.id}`}
                    value={editingUser.password}
                    oninput={(event) => {
                      if (editingUser) {
                        editingUser = {
                          ...editingUser,
                          password: event.currentTarget.value,
                        }
                      }
                    }}
                    type="password"
                    autocomplete="new-password"
                    placeholder="Leave blank to keep"
                  />
                </label>
              </div>
              <fieldset class="group-picker">
                <legend>Groups</legend>
                <div class="group-picker-options">
                  {#each groupOptions as group (group.name)}
                    {@const checkboxId = `${uid}-edit-group-${user.id}-${group.name}`}
                    {@const checked = editingUser.groups.includes(group.name)}
                    {@const lockGroup =
                      group.name === ADMIN_GROUP && adminLocked}
                    <div class="group-picker-option">
                      <input
                        id={checkboxId}
                        type="checkbox"
                        {checked}
                        disabled={savingUser || lockGroup}
                        onchange={(event) =>
                          toggleEditingGroup(
                            group.name,
                            event.currentTarget.checked,
                          )}
                      />
                      <label for={checkboxId}>{group.name}</label>
                    </div>
                  {/each}
                </div>
                {#if adminLocked}
                  <p class="muted small">
                    {isSelf
                      ? 'You cannot remove yourself from the admin group.'
                      : 'At least one administrator must remain in the admin group.'}
                  </p>
                {/if}
              </fieldset>
              <div class="user-actions">
                <button
                  type="button"
                  class="small"
                  onclick={() => void onSaveUserEdit()}
                  disabled={savingUser || editingUser.groups.length === 0}
                >
                  {savingUser ? 'Saving…' : 'Save changes'}
                </button>
                <button
                  type="button"
                  class="secondary small"
                  onclick={onCancelUserEdit}
                >
                  Cancel
                </button>
              </div>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</section>

<GroupManager
  groups={groupOptions}
  {memberCounts}
  {invitedGroups}
  online={networkOnline}
  busy={membersState.groupBusy}
  error={membersState.groupsError}
  notice={membersState.groupNotice}
  onCreate={createGroup}
  onDelete={deleteGroup}
/>
