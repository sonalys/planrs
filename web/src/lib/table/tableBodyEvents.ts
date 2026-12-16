import { getContext, setContext } from 'svelte'
import type { TableRowKey } from '@/lib/models/ids'

export interface TableBodyEventHandlers {
  onpointerdown?: (event: PointerEvent) => void
  onclickcapture?: (event: MouseEvent) => void
  onclick?: (event: MouseEvent) => void
  onkeydown?: (event: KeyboardEvent) => void
}

export const REVEAL_TABLE_ROW_EVENT = 'planrs-reveal-table-row'

export interface RevealTableRowDetail {
  rowRef: TableRowKey
  revealed: boolean
}

const TABLE_BODY_EVENTS_KEY = Symbol('planrs-table-body-events')

export function setTableBodyEventHandlers(
  handlers: TableBodyEventHandlers,
): void {
  setContext(TABLE_BODY_EVENTS_KEY, handlers)
}

export function getTableBodyEventHandlers(): TableBodyEventHandlers | null {
  return getContext<TableBodyEventHandlers | undefined>(TABLE_BODY_EVENTS_KEY) ?? null
}
