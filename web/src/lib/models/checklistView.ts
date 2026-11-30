import type { DocumentId } from './ids'
import {
  checklistDoneState,
  checklistEntryMapping,
  checklistEntryValue,
  checklistLabelValue,
  checklistValueIsProperty,
} from './checklist'
import { checklistIndent } from './checklistIndent'
import type { ChecklistItemState } from './checklist'
import { REDACTED_REFERENCE } from './references'
import type { ReferenceAnnotation } from './types'

/**
 * One checklist view row built from a source annotation and the item values
 * already received over its subscription. The key is the target document, not
 * the row index, so adding or removing an entry around it keeps the mounted
 * label editor attached to the same entry.
 */
function checklistViewItemState(
  sectionId: string,
  index: number,
  annotation: ReferenceAnnotation,
  values: Record<string, unknown> | undefined,
  redacted: boolean,
  documents: ReadonlyArray<{ id: DocumentId; title: string }>,
): ChecklistItemState {
  const mapping = checklistEntryMapping(annotation)
  const label = checklistEntryValue(values, mapping.label)
  const done = checklistEntryValue(values, mapping.done)
  return {
    key: `block:${sectionId}:${annotation.$ref}`,
    index,
    indent: checklistIndent(annotation),
    targetId: annotation.$ref,
    mapping,
    values,
    labelIsProperty: checklistValueIsProperty(values, mapping.label),
    ...(redacted
      ? { label: REDACTED_REFERENCE }
      : checklistLabelValue(label, documents)),
    done: redacted ? false : checklistDoneState(done),
    loaded: values !== undefined || redacted,
    status: values ? ('live' as const) : ('connecting' as const),
    error: undefined,
  }
}

/** Build every row of a checklist view from its current source annotations. */
export function checklistViewItems(
  sectionId: string,
  annotations: ReferenceAnnotation[],
  values: ReadonlyMap<DocumentId, Record<string, unknown>>,
  redacted: ReadonlySet<DocumentId>,
  documents: ReadonlyArray<{ id: DocumentId; title: string }>,
): ChecklistItemState[] {
  return annotations.map((annotation, index) =>
    checklistViewItemState(
      sectionId,
      index,
      annotation,
      values.get(annotation.$ref),
      redacted.has(annotation.$ref),
      documents,
    ),
  )
}
