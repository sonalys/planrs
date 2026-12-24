<script lang="ts">
  import { untrack, type ComponentProps } from "svelte";
  import { loadedRichTextEditor } from "@/lib/components/editor/lazyRichTextEditor.svelte";
  import { entryLabels } from "@/lib/collab/entryLabels.svelte";
  import { remoteSelectionRects } from "@/lib/collab/textSelection";
  import type { ChecklistItemState } from "@/lib/models/page/checklist";
  import { isDocumentId, isUserId } from "@/lib/models/ids";
  import type { ChecklistClipboardEntry } from "@/lib/editor/checklistClipboard";
  import { safeLinkHref } from "@/lib/editor/editorClipboard";
  import type { RichTextSelectionHandle } from "@/lib/editor/richTextSelection";
  import type { ArrowAxis } from "@/lib/navigation/pageSectionFocus";
  import type RichTextEditorComponent from "@/lib/components/editor/RichTextEditor.svelte";
  import GroupMentionPopover from "@/lib/components/editor/GroupMentionPopover.svelte";
  import {
    groupMentionMembers,
    groupNameFromMentionId,
  } from "@/lib/models/workspace/users";
  import {
    captureContainerSelection,
    createPassiveSelectionHandle,
    extractLabelReferences,
    isLabelSchemaBlocked,
    renderPassiveLabelHtml,
    restoreContainerSelection,
  } from "./checklistLabelPreview";
  import type { ChecklistRowState } from "./checklistRowState.svelte";

  type RichTextEditorProps = ComponentProps<typeof RichTextEditorComponent>;

  interface Props {
    row: ChecklistRowState;
    onActivate: (key: string) => void;
    onDeactivate: (key: string) => void;
    onEnterItem: (item: ChecklistItemState) => "keep" | undefined;
    onBackspaceItemStart?: (item: ChecklistItemState) => boolean;
    onBackspaceEmptyItem?: (item: ChecklistItemState) => void;
    onReferencesChange: (
      item: ChecklistItemState,
      references: Parameters<
        NonNullable<RichTextEditorProps["onreferenceschange"]>
      >[0],
    ) => void;
    onPasteEntries: (
      item: ChecklistItemState,
      entries: ChecklistClipboardEntry[],
    ) => void;
    onFocusAdjacent: (
      item: ChecklistItemState,
      direction: -1 | 1,
      axis?: ArrowAxis,
    ) => void;
    onRegisterSelectionHandle: (
      key: string,
      handle: RichTextSelectionHandle | null,
    ) => void;
  }

  let {
    row,
    onActivate,
    onDeactivate,
    onEnterItem,
    onBackspaceItemStart,
    onBackspaceEmptyItem,
    onReferencesChange,
    onPasteEntries,
    onFocusAdjacent,
    onRegisterSelectionHandle,
  }: Props = $props();

  const RichTextEditor = $derived(loadedRichTextEditor());

  const item = $derived(row.item);
  const selectionKey = $derived(`checklist:${row.item.targetId}`);
  const rowSelections = $derived(row.remoteSelections[selectionKey] ?? []);
  const editable = $derived(row.canWriteSource && row.itemCanWrite);

  const collaboration = $derived(
    row.config.collaborationFor(`checklist:${item.targetId}`),
  );
  const labelRef = $derived.by(() => {
    if (!collaboration) return null;
    if (!entryLabels(collaboration.doc).hasLabel(item.targetId)) return null;
    return { doc: collaboration.doc, id: item.targetId };
  });
  const labelCollaboration = $derived(
    labelRef && collaboration
      ? { ...collaboration, labelId: item.targetId, onSchemaBlocked: undefined }
      : null,
  );

  let labelContentVersion = $state(0);
  $effect(() => {
    const collab = collaboration;
    const targetId = item.targetId;
    if (!collab || !labelRef) return;
    return entryLabels(collab.doc).onLabelChange(targetId, () => {
      labelContentVersion += 1;
    });
  });

  const schemaBlocked = $derived.by(() => {
    void labelContentVersion;
    return isLabelSchemaBlocked(labelRef);
  });

  const canEdit = $derived(
    editable && Boolean(labelCollaboration) && !schemaBlocked,
  );
  const shouldMountEditor = $derived(
    RichTextEditor !== null &&
      Boolean(labelCollaboration) &&
      !schemaBlocked &&
      (row.remoteActive || (editable && row.active)),
  );

  let wrapperEl = $state<HTMLDivElement | null>(null);
  let contentEl = $state<HTMLDivElement | null>(null);
  let liveSelectionHandle: RichTextSelectionHandle | null = null;
  let lastReportedPassiveRefs = "";
  let canEditNow = false;
  let pendingMountSelection: ReturnType<
    typeof captureContainerSelection
  > = null;

  $effect.pre(() => {
    canEditNow = canEdit;
  });

  const passiveHtml = $derived.by(() => {
    if (shouldMountEditor || RichTextEditor === null) return "";
    void labelContentVersion;
    return renderPassiveLabelHtml(labelRef, item.label, {
      users: row.config.users ?? [],
      currentUser: row.config.currentUser ?? null,
      referenceValues: row.referenceValues ?? {},
      placeholder: row.config.labelName,
      editable: canEdit,
    });
  });

  let activeGroupMention = $state<{
    name: string;
    anchor: HTMLElement;
  } | null>(null);
  const activeGroupMembers = $derived(
    activeGroupMention
      ? groupMentionMembers(activeGroupMention.name, row.config.users ?? [])
      : [],
  );

  $effect(() => {
    if (shouldMountEditor && activeGroupMention) {
      activeGroupMention = null;
    }
  });

  $effect.pre(() => {
    const el = contentEl;
    if (!el || !shouldMountEditor) {
      pendingMountSelection = null;
      return;
    }
    if (!el.classList.contains("ProseMirror")) {
      pendingMountSelection = captureContainerSelection(el);
    }
  });

  $effect(() => {
    const el = contentEl;
    if (!el || shouldMountEditor || RichTextEditor === null) return;
    el.contentEditable = canEdit ? "true" : "false";
    if (canEdit) el.removeAttribute("tabindex");
    else el.setAttribute("tabindex", "0");
    el.innerHTML = passiveHtml;
  });

  $effect(() => {
    const el = contentEl;
    if (!el || shouldMountEditor || RichTextEditor === null) return;
    el.addEventListener("click", handlePassiveClick);
    return () => el.removeEventListener("click", handlePassiveClick);
  });

  $effect(() => {
    if (shouldMountEditor || RichTextEditor === null) return;
    void labelContentVersion;
    const refs = extractLabelReferences(labelRef);
    const key = refs.length === 0 ? "[]" : JSON.stringify(refs);
    if (key === lastReportedPassiveRefs) return;
    lastReportedPassiveRefs = key;
    onReferencesChange(row.item, refs);
  });

  function activateAndGetHandle(): RichTextSelectionHandle | null {
    if (!canEditNow) return null;
    if (liveSelectionHandle) return liveSelectionHandle;
    onActivate(row.item.key);
    return liveSelectionHandle;
  }

  $effect(() => {
    const el = contentEl;
    const key = row.item.key;
    if (!el || RichTextEditor === null) {
      untrack(() => onRegisterSelectionHandle(key, null));
      return;
    }
    if (shouldMountEditor) return;
    const users = row.config.users ?? [];
    const handle = createPassiveSelectionHandle(
      el,
      activateAndGetHandle,
      (userId, label) =>
        groupNameFromMentionId(userId) ||
        users.find((user) => user.id === userId)?.username ||
        label ||
        "user",
    );
    untrack(() => onRegisterSelectionHandle(key, handle));
    return () => {
      if (!liveSelectionHandle) {
        untrack(() => onRegisterSelectionHandle(key, null));
      }
    };
  });

  function handleLiveSelectionHandle(
    handle: RichTextSelectionHandle | null,
  ): void {
    liveSelectionHandle = handle;
    if (handle) {
      onRegisterSelectionHandle(row.item.key, handle);
      const pending = pendingMountSelection;
      pendingMountSelection = null;
      if (pending && contentEl) {
        restoreContainerSelection(contentEl, pending, handle);
      }
    }
  }

  function keepsEditorActive(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    if (wrapperEl?.contains(target)) return true;
    return Boolean(
      target.closest(
        ".rich-text-toolbar, .rich-text-link-panel, .rich-text-link-popup, .rich-text-colors, .mention-picker, .reference-picker, .link-hover-popup",
      ),
    );
  }

  function handleFocusOut(event: FocusEvent): void {
    if (!row.active || row.remoteActive) return;
    if (keepsEditorActive(event.relatedTarget)) return;
    const key = row.item.key;
    const el = contentEl;
    queueMicrotask(() => {
      if (!row.active || row.remoteActive) return;
      if (keepsEditorActive(document.activeElement)) return;
      if (el) {
        const selection = window.getSelection();
        if (
          selection &&
          selection.rangeCount > 0 &&
          !selection.isCollapsed &&
          selection.anchorNode &&
          el.contains(selection.anchorNode)
        ) {
          return;
        }
      }
      onDeactivate(key);
    });
  }

  function handlePassiveClick(event: MouseEvent): void {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const currentSelection = window.getSelection();
    if (
      currentSelection &&
      currentSelection.rangeCount > 0 &&
      !currentSelection.isCollapsed
    ) {
      return;
    }
    const mention = target.closest("[data-user-id]");
    if (mention && !event.metaKey && !event.ctrlKey) {
      const rawMentionId = mention.getAttribute("data-user-id") ?? "";
      const groupName = groupNameFromMentionId(rawMentionId);
      if (groupName) {
        event.preventDefault();
        event.stopPropagation();
        if (
          activeGroupMention &&
          activeGroupMention.anchor === mention &&
          activeGroupMention.name === groupName
        ) {
          activeGroupMention = null;
        } else {
          activeGroupMention = {
            name: groupName,
            anchor: mention as HTMLElement,
          };
        }
        return;
      }
      if (isUserId(rawMentionId)) {
        event.preventDefault();
        event.stopPropagation();
        row.config.openUser(rawMentionId);
        return;
      }
    }
    const reference = target.closest("[data-doc-ref]");
    if (reference) {
      const rawDocId = reference.getAttribute("data-doc-ref") ?? "";
      if (isDocumentId(rawDocId)) {
        event.preventDefault();
        event.stopPropagation();
        void row.config.openDocumentReference(
          rawDocId,
          reference.getAttribute("data-doc-section") || null,
          reference.getAttribute("data-doc-property") || null,
        );
        return;
      }
    }
    const anchor = target.closest("a");
    if (!anchor || !contentEl?.contains(anchor)) return;
    const href = anchor.getAttribute("href");
    if (!href) return;
    event.preventDefault();
    if (!safeLinkHref(href)) return;
    window.open(
      href,
      anchor.getAttribute("target") || "_blank",
      "noopener,noreferrer",
    );
  }
