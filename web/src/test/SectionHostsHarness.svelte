<script lang="ts">
  import { untrack } from 'svelte'
  import type { PageSectionHostContext } from '@/lib/components/page/pageSectionHostContext'
  import { SectionWidgetNode } from '@/lib/editor/virtualSections'

  interface Props {
    /** Bumping this re-runs the effect that creates the node views. */
    revision: number
    host: HTMLElement
  }

  let { revision, host }: Props = $props()
  // Each widget reads only its own label, like two independent blocks.
  let first = $state('one')
  let second = $state('one')

  export function setLabels(next: { first?: string; second?: string }): void {
    if (next.first !== undefined) first = next.first
    if (next.second !== undefined) second = next.second
  }

  type NodeViewFactory = (props: {
    node: { attrs: { id: string } }
  }) => { dom: HTMLElement }

  // The editor creates node views while one of its effects syncs the page
  // structure, so the hosts are mounted from inside a running effect here too.
  $effect(() => {
    void revision
    untrack(() => {
      const context: PageSectionHostContext = {
        widget,
        dropzone,
        caret,
        draft,
        indexOf: () => 0,
      }
      const extension = SectionWidgetNode.configure({ context })
      const factory = (
        extension.config.addNodeView as unknown as (
          this: unknown,
        ) => NodeViewFactory
      ).call({ options: extension.options })
      for (const id of ['first', 'second']) {
        if (host.querySelector(`[data-section-widget-frame="${id}"]`)) {
          continue
        }
        host.append(factory({ node: { attrs: { id } } }).dom)
      }
    })
  })
</script>

{#snippet widget(id: string)}
  <span data-widget={id}>{id === 'first' ? first : second}</span>
{/snippet}

{#snippet dropzone(_index: number)}{/snippet}

{#snippet caret(_id: string)}{/snippet}

{#snippet draft(_id: string)}{/snippet}
