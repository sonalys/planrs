import { isEntryBlock, normalizeEntry } from './blockFields'
import type { DocumentId } from './ids'
import { ENTRY_BLOCK_MAPPING } from './checklist'
import type { ChecklistRowAnnotation } from './checklistIndent'
import type { ChecklistItemState } from './checklist'
import type { CoreBlock } from './types'

/**
 * DR-0060: an entry block as the list writers read a checklist: an entry
 * named by its block's id, where it holds its label and checked state, and
 * its indent. A block that is no entry (FR-CHECK-074) is named too, at the
 * top level, so moving and removing the rows around it, and it, work as for
 * any row; it has no indent of its own.
 */
export function checklistEntryAnnotation(entry: CoreBlock): ChecklistRowAnnotation {
  if (!isEntryBlock(entry)) return { $ref: entry.id as DocumentId, foreign: true }
  const { indent } = normalizeEntry(entry)
  return {
    $ref: entry.id as DocumentId,
    properties: { ...ENTRY_BLOCK_MAPPING },
    ...(indent > 0 ? { indent } : {}),
  }
}

/**
 * FR-CHECK-074: the row of a block inside a checklist that is no entry: a
 * placeholder naming its type, with no label or tick to write.
 */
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
    // A block of the page: removing or moving it writes the page only.
    entryBlock: true,
    foreign: { type: typeof block.type === 'string' ? block.type : '' },
  }
}

/**
 * DR-0060: the rows of a checklist whose entries are blocks inside its
 * block, in their order. An entry holds its label (HTML) and checked state
 * itself, so its row is loaded at once; one stored pointing at a page is
 * read so too (FR-CHECK-092). The key is the entry's id, so a row stays
 * attached to its entry when others are added, removed, or moved
 * (FR-CHECK-016). A field of another type shows its zero value
 * (FR-CHECK-073), and a block that is no entry is a placeholder row, kept in
 * its place (FR-CHECK-074).
 */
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
      // The label is one value of the entry, saved whole, not a text the
      // editor binds to.
      labelIsProperty: true,
      label: held.label,
      done: held.checked,
      loaded: true,
      status: 'live' as const,
      error: undefined,
      entryBlock: true,
    }
  })
}
