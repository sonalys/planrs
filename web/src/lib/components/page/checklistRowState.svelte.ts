import type { AwarenessSelection } from '@/lib/collab/awareness'
import type {
  ChecklistEntryEditor,
  ChecklistItemState,
} from '@/lib/models/checklist'

/**
 * Reactive state for one row mounted by a Tiptap task-item NodeView. The
 * NodeView owns the `<li>`; mutating this object updates the row without
 * remounting its label editor.
 */
export interface ChecklistRowInitial {
  item: ChecklistItemState
  index: number
  canWriteSource: boolean
  itemCanWrite: boolean
  dragKey: string | null
  drop: { index: number } | null
  dropActive: boolean
  editor: ChecklistEntryEditor | null
  remoteSelections: Record<string, AwarenessSelection[]>
  referenceValues: Record<string, string>
}

export class ChecklistRowState {
  item: ChecklistItemState
  index: number
  canWriteSource: boolean
  itemCanWrite: boolean
  dragKey: string | null
  drop: { index: number } | null
  dropActive: boolean
  editor: ChecklistEntryEditor | null
  remoteSelections: Record<string, AwarenessSelection[]>
  referenceValues: Record<string, string>

  constructor(initial: ChecklistRowInitial) {
    this.item = $state.raw(initial.item)
    this.index = $state.raw(initial.index)
    this.canWriteSource = $state.raw(initial.canWriteSource)
    this.itemCanWrite = $state.raw(initial.itemCanWrite)
    this.dragKey = $state.raw(initial.dragKey)
    this.drop = $state.raw(initial.drop)
    this.dropActive = $state.raw(initial.dropActive)
    this.editor = $state.raw(initial.editor)
    this.remoteSelections = $state.raw(initial.remoteSelections)
    this.referenceValues = $state.raw(initial.referenceValues)
  }
}

export function createChecklistRowState(
  initial: ChecklistRowInitial,
): ChecklistRowState {
  return new ChecklistRowState(initial)
}
