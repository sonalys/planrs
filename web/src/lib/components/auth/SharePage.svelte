<script lang="ts">
  import "@/styles/share-page.css";
  import AccessGraph from "./AccessGraph.svelte";
  import SubjectChipInput, {
    type InheritedSubjectHint,
  } from "./SubjectChipInput.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import SearchPicker from "@/lib/components/common/SearchPicker.svelte";
  import TabList, {
    type TabItem,
  } from "@/lib/components/common/TabList.svelte";
  import ViewLayout from "@/lib/components/common/ViewLayout.svelte";
  import SegmentedControl from "@/lib/components/forms/SegmentedControl.svelte";
  import Select from "@/lib/components/forms/Select.svelte";
  import {
    groupSubject,
    INHERIT_SUBJECT,
    isGroupSubject,
    isInheritSubject,
    tryUserId,
    type UserId,
    WORKSPACE_FOLDER_KEY,
  } from "@/lib/models/ids";
  import type {
    GroupSummary,
    InheritedAccess,
    UserDirectoryEntry,
  } from "@/lib/models/types";
  import type { AccessGraphAncestor } from "@/lib/models/workspace/accessGraph";
  import {
    ADMIN_GROUP,
    groupLabel,
    isDeletedUser,
    MEMBER_GROUP,
    memberDisplayName,
    memberSearchOption,
    nameInitial,
  } from "@/lib/models/workspace/users";
  import type { ShareTab } from "@/lib/navigation/router";
  import { avatarColor } from "@/lib/utils/avatar";

  interface ShareTarget {
    kind: "document" | "folder";
    id: string;
    label: string;
  }

  const PUBLIC_OPTIONS = [
    { value: "", label: "Restricted" },
    { value: "viewer", label: "Anyone with link can view" },
  ];

  const INHERITED_PUBLIC_OPTIONS = [
    { value: "", label: "Inherited (Can view)" },
    { value: "none", label: "Restricted" },
  ];

  interface Props {
    shareTarget: ShareTarget;
    activeTab: ShareTab;
    ancestors?: readonly AccessGraphAncestor[];
    users: UserDirectoryEntry[];
    relations: Record<string, string>;
    groups?: GroupSummary[];
    ownerId?: UserId | null;
    inherited?: InheritedAccess[];
    currentUserId?: UserId | null;
    saving: boolean;
    dirty: boolean;
    loading: boolean;
    error: string;
    membersError: string;
    notice: string;
    onTabChange: (tab: ShareTab) => void;
    onInheritChange: (inherit: boolean) => void;
    onPublicChange: (relation: string) => void;
    onSubjectChange: (subject: string, relation: string) => void;
    onOwnerChange: (id: UserId) => void;
    onClearOwner?: () => void;
    onOpenUser: (id: UserId) => void;
    onReloadUsers: () => void;
    onCopyLink?: () => void;
    onDiscard: () => void;
    onClose: () => void;
    onSave: () => void;
  }

  let {
    shareTarget,
    activeTab,
    ancestors = [],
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
    onTabChange,
    onInheritChange,
    onPublicChange,
    onSubjectChange,
    onOwnerChange,
    onClearOwner,
    onOpenUser,
    onReloadUsers,
    onCopyLink,
    onDiscard,
    onClose,
    onSave,
  }: Props = $props();

  const uid = $props.id();
  const safeUsers = $derived(Array.isArray(users) ? users : []);
  const activeUsers = $derived(
    safeUsers.filter((user) => !isDeletedUser(user)),
  );

  const normalizedGroups = $derived.by<GroupSummary[]>(() => {
    if (groups.length > 0) return groups;
    const seen = new Set<string>([ADMIN_GROUP, MEMBER_GROUP]);
    for (const user of activeUsers) {
      for (const group of user.groups ?? []) {
        if (group.trim() !== "") seen.add(group.trim());
      }
    }
    return [...seen].map((name) => ({
      name,
      builtin: name === ADMIN_GROUP || name === MEMBER_GROUP,
    }));
  });

  const canToggleInheritance = $derived(
    shareTarget.kind === "document" || shareTarget.id.includes("/"),
  );
  const hasOwner = $derived(
    shareTarget.kind === "document" || shareTarget.id !== WORKSPACE_FOLDER_KEY,
  );
  const isolated = $derived(relations[INHERIT_SUBJECT] === "none");

  const editorLabel = $derived(
    shareTarget.kind === "folder" ? "Can create and edit" : "Can edit",
  );

  const editorSubjects = $derived(
    Object.entries(relations)
      .filter(
        ([subject, relation]) =>
          subject !== "*" &&
          !isInheritSubject(subject) &&
          !(hasOwner && ownerId !== null && subject === ownerId) &&
          relation === "editor",
      )
      .map(([subject]) => subject),
  );

  const viewerSubjects = $derived(
    Object.entries(relations)
      .filter(
        ([subject, relation]) =>
          subject !== "*" &&
          !isInheritSubject(subject) &&
          !(hasOwner && ownerId !== null && subject === ownerId) &&
          relation === "viewer",
      )
      .map(([subject]) => subject),
  );

  const blockedSubjects = $derived(
    Object.entries(relations)
      .filter(
        ([subject, relation]) =>
          subject !== "*" &&
          !isInheritSubject(subject) &&
          !(hasOwner && ownerId !== null && subject === ownerId) &&
          relation === "none",
      )
      .map(([subject]) => subject),
  );

  const directRuleCount = $derived(
    editorSubjects.length + viewerSubjects.length + blockedSubjects.length,
  );

  const hasDirectPositiveGrant = $derived(
    editorSubjects.length > 0 ||
      viewerSubjects.length > 0 ||
      relations["*"] === "viewer" ||
      relations["*"] === "editor",
  );

  const excludedDirectSubjects = $derived(
    hasOwner && ownerId !== null ? new Set<string>([ownerId]) : new Set<string>(),
  );

  function otherBucketMap(excludeRelation: "editor" | "viewer" | "none"): Map<string, string> {
    const map = new Map<string, string>();
    if (excludeRelation !== "editor") {
      for (const subject of editorSubjects) map.set(subject, editorLabel);
    }
    if (excludeRelation !== "viewer") {
      for (const subject of viewerSubjects) map.set(subject, "Can view");
    }
    if (excludeRelation !== "none") {
      for (const subject of blockedSubjects) map.set(subject, "No access");
    }
    return map;
  }

  const editorOtherBuckets = $derived(otherBucketMap("editor"));
  const viewerOtherBuckets = $derived(otherBucketMap("viewer"));
  const blockedOtherBuckets = $derived(otherBucketMap("none"));

  const ancestorOwner = $derived.by(() => {
    if (isolated) return null;
    const candidates = inherited.filter(
      (entry) =>
        entry.relation === "owner" &&
        !isGroupSubject(entry.subject_id) &&
        !isInheritSubject(entry.subject_id) &&
        entry.subject_id !== "*",
    );
    candidates.sort((left, right) => right.folder.length - left.folder.length);
    return candidates[0] ?? null;
  });

  const inheritedOwner = $derived.by(() => {
    if (isolated || ownerId !== null || !ancestorOwner) {
      return null;
    }
    if (ancestorOwner.subject_id in relations) {
      return null;
    }
    return ancestorOwner;
  });

  const pendingPrivateOwner = $derived(
    isolated && hasOwner && ownerId === null ? currentUserId : null,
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
        : "Workspace admins"),
  );

  const ownerIsInherited = $derived(
    ownerId === null && pendingPrivateOwner === null,
  );

  const ownerSourceLabel = $derived(
    ownerId !== null
      ? "Direct"
      : pendingPrivateOwner !== null
        ? "Direct (on save)"
        : inheritedOwner !== null
          ? `Inherited from ${inheritedOwner.folderLabel ?? "parent folder"}`
          : "Inherited from Workspace",
  );

  const ancestorOwnerName = $derived(
    ancestorOwner ? subjectLabel(ancestorOwner.subject_id) : null,
  );

  const ownerSubtitle = $derived(
    ownerId !== null
      ? isolated
        ? "Direct owner. Switch to Inherit to inherit ownership."
        : ancestorOwner !== null && ancestorOwnerName !== null
          ? `Direct owner (overrides ${ancestorOwnerName} from ${ancestorOwner.folderLabel ?? "parent folder"}).`
          : shareTarget.kind === "folder"
            ? "Always can create and edit. Transfer or revert to inherited."
            : "Always can edit. Transfer or revert to inherited."
      : pendingPrivateOwner !== null
        ? "Will become owner when saved as private."
        : inheritedOwner !== null
          ? `Inherited from ${inheritedOwner.folderLabel ?? "parent folder"}. Assign an owner to override.`
          : "Inherited from Workspace. Assign an owner or make private to take ownership.",
  );

  const ownerOptions = $derived(
    activeUsers.filter((user) => user.id !== ownerId).map(memberSearchOption),
  );

  function groupTitle(group: string): string {
    if (group === ADMIN_GROUP) return "Admins";
    if (group === MEMBER_GROUP) return "Members";
    return groupLabel(group);
  }

  function subjectLabel(subject: string): string {
    if (subject === "*") return "Anyone with the link";
    if (isGroupSubject(subject)) {
      return groupTitle(subject.slice("group:".length));
    }
    const user = safeUsers.find((entry) => entry.id === subject);
    return user
      ? memberDisplayName(user) || user.username
      : `Unknown user ${subject.slice(0, 8)}`;
  }

  function accessLabel(relation: string): string {
    if (relation === "owner") return "Owner";
    if (relation === "editor") return editorLabel;
    return "Can view";
  }

  const inheritedPublic = $derived(
    isolated
      ? null
      : (inherited.find((entry) => entry.subject_id === "*") ?? null),
  );

  const publicRelation = $derived(relations["*"] ?? "");

  const publicValue = $derived(
    publicRelation === "editor"
      ? "viewer"
      : !inheritedPublic && publicRelation === "none"
        ? ""
        : publicRelation,
  );

  const publicOptions = $derived(
    inheritedPublic
      ? publicValue === "viewer"
        ? [
            ...INHERITED_PUBLIC_OPTIONS,
            { value: "viewer", label: "Anyone with link can view" },
          ]
        : INHERITED_PUBLIC_OPTIONS
      : PUBLIC_OPTIONS,
  );

  const hasPublicLink = $derived(
    publicRelation === "viewer" ||
      publicRelation === "editor" ||
      (Boolean(inheritedPublic) && publicRelation !== "none"),
  );

  const publicTitle = $derived(
    hasPublicLink ? "Anyone with the link" : "Restricted",
  );

  const publicHint = $derived(
    inheritedPublic
      ? publicValue === "none"
        ? `Blocked for this ${shareTarget.kind === "folder" ? "folder" : "page"} (overrides ${inheritedPublic.folderLabel ?? "Unknown folder"})`
        : publicValue === ""
          ? `Inherited from ${inheritedPublic.folderLabel ?? "Unknown folder"}; public links are read-only`
          : "Anyone with the link can read; public links are read-only"
      : publicValue === ""
        ? isolated
          ? "Only direct access grants apply while private"
          : "Only people with direct or folder access can open this"
        : "Anyone with the link can read; public links are read-only",
  );

  const inheritedHintMap = $derived.by(() => {
    const map = new Map<string, InheritedSubjectHint>();
    if (isolated) return map;
    for (const entry of inherited) {
      if (entry.subject_id === "*" || isInheritSubject(entry.subject_id)) {
        continue;
      }
      map.set(entry.subject_id, {
        relation: accessLabel(entry.relation),
        folderLabel: entry.folderLabel ?? "Parent folder",
      });
    }
    return map;
  });

  interface InheritedRow {
    subject: string;
    label: string;
    ariaLabel: string;
    folder: string;
    inheritedLabel: string;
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
              ariaLabel: `Inherited access for ${group ?? label}`,
              folder,
              inheritedLabel: inheritedText,
              statusDetail,
              value,
              options: [
                { value: "", label: `Inherited (${inheritedText})` },
                { value: "viewer", label: "Can view" },
                { value: "editor", label: editorLabel },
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

  const tabItems = $derived<TabItem<ShareTab>[]>([
    {
      value: "permissions",
      label: "Permissions",
      count: directRuleCount,
    },
    {
      value: "graph",
      label: "Access graph",
    },
  ]);
</script>

{#snippet headerActions()}
  {#if hasPublicLink && onCopyLink}
    {@const copyLabel =
      shareTarget.kind === "folder"
        ? "Copy link to folder"
        : "Copy link to page"}
    <button
      type="button"
      class="icon-button borderless"
      title={copyLabel}
      aria-label={copyLabel}
      disabled={saving}
      onmousedown={(event) => event.preventDefault()}
      onclick={onCopyLink}
    >
      <Icon name="copy" />
    </button>
  {/if}
{/snippet}

{#snippet tabs()}
  <TabList
    value={activeTab}
    items={tabItems}
    ariaLabel="Sharing views"
    onchange={onTabChange}
  />
{/snippet}

{#snippet footer()}
  <div class="share-footer-status">
    {#if dirty}
      <span class="share-dirty-dot" aria-hidden="true"></span>
      <span class="small">Unsaved changes</span>
    {:else}
      <span class="muted small">All changes saved.</span>
    {/if}
  </div>
  <div class="share-footer-actions">
    {#if dirty}
      <button
        type="button"
        class="secondary"
        disabled={saving}
        onclick={onDiscard}
      >
        Discard
      </button>
    {/if}
    <button
      type="button"
      class:secondary={!dirty}
      disabled={saving}
      onclick={() => (dirty ? onSave() : onClose())}
    >
      {saving ? "Saving…" : dirty ? "Save changes" : "Done"}
    </button>
  </div>
{/snippet}

<ViewLayout
  layout="standard"
  width="wide"
  class={`share-page ${activeTab === "graph" ? "share-page-graph" : ""}`.trim()}
  titleId={`${uid}-title`}
  ariaLabelledBy={`${uid}-title`}
  title={`Share “${shareTarget.label}”`}
  focusHeading={true}
  focusKey={`${shareTarget.kind}:${shareTarget.id}:${activeTab}`}
  bodyClass="share-page-body"
  headerActions={hasPublicLink && onCopyLink ? headerActions : undefined}
  {tabs}
  footer={activeTab === "permissions" || dirty ? footer : undefined}
>
  {#snippet subtitleContent()}
    <p class="muted small share-page-subtitle">
      {shareTarget.kind === "folder"
        ? "Folder permissions flow down to subfolders and pages. Owners and editors can create new pages and edit existing ones."
        : "Owners always retain write access. Configure direct grants, block inherited rules, or inspect the live authorization graph."}
    </p>
  {/snippet}

  {#if error}
    <p class="error share-banner" role="alert">{error}</p>
  {/if}
  {#if membersError}
    <p class="error small share-banner" role="alert">{membersError}</p>
  {/if}
  {#if notice}
    <p class="muted small share-banner" role="status">{notice}</p>
  {/if}

  {#if activeTab === "permissions"}
    <div class="share-permissions-layout">
      <div class="share-top-grid" class:single={!hasOwner}>
        {#if hasOwner}
          <section class="share-card" aria-labelledby={`${uid}-owner-title`}>
            <div class="share-card-head">
              <h2 id={`${uid}-owner-title`}>Owner</h2>
              <span
                class="share-owner-source"
                class:inherited={ownerIsInherited}
              >
                {ownerSourceLabel}
              </span>
            </div>
            <div class="share-owner-row">
              <div class="share-owner-identity">
                <span
                  class="share-avatar"
                  style={effectiveOwnerId
                    ? `--share-avatar: ${avatarColor(effectiveOwnerId)}`
                    : undefined}
                  aria-hidden="true"
                >
                  {nameInitial(ownerName)}
                </span>
                <div class="user-identity">
                  {#if owner}
                    <button
                      type="button"
                      class="inline-user-link user-name-link"
                      onclick={() => onOpenUser(owner.id)}
                    >
                      {ownerName}
                    </button>
                  {:else}
                    <strong>{ownerName}</strong>
                  {/if}
                  <span class="muted small">{ownerSubtitle}</span>
                </div>
              </div>
              <div class="share-owner-actions">
                <div class="share-owner-picker">
                  <SearchPicker
                    value={null}
                    options={ownerOptions}
                    placeholder={ownerId !== null
                      ? "Transfer owner…"
                      : "Assign owner…"}
                    searchPlaceholder="Search by name"
                    ariaLabel="Transfer owner"
                    emptyLabel="No matching people."
                    disabled={saving || activeUsers.length === 0}
                    onchange={(id) => onOwnerChange(id as UserId)}
                  />
                </div>
                {#if ownerId !== null && !isolated && onClearOwner}
                  <button
                    type="button"
                    class="secondary share-owner-reset"
                    disabled={saving}
                    onclick={onClearOwner}
                  >
                    Use inherited
                  </button>
                {/if}
              </div>
            </div>
          </section>
        {/if}

        <section class="share-card" aria-labelledby={`${uid}-general-title`}>
          <div class="share-card-head">
            <h2 id={`${uid}-general-title`}>
              {canToggleInheritance
                ? "Inheritance & link access"
                : "General access"}
            </h2>
          </div>
          <div class="share-settings-stack">
            {#if canToggleInheritance}
              <div class="share-setting-row">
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
                <p class="muted small share-hint" role="status">
                  Add at least one person or group below so someone retains
                  access to this folder.
                </p>
              {/if}
            {/if}

            <div class="share-setting-row">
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
          </div>
        </section>
      </div>

      <section class="share-card" aria-labelledby={`${uid}-direct-title`}>
        <div class="share-card-head">
          <div>
            <h2 id={`${uid}-direct-title`}>Direct access</h2>
            <p class="muted small share-card-sub">
              Assign people or groups to each access level. Selecting someone
              who is in another level moves them automatically.
            </p>
          </div>
          {#if loading}
            <span class="muted small">Loading members…</span>
          {/if}
        </div>

        <div class="share-buckets">
          <SubjectChipInput
            label={editorLabel}
            hint={shareTarget.kind === "folder"
              ? "Can create pages, organize subfolders, and edit content."
              : "Can edit content, properties, and automations."}
            tone="accent"
            users={safeUsers}
            groups={normalizedGroups}
            selected={editorSubjects}
            excludedSubjects={excludedDirectSubjects}
            otherBucketLabels={editorOtherBuckets}
            inheritedHints={inheritedHintMap}
            placeholder="Add people or groups who can edit…"
            disabled={saving}
            onadd={(subject) => onSubjectChange(subject, "editor")}
            onremove={(subject) => onSubjectChange(subject, "")}
          />

          <SubjectChipInput
            label="Can view"
            hint={shareTarget.kind === "folder"
              ? "Read-only access to this folder and its pages."
              : "Read-only access to this page."}
            tone="good"
            users={safeUsers}
            groups={normalizedGroups}
            selected={viewerSubjects}
            excludedSubjects={excludedDirectSubjects}
            otherBucketLabels={viewerOtherBuckets}
            inheritedHints={inheritedHintMap}
            placeholder="Add people or groups who can view…"
            disabled={saving}
            onadd={(subject) => onSubjectChange(subject, "viewer")}
            onremove={(subject) => onSubjectChange(subject, "")}
          />

          <SubjectChipInput
            label="No access"
            hint="Explicitly revokes inherited folder or group access on this item."
            tone="bad"
            users={safeUsers}
            groups={normalizedGroups}
            selected={blockedSubjects}
            excludedSubjects={excludedDirectSubjects}
            otherBucketLabels={blockedOtherBuckets}
            inheritedHints={inheritedHintMap}
            placeholder="Block specific people or groups…"
            disabled={saving}
            onadd={(subject) => onSubjectChange(subject, "none")}
            onremove={(subject) => onSubjectChange(subject, "")}
          />
        </div>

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
      </section>

      {#if inheritedRows.length > 0}
        <section class="share-card" aria-labelledby={`${uid}-inherited-title`}>
          <div class="share-card-head">
            <div>
              <h2 id={`${uid}-inherited-title`}>Inherited from folders</h2>
              <p class="muted small share-card-sub">
                Permissions flowing from parent folders. Override or revoke any
                entry here or in Direct access above.
              </p>
            </div>
          </div>
          <ul class="access-list">
            {#each inheritedRows as row (row.subject)}
              <li class="access-row">
                <div class="user-identity">
                  <div class="share-inherited-name">
                    <Icon
                      name={row.group !== null ? "users" : "user"}
                      size={13}
                    />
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
                  </div>
                  <span class="muted small">{row.statusDetail}</span>
                </div>
                <Select
                  ariaLabel={row.ariaLabel}
                  value={row.value}
                  options={row.options}
                  disabled={saving}
                  onchange={(value) => {
                    const subject =
                      row.group !== null
                        ? groupSubject(row.group)
                        : row.subject;
                    onSubjectChange(subject, value);
                  }}
                />
              </li>
            {/each}
          </ul>
        </section>
      {/if}
    </div>
  {:else}
    <AccessGraph
      target={shareTarget}
      {ancestors}
      users={safeUsers}
      groups={normalizedGroups}
      {relations}
      ownerId={hasOwner ? ownerId : null}
      {currentUserId}
      {inherited}
      {dirty}
    />
  {/if}
</ViewLayout>
