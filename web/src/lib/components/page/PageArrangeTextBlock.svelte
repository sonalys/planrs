<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import type * as Y from 'yjs'
  import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
  import { preserveTextSelection } from '@/lib/collab/textSelection'
  import type ChecklistBlock from '@/lib/components/checklist/ChecklistBlock.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { loadRichTextEditor } from '@/lib/components/editor/lazyRichTextEditor.svelte'
  import RemoteTextSelection from '@/lib/components/editor/RemoteTextSelection.svelte'
  import { sectionContent } from '@/lib/editor/sectionContent'
  import type { PageReference } from '@/lib/models/page/references'
  import type {
    SectionCommand,
    SectionCommandId,
  } from '@/lib/models/page/sectionCommands'
  import type { PageSectionEntry } from '@/lib/models/types'
  import type { AdjacentSectionOptions } from '@/lib/navigation/pageSectionFocus'
  import type { Draft } from '@/lib/utils/draft.svelte'

  type HeadingLevel = 1 | 2 | 3
  const HEADING_LEVELS: HeadingLevel[] = [1, 2, 3]
  type ChecklistProps = ComponentProps<typeof ChecklistBlock>

  interface Props {
    section: PageSectionEntry
    index: number
    pageCanWrite: boolean
    pageReorderMode: boolean
    arrangeActiveSection: string | null
    arrangeSelection: string[]
    pageSectionDragKeys: string[]
    pageSectionLabel: (section: PageSectionEntry | string) => string
    startSectionDrag: (event: DragEvent, key: string) => void
    endPageSectionDrag: () => void
    dragOverPageSectionBody: (event: DragEvent, index: number) => void
    dropPageSectionBody: (event: DragEvent, index: number) => void
    confirmRemoveSection: (key: string) => void
    remoteSelections: ChecklistProps['remoteSelections']
    linkOptions: ChecklistProps['linkOptions']
    currentUserSummary: ChecklistProps['currentUser']
    userDirectory: ChecklistProps['users']
    groups?: ChecklistProps['groups']
    referenceValues: ChecklistProps['referenceValues']
    resolveReferenceValue: ChecklistProps['resolveReferenceValue']
    resolveReferencePropertyValue: ChecklistProps['resolveReferencePropertyValue']
    openDocumentReference: ChecklistProps['openDocumentReference']
    openUserProfile: ChecklistProps['openUser']
    loadReferenceTarget: ChecklistProps['loadReferenceTarget']
    onError?: (message: string) => void
    updateRichTextReferences: (
      key: string,
      references: PageReference[],
    ) => void
    sectionDrafts: Draft<Record<string, string>>
    headingDrafts: Draft<Record<string, string>>
    collabDoc: Y.Doc | null
    editorSectionCommands: readonly SectionCommand[]
    addSectionAfter: (afterKey: string, value?: string) => Promise<void>
    applyTextSectionCommand: (
      sectionId: string,
      commandId: SectionCommandId,
      html: string,
    ) => (() => void) | undefined
    focusAdjacentPageSection: (
      id: string,
      direction: -1 | 1,
      options?: boolean | AdjacentSectionOptions,
    ) => boolean
    saveHeadingSection: (id: string, value: string) => void
    saveSection: (id: string, html: string) => void
    scheduleHeadingSave: (id: string, value: string) => void
    scheduleSectionSave: (id: string, html: string) => void
    setHeadingLevel: (
      section: PageSectionEntry,
      level: HeadingLevel,
    ) => Promise<void>
  }

  let {
    section,
    index,
    pageCanWrite,
    pageReorderMode,
    arrangeActiveSection,
    arrangeSelection,
    pageSectionDragKeys,
    pageSectionLabel,
    startSectionDrag,
    endPageSectionDrag,
    dragOverPageSectionBody,
    dropPageSectionBody,
    confirmRemoveSection,
    remoteSelections,
    linkOptions,
    currentUserSummary,
    userDirectory,
    groups = [],
    referenceValues,
    resolveReferenceValue,
    resolveReferencePropertyValue,
    openDocumentReference,
    openUserProfile,
    loadReferenceTarget,
    onError,
    updateRichTextReferences,
    sectionDrafts,
    headingDrafts,
    collabDoc,
    editorSectionCommands,
    addSectionAfter,
    applyTextSectionCommand,
    focusAdjacentPageSection,
    saveHeadingSection,
    saveSection,
    scheduleHeadingSave,
    scheduleSectionSave,
    setHeadingLevel,
  }: Props = $props()
