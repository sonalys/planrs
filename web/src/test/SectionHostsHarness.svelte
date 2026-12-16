<script lang="ts">
  import { untrack } from "svelte";
  import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
  import type { EditorView } from "@tiptap/pm/view";
  import type { PageSectionHostContext } from "@/lib/components/page/pageSectionHostContext";
  import { createPageSectionWidgetNodeView } from "@/lib/editor/virtualSections";

  interface Props {
    revision: number;
    host: HTMLElement;
  }

  let { revision, host }: Props = $props();
  let first = $state("one");
  let second = $state("one");

  export function setLabels(next: { first?: string; second?: string }): void {
    if (next.first !== undefined) first = next.first;
    if (next.second !== undefined) second = next.second;
  }

  $effect(() => {
    void revision;
    untrack(() => {
      const context: PageSectionHostContext = {
        widget,
        draft,
      };
      const factory = createPageSectionWidgetNodeView(context);
      for (const id of ["first", "second"]) {
        if (host.querySelector(`[data-section-widget-frame="${id}"]`)) {
          continue;
        }
        const view = factory(
          { attrs: { id } } as unknown as ProseMirrorNode,
          {} as EditorView,
          () => 0,
          [],
          {} as never,
        );
        host.append(view.dom);
      }
    });
  });
</script>

{#snippet widget(id: string)}
  <span data-widget={id}>{id === "first" ? first : second}</span>
{/snippet}

{#snippet draft(_id: string)}{/snippet}
