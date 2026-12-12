<script lang="ts">
  import { tick } from 'svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import SearchPicker, {
    type SearchOption,
  } from '@/lib/components/common/SearchPicker.svelte'
  import FieldDropdown, {
    type FieldDropdownOption,
  } from '@/lib/components/forms/FieldDropdown.svelte'
  import SegmentedControl, {
    type SegmentedOption,
  } from '@/lib/components/forms/SegmentedControl.svelte'
  import {
    type DocumentId,
    type SectionId,
    tryDocumentId,
    type UserId,
  } from '@/lib/models/ids'
  import {
    effectivePollDeadline,
    formatPollDeadline,
    isPollClosed,
    localInputToPollDeadline,
    type PollBlockConfig,
    type PollOptionState,
    parsePollConfig,
    parsePollDeadline,
    pollDeadlineToLocalInput,
    pollTotals,
  } from '@/lib/models/page/poll'
  import { propertyLabel } from '@/lib/models/page/properties'
  import type {
    ReferenceDocumentOption,
    ReferencePropertyOption,
    ReferenceTargetDetails,
  } from '@/lib/models/page/referencePicker'
  import {
    OFFLINE_REFERENCE,
    REDACTED_REFERENCE,
    referenceValueKey,
  } from '@/lib/models/page/references'
  import type { UserDirectoryEntry } from '@/lib/models/types'
  import { memberDisplayName } from '@/lib/models/workspace/users'

  type DeadlineSourceMode = 'datetime' | 'property'
  type LinkedDeadlineStatus =
    | 'manual'
    | 'resolved'
    | 'redacted'
    | 'offline'
    | 'invalid'
    | 'missing'

  const DEADLINE_MODE_OPTIONS: readonly SegmentedOption<DeadlineSourceMode>[] = [
    { value: 'datetime', label: 'Date & time' },
    { value: 'property', label: 'Page property' },
  ]

  interface Props {
    poll: PollBlockConfig | null | undefined
    options: readonly PollOptionState[]
    canWrite?: boolean
    networkOnline?: boolean
    currentUserId?: UserId | null
    users?: readonly UserDirectoryEntry[]
    linkOptions?: ReferenceDocumentOption[]
    referenceValues?: Record<string, string>
    loadReferenceTarget?: (id: DocumentId) => Promise<ReferenceTargetDetails>
    openDocumentReference?: (
      id: DocumentId,
      section: string | null,
      property: string | null,
    ) => void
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
    networkOnline = true,
    currentUserId = null,
    users = [],
    linkOptions,
    referenceValues,
    loadReferenceTarget,
    openDocumentReference,
    onVote,
    onUpdatePoll,
    onAddOption,
    onRenameOption,
    onRemoveOption,
    onOpenUser,
  }: Props = $props()

  const MAX_INLINE_AVATARS = 5
  const uid = $props.id()
  const deadlineErrorId = `${uid}-deadline-error`

  let now = $state(Date.now())
  let editing = $state(false)
  let showVoters = $state(false)

  // Settings form drafts (initialized when opening the editor).
  let draftQuestion = $state('')
  let draftMultiple = $state(false)
  let draftDeadline = $state('')
  let deadlineMode = $state<DeadlineSourceMode>('datetime')
  let refDocId = $state<DocumentId | null>(null)
  let refProperty = $state('')
  let refLoading = $state(false)
  let refProperties = $state<ReferencePropertyOption[]>([])
  let refLoadSequence = 0
  let deadlineError = $state('')
  let optionDrafts = $state<Record<string, string>>({})
  let newOptionLabel = $state('')
  let newOptionInput = $state<HTMLInputElement | null>(null)
  let editBtnEl = $state<HTMLButtonElement | null>(null)
  let refPageFieldEl = $state<HTMLDivElement | null>(null)
  let refPropFieldEl = $state<HTMLDivElement | null>(null)

  function isDeadlinePropertyOption(option: ReferencePropertyOption): boolean {
    if (
      option.type === 'date' ||
      option.type === 'datetime' ||
      option.type === 'datetime_tz'
    ) {
      return true
    }
    return (
      typeof option.value === 'string' &&
      option.value.trim() !== '' &&
      parsePollDeadline(option.value) !== null
    )
  }

  function hasOpenDismissibleOverlay(): boolean {
    if (typeof document === 'undefined') return false
    try {
      return Boolean(
        document.querySelector(
          'dialog:modal, [popover]:not([popover="manual" i]):popover-open',
        ),
      )
    } catch {
      return Boolean(document.querySelector('dialog:modal'))
    }
  }

  const isOnline = $derived(Boolean(networkOnline))
  const config = $derived<PollBlockConfig>(
    parsePollConfig(poll) ?? { question: '' },
  )
  const linkedRef = $derived(config.deadlineRef)
  const canLinkProperty = $derived(Boolean(linkOptions && loadReferenceTarget))
  const rawLinkedValue = $derived(
    linkedRef
      ? referenceValues?.[
          referenceValueKey(linkedRef.$ref, null, linkedRef.property)
        ]
      : undefined,
  )
  const parsedLinkedDeadline = $derived(
    typeof rawLinkedValue === 'string' &&
      rawLinkedValue !== REDACTED_REFERENCE &&
      rawLinkedValue !== OFFLINE_REFERENCE
      ? parsePollDeadline(rawLinkedValue)
      : null,
  )
  const isKnownReadableTarget = $derived(
    Boolean(
      linkedRef && linkOptions?.some((option) => option.id === linkedRef.$ref),
    ),
  )
  const linkedStatus = $derived.by((): LinkedDeadlineStatus => {
    if (!linkedRef) return 'manual'
    if (rawLinkedValue === REDACTED_REFERENCE) return 'redacted'
    if (rawLinkedValue === OFFLINE_REFERENCE) return 'offline'
    if (parsedLinkedDeadline !== null) return 'resolved'
    if (typeof rawLinkedValue === 'string' && rawLinkedValue.trim() !== '') {
      return 'invalid'
    }
    if (!isOnline && !isKnownReadableTarget) return 'offline'
    return 'missing'
  })
  // FR-ACCESS-012, FR-POLL-018: never reveal target page/property names or an
  // interactive link while redacted, offline-unavailable, or unverified.
  const canShowLinkedSource = $derived(
    Boolean(
      linkedRef &&
        linkedStatus !== 'redacted' &&
        linkedStatus !== 'offline' &&
        (isKnownReadableTarget || linkedStatus === 'resolved'),
    ),
  )
  const linkedTargetReadable = $derived(
    Boolean(
      linkedRef &&
        linkedStatus !== 'redacted' &&
        linkedStatus !== 'offline' &&
        isKnownReadableTarget,
    ),
  )
  const activeDeadline = $derived(
    effectivePollDeadline(
      config,
      linkedStatus === 'resolved' ? rawLinkedValue : undefined,
    ),
  )
  const isEditing = $derived(canWrite && editing)
  const closed = $derived(
    isPollClosed(
      config,
      now,
      linkedStatus === 'resolved' ? rawLinkedValue : undefined,
    ),
  )
  const canVote = $derived(canWrite && !closed)
  const totals = $derived(pollTotals(options))
  const deadlineInfo = $derived(
    activeDeadline ? formatPollDeadline(activeDeadline, now) : null,
  )
  const linkedSourceLabel = $derived.by((): string => {
    if (!linkedRef) return ''
    const pageName =
      linkOptions?.find((option) => option.id === linkedRef.$ref)?.title ||
      'Linked page'
    return `${pageName} · ${propertyLabel(linkedRef.property)}`
  })
  const linkedNotice = $derived.by((): {
    icon: 'clock' | 'cloud-off' | 'alert-circle'
    text: string
  } | null => {
    if (!linkedRef || linkedStatus === 'resolved' || linkedStatus === 'redacted') {
      return null
    }
    if (linkedStatus === 'offline') {
      return {
        icon: 'cloud-off',
        text: 'Linked deadline is not available offline.',
      }
    }
    if (linkedStatus === 'invalid') {
      return {
        icon: 'alert-circle',
        text: 'Linked property is not a valid date or time.',
      }
    }
    return {
      icon: 'clock',
      text: 'Linked property has no deadline set.',
    }
  })

  const pageSearchOptions = $derived<SearchOption[]>(
    (linkOptions ?? []).map((option) => ({
      id: option.id,
      title: option.title,
    })),
  )
  const isSelectedRefDocReadable = $derived(
    Boolean(
      refDocId && pageSearchOptions.some((option) => option.id === refDocId),
    ),
  )
  const deadlinePropertyOptions = $derived.by((): ReferencePropertyOption[] => {
    const compatible = refProperties.filter(isDeadlinePropertyOption)
    if (
      linkedRef &&
      refDocId === linkedRef.$ref &&
      refProperty === linkedRef.property &&
      !compatible.some((entry) => entry.path === linkedRef.property)
    ) {
      const existing = refProperties.find(
        (entry) => entry.path === linkedRef.property,
      )
      return [
        existing ?? {
          path: linkedRef.property,
          label: propertyLabel(linkedRef.property),
          depth: Math.max(0, linkedRef.property.split('.').length - 1),
          value: '',
          type: 'string',
        },
        ...compatible,
      ]
    }
    return compatible
  })
  const deadlineFieldOptions = $derived<FieldDropdownOption[]>(
    deadlinePropertyOptions.map((option) => ({
      value: option.path,
      label: option.label,
      ...(option.type ? { type: option.type } : {}),
      ...(option.value ? { note: option.value } : {}),
    })),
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

  // Close settings editor cleanly if write permission is revoked.
  $effect(() => {
    if (!canWrite && editing) {
      refLoadSequence += 1
      editing = false
      deadlineError = ''
    }
  })

  // FR-POLL-016 (accessible-error-announcement, forms): synchronize aria-invalid
  // and aria-describedby on the incomplete SearchPicker / FieldDropdown control
  // only while a validation error is active.
  $effect(() => {
    if (!isEditing || deadlineMode !== 'property' || !canLinkProperty) return
    const hasError = deadlineError !== ''
    const hasPropertyDropdown =
      !refLoading && isSelectedRefDocReadable && deadlineFieldOptions.length > 0
    const pageInvalid = hasError && (!refDocId || !hasPropertyDropdown)
    const propInvalid =
      hasError && hasPropertyDropdown && refProperty === ''

    const syncControl = (
      container: HTMLElement | null,
      selector: string,
      invalid: boolean,
    ) => {
      const control = container?.querySelector<HTMLElement>(selector)
      if (!control) return
      control.setAttribute('aria-invalid', invalid ? 'true' : 'false')
      if (invalid) {
        control.setAttribute('aria-describedby', deadlineErrorId)
      } else {
        control.removeAttribute('aria-describedby')
      }
    }

    syncControl(refPageFieldEl, 'button, input', pageInvalid)
    syncControl(refPropFieldEl, 'select', propInvalid)
  })

  // Keep future static or linked deadline countdowns and automatic locking live
  // without polling when there is no upcoming deadline.
  $effect(() => {
    void now
    const deadline = activeDeadline
    if (!deadline || config.closed) return
    const parsed = parsePollDeadline(deadline)
    if (!parsed) return
    const currentNow = Date.now()
    const remaining = parsed.ms - currentNow
    if (remaining <= 0) {
      if (now < parsed.ms) now = currentNow
      return
    }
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

  async function loadTargetProperties(
    docId: DocumentId,
    options: { preferredProperty?: string; preserveExisting?: boolean } = {},
  ): Promise<void> {
    const { preferredProperty, preserveExisting = false } = options
    const seq = ++refLoadSequence
    const cached = linkOptions?.find((option) => option.id === docId)?.properties
    refProperties = cached ? [...cached] : []

    const syncSelected = (
      props: ReferencePropertyOption[],
      allowFallback: boolean,
    ) => {
      const compatible = props.filter(isDeadlinePropertyOption)
      if (
        preferredProperty &&
        compatible.some((entry) => entry.path === preferredProperty)
      ) {
        refProperty = preferredProperty
      } else if (preserveExisting && preferredProperty) {
        // Keep the existing linked property intact while loading or when a
        // linked string property currently holds an empty/invalid value.
        refProperty = preferredProperty
      } else if (compatible.some((entry) => entry.path === refProperty)) {
        // Keep current selection when still valid.
      } else if (allowFallback) {
        refProperty = compatible[0]?.path ?? ''
      }
    }

    if (!preserveExisting) {
      syncSelected(refProperties, true)
    }

    if (!loadReferenceTarget) {
      syncSelected(refProperties, !preserveExisting)
      refLoading = false
      return
    }
    refLoading = true
    try {
      const details = await loadReferenceTarget(docId)
      if (seq !== refLoadSequence) return
      refProperties = details.properties
      syncSelected(details.properties, !preserveExisting)
    } catch {
      if (seq !== refLoadSequence) return
      syncSelected(refProperties, !preserveExisting)
    } finally {
      if (seq === refLoadSequence) refLoading = false
    }
  }

  function handleChooseRefDoc(rawId: string): void {
    const docId = tryDocumentId(rawId)
    deadlineError = ''
    refDocId = docId
    refProperty = ''
    if (!docId) {
      refProperties = []
      refLoading = false
      return
    }
    void loadTargetProperties(docId)
  }

  function setDeadlineMode(nextMode: DeadlineSourceMode): void {
    deadlineMode = nextMode
    deadlineError = ''
    if (nextMode === 'property' && refDocId && isSelectedRefDocReadable) {
      const preserveExisting = Boolean(
        linkedRef && refDocId === linkedRef.$ref && refProperty !== '',
      )
      void loadTargetProperties(refDocId, {
        preferredProperty: refProperty || undefined,
        preserveExisting,
      })
    }
  }

  function openEditor(): void {
    if (!canWrite) return
    draftQuestion = config.question
    draftMultiple = config.multiple === true
    draftDeadline = pollDeadlineToLocalInput(activeDeadline)
    deadlineMode = linkedRef && canLinkProperty ? 'property' : 'datetime'
    refDocId = linkedTargetReadable && linkedRef ? linkedRef.$ref : null
    refProperty = linkedTargetReadable && linkedRef ? linkedRef.property : ''
    refProperties = []
    refLoading = false
    deadlineError = ''
    const drafts: Record<string, string> = {}
    for (const option of options) drafts[option.id] = option.label
    optionDrafts = drafts
    newOptionLabel = ''
    editing = true
    if (linkedTargetReadable && linkedRef && canLinkProperty) {
      void loadTargetProperties(linkedRef.$ref, {
        preferredProperty: linkedRef.property,
        preserveExisting: true,
      })
    }
  }

  function closeEditor(restoreFocus = false): void {
    refLoadSequence += 1
    editing = false
    deadlineError = ''
    if (restoreFocus) {
      void tick().then(() => editBtnEl?.focus())
    }
  }

  function toggleEditor(): void {
    if (isEditing) closeEditor()
    else openEditor()
  }

  function handleEditorEscape(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.key !== 'Escape') return
    if (isImeConfirm(event)) return
    if (hasOpenDismissibleOverlay()) return
    event.preventDefault()
    event.stopPropagation()
    closeEditor(true)
  }

  function focusIncompleteDeadlinePicker(): void {
    if (!refDocId || !refPropFieldEl) {
      refPageFieldEl?.querySelector<HTMLElement>('button, input')?.focus()
      return
    }
    refPropFieldEl.querySelector<HTMLElement>('select, button, input')?.focus()
  }

  function submitSettings(): void {
    if (!canWrite) return
    if (deadlineMode === 'property' && canLinkProperty) {
      // Preserve an existing unreadable/offline link when the writer only
      // edits question/mode without choosing a replacement page or unlinking.
      if (linkedRef && !linkedTargetReadable && refDocId === null) {
        const next: PollBlockConfig = {
          question: draftQuestion.trim(),
          ...(draftMultiple ? { multiple: true } : {}),
          deadlineRef: { ...linkedRef },
          ...(config.closed ? { closed: true } : {}),
        }
        onUpdatePoll?.(next)
        closeEditor(true)
        return
      }
      if (!refDocId || refProperty === '') {
        deadlineError = 'Choose a page and a date or time property.'
        focusIncompleteDeadlinePicker()
        return
      }
      const next: PollBlockConfig = {
        question: draftQuestion.trim(),
        ...(draftMultiple ? { multiple: true } : {}),
        deadlineRef: { $ref: refDocId, property: refProperty },
        ...(config.closed ? { closed: true } : {}),
      }
      onUpdatePoll?.(next)
      closeEditor(true)
      return
    }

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

  function unlinkDeadline(): void {
    if (!canWrite || !linkedRef) return
    const snapshotDeadline = parsedLinkedDeadline?.iso
    const next: PollBlockConfig = {
      question: draftQuestion.trim(),
      ...(draftMultiple ? { multiple: true } : {}),
      ...(snapshotDeadline ? { deadline: snapshotDeadline } : {}),
      ...(config.closed ? { closed: true } : {}),
    }
    onUpdatePoll?.(next)
    closeEditor(true)
  }

  function openLinkedDeadline(): void {
    if (!linkedRef || !canShowLinkedSource || !openDocumentReference) {
      return
    }
    openDocumentReference(linkedRef.$ref, null, linkedRef.property)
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
      ...(config.deadlineRef ? { deadlineRef: { ...config.deadlineRef } } : {}),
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
  data-linked-deadline={linkedRef ? 'true' : undefined}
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
          aria-controls={`${uid}-editor`}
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
      {:else if linkedNotice}
        <span class="poll-status poll-status-notice">
          <Icon name={linkedNotice.icon} size={13} />
          <span>{linkedNotice.text}</span>
        </span>
      {/if}

      {#if linkedRef}
        {#if linkedStatus === 'redacted'}
          <span class="poll-status poll-status-notice">
            <Icon name="alert-circle" size={13} />
            <span>
              Linked deadline:
              <span class="poll-source-redacted">{REDACTED_REFERENCE}</span>
            </span>
          </span>
        {:else if canShowLinkedSource}
          {#if openDocumentReference}
            <button
              type="button"
              class="poll-source-link"
              aria-label={`Open linked deadline: ${linkedSourceLabel}`}
              onclick={openLinkedDeadline}
            >
              <Icon name="link" size={12} />
              <span>{linkedSourceLabel}</span>
            </button>
          {:else}
            <span class="poll-source-badge">
              <Icon name="link" size={12} />
              <span>{linkedSourceLabel}</span>
            </span>
          {/if}
        {/if}
      {/if}
    </div>
  </header>

  {#if isEditing}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      id={`${uid}-editor`}
      class="poll-editor"
      onkeydown={handleEditorEscape}
    >
      <form
        class="poll-settings-form"
        aria-label="Edit poll settings"
        novalidate
        onsubmit={handleSettingsSubmit}
      >
        <div class="poll-field">
          <label for={`${uid}-question`}>Question</label>
          <input
            id={`${uid}-question`}
            name="question"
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
            name="multiple"
            type="checkbox"
            bind:checked={draftMultiple}
          />
          <span>Allow multiple choices</span>
        </label>

        <div class="poll-field">
          <div class="poll-deadline-header">
            {#if deadlineMode === 'property' && canLinkProperty}
              <span class="poll-field-label">Voting deadline (optional)</span>
            {:else}
              <label for={`${uid}-deadline`}>Voting deadline (optional)</label>
            {/if}
            {#if canLinkProperty}
              <SegmentedControl
                value={deadlineMode}
                options={DEADLINE_MODE_OPTIONS}
                ariaLabel="Deadline source"
                onchange={setDeadlineMode}
              />
            {/if}
          </div>

          {#if deadlineMode === 'property' && canLinkProperty}
            <div class="poll-deadline-ref-fields">
              <div class="poll-field" bind:this={refPageFieldEl}>
                <span class="poll-field-sublabel">Page</span>
                <SearchPicker
                  value={refDocId}
                  options={pageSearchOptions}
                  placeholder="Search pages…"
                  ariaLabel="Search pages"
                  onchange={handleChooseRefDoc}
                />
              </div>

              {#if linkedRef && !linkedTargetReadable && refDocId === null}
                <p class="poll-field-hint">
                  Current linked deadline target is unavailable. Choose a page
                  to relink or click Unlink.
                </p>
              {/if}

              {#if refLoading}
                <p class="poll-field-hint">Loading properties…</p>
              {:else if isSelectedRefDocReadable}
                {#if deadlineFieldOptions.length === 0}
                  <p class="poll-field-hint" role="status">
                    This page has no date or time properties.
                  </p>
                {:else}
                  <div class="poll-field" bind:this={refPropFieldEl}>
                    <span class="poll-field-sublabel">
                      Date or time property
                    </span>
                    <FieldDropdown
                      value={refProperty}
                      options={deadlineFieldOptions}
                      placeholder="Choose a property…"
                      ariaLabel="Date or time property"
                      allowEmpty={false}
                      onchange={(path) => {
                        refProperty = path
                        deadlineError = ''
                      }}
                    />
                  </div>
                {/if}
              {/if}

              <p
                id={deadlineErrorId}
                class="poll-field-error"
                class:visually-hidden={!deadlineError}
                role="alert"
              >
                {deadlineError}
              </p>
            </div>
          {:else}
            <div class="poll-deadline-row">
              <input
                id={`${uid}-deadline`}
                name="deadline"
                type="datetime-local"
                bind:value={draftDeadline}
              />
              {#if draftDeadline}
                <button
                  type="button"
                  class="secondary small"
                  onclick={() => (draftDeadline = '')}
                >
                  Clear
                </button>
              {/if}
            </div>
          {/if}
        </div>

        <div class="poll-settings-actions">
          <button type="submit" class="small">
            Save settings
          </button>
          <button
            type="button"
            class="secondary small"
            onclick={() => closeEditor(true)}
          >
            Cancel
          </button>
          {#if linkedRef}
            <button
              type="button"
              class="secondary small poll-settings-unlink"
              onclick={unlinkDeadline}
            >
              Unlink
            </button>
          {/if}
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
