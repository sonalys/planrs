<script lang="ts">
  import type { ChecklistDraft } from '@/lib/models/checklist'
  import type { ChecklistRowConfig } from './checklistRowState.svelte'

  interface Props {
    draft: ChecklistDraft
    config: ChecklistRowConfig
    referenceValues: Record<string, string>
    onDraftEnter: (html: string) => void
    onDraftLabel: (html: string) => void
    onDraftBlur: (html: string) => void
    onDraftNavigate: (direction: -1 | 1) => void
  }

  let {
    draft,
    config,
    referenceValues,
    onDraftEnter,
    onDraftLabel,
    onDraftBlur,
    onDraftNavigate,
  }: Props = $props()
</script>

{#await import('@/lib/components/editor/RichTextEditor.svelte')}
  <div class="rich-text-loading skeleton" aria-hidden="true"></div>
{:then { default: RichTextEditor }}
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
    onchange={onDraftLabel}
    onEnter={onDraftEnter}
    onblur={onDraftBlur}
    onNavigateSection={(direction) =>
      onDraftNavigate(direction === 'previous' ? -1 : 1)}
  />
{/await}
