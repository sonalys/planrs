import { isEntryBlock, normalizeEntry } from './blockFields'
import type { DocumentId } from '@/lib/models/ids'
import { ENTRY_BLOCK_MAPPING } from './checklist'
import type { ChecklistRowAnnotation } from './checklistIndent'
import type { ChecklistItemState } from './checklist'
import type { CoreBlock } from '@/lib/models/types'

export function checklistEntryAnnotation(
  entry: CoreBlock,
): ChecklistRowAnnotation {
  if (!isEntryBlock(entry))
    return { $ref: entry.id as DocumentId, foreign: true }
  const { indent } = normalizeEntry(entry)
  return {
    $ref: entry.id as DocumentId,
    properties: { ...ENTRY_BLOCK_MAPPING },
    ...(indent > 0 ? { indent } : {}),
  }
}

function foreignItem(
  sectionId: string,
  index: number,
  block: CoreBlock,
): ChecklistItemState {
  return {
    key: `block:${sectionId}:${block.id}`,
    index,
    indent: 0,
    targetId: block.id as DocumentId,
    mapping: { label: '', done: '' },
    values: {},
    labelIsProperty: true,
    label: '',
    done: false,
    loaded: true,
    status: 'live' as const,
    error: undefined,
    foreign: { type: typeof block.type === 'string' ? block.type : '' },
  }
}

export function checklistEntryItems(
  sectionId: string,
  entries: readonly CoreBlock[],
): ChecklistItemState[] {
  return entries.map((entry, index) => {
    if (!isEntryBlock(entry)) return foreignItem(sectionId, index, entry)
    const fields = normalizeEntry(entry)
    const held = { label: fields.label, checked: fields.checked }
    return {
      key: `block:${sectionId}:${entry.id}`,
      index,
      indent: fields.indent,
      targetId: entry.id as DocumentId,
      mapping: { ...ENTRY_BLOCK_MAPPING },
      values: held,
      labelIsProperty: true,
      label: held.label,
      done: held.checked,
      loaded: true,
      status: 'live' as const,
      error: undefined,
    }
  })
}