</script>

<div
  class="check-label-editor"
  bind:this={wrapperEl}
  data-focus-key={`checklist:${item.targetId}`}
  data-selection-key={selectionKey}
  data-selection-private="true"
  data-label-bound={labelCollaboration ? "true" : undefined}
  use:remoteSelectionRects={rowSelections}
  onfocusout={handleFocusOut}
  ondragstartcapture={(event) => {
    event.preventDefault();
    event.stopPropagation();
  }}
>
  {#if RichTextEditor}
    {#key labelRef ? `${labelRef.id}:${collaboration?.doc ? 1 : 0}` : (collaboration?.doc ?? null)}
      <div
        class="rich-text-section compact inline-only"
        class:read-only={!canEdit}
      >
        <div class="rich-text-editor">
          <div
            bind:this={contentEl}
            class="rich-text-content"
            role="textbox"
            aria-label={row.config.labelName}
            aria-multiline="false"
            contenteditable={canEdit ? "true" : "false"}
            tabindex={canEdit ? undefined : 0}
            spellcheck="true"
          ></div>
        </div>
        {#if shouldMountEditor && contentEl}
          <RichTextEditor
            mountTarget={contentEl}
            value={item.label}
            doc={null}
            collaboration={labelCollaboration}
            readOnly={!editable || !labelCollaboration}
            nativeSelection
            compact
            inlineOnly
            singleLine
            characterNavigation
            placeholder={row.config.labelName}
            ariaLabel={row.config.labelName}
            referenceOptions={row.config.linkOptions}
            users={row.config.users}
            groups={row.config.groups}
            currentUser={row.config.currentUser}
            referenceValueResolver={row.config.resolveReferenceValue}
            referencePropertyValueResolver={row.config
              .resolveReferencePropertyValue}
            onOpenReference={row.config.openDocumentReference}
            onOpenUser={row.config.openUser}
            loadReferenceTarget={row.config.loadReferenceTarget}
            onError={row.config.onError}
            referenceValues={row.referenceValues}
            onreferenceschange={(ids) => onReferencesChange(row.item, ids)}
            onpastechecklist={(entries) => onPasteEntries(row.item, entries)}
            onselectionhandle={handleLiveSelectionHandle}
            onNavigateSection={(direction, _sectionId, axis) =>
              axis
                ? onFocusAdjacent(
                    row.item,
                    direction === "previous" ? -1 : 1,
                    axis,
                  )
                : onFocusAdjacent(row.item, direction === "previous" ? -1 : 1)}
            onchange={() => {}}
            onEnter={() => onEnterItem(row.item)}
            onBackspaceStart={() =>
              onBackspaceItemStart ? onBackspaceItemStart(row.item) : false}
            onBackspaceEmpty={() => {
              if (!onBackspaceEmptyItem) return false;
              onBackspaceEmptyItem(row.item);
              return true;
            }}
          />
        {/if}
      </div>
    {/key}
  {:else}
    <div class="rich-text-loading skeleton" aria-hidden="true"></div>
  {/if}
  {#if activeGroupMention}
    <GroupMentionPopover
      groupName={activeGroupMention.name}
      members={activeGroupMembers}
      currentUserId={row.config.currentUser?.id ?? null}
      anchor={activeGroupMention.anchor}
      onOpenUser={row.config.openUser}
      onClose={() => {
        activeGroupMention = null;
      }}
    />
  {/if}
</div>
