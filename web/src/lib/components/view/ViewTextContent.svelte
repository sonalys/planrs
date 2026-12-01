<script lang="ts">
  import type { ComponentProps } from 'svelte'
  import type RichTextEditorComponent from '@/lib/components/editor/RichTextEditor.svelte'
  import { loadedRichTextEditor } from '@/lib/components/editor/lazyRichTextEditor.svelte'
  import type { SectionContent } from '@/lib/editor/sectionContent'

  type EditorProps = ComponentProps<typeof RichTextEditorComponent>

  /** What the page gives its other editors to show and open references. */
  interface ViewTextEditorProps {
    linkOptions?: EditorProps['referenceOptions']
    users?: EditorProps['users']
    currentUser?: EditorProps['currentUser']
    referenceValues?: EditorProps['referenceValues']
    resolveReferenceValue?: EditorProps['referenceValueResolver']
    resolveReferencePropertyValue?: EditorProps['referencePropertyValueResolver']
    openDocumentReference?: EditorProps['onOpenReference']
    openUser?: EditorProps['onOpenUser']
    loadReferenceTarget?: EditorProps['loadReferenceTarget']
  }

  interface Props {
    /** The viewed block's text or heading; null while it is not known. */
    content: SectionContent | null
    editorProps?: ViewTextEditorProps
  }

  /**
   * A view of another page's text block or heading (FR-SECTION-077,
   * FR-SECTION-079). It is read-only for everyone (FR-SECTION-080): the text
   * can be selected and copied and its references opened, never edited.
   */
  let { content, editorProps = {} }: Props = $props()

  const RichTextEditor = $derived(loadedRichTextEditor())
</script>

{#if content?.kind === 'heading'}
  <div class="rich-text-content view-text-content view-heading">
    {#if content.level === 1}
      <h1>{content.text}</h1>
    {:else if content.level === 3}
      <h3>{content.text}</h3>
    {:else}
      <h2>{content.text}</h2>
    {/if}
  </div>
{:else if content?.kind === 'text'}
  {#if RichTextEditor}
    <div class="view-text-content">
      <RichTextEditor
        value={typeof content.doc === 'string' ? content.doc : ''}
        doc={typeof content.doc === 'string' ? null : content.doc}
        readOnly
        nativeSelection
        ariaLabel="Viewed text"
        referenceOptions={editorProps.linkOptions}
        users={editorProps.users}
        currentUser={editorProps.currentUser}
        referenceValues={editorProps.referenceValues}
        referenceValueResolver={editorProps.resolveReferenceValue}
        referencePropertyValueResolver={editorProps.resolveReferencePropertyValue}
        onOpenReference={editorProps.openDocumentReference}
        onOpenUser={editorProps.openUser}
        loadReferenceTarget={editorProps.loadReferenceTarget}
        onchange={() => {}}
      />
    </div>
  {:else}
    <div class="skeleton view-text-skeleton" aria-hidden="true"></div>
  {/if}
{/if}
