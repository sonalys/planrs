import type { ComponentProps } from 'svelte'
import type { AwarenessBlockSelection } from '@/lib/collab/awareness'
import type RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
import type {
  ChecklistEntryEditor,
  ChecklistItemState,
} from '@/lib/models/checklist'

type RichTextEditorProps = ComponentProps<typeof RichTextEditor>

/**
 * Editor configuration shared by every checklist row. ChecklistBlock owns one
 * reactive object so a row mounted with `mount` still sees a later-loaded
 * user directory, reference list, or collaboration factory.
 */
export interface ChecklistRowConfig {
  labelName: string
  collaborationFor: (key: string) => RichTextEditorProps['collaboration']
  linkOptions: RichTextEditorProps['referenceOptions']
  currentUser: RichTextEditorProps['currentUser']
  users: RichTextEditorProps['users']
  resolveReferenceValue: NonNullable<
    RichTextEditorProps['referenceValueResolver']
  >
  resolveReferencePropertyValue: NonNullable<
    RichTextEditorProps['referencePropertyValueResolver']
  >
  openDocumentReference: NonNullable<RichTextEditorProps['onOpenReference']>
  openUser: NonNullable<RichTextEditorProps['onOpenUser']>
  loadReferenceTarget: NonNullable<RichTextEditorProps['loadReferenceTarget']>
}

/**
 * Reactive state for one row mounted inside the native Tiptap task list.
 * ChecklistBlock owns the `<li>`; mutating this object updates the row without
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
  reorderable: boolean
  editor: ChecklistEntryEditor | null
  remoteSelections: Record<string, AwarenessBlockSelection[]>
  referenceValues: Record<string, string>
  config: ChecklistRowConfig
}

export class ChecklistRowState {
  item: ChecklistItemState
  index: number
  canWriteSource: boolean
  itemCanWrite: boolean
  dragKey: string | null
  drop: { index: number } | null
  dropActive: boolean
  reorderable: boolean
  editor: ChecklistEntryEditor | null
  remoteSelections: Record<string, AwarenessBlockSelection[]>
  referenceValues: Record<string, string>
  config: ChecklistRowConfig

  constructor(initial: ChecklistRowInitial) {
    this.item = $state.raw(initial.item)
    this.index = $state.raw(initial.index)
    this.canWriteSource = $state.raw(initial.canWriteSource)
    this.itemCanWrite = $state.raw(initial.itemCanWrite)
    this.dragKey = $state.raw(initial.dragKey)
    this.drop = $state.raw(initial.drop)
    this.dropActive = $state.raw(initial.dropActive)
    this.reorderable = $state.raw(initial.reorderable)
    this.editor = $state.raw(initial.editor)
    this.remoteSelections = $state.raw(initial.remoteSelections)
    this.referenceValues = $state.raw(initial.referenceValues)
    this.config = $state.raw(initial.config)
  }
}

export function createChecklistRowState(
  initial: ChecklistRowInitial,
): ChecklistRowState {
  return new ChecklistRowState(initial)
}
