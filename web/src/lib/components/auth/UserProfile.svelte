<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import type { DocumentId, UserId } from "@/lib/models/ids";
  import type {
    DocumentSummary,
    UserActivityEntry,
    UserCommentEntry,
    UserMentionEntry,
  } from "@/lib/models/types";
  import type { WorkspaceSocket } from "@/lib/api/workspaceSocket";
  import Chip from "@/lib/components/common/Chip.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import ViewLayout from "@/lib/components/common/ViewLayout.svelte";

  interface Props {
    userId: UserId;
    username: string;
    displayName?: string;
    avatarUrl?: string | null;
    color?: string;
    workspace: Pick<
      WorkspaceSocket,
      "userActivity" | "userDocuments" | "userMentions" | "userComments"
    >;
    onOpenDocument: (id: DocumentId) => void;
    onBack?: () => void;
    backTitle?: string;
    isSelf?: boolean;
    documentContent?: Snippet;
  }

  let {
    userId,
    username,
    displayName = "",
    avatarUrl = null,
    color = "var(--accent)",
    workspace,
    onOpenDocument,
    onBack,
    backTitle = "Back to workspace",
    isSelf = false,
    documentContent,
  }: Props = $props();

  let shownName = $derived(displayName.trim() || username);
  let showUsername = $derived(
    shownName !== username.trim() && username.trim() !== "",
  );

  let activity = $state.raw<UserActivityEntry[]>([]);
  let created = $state.raw<DocumentSummary[]>([]);
  let activityCursor = $state<string | null>(null);
  let createdCursor = $state<string | null>(null);
  let loadingActivity = $state(true);
  let loadingCreated = $state(true);
  let loadingMoreActivity = $state(false);
  let loadingMoreCreated = $state(false);
  let activityError = $state("");
  let createdError = $state("");
  let mentions = $state.raw<UserMentionEntry[]>([]);
  let mentionsCursor = $state<string | null>(null);
  let loadingMentions = $state(true);
  let loadingMoreMentions = $state(false);
  let mentionsError = $state("");
  let comments = $state.raw<UserCommentEntry[]>([]);
  let commentsCursor = $state<string | null>(null);
  let loadingComments = $state(true);
  let loadingMoreComments = $state(false);
  let commentsError = $state("");
  let destroyed = false;

  function errorText(error: unknown): string {
    if (error instanceof Error && error.message.trim() !== "") {
      return error.message;
    }
    return "Something went wrong.";
  }

  function documentTitle(document: DocumentSummary): string {
    const title = document.properties.title;
    return typeof title === "string" && title.trim() !== ""
      ? title.trim()
      : "Untitled";
  }

  function timeValue(value: string): number {
    const time = new Date(value).getTime();
    return Number.isNaN(time) ? 0 : time;
  }

  function relativeTime(value: string): string {
    const time = timeValue(value);
    if (time === 0) return "unknown time";
    const seconds = Math.round((Date.now() - time) / 1000);
    if (seconds < 45) return "just now";
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.round(hours / 24);
    if (days < 7) return `${days}d ago`;
    return new Date(time).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  }

  function absoluteTime(value: string): string {
    const time = timeValue(value);
    return time === 0 ? value : new Date(time).toLocaleString();
  }

  async function loadActivity(
    cursor: string | null,
    append: boolean,
  ): Promise<void> {
    if (append) loadingMoreActivity = true;
    else loadingActivity = true;
    activityError = "";
    try {
      const page = await workspace.userActivity(userId, cursor, 20);
      if (destroyed) return;
      activity = append ? [...activity, ...page.items] : page.items;
      activityCursor = page.next_cursor;
    } catch (error) {
      if (!destroyed) activityError = errorText(error);
    } finally {
      if (!destroyed) {
        loadingActivity = false;
        loadingMoreActivity = false;
      }
    }
  }

  async function loadCreated(
    cursor: string | null,
    append: boolean,
  ): Promise<void> {
    if (append) loadingMoreCreated = true;
    else loadingCreated = true;
    createdError = "";
    try {
      const page = await workspace.userDocuments(userId, cursor, 20);
      if (destroyed) return;
      created = append ? [...created, ...page.items] : page.items;
      createdCursor = page.next_cursor;
    } catch (error) {
      if (!destroyed) createdError = errorText(error);
    } finally {
      if (!destroyed) {
        loadingCreated = false;
        loadingMoreCreated = false;
      }
    }
  }

  async function loadMentions(
    cursor: string | null,
    append: boolean,
  ): Promise<void> {
    if (append) loadingMoreMentions = true;
    else loadingMentions = true;
    mentionsError = "";
    try {
      const page = await workspace.userMentions(userId, cursor, 20);
      if (destroyed) return;
      mentions = append ? [...mentions, ...page.items] : page.items;
      mentionsCursor = page.next_cursor;
    } catch (error) {
      if (!destroyed) mentionsError = errorText(error);
    } finally {
      if (!destroyed) {
        loadingMentions = false;
        loadingMoreMentions = false;
      }
    }
  }

  async function loadComments(
    cursor: string | null,
    append: boolean,
  ): Promise<void> {
    if (append) loadingMoreComments = true;
    else loadingComments = true;
    commentsError = "";
    try {
      const page = await workspace.userComments(userId, cursor, 20);
      if (destroyed) return;
      comments = append ? [...comments, ...page.items] : page.items;
      commentsCursor = page.next_cursor;
    } catch (error) {
      if (!destroyed) commentsError = errorText(error);
    } finally {
      if (!destroyed) {
        loadingComments = false;
        loadingMoreComments = false;
      }
    }
  }

  onMount(() => {
    void loadActivity(null, false);
    void loadCreated(null, false);
    void loadMentions(null, false);
    void loadComments(null, false);
    return () => {
      destroyed = true;
    };
  });
