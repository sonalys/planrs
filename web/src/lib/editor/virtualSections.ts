import { mount, unmount } from 'svelte'
import PageSectionHost from '@/lib/components/page/PageSectionHost.svelte'
import type { PageSectionHostContext } from '@/lib/components/page/pageSectionHostContext'
import {
  createFlowSectionNode,
  createSectionWidgetNode,
  flowStructureUpdate,
  type SectionHostMount,
  type SectionHostRole,
} from './virtualSectionNodes'

/**
 * Mount one page-chrome host inside a NodeView. The mounted component renders a
 * snippet owned by `PageSections`, so the DOM stays exactly what the page
 * rendered before the single-root editor existed while the editor treats it as
 * non-editable decoration.
 */
function mountSectionHost(
  context: PageSectionHostContext | null,
  sectionId: string,
  role: SectionHostRole,
): SectionHostMount | null {
  if (!context) return null
  const dom = document.createElement('div')
  dom.className = `page-section-${role}-host`
  // The editor's widget frame is already non-editable; adding
  // contenteditable=false here would block one browser selection from crossing
  // into the nested checklist or table editor when the bridge opens.
  dom.dataset.sectionHost = role
  let instance: ReturnType<typeof mount> | null = null
  let destroyed = false
  // A NodeView is often created while a Svelte effect is running (the editor
  // syncs its document from one). Mounting there would make this root a child
  // of that effect; when the effect runs again Svelte detaches such roots but
  // leaves them linked to each other, and two of them updating in one flush
  // then leaves one permanently marked as pending, so its block stops
  // re-rendering. A microtask runs outside every effect.
  queueMicrotask(() => {
    if (destroyed) return
    instance = mount(PageSectionHost, {
      target: dom,
      props: { ctx: context, sectionId, role },
    })
  })
  return {
    dom,
    destroy: () => {
      destroyed = true
      if (instance) void unmount(instance)
    },
  }
}

export const FlowSectionNode =
  createFlowSectionNode<PageSectionHostContext>(mountSectionHost)

export const SectionWidgetNode =
  createSectionWidgetNode<PageSectionHostContext>(mountSectionHost)

export { flowStructureUpdate }
export {
  deleteTextAcrossSections,
  type FlowSectionInput,
  flowDocumentJSON,
  type PageRangeSection,
  pageRangeSections,
  replaceAcrossSections,
  sectionAt,
  sectionIdAt,
  sectionRange,
  type SerializedFlowSection,
  serializeFlowSections,
  sliceWithinSection,
  widgetKind,
} from './virtualSectionRange'
