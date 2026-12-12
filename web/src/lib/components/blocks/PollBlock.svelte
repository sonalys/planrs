<script lang="ts">
  import { tick } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import type { SectionId, UserId } from '@/lib/models/ids'
  import {
    formatPollDeadline,
    isPollClosed,
    localInputToPollDeadline,
    type PollBlockConfig,
    type PollOptionState,
    parsePollConfig,
    parsePollDeadlineMs,
    pollDeadlineToLocalInput,
    pollTotals,
  } from '@/lib/models/page/poll'
  import type { UserDirectoryEntry } from '@/lib/models/types'
  import { memberDisplayName } from '@/lib/models/workspace/users'

  interface Props {
    poll: PollBlockConfig | null | undefined
    options: readonly PollOptionState[]
    canWrite?: boolean
    currentUserId?: UserId | null
    users?: readonly UserDirectoryEntry[]
    onVote?: (optionId: SectionId) => unknown
    onUpdatePoll?: (next: PollBlockConfig) => unknown
    onAddOption?: (label: string) => unknown
    onRenameOption?: (optionId: SectionId, label: string) => unknown
    onRemoveOption?: (optionId: SectionId) => unknown
    onOpenUser?: (userId: UserId) => void
  }

  let {
    poll,
    options,
    canWrite = false,
    currentUserId = null,
    users = [],
    onVote,
    onUpdatePoll,
    onAddOption,
    onRenameOption,
    onRemoveOption,
    onOpenUser,
  }: Props = $props()

  const MAX_INLINE_AVATARS = 5
  const uid = $props.id()

  let now = $state(Date.now())
  let editing = $state(false)
  let showVoters = $state(false)

  // Settings form drafts (initialized when opening the editor).
  let draftQuestion = $state('')
  let draftMultiple = $state(false)
  let draftDeadline = $state('')
  let optionDrafts = $state<Record<string, string>>({})
  let newOptionLabel = $state('')
  let newOptionInput = $state<HTMLInputElement | null>(null)
  let editBtnEl = $state<HTMLButtonElement | null>(null)

  const config = $derived<PollBlockConfig>(
    parsePollConfig(poll) ?? { question: '' },
  )
  const isEditing = $derived(canWrite && editing)
  const closed = $derived(isPollClosed(config, now))
  const canVote = $derived(canWrite && !closed)
  const totals = $derived(pollTotals(options))
  const deadlineInfo = $derived(
    config.deadline ? formatPollDeadline(config.deadline, now) : null,
  )
  const hasQuestion = $derived(config.question.trim() !== '')
  const questionText = $derived(
    hasQuestion ? config.question.trim() : 'Untitled poll',
  )
  const summaryText = $derived.by(() => {
    const votesLabel = `${totals.totalVotes} ${totals.totalVotes === 1 ? 'vote' : 'votes'}`
    if (config.multiple && totals.uniqueVoters !== totals.totalVotes) {
      const votersLabel = `${totals.uniqueVoters} ${totals.uniqueVoters === 1 ? 'voter' : 'voters'}`
      return `${votesLabel} · ${votersLabel}`
    }
    return votesLabel
  })

  const userDirectory = $derived.by(() => {
    const map = new Map<UserId, UserDirectoryEntry>()
    for (const user of users) map.set(user.id, user)
    return map
  })

  // Keep future deadline countdowns and automatic locking live without polling
  // when there is no upcoming deadline.
  $effect(() => {
    const deadline = config.deadline
    if (!deadline || config.closed) return
    const deadlineMs = parsePollDeadlineMs(deadline)
    if (deadlineMs === null) return
    const remaining = deadlineMs - now
    if (remaining <= 0) return
    const delay =
      remaining < 60_000
        ? Math.min(remaining, 1_000)
        : Math.min(remaining, 30_000)
    const timer = setTimeout(() => {
      now = Date.now()
    }, delay)
    return () => clearTimeout(timer)
  })

  function voterInfo(voterId: UserId): {
    id: UserId
    name: string
    avatarUrl: string | null
  } {
    const user = userDirectory.get(voterId)
    return {
      id: voterId,
      name:
        (user ? memberDisplayName(user) || user.username : '') ||
        `Member ${voterId.slice(0, 6)}`,
      avatarUrl: user?.avatar_url ?? null,
    }
  }

  function isImeConfirm(event: KeyboardEvent): boolean {
    return event.isComposing || event.keyCode === 229
  }

  function openEditor(): void {
    if (!canWrite) return
    draftQuestion = config.question
    draftMultiple = config.multiple === true
    draftDeadline = pollDeadlineToLocalInput(config.deadline)
    const drafts: Record<string, string> = {}
    for (const option of options) drafts[option.id] = option.label
    optionDrafts = drafts
    newOptionLabel = ''
    editing = true
  }

  function closeEditor(restoreFocus = false): void {
    editing = false
    if (restoreFocus) {
      void tick().then(() => editBtnEl?.focus())
    }
  }

  function toggleEditor(): void {
    if (isEditing) closeEditor()
    else openEditor()
  }

  function handleEditorEscape(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return
    if (isImeConfirm(event)) return
    event.preventDefault()
    event.stopPropagation()
    closeEditor(true)
  }

  function submitSettings(): void {
    if (!canWrite) return
    const deadline = localInputToPollDeadline(draftDeadline)
    const next: PollBlockConfig = {
      question: draftQuestion.trim(),
      ...(draftMultiple ? { multiple: true } : {}),
      ...(deadline ? { deadline } : {}),
      ...(config.closed ? { closed: true } : {}),
    }
    onUpdatePoll?.(next)
    closeEditor(true)
  }

  function handleSettingsSubmit(event: SubmitEvent): void {
    event.preventDefault()
    submitSettings()
  }

  function handleQuestionKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      handleEditorEscape(event)
      return
    }
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (isImeConfirm(event)) return
    submitSettings()
  }

  function toggleManualClose(): void {
    if (!canWrite) return
    const next: PollBlockConfig = {
      question: config.question,
      ...(config.multiple ? { multiple: true } : {}),
      ...(config.deadline ? { deadline: config.deadline } : {}),
      ...(!config.closed ? { closed: true } : {}),
    }
    onUpdatePoll?.(next)
  }

  function commitOptionRename(optionId: SectionId): void {
    if (!canWrite) return
    const existing = options.find((option) => option.id === optionId)
    if (!existing) return
    const draft = optionDrafts[optionId]
    if (draft === undefined) return
    const trimmed = draft.trim()
    if (trimmed === '') {
      optionDrafts = { ...optionDrafts, [optionId]: existing.label }
      return
    }
    if (trimmed !== existing.label) {
      onRenameOption?.(optionId, trimmed)
    }
  }

  function handleRenameKeydown(
    event: KeyboardEvent,
    optionId: SectionId,
  ): void {
    if (event.key === 'Escape') {
      handleEditorEscape(event)
      return
    }
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (isImeConfirm(event)) return
    commitOptionRename(optionId)
  }

  function submitAddOption(): void {
    if (!canWrite) return
    const trimmed = newOptionLabel.trim()
    if (trimmed === '') {
      newOptionInput?.focus()
      return
    }
    onAddOption?.(trimmed)
    newOptionLabel = ''
  }

  function handleAddOptionSubmit(event: SubmitEvent): void {
    event.preventDefault()
    submitAddOption()
  }

  function handleAddOptionKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      handleEditorEscape(event)
      return
    }
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (isImeConfirm(event)) return
    submitAddOption()
  }

  function handleOptionChange(optionId: SectionId): void {
    if (!canVote) return
    onVote?.(optionId)
  }

  // Native radio buttons do not fire `change` when clicking or pressing Space
  // on an already-checked option; handle withdrawing a single-choice vote here.
  function handleOptionClick(
    event: MouseEvent,
    optionId: SectionId,
    voted: boolean,
  ): void {
    if (!canVote || config.multiple || !voted) return
    event.preventDefault()
    onVote?.(optionId)
  }

  function handleOptionKeydown(
    event: KeyboardEvent,
    optionId: SectionId,
    voted: boolean,
  ): void {
    if (!canVote || config.multiple || !voted) return
    if (event.key !== ' ' && event.key !== 'Enter') return
    event.preventDefault()
    onVote?.(optionId)
  }
