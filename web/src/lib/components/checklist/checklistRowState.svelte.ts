import type { ComponentProps } from 'svelte'
import type { AwarenessBlockSelection } from '@/lib/collab/awareness'
import type RichTextEditor from '@/lib/components/editor/RichTextEditor.svelte'
import type { ChecklistItemState } from '@/lib/models/page/checklist'

type RichTextEditorProps = ComponentProps<typeof RichTextEditor>

export interface ChecklistRowConfig {
  labelName: string
  collaborationFor: (key: string) => RichTextEditorProps['collaboration']
  linkOptions: RichTextEditorProps['referenceOptions']
  currentUser: RichTextEditorProps['currentUser']
  users: RichTextEditorProps['users']
  groups?: RichTextEditorProps['groups']
  resolveReferenceValue: NonNullable<
    RichTextEditorProps['referenceValueResolver']
  >
  resolveReferencePropertyValue: NonNullable<
    RichTextEditorProps['referencePropertyValueResolver']
  >
  openDocumentReference: NonNullable<RichTextEditorProps['onOpenReference']>
  openUser: NonNullable<RichTextEditorProps['onOpenUser']>
  loadReferenceTarget: NonNullable<RichTextEditorProps['loadReferenceTarget']>
  onError?: RichTextEditorProps['onError']
}

export interface ChecklistRowInitial {
  item: ChecklistItemState
  index: number
  canWriteSource: boolean
  itemCanWrite: boolean
  active: boolean
  remoteActive: boolean
  dragKey: string | null
  drop: { index: number } | null
  dropActive: boolean
  reorderable: boolean
  remoteSelections: Record<string, AwarenessBlockSelection[]>
  referenceValues: Record<string, string>
  config: ChecklistRowConfig
}

export class ChecklistRowState {
  item: ChecklistItemState
  index: number
  canWriteSource: boolean
  itemCanWrite: boolean
  active: boolean
  remoteActive: boolean
  dragKey: string | null
  drop: { index: number } | null
  dropActive: boolean
  reorderable: boolean
  remoteSelections: Record<string, AwarenessBlockSelection[]>
  referenceValues: Record<string, string>
  config: ChecklistRowConfig

  constructor(initial: ChecklistRowInitial) {
    this.item = $state.raw(initial.item)
    this.index = $state.raw(initial.index)
    this.canWriteSource = $state.raw(initial.canWriteSource)
    this.itemCanWrite = $state.raw(initial.itemCanWrite)
    this.active = $state.raw(initial.active)
    this.remoteActive = $state.raw(initial.remoteActive)
    this.dragKey = $state.raw(initial.dragKey)
    this.drop = $state.raw(initial.drop)
    this.dropActive = $state.raw(initial.dropActive)
    this.reorderable = $state.raw(initial.reorderable)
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
