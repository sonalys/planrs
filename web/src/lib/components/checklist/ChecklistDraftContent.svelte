<script lang="ts">
  import { loadedRichTextEditor } from '@/lib/components/editor/lazyRichTextEditor.svelte'
  import type { ChecklistDraft } from '@/lib/models/page/checklist'
  import type { ChecklistRowConfig } from './checklistRowState.svelte'

  interface Props {
    draft: ChecklistDraft
    config: ChecklistRowConfig
    referenceValues: Record<string, string>
    onDraftEnter: (html: string) => 'clear' | undefined
    onDraftLabel: (html: string, key: string) => void
    onDraftBlur: (html: string, key: string) => void
    onDraftNavigate: (direction: -1 | 1) => void
    onDraftBackspace?: () => void
  }

  let {
    draft,
    config,
    referenceValues,
    onDraftEnter,
    onDraftLabel,
    onDraftBlur,
    onDraftNavigate,
    onDraftBackspace,
  }: Props = $props()

  const RichTextEditor = $derived(loadedRichTextEditor())

  // A row that is being replaced still reports its last edit and its blur.
  // Naming the draft lets the owner ignore reports from a row it has retired.
  // svelte-ignore state_referenced_locally
  const key = draft.key
</script>

{#if RichTextEditor}
  <RichTextEditor
    value={draft.label}
    collaboration={null}
    compact
    inlineOnly
    singleLine
    placeholder={config.labelName}
    ariaLabel={config.labelName}
    referenceOptions={config.linkOptions}
    users={config.users}
    currentUser={config.currentUser}
    referenceValueResolver={config.resolveReferenceValue}
    referencePropertyValueResolver={config.resolveReferencePropertyValue}
    onOpenReference={config.openDocumentReference}
    onOpenUser={config.openUser}
    loadReferenceTarget={config.loadReferenceTarget}
    {referenceValues}
    onchange={(html) => onDraftLabel(html, key)}
    onEnter={onDraftEnter}
    onblur={(html) => onDraftBlur(html, key)}
    onNavigateSection={(direction) =>
      onDraftNavigate(direction === 'previous' ? -1 : 1)}
    onBackspaceEmpty={() => {
      if (!onDraftBackspace) return false
      onDraftBackspace()
      return true
    }}
  />
{:else}
  <div class="rich-text-loading skeleton" aria-hidden="true"></div>
{/if}
