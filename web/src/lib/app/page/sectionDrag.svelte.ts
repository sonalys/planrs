import { tick } from 'svelte'
import {
  nearestDropCenter,
  pageSectionDropIndexAt,
  planSectionGroupMove,
} from '@/lib/drag/arrange'
import { setDragPreview } from '@/lib/drag/dragImage'
import { beginInternalDrag, endInternalDrag } from '@/lib/drag/internalDrag'
import { arrangeState, setArrangeSelection } from './arrange.svelte'
import {
  checklistDropAt,
  checklistReorderState,
  dropChecklistSlot,
} from './checklistReorder.svelte'
import {
  movePageSectionsTo,
  type PageSectionKey,
  pageSectionsState,
} from './pageSections.svelte'
import {
  dropTableRowAtY,
  tableRowDropAtY,
  tableRowsState,
} from './tableRows.svelte'

class SectionDragState {
  pageSectionDrag = $state<PageSectionKey | null>(null)
  pageSectionDragKeys = $state<PageSectionKey[]>([])
  pageSectionDrop = $state<{ index: number } | null>(null)
}

export const sectionDragState = new SectionDragState()

export function beginPageSectionDrag(
  event: DragEvent,
  key: PageSectionKey,
): void {
  if (sectionDragState.pageSectionDrag === key) return
  setDragPreview(
    event,
    document.querySelector<HTMLElement>(
      `section[data-page-section="${CSS.escape(key)}"]`,
    ),
  )
  if (!arrangeState.arrangeSelection.includes(key)) setArrangeSelection([key])
  arrangeState.arrangeActiveSection = key
  sectionDragState.pageSectionDrag = key
  sectionDragState.pageSectionDragKeys = arrangeState.arrangeSelection.includes(
    key,
  )
    ? arrangeState.arrangeSelection
    : [key]
  sectionDragState.pageSectionDrop = null
  beginInternalDrag(event.dataTransfer)
}

export function endPageSectionDrag(): void {
  sectionDragState.pageSectionDrag = null
  sectionDragState.pageSectionDragKeys = []
  sectionDragState.pageSectionDrop = null
  endInternalDrag()
}

export function dragOverPageSection(event: DragEvent, index: number): void {
  if (!sectionDragState.pageSectionDrag) return
  event.preventDefault()
  event.stopPropagation()
  sectionDragState.pageSectionDrop = pageSectionDropAt(index)
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
}

function pageSectionDropAt(index: number): { index: number } | null {
  if (!sectionDragState.pageSectionDrag) return null
  const keys = sectionDragState.pageSectionDragKeys.length
    ? sectionDragState.pageSectionDragKeys
    : [sectionDragState.pageSectionDrag]
  return planSectionGroupMove(
    pageSectionsState.pageSections.map((section) => section.id),
    keys,
    index,
  )
    ? { index }
    : null
}

export function dragOverPageSectionBody(event: DragEvent, index: number): void {
  if (!sectionDragState.pageSectionDrag) return
  event.preventDefault()
  event.stopPropagation()
  sectionDragState.pageSectionDrop = pageSectionDropAt(
    pageSectionDropIndexAt(event, index),
  )
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
}

function dropPageSectionAt(index: number): void {
  if (!sectionDragState.pageSectionDrag) return
  const keys = sectionDragState.pageSectionDragKeys.length
    ? sectionDragState.pageSectionDragKeys
    : [sectionDragState.pageSectionDrag]
  const anchor = sectionDragState.pageSectionDrag
  const order = pageSectionsState.pageSections.map((section) => section.id)
  const plan = planSectionGroupMove(order, keys, index)
  endPageSectionDrag()
  if (!plan) return
  const remaining = order.filter((id) => !plan.keys.includes(id))
  const after =
    plan.insertAt > 0 ? (remaining[plan.insertAt - 1] ?? null) : null
  void movePageSectionsAfter(plan.keys, after, anchor)
}

