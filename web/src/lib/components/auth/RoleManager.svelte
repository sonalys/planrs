<script lang="ts">
  import type { RoleSummary } from '@/lib/models/types'
  import type { RoleAction } from '@/lib/models/workspace/users'

  /*
   * The settings members tab's role list (FR-MEMBER-011): each role's level
   * and how many members hold it, with creating, changing the level of, and
   * deleting a role. The server stays the authority; its refusals arrive as
   * `error`.
   */
  interface Props {
    roles: RoleSummary[]
    /** How many members hold each role. */
    memberCounts: ReadonlyMap<string, number>
    /** The roles an active invitation offers. */
    invitedRoles: ReadonlySet<string>
    online: boolean
    busy: RoleAction | null
    error: string
    notice: string
    /** Resolves to whether the role was created. */
    onCreate: (name: string, isAdmin: boolean) => Promise<boolean>
    onSetLevel: (role: RoleSummary, isAdmin: boolean) => void
    onDelete: (role: RoleSummary) => void
  }

  let {
    roles,
    memberCounts,
    invitedRoles,
    online,
    busy,
    error,
    notice,
    onCreate,
    onSetLevel,
    onDelete,
  }: Props = $props()

  const uid = $props.id()
  let nameDraft = $state('')
  let adminDraft = $state(false)

  const disabled = $derived(!online || busy !== null)

  const sortedRoles = $derived(
    roles.toSorted((left, right) => {
      if (left.builtin !== right.builtin) return left.builtin ? -1 : 1
      return left.name.localeCompare(right.name)
    }),
  )

  function memberCountLabel(count: number): string {
    return count === 1 ? '1 member' : `${count} members`
  }

  /** Why a role cannot be deleted, or `null` when it can. */
  function deleteBlocker(role: RoleSummary, count: number): string | null {
    if (role.builtin) return 'Built-in roles cannot be deleted.'
    if (count > 0) {
      return `Held by ${memberCountLabel(count)}; move them to another role first.`
    }
    if (invitedRoles.has(role.name)) {
      return 'An active invitation offers this role; cancel it first.'
    }
    return null
  }

  function busyWith(kind: RoleAction['kind'], name: string): boolean {
    return busy?.kind === kind && busy.name === name
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (disabled) return
    if (await onCreate(nameDraft, adminDraft)) {
      nameDraft = ''
      adminDraft = false
    }
  }
</script>

<section class="card settings-card" aria-labelledby={`${uid}-title`}>
  <div class="settings-card-head">
    <div>
      <h3 id={`${uid}-title`}>
        Roles
        <span class="count-pill">{roles.length}</span>
      </h3>
      <p class="muted small">
        A role's level decides whether its members administer the workspace.
        Single sign-on can add member roles from its groups.
      </p>
    </div>
  </div>
  {#if error}
    <p class="error small" role="alert">{error}</p>
  {/if}
  {#if notice}
    <p class="muted small" role="status">{notice}</p>
  {/if}
  {#if !online}
    <p class="muted small">Changing roles needs a connection.</p>
  {/if}
  <ul class="role-list" aria-label="Roles">
    {#each sortedRoles as role, index (role.name)}
      {@const count = memberCounts.get(role.name) ?? 0}
      {@const blocker = deleteBlocker(role, count)}
      {@const blockerId = `${uid}-blocker-${index}`}
      <li class="role-row">
        <div class="role-info">
          <div class="role-name-line">
            <strong class="role-name">{role.name}</strong>
            {#if role.builtin}
              <span class="role-builtin">Built in</span>
            {/if}
          </div>
          <span class="muted small">{memberCountLabel(count)}</span>
          {#if blocker}
            <span class="muted small" id={blockerId}>{blocker}</span>
          {/if}
        </div>
        {#if role.builtin}
          <span class="role-badge" class:admin={role.is_admin}>
            {role.is_admin ? 'Admin' : 'Member'}
          </span>
        {:else}
          <div
            class="role-level"
            role="group"
            aria-label={`Level of the ${role.name} role`}
          >
            <button
              type="button"
              aria-pressed={role.is_admin}
              disabled={disabled}
              onclick={() => onSetLevel(role, true)}
            >
              Admin
            </button>
            <button
              type="button"
              aria-pressed={!role.is_admin}
              disabled={disabled}
              onclick={() => onSetLevel(role, false)}
            >
              Member
            </button>
          </div>
        {/if}
        <button
          type="button"
          class="secondary small danger-text"
          aria-label={`Delete the ${role.name} role`}
          aria-describedby={blocker ? blockerId : undefined}
          disabled={blocker !== null || disabled}
          onclick={() => onDelete(role)}
        >
          {busyWith('delete', role.name) ? 'Deleting…' : 'Delete'}
        </button>
      </li>
    {/each}
  </ul>
  <form class="settings-password-form" onsubmit={(event) => void submit(event)}>
    <div class="settings-form-grid">
      <label>
        New role
        <input
          bind:value={nameDraft}
          autocomplete="off"
          spellcheck="false"
          placeholder="e.g. editors"
          aria-describedby={`${uid}-rule`}
        />
      </label>
    </div>
    <p class="muted small role-rule" id={`${uid}-rule`}>
      Lowercase letters, numbers, hyphens, and underscores.
    </p>
    <label class="settings-checkbox">
      <input type="checkbox" bind:checked={adminDraft} />
      <span>Administers the workspace</span>
    </label>
    <div class="settings-form-actions">
      <button type="submit" disabled={disabled}>
        {busy?.kind === 'create' ? 'Creating…' : 'Create role'}
      </button>
    </div>
  </form>
</section>

<style>
  .role-list {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .role-row {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    padding: 10px 0;
  }

  .role-row + .role-row {
    border-top: 1px solid var(--border);
  }

  .role-info {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .role-name-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .role-name {
    overflow: hidden;
    font-size: 13px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .role-builtin {
    color: var(--muted);
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.03em;
    text-transform: uppercase;
  }

  .role-level {
    display: inline-flex;
    flex: none;
    padding: 2px;
    border: 1px solid var(--border);
    border-radius: 7px;
    background: var(--bg);
  }

  .role-level button {
    height: 24px;
    padding: 0 9px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
  }

  .role-level button[aria-pressed='true'] {
    background: var(--accent-soft);
    color: var(--accent);
  }

  .role-level button:hover:not(:disabled):not([aria-pressed='true']) {
    background: var(--hover);
    color: var(--text);
  }

  .role-rule {
    margin: -4px 0 0;
  }
</style>
