<script lang="ts" module>
  import { cacheJson, readJson } from "@/lib/storage/jsonCache";

  const SHOW_RESOLVED_KEY = "commentsShowResolved";
  const showResolvedListeners = new Set<(value: boolean) => void>();

  function readShowResolvedPref(): boolean {
    return readJson<unknown>(SHOW_RESOLVED_KEY, false) === true;
  }

  function writeShowResolvedPref(next: boolean): void {
    cacheJson(SHOW_RESOLVED_KEY, next);
    for (const listener of showResolvedListeners) listener(next);
  }
</script>

<script lang="ts">
  import "@/styles/comments-block.css";
  import { tick } from "svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import { loadedRichTextEditor } from "@/lib/components/editor/lazyRichTextEditor.svelte";
  import type { DocumentId, SectionId, UserId } from "@/lib/models/ids";
  import {
    type CommentEntryState,
    type CommentsBlockConfig,
    commentBodyPlainText,
    commentThreads,
    formatCommentFullTime,
    formatCommentTime,
    MAX_COMMENT_LENGTH,
    MAX_COMMENTS_TITLE_LENGTH,
    normalizeCommentBody,
  } from "@/lib/models/page/comments";
  import type {
    ReferenceDocumentOption,
    ReferenceTargetDetails,
  } from "@/lib/models/page/referencePicker";
  import type { PageReference } from "@/lib/models/page/references";
  import type { UserDirectoryEntry } from "@/lib/models/types";
  import {
    type MentionGroup,
    type MentionUser,
    memberDisplayName,
  } from "@/lib/models/workspace/users";
  import type { ArrowAxis } from "@/lib/navigation/pageSectionFocus";
  import { jsonStorageKey } from "@/lib/storage/jsonCache";
  import { avatarColor } from "@/lib/utils/avatar";

  interface Props {
    commentsConfig: CommentsBlockConfig | null | undefined;
    comments: readonly CommentEntryState[];
    focusedCommentId?: string | null;
    sectionFocused?: boolean;
    canWrite?: boolean;
    currentUserId?: UserId | null;
    currentUser?: MentionUser | null;
    users?: readonly UserDirectoryEntry[];
    groups?: readonly MentionGroup[];
    linkOptions?: ReferenceDocumentOption[];
    referenceValues?: Record<string, string>;
    resolveReferenceValue?: (
      id: DocumentId,
      section: string,
    ) => Promise<string>;
    resolveReferencePropertyValue?: (
      id: DocumentId,
      property: string,
    ) => Promise<string>;
    openDocumentReference?: (
      id: DocumentId,
      section: string | null,
      property: string | null,
    ) => void;
    loadReferenceTarget?: (id: DocumentId) => Promise<ReferenceTargetDetails>;
    onError?: (message: string) => void;
    onReferencesChange?: (
      commentId: SectionId,
      references: PageReference[],
    ) => void;
    onAddComment?: (body: string, replyTo?: SectionId) => unknown;
    onEditComment?: (commentId: SectionId, body: string) => unknown;
    onToggleResolved?: (commentId: SectionId) => unknown;
    onToggleLike?: (commentId: SectionId) => unknown;
    onToggleDislike?: (commentId: SectionId) => unknown;
    onToggleReaction?: (commentId: SectionId, emoji: string) => unknown;
    onDeleteComment?: (commentId: SectionId) => unknown;
    onUpdateConfig?: (next: CommentsBlockConfig) => unknown;
    onOpenUser?: (userId: UserId) => void;
    onNavigate?: (direction: -1 | 1, axis: ArrowAxis) => void;
  }

  let {
    commentsConfig,
    comments,
    focusedCommentId = null,
    sectionFocused = false,
    canWrite = false,
    currentUserId = null,
    currentUser = null,
    users = [],
    groups = [],
    linkOptions,
    referenceValues,
    resolveReferenceValue,
    resolveReferencePropertyValue,
    openDocumentReference,
    loadReferenceTarget,
    onError,
    onReferencesChange,
    onAddComment,
    onEditComment,
    onToggleResolved,
    onToggleLike,
    onToggleDislike,
    onToggleReaction,
    onDeleteComment,
    onUpdateConfig,
    onOpenUser,
    onNavigate,
  }: Props = $props();

  const uid = $props.id();
  const RichTextEditor = $derived(loadedRichTextEditor());
  let showResolved = $state(readShowResolvedPref());

  $effect(() => {
    const sync = (value: boolean) => {
      showResolved = value;
    };
    showResolvedListeners.add(sync);
    return () => {
      showResolvedListeners.delete(sync);
    };
  });

  function handleWindowStorage(event: StorageEvent): void {
    if (event.key === null || event.key === jsonStorageKey(SHOW_RESOLVED_KEY)) {
      showResolved = readShowResolvedPref();
    }
  }

  function toggleShowResolved(): void {
    writeShowResolvedPref(!showResolved);
  }

  let cardEl = $state<HTMLElement | null>(null);
  let editingTitle = $state(false);
  let titleDraft = $state("");
  let savingTitle = $state(false);
  let titleInputEl = $state<HTMLInputElement | null>(null);
  let titleEditBtnEl = $state<HTMLButtonElement | null>(null);

  let editingCommentId = $state<SectionId | null>(null);
  let editDraft = $state("");
  let editError = $state("");
  let savingEdit = $state(false);
  let editTextareaEl = $state<HTMLTextAreaElement | null>(null);
  let editFormEl = $state<HTMLFormElement | null>(null);

  let replyingToId = $state<SectionId | null>(null);
  let replyDraft = $state("");
  let replyError = $state("");
  let submittingReply = $state(false);
  let replyEpoch = $state(0);
  let replyTextareaEl = $state<HTMLTextAreaElement | null>(null);
  let replyFormEl = $state<HTMLFormElement | null>(null);

  let composerDraft = $state("");
  let composerError = $state("");
  let submitting = $state(false);
  let composerEpoch = $state(0);
  let composerTextareaEl = $state<HTMLTextAreaElement | null>(null);
  let composerFormEl = $state<HTMLFormElement | null>(null);

  let emojiPickerState = $state<{
    commentId: SectionId;
    anchor: HTMLElement;
    x: number;
    y: number;
  } | null>(null);

  const editButtonById = new Map<SectionId, HTMLButtonElement>();
  const replyButtonById = new Map<SectionId, HTMLButtonElement>();
  const reactButtonById = new Map<SectionId, HTMLButtonElement>();
  const reportedRefIds = new Set<SectionId>();

  function reportCommentReferences(
    commentId: SectionId,
    refs: PageReference[],
  ): void {
    if (refs.length > 0) reportedRefIds.add(commentId);
    else reportedRefIds.delete(commentId);
    onReferencesChange?.(commentId, refs);
  }

  function registerEditButton(node: HTMLButtonElement, id: SectionId) {
    editButtonById.set(id, node);
    return {
      destroy() {
        if (editButtonById.get(id) === node) editButtonById.delete(id);
      },
    };
  }

  function registerReplyButton(node: HTMLButtonElement, id: SectionId) {
    replyButtonById.set(id, node);
    return {
      destroy() {
        if (replyButtonById.get(id) === node) replyButtonById.delete(id);
      },
    };
  }

  function registerReactButton(node: HTMLButtonElement, id: SectionId) {
    reactButtonById.set(id, node);
    return {
      destroy() {
        if (reactButtonById.get(id) === node) reactButtonById.delete(id);
      },
    };
  }
  $effect(() => {
    if (!canWrite) {
      if (editingTitle) editingTitle = false;
      if (editingCommentId !== null) {
        editingCommentId = null;
        editDraft = "";
        editError = "";
      }
      if (replyingToId !== null) {
        replyingToId = null;
        replyDraft = "";
        replyError = "";
      }
      if (emojiPickerState !== null) emojiPickerState = null;
    }
  });
  $effect(() => {
    const visibleIds = new Set<SectionId>();
    for (const thread of visibleThreads) {
      visibleIds.add(thread.comment.id);
      for (const reply of thread.replies) visibleIds.add(reply.id);
    }
    for (const id of [...reportedRefIds]) {
      if (!visibleIds.has(id)) {
        reportedRefIds.delete(id);
        onReferencesChange?.(id, []);
      }
    }
  });
  $effect(() => {
    return () => {
      for (const id of [...reportedRefIds]) {
        reportedRefIds.delete(id);
        onReferencesChange?.(id, []);
      }
    };
  });
  $effect(() => {
    const activeEdit = editingCommentId;
    const activeReply = replyingToId;
    if (!activeEdit && !activeReply) return;

    const handleKeydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key !== "Escape") return;
      if (event.isComposing || event.keyCode === 229) return;
      const target = event.target instanceof Element ? event.target : null;
      if (
        target?.closest(".mention-picker, .reference-picker, .slash-picker")
      ) {
        return;
      }
      if (activeEdit && editFormEl && target && editFormEl.contains(target)) {
        event.preventDefault();
        event.stopPropagation();
        void cancelEditingComment();
        return;
      }
      if (
        activeReply &&
        replyFormEl &&
        target &&
        replyFormEl.contains(target)
      ) {
        event.preventDefault();
        event.stopPropagation();
        void cancelReplying();
      }
    };
    document.addEventListener("keydown", handleKeydown);
    return () => {
      document.removeEventListener("keydown", handleKeydown);
    };
  });

  const userById = $derived(new Map(users.map((entry) => [entry.id, entry])));
  const mentionUsers = $derived<MentionUser[]>([...users]);
  const activeUserId = $derived<UserId | null>(
    currentUserId ?? (currentUser?.id as UserId | undefined) ?? null,
  );
  const effectiveCurrentUser = $derived<MentionUser | null>(
    currentUser ?? (activeUserId ? (userById.get(activeUserId) ?? null) : null),
  );

  const displayTitle = $derived(commentsConfig?.title?.trim() || "Comments");
  const threads = $derived(commentThreads(comments));
  const resolvedCount = $derived(
    comments.filter((comment) => comment.resolved === true).length,
  );
  const visibleThreads = $derived.by(() => {
    if (showResolved || resolvedCount === 0) return threads;
    return threads
      .filter(
        (thread) =>
          thread.comment.resolved !== true ||
          (focusedCommentId !== null &&
            (thread.comment.id === focusedCommentId ||
              thread.replies.some((reply) => reply.id === focusedCommentId))),
      )
      .map((thread) => ({
        comment: thread.comment,
        replies: thread.replies.filter(
          (reply) =>
            reply.resolved !== true ||
            (focusedCommentId !== null && reply.id === focusedCommentId),
        ),
      }));
  });

  function resolveMember(userId: UserId): {
    name: string;
    avatarUrl: string | null;
  } {
    const user = userById.get(userId);
    if (!user) return { name: "Unknown member", avatarUrl: null };
    return {
      name: memberDisplayName(user) || user.username || "Unknown member",
      avatarUrl: user.avatar_url ?? null,
    };
  }

  function formatMemberList(userIds: readonly UserId[]): string {
    if (userIds.length === 0) return "";
    const names = userIds.map((id) => resolveMember(id).name);
    if (names.length <= 5) return names.join(", ");
    return `${names.slice(0, 5).join(", ")} and ${names.length - 5} more`;
  }

  const currentUserInfo = $derived.by(() => {
    if (!activeUserId) return null;
    const user = userById.get(activeUserId);
    return {
      id: activeUserId,
      name: user ? memberDisplayName(user) || user.username || "You" : "You",
      avatarUrl: user?.avatar_url ?? null,
    };
  });

  function isImeConfirm(event: KeyboardEvent): boolean {
    return event.isComposing || event.keyCode === 229;
  }

  function focusEditorInside(container: HTMLElement | null): void {
    const editorEl = container?.querySelector<HTMLElement>(
      ".rich-text-content, textarea",
    );
    editorEl?.focus();
  }

  async function startEditingTitle(): Promise<void> {
    if (!canWrite || !onUpdateConfig) return;
    titleDraft = commentsConfig?.title ?? "";
    editingTitle = true;
    await tick();
    titleInputEl?.focus();
    titleInputEl?.select();
  }

  async function cancelEditingTitle(): Promise<void> {
    editingTitle = false;
    await tick();
    titleEditBtnEl?.focus();
  }

  async function submitTitle(event?: SubmitEvent): Promise<void> {
    event?.preventDefault();
    if (!canWrite || !onUpdateConfig || savingTitle) return;
    const trimmed = titleDraft.trim();
    if (trimmed.length > MAX_COMMENTS_TITLE_LENGTH) return;
    savingTitle = true;
    try {
      await onUpdateConfig(trimmed === "" ? {} : { title: trimmed });
      editingTitle = false;
      await tick();
      titleEditBtnEl?.focus();
    } finally {
      savingTitle = false;
    }
  }

  function handleTitleKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      if (isImeConfirm(event)) return;
      event.preventDefault();
      event.stopPropagation();
      void cancelEditingTitle();
      return;
    }
    if (event.key === "Enter") {
      if (isImeConfirm(event)) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      void submitTitle();
    }
  }

  function handleTitleActionEscape(event: KeyboardEvent): void {
    if (event.key !== "Escape" || isImeConfirm(event)) return;
    event.preventDefault();
    event.stopPropagation();
    void cancelEditingTitle();
  }

  async function startEditingComment(
    comment: CommentEntryState,
  ): Promise<void> {
    if (!canWrite || !onEditComment) return;
    editingCommentId = comment.id;
    editDraft = comment.body;
    editError = "";
    await tick();
    if (editTextareaEl) {
      editTextareaEl.focus();
      const end = editTextareaEl.value.length;
      editTextareaEl.setSelectionRange(end, end);
    } else {
      focusEditorInside(editFormEl);
    }
  }

  async function cancelEditingComment(): Promise<void> {
    const restoreId = editingCommentId;
    editingCommentId = null;
    editDraft = "";
    editError = "";
    if (restoreId) {
      await tick();
      editButtonById.get(restoreId)?.focus();
    }
  }

  async function submitEditComment(event?: SubmitEvent): Promise<void> {
    event?.preventDefault();
    if (!canWrite || !onEditComment || !editingCommentId || savingEdit) return;
    const normalized = normalizeCommentBody(editDraft);
    if (normalized === null) {
      const plainLen = commentBodyPlainText(editDraft).length;
      editError =
        plainLen === 0
          ? "Comment cannot be empty."
          : `Comment must be ${MAX_COMMENT_LENGTH} characters or fewer.`;
      if (editTextareaEl) editTextareaEl.focus();
      else focusEditorInside(editFormEl);
      return;
    }
    savingEdit = true;
    editError = "";
    const targetId = editingCommentId;
    try {
      const result = await onEditComment(targetId, normalized);
      if (result !== false) {
        editingCommentId = null;
        editDraft = "";
        await tick();
        editButtonById.get(targetId)?.focus();
      }
    } finally {
      savingEdit = false;
    }
  }

  function handleEditTextareaKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      if (isImeConfirm(event)) return;
      event.preventDefault();
      event.stopPropagation();
      void cancelEditingComment();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      if (isImeConfirm(event)) return;
      event.preventDefault();
      void submitEditComment();
    }
  }

  function handleEditActionEscape(event: KeyboardEvent): void {
    if (event.key !== "Escape" || isImeConfirm(event)) return;
    event.preventDefault();
    event.stopPropagation();
    void cancelEditingComment();
  }

  async function startReplying(commentId: SectionId): Promise<void> {
    if (!canWrite || !onAddComment) return;
    if (replyingToId === commentId) {
      await cancelReplying();
      return;
    }
    replyingToId = commentId;
    replyDraft = "";
    replyError = "";
    replyEpoch += 1;
    await tick();
    if (replyTextareaEl) replyTextareaEl.focus();
    else focusEditorInside(replyFormEl);
  }

  async function cancelReplying(): Promise<void> {
    const restoreId = replyingToId;
    replyingToId = null;
    replyDraft = "";
    replyError = "";
    if (restoreId) {
      await tick();
      replyButtonById.get(restoreId)?.focus();
    }
  }

  async function submitReply(
    event?: SubmitEvent,
    options?: { fromEnter?: boolean },
  ): Promise<void> {
    event?.preventDefault();
    if (!canWrite || !onAddComment || !replyingToId || submittingReply) return;
    const normalized = normalizeCommentBody(replyDraft);
    if (normalized === null) {
      const plainLen = commentBodyPlainText(replyDraft).length;
      if (plainLen === 0 && options?.fromEnter) return;
      replyError =
        plainLen === 0
          ? "Enter a reply before posting."
          : `Reply must be ${MAX_COMMENT_LENGTH} characters or fewer.`;
      if (replyTextareaEl) replyTextareaEl.focus();
      else focusEditorInside(replyFormEl);
      return;
    }
    submittingReply = true;
    replyError = "";
    const parentId = replyingToId;
    try {
      const result = await onAddComment(normalized, parentId);
      if (result !== null && result !== false) {
        replyingToId = null;
        replyDraft = "";
        replyEpoch += 1;
        await tick();
        replyButtonById.get(parentId)?.focus();
      }
    } finally {
      submittingReply = false;
    }
  }

  function handleReplyTextareaKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      if (isImeConfirm(event)) return;
      event.preventDefault();
      event.stopPropagation();
      void cancelReplying();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      if (isImeConfirm(event)) return;
      event.preventDefault();
      void submitReply(undefined, { fromEnter: true });
    }
  }

  function handleReplyActionEscape(event: KeyboardEvent): void {
    if (event.key !== "Escape" || isImeConfirm(event)) return;
    event.preventDefault();
    event.stopPropagation();
    void cancelReplying();
  }

  async function submitComposer(
    event?: SubmitEvent,
    options?: { fromEnter?: boolean },
  ): Promise<void> {
    event?.preventDefault();
    if (!canWrite || !onAddComment || submitting) return;
    const normalized = normalizeCommentBody(composerDraft);
    if (normalized === null) {
      const plainLen = commentBodyPlainText(composerDraft).length;
      if (plainLen === 0 && options?.fromEnter) return;
      composerError =
        plainLen === 0
          ? "Enter a comment before posting."
          : `Comment must be ${MAX_COMMENT_LENGTH} characters or fewer.`;
      if (composerTextareaEl) composerTextareaEl.focus();
      else focusEditorInside(composerFormEl);
      return;
    }
    submitting = true;
    composerError = "";
    try {
      const result = await onAddComment(normalized);
      if (result !== null && result !== false) {
        composerDraft = "";
        composerEpoch += 1;
        await tick();
        focusEditorInside(composerFormEl);
      }
    } finally {
      submitting = false;
    }
  }

  function handleComposerTextareaKeydown(event: KeyboardEvent): void {
    if (event.key === "Enter" && !event.shiftKey) {
      if (isImeConfirm(event)) return;
      event.preventDefault();
      void submitComposer(undefined, { fromEnter: true });
    }
  }

  async function pickReaction(
    commentId: SectionId,
    emoji: string,
  ): Promise<void> {
    emojiPickerState = null;
    if (emoji) {
      await onToggleReaction?.(commentId, emoji);
    }
    await tick();
    reactButtonById.get(commentId)?.focus();
  }

  function openFullEmojiPicker(
    commentId: SectionId,
    anchor: HTMLElement,
  ): void {
    if (emojiPickerState?.commentId === commentId) {
      void closeFullEmojiPicker();
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const viewportW = typeof window !== "undefined" ? window.innerWidth : 1024;
    const viewportH = typeof window !== "undefined" ? window.innerHeight : 768;
    const pickerW = Math.min(336, viewportW - 16);
    const pickerH = Math.min(380, viewportH - 56);
    const x = Math.max(8, Math.min(rect.left, viewportW - pickerW - 8));
    const belowY = rect.bottom + 6;
    const flipAbove =
      belowY + pickerH > viewportH - 8 && rect.top > viewportH - rect.bottom;
    const rawY = flipAbove ? rect.top - pickerH - 6 : belowY;
    const y = Math.max(8, Math.min(rawY, Math.max(8, viewportH - pickerH - 8)));
    emojiPickerState = { commentId, anchor, x, y };
  }

  async function closeFullEmojiPicker(): Promise<void> {
    const restoreId = emojiPickerState?.commentId ?? null;
    emojiPickerState = null;
    if (restoreId) {
      await tick();
      reactButtonById.get(restoreId)?.focus();
    }
  }

  function handleCardKeydown(event: KeyboardEvent): void {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      emojiPickerState !== null
    ) {
      return;
    }
    const key = event.key;
    if (
      key !== "ArrowUp" &&
      key !== "ArrowDown" &&
      key !== "ArrowLeft" &&
      key !== "ArrowRight"
    ) {
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    if (!target || !cardEl) return;
    const interactiveOrEditable = target.closest(
      'input, textarea, select, [contenteditable="true"], .comments-composer, .comments-edit-form, .comments-reply-form, .comments-title-form, .floating, .mention-picker, .reference-picker, .slash-picker, [role="dialog"], [role="menu"], [role="listbox"]',
    );
    if (interactiveOrEditable && cardEl.contains(interactiveOrEditable)) {
      return;
    }
    const items = [
      ...cardEl.querySelectorAll<HTMLElement>("[data-comment-id]"),
    ];
    const direction: -1 | 1 =
      key === "ArrowDown" || key === "ArrowRight" ? 1 : -1;
    const axis: ArrowAxis =
      key === "ArrowLeft" || key === "ArrowRight" ? "character" : "line";
    const currentItem = target.closest<HTMLElement>("[data-comment-id]");
    event.preventDefault();
    event.stopPropagation();
    if (items.length === 0) {
      onNavigate?.(direction, axis);
      return;
    }
    if (!currentItem) {
      const targetItem = direction > 0 ? items[0] : items[items.length - 1];
      targetItem?.focus({ preventScroll: true });
      targetItem?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    const index = items.indexOf(currentItem);
    if (index < 0) return;
    const next = items[index + direction];
    if (next) {
      next.focus({ preventScroll: true });
      next.scrollIntoView?.({ block: "nearest" });
      return;
    }
    onNavigate?.(direction, axis);
  }

  $effect(() => {
    const el = cardEl;
    if (!el) return;
    el.addEventListener("keydown", handleCardKeydown, true);
    return () => {
      el.removeEventListener("keydown", handleCardKeydown, true);
    };
  });

  const composerPlainLength = $derived(
    commentBodyPlainText(composerDraft).length,
  );
  const editPlainLength = $derived(commentBodyPlainText(editDraft).length);
  const replyPlainLength = $derived(commentBodyPlainText(replyDraft).length);
</script>

<svelte:window onstorage={handleWindowStorage} />

{#snippet commentEntry(comment: CommentEntryState, isReply: boolean)}
  {@const author = resolveMember(comment.author)}
  {@const likedByMe =
    activeUserId !== null && comment.likes.includes(activeUserId)}
  {@const dislikedByMe =
    activeUserId !== null && comment.dislikes.includes(activeUserId)}
  {@const likeTooltip =
    comment.likes.length > 0
      ? `Liked by ${formatMemberList(comment.likes)}`
      : "Like"}
  {@const likeAriaLabel = likedByMe
    ? `Unlike comment by ${author.name}${comment.likes.length > 0 ? ` (${comment.likes.length})` : ""}`
    : `Like comment by ${author.name}${comment.likes.length > 0 ? ` (${comment.likes.length})` : ""}`}
  {@const dislikeTooltip =
    comment.dislikes.length > 0
      ? `Disliked by ${formatMemberList(comment.dislikes)}`
      : "Dislike"}
  {@const dislikeAriaLabel = dislikedByMe
    ? `Remove dislike on comment by ${author.name}${comment.dislikes.length > 0 ? ` (${comment.dislikes.length})` : ""}`
    : `Dislike comment by ${author.name}${comment.dislikes.length > 0 ? ` (${comment.dislikes.length})` : ""}`}
  <div class="comments-item-header">
    <div class="comments-author-meta">
      <span class="comments-author-group">
        <span
          class="comments-avatar"
          class:comments-avatar-sm={isReply}
          aria-hidden="true"
          style:background={avatarColor(comment.author)}
          style:color="#fff"
        >
          <MemberAvatar name={author.name} avatarUrl={author.avatarUrl} />
        </span>
        {#if onOpenUser}
          <button
            type="button"
            class="comments-author-btn"
            onclick={() => onOpenUser(comment.author)}
          >
            <span class="comments-author-name">{author.name}</span>
          </button>
        {:else}
          <span class="comments-author-static">
            <span class="comments-author-name">{author.name}</span>
          </span>
        {/if}
      </span>

      <div class="comments-meta">
        <time
          class="comments-time"
          datetime={comment.createdAt}
          title={formatCommentFullTime(comment.createdAt)}
        >
          {formatCommentTime(comment.createdAt)}
        </time>
        {#if comment.editedAt}
          <span
            class="comments-edited"
            title={formatCommentFullTime(comment.editedAt)}
          >
            (edited)
          </span>
        {/if}
        {#if comment.resolved}
          <span class="comments-resolved-badge">
            <Icon name="check" size={12} />
            Resolved
          </span>
        {/if}
      </div>
    </div>

    {#if canWrite && editingCommentId !== comment.id}
      <div class="comments-item-actions">
        {#if !isReply && onToggleResolved}
          <button
            type="button"
            class="comments-icon-btn"
            class:is-active={comment.resolved === true}
            aria-label={comment.resolved
              ? `Reopen comment by ${author.name}`
              : `Resolve comment by ${author.name}`}
            title={comment.resolved ? "Reopen comment" : "Resolve comment"}
            onclick={() => void onToggleResolved(comment.id)}
          >
            <Icon name="check" size={14} />
          </button>
        {/if}
        {#if onEditComment}
          <button
            use:registerEditButton={comment.id}
            type="button"
            class="comments-icon-btn"
            aria-label={`Edit comment by ${author.name}`}
            title="Edit comment"
            onclick={() => void startEditingComment(comment)}
          >
            <Icon name="pencil" size={14} />
          </button>
        {/if}
        {#if onDeleteComment}
          <button
            type="button"
            class="comments-icon-btn comments-icon-btn-danger"
            aria-label={`Delete comment by ${author.name}`}
            title="Delete comment"
            onclick={() => void onDeleteComment(comment.id)}
          >
            <Icon name="trash" size={14} />
          </button>
        {/if}
      </div>
    {/if}
  </div>

  {#if canWrite && editingCommentId === comment.id}
    <form
      class="comments-edit-form"
      bind:this={editFormEl}
      onsubmit={submitEditComment}
    >
      {#if RichTextEditor}
        <span class="comments-field-label">Edit comment</span>
        <div class="comments-rich-input" class:is-invalid={editError !== ""}>
          <RichTextEditor
            value={editDraft}
            collaboration={null}
            compact
            singleLine
            placeholder="Edit comment…"
            ariaLabel="Edit comment"
            referenceOptions={linkOptions}
            users={mentionUsers}
            {groups}
            currentUser={effectiveCurrentUser}
            {referenceValues}
            referenceValueResolver={resolveReferenceValue}
            referencePropertyValueResolver={resolveReferencePropertyValue}
            onOpenReference={openDocumentReference}
            {onOpenUser}
            {loadReferenceTarget}
            {onError}
            onchange={(html) => {
              editDraft = html;
              if (editError) editError = "";
            }}
            onEnter={(html) => {
              editDraft = html;
              void submitEditComment();
              return "keep";
            }}
            onEscape={() => void cancelEditingComment()}
          />
        </div>
      {:else}
        <label class="comments-field-label" for={`${uid}-edit-${comment.id}`}>
          Edit comment
        </label>
        <textarea
          bind:this={editTextareaEl}
          id={`${uid}-edit-${comment.id}`}
          class="comments-textarea"
          rows="2"
          maxlength={MAX_COMMENT_LENGTH}
          aria-invalid={editError ? "true" : undefined}
          aria-describedby={editError
            ? `${uid}-edit-err-${comment.id}`
            : undefined}
          bind:value={editDraft}
          oninput={() => {
            if (editError) editError = "";
          }}
          onkeydown={handleEditTextareaKeydown}></textarea>
      {/if}
      <div class:visually-hidden={!editError} role="alert">
        {#if editError}
          <p id={`${uid}-edit-err-${comment.id}`} class="comments-field-error">
            {editError}
          </p>
        {/if}
      </div>
      <div class="comments-form-footer">
        <span class="comments-char-count">
          {editPlainLength}/{MAX_COMMENT_LENGTH}
        </span>
        <div class="comments-form-actions">
          <button
            type="button"
            class="secondary small comments-action-btn"
            onclick={() => void cancelEditingComment()}
            onkeydown={handleEditActionEscape}
          >
            Cancel
          </button>
          <button
            type="submit"
            class="small comments-action-btn"
            disabled={savingEdit}
            onkeydown={handleEditActionEscape}
          >
            Save
          </button>
        </div>
      </div>
    </form>
  {:else}
    {#if RichTextEditor}
      <div class="comments-body-rich">
        <RichTextEditor
          value={comment.body}
          collaboration={null}
          readOnly
          compact
          nativeSelection
          referenceOptions={linkOptions}
          users={mentionUsers}
          {groups}
          currentUser={effectiveCurrentUser}
          {referenceValues}
          referenceValueResolver={resolveReferenceValue}
          referencePropertyValueResolver={resolveReferencePropertyValue}
          onOpenReference={openDocumentReference}
          {onOpenUser}
          {loadReferenceTarget}
          onreferenceschange={onReferencesChange
            ? (refs) =>
                reportCommentReferences(
                  comment.id,
                  refs.map((ref) => ({
                    id: ref.id,
                    section: ref.section,
                    property: ref.property,
                  })),
                )
            : undefined}
          onchange={() => {}}
        />
      </div>
    {:else}
      <p class="comments-body">{commentBodyPlainText(comment.body)}</p>
    {/if}

    <div class="comments-footer-bar">
      {#if canWrite && onToggleLike}
        <button
          type="button"
          class="comments-reaction-btn comments-like-btn"
          class:is-active={likedByMe}
          aria-pressed={likedByMe}
          aria-label={likeAriaLabel}
          title={likeTooltip}
          onclick={() => void onToggleLike(comment.id)}
        >
          <Icon name={likedByMe ? "thumbs-up-filled" : "thumbs-up"} size={16} />
          {#if comment.likes.length > 0}
            <span class="comments-reaction-count">{comment.likes.length}</span>
          {/if}
        </button>
      {:else if comment.likes.length > 0}
        <span
          class="comments-reaction-pill comments-like-pill"
          title={likeTooltip}
        >
          <span class="visually-hidden">{likeTooltip}</span>
          <Icon name="thumbs-up-filled" size={16} />
          <span class="comments-reaction-count" aria-hidden="true">
            {comment.likes.length}
          </span>
        </span>
      {/if}

      {#if canWrite && onToggleDislike}
        <button
          type="button"
          class="comments-reaction-btn comments-dislike-btn"
          class:is-active={dislikedByMe}
          aria-pressed={dislikedByMe}
          aria-label={dislikeAriaLabel}
          title={dislikeTooltip}
          onclick={() => void onToggleDislike(comment.id)}
        >
          <Icon
            name={dislikedByMe ? "thumbs-down-filled" : "thumbs-down"}
            size={16}
          />
          {#if comment.dislikes.length > 0}
            <span class="comments-reaction-count">
              {comment.dislikes.length}
            </span>
          {/if}
        </button>
      {:else if comment.dislikes.length > 0}
        <span
          class="comments-reaction-pill comments-dislike-pill"
          title={dislikeTooltip}
        >
          <span class="visually-hidden">{dislikeTooltip}</span>
          <Icon name="thumbs-down-filled" size={16} />
          <span class="comments-reaction-count" aria-hidden="true">
            {comment.dislikes.length}
          </span>
        </span>
      {/if}

      {#each comment.reactions as reaction (reaction.emoji)}
        {@const reactedByMe =
          activeUserId !== null && reaction.users.includes(activeUserId)}
        {@const reactorList = formatMemberList(reaction.users)}
        {@const reactionTitle = `${reaction.emoji} ${reactorList}`}
        {@const reactionAriaLabel = `${reactedByMe ? "Remove" : "Add"} ${reaction.emoji} reaction on comment by ${author.name} (${reaction.users.length})`}
        {#if canWrite && onToggleReaction}
          <button
            type="button"
            class="comments-reaction-btn"
            class:is-active={reactedByMe}
            aria-pressed={reactedByMe}
            aria-label={reactionAriaLabel}
            title={reactionTitle}
            onclick={() => void onToggleReaction(comment.id, reaction.emoji)}
          >
            <span class="comments-reaction-emoji" aria-hidden="true">
              {reaction.emoji}
            </span>
            <span class="comments-reaction-count">{reaction.users.length}</span>
          </button>
        {:else}
          <span class="comments-reaction-pill" title={reactionTitle}>
            <span class="visually-hidden">{reactionTitle}</span>
            <span class="comments-reaction-emoji" aria-hidden="true">
              {reaction.emoji}
            </span>
            <span class="comments-reaction-count" aria-hidden="true">
              {reaction.users.length}
            </span>
          </span>
        {/if}
      {/each}

      {#if canWrite && onToggleReaction}
        <button
          use:registerReactButton={comment.id}
          type="button"
          class="comments-reaction-add-btn"
          aria-label={`Add reaction to comment by ${author.name}`}
          aria-expanded={emojiPickerState?.commentId === comment.id}
          title="Add reaction"
          onclick={(event) =>
            openFullEmojiPicker(comment.id, event.currentTarget)}
        >
          <Icon name="smile" size={16} />
        </button>
      {/if}

      {#if !isReply && canWrite && onAddComment}
        <button
          use:registerReplyButton={comment.id}
          type="button"
          class="comments-reply-trigger"
          aria-label={`Reply to comment by ${author.name}`}
          aria-expanded={replyingToId === comment.id}
          onclick={() => void startReplying(comment.id)}
        >
          <Icon name="reply" size={14} />
          <span>Reply</span>
        </button>
      {/if}
    </div>
  {/if}
{/snippet}

<article
  bind:this={cardEl}
  class="comments-card"
  class:is-focused={sectionFocused}
  tabindex="-1"
  aria-labelledby={`${uid}-heading`}
>
  <header class="comments-header">
    <div class="comments-heading-group">
      <span class="comments-header-icon" aria-hidden="true">
        <Icon name="comment" size={16} />
      </span>

      {#if canWrite && editingTitle}
        <form class="comments-title-form" onsubmit={submitTitle}>
          <label class="visually-hidden" for={`${uid}-title-input`}>
            Section title
          </label>
          <input
            bind:this={titleInputEl}
            id={`${uid}-title-input`}
            type="text"
            class="comments-title-input"
            maxlength={MAX_COMMENTS_TITLE_LENGTH}
            placeholder="Comments"
            bind:value={titleDraft}
            onkeydown={handleTitleKeydown}
          />
          <button
            type="submit"
            class="small comments-action-btn"
            disabled={savingTitle}
            onkeydown={handleTitleActionEscape}
          >
            Save
          </button>
          <button
            type="button"
            class="secondary small comments-action-btn"
            onclick={() => void cancelEditingTitle()}
            onkeydown={handleTitleActionEscape}
          >
            Cancel
          </button>
        </form>
      {:else}
        <h3 id={`${uid}-heading`} class="comments-title">{displayTitle}</h3>
        <span class="comments-count">
          {comments.length}<span class="visually-hidden">
            {comments.length === 1 ? " comment" : " comments"}
          </span>
        </span>
        {#if canWrite && onUpdateConfig}
          <button
            bind:this={titleEditBtnEl}
            type="button"
            class="comments-icon-btn"
            aria-label="Edit section title"
            title="Edit section title"
            onclick={() => void startEditingTitle()}
          >
            <Icon name="pencil" size={15} />
          </button>
        {/if}
      {/if}
    </div>

    {#if resolvedCount > 0}
      <button
        type="button"
        class="comments-filter-toggle secondary small"
        aria-pressed={showResolved}
        onclick={toggleShowResolved}
      >
        {showResolved
          ? `Hide resolved (${resolvedCount})`
          : `Show resolved (${resolvedCount})`}
      </button>
    {/if}
  </header>

  {#if comments.length === 0}
    <p class="comments-empty">No comments yet.</p>
  {:else if visibleThreads.length === 0}
    <p class="comments-empty">All comments are resolved.</p>
  {:else}
    <ol class="comments-list" role="list">
      {#each visibleThreads as thread (thread.comment.id)}
        <li
          class="comments-item"
          class:is-resolved={thread.comment.resolved === true}
          class:is-focused={focusedCommentId === thread.comment.id}
          tabindex="-1"
          data-comment-id={thread.comment.id}
          data-own-comment={activeUserId !== null &&
          thread.comment.author === activeUserId
            ? "true"
            : undefined}
        >
          {@render commentEntry(thread.comment, false)}

          {#if thread.replies.length > 0}
            <ol
              class="comments-replies"
              role="list"
              aria-label={`Replies to ${resolveMember(thread.comment.author).name}`}
            >
              {#each thread.replies as reply (reply.id)}
                <li
                  class="comments-reply-item"
                  class:is-focused={focusedCommentId === reply.id}
                  tabindex="-1"
                  data-comment-id={reply.id}
                  data-own-comment={activeUserId !== null &&
                  reply.author === activeUserId
                    ? "true"
                    : undefined}
                >
                  {@render commentEntry(reply, true)}
                </li>
              {/each}
            </ol>
          {/if}

          {#if canWrite && onAddComment && replyingToId === thread.comment.id}
            <form
              class="comments-reply-form"
              bind:this={replyFormEl}
              onsubmit={submitReply}
            >
              {#if RichTextEditor}
                <span class="comments-field-label">Write a reply</span>
                {#key replyEpoch}
                  <div
                    class="comments-rich-input"
                    class:is-invalid={replyError !== ""}
                  >
                    <RichTextEditor
                      value={replyDraft}
                      collaboration={null}
                      compact
                      singleLine
                      placeholder="Write a reply…"
                      ariaLabel="Write a reply"
                      referenceOptions={linkOptions}
                      users={mentionUsers}
                      {groups}
                      currentUser={effectiveCurrentUser}
                      {referenceValues}
                      referenceValueResolver={resolveReferenceValue}
                      referencePropertyValueResolver={resolveReferencePropertyValue}
                      onOpenReference={openDocumentReference}
                      {onOpenUser}
                      {loadReferenceTarget}
                      {onError}
                      onchange={(html) => {
                        replyDraft = html;
                        if (replyError) replyError = "";
                      }}
                      onEnter={(html) => {
                        replyDraft = html;
                        void submitReply(undefined, { fromEnter: true });
                        return "keep";
                      }}
                      onEscape={() => void cancelReplying()}
                    />
                  </div>
                {/key}
              {:else}
                <label
                  class="comments-field-label"
                  for={`${uid}-reply-${thread.comment.id}`}
                >
                  Write a reply
                </label>
                <textarea
                  bind:this={replyTextareaEl}
                  id={`${uid}-reply-${thread.comment.id}`}
                  class="comments-textarea"
                  rows="2"
                  maxlength={MAX_COMMENT_LENGTH}
                  placeholder="Write a reply…"
                  aria-invalid={replyError ? "true" : undefined}
                  aria-describedby={replyError
                    ? `${uid}-reply-err-${thread.comment.id}`
                    : undefined}
                  bind:value={replyDraft}
                  oninput={() => {
                    if (replyError) replyError = "";
                  }}
                  onkeydown={handleReplyTextareaKeydown}></textarea>
              {/if}
              <div class:visually-hidden={!replyError} role="alert">
                {#if replyError}
                  <p
                    id={`${uid}-reply-err-${thread.comment.id}`}
                    class="comments-field-error"
                  >
                    {replyError}
                  </p>
                {/if}
              </div>
              <div class="comments-form-footer">
                {#if replyPlainLength > MAX_COMMENT_LENGTH - 400}
                  <span class="comments-char-count">
                    {replyPlainLength}/{MAX_COMMENT_LENGTH}
                  </span>
                {:else}
                  <span class="comments-shortcut-hint">
                    Enter to reply · Shift+Enter for new line
                  </span>
                {/if}
                <div class="comments-form-actions">
                  <button
                    type="button"
                    class="secondary small comments-action-btn"
                    onclick={() => void cancelReplying()}
                    onkeydown={handleReplyActionEscape}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    class="small comments-action-btn"
                    disabled={submittingReply}
                    onkeydown={handleReplyActionEscape}
                  >
                    Reply
                  </button>
                </div>
              </div>
            </form>
          {/if}
        </li>
      {/each}
    </ol>
  {/if}

  {#if canWrite}
    <form
      class="comments-composer"
      bind:this={composerFormEl}
      onsubmit={submitComposer}
    >
      <div class="comments-composer-row">
        {#if currentUserInfo}
          <span
            class="comments-avatar comments-composer-avatar"
            aria-hidden="true"
            style:background={avatarColor(currentUserInfo.id)}
            style:color="#fff"
          >
            <MemberAvatar
              name={currentUserInfo.name}
              avatarUrl={currentUserInfo.avatarUrl}
            />
          </span>
        {/if}
        <div class="comments-composer-field">
          {#if RichTextEditor}
            <span class="comments-field-label">Add a comment</span>
            {#key composerEpoch}
              <div
                class="comments-rich-input"
                class:is-invalid={composerError !== ""}
              >
                <RichTextEditor
                  value={composerDraft}
                  collaboration={null}
                  compact
                  singleLine
                  placeholder="Write a comment… (@ to mention, $ to reference)"
                  ariaLabel="Add a comment"
                  referenceOptions={linkOptions}
                  users={mentionUsers}
                  {groups}
                  currentUser={effectiveCurrentUser}
                  {referenceValues}
                  referenceValueResolver={resolveReferenceValue}
                  referencePropertyValueResolver={resolveReferencePropertyValue}
                  onOpenReference={openDocumentReference}
                  {onOpenUser}
                  {loadReferenceTarget}
                  {onError}
                  onchange={(html) => {
                    composerDraft = html;
                    if (composerError) composerError = "";
                  }}
                  onEnter={(html) => {
                    composerDraft = html;
                    void submitComposer(undefined, { fromEnter: true });
                    return "keep";
                  }}
                />
              </div>
            {/key}
          {:else}
            <label class="comments-field-label" for={`${uid}-composer`}>
              Add a comment
            </label>
            <textarea
              bind:this={composerTextareaEl}
              id={`${uid}-composer`}
              class="comments-textarea"
              rows="2"
              maxlength={MAX_COMMENT_LENGTH}
              placeholder="Write a comment…"
              aria-invalid={composerError ? "true" : undefined}
              aria-describedby={composerError
                ? `${uid}-composer-error`
                : `${uid}-composer-hint`}
              bind:value={composerDraft}
              oninput={() => {
                if (composerError) composerError = "";
              }}
              onkeydown={handleComposerTextareaKeydown}></textarea>
          {/if}
          <div class:visually-hidden={!composerError} role="alert">
            {#if composerError}
              <p id={`${uid}-composer-error`} class="comments-field-error">
                {composerError}
              </p>
            {/if}
          </div>
          <div class="comments-form-footer">
            <span id={`${uid}-composer-hint`} class="comments-shortcut-hint">
              Enter to post · Shift+Enter for new line
            </span>
            {#if composerPlainLength > MAX_COMMENT_LENGTH - 400}
              <span class="comments-char-count">
                {composerPlainLength}/{MAX_COMMENT_LENGTH}
              </span>
            {/if}
            <button
              type="submit"
              class="small comments-action-btn"
              disabled={submitting}
            >
              Post
            </button>
          </div>
        </div>
      </div>
    </form>
  {/if}
</article>

{#if emojiPickerState}
  {@const activePicker = emojiPickerState}
  {#await import("@/lib/components/common/EmojiPicker.svelte") then { default: EmojiPicker }}
    <EmojiPicker
      anchor={activePicker.anchor}
      x={activePicker.x}
      y={activePicker.y}
      showRemove={false}
      ariaLabel="Choose a reaction emoji"
      onpick={(emoji) => void pickReaction(activePicker.commentId, emoji)}
      onclose={() => void closeFullEmojiPicker()}
    />
  {/await}
{/if}
