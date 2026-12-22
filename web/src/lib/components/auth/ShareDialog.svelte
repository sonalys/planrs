<script lang="ts">
  import ShareOptions from "./ShareOptions.svelte";
  import SearchPicker from "@/lib/components/common/SearchPicker.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import SegmentedControl from "@/lib/components/forms/SegmentedControl.svelte";
  import Select from "@/lib/components/forms/Select.svelte";
  import { modalDialog } from "@/lib/components/common/modalDialog";
  import {
    INHERIT_SUBJECT,
    isGroupSubject,
    isInheritSubject,
    tryUserId,
    WORKSPACE_FOLDER_KEY,
  } from "@/lib/models/ids";
  import type { UserId } from "@/lib/models/ids";
  import type { InheritedAccess, UserDirectoryEntry } from "@/lib/models/types";
  import {
    isDeletedUser,
    memberDisplayName,
    memberSearchOption,
  } from "@/lib/models/workspace/users";

  interface ShareTarget {
    kind: "document" | "folder";
    id: string;
    label: string;
  }

  interface Props {
    shareTarget: ShareTarget;
    users: UserDirectoryEntry[];
    relations: Record<string, string>;
    groups?: string[];
    ownerId?: UserId | null;
    inherited?: InheritedAccess[];
    currentUserId?: UserId | null;
    saving: boolean;
    dirty: boolean;
    loading: boolean;
    error: string;
    membersError: string;
    notice: string;
    onInheritChange?: (inherit: boolean) => void;
    onPublicChange: (relation: string) => void;
    onGroupChange: (group: string, relation: string) => void;
    onUserChange: (id: UserId, relation: string) => void;
    onOwnerChange: (id: UserId) => void;
    onOpenUser: (id: UserId) => void;
    onReloadUsers: () => void;
    onCopyLink?: () => void;
    onClose: () => void;
    onSave: () => void;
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
    onInheritChange = () => {},
    onPublicChange,
    onGroupChange,
    onUserChange,
    onOwnerChange,
    onOpenUser,
    onReloadUsers,
    onCopyLink,
    onClose,
    onSave,
  }: Props = $props();

  const safeUsers = $derived(Array.isArray(users) ? users : []);
  const activeUsers = $derived(
    safeUsers.filter((user) => !isDeletedUser(user)),
  );

  const canToggleInheritance = $derived(
    shareTarget.kind === "document" || shareTarget.id.includes("/"),
  );
  const hasOwner = $derived(
    shareTarget.kind === "document" || shareTarget.id !== WORKSPACE_FOLDER_KEY,
  );
  const isolated = $derived(relations[INHERIT_SUBJECT] === "none");
  const hasDirectPositiveGrant = $derived(
    Object.entries(relations).some(
      ([subject, relation]) =>
        !isInheritSubject(subject) &&
        (relation === "viewer" || relation === "editor"),
    ),
  );

  const inheritedOwner = $derived.by(() => {
    if (isolated || shareTarget.kind !== "folder" || ownerId !== null) {
      return null;
    }
    const candidates = inherited.filter(
      (entry) =>
        entry.relation === "owner" &&
        !isGroupSubject(entry.subject_id) &&
        !isInheritSubject(entry.subject_id) &&
        entry.subject_id !== "*" &&
        !(entry.subject_id in relations),
    );
    candidates.sort((left, right) => right.folder.length - left.folder.length);
    return candidates[0] ?? null;
  });
  const pendingPrivateOwner = $derived(
    isolated && shareTarget.kind === "folder" && ownerId === null
      ? currentUserId
      : null,
  );
  const effectiveOwnerId = $derived(
    ownerId ??
      (inheritedOwner ? tryUserId(inheritedOwner.subject_id) : null) ??
      pendingPrivateOwner,
  );
  const owner = $derived(
    safeUsers.find((user) => user.id === effectiveOwnerId) ?? null,
  );
  const ownerName = $derived(
    (owner ? memberDisplayName(owner) || owner.username : null) ??
      (effectiveOwnerId
        ? `Unknown user ${effectiveOwnerId.slice(0, 8)}`
        : shareTarget.kind === "folder"
          ? "Workspace admins"
          : "Unassigned"),
  );
  const ownerSubtitle = $derived(
    shareTarget.kind === "document"
      ? "Always can edit. Transfer ownership to another member."
      : ownerId !== null
        ? "Always can create and edit. Transfer ownership to another member."
        : pendingPrivateOwner !== null
          ? "Will become owner when saved as private."
          : inheritedOwner !== null
            ? `Inherited from ${inheritedOwner.folderLabel ?? "parent folder"}. Assign an owner to override.`
            : "Inherited from Workspace. Assign an owner or make private to take ownership.",
  );
  const ownerOptions = $derived(
    activeUsers.filter((user) => user.id !== ownerId).map(memberSearchOption),
  );

  function groupName(group: string): string {
    if (group === "admin") return "Admins";
    if (group === "member") return "Members";
    return group.charAt(0).toUpperCase() + group.slice(1);
  }

  function subjectLabel(subject: string): string {
    if (subject === "*") return "Anyone with the link";
    if (isGroupSubject(subject))
      return groupName(subject.slice("group:".length));
    const user = safeUsers.find((entry) => entry.id === subject);
    return user
      ? memberDisplayName(user) || user.username
      : `Unknown user ${subject.slice(0, 8)}`;
  }

  function accessLabel(relation: string): string {
    if (relation === "owner") {
      return "Owner";
    }
    if (relation === "editor") {
      return shareTarget.kind === "folder" ? "Can create and edit" : "Can edit";
    }
    return "Can view";
  }
  const inheritedPublic = $derived(
    isolated
      ? null
      : (inherited.find((entry) => entry.subject_id === "*") ?? null),
  );
  const hasPublicLink = $derived(
    relations["*"] === "viewer" ||
      relations["*"] === "editor" ||
      (Boolean(inheritedPublic) && relations["*"] !== "none"),
  );

  interface InheritedRow {
    subject: string;
    label: string;
    ariaLabel: string;
    folder: string;
    statusDetail: string;
    value: string;
    options: Array<{ value: string; label: string }>;
    group: string | null;
    userId: UserId | null;
  }
  const inheritedRows = $derived(
    isolated
      ? []
      : inherited
          .filter(
            (entry) =>
              entry.subject_id !== "*" &&
              !isInheritSubject(entry.subject_id) &&
              !(
                hasOwner &&
                ownerId !== null &&
                entry.subject_id === ownerId
              ) &&
              !(
                !isGroupSubject(entry.subject_id) &&
                entry.folder === WORKSPACE_FOLDER_KEY &&
                entry.relation === "viewer" &&
                !(entry.subject_id in relations)
              ),
          )
          .map((entry): InheritedRow | null => {
            const group = isGroupSubject(entry.subject_id)
              ? entry.subject_id.slice("group:".length)
              : null;
            const user = group === null ? tryUserId(entry.subject_id) : null;
            if (group === null && user === null) return null;
            const label = subjectLabel(entry.subject_id);
            const folder = entry.folderLabel ?? "Unknown folder";
            const inheritedText = accessLabel(entry.relation);
            const direct = relations[entry.subject_id] ?? "";
            const value =
              direct === "viewer" || direct === "editor" || direct === "none"
                ? direct
                : "";
            const statusDetail =
              value === "none"
                ? `From ${folder} · Revoked`
                : value !== ""
                  ? `From ${folder} · Overridden`
                  : `From ${folder}`;
            return {
              subject: entry.subject_id,
              label,
              ariaLabel: `Access for ${group ?? label}`,
              folder,
              statusDetail,
              value,
              options: [
                { value: "", label: `Inherited (${inheritedText})` },
                { value: "viewer", label: "Can view" },
                {
                  value: "editor",
                  label:
                    shareTarget.kind === "folder"
                      ? "Can create and edit"
                      : "Can edit",
                },
                { value: "none", label: "No access" },
              ],
              group,
              userId: user,
            };
          })
          .filter((row): row is InheritedRow => row !== null)
          .sort(
            (left, right) =>
              left.folder.localeCompare(right.folder) ||
              left.label.localeCompare(right.label),
          ),
  );

  const inheritedSubjects = $derived(
    new Set(inheritedRows.map((row) => row.subject)),
  );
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
        {shareTarget.kind === "folder"
          ? "Folder access is inherited by subfolders and pages. Owners and editors can create new pages and edit existing ones."
          : "Owners always keep write access. Disable folder inheritance to make this page private."}
      </p>
    </div>
    <button
      type="button"
      class="drawer-close"
      aria-label="Close share dialog"
      onclick={onClose}
    >
      <Icon name="close" size={18} />
    </button>
  </div>
  <div class="access-body">
    {#if error}
      <p class="error" role="alert">{error}</p>
    {/if}
    {#if notice}
      <p class="muted small">{notice}</p>
    {/if}
    {#if hasOwner}
      <section class="access-section" aria-labelledby="access-owner-title">
        <h3 id="access-owner-title">Owner</h3>
        <div class="access-row">
          <div class="user-identity">
            <strong>{ownerName}</strong>
            <span class="muted small">
              {ownerSubtitle}
            </span>
          </div>
          <div class="access-owner-picker">
            <SearchPicker
              value={null}
              options={ownerOptions}
              placeholder={ownerId !== null ? "Transfer owner…" : "Assign owner…"}
              searchPlaceholder="Search by name"
              ariaLabel="Transfer owner"
              emptyLabel="No matching people."
              disabled={saving || activeUsers.length === 0}
              onchange={(id) => onOwnerChange(id as UserId)}
            />
          </div>
        </div>
      </section>
    {/if}
    {#if canToggleInheritance}
      <section
        class="access-section"
        aria-labelledby="access-inheritance-title"
      >
        <h3 id="access-inheritance-title">Folder inheritance</h3>
        <div class="access-row">
          <div class="user-identity">
            <strong>
              {isolated ? "Private" : "Inheriting from parent folders"}
            </strong>
            <span class="muted small">
              {isolated
                ? shareTarget.kind === "folder"
                  ? ownerId !== null || pendingPrivateOwner !== null
                    ? "Only the owner and people or groups listed below can open this folder."
                    : "Only people and groups listed below can open this folder."
                  : "Only the owner and people or groups listed below can open this page."
                : "Parent folder permissions apply unless overridden below."}
            </span>
          </div>
          <SegmentedControl
            value={isolated ? "private" : "inherit"}
            options={[
              { value: "inherit", label: "Inherit" },
              { value: "private", label: "Private" },
            ]}
            ariaLabel="Folder inheritance"
            disabled={saving}
            onchange={(mode) => onInheritChange(mode === "inherit")}
          />
        </div>
        {#if isolated && shareTarget.kind === "folder" && ownerId === null && pendingPrivateOwner === null && !hasDirectPositiveGrant}
          <p class="muted small access-hint" role="status">
            Add at least one person or group below so someone retains access to
            this folder.
          </p>
        {/if}
      </section>
    {/if}
    {#if inheritedRows.length > 0}
      <section class="access-section" aria-labelledby="access-inherited-title">
        <h3 id="access-inherited-title">Inherited from folders</h3>
        <ul class="access-list">
          {#each inheritedRows as row (row.subject)}
            <li class="access-row">
              <div class="user-identity">
                {#if row.userId}
                  <button
                    type="button"
                    class="inline-user-link user-name-link"
                    onclick={() => row.userId && onOpenUser(row.userId)}
                  >
                    {row.label}
                  </button>
                {:else}
                  <strong>{row.label}</strong>
                {/if}
                <span class="muted small">{row.statusDetail}</span>
              </div>
              <Select
                ariaLabel={row.ariaLabel}
                value={row.value}
                options={row.options}
                disabled={saving}
                onchange={(value) => {
                  if (row.group !== null) {
                    onGroupChange(row.group, value);
                  } else if (row.userId !== null) {
                    onUserChange(row.userId, value);
                  }
                }}
              />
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
      ownerId={hasOwner ? ownerId : null}
      inheritedDisabled={isolated}
      {inheritedPublic}
      {inheritedSubjects}
      {currentUserId}
      {saving}
      {loading}
      error={membersError}
      publicRelation={relations["*"] ?? ""}
      {onPublicChange}
      {onGroupChange}
      {onUserChange}
      {onOpenUser}
    />
    {#if !loading && activeUsers.length === 0}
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
        ? "Unsaved changes are discarded when you close this dialog."
        : "No unsaved changes."}
    </span>
    <div class="access-footer-actions">
      {#if hasPublicLink && onCopyLink}
        <button
          type="button"
          class="secondary"
          disabled={saving}
          onclick={onCopyLink}
        >
          <Icon name="link" size={14} />
          <span>Copy link</span>
        </button>
      {/if}
      <button
        type="button"
        class:secondary={!dirty}
        disabled={saving}
        onclick={onSave}
      >
        {saving ? "Saving…" : dirty ? "Save changes" : "Done"}
      </button>
    </div>
  </div>
</dialog>
