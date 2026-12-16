import type { NodeViewConstructor } from '@tiptap/pm/view'
import { mount, unmount } from 'svelte'
import PageSectionHost from '@/lib/components/page/PageSectionHost.svelte'
import type { PageSectionHostContext } from '@/lib/components/page/pageSectionHostContext'
import {
  createFlowSectionGuardPlugin,
  createFlowSectionNodeView,
  createSectionWidgetNodeView,
  flowStructureUpdate,
  type SectionHostMount,
  type SectionHostRole,
} from './virtualSectionNodes'

function mountSectionHost(
  context: PageSectionHostContext | null,
  sectionId: string,
  role: SectionHostRole,
): SectionHostMount | null {
  if (!context) return null
  const dom = document.createElement('div')
  dom.className = `page-section-${role}-host`
  dom.dataset.sectionHost = role
  let instance: ReturnType<typeof mount> | null = null
  let destroyed = false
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

function registerDraftHost(
  context: PageSectionHostContext | null,
  sectionId: string,
  container: HTMLElement,
): (() => void) | null {
  return context?.registerDraftHost?.(sectionId, container) ?? null
}

export function createPageFlowSectionNodeView(
  context: PageSectionHostContext | null,
): NodeViewConstructor {
  return createFlowSectionNodeView<PageSectionHostContext>(
    registerDraftHost,
    context,
  )
}

export function createPageSectionWidgetNodeView(
  context: PageSectionHostContext | null,
): NodeViewConstructor {
  return createSectionWidgetNodeView<PageSectionHostContext>(
    mountSectionHost,
    registerDraftHost,
    context,
  )
}

export { createFlowSectionGuardPlugin, flowStructureUpdate }
export {
  deleteTextAcrossSections,
  type FlowSectionInput,
  type FlowSectionStructure,
  flowDocumentJSON,
  flowSectionStructure,
  isPmFlowSectionEmpty,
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
