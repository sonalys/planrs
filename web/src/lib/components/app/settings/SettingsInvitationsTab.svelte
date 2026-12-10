<script lang="ts">
  import Chip from '@/lib/components/common/Chip.svelte'
  import InvitationRow from '@/lib/components/auth/InvitationRow.svelte'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { formatTime } from '@/lib/utils/format'
  import type {
    CreatedInvitation,
    GroupSummary,
    InvitationSummary,
  } from '@/lib/models/types'
  import {
    formatGroupList,
    invitationStatus,
    MEMBER_GROUP,
    sortGroups,
  } from '@/lib/models/workspace/users'

  interface Props {
    groupOptions: GroupSummary[]
    inviteGroupsDraft?: string[]
    inviteUsernameDraft?: string
    pinInviteUsername?: boolean
    creatingInvitation: boolean
    createdInvitation: CreatedInvitation | null
    createdInvitationLink: string
    invitationsError: string
    invitationNotice: string
    invitations: InvitationSummary[]
    activeInvitations: InvitationSummary[]
    invitationsLoading: boolean
    archivingInvitationId: string | null
    onCreateInvitation: () => void
    onCopyCreatedInvitation: () => void
    onCancelInvitation: (invitation: InvitationSummary) => void
    onArchiveInvitation: (invitation: InvitationSummary) => void
  }

  let {
    groupOptions,
    inviteGroupsDraft = $bindable([MEMBER_GROUP]),
    inviteUsernameDraft = $bindable(''),
    pinInviteUsername = $bindable(false),
    creatingInvitation,
    createdInvitation,
    createdInvitationLink,
    invitationsError,
    invitationNotice,
    invitations,
    activeInvitations,
    invitationsLoading,
    archivingInvitationId,
    onCreateInvitation,
    onCopyCreatedInvitation,
    onCancelInvitation,
    onArchiveInvitation,
  }: Props = $props()

  const uid = $props.id()

  // FR-OIDC-061: with password sign-in disabled, people join through single
  // sign-on and invitations cannot be accepted.
  const invitationsOpen = $derived(authState.authMethods.password)

  const pastInvitations = $derived(
    invitations.filter(
      (invitation) => invitationStatus(invitation) !== 'Active',
    ),
  )

  function toggleInviteGroup(groupName: string, checked: boolean): void {
    inviteGroupsDraft = checked
      ? sortGroups([...inviteGroupsDraft, groupName])
      : inviteGroupsDraft.filter((entry) => entry !== groupName)
  }
</script>

{#if !invitationsOpen}
  <section class="card settings-card">
    <div class="settings-card-head">
      <div>
        <h3>Invite member</h3>
        <p class="muted small">
          Password sign-in is turned off, so invitation links are too. People
          join by signing in with {authState.authMethods.oidc?.name ??
            'single sign-on'}.
        </p>
      </div>
    </div>
  </section>
{:else}
  <section class="card settings-card">
    <div class="settings-card-head">
      <div>
        <h3>Invite member</h3>
        <p class="muted small">
          Create a single-use link. Choose one or more groups before sharing it.
        </p>
      </div>
    </div>
    <form
      class="settings-password-form"
      onsubmit={(event) => {
        event.preventDefault()
        void onCreateInvitation()
      }}
    >
      <fieldset class="group-picker">
        <legend>Groups</legend>
        <div class="group-picker-options">
          {#each groupOptions as group (group.name)}
            {@const checkboxId = `${uid}-invite-group-${group.name}`}
            <div class="group-picker-option">
              <input
                id={checkboxId}
                type="checkbox"
                checked={inviteGroupsDraft.includes(group.name)}
                disabled={creatingInvitation}
                onchange={(event) =>
                  toggleInviteGroup(group.name, event.currentTarget.checked)}
              />
              <label for={checkboxId}>{group.name}</label>
            </div>
          {/each}
        </div>
      </fieldset>
      <div class="settings-form-grid">
        <label for={`${uid}-invite-username`}>
          Username
          <input
            id={`${uid}-invite-username`}
            bind:value={inviteUsernameDraft}
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            placeholder="Suggest a username (optional)"
          />
        </label>
      </div>
      <label class="settings-checkbox" for={`${uid}-pin-username`}>
        <input
          id={`${uid}-pin-username`}
          type="checkbox"
          bind:checked={pinInviteUsername}
        />
        <span>Pin username (cannot be changed when they register)</span>
      </label>
      <div class="settings-form-actions">
        <button
          type="submit"
          disabled={creatingInvitation || inviteGroupsDraft.length === 0}
        >
          {creatingInvitation ? 'Creating…' : 'Create invitation link'}
        </button>
      </div>
    </form>
    {#if createdInvitation}
      <div class="invitation-created">
        <p class="muted small">
          Share this link ({formatGroupList(createdInvitation.invitation.groups)},
          expires {formatTime(createdInvitation.invitation.expires_at)}). It can
          be used once.
        </p>
        <div class="invite-link-row">
          <input
            readonly
            value={createdInvitationLink}
            aria-label="Invitation link"
            onfocus={(event) => event.currentTarget.select()}
          />
          <button
            type="button"
            class="secondary small"
            onclick={() => void onCopyCreatedInvitation()}
          >
            Copy link
          </button>
        </div>
      </div>
    {/if}
    {#if invitationsError}
      <p class="error small" role="alert">{invitationsError}</p>
    {/if}
    {#if invitationNotice}
      <p class="muted small" role="status">{invitationNotice}</p>
    {/if}
  </section>
{/if}

<section class="card settings-card settings-members">
  <div class="settings-card-head">
    <h3>
      Invitations
      <Chip size="sm" tabular>{invitations.length}</Chip>
    </h3>
    {#if invitationsLoading}
      <span class="muted small">Loading…</span>
    {/if}
  </div>
  {#if !invitationsLoading && invitations.length === 0}
    <p class="settings-empty">No invitations yet.</p>
  {:else if activeInvitations.length === 0}
    <p class="settings-empty">No active invitations.</p>
  {:else}
    <details class="invitation-group">
      <summary>
        <span>Active invitations</span>
        <Chip size="sm" tabular>{activeInvitations.length}</Chip>
      </summary>
      <ul class="invitation-list">
        {#each activeInvitations as invitation (invitation.id)}
          <InvitationRow
            {invitation}
            status={invitationStatus(invitation)}
            archiving={archivingInvitationId === invitation.id}
            onCancel={onCancelInvitation}
            onArchive={onArchiveInvitation}
          />
        {/each}
      </ul>
    </details>
  {/if}
  {#if pastInvitations.length > 0}
    <details class="invitation-group">
      <summary>
        <span>Past invitations</span>
        <Chip size="sm" tabular>{pastInvitations.length}</Chip>
      </summary>
      <ul class="invitation-list">
        {#each pastInvitations as invitation (invitation.id)}
          <InvitationRow
            {invitation}
            status={invitationStatus(invitation)}
            archiving={archivingInvitationId === invitation.id}
            onCancel={onCancelInvitation}
            onArchive={onArchiveInvitation}
          />
        {/each}
      </ul>
    </details>
  {/if}
</section>