</script>

{#snippet arrangeChrome(key: string)}
  {#if pageReorderMode && pageCanWrite}
    {#if arrangeSelection.includes(key)}
      <div class="page-block-arrange-frame" aria-hidden="true"></div>
    {/if}
    <div class="page-block-rail-right">
      <button
        type="button"
        class="page-block-arrange-delete"
        title="Delete section"
        aria-label="Delete section"
        onclick={() => confirmRemoveSection(key)}
      >
        <Icon name="trash" />
      </button>
    </div>
  {/if}
{/snippet}

{#if section.type === 'heading'}
  {@const collabSection = collabDoc
    ? sectionContent(
        collabDoc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT)),
        section.id,
      )
    : null}
  {@const headingLevel = section.level ?? 2}
  {@const headingValue =
    headingDrafts.value[section.id] ??
    (collabSection?.kind === 'heading' ? collabSection.text : undefined) ??
    section.value ??
    ''}
  {@const headingSelections = remoteSelections[section.id] ?? []}
  <section
    class="block heading-block page-block"
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-touch-drag={pageCanWrite ? 'hold' : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <div class="page-block-content" inert={pageReorderMode}>
      <div class="heading-editor" data-focus-key={section.id}>
        <div
          class={`heading-field level-${headingLevel}`}
          class:read-only={!pageCanWrite}
        >
          <RemoteTextSelection
            text={headingValue}
            selections={headingSelections}
          />
          {#if pageCanWrite}
            <input
              class="heading-input"
              class:level-1={headingLevel === 1}
              class:level-2={headingLevel === 2}
              class:level-3={headingLevel === 3}
              data-heading-level={headingLevel}
              data-selection-key={section.id}
              value={headingValue}
              placeholder="Heading"
              aria-label={`Heading ${headingLevel}`}
              use:preserveTextSelection
              oninput={(event) =>
                scheduleHeadingSave(section.id, event.currentTarget.value)}
              onblur={(event) =>
                saveHeadingSection(section.id, event.currentTarget.value)}
              onkeydown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.currentTarget.blur()
                  return
                }
                if (
                  (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
                  !event.shiftKey &&
                  !event.ctrlKey &&
                  !event.metaKey &&
                  !event.altKey &&
                  event.currentTarget.selectionStart ===
                    event.currentTarget.selectionEnd
                ) {
                  const moved = focusAdjacentPageSection(
                    section.id,
                    event.key === 'ArrowUp' ? -1 : 1,
                  )
                  if (moved) {
                    event.preventDefault()
                    return
                  }
                }
                if (
                  event.key !== 'Enter' ||
                  event.shiftKey ||
                  event.ctrlKey ||
                  event.metaKey ||
                  event.altKey ||
                  !pageCanWrite
                ) {
                  return
                }
                event.preventDefault()
                event.currentTarget.blur()
                void addSectionAfter(section.id)
              }}
            />
          {:else}
            <div
              class="heading-input read-only"
              class:level-1={headingLevel === 1}
              class:level-2={headingLevel === 2}
              class:level-3={headingLevel === 3}
              data-heading-level={headingLevel}
              data-selection-key={section.id}
              aria-label={`Heading ${headingLevel}`}
            >
              {headingValue}
            </div>
          {/if}
        </div>
        {#if pageCanWrite}
          <div class="heading-level-menu">
            <button
              type="button"
              class="heading-level-trigger"
              title="Heading level"
              aria-label={`Heading level: H${headingLevel}`}
              aria-haspopup="menu"
            >
              H{headingLevel}
            </button>
            <div
              class="heading-level-options"
              role="menu"
              aria-label="Heading level"
            >
              {#each HEADING_LEVELS as level (level)}
                <button
                  type="button"
                  class:active={headingLevel === level}
                  role="menuitemradio"
                  aria-checked={headingLevel === level}
                  title={`Heading ${level}`}
                  aria-label={`Heading ${level}`}
                  onmousedown={(event) => event.preventDefault()}
                  onclick={() => void setHeadingLevel(section, level)}
                >
                  H{level}
                </button>
              {/each}
            </div>
          </div>
        {/if}
      </div>
    </div>
    {@render arrangeChrome(section.id)}
  </section>
{:else}
  <section
    class="block text-block page-block"
    class:dragging={pageSectionDragKeys.includes(section.id)}
    class:arrange-active={pageReorderMode &&
      arrangeActiveSection === section.id}
    data-page-section={section.id}
    data-touch-drag={pageCanWrite ? 'hold' : undefined}
    ondragstart={pageCanWrite
      ? (event) => startSectionDrag(event, section.id)
      : undefined}
    ondragend={pageCanWrite ? endPageSectionDrag : undefined}
    role="group"
    aria-label={pageSectionLabel(section)}
    ondragover={(event) => dragOverPageSectionBody(event, index)}
    ondrop={(event) => dropPageSectionBody(event, index)}
  >
    <div class="page-block-content" inert={pageReorderMode}>
      <div
        class="section-editor"
        data-focus-key={section.id}
        data-page-section={section.id}
      >
        {#await loadRichTextEditor()}
          <div class="rich-text-loading skeleton" aria-hidden="true"></div>
        {:then RichTextEditor}
          {@const collabSection =
            collabDoc && !sectionDrafts.value[section.id]
              ? sectionContent(
                  collabDoc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT)),
                  section.id,
                )
              : null}
          <RichTextEditor
            value={sectionDrafts.value[section.id] ??
              (collabSection?.kind === 'text' &&
              typeof collabSection.doc === 'string'
                ? collabSection.doc
                : undefined) ??
              section.value ??
              ''}
            doc={collabSection?.kind === 'text' &&
            typeof collabSection.doc !== 'string'
              ? collabSection.doc
              : null}
            collaboration={null}
            readOnly={!pageCanWrite}
            placeholder="Type / for commands, or start writing…"
            ariaLabel="Text section"
            referenceOptions={linkOptions}
            users={userDirectory}
            {groups}
            currentUser={currentUserSummary}
            referenceValueResolver={resolveReferenceValue}
            referencePropertyValueResolver={resolveReferencePropertyValue}
            onOpenReference={openDocumentReference}
            onOpenUser={openUserProfile}
            {loadReferenceTarget}
            {onError}
            {referenceValues}
            onreferenceschange={(ids: PageReference[]) =>
              updateRichTextReferences(section.id, ids)}
            onEnterAtEnd={() => void addSectionAfter(section.id)}
            sectionCommands={editorSectionCommands}
            onSectionCommand={(commandId: SectionCommandId, html: string) =>
              applyTextSectionCommand(section.id, commandId, html)}
            onNavigateSection={(direction, _sectionId, axis) => {
              focusAdjacentPageSection(
                section.id,
                direction === 'previous' ? -1 : 1,
                axis === 'character' ? { columnX: null } : undefined,
              )
            }}
            onchange={(html: string) => {
              if (collabDoc) {
                if (sectionDrafts.value[section.id] === html) return
                sectionDrafts.value = {
                  ...sectionDrafts.value,
                  [section.id]: html,
                }
              } else {
                scheduleSectionSave(section.id, html)
              }
            }}
            onblur={(html: string) => saveSection(section.id, html)}
          />
        {/await}
      </div>
    </div>
    {@render arrangeChrome(section.id)}
  </section>
{/if}
