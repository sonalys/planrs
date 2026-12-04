import type { DocumentId } from './ids'
import {
  checklistDoneState,
  checklistEntryMapping,
  checklistEntryPage,
  checklistEntryValue,
  checklistLabelValue,
  checklistValueIsProperty,
  ENTRY_BLOCK_MAPPING,
} from './checklist'
import { checklistIndent } from './checklistIndent'
import type { ChecklistItemState } from './checklist'
import { REDACTED_REFERENCE } from './references'
import type { CoreBlock, ReferenceAnnotation } from './types'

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
  offline: boolean,
): ChecklistItemState {
  const mapping = checklistEntryMapping(annotation)
  const label = checklistEntryValue(values, mapping.label)
  const done = checklistEntryValue(values, mapping.done)
  // FR-CHECK-063: no copy on the device and no answer from the server.
  const unavailable = offline && !redacted && values === undefined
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
      : unavailable
        ? { label: '' }
        : checklistLabelValue(label, documents)),
    done: redacted ? false : checklistDoneState(done),
    loaded: values !== undefined || redacted,
    ...(unavailable ? { offline: true } : {}),
    status: values ? ('live' as const) : ('connecting' as const),
    error: undefined,
  }
}

/**
 * DR-0060: an entry block as the list writers read a checklist: an entry
 * named by its block's id, where it holds its label and checked state, and
 * its indent. An entry that points at a page reads them from that page's
 * properties.
 */
export function checklistEntryAnnotation(entry: CoreBlock): ReferenceAnnotation {
  const page = checklistEntryPage(entry.page)
  const indent = checklistIndent({
    $ref: entry.id as DocumentId,
    indent: typeof entry.indent === 'number' ? entry.indent : 0,
  })
  return {
    $ref: entry.id as DocumentId,
    properties: page
      ? { label: page.label, done: page.done }
      : { ...ENTRY_BLOCK_MAPPING },
    ...(indent > 0 ? { indent } : {}),
  }
}

/**
 * DR-0060: the pages the entries point at, as the subscriptions that read
 * their label and checked state name them.
 */
export function checklistEntryPages(
  entries: readonly CoreBlock[],
): ReferenceAnnotation[] {
  return entries.flatMap((entry) => {
    const page = checklistEntryPage(entry.page)
    return page
      ? [{ $ref: page.$ref, properties: { label: page.label, done: page.done } }]
      : []
  })
}

/**
 * DR-0060: the rows of a checklist whose entries are blocks inside its
 * block, in their order. An entry holds its label (HTML) and checked state
 * itself, so its row is loaded at once; one that points at a page shows that
 * page's values, received by its subscription and keyed by the page, and is
 * redacted, not loaded, or not available offline as a document entry is
 * (FR-CHECK-062–065). The key is the entry's id, so a row stays attached to
 * its entry when others are added, removed, or moved (FR-CHECK-016).
 */
export function checklistEntryItems(
  sectionId: string,
  entries: readonly CoreBlock[],
  values: ReadonlyMap<DocumentId, Record<string, unknown>>,
  redacted: ReadonlySet<DocumentId>,
  documents: ReadonlyArray<{ id: DocumentId; title: string }>,
  offline: ReadonlySet<DocumentId> = new Set(),
): ChecklistItemState[] {
  return entries.map((entry, index) => {
    const annotation = checklistEntryAnnotation(entry)
    const page = checklistEntryPage(entry.page)
    if (page) {
      return {
        ...checklistViewItemState(
          sectionId,
          index,
          { ...annotation, $ref: page.$ref },
          values.get(page.$ref),
          redacted.has(page.$ref),
          documents,
          offline.has(page.$ref),
        ),
        key: `block:${sectionId}:${entry.id}`,
        targetId: entry.id as DocumentId,
        entryBlock: { page: page.$ref },
      }
    }
    const held = {
      label: typeof entry.label === 'string' ? entry.label : '',
      checked: entry.checked === true,
    }
    return {
      key: `block:${sectionId}:${entry.id}`,
      index,
      indent: checklistIndent(annotation),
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
      entryBlock: { page: null },
    }
  })
}

/** Build every row of a checklist view from its current source annotations. */
export function checklistViewItems(
  sectionId: string,
  annotations: ReferenceAnnotation[],
  values: ReadonlyMap<DocumentId, Record<string, unknown>>,
  redacted: ReadonlySet<DocumentId>,
  documents: ReadonlyArray<{ id: DocumentId; title: string }>,
  offline: ReadonlySet<DocumentId> = new Set(),
): ChecklistItemState[] {
  return annotations.map((annotation, index) =>
    checklistViewItemState(
      sectionId,
      index,
      annotation,
      values.get(annotation.$ref),
      redacted.has(annotation.$ref),
      documents,
      offline.has(annotation.$ref),
    ),
  )
}
