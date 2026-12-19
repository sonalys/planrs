<script lang="ts">
  import PageTitle from '@/lib/components/page/PageTitle.svelte'
  import PageSectionsHarness from '@/test/PageSectionsHarness.svelte'
  import { WasmCrdtDocument } from '@/lib/api/wasm'
  import { Awareness } from '@/lib/collab/collabAwareness'
  import { applyEditorPageBlockOps } from '@/lib/collab/crdtBus'
  import type { CollaborationConfig } from '@/lib/editor/editorCollaboration'
  import { newSectionId } from '@/lib/models/ids'
  import type { PageSectionEntry } from '@/lib/models/types'
  import { focusTextSection } from '@/lib/navigation/focusNavigation'
  import { focusAdjacentPageSection } from '@/lib/navigation/pageSectionFocus'

  interface Props {
    doc: WasmCrdtDocument
    awareness: Awareness
    initialSections: PageSectionEntry[]
    initialTitle?: string
  }

  let {
    doc,
    awareness,
    initialSections,
    initialTitle = '📄 Untitled',
  }: Props = $props()

  let title = $state('')
  let sections = $state<PageSectionEntry[]>([])
  $effect(() => {
    title = initialTitle
  })
  $effect(() => {
    sections = [...initialSections]
  })

  function focusFirst(): void {
    const attempt = (remaining: number) => {
      if (focusAdjacentPageSection(sections, '', 1)) return
      if (remaining > 0) requestAnimationFrame(() => attempt(remaining - 1))
    }
    attempt(60)
  }

  function addAfter(afterKey: string): void {
    const idx = sections.findIndex((s) => s.id === afterKey)
    const id = newSectionId()
    const nextEntry: PageSectionEntry = { id, type: 'text', value: '' }
    applyEditorPageBlockOps(
      doc,
      [
        {
          op: 'insertBlocks',
          blocks: [nextEntry],
          ...(idx >= 0 ? { after: afterKey } : { index: sections.length }),
        },
      ],
      false,
    )
    const next = [...sections]
    next.splice(idx >= 0 ? idx + 1 : next.length, 0, nextEntry)
    sections = next
    void focusTextSection(id)
  }

  function collaborationFor(section: string): CollaborationConfig {
    return {
      doc,
      section,
      awareness,
      user: { name: 'Alice', color: '#ff0000' },
    }
  }
</script>

<PageTitle
  value={title}
  editable={true}
  onchange={(next) => {
    title = next
  }}
  oncommit={() => {}}
  onenter={focusFirst}
  onfocus={() => {}}
  oniconclick={() => {}}
/>

<PageSectionsHarness
  {sections}
  newSectionAfterKey={null}
  collabDoc={doc}
  {collaborationFor}
  onAddSectionAfter={addAfter}
/>
