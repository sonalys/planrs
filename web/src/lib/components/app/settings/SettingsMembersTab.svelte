<script lang="ts">
  import Chip from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import RoleManager from '@/lib/components/auth/RoleManager.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import {
    createRole,
    deleteRole,
    membersState,
    roleMemberCounts,
    setRoleLevel,
  } from '@/lib/app/workspace/members.svelte'
  import { avatarColor } from '@/lib/utils/avatar'
  import type { RoleSummary, UserSummary, WhoAmI } from '@/lib/models/types'
  import {
    hasFullName,
    memberDisplayName,
    roleLabel,
    type UserEditState,
  } from '@/lib/models/workspace/users'

  interface Props {
    session: WhoAmI | null
    networkOnline: boolean
    roleOptions: RoleSummary[]
    adminRoles: ReadonlySet<string>
    invitedRoles: ReadonlySet<string>
    managedUsers: UserSummary[]
    usersLoading: boolean
    usersError: string
    editingUser: UserEditState | null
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
    roleOptions,
    adminRoles,
    invitedRoles,
    managedUsers,
    usersLoading,
    usersError,
    editingUser,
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

  // FR-MEMBER-011: what holds each role, so the role list can say why a role
  // in use cannot be deleted.
  const memberCounts = $derived(roleMemberCounts(managedUsers))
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
                <Chip
                  tone={adminRoles.has(user.role) ? 'accent' : 'neutral'}
                  size="sm"
                  uppercase
                  class={adminRoles.has(user.role) ? 'role-badge admin' : 'role-badge'}
                >
                  {roleLabel(user.role)}
                </Chip>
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
                  disabled={isSelf || managedUsers.length <= 1}
                >
                  Remove
                </button>
              </div>
            {/if}
          </div>
          {#if editingUser && editingUser.id === user.id}
            <div class="user-edit">
              <div class="settings-form-grid">
                <label for={`${uid}-edit-username-${user.id}`}>
                  Username
                  <input
                    id={`${uid}-edit-username-${user.id}`}
                    value={editingUser.username}
                    oninput={(event) => {
                      if (editingUser) {
                        editingUser.username = event.currentTarget.value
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
                        editingUser.password = event.currentTarget.value
                      }
                    }}
                    type="password"
                    autocomplete="new-password"
                    placeholder="Leave blank to keep"
                  />
                </label>
                <label for={`${uid}-edit-role-${user.id}`}>
                  Role
                  <Select
                    id={`${uid}-edit-role-${user.id}`}
                    ariaLabel={`Role for ${user.username}`}
                    value={editingUser.role}
                    disabled={isSelf}
                    options={roleOptions.map((role) => ({
                      value: role.name,
                      label: role.name,
                    }))}
                    onchange={(value) => {
                      if (editingUser) editingUser.role = value
                    }}
                  />
                </label>
              </div>
              <div class="user-actions">
                <button
                  type="button"
                  class="small"
                  onclick={() => void onSaveUserEdit()}
                  disabled={savingUser}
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

<RoleManager
  roles={roleOptions}
  {memberCounts}
  {invitedRoles}
  online={networkOnline}
  busy={membersState.roleBusy}
  error={membersState.rolesError}
  notice={membersState.roleNotice}
  onCreate={createRole}
  onSetLevel={(role, isAdmin) => void setRoleLevel(role, isAdmin)}
  onDelete={deleteRole}
/>