</script>

<article
  class="poll-card"
  data-closed={closed ? 'true' : undefined}
  data-readonly={!canWrite ? 'true' : undefined}
>
  <header class="poll-header">
    <div class="poll-title-row">
      <span class="poll-icon" aria-hidden="true">
        <Icon name="poll" size={16} />
      </span>
      <h3 class="poll-question" class:poll-question-empty={!hasQuestion}>
        {questionText}
      </h3>
      {#if canWrite}
        <button
          bind:this={editBtnEl}
          type="button"
          class="icon-button borderless poll-icon-btn"
          aria-expanded={isEditing}
          aria-label={isEditing ? 'Close poll settings' : 'Edit poll'}
          onclick={toggleEditor}
        >
          <Icon name={isEditing ? 'close' : 'pencil'} size={15} />
        </button>
      {/if}
    </div>

    <div class="poll-meta">
      <span class="poll-mode">
        {config.multiple ? 'Select any' : 'Select one'}
      </span>
      {#if config.closed}
        <span class="poll-status poll-status-closed">Closed</span>
      {/if}
      {#if deadlineInfo && deadlineInfo.label}
        <span
          class="poll-status"
          class:poll-status-expired={deadlineInfo.expired}
        >
          <Icon name="clock" size={13} />
          <span>{deadlineInfo.label}</span>
        </span>
      {/if}
    </div>
  </header>

  {#if isEditing}
    <div class="poll-editor">
      <form
        class="poll-settings-form"
        onsubmit={handleSettingsSubmit}
      >
        <div class="poll-field">
          <label for={`${uid}-question`}>Question</label>
          <input
            id={`${uid}-question`}
            type="text"
            bind:value={draftQuestion}
            placeholder="Ask a question..."
            enterkeyhint="done"
            onkeydown={handleQuestionKeydown}
          />
        </div>

        <label for={`${uid}-multiple`} class="poll-checkbox-row">
          <input
            id={`${uid}-multiple`}
            type="checkbox"
            bind:checked={draftMultiple}
            onkeydown={handleEditorEscape}
          />
          <span>Allow multiple choices</span>
        </label>

        <div class="poll-field">
          <label for={`${uid}-deadline`}>Voting deadline (optional)</label>
          <div class="poll-deadline-row">
            <input
              id={`${uid}-deadline`}
              type="datetime-local"
              bind:value={draftDeadline}
              onkeydown={handleEditorEscape}
            />
            {#if draftDeadline}
              <button
                type="button"
                class="secondary small"
                onclick={() => (draftDeadline = '')}
                onkeydown={handleEditorEscape}
              >
                Clear
              </button>
            {/if}
          </div>
        </div>

        <div class="poll-settings-actions">
          <button type="submit" class="small" onkeydown={handleEditorEscape}>
            Save settings
          </button>
          <button
            type="button"
            class="secondary small"
            onclick={() => closeEditor(true)}
            onkeydown={handleEditorEscape}
          >
            Cancel
          </button>
        </div>
      </form>

      <div class="poll-options-editor">
        <h4 class="poll-editor-heading">Options</h4>
        <div class="poll-options-edit-list">
          {#each options as option, index (option.id)}
            {@const editId = `${uid}-opt-edit-${option.id}`}
            {@const draftValue = optionDrafts[option.id] ?? option.label}
            {@const dirty =
              draftValue.trim() !== '' && draftValue.trim() !== option.label}
            <div class="poll-option-edit-row">
              <label for={editId} class="visually-hidden">
                Option {index + 1}
              </label>
              <input
                id={editId}
                type="text"
                value={draftValue}
                enterkeyhint="done"
                oninput={(event) => {
                  optionDrafts = {
                    ...optionDrafts,
                    [option.id]: (event.currentTarget as HTMLInputElement).value,
                  }
                }}
                onkeydown={(event) => handleRenameKeydown(event, option.id)}
                onblur={() => commitOptionRename(option.id)}
              />
              {#if dirty}
                <button
                  type="button"
                  class="icon-button borderless poll-icon-btn"
                  aria-label={`Save option ${index + 1}`}
                  onclick={() => commitOptionRename(option.id)}
                >
                  <Icon name="check" size={14} />
                </button>
              {/if}
              <button
                type="button"
                class="icon-button danger poll-icon-btn"
                aria-label={`Remove option ${option.label || index + 1}`}
                disabled={options.length <= 2}
                onclick={() => onRemoveOption?.(option.id)}
              >
                <Icon name="trash" size={14} />
              </button>
            </div>
          {/each}
        </div>

        <form
          class="poll-add-option-form"
          onsubmit={handleAddOptionSubmit}
        >
          <label for={`${uid}-new-option`} class="visually-hidden">
            New option
          </label>
          <input
            id={`${uid}-new-option`}
            type="text"
            bind:value={newOptionLabel}
            bind:this={newOptionInput}
            placeholder="Add an option..."
            enterkeyhint="done"
            onkeydown={handleAddOptionKeydown}
          />
          <button
            type="submit"
            class="secondary small button-with-icon"
            onkeydown={handleEditorEscape}
          >
            <Icon name="plus" size={14} />
            <span>Add option</span>
          </button>
        </form>
      </div>
    </div>
  {:else}
    <fieldset class="poll-options">
      <legend class="visually-hidden">{questionText}</legend>
      {#if options.length === 0}
        <p class="poll-empty">No options yet.</p>
      {:else}
        {#each options as option (option.id)}
          {@const inputId = `${uid}-opt-${option.id}`}
          {@const stats = totals.byOption[option.id] ?? {
            votes: 0,
            percent: 0,
          }}
          {@const voted = Boolean(
            currentUserId && option.voters.includes(currentUserId),
          )}
          {@const visibleVoters = option.voters.slice(0, MAX_INLINE_AVATARS)}
          {@const overflowVoters = option.voters.length - visibleVoters.length}
          <div class="poll-option" data-voted={voted ? 'true' : undefined}>
            <label for={inputId} class="poll-option-label">
              <input
                id={inputId}
                class="poll-option-input"
                type={config.multiple ? 'checkbox' : 'radio'}
                name={config.multiple ? undefined : `${uid}-choice`}
                checked={voted}
                disabled={!canVote}
                onclick={(event) => handleOptionClick(event, option.id, voted)}
                onkeydown={(event) =>
                  handleOptionKeydown(event, option.id, voted)}
                onchange={() => handleOptionChange(option.id)}
              />
              <span
                class="poll-option-fill"
                style:width={`${stats.percent}%`}
                aria-hidden="true"
              ></span>
              <span class="poll-option-text">
                {option.label || 'Untitled option'}
              </span>
              <span class="poll-option-stats">
                <span class="poll-option-count">
                  {stats.votes}
                </span>
                <span class="poll-option-percent">{stats.percent}%</span>
              </span>
            </label>

            {#if option.voters.length > 0}
              <div
                class="poll-option-voters"
                role="group"
                aria-label={`Voters for ${option.label || 'option'}`}
              >
                {#each visibleVoters as voterId (voterId)}
                  {@const person = voterInfo(voterId)}
                  {#if onOpenUser}
                    <button
                      type="button"
                      class="poll-voter-avatar"
                      aria-label={`View profile for ${person.name}`}
                      title={person.name}
                      onclick={() => onOpenUser(person.id)}
                    >
                      <MemberAvatar
                        name={person.name}
                        avatarUrl={person.avatarUrl}
                      />
                    </button>
                  {:else}
                    <span class="poll-voter-avatar" title={person.name}>
                      <MemberAvatar
                        name={person.name}
                        avatarUrl={person.avatarUrl}
                      />
                    </span>
                  {/if}
                {/each}
                {#if overflowVoters > 0}
                  <button
                    type="button"
                    class="poll-voter-overflow"
                    aria-label={`Show all ${option.voters.length} voters for ${option.label || 'option'}`}
                    onclick={() => (showVoters = true)}
                  >
                    +{overflowVoters}
                  </button>
                {/if}
              </div>
            {/if}
          </div>
        {/each}
      {/if}
    </fieldset>
  {/if}

  <footer class="poll-footer">
    <span class="poll-summary">{summaryText}</span>

    <div class="poll-footer-actions">
      {#if totals.totalVotes > 0}
        <button
          type="button"
          class="poll-footer-btn"
          aria-expanded={showVoters}
          aria-controls={`${uid}-voters`}
          onclick={() => (showVoters = !showVoters)}
        >
          Voters
        </button>
      {/if}

      {#if canWrite && !isEditing && !deadlineInfo?.expired}
        <button
          type="button"
          class="poll-footer-btn"
          onclick={toggleManualClose}
        >
          {config.closed ? 'Reopen poll' : 'Close poll'}
        </button>
      {/if}
    </div>
  </footer>

  {#if showVoters && totals.totalVotes > 0}
    <div id={`${uid}-voters`} class="poll-voters-panel">
      {#each options as option (option.id)}
        {#if option.voters.length > 0}
          <div class="poll-voters-group">
            <div class="poll-voters-group-header">
              <span class="poll-voters-option-name">
                {option.label || 'Untitled option'}
              </span>
              <span class="poll-voters-option-count">
                {option.voters.length}
              </span>
            </div>
            <div class="poll-voters-list">
              {#each option.voters as voterId (voterId)}
                {@const person = voterInfo(voterId)}
                <span class="poll-voter-entry">
                  <span class="poll-voter-chip-avatar" aria-hidden="true">
                    <MemberAvatar
                      name={person.name}
                      avatarUrl={person.avatarUrl}
                    />
                  </span>
                  {#if onOpenUser}
                    <button
                      type="button"
                      class="poll-voter-link"
                      onclick={() => onOpenUser(person.id)}
                    >
                      <span class="poll-voter-name">{person.name}</span>
                    </button>
                  {:else}
                    <span class="poll-voter-name">{person.name}</span>
                  {/if}
                </span>
              {/each}
            </div>
          </div>
        {/if}
      {/each}
    </div>
  {/if}
</article>
