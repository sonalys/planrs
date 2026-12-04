import { isEntryBlock, normalizeEntry } from './blockFields'
import type { DocumentId } from './ids'
import {
  checklistDoneState,
  checklistEntryMapping,
  checklistEntryValue,
  checklistLabelValue,
  checklistValueIsProperty,
  ENTRY_BLOCK_MAPPING,
} from './checklist'
import { type ChecklistRowAnnotation, checklistIndent } from './checklistIndent'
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
 * properties. A block that is no entry (FR-CHECK-074) is named too, at the
 * top level, so moving and removing the rows around it, and it, work as for
 * any row; it has no indent of its own.
 */
export function checklistEntryAnnotation(entry: CoreBlock): ChecklistRowAnnotation {
  if (!isEntryBlock(entry)) return { $ref: entry.id as DocumentId, foreign: true }
  const { page, indent } = normalizeEntry(entry)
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
 * their label and checked state name them. A block that is no entry points
 * at nothing.
 */
export function checklistEntryPages(
  entries: readonly CoreBlock[],
): ReferenceAnnotation[] {
  return entries.flatMap((entry) => {
    const page = isEntryBlock(entry) ? normalizeEntry(entry).page : null
    return page
      ? [{ $ref: page.$ref, properties: { label: page.label, done: page.done } }]
      : []
  })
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
    entryBlock: { page: null },
    foreign: { type: typeof block.type === 'string' ? block.type : '' },
  }
}

/**
 * DR-0060: the rows of a checklist whose entries are blocks inside its
 * block, in their order. An entry holds its label (HTML) and checked state
 * itself, so its row is loaded at once; one that points at a page shows that
 * page's values, received by its subscription and keyed by the page, and is
 * redacted, not loaded, or not available offline as a document entry is
 * (FR-CHECK-062–065). The key is the entry's id, so a row stays attached to
 * its entry when others are added, removed, or moved (FR-CHECK-016). A
 * field of another type shows its zero value (FR-CHECK-073), and a block
 * that is no entry is a placeholder row, kept in its place (FR-CHECK-074).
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
    if (!isEntryBlock(entry)) return foreignItem(sectionId, index, entry)
    const annotation = checklistEntryAnnotation(entry)
    const fields = normalizeEntry(entry)
    const page = fields.page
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
