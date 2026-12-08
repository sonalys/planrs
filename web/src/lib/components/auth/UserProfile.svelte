<script lang="ts">
  import { onMount } from 'svelte'
  import type { DocumentId, UserId } from '@/lib/models/ids'
  import type {
    DocumentSummary,
    UserActivityEntry,
    UserMentionEntry,
  } from '@/lib/models/types'
  import type { AccountControls } from '@/lib/models/workspace/users'
  import type { WorkspaceSocket } from '@/lib/api/workspaceSocket'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import AccountSettings from './AccountSettings.svelte'

  interface Props {
    userId: UserId
    /** The account's username; the own profile's account section changes it. */
    username: string
    /** The member's shown name (FR-PROFILE-060); the username when omitted. */
    displayName?: string
    /** The account's picture (FR-PROFILE-061). */
    avatarUrl?: string | null
    color?: string
    workspace: Pick<
      WorkspaceSocket,
      'userActivity' | 'userDocuments' | 'userMentions'
    >
    onOpenDocument: (id: DocumentId) => void
    /** Present only on the signed-in user's own profile. */
    account?: AccountControls | null
  }

  let {
    userId,
    username,
    displayName = '',
    avatarUrl = null,
    color = 'var(--accent)',
    workspace,
    onOpenDocument,
    account = null,
  }: Props = $props()

  let shownName = $derived(displayName.trim() || username)
  // FR-PROFILE-062: a full name keeps the username beside it.
  let showUsername = $derived(shownName !== username.trim() && username.trim() !== '')

  let activity = $state.raw<UserActivityEntry[]>([])
  let created = $state.raw<DocumentSummary[]>([])
  let activityCursor = $state<string | null>(null)
  let createdCursor = $state<string | null>(null)
  let loadingActivity = $state(true)
  let loadingCreated = $state(true)
  let loadingMoreActivity = $state(false)
  let loadingMoreCreated = $state(false)
  let activityError = $state('')
  let createdError = $state('')
  // FR-PROFILE-005: the documents that tag this member.
  let mentions = $state.raw<UserMentionEntry[]>([])
  let mentionsCursor = $state<string | null>(null)
  let loadingMentions = $state(true)
  let loadingMoreMentions = $state(false)
  let mentionsError = $state('')
  let destroyed = false

  function errorText(error: unknown): string {
    if (error instanceof Error && error.message.trim() !== '') {
      return error.message
    }
    return 'Something went wrong.'
  }

  function documentTitle(document: DocumentSummary): string {
    const title = document.properties.title
    return typeof title === 'string' && title.trim() !== ''
      ? title.trim()
      : 'Untitled'
  }

  function timeValue(value: string): number {
    const time = new Date(value).getTime()
    return Number.isNaN(time) ? 0 : time
  }

  function relativeTime(value: string): string {
    const time = timeValue(value)
    if (time === 0) return 'unknown time'
    const seconds = Math.round((Date.now() - time) / 1000)
    if (seconds < 45) return 'just now'
    const minutes = Math.round(seconds / 60)
    if (minutes < 60) return `${minutes}m ago`
    const hours = Math.round(minutes / 60)
    if (hours < 24) return `${hours}h ago`
    const days = Math.round(hours / 24)
    if (days < 7) return `${days}d ago`
    return new Date(time).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    })
  }

  function absoluteTime(value: string): string {
    const time = timeValue(value)
    return time === 0 ? value : new Date(time).toLocaleString()
  }

  async function loadActivity(cursor: string | null, append: boolean): Promise<void> {
    if (append) loadingMoreActivity = true
    else loadingActivity = true
    activityError = ''
    try {
      const page = await workspace.userActivity(userId, cursor, 20)
      if (destroyed) return
      activity = append ? [...activity, ...page.items] : page.items
      activityCursor = page.next_cursor
    } catch (error) {
      if (!destroyed) activityError = errorText(error)
    } finally {
      if (!destroyed) {
        loadingActivity = false
        loadingMoreActivity = false
      }
    }
  }

  async function loadCreated(cursor: string | null, append: boolean): Promise<void> {
    if (append) loadingMoreCreated = true
    else loadingCreated = true
    createdError = ''
    try {
      const page = await workspace.userDocuments(userId, cursor, 20)
      if (destroyed) return
      created = append ? [...created, ...page.items] : page.items
      createdCursor = page.next_cursor
    } catch (error) {
      if (!destroyed) createdError = errorText(error)
    } finally {
      if (!destroyed) {
        loadingCreated = false
        loadingMoreCreated = false
      }
    }
  }

  async function loadMentions(cursor: string | null, append: boolean): Promise<void> {
    if (append) loadingMoreMentions = true
    else loadingMentions = true
    mentionsError = ''
    try {
      const page = await workspace.userMentions(userId, cursor, 20)
      if (destroyed) return
      mentions = append ? [...mentions, ...page.items] : page.items
      mentionsCursor = page.next_cursor
    } catch (error) {
      if (!destroyed) mentionsError = errorText(error)
    } finally {
      if (!destroyed) {
        loadingMentions = false
        loadingMoreMentions = false
      }
    }
  }

  onMount(() => {
    void loadActivity(null, false)
    void loadCreated(null, false)
    void loadMentions(null, false)
    return () => {
      destroyed = true
    }
  })