</script>

<ViewLayout
  class="user-profile-view"
  width="wide"
  title={shownName}
  back={onBack ? { title: backTitle, action: onBack } : null}
>
  {#snippet leading()}
    <span
      class="user-profile-avatar"
      style={`background: ${color}`}
      aria-hidden="true"
    >
      <MemberAvatar name={shownName} {avatarUrl} />
    </span>
  {/snippet}

  {#snippet titleAside()}
    {#if isSelf}
      <Chip size="sm" uppercase>You</Chip>
    {/if}
  {/snippet}

  {#snippet subtitleContent()}
    {#if showUsername}
      <p class="user-profile-username muted">@{username.trim()}</p>
    {/if}
    <p class="user-profile-summary muted small">
      {isSelf
        ? "Your profile page, recent edits, created pages, tags, and comments."
        : "Profile page, recent edits, created pages, tags, and comments."}
    </p>
  {/snippet}

  <div class="user-profile-grid">
    <div class="profile-document-column">
      {#if documentContent}
        {@render documentContent()}
      {/if}
    </div>

    <aside class="profile-activity-column" aria-label="Activity">
      <section class="profile-panel" aria-labelledby="user-activity-title">
        <header class="profile-panel-head">
          <h2 id="user-activity-title">Recent activity</h2>
          {#if activity.length > 0}
            <Chip size="sm" tabular>{activity.length}</Chip>
          {/if}
        </header>
        {#if loadingActivity}
          <p class="muted small">Loading activity…</p>
        {:else if activityError}
          <div class="profile-error">
            <p class="error small" role="alert">{activityError}</p>
            <button
              type="button"
              class="secondary small"
              aria-label="Retry loading recent activity"
              onclick={() => void loadActivity(null, false)}
            >
              Retry
            </button>
          </div>
        {:else if activity.length === 0}
          <p class="profile-empty muted">
            {isSelf
              ? "You have no recent edits yet."
              : "No recent edits by this member."}
          </p>
        {:else}
          <ul class="profile-list" role="list">
            {#each activity as entry (entry.document.id)}
              <li>
                <button
                  type="button"
                  class="profile-entry"
                  onclick={() => onOpenDocument(entry.document.id)}
                >
                  <span class="profile-entry-title">
                    {documentTitle(entry.document)}
                  </span>
                  <span class="profile-entry-meta">
                    {entry.activity_count}
                    {entry.activity_count === 1 ? "update" : "updates"}
                  </span>
                  <span
                    class="profile-entry-time"
                    title={absoluteTime(entry.last_activity_at)}
                  >
                    {relativeTime(entry.last_activity_at)}
                  </span>
                </button>
              </li>
            {/each}
          </ul>
          {#if activityCursor}
            <button
              type="button"
              class="secondary small profile-more"
              disabled={loadingMoreActivity}
              onclick={() => void loadActivity(activityCursor, true)}
            >
              {loadingMoreActivity ? "Loading…" : "Load more activity"}
            </button>
          {/if}
        {/if}
      </section>

      <section class="profile-panel" aria-labelledby="user-created-title">
        <header class="profile-panel-head">
          <h2 id="user-created-title">Created</h2>
          {#if created.length > 0}
            <Chip size="sm" tabular>{created.length}</Chip>
          {/if}
        </header>
        {#if loadingCreated}
          <p class="muted small">Loading pages…</p>
        {:else if createdError}
          <div class="profile-error">
            <p class="error small" role="alert">{createdError}</p>
            <button
              type="button"
              class="secondary small"
              aria-label="Retry loading created pages"
              onclick={() => void loadCreated(null, false)}
            >
              Retry
            </button>
          </div>
        {:else if created.length === 0}
          <p class="profile-empty muted">
            {isSelf
              ? "You have not created any pages yet."
              : "No pages created by this member."}
          </p>
        {:else}
          <ul class="profile-list" role="list">
            {#each created as document (document.id)}
              <li>
                <button
                  type="button"
                  class="profile-entry"
                  onclick={() => onOpenDocument(document.id)}
                >
                  <span class="profile-entry-title">
                    {documentTitle(document)}
                  </span>
                  <span class="profile-entry-meta"> Created </span>
                  <span
                    class="profile-entry-time"
                    title={absoluteTime(document.created_at)}
                  >
                    {relativeTime(document.created_at)}
                  </span>
                </button>
              </li>
            {/each}
          </ul>
          {#if createdCursor}
            <button
              type="button"
              class="secondary small profile-more"
              disabled={loadingMoreCreated}
              onclick={() => void loadCreated(createdCursor, true)}
            >
              {loadingMoreCreated ? "Loading…" : "Load more pages"}
            </button>
          {/if}
        {/if}
      </section>

      <section class="profile-panel" aria-labelledby="user-mentions-title">
        <header class="profile-panel-head">
          <h2 id="user-mentions-title">Tagged in</h2>
          {#if mentions.length > 0}
            <Chip size="sm" tabular>{mentions.length}</Chip>
          {/if}
        </header>
        {#if loadingMentions}
          <p class="muted small">Loading pages…</p>
        {:else if mentionsError}
          <div class="profile-error">
            <p class="error small" role="alert">{mentionsError}</p>
            <button
              type="button"
              class="secondary small"
              aria-label="Retry loading tagged pages"
              onclick={() => void loadMentions(null, false)}
            >
              Retry
            </button>
          </div>
        {:else if mentions.length === 0}
          <p class="profile-empty muted">
            {isSelf
              ? "No pages you can read tag you yet."
              : "No pages you can read tag this member."}
          </p>
        {:else}
          <ul class="profile-list" role="list">
            {#each mentions as entry (entry.document.id)}
              <li>
                <button
                  type="button"
                  class="profile-entry"
                  onclick={() => onOpenDocument(entry.document.id)}
                >
                  <span class="profile-entry-title">
                    {documentTitle(entry.document)}
                  </span>
                  <span class="profile-entry-meta">Tagged</span>
                  <time
                    class="profile-entry-time"
                    datetime={entry.mentioned_at}
                    title={absoluteTime(entry.mentioned_at)}
                  >
                    {relativeTime(entry.mentioned_at)}
                  </time>
                </button>
              </li>
            {/each}
          </ul>
          {#if mentionsCursor}
            <button
              type="button"
              class="secondary small profile-more"
              disabled={loadingMoreMentions}
              onclick={() => void loadMentions(mentionsCursor, true)}
            >
              {loadingMoreMentions ? "Loading…" : "Load more tagged pages"}
            </button>
          {/if}
        {/if}
      </section>

      <section class="profile-panel" aria-labelledby="user-comments-title">
        <header class="profile-panel-head">
          <h2 id="user-comments-title">Commented on</h2>
          {#if comments.length > 0}
            <Chip size="sm" tabular>{comments.length}</Chip>
          {/if}
        </header>
        {#if loadingComments}
          <p class="muted small">Loading pages…</p>
        {:else if commentsError}
          <div class="profile-error">
            <p class="error small" role="alert">{commentsError}</p>
            <button
              type="button"
              class="secondary small"
              aria-label="Retry loading commented pages"
              onclick={() => void loadComments(null, false)}
            >
              Retry
            </button>
          </div>
        {:else if comments.length === 0}
          <p class="profile-empty muted">
            {isSelf
              ? "No pages you can read have your comments yet."
              : "No pages you can read have comments by this member."}
          </p>
        {:else}
          <ul class="profile-list" role="list">
            {#each comments as entry (entry.document.id)}
              <li>
                <button
                  type="button"
                  class="profile-entry"
                  onclick={() => onOpenDocument(entry.document.id)}
                >
                  <span class="profile-entry-title">
                    {documentTitle(entry.document)}
                  </span>
                  <span class="profile-entry-meta">Commented</span>
                  <time
                    class="profile-entry-time"
                    datetime={entry.commented_at}
                    title={absoluteTime(entry.commented_at)}
                  >
                    {relativeTime(entry.commented_at)}
                  </time>
                </button>
              </li>
            {/each}
          </ul>
          {#if commentsCursor}
            <button
              type="button"
              class="secondary small profile-more"
              disabled={loadingMoreComments}
              onclick={() => void loadComments(commentsCursor, true)}
            >
              {loadingMoreComments ? "Loading…" : "Load more commented pages"}
            </button>
          {/if}
        {/if}
      </section>
    </aside>
  </div>
</ViewLayout>

<style>
  :global(.user-profile-view .view-layout[data-width="wide"]) {
    --view-max-width: 1160px;
  }

  .user-profile-avatar {
    display: grid;
    place-items: center;
    flex: none;
    inline-size: 56px;
    block-size: 56px;
    overflow: hidden;
    border-radius: 50%;
    color: #fff;
    font-size: 23px;
    font-weight: 700;
    line-height: 1;
    text-transform: uppercase;
  }

  .user-profile-username {
    margin-block: 2px 0;
    margin-inline: 0;
    overflow-wrap: anywhere;
    font-size: 13px;
  }

  .user-profile-summary {
    margin-block: 2px 0;
    margin-inline: 0;
  }

  .user-profile-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(260px, 340px);
    gap: 36px;
    align-items: start;
  }

  .profile-document-column {
    min-inline-size: 0;
  }

  .profile-activity-column {
    display: flex;
    flex-direction: column;
    gap: 24px;
    min-inline-size: 0;
  }

  .profile-panel {
    min-inline-size: 0;
  }

  .profile-panel-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-block-end: 7px;
    border-block-end: 1px solid var(--border);
  }

  .profile-panel-head h2 {
    margin: 0;
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .profile-list {
    margin: 0;
    padding-block: 4px 0;
    padding-inline: 0;
    list-style: none;
  }

  .profile-entry {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      "title time"
      "meta time";
    gap: 2px 12px;
    inline-size: 100%;
    padding-block: 7px;
    padding-inline: 8px;
    margin-block: 0 1px;
    margin-inline: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: start;
    cursor: pointer;
  }

  .profile-entry:hover {
    background: var(--hover);
  }

  .profile-entry:focus-visible {
    background: var(--hover);
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .profile-entry-title {
    grid-area: title;
    min-inline-size: 0;
    overflow: hidden;
    font-size: 13px;
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .profile-entry-meta {
    grid-area: meta;
    color: var(--muted);
    font-size: 11px;
  }

  .profile-entry-time {
    grid-area: time;
    align-self: center;
    color: var(--muted);
    font-size: 11px;
    white-space: nowrap;
  }

  .profile-empty {
    padding-block: 12px;
    padding-inline: 8px;
    font-size: 13px;
  }

  .profile-error {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px;
  }

  .profile-error p {
    margin: 0;
  }

  .profile-more {
    margin-block: 10px 0;
    margin-inline: 8px;
  }

  @container view-layout (inline-size <= 820px) {
    .user-profile-grid {
      grid-template-columns: minmax(0, 1fr);
      gap: 28px;
    }

    .profile-activity-column {
      gap: 24px;
    }
  }
</style>