async function movePageSectionsAfter(
  keys: PageSectionKey[],
  after: PageSectionKey | null,
  anchor: PageSectionKey,
): Promise<void> {
  if (!(await movePageSectionsTo(keys, after))) return
  await tick()
  document
    .querySelector<HTMLElement>(
      `[data-page-block-handle="${CSS.escape(anchor)}"]`,
    )
    ?.focus({ preventScroll: true })
}

export function dropPageSection(event: DragEvent, index: number): void {
  if (!sectionDragState.pageSectionDrag) return
  event.preventDefault()
  event.stopPropagation()
  dropPageSectionAt(index)
}

export function dropPageSectionBody(event: DragEvent, index: number): void {
  if (!sectionDragState.pageSectionDrag) return
  event.preventDefault()
  event.stopPropagation()
  dropPageSectionAt(pageSectionDropIndexAt(event, index))
}

function pageSectionDropIndexAtY(clientY: number): number {
  let index = 0
  for (const section of pageSectionsState.pageSections) {
    const element = document.querySelector<HTMLElement>(
      `section[data-page-section="${CSS.escape(section.id)}"]`,
    )
    if (element) {
      const rect = element.getBoundingClientRect()
      if (clientY < rect.top + rect.height / 2) return index
    }
    index += 1
  }
  return index
}

function checklistDropIndexAtY(clientY: number): number | null {
  if (!checklistReorderState.checklistDragSection) return null
  const section = document.querySelector<HTMLElement>(
    `section[data-page-section="${CSS.escape(checklistReorderState.checklistDragSection)}"]`,
  )
  const slots = section?.querySelectorAll<HTMLElement>('.check-slot')
  if (!slots || slots.length === 0) return null
  const centers = Array.from(slots, (slot) => {
    const rect = slot.getBoundingClientRect()
    return rect.top + rect.height / 2
  })
  return nearestDropCenter(centers, clientY)
}

export function pageDragActive(): boolean {
  return Boolean(
    sectionDragState.pageSectionDrag ||
      checklistReorderState.checklistDragKey ||
      tableRowsState.tableRowDrag,
  )
}

export function handlePageDragOver(event: DragEvent): void {
  if (
    !sectionDragState.pageSectionDrag &&
    !checklistReorderState.checklistDragKey &&
    !tableRowsState.tableRowDrag
  )
    return
  if (sectionDragState.pageSectionDrag) {
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    sectionDragState.pageSectionDrop = pageSectionDropAt(
      pageSectionDropIndexAtY(event.clientY),
    )
    return
  }
  if (checklistReorderState.checklistDragKey) {
    const index = checklistDropIndexAtY(event.clientY)
    if (index === null) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    checklistReorderState.checklistDrop = checklistDropAt(index)
    return
  }
  if (tableRowsState.tableRowDrag) {
    const drop = tableRowDropAtY(event.clientY)
    tableRowsState.tableRowDrop = drop
    if (!drop) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  }
}

export function handlePageDrop(event: DragEvent): void {
  if (sectionDragState.pageSectionDrag) {
    event.preventDefault()
    event.stopPropagation()
    dropPageSectionAt(
      sectionDragState.pageSectionDrop?.index ??
        pageSectionDropIndexAtY(event.clientY),
    )
    return
  }
  if (
    checklistReorderState.checklistDragKey &&
    checklistReorderState.checklistDragSection
  ) {
    const index =
      checklistReorderState.checklistDrop?.index ??
      checklistDropIndexAtY(event.clientY)
    if (index === null) return
    event.preventDefault()
    event.stopPropagation()
    dropChecklistSlot(event, checklistReorderState.checklistDragSection, index)
    return
  }
  if (tableRowsState.tableRowDrag) {
    if (!tableRowDropAtY(event.clientY)) return
    event.preventDefault()
    event.stopPropagation()
    dropTableRowAtY(event.clientY)
  }
}