</script>

<section class="user-profile" aria-label={`Profile for ${shownName}`}>
  <header class="user-profile-head">
    <span
      class="user-profile-avatar"
      style={`background: ${color}`}
      aria-hidden="true"
    >
      <MemberAvatar name={shownName} {avatarUrl} />
    </span>
    <div class="user-profile-heading">
      <div class="user-profile-name">
        <h1>{shownName}</h1>
        {#if account}
          <span class="you-pill">You</span>
        {/if}
      </div>
      {#if showUsername}
        <p class="user-profile-username muted">@{username.trim()}</p>
      {/if}
      <p class="muted small">
        {account
          ? 'Your account, your recent edits, the pages you created, and where you are tagged.'
          : 'Recent edits, pages this member created, and where they are tagged.'}
      </p>
    </div>
  </header>

  {#if account}
    <AccountSettings
      {username}
      role={account.role}
      online={account.online}
      onSaveUsername={account.onSaveUsername}
      onSavePassword={account.onSavePassword}
    />
  {/if}

  <div class="user-profile-grid">
    <section class="profile-panel" aria-labelledby="user-activity-title">
      <header class="profile-panel-head">
        <h2 id="user-activity-title">Recent activity</h2>
        {#if activity.length > 0}
          <span class="profile-count">{activity.length}</span>
        {/if}
      </header>
      {#if loadingActivity}
        <p class="muted small">Loading activity…</p>
      {:else if activityError}
        <div class="profile-error">
          <p class="error small">{activityError}</p>
          <button
            type="button"
            class="secondary small"
            onclick={() => void loadActivity(null, false)}
          >
            Retry
          </button>
        </div>
      {:else if activity.length === 0}
        <p class="profile-empty muted">
          {account
            ? 'You have no recent edits yet.'
            : 'No recent edits by this member.'}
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
                <span class="profile-entry-title">{documentTitle(entry.document)}</span>
                <span class="profile-entry-meta">
                  {entry.activity_count}
                  {entry.activity_count === 1 ? 'update' : 'updates'}
                </span>
                <span class="profile-entry-time" title={absoluteTime(entry.last_activity_at)}>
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
            {loadingMoreActivity ? 'Loading…' : 'Load more activity'}
          </button>
        {/if}
      {/if}
    </section>

    <section class="profile-panel" aria-labelledby="user-created-title">
      <header class="profile-panel-head">
        <h2 id="user-created-title">Created</h2>
        {#if created.length > 0}
          <span class="profile-count">{created.length}</span>
        {/if}
      </header>
      {#if loadingCreated}
        <p class="muted small">Loading pages…</p>
      {:else if createdError}
        <div class="profile-error">
          <p class="error small">{createdError}</p>
          <button
            type="button"
            class="secondary small"
            onclick={() => void loadCreated(null, false)}
          >
            Retry
          </button>
        </div>
      {:else if created.length === 0}
        <p class="profile-empty muted">
          {account
            ? 'You have not created any pages yet.'
            : 'No pages created by this member.'}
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
                <span class="profile-entry-title">{documentTitle(document)}</span>
                <span class="profile-entry-meta">
                  Created
                </span>
                <span class="profile-entry-time" title={absoluteTime(document.created_at)}>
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
            {loadingMoreCreated ? 'Loading…' : 'Load more pages'}
          </button>
        {/if}
      {/if}
    </section>

    <section class="profile-panel" aria-labelledby="user-mentions-title">
      <header class="profile-panel-head">
        <h2 id="user-mentions-title">Tagged in</h2>
        {#if mentions.length > 0}
          <span class="profile-count">{mentions.length}</span>
        {/if}
      </header>
      {#if loadingMentions}
        <p class="muted small">Loading pages…</p>
      {:else if mentionsError}
        <div class="profile-error">
          <p class="error small">{mentionsError}</p>
          <button
            type="button"
            class="secondary small"
            onclick={() => void loadMentions(null, false)}
          >
            Retry
          </button>
        </div>
      {:else if mentions.length === 0}
        <p class="profile-empty muted">
          {account
            ? 'No pages you can read tag you yet.'
            : 'No pages you can read tag this member.'}
        </p>
      {:else}
        <!-- `list-style: none` drops list semantics in Safari: role restores them. -->
        <ul class="profile-list" role="list">
          {#each mentions as entry (entry.document.id)}
            <li>
              <button
                type="button"
                class="profile-entry"
                onclick={() => onOpenDocument(entry.document.id)}
              >
                <span class="profile-entry-title">{documentTitle(entry.document)}</span>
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
            {loadingMoreMentions ? 'Loading…' : 'Load more tagged pages'}
          </button>
        {/if}
      {/if}
    </section>
  </div>
</section>

<style>
  .user-profile {
    width: min(960px, 100%);
    margin: 0 auto;
    padding: 40px 32px 80px;
  }

  .user-profile-head {
    display: flex;
    align-items: center;
    gap: 14px;
    margin-bottom: 30px;
  }

  .user-profile-avatar {
    display: grid;
    place-items: center;
    flex: none;
    width: 56px;
    height: 56px;
    overflow: hidden;
    border-radius: 50%;
    color: #fff;
    font-size: 23px;
    font-weight: 700;
    line-height: 1;
    text-transform: uppercase;
  }

  .user-profile-heading {
    min-width: 0;
  }

  .user-profile-name {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 8px;
  }

  .user-profile-heading h1 {
    min-width: 0;
    margin: 0;
    overflow-wrap: anywhere;
    font-size: 26px;
    line-height: 1.25;
  }

  .user-profile-heading p {
    margin: 2px 0 0;
  }

  .user-profile-username {
    overflow-wrap: anywhere;
    font-size: 13px;
  }

  .user-profile-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr);
    gap: 28px;
    align-items: start;
  }

  .profile-panel {
    min-width: 0;
  }

  /* Recent activity runs down the left; the shorter lists stack on the right. */
  .profile-panel:first-child {
    grid-row: span 2;
  }

  .profile-panel-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-bottom: 7px;
    border-bottom: 1px solid var(--border);
  }

  .profile-panel-head h2 {
    margin: 0;
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .profile-count {
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--hover);
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
  }

  .profile-list {
    margin: 0;
    padding: 4px 0 0;
    list-style: none;
  }

  .profile-entry {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      'title time'
      'meta time';
    gap: 2px 12px;
    width: 100%;
    padding: 7px 8px;
    margin: 0 0 1px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .profile-entry:hover,
  .profile-entry:focus-visible {
    background: var(--hover);
    outline: none;
  }

  .profile-entry-title {
    grid-area: title;
    min-width: 0;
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
    padding: 12px 8px;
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
    margin: 10px 8px 0;
  }

  @media (max-width: 800px) {
    .user-profile {
      padding: 24px 18px 60px;
    }

    .user-profile-grid {
      grid-template-columns: minmax(0, 1fr);
      gap: 24px;
    }

    .profile-panel:first-child {
      grid-row: auto;
    }
  }
</style>
