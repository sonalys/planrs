<script lang="ts">
  import type { ComponentProps } from "svelte";
  import type RichTextEditorComponent from "@/lib/components/editor/RichTextEditor.svelte";
  import { loadedRichTextEditor } from "@/lib/components/editor/lazyRichTextEditor.svelte";
  import type { SectionContent } from "@/lib/editor/sectionContent";
  import type { ArrowAxis } from "@/lib/navigation/pageSectionFocus";
  import { moveReadOnlyCaret } from "@/lib/navigation/readOnlyCaret";

  type EditorProps = ComponentProps<typeof RichTextEditorComponent>;

  interface ViewTextEditorProps {
    linkOptions?: EditorProps["referenceOptions"];
    users?: EditorProps["users"];
    groups?: EditorProps["groups"];
    currentUser?: EditorProps["currentUser"];
    referenceValues?: EditorProps["referenceValues"];
    resolveReferenceValue?: EditorProps["referenceValueResolver"];
    resolveReferencePropertyValue?: EditorProps["referencePropertyValueResolver"];
    openDocumentReference?: EditorProps["onOpenReference"];
    openUser?: EditorProps["onOpenUser"];
    loadReferenceTarget?: EditorProps["loadReferenceTarget"];
  }

  interface Props {
    content: SectionContent | null;
    editorProps?: ViewTextEditorProps;

    onNavigate?: (direction: "previous" | "next", axis: ArrowAxis) => void;
  }

  let { content, editorProps = {}, onNavigate }: Props = $props();

  const RichTextEditor = $derived(loadedRichTextEditor());
</script>

{#if content?.kind === "heading"}
  {#if onNavigate}
    <div
      class="rich-text-content view-text-content view-heading"
      role="textbox"
      aria-readonly="true"
      aria-label="Viewed heading"
      tabindex="0"
      onkeydown={(event) =>
        moveReadOnlyCaret(event.currentTarget, event, onNavigate)}
    >
      <svelte:element this={`h${content.level}`}>{content.text}</svelte:element>
    </div>
  {:else}
    <div class="rich-text-content view-text-content view-heading">
      <svelte:element this={`h${content.level}`}>{content.text}</svelte:element>
    </div>
  {/if}
{:else if content?.kind === "text"}
  {#if RichTextEditor}
    <div class="view-text-content">
      <RichTextEditor
        value={typeof content.doc === "string" ? content.doc : ""}
        doc={typeof content.doc === "string" ? null : content.doc}
        allowHeadings
        readOnly
        nativeSelection
        ariaLabel="Viewed text"
        referenceOptions={editorProps.linkOptions}
        users={editorProps.users}
        groups={editorProps.groups}
        currentUser={editorProps.currentUser}
        referenceValues={editorProps.referenceValues}
        referenceValueResolver={editorProps.resolveReferenceValue}
        referencePropertyValueResolver={editorProps.resolveReferencePropertyValue}
        onOpenReference={editorProps.openDocumentReference}
        onOpenUser={editorProps.openUser}
        loadReferenceTarget={editorProps.loadReferenceTarget}
        onNavigateSection={onNavigate
          ? (direction, _sectionId, axis) =>
              onNavigate(direction, axis ?? "line")
          : undefined}
        onchange={() => {}}
      />
    </div>
  {:else}
    <div class="skeleton view-text-skeleton" aria-hidden="true"></div>
  {/if}
{/if}
